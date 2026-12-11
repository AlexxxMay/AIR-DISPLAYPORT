/**
 * The desktop panel. Framework-free for a tiny bundle and no reactive overhead
 * in the media path; rendering is a handful of tiny DOM builders re-run only
 * when data changes.
 */
import {
  QUALITY_RU,
  qualityPreset,
  type QualityId,
  type StatsMsg,
  type VcfgMsg,
  FrameAssembler,
  FrameFlags,
  FrameType,
  buildDecoderConfig,
  formatBitrate,
  formatMs,
  ClockSync,
  RateMeter,
  type Control,
} from "../../core/src/index";

interface PeerDto {
  id: string;
  name: string;
  platform: string;
  address: string;
  port?: number;
  paired: boolean;
  lastSeen: number;
}

interface AppInfoDto {
  version: string;
  platform: string;
  arch: string;
  hostname: string;
  deviceId: string;
  deviceName: string;
  lanAddress: string | null;
  port: number;
  displays: Array<{ id: string; label: string; width: number; height: number; scale: number; primary: boolean }>;
  pairedPeers: Array<{ id: string; name: string; platform: string; lastSeen?: number }>;
  encryptedStore: boolean;
  prefs: { quality: QualityId; audio: boolean; mic: boolean; fps: number; cursor: boolean };
  caps: { screenCapture: boolean; systemAudio: { win: boolean; mac: boolean; loopback: boolean }; mic: boolean };
  streaming: boolean;
}

interface AirApi {
  platform: string;
  info(): Promise<AppInfoDto>;
  serverStart(): Promise<{ port: number; code: string; lanAddress: string | null }>;
  serverStop(): Promise<{ ok: boolean }>;
  serverRunning(): Promise<boolean>;
  newCode(): Promise<{ code: string; port: number }>;
  discoveryStart(): Promise<{ ok: boolean }>;
  discoveryStop(): Promise<{ ok: boolean }>;
  peers(): Promise<PeerDto[]>;
  connectPeer(peerId: string): Promise<{ ok: boolean; address?: string; port?: number; token?: string; error?: string }>;
  captureStart(options?: Record<string, unknown>): Promise<{ ok: boolean }>;
  captureStop(): Promise<{ ok: boolean }>;
  setQuality(q: QualityId): Promise<{ ok: boolean }>;
  setAudio(v: boolean): Promise<{ ok: boolean }>;
  setMic(v: boolean): Promise<{ ok: boolean }>;
  rename(name: string): Promise<{ ok: boolean; name: string }>;
  pairList(): Promise<Array<{ id: string; name: string; platform: string; pairedAt: number }>>;
  forget(id: string): Promise<{ ok: boolean }>;
  permissions(): Promise<{ screen: string; microphone: string }>;
  openScreenPermission(): Promise<{ ok: boolean }>;
  askMicPermission(): Promise<{ granted: boolean }>;
  sources(): Promise<Array<{ id: string; name: string; thumbnail: string; isScreen: boolean }>>;
  minimize(): void;
  maximize(): void;
  close(): void;
  sendMedia(chunk: {
    payload: ArrayBuffer;
    type: number;
    flags: number;
    captureTs: number;
    width: number;
    height: number;
  }): void;
  sendControl(msg: unknown): void;
  keyframeNeeded(): void;
  reportViewerStats(stats: unknown): void;
  viewerKeyframe(): void;
  viewerStop(): Promise<{ ok: boolean }>;
  on(channel: string, cb: (payload: any) => void): () => void;
}

declare global {
  interface Window {
    air: AirApi;
  }
}

/**
 * The bridge must exist before any page renders. On Electron the preload has
 * already installed `window.air`; on Android boot-android.ts installs it
 * before importing this module, but the accessor stays lazy so that a
 * platform which loads the bundle in another order still works.
 */
function bridge(): AirApi {
  const api = window.air as AirApi | undefined;
  if (!api) {
    throw new Error("Мост платформы не инициализирован");
  }
  return api;
}

const air: AirApi = new Proxy({} as AirApi, {
  get(_target, prop) {
    const api = bridge() as unknown as Record<string | symbol, unknown>;
    const value = api[prop];
    return typeof value === "function" ? value.bind(api) : value;
  },
});

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

type Page = "connect" | "stream" | "quality" | "devices" | "settings";

const state = {
  page: "connect" as Page,
  info: null as AppInfoDto | null,
  phase: "idle" as string,
  role: null as "host" | "viewer" | null,
  peers: [] as PeerDto[],
  code: "" as string,
  codeFresh: false,
  newCode: "" as string,
  codeInput: "",
  codeError: false,
  searching: false,
  connectedPeer: null as { id: string; name: string; platform: string } | null,
  quality: "auto" as QualityId,
  audio: true,
  mic: false,
  cursor: true,
  fps: 30,
  displayId: null as string | null,
  streaming: false,
  viewerMode: false,
  stats: null as StatsMsg | null,
  captureInfo: null as { codec: string; width: number; height: number; fps: number; bitrate: number; hardware: boolean } | null,
  captureError: "" as string,
  toast: { text: "", kind: "info" as "info" | "err", at: 0 },
  latencyHistory: [] as number[],
  paired: [] as Array<{ id: string; name: string; platform: string; pairedAt: number }>,
  storeEncrypted: true,
  audioLevels: new Uint8Array(22),
  permissions: { screen: "granted", microphone: "granted" },
  busy: false,
  lastError: "",
  onboarding: false,
  onboardingStep: 0,
};

const els = {
  root: document.getElementById("root")!,
  toast: document.getElementById("toast")!,
};

/* ------------------------------------------------------------------ */
/* Icons (inline, ~0 bytes of dependency)                              */
/* ------------------------------------------------------------------ */

const icon = (path: string, size = 18) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;

const ICONS = {
  bridge: icon('<path d="M3 12a9 9 0 0 1 18 0"/><path d="M6 12a6 6 0 0 1 12 0"/><path d="M9 12a3 3 0 0 1 6 0"/><circle cx="12" cy="16" r="1.4"/>'),
  cast: icon('<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>'),
  gauge: icon('<path d="M12 21a9 9 0 1 0-9-9"/><path d="M12 12l5-3"/><circle cx="12" cy="12" r="1.4"/>'),
  devices: icon('<rect x="3" y="4" width="13" height="10" rx="1.6"/><rect x="17" y="9" width="5" height="11" rx="1.4"/><path d="M7 18h5"/>'),
  gear: icon('<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1.11 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z"/>'),
  phone: icon('<rect x="7" y="2.5" width="10" height="19" rx="2.4"/><path d="M10.5 18.5h3"/>', 20),
  desktop: icon('<rect x="2.5" y="4" width="19" height="12.5" rx="2"/><path d="M8 20.5h8"/><path d="M12 16.5v4"/>', 20),
  wifi: icon('<path d="M5 12.5a10 10 0 0 1 14 0"/><path d="M8.2 15.7a5.5 5.5 0 0 1 7.6 0"/><circle cx="12" cy="19" r="1.2"/>'),
  lock: icon('<rect x="4.5" y="10.5" width="15" height="10" rx="2.2"/><path d="M8 10.5V7.6a4 4 0 0 1 8 0v2.9"/>'),
  audio: icon('<path d="M4 9.5v5h3.2L12.5 19V5L7.2 9.5z"/><path d="M16 9a4 4 0 0 1 0 6"/><path d="M18.5 6.5a8 8 0 0 1 0 11"/>'),
  mic: icon('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v3"/>'),
  stop: icon('<rect x="6" y="6" width="12" height="12" rx="2.2"/>'),
  play: icon('<path d="M7.5 4.8l11 7.2-11 7.2z"/>'),
  refresh: icon('<path d="M20 11a8 8 0 1 0-2.3 6"/><path d="M20 5v6h-6"/>'),
  warn: icon('<path d="M12 3.5l9 16h-18z"/><path d="M12 9.5v4.2"/><circle cx="12" cy="16.6" r="0.9"/>'),
  check: icon('<path d="M4 12.5l5 5 11-11"/>'),
  x: icon('<path d="M6 6l12 12M18 6L6 18"/>'),
  minus: icon('<path d="M5 12h14"/>'),
  square: icon('<rect x="5.5" y="5.5" width="13" height="13" rx="1.6"/>'),
  search: icon('<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.4-4.4"/>'),
  fullscreen: icon('<path d="M4 9V4h5"/><path d="M20 9V4h-5"/><path d="M4 15v5h5"/><path d="M20 15v5h-5"/>'),
  qr: icon('<rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="1"/><path d="M14 14h3v3h-3z"/><path d="M20.5 14v2"/><path d="M14 20.5h2"/><path d="M20.5 20.5v.01"/>'),
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const h = (
  tag: string,
  attrs: Record<string, unknown> | null = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElement => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === "class") el.className = String(v);
    else if (k === "html") el.innerHTML = String(v);
    else if (k === "on") {
      for (const [ev, fn] of Object.entries(v as Record<string, EventListener>)) el.addEventListener(ev, fn);
    } else if (k === "dataset") {
      Object.assign(el.dataset, v as Record<string, string>);
    } else if (k in el && k !== "list") {
      (el as unknown as Record<string, unknown>)[k] = v;
    } else {
      el.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return el;
};

const qs = <T extends Element = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);

