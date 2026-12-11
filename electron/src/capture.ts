/**
 * Capture engine (runs inside the hidden capture renderer).
 *
 * Pipeline, chosen for the lowest practical glass-to-glass latency:
 *
 *   desktopCapturer (screen or window)
 *     -> getUserMedia ({ video: { mandatory: { chromeMediaSource: 'desktop' } } })
 *     -> MediaStreamTrackProcessor  (one VideoFrame per captured frame)
 *     -> VideoEncoder (H.264 hardware, realtime, no B-frames, zero lookahead)
 *     -> IPC -> main process -> WebSocket fragments
 *
 * Every stage is "one frame in, one frame out" with no queues of our own: the
 * browser's backpressure is the only buffer, and we drop frames when the
 * encoder falls behind rather than accumulating latency.
 *
 * Audio:
 *  - Windows: system loopback via `chromeMediaSource: 'desktop'` audio track
 *    (WASAPI loopback), plus optional microphone mixed in.
 *  - macOS: the OS provides no loopback without a virtual driver, so we encode
 *    the microphone; the UI states this explicitly.
 */
import {
  buildAvcC,
  clockUsToTs96,
  extractSpsPps,
  h264CodecString,
  hasAudioEncoder,
  hasVideoEncoder,
  opusEncoderConfig,
  pickEncoder,
  probeDecodeCaps,
  vp9CodecString,
} from "../../core/src/codec";
import { qualityPreset, FrameFlags, FrameType, type QualityId } from "../../core/src/protocol";

interface CaptureOptions {
  displayId?: string;
  sourceId?: string | null;
  width: number;
  height: number;
  quality: QualityId;
  fps: number;
  audio: boolean;
  mic: boolean;
  cursor: boolean;
  mode: "desktop" | "window";
}

interface AirCaptureApi {
  on(channel: string, cb: (payload: unknown) => void): () => void;
  started(info: { codec: string; width: number; height: number; fps: number; bitrate: number; hardware: boolean }): void;
  error(message: string): void;
  keyframe(): void;
  media(chunk: {
    payload: ArrayBuffer;
    type: number;
    flags: number;
    captureTs: number;
    width: number;
    height: number;
  }): void;
  control(msg: unknown): void;
}

declare global {
  interface Window {
    aircapture: AirCaptureApi;
  }
}

const api = window.aircapture;

let stream: MediaStream | null = null;
let audioStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let audioNode: MediaStreamAudioSourceNode | null = null;
let micNode: MediaStreamAudioSourceNode | null = null;
let micGain: GainNode | null = null;
let processor: StreamProcessorLike<VideoFrame> | null = null;
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let encoder: VideoEncoder | null = null;
let audioEncoder: AudioEncoder | null = null;
let audioProcessor: StreamProcessorLike<AudioData> | null = null;
let running = false;
let stats = { encoded: 0, dropped: 0, lastKeyframe: 0, encodeErrors: 0 };
let size = { width: 0, height: 0 };
let startTs = 0;
let lastFrameSent = 0;
let playing = false;
let pendingKeyframe = true;

interface StreamProcessorLike<T> {
  readable: ReadableStream<T>;
  cancel(): void;
}

/* ------------------------------------------------------------------ */

async function start(options: CaptureOptions): Promise<void> {
  await stop();
  size = { width: options.width, height: options.height };
  stats = { encoded: 0, dropped: 0, lastKeyframe: 0, encodeErrors: 0 };
  playing = true;
  running = true;
  startTs = performance.now();

  if (!hasVideoEncoder()) {
    api.error("WebCodecs VideoEncoder недоступен — обновите приложение");
    return;
  }

  try {
    await startVideo(options);
  } catch (err) {
    api.error(describeCaptureError(err));
    await cleanup();
    return;
  }
  if (options.audio || options.mic) {
    try {
      await startAudio(options);
    } catch (err) {
      // Audio must never break video.
      api.error(`Аудио недоступно: ${(err as Error).message}`);
    }
  }
}

function describeCaptureError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/permission|denied|notallowed/i.test(message)) {
    return "Нет разрешения на захват экрана. Откройте Системные настройки → Защита и безопасность → Запись экрана и включите AIR-DISPLAYPORT, затем перезапустите приложение.";
  }
  return `Захват экрана не удался: ${message}`;
}

