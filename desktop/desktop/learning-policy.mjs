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
// - Every write carries a request id and the revision it was made against (`expectedRevision`, required).
//   Every applied change moves the revision on, so a retry of an applied change can never apply twice:
//   while its id is retained it answers "retry", and after that it is a stale revision ("conflict"). The same
//   id with a different change is refused while retained; after that it is a new request held to the revision.
// - A record that exists but can't be read, doesn't parse or is a newer version is never migrated or
//   overwritten: its bytes stay as they are, automatic learning and policy writes are held, and the view
//   reports `recovery`. Only a record that is absent (ENOENT) is migrated.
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
export const RECOVERY_REASONS = Object.freeze(["unreadable", "malformed", "unsupported"]);
export const recoveryMessage = (reason) =>
  "Learning is paused: this computer's learning record " + (reason === "unsupported" ? "is from a newer Botkins. Update Botkins on this computer." : reason === "unreadable" ? "can't be read. Check the data folder's permissions." : "is damaged. Restore learning/policy.json from a backup.") + " Nothing was changed.";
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

const intOk = (n) => Number.isInteger(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
/** Reads a saved v1 record strictly, or null when any field is not what this version writes. */
export function normalizeRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.v !== POLICY_VERSION) return null;
  const c = raw.consent;
  if (!c || typeof c !== "object" || !CONSENT_STATES.includes(c.state) || (c.state === "legacy" && typeof c.legacyOn !== "boolean")) return null;
  if (!intOk(raw.revision) || !intOk(raw.epoch) || typeof raw.showUpdates !== "boolean") return null;
  if (!Array.isArray(raw.optedOut) || !raw.optedOut.every((id) => typeof id === "string" && BOT_ID.test(id))) return null;
  if (!Array.isArray(raw.requests) || !raw.requests.every((r) => r && typeof r.id === "string" && typeof r.hash === "string" && intOk(r.revision))) return null;
  if (!Array.isArray(raw.receipts) || !raw.receipts.every((r) => r && typeof r.id === "string")) return null;
  return {
    v: POLICY_VERSION,
    revision: raw.revision,
    epoch: raw.epoch,
    consent: { ...c },
    showUpdates: raw.showUpdates,
    optedOut: [...new Set(raw.optedOut)].sort(),
    requests: raw.requests.slice(-REQUESTS_MAX),
    receipts: raw.receipts.slice(-RECEIPTS_MAX),
    ...(typeof raw.createdAt === "string" && { createdAt: raw.createdAt }),
  };
}

