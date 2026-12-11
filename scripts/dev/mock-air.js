/* Mock of the Electron preload used only for the browser preview of the panel.
   It fabricates peers + session events so every screen can be inspected
   without a second device. Not shipped in any app. */
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const listeners = new Map();
  const emit = (ch, p) => (listeners.get(ch) || []).forEach((cb) => cb(p));
  const peers = [
    { id: 'p1', name: 'Pixel 8 Pro', platform: 'android', address: '192.168.1.57', port: 47841, paired: true, lastSeen: Date.now() },
    { id: 'p2', name: 'Galaxy S23', platform: 'android', address: '192.168.1.66', port: 47841, paired: false, lastSeen: Date.now() },
  ];
  let searching = false, code = '482913', streaming = false, statsTimer = null;
  const info = {
    version: '1.0.0', platform: 'win32', arch: 'x64', hostname: 'DESKTOP-9F2',
    deviceId: '9f3c1a7b2e5d4068', deviceName: 'DESKTOP-9F2', lanAddress: '192.168.1.24', port: 47841,
    displays: [{ id: '1', label: 'DELL U2720Q', width: 2560, height: 1440, scale: 1, primary: true }],
    pairedPeers: [{ id: 'p1', name: 'Pixel 8 Pro', platform: 'android', lastSeen: Date.now() }],
    encryptedStore: true,
    prefs: { quality: 'auto', audio: true, mic: false, fps: 30, cursor: true },
    caps: { screenCapture: true, systemAudio: { win: true, mac: false, loopback: false }, mic: true },
    streaming: false,
  };
  window.air = {
    platform: 'win32',
    info: async () => info,
    serverStart: async () => ({ port: 47841, code, lanAddress: info.lanAddress }),
    serverStop: async () => ({ ok: true }),
    serverRunning: async () => false,
    newCode: async () => { code = String(Math.floor(100000 + Math.random() * 899999)); return { code, port: 47841 }; },
    discoveryStart: async () => { searching = true; setTimeout(() => emit('discovery:peers', { peers, running: true }), 900); return { ok: true }; },
    discoveryStop: async () => { searching = false; emit('discovery:peers', { peers: [], running: false }); return { ok: true }; },
    peers: async () => peers,
    connectPeer: async () => ({ ok: false, error: 'Превью: подключение недоступно' }),
    // Mirrors main.ts: arming capture before a peer is connected starts the
    // server + pairing code first, then the phone connects and capture begins.
    captureStart: async () => {
      streaming = true;
      emit('stream:started', { armed: true });
      setTimeout(() => emit('session:auth-ok', { device: { id: 'p1', name: 'Pixel 8 Pro', platform: 'android' } }), 1100);
      setTimeout(() => {
        emit('capture:ready', { codec: 'avc1.42E034', width: 1280, height: 720, fps: 30, bitrate: 2500000, hardware: true });
        startStats();
      }, 1500);
      return { ok: true };
    },
    captureStop: async () => { streaming = false; stopStats(); emit('stream:stopped', {}); return { ok: true }; },
    setQuality: async (q) => { info.prefs.quality = q; return { ok: true }; },
    setAudio: async (v) => { info.prefs.audio = v; return { ok: true }; },
    setMic: async (v) => { info.prefs.mic = v; return { ok: true }; },
    rename: async (n) => { info.deviceName = n; return { ok: true, name: n }; },
    pairList: async () => [{ id: 'p1', name: 'Pixel 8 Pro', platform: 'android', pairedAt: Date.now() - 86400000 }],
    forget: async () => ({ ok: true }),
    permissions: async () => ({ screen: 'granted', microphone: 'granted' }),
    openScreenPermission: async () => ({ ok: true }),
    askMicPermission: async () => ({ granted: true }),
    sources: async () => [],
    minimize: () => {}, maximize: () => {}, close: () => {},
    sendMedia: () => {}, sendControl: () => {}, keyframeNeeded: () => {}, reportViewerStats: () => {},
    on: (ch, cb) => { if (!listeners.has(ch)) listeners.set(ch, []); listeners.get(ch).push(cb); return () => {}; },
  };
  function startStats() {
    stopStats();
    let lat = 38;
    statsTimer = setInterval(() => {
      lat = Math.max(24, Math.min(95, lat + (Math.random() - 0.5) * 12));
      emit('session:stats', { t: 'stats', streamId: 1, fps: 30, kbps: 2380 + Math.random() * 300, renderFps: 29.7, dropped: 2, latencyMs: Math.round(lat), clockOffsetMs: 3, bufferMs: 11, audioBufferMs: 22, codec: 'avc1.42E034', width: 1280, height: 720 });
    }, 1000);
  }
  function stopStats() { if (statsTimer) clearInterval(statsTimer); statsTimer = null; }
})();
