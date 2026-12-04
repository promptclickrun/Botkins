// Event-loop stall monitor that knows the difference between a busy loop and a computer that slept.
//
// A histogram (`monitorEventLoopDelay`) samples timer delay every 100 ms. Once a minute an unref'd
// timer rolls the histogram into one bucket of a 60-entry ring. When a tick lands 2 s or more late,
// the event-loop utilization delta says why: if the loop worked for less than half of the late time,
// the process was paused (laptop lid, SIGSTOP, VM suspend) and the minute is not counted as a stall.
//
// `health()` is a JSON-safe summary that always serializes to 8 KiB or less: when it is too big,
// oldest minute buckets go first, then detail fields in a fixed order (SHED_ORDER).
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

export const MAX_HEALTH_BYTES = 8192;
export const STALL_MS = 1000;
export const SLEEP_CHECK_MS = 2000;
const RING = 60;
const RECENT = 20;
/** Detail fields dropped, in this order, once every minute bucket is gone. */
export const SHED_ORDER = ["recentStalls", "recentSleeps", "elu", "lastTick", "window"];

const ms = (ns) => (Number.isFinite(ns) ? Math.round((ns / 1e6) * 10) / 10 : 0);

/**
 * @param options.intervalMs  How often a minute bucket is rolled (60 s).
 * @param options.now         () => ms clock (tests).
 * @param options.elu         (prev?) => { active, idle, utilization } like performance.eventLoopUtilization (tests).
 * @param options.histogram   Object with percentile(p), max, mean, enable(), disable(), reset() (tests).
 * @param options.timers      { setInterval, clearInterval } (tests).
 */
export function createPerfMonitor({ intervalMs = 60_000, now = () => Date.now(), elu = (prev) => performance.eventLoopUtilization(prev), histogram, timers = globalThis } = {}) {
  const hist = histogram ?? monitorEventLoopDelay({ resolution: 100 });
  const buckets = [];
  const recentStalls = [];
  const recentSleeps = [];
  const started = now();
  let lastTick = started;
  let lastElu = elu();
  let timer = null;
  let totals = { stalls: 0, sleeps: 0, sleptMs: 0 };

  const push = (list, item) => {
    list.push(item);
    if (list.length > RECENT) list.shift();
  };

  /** Rolls one bucket. Exposed for tests; the timer calls it every `intervalMs`. */
  function tick() {
    const at = now();
    const actual = at - lastTick;
    const lateMs = Math.max(0, actual - intervalMs);
    const delta = elu(lastElu);
    lastElu = elu();
    const workedMs = Number(delta?.active) || 0;
    const max = ms(hist.max);
    let sleep = false;
    if (lateMs >= SLEEP_CHECK_MS && workedMs < lateMs / 2) sleep = true;
    let stalls = 0;
    let stallMs = 0;
    if (!sleep) {
      stallMs = Math.max(lateMs, max);
      if (stallMs >= STALL_MS) stalls = 1;
    }
    const bucket = { t: at, p50: ms(hist.percentile(50)), p99: ms(hist.percentile(99)), max: sleep ? 0 : max, stalls, ...(sleep && { sleptMs: Math.round(lateMs) }) };
    buckets.push(bucket);
    if (buckets.length > RING) buckets.shift();
    if (sleep) {
      totals.sleeps++;
      totals.sleptMs += Math.round(lateMs);
      push(recentSleeps, { t: at, ms: Math.round(lateMs), workedMs: Math.round(workedMs) });
    } else if (stalls) {
      totals.stalls++;
      push(recentStalls, { t: at, ms: Math.round(stallMs) });
    }
    hist.reset?.();
    lastTick = at;
    return bucket;
  }

  function start() {
    if (timer) return api;
    hist.enable?.();
    lastTick = now();
    lastElu = elu();
    timer = timers.setInterval(tick, intervalMs);
    timer?.unref?.();
    return api;
  }

  function stop() {
    if (timer) timers.clearInterval(timer);
    timer = null;
    hist.disable?.();
  }

  /** A summary whose JSON is at most `maxBytes` long. */
  function health({ maxBytes = MAX_HEALTH_BYTES } = {}) {
    const windowStalls = buckets.reduce((sum, b) => sum + b.stalls, 0);
    const counted = buckets.filter((b) => !b.sleptMs);
    const out = {
      ok: windowStalls === 0,
      uptimeS: Math.round((now() - started) / 1000),
      stallMs: STALL_MS,
      stalls: totals.stalls,
      sleeps: totals.sleeps,
      sleptMs: totals.sleptMs,
      window: {
        minutes: buckets.length,
        stalls: windowStalls,
        p50: counted.length ? Math.max(...counted.map((b) => b.p50)) : 0,
        p99: counted.length ? Math.max(...counted.map((b) => b.p99)) : 0,
        max: counted.length ? Math.max(...counted.map((b) => b.max)) : 0,
      },
      lastTick,
      elu: Math.round((Number(lastElu?.utilization) || 0) * 1000) / 1000,
      recentStalls: recentStalls.slice(),
      recentSleeps: recentSleeps.slice(),
      buckets: buckets.slice(),
    };
    return shed(out, maxBytes);
  }

  const api = { start, stop, tick, health };
  return api;
}

/** Drops oldest buckets, then SHED_ORDER fields, until JSON.stringify(out).length <= maxBytes. */
export function shed(out, maxBytes = MAX_HEALTH_BYTES) {
  const size = () => JSON.stringify(out).length;
  if (size() <= maxBytes) return out;
  out.truncated = true;
  const buckets = out.buckets ?? [];
  while (buckets.length && size() > maxBytes) buckets.shift();
  if (size() <= maxBytes) return out;
  delete out.buckets;
  for (const field of SHED_ORDER) {
    if (size() <= maxBytes) return out;
    delete out[field];
  }
  if (size() <= maxBytes) return out;
  return { ok: out.ok, truncated: true };
}

let shared = null;
/** The process's own monitor, started once. */
export function startPerfMonitor(options) {
  shared ??= createPerfMonitor(options).start();
  return shared;
}
export function perfHealth() {
  return shared ? shared.health() : null;
}