/** Why an existing record can't be used: "unsupported" for a newer version, else "malformed". */
export function recoveryReason(raw) {
  if (raw && typeof raw === "object" && Number.isInteger(raw.v) && raw.v > POLICY_VERSION) return "unsupported";
  return "malformed";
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
  if (!intOk(change.expectedRevision)) throw new Error("Give expectedRevision: the revision this change was made against.");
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
    this.recovery = null;
    if (this.enabled) this.load();
  }

  // ── Disk ──
  load() {
    let text;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      // Only a record that was never written is migrated.
      if (error?.code === "ENOENT") {
        this.record = this.migrate();
        this.project();
        return;
      }
      return this.hold("unreadable");
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      return this.hold("malformed");
    }
    const record = normalizeRecord(raw);
    if (!record) return this.hold(recoveryReason(raw));
    this.record = record;
    this.recovery = null;
    // The record wins over whatever the projection says, including a write lost to a crash after the commit.
    this.project();
  }
  /** An existing record that can't be used: keep its bytes, hold learning and writes, and say so. */
  hold(reason) {
    this.record = null;
    this.recovery = { reason, at: new Date(this.now()).toISOString(), message: recoveryMessage(reason) };
    console.error("Learning policy:", this.recovery.message);
    // Older paths read the projection (Upkeep, a rollback build): never leave a stale on there.
    const settings = this.ws.state.settings;
    if (settings && settings.selfImprovement !== false) {
      settings.selfImprovement = false;
      try {
        this.ws.save?.();
      } catch {}
    }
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
    for (const bot of this.ws.state.bots ?? []) if (this.projectBot(bot)) moved = true;
    if (!moved) return;
    try {
      this.ws.save?.();
    } catch (error) {
      // The record is already committed; the next start projects it again.
      console.error("Learning policy projection:", error.message);
    }
  }

  /**
   * The projection of one agent, without saving: for every agent at start and write, and for a new or imported
   * agent before its first save, so a rollback build never reads its old defaults (learning on, reports on).
   * Answers whether anything moved. Held for recovery, a member's agent is still kept off.
   */
  projectBot(bot) {
    if (!this.enabled || !bot) return false;
    const r = this.record;
    if (!r && ownerBot(bot)) return false;
    const on = !!r && ownerBot(bot) && !r.optedOut.includes(bot.id);
    const report = !!r && ownerBot(bot) && r.showUpdates;
    const learning = { ...bot.learning };
    if (on) delete learning.on;
    else learning.on = false;
    if (report) delete learning.report;
    else learning.report = false;
    if (JSON.stringify(learning) === JSON.stringify(bot.learning ?? {})) return false;
    if (Object.keys(learning).length) bot.learning = learning;
    else delete bot.learning;
    return true;
  }
  /** The owner-only marker in snapshots (`revs.learningPolicy`): a mounted Learning screen reads the policy again when it moves. */
  get marker() {
    if (!this.enabled) return undefined;
    return this.record ? this.record.revision : -1;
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
    if (!this.record) return false; // held for recovery
    return ownerBot(this.bot(botId)) && hostAllows(this.record) && !this.record.optedOut.includes(botId);
  }
  /** The epoch moves on whenever learning turns off anywhere; a review started in an older epoch must not write. */
  get epoch() {
    return this.record?.epoch ?? 0;
  }
  /** Whether a learning update for this bot is shown (Feed, Ideas). Quiet by default. */
  showsUpdates(botId) {
    if (!this.enabled) return null;
    return !!this.record && ownerBot(this.bot(botId)) && this.record.showUpdates === true;
  }
  /** Records a learning update kept quiet, content-free: what kind and how many, never the text. */
  quietUpdate(botId, { kind, count = 1, changeIds = [] } = {}) {
    if (!this.enabled || !this.record || !BOT_ID.test(String(botId))) return null;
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
    const r = this.record ?? { consent: { state: "unset" }, optedOut: [], showUpdates: false };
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
    if (!this.record) return { v: POLICY_VERSION, available: false, recovery: { ...this.recovery } };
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
   * { requestId, expectedRevision, setup?: "yes"|"no"|"skip", botId?, learn?, showUpdates?, agent?: { botId, on } }.
   * Answers { applied, view, reason? }: applied false with reason "retry" (same request id), "answered"
   * (setup already answered on some device) or "conflict" (expectedRevision is not the current revision).
   */
  set(change) {
    if (!this.enabled) throw new Error("Learning settings aren't available on this computer yet.");
    if (!this.record) throw new Error(this.recovery.message);
    validateChange(change);
    const { requestId, expectedRevision, ...rest } = change;
    if (rest.setup === "skipped") rest.setup = "skip";
    const hash = hashOf(rest);
    const seen = this.record.requests.find((r) => r.id === requestId);
    if (seen) {
      if (seen.hash !== hash) throw new Error("That request id was already used for a different change.");
      return { applied: false, reason: "retry", revision: seen.revision, view: this.view() };
    }
    for (const id of [rest.agent?.botId, rest.botId]) {
      if (id === undefined) continue;
      const bot = this.bot(id);
      if (!bot) throw new Error("Unknown bot");
      if (!ownerBot(bot)) throw new Error("Learning applies only to the owner's agents.");
    }
    // A setup answer after another device's answer is "answered", whatever revision it was made against.
    if (rest.setup !== undefined && this.record.consent.state !== "unset") return { applied: false, reason: "answered", revision: this.record.revision, view: this.view() };
    if (expectedRevision !== this.record.revision) return { applied: false, reason: "conflict", revision: this.record.revision, view: this.view() };

    const now = this.now();
    const at = new Date(now).toISOString();
    const before = this.record;
    const wasOn = hostAllows(before);
    const next = this.next(now);
    const receipts = [];
    if (rest.setup !== undefined) {
      const state = rest.setup === "skip" ? "skipped" : rest.setup;
      next.consent = { state, at, source: "setup" };
      receipts.push({ kind: "setup", requestId, from: before.consent.state, to: state, ...(rest.botId && { botId: rest.botId }) });
      // Yes applies to the first agent too: an earlier opt-out of that agent is cleared.
      if (state === "yes" && rest.botId) next.optedOut = next.optedOut.filter((id) => id !== rest.botId);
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

    // Nothing changed (already so): nothing is written and the revision stays, so a retry answers the same.
    const changed = receipts.length > 0 || canonical(next.optedOut) !== canonical(before.optedOut);
    if (!changed) return { applied: true, revision: before.revision, view: this.view() };
    const isOn = hostAllows(next);
    if ((wasOn && !isOn) || agentOff) next.epoch += 1;
    next.receipts.push(...receipts.map((r) => this.receipt(now, { ...r, revision: next.revision, on: isOn })));
    next.receipts = next.receipts.slice(-RECEIPTS_MAX);
    next.requests.push({ id: requestId, hash, revision: next.revision, at });
    next.requests = next.requests.slice(-REQUESTS_MAX);
    // The commit point: the record with its receipts and the request id, in one atomic write.
    this.commit(next);
    this.project();
    // Every effective change reaches the local window and paired devices, through the snapshot's marker.
    try {
      this.ws.notify?.();
    } catch {}
    if (wasOn && !isOn) this.stopAll(now);
    else if (agentOff) this.stopBot(agentOff, now);
    const view = this.view();
    for (const listener of this.listeners) {
      try {
        listener(view);
      } catch {}
    }
    return { applied: true, revision: next.revision, view };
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
