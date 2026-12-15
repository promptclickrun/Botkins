// Workspace run pruning, storage statistics, and auto-prune settings (desktop/workspace-prune.mjs).
//
// Keeps workspace.json fast to save by trimming large per-step payloads (or deleting old runs)
// outside a retention window while preserving protected/active runs and writing a gzip archive
// before any mutation.
//
// A prune never holds the event loop for long: the scan yields every SLICE_MS, the archive is
// streamed through gzip run by run, and only the final mutation (one SQL transaction and one save)
// is synchronous. A full VACUUM rewrites the whole database on the main connection and blocks every
// write for its length (a worker's own connection would still hold SQLite's single write lock), so
// it runs only when a person asks for a prune and the free space is worth it. That VACUUM also turns
// on incremental auto-vacuum, after which any prune hands space back in small slices.
import { createWriteStream, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { once } from "node:events";
import { track, tracked } from "./stall-watch.mjs";

export const PRUNE_MODES = ["trim", "delete"];
export const DEFAULT_KEEP_DAYS = 30;
export const DEFAULT_KEEP_RUNS = 200;
export const MIN_KEEP_DAYS = 1;
export const MAX_KEEP_DAYS = 3650;
export const MIN_KEEP_RUNS = 0;
export const MAX_KEEP_RUNS = 100_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Longest stretch of prune work between two yields to the event loop. */
export const SLICE_MS = 25;
/** A person's prune runs a full VACUUM only when at least this much of the database is free... */
export const VACUUM_MIN_FREE_BYTES = 64 * 1024 * 1024;
/** ...and at least this share of it. */
export const VACUUM_MIN_FREE_RATIO = 0.1;
/** Pages handed back per incremental-vacuum slice (4 KiB pages: 8 MiB). */
export const INCREMENTAL_VACUUM_PAGES = 2048;
/** Runs trimmed or deleted per SQL transaction. */
export const PRUNE_SQL_BATCH = 25;
/** The automatic prune waits this long after the program is ready, and then for no turn to be running. */
export const AUTO_PRUNE_DELAY_MS = 3 * 60 * 1000;
export const AUTO_PRUNE_POLL_MS = 30 * 1000;
/** After this long waiting for a quiet moment, the automatic prune runs anyway (it only yields now). */
export const AUTO_PRUNE_MAX_WAIT_MS = 30 * 60 * 1000;

const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

/** True when no turn runs and no message waits: a quiet moment for maintenance. */
export function workspaceIdle(ws) {
  if (ws.active instanceof Map && ws.active.size > 0) return false;
  if (ws.queues instanceof Map) {
    for (const list of ws.queues.values()) if (Array.isArray(list) && list.length) return false;
  }
  if (ws.hostDispatch?.live instanceof Map && ws.hostDispatch.live.size > 0) return false;
  return true;
}

/**
 * Resolves true at the first check that finds `ws` idle, or once `maxWaitMs` has passed; false when
 * the workspace is closing. Checks every `pollMs` on unref'd timers.
 */
export function whenIdle(ws, { pollMs = AUTO_PRUNE_POLL_MS, maxWaitMs = AUTO_PRUNE_MAX_WAIT_MS, now = () => Date.now(), timers = globalThis } = {}) {
  const started = now();
  return new Promise((resolve) => {
    const check = () => {
      if (ws.closing) return resolve(false);
      if (workspaceIdle(ws) || now() - started >= maxWaitMs) return resolve(true);
      const timer = timers.setTimeout(check, pollMs);
      timer?.unref?.();
    };
    check();
  });
}

/** Bytes of the workspace store on disk (plus WAL for SQLite), or null when there is no file. */
function storeBytes(ws) {
  if (!ws.file) return null;
  try {
    let bytes = statSync(ws.file).size;
    if (ws.sqlite) {
      try { bytes += statSync(ws.file + "-wal").size; } catch {}
    }
    return bytes;
  } catch {
    return null;
  }
}

/** The default `settings.workspacePrune` preference: auto-prune is off by default. */
export const defaultWorkspacePrune = Object.freeze({
  auto: false,
  keepDays: DEFAULT_KEEP_DAYS,
  mode: "trim",
});

/**
 * Validates and completes a `workspacePrune` preference object (merging a partial patch with `current`).
 */
export function workspacePruneField(value, current = defaultWorkspacePrune) {
  const base = {
    auto: typeof current?.auto === "boolean" ? current.auto : defaultWorkspacePrune.auto,
    keepDays: Number.isInteger(current?.keepDays) && current.keepDays >= MIN_KEEP_DAYS && current.keepDays <= MAX_KEEP_DAYS
      ? current.keepDays
      : defaultWorkspacePrune.keepDays,
    mode: PRUNE_MODES.includes(current?.mode) ? current.mode : defaultWorkspacePrune.mode,
  };
  if (value === undefined || value === null) return base;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid workspace prune setting");
  const allowed = new Set(["auto", "keepDays", "mode"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error("Unknown workspace prune setting: " + key);
  }
  const next = { ...base };
  if (value.auto !== undefined) {
    if (typeof value.auto !== "boolean") throw new Error("Choose on or off for automatic workspace pruning.");
    next.auto = value.auto;
  }
  if (value.keepDays !== undefined) {
    if (!Number.isInteger(value.keepDays) || value.keepDays < MIN_KEEP_DAYS || value.keepDays > MAX_KEEP_DAYS) {
      throw new Error(`Keep days must be a whole number from ${MIN_KEEP_DAYS} to ${MAX_KEEP_DAYS}.`);
    }
    next.keepDays = value.keepDays;
  }
  if (value.mode !== undefined) {
    if (!PRUNE_MODES.includes(value.mode)) throw new Error("Choose trim or delete for workspace prune mode.");
    next.mode = value.mode;
  }
  return next;
}

/** Validates arguments to `pruneWorkspace({ keepDays, keepRuns, mode, dryRun })`. */
export function parsePruneOptions(options = {}, defaults = defaultWorkspacePrune) {
  if (options !== undefined && (typeof options !== "object" || options === null || Array.isArray(options))) {
    throw new Error("Invalid prune options.");
  }
  const keepDays = options.keepDays === undefined ? (defaults.keepDays ?? DEFAULT_KEEP_DAYS) : options.keepDays;
  if (!Number.isInteger(keepDays) || keepDays < MIN_KEEP_DAYS || keepDays > MAX_KEEP_DAYS) {
    throw new Error(`keepDays must be a whole number from ${MIN_KEEP_DAYS} to ${MAX_KEEP_DAYS}.`);
  }
  const keepRuns = options.keepRuns === undefined ? DEFAULT_KEEP_RUNS : options.keepRuns;
  if (!Number.isInteger(keepRuns) || keepRuns < MIN_KEEP_RUNS || keepRuns > MAX_KEEP_RUNS) {
    throw new Error(`keepRuns must be a whole number from ${MIN_KEEP_RUNS} to ${MAX_KEEP_RUNS}.`);
  }
  const mode = options.mode === undefined ? (defaults.mode ?? "trim") : options.mode;
  if (!PRUNE_MODES.includes(mode)) {
    throw new Error("mode must be 'trim' or 'delete'.");
  }
  const dryRun = options.dryRun === undefined ? false : options.dryRun;
  if (typeof dryRun !== "boolean") {
    throw new Error("dryRun must be true or false.");
  }
  return { keepDays, keepRuns, mode, dryRun };
}

/**
 * Strips heavy per-step payloads (`input`, `output`, `progress`, etc.) from a single step while
 * preserving its identity, name, source, label, status, timestamps, agent/bot links and flags
 * so chat timelines continue to render cleanly.
 */
export function trimStep(step) {
  if (!step || typeof step !== "object") return step;
  const kept = {};
  for (const key of ["id", "name", "source", "label", "status", "started", "finished", "agentId", "botId", "background"]) {
    if (step[key] !== undefined) kept[key] = step[key];
  }
  return kept;
}

/** Returns true if a step carries any payload that `trimStep` would remove. */
function stepHasHeavyPayload(step) {
  if (!step || typeof step !== "object") return false;
  for (const key of Object.keys(step)) {
    if (key === "id" || key === "name" || key === "source" || key === "label" || key === "status" || key === "started" || key === "finished" || key === "agentId" || key === "botId" || key === "background") continue;
    if (step[key] !== undefined) return true;
  }
  return false;
}

/**
 * Produces a trimmed copy of a run record and an object describing what was removed, or null if
 * the run has nothing left to trim.
 * Keeps id, chatId, status, times, todos, usage, summary, step names/kinds, etc.; drops
 * `steps[].input`, `steps[].output`, `steps[].progress`, `teamwork[].steps[].*` payloads,
 * `teamwork[].reply`, `agents[].prompt`/`result`, `reasoning`, `recovery`, and other large
 * per-step payloads.
 */
export function trimRun(run) {
  if (!run || typeof run !== "object") return null;
  let changed = false;
  const removed = { id: run.id, chatId: run.chatId, time: run.time };
  const next = { ...run };

  if (Array.isArray(run.steps) && run.steps.some(stepHasHeavyPayload)) {
    const removedSteps = [];
    next.steps = run.steps.map((step) => {
      if (!stepHasHeavyPayload(step)) return step;
      changed = true;
      const trimmed = trimStep(step);
      const dropped = { id: step.id, name: step.name };
      for (const [k, v] of Object.entries(step)) {
        if (!Object.hasOwn(trimmed, k) && v !== undefined) dropped[k] = v;
      }
      removedSteps.push(dropped);
      return trimmed;
    });
    if (removedSteps.length) removed.steps = removedSteps;
  }

  if (Array.isArray(run.teamwork) && run.teamwork.length) {
    let twChanged = false;
    const removedTeamwork = [];
    const nextTeamwork = run.teamwork.map((ask) => {
      if (!ask || typeof ask !== "object") return ask;
      let askChanged = false;
      const nextAsk = { ...ask };
      const droppedAsk = { id: ask.id };
      if (Array.isArray(ask.steps) && ask.steps.some(stepHasHeavyPayload)) {
        const droppedSteps = [];
        nextAsk.steps = ask.steps.map((step) => {
          if (!stepHasHeavyPayload(step)) return step;
          askChanged = true;
          const trimmed = trimStep(step);
          const dropped = { id: step.id, name: step.name };
          for (const [k, v] of Object.entries(step)) {
            if (!Object.hasOwn(trimmed, k) && v !== undefined) dropped[k] = v;
          }
          droppedSteps.push(dropped);
          return trimmed;
        });
        if (droppedSteps.length) droppedAsk.steps = droppedSteps;
      }
      if (ask.reply !== undefined) {
        askChanged = true;
        droppedAsk.reply = ask.reply;
        delete nextAsk.reply;
      }
      if (askChanged) {
        twChanged = true;
        removedTeamwork.push(droppedAsk);
        return nextAsk;
      }
      return ask;
    });
    if (twChanged) {
      changed = true;
      next.teamwork = nextTeamwork;
      removed.teamwork = removedTeamwork;
    }
  }

  if (Array.isArray(run.agents) && run.agents.some((a) => a && (a.prompt !== undefined || a.result !== undefined))) {
    const removedAgents = [];
    next.agents = run.agents.map((agent) => {
      if (!agent || (agent.prompt === undefined && agent.result === undefined)) return agent;
      changed = true;
      const nextAgent = { ...agent };
      const dropped = { id: agent.id };
      if (agent.prompt !== undefined) {
        dropped.prompt = agent.prompt;
        delete nextAgent.prompt;
      }
      if (agent.result !== undefined) {
        dropped.result = agent.result;
        delete nextAgent.result;
      }
      removedAgents.push(dropped);
      return nextAgent;
    });
    if (removedAgents.length) removed.agents = removedAgents;
  }

  if (Array.isArray(run.reasoning) && run.reasoning.length) {
    changed = true;
    removed.reasoning = run.reasoning;
    delete next.reasoning;
  }

  if (run.recovery !== undefined) {
    changed = true;
    removed.recovery = run.recovery;
    delete next.recovery;
  }

  if (!changed) return null;
  return { trimmed: next, removed };
}

/** Timestamp for a run record: `finished` when present, otherwise `time` (or 0). */
function runTimestamp(run) {
  if (typeof run?.finished === "number" && Number.isFinite(run.finished)) return run.finished;
  if (typeof run?.time === "number" && Number.isFinite(run.time)) return run.time;
  return 0;
}

/**
 * Collects the set of run IDs and chat IDs that must never be pruned:
 * - runs with status "Working" or "Queued" (or belonging to an active/queued chat)
 * - the newest run of every chat
 * - runs referenced by any pending approval / interaction / detached question
 * - runs referenced by any active/non-done task or workflow run
 * - runs referenced by a panel's `lastCheck.runId`
 */
export function protectedRunIds(ws) {
  const state = ws.state ?? {};
  const runs = Array.isArray(state.runs) ? state.runs : [];
  const protectedIds = new Set(ws.inbox?.waitingTurns());
  const activeChatIds = new Set();
  for (const chat of state.chats ?? []) for (const child of chat.childWork ?? []) protectedIds.add(child.runId);

  if (ws.active instanceof Map) {
    for (const [chatId, task] of ws.active) {
      activeChatIds.add(chatId);
      if (task?.run?.id) protectedIds.add(task.run.id);
    }
  }
  if (ws.queues instanceof Map) {
    for (const [chatId, list] of ws.queues) {
      if (Array.isArray(list) && list.length > 0) activeChatIds.add(chatId);
    }
  }
  if (ws.hostDispatch?.live instanceof Map) {
    for (const [row, task] of ws.hostDispatch.live) {
      if (row?.chatId) activeChatIds.add(row.chatId);
      if (task?.run?.id) protectedIds.add(task.run.id);
    }
  }

  // Pending approvals / interactions / detached questions.
  const requests = typeof ws.interactions?.snapshot === "function" ? ws.interactions.snapshot() : [];
  for (const view of requests) {
    if (view?.chatId) activeChatIds.add(view.chatId);
    if (view?.runId) protectedIds.add(view.runId);
  }
  if (ws.interactions?.entries instanceof Map) {
    for (const entry of ws.interactions.entries.values()) {
      if (entry?.chat?.id) activeChatIds.add(entry.chat.id);
      if (entry?.task?.run?.id) protectedIds.add(entry.task.run.id);
      if (entry?.view?.runId) protectedIds.add(entry.view.runId);
    }
  }

  // Tasks referencing a runId or an active/in-progress task's chatId.
  for (const task of state.tasks ?? []) {
    if (!task) continue;
    if (task.runId) protectedIds.add(task.runId);
    if (task.chatId && task.status !== "done" && task.status !== "archived") {
      activeChatIds.add(task.chatId);
    }
  }

  // Workflow runs: protect any run referenced by a workflow run or step, and active workflow chats.
  const wfRuns = Array.isArray(state.workflowRuns) ? state.workflowRuns : (typeof ws.workflows?.listRuns === "function" ? ws.workflows.listRuns(null, 500) : []);
  for (const wfRun of wfRuns) {
    if (!wfRun) continue;
    const wfActive = wfRun.status === "running" || wfRun.status === "waiting_approval";
    if (wfRun.runId) protectedIds.add(wfRun.runId);
    for (const step of Object.values(wfRun.steps ?? {})) {
      if (!step) continue;
      if (step.runId) protectedIds.add(step.runId);
      if (step.outputs?.runId) protectedIds.add(String(step.outputs.runId));
      if (step.chatId && wfActive) activeChatIds.add(step.chatId);
    }
  }

  // Panels' latest check run.
  for (const panel of state.panels ?? []) {
    if (panel?.lastCheck?.runId) protectedIds.add(panel.lastCheck.runId);
  }

  // Newest run of each chat, plus any Working/Queued run or run in an active chat.
  const newestByChat = new Map();
  for (const run of runs) {
    if (!run?.id) continue;
    if (run.status === "Working" || run.status === "Queued" || activeChatIds.has(run.chatId) || run.cards?.some(card => card.widget?.revision > 0)) {
      protectedIds.add(run.id);
    }
    if (run.chatId) {
      const ts = runTimestamp(run);
      const prev = newestByChat.get(run.chatId);
      if (!prev || ts > prev.ts) newestByChat.set(run.chatId, { id: run.id, ts });
    }
  }
  for (const { id } of newestByChat.values()) protectedIds.add(id);

  return { protectedIds, activeChatIds };
}

/**
 * Computes workspace storage statistics without mutating state.
 * Works with both SQLite (`workspace.db` + WAL) and legacy JSON (`workspace.json`) stores.
 */
export function computeWorkspaceStats(ws) {
  const runs = Array.isArray(ws.state?.runs) ? ws.state.runs : [];
  const chats = Array.isArray(ws.state?.chats) ? ws.state.chats : [];
  let bytes = 0;
  if (ws.file) {
    try {
      bytes = statSync(ws.file).size;
      if (ws.sqlite) {
        try { bytes += statSync(ws.file + "-wal").size; } catch {}
      }
    } catch {
      bytes = Buffer.byteLength(JSON.stringify(ws.state ?? {}));
    }
  } else {
    bytes = Buffer.byteLength(JSON.stringify(ws.state ?? {}));
  }
  let runsBytes = 0;
  if (ws.sqlite && !ws.sqlite.closed) {
    try {
      const row = ws.sqlite.db
        .prepare("SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS r FROM runs")
        .get();
      const srow = ws.sqlite.db
        .prepare("SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB)) + COALESCE(LENGTH(CAST(input AS BLOB)), 0) + COALESCE(LENGTH(CAST(output AS BLOB)), 0)), 0) AS s FROM run_steps")
        .get();
      runsBytes = Number(row?.r ?? 0) + Number(srow?.s ?? 0);
    } catch {
      runsBytes = Buffer.byteLength(JSON.stringify(runs));
    }
  } else {
    runsBytes = Buffer.byteLength(JSON.stringify(runs));
  }
  let oldestRunAt = null;
  let newestRunAt = null;
  let trimmedRuns = 0;
  for (const run of runs) {
    const ts = runTimestamp(run);
    if (ts > 0) {
      if (oldestRunAt === null || ts < oldestRunAt) oldestRunAt = ts;
      if (newestRunAt === null || ts > newestRunAt) newestRunAt = ts;
    }
    if (Array.isArray(run?.steps) && run.steps.length > 0 && !run.steps.some((step) => step?.more === true || stepHasHeavyPayload(step))) {
      trimmedRuns++;
    }
  }
  return {
    bytes,
    runsBytes,
    runCount: runs.length,
    chatCount: chats.length,
    trimmedRuns,
    oldestRunAt,
    newestRunAt,
    archiveDir: ws.dir ? join(ws.dir, "archive") : null,
  };
}

/** Formats a UTC timestamp suitable for an archive filename: YYYYMMDD-HHMMSS-mmm. */
function archiveStamp(now) {
  const d = new Date(now);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return (
    d.getUTCFullYear() +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    "-" +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    "-" +
    pad(d.getUTCMilliseconds(), 3)
  );
}

/**
 * Runs a prune (or dry-run) against `ws`.
 *
 * Cutoff rule: a run is eligible if it is NOT protected, AND it is older than `keepDays` days,
 * AND it is NOT among the newest `keepRuns` runs overall.
 *
 * When `dryRun` is false and at least one run is affected:
 * 1. Writes a gzip archive at `<dataDir>/archive/workspace-runs-<ts>.json.gz` BEFORE mutating state.
 * 2. Applies the mutation to `ws.state.runs` and performs a single `ws.save()`.
 * 3. Hands freed space back to the disk (see `compactStore`).
 *
 * The scan and the archive yield to the event loop every SLICE_MS, so turns, the link and the
 * phone keep moving while it runs. `compact`: "auto" (a person asked: a full VACUUM when worth it),
 * "light" (the automatic prune: incremental only, never a full VACUUM).
 */
export async function runWorkspacePrune(ws, rawOptions = {}, { now = Date.now(), compact = "auto", idleOnly = false } = {}) {
  const { keepDays, keepRuns, mode, dryRun } = parsePruneOptions(rawOptions, ws.state?.settings?.workspacePrune);
  const done = track(dryRun ? "prune.preview" : "prune");
  try {
    return await prune(ws, { keepDays, keepRuns, mode, dryRun, now, compact, idleOnly });
  } finally {
    done();
  }
}

async function prune(ws, { keepDays, keepRuns, mode, dryRun, now, compact, idleOnly }) {
  // A new turn unshifts into the live array. Archive indexes must refer to a
  // stable snapshot across every yield, including planning and gzip writes.
  const runs = Array.isArray(ws.state?.runs) ? ws.state.runs.slice() : [];
  const cutoff = now - keepDays * DAY_MS;

  const { protectedIds } = protectedRunIds(ws);

  // Determine the newest `keepRuns` runs by timestamp (ties broken by array order, newest first).
  const ranked = runs
    .map((run, index) => ({ id: run?.id, ts: runTimestamp(run), index }))
    .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.index - b.index));
  const newestKeptIds = new Set(ranked.slice(0, keepRuns).map((entry) => entry.id));

  // Hydrate a run's lazy SQLite steps when needed so dry-run sizing and archives see the full payloads.
  const hydrateForPrune = (original) => {
    if (!ws.sqlite || ws.sqlite.closed) return original;
    const run = ws.sqlite.runForArchive?.(original) ?? original;
    if (!Array.isArray(run?.steps)) return run;
    if (!run.steps.some((step) => step?.more === true)) return run;
    const steps = run.steps.map((step) => {
      if (!step?.more) return step;
      const payload = ws.sqlite.readStepPayload(run.id, step.id);
      const copy = { ...step };
      delete copy.more;
      if (payload?.input !== undefined && copy.input === undefined) copy.input = payload.input;
      if (payload?.output !== undefined && copy.output === undefined) copy.output = payload.output;
      return copy;
    });
    return { ...run, steps };
  };

  // The store's size on disk. Only when there is no file is the state measured as JSON.
  let beforeBytes = storeBytes(ws);
  if (beforeBytes === null) beforeBytes = Buffer.byteLength(JSON.stringify(ws.state ?? {}));

  // Decide which runs change, a slice at a time. Nothing is hydrated or serialized here: that is
  // done per run while the archive streams out, so the whole set is never held in memory at once.
  const plan = [];
  let sliceStart = performance.now();
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    const id = run?.id;
    if (Boolean(id) && !protectedIds.has(id) && !newestKeptIds.has(id) && runTimestamp(run) < cutoff) plan.push(i);
    if (performance.now() - sliceStart > SLICE_MS) {
      await yieldLoop();
      sliceStart = performance.now();
    }
  }

  const replaced = new Map();
  const originals = new Map();
  const reclaimed = new Map();
  const deleted = new Set();
  let trimmedCount = 0;
  let deletedCount = 0;
  let removedBytes = 0;

  // One eligible run: what it becomes, and what goes in the archive (null: nothing to trim).
  const step = (index) => {
    const run = runs[index];
    const fullRun = hydrateForPrune(run);
    if (mode === "delete") {
      const bytes = Buffer.byteLength(JSON.stringify(fullRun));
      if (!dryRun) {
        deleted.add(run.id);
        originals.set(run.id, run);
        reclaimed.set(run.id, bytes);
      }
      removedBytes += bytes;
      deletedCount++;
      return fullRun;
    }
    const result = trimRun(fullRun);
    if (!result) return null;
    const bytes = Math.max(0, Buffer.byteLength(JSON.stringify(fullRun)) - Buffer.byteLength(JSON.stringify(result.trimmed)));
    if (!dryRun) {
      replaced.set(run.id, result.trimmed);
      originals.set(run.id, run);
      reclaimed.set(run.id, bytes);
    }
    removedBytes += bytes;
    trimmedCount++;
    return result.removed;
  };

  const stamp = archiveStamp(now);
  const archiveDir = ws.dir ? join(ws.dir, "archive") : null;

  if (dryRun || !plan.length) {
    sliceStart = performance.now();
    for (const index of plan) {
      step(index);
      if (performance.now() - sliceStart > SLICE_MS) {
        await yieldLoop();
        sliceStart = performance.now();
      }
    }
    const affected = trimmedCount + deletedCount;
    const afterBytes = Math.max(0, beforeBytes - removedBytes);
    return {
      mode,
      keepDays,
      keepRuns,
      dryRun,
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
      trimmedCount,
      deletedCount,
      affectedCount: affected,
      archivePath: dryRun && affected > 0 && archiveDir ? join(archiveDir, `workspace-runs-${stamp}.json.gz`) : null,
    };
  }

  // Write the gzip archive BEFORE mutating state, streamed: each run is serialized on its own and
  // the loop yields between slices. Nothing in the workspace has changed until it is on disk.
  let archivePath = null;
  let count = 0;
  if (archiveDir) {
    mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    archivePath = freeArchivePath(archiveDir, stamp);
    const header = JSON.stringify({ version: 1, createdAt: now, mode, keepDays, keepRuns, cutoff });
    try {
      count = await writeArchive(archivePath, header.slice(0, -1), plan, step);
    } catch (error) {
      try { rmSync(archivePath, { force: true }); } catch {}
      throw error;
    }
    if (!count) {
      // Every eligible run was already trimmed: no empty archive is left behind.
      try { rmSync(archivePath, { force: true }); } catch {}
      archivePath = null;
    }
  } else {
    for (const index of plan) if (step(index)) count++;
  }

  const affected = trimmedCount + deletedCount;
  if (!affected) {
    return { mode, keepDays, keepRuns, dryRun: false, beforeBytes, afterBytes: beforeBytes, savedBytes: 0, trimmedCount, deletedCount, affectedCount: 0, archivePath: null };
  }

  // Apply in one mutation and one save. Runs that started or changed while the archive streamed
  // are kept as they are now: only the runs planned above are replaced or removed, by id.
  if (idleOnly && !workspaceIdle(ws)) {
    // No mutation yet: give the new turn priority and discard this unused archive.
    if (archivePath) rmSync(archivePath, { force: true });
    return null;
  }
  const live = Array.isArray(ws.state?.runs) ? ws.state.runs : [];
  const stillProtected = protectedRunIds(ws).protectedIds;
  const appliedTrim = [];
  const appliedDelete = [];
  const result = [];
  for (const run of live) {
    const id = run?.id;
    if (!id || originals.get(id) !== run || stillProtected.has(id) || runTimestamp(run) >= cutoff) {
      result.push(run);
      continue;
    }
    if (deleted.has(id)) {
      appliedDelete.push(id);
      continue;
    }
    if (replaced.has(id)) {
      appliedTrim.push(id);
      result.push(replaced.get(id));
      continue;
    }
    result.push(run);
  }
  ws.state.runs = result;
  // The store first, in short transactions with yields between (the archive already holds every
  // payload), then one save of the new run list. A save that lands between two batches finds those
  // runs trimmed or gone in memory and writes them that way.
  if (ws.sqlite && !ws.sqlite.closed) {
    const batches = [];
    for (let i = 0; i < appliedTrim.length; i += PRUNE_SQL_BATCH) batches.push({ trimRunIds: appliedTrim.slice(i, i + PRUNE_SQL_BATCH), runs: replaced });
    for (let i = 0; i < appliedDelete.length; i += PRUNE_SQL_BATCH) batches.push({ deleteRunIds: appliedDelete.slice(i, i + PRUNE_SQL_BATCH) });
    for (const batch of batches) {
      if (ws.sqlite.closed) break;
      tracked("prune.sql", () => ws.sqlite.pruneRunsSql(batch));
      await yieldLoop();
    }
    if (mode === "delete") {
      const batchSize = 500;
      while (!ws.sqlite.closed) {
        const removed = tracked("prune.cacheWindows", () => ws.cacheWindows?.pruneBefore?.(cutoff, batchSize));
        if (removed !== batchSize) break;
        await yieldLoop();
      }
    }
  }
  tracked("prune.save", () => ws.save());

  const vacuum = await compactStore(ws, compact);
  // When the file was not compacted, the freed pages stay in it for new writes to reuse: report
  // the space freed inside the store (as the dry run does), not the unchanged file size.
  const appliedBytes = [...appliedTrim, ...appliedDelete].reduce((sum, id) => sum + reclaimed.get(id), 0);
  const estimate = Math.max(0, beforeBytes - appliedBytes);
  // A WAL checkpoint can temporarily count pages in both files. Only use the
  // physical size when it actually shrank; otherwise report reusable space.
  const onDisk = vacuum?.freedBytes > 0 ? storeBytes(ws) : null;
  const afterBytes = onDisk != null && onDisk < beforeBytes ? onDisk : estimate;
  return {
    mode,
    keepDays,
    keepRuns,
    dryRun: false,
    beforeBytes,
    afterBytes,
    savedBytes: Math.max(0, beforeBytes - afterBytes),
    trimmedCount: appliedTrim.length,
    deletedCount: appliedDelete.length,
    affectedCount: appliedTrim.length + appliedDelete.length,
    archivePath,
    ...(vacuum && { vacuum }),
  };
}

