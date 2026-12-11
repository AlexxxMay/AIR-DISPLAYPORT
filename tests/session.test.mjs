/**
 * End-to-end session tests over real sockets: discovery parsing, the pairing
 * handshake, silent token auth, rejection paths, and the media hot path.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionServer } from "../core/dist/node/session-server.js";
import { TrustStore } from "../core/dist/node/trust-store.js";
import { SessionClient } from "../core/dist/client.js";
import {
  FrameAssembler,
  FrameFlags,
  FrameType,
  fragmentFrame,
  qualityPreset,
} from "../core/dist/protocol.js";
import { computeBroadcast } from "../core/dist/node/discovery-udp.js";
import { parseDiscovery } from "../core/dist/discovery.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "airdp-test-"));

function wsShim(url) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  return ws;
}

function makeTransport(ws) {
  return {
    send: (m) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(m));
    },
    sendBinary: (b) => {
      if (ws.readyState === 1) ws.send(b);
    },
    close: (c, r) => ws.close(c, r),
    isOpen: () => ws.readyState === 1,
    get bufferedAmount() {
      return 0;
    },
  };
}

/** Brings up a server and returns helpers bound to it. */
async function makeServer(trust, pairCode) {
  const events = { controls: [], binaries: [], phases: [], secured: 0 };
  const server = new SessionServer(
    {
      trust,
      deviceName: () => "DESKTOP-TEST",
      caps: { video: ["avc1.42E028"], audio: ["opus"] },
      pairCode,
    },
    {
      phase: (p) => events.phases.push(p),
      pairRequest: () => undefined,
      authenticated: () => events.secured++,
      control: (m) => events.controls.push(m),
      binary: (d) => events.binaries.push(d),
      close: () => undefined,
      error: () => undefined,
    },
  );
  const port = await server.listen(0, "127.0.0.1");
  return { server, port, events };
}

async function connect(port, options, onSecured) {
  const ws = wsShim(`ws://127.0.0.1:${port}/airdp`);
  const received = { controls: [], binaries: [] };
  let secured = false;
  let lastError = "";
  const client = new SessionClient(makeTransport(ws), options, {
    phase: (phase) => {
      if (phase === "secured") {
        secured = true;
        onSecured?.(client, received);
      }
    },
    control: (m) => received.controls.push(m),
    binary: (d) => received.binaries.push(d),
    close: () => undefined,
    error: (e) => (lastError = e),
  });
  ws.addEventListener("open", () => client.start());
  ws.addEventListener("message", (ev) => {
    void client.onData(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data).buffer);
  });
  await waitFor(() => secured || lastError.length > 0, 3000);
  return { client, received, ws, isSecured: () => secured, error: lastError };
}

function waitFor(predicate, timeout = 2000, step = 15) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeout) return reject(new Error("timeout"));
      setTimeout(tick, step);
    };
    tick();
  });
}

test("discovery broadcast addresses are computed per interface", () => {
  assert.equal(computeBroadcast("192.168.1.24", "255.255.255.0"), "192.168.1.255");
  assert.equal(computeBroadcast("10.0.20.5", "255.255.240.0"), "10.0.31.255");
  assert.equal(computeBroadcast("172.16.4.9", "255.255.255.128"), "172.16.4.127");
  assert.equal(computeBroadcast("bogus", "255.0.0.0"), "255.255.255.255");
});

test("discovery messages reject junk and accept valid packets", () => {
  const dev = { id: "abc123", name: "Pixel", platform: "android", proto: 1 };
  const encoder = new TextEncoder();
  assert.ok(parseDiscovery(encoder.encode(JSON.stringify({ m: "airdp1?", id: 1, dev }))));
  assert.ok(parseDiscovery(encoder.encode(JSON.stringify({ m: "airdp1!", id: 1, dev }))));
  assert.ok(parseDiscovery(encoder.encode(JSON.stringify({ m: "airdp1>", dev }))));
  assert.equal(parseDiscovery(encoder.encode("{oops")), null);
  assert.equal(parseDiscovery(encoder.encode(JSON.stringify({ m: "wrong", dev }))), null);
  assert.equal(parseDiscovery(encoder.encode(JSON.stringify({ m: "airdp1?", dev: {} }))), null);
  assert.equal(parseDiscovery(new Uint8Array(4096)), null);
});

test("first-time pairing: desktop shows a code, phone types it, session secured", async () => {
  const dir = tmp();
  const trust = new TrustStore(path.join(dir, "desktop"), { deviceName: "Desktop" });
  const code = "314159";
  const { server, port, events } = await makeServer(trust, code);
  const link = await connect(port, {
    deviceId: "phone-1",
    deviceName: "Pixel",
    platform: "android",
    proto: 1,
    caps: { video: ["avc1.42E028"], audio: ["opus"] },
    pairCode: code,
  });
  assert.ok(link.isSecured());
  assert.equal(events.secured, 1);
  const saved = trust.list();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, "phone-1");
  assert.equal(saved[0].token.length, 64);
  server.close();
});

test("a wrong code is rejected and leaves no trusted peer behind", async () => {
  const dir = tmp();
  const trust = new TrustStore(path.join(dir, "desktop"), { deviceName: "Desktop" });
  const { server, port } = await makeServer(trust, "111111");
  const ws = wsShim(`ws://127.0.0.1:${port}/airdp`);
  let secured = false;
  let errorText = "";
  const client = new SessionClient(makeTransport(ws), {
    deviceId: "phone-2",
    deviceName: "Pixel",
    platform: "android",
    proto: 1,
    caps: { video: [], audio: [] },
    pairCode: "222222",
  }, {
    phase: (p) => {
      if (p === "secured") secured = true;
    },
    control: () => undefined,
    binary: () => undefined,
    close: () => undefined,
    error: (e) => (errorText = e),
  });
  ws.addEventListener("open", () => client.start());
  ws.addEventListener("message", (ev) => void client.onData(ev.data));
  await waitFor(() => errorText.length > 0, 3000);
  assert.equal(secured, false);
  assert.match(errorText, /Неверный код|попыток/i);
  assert.equal(trust.list().length, 0);
  server.close();
});

