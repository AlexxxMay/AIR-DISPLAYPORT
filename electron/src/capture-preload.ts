/**
 * Preload for the hidden capture renderer. This process owns screen capture,
 * encoding and audio capture; it talks to the main process only through
 * narrow IPC channels so that the hot path stays cheap.
 */
import { contextBridge, ipcRenderer } from "electron";

export interface CaptureApi {
  platform: string;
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

const api: CaptureApi = {
  platform: process.platform,
  on: (channel, cb) => {
    const listener = (_event: unknown, payload: unknown) => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
  started: (info) => ipcRenderer.send("capture:ready", info),
  error: (message) => ipcRenderer.send("capture:error", message),
  keyframe: () => ipcRenderer.send("capture:keyframe-needed"),
  media: (chunk) => ipcRenderer.send("capture:media", chunk),
  control: (msg) => ipcRenderer.send("capture:control", msg),
};

contextBridge.exposeInMainWorld("aircapture", api);
