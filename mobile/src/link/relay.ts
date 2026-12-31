// The phone's end of the relay: how a phone away from the computer's network still reaches it.
// The computer keeps an active socket and, with v3, a standby; the phone opens one too, and the relay
// passes the link's own (already sealed) requests, intermediate 0x07 follow parts and final answers between them. The wire format is the
// header of tests/fake-relay.ts. Nothing here depends on React Native or Node.
//
// A relay address is one more entry in the saved host list: `relay!<room>@<authority>`. The client
// builds URLs from host entries as `http://<entry>/botkins/v1/<route>`, so `relayFetch` wraps a
// fetch and carries every URL whose host is such an entry over the socket; the rest go untouched.
import { type ResourceHandle, trackResource } from "../state/ledger";
import type { FetchLike } from "./client";
import { fromUtf8, utf8 } from "./crypto";

export const PHONE_PROTOCOL = "botkins.phone.v1";
/** The relay closes a socket that sends more than this. */
const MAX_MESSAGE = 8 * 1024 * 1024;
/** Optional internal request header to tag traffic class; stripped before the relay wire. */
export const PRIORITY_HEADER = "x-botkins-priority";
export type RelayPriority = "interactive" | "stream" | "screen" | "bulk";
const PRIORITY_RANK: Record<RelayPriority, number> = { interactive: 0, stream: 1, screen: 2, bulk: 3 };
/** Unlabelled RPC bodies above this size are scheduled as bulk so large uploads never starve interactive commands. */
export const PHONE_BULK_BODY_BYTES = 32 * 1024;
export const PHONE_OUTBOUND_WATER = {
  interactive: 2 * 1024 * 1024,
  stream: 256 * 1024,
  screen: 192 * 1024,
  bulk: 128 * 1024,
  low: 64 * 1024,
} as const;
const PHONE_WATERS = [PHONE_OUTBOUND_WATER.interactive, PHONE_OUTBOUND_WATER.stream, PHONE_OUTBOUND_WATER.screen, PHONE_OUTBOUND_WATER.bulk] as const;
/** Max concurrent bulk calls on one socket, keeping slots free under the host's 8-per-socket cap. */
export const PHONE_MAX_BULK_IN_FLIGHT = 2;
export const PHONE_BULK_SLOT_HEADROOM = 5;
export const PHONE_SCREEN_SLOT_HEADROOM = 6;
const PHONE_OUTBOUND_PUMP_MS = 20;
const PHONE_BULK_AGE_MS = 1500;
const MAX_RTT_SAMPLE_MS = 10_000;

export type RelayPressure = {
  level: number;
  bufferedBytes: number;
  queuedBytes: number;
  queuedFrames: number;
  bulkInFlight: number;
  rttMs: number | null;
  congested: boolean;
};

/** Classifies a phone-to-host relay request from explicit header, route, follow push callback, or body size. */
export function classifyRequestPriority(input: {
  route: string;
  bodyBytes: number;
  hasOnPart?: boolean;
  priority?: string;
}): RelayPriority {
  const hint = input.priority?.toLowerCase();
  if (hint === "interactive" || hint === "stream" || hint === "screen" || hint === "bulk") return hint;
  if (input.route !== "rpc") return "interactive";
  if (input.hasOnPart) return "stream";
  return input.bodyBytes > PHONE_BULK_BODY_BYTES ? "bulk" : "interactive";
}

