#!/usr/bin/env node
/**
 * UI smoke test (desktop bundle) in a DOM emulator.
 *
 * Boots the real bundle from ui/dist, drives every screen and asserts the
 * rendered output. Catches runtime errors that a typecheck cannot see.
 *
 *   npm i -D happy-dom
 *   npm run build:ui && node scripts/dev/smoke-ui-desktop.mjs
 */
import { Window } from "happy-dom";
import fs from "node:fs";

const projectRoot = new URL("../../", import.meta.url).pathname;
const html = fs.readFileSync(`${projectRoot}ui/dist/desktop/index.html`, "utf8");
const appJs = fs.readFileSync(`${projectRoot}ui/dist/desktop/app.js`, "utf8");
const mock = fs.readFileSync(`${projectRoot}scripts/dev/mock-air.js`, "utf8");

const window = new Window({ url: "http://127.0.0.1:5173/", width: 1180, height: 780 });
const { document } = window;
document.write(html);

const errors = [];
window.addEventListener("error", (e) => errors.push("error: " + (e.message || e.error)));
window.console.error = (...a) => errors.push("console.error: " + a.join(" "));
window.console.warn = () => {};
// canvas stubs for the viewer
window.HTMLCanvasElement.prototype.getContext = function (kind) {
  if (kind === "2d") return { drawImage() {}, canvas: this };
  return null;
};
// run mock + app
window.eval(mock);
window.eval(appJs);
await new Promise((r) => setTimeout(r, 300));

const root = document.getElementById("root");
const text = root.textContent;
function assert(cond, msg) { if (!cond) { console.log("FAIL:", msg); process.exitCode = 1; } else console.log("ok:", msg); }
await new Promise((r) => setTimeout(r, 150));

// First run shows the three-step onboarding; walk it.
assert(document.querySelector(".onboarding"), "onboarding shown on first run");
const nextBtn = () => [...document.querySelectorAll(".ob-card .btn.primary")].pop();
for (let i = 0; i < 3; i++) {
  nextBtn().click();
  await new Promise((r) => setTimeout(r, 40));
}
assert(!document.querySelector(".onboarding"), "onboarding dismissed after the last step");
assert(window.localStorage.getItem("airdp.onboarding") === "done", "onboarding completion is persisted");

assert(root.querySelector(".titlebar .brand")?.textContent.includes("AIR-DISPLAYPORT"), "titlebar renders brand");
assert(root.querySelector(".sidebar")?.children.length >= 5, "sidebar has 5 nav items");
assert(text.includes("Поиск моста"), "connect page offers the search action");
assert(text.includes("Как это работает"), "connect page explains the flow");
assert(root.querySelector(".radar"), "radar element present");
assert(text.includes("DESKTOP-9F2"), "device name from bridge is shown");

// click "Поиск моста" (desktop)
const searchBtn = [...root.querySelectorAll("button")].find((b) => b.textContent.includes("Поиск моста"));
searchBtn.click();
await new Promise((r) => setTimeout(r, 1500));
assert(document.querySelectorAll(".peer").length === 2, "two peers discovered after search");
assert(document.querySelector(".code-digits")?.textContent.replace(/\s/g, "").length === 6, "6-digit pairing code shown");

// navigate to quality
const navs = [...document.querySelectorAll(".nav-item")];
navs.find((n) => n.textContent.includes("Качество")).click();
await new Promise((r) => setTimeout(r, 50));
assert(document.querySelectorAll(".q-opt").length === 5, "five quality presets");
assert(document.body.textContent.includes("1280×720") || document.body.textContent.includes("2560×1440"), "presets show resolutions");

// devices
document.querySelectorAll(".nav-item").forEach ? null : null;
[...document.querySelectorAll(".nav-item")].find((n) => n.textContent.includes("Устройства")).click();
await new Promise((r) => setTimeout(r, 50));
assert(document.body.textContent.includes("Pixel 8 Pro"), "paired device listed");
assert(document.body.textContent.includes("Проверка окружения"), "environment checklist present");

// stream page + start
[...document.querySelectorAll(".nav-item")].find((n) => n.textContent.includes("Трансляция")).click();
await new Promise((r) => setTimeout(r, 50));
const startBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Начать трансляцию"));
assert(Boolean(startBtn), "stream page has start control");
startBtn.click();
// The phone connects a beat later: auth, then vcfg, then stats.
await new Promise((r) => setTimeout(r, 3200));
// With a phone connected this desktop pulls the phone's screen, so the panel
// switches to receive mode rather than send mode.
assert(document.body.textContent.includes("Приём экрана"), "receive state is shown");
assert(document.body.textContent.includes("2.4 Мбит/с") || /\d\.\d Мбит\/с/.test(document.body.textContent), "bitrate from the engine is shown");
assert(document.querySelector(".hud .chip"), "live HUD renders");
assert(/\d+\s*мс/.test(document.querySelector(".hud")?.textContent || ""), "latency is displayed in ms");

// settings page
[...document.querySelectorAll(".nav-item")].find((n) => n.textContent.includes("Настройки")).click();
await new Promise((r) => setTimeout(r, 50));
assert(document.body.textContent.includes("Безопасность"), "settings shows security section");
assert(document.body.textContent.includes("хранилище"), "key store state shown");

console.log("\nerrors:", errors.length ? errors : "none");
window.happyDOM.close();
