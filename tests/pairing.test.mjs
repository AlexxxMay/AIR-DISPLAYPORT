import test from "node:test";
import assert from "node:assert/strict";
import {
  PAIR_CODE_LENGTH,
  authMessage,
  PairAttemptTracker,
  authMac,
  authOkMac,
  normalizePairCode,
  pairMac,
  randomPairCode,
  safeEqual,
  splitCodeForDisplay,
  verifyMac,
} from "../core/dist/pairing.js";

test("pairing codes are exactly six digits", () => {
  for (let i = 0; i < 200; i++) {
    const code = randomPairCode();
    assert.match(code, /^\d{6}$/);
    assert.equal(code.length, PAIR_CODE_LENGTH);
  }
});

test("typed codes are normalised from any user input", () => {
  assert.equal(normalizePairCode(" 123 456 "), "123456");
  assert.equal(normalizePairCode("12-34-56"), "123456");
  assert.equal(normalizePairCode("abcdefgh"), "");
  assert.equal(normalizePairCode("999999999999"), "999999");
});

test("display splits the code into two groups of three", () => {
  assert.deepEqual(splitCodeForDisplay("482913"), ["482", "913"]);
});

test("pair MAC is deterministic and code-sensitive", async () => {
  const a = await pairMac("123456", "dev-A", "nonce-1", 1700000000000);
  const b = await pairMac("123456", "dev-A", "nonce-1", 1700000000000);
  const c = await pairMac("123457", "dev-A", "nonce-1", 1700000000000);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 64, "sha256 hex");
});

test("pair MAC is bound to the nonce, the device and the time", async () => {
  const base = await pairMac("123456", "dev-A", "nonce-1", 1700000000000);
  assert.notEqual(base, await pairMac("123456", "dev-A", "nonce-2", 1700000000000));
  assert.notEqual(base, await pairMac("123456", "dev-B", "nonce-1", 1700000000000));
  assert.notEqual(base, await pairMac("123456", "dev-A", "nonce-1", 1700000000001));
});

test("stale pairing proofs are rejected even with a valid MAC", async () => {
  const old = Date.now() - 5 * 60 * 1000;
  const mac = await pairMac("123456", "dev-A", "n", old);
  assert.equal(await verifyMac("pair", "123456", "dev-A", "n", old, mac), false);
  const now = Date.now();
  const fresh = await pairMac("123456", "dev-A", "n", now);
  assert.equal(await verifyMac("pair", "123456", "dev-A", "n", now, fresh), true);
});

test("the client proof and the server confirmation use distinct messages", async () => {
  const token = "a".repeat(64);
  const time = Date.now();
  const client = await authMac(token, "phone", "nonce", time);
  const server = await authOkMac(token, "nonce", time);
  assert.notEqual(client, server, "reflecting one MAC as the other must not work");
  assert.equal(await verifyMac("token", token, "phone", "nonce", time, client), true);
  // The server confirmation binds a different domain separator, so a hostile
  // relay cannot bounce it back as a valid client proof.
  assert.equal(await verifyMac("token", token, "phone", "nonce", time, server), false);
  assert.match(authMessage("phone", "nonce", time), /^airdp-auth\|1\|/);
});

test("a MAC is bound to the session nonce (replay across sessions fails)", async () => {
  const token = "b".repeat(64);
  const time = Date.now();
  const macSessionA = await authMac(token, "phone", "nonce-A", time);
  assert.equal(await verifyMac("token", token, "phone", "nonce-B", time, macSessionA), false);
});

test("constant-time comparison behaves like equality", () => {
  assert.equal(safeEqual("abc123", "abc123"), true);
  assert.equal(safeEqual("abc123", "abc124"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), true);
});

test("a wrong code produces a different MAC than the right one", async () => {
  const right = await pairMac("000000", "d", "n", 1700000000000);
  const wrong = await pairMac("000001", "d", "n", 1700000000000);
  assert.equal(safeEqual(right, wrong), false);
});

test("pair attempts are limited to five", () => {
  const tracker = new PairAttemptTracker();
  assert.equal(tracker.attemptsLeft, 5);
  for (let i = 0; i < 4; i++) tracker.registerFailure();
  assert.equal(tracker.attemptsLeft, 1);
  assert.equal(tracker.expired, false);
  tracker.registerFailure();
  assert.equal(tracker.expired, true, "the window must close after the fifth try");
  assert.equal(tracker.attemptsLeft, 0);
});
