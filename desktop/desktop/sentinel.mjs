// Sentinel: a slow, read-only pass over the workspace that writes alerts to <dir>/issues.jsonl.
//
// It never writes workspace.db: the database is opened with `readOnly` (not `immutable`, so the
// WAL the running workspace writes stays visible). Each pass first fingerprints workspace.db, its
// WAL and the JSONL logs it tails as `${ino}:${size}:${mtimeMs}`, and stops there when nothing
// changed. Finished runs are read after a high-water mark (finished_at); JSONL logs are read from
// a byte cursor { ino, offset, hwm } that starts over when the file is replaced or shrinks.
//
// Detectors, from what the workspace records:
//   retryLoop  three or more failed steps of one run with the same tool and the same (redacted) input
//   cost       a run that cost more than $5 (usage.mjs runCost)
//   queueWait  a person's message that waited more than 300 s before its run started
//   toolError  a failed step or MCP call, classed harness / external / shell
//   turnStop   a run that ended failed, interrupted or timed out (a person's Stop is not an alert)
// Alerts are deduplicated by detector and signature (per run for run alerts; tool and redacted error
// for toolError, so one recurring failure is one alert); each is one appendFileSync line.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { runCost } from "./usage.mjs";

export const DETECTORS = ["retryLoop", "cost", "queueWait", "toolError", "turnStop"];
export const LIMITS = { retries: 3, costUsd: 5, queueWaitMs: 300_000 };
const INTERVAL_MS = 5 * 60_000;
const MAX_SEEN = 5000;
const MAX_READ = 4 * 1024 * 1024;
// A first pass looks back this far, not over all history, so it never holds the event loop for long.
const FIRST_LOOKBACK_MS = 24 * 60 * 60_000;
const SHELL = /^(bash|shell|sh|exec|run_command|terminal|node_exec|powershell|write_bash|read_bash)$/i;
const EXTERNAL = /__|^(composio|browser_|web_|fetch|http|mcp)/i;
const HARNESS_TEXT = /interrupted before a result|no longer running|session .*not found|harness/i;

/** A stat fingerprint, or "" when the file is missing. */
export function fingerprint(file) {
  try {
    const s = statSync(file);
    return s.ino + ":" + s.size + ":" + s.mtimeMs;
  } catch {
    return "";
  }
}

