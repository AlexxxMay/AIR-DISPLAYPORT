/**
 * Codec configuration and hardware selection.
 *
 * WebCodecs is used on both ends. The desktop ships Chromium 130 (Electron 33)
 * and the phone ships the system Android WebView; both expose VideoEncoder /
 * VideoDecoder in electron >= 21 / WebView >= 94. We prefer H.264 with the
 * baseline constraint set because Android devices expose hardware H.264 decode
 * through MediaCodec in WebCodecs (and hardware H.264 encode in most WebViews).
 */
import type { CodecCaps } from "./protocol";

export interface EncoderSettings {
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  prefer?: Array<"h264" | "vp8" | "vp9" | "av1">;
  latencyMode?: "realtime" | "quality";
  keyframeInterval?: number;
}

export interface EncoderChoice {
  codec: string;
  family: "h264" | "vp8" | "vp9" | "av1";
  config: VideoEncoderConfig;
  /** true when the platform reported hardware acceleration for this config. */
  hardware: boolean;
}

interface WebCodecsLike {
  VideoEncoder?: {
    isConfigSupported(c: unknown): Promise<{ supported?: boolean; config?: unknown }>;
  };
  VideoDecoder?: {
    isConfigSupported(c: unknown): Promise<{ supported?: boolean; config?: unknown }>;
  };
  AudioEncoder?: {
    isConfigSupported(c: unknown): Promise<{ supported?: boolean; config?: unknown }>;
  };
  AudioDecoder?: {
    isConfigSupported(c: unknown): Promise<{ supported?: boolean; config?: unknown }>;
  };
}

function wc(): WebCodecsLike {
  return globalThis as unknown as WebCodecsLike;
}

export function hasVideoEncoder(): boolean {
  return typeof wc().VideoEncoder === "function";
}
export function hasVideoDecoder(): boolean {
  return typeof wc().VideoDecoder === "function";
}
export function hasAudioEncoder(): boolean {
  return typeof wc().AudioEncoder === "function";
}
export function hasAudioDecoder(): boolean {
  return typeof wc().AudioDecoder === "function";
}

/** Build an H.264 codec string whose level fits width/height/fps. */
export function h264CodecString(width: number, height: number, fps: number): string {
  const mbW = Math.ceil(width / 16);
  const mbH = Math.ceil(height / 16);
  const mbps = mbW * mbH * fps;
  // (max macroblocks/s, level_idc) for Constrained Baseline.
  const levels: Array<[number, string]> = [
    [11880, "28"],
    [19800, "2a"],
    [40500, "32"],
    [108000, "33"],
    [216000, "34"],
    [245760, "3c"],
    [327680, "3e"],
    [983040, "40"],
    [2073600, "42"],
    [4177920, "50"],
    [8355840, "51"],
    [16711680, "52"],
  ];
  for (const [limit, idc] of levels) {
    if (mbps <= limit) return `avc1.42E0${idc}`;
  }
  return "avc1.42E052";
}

export function vp9CodecString(width: number, height: number): string {
  const px = width * height;
  const level = px > 2_073_600 ? "51" : px > 983_040 ? "41" : "31";
  return `vp09.00.${level}.08`;
}

/**
 * Ask the platform which encoder config it will actually accept. Chrome has a
 * nasty habit of "supporting" a codec in software only; we probe with the
 * hardware hint first and fall back, reporting which one was used so the UI
 * can say "SW" and warn about CPU load.
 */
