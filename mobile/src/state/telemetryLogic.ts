// The phone's usage and diagnostics, as plain logic (tested in tests/telemetry.test.ts). telemetry.ts runs it.
// What may be sent is contracts/telemetry-v1.json; the Worker drops anything else. See docs/telemetry.md.

export const TELEMETRY_URL = "https://telemetry.botkins.app/v1/batch";
export const BATCH_SIZE = 50;
export const MAX_QUEUE = 300;
export const FLUSH_MS = 60_000;
export const MAX_BACKOFF_MS = 30 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CODE = /^[a-z0-9_]{1,64}$/;
const VERSION = /^[0-9]{1,4}(\.[0-9]{1,4}){0,3}$/;

export type Frame = { b: string; o: number };
export type TelemetryEvent = { name: string; t: number; p: Record<string, string | number | boolean | Frame[]> };
export type Kept = { objectId: string; deviceId: string; enabled: boolean };

const KNOWN_ERROR_CODES = new Set([
  "econnreset", "econnrefused", "etimedout", "enotfound", "ehostunreach", "enetunreach", "eai_again", "epipe",
  "enoent", "eacces", "eperm", "enospc", "ebusy", "eexist", "emfile", "enfile", "eisdir", "enotdir", "einval", "erofs", "ecanceled",
  "err_invalid_arg_type", "err_invalid_url", "err_network",
  "aborterror", "timeouterror", "typeerror", "rangeerror", "syntaxerror", "referenceerror", "urierror", "domexception", "error", "unknown",
]);

export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