/** Normalized 0..1 pressure snapshot for a phone relay socket. */
export function computeRelayPressure(input: {
  bufferedBytes?: number;
  queuedBytes?: number;
  queuedFrames?: number;
  bulkInFlight?: number;
  rttMs?: number | null;
} = {}): RelayPressure {
  const bufferedBytes = Math.max(0, input.bufferedBytes ?? 0);
  const queuedBytes = Math.max(0, input.queuedBytes ?? 0);
  const queuedFrames = Math.max(0, input.queuedFrames ?? 0);
  const bulkInFlight = Math.max(0, input.bulkInFlight ?? 0);
  const rttMs = typeof input.rttMs === "number" && Number.isFinite(input.rttMs) ? input.rttMs : null;
  let level = 0;
  if (bufferedBytes >= 512 * 1024) level = Math.max(level, 1);
  else if (bufferedBytes >= 256 * 1024) level = Math.max(level, 0.65);
  else if (bufferedBytes >= 64 * 1024) level = Math.max(level, 0.35);
  if (queuedBytes > 0) level = Math.max(level, Math.min(1, 0.35 + (queuedBytes / (512 * 1024)) * 0.65));
  if (bulkInFlight > 0) level = Math.max(level, 0.3);
  if (rttMs !== null && rttMs > 150) {
    if (rttMs >= 700) level = Math.max(level, 1);
    else level = Math.max(level, Math.min(1, ((rttMs - 150) / 550) * 0.95));
  }
  return {
    level: Math.max(0, Math.min(1, level)),
    bufferedBytes,
    queuedBytes,
    queuedFrames,
    bulkInFlight,
    rttMs: rttMs !== null ? Math.round(rttMs) : null,
    congested: bufferedBytes >= PHONE_OUTBOUND_WATER.bulk || queuedBytes > 0,
  };
}

export type TransferDirection = "upload" | "download";

export type TransferChunkBounds = {
  min: number;
  initial: number;
  max: number;
};

/** Default raw-byte chunk bounds per route and direction (before base64 expansion). */
export function transferChunkBounds(
  route: "direct" | "relay" | null | undefined,
  direction: TransferDirection,
): TransferChunkBounds {
  if (route === "relay") {
    return direction === "upload"
      ? { min: 64 * 1024, initial: 192 * 1024, max: 384 * 1024 }
      : { min: 64 * 1024, initial: 128 * 1024, max: 256 * 1024 };
  }
  return direction === "upload"
    ? { min: 192 * 1024, initial: 768 * 1024, max: 2 * 1024 * 1024 }
    : { min: 128 * 1024, initial: 256 * 1024, max: 512 * 1024 };
}

/**
 * Computes the next raw chunk size from previous chunk RTT and current transport pressure (0..1).
 * Healthy links step up gently for throughput; slow or congested links shrink quickly so interactive
 * commands can interleave between chunks.
 */
export function nextTransferChunkBytes({
  current,
  route,
  direction,
  rttMs,
  pressure = 0,
  attachment = false,
  cap,
}: {
  current?: number;
  route: "direct" | "relay" | null | undefined;
  direction: TransferDirection;
  rttMs?: number;
  pressure?: number;
  attachment?: boolean;
  cap?: number;
}): number {
  const bounds = transferChunkBounds(route, direction);
  // Only chat attachments opt into larger healthy relay frames. Keep the shared defaults
  // used by imports and the Rust Link client, and always honor a smaller caller cap.
  const ceiling = attachment && route === "relay" && direction === "upload" ? 768 * 1024 : bounds.max;
  const max = cap !== undefined ? Math.max(bounds.min, Math.min(ceiling, cap)) : ceiling;
  const clampedPressure = Number.isFinite(pressure) ? Math.max(0, Math.min(1, pressure)) : 0;
  let size = current !== undefined && Number.isFinite(current) ? current : Math.min(bounds.initial, max);
  if (clampedPressure >= 0.65 || (typeof rttMs === "number" && rttMs >= 900)) {
    size = Math.round(size * 0.5);
  } else if (clampedPressure >= 0.35 || (typeof rttMs === "number" && rttMs >= 450)) {
    size = Math.round(size * 0.75);
  } else if (clampedPressure < 0.2 && typeof rttMs === "number" && rttMs <= 220) {
    size = Math.round(size * 1.25);
  }
  const aligned = Math.round(size / (16 * 1024)) * (16 * 1024);
  return Math.max(bounds.min, Math.min(max, aligned || bounds.min));
}

