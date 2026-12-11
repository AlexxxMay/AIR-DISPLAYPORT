import http from "node:http";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import crypto from "node:crypto";
import {
  type CodecCaps,
  type Control,
  type DeviceInfo,
  decodeControl,
  encodeControl,
} from "../protocol";
import {
  MAX_PAIR_ATTEMPTS,
  authOkMac,
  pairMac,
  randomHex,
  safeEqual,
  verifyMac,
} from "../pairing";
import type { TrustStore } from "./trust-store";

export type SessionPhaseServer =
  | "connecting"
  | "waiting-code"
  | "authenticating"
  | "secured"
  | "closed";

export interface ServerEvents {
  phase: (phase: SessionPhaseServer, detail?: string) => void;
  /** The peer asked to pair using the code shown on screen. */
  pairRequest: (device: DeviceInfo, mac: string) => void;
  /** A trusted peer authenticated silently. */
  authenticated: (device: DeviceInfo, token: string) => void;
  control: (msg: Control) => void;
  binary: (data: Uint8Array) => void;
  close: () => void;
  error: (message: string) => void;
}

export interface SessionServerOptions {
  trust: TrustStore;
  deviceName: () => string;
  caps: CodecCaps;
  pairCode?: string;
  autoAuth?: boolean;
  onPathRequest?: (path: string) => boolean;
  port?: number;
  /** Optional TLS (WebSocket over HTTPS). Off by default: auth is app-level. */
  tls?: { key: Buffer | string; cert: Buffer | string };
}

interface ClientState {
  socket: WebSocket;
  nonce: string;
  device: DeviceInfo | null;
  authenticated: boolean;
  attempts: number;
  pairCode: string;
}

/**
 * Host-side session server. One listening WSS endpoint; the first correctly
 * authenticated peer owns the session (a second peer attempt is rejected while
 * the live session is running, so a passer-by cannot hijack the screen).
 */
export class SessionServer {
  private server: http.Server;
  private wss: WebSocketServer;
  private client: ClientState | null = null;
  private secured = false;
  private closed = false;
  private certFp: string;

  constructor(private opts: SessionServerOptions, private events: ServerEvents) {
    this.server = opts.tls
      ? (createHttpsServer(opts.tls) as unknown as http.Server)
      : http.createServer();
    this.certFp = opts.tls ? fingerprintOf(opts.tls.cert) : "";
    this.wss = new WebSocketServer({
      server: this.server,
      path: "/airdp",
      perMessageDeflate: false,
      maxPayload: 8 * 1024 * 1024,
      skipUTF8Validation: false,
    });
    this.wss.on("connection", (socket, req) => this.onConnection(socket, req));
    this.wss.on("error", () => undefined);
    this.server.on("clientError", (_err, socket) => {
      try {
        (socket as Duplex).destroy();
      } catch {
        /* noop */
      }
    });
  }

  get fingerprint(): string {
    return this.certFp;
  }

  get isSecured(): boolean {
    return this.secured;
  }

  get peerDevice(): DeviceInfo | null {
    return this.client?.device ?? null;
  }

  async listen(port: number, host = "0.0.0.0"): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.server.once("error", onError);
      this.server.listen(port, host, () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const address = this.server.address();
    return typeof address === "object" && address ? address.port : port;
  }

  /** Sends a control message to the authenticated peer, if any. */
  send(msg: Control): void {
    const client = this.client;
    if (!client || client.socket.readyState !== WebSocket.OPEN) return;
    client.socket.send(encodeControl(msg));
  }

  sendBinary(data: Uint8Array): void {
    const client = this.client;
    if (!client || client.socket.readyState !== WebSocket.OPEN) return;
    client.socket.send(data, { binary: true });
  }