/** Text with URLs, emails, paths, ids and numbers replaced, so two runs of one problem match. */
export function redact(text) {
  // A tool input can contain a very long token. Match only at the start of a possible URL or email, never at every suffix.
  return String(text ?? "")
    .replace(/(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/[^\s"'<>)]+/gi, "<url>")
    .replace(/(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>")
    .replace(/(?:~|\b[A-Za-z]:)?(?:[\\/][\w.@-]+){2,}[\\/]?/g, "<path>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[A-Za-z0-9_-]{12,}\b/g, (token) => /\d/.test(token) && /[A-Za-z]/.test(token) ? "<id>" : token)
    .replace(/\b[0-9a-f]{12,}\b/gi, "<id>")
    .replace(/[+-]?\d+(?:\.\d+)?/g, "<n>");
}

export const signature = (...parts) => createHash("sha256").update(parts.map(redact).join("\u0000")).digest("hex").slice(0, 16);

export function toolClass(name, output = "") {
  if (SHELL.test(name)) return "shell";
  if (HARNESS_TEXT.test(output)) return "harness";
  if (EXTERNAL.test(name)) return "external";
  return "harness";
}

/**
 * @param options.dataDir  The workspace's folder (workspace.db is read from here).
 * @param options.dir      Where issues.jsonl and the sentinel's own state go (default <dataDir>/sentinel).
 * @param options.logs     () => JSONL files to tail (default: MCP span files under <dataDir>/spans).
 */
export function createSentinel({ dataDir, dir = join(dataDir, "sentinel"), logs, now = () => Date.now(), intervalMs = INTERVAL_MS, timers = globalThis, limits = LIMITS } = {}) {
  const dbFile = join(dataDir, "workspace.db");
  const stateFile = join(dir, "state.json");
  const issuesFile = join(dir, "issues.jsonl");
  const spanDir = join(dataDir, "spans");
  const listLogs = logs ?? (() => (existsSync(spanDir) ? readdirSync(spanDir).filter((name) => /^mcp-spans-.*\.jsonl$/.test(name)).sort().slice(-3).map((name) => join(spanDir, name)) : []));
  let state;
  let timer = null;
  let first = null;
  let worker = null;
  const stats = { passes: 0, skipped: 0, alerts: 0, lastPass: null, lastError: null };

  function load() {
    try {
      const data = JSON.parse(readFileSync(stateFile, "utf8"));
      return { prints: data.prints ?? {}, runHwm: Number(data.runHwm) || 0, cursors: data.cursors ?? {}, seen: Array.isArray(data.seen) ? data.seen : [] };
    } catch {
      return { prints: {}, runHwm: now() - FIRST_LOOKBACK_MS, cursors: {}, seen: [] };
    }
  }
  function save() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = stateFile + ".tmp";
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, stateFile);
  }

  function emit(out, seen, alert) {
    const key = alert.detector + ":" + alert.sig;
    if (seen.has(key)) return;
    seen.add(key);
    state.seen.push(key);
    out.push(alert);
  }

  function scanDb(out, seen) {
    if (!existsSync(dbFile)) return;
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const runs = db.prepare("SELECT finished_at, data FROM runs WHERE finished_at IS NOT NULL AND finished_at > ? ORDER BY finished_at LIMIT 2000").iterate(state.runHwm);
      const steps = db.prepare("SELECT name, input, substr(output, 1, 400) AS output FROM run_steps WHERE run_id = ? AND status = 'Failed' ORDER BY seq");
      const asked = db.prepare("SELECT MIN(created_at) AS at FROM messages WHERE run_id = ? AND role = 'user'");
      for (const row of runs) {
        let run;
        try {
          run = JSON.parse(row.data);
        } catch {
          continue;
        }
        const at = row.finished_at;
        const base = { at, runId: run.id, chatId: run.chatId };
        const cost = runCost(run);
        if (cost !== null && cost > limits.costUsd) emit(out, seen, { ...base, detector: "cost", sig: run.id, costUsd: Math.round(cost * 100) / 100, model: run.usage?.model ?? null });
        if (["failed", "interrupted", "timed-out"].includes(run.ending)) emit(out, seen, { ...base, detector: "turnStop", sig: run.id, ending: run.ending, reason: redact(run.detail).slice(0, 200), group: signature(run.ending, run.detail ?? "") });
        const first = asked.get(run.id)?.at;
        if (Number.isFinite(first) && Number.isFinite(run.time) && run.time - first > limits.queueWaitMs) emit(out, seen, { ...base, detector: "queueWait", sig: run.id, waitS: Math.round((run.time - first) / 1000) });
        const groups = new Map();
        for (const step of steps.iterate(run.id)) {
          const sig = signature(step.name, step.input ?? "");
          const group = groups.get(sig) ?? { tool: step.name, attempts: 0 };
          group.attempts++;
          groups.set(sig, group);
          const kind = toolClass(step.name, step.output ?? "");
          emit(out, seen, { ...base, detector: "toolError", sig: signature(step.name, step.output ?? ""), kind, tool: step.name, error: redact(step.output).slice(0, 200) });
        }
        for (const [sig, group] of groups) if (group.attempts >= limits.retries) emit(out, seen, { ...base, detector: "retryLoop", sig: run.id + ":" + sig, ...group });
        state.runHwm = Math.max(state.runHwm, at);
      }
    } finally {
      db.close();
    }
  }

  function tail(file, out, seen) {
    let s;
    try {
      s = statSync(file);
    } catch {
      return;
    }
    let cursor = state.cursors[file];
    if (!cursor || cursor.ino !== s.ino || s.size < cursor.offset) cursor = { ino: s.ino, offset: 0, hwm: 0 };
    if (s.size > cursor.offset) {
      const length = Math.min(s.size - cursor.offset, MAX_READ);
      const buf = Buffer.alloc(length);
      const fd = openSync(file, "r");
      try {
        readSync(fd, buf, 0, length, cursor.offset);
      } finally {
        closeSync(fd);
      }
      const text = buf.toString("utf8");
      const end = text.lastIndexOf("\n");
      if (end >= 0) {
        for (const line of text.slice(0, end).split("\n")) {
          let entry;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          const at = Number(entry.start ?? entry.time ?? entry.at) || 0;
          if (at < cursor.hwm) continue;
          cursor.hwm = Math.max(cursor.hwm, at);
          if (entry.ok === false && entry.tool) emit(out, seen, { at, runId: entry.turn ?? null, detector: "toolError", sig: signature("mcp", entry.server ?? "", entry.tool), kind: "external", tool: String(entry.tool), server: String(entry.server ?? "") });
        }
        cursor.offset += Buffer.byteLength(text.slice(0, end + 1));
      }
    }
    state.cursors[file] = cursor;
  }

  /** One pass. Answers { skipped } when nothing changed, else { alerts }. */
  function scan() {
    if (worker) return { skipped: true, alerts: [] };
    state = load();
    const files = listLogs();
    const prints = { db: fingerprint(dbFile), wal: fingerprint(dbFile + "-wal") };
    for (const file of files) prints[file] = fingerprint(file);
    stats.lastPass = now();
    if (JSON.stringify(prints) === JSON.stringify(state.prints)) {
      stats.skipped++;
      return { skipped: true, alerts: [] };
    }
    stats.passes++;
    const out = [];
    const seen = new Set(state.seen);
    scanDb(out, seen);
    for (const file of files) tail(file, out, seen);
    for (const name of Object.keys(state.cursors)) if (!files.includes(name)) delete state.cursors[name];
    if (state.seen.length > MAX_SEEN) state.seen = state.seen.slice(-MAX_SEEN);
    if (out.length) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const alert of out) appendFileSync(issuesFile, JSON.stringify({ seen: now(), ...alert }) + "\n", { mode: 0o600 });
    }
    stats.alerts += out.length;
    state.prints = prints;
    save();
    return { skipped: false, alerts: out };
  }

  function failed(error) {
    stats.lastError = String(error?.message ?? error).slice(0, 200);
  }

  // The host must stay responsive even while the read-only pass scans a large
  // WAL or redacts tool inputs. Only send paths to the worker and counts back.
  function scheduleScan() {
    if (worker) return;
    try {
      worker = new Worker(new URL("./sentinel-worker.mjs", import.meta.url), {
        workerData: { dataDir, dir, files: logs?.(), at: now(), limits },
        execArgv: [],
      });
      worker.once("message", ({ skipped, alerts, at }) => {
        stats.lastPass = at;
        stats.lastError = null;
        if (skipped) stats.skipped++;
        else stats.passes++;
        stats.alerts += alerts;
      });
      worker.once("error", failed);
      worker.once("exit", () => { worker = null; });
      worker.unref();
    } catch (error) {
      failed(error);
    }
  }

  return {
    scan,
    start() {
      if (timer) return this;
      timer = timers.setInterval(scheduleScan, intervalMs);
      timer?.unref?.();
      first = timers.setTimeout(scheduleScan, 30_000);
      first?.unref?.();
      return this;
    },
    stop() {
      if (timer) timers.clearInterval(timer);
      if (first) timers.clearTimeout(first);
      timer = first = null;
    },
    status: () => ({ ...stats, detectors: DETECTORS, issues: issuesFile }),
    issuesFile,
  };
}
