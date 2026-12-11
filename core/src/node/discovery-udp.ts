import dgram from "node:dgram";
import os from "node:os";
import {
  DISCOVERY_PORT,
  MULTICAST_GROUP,
} from "../protocol";
import type { DiscoveryAdapter, DiscoverySocket } from "../discovery";

/**
 * Node implementation of discovery: one socket per useful interface, broadcast
 * to every interface subnet plus the multicast group (dead-reckoned by the
 * OS that a phone on the same Wi-Fi will hear at least one of them).
 */
export class NodeDiscoveryAdapter implements DiscoveryAdapter {
  constructor(
    private port: number = DISCOVERY_PORT,
    private sessionPortValue: number | undefined,
    private name: string,
  ) {}

  deviceName(): string {
    return this.name;
  }

  sessionPort(): number | undefined {
    return this.sessionPortValue;
  }

  async open(): Promise<DiscoverySocket[]> {
    const sockets: dgram.Socket[] = [];
    const unique = new Set<string>();
    for (const address of broadcastAddresses()) {
      if (unique.has(address)) continue;
      unique.add(address);
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sockets.push(socket);
      await new Promise<void>((resolve) => {
        socket.once("error", () => resolve());
        socket.bind({ port: this.port, exclusive: false }, () => resolve());
      });
      try {
        socket.setBroadcast(true);
        socket.setMulticastTTL(4);
        socket.setMulticastLoopback(true);
        socket.addMembership(MULTICAST_GROUP);
      } catch {
        /* some interfaces refuse multicast - broadcast still works */
      }
    }
    if (sockets.length === 0) {
      // Last resort: one socket bound to the wildcard address, no broadcast.
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sockets.push(socket);
      await new Promise<void>((resolve) => {
        socket.once("error", () => resolve());
        socket.bind({ port: this.port, exclusive: false }, () => resolve());
      });
    }
    return sockets.map((socket) => this.wrap(socket));
  }

  async targets(): Promise<string[]> {
    const targets = new Set<string>(["255.255.255.255", MULTICAST_GROUP]);
    for (const address of broadcastAddresses()) targets.add(address);
    return [...targets];
  }

  private wrap(socket: dgram.Socket): DiscoverySocket {
    return {
      on: (event, cb) => {
        socket.on(event, (data, rinfo) => cb(new Uint8Array(data), rinfo));
      },
      send: (data, port, address) => {
        try {
          socket.send(data, port, address, () => undefined);
        } catch {
          /* interface may be down */
        }
      },
      close: () => {
        try {
          socket.close();
        } catch {
          /* noop */
        }
      },
    };
  }
}

export interface IfaceInfo {
  name: string;
  address: string;
  netmask: string;
  broadcast: string;
}

/** Every IPv4 interface with a plausible /24-ish mask, excluding loopback. */
export function listIpv4Interfaces(): IfaceInfo[] {
  const out: IfaceInfo[] = [];
  const interfaces = os.networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const broadcast = computeBroadcast(entry.address, entry.netmask);
      out.push({ name, address: entry.address, netmask: entry.netmask, broadcast });
    }
  }
  return out;
}

export function broadcastAddresses(): string[] {
  return listIpv4Interfaces().map((i) => i.broadcast);
}

export function computeBroadcast(address: string, netmask: string): string {
  const a = address.split(".").map(Number);
  const m = netmask.split(".").map(Number);
  if (a.length !== 4 || m.length !== 4 || a.some(Number.isNaN) || m.some(Number.isNaN)) {
    return "255.255.255.255";
  }
  return a.map((octet, i) => (octet & m[i]) | (~m[i] & 0xff)).join(".");
}

/** Best-effort LAN address, used for the pairing QR / manual connect hint. */
export function primaryLanAddress(): string | null {
  const ifaces = listIpv4Interfaces().filter(
    (i) => !i.address.startsWith("169.254.") && !i.name.startsWith("docker") && !i.name.startsWith("veth"),
  );
  if (ifaces.length === 0) return null;
  return ifaces.sort((x, y) => scoreIface(y) - scoreIface(x))[0].address;
}

function scoreIface(iface: IfaceInfo): number {
  let score = 0;
  if (iface.address.startsWith("192.168.")) score += 4;
  if (iface.address.startsWith("10.")) score += 3;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(iface.address)) score += 2;
  if (/^(wlan|wl|wifi|en0|wlp)/i.test(iface.name)) score += 5;
  return score;
}
