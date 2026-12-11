#!/usr/bin/env node
/**
 * Bundles the renderers with esbuild:
 *   ui/dist/desktop/app.js  — Electron panel (window.air from the preload)
 *   ui/dist/desktop/capture.js — Electron capture engine (hidden window)
 *   ui/dist/android/app.js  — phone panel (window.air from the native bridge)
 * CSS and HTML are copied; both platforms share one code base.
 */
import * as esbuild from "esbuild";
import { cpSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "ui", "dist");
const desktopOut = path.join(out, "desktop");
const androidOut = path.join(out, "android");

rmSync(out, { recursive: true, force: true });
mkdirSync(desktopOut, { recursive: true });
mkdirSync(androidOut, { recursive: true });

const common = {
  bundle: true,
  format: "iife",
  target: ["chrome110", "safari15"],
  minify: true,
  sourcemap: false,
  logLevel: "warning",
  legalComments: "none",
  write: true,
  define: {
    "process.env.NODE_ENV": '"production"',
  },
};

await esbuild.build({
  ...common,
  entryPoints: [path.join(root, "ui", "src", "app.ts")],
  outfile: path.join(desktopOut, "app.js"),
});

await esbuild.build({
  ...common,
  entryPoints: [path.join(root, "electron", "src", "capture.ts")],
  outfile: path.join(desktopOut, "capture.js"),
});

await esbuild.build({
  ...common,
  entryPoints: [path.join(root, "ui", "src", "boot-android.ts")],
  outfile: path.join(androidOut, "app.js"),
});

for (const dir of [desktopOut, androidOut]) {
  cpSync(path.join(root, "ui", "src", "styles.css"), path.join(dir, "styles.css"));
  cpSync(path.join(root, "ui", "index.html"), path.join(dir, "index.html"));
}
cpSync(path.join(root, "ui", "capture.html"), path.join(desktopOut, "capture.html"));

let total = 0;
for (const dir of [desktopOut, androidOut]) {
  for (const f of ["app.js", "capture.js", "styles.css", "index.html"]) {
    try {
      const size = readFileSync(path.join(dir, f)).byteLength;
      total += size;
      console.log(`${path.relative(out, path.join(dir, f)).padEnd(22)} ${(size / 1024).toFixed(1)} KiB`);
    } catch {
      /* file does not exist in this folder */
    }
  }
}
console.log(`total ${(total / 1024).toFixed(1)} KiB`);

for (const bundle of [path.join(desktopOut, "app.js"), path.join(androidOut, "app.js")]) {
  const text = readFileSync(bundle, "utf8");
  if (text.includes('require("node:') || text.includes("require('node:")) {
    console.error(`${bundle} pulled in a node builtin — check imports`);
    process.exit(1);
  }
}

writeFileSync(
  path.join(out, "build-info.json"),
  JSON.stringify({ builtAt: new Date().toISOString() }, null, 2),
);