/** A random UUIDv4 from 16 random bytes. */
export function uuidFrom(bytes: Uint8Array): string {
  const b = Array.from(bytes.slice(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = b.map((x) => x.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
}

/** What the keychain held, made whole: fresh ids where there were none, and on unless the person said off. */
export function keptFrom(text: string | null, fresh: () => string): Kept {
  let saved: Partial<Kept> = {};
  try {
    saved = text ? (JSON.parse(text) as Partial<Kept>) : {};
  } catch {
    saved = {};
  }
  return { objectId: isUuid(saved.objectId) ? saved.objectId : fresh(), deviceId: isUuid(saved.deviceId) ? saved.deviceId : fresh(), enabled: saved.enabled !== false };
}

/** A version the contract takes: "0.17.50" from "0.17.50 (123)", or undefined. */
export function versionOf(value: unknown): string | undefined {
  const m = /^(\d{1,4}(?:\.\d{1,4}){0,3})/.exec(String(value ?? ""));
  return m && VERSION.test(m[1]!) ? m[1] : undefined;
}

/** A code for an error, never its message: only known standard codes/names, else "unknown". */
export function errorCode(error: unknown): string {
  const e = error as { code?: unknown; name?: unknown } | null;
  const raw = typeof e?.code === "string" ? e.code : typeof e?.name === "string" ? e.name : "";
  const code = raw.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 64);
  return KNOWN_ERROR_CODES.has(code) ? code : "unknown";
}

/** The batch's context. */
export function contextFor(info: { os: string; osVersion?: unknown; version?: unknown; build?: unknown; tablet: boolean; dev: boolean; store?: boolean }) {
  const os = info.os === "ios" ? (info.tablet ? "ipados" : "ios") : info.os === "android" ? "android" : "other";
  const appVersion = versionOf(info.version);
  const osVersion = versionOf(info.osVersion);
  const build = typeof info.build === "string" && /^[0-9]{1,7}$/.test(info.build) ? info.build : undefined;
  return {
    ...(appVersion && { appVersion }),
    ...(build && { build }),
    os,
    ...(osVersion && { osVersion }),
    deviceClass: info.tablet ? "tablet" : "phone",
    channel: info.dev ? "dev" : info.store ? "store" : "testflight",
  };
}

/** The envelope the Worker takes. */
export function batchOf(kept: Kept, session: string, context: Record<string, string>, events: TelemetryEvent[]) {
  return { version: 1, source: "mobile", object: kept.objectId, device: kept.deviceId, session, context, events };
}

/** The queue after a push: the oldest dropped past MAX_QUEUE. */
export function pushed(queue: TelemetryEvent[], event: TelemetryEvent): TelemetryEvent[] {
  const next = [...queue, event];
  return next.length > MAX_QUEUE ? next.slice(next.length - MAX_QUEUE) : next;
}

/** A duration the contract takes: whole milliseconds from 0 to a day (a clock that stepped back gives 0). */
export const clampMs = (ms: number) => (Number.isFinite(ms) ? Math.max(0, Math.min(Math.round(ms), 86_400_000)) : 0);

/** The wait before the next try after a failure. */
export const nextBackoff = (backoff: number) => Math.min(backoff ? backoff * 2 : FLUSH_MS, MAX_BACKOFF_MS);

/** MetricKit's kept reports (BotkinsDiagnosticsModule.drain) as events, numbers and frame tuples only. */
export function metricKitEvents(json: string, now: number): TelemetryEvent[] {
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: TelemetryEvent[] = [];
  const count = (value: unknown) => (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100_000 ? (value as number) : undefined);
  for (const item of list.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (r.name !== "crash" && r.name !== "hang") continue;
    const t = Number.isInteger(r.t) && (r.t as number) > now - 7 * 86_400_000 && (r.t as number) <= now ? (r.t as number) : now;
    const frames = Array.isArray(r.frames)
      ? r.frames
          .filter((f): f is Frame => !!f && typeof f === "object" && typeof (f as { b?: unknown }).b === "string" && Number.isSafeInteger((f as { o?: unknown }).o))
          .slice(0, 64)
          .map(({ b, o }) => ({ b, o }))
      : [];
    const p: TelemetryEvent["p"] = { kind: "native" };
    if (r.name === "crash") {
      for (const key of ["exceptionType", "exceptionCode", "signal"]) {
        const value = count(r[key]);
        if (value !== undefined) p[key] = value;
      }
    } else if (Number.isInteger(r.durationMs) && (r.durationMs as number) >= 0) p.durationMs = Math.min(r.durationMs as number, 86_400_000);
    out.push({ name: r.name, t, p: frames.length ? { ...p, frames } : p });
  }
  return out;
}

/**
 * The phone's send queue: batches, backoff, and the off switch. Plain logic with its own fetch and timers so tests
 * can hold a request open. `epoch` goes up on every off; a batch in flight then that fails later is never put back,
 * even if sharing was turned on again meanwhile. Nothing here recalls a request that already arrived.
 */
export class Sender {
  queue: TelemetryEvent[] = [];
  backoff = 0;
  epoch = 0;
  private timer: unknown = null;
  private sending = false;
  constructor(
    private readonly io: {
      enabled: () => boolean;
      body: (events: TelemetryEvent[]) => string;
      fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; ok: boolean }>;
      setTimeout: (fn: () => void, ms: number) => unknown;
      clearTimeout: (id: unknown) => void;
    },
  ) {}

  push(event: TelemetryEvent): void {
    if (!this.io.enabled()) return;
    this.queue = pushed(this.queue, event);
    if (this.queue.length >= BATCH_SIZE) void this.flush();
    else this.schedule();
  }

  schedule(ms = FLUSH_MS): void {
    if (this.timer || !this.queue.length) return;
    this.timer = this.io.setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, Math.max(ms, this.backoff));
  }

  /** Sharing went off: drop what waits, stop the timer, void any retry of a batch on its way. */
  discard(): void {
    this.queue = [];
    if (this.timer) this.io.clearTimeout(this.timer);
    this.timer = null;
    this.epoch += 1;
    this.backoff = 0;
  }

  async flush(): Promise<void> {
    if (this.sending) return;
    if (this.timer) this.io.clearTimeout(this.timer);
    this.timer = null;
    if (!this.io.enabled()) return this.discard();
    if (!this.queue.length) return;
    const events = this.queue.slice(0, BATCH_SIZE);
    this.queue = this.queue.slice(events.length);
    const epoch = this.epoch;
    this.sending = true;
    try {
      const response = await this.io.fetch(TELEMETRY_URL, { method: "POST", headers: { "content-type": "application/json" }, body: this.io.body(events) });
      if (response.status === 202 || response.ok || response.status === 400 || response.status === 413 || response.status === 415) this.backoff = 0;
      else throw new Error("retry");
    } catch {
      this.backoff = nextBackoff(this.backoff);
      if (this.io.enabled() && this.epoch === epoch) this.queue = [...events, ...this.queue].slice(-MAX_QUEUE);
    } finally {
      this.sending = false;
      if (this.queue.length) this.schedule();
    }
  }
}