function toast(text: string, kind: "info" | "err" = "info"): void {
  state.toast = { text, kind, at: Date.now() };
  els.toast.textContent = text;
  els.toast.className = `toast show${kind === "err" ? " err" : ""}`;
  window.clearTimeout((toast as unknown as { t?: number }).t);
  (toast as unknown as { t?: number }).t = window.setTimeout(() => {
    els.toast.className = "toast";
  }, 4200);
}

function platformIcon(p: string): string {
  return p === "android" || p === "ios" ? ICONS.phone : ICONS.desktop;
}

function phasePill(): HTMLElement {
  if (state.streaming) return h("span", { class: "pill live" }, h("i", { class: "dot" }), "Трансляция");
  if (state.phase === "waiting-code") return h("span", { class: "pill warn" }, h("i", { class: "dot" }), "Ожидание кода");
  if (state.phase === "connecting") return h("span", { class: "pill info" }, h("i", { class: "dot" }), "Подключение");
  if (state.phase === "secured") return h("span", { class: "pill info" }, h("i", { class: "dot" }), "Сопряжено");
  if (state.phase === "error") return h("span", { class: "pill err" }, h("i", { class: "dot" }), "Ошибка");
  if (state.searching) return h("span", { class: "pill info" }, h("i", { class: "dot" }), "Поиск моста");
  return h("span", { class: "pill" }, h("i", { class: "dot" }), "Готово");
}

function latencyClass(ms: number): string {
  if (ms <= 0) return "";
  if (ms < 45) return "good";
  if (ms < 90) return "warn";
  return "bad";
}

/* ------------------------------------------------------------------ */
/* Layout                                                              */
/* ------------------------------------------------------------------ */

function render(): void {
  const mac = state.info?.platform === "darwin";
  const retained = ["android", "viewing"].filter((c) => document.body.classList.contains(c));
  document.body.className = `platform-${state.info?.platform ?? "win"} ${retained.join(" ")}`.trim();
  const scrollTop = qs(".main")?.scrollTop ?? 0;

  els.root.replaceChildren(
    h(
      "div",
      { class: "app" },
      renderTitlebar(mac),
      h(
        "div",
        { class: "content" },
        renderSidebar(),
        h("div", { class: "main" }, renderPage()),
      ),
      renderStatusbar(),
    ),
  );
  const main = qs(".main");
  if (main && scrollTop > 0) main.scrollTop = scrollTop;
  if (state.onboarding) els.root.append(renderOnboarding());
}

/**
 * First-run onboarding. Three short steps that explain the only non-obvious
 * idea in the product (the pairing code) and pre-empt the two permission
 * failures that look like bugs.
 */
function renderOnboarding(): HTMLElement {
  const phone = isPhone();
  const steps = [
    {
      title: phone ? "Телефон рядом с компьютером" : "Два устройства в одной Wi-Fi сети",
      text: phone
        ? "AIR-DISPLAYPORT передаёт экран напрямую по Wi-Fi. Проверьте, что телефон и компьютер подключены к одной сети — мобильный интернет не подойдёт."
        : "Компьютер и телефон должны быть в одной подсети. Гостевые сети часто блокируют обнаружение — используйте домашнюю сеть.",
      icon: ICONS.wifi,
    },
    {
      title: "Поиск моста и код",
      text: phone
        ? "Нажмите «Поиск моста» на обоих устройствах. Компьютер покажет шесть цифр — введите их здесь. Это подтверждение, что вы видите оба экрана."
        : "Нажмите «Поиск моста». Когда телефон найдётся, на экране появятся шесть цифр — введите их на телефоне. Код одноразовый и живёт 10 минут.",
      icon: ICONS.bridge,
    },
    {
      title: phone ? "Разрешение на захват экрана" : "Разрешение на запись экрана",
      text: phone
        ? "Android спросит подтверждение при первом старте трансляции. Разрешение действует до конца сессии и показывается в уведомлении."
        : state.info?.platform === "darwin"
          ? "macOS спросит доступ к записи экрана при первом захвате. Выдайте его в Системных настройках и перезапустите приложение — это требование Apple."
          : "Windows выдаст доступ к экрану автоматически при первом захвате. Если появится запрос брандмауэра — разрешите для частных сетей.",
      icon: ICONS.lock,
    },
  ];
  const step = steps[state.onboardingStep] ?? steps[0];
  const last = state.onboardingStep >= steps.length - 1;
  const dots = steps.map((_, i) =>
    h("span", { class: `ob-dot${i === state.onboardingStep ? " on" : ""}` }),
  );
  return h(
    "div",
    { class: "onboarding" },
    h(
      "div",
      { class: "ob-card" },
      h("div", { class: "ob-brand" }, h("span", { class: "dot" }), "AIR-DISPLAYPORT"),
      h("div", { class: "ob-icon", html: step.icon }),
      h("h2", null, step.title),
      h("p", null, step.text),
      h("div", { class: "ob-dots" }, ...dots),
      h(
        "div",
        { class: "btn-row", style: "justify-content:space-between;margin-top:18px" },
        h(
          "button",
          {
            class: "btn ghost",
            on: {
              click: () => {
                if (state.onboardingStep === 0) {
                  state.onboarding = false;
                } else {
                  state.onboardingStep--;
                }
                render();
              },
            },
          },
          state.onboardingStep === 0 ? "Пропустить" : "Назад",
        ),
        h(
          "button",
          {
            class: "btn primary",
            on: {
              click: async () => {
                if (!last) {
                  state.onboardingStep++;
                  render();
                  return;
                }
                state.onboarding = false;
                try {
                  localStorage.setItem("airdp.onboarding", "done");
                } catch {
                  /* storage may be unavailable */
                }
                if (phone) {
                  await (air as unknown as { requestNotifications?: () => Promise<boolean> }).requestNotifications?.();
                }
                render();
              },
            },
          },
          last ? "Начать" : "Далее",
        ),
      ),
    ),
  );
}

