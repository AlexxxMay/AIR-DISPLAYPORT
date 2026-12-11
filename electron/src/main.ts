/**
 * AIR-DISPLAYPORT — Electron main process.
 *
 * Responsibilities:
 *  - window / tray / menu lifecycle (macOS 11+ x64/arm64, Windows 10/11 x64)
 *  - the session server (WS + UDP discovery) that lives in the *main* process
 *    so it keeps running with the window minimised or hidden to the tray
 *  - global shortcuts (Ctrl/Cmd+Shift+D toggles the panel)
 *
 * Everything media-related runs in the hidden capture renderer; the visible
 * UI renderer only renders UI and decodes incoming streams.
 */
import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  ipcMain,
  screen,
  shell,
  systemPreferences,
  nativeImage,
  session as electronSession,
  powerSaveBlocker,
  desktopCapturer,
} from "electron";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { SessionServer, type SessionPhaseServer } from "../../core/src/node/session-server";
import { TrustStore } from "../../core/src/node/trust-store";
import { NodeDiscoveryAdapter, primaryLanAddress } from "../../core/src/node/discovery-udp";
import { Discovery, setDeviceIdStore, type DiscoveredPeer } from "../../core/src/discovery";
import {
  SESSION_PORT,
  DISCOVERY_PORT,
  parseFrame,
  type Control,
  type QualityId,
  type StartMsg,
  type StatsMsg,
  fragmentFrame,
} from "../../core/src/protocol";
import { SessionClient } from "../../core/src/client";

const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
const APP_ROOT = app.getAppPath();
const RENDERER_DIR = path.join(__dirname, "..", "..", "ui", "dist", "desktop");

interface CaptureState {
  active: boolean;
  mode: "desktop" | "window";
  sourceId: string | null;
  displayId: string | null;
  quality: QualityId;
  fps: number;
  audio: boolean;
  mic: boolean;
  cursor: boolean;
}

const DEFAULT_CAPTURE: CaptureState = {
  active: false,
  mode: "desktop",
  sourceId: null,
  displayId: null,
  quality: "auto",
  fps: 30,
  audio: true,
  mic: false,
  cursor: true,
};

class AppState {
  mainWindow: BrowserWindow | null = null;
  captureWindow: BrowserWindow | null = null;
  tray: Tray | null = null;
  trust: TrustStore;
  server: SessionServer | null = null;
  discovery: Discovery | null = null;
  serverPort = SESSION_PORT;
  pairCode = "";
  peers = new Map<string, DiscoveredPeer>();
  capturing = false;
  streaming = false;
  capture: CaptureState = { ...DEFAULT_CAPTURE };
  targetDevice: { id: string; name: string } | null = null;
  prefs: { quality: QualityId; audio: boolean; mic: boolean; fps: number; cursor: boolean };
  powerBlocker: number | null = null;
  keyframeRequests = 0;
  viewer: SessionClient | null = null;
  viewerWs: import("ws").WebSocket | null = null;
  captureHealth = { frames: 0, lastFrameAt: 0, encoder: "", error: "" };
  pairAttemptsLeft = 5;

  constructor() {
    const dir = path.join(app.getPath("userData"));
    this.trust = new TrustStore(dir, {
      deviceName: os.hostname().slice(0, 60),
      encrypt: (plain) => {
        try {
          const { safeStorage } = require("electron") as typeof import("electron");
          if (!safeStorage.isEncryptionAvailable()) return null;
          return safeStorage.encryptString(plain.toString("utf8"));
        } catch {
          return null;
        }
      },
      decrypt: (sealed) => {
        try {
          const { safeStorage } = require("electron") as typeof import("electron");
          return Buffer.from(safeStorage.decryptString(sealed), "utf8");
        } catch {
          return null;
        }
      },
    });
    const prefsFile = path.join(dir, "prefs.json");
    let prefs = { quality: "auto" as QualityId, audio: true, mic: false, fps: 30, cursor: true };
    try {
      prefs = { ...prefs, ...JSON.parse(fs.readFileSync(prefsFile, "utf8")) };
    } catch {
      /* defaults */
    }
    this.prefs = prefs;
    this.capture = { ...DEFAULT_CAPTURE, quality: prefs.quality, audio: prefs.audio, mic: prefs.mic, fps: prefs.fps, cursor: prefs.cursor };
    setDeviceIdStore({
      get: () => this.trust.deviceId,
      set: () => undefined,
    });
  }

