/**
 * LAN discovery over UDP.
 *
 * Both devices, when the user presses "поиск моста" / "Find bridge", send a
 * small probe to the broadcast address of every interface and to the
 * multicast group. Whoever already probes answers with a unicast reply, so
 * discovery works even when the router filters broadcast between clients but
 * still allows the multicast group (common on enterprise and guest Wi-Fi).
 *
 * Peers are considered present for `visibilityMs` after the last packet.
 */
import {
  DISCOVERY_MAGIC_BYE,
  DISCOVERY_MAGIC_INVITE,
  DISCOVERY_MAGIC_PROBE,
  DISCOVERY_MAGIC_REPLY,
  DISCOVERY_PORT,
  type DeviceInfo,
  type DiscoveryMessage,
  type PlatformId,
  type DiscoveryProbe,
  type DiscoveryReply,
  type DiscoveryInvite,
  type DiscoveryBye,
} from "./protocol";
import { randomHex } from "./pairing";

export const PEER_VISIBILITY_MS = 5000;

export interface DiscoveredPeer {
  info: DeviceInfo;
  address: string;
  /** TCP/WS port to dial, when the peer runs a session server. */
  port?: number;
  lastSeen: number;
  /** What to do when the peer answers: connect to it, or wait to be dialled. */
  role: "peer" | "invited";
}

export type DiscoveryEvents = {
  peer: (peer: DiscoveredPeer) => void;
  gone: (peerId: string) => void;
};

export interface DiscoverySocket {
  on(event: "message", cb: (data: Uint8Array, rinfo: { address: string; port: number }) => void): void;
  send(data: string, port: number, address: string): void;
  close(): void;
}

export interface DiscoveryAdapter {
  /** Returns the UDP sockets used for probing (usually 1-2). */
  open(): Promise<DiscoverySocket[]>;
  /** Local broadcast/multicast targets, e.g. 192.168.1.255. */
  targets(): Promise<string[]>;
  /** Our own hostname-derived friendly name. */
  deviceName(): string;
  /** Offered session port for our own server (host role). */
  sessionPort(): number | undefined;
}

/**
 * Platform agnostic discovery engine. The node implementation of
 * DiscoveryAdapter lives in core/src/node/discovery-udp.ts.
 */
