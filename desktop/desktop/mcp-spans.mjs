// Timing spans for MCP tool calls made through Botkins' own client (desktop/mcp-apps.mjs).
//
// Each call becomes one line { turn, server, tool, start, durationMs, source, ok, error? } in
// <dir>/mcp-spans-YYYY-MM-DD.jsonl (UTC day). Lines are buffered and written in batches, one
// append per file per flush. When the server sent a Server-Timing header, its figure is used in
// place of the client's when the two agree within SERVER_SLACK_MS (a server figure far off the
// client's is a clock or header bug, so the client's own measurement wins).
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const SERVER_SLACK_MS = 3000;
const FLUSH_MS = 5000;
const MAX_BUFFER = 100;

/** The total duration in a Server-Timing header, in ms, or null. Takes `total`, else the largest `dur`. */
export function serverTimingMs(header) {
  if (typeof header !== "string" || !header) return null;
  let total = null;
  let largest = null;
  for (const metric of header.split(",")) {
    const [name, ...params] = metric.split(";").map((part) => part.trim());
    const dur = params.map((param) => /^dur\s*=\s*"?([\d.]+)"?$/i.exec(param)).find(Boolean);
    if (!dur) continue;
    const value = Number(dur[1]);
    if (!Number.isFinite(value) || value < 0) continue;
    if (/^total$/i.test(name)) total = value;
    largest = Math.max(largest ?? 0, value);
  }
  return total ?? largest;
}

/** The duration to record: the server's when present and within `slackMs` of the client's. */
export function spanDuration(clientMs, serverMs, slackMs = SERVER_SLACK_MS) {
  if (Number.isFinite(serverMs) && serverMs >= 0 && Math.abs(serverMs - clientMs) <= slackMs) return { durationMs: Math.round(serverMs), source: "server" };
  return { durationMs: Math.round(clientMs), source: "client" };
}

/**
 * @param options.dir      Folder for the daily files.
 * @param options.now      () => ms clock (tests).
 * @param options.flushMs  Batch interval; the timer is unref'd.
 */
export function createSpanWriter({ dir, now = () => Date.now(), flushMs = FLUSH_MS, maxBuffer = MAX_BUFFER, timers = globalThis } = {}) {
  let buffer = [];
  let timer = null;
  let made = false;
  const flush = () => {
    if (timer) timers.clearTimeout(timer);
    timer = null;
    if (!buffer.length || !dir) return void (buffer = []);
    const byDay = new Map();
    for (const span of buffer) {
      const day = new Date(span.start).toISOString().slice(0, 10);
      byDay.set(day, (byDay.get(day) ?? "") + JSON.stringify(span) + "\n");
    }
    buffer = [];
    try {
      if (!made) mkdirSync(dir, { recursive: true, mode: 0o700 });
      made = true;
      for (const [day, text] of byDay) appendFileSync(join(dir, "mcp-spans-" + day + ".jsonl"), text, { mode: 0o600 });
    } catch {
      // Spans are best effort: a full disk must not fail a tool call.
    }
  };
  /** Records one finished call. `clientMs` is measured here; `serverMs` from Server-Timing, if any. */
  const record = ({ turn = null, server = "", tool = "", start, clientMs, serverMs = null, ok = true, error = null }) => {
    const { durationMs, source } = spanDuration(clientMs, serverMs);
    const span = { turn, server, tool, start: start ?? now() - durationMs, durationMs, source, ok, ...(error && { error }) };
    buffer.push(span);
    if (buffer.length >= maxBuffer) flush();
    else if (!timer) {
      timer = timers.setTimeout(flush, flushMs);
      timer?.unref?.();
    }
    return span;
  };
  /** Times `fn`, recording a span; `serverMs()` is read after it settles. */
  const time = async ({ turn, server, tool, serverMs = () => null }, fn) => {
    const start = now();
    const t0 = performance.now();
    let ok = false;
    try {
      const result = await fn();
      ok = !result?.isError;
      return result;
    } finally {
      record({ turn, server, tool, start, clientMs: performance.now() - t0, serverMs: serverMs(), ok });
    }
  };
  return { record, time, flush, close: flush, pending: () => buffer.length };
}
