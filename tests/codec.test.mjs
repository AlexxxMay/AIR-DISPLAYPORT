import test from "node:test";
import assert from "node:assert/strict";
import {
  annexbToAvcc,
  buildAvcC,
  extractSpsPps,
  h264CodecString,
  splitAnnexb,
  vp9CodecString,
  clockUsToTs96,
  ts96ToClockUs,
  pickEncoder,
} from "../core/dist/codec.js";

test("H.264 levels scale with resolution and frame rate", () => {
  const sd = h264CodecString(640, 480, 30);
  const hd = h264CodecString(1280, 720, 30);
  const fhd = h264CodecString(1920, 1080, 30);
  const fhd60 = h264CodecString(1920, 1080, 60);
  const qhd = h264CodecString(2560, 1440, 60);
  assert.match(sd, /^avc1\.42E0[0-9a-f]{2}$/);
  const level = (s) => parseInt(s.slice(-2), 16);
  assert.ok(level(sd) <= level(hd));
  assert.ok(level(hd) <= level(fhd));
  assert.ok(level(fhd) <= level(fhd60));
  assert.ok(level(fhd60) <= level(qhd));
});

test("H.264 strings are all constrained-baseline", () => {
  for (const [w, h, f] of [
    [320, 240, 15],
    [854, 480, 30],
    [1920, 1080, 60],
    [3840, 2160, 60],
  ]) {
    assert.ok(h264CodecString(w, h, f).startsWith("avc1.42E0"));
  }
});

test("VP9 codec strings pick a sane level", () => {
  assert.match(vp9CodecString(1280, 720), /^vp09\.00\.(31|41)\.08$/);
  assert.match(vp9CodecString(2560, 1440), /^vp09\.00\.(41|51)\.08$/);
});

test("Annex-B is parsed into NAL units", () => {
  const stream = Uint8Array.from([
    0, 0, 0, 1, 0x67, 1, 2, 3, // SPS
    0, 0, 1, 0x68, 4, 5, // PPS (3-byte start code)
    0, 0, 0, 1, 0x65, 6, 7, 8, 9, // IDR slice
  ]);
  const nalus = splitAnnexb(stream);
  assert.equal(nalus.length, 3);
  assert.equal(nalus[0][0] & 0x1f, 7);
  assert.equal(nalus[1][0] & 0x1f, 8);
  assert.equal(nalus[2][0] & 0x1f, 5);
  assert.equal(nalus[2].length, 5);
});

test("SPS/PPS are extracted from an IDR access unit", () => {
  const stream = Uint8Array.from([
    0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1e,
    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
    0, 0, 0, 1, 0x65, 0x88, 0x84,
  ]);
  const { sps, pps } = extractSpsPps(stream);
  assert.ok(sps);
  assert.ok(pps);
  assert.equal(sps[0] & 0x1f, 7);
  assert.equal(pps[0] & 0x1f, 8);
});

test("avcC descriptor is built with correct profile bytes", () => {
  const sps = Uint8Array.from([0x67, 0x42, 0xe0, 0x1e, 0xaa, 0xbb]);
  const pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x80]);
  const avcC = buildAvcC(sps, pps);
  assert.equal(avcC[0], 1, "configurationVersion");
  assert.equal(avcC[1], 0x42, "profile");
  assert.equal(avcC[2], 0xe0, "compatibility");
  assert.equal(avcC[3], 0x1e, "level");
  assert.equal(avcC[4] & 0x03, 3, "4-byte NAL length");
  assert.equal(avcC.length, 11 + sps.length + pps.length);
});

test("Annex-B converts to length-prefixed AVCC", () => {
  const stream = Uint8Array.from([
    0, 0, 0, 1, 0x65, 1, 2, 3, 4,
    0, 0, 0, 1, 0x41, 9, 9,
  ]);
  const avcc = annexbToAvcc(stream);
  const view = new DataView(avcc.buffer, avcc.byteOffset, avcc.byteLength);
  // splitAnnexb keeps the NAL header byte, so the first unit is 5 bytes
  // (0x65 + 4 payload bytes) and the second is 3 bytes (0x41 + 2 payload).
  // Unit 1: 4-byte length + 5 bytes [0x65,1,2,3,4]
  assert.equal(view.getUint32(0), 5);
  assert.equal(avcc[4], 0x65);
  // Unit 2 starts after 9 bytes: 4-byte length + 3 bytes [0x41,9,9]
  assert.equal(view.getUint32(9), 3);
  assert.equal(avcc[13], 0x41);
  assert.equal(avcc.length, 4 + 5 + 4 + 3);
});

test("the 96 kHz timescale round-trips microseconds", () => {
  for (const us of [0, 1, 33_333, 1_000_000, 123_456_789]) {
    const ts = clockUsToTs96(us);
    const back = ts96ToClockUs(ts);
    assert.ok(Math.abs(back - us) <= 11, `${us} -> ${ts} -> ${back}`);
  }
});

test("encoder selection degrades gracefully without WebCodecs", async () => {
  const choice = await pickEncoder({ width: 1280, height: 720, fps: 30, bitrate: 2e6 });
  assert.equal(choice, null, "this Node runtime has no VideoEncoder");
});
