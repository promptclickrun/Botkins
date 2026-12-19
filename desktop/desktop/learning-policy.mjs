// The computer's learning policy ("learning-policy-v1"): the owner's one answer to "Should your agents
// learn as you go?", whether learning updates are shown, and per-agent opt-outs, with versioned
// content-free receipts. One authoritative record on the host, synced to desktop and phones over the Link.
// The v1 reference rules are desktop/desktop/improvement/{contract,policy}.mjs; the mapping is in link/CONTRACT.md.
//
// - Consent is "unset" (never asked; the reference's "new"), "skipped", "yes", "no" or "legacy" (an install
//   from before this record, whose effective switch is kept as it was). An absent value never becomes "yes".
// - The setup answer is taken once, from the owner. A later setup answer from another device (or a retry
//   without its request id) changes nothing and returns the record, so pairing never repeats the question.
//   Settings change it later with `learn`.
// - Only the owner's agents (no `createdBy`) ever learn. Learning runs for one when the host allows it
//   (consent "yes", or "legacy" that was on) and the agent is not in `optedOut`. Host off always wins.
// - Learning updates are quiet unless `showUpdates` is on. Turning updates on never turns learning on.
// - Every write carries a request id. A retry with the same id returns the first result and writes
//   nothing; the same id with a different change is refused. `expectedRevision` makes a write conditional.
// - The record is one file written atomically (desktop/atomic-write.mjs), receipts and request ids included,
//   so a shutdown mid-write leaves the previous or the next record, never half of one.
// - `settings.selfImprovement` and each agent's `learning.on`/`learning.report` are a projection of the
//   record for older clients and for a rollback. The projection is rewritten at every start and write and
//   is never read back as consent: an older client's full-form save can't reverse a newer No.
//
// Disabled until its gates clear: nothing here runs, writes or migrates unless BOTKINS_ENABLE_LEARNING_POLICY=1
// (or `enabled: true` in tests). Off, HillClimber keeps its earlier behavior.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./atomic-write.mjs";

export const LEARNING_POLICY_CAP = "learning-policy-v1";
export const POLICY_VERSION = 1;
export const CONSENT_STATES = Object.freeze(["unset", "skipped", "yes", "no", "legacy"]);
/** "skipped" is the reference contract's spelling of "skip"; both are accepted. */
export const SETUP_ANSWERS = Object.freeze(["yes", "no", "skip", "skipped"]);
export const RECEIPT_KINDS = Object.freeze(["migrate", "setup", "learn", "showUpdates", "agent", "quiet-update"]);
export const UPGRADE_REQUIRED = "Update Botkins on this device to change learning.";
const RECEIPTS_MAX = 500;
const REQUESTS_MAX = 200;
// The reference contract's id: 1 to 200 characters, no spaces or control characters.
const REQUEST_ID = /^[^\s\x00-\x1f\x7f]{1,200}$/u;
const BOT_ID = /^[\w-]{1,80}$/;

export const learningPolicyEnabled = (env = process.env) => env?.BOTKINS_ENABLE_LEARNING_POLICY === "1";

/** The effective host switch of a record: consent "yes", or "legacy" that was on. */
export const hostAllows = (record) => record?.consent?.state === "yes" || (record?.consent?.state === "legacy" && record.consent.legacyOn === true);
/** Only the owner's own agents learn; an agent a member made is never the owner's data. */
export const ownerBot = (bot) => !!bot && (bot.createdBy ?? "owner") === "owner";

function fresh(now) {
  return { v: POLICY_VERSION, revision: 0, epoch: 0, consent: { state: "unset" }, showUpdates: false, optedOut: [], requests: [], receipts: [], createdAt: new Date(now).toISOString() };
}

