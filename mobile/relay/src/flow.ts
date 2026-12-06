// Outbound flow control for one room: backpressure watermarks, wedged-peer closes and heavy-session
// throttling. The relay never reads a frame: this only decides when the sealed bytes go out.
//
// - Backpressure. A socket whose `bufferedAmount` reaches HIGH_WATER is congested: frames for it
//   wait in a small queue of the room's own, in order, and go out once it is back at LOW_WATER or
//   below. A queue that would pass MAX_QUEUE_BYTES or MAX_QUEUE_FRAMES means the peer is wedged.
// - Wedged peers. A socket that stays congested (or keeps frames waiting) for WEDGE_MS without
//   draining is closed with WEDGED_CLOSE and the fixed reason WEDGED_REASON. The room's own close
//   path then runs as for any other close it starts: a v3 standby takes over or the reconnect
//   window opens, and a phone's computer is told it left.
// - Heavy sessions. The room counts forwarded bytes in one-minute buckets over HEAVY_WINDOW_MS.
//   Once the window's average reaches HEAVY_RATE_BPS, frames pass through a token bucket refilled
//   at THROTTLE_RATE_BPS, until the average falls below the throttle rate. The meter is reset when
//   the session ends (`reset()`).
//
// State is bounded: at most one queue per open socket, with the caps above, and HEAVY_BUCKETS
// counters per room. It lives in memory: a room hibernates only when nothing moves, so nothing is
// waiting when it does.

import { MAX_MESSAGE, MAX_PENDING_BYTES } from "./shared.ts";

export const HIGH_WATER = 4 * 1024 * 1024;
export const LOW_WATER = 1024 * 1024;
/**
 * One socket's relay queue never holds more than this, beside what the socket itself buffers: the
 * room's whole held-request replay (16 MiB, MAX_PENDING_BYTES) and one largest frame (8 MiB), so a
 * returning computer that takes the replay at once is never mistaken for a wedged one.
 */
export const MAX_QUEUE_BYTES = MAX_PENDING_BYTES + MAX_MESSAGE;
/** All of a room's queues together. A Durable Object has 128 MB, shared with everything else it keeps. */
export const MAX_ROOM_QUEUE_BYTES = 48 * 1024 * 1024;
export const MAX_QUEUE_FRAMES = 1024;
export const WEDGE_MS = 60_000;
export const WEDGED_CLOSE = 4429;
export const WEDGED_REASON = "wedged";
/** How often a congested or throttled room looks again. */
export const PUMP_MS = 250;

export const HEAVY_WINDOW_MS = 30 * 60_000;
export const HEAVY_BUCKET_MS = 60_000;
export const HEAVY_BUCKETS = HEAVY_WINDOW_MS / HEAVY_BUCKET_MS;
export const HEAVY_RATE_BPS = 50_000_000;
export const THROTTLE_RATE_BPS = 20_000_000;
/** The bucket holds one largest frame (8 MiB) and a little more, so a single frame is never refused. */
export const THROTTLE_BURST = 9 * 1024 * 1024;

export type FlowOptions = {
  highWater?: number;
  lowWater?: number;
  wedgeMs?: number;
  maxQueueBytes?: number;
  maxQueueFrames?: number;
  maxRoomQueueBytes?: number;
  heavyRateBps?: number;
  throttleRateBps?: number;
  heavyWindowMs?: number;
  heavyBuckets?: number;
  burst?: number;
};

type Frame = { data: Uint8Array | string; bytes: number; metered: boolean };
type Peer = { queue: Frame[]; queued: number; congestedSince: number | null };

/**
 * How the flow reaches sockets. `buffered` is the socket's own `bufferedAmount` (0 when unknown),
 * `write` sends one frame and says whether it went, `wedged` closes a socket that stopped draining.
 */
export type FlowIo<S> = {
  buffered(socket: S): number;
  write(socket: S, data: Uint8Array | string): boolean;
  wedged(socket: S): void;
};

/** The sliding-window meter and token bucket of one room. */
export class HeavyMeter {
  private readonly buckets: number[];
  private readonly bucketMs: number;
  private head = -1;
  private tokens: number;
  private refilledAt = 0;
  throttled = false;
  private readonly options: Required<Pick<FlowOptions, "heavyRateBps" | "throttleRateBps" | "heavyWindowMs" | "heavyBuckets" | "burst">>;

