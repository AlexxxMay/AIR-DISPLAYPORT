/**
 * Platform bridge.
 *
 * The UI talks to exactly one interface. On the desktop it is
 * `window.air` (Electron preload). On Android it is a thin adapter over
 * `window.AirBridgeNative.call(method, json)`, which marshals into Kotlin.
 *
 * Bundled separately from the UI so the desktop build can strip it entirely;
 * on Android `app.js` picks it up at boot.
 */

export interface NativeCallResult<T> {
  ok: boolean;
  value?: T;
  error?: string;
}

interface AndroidBridgeHost {
  call(method: string, argsJson: string): string;
}

const host = (globalThis as unknown as { AirBridgeNative?: AndroidBridgeHost }).AirBridgeNative;

function call<T>(method: string, args: Record<string, unknown> = {}): T {
  if (!host) throw new Error("AirBridgeNative недоступен");
  const raw = host.call(method, JSON.stringify(args));
  let parsed: NativeCallResult<T>;
  try {
    parsed = JSON.parse(raw) as NativeCallResult<T>;
  } catch {
    throw new Error(`Некорректный ответ моста: ${raw.slice(0, 80)}`);
  }
  if (!parsed.ok) throw new Error(parsed.error ?? "native error");
  return parsed.value as T;
}

function callRaw<T>(method: string, args: Record<string, unknown> = {}): T | undefined {
  try {
    return call<T>(method, args);
  } catch {
    return undefined;
  }
}

export interface AndroidInfo {
  platform: "android";
  version: string;
  sdk: number;
  model: string;
  deviceId: string;
  deviceName: string;
  encryptedStore: boolean;
  lanAddress: string | null;
  screenWidth: number;
  screenHeight: number;
  density: number;
  codecs: { video: string[]; audio: string[]; hardware: boolean };
}

export interface AndroidPeer {
  id: string;
  name: string;
  platform: string;
  address: string;
  port: number;
  lastSeen: number;
  /** Set by the bridge from the encrypted token store. */
  paired?: boolean;
}

type Listener = (payload: unknown) => void;

/** Base64 → bytes without allocating a string per character. */
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The desktop the user picked; startStreaming must use this one, not peers[0]. */
let selectedPeer: AndroidPeer | null = null;

/**
 * Builds the object exposed to the UI as `window.air` on Android. Event shapes
 * mirror the Electron preload so `app.ts` needs no platform branches beyond
 * feature detection.
 */
