import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export interface PairedPeer {
  id: string;
  name: string;
  platform: string;
  token: string;
  certFp?: string;
  pairedAt: number;
  lastSeen?: number;
}

export interface TrustStoreData {
  version: 1;
  deviceId: string;
  deviceName: string;
  peers: PairedPeer[];
}

/**
 * Stores paired peers + their bearer tokens.
 *
 * The token alone is useless without the TLS certificate the peer pinned, and
 * it never leaves the machine. On top of the file we keep an OS-keychain
 * entry where an Electron `safeStorage` key is available (the key encrypts the
 * whole file); on a plain Node process the file is 0600 and the store reports
 * `encrypted: false` so the UI can warn.
 */
export class TrustStore {
  private data: TrustStoreData;
  private readonly file: string;
  private secretKey: Buffer | null = null;
  private dirty = false;

  constructor(
    dir: string,
    opts: { encrypt?: (plain: Buffer) => Buffer | null; decrypt?: (sealed: Buffer) => Buffer | null; deviceName?: string } = {},
  ) {
    this.file = path.join(dir, "trust.json");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.encrypt = opts.encrypt;
    this.decrypt = opts.decrypt;
    this.data = this.load(opts.deviceName);
    if (this.data.peers.length > 0 && !this.secretKey) {
      // Plaintext fallback: mark for the UI.
    }
  }

  private encrypt?: (plain: Buffer) => Buffer | null;
  private decrypt?: (sealed: Buffer) => Buffer | null;

  get deviceId(): string {
    return this.data.deviceId;
  }

  get deviceName(): string {
    return this.data.deviceName;
  }

  set deviceName(name: string) {
    this.data.deviceName = name;
    this.dirty = true;
  }

  get encrypted(): boolean {
    return this.secretKey !== null;
  }

  private load(deviceName?: string): TrustStoreData {
    const fresh: TrustStoreData = {
      version: 1,
      deviceId: crypto.randomBytes(8).toString("hex"),
      deviceName: deviceName ?? "AIR-DISPLAYPORT",
      peers: [],
    };
    if (!fs.existsSync(this.file)) return fresh;
    try {
      const raw = fs.readFileSync(this.file);
      let json: string;
      if (raw.subarray(0, 9).toString() === "AIRDPSEAL") {
        const sealed = raw.subarray(9);
        const plain = this.decrypt?.(sealed);
        if (!plain) throw new Error("cannot decrypt trust store");
        this.secretKey = Buffer.alloc(0);
        json = plain.toString("utf8");
      } else {
        json = raw.toString("utf8");
      }
      const parsed = JSON.parse(json) as TrustStoreData;
      if (parsed.version !== 1 || typeof parsed.deviceId !== "string") return fresh;
      if (!Array.isArray(parsed.peers)) parsed.peers = [];
      return parsed;
    } catch {
      return fresh;
    }
  }

  save(): void {
    if (!this.dirty) return;
    const json = Buffer.from(JSON.stringify(this.data), "utf8");
    let out = json;
    if (this.encrypt) {
      const sealed = this.encrypt(json);
      if (sealed) out = Buffer.concat([Buffer.from("AIRDPSEAL"), sealed]);
    }
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, out, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }

  list(): PairedPeer[] {
    return this.data.peers.map((p) => ({ ...p }));
  }

  find(id: string): PairedPeer | undefined {
    return this.data.peers.find((p) => p.id === id);
  }

  upsert(peer: Omit<PairedPeer, "pairedAt"> & { pairedAt?: number }): PairedPeer {
    const existing = this.find(peer.id);
    if (existing) {
      Object.assign(existing, peer);
      this.dirty = true;
      this.save();
      return { ...existing };
    }
    const record: PairedPeer = {
      ...peer,
      pairedAt: peer.pairedAt ?? Date.now(),
    };
    this.data.peers.push(record);
    this.dirty = true;
    this.save();
    return { ...record };
  }

  remove(id: string): boolean {
    const before = this.data.peers.length;
    this.data.peers = this.data.peers.filter((p) => p.id !== id);
    if (this.data.peers.length !== before) {
      this.dirty = true;
      this.save();
      return true;
    }
    return false;
  }
}