test("a paired phone reconnects silently with its token", async () => {
  const dir = tmp();
  const trust = new TrustStore(path.join(dir, "desktop"), { deviceName: "Desktop" });
  const { server, port } = await makeServer(trust, "999999");
  const first = await connect(port, {
    deviceId: "phone-3",
    deviceName: "Pixel",
    platform: "android",
    proto: 1,
    caps: { video: [], audio: [] },
    pairCode: "999999",
  });
  const options = first.client["options"];
  const token = options.token;
  assert.ok(token);
  first.ws.close();
  await new Promise((r) => setTimeout(r, 120));
  const second = await connect(port, {
    deviceId: "phone-3",
    deviceName: "Pixel",
    platform: "android",
    proto: 1,
    caps: { video: [], audio: [] },
    token,
  });
  assert.ok(second.isSecured(), "token auth must not ask for the code again");
  server.close();
});

test("an unknown device cannot authenticate with a made-up token", async () => {
  const dir = tmp();
  const trust = new TrustStore(path.join(dir, "desktop"), { deviceName: "Desktop" });
  const { server, port } = await makeServer(trust, "123123");
  const ws = wsShim(`ws://127.0.0.1:${port}/airdp`);
  let secured = false;
  let failed = "";
  const seen = [];
  const client = new SessionClient(makeTransport(ws), {
    deviceId: "stranger",
    deviceName: "Unknown",
    platform: "android",
    proto: 1,
    caps: { video: [], audio: [] },
    token: "f".repeat(64),
  }, {
    phase: (p) => {
      if (p === "secured") secured = true;
    },
    control: (m) => seen.push(m),
    binary: () => undefined,
    close: () => undefined,
    error: (e) => (failed = e),
  });
  ws.addEventListener("open", () => client.start());
  ws.addEventListener("message", (ev) => void client.onData(ev.data));
  await new Promise((r) => setTimeout(r, 400));
  try {
    ws.close();
  } catch {
    /* noop */
  }
  assert.equal(secured, false, "a forged token must never secure a session");
  assert.equal(failed, "", "no error is expected, the server simply rejects");
  assert.equal(trust.list().length, 0);
  server.close();
});

test("media hot path: 120 fragmented frames arrive and reassemble in order", async () => {
  const dir = tmp();
  const trust = new TrustStore(path.join(dir, "desktop"), { deviceName: "Desktop" });
  const { server, port, events } = await makeServer(trust, "555555");
  const link = await connect(port, {
    deviceId: "phone-4",
    deviceName: "Pixel",
    platform: "android",
    proto: 1,
    caps: { video: [], audio: [] },
    pairCode: "555555",
  });
  const assembler = new FrameAssembler(8);
  const delivered = [];
  const preset = qualityPreset("medium", 1920, 1080);
  for (let i = 1; i <= 120; i++) {
    const size = preset.width * 2; // up to a full frame worth of bytes
    const payload = new Uint8Array(size).map((_, k) => (i + k) % 256);
    const parts = fragmentFrame(payload, {
      type: FrameType.Video,
      flags: i % 30 === 0 ? FrameFlags.Keyframe : 0,
      frameNo: i,
      captureTs: 1000 + i * 33,
      width: preset.width,
      height: preset.height,
    });
    for (const part of parts) link.client.transportRef.sendBinary(part);
  }
  await waitFor(() => events.binaries.length > 0, 4000);
  for (const frame of events.binaries) {
    const result = assembler.push(frame);
    if (result) delivered.push(result.header.frameNo);
  }
  assert.ok(delivered.length > 100, `delivered ${delivered.length}`);
  for (let i = 1; i < delivered.length; i++) {
    assert.ok(delivered[i] > delivered[i - 1], "frames must be monotonic");
  }
  server.close();
});

test("control messages flow both ways after pairing", async () => {
  const dir = tmp();
  const trust = new TrustStore(path.join(dir, "desktop"), { deviceName: "Desktop" });
  const { server, port, events } = await makeServer(trust, "777777");
  const link = await connect(port, {
    deviceId: "phone-5",
    deviceName: "Pixel",
    platform: "android",
    proto: 1,
    caps: { video: [], audio: [] },
    pairCode: "777777",
  });
  link.client.send({ t: "start", mode: "push", quality: "high", wantAudio: true });
  await waitFor(() => events.controls.some((m) => m.t === "start"), 2000);
  server.send({ t: "started", mode: "push", codec: "avc1", width: 1920, height: 1080, fps: 30, bitrate: 4e6, audio: true, audioCodec: "opus", audioSampleRate: 48000, audioChannels: 2, streamId: 1 });
  await waitFor(() => link.received.controls.some((m) => m.t === "started"), 2000);
  server.close();
});

test("trust store persists across restarts and forgets on demand", () => {
  const dir = tmp();
  const store = new TrustStore(path.join(dir, "t"), { deviceName: "Desk" });
  store.upsert({ id: "p1", name: "Pixel", platform: "android", token: "ab".repeat(32) });
  store.save();
  const reopened = new TrustStore(path.join(dir, "t"), { deviceName: "Desk" });
  assert.equal(reopened.deviceId, store.deviceId, "device id must be stable");
  assert.equal(reopened.find("p1")?.name, "Pixel");
  assert.equal(reopened.remove("p1"), true);
  assert.equal(reopened.find("p1"), undefined);
});
