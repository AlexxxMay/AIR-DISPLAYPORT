/**
 * AIR-DISPLAYPORT wire protocol, v1.
 *
 * Two channels are used:
 *
 *  1. DISCOVERY  — UDP, default port 47840.
 *       probe  : broadcast / multicast "airdp1?"  (sent by a device that searched)
 *       reply  : unicast "airdp1!" back to the prober (carries the TCP session port)
 *       invite : unicast "airdp1>" from a host that wants the peer to dial it
 *       bye    : optional unicast "airdp1-" when a device leaves the search screen
 *
 *  2. SESSION    — WebSocket (WSS, self-signed pinned certificate), default port 47841.
 *       text frames   : JSON control messages (this file, `Control`)
 *       binary frames : media, fixed 24-byte little-endian header + payload (see `parseFrame`)
 *
 * Media is a fragmented byte stream: a WebCodecs EncodedVideoChunk (or an audio
 * frame, or raw PCM) is split into <= 64 KiB fragments. Frame numbers are
 * assigned by the sender and never wrap in practice (u32 at 60 fps = 2.2 years).
 * The receiver may drop fragments of older frames without notifying the sender:
 * a frame is deliverable only when every fragment arrived before its deadline.
 */
export const PROTOCOL_VERSION = 1;

export const DISCOVERY_PORT = 47840;
export const SESSION_PORT = 47841;
export const MULTICAST_GROUP = "239.255.42.99";

/** Protocol magic for discovery JSON. Kept tiny on purpose (UDP hygiene). */
export const DISCOVERY_MAGIC_PROBE = "airdp1?";
export const DISCOVERY_MAGIC_REPLY = "airdp1!";
export const DISCOVERY_MAGIC_INVITE = "airdp1>";
export const DISCOVERY_MAGIC_BYE = "airdp1-";

/** Binary media header: 24 bytes, little endian. */
export const FRAME_HEADER_SIZE = 24;
export const FRAME_MAGIC = 0xa1d5;
export const FRAME_MAX_PAYLOAD = 64 * 1024;

export const FrameType = {
  Video: 1,
  Audio: 2,
  Pcm: 3,
} as const;
export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export const FrameFlags = {
  Keyframe: 1 << 0,
  Config: 1 << 1,
  Flush: 1 << 2,
  LastFrag: 1 << 3,
} as const;

export type QualityId = "low" | "medium" | "high" | "ultra" | "auto";
export type StreamMode = "push" | "pull";
export type PlatformId = "desktop" | "android" | "ios" | "web";

export interface DeviceInfo {
  /** Stable random id, generated once per install (hex). */
  id: string;
  name: string;
  platform: PlatformId;
  /** Protocol version of the sender. */
  proto: number;
  /** True when this device already knows the peer (a pair token exists). */
  paired?: boolean;
  /** TCP port of the session server (desktop only). */
  port?: number;
  /** App version, display only. */
  app?: string;
}

export interface DiscoveryProbe {
  m: typeof DISCOVERY_MAGIC_PROBE;
  /** Random 32-bit request id; the reply must echo it. */
  id: number;
  dev: DeviceInfo;
}

export interface DiscoveryReply {
  m: typeof DISCOVERY_MAGIC_REPLY;
  id: number;
  dev: DeviceInfo;
}

/** Host asks the peer to dial it (used when the desktop starts the pairing). */
export interface DiscoveryInvite {
  m: typeof DISCOVERY_MAGIC_INVITE;
  dev: DeviceInfo;
}

export interface DiscoveryBye {
  m: typeof DISCOVERY_MAGIC_BYE;
  dev: DeviceInfo;
}

export type DiscoveryMessage =
  | DiscoveryProbe
  | DiscoveryReply
  | DiscoveryInvite
  | DiscoveryBye;

/* ------------------------------------------------------------------ */
/* Control messages (JSON over the session WebSocket)                  */
/* ------------------------------------------------------------------ */

export interface CodecCaps {
  /** Codec strings the device can DECODE with WebCodecs, most preferred first. */
  video: string[];
  /** Codec strings the device can DECODE for audio. */
  audio: string[];
  hardware?: boolean;
}

export interface HelloMsg {
  t: "hello";
  proto: number;
  dev: DeviceInfo;
  caps: CodecCaps;
}