/** Inter-chunk breathing delay (ms) under pressure so interactive commands and live text get turns. */
export function transferYieldMs({
  route,
  rttMs = 0,
  pressure = 0,
}: {
  route: "direct" | "relay" | null | undefined;
  rttMs?: number;
  pressure?: number;
}): number {
  const clamped = Number.isFinite(pressure) ? Math.max(0, Math.min(1, pressure)) : 0;
  if (clamped < 0.3 && rttMs < 450) return 0;
  const fromPressure = clamped >= 0.3 ? Math.round(((clamped - 0.3) / 0.7) * (route === "relay" ? 180 : 80)) : 0;
  const fromRtt = rttMs >= 450 ? Math.min(route === "relay" ? 200 : 100, Math.round((rttMs - 350) * 0.2)) : 0;
  return Math.max(fromPressure, fromRtt);
}

const RELAY_ENTRY = /^relay!([A-Za-z0-9_-]{43})@(.+)$/;
// A plain host name or address with an optional port. `[::1]` is the one bracketed literal (loopback).
const AUTHORITY = /^(\[::1\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/;

export type RelayHost = {
  /** The entry as saved: `relay!<room>@<authority>`. */
  entry: string;
  room: string;
  /** The relay's address: host, and port when it has one. */
  authority: string;
  host: string;
  /** The socket to open: wss://<authority>/v1/room/<room> (ws:// only for loopback). */
  url: string;
};

/** Reads a `relay!<room>@<authority>` entry. Null when it is not one, or is malformed. */
export function parseRelayHost(entry: string): RelayHost | null {
  const match = RELAY_ENTRY.exec(entry);
  if (!match) return null;
  const [, room, authority] = match;
  const parts = AUTHORITY.exec(authority);
  if (!parts || parts[1].includes("..")) return null;
  if (parts[2] !== undefined && (Number(parts[2]) < 1 || Number(parts[2]) > 65535)) return null;
  const host = parts[1];
  const loopback = host === "127.0.0.1" || host.toLowerCase() === "localhost" || host === "[::1]";
  return { entry, room, authority, host, url: (loopback ? "ws://" : "wss://") + authority + "/v1/room/" + room };
}

export const isRelayHost = (entry: string) => parseRelayHost(entry) !== null;

/** The saved entry for a room on a relay. */
export const makeRelayHost = (room: string, authority: string) => "relay!" + room + "@" + authority;

type Listener = ((event: any) => void) | null;
/** The part of the WebSocket interface the relay uses (React Native's and Node's sockets have it). */
export type RelaySocket = {
  binaryType: string;
  readyState: number;
  bufferedAmount?: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: Listener;
  onmessage: Listener;
  onclose: Listener;
  onerror: Listener;
};
export type RelaySocketClass = new (url: string, protocols?: string | string[]) => RelaySocket;

export type RelayOptions = {
  /** The socket class. Defaults to the engine's WebSocket. */
  WebSocket?: RelaySocketClass;
  /** A socket with nothing pending closes after this long. Default 30 s. */
  idleMs?: number;
  /** A socket that has not opened by then has failed. Default 8 s. */
  connectMs?: number;
  /** While a request is pending, "ping" is sent this often. Default 25 s. */
  pingMs?: number;
  /** A socket that has heard nothing this long after a ping is dead. Default 10 s. */
  deadMs?: number;
};

/** `check` pings the selected relay socket (all if omitted). `rest` closes idle sockets, or all with `force`. */
export type RelayFetch = FetchLike & {
  supportsPush: true;
  check(ms?: number, entry?: string): void;
  rest(options?: { force?: boolean }): void;
  pressure(entry?: string): RelayPressure;
};

const ROUTES: Record<string, number> = { hello: 1, pair: 2, session: 3, rpc: 4, join: 5, profile: 6 };
const URL_SHAPE = /^https?:\/\/([^/?#]+)\/botkins\/v1\/(hello|pair|session|rpc|join|profile)$/;
const OPEN = 1;
const CHECK_MS = 3000;
type Timer = ReturnType<typeof setTimeout>;
type Pending = {
  onPart?(part: Uint8Array): void;
  resolve(response: RelayResponse): void;
  reject(error: Error): void;
  frame: Uint8Array;
  settle(): void;
  priority: RelayPriority;
  rank: number;
  sent: boolean;
  enqueuedAt: number;
};
type RelayResponse = Awaited<ReturnType<FetchLike>>;
const activeConns = new Set<Conn>();

/** Live pressure across active relay sockets (or one relay entry). Returns a healthy zero snapshot when idle. */
export function relayPressure(entry?: string): RelayPressure {
  let worst: RelayPressure | null = null;
  for (const conn of activeConns) {
    if (entry !== undefined && conn.entry !== entry) continue;
    const snap = conn.pressure();
    if (!worst || snap.level > worst.level || (snap.level === worst.level && snap.bufferedBytes > worst.bufferedBytes)) {
      worst = snap;
    }
  }
  return worst ?? computeRelayPressure();
}

function respond(status: number, body: Uint8Array): RelayResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(fromUtf8(body)),
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
  };
}

const header = (headers: Record<string, string> | undefined, name: string) => {
  for (const key in headers) if (key.toLowerCase() === name) return headers[key];
  return "";
};

/** One socket's life: from `new WebSocket` to the close. A later request makes a new Conn. */
class Conn {
  socket: RelaySocket | null = null;
  opened = false;
  dead = false;
  /** A check is under way: the socket must be heard from before its deadline. */
  private checking = false;
  private unansweredHello = false;
  pending = new Map<number, Pending>();
  private buckets: [number[], number[], number[], number[]] = [[], [], [], []];
  private paused = [false, false, false, false];
  private queuedBytes = 0;
  private queuedFrames = 0;
  private sentCount = 0;
  private bulkInFlight = 0;
  private rttMs: number | null = null;
  private pingSentAt: number | null = null;
  nextId = 0;
  private timers: { connect?: Timer; idle?: Timer; ping?: ReturnType<typeof setInterval>; dead?: Timer; pump?: Timer } = {};
  private socketLedger: ResourceHandle;
  private pingLedger?: ResourceHandle;

  constructor(
    private room: RelayHost,
    private options: Required<Omit<RelayOptions, "WebSocket">> & { WebSocket: RelaySocketClass },
    private gone: (conn: Conn) => void,
  ) {
    activeConns.add(this);
    this.socketLedger = trackResource("socket", "relay", "room-socket", room.host);
    try {
      const socket = new options.WebSocket(room.url, [PHONE_PROTOCOL]);
      this.socket = socket;
      socket.binaryType = "arraybuffer";
      socket.onopen = () => this.open();
      socket.onmessage = (event) => this.message(event?.data);
      socket.onerror = () => {};
      socket.onclose = () => this.finish(new Error("The relay connection closed"));
      this.timers.connect = setTimeout(() => this.finish(new Error("The relay didn't answer")), options.connectMs);
    } catch (error) {
      queueMicrotask(() => this.finish(error instanceof Error ? error : new Error("The relay can't be reached")));
    }
  }

  get entry() {
    return this.room.entry;
  }

  get usable() {
    return !this.dead && (!this.opened || this.socket?.readyState === OPEN);
  }

  private bufferedBytes() {
    const amount = Number(this.socket?.bufferedAmount);
    return Number.isFinite(amount) && amount > 0 ? amount : 0;
  }

  private recordRtt(sampleMs: number) {
    if (!Number.isFinite(sampleMs) || sampleMs < 0) return;
    const bounded = Math.min(sampleMs, MAX_RTT_SAMPLE_MS);
    this.rttMs = this.rttMs === null ? bounded : this.rttMs * 0.7 + bounded * 0.3;
  }

  pressure(): RelayPressure {
    return computeRelayPressure({
      bufferedBytes: this.bufferedBytes(),
      queuedBytes: this.queuedBytes,
      queuedFrames: this.queuedFrames,
      bulkInFlight: this.bulkInFlight,
      rttMs: this.rttMs,
    });
  }

  private hasHigherQueued(rank: number) {
    for (let i = 0; i < rank; i++) if (this.buckets[i].length > 0) return true;
    return false;
  }

  private canTransmit(rank: number) {
    if (!this.opened || this.dead || !this.socket) return false;
    const buffered = this.bufferedBytes();
    if (this.paused[rank]) {
      if (buffered > PHONE_OUTBOUND_WATER.low) return false;
      this.paused[rank] = false;
    }
    if (buffered >= PHONE_WATERS[rank]) {
      this.paused[rank] = true;
      return false;
    }
    if (rank === 3 && (this.bulkInFlight >= PHONE_MAX_BULK_IN_FLIGHT || this.sentCount >= PHONE_BULK_SLOT_HEADROOM)) {
      return false;
    }
    if (rank === 2 && this.sentCount >= PHONE_SCREEN_SLOT_HEADROOM) {
      return false;
    }
    return true;
  }

  private schedulePump() {
    if (this.dead || !this.opened || this.timers.pump || this.queuedFrames === 0) return;
    this.timers.pump = setTimeout(() => {
      this.timers.pump = undefined;
      this.flush();
    }, PHONE_OUTBOUND_PUMP_MS);
  }

  private clearQueue() {
    clearTimeout(this.timers.pump);
    this.timers.pump = undefined;
    for (const bucket of this.buckets) bucket.length = 0;
    this.paused.fill(false);
    this.queuedBytes = 0;
    this.queuedFrames = 0;
  }

  private pickNextRank(now: number) {
    if (this.buckets[0].length) return 0;
    if (this.buckets[1].length) return 1;
    const screen = this.buckets[2];
    const bulk = this.buckets[3];
    if (bulk.length && screen.length) {
      const oldest = this.pending.get(bulk[0]!);
      if (oldest && now - oldest.enqueuedAt >= PHONE_BULK_AGE_MS) return 3;
    }
    if (screen.length) return 2;
    if (bulk.length) return 3;
    return -1;
  }

  private flush() {
    if (!this.opened || this.dead) return;
    while (this.queuedFrames > 0 && !this.dead) {
      const first = this.pickNextRank(Date.now());
      if (first < 0) break;
      const order = first === 3 ? [3] : [0, 1, 2, 3];
      let moved = false;
      for (const rank of order) {
        const bucket = this.buckets[rank]!;
        if (!bucket.length) continue;
        const id = bucket[0]!;
        const pending = this.pending.get(id);
        if (!pending || pending.sent) {
          bucket.shift();
          if (pending) this.queuedBytes = Math.max(0, this.queuedBytes - pending.frame.byteLength);
          this.queuedFrames = Math.max(0, this.queuedFrames - 1);
          moved = true;
          break;
        }
        if (!this.canTransmit(rank)) continue;
        bucket.shift();
        this.queuedBytes = Math.max(0, this.queuedBytes - pending.frame.byteLength);
        this.queuedFrames = Math.max(0, this.queuedFrames - 1);
        this.transmit(id, pending);
        moved = true;
        break;
      }
      if (!moved) break;
    }
    if (this.queuedFrames > 0 && !this.dead) this.schedulePump();
  }

  /** A fresh id that no pending request holds. */
  allocate(): number {
    for (let tries = 0; tries <= 0xffffffff; tries++) {
      const id = this.nextId;
      this.nextId = (this.nextId + 1) >>> 0;
      if (!this.pending.has(id)) return id;
    }
    throw new Error("Too many requests are waiting");
  }

  add(id: number, pending: Pending) {
    const limit = pending.rank === 0 ? 3 * MAX_MESSAGE : 2 * MAX_MESSAGE;
    if (this.pending.size >= 256 || this.queuedBytes + pending.frame.byteLength > limit) {
      pending.settle();
      pending.reject(new Error("The relay queue is full. Try again when the connection catches up."));
      return;
    }
    this.pending.set(id, pending);
    // Short hellos can expire before the first keepalive on every automatic retry. Check
    // the socket on reuse, not when a faster direct path cancels the relay attempt.
    if (this.unansweredHello && pending.frame[5] === ROUTES.hello) this.check(CHECK_MS);
    if (this.dead) return;
    if (this.opened && !this.hasHigherQueued(pending.rank) && this.buckets[pending.rank]!.length === 0 && this.canTransmit(pending.rank)) {
      this.transmit(id, pending);
    } else {
      this.buckets[pending.rank]!.push(id);
      this.queuedBytes += pending.frame.byteLength;
      this.queuedFrames++;
      if (this.opened) this.schedulePump();
    }
    this.watch();
  }

  forget(id: number) {
    const pending = this.pending.get(id);
    if (this.opened && pending?.frame[5] === ROUTES.hello) this.unansweredHello = true;
    this.pending.delete(id);
    if (pending) {
      if (pending.sent) {
        this.sentCount = Math.max(0, this.sentCount - 1);
        if (pending.rank === 3) this.bulkInFlight = Math.max(0, this.bulkInFlight - 1);
        this.flush();
      } else {
        const bucket = this.buckets[pending.rank]!;
        const at = bucket.indexOf(id);
        if (at >= 0) {
          bucket.splice(at, 1);
          this.queuedBytes = Math.max(0, this.queuedBytes - pending.frame.byteLength);
          this.queuedFrames = Math.max(0, this.queuedFrames - 1);
        }
        if (this.queuedFrames === 0) {
          clearTimeout(this.timers.pump);
          this.timers.pump = undefined;
        }
      }
    }
    this.watch();
  }

  private transmit(id: number, pending: Pending) {
    pending.sent = true;
    this.sentCount++;
    if (pending.rank === 3) this.bulkInFlight++;
    try {
      this.socket?.send(pending.frame);
      if (this.bufferedBytes() >= PHONE_WATERS[pending.rank]!) this.paused[pending.rank] = true;
    } catch (error) {
      this.sentCount = Math.max(0, this.sentCount - 1);
      if (pending.rank === 3) this.bulkInFlight = Math.max(0, this.bulkInFlight - 1);
      this.pending.delete(id);
      pending.settle();
      pending.reject(error instanceof Error ? error : new Error("The relay can't be reached"));
      this.finish(new Error("The relay connection failed"));
    }
  }

  private open() {
    if (this.dead) return;
    this.opened = true;
    clearTimeout(this.timers.connect);
    this.flush();
    this.watch();
  }

  private message(data: unknown) {
    if (this.dead) return;
    // Anything at all from the relay shows the socket is alive.
    this.unansweredHello = false;
    this.checking = false;
    clearTimeout(this.timers.dead);
    this.timers.dead = undefined;
    if (typeof data === "string") {
      if (data === "pong" && this.pingSentAt !== null) {
        this.recordRtt(Date.now() - this.pingSentAt);
        this.pingSentAt = null;
      }
      return;
    }
    if (!data) return;
    const bytes = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
    if (bytes?.[0] === 0x05) {
      // The computer's own socket to the relay closed: nothing that is waiting will be answered.
      this.clearQueue();
      this.sentCount = 0;
      this.bulkInFlight = 0;
      const waiting = [...this.pending.values()];
      this.pending.clear();
      for (const pending of waiting) {
        pending.settle();
        pending.reject(new Error("Your computer left the relay"));
      }
      return this.watch();
    }
    if (!bytes || bytes.length < 5) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const id = view.getUint32(1);
    const pending = this.pending.get(id);
    // An answer for a request that was given up on is ignored.
    if (!pending) return;
    if (bytes[0] === 0x07) {
      try {
        pending.onPart?.(bytes.subarray(5));
      } catch (error) {
        this.forget(id);
        pending.settle();
        pending.reject(error instanceof Error ? error : new Error("Invalid follow part"));
      }
      return;
    }
    if (bytes[0] === 0x02 && bytes.length >= 7) {
      this.pending.delete(id);
      if (pending.sent) {
        this.sentCount = Math.max(0, this.sentCount - 1);
        if (pending.rank === 3) this.bulkInFlight = Math.max(0, this.bulkInFlight - 1);
      }
      pending.settle();
      pending.resolve(respond(view.getUint16(5), bytes.slice(7)));
      this.flush();
      this.watch();
    } else if (bytes[0] === 0x03) {
      this.pending.delete(id);
      if (pending.sent) {
        this.sentCount = Math.max(0, this.sentCount - 1);
        if (pending.rank === 3) this.bulkInFlight = Math.max(0, this.bulkInFlight - 1);
      }
      pending.settle();
      pending.reject(new Error("Your computer isn't connected to the relay"));
      this.flush();
      this.watch();
    }
  }

  /** Starts or stops the timers to match what is pending. */
  private watch() {
    if (this.dead || !this.opened) return;
    const { timers, options } = this;
    if (this.pending.size > 0) {
      clearTimeout(timers.idle);
      timers.idle = undefined;
      if (!timers.ping) {
        this.pingLedger = trackResource("timer", "relay:ping", "keepalive", this.room.host);
        timers.ping = setInterval(() => {
          this.pingLedger?.bump();
          try {
            this.pingSentAt = Date.now();
            this.socket?.send("ping");
          } catch {
            this.pingSentAt = null;
            return this.finish(new Error("The relay connection failed"));
          }
          timers.dead ??= setTimeout(() => this.finish(new Error("The relay stopped answering")), options.deadMs);
        }, options.pingMs);
      }
    } else {
      clearInterval(timers.ping);
      timers.ping = undefined;
      this.pingLedger?.release();
      this.pingLedger = undefined;
      // A check keeps its deadline even with nothing waiting: the next request must not land on a dead socket.
      if (!this.checking) {
        clearTimeout(timers.dead);
        timers.dead = undefined;
      }
      timers.idle ??= setTimeout(() => this.finish(new Error("The relay connection was idle")), options.idleMs);
    }
  }

  /**
   * Proves the socket is alive now: a ping, and the end of the socket when nothing is heard within
   * `ms`. A socket the system closed under a suspended app still says it is open, and without this
   * a request waits on it until the next regular ping.
   */
  check(ms: number) {
    if (this.dead || !this.opened || this.checking) return;
    try {
      this.pingSentAt = Date.now();
      this.socket?.send("ping");
    } catch {
      this.pingSentAt = null;
      return this.finish(new Error("The relay connection failed"));
    }
    this.checking = true;
    clearTimeout(this.timers.dead);
    this.timers.dead = setTimeout(() => this.finish(new Error("The relay stopped answering")), ms);
  }

  /** Ends this socket for good: stops every timer, closes it, and fails what was waiting. */
  finish(error: Error) {
    if (this.dead) return;
    this.dead = true;
    activeConns.delete(this);
    this.clearQueue();
    this.sentCount = 0;
    this.bulkInFlight = 0;
    this.pingSentAt = null;
    clearTimeout(this.timers.connect);
    clearTimeout(this.timers.idle);
    clearInterval(this.timers.ping);
    clearTimeout(this.timers.dead);
    this.timers = {};
    this.pingLedger?.release();
    this.pingLedger = undefined;
    this.socketLedger.release();
    this.gone(this);
    const socket = this.socket;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try {
        socket.close(1000);
      } catch {
        // Already closed.
      }
    }
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const pending of waiting) {
      pending.settle();
      pending.reject(error);
    }
  }
}