/**
 * Streams `{...header, "runs": [...], "count": n}` through gzip into `path` (mode 0600). `entry(index)`
 * gives each archived run or null. Yields every SLICE_MS and waits on the stream when it is full.
 */
async function writeArchive(path, headerOpen, plan, entry) {
  const gzip = createGzip();
  // "wx": an archive already there is never overwritten (freeArchivePath picked an unused name).
  const out = createWriteStream(path, { mode: 0o600, flags: "wx" });
  const done = pipeline(gzip, out);
  let count = 0;
  const write = async (text) => {
    if (!gzip.write(text)) await once(gzip, "drain");
  };
  try {
    await write(headerOpen + ',"runs":[');
    let sliceStart = performance.now();
    for (const index of plan) {
      const value = entry(index);
      if (value) await write((count++ ? "," : "") + JSON.stringify(value));
      if (performance.now() - sliceStart > SLICE_MS) {
        await yieldLoop();
        sliceStart = performance.now();
      }
    }
    await write(`],"count":${count}}`);
    gzip.end();
    await done;
  } catch (error) {
    gzip.destroy(error);
    await done.catch(() => {});
    throw error;
  }
  return count;
}

/** `workspace-runs-<stamp>.json.gz`, or with `-2`, `-3`... when two prunes share a millisecond. */
function freeArchivePath(dir, stamp) {
  for (let n = 1; ; n++) {
    const path = join(dir, `workspace-runs-${stamp}${n > 1 ? "-" + n : ""}.json.gz`);
    if (!existsSync(path)) return path;
  }
}