  constructor(options: Required<Pick<FlowOptions, "heavyRateBps" | "throttleRateBps" | "heavyWindowMs" | "heavyBuckets" | "burst">>) {
    this.options = options;
    this.buckets = new Array(options.heavyBuckets).fill(0);
    this.bucketMs = options.heavyWindowMs / options.heavyBuckets;
    this.tokens = options.burst;
  }

  private roll(now: number): void {
    const index = Math.floor(now / this.bucketMs);
    if (this.head < 0) this.head = index;
    if (index <= this.head) return;
    const steps = Math.min(index - this.head, this.buckets.length);
    for (let i = 1; i <= steps; i++) this.buckets[(this.head + i) % this.buckets.length] = 0;
    this.head = index;
  }

  /** Bits per second over the whole window. A room younger than the window is measured over its full length too. */
  rate(now: number): number {
    this.roll(now);
    let total = 0;
    for (const bytes of this.buckets) total += bytes;
    return (total * 8 * 1000) / this.options.heavyWindowMs;
  }

  private refill(now: number): void {
    if (!this.refilledAt) this.refilledAt = now;
    const elapsed = Math.max(0, now - this.refilledAt);
    this.refilledAt = now;
    this.tokens = Math.min(this.options.burst, this.tokens + (elapsed * this.options.throttleRateBps) / 8 / 1000);
  }

  /** Updates the throttle from the window: on at the heavy rate, off below the throttle rate. */
  update(now: number): boolean {
    const rate = this.rate(now);
    if (!this.throttled && rate >= this.options.heavyRateBps) {
      this.throttled = true;
      this.tokens = Math.min(this.tokens, this.options.burst);
      this.refilledAt = now;
    } else if (this.throttled && rate < this.options.throttleRateBps) {
      this.throttled = false;
    }
    return this.throttled;
  }

  /** Whether `bytes` may go now. Unthrottled, always. */
  admit(bytes: number, now: number): boolean {
    if (!this.update(now)) return true;
    this.refill(now);
    if (this.tokens < bytes) return false;
    this.tokens -= bytes;
    return true;
  }

  /** Counts bytes that went out. */
  record(bytes: number, now: number): void {
    this.roll(now);
    this.buckets[this.head % this.buckets.length]! += bytes;
  }

  /** Milliseconds until `bytes` tokens are there, while throttled. */
  waitFor(bytes: number): number {
    const missing = Math.max(0, bytes - this.tokens);
    return Math.ceil((missing * 8 * 1000) / this.options.throttleRateBps);
  }

  reset(): void {
    this.buckets.fill(0);
    this.head = -1;
    this.tokens = this.options.burst;
    this.refilledAt = 0;
    this.throttled = false;
  }
}

/** The outbound flow of one room's sockets. */
export class RoomFlow<S> {
  private readonly peers = new Map<S, Peer>();
  readonly meter: HeavyMeter;
  private readonly high: number;
  private readonly low: number;
  private readonly wedgeMs: number;
  private readonly maxBytes: number;
  private readonly maxFrames: number;
  private readonly maxRoom: number;
  private roomQueued = 0;
  private readonly io: FlowIo<S>;

  constructor(io: FlowIo<S>, options: FlowOptions = {}) {
    this.io = io;
    this.high = options.highWater ?? HIGH_WATER;
    this.low = Math.min(options.lowWater ?? LOW_WATER, this.high);
    this.wedgeMs = options.wedgeMs ?? WEDGE_MS;
    this.maxBytes = options.maxQueueBytes ?? MAX_QUEUE_BYTES;
    this.maxFrames = options.maxQueueFrames ?? MAX_QUEUE_FRAMES;
    this.maxRoom = options.maxRoomQueueBytes ?? MAX_ROOM_QUEUE_BYTES;
    this.meter = new HeavyMeter({
      heavyRateBps: options.heavyRateBps ?? HEAVY_RATE_BPS,
      throttleRateBps: options.throttleRateBps ?? THROTTLE_RATE_BPS,
      heavyWindowMs: options.heavyWindowMs ?? HEAVY_WINDOW_MS,
      heavyBuckets: options.heavyBuckets ?? HEAVY_BUCKETS,
      burst: options.burst ?? THROTTLE_BURST,
    });
  }

