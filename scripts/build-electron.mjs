#!/usr/bin/env node
/**
 * Bundles the Electron main + preload processes with esbuild (CJS).
 * `ws` stays external: it ships in node_modules and electron-builder packs it.
 */
import * as esbuild from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "electron", "dist");

const shared = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["electron", "ws"],
  sourcemap: false,
  logLevel: "info",
  minify: false,
};

await esbuild.build({
  ...shared,
  entryPoints: [path.join(root, "electron", "src", "main.ts")],
  outfile: path.join(out, "main.cjs"),
});

await esbuild.build({
  ...shared,
  entryPoints: [path.join(root, "electron", "src", "preload.ts")],
  outfile: path.join(out, "preload.cjs"),
});

await esbuild.build({
  ...shared,
  entryPoints: [path.join(root, "electron", "src", "capture-preload.ts")],
  outfile: path.join(out, "capture-preload.cjs"),
});