async function startVideo(options: CaptureOptions): Promise<void> {
  const preset = qualityPreset(options.quality, options.width, options.height);
  const width = even(preset.width);
  const height = even(preset.height);
  size = { width, height };

  const desktopConstraints = {
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: "desktop",
        chromeMediaSourceId: options.sourceId ?? `screen:${options.displayId ?? ""}:0`,
        maxWidth: width,
        maxHeight: height,
        maxFrameRate: options.fps,
        minFrameRate: 1,
      },
    },
  } as unknown as MediaStreamConstraints;

  stream = await navigator.mediaDevices.getUserMedia(desktopConstraints);
  const track = stream.getVideoTracks()[0];
  if (!track) throw new Error("нет видеодорожки");
  await track.applyConstraints({
    width: { ideal: width },
    height: { ideal: height },
    frameRate: { ideal: options.fps, max: options.fps },
  } as MediaTrackConstraints);
  const settings = track.getSettings();
  const trackW = even(settings.width ?? width);
  const trackH = even(settings.height ?? height);

  const choice = await pickEncoder({
    width: trackW,
    height: trackH,
    fps: options.fps,
    bitrate: preset.bitrate,
    prefer: ["h264", "vp8", "vp9"],
    latencyMode: "realtime",
  });
  if (!choice) throw new Error("энкодер не поддерживает выбранное разрешение");
  size = { width: trackW, height: trackH };

  let configSent = false;
  encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (!configSent) {
        const description = meta?.decoderConfig?.description;
        const bytes: Uint8Array | undefined = description
          ? new Uint8Array(description as ArrayBuffer)
          : undefined;
        let avcC: Uint8Array | undefined = bytes;
        if (choice.family === "h264" && (!avcC || avcC.byteLength === 0)) {
          // Annex-B encoders don't always attach avcC; derive it from the IDR.
          if (chunk.type === "key") {
            const annexb = new Uint8Array(new ArrayBuffer(chunk.byteLength));
            chunk.copyTo(annexb);
            const { sps, pps } = extractSpsPps(annexb);
            if (sps && pps) avcC = buildAvcC(sps, pps);
          }
        }
        api.control({
          t: "vcfg",
          codec: choice.codec,
          width: size.width,
          height: size.height,
          fps: options.fps,
          bitrate: preset.bitrate,
          description: avcC ? base64(avcC) : undefined,
          annexb: choice.family === "h264",
        });
        configSent = true;
      }
      const payload = new ArrayBuffer(chunk.byteLength);
      chunk.copyTo(payload);
      const flags =
        (chunk.type === "key" ? FrameFlags.Keyframe : 0) | (chunk.type === "key" ? FrameFlags.Config : 0);
      if (chunk.type === "key") stats.lastKeyframe = performance.now();
      stats.encoded++;
      api.media({
        payload,
        type: FrameType.Video,
        flags,
        captureTs: Math.round(chunk.timestamp / 1000), // µs -> ms
        width: size.width,
        height: size.height,
      });
    },
    error: (e) => {
      stats.encodeErrors++;
      api.error(`Ошибка энкодера: ${e.message}`);
    },
  });
  encoder.configure(choice.config);
  api.started({
    codec: choice.codec,
    width: size.width,
    height: size.height,
    fps: options.fps,
    bitrate: preset.bitrate,
    hardware: choice.hardware,
  });

  // MediaStreamTrackProcessor gives us frames without a canvas round-trip.
  const Top = (window as unknown as {
    MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => StreamProcessorLike<VideoFrame>;
  }).MediaStreamTrackProcessor;
  if (Top) {
    processor = new Top({ track });
    reader = processor.readable.getReader();
    void pumpViaProcessor(options);
    return;
  }

  // Fallback: requestVideoFrameCallback on a hidden <video> element. This is
  // one compositor hop slower, still well under one frame at 30 fps.
  pumpViaVideoElement(track, options);
}

async function pumpViaProcessor(options: CaptureOptions): Promise<void> {
  if (!reader) return;
  let lastCaptured = 0;
  while (running) {
    let result: ReadableStreamReadResult<VideoFrame>;
    try {
      result = await reader.read();
    } catch {
      break;
    }
    if (result.done) break;
    const frame = result.value;
    const ts = frame.timestamp;
    if (encoder && encoder.state === "configured" && playing) {
      // Never feed more than one frame per target interval; capture can
      // deliver bursts of identical frames on Windows.
      const minInterval = 1000 / (options.fps + 2);
      if (ts - lastCaptured >= minInterval * 1000 || stats.encoded === 0) {
        lastCaptured = ts;
        try {
          encoder.encode(frame, { keyFrame: pendingKeyframe });
          pendingKeyframe = false;
        } catch (e) {
          stats.encodeErrors++;
          if (stats.encodeErrors < 5) api.error(`encode: ${(e as Error).message}`);
        }
      } else {
        stats.dropped++;
      }
    }
    frame.close();
  }
}