export class Discovery {
  private peers = new Map<string, DiscoveredPeer>();
  private sockets: DiscoverySocket[] = [];
  private targets: string[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private probeTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly info: DeviceInfo;
  private readonly events: Partial<DiscoveryEvents>;
  private onStats?: (count: number) => void;

  constructor(
    private adapter: DiscoveryAdapter,
    events: Partial<DiscoveryEvents> = {},
  ) {
    this.info = {
      id: this.ensureDeviceId(),
      name: adapter.deviceName(),
      platform: detectPlatform(),
      proto: 1,
      port: adapter.sessionPort(),
    };
    this.events = events;
  }

  get selfInfo(): DeviceInfo {
    return { ...this.info, port: this.adapter.sessionPort() };
  }

  /** Device id, persisted by the adapter's storage on both platforms. */
  private ensureDeviceId(): string {
    const store = getDeviceIdStore();
    let id = store.get();
    if (!id) {
      id = randomHex(8);
      store.set(id);
    }
    return id;
  }

  get isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.sockets = await this.adapter.open();
    this.targets = await this.adapter.targets();
    for (const socket of this.sockets) {
      socket.on("message", (data, rinfo) => this.handle(data, rinfo.address));
    }
    const probe = () => this.sendProbe();
    probe();
    this.probeTimer = setInterval(probe, 1100);
    this.pruneTimer = setInterval(() => this.prune(), 1000);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.probeTimer) clearInterval(this.probeTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.probeTimer = null;
    this.pruneTimer = null;
    this.sendBye();
    for (const socket of this.sockets) {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
    }
    this.sockets = [];
    this.targets = [];
    this.peers.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Send a "look at me" invite so the other side can dial this device. */
  invite(address: string): void {
    const msg: DiscoveryInvite = { m: DISCOVERY_MAGIC_INVITE, dev: this.selfInfo };
    this.sendAll(JSON.stringify(msg), address);
  }

  listPeers(): DiscoveredPeer[] {
    return [...this.peers.values()].sort((a, b) => b.lastSeen - a.lastSeen);
  }

  removePeer(id: string): void {
    this.peers.delete(id);
  }

  getPeer(id: string): DiscoveredPeer | undefined {
    return this.peers.get(id);
  }

  private sendProbe(): void {
    const msg: DiscoveryProbe = {
      m: DISCOVERY_MAGIC_PROBE,
      id: Math.floor(Math.random() * 0xffffffff),
      dev: this.selfInfo,
    };
    this.sendRaw(JSON.stringify(msg));
  }

  private sendBye(): void {
    const msg: DiscoveryBye = { m: DISCOVERY_MAGIC_BYE, dev: this.selfInfo };
    this.sendRaw(JSON.stringify(msg));
  }

  private sendRaw(text: string): void {
    for (const target of this.targets) {
      for (const socket of this.sockets) {
        try {
          socket.send(text, DISCOVERY_PORT, target);
        } catch {
          /* target may not be reachable from this interface */
        }
      }
    }
  }

  private sendAll(text: string, address: string): void {
    for (const socket of this.sockets) {
      try {
        socket.send(text, DISCOVERY_PORT, address);
      } catch {
        /* noop */
      }
    }
  }

  private handle(data: Uint8Array, address: string): void {
    const msg = parseDiscovery(data);
    if (!msg) return;
    if (msg.dev.id === this.info.id) return;
    switch (msg.m) {
      case DISCOVERY_MAGIC_PROBE: {
        const probe = msg as DiscoveryProbe;
        const reply: DiscoveryReply = {
          m: DISCOVERY_MAGIC_REPLY,
          id: probe.id,
          dev: this.selfInfo,
        };
        this.sendAll(JSON.stringify(reply), address);
        this.upsert(msg.dev, address);
        break;
      }
      case DISCOVERY_MAGIC_REPLY:
      case DISCOVERY_MAGIC_INVITE: {
        this.upsert(msg.dev, address);
        break;
      }
      case DISCOVERY_MAGIC_BYE: {
        if (this.peers.delete(msg.dev.id)) this.events.gone?.(msg.dev.id);
        break;
      }
    }
  }

  private upsert(info: DeviceInfo, address: string): void {
    const existing = this.peers.get(info.id);
    const peer: DiscoveredPeer = {
      info,
      address,
      port: info.port,
      lastSeen: Date.now(),
      role: existing?.role ?? "peer",
    };
    const isNew = !existing;
    this.peers.set(info.id, peer);
    if (isNew) this.events.peer?.(peer);
    this.onStats?.(this.peers.size);
  }

  private prune(): void {
    const now = Date.now();
    const gone: string[] = [];
    for (const [id, peer] of this.peers) {
      if (now - peer.lastSeen > PEER_VISIBILITY_MS) gone.push(id);
    }
    for (const id of gone) {
      this.peers.delete(id);
      this.events.gone?.(id);
    }
  }
}

export function parseDiscovery(data: Uint8Array): DiscoveryMessage | null {
  if (data.byteLength > 2048) return null;
  let text: string;
  try {
    text = new TextDecoder().decode(data);
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(text) as DiscoveryMessage;
    if (!value || typeof value !== "object") return null;
    if (
      value.m !== DISCOVERY_MAGIC_PROBE &&
      value.m !== DISCOVERY_MAGIC_REPLY &&
      value.m !== DISCOVERY_MAGIC_INVITE &&
      value.m !== DISCOVERY_MAGIC_BYE
    ) {
      return null;
    }
    const dev = (value as { dev?: DeviceInfo }).dev;
    if (!dev || typeof dev.id !== "string" || dev.id.length === 0 || dev.id.length > 64) return null;
    if (typeof dev.name !== "string" || dev.name.length > 120) return null;
    return value;
  } catch {
    return null;
  }
}

export function detectPlatform(): PlatformId {
  const g = globalThis as { process?: { platform?: string } };
  if (g.process?.platform) return "desktop";
  if (typeof navigator !== "undefined" && /android/i.test(navigator.userAgent)) return "android";
  if (typeof navigator !== "undefined" && /iphone|ipad|ipod/i.test(navigator.userAgent)) return "ios";
  return "web";
}

/* ------------------------------------------------------------------ */
/* Tiny cross-platform device-id store                                 */
/* ------------------------------------------------------------------ */

interface IdStore {
  get(): string | null;
  set(id: string): void;
}

let idStore: IdStore | null = null;

export function setDeviceIdStore(store: IdStore): void {
  idStore = store;
}

function getDeviceIdStore(): IdStore {
  if (idStore) return idStore;
  if (typeof localStorage !== "undefined") {
    idStore = {
      get: () => localStorage.getItem("airdp.deviceId"),
      set: (id) => localStorage.setItem("airdp.deviceId", id),
    };
  } else {
    let memoryId: string | null = null;
    idStore = {
      get: () => memoryId,
      set: (id) => {
        memoryId = id;
      },
    };
  }
  return idStore;
}