  savePrefs(): void {
    try {
      fs.writeFileSync(
        path.join(app.getPath("userData"), "prefs.json"),
        JSON.stringify(this.prefs, null, 2),
      );
    } catch {
      /* noop */
    }
  }

  sendToUi(channel: string, payload: unknown): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, payload);
    }
  }

  /** Control messages to the capture renderer (it does the media work). */
  sendToCapture(channel: string, payload: unknown): void {
    if (this.captureWindow && !this.captureWindow.isDestroyed()) {
      this.captureWindow.webContents.send(channel, payload);
    }
  }
}

const state = new AppState();

/* ------------------------------------------------------------------ */
/* Session server                                                      */
/* ------------------------------------------------------------------ */

function startServer(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    if (state.server) {
      resolve(state.serverPort);
      return;
    }
    state.pairAttemptsLeft = 5;
    const server = new SessionServer(
      {
        trust: state.trust,
        deviceName: () => state.trust.deviceName || os.hostname(),
        caps: { video: [], audio: [], hardware: true },
        pairCode: state.pairCode,
      },
      {
        phase: (phase: SessionPhaseServer, detail?: string) => {
          pushServerPhase(phase, detail);
        },
        pairRequest: () => undefined,
        authenticated: (device, token) => {
          state.targetDevice = { id: device.id, name: device.name };
          state.sendToUi("session:auth-ok", { device, token });
          // the peer is trusted: we can start right away if the user asked us to
          if (state.streaming) {
            sendStartToCapture();
          }
        },
        control: (msg) => onPeerControl(msg),
        binary: (data) => onPeerBinary(data),
        close: () => {
          state.streaming = false;
          stopPowerBlock();
          state.sendToUi("session:closed", null);
        },
        error: (message) => state.sendToUi("session:error", message),
      },
    );
    if (port === 0) port = SESSION_PORT;
    server
      .listen(port)
      .then((actual) => {
        state.server = server;
        state.serverPort = actual;
        resolve(actual);
      })
      .catch((err: Error) => {
        // Port busy: try a couple of neighbours, then a random port. The port
        // is announced through discovery, so any number is fine.
        if (port < SESSION_PORT + 8) {
          startServer(port + 1).then(resolve, reject);
        } else {
          startServer(0).then(resolve, reject);
        }
        void err;
      });
  });
}

function pushServerPhase(phase: SessionPhaseServer, detail?: string): void {
  state.sendToUi("session:phase", { phase, detail, port: state.serverPort });
  updateTrayTooltip();
}

function onPeerControl(msg: Control): void {
  switch (msg.t) {
    case "start": {
      if (msg.mode === "pull") {
        // The phone answered our invite and wants to push its screen here.
        // Acknowledge so it starts capturing; the UI enters viewer mode when
        // the first frame config arrives.
        state.sendToUi("connect:invite-ack", { audio: msg.wantAudio });
        state.server?.send({ t: "started", mode: "pull", codec: "", width: 0, height: 0, fps: 0, bitrate: 0, audio: false, audioCodec: "none", audioSampleRate: 0, audioChannels: 0, streamId: Date.now() });
        break;
      }
      // The peer (phone) requests the desktop screen -> we are the sender.
      state.streaming = true;
      state.sendToUi("stream:requested", msg satisfies StartMsg);
      void ensureCaptureWindow().then(() => {
        setTimeout(sendStartToCapture, 250);
      });
      startPowerBlock();
      break;
    }
    case "stop": {
      state.streaming = false;
      stopPowerBlock();
      state.sendToCapture("capture:stop", null);
      state.sendToUi("stream:stopped", null);
      break;
    }
    case "keyframe": {
      if (state.capturing) state.sendToCapture("capture:keyframe", null);
      break;
    }
    case "stats": {
      state.sendToUi("session:stats", msg);
      break;
    }
    case "ping": {
      state.server?.send({ t: "pong", seq: msg.seq, t0: msg.t0, t1: Date.now(), t2: Date.now() });
      break;
    }
    default:
      state.sendToUi("session:control", msg);
  }
}