function renderTitlebar(mac: boolean): HTMLElement {
  return h(
    "header",
    { class: `titlebar${mac ? " mac" : ""}` },
    h("div", { class: "brand" }, h("span", { class: "dot" }), "AIR-DISPLAYPORT"),
    phasePill(),
    h("div", { class: "spacer" }),
    h(
      "div",
      { class: "btn-row" },
      h(
        "button",
        {
          class: "btn sm ghost",
          on: { click: () => void toggleSearch() },
          title: "Найти мост (Ctrl+Shift+F)",
        },
        h("span", { html: ICONS.search }),
        state.searching ? "Остановить поиск" : "Поиск моста",
      ),
    ),
    h(
      "div",
      { class: "win-buttons" },
      h("button", { on: { click: () => air.minimize() }, title: "Свернуть" }, h("span", { html: ICONS.minus })),
      h("button", { on: { click: () => air.maximize() }, title: "Развернуть" }, h("span", { html: ICONS.square })),
      h("button", { on: { click: () => air.close() }, title: "Закрыть" }, h("span", { html: ICONS.x })),
    ),
  );
}

function renderSidebar(): HTMLElement {
  const nav = (page: Page, glyph: string, label: string, badge?: string): HTMLElement =>
    h(
      "button",
      {
        class: `nav-item${state.page === page ? " active" : ""}`,
        on: { click: () => go(page) },
      },
      h("span", { class: "icon", html: glyph }),
      label,
      badge ? h("span", { class: "badge" }, badge) : null,
    );

  return h(
    "aside",
    { class: "sidebar" },
    nav("connect", ICONS.bridge, "Мост"),
    nav("stream", ICONS.cast, state.viewerMode ? "Приём экрана" : "Трансляция"),
    nav("quality", ICONS.gauge, "Качество"),
    nav("devices", ICONS.devices, "Устройства", state.paired.length ? String(state.paired.length) : undefined),
    nav("settings", ICONS.gear, "Настройки"),
    h(
      "div",
      { class: "sidebar-footer" },
      h("div", { class: "row" }, h("span", null, "Это устройство"), h("span", { class: "val" }, state.info?.deviceName ?? "—")),
      h("div", { class: "row" }, h("span", null, "Адрес"), h("span", { class: "val" }, state.info?.lanAddress ?? "—")),
      h("div", { class: "row" }, h("span", null, "Порт"), h("span", { class: "val" }, String(state.info?.port ?? 47841))),
    ),
  );
}

function renderStatusbar(): HTMLElement {
  const s = state.stats;
  return h(
    "footer",
    { class: "statusbar" },
    h("div", { class: "item" }, h("span", null, "v"), h("b", null, state.info?.version ?? "0.0.1")),
    h("div", { class: "item" }, state.info?.platform === "darwin" ? "macOS" : state.info?.platform === "win32" ? "Windows" : "Linux", h("b", null, state.info?.arch ?? "x64")),
    s
      ? h(
          "div",
          { class: "item" },
          "задержка",
          h("b", null, formatMs(s.latencyMs)),
          "·",
          h("b", null, `${Math.round(s.renderFps)} FPS`),
          "·",
          h("b", null, formatBitrate(s.kbps)),
        )
      : h("div", { class: "item" }, state.searching ? "поиск в локальной сети…" : "ожидание"),
    h("div", { class: "grow" }),
    state.info?.encryptedStore ? h("div", { class: "item" }, h("span", { html: ICONS.lock, style: "width:12px;height:12px" }), "хранилище зашифровано") : null,
  );
}

/* ------------------------------------------------------------------ */
/* Pages                                                               */
/* ------------------------------------------------------------------ */

function renderPage(): HTMLElement {
  switch (state.page) {
    case "connect":
      return renderConnect();
    case "stream":
      return renderStream();
    case "quality":
      return renderQuality();
    case "devices":
      return renderDevices();
    case "settings":
      return renderSettings();
  }
}

/* ---------- bridge / connect ---------- */

function renderConnect(): HTMLElement {
  const peerCount = state.peers.length;
  const waiting = Boolean(state.code);
  return h(
    "div",
    { class: "page" },
    h("h1", null, "Мост"),
    h("p", { class: "sub" }, isPhone()
      ? "Нажмите «Поиск моста» здесь и на компьютере. Устройства должны быть в одной Wi-Fi сети. Затем введите на телефоне код, который покажет компьютер."
      : "Включите поиск на компьютере и на телефоне. Оба устройства должны быть в одной подсети Wi-Fi. Когда устройства увидят друг друга, введите код с одного экрана на другом — и начнётся трансляция без облака и без задержек."),
    state.lastError
      ? h(
          "div",
          { class: "banner err" },
          h("span", { html: ICONS.warn }),
          h("div", { class: "grow" }, state.lastError),
          h("button", { class: "btn sm ghost", on: { click: () => (state.lastError = "", render()) } }, "Скрыть"),
        )
      : null,
    h(
      "div",
      { class: "card" },
      h(
        "div",
        { class: "card-head" },
        h(
          "div",
          { class: "grow" },
          h("h2", null, "Поиск устройства"),
          h("div", { class: "hint" }, "UDP-широковещательный поиск по порту 47840 · код сопряжения действует 10 минут"),
        ),
        h(
          "div",
          { class: "btn-row" },
          h(
            "button",
            { class: "btn primary", on: { click: () => void toggleSearch() } },
            h("span", { html: state.searching ? ICONS.stop : ICONS.search }),
            state.searching ? "Остановить" : "Поиск моста",
          ),
        ),
      ),
      h(
        "div",
        { style: "display:flex;gap:20px;align-items:flex-start" },
        h(
          "div",
          { class: `radar${state.searching ? "" : " idle"}`, style: "flex:0 0 176px" },
          h("div", { class: "sweep" }),
          ...state.peers.slice(0, 5).map((p, i) => {
            const angle = (i * 137.5 * Math.PI) / 180 + 0.4;
            const r = 30 + ((i * 17) % 40);
            return h("div", {
              class: "blip",
              style: `left:${50 + r * Math.cos(angle)}%;top:${50 + r * Math.sin(angle)}%`,
              title: p.name,
            });
          }),
        ),
        h(
          "div",
          { style: "flex:1;min-width:0" },
          peerCount === 0
            ? h(
                "div",
                { class: "empty" },
                state.searching
                  ? "Ищем устройства в локальной сети…\nНа телефоне откройте AIR-DISPLAYPORT и нажмите «Поиск моста»."
                  : "Поиск выключен.\nНажмите «Поиск моста» на этом компьютере и на телефоне.",
              )
            : h("div", { class: "peer-list" }, ...state.peers.map(renderPeerRow)),
        ),
      ),
    ),
    waiting ? renderCodeCard() : null,
    renderHowItWorks(),
  );
}

function renderPeerRow(peer: PeerDto): HTMLElement {
  return h(
    "div",
    { class: "peer" },
    h("div", { class: "avatar", html: platformIcon(peer.platform) }),
    h(
      "div",
      { class: "meta" },
      h("div", { class: "name" }, peer.name),
      h(
        "div",
        { class: "detail" },
        `${peer.platform === "android" ? "Android" : peer.platform === "ios" ? "iOS" : "Компьютер"} · ${peer.address}${peer.paired ? " · сопряжено" : ""}`,
      ),
    ),
    h(
      "div",
      { class: "actions" },
      peer.paired
        ? h("span", { class: "pill live" }, h("i", { class: "dot" }), "доверенное")
        : h("span", { class: "pill" }, "новое"),
      h(
        "button",
        {
          class: "btn sm",
          on: {
            click: () => void choosePeer(peer),
          },
        },
        peer.paired ? "Показывать экран" : "Сопрячь",
      ),
    ),
  );
}

