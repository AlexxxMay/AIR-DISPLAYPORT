#!/usr/bin/env node
/**
 * Generates every app icon from one vector source: the "bridge beam" mark.
 * Outputs land in build/ (electron-builder) and android res/ folders.
 * Runs offline: @resvg/resvg-js rasterises SVG without a browser.
 */
import { Resvg } from "@resvg/resvg-js";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The mark: two devices (one wide, one narrow) connected by a beam, on a dark
 * squircle. Reads well at 16 px and at 1024 px.
 */
function svg({ size = 1024, monochrome = false, padding = 0 }) {
  const inner = size - padding * 2;
  const s = inner / 1024;
  const bg = monochrome ? "" : `
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#0d1526"/>
        <stop offset="1" stop-color="#060a12"/>
      </linearGradient>
      <linearGradient id="beam" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#4da3ff"/>
        <stop offset="0.5" stop-color="#38e2b0"/>
        <stop offset="1" stop-color="#4da3ff"/>
      </linearGradient>
      <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
        <feGaussianBlur stdDeviation="18" result="b"/>
        <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
    </defs>
    <rect width="1024" height="1024" rx="228" fill="url(#bg)"/>
    <rect x="6" y="6" width="1012" height="1012" rx="224" fill="none" stroke="#1b2b45" stroke-width="8"/>`;
  const stroke = monochrome ? "#000" : "url(#beam)";
  const fill = monochrome ? "#000" : "url(#beam)";
  const muted = monochrome ? "#000" : "#7f93b5";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 1024 1024">
  ${bg}
  <g transform="translate(${padding} ${padding}) scale(${s})" ${monochrome ? "" : 'filter="url(#glow)"'}>
    <!-- desktop -->
    <rect x="150" y="330" width="330" height="230" rx="34" fill="none" stroke="${muted}" stroke-width="26"/>
    <path d="M315 560 v66" stroke="${muted}" stroke-width="26" stroke-linecap="round"/>
    <path d="M252 642 h126" stroke="${muted}" stroke-width="26" stroke-linecap="round"/>
    <!-- phone -->
    <rect x="700" y="256" width="180" height="360" rx="36" fill="none" stroke="${stroke}" stroke-width="26"/>
    <path d="M762 570 h56" stroke="${stroke}" stroke-width="20" stroke-linecap="round"/>
    <!-- beam -->
    <path d="M470 470 C 560 470, 600 420, 700 420" fill="none" stroke="${stroke}" stroke-width="30" stroke-linecap="round"/>
    <path d="M470 500 C 560 500, 600 560, 700 560" fill="none" stroke="${stroke}" stroke-width="30" stroke-linecap="round" stroke-dasharray="34 30" opacity="0.75"/>
    <circle cx="470" cy="470" r="26" fill="${fill}"/>
  </g>
</svg>`;
}

function render(svgText, size) {
  const resvg = new Resvg(svgText, {
    fitTo: { mode: "width", value: size },
    background: "rgba(0,0,0,0)",
  });
  return resvg.render().asPng();
}

const buildDir = path.join(root, "build");
mkdirSync(buildDir, { recursive: true });

const targets = [
  ["icon.png", svg({ size: 1024 }), 1024],
  ["icon-512.png", svg({ size: 1024 }), 512],
  ["tray.png", svg({ size: 1024, padding: 8 }), 32],
  ["trayTemplate.png", svg({ size: 1024, monochrome: true, padding: 8 }), 32],
  ["trayTemplate@2x.png", svg({ size: 1024, monochrome: true, padding: 8 }), 64],
];

for (const [name, source, size] of targets) {
  writeFileSync(path.join(buildDir, name), render(source, size));
  console.log(`build/${name}`);
}

// Windows .ico (multi-size PNG-in-ICO container).
const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = icoSizes.map((s) => render(svg({ size: 1024 }), s));
const ico = buildIco(icoSizes, pngs);
writeFileSync(path.join(buildDir, "icon.ico"), ico);
console.log("build/icon.ico");

// macOS .icns: build a minimal icns with the standard PNG chunk types.
const icnsSizes = [
  [16, "icp4"],
  [32, "icp5"],
  [64, "icp6"],
  [128, "ic07"],
  [256, "ic08"],
  [512, "ic09"],
  [1024, "ic10"],
];
const icns = buildIcns(icnsSizes.map(([size, type]) => [type, render(svg({ size: 1024 }), size)]));
writeFileSync(path.join(buildDir, "icon.icns"), icns);
console.log("build/icon.icns");

// Android legacy launcher icons + adaptive foreground.
const androidRes = path.join(root, "android", "app", "src", "main", "res");
const densities = [
  ["mdpi", 48, 108],
  ["hdpi", 72, 162],
  ["xhdpi", 96, 216],
  ["xxhdpi", 144, 324],
  ["xxxhdpi", 192, 432],
];
for (const [density, legacy, adaptive] of densities) {
  const dir = path.join(androidRes, `mipmap-${density}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "ic_launcher.png"), render(svg({ size: 1024 }), legacy));
  writeFileSync(path.join(dir, "ic_launcher_round.png"), render(svg({ size: 1024 }), legacy));
  // Adaptive icons keep the mark inside the inner 66% safe zone.
  writeFileSync(
    path.join(dir, "ic_launcher_foreground.png"),
    render(svg({ size: 1024, monochrome: false, padding: Math.round(1024 * 0.16) }), adaptive),
  );
  console.log(`android mipmap-${density}`);
}

// Splash / store art.
writeFileSync(path.join(buildDir, "logo.svg"), svg({ size: 1024 }));
console.log("done");

/* ------------------------------------------------------------------ */

function buildIco(sizes, pngBuffers) {
  const headerSize = 6;
  const entriesSize = sizes.length * 16;
  let offset = headerSize + entriesSize;
  const parts = [];
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(sizes.length, 4);
  const entries = Buffer.alloc(entriesSize);
  sizes.forEach((size, i) => {
    const png = pngBuffers[i];
    const e = 16 * i;
    entries.writeUInt8(size >= 256 ? 0 : size, e + 0);
    entries.writeUInt8(size >= 256 ? 0 : size, e + 1);
    entries.writeUInt8(0, e + 2); // palette
    entries.writeUInt8(0, e + 3); // reserved
    entries.writeUInt16LE(1, e + 4); // planes
    entries.writeUInt16LE(32, e + 6); // bpp
    entries.writeUInt32LE(png.length, e + 8);
    entries.writeUInt32LE(offset, e + 12);
    offset += png.length;
    parts.push(png);
  });
  return Buffer.concat([header, entries, ...parts]);
}

function buildIcns(chunks) {
  const parts = [];
  for (const [type, png] of chunks) {
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, "ascii");
    head.writeUInt32BE(png.length + 8, 4);
    parts.push(head, png);
  }
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write("icns", 0, 4, "ascii");
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}
