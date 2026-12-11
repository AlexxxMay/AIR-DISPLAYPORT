/**
 * Shared session state machine (both host and viewer).
 *
 *   idle -> searching (discovery running)
 *   searching -> connecting (peer chosen, TCP dial or invite accepted)
 *   connecting -> pairing (either pair-new / enter-code, or silent token auth)
 *   pairing -> secured -> streaming
 *
 * The machine is UI-agnostic: the desktop renderer and the phone UI both
 * subscribe to `state` + `event` callbacks and render accordingly.
 */
import type { CodecCaps, DeviceInfo, QualityId, StreamMode } from "./protocol";

export type SessionPhase =
  | "idle"
  | "searching"
  | "connecting"
  | "waiting-code"
  | "enter-code"
  | "authenticating"
  | "secured"
  | "streaming"
  | "error";

export interface PeerSummary {
  info: DeviceInfo;
  address: string;
  port?: number;
  paired: boolean;
  rttMs: number;
}

export interface SessionUiState {
  phase: SessionPhase;
  role: "host" | "viewer" | null;
  peer: PeerSummary | null;
  code: string | null;
  attemptsLeft: number;
  error: string | null;
  quality: QualityId;
  audio: boolean;
  lastLatencyMs: number;
  lastFps: number;
  lastKbps: number;
}

export const initialSessionState: SessionUiState = {
  phase: "idle",
  role: null,
  peer: null,
  code: null,
  attemptsLeft: 5,
  error: null,
  quality: "auto",
  audio: true,
  lastLatencyMs: 0,
  lastFps: 0,
  lastKbps: 0,
};

export interface SessionConfig {
  mode: StreamMode;
  quality: QualityId;
  audio: boolean;
}

export function capsSummary(caps: CodecCaps): string {
  const v = caps.video.length > 0 ? caps.video[0] : "none";
  return `${v}${caps.hardware ? " · hw" : ""}`;
}

export function humanPhaseRu(phase: SessionPhase): string {
  switch (phase) {
    case "idle":
      return "Готово к поиску";
    case "searching":
      return "Поиск в локальной сети…";
    case "connecting":
      return "Подключение…";
    case "waiting-code":
      return "Введите код на втором устройстве";
    case "enter-code":
      return "Введите код с экрана второго устройства";
    case "authenticating":
      return "Проверка сопряжения…";
    case "secured":
      return "Сопряжено";
    case "streaming":
      return "Трансляция";
    case "error":
      return "Ошибка";
  }
}

/**
 * FPS/traffic meter for the HUD. Reads a ring of samples, updates at 1 Hz.
 */
export class RateMeter {
  private samples: { t: number; bytes: number }[] = [];

  addBytes(n: number, now = performance.now()): void {
    this.samples.push({ t: now, bytes: n });
    while (this.samples.length > 240) this.samples.shift();
  }

  /** kbit/s over the last second. */
  kbps(now = performance.now(), windowMs = 1000): number {
    let bytes = 0;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const s = this.samples[i];
      if (now - s.t > windowMs) break;
      bytes += s.bytes;
    }
    return (bytes * 8) / windowMs;
  }

  reset(): void {
    this.samples = [];
  }
}

/** Formats bytes/s or bitrate for the status bar. */
export function formatBitrate(kbps: number): string {
  if (!Number.isFinite(kbps) || kbps <= 0) return "0 кбит/с";
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Мбит/с`;
  return `${Math.round(kbps)} кбит/с`;
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  return `${Math.round(ms)} мс`;
}
