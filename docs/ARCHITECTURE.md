# Architecture

AIR-DISPLAYPORT is one TypeScript product with two native hosts. The goal that
drives every decision below: **minimise the number of copies of a frame and the
number of queues between the screen and the eye.**

## Processes and threads

### Desktop (Electron)

```
main process ──────────────────────────────────────────────────────────────
│  • window / tray / menus / global shortcut (Ctrl+Shift+D)
│  • SessionServer  (ws, port 47841) — pairing, auth, fragmented media relay
│  • Discovery      (UDP 47840, broadcast + multicast)
│  • TrustStore     (tokens, DPAPI/Keychain sealed)
│  • RelayMedia     (frame → ≤64 KiB fragments → socket, no copy of payload)
│
├── UI renderer (visible window) ───────────────────────────────────────────
│     panel UI, WebSocket viewer when the desktop *receives* a phone screen,
│     VideoDecoder + canvas, Opus → WebAudio, HUD stats
│
└── capture renderer (hidden, warmed at startup) ───────────────────────────
      desktopCapturer → MediaStreamTrackProcessor → VideoEncoder(H.264)
      → 1 IPC message per encoded frame → main
      AudioContext mixer → AudioEncoder(Opus) → 1 IPC message per 10 ms
```

Why a *separate hidden renderer* for capture: Chromium gives a page a real GPU
process and a `VideoEncoder` on the hardware path. Running capture in the same
renderer as the UI would put the encoder on the same main thread that paints
the panel, so a resize or a toast could stutter the stream. The capture
renderer is created at startup and kept alive, so pressing "start" costs one
message, not a page load.

Why relay in **main**: `ipcRenderer.send` copies one `ArrayBuffer`; fragmenting
and writing to the socket in main removes a second round-trip through the
renderer and keeps the socket's backpressure visible in one place (frames are
dropped before they queue when `bufferedAmount` is high).

### Phone (Android)

```
MainActivity (single activity, WebView on https://localhost)
│  serves assets/public via shouldInterceptRequest (secure context, no network)
│  window.AirBridgeNative.call(method, json) → BridgeApi → NativeBridge
│
├── StreamService (foreground, mediaProjection) ───────────────────────────
│     MediaProjection ─► VirtualDisplay ─► MediaCodec surface input (H.264)
│     MediaCodec output ─► Frames.fragment ─► SessionClient (OkHttp WS)
│     partial wake lock, notification with "Stop"
│
└── WebView renderer ───────────────────────────────────────────────────────
      panel UI; when *viewing* a desktop screen it uses WebCodecs
      VideoDecoder + canvas inside the WebView
```

### Why the phone's viewer socket is native

The phone's UI is served from `https://localhost` by intercepting asset
requests, which makes it a **secure context** — required for WebCrypto, which
pairing needs. A secure page may not open `ws://` (mixed content), so the phone
cannot dial the desktop from JavaScript. `StreamService` therefore also owns
the *viewer* socket (`ACTION_VIEW`): it authenticates with the stored token,
sends `start {mode:"pull"}`, and forwards each binary fragment to the WebView
as a `media` event, where the existing assembler and `VideoDecoder` take over.
One socket implementation, two directions, no mixed-content exceptions.

The phone's **sender** path never touches JavaScript: MediaCodec output is
written to the socket by Kotlin. That is worth ~15–25 ms and a large chunk of
battery compared to routing frames through WebCodecs in a WebView. When the
phone *receives*, WebView WebCodecs is fine because decode is hardware-accelerated
and there is no encoding to do.

## Why these technologies

| Decision | Alternative | Why this |
| --- | --- | --- |
| WebCodecs H.264 | FFmpeg / GStreamer native | Zero bundled binaries, hardware encode/decode on both OSes, no license-bearing codecs shipped |
| Plain WebSocket + app-layer HMAC | TLS with pinned self-signed cert | WebView `TrustManager` hacks break WebCrypto; HMAC over a nonce is verifiable, replay-proof and works identically in Node and Android |
| UDP broadcast **and** multicast | mDNS/Bonjour | mDNS is blocked or rate-limited on many consumer routers; a 200-byte JSON probe is simpler and debuggable |
| Framework-free UI | React/Vue | 51 KB total; no reconciliation in the panel while a decoder is running; the panel is ~5 screens |
| Per-frame `frameNo` + drop policy | RTP/jitter buffer | Screen content has no inter-frame prediction after a keyframe; keeping only the newest complete frame is the correct policy for live mirroring |
| Electron | Tauri | Electron 33 is Chromium 130, which ships WebCodecs in a stable, hardware-accelerated form on Windows (Media Foundation) and macOS (VideoToolbox) out of the box. macOS 11+ support is guaranteed by Electron's minimum, and packaging for both OSes is mature. |