function renderCodeCard(): HTMLElement {
  const groups = [state.code.slice(0, 3), state.code.slice(3, 6)];
  return h(
    "div",
    { class: "card" },
    h(
      "div",
      { class: "card-head" },
      h(
        "div",
        { class: "grow" },
        h("h2", null, "Код сопряжения"),
        h("div", { class: "hint" }, "Введите этот код на телефоне. Код одноразовый и защищает от подключения посторонних."),
      ),
      h(
        "div",
        { class: "btn-row" },
        h(
          "button",
          {
            class: "btn sm",
            on: {
              click: async () => {
                const res = await air.newCode();
                state.code = res.code;
                state.codeFresh = true;
                render();
              },
            },
          },
          h("span", { html: ICONS.refresh }),
          "Новый код",
        ),
      ),
    ),
    h(
      "div",
      { class: "code-box" },
      h(
        "div",
        { class: "code-digits" },
        ...groups.map((grp) => h("div", { class: "grp" }, ...[...grp].map((ch) => h("span", { class: `ch${state.codeFresh ? " fresh" : ""}` }, ch)))),
      ),
      h(
        "div",
        { class: "code-caption" },
        "Откройте AIR-DISPLAYPORT на телефоне → «Мост» → ",
        h("b", null, "введите код"),
        h("br"),
        state.info?.lanAddress ? `Адрес компьютера: ${state.info.lanAddress}:${state.info.port}` : "",
      ),
    ),
  );
}

function renderHowItWorks(): HTMLElement {
  const step = (n: number, title: string, text: string) =>
    h(
      "div",
      { class: "stat" },
      h("div", { class: "k" }, `Шаг ${n}`),
      h("div", { style: "font-weight:600;margin-top:6px;font-size:13px" }, title),
      h("div", { style: "color:var(--text-faint);font-size:12px;margin-top:5px;line-height:1.5" }, text),
    );
  return h(
    "div",
    { class: "card tight" },
    h("h2", { style: "margin:0 0 10px" }, "Как это работает"),
    h(
      "div",
      { class: "grid-3" },
      step(1, "Поиск моста", "Оба устройства ищут друг друга по локальной сети — без интернета и серверов."),
      step(2, "Код", "Одно устройство показывает 6 цифр, другое их вводит. Код подтверждает, что оба экрана рядом."),
      step(3, "Трансляция", "Видео H.264 кодируется аппаратно и идёт напрямую: задержка обычно 35–70 мс."),
    ),
  );
}

/* ---------- stream ---------- */

let assembler: FrameAssembler | null = null;
let decoder: VideoDecoder | null = null;
let audioCtx: AudioContext | null = null;
let audioWorkletReady = false;
let renderedFrames = 0;
let renderFpsWindow = { t: 0, n: 0, fps: 0 };
const clockSync = new ClockSync();
const rateMeter = new RateMeter();
let statsTimer: number | null = null;

function renderStream(): HTMLElement {
  if (state.viewerMode) return renderViewer();
  if (state.streaming) return renderSending();
  return isPhone() ? renderPhoneStreamIdle() : renderStreamIdle();
}

function isPhone(): boolean {
  return state.info?.platform === "android" || state.info?.platform === "ios";
}

/**
 * Phone view: receiving the desktop screen over the native WebSocket path.
 * The phone opens a WS to the desktop's session server using its stored
 * token; media frames land in the same decoder as the desktop viewer uses.
 */
function renderPhoneStreamIdle(): HTMLElement {
  const trusted = state.peers.filter((p) => p.platform !== "android");
  return h(
    "div",
    { class: "page" },
    h("h1", null, "Экран компьютера"),
    h("p", { class: "sub" }, "Выберите компьютер из списка — его экран появится здесь. Работает по той же локальной сети, без облака."),
    trusted.length === 0
      ? h(
          "div",
          { class: "card" },
          h("div", { class: "empty" },
            "Ни одного компьютера не найдено.\nОткройте AIR-DISPLAYPORT на компьютере и нажмите «Поиск моста»."),
          h(
            "div",
            { class: "btn-row", style: "margin-top:12px" },
            h("button", { class: "btn primary block", on: { click: () => go("connect") } }, "Открыть поиск"),
          ),
        )
      : h(
          "div",
          { class: "card" },
          h("h2", null, "Доступные компьютеры"),
          h(
            "div",
            { class: "peer-list" },
            ...trusted.map((peer) =>
              h(
                "div",
                { class: "peer" },
                h("div", { class: "avatar", html: ICONS.desktop }),
                h(
                  "div",
                  { class: "meta" },
                  h("div", { class: "name" }, peer.name),
                  h("div", { class: "detail" }, `${peer.address} · ${peer.paired ? "сопряжено" : "новое"}`),
                ),
                h(
                  "button",
                  {
                    class: "btn sm primary",
                    on: { click: () => void watchPeerOnPhone(peer) },
                  },
                  peer.paired ? "Смотреть" : "Сопрячь",
                ),
              ),
            ),
          ),
        ),
    h(
      "div",
      { class: "card" },
      h("h2", null, "Передавать с телефона"),
      h("div", { class: "hint", style: "margin:4px 0 12px" }, "Показывать экран телефона на компьютере."),
      h(
        "button",
        {
          class: "btn block",
          on: {
            click: async () => {
              const desktop = state.peers.find((p) => p.platform !== "android");
              if (!desktop) {
                toast("Сначала найдите компьютер", "err");
                return;
              }
              await air.captureStart({ host: desktop.address, port: desktop.port, quality: state.quality, audio: true });
              state.streaming = true;
              state.role = "host";
              state.page = "stream";
              render();
            },
          },
        },
        h("span", { html: ICONS.cast }),
        "Транслировать экран телефона",
      ),
    ),
  );
}

async function watchPeerOnPhone(peer: PeerDto): Promise<void> {
  const target = await air.connectPeer(peer.id);
  if (!target.ok || !target.address) {
    toast(target.error ?? "Компьютер не отвечает", "err");
    return;
  }
  if (!target.token) {
    toast("Сначала сопрягите устройства через код", "err");
    go("connect");
    return;
  }
  startViewer(peer, target);
}

function renderStreamIdle(): HTMLElement {
  return h(
    "div",
    { class: "page" },
    h("h1", null, "Трансляция"),
    h(
      "p",
      { class: "sub" },
      "Выберите, что показывать на телефоне. Экран передаётся с аппаратным кодированием H.264: картинка и звук идут напрямую по Wi-Fi.",
    ),
    h(
      "div",
      { class: "stream-shell" },
      h(
        "div",
        { class: "idle-stage" },
        h("span", { class: "glyph", html: ICONS.cast }),
        h("div", { style: "font-size:15px;color:var(--text);font-weight:600" }, "Пока ничего не передаётся"),
        h("div", null, "Сначала найдите телефон в разделе «Мост», затем вернитесь сюда."),
        h(
          "div",
          { class: "btn-row", style: "margin-top:8px" },
          h("button", { class: "btn", on: { click: () => go("connect") } }, h("span", { html: ICONS.bridge }), "Открыть мост"),
          h(
            "button",
            {
              class: "btn primary",
              on: {
                click: async () => {
                  // A raw capture without a peer has nowhere to send frames;
                  // ask the bridge to capture *and* wait for a phone instead.
                  await air.captureStart({
                    quality: state.quality,
                    audio: state.audio,
                    mic: state.mic,
                    fps: state.fps,
                    displayId: state.displayId ?? undefined,
                    awaitPeer: true,
                  });
                  state.streaming = true;
                  state.role = "host";
                  if (!state.code) {
                    const res = await air.serverStart();
                    state.code = res.code;
                    state.phase = "waiting-code";
                  }
                  toast("Трансляция включена. Ожидаем сопряжение…");
                  render();
                },
              },
            },
            h("span", { html: ICONS.play }),
            "Начать трансляцию",
          ),
        ),
      ),
    ),
    state.captureError
      ? h("div", { class: "banner err", style: "margin-top:16px" }, h("span", { html: ICONS.warn }), h("div", { class: "grow" }, state.captureError))
      : null,
    renderStreamOptions(),
  );
}

