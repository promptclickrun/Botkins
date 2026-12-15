// Usage and diagnostics from this computer (the desktop app or the terminal host) to telemetry.botkins.app.
// What may be sent is contracts/telemetry-v1.json; the Worker in telemetry/ drops anything else. See docs/telemetry.md.
//
// Ids, in <data>/telemetry.json, readable by this user only:
//   objectId   the person's Object ID: a random UUIDv4, one per workspace. Never derived from an account,
//              an email, the OS user, a serial number or the link's keys.
//   deviceId   this install's Device ID: a random UUIDv4, independent of the link's device ids and keys.
//   enabled    the person's choice (Settings, the phone, `botkins telemetry on|off`). On by default.
//
// Off, for good, when any of these says so: the saved choice, BOTKINS_TELEMETRY=0, DO_NOT_TRACK=1, or the
// terminal host's config (`telemetry.enabled: false`). The environment and the config win over the phone:
// a phone that turns telemetry on can't turn on a host its owner switched off there.
//
// Sending never blocks anything: events wait in a small queue in memory (at most MAX_QUEUE; the oldest go
// first), a batch leaves every FLUSH_MS or when BATCH_SIZE are waiting, and a failure backs off up to
// MAX_BACKOFF_MS. Turning it off drops what is queued at once and sends nothing more.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { arch as osArch, release } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { writeAtomic } from "./atomic-write.mjs";
import { normalizeHarnessEngine } from "./harness/engines.mjs";

export const TELEMETRY_URL = "https://telemetry.botkins.app/v1/batch";
export const TELEMETRY_CAPABILITY = "telemetry-v1";
export const BATCH_SIZE = 50;
export const MAX_QUEUE = 500;
export const FLUSH_MS = 60_000;
export const MAX_BACKOFF_MS = 30 * 60_000;
const SEND_TIMEOUT_MS = 10_000;
const HANG_MS = 2_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CODE = /^[a-z0-9_]{1,64}$/;
const VERSION = /^[0-9]{1,4}(\.[0-9]{1,4}){0,3}$/;

/** The harnesses the Worker may hear by name. Any other becomes "custom". */
export const KNOWN_HARNESSES = new Set(["botkins", "legacy", "copilot", "claude", "codex", "opencode", "pi", "gemini", "goose", "keyed", "acp", "hermes", "openclaw"]);
/** Standard POSIX/Node/JS error codes; anything else becomes "unknown" before leaving this computer. */
export const KNOWN_ERROR_CODES = new Set([
  "econnreset", "econnrefused", "etimedout", "enotfound", "ehostunreach", "enetunreach", "eai_again", "epipe",
  "enoent", "eacces", "eperm", "enospc", "ebusy", "eexist", "emfile", "enfile", "eisdir", "enotdir", "einval", "erofs", "ecanceled",
  "err_invalid_arg_type", "err_invalid_url", "err_network",
  "aborterror", "timeouterror", "typeerror", "rangeerror", "syntaxerror", "referenceerror", "urierror", "domexception", "error", "unknown",
]);
export const KNOWN_ERROR_STAGES = new Set(["unhandled_rejection", "save", "load", "connect", "sync", "turn", "render", "startup", "shutdown", "other"]);
export const KNOWN_CRASH_REASONS = new Set(["abnormal_exit", "killed", "crashed", "oom", "launch_failed", "integrity_failure", ...KNOWN_ERROR_CODES]);

/** Why telemetry is off and can't be turned on from the app or a phone, or null. */
export function lockedOff(env = process.env, config = undefined) {
  if (/^(1|true|yes)$/i.test(String(env.DO_NOT_TRACK ?? "").trim())) return "DO_NOT_TRACK";
  if (/^(0|false|no|off)$/i.test(String(env.BOTKINS_TELEMETRY ?? "").trim())) return "BOTKINS_TELEMETRY";
  if (config?.telemetry?.enabled === false) return "config";
  return null;
}

const versionOf = (value) => {
  const m = /^(\d{1,4}(?:\.\d{1,4}){0,3})/.exec(String(value ?? ""));
  return m && VERSION.test(m[1]) ? m[1] : undefined;
};
const osOf = (platform) => ({ darwin: "macos", win32: "windows", linux: "linux" })[platform] ?? "other";
const archOf = (value) => (value === "arm64" || value === "x64" ? value : "other");

/** A code for an error: only known standard codes/names, else "unknown". Never its message or arbitrary strings. */
export function errorCode(error) {
  const raw = typeof error?.code === "string" ? error.code : typeof error?.name === "string" ? error.name : "";
  const code = raw.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 64);
  return KNOWN_ERROR_CODES.has(code) ? code : "unknown";
}