export async function pickEncoder(settings: EncoderSettings): Promise<EncoderChoice | null> {
  const api = wc().VideoEncoder;
  if (!api) return null;
  const prefer = settings.prefer ?? ["h264", "vp8", "vp9"];
  const latencyMode = settings.latencyMode ?? "realtime";
  const base = {
    width: settings.width,
    height: settings.height,
    bitrate: settings.bitrate,
    framerate: settings.fps,
    latencyMode,
  } as VideoEncoderConfig;

  const candidates: Array<{ family: EncoderChoice["family"]; codec: string; config: VideoEncoderConfig }> = [];
  for (const family of prefer) {
    if (family === "h264") {
      const codec = h264CodecString(settings.width, settings.height, settings.fps);
      candidates.push({
        family,
        codec,
        config: { ...base, codec, avc: { format: "annexb" } } as VideoEncoderConfig,
      });
    } else if (family === "vp8") {
      candidates.push({ family, codec: "vp8", config: { ...base, codec: "vp8" } as VideoEncoderConfig });
    } else if (family === "vp9") {
      const codec = vp9CodecString(settings.width, settings.height);
      candidates.push({ family, codec, config: { ...base, codec } as VideoEncoderConfig });
    } else {
      const codec = "av01.0.08M.08";
      candidates.push({ family, codec, config: { ...base, codec } as VideoEncoderConfig });
    }
  }

  for (const hardwareAcceleration of ["prefer-hardware", "no-preference"] as const) {
    for (const candidate of candidates) {
      const config = { ...candidate.config, hardwareAcceleration } as VideoEncoderConfig;
      try {
        const result = await api.isConfigSupported(config);
        if (result?.supported) {
          return {
            codec: candidate.codec,
            family: candidate.family,
            config,
            hardware: hardwareAcceleration === "prefer-hardware",
          };
        }
      } catch {
        /* unsupported combination, keep probing */
      }
    }
  }
  return null;
}

/** Build a decoder config for a stream described by the peer. */
export function buildDecoderConfig(params: {
  codec: string;
  width: number;
  height: number;
  description?: Uint8Array;
  annexb?: boolean;
}): VideoDecoderConfig {
  const config: VideoDecoderConfig = {
    codec: params.codec,
    codedWidth: params.width,
    codedHeight: params.height,
    hardwareAcceleration: "prefer-hardware",
    optimizeForLatency: true,
  } as VideoDecoderConfig;
  if (params.description && params.description.byteLength > 0) {
    config.description = params.description as unknown as BufferSource;
  }
  return config;
}

/** Probe what this device can decode. */
export async function probeDecodeCaps(): Promise<CodecCaps> {
  const api = wc();
  const video: string[] = [];
  if (api.VideoDecoder) {
    const sizes: Array<[number, number]> = [
      [1920, 1080],
      [1280, 720],
    ];
    for (const [w, h] of sizes) {
      for (const codec of ["h264", "vp8", "vp9"] as const) {
        const str =
          codec === "h264" ? h264CodecString(w, h, 60) : codec === "vp9" ? vp9CodecString(w, h) : "vp8";
        if (video.includes(str)) continue;
        try {
          const result = await api.VideoDecoder.isConfigSupported({
            codec: str,
            codedWidth: w,
            codedHeight: h,
          });
          if (result?.supported) video.push(str);
        } catch {
          /* noop */
        }
      }
    }
  }
  const audio: string[] = [];
  if (api.AudioDecoder) {
    for (const codec of ["opus", "mp4a.40.2"] as const) {
      try {
        const result = await api.AudioDecoder.isConfigSupported({
          codec,
          sampleRate: 48000,
          numberOfChannels: 2,
        });
        if (result?.supported) audio.push(codec);
      } catch {
        /* noop */
      }
    }
  }
  return { video, audio, hardware: video.length > 0 };
}

/** Audio encoder config; Opus at 48 kHz stereo, 10 ms frames for latency. */
export function opusEncoderConfig(bitrate = 96_000): AudioEncoderConfig {
  return {
    codec: "opus",
    sampleRate: 48_000,
    numberOfChannels: 2,
    bitrate,
  } as AudioEncoderConfig;
}

export function pcmDecoderConfig(sampleRate = 48_000, channels = 2): AudioDecoderConfig {
  return {
    codec: "pcm-f32",
    sampleRate,
    numberOfChannels: channels,
  } as AudioDecoderConfig;
}

/**
 * VideoEncoder wrapper with a monotonic 96 kHz timescale.
 *
 * WebCodecs uses microseconds for VideoFrame timestamps, but Opus lives at
 * 48 kHz so encrypted-audio-video sync is much simpler with a common 96 kHz
 * clock on both sides. Convert on the way out.
 */