function onPeerBinary(data: Uint8Array): void {
  const parsed = parseFrame(data);
  if (!parsed) return;
  if (parsed.header.type === 1 || parsed.header.type === 2 || parsed.header.type === 3) {
    // Phone -> desktop media: the UI renderer owns the decoder and the
    // reassembly buffer, so the fragment is forwarded verbatim.
    state.sendToUi("media:binary", data);
    return;
  }
  // Unknown media type: never crash the session over it.
  state.sendToUi("session:warn", `Неизвестный тип кадра: ${parsed.header.type}`);
}

/** Tell the paired phone that this desktop wants to watch its screen. */
function requestPhoneScreen(peerId: string): void {
  const peer = state.peers.get(peerId);
  if (!peer) return;
  const record = state.trust.find(peerId);
  if (!record) return;
  // The phone dials our session server when it receives the invite; after auth
  // it answers with a "start" that we acknowledge in onPeerControl.
  if (state.capturing) return;
  const discovery = state.discovery as unknown as { invite?: (address: string) => void } | null;
  discovery?.invite?.(peer.address);
}

function sendStartToCapture(): void {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const display = state.capture.displayId
    ? displays.find((d) => String(d.id) === state.capture.displayId) ?? primary
    : primary;
  state.sendToCapture("capture:start", {
    displayId: String(display.id),
    width: display.size.width * display.scaleFactor,
    height: display.size.height * display.scaleFactor,
    quality: state.capture.quality,
    fps: state.capture.fps,
    audio: state.capture.audio,
    mic: state.capture.mic,
    cursor: state.capture.cursor,
    mode: state.capture.mode,
    sourceId: state.capture.sourceId,
  });
  state.capturing = true;
  state.streaming = true;
  state.sendToUi("stream:started", { quality: state.capture.quality, fps: state.capture.fps });
}

function startPowerBlock(): void {
  if (state.powerBlocker === null) {
    state.powerBlocker = powerSaveBlocker.start("prevent-display-sleep");
  }
}

function stopPowerBlock(): void {
  if (state.powerBlocker !== null) {
    try {
      powerSaveBlocker.stop(state.powerBlocker);
    } catch {
      /* noop */
    }
    state.powerBlocker = null;
  }
}

/* ------------------------------------------------------------------ */
/* Discovery (host side)                                               */
/* ------------------------------------------------------------------ */

async function startDiscovery(): Promise<void> {
  if (state.discovery) return;
  const adapter = new NodeDiscoveryAdapter(
    DISCOVERY_PORT,
    state.serverPort,
    state.trust.deviceName || os.hostname(),
  );
  const discovery = new Discovery(adapter, {
    peer: (peer) => {
      state.peers.set(peer.info.id, peer);
      peersChanged();
    },
    gone: (id) => {
      state.peers.delete(id);
      peersChanged();
    },
  });
  state.discovery = discovery;
  await discovery.start();
  peersChanged();
}

function stopDiscovery(): void {
  state.discovery?.stop();
  state.discovery = null;
  state.peers.clear();
  peersChanged();
}

function peersChanged(): void {
  state.sendToUi("discovery:peers", {
    peers: [...state.peers.values()].map((p) => ({
      id: p.info.id,
      name: p.info.name,
      platform: p.info.platform,
      address: p.address,
      port: p.port,
      paired: Boolean(state.trust.find(p.info.id)),
      lastSeen: p.lastSeen,
    })),
    lanAddress: primaryLanAddress(),
    running: Boolean(state.discovery),
  });
}

/* ------------------------------------------------------------------ */
/* Pairing                                                             */
/* ------------------------------------------------------------------ */

/**
 * The desktop generates the pairing code. The phone types it, which proves a
 * human is looking at both screens. A code is rotated for every attempt and
 * the server enforces 5 tries.
 */
function beginPairing(): { code: string; port: number } {
  state.pairCode = randomCode();
  state.pairAttemptsLeft = 5;
  state.server?.setPairCode(state.pairCode);
  return { code: state.pairCode, port: state.serverPort };
}

function randomCode(): string {
  let code = "";
  for (let i = 0; i < 6; i++) code += Math.floor(Math.random() * 10);
  return code;
}

/* ------------------------------------------------------------------ */
/* Windows                                                             */
/* ------------------------------------------------------------------ */

function uiFile(name: string): string {
  return path.join(RENDERER_DIR, name);
}

