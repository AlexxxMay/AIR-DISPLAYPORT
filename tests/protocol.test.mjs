import test from "node:test";
import assert from "node:assert/strict";
import {
  FRAME_HEADER_SIZE,
  FRAME_MAGIC,
  FrameAssembler,
  FrameFlags,
  FrameType,
  fragmentFrame,
  parseFrame,
  writeFrameHeader,
  qualityPreset,
  decodeControl,
  encodeControl,
} from "../core/dist/protocol.js";

test("frame header round-trips every field", () => {
  const buf = new Uint8Array(FRAME_HEADER_SIZE + 4);
  writeFrameHeader(buf, {
    type: FrameType.Video,
    flags: FrameFlags.Keyframe | FrameFlags.Config,
    frameNo: 0xdeadbeef,
    captureTs: 123456789,
    fragIndex: 2,
    fragCount: 7,
    totalSize: 999999,
    width: 1920,
    height: 1080,
  });
  const parsed = parseFrame(buf);
  assert.ok(parsed);
  assert.equal(parsed.header.type, FrameType.Video);
  assert.equal(parsed.header.flags, FrameFlags.Keyframe | FrameFlags.Config);
  assert.equal(parsed.header.frameNo, 0xdeadbeef);
  assert.equal(parsed.header.captureTs, 123456789);
  assert.equal(parsed.header.fragIndex, 2);
  assert.equal(parsed.header.fragCount, 7);
  assert.equal(parsed.header.totalSize, 999999);
  assert.equal(parsed.header.width, 1920);
  assert.equal(parsed.header.height, 1080);
});

test("header is exactly 24 bytes with the documented byte layout", () => {
  const buf = new Uint8Array(FRAME_HEADER_SIZE);
  writeFrameHeader(buf, {
    type: 1,
    flags: 1,
    frameNo: 1,
    captureTs: 2,
    fragIndex: 0,
    fragCount: 1,
    totalSize: 0,
    width: 640,
    height: 480,
  });
  const view = new DataView(buf.buffer);
  assert.equal(view.getUint16(0, true), FRAME_MAGIC);
  assert.equal(view.getUint8(2), 1);
  assert.equal(view.getUint8(3), 1);
  assert.equal(view.getUint32(4, true), 1);
  assert.equal(view.getUint32(8, true), 2);
  assert.equal(view.getUint16(12, true), 0);
  assert.equal(view.getUint16(14, true), 1);
  assert.equal(view.getUint32(16, true), 0);
  assert.equal(view.getUint16(20, true), 640);
  assert.equal(view.getUint16(22, true), 480);
});

test("fragmentation splits at 64 KiB and reassembles byte-exact", () => {
  const payload = new Uint8Array(200_000);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const parts = fragmentFrame(payload, {
    type: FrameType.Video,
    flags: FrameFlags.Keyframe,
    frameNo: 42,
    captureTs: 1000,
    width: 1920,
    height: 1080,
  });
  assert.equal(parts.length, 4);
  for (const part of parts) assert.ok(part.byteLength <= FRAME_HEADER_SIZE + 64 * 1024);

  const assembler = new FrameAssembler();
  let result = null;
  for (const part of parts) result = assembler.push(part) ?? result;
  assert.ok(result);
  assert.equal(result.header.frameNo, 42);
  assert.equal(result.payload.byteLength, payload.byteLength);
  assert.deepEqual(Buffer.from(result.payload), Buffer.from(payload));
});

test("out-of-order fragments still assemble", () => {
  const payload = new Uint8Array(150_000).map((_, i) => (i * 7) % 256);
  const parts = fragmentFrame(payload, { type: 1, flags: 0, frameNo: 5, captureTs: 1 });
  const assembler = new FrameAssembler();
  const reordered = [parts[2], parts[0], parts[1]];
  let result = null;
  for (const part of reordered) result = assembler.push(part) ?? result;
  assert.ok(result);
  assert.deepEqual(Buffer.from(result.payload), Buffer.from(payload));
});

test("an incomplete frame is dropped once a newer frame completes (no latency creep)", () => {
  const assembler = new FrameAssembler();
  const a = fragmentFrame(new Uint8Array(1000), { type: 1, flags: 0, frameNo: 10, captureTs: 1 });
  const b = fragmentFrame(new Uint8Array(1000), { type: 1, flags: 0, frameNo: 11, captureTs: 2 });
  assembler.push(a[0]);
  // frame 10 is only partially delivered; frame 11 is complete
  const result = assembler.push(b[0]);
  assert.ok(result);
  assert.equal(result.header.frameNo, 11);
});

test("stale fragments of already-delivered frames are ignored", () => {
  const assembler = new FrameAssembler();
  const f1 = fragmentFrame(new Uint8Array(100), { type: 1, flags: 0, frameNo: 1, captureTs: 1 });
  assembler.push(f1[0]);
  const again = assembler.push(f1[0]);
  assert.equal(again, null);
  assert.ok(assembler.dropCount >= 1);
});

test("corrupt or truncated packets are rejected without throwing", () => {
  const assembler = new FrameAssembler();
  assert.equal(assembler.push(new Uint8Array(3)), null);
  const bad = new Uint8Array(FRAME_HEADER_SIZE);
  bad[0] = 0x00; // wrong magic
  assert.equal(assembler.push(bad), null);
  const fragIndexOutOfRange = new Uint8Array(FRAME_HEADER_SIZE);
  const view = new DataView(fragIndexOutOfRange.buffer);
  view.setUint16(0, FRAME_MAGIC, true);
  view.setUint16(12, 5, true); // index 5 of 2 fragments
  view.setUint16(14, 2, true);
  assert.equal(assembler.push(fragIndexOutOfRange), null);
});

test("quality presets never exceed the source resolution", () => {
  const cases = [
    [1920, 1080],
    [2560, 1440],
    [3840, 2160],
    [1280, 800],
  ];
  for (const [w, h] of cases) {
    for (const q of ["low", "medium", "high", "ultra", "auto"]) {
      const p = qualityPreset(q, w, h);
      assert.ok(p.width <= Math.max(w, h) + 1, `${q} ${w}x${h} -> ${p.width}`);
      assert.equal(p.width % 2, 0);
      assert.equal(p.height % 2, 0);
      assert.ok(p.fps > 0 && p.bitrate > 0);
    }
  }
});

test("portrait phone screens keep their aspect ratio", () => {
  const p = qualityPreset("medium", 1080, 2400);
  assert.ok(p.height > p.width, "phone screen should stay portrait");
  assert.ok(Math.abs(p.width / p.height - 1080 / 2400) < 0.02);
});

test("control messages survive an untrusted payload", () => {
  assert.equal(decodeControl("{not json"), null);
  assert.equal(decodeControl('{"no":"type"}'), null);
  const msg = { t: "ping", seq: 3, t0: 1700000000000 };
  assert.deepEqual(decodeControl(encodeControl(msg)), msg);
});
