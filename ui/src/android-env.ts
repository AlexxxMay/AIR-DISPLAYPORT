/**
 * Installs the Android bridge into `globalThis.air`.
 *
 * This module has no imports from the panel, so it is guaranteed to be
 * evaluated first (esbuild emits imports in dependency order and this module
 * is a leaf). boot-android.ts imports it before `./app`.
 */
import { createAndroidBridge } from "./bridge";

const g = globalThis as unknown as { air?: unknown };
if (!g.air) g.air = createAndroidBridge();

// Mark the document as early as possible so the first paint already uses the
// phone layout (the panel rebuilds <body class> on every render).
const shell = document.documentElement;
shell.classList.add("android");
document.body.classList.add("android");
