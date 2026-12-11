#!/usr/bin/env node
/**
 * Cross-checks the JS side of the native bridge against the Kotlin side.
 *
 * The bridge is a string-keyed RPC (`AirBridgeNative.call(method, json)`), so
 * a typo on either side only shows up as "unknown method" on a real phone.
 * This script fails the build when the two disagree.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bridgeTs = readFileSync(path.join(root, "ui/src/bridge.ts"), "utf8");
const bridgeApi = readFileSync(
  path.join(root, "android/app/src/main/java/app/airdisplayport/stream/BridgeApi.kt"),
  "utf8",
);

const jsMethods = new Set(
  // call("x"), call<T>("x"), callRaw<T>("x"), callRaw("x")
  [...bridgeTs.matchAll(/\bcall(?:Raw)?(?:<[^>]*>)?\(\s*"([a-zA-Z]+)"/g)].map((m) => m[1]),
);
const kotlinMethods = new Set(
  // `"a" ->` and `"a", "b" ->` case labels
  [...bridgeApi.matchAll(/^\s*((?:"[a-zA-Z]+"\s*,?\s*)+)->/gm)].flatMap((m) =>
    [...m[1].matchAll(/"([a-zA-Z]+)"/g)].map((x) => x[1]),
  ),
);

// Events Kotlin pushes into the WebView: "_on(channel, …)".
const kotlinEvents = new Set(
  [
    ...readFileSync(
      path.join(root, "android/app/src/main/java/app/airdisplayport/stream/NativeBridge.kt"),
      "utf8",
    ).matchAll(/emitJs\(\s*"([a-zA-Z-]+)"/g),
  ].map((m) => m[1]),
  ...[...readFileSync(
    path.join(root, "android/app/src/main/java/app/airdisplayport/stream/StreamService.kt"),
    "utf8",
  ).matchAll(/notifyUi\(\s*"([a-zA-Z-]+)"/g)].map((m) => m[1]),
  ...[...readFileSync(
    path.join(root, "android/app/src/main/java/app/airdisplayport/stream/StreamService.kt"),
    "utf8",
  ).matchAll(/BridgeBus\.emit\(\s*"([a-zA-Z-]+)"/g)].map((m) => m[1]),
);
const jsHandled = new Set(
  [...bridgeTs.matchAll(/channel === "([a-zA-Z-]+)"/g)].map((m) => m[1]),
);

const problems = [];
for (const m of jsMethods) {
  if (!kotlinMethods.has(m)) problems.push(`JS calls "${m}" but BridgeApi has no case for it`);
}
for (const e of kotlinEvents) {
  if (!jsHandled.has(e)) problems.push(`Kotlin emits "${e}" but bridge.ts does not handle it`);
}

// Every bridge.foo(...) call in BridgeApi must exist in NativeBridge.kt.
const nativeBridge = readFileSync(
  path.join(root, "android/app/src/main/java/app/airdisplayport/stream/NativeBridge.kt"),
  "utf8",
);
const nativeFuns = new Set([...nativeBridge.matchAll(/\bfun\s+([a-zA-Z]+)\s*\(/g)].map((m) => m[1]));
const apiCalls = new Set([...bridgeApi.matchAll(/\bbridge\.([a-zA-Z]+)\(/g)].map((m) => m[1]));
for (const fn of apiCalls) {
  if (!nativeFuns.has(fn)) problems.push(`BridgeApi calls bridge.${fn}() but NativeBridge has no such fun`);
}

const fmt = (s) => [...s].sort().join(", ");
console.log("JS → Kotlin:", fmt(jsMethods));
console.log("Kotlin → JS:", fmt(kotlinEvents));
console.log("BridgeApi → NativeBridge:", fmt(apiCalls));
for (const p of problems) console.log("PROBLEM:", p);
console.log(problems.length ? `${problems.length} problem(s)` : "bridge surface consistent");
process.exit(problems.length ? 1 : 0);
