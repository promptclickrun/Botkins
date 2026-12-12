// Names the cause of an event-loop stall in the local log (desktop/stall-watch.mjs).
//
// Telemetry (desktop/telemetry.mjs) reports a stall as a kind and a length, with no free text. This
// says, on this computer only, what was running when the loop stopped: a console.warn line naming
// the work in flight (tracked with `track`), the turns under way with their harness and kind, the
// workspace locks held, and the tracked work that ran across the stall.
//
// A heartbeat timer measures its own lateness. The work in flight is copied at every beat, so a stall
// is reported with what was running when it began, not only with what is left when it ends.
//
// Stack samples are off unless BOTKINS_STALL_STACKS=1 (or `stacks: true`): a watchdog worker sees the
// heartbeat stop and pauses the main thread through the inspector for one look at its call stack,
// added to the warn line. For a whole profile, start the program with `--cpu-prof` instead.
import { performance } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";

/** A stall this long or longer is logged. The same as telemetry's HANG_MS. */
export const STALL_LOG_MS = 2_000;
const BEAT_MS = 100;
const RECENT = 64;
const NAMES = 12;

let nextId = 1;
const running = new Map();
const finished = [];

/**
 * Marks a piece of work as in flight until the returned function is called. `label` is a short
 * fixed name ("workspace.save", "prune.vacuum", "tool:edit"); never a message, a path or a value.
 */
export function track(label) {
  const id = nextId++;
  const started = performance.now();
  running.set(id, { label: String(label).slice(0, 80), started });
  let done = false;
  return () => {
    if (done) return;
    done = true;
    running.delete(id);
    const ended = performance.now();
    finished.push({ label: String(label).slice(0, 80), started, ended });
    if (finished.length > RECENT) finished.shift();
  };
}

/** Runs `fn` as tracked work: sync or async, it is untracked when it returns or settles. */
export function tracked(label, fn) {
  const done = track(label);
  let result;
  try {
    result = fn();
  } catch (error) {
    done();
    throw error;
  }
  if (result && typeof result.then === "function") return result.finally(done);
  done();
  return result;
}

/** The work in flight now, oldest first: [{ label, ms }]. */
export function inFlight(now = performance.now()) {
  return [...running.values()].map((item) => ({ label: item.label, ms: Math.round(now - item.started) }));
}

/** Tracked work that ran during [from, to] and has ended: [{ label, ms }], longest first. */
export function overlapping(from, to) {
  return finished
    .filter((item) => item.ended >= from && item.started <= to)
    .map((item) => ({ label: item.label, ms: Math.round(item.ended - item.started) }))
    .sort((a, b) => b.ms - a.ms);
}

const list = (items) => {
  if (!items.length) return "none";
  const shown = items.slice(0, NAMES).map((item) => `${item.label} (${item.ms} ms)`);
  if (items.length > NAMES) shown.push(`+${items.length - NAMES} more`);
  return shown.join(", ");
};

/**
 * The warn line for one stall. `context` is what `describe()` returned when the stall began:
 * { turns: [{ chat, harness, kind, ms }], locks: [names] }.
 */
export function stallLine({ ms, before = [], during = [], context = {}, stack = null, resources = null }) {
  const turns = (context.turns ?? []).map((turn) => ({ label: `${turn.kind ?? "chat"} ${turn.chat ?? "?"} on ${turn.harness ?? "?"}`, ms: turn.ms ?? 0 }));
  const parts = [
    `[stall] event loop blocked ${Math.round(ms)} ms`,
    `in flight: ${list(before)}`,
    `ran across it: ${list(during)}`,
    `turns: ${list(turns)}`,
    `locks: ${(context.locks ?? []).length ? context.locks.join(", ") : "none"}`,
  ];
  if (resources) {
    const { mainCpuMs, rssMB, heapMB, externalMB } = resources;
    if (mainCpuMs != null) parts.push(`main CPU since last beat: ${mainCpuMs} ms`);
    parts.push(`RSS: ${rssMB} MB, heap used: ${heapMB} MB, external: ${externalMB} MB`);
  }
  if (stack?.length) parts.push(`stack: ${stack.join(" < ")}`);
  return parts.join("; ");
}

// Thread time separates work on this loop from a descheduled VM or a wait for I/O.
// Read memory only after a stall. memoryUsage.rss() avoids walking the process's pages.
function mainCpu() {
  try {
    const usage = process.threadCpuUsage?.();
    return usage ? usage.user + usage.system : null;
  } catch {
    return null;
  }
}

function stallResources(previous, current) {
  const heap = getHeapStatistics();
  return {
    mainCpuMs: current == null || previous == null ? null : Math.round((current - previous) / 1000),
    rssMB: Math.round(process.memoryUsage.rss() / 1e6),
    heapMB: Math.round(heap.used_heap_size / 1e6),
    externalMB: Math.round(heap.external_memory / 1e6),
  };
}