async function createMainWindow(): Promise<void> {
  const isDev = !app.isPackaged;
  const win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 620,
    show: false,
    title: "AIR-DISPLAYPORT",
    backgroundColor: "#0b0f19",
    titleBarStyle: IS_MAC ? "hiddenInset" : "default",
    autoHideMenuBar: true,
    icon: path.join(APP_ROOT, "build", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      spellcheck: false,
      webgl: true,
      v8CacheOptions: "code",
    },
  });
  win.once("ready-to-show", () => win.show());
  win.on("close", (event) => {
    // Keep streaming when the window is closed: the tray has "Quit".
    if (state.streaming) {
      event.preventDefault();
      win.hide();
      state.sendToUi("app:hidden", null);
    }
  });
  win.on("closed", () => {
    state.mainWindow = null;
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  await win.loadFile(uiFile("index.html"));
  if (isDev && process.env.AIRDP_DEVTOOLS === "1") win.webContents.openDevTools({ mode: "detach" });
  state.mainWindow = win;
}

async function ensureCaptureWindow(): Promise<BrowserWindow> {
  if (state.captureWindow && !state.captureWindow.isDestroyed()) return state.captureWindow;
  const win = new BrowserWindow({
    width: 320,
    height: 180,
    show: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "capture-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      offscreen: false,
      webgl: true,
    },
  });
  await win.loadFile(uiFile("capture.html"));
  state.captureWindow = win;
  return win;
}

function createTray(): void {
  if (state.tray) return;
  const iconPath = path.join(APP_ROOT, "build", IS_MAC ? "trayTemplate.png" : "tray.png");
  const image = nativeImage.createFromPath(iconPath);
  state.tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  state.tray.setToolTip("AIR-DISPLAYPORT");
  state.tray.on("click", () => {
    if (!state.mainWindow) return;
    if (state.mainWindow.isVisible()) state.mainWindow.hide();
    else {
      state.mainWindow.show();
      state.mainWindow.focus();
    }
  });
  updateTrayMenu();
}

function updateTrayMenu(): void {
  if (!state.tray) return;
  const menu = Menu.buildFromTemplate([
    { label: "AIR-DISPLAYPORT", enabled: false },
    {
      label: state.streaming ? "● Трансляция идёт" : state.server ? "Ожидание подключения" : "Сервер выключен",
      enabled: false,
    },
    { type: "separator" },
    {
      label: "Открыть панель",
      click: () => {
        state.mainWindow?.show();
        state.mainWindow?.focus();
      },
    },
    {
      label: "Остановить трансляцию",
      enabled: state.streaming,
      click: () => {
        sendStopEverything();
      },
    },
    { type: "separator" },
    { label: "Выход", role: "quit" },
  ]);
  state.tray.setContextMenu(menu);
}

function updateTrayTooltip(): void {
  if (!state.tray) return;
  const tip = state.streaming
    ? "AIR-DISPLAYPORT — трансляция"
    : `AIR-DISPLAYPORT — порт ${state.serverPort}${state.server ? "" : " (выкл)"}`;
  state.tray.setToolTip(tip);
  updateTrayMenu();
}