  get bufferedAmount(): number {
    return this.client?.socket.bufferedAmount ?? 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.client?.socket.close(1001, "server shutdown");
    } catch {
      /* noop */
    }
    try {
      this.wss.close();
      this.server.close();
    } catch {
      /* noop */
    }
  }

  private onConnection(socket: WebSocket, _req: IncomingMessage): void {
    socket.binaryType = "arraybuffer";
    if (this.client) {
      // Only one live session at a time.
      try {
        socket.close(4001, "busy");
      } catch {
        /* noop */
      }
      return;
    }
    const pairCode = this.opts.pairCode ?? randomHex(3);
    const state: ClientState = {
      socket,
      nonce: randomHex(16),
      device: null,
      authenticated: false,
      attempts: 0,
      pairCode,
    };
    this.client = state;
    this.events.phase("connecting");

    socket.on("message", (raw, isBinary) => {
      if (isBinary) {
        if (state.authenticated) this.events.binary(new Uint8Array(raw as Buffer));
        return;
      }
      const msg = decodeControl(raw as Buffer);
      if (msg) this.onControl(state, msg);
    });
    socket.on("close", () => {
      if (this.client === state) {
        this.client = null;
        this.secured = false;
        this.events.phase("closed");
        this.events.close();
      }
    });
    socket.on("error", () => undefined);
  }

  private onControl(state: ClientState, msg: Control): void {
    if (!this.client || this.client !== state) return;
    switch (msg.t) {
      case "hello": {
        state.device = msg.dev;
        const paired = this.opts.trust.find(msg.dev.id);
        const ack = {
          t: "hello-ack" as const,
          proto: 1,
          dev: this.selfInfo(),
          caps: this.opts.caps,
          paired: Boolean(paired),
          nonce: state.nonce,
          time: Date.now(),
        };
        state.socket.send(encodeControl(ack));
        if (paired && this.opts.autoAuth !== false) {
          this.events.phase("authenticating");
        } else {
          this.events.phase("waiting-code");
        }
        break;
      }
      case "verify": {
        if (!state.device) return;
        const timeOk = Math.abs(Date.now() - msg.time) < 120_000;
        if (!timeOk || state.nonce !== msg.nonce) {
          this.fail(state, "stale");
          return;
        }
        void pairMac(state.pairCode, msg.deviceId, state.nonce, msg.time).then((expected) => {
          if (!safeEqual(expected, msg.mac)) {
            state.attempts++;
            const left = Math.max(0, MAX_PAIR_ATTEMPTS - state.attempts);
            state.socket.send(
              encodeControl({ t: "verify-fail", reason: "bad-code", attemptsLeft: left }),
            );
            if (left === 0) {
              try {
                state.socket.close(4003, "too many attempts");
              } catch {
                /* noop */
              }
            }
            return;
          }
          const token = randomHex(32);
          this.opts.trust.upsert({
            id: msg.deviceId,
            name: state.device?.name ?? "device",
            platform: state.device?.platform ?? "web",
            token,
            certFp: "",
            lastSeen: Date.now(),
          });
          state.socket.send(
            encodeControl({ t: "verify-ok", token, certFp: this.certFp }),
          );
          state.authenticated = true;
          this.secured = true;
          this.events.phase("secured");
          if (state.device) this.events.authenticated(state.device, token);
        });
        break;
      }
      case "auth": {
        if (!state.device) return;
        const record = this.opts.trust.find(msg.deviceId);
        if (!record) {
          state.socket.send(encodeControl({ t: "auth-fail", reason: "unknown-device" }));
          return;
        }
        if (state.nonce !== msg.nonce) {
          state.socket.send(encodeControl({ t: "auth-fail", reason: "stale" }));
          return;
        }
        const time = Date.now();
        void (async () => {
          // The client stamps the proof with *our* clock (offset-corrected),
          // so compare against server time rather than the local clock.
          const ok = await verifyMac(
            "token",
            record.token,
            msg.deviceId,
            msg.nonce,
            msg.time,
            msg.mac,
            60_000,
            time,
          );
          if (!ok) {
            state.socket.send(encodeControl({ t: "auth-fail", reason: "bad-token" }));
            return;
          }
          const nonce2 = randomHex(16);
          const mac = await authOkMac(record.token, state.nonce, time);
          state.socket.send(
            encodeControl({
              t: "auth-ok",
              nonce: nonce2,
              time,
              mac,
              certFp: this.certFp,
              peer: this.selfInfo(),
              caps: this.opts.caps,
            }),
          );
          state.authenticated = true;
          this.secured = true;
          this.opts.trust.upsert({ ...record, lastSeen: Date.now() });
          this.events.phase("secured");
          if (state.device) this.events.authenticated(state.device, record.token);
        })();
        break;
      }
      case "bye": {
        try {
          state.socket.close(1000, "bye");
        } catch {
          /* noop */
        }
        break;
      }
      default: {
        if (!state.authenticated) {
          this.events.error("control message before authentication");
          return;
        }
        this.events.control(msg);
      }
    }
  }

  private fail(state: ClientState, reason: string): void {
    state.socket.send(encodeControl({ t: "verify-fail", reason, attemptsLeft: 0 }));
    try {
      state.socket.close(4003, reason);
    } catch {
      /* noop */
    }
  }

  private selfInfo(): DeviceInfo {
    return {
      id: this.opts.trust.deviceId,
      name: this.opts.deviceName(),
      platform: "desktop",
      proto: 1,
      port: this.opts.port,
    };
  }

  /** Update the code used by an in-flight pairing (e.g. user pressed "new code"). */
  setPairCode(code: string): void {
    if (this.client) this.client.pairCode = code;
  }
}

function createHttpsServer(tls: { key: Buffer | string; cert: Buffer | string }) {
  // Loaded lazily so the plain-HTTP path has no TLS dependency at all.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const httpsModule = require("node:https") as typeof import("node:https");
  return httpsModule.createServer({ key: tls.key, cert: tls.cert, minVersion: "TLSv1.2" });
}

export function fingerprintOf(certPem: Buffer | string): string {
  const pem = Buffer.isBuffer(certPem) ? certPem.toString("utf8") : certPem;
  const match = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(pem);
  const der = match ? Buffer.from(match[1], "base64") : Buffer.from(pem, "base64");
  return crypto.createHash("sha256").update(der).digest("hex");
}