/** Reads a saved record, or null when there is none or it can't be read. Unknown fields are dropped. */
export function normalizeRecord(raw) {
  if (!raw || typeof raw !== "object" || raw.v !== POLICY_VERSION) return null;
  const consent = raw.consent && CONSENT_STATES.includes(raw.consent.state) ? { ...raw.consent } : { state: "unset" };
  if (consent.state === "legacy") consent.legacyOn = consent.legacyOn === true;
  return {
    v: POLICY_VERSION,
    revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
    epoch: Number.isInteger(raw.epoch) && raw.epoch >= 0 ? raw.epoch : 0,
    consent,
    showUpdates: raw.showUpdates === true,
    optedOut: Array.isArray(raw.optedOut) ? [...new Set(raw.optedOut.filter((id) => typeof id === "string" && BOT_ID.test(id)))].sort() : [],
    requests: Array.isArray(raw.requests) ? raw.requests.filter((r) => r && typeof r.id === "string" && typeof r.hash === "string").slice(-REQUESTS_MAX) : [],
    receipts: Array.isArray(raw.receipts) ? raw.receipts.filter((r) => r && typeof r.id === "string").slice(-RECEIPTS_MAX) : [],
    ...(typeof raw.createdAt === "string" && { createdAt: raw.createdAt }),
  };
}

/** JSON with keys sorted at every depth, so equal intents hash equal and different nested intents never do. */
export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  return JSON.stringify(value);
}
const hashOf = (change) => createHash("sha256").update(canonical(change)).digest("hex").slice(0, 32);

/** Validates a write. Returns the change with only known fields, or throws in plain words. */
export function validateChange(change) {
  if (!change || typeof change !== "object" || Array.isArray(change)) throw new Error("Give what to change.");
  for (const key of Object.keys(change)) {
    if (!["requestId", "expectedRevision", "setup", "botId", "learn", "showUpdates", "agent"].includes(key)) throw new Error("Unknown learning setting: " + key);
  }
  if (typeof change.requestId !== "string" || !REQUEST_ID.test(change.requestId)) throw new Error("Give a request id (1 to 200 characters, no spaces).");
  if (change.expectedRevision !== undefined && !(Number.isInteger(change.expectedRevision) && change.expectedRevision >= 0)) throw new Error("expectedRevision is a whole number.");
  if (change.setup !== undefined && !SETUP_ANSWERS.includes(change.setup)) throw new Error("Answer yes, no or skip.");
  if (change.botId !== undefined && (change.setup === undefined || typeof change.botId !== "string" || !BOT_ID.test(change.botId))) throw new Error("botId names the first agent of a setup answer.");
  for (const key of ["learn", "showUpdates"]) if (change[key] !== undefined && typeof change[key] !== "boolean") throw new Error("Choose on or off.");
  if (change.agent !== undefined) {
    const a = change.agent;
    if (!a || typeof a !== "object" || typeof a.botId !== "string" || !BOT_ID.test(a.botId) || typeof a.on !== "boolean" || Object.keys(a).some((k) => k !== "botId" && k !== "on")) {
      throw new Error("agent is { botId, on }.");
    }
  }
  const named = ["setup", "learn", "showUpdates", "agent"].filter((k) => change[k] !== undefined);
  if (!named.length) throw new Error("Give what to change: setup, learn, showUpdates or agent.");
  if (change.setup !== undefined && named.length > 1) throw new Error("A setup answer is sent on its own.");
  return change;
}

let seq = 0;
const receiptId = (now) => "lrc_" + now.toString(36) + "_" + (seq++ % 1296).toString(36).padStart(2, "0") + randomUUID().slice(0, 6);

export class LearningPolicy {
  /**
   * `ws` is the workspace (state.settings, state.bots, save(), hillClimber). `options.enabled` overrides the
   * environment gate; `options.write` replaces writeAtomic for tests (shutdown mid-write).
   */
  constructor(ws, { enabled = learningPolicyEnabled(), write = writeAtomic, now = Date.now } = {}) {
    this.ws = ws;
    this.enabled = enabled === true;
    this.write = write;
    this.now = now;
    this.file = join(ws.dir, "learning", "policy.json");
    this.listeners = new Set();
    this.record = null;
    if (this.enabled) this.load();
  }