function sendStopEverything(): void {
  state.server?.send({ t: "stop" });
  state.sendToCapture("capture:stop", null);
  state.capturing = false;
  state.streaming = false;
  stopPowerBlock();
  state.sendToUi("stream:stopped", null);
  updateTrayTooltip();
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

function registerIpc(): void {
  ipcMain.handle("app:info", () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    deviceId: state.trust.deviceId,
    deviceName: state.trust.deviceName,
    lanAddress: primaryLanAddress(),
    port: state.serverPort,
    displays: screen.getAllDisplays().map((d) => ({
      id: String(d.id),
      label: d.label || `Дисплей ${d.id}`,
      width: d.size.width,
      height: d.size.height,
      scale: d.scaleFactor,
      primary: d.id === screen.getPrimaryDisplay().id,
    })),
    pairedPeers: state.trust.list().map((p) => ({ id: p.id, name: p.name, platform: p.platform, lastSeen: p.lastSeen })),
    encryptedStore: state.trust.encrypted,
    prefs: state.prefs,
    caps: {
      screenCapture: true,
      systemAudio: {
        win: IS_WIN,
        mac: IS_MAC,
        loopback: false,
      },
      mic: true,
    },
    streaming: state.streaming,
  }));

  ipcMain.handle("server:start", async () => {
    const port = await startServer(state.serverPort);
    await startDiscovery();
    const pairing = beginPairing();
    state.sendToUi("session:phase", { phase: "waiting-code", port, code: pairing.code });
    updateTrayTooltip();
    return { port, code: pairing.code, lanAddress: primaryLanAddress() };
  });

  ipcMain.handle("server:stop", () => {
    stopDiscovery();
    state.server?.close();
    state.server = null;
    state.streaming = false;
    stopPowerBlock();
    updateTrayTooltip();
    state.sendToUi("session:phase", { phase: "idle" });
    return { ok: true };
  });

  ipcMain.handle("server:is-running", () => Boolean(state.server));

  ipcMain.handle("pair:new-code", () => {
    const pairing = beginPairing();
    state.pairAttemptsLeft = 5;
    return pairing;
  });

  ipcMain.handle("discovery:start", async () => {
    await startDiscovery();
    peersChanged();
    return { ok: true };
  });

  ipcMain.handle("discovery:stop", () => {
    stopDiscovery();
    return { ok: true };
  });

  ipcMain.handle("discovery:peers", () => [...state.peers.values()].map((p) => ({
    id: p.info.id,
    name: p.info.name,
    platform: p.info.platform,
    address: p.address,
    port: p.port,
    paired: Boolean(state.trust.find(p.info.id)),
    lastSeen: p.lastSeen,
  })));

  /**
   * Viewer mode: this desktop watches the phone's screen.
   *
   * The phone would have to host the session server for that, which it cannot
   * (Android cannot listen reliably on a Wi-Fi network and the phone flow is
   * "phone dials the desktop"). So the desktop itself runs a short-lived
   * server, tells the phone about it through discovery, and the phone dials
   * back: the media then flows phone -> desktop over the same authenticated
   * channel as always.
   */
  ipcMain.handle("connect:peer", async (_e, peerId: string) => {
    const peer = state.peers.get(peerId);
    if (!peer) return { ok: false, error: "Устройство не найдено" };
    const record = state.trust.find(peer.info.id);
    if (!record) return { ok: false, error: "Телефон не сопряжён — введите код сопряжения" };
    state.targetDevice = { id: peer.info.id, name: peer.info.name };
    state.sendToUi("connect:progress", { peerId, stage: "invite" });
    // Ask the phone to start pushing its screen to us. The invite reaches the
    // phone through the discovery channel it is already listening on.
    const invite = {
      t: "invite",
      proto: 1,
      host: { id: state.trust.deviceId, name: state.trust.deviceName, port: state.serverPort },
      reason: "viewer",
    };
    const discovery = state.discovery;
    if (discovery) {
      const adapter = discovery as unknown as { invite?: (address: string) => void };
      adapter.invite?.(peer.address);
      // Also send the explicit viewer request so a paired phone can answer
      // without the user touching it.
      state.sendToUi("connect:invite", { peerId, invite });
    }
    requestPhoneScreen(peerId);
    return { ok: true, address: peer.address, port: peer.port, token: record.token, invited: Boolean(discovery) };
  });

  /**
   * Viewer media arrives on our own session server after the phone secures the
   * channel; this is handled by role detection in onPeerControl (a "start"
   * with mode "pull" means the phone is pushing its screen to us).
   */
  ipcMain.handle("viewer:ready", () => ({ ok: true }));

  ipcMain.handle("capture:start", async (_e, options: Partial<CaptureState> & { awaitPeer?: boolean } = {}) => {
    if (options.quality) {
      state.capture.quality = options.quality;
      state.prefs.quality = options.quality;
    }
    if (typeof options.fps === "number") {
      state.capture.fps = options.fps;
      state.prefs.fps = options.fps;
    }
    if (typeof options.audio === "boolean") {
      state.capture.audio = options.audio;
      state.prefs.audio = options.audio;
    }
    if (typeof options.mic === "boolean") {
      state.capture.mic = options.mic;
      state.prefs.mic = options.mic;
    }
    if (typeof options.cursor === "boolean") {
      state.capture.cursor = options.cursor;
      state.prefs.cursor = options.cursor;
    }
    if (typeof options.displayId === "string") state.capture.displayId = options.displayId;
    state.savePrefs();
    await ensureCaptureWindow();
    // A start request from the UI before a peer is connected arms the stream:
    // the capture begins as soon as somebody authenticates.
    if (state.server?.isSecured) {
      sendStartToCapture();
      startPowerBlock();
    } else {
      state.streaming = true;
      if (!state.server) {
        await startServer(state.serverPort);
        await startDiscovery();
        beginPairing();
        state.sendToUi("session:phase", { phase: "waiting-code", port: state.serverPort, code: state.pairCode });
      }
      updateTrayTooltip();
    }
    return { ok: true };
  });

  ipcMain.handle("capture:stop", () => {
    sendStopEverything();
    return { ok: true };
  });

  /** User stopped watching the phone: tell it to stop capturing. */
  ipcMain.handle("viewer:stop", () => {
    state.targetDevice = null;
    state.server?.send({ t: "stop" });
    state.sendToUi("viewer:stopped", null);
    return { ok: true };
  });

  /** The UI's frame decoder lost sync: forward the request to the phone. */
  ipcMain.on("viewer:keyframe", () => {
    state.server?.send({ t: "keyframe" });
  });

  /** Sent by the capture renderer once the first frame was encoded. */
  ipcMain.on("capture:ready", (_e, info: { codec: string; width: number; height: number; fps: number; bitrate: number; hardware: boolean }) => {
    state.captureHealth = { frames: 0, lastFrameAt: Date.now(), encoder: info.codec, error: "" };
    state.sendToUi("capture:ready", info);
  });

  ipcMain.on("capture:error", (_e, message: string) => {
    state.captureHealth.error = message;
    state.sendToUi("capture:error", message);
  });

  ipcMain.on("capture:keyframe-needed", () => {
    state.server?.send({ t: "keyframe" });
  });

  ipcMain.handle("quality:set", (_e, quality: QualityId) => {
    state.capture.quality = quality;
    state.prefs.quality = quality;
    state.savePrefs();
    if (state.streaming) {
      state.server?.send({ t: "start", mode: "push", quality, wantAudio: state.capture.audio, source: "screen" });
      sendStartToCapture();
    }
    return { ok: true };
  });

  ipcMain.handle("audio:set", (_e, enabled: boolean) => {
    state.capture.audio = enabled;
    state.prefs.audio = enabled;
    state.savePrefs();
    return { ok: true };
  });

  ipcMain.handle("mic:set", (_e, enabled: boolean) => {
    state.capture.mic = enabled;
    state.prefs.mic = enabled;
    state.savePrefs();
    return { ok: true };
  });

  ipcMain.handle("device:rename", (_e, name: string) => {
    const clean = String(name).trim().slice(0, 60) || os.hostname();
    state.trust.deviceName = clean;
    state.trust.save();
    state.sendToUi("device:renamed", clean);
    return { ok: true, name: clean };
  });

  ipcMain.handle("pair:list", () => state.trust.list());

  ipcMain.handle("pair:forget", (_e, id: string) => ({ ok: state.trust.remove(id) }));

  /** Ask macOS for screen recording / microphone permission state. */
  ipcMain.handle("permissions:check", () => {
    if (IS_MAC) {
      return {
        screen: "prompt", // resolved at capture time via desktopCapturer error
        microphone: systemPreferences.getMediaAccessStatus("microphone"),
      };
    }
    return { screen: "granted", microphone: "granted" };
  });

  ipcMain.handle("permissions:open-screen", async () => {
    if (IS_MAC) {
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      );
    }
    return { ok: true };
  });

  ipcMain.handle("permissions:ask-mic", async () => {
    if (IS_MAC) {
      const granted = await systemPreferences.askForMediaAccess("microphone");
      return { granted };
    }
    return { granted: true };
  });

  /** Sources picker (whole screen / window). */
  ipcMain.handle("capture:sources", async () => {
    const sources = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 240, height: 135 } });
    return sources.map((s) => ({
      id: s.id,
      name: s.name,
      thumbnail: s.thumbnail.toDataURL(),
      isScreen: s.id.startsWith("screen:"),
    }));
  });

  ipcMain.handle("ui:set-quality-from-viewer", (_e, q: QualityId) => {
    state.sendToUi("quality:remote", q);
    return { ok: true };
  });

  ipcMain.handle("viewer:stats", (_e, stats: StatsMsg) => {
    state.sendToUi("viewer:stats-mirror", stats);
    return { ok: true };
  });

  ipcMain.handle("window:minimize", () => state.mainWindow?.minimize());
  ipcMain.handle("window:maximize", () => {
    if (!state.mainWindow) return;
    if (state.mainWindow.isMaximized()) state.mainWindow.unmaximize();
    else state.mainWindow.maximize();
  });
  ipcMain.handle("window:close", () => {
    if (state.streaming) state.mainWindow?.hide();
    else state.mainWindow?.close();
  });

  /** Media from the capture renderer -> peer, hot path. */
  ipcMain.on("capture:media", (_e, chunk: { payload: ArrayBuffer; type: number; flags: number; captureTs: number; width: number; height: number; keyframe?: boolean }) => {
    if (!state.server?.isSecured) return;
    state.captureHealth.frames++;
    state.captureHealth.lastFrameAt = Date.now();
    relayMedia(chunk);
  });

  ipcMain.on("capture:control", (_e, msg: Control) => {
    state.server?.send(msg);
  });

  ipcMain.on("capture:gpu-hint", (_e, hint: { feature: string; enabled: boolean }) => {
    state.sendToUi("capture:gpu-hint", hint);
  });
}

