/**
 * Client side of a session — used by the phone (viewer of a desktop screen)
 * and by the desktop when it views a phone camera/screen.
 *
 * State machine:
 *   hello -> (paired) auth -> auth-ok      |  (new) verify -> verify-ok
 * Both paths converge on `secured`, after which start/stop/stats flow.
 */
import { type CodecCaps, type Control, type HelloMsg, decodeControl } from "./protocol";
import { authMac, authOkMac, pairMac, safeEqual } from "./pairing";
import type { SessionTransport } from "./transport";

export type ClientPhase = "connecting" | "handshake" | "waiting-code" | "secured" | "closed" | "error";

export interface ClientEvents {
  phase: (phase: ClientPhase, detail?: string) => void;
  control: (msg: Control) => void;
  binary: (data: Uint8Array) => void;
  close: (reason: string) => void;
  error: (message: string) => void;
}

export interface ClientOptions {
  deviceId: string;
  deviceName: string;
  platform: "desktop" | "android" | "ios" | "web";
  proto: number;
  caps: CodecCaps;
  /** Stored pair token for silent auth, if the peer is trusted. */
  token?: string;
  /** Pairing code typed by the user when no token exists. */
  pairCode?: string;
  /**
   * When true, the client stays connected and waits for a code to be supplied
   * via `retryPairCode` (phone flow). When false and no token/pairCode exists,
   * the client reports `waiting-code` and the UI takes over.
   */
  allowInteractivePairing?: boolean;
  appVersion?: string;
}

export interface ClientResult {
  secured: boolean;
  token?: string;
  certFp?: string;
  peerDeviceId?: string;
  phase: ClientPhase;
  error?: string;
}

/**
 * Runs the handshake over an already-open transport.
 * Resolves once `secured` (true) or on failure. Media events keep flowing
 * through `events.control` / `events.binary` afterwards.
 */
export class SessionClient {
  private nonce = "";
  private offsetMs = 0;
  private secured = false;
  private closed = false;

  constructor(
    private transport: SessionTransport,
    private options: ClientOptions,
    private events: ClientEvents,
  ) {}

  get isSecured(): boolean {
    return this.secured;
  }

  get clockOffset(): number {
    return this.offsetMs;
  }

  /** Send hello and drive the handshake. */
  start(): void {
    this.transport.send(this.hello());
  }

  /** Send a control message once secured. */
  send(msg: Control): void {
    if (!this.secured) return;
    this.transport.send(msg);
  }

  get transportRef(): SessionTransport {
    return this.transport;
  }

  private hello(): HelloMsg {
    return {
      t: "hello",
      proto: this.options.proto,
      dev: {
        id: this.options.deviceId,
        name: this.options.deviceName,
        platform: this.options.platform,
        proto: this.options.proto,
        app: this.options.appVersion,
      },
      caps: this.options.caps,
    };
  }