/**
 * A fetch that carries requests for relay entries over a relay socket, and hands every other URL to
 * `fetcher` untouched. One socket per relay entry, opened on first use and closed when idle.
 */
export function relayFetch(fetcher: FetchLike, options: RelayOptions = {}): RelayFetch {
  const settings = {
    WebSocket: options.WebSocket ?? ((globalThis as { WebSocket?: unknown }).WebSocket as RelaySocketClass),
    idleMs: options.idleMs ?? 30_000,
    connectMs: options.connectMs ?? 8_000,
    pingMs: options.pingMs ?? 25_000,
    deadMs: options.deadMs ?? 10_000,
  };
  const conns = new Map<string, Conn>();

  const send: FetchLike = (url, init) => {
    const match = URL_SHAPE.exec(url);
    const room = match ? parseRelayHost(match[1]) : null;
    if (!match || !room) return fetcher(url, init);

    const signal = init?.signal;
    if (signal?.aborted) return Promise.reject(abortError());
    const session = header(init?.headers, "x-botkins-session");
    const body = typeof init?.body === "string" ? utf8(init.body) : (init?.body ?? new Uint8Array(0));
    const priority = classifyRequestPriority({
      route: match[2],
      bodyBytes: body.byteLength,
      hasOnPart: Boolean(init?.onPart),
      priority: header(init?.headers, PRIORITY_HEADER),
    });
    if (!/^[\x20-\x7e]*$/.test(session) || session.length > 255) return Promise.reject(new Error("That session can't be sent"));
    const route = ROUTES[match[2]];
    const frame = new Uint8Array(7 + session.length + body.length);
    frame[0] = 0x01;
    frame[5] = route;
    frame[6] = session.length;
    for (let i = 0; i < session.length; i++) frame[7 + i] = session.charCodeAt(i);
    frame.set(body, 7 + session.length);
    if (frame.length > MAX_MESSAGE) return Promise.reject(new Error("That is too large to send"));

    let conn = conns.get(room.entry);
    if (!conn || !conn.usable) {
      conn?.finish(new Error("The relay connection was lost"));
      conn = new Conn(room, settings, (gone) => conns.get(room.entry) === gone && conns.delete(room.entry));
      conns.set(room.entry, conn);
    }
    const live = conn;
    let id: number;
    try {
      id = live.allocate();
    } catch (error) {
      return Promise.reject(error);
    }
    new DataView(frame.buffer).setUint32(1, id);

    return new Promise<RelayResponse>((resolve, reject) => {
      const onAbort = () => {
        live.forget(id);
        reject(abortError());
      };
      const settle = () => signal?.removeEventListener("abort", onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
      live.add(id, {
        resolve,
        reject,
        frame,
        settle,
        onPart: init?.onPart,
        priority,
        rank: PRIORITY_RANK[priority],
        sent: false,
        enqueuedAt: Date.now(),
      });
    });
  };
  return Object.assign(send, {
    supportsPush: true as const,
    check: (ms = CHECK_MS, entry?: string) => {
      if (entry !== undefined) return conns.get(entry)?.check(ms);
      for (const conn of [...conns.values()]) conn.check(ms);
    },
    rest: ({ force = false } = {}) => {
      for (const conn of [...conns.values()]) {
        if (force || conn.pending.size === 0) conn.finish(new Error("The app went to the background"));
      }
    },
    pressure: (entry?: string): RelayPressure => {
      if (entry !== undefined) return conns.get(entry)?.pressure() ?? computeRelayPressure();
      let worst: RelayPressure | null = null;
      for (const conn of conns.values()) {
        const snap = conn.pressure();
        if (!worst || snap.level > worst.level || (snap.level === worst.level && snap.bufferedBytes > worst.bufferedBytes)) {
          worst = snap;
        }
      }
      return worst ?? computeRelayPressure();
    },
  });
}

function abortError() {
  const error = new Error("The request was cancelled");
  error.name = "AbortError";
  return error;
}