/** Fallback path for environments without MediaStreamTrackProcessor. */
function pumpViaVideoElement(track: MediaStreamTrack, options: CaptureOptions): void {
  const video = document.createElement("video");
  video.srcObject = new MediaStream([track]);
  video.muted = true;
  video.playsInline = true;
  video.style.position = "fixed";
  video.style.left = "-10000px";
  video.style.width = "2px";
  document.body.appendChild(video);
  void video.play();
  startTs = performance.now();
  lastFrameSent = 0;
  const fpsInterval = 1000 / options.fps;

  const draw = (_now: number, _metadata?: VideoFrameCallbackMetadata) => {
    if (!running) return;
    const now = performance.now();
    if (now - lastFrameSent >= fpsInterval && video.videoWidth > 0) {
      lastFrameSent = now;
      if (encoder && encoder.state === "configured" && playing) {
        try {
          const frame = new VideoFrame(video, { timestamp: Math.round((now - startTs) * 1000) });
          encoder.encode(frame, { keyFrame: pendingKeyframe });
          pendingKeyframe = false;
          frame.close();
        } catch (e) {
          stats.encodeErrors++;
          if (stats.encodeErrors < 5) api.error(`encode: ${(e as Error).message}`);
        }
      }
    }
    requestVideoFrameCallbackOrTimeout(video, draw, fpsInterval);
  };
  requestVideoFrameCallbackOrTimeout(video, draw, fpsInterval);
}

function requestVideoFrameCallbackOrTimeout(
  video: HTMLVideoElement,
  cb: (now: number, meta?: VideoFrameCallbackMetadata) => void,
  intervalMs: number,
): void {
  const v = video as HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: (now: number, meta: VideoFrameCallbackMetadata) => void) => number;
  };
  if (typeof v.requestVideoFrameCallback === "function") {
    v.requestVideoFrameCallback(cb);
  } else {
    setTimeout(() => cb(performance.now()), intervalMs);
  }
}

/* ------------------------------------------------------------------ */
/* Audio                                                               */
/* ------------------------------------------------------------------ */

async function startAudio(options: CaptureOptions): Promise<void> {
  if (!hasAudioEncoder()) {
    // Fall back to raw PCM over the same transport; costs bandwidth but keeps
    // audio working on older builds.
    await startAudioPcm(options);
    return;
  }
  audioContext = new AudioContext({ sampleRate: 48_000, latencyHint: "interactive" });
  if (audioContext.state === "suspended") await audioContext.resume();
  const destination = audioContext.createMediaStreamDestination();
  const mixer = audioContext.createGain();
  mixer.gain.value = 1;
  mixer.connect(destination);

  if (options.audio) {
    // Windows loopback. On macOS this either yields no audio track (caught
    // below) or captures the whole system on macOS 13+ only with a driver.
    try {
      const loopback = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: "desktop",
          },
        },
        video: false,
      } as unknown as MediaStreamConstraints);
      audioStream = loopback;
      if (loopback.getAudioTracks().length > 0) {
        audioNode = audioContext.createMediaStreamSource(loopback);
        audioNode.connect(mixer);
      }
    } catch {
      /* no system audio available: mic only */
    }
  }
  if (options.mic) {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 2 },
      video: false,
    });
    micNode = audioContext.createMediaStreamSource(mic);
    micGain = audioContext.createGain();
    micGain.gain.value = 0.9;
    micNode.connect(micGain).connect(mixer);
  }
  if (!audioNode && !micNode) {
    throw new Error("нет источника звука");
  }

  const track = destination.stream.getAudioTracks()[0];
  const Top = (window as unknown as {
    MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => StreamProcessorLike<AudioData>;
  }).MediaStreamTrackProcessor;
  const audioEncoderConfig = opusEncoderConfig(96_000);
  audioEncoder = new AudioEncoder({
    output: (chunk) => {
      const payload = new ArrayBuffer(chunk.byteLength);
      chunk.copyTo(payload);
      api.media({
        payload,
        type: FrameType.Audio,
        flags: 0,
        captureTs: Math.round(chunk.timestamp / 1000),
        width: 0,
        height: 0,
      });
    },
    error: (e) => api.error(`Аудио энкодер: ${e.message}`),
  });
  audioEncoder.configure(audioEncoderConfig);
  api.control({ t: "acfg", codec: "opus", sampleRate: 48_000, channels: 2 });

  if (Top) {
    audioProcessor = new Top({ track });
    const readerA = audioProcessor.readable.getReader();
    void (async () => {
      while (running) {
        const { value, done } = await readerA.read();
        if (done) break;
        if (value && audioEncoder && audioEncoder.state === "configured" && playing) {
          try {
            audioEncoder.encode(value);
          } catch {
            /* drop one frame */
          }
        }
        value?.close();
      }
    })();
    return;
  }

  // Fallback: ScriptProcessor at 10 ms blocks.
  const source = audioContext.createMediaStreamSource(destination.stream);
  const script = audioContext.createScriptProcessor(480, 2, 2);
  script.onaudioprocess = (ev) => {
    if (!audioEncoder || audioEncoder.state !== "configured" || !playing) return;
    const input = ev.inputBuffer;
    const frames = input.length;
    const data = new Float32Array(frames * 2);
    data.set(input.getChannelData(0), 0);
    data.set(input.getChannelData(1), frames);
    const audioData = new AudioData({
      format: "f32-planar",
      sampleRate: 48_000,
      numberOfFrames: frames,
      numberOfChannels: 2,
      timestamp: Math.round(performance.now() * 1000),
      data,
    });
    try {
      audioEncoder.encode(audioData);
    } catch {
      /* noop */
    }
    audioData.close();
  };
  source.connect(script);
  script.connect(audioContext.destination);
}