function renderSending(): HTMLElement {
  const info = state.captureInfo;
  return h(
    "div",
    { class: "page" },
    h("h1", null, "Экран передаётся"),
    h(
      "p",
      { class: "sub" },
      state.connectedPeer ? `Получатель: ${state.connectedPeer.name}` : "Ожидаем подключения телефона — введите код на телефоне.",
    ),
    h(
      "div",
      { class: "stream-shell" },
      h(
        "div",
        { class: "idle-stage" },
        h("span", { class: "glyph", html: ICONS.cast, style: "color:var(--accent)" }),
        h("div", { style: "font-size:15px;color:var(--text);font-weight:600" }, "Идёт передача изображения"),
        h(
          "div",
          null,
          info
            ? `${info.width}×${info.height} · ${info.hardware ? "аппаратный" : "программный"} кодек · ${info.codec}`
            : "Подготовка энкодера…",
        ),
        h(
          "div",
          { class: "btn-row", style: "margin-top:10px" },
          h(
            "button",
            {
              class: "btn danger",
              on: async () => {
                await air.captureStop();
                state.streaming = false;
                state.phase = state.code ? "waiting-code" : "idle";
                toast("Трансляция остановлена");
                render();
              },
            },
            h("span", { html: ICONS.stop }),
            "Остановить",
          ),
        ),
      ),
      renderHud(),
    ),
    renderStreamOptions(),
  );
}

function renderHud(): HTMLElement | null {
  const s = state.stats;
  if (!s) return null;
  return h(
    "div",
    { class: "stream-overlay visible" },
    h(
      "div",
      { class: "hud" },
      h("span", { class: `chip ${latencyClass(s.latencyMs)}` }, "задержка ", h("b", null, formatMs(s.latencyMs))),
      h("span", { class: "chip" }, "fps ", h("b", null, String(Math.round(s.fps)))),
      h("span", { class: "chip" }, "поток ", h("b", null, formatBitrate(s.kbps))),
      h("span", { class: "chip" }, "буфер ", h("b", null, formatMs(s.bufferMs))),
      s.dropped > 0 ? h("span", { class: "chip" }, "дроп ", h("b", null, String(s.dropped))) : null,
    ),
  );
}

function renderStreamOptions(): HTMLElement {
  return h(
    "div",
    { class: "card" },
    h("h2", null, "Параметры передачи"),
    h(
      "div",
      { class: "row" },
      h("div", { class: "grow" }, h("div", { class: "label" }, "Качество"), h("div", { class: "desc" }, QUALITY_RU[state.quality])),
      h(
        "select",
        {
          value: state.quality,
          on: {
            change: async (e: Event) => {
              const q = (e.target as HTMLSelectElement).value as QualityId;
              state.quality = q;
              await air.setQuality(q);
              render();
            },
          },
        },
        ...(["auto", "low", "medium", "high", "ultra"] as QualityId[]).map((q) =>
          h("option", { value: q, selected: q === state.quality }, QUALITY_RU[q]),
        ),
      ),
    ),
    h(
      "div",
      { class: "row" },
      h(
        "div",
        { class: "grow" },
        h("div", { class: "label" }, "Звук компьютера"),
        h(
          "div",
          { class: "desc" },
          state.info?.platform === "darwin"
            ? "macOS не отдаёт системный звук без драйвера. Включите микрофон — он звучит всегда."
            : "Системный звук через WASAPI loopback (Windows) передаётся вместе с видео.",
        ),
      ),
      h("div", {
        class: `switch${state.audio ? " on" : ""}`,
        on: {
          click: async () => {
            state.audio = !state.audio;
            await air.setAudio(state.audio);
            render();
          },
        },
      }),
    ),
    h(
      "div",
      { class: "row" },
      h("div", { class: "grow" }, h("div", { class: "label" }, "Микрофон"), h("div", { class: "desc" }, "Голос передаётся вместе с изображением.")),
      h("div", {
        class: `switch${state.mic ? " on" : ""}`,
        on: {
          click: async () => {
            if (!state.mic && state.info?.platform === "darwin") await air.askMicPermission();
            state.mic = !state.mic;
            await air.setMic(state.mic);
            render();
          },
        },
      }),
    ),
    h(
      "div",
      { class: "row" },
      h("div", { class: "grow" }, h("div", { class: "label" }, "Показывать курсор"), h("div", { class: "desc" }, "Курсор мыши на передаваемом экране.")),
      h("div", {
        class: `switch${state.cursor ? " on" : ""}`,
        on: {
          click: async () => {
            state.cursor = !state.cursor;
            await air.captureStart({ cursor: state.cursor });
            render();
          },
        },
      }),
    ),
    state.info && state.info.displays.length > 1
      ? h(
          "div",
          { class: "row" },
          h("div", { class: "grow" }, h("div", { class: "label" }, "Дисплей"), h("div", { class: "desc" }, "Какой монитор показывать на телефоне.")),
          h(
            "select",
            {
              value: state.displayId ?? "",
              on: {
                change: (e: Event) => {
                  const v = (e.target as HTMLSelectElement).value;
                  state.displayId = v || null;
                  void air.captureStart({ displayId: v || undefined });
                  render();
                },
              },
            },
            h("option", { value: "" }, "Основной"),
            ...state.info.displays.map((d) => h("option", { value: d.id, selected: d.id === state.displayId }, d.label)),
          ),
        )
      : null,
  );
}

/* ---------- viewer (desktop watches a phone) ---------- */

function renderViewer(): HTMLElement {
  return h(
    "div",
    { class: "page" },
    h("h1", null, "Приём экрана телефона"),
    h("p", { class: "sub" }, state.connectedPeer ? `Трансляция с ${state.connectedPeer.name}` : "Подключение…"),
    h(
      "div",
      { class: "stream-shell" },
      h("canvas", { id: "viewer-canvas", width: 1280, height: 720 }),
      renderHud(),
    ),
    h(
      "div",
      { class: "btn-row", style: "margin-top:14px" },
      h(
        "button",
        {
          class: "btn danger",
          on: {
            click: async () => {
              if (isPhone()) await air.captureStop();
              else await air.viewerStop();
              disconnectViewer();
              document.body.classList.remove("viewing");
              state.viewerMode = false;
              state.streaming = false;
              render();
            },
          },
        },
        h("span", { html: ICONS.stop }),
        "Завершить",
      ),
      h(
        "button",
        {
          class: "btn",
          on: {
            click: () => {
              air.sendControl({ t: "keyframe" });
              toast("Запрошен ключевой кадр");
            },
          },
        },
        "Запросить ключевой кадр",
      ),
    ),
  );
}

/* ---------- quality ---------- */

