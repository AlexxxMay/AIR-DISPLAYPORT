#!/usr/bin/env node
/**
 * Prepares the Android project:
 *   1. copies the phone bundle into app/src/main/assets/public
 *   2. writes the WebView host config
 *   3. (optionally) invokes Gradle to produce app-debug.apk / app-release.apk
 *
 * The APK build needs an Android SDK; without one this script still stages the
 * assets so `gradle assembleDebug` can be run anywhere later.
 */
import { cpSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assets = path.join(root, "android", "app", "src", "main", "assets", "public");
const dist = path.join(root, "ui", "dist", "android");

if (!existsSync(dist)) {
  console.error("ui/dist/android is missing — run `npm run build:ui` first");
  process.exit(1);
}
rmSync(assets, { recursive: true, force: true });
mkdirSync(assets, { recursive: true });
cpSync(dist, assets, { recursive: true });
console.log(`staged ${existsSync(assets) ? "assets/public" : ""} from ui/dist/android`);

// Offline-first: the page must never need the network for its own assets, and
// the only outbound traffic is the LAN WebSocket.
writeFileSync(
  path.join(root, "android", "app", "src", "main", "assets", "config.json"),
  JSON.stringify(
    {
      appId: "app.airdisplayport.stream",
      appName: "AIR-DISPLAYPORT",
      webDir: "public",
      protocol: "https",
      hostname: "localhost",
      minSdkVersion: 26,
      targetSdkVersion: 35,
      buildTime: new Date().toISOString(),
    },
    null,
    2,
  ),
);

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
const wantBuild = process.argv.includes("--build") || process.env.AIRDP_BUILD_APK === "1";
if (!wantBuild) {
  console.log("assets ready. Run `cd android && ./gradlew assembleDebug` to build the APK.");
  process.exit(0);
}
if (!sdk) {
  console.error("ANDROID_HOME / ANDROID_SDK_ROOT is not set — cannot build the APK");
  process.exit(1);
}
const gradlew = process.platform === "win32" ? "gradlew.bat" : "gradlew";
const args = ["assembleDebug", "--no-daemon", "-q"];
if (process.argv.includes("--release")) args.unshift("assembleRelease");
try {
  execFileSync(path.join(root, "android", gradlew), args, {
    cwd: path.join(root, "android"),
    stdio: "inherit",
    env: { ...process.env, JAVA_HOME: process.env.JAVA_HOME ?? "" },
  });
  console.log("APK built: android/app/build/outputs/apk/");
} catch (e) {
  console.error("Gradle build failed:", e.message);
  process.exit(1);
}
