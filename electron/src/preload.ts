/**
 * Preload bridge for the visible UI renderer.
 * Exposes a narrow, typed API — the renderer never sees Node or Electron.
 */
import { contextBridge, ipcRenderer } from "electron";

type Unsubscribe = () => void;

function on(channel: string, cb: (payload: unknown) => void): Unsubscribe {
  const listener = (_event: unknown, payload: unknown) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const call = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(channel, ...args) as Promise<T>;

export interface AirApi {
  platform: string;
  info(): Promise<unknown>;
  serverStart(): Promise<{ port: number; code: string; lanAddress: string | null }>;
  serverStop(): Promise<{ ok: boolean }>;
  serverRunning(): Promise<boolean>;
  newCode(): Promise<{ code: string; port: number }>;
  discoveryStart(): Promise<{ ok: boolean }>;
  discoveryStop(): Promise<{ ok: boolean }>;
  peers(): Promise<unknown[]>;
  connectPeer(peerId: string): Promise<{ ok: boolean; address?: string; port?: number; token?: string; error?: string }>;
  captureStart(options?: Record<string, unknown>): Promise<{ ok: boolean }>;
  captureStop(): Promise<{ ok: boolean }>;
  setQuality(q: string): Promise<{ ok: boolean }>;
  setAudio(v: boolean): Promise<{ ok: boolean }>;
  setMic(v: boolean): Promise<{ ok: boolean }>;
  rename(name: string): Promise<{ ok: boolean; name: string }>;
  pairList(): Promise<unknown[]>;
  forget(id: string): Promise<{ ok: boolean }>;
  permissions(): Promise<unknown>;
  openScreenPermission(): Promise<{ ok: boolean }>;
  askMicPermission(): Promise<{ granted: boolean }>;
  sources(): Promise<unknown[]>;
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
  on(channel: string, cb: (payload: unknown) => void): Unsubscribe;
}

const api: AirApi = {
  platform: process.platform,
  info: () => call("app:info"),
  serverStart: () => call("server:start"),
  serverStop: () => call("server:stop"),
  serverRunning: () => call("server:is-running"),
  newCode: () => call("pair:new-code"),
  discoveryStart: () => call("discovery:start"),
  discoveryStop: () => call("discovery:stop"),
  peers: () => call("discovery:peers"),
  connectPeer: (peerId) => call("connect:peer", peerId),
  captureStart: (options = {}) => call("capture:start", options),
  captureStop: () => call("capture:stop"),
  setQuality: (q) => call("quality:set", q),
  setAudio: (v) => call("audio:set", v),
  setMic: (v) => call("mic:set", v),
  rename: (name) => call("device:rename", name),
  pairList: () => call("pair:list"),
  forget: (id) => call("pair:forget", id),
  permissions: () => call("permissions:check"),
  openScreenPermission: () => call("permissions:open-screen"),
  askMicPermission: () => call("permissions:ask-mic"),
  sources: () => call("capture:sources"),
  minimize: () => void call("window:minimize"),
  maximize: () => void call("window:maximize"),
  close: () => void call("window:close"),
  sendMedia: (chunk) => ipcRenderer.send("capture:media", chunk),
  sendControl: (msg) => ipcRenderer.send("capture:control", msg),
  keyframeNeeded: () => ipcRenderer.send("capture:keyframe-needed"),
  reportViewerStats: (stats) => void call("viewer:stats", stats),
  viewerKeyframe: () => ipcRenderer.send("viewer:keyframe"),
  viewerStop: () => call("viewer:stop"),
  on,
};

contextBridge.exposeInMainWorld("air", api);