function renderQuality(): HTMLElement {
  const display = state.info?.displays.find((d) => d.id === state.displayId) ?? state.info?.displays.find((d) => d.primary);
  const w = display?.width ?? 1920;
  const hpx = display?.height ?? 1080;
  return h(
    "div",
    { class: "page" },
    h("h1", null, "Качество"),
    h(
      "p",
      { class: "sub" },
      "Меньше разрешение и ниже частота кадров — меньше задержка. Авторежим подстраивает битрейт под реальную пропускную способность Wi-Fi.",
    ),
    h(
      "div",
      { class: "card" },
      h(
        "div",
        { class: "quality" },
        ...(["low", "medium", "high", "ultra", "auto"] as QualityId[]).map((q) => {
          const preset = qualityPreset(q, w, hpx);
          const pct = q === "low" ? 20 : q === "medium" ? 45 : q === "high" ? 70 : q === "ultra" ? 100 : 55;
          return h(
            "button",
            {
              class: `q-opt${state.quality === q ? " on" : ""}`,
              on: {
                click: async () => {
                  state.quality = q;
                  await air.setQuality(q);
                  render();
                },
              },
            },
            h("div", { class: "qt" }, q === "auto" ? "Авто" : q === "low" ? "Низкое" : q === "medium" ? "Среднее" : q === "high" ? "Высокое" : "Ультра"),
            h("div", { class: "qm" }, `${preset.width}×${preset.height}`),
            h("div", { class: "qm" }, `${preset.fps} к/с · ${formatBitrate(preset.bitrate / 1000)}`),
            h("div", { class: "qbar" }, h("i", { style: `width:${pct}%` })),
          );
        }),
      ),
      h(
        "div",
        { style: "margin-top:16px;color:var(--text-faint);font-size:12.5px;line-height:1.6" },
        "Ориентир задержки: Низкое ≈ 25–40 мс, Среднее ≈ 35–55 мс, Высокое ≈ 45–70 мс, Ультра ≈ 60–100 мс на Wi-Fi 5. " +
          "При потере кадров приложение автоматически снижает битрейт (только в режиме «Авто»).",
      ),
    ),
  );
}

/* ---------- devices ---------- */

function renderDevices(): HTMLElement {
  return h(
    "div",
    { class: "page" },
    h("h1", null, "Устройства"),
    h("p", { class: "sub" }, "Сопряжённые устройства подключаются одним нажатием без кода. Токен доступа хранится только здесь."),
    h(
      "div",
      { class: "card" },
      h(
        "div",
        { class: "card-head" },
        h("div", { class: "grow" }, h("h2", null, "Сопряжённые")),
        h(
          "button",
          {
            class: "btn sm",
            on: {
              click: async () => {
                state.paired = await air.pairList();
                state.peers = await air.peers();
                render();
              },
            },
          },
          h("span", { html: ICONS.refresh }),
          "Обновить",
        ),
      ),
      state.paired.length === 0
        ? h("div", { class: "empty" }, "Пока никого нет. Сопрягите телефон через раздел «Мост».")
        : h(
            "div",
            { class: "peer-list" },
            ...state.paired.map((p) =>
              h(
                "div",
                { class: "peer" },
                h("div", { class: "avatar", html: platformIcon(p.platform) }),
                h(
                  "div",
                  { class: "meta" },
                  h("div", { class: "name" }, p.name),
                  h("div", { class: "detail" }, `${p.platform === "android" ? "Android" : "Компьютер"} · сопряжено ${new Date(p.pairedAt).toLocaleDateString("ru-RU")}`),
                ),
                h(
                  "div",
                  { class: "actions" },
                  h(
                    "button",
                    {
                      class: "btn sm danger",
                      on: {
                        click: async () => {
                          await air.forget(p.id);
                          state.paired = await air.pairList();
                          toast(`Устройство ${p.name} отвязано`);
                          render();
                        },
                      },
                    },
                    "Забыть",
                  ),
                ),
              ),
            ),
          ),
    ),
    renderChecklistCard(),
  );
}

function renderChecklistCard(): HTMLElement {
  const check = (ok: boolean, label: string, detail: string) =>
    h(
      "div",
      { class: "row" },
      h("span", { html: ok ? ICONS.check : ICONS.warn, style: ok ? "color:var(--accent)" : "color:var(--warn)" }),
      h("div", { class: "grow" }, h("div", { class: "label" }, label), h("div", { class: "desc" }, detail)),
    );
  return h(
    "div",
    { class: "card" },
    h("h2", null, "Проверка окружения"),
    check(true, "Сетевое обнаружение", `Порт UDP 47840 · сессионный порт TCP ${state.info?.port ?? 47841}`),
    check(
      state.permissions.screen === "granted",
      "Доступ к экрану",
      state.info?.platform === "darwin"
        ? "macOS: Системные настройки → Защита и безопасность → Запись экрана"
        : "Разрешение выдаётся автоматически при первом захвате",
    ),
    check(true, "Аппаратный кодек", state.captureInfo ? `Активен ${state.captureInfo.codec}` : "H.264 (VideoToolbox / Media Foundation)"),
    state.info?.platform === "darwin"
      ? check(false, "Системный звук (macOS)", "Требуется виртуальное аудиоустройство, например BlackHole. Микрофон работает без него.")
      : null,
    state.info?.platform === "darwin"
      ? h(
          "div",
          { class: "btn-row", style: "margin-top:12px" },
          h("button", { class: "btn sm", on: { click: () => void air.openScreenPermission() } }, "Открыть настройки записи экрана"),
        )
      : null,
  );
}

/* ---------- settings ---------- */

function renderSettings(): HTMLElement {
  return h(
    "div",
    { class: "page" },
    h("h1", null, "Настройки"),
    h("p", { class: "sub" }, "Имя устройства видно второму участнику при сопряжении."),
    h(
      "div",
      { class: "card" },
      h(
        "div",
        { class: "card-head" },
        h("div", { class: "grow" }, h("h2", null, "Это устройство")),
      ),
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, h("div", { class: "label" }, "Имя"), h("div", { class: "desc" }, "Отображается на телефоне")),
        h("input", {
          type: "text",
          value: state.info?.deviceName ?? "",
          style: "width:240px",
          on: {
            change: async (e: Event) => {
              const name = (e.target as HTMLInputElement).value;
              const res = await air.rename(name);
              if (state.info) state.info.deviceName = res.name;
              toast("Имя сохранено");
            },
          },
        }),
      ),
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, h("div", { class: "label" }, "Идентификатор"), h("div", { class: "desc" }, "Для сопряжения и доверия между устройствами")),
        h("span", { class: "code-chip" }, state.info?.deviceId ?? "—"),
      ),
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, h("div", { class: "label" }, "Локальный адрес"), h("div", { class: "desc" }, "IP в вашей Wi-Fi сети")),
        h("span", { class: "code-chip" }, `${state.info?.lanAddress ?? "—"}:${state.info?.port ?? 47841}`),
      ),
    ),
    h(
      "div",
      { class: "card" },
      h("h2", null, "Безопасность"),
      h(
        "div",
        { class: "row" },
        h(
          "div",
          { class: "grow" },
          h("div", { class: "label" }, "Хранилище ключей"),
          h("div", { class: "desc" }, state.storeEncrypted ? "Зашифровано средствами ОС (DPAPI / Keychain)" : "Файл 0600 без шифрования ОС"),
        ),
        h("span", { class: `pill ${state.storeEncrypted ? "live" : "warn"}` }, h("i", { class: "dot" }), state.storeEncrypted ? "зашифровано" : "открытый файл"),
      ),
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, h("div", { class: "label" }, "Протокол сессии"), h("div", { class: "desc" }, "HMAC-SHA256 с одноразовым nonce, токен на устройство")),
        h("span", { class: "code-chip" }, "v1"),
      ),
    ),
    isPhone() ? renderPhoneTips() : null,
    h(
      "div",
      { class: "card" },
      h("h2", null, "О приложении"),
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, h("div", { class: "label" }, "AIR-DISPLAYPORT")),
        h("span", { class: "code-chip" }, `v${state.info?.version ?? "0.0.1"}`),
      ),
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, h("div", { class: "label" }, "Сборка"), h("div", { class: "desc" }, "Электрон · WebCodecs · H.264 / Opus")),
        h("span", { class: "code-chip" }, processArchLabel()),
      ),
    ),
  );
}

