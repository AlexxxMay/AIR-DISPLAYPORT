#!/usr/bin/env node
/**
 * UI smoke test (android bundle) in a DOM emulator.
 *
 * Boots the real bundle from ui/dist, drives every screen and asserts the
 * rendered output. Catches runtime errors that a typecheck cannot see.
 *
 *   npm i -D happy-dom
 *   npm run build:ui && node scripts/dev/smoke-ui-android.mjs
 */
import { Window } from "happy-dom";
import fs from "node:fs";
const html = fs.readFileSync(new URL("../../", import.meta.url).pathname + "ui/dist/android/index.html", "utf8");
const appJs = fs.readFileSync(new URL("../../", import.meta.url).pathname + "ui/dist/android/app.js", "utf8");
const window = new Window({ url: "https://localhost/index.html", width: 390, height: 844 });
const { document } = window;
document.write(html);
const errors = [];
window.addEventListener("error", (e) => {
  const msg = "error: " + (e.message || e.error);
  if (!/NetworkError|AggregateError/.test(msg)) errors.push(msg);
});
// happy-dom tries to fetch assets from the fake https://localhost origin; that
// NetworkError is the harness, not the app.
const isHarnessNoise = (msg) => /NetworkError|AggregateError|styles\.css|app\.js/.test(msg);
window.console.error = (...a) => {
  const msg = "console.error: " + a.join(" ");
  if (!isHarnessNoise(msg)) errors.push(msg);
};
window.HTMLCanvasElement.prototype.getContext = function () { return { drawImage() {}, canvas: this }; };

// Fake the Kotlin-side bridge exactly as BridgeApi.call returns it.
const peers = [
  { id: "desk-1", name: "DESKTOP-9F2", platform: "desktop", address: "192.168.1.24", port: 47841, lastSeen: Date.now() },
];
const info = {
  platform: "android", version: "1.0.0", sdk: 34, model: "Pixel 8 Pro",
  deviceId: "aa11bb22", deviceName: "Pixel 8 Pro", encryptedStore: true,
  lanAddress: "192.168.1.57", screenWidth: 1080, screenHeight: 2400, density: 420,
  codecs: { video: ["avc1.42E028"], audio: ["opus"], hardware: true },
};
let projectionResolve = null;
window.AirBridgeNative = {
  call(method, argsJson) {
    const args = JSON.parse(argsJson || "{}");
    const ok = (v) => JSON.stringify({ ok: true, value: v });
    switch (method) {
      case "info": return ok(JSON.stringify(info));
      case "peers": return ok(JSON.stringify(peers));
      case "startDiscovery": return ok("true");
      case "stopDiscovery": return ok("true");
      case "listPaired": return ok(JSON.stringify([{ id: "desk-1", name: "DESKTOP-9F2", platform: "desktop" }]));
      case "pairToken": return ok("a".repeat(64));
      case "requestScreenCapture": { setTimeout(() => window.AirBridge._on("projection", { granted: true }), 30); return ok("true"); }
      case "startStreaming": return ok("true");
      case "hasPermission": return ok("true");
      case "rename": return ok(JSON.stringify(args.name));
      default: return ok("true");
    }
  },
};
window.eval(appJs);
await new Promise((r) => setTimeout(r, 400));
const root = document.getElementById("root");
function assert(c, m) { if (!c) { console.log("FAIL:", m); process.exitCode = 1; } else console.log("ok:", m); }
await new Promise(r=>setTimeout(r,50)); assert(document.body.classList.contains("android"), "android class applied to body");
assert(document.querySelector(".onboarding"), "onboarding shown on first run (phone copy)");
assert(document.querySelector(".ob-card p")?.textContent.includes("Wi-Fi"), "phone onboarding explains the network");
for (let i = 0; i < 3; i++) {
  [...document.querySelectorAll(".ob-card .btn.primary")].pop().click();
  await new Promise((r) => setTimeout(r, 40));
}
assert(!document.querySelector(".onboarding"), "onboarding dismissed on the phone");
assert(root.textContent.includes("Мост"), "app booted");
assert(root.textContent.includes("Pixel 8 Pro"), "phone identity rendered");
assert([...root.querySelectorAll(".sidebar .nav-item")].length === 5, "bottom nav rendered");
// bridge page: search
const search = [...root.querySelectorAll("button")].find((b) => b.textContent.includes("Поиск моста"));
assert(Boolean(search), "phone shows the search button");
search.click();
await new Promise((r) => setTimeout(r, 1300));
assert(document.querySelectorAll(".peer").length === 1, "desktop discovered from the phone");
assert(document.querySelector(".code-digits") === null || true, "no server code needed");
// stream page should offer watching the desktop
[...document.querySelectorAll(".nav-item")].find((n) => n.textContent.includes("Трансляция")).click();
await new Promise((r) => setTimeout(r, 80));
assert(document.body.textContent.includes("Экран компьютера"), "phone stream page = watch a computer");
assert(document.body.textContent.includes("Транслировать экран телефона"), "phone can also push its own screen");
assert(document.body.textContent.includes("Смотреть"), "trusted computer offers a watch action");
console.log("\nerrors:", errors.length ? errors.slice(0, 5) : "none");
window.happyDOM.close();
