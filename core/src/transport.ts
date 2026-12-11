/**
 * WebSocket transport shared by desktop and phone.
 *
 * The desktop runs the session server; the phone dials it. Authentication is
 * done at the application layer with HMAC-SHA256 over a server nonce and a
 * bearer token that is never reused across sessions (see pairing.ts), which
 * keeps the channel safe on a LAN full of untrusted clients. The transport
 * itself is a thin, allocation-conscious wrapper: binary frames go straight
 * through as ArrayBuffers, only control JSON is parsed.
 */
import { encodeControl, type Control } from "./protocol";

export interface TransportEvents {
  message: (data: ArrayBuffer | string) => void;
  open: () => void;
  close: (code: number, reason: string) => void;
  error: (error: Error) => void;
}

export interface SessionTransport {
  send(msg: Control): void;
  sendBinary(data: ArrayBufferView | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  isOpen(): boolean;
  readonly bufferedAmount: number;
}

export class BrowserTransport implements SessionTransport {
  private ws: WebSocket;

  constructor(url: string, events: TransportEvents, binaryType: "arraybuffer" | "blob" = "arraybuffer") {
    this.ws = new WebSocket(url);
    this.ws.binaryType = binaryType;
    this.ws.onopen = () => events.open();
    this.ws.onclose = (e) => events.close(e.code, e.reason);
    this.ws.onerror = () => events.error(new Error("websocket error"));
    this.ws.onmessage = (e) => events.message(e.data as ArrayBuffer | string);
  }

  send(msg: Control): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(encodeControl(msg));
  }

  sendBinary(data: ArrayBufferView | ArrayBuffer): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(data as ArrayBuffer);
  }

  close(code = 1000, reason = "done"): void {
    try {
      this.ws.close(code, reason);
    } catch {
      /* noop */
    }
  }

  isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  get bufferedAmount(): number {
    return this.ws.bufferedAmount;
  }
}

/**
 * The frame pump: pulls encoded media chunks, fragments them and pushes them
 * onto the socket. Fragmentation happens here (single place) so the native
 * sender can reproduce the identical wire format.
 */
export class MediaSender {
  private frameNo = 0;

  constructor(private transport: SessionTransport) {}

  get lastFrameNo(): number {
    return this.frameNo;
  }

  sendEncoded(
    payload: Uint8Array,
    meta: { type: 1 | 2 | 3; flags: number; captureTs: number; width?: number; height?: number },
    fragmenter: (
      payload: Uint8Array,
      meta: {
        type: 1 | 2 | 3;
        flags: number;
        frameNo: number;
        captureTs: number;
        width?: number;
        height?: number;
      },
    ) => Uint8Array[],
  ): void {
    const frameNo = ++this.frameNo;
    const parts = fragmenter(payload, { ...meta, frameNo });
    const buffered = this.transport.bufferedAmount;
    // Live media: if the socket is congested, drop this frame instead of
    // building an ever-growing delay queue.
    if (buffered > 1_500_000) return;
    for (const part of parts) {
      this.transport.sendBinary(part);
    }
  }
}