function renderPhoneTips(): HTMLElement {
  return h(
    "div",
    { class: "card" },
    h("h2", null, "Телефон"),
    h(
      "div",
      { class: "row" },
      h("div", { class: "grow" }, h("div", { class: "label" }, "Wi-Fi"), h("div", { class: "desc" }, "Оба устройства должны быть в одной сети. Мобильный интернет не используется.")),
      h("button", { class: "btn sm", on: { click: () => (air as unknown as { openWifiSettings?: () => void }).openWifiSettings?.() } }, "Wi-Fi"),
    ),
    h(
      "div",
      { class: "row" },
      h("div", { class: "grow" }, h("div", { class: "label" }, "Не гасить экран во время трансляции"), h("div", { class: "desc" }, "Полезно, когда телефон показывает чужой экран.")),
      h("div", {
        class: "switch on",
        on: { click: () => (air as unknown as { keepScreenOn?: (v: boolean) => void }).keepScreenOn?.(true) },
      }),
    ),
    h(
      "div",
      { class: "row" },
      h("div", { class: "grow" }, h("div", { class: "label" }, "Уведомления"), h("div", { class: "desc" }, "Нужны, чтобы трансляция не прерывалась в фоне.")),
      h("button", { class: "btn sm", on: { click: () => void (air as unknown as { requestNotifications?: () => Promise<boolean> }).requestNotifications?.() } }, "Разрешить"),
    ),
  );
}

function processArchLabel(): string {
  return `${state.info?.platform ?? "win32"} · ${state.info?.arch ?? "x64"}`;
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

function go(page: Page): void {
  state.page = page;
  render();
}

async function toggleSearch(): Promise<void> {
  if (state.searching) {
    await air.discoveryStop();
    state.searching = false;
    state.peers = [];
    state.phase = state.streaming ? "secured" : "idle";
    render();
    return;
  }
  state.busy = true;
  try {
    // Only the desktop hosts a session server and shows a pairing code. The
    // phone purely probes the LAN (the desktop answers with its port).
    if (!isPhone() && !state.code) {
      const res = await air.serverStart();
      state.code = res.code;
    }
    await air.discoveryStart();
    state.searching = true;
    state.phase = isPhone() ? "searching" : "waiting-code";
    render();
  } catch (e) {
    toast(`Не удалось начать поиск: ${(e as Error).message}`, "err");
  } finally {
    state.busy = false;
  }
}

async function choosePeer(peer: PeerDto): Promise<void> {
  state.connectedPeer = { id: peer.id, name: peer.name, platform: peer.platform };
  if (peer.paired) {
    // Trusted device: switch to viewer mode and dial it directly.
    const target = await air.connectPeer(peer.id);
    if (!target.ok) {
      toast(target.error ?? "Ошибка подключения", "err");
      return;
    }
    startViewer(peer, target);
    return;
  }
  // New device: it must type our code. Point the user at it.
  if (!state.code) {
    const res = await air.serverStart();
    state.code = res.code;
  }
  state.phase = "waiting-code";
  toast(`Код показан. Введите его на ${peer.name}.`);
  render();
}

function startViewer(peer: PeerDto, target: { address?: string; port?: number; token?: string }): void {
  if (isPhone()) document.body.classList.add("viewing");
  state.viewerMode = true;
  state.streaming = true;
  state.role = "viewer";
  state.phase = "secured";
  state.page = "stream";
  render();
  if (isPhone()) {
    // The phone cannot open ws:// from an https:// page; StreamService does it
    // natively and streams frames back as "media" events.
    const phoneAir = air as unknown as {
      startViewing?: (t: { host: string; port: number; id?: string; token?: string; quality?: string }) => void;
    };
    phoneAir.startViewing?.({
      host: target.address as string,
      port: target.port ?? 47841,
      id: peer.id,
      token: target.token,
      quality: state.quality,
    });
    assembler = new FrameAssembler(8);
    toast(`Запрошен экран ${peer.name}`);
    return;
  }
  // On the desktop the main process owns the socket and forwards fragments;
  // they arrive on the "media:binary" channel below.
  assembler = new FrameAssembler(8);
  toast(`Запрошен экран ${peer.name}`);
}

/* ------------------------------------------------------------------ */
/* Viewer media pipeline                                               */
/* ------------------------------------------------------------------ */

let viewerSocket: WebSocket | null = null;

function onViewerBinary(data: Uint8Array): void {
  rateMeter.addBytes(data.byteLength);
  if (!assembler) assembler = new FrameAssembler(8);
  const result = assembler.push(data);
  if (!result) return;
  const { header, payload } = result;
  if (header.type === FrameType.Video) {
    if (!decoder || decoder.state !== "configured") return;
    try {
      const chunk = new EncodedVideoChunk({
        type: header.flags & FrameFlags.Keyframe ? "key" : "delta",
        timestamp: header.captureTs * 1000,
        data: payload,
      });
      decoder.decode(chunk);
    } catch {
      requestKeyframe();
    }
  } else if (header.type === FrameType.Audio) {
    enqueueAudio(payload, header.captureTs);
  } else if (header.type === FrameType.Pcm) {
    enqueuePcm(new Float32Array(payload.slice().buffer), header.captureTs);
  }
}

function requestKeyframe(): void {
  if (viewerSocket && viewerSocket.readyState === WebSocket.OPEN) {
    viewerSocket.send(JSON.stringify({ t: "keyframe" }));
    return;
  }
  air.viewerKeyframe();
}

function setupDecoder(cfg: VcfgMsg): void {
  const description = cfg.description ? base64ToBytes(cfg.description) : undefined;
  if (decoder && decoder.state !== "closed") {
    try {
      decoder.close();
    } catch {
      /* noop */
    }
  }
  decoder = new VideoDecoder({
    output: (frame) => {
      renderedFrames++;
      const now = performance.now();
      if (now - renderFpsWindow.t > 1000) {
        renderFpsWindow.fps = (renderFpsWindow.n * 1000) / (now - renderFpsWindow.t);
        renderFpsWindow = { t: now, n: 0, fps: renderFpsWindow.fps };
      }
      renderFpsWindow.n++;
      drawFrame(frame);
      frame.close();
      const delay = clockSync.isSynced ? clockSync.delayOf(frame.timestamp / 1000, now) : 0;
      if (delay > 0 && state.stats) state.stats.bufferMs = Math.round(delay);
    },
    error: () => requestKeyframe(),
  });
  try {
    decoder.configure(buildDecoderConfig({ codec: cfg.codec, width: cfg.width, height: cfg.height, description, annexb: cfg.annexb }));
  } catch {
    toast("Этот кодек не поддерживается", "err");
  }
}

function drawFrame(frame: VideoFrame): void {
  const canvas = document.querySelector<HTMLCanvasElement>("#viewer-canvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
  if (!ctx) return;
  if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
    canvas.width = frame.displayWidth;
    canvas.height = frame.displayHeight;
  }
  ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
}

function setupAudio(cfg: { codec: string; sampleRate: number; channels: number }): void {
  audioCtx = audioCtx ?? new AudioContext({ sampleRate: cfg.sampleRate, latencyHint: "interactive" });
  void audioCtx.resume();
  void audioWorkletReady;
}

let audioDecoder: AudioDecoder | null = null;

function enqueueAudio(payload: Uint8Array, tsMs: number): void {
  if (!audioCtx) return;
  if (!audioDecoder) {
    audioDecoder = new AudioDecoder({
      output: (data) => playAudioData(data),
      error: () => undefined,
    });
    audioDecoder.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 2 });
  }
  try {
    audioDecoder.decode(
      new EncodedAudioChunk({ type: "key", timestamp: tsMs * 1000, data: payload.slice() }),
    );
  } catch {
    /* drop */
  }
}