  /** Handles a decoded control message; returns true when the handshake is finished. */
  async onControl(msg: Control): Promise<boolean> {
    switch (msg.t) {
      case "hello-ack": {
        if (msg.proto !== this.options.proto) {
          this.events.error("Версии протокола не совпадают");
          this.transport.close(4004, "proto mismatch");
          return true;
        }
        this.nonce = msg.nonce;
        this.offsetMs = Date.now() - msg.time;
        this.events.phase("handshake");
        if (this.options.token && msg.paired) {
          const time = this.serverWireTime();
          const mac = await authMac(this.options.token, this.options.deviceId, this.nonce, time);
          this.transport.send({ t: "auth", deviceId: this.options.deviceId, nonce: this.nonce, time, mac });
          return false;
        }
        if (this.options.pairCode) {
          return this.sendVerify(this.options.pairCode);
        }
        if (!this.options.token && !this.options.allowInteractivePairing) {
          // The caller wanted silent auth only (e.g. desktop viewer dialling a
          // phone): do not leak a request the server cannot satisfy.
          this.events.phase("waiting-code");
          return false;
        }
        this.events.phase("waiting-code");
        return false;
      }
      case "auth-ok": {
        // The server confirms with HMAC(token, auth-ok|nonce|time) where the
        // nonce is the one *we* sent in the auth request. A separate verifyMac
        // path is used because this message has its own domain separator.
        const expected = await authOkMac(this.options.token ?? "", this.nonce, msg.time);
        const fresh = this.options.token !== undefined && this.options.token.length > 0;
        if (!fresh || !safeEqual(expected, msg.mac.toLowerCase())) {
          this.events.error("Сервер не прошёл проверку подлинности");
          this.transport.close(4003, "auth-ok mac failed");
          return true;
        }
        this.events.control({
          t: "stats",
          streamId: -2,
          fps: 0,
          kbps: 0,
          renderFps: 0,
          dropped: 0,
          latencyMs: 0,
          clockOffsetMs: this.offsetMs,
          bufferMs: 0,
          audioBufferMs: 0,
          codec: "",
          width: 0,
          height: 0,
        });
        this.finishSecured(msg.certFp);
        return true;
      }
      case "auth-fail": {
        this.events.error(msg.reason === "unknown-device" ? "Устройство не сопряжено" : "Ошибка проверки токена");
        this.transport.close(4003, msg.reason);
        return true;
      }
      case "verify-fail": {
        this.events.error(
          msg.attemptsLeft > 0
            ? `Неверный код. Осталось попыток: ${msg.attemptsLeft}`
            : "Попытки исчерпаны",
        );
        this.transport.close(4003, "pair failed");
        return true;
      }
      case "verify-ok": {
        this.options.token = msg.token;
        this.finishSecured(msg.certFp);
        return true;
      }
      default: {
        if (!this.secured) {
          if (msg.t !== "stats") this.events.error(`Неожиданное сообщение ${msg.t}`);
          return false;
        }
        this.events.control(msg);
        return false;
      }
    }
  }

  private async sendVerify(code: string): Promise<boolean> {
    const time = this.serverWireTime();
    const mac = await pairMac(code, this.options.deviceId, this.nonce, time);
    this.transport.send({ t: "verify", deviceId: this.options.deviceId, nonce: this.nonce, time, mac });
    return false;
  }

  /** The server checks |now - time| < 120 s; we use its clock to stay in range. */
  private serverWireTime(): number {
    return Date.now() - this.offsetMs;
  }

  private finishSecured(certFp: string): void {
    this.secured = true;
    this.events.phase("secured");
    void certFp;
  }

  /** Feed raw socket data. */
  async onData(data: ArrayBuffer | string): Promise<void> {
    if (typeof data === "string") {
      const msg = decodeControl(data);
      if (msg) await this.onControl(msg);
      return;
    }
    if (!this.secured) return;
    this.events.binary(new Uint8Array(data));
  }

  markClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.secured = false;
    this.events.phase("closed", reason);
    this.events.close(reason);
  }

  /** For the manual "send verify again" case when the code was mistyped. */
  async retryPairCode(code: string): Promise<void> {
    if (this.secured) return;
    await this.sendVerify(code);
  }
}

/** Convenience wrapper: builds a WebSocket, connects, drives the handshake. */
export async function connectSession(
  url: string,
  options: ClientOptions,
  events: ClientEvents,
  binaryType: "arraybuffer" | "blob" = "arraybuffer",
): Promise<SessionClient> {
  const { BrowserTransport } = await import("./transport");
  return new Promise<SessionClient>((resolve, reject) => {
    const transport = new BrowserTransport(
      url,
      {
        message: (data) => {
          void client.onData(data);
        },
        open: () => client.start(),
        close: (code, reason) => client.markClosed(reason || `closed ${code}`),
        error: () => events.error("Ошибка сети"),
      },
      binaryType,
    );
    const client = new SessionClient(transport, options, {
      ...events,
      phase: (phase, detail) => {
        events.phase(phase, detail);
        if (phase === "secured") resolve(client);
        if (phase === "closed" || phase === "error") reject(new Error(detail ?? phase));
      },
    });
  });
}
