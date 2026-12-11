/**
 * Latency measurement.
 *
 * Every media frame carries the sender's monotonic capture timestamp (ms) in
 * the binary header. To turn that into an end-to-end figure the receiver needs
 * the offset between the two monotonic clocks, which the ping/pong sequence
 * (NTP-style) estimates:
 *
 *   offset = ((t1 - t0) + (t2 - t3)) / 2      (receiver clock - sender clock)
 *   rtt    = (t3 - t0) - (t2 - t1)
 *
 * Real clocks drift, so instead of keeping one absolute offset we track the
 * *elapsed* time on each side since a lock point. That is a rate model: two
 * clocks 50 ppm apart accumulate only 3 ms per minute of error, whereas a
 * fixed offset would drift unbounded. Samples with the lowest RTT win.
 */
export class ClockSync {
  private samples: number[] = [];
  private bestRtt = Number.POSITIVE_INFINITY;
  /** Local wall-clock time of the lock sample. */
  private lockLocal = 0;
  /** Sender wall-clock time of the lock sample. */
  private lockRemote = 0;
  private synced = false;

  get isSynced(): boolean {
    return this.synced;
  }

  /**
   * Offset in ms between the two clocks at the lock instant
   * (receiver clock - sender clock).
   */
  get offsetMs(): number {
    if (!this.synced) return 0;
    return this.lockLocal - this.lockRemote;
  }

  get rttMs(): number {
    return Number.isFinite(this.bestRtt) ? this.bestRtt : 0;
  }

  reset(): void {
    this.samples = [];
    this.bestRtt = Number.POSITIVE_INFINITY;
    this.lockLocal = 0;
    this.lockRemote = 0;
    this.synced = false;
  }

  /**
   * Add one ping/pong exchange. `t0` is the local send time, `t1` the remote
   * receive time, `t2` the remote send time, `t3` the local receive time.
   */
  addSample(t0: number, t1: number, t2: number, t3: number): void {
    const rtt = t3 - t0 - (t2 - t1);
    if (!Number.isFinite(rtt) || rtt < 0 || rtt > 5000) return;
    const offset = (t1 - t0 + (t2 - t3)) / 2;
    if (!Number.isFinite(offset) || Math.abs(offset) > 24 * 3600 * 1000) return;
    this.samples.push(offset);
    if (this.samples.length > 24) this.samples.shift();
    if (rtt <= this.bestRtt || !this.synced) {
      this.bestRtt = rtt;
      // Lock on the midpoint: local receive of the request (t0) vs the
      // sender's clock at the same instant (t0 + its offset).
      this.lockLocal = (t0 + t3) / 2;
      this.lockRemote = (t1 + t2) / 2;
      this.synced = true;
    } else {
      // Let the best RTT creep up so a single lucky sample does not pin the
      // estimate forever; this also lets the lock migrate on long sessions.
      this.bestRtt += 0.5;
    }
  }

  /**
   * Convert a sender timestamp into the local clock. Both clocks advance at
   * ~1:1, so the lock offset is the only correction needed.
   */
  toLocal(senderTs: number): number {
    if (!this.synced) return senderTs;
    return senderTs + (this.lockLocal - this.lockRemote);
  }

  /**
   * One-way delay estimate for a frame captured at `senderTs`, ms.
   * `localNow` must use the same clock as the ping samples (Date.now()).
   */
  delayOf(senderTs: number, localNow: number = Date.now()): number {
    if (!this.synced) return 0;
    return localNow - this.toLocal(senderTs);
  }
}


/**
 * Adaptive jitter buffer scheduler for decoded video frames.
 *
 * Mirrors the classic "play out at capture time" approach used by low-latency
 * screen casting tools: hold each frame until `captureTs + baseDelay`, where
 * baseDelay adapts to the observed jitter. Newer frames evict older ones so
 * the queue can never grow — latency stays flat instead of ballooning.
 */
export class VideoScheduler {
  private queue: { ts: number; data: unknown; seq: number }[] = [];
  private baseDelayMs = 24;
  private jitter = 0;
  private lastLatency = 0;
  private played = 0;
  private evicted = 0;

  get baseDelay(): number {
    return this.baseDelayMs;
  }

  get lastLatencyMs(): number {
    return this.lastLatency;
  }

  get evictedCount(): number {
    return this.evicted;
  }

  get playedCount(): number {
    return this.played;
  }

  reset(): void {
    this.queue = [];
    this.baseDelayMs = 24;
    this.jitter = 0;
    this.lastLatency = 0;
    this.played = 0;
    this.evicted = 0;
  }

  /** Register a frame delay sample (ms) and adapt the base delay. */
  observeDelay(delayMs: number): void {
    if (delayMs < 0 || delayMs > 3000) return;
    this.jitter = this.jitter * 0.92 + Math.abs(delayMs - this.lastLatency) * 0.08;
    const target = clamp(16 + this.jitter * 2.2, 12, 180);
    this.baseDelayMs = this.baseDelayMs * 0.95 + target * 0.05;
    this.lastLatency = delayMs;
  }

  /** Delay budget chosen for the current link quality. */
  get delayMs(): number {
    return Math.round(this.baseDelayMs);
  }

  /** Push a decoded frame; returns the frames ready to render after eviction. */
  push(entry: { ts: number; data: unknown; seq: number }): void {
    while (this.queue.length > 0 && this.queue[this.queue.length - 1].seq >= entry.seq) {
      this.queue.pop();
      this.evicted++;
    }
    this.queue.push(entry);
    while (this.queue.length > 3) {
      this.queue.shift();
      this.evicted++;
    }
  }

  /** Pop the next frame whose playout time has come. */
  next(now = performance.now()): { ts: number; data: unknown; seq: number } | null {
    if (this.queue.length === 0) return null;
    const head = this.queue[0];
    const playAt = head.ts + this.baseDelayMs;
    const behind = now - playAt;
    if (behind >= 0) {
      this.queue.shift();
      this.played++;
      this.lastLatency = behind;
      return head;
    }
    return null;
  }

  get pending(): number {
    return this.queue.length;
  }
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/**
 * Simple ABR controller for the "auto" quality preset.
 * Based on receive-side fps vs target fps, we nudge the encoder bitrate.
 */
export class AbrController {
  private bitrate: number;
  private readonly min: number;
  private readonly max: number;
  private goodStreak = 0;

  constructor(initial: number, min = 600_000, max = 12_000_000) {
    this.bitrate = initial;
    this.min = min;
    this.max = max;
  }

  get targetBitrate(): number {
    return Math.round(this.bitrate);
  }

  /** Called once per second with aggregated stats. */
  update(renderFps: number, targetFps: number, kbpsWanted: number): number {
    const ratio = targetFps > 0 ? renderFps / targetFps : 1;
    if (ratio < 0.85) {
      this.bitrate = Math.max(this.min, this.bitrate * 0.82);
      this.goodStreak = 0;
    } else if (ratio > 0.97) {
      this.goodStreak++;
      if (this.goodStreak >= 3) {
        this.bitrate = Math.min(this.max, this.bitrate * 1.06);
      }
    } else {
      this.goodStreak = 0;
    }
    if (kbpsWanted > 0) {
      // never let measured demand fall too far behind
      this.bitrate = Math.max(this.bitrate, Math.min(this.max, kbpsWanted * 0.9));
    }
    return this.targetBitrate;
  }
}