function playAudioData(data: AudioData): void {
  if (!audioCtx) {
    data.close();
    return;
  }
  const channels = data.numberOfChannels;
  const frames = data.numberOfFrames;
  const buffer = audioCtx.createBuffer(channels, frames, data.sampleRate);
  for (let ch = 0; ch < channels; ch++) {
    const dst = new Float32Array(frames);
    data.copyTo(dst, { planeIndex: ch, format: "f32-planar" });
    buffer.copyToChannel(dst, ch);
  }
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(audioCtx.destination);
  src.start();
  data.close();
}

function enqueuePcm(samples: Float32Array, _tsMs: number): void {
  if (!audioCtx) return;
  const frames = samples.length / 2;
  const buffer = audioCtx.createBuffer(2, frames, 48000);
  const l = new Float32Array(frames);
  const r = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    l[i] = samples[i * 2];
    r[i] = samples[i * 2 + 1];
  }
  buffer.copyToChannel(l, 0);
  buffer.copyToChannel(r, 1);
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(audioCtx.destination);
  src.start();
}

function disconnectViewer(): void {
  if (statsTimer) window.clearInterval(statsTimer);
  statsTimer = null;
  viewerSocket?.close();
  viewerSocket = null;
  try {
    decoder?.close();
  } catch {
    /* noop */
  }
  decoder = null;
  assembler = null;
}

function updateLiveHud(): void {
  if (state.page !== "stream") return;
  const overlay = qs(".stream-overlay");
  if (overlay && state.stats) {
    overlay.innerHTML = "";
    overlay.append(
      h(
        "div",
        { class: "hud" },
        h("span", { class: `chip ${latencyClass(state.stats.latencyMs)}` }, "задержка ", h("b", null, formatMs(state.stats.latencyMs))),
        h("span", { class: "chip" }, "fps ", h("b", null, String(Math.round(state.stats.renderFps)))),
        h("span", { class: "chip" }, "поток ", h("b", null, formatBitrate(state.stats.kbps))),
        h("span", { class: "chip" }, "дроп ", h("b", null, String(state.stats.dropped))),
      ),
    );
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

air.on("discovery:peers", (payload: { peers: PeerDto[]; running: boolean }) => {
  state.peers = payload.peers;
  state.searching = payload.running;
  if (state.page === "connect") render();
  else if (state.searching) {
    // keep the sidebar badge live
  }
});

air.on("session:phase", (payload: { phase: string; code?: string; port?: number; detail?: string }) => {
  state.phase = payload.phase;
  if (payload.code) {
    state.code = payload.code;
    state.codeFresh = true;
  }
  if (payload.phase === "waiting-code" && payload.code) state.codeFresh = true;
  render();
  setTimeout(() => {
    state.codeFresh = false;
  }, 400);
});

air.on("session:auth-ok", (payload: { device: { id: string; name: string; platform: string } }) => {
  state.connectedPeer = payload.device;
  state.phase = "secured";
  state.streaming = true;
  state.role = "host";
  state.page = "stream";
  toast(`${payload.device.name} подключён`);
  render();
});

air.on("session:closed", () => {
  state.streaming = false;
  state.connectedPeer = null;
  state.stats = null;
  state.phase = state.code ? "waiting-code" : "idle";
  render();
});

air.on("session:stats", (payload: StatsMsg) => {
  state.stats = payload;
  if (!state.viewerMode && payload?.renderFps > 0) enterViewerMode();
  updateLiveHud();
});

air.on("session:error", (message: string) => {
  state.lastError = message;
  toast(message, "err");
  render();
});

air.on("stream:started", () => {
  state.streaming = true;
  render();
});

air.on("stream:stopped", () => {
  state.streaming = false;
  render();
});

air.on("capture:ready", (info: { codec: string; width: number; height: number; fps: number; bitrate: number; hardware: boolean }) => {
  state.captureInfo = info;
  state.captureError = "";
  if (state.page === "stream") render();
});

air.on("capture:error", (message: string) => {
  state.captureError = message;
  toast(message, "err");
  if (state.page === "stream") render();
});

/**
 * Any peer media implies a viewer session: a phone that pushes its screen
 * never sends a "start" control message, so vcfg/stats/media are what tell us
 * the stream is live.
 */
function enterViewerMode(): void {
  if (state.viewerMode) return;
  state.viewerMode = true;
  state.streaming = true;
  state.role = "viewer";
  state.phase = "secured";
  state.page = "stream";
  assembler = new FrameAssembler(8);
  if (isPhone()) document.body.classList.add("viewing");
  render();
}

air.on("session:control", (msg: Control) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.t === "vcfg") {
    enterViewerMode();
    setupDecoder(msg);
    return;
  }
  if (msg.t === "acfg") {
    setupAudio(msg);
    return;
  }
  if (msg.t === "stop") {
    state.viewerMode = false;
    state.streaming = false;
    disconnectViewer();
    render();
  }
});

air.on("media:binary", (data: ArrayBuffer | Uint8Array) => {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  enterViewerMode();
  onViewerBinary(bytes);
});

air.on("viewer:started", (payload: { peer?: { name?: string } }) => {
  enterViewerMode();
  toast(payload?.peer?.name ? `Экран ${payload.peer.name} на связи` : "Экран телефона на связи");
});

air.on("viewer:stopped", () => {
  state.viewerMode = false;
  state.streaming = false;
  disconnectViewer();
  render();
});

air.on("media:viewer-init", () => undefined);

air.on("app:hidden", () => toast("Приложение работает в трее — трансляция продолжается"));

async function boot(): Promise<void> {
  state.info = await air.info();
  state.quality = state.info.prefs.quality;
  state.audio = state.info.prefs.audio;
  state.mic = state.info.prefs.mic;
  state.fps = state.info.prefs.fps;
  state.cursor = state.info.prefs.cursor;
  state.storeEncrypted = state.info.encryptedStore;
  state.paired = await air.pairList();
  try {
    state.permissions = await air.permissions();
  } catch {
    /* noop */
  }
  const running = await air.serverRunning();
  if (running) {
    state.phase = "waiting-code";
  }
  let seenOnboarding = false;
  try {
    seenOnboarding = localStorage.getItem("airdp.onboarding") === "done";
  } catch {
    /* private mode */
  }
  state.onboarding = !seenOnboarding;
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.shiftKey && (e.key === "F" || e.key === "f")) {
      e.preventDefault();
      void toggleSearch();
    }
  });
  render();
}

void boot().catch((err) => {
  document.body.textContent = `Не удалось запустить интерфейс: ${String(err)}`;
});

/* Light global ticker for the HUD (stats arrive once per second). */
window.setInterval(() => {
  if (state.page === "stream" && state.streaming) {
    const s = state.stats;
    if (s) {
      const el = qs(".stream-overlay .chip b");
      if (el) el.textContent = formatMs(s.latencyMs);
    }
  }
  if (!state.searching && state.peers.length > 0) {
    state.peers = [];
    if (state.page === "connect") render();
  }
}, 1500);