  // ── Disk ──
  load() {
    let raw = null;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {}
    this.record = normalizeRecord(raw) ?? this.migrate();
    // The record wins over whatever the projection says, including a write lost to a crash after the commit.
    this.project();
  }
  commit(next) {
    mkdirSync(join(this.ws.dir, "learning"), { recursive: true, mode: 0o700 });
    this.write(this.file, JSON.stringify(next));
    this.record = next;
  }

  /** First run of this record: an existing install keeps its effective switch and opt-outs as "legacy"; a new one is "unset". */
  migrate() {
    const now = this.now();
    const settings = this.ws.state.settings ?? {};
    // Decided on the state as it was saved, before this start made anything (main chats, defaults).
    const existing = this.ws.loadedInUse ?? (settings.onboarded === true || (this.ws.state.chats?.length ?? 0) > 0);
    const next = fresh(now);
    if (existing) {
      next.consent = { state: "legacy", legacyOn: settings.selfImprovement !== false, at: new Date(now).toISOString(), source: "migration" };
      next.optedOut = (this.ws.state.bots ?? []).filter((b) => ownerBot(b) && b.learning?.on === false).map((b) => b.id).sort();
    }
    next.receipts.push(this.receipt(now, { kind: "migrate", requestId: "migration-v" + POLICY_VERSION, revision: 0, to: next.consent.state, on: hostAllows(next) }));
    this.commit(next);
    return next;
  }

  /**
   * Writes the projection older clients and a rollback build read: settings.selfImprovement is the host switch;
   * an owner agent's learning.on is off when opted out and learning.report follows showUpdates; a member's
   * agent is off. Saves only when something moved.
   */
  project() {
    const r = this.record;
    let moved = false;
    const settings = this.ws.state.settings;
    if (settings && settings.selfImprovement !== hostAllows(r)) {
      settings.selfImprovement = hostAllows(r);
      moved = true;
    }
    for (const bot of this.ws.state.bots ?? []) {
      const on = ownerBot(bot) && !r.optedOut.includes(bot.id);
      const report = ownerBot(bot) && r.showUpdates;
      const learning = { ...bot.learning };
      if (on) delete learning.on;
      else learning.on = false;
      if (report) delete learning.report;
      else learning.report = false;
      const before = JSON.stringify(bot.learning ?? {});
      if (JSON.stringify(learning) === before) continue;
      if (Object.keys(learning).length) bot.learning = learning;
      else delete bot.learning;
      moved = true;
    }
    if (!moved) return;
    try {
      this.ws.save?.();
    } catch (error) {
      // The record is already committed; the next start projects it again.
      console.error("Learning policy projection:", error.message);
    }
  }

  next(now) {
    const r = this.record;
    return { ...r, revision: r.revision + 1, consent: { ...r.consent }, optedOut: [...r.optedOut], requests: [...r.requests], receipts: [...r.receipts], updatedAt: new Date(now).toISOString() };
  }
  receipt(now, fields) {
    return { v: POLICY_VERSION, id: receiptId(now), at: new Date(now).toISOString(), actor: "owner", ...fields };
  }
  bot(botId) {
    return this.ws.state.bots?.find((b) => b.id === botId) ?? null;
  }

