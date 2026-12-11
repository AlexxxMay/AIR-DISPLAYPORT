# AIR-DISPLAYPORT — Android client

The phone app is a thin native shell around the same UI bundle that runs on
the desktop, plus the pieces a browser cannot provide on Android.

## What is native (Kotlin)

| File | Job |
| --- | --- |
| `MainActivity.kt` | WebView host, serves `assets/public` on `https://localhost`, wires the JS bridge, handles the capture permission result |
| `NativeBridge.kt` | `window.AirBridgeNative.call(method, json)` surface + event pump into JS |
| `net/Discovery.kt` | UDP discovery (broadcast + multicast), identical wire format to the desktop |
| `net/SessionClient.kt` | WebSocket client + HMAC pairing/token handshake |
| `capture/ScreenEncoder.kt` | `MediaProjection` → `MediaCodec` H.264 (surface input, zero-copy) |
| `capture/Frames.kt` | 24-byte frame header + fragmentation, byte-identical to desktop |
| `StreamService.kt` | Foreground service that keeps the stream alive in background |
| `net/SecureStore.kt` | Pair tokens in `EncryptedSharedPreferences` |

## What is shared (TypeScript)

`ui/dist/android` is produced by `npm run build:ui` and copied into
`app/src/main/assets/public` by `npm run android:assets`. That bundle contains
the whole panel, the protocol code and the WebCodecs receiver used when the
phone *views* the desktop screen.

## Build

```bash
# 1. stage the web bundle (no Android SDK needed)
npm run android:assets

# 2. build the APK (needs JDK 17 + Android SDK 35)
export ANDROID_HOME=$HOME/Android/Sdk
cd android && ./gradlew assembleDebug
#    -> android/app/build/outputs/apk/debug/app-debug.apk
```

Release builds are minified with R8 and use the signing config from
`AIRDP_KEYSTORE`, `AIRDP_KEYSTORE_PASS`, `AIRDP_KEY_ALIAS`, `AIRDP_KEY_PASS`.

## Permissions

* `FOREGROUND_SERVICE_MEDIA_PROJECTION` — keeps the stream running while the
  screen is off or another app is open.
* `RECORD_AUDIO` — optional microphone.
* `POST_NOTIFICATIONS` — the mandatory capture notification (Android 13+).
* `CHANGE_WIFI_MULTICAST_STATE` — multicast discovery fallback.

Screen capture itself is granted per session by the system dialog; nothing is
recorded without an explicit tap.