/**
 * Fragments the encoded frame and writes the fragments straight to the
 * socket. Fragmenting here (main process) saves one extra IPC hop per frame
 * compared to doing it in the renderer.
 */
function relayMedia(chunk: {
  payload: ArrayBuffer;
  type: number;
  flags: number;
  captureTs: number;
  width: number;
  height: number;
}): void {
  if (!state.server) return;
  if (state.server.bufferedAmount > 1_500_000) {
    // Congested link: skip this frame rather than queueing latency.
    return;
  }
  const parts = fragmentFrame(
    new Uint8Array(chunk.payload),
    {
      type: chunk.type as 1 | 2 | 3,
      flags: chunk.flags,
      frameNo: ++relayMediaFrameNo,
      captureTs: chunk.captureTs,
      width: chunk.width,
      height: chunk.height,
    },
  );
  for (const part of parts) state.server.sendBinary(part);
}
let relayMediaFrameNo = 0;

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

// Chromium flags tuned for capture/encode on both OSes.
app.commandLine.appendSwitch("enable-features", "WebCodecs,PlatformHEVCDecoderSupport,SharedArrayBuffer,CanvasOopRasterization");
app.commandLine.appendSwitch("disable-features", "UseChromeOSDirectVideoDecoder,CalculateNativeWinOcclusion");
if (IS_WIN) {
  app.commandLine.appendSwitch("enable-features", "MediaFoundationVideoCapture,WebCodecs,SharedArrayBuffer");
  app.commandLine.appendSwitch("force_high_performance_gpu");
  app.commandLine.appendSwitch("high-dpi-support", "1");
}
if (IS_MAC) {
  app.commandLine.appendSwitch("use-angle", "metal");
  app.commandLine.appendSwitch("enable-features", "WebCodecs,SharedArrayBuffer,Metal");
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (state.mainWindow) {
      state.mainWindow.show();
      state.mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setName("AIR-DISPLAYPORT");
    if (IS_MAC) app.setAboutPanelOptions({ applicationName: "AIR-DISPLAYPORT", applicationVersion: app.getVersion() });
    electronSession.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      // Only the capture renderer is allowed to request display media.
      const requester = (request as unknown as { webContents?: Electron.WebContents }).webContents;
      const win = requester ? BrowserWindow.fromWebContents(requester) : null;
      if (!win || win !== state.captureWindow) {
        callback({});
        return;
      }
      desktopCapturer.getSources({ types: ["screen"] }).then((sources) => {
        callback({ video: sources[0] });
      });
    });
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(IS_MAC
          ? ([{ role: "appMenu" }] as Electron.MenuItemConstructorOptions[])
          : []),
        { role: "editMenu" },
        {
          label: "Вид",
          submenu: [
            { role: "reload" },
            { role: "toggleDevTools" },
            { type: "separator" },
            { role: "resetZoom" },
            { role: "zoomIn" },
            { role: "zoomOut" },
            { type: "separator" },
            { role: "togglefullscreen" },
          ],
        },
      ]),
    );
    registerIpc();
    await createMainWindow();
    createTray();
    state.serverPort = SESSION_PORT;
    // Warm the capture renderer so the first frame is not delayed by a load.
    void ensureCaptureWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) void createMainWindow();
      else state.mainWindow?.show();
    });
  });

  app.on("window-all-closed", () => {
    if (IS_MAC) return;
    // Keep running in the tray while a stream is active.
    if (!state.streaming) app.quit();
  });

  app.on("before-quit", () => {
    stopDiscovery();
    state.server?.close();
    state.trust.save();
  });
}