// The watchdog worker's source: plain CommonJS, evaluated, so it needs no file of its own in a package.
const WATCHDOG = `
const { workerData, parentPort } = require("node:worker_threads");
const { Session } = require("node:inspector");
const { beat, thresholdMs } = workerData;
let last = Atomics.load(beat, 0), at = Date.now(), sampled = false, busy = false;
setInterval(() => {
  const value = Atomics.load(beat, 0);
  if (value !== last) { last = value; at = Date.now(); sampled = false; return; }
  if (sampled || busy || Date.now() - at < thresholdMs) return;
  sampled = true; busy = true;
  const session = new Session();
  const finish = (frames) => {
    parentPort.postMessage(frames);
    session.post("Debugger.resume", () => session.post("Debugger.disable", () => { session.disconnect(); busy = false; }));
  };
  try {
    session.connectToMainThread();
    session.once("Debugger.paused", ({ params }) => finish(params.callFrames.slice(0, 8).map((f) => (f.functionName || "(anonymous)") + " " + String(f.url).split(/[\\\\/]/).pop() + ":" + (f.location.lineNumber + 1))));
    session.post("Debugger.enable", () => session.post("Debugger.pause"));
  } catch { busy = false; }
}, 50);
`;

/**
 * Starts watching. `describe()` gives { turns, locks } (see `stallLine`); `log` gets each line.
 * Returns a function that stops it.
 */
export function startStallWatch({
  thresholdMs = STALL_LOG_MS,
  describe = () => ({}),
  log = (line) => console.warn(line),
  stacks = /^(1|true|yes)$/i.test(String(process.env.BOTKINS_STALL_STACKS ?? "")),
  now = () => performance.now(),
  timers = globalThis,
  beatMs = BEAT_MS,
} = {}) {
  let last = now();
  let lastCpu = mainCpu();
  let before = inFlight(last);
  let context = safe(describe);
  let stack = null;
  let worker = null;
  let beat = null;
  if (stacks) {
    try {
      beat = new Int32Array(new SharedArrayBuffer(4));
      // Loaded only when asked for: the inspector is never touched otherwise.
      import("node:worker_threads").then(({ Worker }) => {
        if (!beat) return;
        worker = new Worker(WATCHDOG, { eval: true, workerData: { beat, thresholdMs }, stdout: true, stderr: true });
        worker.unref();
        worker.on("message", (frames) => (stack = Array.isArray(frames) ? frames.map(String) : null));
        worker.on("error", () => (worker = null));
      }).catch(() => {});
    } catch {
      beat = null;
    }
  }
  const timer = timers.setInterval(() => {
    const at = now();
    const late = at - last - beatMs;
    const cpu = lastCpu == null ? null : mainCpu();
    if (late >= thresholdMs) {
      const entry = { ms: late, before, during: overlapping(last, at), context, resources: stallResources(lastCpu, cpu) };
      const emit = () => {
        const line = stallLine({ ...entry, stack });
        stack = null;
        try { log(line); } catch {}
      };
      // The watchdog's sample is queued behind this timer: give it a moment to arrive.
      if (worker) timers.setTimeout(emit, 50)?.unref?.();
      else emit();
    }
    last = at;
    lastCpu = cpu;
    before = inFlight(at);
    context = safe(describe);
    if (beat) Atomics.add(beat, 0, 1);
  }, beatMs);
  timer?.unref?.();
  return () => {
    timers.clearInterval(timer);
    beat = null;
    void worker?.terminate();
    worker = null;
  };
}

function safe(describe) {
  try {
    return describe() ?? {};
  } catch {
    return {};
  }
}

/** The turns under way in a workspace and its locks held, for `startStallWatch({ describe })`. */
export function describeWorkspace(ws, at = Date.now()) {
  if (!ws) return {};
  const turns = [];
  if (ws.active instanceof Map) {
    for (const [chatId, task] of ws.active) {
      const run = task?.run ?? {};
      const chat = ws.state?.chats?.find?.((item) => item.id === chatId);
      turns.push({
        chat: String(chatId).slice(0, 8),
        harness: task?.route?.via ?? task?.route?.runner ?? run.model?.harness ?? chat?.sessionProvider ?? "default",
        kind: turnKind(run, chat),
        ms: Number.isFinite(run.time) ? Math.max(0, at - run.time) : 0,
      });
    }
  }
  const locks = ws.locks instanceof Map ? [...ws.locks.keys()].map((key) => (key === "__workspace__" ? "workspace" : "chat " + String(key).slice(0, 8))) : [];
  return { turns, locks };
}

function turnKind(run, chat) {
  if (run.taskId != null || chat?.taskId) return "task";
  if (run.scheduleId != null) return "routine";
  if (run.panelId != null) return "panel";
  if (run.workflowRunId != null || chat?.workflowId) return "workflow";
  if (run.reaction) return "reaction";
  if (run.proactive) return "proactive";
  if (chat?.helper) return "helper";
  return "chat";
}