export const TS_HZ = 96_000;

export function clockUsToTs96(us: number): number {
  return Math.round((us * TS_HZ) / 1_000_000);
}

export function ts96ToClockUs(ts: number): number {
  return Math.round((ts * 1_000_000) / TS_HZ);
}

/**
 * Wraps a VideoEncoder. The first encoded chunk always carries the decoder
 * description (avcC) which the receiver installs before the first frame.
 */
export class VideoEncoderSession {
  private encoder: VideoEncoder | null = null;
  private closed = false;
  private forceKeyframe = true;

  constructor(
    private config: VideoEncoderConfig,
    private onChunk: (chunk: EncodedVideoChunk, description?: Uint8Array) => void,
    private onError: (err: Error) => void,
  ) {
    const Ctor = wc().VideoEncoder as unknown as {
      new (init: VideoEncoderInit): VideoEncoder;
    };
    if (!Ctor) {
      this.onError(new Error("VideoEncoder unavailable"));
      return;
    }
    this.encoder = new Ctor({
      output: (chunk, meta) => {
        const desc = meta?.decoderConfig?.description;
        const bytes = desc ? new Uint8Array(desc as ArrayBuffer) : undefined;
        this.onChunk(chunk, bytes);
      },
      error: (e: DOMException) => this.onError(new Error(e?.message ?? "encoder error")),
    });
    try {
      this.encoder.configure(config);
    } catch (e) {
      this.onError(e instanceof Error ? e : new Error(String(e)));
    }
  }

  get state(): CodecState | "unavailable" {
    return this.encoder ? this.encoder.state : "unavailable";
  }

  get isConfigured(): boolean {
    return this.encoder?.state === "configured";
  }

  requestKeyframe(): void {
    this.forceKeyframe = true;
  }

  encode(frame: VideoFrame): void {
    if (!this.encoder || this.encoder.state !== "configured") return;
    try {
      this.encoder.encode(frame, { keyFrame: this.forceKeyframe });
      this.forceKeyframe = false;
    } catch (e) {
      this.onError(e instanceof Error ? e : new Error(String(e)));
    }
  }

  async setBitrate(bitrate: number): Promise<void> {
    if (!this.encoder || this.encoder.state !== "configured") return;
    try {
      this.config = { ...this.config, bitrate };
      this.encoder.configure(this.config);
    } catch {
      /* keep previous rate */
    }
  }

  async flush(): Promise<void> {
    try {
      await this.encoder?.flush();
    } catch {
      /* noop */
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    } catch {
      /* noop */
    }
    this.encoder = null;
  }
}

/** Wraps a VideoDecoder; auto-requests a keyframe after any decode error. */
export class VideoDecoderSession {
  private decoder: VideoDecoder | null = null;
  private needsKeyframe = true;
  private description: Uint8Array | null = null;

  constructor(
    private onFrame: (frame: VideoFrame) => void,
    private onError: (err: Error) => void,
    private onNeedKeyframe?: () => void,
  ) {
    const Ctor = wc().VideoDecoder as unknown as {
      new (init: VideoDecoderInit): VideoDecoder;
    };
    if (!Ctor) {
      this.onError(new Error("VideoDecoder unavailable"));
      return;
    }
    this.decoder = new Ctor({
      output: (frame) => this.onFrame(frame),
      error: (e: DOMException) => {
        this.needsKeyframe = true;
        this.onError(new Error(e?.message ?? "decoder error"));
        this.onNeedKeyframe?.();
      },
    });
  }

  get requiresKeyframe(): boolean {
    return this.needsKeyframe;
  }

  setDescription(description: Uint8Array | null): void {
    this.description = description;
  }

  get currentDescription(): Uint8Array | null {
    return this.description;
  }

  configure(config: VideoDecoderConfig): void {
    if (!this.decoder) return;
    try {
      if (this.decoder.state === "configured") this.decoder.reset();
      this.decoder.configure(config);
    } catch (e) {
      this.onError(e instanceof Error ? e : new Error(String(e)));
    }
  }

