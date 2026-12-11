# AIR-DISPLAYPORT protocol v1

Everything in this document is implemented twice: in TypeScript
(`core/src/protocol.ts`, `core/src/pairing.ts`) for the desktop and the phone
WebView, and in Kotlin (`android/.../capture/Frames.kt`,
`android/.../net/SessionClient.kt`) for the phone's native sender. The two
implementations are kept byte-identical; `tests/protocol.test.mjs` and
`tests/codec.test.mjs` pin the layout.

## 1. Discovery (UDP, port 47840)

Four tiny JSON packets, all under 512 bytes. Magic prefixes are ASCII so that a
packet can be classified before `JSON.parse` is attempted.

| Direction | Magic | Payload | Purpose |
| --- | --- | --- | --- |
| any → broadcast/multicast | `airdp1?` | `{m, id, dev}` | "I am searching" |
| responder → unicast | `airdp1!` | `{m, id, dev}` | "I am here", echoes `id` |
| host → unicast | `airdp1>` | `{m, dev}` | "dial me" (viewer invite) |
| leaving → broadcast | `airdp1-` | `{m, dev}` | "I am gone" |

`dev` is a `DeviceInfo`:

```json
{
  "id": "9f3c1a7b2e5d4068",
  "name": "DESKTOP-9F2",
  "platform": "desktop",
  "proto": 1,
  "port": 47841
}
```

Rules:

* A device ignores packets whose `dev.id` equals its own (multicast loopback).
* Broadcast is sent to **every** interface's directed broadcast address plus
  `255.255.255.255`; the multicast group `239.255.42.99` is always included
  because many guest networks pass multicast where they drop broadcast.
* Probes repeat every 1100 ms. A peer vanishes after 5000 ms of silence.
* Receivers validate: length ≤ 2048, known magic, `dev.id` a 1–64 char string,
  `dev.name` ≤ 120 chars.

The phone's `Discovery.kt` additionally answers probes it hears, so a desktop
that is itself the only prober still discovers the phone.

## 2. Session (WebSocket, port 47841)

The desktop runs the server (`ws://<lan-ip>:47841/airdp`), the phone dials it.
Plain WebSocket is deliberate: self-signed TLS inside a WebView requires a
custom `TrustManager` that would break the browser's own HKDF/WebCrypto
guarantees, and the payload never leaves the LAN. Authenticity is provided at
the application layer instead (section 3), which is strictly stronger than a
self-signed cert nobody validates.

One live session per server. A second connection is closed with code 4001
(`busy`) while a session is active.

### 2.1 Handshake

```
phone                                   desktop
  |  hello {proto, dev, caps}  --------->  |
  |  <---------  hello-ack {proto, dev, caps, paired, nonce, time}
  |                                         |
  |  (A) paired device                      |
  |  auth {deviceId, nonce, time, mac} ---> |
  |  <---- auth-ok {nonce, time, mac, peer, caps}     [secured]
  |                                         |
  |  (B) new device                         |
  |  verify {deviceId, nonce, time, mac} -> |
  |  <---- verify-ok {token} | verify-fail {reason, attemptsLeft}
  |                                         |
  |  start {mode, quality, wantAudio} ----> |
  |  <---- started {codec, size, fps, bitrate, audio...}
  |                                         |
  |  === binary media frames both ways ===  |
```

`hello` carries decode capabilities (`caps.video`, `caps.audio`) so the sender
can pick a codec the receiver will accept; `hello-ack` carries the server's.

### 2.2 Pairing proof

The phone computes:

```
mac = HMAC-SHA256( SHA256("pair:" + code + ":4000"), "airdp-pair|1|" + deviceId + "|" + nonce + "|" + time )
```

`time` is the phone's clock corrected by the offset observed from the server's
`hello-ack.time`; the server accepts ±60 s (measured against **its own** clock,
not the wall clock of whoever verifies). `nonce` is the 16-byte server nonce
from `hello-ack`, so a proof is bound to this channel instance.

On success the server generates a 32-byte token, stores it against the device
id, and returns it in `verify-ok`. The phone stores it in
`EncryptedSharedPreferences`; the desktop stores it in a DPAPI/Keychain-sealed
file.

### 2.3 Token proof

```
auth    = HMAC-SHA256( SHA256(token), "airdp-auth|1|"    + deviceId + "|" + nonce + "|" + time )
auth-ok = HMAC-SHA256( SHA256(token), "airdp-auth-ok|1|" + nonce + "|" + time )
```

The two messages use different domain separators, so the server's confirmation
can never be reflected back as a client proof. The phone verifies `auth-ok`
before sending anything else — mutual authentication, not just a bearer token.

Failures:

| Message | `reason` | Meaning |
| --- | --- | --- |
| `auth-fail` | `unknown-device` | no token for that id |
| `auth-fail` | `bad-token` | HMAC mismatch |
| `verify-fail` | `bad-code` | wrong digits, `attemptsLeft` decrements |
| `verify-fail` | `stale` | nonce or time out of window |