Trade-off accepted: Electron costs ~150 MB packed per platform. The
alternative (Tauri/WRY) would use the OS WebView2/WKWebView, whose
`VideoEncoder` support is inconsistent (WKWebView lacks `VideoEncoder` entirely
on older macOS), which would break the core feature on machines users have.

## Data flow, phone → desktop

1. `MediaProjection` composites the display into a `Surface` owned by
   `MediaCodec` (hardware H.264, baseline, CBR).
2. Each access unit is stamped with `presentationTimeUs` and split into
   ≤64 KiB fragments with the 24-byte header.
3. `SessionClient.sendBinary` writes them to the WebSocket (OkHttp, Nagle off
   by default for WS frames).
4. Desktop `SessionServer` forwards the raw fragments to the UI renderer over
   IPC (one copy per socket message).
5. UI `FrameAssembler` reassembles, drops stale frames, and feeds
   `VideoDecoder`. Decoded `VideoFrame`s are drawn to a canvas sized to the
   frame, `desynchronized: true`.
6. `ping`/`pong` once a second estimates clock offset; `stats` goes back to the
   phone so its ABR loop (and the HUD) knows the true end-to-end latency.

## Data flow, desktop → phone

1. Capture renderer: `getUserMedia({video: mandatory chromeMediaSource:
   'desktop'})` (no canvas round-trip).
2. `MediaStreamTrackProcessor` yields `VideoFrame`s; frames arriving faster
   than the target interval are dropped rather than encoded.
3. `VideoEncoder` (H.264 annexb, realtime) → `vcfg` with the `avcC` record →
   fragments → IPC → main → socket.
4. Phone WebView: `VideoDecoder` with `optimizeForLatency`, canvas render; Opus
   frames are decoded with `AudioDecoder` into an `AudioContext` whose
   `latencyHint` is `interactive`.

## Failure modes and how they are handled

| Failure | Behaviour |
| --- | --- |
| Wi-Fi hiccup, a few frames lost | `FrameAssembler` keeps only complete frames; next complete frame renders. If the decoder reports an error, the receiver sends `keyframe` and the sender forces an IDR. |
| Encoder refuses a codec | `pickEncoder` probes hardware → software for H.264, VP8, VP9 and reports which one was used; the UI shows "аппаратный/программный". |
| Receiver cannot keep up | `stats.renderFps` < target triggers ABR (auto preset) and the drop policy; latency stays flat instead of growing. |
| Session interrupted | `close` on either side tears down capture and power blockers; the tray shows idle. |
| Server port occupied | main tries `47841..47849`, then an ephemeral port; the port is announced in discovery so any number works. |
| Malicious peer | one authenticated session at a time, 5 pairing attempts, constant-time MAC comparison, fresh nonce per session. |
| App killed on Android | foreground service keeps the session; wake lock keeps the CPU up; the notification has a stop action. |

## Sizing

| Artifact | Size |
| --- | --- |
| `ui/dist/desktop/app.js` | 65 KiB |
| `ui/dist/android/app.js` | 71 KiB |
| `ui/dist/desktop/capture.js` | 11 KiB |
| `ui/dist/*/styles.css` | 23 KiB |
| `electron/dist/main.cjs` | 51 KiB |
| `core/dist` | 116 KiB (server-side only) |
| Android `classes.dex` (R8) | ~400 KiB |
| Desktop installer | ~95–110 MB (Chromium) |

The 160 KB of JavaScript that ships to a user is everything the product needs
on the UI side; no UI framework, no icon fonts (SVG paths are inlined), no
polyfills beyond what Chromium 130 / Android WebView already have.