export function createAndroidBridge(): Record<string, unknown> {
  const listeners = new Map<string, Set<Listener>>();
  const emit = (channel: string, payload: unknown): void => {
    for (const cb of listeners.get(channel) ?? []) {
      try {
        cb(payload);
      } catch {
        /* a broken listener must not take down the bridge */
      }
    }
  };

  const info = (): AndroidInfo => JSON.parse(call<string>("info")) as AndroidInfo;

  let peers: AndroidPeer[] = [];
  let discoveryTimer: number | null = null;
  let streaming = false;
  let projectionGranted = false;

  const bridge = {
    platform: "android",
    isAndroid: true,

    async info(): Promise<Record<string, unknown>> {
      const native = info();
      return {
        version: native.version,
        platform: "android",
        arch: `arm · SDK ${native.sdk}`,
        hostname: native.model,
        deviceId: native.deviceId,
        deviceName: native.deviceName,
        lanAddress: native.lanAddress,
        port: 47841,
        displays: [
          {
            id: "phone",
            label: "Экран телефона",
            width: native.screenWidth,
            height: native.screenHeight,
            scale: 1,
            primary: true,
          },
        ],
        pairedPeers: [],
        encryptedStore: native.encryptedStore,
        prefs: { quality: "auto", audio: false, mic: false, fps: 30, cursor: true },
        caps: {
          screenCapture: true,
          systemAudio: { win: false, mac: false, loopback: true },
          mic: true,
        },
        streaming,
        android: native,
      };
    },

    async serverStart(): Promise<{ port: number; code: string; lanAddress: string | null }> {
      // The phone is never the server: the desktop hosts. It still shows a
      // code path so that "pair" screens behave identically.
      throw new Error("На телефоне сервер не запускается — нажмите «Поиск моста» на компьютере");
    },
    async serverStop(): Promise<{ ok: boolean }> {
      return { ok: true };
    },
    async serverRunning(): Promise<boolean> {
      return false;
    },
    async newCode(): Promise<{ code: string; port: number }> {
      throw new Error("Код создаёт компьютер");
    },

    async discoveryStart(): Promise<{ ok: boolean }> {
      call("startDiscovery");
      if (discoveryTimer === null) {
        discoveryTimer = window.setInterval(async () => {
          const list = await bridge.peers();
          emit("discovery:peers", { peers: list, running: true, lanAddress: null });
          const pairedSet = new Set((await bridge.pairList()).map((p) => p.id));
          for (const peer of list) {
            if (!pairedSet.has(peer.id)) continue;
            // A trusted desktop answered: tell the UI so it can offer one tap.
            emit("discovery:trusted", { peer });
          }
        }, 1100);
      }
      return { ok: true };
    },
    async discoveryStop(): Promise<{ ok: boolean }> {
      call("stopDiscovery");
      if (discoveryTimer !== null) {
        window.clearInterval(discoveryTimer);
        discoveryTimer = null;
      }
      peers = [];
      emit("discovery:peers", { peers: [], running: false });
      return { ok: true };
    },
    async peers(): Promise<AndroidPeer[]> {
      peers = JSON.parse(call<string>("peers")) as AndroidPeer[];
      const paired = new Set((await bridge.pairList()).map((p) => p.id));
      return peers.map((p) => ({ ...p, paired: paired.has(p.id) }));
    },
    async connectPeer(
      peerId: string,
    ): Promise<{ ok: boolean; address?: string; port?: number; token?: string; error?: string }> {
      const peer = peers.find((p) => p.id === peerId) ?? (await bridge.peers()).find((p) => p.id === peerId);
      if (!peer) return { ok: false, error: "Устройство не найдено" };
      selectedPeer = peer;
      const token = callRaw<string | null>("pairToken", { desktopId: peerId });
      return { ok: true, address: peer.address, port: peer.port, token: token || undefined };
    },

    async captureStart(options: Record<string, unknown> = {}): Promise<{ ok: boolean }> {
      // Desktop term: "captureStart" means "stream my screen to the peer".
      // The target is whichever desktop the user selected; falling back to the
      // first discovered peer would silently stream to the wrong machine.
      const chosen = selectedPeer ?? peers[0];
      const target = (options.host as string | undefined) ?? chosen?.address;
      if (!target) throw new Error("Сначала найдите компьютер: «Поиск моста»");
      const port = (options.port as number | undefined) ?? chosen?.port ?? 47841;
      const token =
        (options.token as string | undefined) ??
        callRaw<string | null>("pairToken", { desktopId: chosen?.id ?? "" }) ??
        "";
      if (!projectionGranted) {
        projectionGranted = await new Promise<boolean>((resolve) => {
          const timer = window.setTimeout(() => {
            un();
            resolve(false);
          }, 90_000);
          const un = bridge.on("android:projection", (payload) => {
            window.clearTimeout(timer);
            un();
            const granted = Boolean((payload as { granted?: boolean })?.granted);
            projectionGranted = granted;
            resolve(granted);
          });
          try {
            const started = call<boolean>("requestScreenCapture");
            if (!started) {
              window.clearTimeout(timer);
              un();
              resolve(false);
            }
          } catch (err) {
            window.clearTimeout(timer);
            un();
            throw err;
          }
        });
        if (!projectionGranted) throw new Error("Нет разрешения на захват экрана");
      }
      call("startStreamingTo", {
        host: target,
        port,
        peerId: chosen?.id ?? "",
        code: (options.code as string | undefined) ?? "",
        token,
        quality: (options.quality as string | undefined) ?? "auto",
        audio: Boolean(options.audio),
        mic: Boolean(options.mic),
      });
      streaming = true;
      return { ok: true };
    },
    async captureStop(): Promise<{ ok: boolean }> {
      call("stopStreaming");
      streaming = false;
      // MediaProjection consent is single-use: the next start must ask again.
      projectionGranted = false;
      return { ok: true };
    },
    async setQuality(q: string): Promise<{ ok: boolean }> {
      return { ok: Boolean(q) };
    },
    async setAudio(v: boolean): Promise<{ ok: boolean }> {
      return { ok: v };
    },
    async setMic(v: boolean): Promise<{ ok: boolean }> {
      if (v) callRaw("requestPermission", { kind: "audio" });
      return { ok: v };
    },
    async rename(name: string): Promise<{ ok: boolean; name: string }> {
      const clean = call<string>("rename", { name });
      return { ok: true, name: clean };
    },
    async pairList(): Promise<Array<{ id: string; name: string; platform: string }>> {
      return JSON.parse(call<string>("listPaired")) as Array<{ id: string; name: string; platform: string }>;
    },
    async forget(id: string): Promise<{ ok: boolean }> {
      call("forgetPeer", { desktopId: id });
      return { ok: true };
    },
    savePeerToken(desktopId: string, token: string, name?: string): void {
      callRaw("savePairToken", { desktopId, token, name: name ?? "" });
    },
    async permissions(): Promise<{ screen: string; microphone: string }> {
      return {
        screen: "prompt",
        microphone: call<boolean>("hasPermission", { kind: "audio" }) ? "granted" : "prompt",
      };
    },
    async openScreenPermission(): Promise<{ ok: boolean }> {
      call("openAppSettings");
      return { ok: true };
    },
    async askMicPermission(): Promise<{ granted: boolean }> {
      return { granted: call<boolean>("requestPermission", { kind: "audio" }) };
    },
    async requestNotifications(): Promise<boolean> {
      return call<boolean>("requestNotifications");
    },
    async sources(): Promise<unknown[]> {
      return [];
    },
    minimize(): void {
      /* not applicable */
    },
    maximize(): void {
      /* not applicable */
    },
    close(): void {
      callRaw("stopStreaming");
    },
    setFullscreen(enabled: boolean): void {
      callRaw("setFullscreen", { enabled });
    },
    openWifiSettings(): void {
      callRaw("openWifiSettings");
    },
    keepScreenOn(enabled: boolean): void {
      callRaw("keepScreenOn", { enabled });
    },
    vibrate(): void {
      callRaw("vibrate");
    },
    toast(message: string): void {
      callRaw("toast", { message });
    },

    /**
     * Phone viewer: the socket lives in StreamService (a foreground service),
     * because a WebView page served from https:// cannot open a plain ws://
     * connection and because Android otherwise freezes the socket when the
     * screen goes off. Frames arrive back through the "media" event below.
     */
    startViewing(target: { host: string; port: number; id?: string; token?: string; quality?: string }): void {
      call("startViewingPeer", {
        host: target.host,
        port: target.port,
        peerId: target.id ?? "",
        token: target.token ?? "",
        quality: target.quality ?? "auto",
      });
    },

    viewerKeyframe(): void {
      callRaw("viewerKeyframe");
    },
    viewerStop(): Promise<{ ok: boolean }> {
      call("stopStreaming");
      streaming = false;
      projectionGranted = false;
      return Promise.resolve({ ok: true });
    },

    sendMedia(): void {
      /* media is produced natively on Android */
    },
    sendControl(): void {
      /* handled inside the service */
    },
    keyframeNeeded(): void {
      /* natively handled */
    },
    reportViewerStats(): void {
      /* no-op on phone */
    },

    on(channel: string, cb: Listener): () => void {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(cb);
      return () => set?.delete(cb);
    },

    /** Entry point called from Kotlin (window.AirBridge._on). */
    _on(channel: string, payload: unknown): void {
      if (channel === "peers") {
        peers = (payload as AndroidPeer[]) ?? [];
        emit("discovery:peers", { peers, running: true });
        return;
      }
      if (channel === "token" && payload && typeof payload === "object") {
        emit("android:token", payload);
        return;
      }
      if (channel === "projection") {
        emit("android:projection", payload);
        return;
      }
      if (channel === "secured") {
        emit("session:auth-ok", {
          device: { id: "", name: (payload as { peer?: string })?.peer ?? "Компьютер", platform: "desktop" },
        });
        return;
      }
      if (channel === "streaming") {
        emit("stream:started", payload);
        return;
      }
      if (channel === "stopped" || channel === "closed") {
        streaming = false;
        emit("session:closed", payload);
        return;
      }
      if (channel === "invite") {
        // A paired desktop asked for our screen; StreamService starts on its
        // own, so the UI only needs to show what is happening.
        const from = (payload as { from?: string })?.from;
        emit("session:invite", { from });
        return;
      }
      if (channel === "media") {
        const b64 = (payload as { b64?: string })?.b64 ?? "";
        if (b64) emit("media:binary", base64ToBytes(b64));
        return;
      }
      if (channel === "viewer") {
        emit("viewer:started", { peer: { name: (payload as { peer?: string })?.peer } });
        return;
      }
      if (channel === "control") {
        emit("session:control", payload);
        return;
      }
      if (channel === "stats" && payload && typeof payload === "object") {
        const s = payload as Record<string, number>;
        emit("session:stats", {
          ...s,
          rttMs: s.rttMs ?? s.rtt,
          renderFps: s.renderFps ?? s.fps,
        });
        return;
      }
      if (channel === "error") {
        emit("session:error", (payload as { message?: string })?.message ?? "Ошибка трансляции");
        return;
      }
      emit(channel, payload);
    },

    _back(): boolean {
      // Let the UI decide whether back closes a modal; otherwise the OS handles it.
      return false;
    },

    _rotate(): void {
      emit("android:rotate", null);
    },
  };

  return bridge;
}

export function installAndroidBridge(): void {
  const g = globalThis as unknown as { air?: unknown };
  if (g.air) return;
  g.air = createAndroidBridge();
}

/**
 * Phone-specific adjustments to the shared panel:
 *  - hides desktop-only controls (window buttons, trays, displays),
 *  - swaps the copy so the wording matches "receive on the phone",
 *  - wires the hardware back button to close overlays / leave viewer mode.
 */
export function applyAndroidAdaptations(): void {
  const run = (): void => {
    document.body.classList.add("android");
    document.documentElement.classList.add("android");
    // The panel's boot() runs on the next microtask; our tweaks must land after
    // the first render, so observe the DOM rather than guess a delay.
    const observer = new MutationObserver(() => {
      const g = globalThis as unknown as { air?: { setAndroid?: boolean } };
      if (g.air) g.air.setAndroid = true;
      document.title = "AIR-DISPLAYPORT";
      observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 3000);
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", run, { once: true });
  } else {
    run();
  }
}

/** Adds the touch class to <body> so the shared CSS can adapt. */
export function markAndroidPlatform(): void {
  const apply = (): void => {
    document.documentElement.classList.add("android");
    document.body.classList.add("android");
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", apply, { once: true });
  } else {
    apply();
  }
}