After 5 wrong codes the socket is closed (4003) and the code window is dead.

### 2.4 Control messages

| `t` | Direction | Fields |
| --- | --- | --- |
| `hello` / `hello-ack` | both | `proto`, `dev`, `caps`, `paired`, `nonce`, `time` |
| `verify` / `verify-ok` / `verify-fail` | both | see above |
| `auth` / `auth-ok` / `auth-fail` | both | see above |
| `start` | receiver → sender | `mode: push|pull`, `quality`, `wantAudio`, `source`. A sender may begin without one (the phone pushes as soon as the channel is secured); receivers must treat the first `vcfg` as the start of a stream. |
| `started` | sender → receiver | `codec`, `width`, `height`, `fps`, `bitrate`, `audio`, `audioCodec`, `streamId` |
| `vcfg` | sender → receiver | `codec`, `width`, `height`, `fps`, `bitrate`, `description` (base64 avcC), `annexb` |
| `acfg` | sender → receiver | `codec: opus|pcm16`, `sampleRate`, `channels` |
| `stats` | receiver → sender | `fps`, `kbps`, `renderFps`, `dropped`, `latencyMs`, `clockOffsetMs`, `bufferMs` |
| `ping` / `pong` | receiver ↔ sender | `seq`, `t0`, `t1`, `t2` (wall-clock ms) |
| `keyframe` | receiver → sender | request an IDR |
| `stop` | either | end the stream, keep the session |
| `bye` | either | end the session |

Unknown control messages after authentication are forwarded to the UI and do
not break the session (forward compatibility).

## 3. Media framing (binary WebSocket messages)

```
offset  size  field
0       2     magic   0xA1D5 (LE)
2       1     type    1 video | 2 opus | 3 pcm f32 le
3       1     flags   bit0 keyframe, bit1 config, bit2 flush, bit3 last
4       4     frameNo   u32 LE, monotonic per sender
8       4     captureTs u32 LE, sender's monotonic ms
12      2     fragIndex u16 LE
14      2     fragCount u16 LE
16      4     totalSize u32 LE
20      2     width     u16 LE (video only)
22      2     height    u16 LE (video only)
24      ...   payload fragment (≤ 64 KiB)
```

* `frameNo` is assigned once per encoded access unit and shared by all its
  fragments. It never wraps in practice (60 fps × u32 ≈ 2.2 years).
* Fragments are ≤ 64 KiB so a single frame fits comfortably into the TCP
  congestion window and cannot stall a Wi-Fi link behind a 1 MB IDR.
* A receiver **must** drop an incomplete frame as soon as a newer frame
  completes; keeping partial frames alive is what turns "low latency" into
  "growing latency". `FrameAssembler` keeps at most 8 frames in flight.

### 3.1 Video

* Codec preference: H.264 Constrained Baseline (`avc1.42E0xx`), then VP8, VP9.
  Android's hardware H.264 decoder is universal; VP8 is the fallback for
  WebViews where the platform encoder refuses H.264 at the requested size.
* The level in the codec string is derived from macroblocks/second, so a
  1440p60 stream is never advertised as level 4.1.
* Sender emits **Annex-B** (start codes) from MediaCodec and from WebCodecs with
  `avc: {format:"annexb"}`, plus an `vcfg.description` carrying the `avcC`
  record when it is available. Receivers that need length-prefixed samples
  (`annexbToAvcc`) convert on the fly.
* Every IDR starts with SPS/PPS in-band, so a receiver that connects mid-stream
  recovers at the next keyframe without extra signalling.
* Encoder settings: `latencyMode: "realtime"`, no B-frames, no look-ahead,
  1-second intra interval, CBR.

### 3.2 Audio

* Opus, 48 kHz stereo, 10 ms frames, 96 kbit/s (`acfg` announces it).
* Fallback when `AudioEncoder` is unavailable: raw `f32` little-endian PCM in
  `type: 3` frames (bandwidth-hungry but functional).
* Windows sends the system mix through WASAPI loopback; the microphone can be
  mixed in. macOS has no loopback without a virtual driver, so the UI says so
  and sends the microphone.

## 4. Latency measurement

The receiver runs NTP-style exchanges once per second:

```
rtt    = (t3 - t0) - (t2 - t1)
offset = ((t1 - t0) + (t2 - t3)) / 2
```

`offset` is tracked as a lock point (best-RTT sample that slowly expires), not
as a moving average: averaging noisy one-way estimates makes the reported
latency *worse*, not better. The receiver then reports, for every rendered
frame:

```
latencyMs = now(receiver wall clock) - captureTs(frame) - offset
```

Because `captureTs` is taken before the encoder sees the frame, this figure
includes capture + encode + network + decode + compositor — the number in the
HUD is the real glass-to-glass delay, not a guess.

## 5. Versioning

`proto` is carried in `hello`, `hello-ack` and every discovery packet. A
mismatch closes the session with 4004 and the UI explains that the apps must be
updated together. Within v1, new optional control messages may be added; peers
ignore unknown `t` values after authentication.