export interface HelloAckMsg {
  t: "hello-ack";
  proto: number;
  dev: DeviceInfo;
  caps: CodecCaps;
  paired: boolean;
  /** Server challenge, 16 random bytes, hex. */
  nonce: string;
  /** Server time in ms (for clock offset estimation). */
  time: number;
}

export interface VerifyMsg {
  t: "verify";
  deviceId: string;
  nonce: string;
  time: number;
  /** HMAC-SHA256(code, "airdp-pair|1|deviceId|nonce|time") hex. */
  mac: string;
}

export interface VerifyOkMsg {
  t: "verify-ok";
  /** Pair token, hex. Client must persist it. */
  token: string;
  /** Certificate fingerprint (SHA-256, hex) so the peer can pin it natively. */
  certFp: string;
}

export interface VerifyFailMsg {
  t: "verify-fail";
  reason: string;
  attemptsLeft: number;
}

export interface AuthMsg {
  t: "auth";
  deviceId: string;
  nonce: string;
  time: number;
  /** HMAC-SHA256(token, "airdp-auth|1|deviceId|nonce|time") hex. */
  mac: string;
}

export interface AuthOkMsg {
  t: "auth-ok";
  nonce: string;
  time: number;
  /** HMAC-SHA256(token, "airdp-auth-ok|1|nonce|time") hex. */
  mac: string;
  certFp: string;
  peer: DeviceInfo;
  caps: CodecCaps;
}

export interface AuthFailMsg {
  t: "auth-fail";
  reason: string;
}

export interface StartMsg {
  t: "start";
  mode: StreamMode;
  quality: QualityId;
  wantAudio: boolean;
  /** Exact pixel size request (0 = derive from quality). */
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
  /** Requested source on the phone: screen | camera | mic. */
  source?: "screen" | "camera" | "mic";
}

export interface StartedMsg {
  t: "started";
  mode: StreamMode;
  codec: string;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  audio: boolean;
  audioCodec: "opus" | "pcm16" | "none";
  audioSampleRate: number;
  audioChannels: number;
  /** Monotonic session id, helps the UI discard stale events. */
  streamId: number;
  /** Presentation timestamp of the first frame, µs, sender clock. */
  ts0?: number;
}

export interface StopMsg {
  t: "stop";
}

export interface PingMsg {
  t: "ping";
  seq: number;
  /** Client wall clock, ms. */
  t0: number;
}

export interface PongMsg {
  t: "pong";
  seq: number;
  t0: number;
  /** Server receive time, ms (wall clock). */
  t1: number;
  /** Server send time, ms (wall clock). */
  t2: number;
}

export interface VcfgMsg {
  t: "vcfg";
  codec: string;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  /** avcC / other codec description, base64. Absent for VP8. */
  description?: string;
  /** annexb bitstream (true) or AVCC length-prefixed (false). */
  annexb?: boolean;
}

export interface AcfgMsg {
  t: "acfg";
  codec: "opus" | "pcm16";
  sampleRate: number;
  channels: number;
  /** Extra codec data, base64 (opus head). Usually none. */
  description?: string;
}

export interface StatsMsg {
  t: "stats";
  /** Receiver-side measurements, sent once a second. */
  streamId: number;
  fps: number;
  kbps: number;
  /** Decoded+displayed frames per second. */
  renderFps: number;
  dropped: number;
  /** End-to-end delay estimate for the newest rendered frame, ms. */
  latencyMs: number;
  /** Sender-to-receiver clock offset, ms (receiver clock - sender clock). */
  clockOffsetMs: number;
  bufferMs: number;
  audioBufferMs: number;
  codec: string;
  width: number;
  height: number;
}

export interface KeyframeReqMsg {
  t: "keyframe";
}

export interface GeometryMsg {
  t: "geometry";
  width: number;
  height: number;
  rotation: number;
}

export interface ErrorMsg {
  t: "error";
  code: string;
  message: string;
}

export interface ByeMsg {
  t: "bye";
}

/** Message sent by the native Android sender after it has taken over media. */
export interface NativeTakeoverMsg {
  t: "native";
  active: boolean;
}

export type Control =
  | HelloMsg
  | HelloAckMsg
  | VerifyMsg
  | VerifyOkMsg
  | VerifyFailMsg
  | AuthMsg
  | AuthOkMsg
  | AuthFailMsg
  | StartMsg
  | StartedMsg
  | StopMsg
  | PingMsg
  | PongMsg
  | VcfgMsg
  | AcfgMsg
  | StatsMsg
  | KeyframeReqMsg
  | GeometryMsg
  | ErrorMsg
  | ByeMsg
  | NativeTakeoverMsg;