/** Raw f32 PCM fallback (no AudioEncoder available). */
async function startAudioPcm(options: CaptureOptions): Promise<void> {
  audioContext = audioContext ?? new AudioContext({ sampleRate: 48_000, latencyHint: "interactive" });
  if (audioContext.state === "suspended") await audioContext.resume();
  if (options.mic) {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false },
      video: false,
    });
    micNode = audioContext.createMediaStreamSource(mic);
  }
  if (options.audio) {
    try {
      const loopback = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: "desktop" } },
        video: false,
      } as unknown as MediaStreamConstraints);
      if (loopback.getAudioTracks().length > 0) audioNode = audioContext.createMediaStreamSource(loopback);
    } catch {
      /* noop */
    }
  }
  const script = audioContext.createScriptProcessor(960, 2, 2);
  script.onaudioprocess = (ev) => {
    if (!playing) return;
    const input = ev.inputBuffer;
    const data = new Float32Array(input.length * 2);
    data.set(input.getChannelData(0), 0);
    data.set(input.getChannelData(1), input.length);
    api.media({
      payload: data.buffer,
      type: FrameType.Pcm,
      flags: 0,
      captureTs: Math.round(performance.now()),
      width: 0,
      height: 0,
    });
  };
  if (audioNode) audioNode.connect(script);
  if (micNode) micNode.connect(script);
  script.connect(audioContext.destination);
  api.control({ t: "acfg", codec: "pcm16", sampleRate: 48_000, channels: 2 });
}

/* ------------------------------------------------------------------ */

async function stop(): Promise<void> {
  running = false;
  await cleanup();
}

async function cleanup(): Promise<void> {
  try {
    await reader?.cancel();
  } catch {
    /* noop */
  }
  reader = null;
  processor = null;
  if (encoder) {
    try {
      if (encoder.state === "configured") encoder.close();
    } catch {
      /* noop */
    }
    encoder = null;
  }
  if (audioEncoder) {
    try {
      if (audioEncoder.state === "configured") audioEncoder.close();
    } catch {
      /* noop */
    }
    audioEncoder = null;
  }
  try {
    audioProcessor?.cancel();
  } catch {
    /* noop */
  }
  audioProcessor = null;
  for (const track of stream?.getTracks() ?? []) track.stop();
  for (const track of audioStream?.getTracks() ?? []) track.stop();
  stream = null;
  audioStream = null;
  audioNode?.disconnect();
  micNode?.disconnect();
  micGain?.disconnect();
  audioNode = null;
  micNode = null;
  micGain = null;
  if (audioContext) {
    try {
      await audioContext.close();
    } catch {
      /* noop */
    }
    audioContext = null;
  }
}

function even(n: number): number {
  const v = Math.round(n);
  return v % 2 === 0 ? v : v - 1;
}

function base64(bytes: Uint8Array): string {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

/* ------------------------------------------------------------------ */
/* Wiring                                                             */
/* ------------------------------------------------------------------ */

api.on("capture:start", (payload) => {
  const options = payload as CaptureOptions;
  void start(options).catch((err) => api.error(String(err)));
});

api.on("capture:stop", () => {
  playing = false;
  void stop();
});

api.on("capture:keyframe", () => {
  // The receiver lost sync: force an IDR as soon as possible. Grabbing the
  // next captured frame is cheaper than re-configuring the encoder.
  pendingKeyframe = true;
});

api.on("capture:pause", () => {
  playing = false;
});

api.on("capture:resume", () => {
  playing = true;
});

/* Diagnostics exposed for the "about" panel and the integration tests. */
void probeDecodeCaps;
void h264CodecString;
void vp9CodecString;
void clockUsToTs96;