/** The harness as the Worker may hear it. */
export const harnessName = (value) => {
  const raw = String(value ?? "").toLowerCase();
  const id = normalizeHarnessEngine(raw) ?? raw;
  return KNOWN_HARNESSES.has(id) ? id : id.startsWith("acp") ? "acp" : id ? "custom" : undefined;
};

/** A run's kind, from the same rule turn-timing uses. */
export const runKind = (run, group) => (run.scheduleId != null ? "routine" : run.taskId ? "task" : run.panelId ? "panel" : run.workflowRunId ? "workflow" : group ? "group" : "chat");

/** How a run ended, in the contract's words. */
export const runOutcome = (run) => (run.status === "Completed" ? "ok" : run.status === "Stopped" ? "stopped" : run.status === "Interrupted" ? "interrupted" : "failed");

export class Telemetry {
  /**
   * @param options.dataDir   Where telemetry.json lives.
   * @param options.source    "desktop" or "host".
   * @param options.version   The app's version.
   * @param options.channel   "dev" or "release".
   * @param options.env       The environment (BOTKINS_TELEMETRY, DO_NOT_TRACK, BOTKINS_TELEMETRY_URL).
   * @param options.config    () → the terminal host's config, for `telemetry.enabled`.
   * @param options.fetch     The network. Tests pass their own.
   * @param options.trial     A trial run (its own data folder) never sends.
   */
  constructor({ dataDir, source, version, channel = "release", env = process.env, config = () => undefined, fetch = (url, init) => globalThis.fetch(url, init), trial = false, platform = process.platform, now = () => Date.now(), timers = { setTimeout, clearTimeout } } = {}) {
    this.file = join(dataDir, "telemetry.json");
    this.source = source === "host" ? "host" : "desktop";
    this.env = env;
    this.config = config;
    this.fetch = fetch;
    this.trial = trial;
    this.now = now;
    this.timers = timers;
    this.url = typeof env.BOTKINS_TELEMETRY_URL === "string" && /^https?:\/\/[^\s]+$/.test(env.BOTKINS_TELEMETRY_URL) ? env.BOTKINS_TELEMETRY_URL : TELEMETRY_URL;
    this.queue = [];
    // Goes up on every opt-out (the switch, the config, the environment). A batch that was in flight then and
    // fails later is never put back, even if sharing was turned on again meanwhile.
    this.epoch = 0;
    this.backoff = 0;
    this.timer = null;
    this.sending = null;
    this.session = randomUUID();
    this.startedAt = now();
    this.context = {
      ...(versionOf(version) && { appVersion: versionOf(version) }),
      os: osOf(platform),
      ...(versionOf(release()) && { osVersion: versionOf(release()) }),
      arch: archOf(osArch()),
      deviceClass: this.source === "host" ? "server" : "desktop",
      channel: channel === "dev" ? "dev" : "release",
    };
    this.state = workerData?.telemetryDelivery ? workerData.state : this.read();
  }

  read() {
    let saved = {};
    try {
      if (existsSync(this.file)) saved = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      saved = {};
    }
    const state = {
      objectId: UUID.test(saved.objectId) ? saved.objectId : randomUUID(),
      deviceId: UUID.test(saved.deviceId) ? saved.deviceId : randomUUID(),
      enabled: saved.enabled !== false,
      ...(saved.enabled === false && typeof saved.offBy === "string" && { offBy: saved.offBy }),
    };
    if (state.objectId !== saved.objectId || state.deviceId !== saved.deviceId) this.save(state);
    return state;
  }