export function encodeControl(msg: Control): string {
  return JSON.stringify(msg);
}

export function decodeControl(raw: string | Buffer | ArrayBuffer): Control | null {
  let text: string;
  if (typeof raw === "string") text = raw;
  else if (raw instanceof ArrayBuffer) text = new TextDecoder().decode(raw);
  else text = raw.toString("utf8");
  if (text.length > 64 * 1024) return null;
  try {
    const value = JSON.parse(text) as { t?: unknown };
    if (!value || typeof value !== "object" || typeof value.t !== "string") return null;
    return value as Control;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Binary media framing                                                */
/* ------------------------------------------------------------------ */

export interface FrameHeader {
  type: FrameTypeValue;
  flags: number;
  /** Monotonic frame number, assigned by the sender. */
  frameNo: number;
  /** Capture timestamp, ms, sender's monotonic clock. */
  captureTs: number;
  fragIndex: number;
  fragCount: number;
  /** Total payload size of the frame in bytes. */
  totalSize: number;
  width: number;
  height: number;
}

export function writeFrameHeader(buf: Uint8Array, h: FrameHeader): void {
  const view = new DataView(buf.buffer, buf.byteOffset, FRAME_HEADER_SIZE);
  view.setUint16(0, FRAME_MAGIC, true);
  view.setUint8(2, h.type);
  view.setUint8(3, h.flags & 0xff);
  view.setUint32(4, h.frameNo >>> 0, true);
  view.setUint32(8, h.captureTs >>> 0, true);
  view.setUint16(12, h.fragIndex, true);
  view.setUint16(14, h.fragCount, true);
  view.setUint32(16, h.totalSize >>> 0, true);
  view.setUint16(20, h.width, true);
  view.setUint16(22, h.height, true);
}

export function parseFrame(buf: Uint8Array): { header: FrameHeader; payload: Uint8Array } | null {
  if (buf.byteLength < FRAME_HEADER_SIZE) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, FRAME_HEADER_SIZE);
  if (view.getUint16(0, true) !== FRAME_MAGIC) return null;
  const header: FrameHeader = {
    type: view.getUint8(2) as FrameTypeValue,
    flags: view.getUint8(3),
    frameNo: view.getUint32(4, true),
    captureTs: view.getUint32(8, true),
    fragIndex: view.getUint16(12, true),
    fragCount: view.getUint16(14, true),
    totalSize: view.getUint32(16, true),
    width: view.getUint16(20, true),
    height: view.getUint16(22, true),
  };
  if (header.fragIndex >= header.fragCount || header.fragCount === 0) return null;
  return { header, payload: buf.subarray(FRAME_HEADER_SIZE) };
}

/**
 * Pack an encoded frame into transport-ready fragments. Reuses buffers to keep
 * the GC quiet on the hot path.
 */
export function fragmentFrame(
  payload: Uint8Array,
  meta: {
    type: FrameTypeValue;
    flags: number;
    frameNo: number;
    captureTs: number;
    width?: number;
    height?: number;
  },
  maxPayload = FRAME_MAX_PAYLOAD,
): Uint8Array[] {
  const count = Math.max(1, Math.ceil(payload.byteLength / maxPayload));
  const out: Uint8Array[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const start = i * maxPayload;
    const end = Math.min(payload.byteLength, start + maxPayload);
    const buf = new Uint8Array(FRAME_HEADER_SIZE + (end - start));
    writeFrameHeader(buf, {
      type: meta.type,
      flags: meta.flags,
      frameNo: meta.frameNo,
      captureTs: meta.captureTs,
      fragIndex: i,
      fragCount: count,
      totalSize: payload.byteLength,
      width: meta.width ?? 0,
      height: meta.height ?? 0,
    });
    buf.set(payload.subarray(start, end), FRAME_HEADER_SIZE);
    out[i] = buf;
  }
  return out;
}

/**
 * Reassembles fragmented media frames. Frames older than the current one are
 * discarded eagerly: for live video the newest frame is always the only one
 * that matters, and holding stale fragments only increases latency.
 */
export class FrameAssembler {
  private parts = new Map<number, { chunks: (Uint8Array | undefined)[]; header: FrameHeader; received: number; firstArrival: number }>();
  private newestDelivered = -1;
  private dropped = 0;
  private maxPending: number;

  constructor(maxPending = 8) {
    this.maxPending = maxPending;
  }

  get dropCount(): number {
    return this.dropped;
  }

  reset(): void {
    this.parts.clear();
    this.newestDelivered = -1;
  }

  /** Returns a complete payload or null when more fragments are needed. */
  push(buf: Uint8Array, now = Date.now()): { header: FrameHeader; payload: Uint8Array; fragments: number } | null {
    const parsed = parseFrame(buf);
    if (!parsed) {
      this.dropped++;
      return null;
    }
    const { header, payload } = parsed;
    if (header.frameNo <= this.newestDelivered) {
      // Belongs to a frame we already moved past (or delivered).
      this.dropped++;
      return null;
    }
    let entry = this.parts.get(header.frameNo);
    if (!entry) {
      entry = {
        chunks: new Array(header.fragCount),
        header,
        received: 0,
        firstArrival: now,
      };
      this.parts.set(header.frameNo, entry);
      // Bound the map: live media must not accumulate.
      if (this.parts.size > this.maxPending) {
        let oldest = Infinity;
        for (const no of this.parts.keys()) if (no < oldest) oldest = no;
        if (oldest !== Infinity) {
          this.dropped += entry.header.fragCount - entry.received;
          this.parts.delete(oldest);
        }
      }
    }
    if (entry.chunks[header.fragIndex]) {
      this.dropped++;
      return null;
    }
    entry.chunks[header.fragIndex] = payload;
    entry.received++;
    if (entry.received < header.fragCount) return null;

    this.parts.delete(header.frameNo);
    this.newestDelivered = header.frameNo;
    // Stale earlier frames are useless now.
    for (const [no, other] of this.parts) {
      if (no < header.frameNo) {
        this.dropped += other.header.fragCount - other.received;
        this.parts.delete(no);
      }
    }
    if (header.fragCount === 1) {
      return { header, payload, fragments: 1 };
    }
    const total = entry.chunks.reduce((n, c) => n + (c ? c.byteLength : 0), 0);
    if (total !== header.totalSize) {
      this.dropped++;
      return null;
    }
    const joined = new Uint8Array(total);
    let off = 0;
    for (const chunk of entry.chunks) {
      if (!chunk) {
        this.dropped++;
        return null;
      }
      joined.set(chunk, off);
      off += chunk.byteLength;
    }
    return { header, payload: joined, fragments: header.fragCount };
  }
}

/**
 * Quality presets.
 *
 * The aspect ratio of the *source* is always preserved — a portrait phone
 * screen stays portrait, an ultrawide monitor stays ultrawide — only the
 * longest edge is capped. Dimensions are rounded to even numbers because
 * H.264 4:2:0 requires it.
 */
export function qualityPreset(
  id: QualityId,
  sourceWidth: number,
  sourceHeight: number,
): { width: number; height: number; fps: number; bitrate: number } {
  const w = Math.max(2, Math.round(sourceWidth));
  const h = Math.max(2, Math.round(sourceHeight));
  const longest = Math.max(w, h);
  const fit = (maxEdge: number, fps: number, bitrate: number) => {
    const k = longest <= maxEdge ? 1 : maxEdge / longest;
    return {
      width: even(Math.round(w * k)),
      height: even(Math.round(h * k)),
      fps,
      bitrate,
    };
  };
  switch (id) {
    case "low":
      return fit(854, 15, 700_000);
    case "medium":
      return fit(1280, 30, 2_000_000);
    case "high":
      return fit(1920, 30, 4_000_000);
    case "ultra":
      return fit(2560, 60, 8_000_000);
    case "auto":
    default:
      return fit(1280, 30, 2_500_000);
  }
}

function even(v: number): number {
  const n = Math.max(2, v);
  return n % 2 === 0 ? n : n - 1;
}

export const QUALITY_LABELS: Record<QualityId, string> = {
  low: "Low · 480p15",
  medium: "Medium · 720p30",
  high: "High · 1080p30",
  ultra: "Ultra · 1440p60",
  auto: "Auto · adaptive",
};

export const QUALITY_RU: Record<QualityId, string> = {
  low: "Низкое · 480p15",
  medium: "Среднее · 720p30",
  high: "Высокое · 1080p30",
  ultra: "Ультра · 1440p60",
  auto: "Авто · адаптивное",
};