  /**
   * Sends one frame to `socket`, now or after the frames before it. `metered` frames count toward
   * the heavy-session window and the throttle; the room's own small notices only keep their place.
   * Returns false only when the frame can't be taken (the peer is closed or was just found wedged).
   */
  send(socket: S, data: Uint8Array | string, now: number, metered = true): boolean {
    const bytes = typeof data === "string" ? data.length * 3 : data.byteLength;
    const frame = { data, bytes, metered };
    let peer = this.peers.get(socket);
    if (!peer?.queue.length && this.canWrite(socket, peer, frame, now)) return this.write(socket, frame, now);
    peer ??= this.peer(socket);
    if (peer.queued + bytes > this.maxBytes || peer.queue.length >= this.maxFrames || this.roomQueued + bytes > this.maxRoom) {
      this.wedge(socket);
      return false;
    }
    peer.queue.push(frame);
    peer.queued += bytes;
    this.roomQueued += bytes;
    peer.congestedSince ??= now;
    return true;
  }

  private peer(socket: S): Peer {
    let peer = this.peers.get(socket);
    if (!peer) this.peers.set(socket, (peer = { queue: [], queued: 0, congestedSince: null }));
    return peer;
  }

  /** Below the high water mark (or, once congested, back at the low one) and inside the throttle. */
  private canWrite(socket: S, peer: Peer | undefined, frame: Frame, now: number): boolean {
    const buffered = this.io.buffered(socket);
    if (peer?.congestedSince != null ? buffered > this.low : buffered >= this.high) {
      this.peer(socket).congestedSince ??= now;
      return false;
    }
    return !frame.metered || this.meter.admit(frame.bytes, now);
  }

  private write(socket: S, frame: Frame, now: number): boolean {
    const sent = this.io.write(socket, frame.data);
    if (sent && frame.metered) this.meter.record(frame.bytes, now);
    const peer = this.peers.get(socket);
    // Past the high mark after this frame: the next frames wait.
    if (sent && this.io.buffered(socket) >= this.high) (peer ?? this.peer(socket)).congestedSince ??= now;
    else if (peer && !peer.queue.length) peer.congestedSince = null;
    return sent;
  }

  /** Moves waiting frames out and closes peers that stayed congested past the wedge time. */
  pump(now: number): void {
    for (const [socket, peer] of [...this.peers]) {
      while (peer.queue.length) {
        const frame = peer.queue[0]!;
        if (!this.canWrite(socket, peer, frame, now)) break;
        peer.queue.shift();
        peer.queued -= frame.bytes;
        this.roomQueued -= frame.bytes;
        if (!this.write(socket, frame, now)) {
          // The socket is gone: what waited for it is dropped with it.
          this.forget(socket);
          break;
        }
      }
      if (!this.peers.has(socket)) continue;
      if (!peer.queue.length && this.io.buffered(socket) <= this.low) peer.congestedSince = null;
      if (peer.congestedSince != null && now - peer.congestedSince >= this.wedgeMs) this.wedge(socket);
      else if (!peer.queue.length && peer.congestedSince == null) this.peers.delete(socket);
    }
    this.meter.update(now);
  }

  private wedge(socket: S): void {
    this.forget(socket);
    this.io.wedged(socket);
  }

  /** Drops a socket's state (it closed). */
  forget(socket: S): void {
    const peer = this.peers.get(socket);
    if (peer) this.roomQueued -= peer.queued;
    this.peers.delete(socket);
  }

  /** True while any socket is congested or has frames waiting: the room should pump again soon. */
  get busy(): boolean {
    return this.peers.size > 0;
  }

  /** When to pump next, or null when nothing waits. */
  nextPump(now: number): number | null {
    if (!this.peers.size) return null;
    let wait = PUMP_MS;
    if (this.meter.throttled) {
      for (const peer of this.peers.values()) {
        const first = peer.queue[0];
        if (first?.metered) wait = Math.max(wait, Math.min(this.meter.waitFor(first.bytes), 5_000));
      }
    }
    return now + wait;
  }

  /** Waiting bytes across the room. */
  get totalQueued(): number {
    return this.roomQueued;
  }

  /** Waiting bytes for one socket, for tests and logs. */
  queued(socket: S): number {
    return this.peers.get(socket)?.queued ?? 0;
  }

  congested(socket: S): boolean {
    return this.peers.get(socket)?.congestedSince != null;
  }

  /** The session ended: no queues, and a fresh heavy-session window. */
  reset(): void {
    this.peers.clear();
    this.roomQueued = 0;
    this.meter.reset();
  }
}