  save(state = this.state) {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeAtomic(this.file, JSON.stringify(state, null, 2) + "\n");
    } catch {
      // A folder that can't be written keeps the ids for this run only.
    }
  }

  /** Why it is off for good, or null. */
  locked() {
    let config;
    try {
      config = this.config();
    } catch {
      config = undefined;
    }
    return lockedOff(this.env, config);
  }

  /** Whether events are recorded and sent now. */
  active() {
    return !this.trial && this.state.enabled && !this.locked() && (!this.disabled || !Atomics.load(this.disabled, 0));
  }

  /** What Settings, About, the phone and `botkins telemetry status` show. */
  status() {
    const locked = this.locked();
    return {
      enabled: this.state.enabled && !locked,
      chosen: this.state.enabled,
      locked: locked ?? null,
      objectId: this.state.objectId,
      deviceId: this.state.deviceId,
      source: this.source,
      ...(this.trial && { trial: true }),
    };
  }

  /** The ids, for About and `botkins ids`. */
  ids() {
    return { objectId: this.state.objectId, deviceId: this.state.deviceId };
  }

  /**
   * The person's choice. `by` is "phone" when a paired phone asked: a phone may turn it off, and may turn
   * it back on only if a phone turned it off (never over a choice made here or a lock).
   */
  setEnabled(on, { by = "here" } = {}) {
    const want = on === true;
    const actor = by === "phone" ? "phone" : "here";
    if (want && actor === "phone" && !this.state.enabled && this.state.offBy && this.state.offBy !== "phone") return this.status();
    if (!want) {
      // Off is off at once: what waits is dropped, and the off event itself is not sent.
      // An explicit local off upgrades an earlier phone off to "here" so a phone can no longer re-enable it.
      this.discard();
      const nextOffBy = this.state.enabled ? actor : this.state.offBy === "here" || actor === "here" ? "here" : "phone";
      if (!this.state.enabled && this.state.offBy === nextOffBy) return this.status();
      this.state = { ...this.state, enabled: false, offBy: nextOffBy };
    } else {
      if (this.state.enabled) return this.status();
      const { offBy: _, ...rest } = this.state;
      this.state = { ...rest, enabled: true };
    }
    this.save();
    if (want) {
      if (this.watching) this.startDelivery();
      this.record("telemetry.toggled", { enabled: true });
    }
    return this.status();
  }

  /** Queues one event. Unknown names are left for the Worker to drop; nothing here throws. */
  record(name, props = {}, t = this.now()) {
    if (!this.active() || this.closed) return;
    try {
      const p = {};
      for (const [key, value] of Object.entries(props ?? {})) if (value !== undefined && value !== null) p[key] = value;
      if (this.delivery) {
        if (this.delivery.pending >= MAX_QUEUE) return;
        this.delivery.worker.postMessage({ name, t, p });
        this.delivery.pending++;
        return;
      }
      this.queue.push({ name, t, p });
      if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
      if (this.queue.length >= BATCH_SIZE) void this.flush();
      else this.schedule();
    } catch {
      // Telemetry never breaks the app.
    }
  }

  /** A named place in the app was used (the contract's fixed list of features). */
  feature(feature) {
    this.record("feature.used", { feature });
  }

  error(error, stage) {
    const cleanStage = typeof stage === "string" ? (KNOWN_ERROR_STAGES.has(stage) ? stage : "other") : undefined;
    this.record("error", { code: errorCode(error), ...(cleanStage && { stage: cleanStage }) });
  }

  /** A finished turn: only its timings, counts, outcome, harness and kind. */
  turn(chat, run) {
    if (!run || run.reaction || run.noOutput) return;
    const steps = Array.isArray(run.steps) ? run.steps.filter((step) => step && step.name !== "Botkins") : [];
    const started = typeof run.time === "number" ? run.time : undefined;
    const finished = typeof run.finished === "number" ? run.finished : this.now();
    this.record("turn.completed", {
      ...(started !== undefined && finished >= started && { durationMs: Math.max(0, Math.min(finished - started, 86_400_000)) }),
      ...(Number.isInteger(run.firstTokenMs) && run.firstTokenMs >= 0 && { firstTokenMs: Math.min(run.firstTokenMs, 86_400_000) }),
      toolCalls: Math.min(steps.length, 100_000),
      toolFailures: Math.min(steps.filter((step) => step.status === "Failed" || step.status === "Error").length, 100_000),
      outcome: runOutcome(run),
      harness: harnessName(run.model?.harness ?? chat?.sessionProvider),
      kind: runKind(run, Array.isArray(chat?.members) && chat.members.length > 1),
    });
  }

  schedule(ms = FLUSH_MS) {
    if (this.timer || !this.queue.length) return;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, Math.max(ms, this.backoff));
    this.timer?.unref?.();
  }

  clearTimer() {
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  /** Sends what waits, one batch. Never throws. */
  async flush() {
    if (this.sending) return this.sending;
    this.clearTimer();
    if (!this.active()) {
      this.discard();
      return;
    }
    if (this.delivery) {
      const delivery = this.delivery;
      if (!delivery.flush) {
        delivery.flush = Promise.withResolvers();
        delivery.worker.postMessage({ flush: true });
      }
      return delivery.flush.promise;
    }
    if (!this.queue.length) return;
    const events = this.queue.splice(0, BATCH_SIZE);
    const epoch = this.epoch;
    const body = JSON.stringify({ version: 1, source: this.source, object: this.state.objectId, device: this.state.deviceId, session: this.session, context: this.context, events });
    this.sending = (async () => {
      let ok = false;
      let retry = true;
      try {
        const response = await this.fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
        await response.body?.cancel?.().catch?.(() => {});
        ok = response.status === 202 || response.ok;
        // A batch the Worker refused as malformed will never pass: it is dropped, not retried.
        if (response.status === 400 || response.status === 413 || response.status === 415) retry = false;
      } catch {
        ok = false;
      }
      if (ok || !retry) this.backoff = 0;
      else {
        this.backoff = Math.min(this.backoff ? this.backoff * 2 : FLUSH_MS, MAX_BACKOFF_MS);
        // Put them back in front, if it is still on and there is room.
        // Only if sharing stayed on the whole time: an off since then (even one turned back on) drops them.
        if (this.active() && this.epoch === epoch) this.queue = [...events, ...this.queue].slice(-MAX_QUEUE);
      }
    })().finally(() => {
      this.sending = null;
      if (this.queue.length) this.schedule(this.queue.length >= BATCH_SIZE ? 0 : FLUSH_MS);
    });
    return this.sending;
  }

  // Only the runtime uses a delivery worker. Settings, event construction and the
  // opt-out switch stay local. The worker has no reason to open the settings file.
  startDelivery() {
    if (this.delivery || !this.active() || this.closed || this.queue.length || this.sending) return;
    const disabled = new Int32Array(new SharedArrayBuffer(4));
    const { source, url, state, session, context } = this;
    let worker;
    try {
      worker = new Worker(new URL(import.meta.url), {
        execArgv: [], workerData: { telemetryDelivery: true, source, url, state, session, context, disabled },
      });
    } catch (error) {
      console.warn("Telemetry worker unavailable:", errorCode(error));
      return;
    }
    const delivery = this.delivery = { worker, disabled, pending: 0 };
    worker.on("message", ack => {
      if (ack === "flushed") {
        delivery.flush?.resolve();
        delivery.flush = null;
      } else delivery.pending--;
    });
    worker.on("error", error => console.warn("Telemetry worker stopped:", errorCode(error)));
    worker.on("exit", () => {
      delivery.flush?.resolve();
      if (this.delivery === delivery) this.delivery = null;
    });
    worker.unref();
  }

  stopDelivery() {
    if (!this.delivery) return;
    // Invalidate even messages still in transit. Reenabling uses a fresh worker.
    Atomics.store(this.delivery.disabled, 0, 1);
    void this.delivery.worker.terminate();
    this.delivery = null;
  }

  /**
   * Starts listening for what goes wrong in this process: uncaught errors and rejections (as codes) and
   * event-loop stalls of HANG_MS or more. `process` is passed so tests can use their own.
   */
  watch(proc = process) {
    if (this.watching) return;
    this.watching = true;
    if (proc === process) this.startDelivery();
    proc.on?.("uncaughtExceptionMonitor", (error) => this.record("crash", { kind: this.source === "host" ? "host" : "main", reason: errorCode(error) }));
    proc.on?.("unhandledRejection", (error) => this.error(error, "unhandled_rejection"));
    try {
      const histogram = monitorEventLoopDelay({ resolution: 50 });
      histogram.enable();
      const check = setInterval(() => {
        const worst = Math.round(histogram.max / 1e6);
        histogram.reset();
        if (worst >= HANG_MS) this.record("hang", { kind: "event_loop", durationMs: Math.min(worst, 86_400_000) });
      }, 10_000);
      check.unref?.();
      this.stopWatch = () => {
        clearInterval(check);
        histogram.disable();
      };
    } catch {
      // No event-loop monitor here.
    }
  }

  /**
   * Something outside the saved choice changed (the terminal host's config, the environment): when that turned it
   * off, what waits is dropped and the timer stops now, not at the next flush.
   */
  recheck() {
    if (!this.active()) this.discard();
    else if (this.watching) this.startDelivery();
  }

  /** Sharing went off: drop what waits, stop the timer, and void any retry of a batch already on its way. */
  discard() {
    this.stopDelivery();
    this.queue = [];
    this.clearTimer();
    this.epoch += 1;
    this.backoff = 0;
  }

  /**
   * The app is closing: say how long it was open and send what waits. Resolves within `capMs` whatever the network
   * does, so quitting never waits on telemetry.
   */
  async close(capMs = 1500) {
    this.stopWatch?.();
    this.record("session.ended", { durationMs: Math.max(0, Math.min(this.now() - this.startedAt, 86_400_000)) });
    let cap;
    await Promise.race([this.flush().catch(() => {}), new Promise((resolve) => (cap = setTimeout(resolve, capMs)))]);
    clearTimeout(cap);
    this.closed = true;
    this.stopDelivery();
    this.clearTimer();
  }
}

if (workerData?.telemetryDelivery) {
  const { source, url, session, context, disabled } = workerData;
  const sender = new Telemetry({ dataDir: ".", source, env: {} });
  Object.assign(sender, { session, context, url, disabled });
  parentPort.on("message", async ({ flush, name, p, t }) => {
    if (flush) {
      await sender.flush();
      parentPort.postMessage("flushed");
    } else {
      sender.record(name, p, t);
      parentPort.postMessage("received");
    }
  });
}
