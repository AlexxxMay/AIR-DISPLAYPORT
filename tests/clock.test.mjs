import test from "node:test";
import assert from "node:assert/strict";
import { AbrController, ClockSync, VideoScheduler, clamp } from "../core/dist/clock.js";

test("clock sync recovers a known offset with a clean link", () => {
  const sync = new ClockSync();
  const offset = 5400; // receiver clock ahead of sender by 5.4 s
  for (let i = 0; i < 8; i++) {
    const t0 = 1000 + i * 1000;
    const t1 = t0 + 10 - offset + offset; // sender receives 10 ms later (local receiver scale)
    // Compose consistent numbers: sender time = receiver time - offset
    const receiverSend = t0;
    const oneWay = 10;
    const senderReceive = receiverSend + oneWay - offset;
    const senderSend = senderReceive + 1;
    const receiverReceive = senderSend + oneWay + offset;
    sync.addSample(receiverSend, senderReceive, senderSend, receiverReceive);
  }
  assert.ok(sync.isSynced);
  assert.ok(Math.abs(sync.offsetMs - offset) < 25, `offset ${sync.offsetMs}`);
  assert.ok(sync.rttMs > 0 && sync.rttMs < 40);
});

test("clock sync rejects absurd samples and recovers", () => {
  const sync = new ClockSync();
  sync.addSample(0, 0, 0, -500); // negative rtt
  assert.equal(sync.isSynced, false);
  sync.addSample(1_000_000, 1_000_000, 1_000_000, 1_000_010);
  assert.ok(sync.isSynced);
});

test("delay estimation converts sender timestamps to local time", () => {
  const sync = new ClockSync();
  sync.addSample(1000, 51000 - 50000 + 1000, 51010 - 50000 + 1000, 100010 - 50000 + 1000 - 100000 + 100000);
  const local = sync.toLocal(5000);
  assert.ok(Number.isFinite(local));
});

test("video scheduler evicts stale frames instead of queuing them", () => {
  const scheduler = new VideoScheduler();
  for (let i = 0; i < 10; i++) scheduler.push({ ts: 1000 + i, data: i, seq: i });
  assert.ok(scheduler.pending <= 3, "queue must stay bounded");
  assert.ok(scheduler.evictedCount >= 7);
});

test("video scheduler plays frames whose deadline passed", () => {
  const scheduler = new VideoScheduler();
  scheduler.push({ ts: 1000, data: "a", seq: 1 });
  const played = scheduler.next(1000 + 10_000);
  assert.equal(played?.data, "a");
  assert.equal(scheduler.next(20_000), null);
});

test("adaptive delay grows with jitter and stays bounded", () => {
  const scheduler = new VideoScheduler();
  const start = scheduler.baseDelay;
  for (let i = 0; i < 100; i++) scheduler.observeDelay(i % 2 === 0 ? 10 : 160);
  assert.ok(scheduler.baseDelay > start);
  assert.ok(scheduler.baseDelay <= 180);
  const stable = new VideoScheduler();
  for (let i = 0; i < 200; i++) stable.observeDelay(30);
  assert.ok(stable.baseDelay < 60, `stable link keeps delay low: ${stable.baseDelay}`);
});

test("ABR lowers the bitrate when the receiver cannot keep up", () => {
  const abr = new AbrController(4_000_000);
  let rate = abr.targetBitrate;
  for (let i = 0; i < 5; i++) rate = abr.update(12, 30, 0);
  assert.ok(rate < 4_000_000, `bitrate should drop, got ${rate}`);
  assert.ok(rate >= 600_000);
});

test("ABR raises the bitrate gently on a healthy link", () => {
  const abr = new AbrController(2_000_000);
  let rate = abr.targetBitrate;
  for (let i = 0; i < 20; i++) rate = abr.update(30, 30, 0);
  assert.ok(rate > 2_000_000);
  assert.ok(rate <= 12_000_000);
});

test("clamp is total", () => {
  assert.equal(clamp(-5, 0, 10), 0);
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(50, 0, 10), 10);
});