/**
 * Hands the space a prune freed back to the disk without holding the event loop:
 * - With incremental auto-vacuum on, a few thousand pages at a time, yielding between slices.
 * - Otherwise, a full VACUUM only when `mode` is "auto" (a person asked) and at least
 *   VACUUM_MIN_FREE_BYTES and VACUUM_MIN_FREE_RATIO of the file is free. That one VACUUM also turns
 *   on incremental auto-vacuum, so later prunes never need another.
 * - "light" (the automatic prune) never runs a full VACUUM: the freed pages are reused by new writes.
 * Returns { kind: "incremental"|"full"|"skipped", freedBytes } or null without SQLite.
 */
export async function compactStore(ws, mode = "auto") {
  const sqlite = ws.sqlite;
  if (!sqlite || sqlite.closed) return null;
  const db = sqlite.db;
  const pragma = (name) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0] ?? 0);
  try {
    const pageSize = pragma("page_size") || 4096;
    const free = pragma("freelist_count");
    const freeBytes = free * pageSize;
    const totalBytes = pragma("page_count") * pageSize;
    if (!free) return { kind: "skipped", freedBytes: 0 };
    if (pragma("auto_vacuum") === 2) {
      let left = free;
      while (left > 0 && !sqlite.closed) {
        tracked("prune.incremental_vacuum", () => db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES});`));
        const next = pragma("freelist_count");
        if (next >= left) break;
        left = next;
        await yieldLoop();
      }
      if (!sqlite.closed) tracked("prune.checkpoint", () => db.exec("PRAGMA wal_checkpoint(PASSIVE);"));
      return { kind: "incremental", freedBytes: (free - left) * pageSize };
    }
    const worth = freeBytes >= VACUUM_MIN_FREE_BYTES && totalBytes > 0 && freeBytes / totalBytes >= VACUUM_MIN_FREE_RATIO;
    if (mode !== "auto" || !worth) return { kind: "skipped", freedBytes: 0 };
    tracked("prune.vacuum", () => {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      db.exec("VACUUM;");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    });
    return { kind: "full", freedBytes: freeBytes };
  } catch {
    // Best-effort compaction; freed pages remain reusable even if it is skipped.
    return { kind: "skipped", freedBytes: 0 };
  }
}