  // ── Checks the learning paths call ──
  /** Whether automatic learning may collect, review or write for this bot right now. Recheck before each commit. */
  allows(botId) {
    if (!this.enabled) return null; // not in force: callers keep their earlier checks
    return ownerBot(this.bot(botId)) && hostAllows(this.record) && !this.record.optedOut.includes(botId);
  }
  /** The epoch moves on whenever learning turns off anywhere; a review started in an older epoch must not write. */
  get epoch() {
    return this.record?.epoch ?? 0;
  }
  /** Whether a learning update for this bot is shown (Feed, Ideas). Quiet by default. */
  showsUpdates(botId) {
    if (!this.enabled) return null;
    return ownerBot(this.bot(botId)) && this.record.showUpdates === true;
  }
  /** Records a learning update kept quiet, content-free: what kind and how many, never the text. */
  quietUpdate(botId, { kind, count = 1, changeIds = [] } = {}) {
    if (!this.enabled || !BOT_ID.test(String(botId))) return null;
    const now = this.now();
    const next = { ...this.record, receipts: [...this.record.receipts] };
    const receipt = this.receipt(now, { kind: "quiet-update", botId, update: String(kind ?? "update").slice(0, 40), count: Math.max(0, Math.floor(count)), changeIds: changeIds.filter((id) => typeof id === "string").slice(0, 20) });
    next.receipts.push(receipt);
    next.receipts = next.receipts.slice(-RECEIPTS_MAX);
    this.commit(next);
    return receipt;
  }
  /**
   * An unversioned edit from an older client (the reference's legacyEdit): `setPreferences` with selfImprovement,
   * `setBotLearning` with on or report. Never consent, an opt-out reset or a visibility change. A value that matches
   * the record is dropped quietly (a full-form save); a different value is dropped from a form that changes other
   * things, and refused when it is the whole edit, so the older app says to update.
   */
  legacyPatch(method, patch, botId) {
    if (!this.enabled || !patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
    const r = this.record;
    const bot = botId ? this.bot(botId) : null;
    const current = method === "setPreferences" ? { selfImprovement: hostAllows(r) } : method === "setBotLearning" ? { on: ownerBot(bot) && !r.optedOut.includes(botId), report: ownerBot(bot) && r.showUpdates } : {};
    const fields = Object.keys(current).filter((key) => Object.hasOwn(patch, key));
    if (!fields.length) return patch;
    const rest = { ...patch };
    for (const key of fields) delete rest[key];
    if (fields.some((key) => patch[key] !== current[key]) && !Object.keys(rest).length) throw new Error(UPGRADE_REQUIRED);
    return rest;
  }

  // ── What the apps read ──
  view() {
    if (!this.enabled) return { v: POLICY_VERSION, available: false };
    const r = this.record;
    const bots = (this.ws.state.bots ?? []).filter(ownerBot);
    return {
      v: POLICY_VERSION,
      available: true,
      revision: r.revision,
      consent: { state: r.consent.state, ...(r.consent.at && { at: r.consent.at }), ...(r.consent.source && { source: r.consent.source }) },
      // The setup question is shown only while nobody has answered it on any device.
      needsAnswer: r.consent.state === "unset",
      on: hostAllows(r),
      showUpdates: r.showUpdates,
      agents: bots.map((b) => ({ id: b.id, on: !r.optedOut.includes(b.id), learning: hostAllows(r) && !r.optedOut.includes(b.id) })),
      receipts: r.receipts.slice(-50).reverse().map(publicReceipt),
    };
  }

  // ── The one write ──
  /**
   * { requestId, expectedRevision?, setup?: "yes"|"no"|"skip", botId?, learn?, showUpdates?, agent?: { botId, on } }.
   * Answers { applied, view, reason? }: applied false with reason "retry" (same request id), "answered"
   * (setup already answered on some device) or "conflict" (expectedRevision is not the current revision).
   */
  set(change) {
    if (!this.enabled) throw new Error("Learning settings aren't available on this computer yet.");
    validateChange(change);
    const { requestId, expectedRevision, ...rest } = change;
    if (rest.setup === "skipped") rest.setup = "skip";
    const hash = hashOf(rest);
    const seen = this.record.requests.find((r) => r.id === requestId);
    if (seen) {
      if (seen.hash !== hash) throw new Error("That request id was already used for a different change.");
      return { applied: false, reason: "retry", revision: seen.revision, view: this.view() };
    }
    if (expectedRevision !== undefined && expectedRevision !== this.record.revision) return { applied: false, reason: "conflict", view: this.view() };
    for (const id of [rest.agent?.botId, rest.botId]) {
      if (id === undefined) continue;
      const bot = this.bot(id);
      if (!bot) throw new Error("Unknown bot");
      if (!ownerBot(bot)) throw new Error("Learning applies only to the owner's agents.");
    }

    const now = this.now();
    const at = new Date(now).toISOString();
    const before = this.record;
    const wasOn = hostAllows(before);
    const next = this.next(now);
    const receipts = [];
    let reason;

    if (rest.setup !== undefined) {
      if (before.consent.state !== "unset") reason = "answered";
      else {
        const state = rest.setup === "skip" ? "skipped" : rest.setup;
        next.consent = { state, at, source: "setup" };
        receipts.push({ kind: "setup", requestId, from: before.consent.state, to: state, ...(rest.botId && { botId: rest.botId }) });
        // Yes applies to the first agent too: an earlier opt-out of that agent is cleared.
        if (state === "yes" && rest.botId) next.optedOut = next.optedOut.filter((id) => id !== rest.botId);
      }
    }
    if (rest.learn !== undefined) {
      const state = rest.learn ? "yes" : "no";
      if (before.consent.state !== state) {
        next.consent = { state, at, source: "settings" };
        receipts.push({ kind: "learn", requestId, from: before.consent.state, to: state });
      }
    }
    if (rest.showUpdates !== undefined && rest.showUpdates !== before.showUpdates) {
      next.showUpdates = rest.showUpdates;
      receipts.push({ kind: "showUpdates", requestId, to: rest.showUpdates });
    }
    let agentOff = null;
    if (rest.agent) {
      const { botId, on } = rest.agent;
      if (before.optedOut.includes(botId) === on) {
        next.optedOut = on ? next.optedOut.filter((id) => id !== botId) : [...next.optedOut, botId].sort();
        receipts.push({ kind: "agent", requestId, botId, to: on });
        if (!on) agentOff = botId;
      }
    }

    // Nothing changed (already answered, or already so): the request id is kept for retries, the revision stays.
    const changed = receipts.length > 0 || canonical(next.optedOut) !== canonical(before.optedOut);
    if (!changed) next.revision = before.revision;
    const isOn = hostAllows(next);
    if ((wasOn && !isOn) || agentOff) next.epoch += 1;
    next.receipts.push(...receipts.map((r) => this.receipt(now, { ...r, revision: next.revision, on: isOn })));
    next.receipts = next.receipts.slice(-RECEIPTS_MAX);
    next.requests.push({ id: requestId, hash, revision: next.revision, at });
    next.requests = next.requests.slice(-REQUESTS_MAX);
    // The commit point: the record with its receipts and the request id, in one atomic write.
    this.commit(next);
    if (changed) this.project();
    if (wasOn && !isOn) this.stopAll(now);
    else if (agentOff) this.stopBot(agentOff, now);
    const view = this.view();
    if (changed) {
      for (const listener of this.listeners) {
        try {
          listener(view);
        } catch {}
      }
    }
    return { applied: !reason, ...(reason && { reason }), revision: next.revision, view };
  }

  /** Learning turned off: drop queued reviews, and never catch up the turns before it later. */
  stopAll(now = this.now()) {
    for (const bot of this.ws.state.bots ?? []) this.stopBot(bot.id, now);
  }
  stopBot(botId, now = this.now()) {
    const hc = this.ws.hillClimber;
    if (!hc) return;
    clearTimeout(hc.timers?.get(botId));
    hc.timers?.delete(botId);
    try {
      hc.markReviewed?.(botId, now);
    } catch {}
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** What a receipt shows outside the host: no request hashes, no text. */
export function publicReceipt({ id, at, kind, from, to, on, botId, revision, update, count, changeIds, source }) {
  return { id, at, kind, ...(from !== undefined && { from }), ...(to !== undefined && { to }), ...(on !== undefined && { on }), ...(botId && { botId }), ...(revision !== undefined && { revision }), ...(update && { update }), ...(count !== undefined && { count }), ...(changeIds?.length && { changeIds }), ...(source && { source }) };
}