  decode(chunk: EncodedVideoChunk): void {
    if (!this.decoder || this.decoder.state !== "configured") return;
    if (this.needsKeyframe && chunk.type !== "key") return;
    if (chunk.type === "key") this.needsKeyframe = false;
    try {
      this.decoder.decode(chunk);
    } catch (e) {
      this.needsKeyframe = true;
      this.onError(e instanceof Error ? e : new Error(String(e)));
      this.onNeedKeyframe?.();
    }
  }

  reset(): void {
    try {
      if (this.decoder?.state === "configured") this.decoder.reset();
    } catch {
      /* noop */
    }
    this.needsKeyframe = true;
  }

  close(): void {
    try {
      if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    } catch {
      /* noop */
    }
    this.decoder = null;
  }
}

/**
 * Converts the "annexb" H.264 that WebCodecs with `avc: {format:"annexb"}`
 * emits into the AVCC length-prefixed form required by VideoDecoder when a
 * description (avcC) is supplied, and vice versa. Both directions are needed
 * because the desktop can decode either, and the native Android sender speaks
 * annexb (MediaCodec).
 */
export function annexbToAvcc(annexb: Uint8Array): Uint8Array {
  const nalus = splitAnnexb(annexb);
  let total = 0;
  for (const nalu of nalus) total += 4 + nalu.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let off = 0;
  for (const nalu of nalus) {
    view.setUint32(off, nalu.byteLength);
    off += 4;
    out.set(nalu, off);
    off += nalu.byteLength;
  }
  return out;
}

/** Split an Annex-B access unit into NAL units (no copy of payloads). */
export function splitAnnexb(annexb: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const n = annexb.byteLength;
  let i = 0;
  let start = -1;
  while (i + 2 < n) {
    if (annexb[i] === 0 && annexb[i + 1] === 0 && annexb[i + 2] === 1) {
      if (start >= 0) out.push(annexb.subarray(start, i));
      i += 3;
      start = i;
    } else if (
      i + 3 < n &&
      annexb[i] === 0 &&
      annexb[i + 1] === 0 &&
      annexb[i + 2] === 0 &&
      annexb[i + 3] === 1
    ) {
      if (start >= 0) out.push(annexb.subarray(start, i));
      i += 4;
      start = i;
    } else {
      i++;
    }
  }
  if (start >= 0 && start < n) out.push(annexb.subarray(start, n));
  return out;
}

/** Build an avcC (AVCDecoderConfigurationRecord) from SPS/PPS NAL units. */
export function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(11 + sps.byteLength + pps.byteLength);
  out[0] = 1; // configurationVersion
  out[1] = sps[1]; // AVCProfileIndication
  out[2] = sps[2]; // profile_compatibility
  out[3] = sps[3]; // AVCLevelIndication
  out[4] = 0xff; // 6 bits reserved + lengthSizeMinusOne = 3
  out[5] = 0xe1; // 3 bits reserved + numOfSequenceParameterSets = 1
  out[6] = (sps.byteLength >> 8) & 0xff;
  out[7] = sps.byteLength & 0xff;
  out.set(sps, 8);
  let off = 8 + sps.byteLength;
  out[off++] = 1; // numOfPictureParameterSets
  out[off++] = (pps.byteLength >> 8) & 0xff;
  out[off++] = pps.byteLength & 0xff;
  out.set(pps, off);
  return out;
}

/** Extract SPS/PPS from an Annex-B keyframe (needed for AVCC decode). */
export function extractSpsPps(annexb: Uint8Array): { sps?: Uint8Array; pps?: Uint8Array } {
  const nalus = splitAnnexb(annexb);
  let sps: Uint8Array | undefined;
  let pps: Uint8Array | undefined;
  for (const nalu of nalus) {
    if (nalu.byteLength === 0) continue;
    const type = nalu[0] & 0x1f;
    if (type === 7 && !sps) sps = nalu;
    else if (type === 8 && !pps) pps = nalu;
  }
  return { sps, pps };
}
