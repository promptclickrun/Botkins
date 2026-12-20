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
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./atomic-write.mjs";
// The write rules, shared byte for byte with the phone's dev mock (mobile/link-host/learning-rules.mjs).
import { BOT_ID, CONSENT_STATES, POLICY_VERSION, REQUESTS_MAX, SETUP_ANSWERS, canonical, decide, hostAllows, intOk, normalizeFields, ownerBot, validateChange } from "./link/learning-rules.mjs";
export { CONSENT_STATES, POLICY_VERSION, SETUP_ANSWERS, canonical, hostAllows, ownerBot, validateChange };

export const LEARNING_POLICY_CAP = "learning-policy-v1";
export const RECEIPT_KINDS = Object.freeze(["migrate", "setup", "learn", "showUpdates", "agent", "quiet-update"]);
export const UPGRADE_REQUIRED = "Update Botkins on this device to change learning.";
export const RECOVERY_REASONS = Object.freeze(["unreadable", "malformed", "unsupported"]);
export const recoveryMessage = (reason) =>
  "Learning is paused: this computer's learning record " + (reason === "unsupported" ? "is from a newer Botkins. Update Botkins on this computer." : reason === "unreadable" ? "can't be read. Check the data folder's permissions." : "is damaged. Restore learning/policy.json from a backup.") + " Nothing was changed.";
const RECEIPTS_MAX = 500;

export const learningPolicyEnabled = (env = process.env) => env?.BOTKINS_ENABLE_LEARNING_POLICY === "1";


function fresh(now) {
  return { v: POLICY_VERSION, revision: 0, epoch: 0, consent: { state: "unset" }, showUpdates: false, optedOut: [], fields: {}, floor: 0, requests: [], receipts: [], createdAt: new Date(now).toISOString() };
}

/** Reads a saved v1 record strictly, or null when any field is not what this version writes. */
export function normalizeRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.v !== POLICY_VERSION) return null;
  const c = raw.consent;
  if (!c || typeof c !== "object" || !CONSENT_STATES.includes(c.state) || (c.state === "legacy" && typeof c.legacyOn !== "boolean")) return null;
  if (!intOk(raw.revision) || !intOk(raw.epoch) || typeof raw.showUpdates !== "boolean") return null;
  if (!Array.isArray(raw.optedOut) || !raw.optedOut.every((id) => typeof id === "string" && BOT_ID.test(id))) return null;
  if (!Array.isArray(raw.requests) || !raw.requests.every((r) => r && typeof r.id === "string" && typeof r.hash === "string" && intOk(r.revision))) return null;
  if (!Array.isArray(raw.receipts) || !raw.receipts.every((r) => r && typeof r.id === "string")) return null;
  // Per-field revisions (learning-rules.mjs decide). A record from before them has none: its history is unknown,
  // so every field reads as changed at the revision the record had then (`floor`), never at 0.
  const fields = normalizeFields(raw.fields);
  if (!fields) return null;
  if (raw.floor !== undefined && (!intOk(raw.floor) || raw.floor > raw.revision)) return null;
  const floor = raw.floor ?? (raw.fields === undefined ? raw.revision : 0);
  return {
    v: POLICY_VERSION,
    revision: raw.revision,
    epoch: raw.epoch,
    consent: { ...c },
    showUpdates: raw.showUpdates,
    optedOut: [...new Set(raw.optedOut)].sort(),
    fields,
    floor,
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
    // The owner-only marker reads -1, so open Learning screens read the view again and show the recovery.
    const settings = this.ws.state.settings;
    if (settings && (settings.selfImprovement !== false || settings.learningRevision !== -1)) {
      settings.selfImprovement = false;
      settings.learningRevision = -1;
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
    // The one owner-only marker devices watch (`settings.learningRevision`): it moves with every applied change, and
    // reaches the local window, remote desktops (remotehosts snapshotOf), Unified and phones with the settings.
    // A member's settings never carry it (team.mjs MEMBER_PREFERENCE_FIELDS).
    if (settings && settings.learningRevision !== r.revision) {
      settings.learningRevision = r.revision;
      moved = true;
    }
    for (const bot of this.ws.state.bots ?? []) if (this.projectBot(bot)) moved = true;
    if (!moved) return false;
    try {
      // A workspace save also tells the window and paired devices (Workspace.save notifies).
      this.ws.save?.();
      return true;
    } catch (error) {
      // The record is already committed; the next start projects it again.
      console.error("Learning policy projection:", error.message);
      return false;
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
  next(now) {
    const r = this.record;
    return { ...r, consent: { ...r.consent }, optedOut: [...r.optedOut], fields: { ...r.fields }, requests: [...r.requests], receipts: [...r.receipts], updatedAt: new Date(now).toISOString() };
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
    const decision = decide(this.record, change, this.ws.state.bots ?? []);
    if (decision.kind === "retry") return { applied: false, reason: "retry", revision: decision.revision, view: this.view() };
    if (decision.kind === "answered") return { applied: false, reason: "answered", revision: this.record.revision, view: this.view() };
    if (decision.kind === "conflict") return { applied: false, reason: "conflict", revision: this.record.revision, view: this.view() };
    // Nothing changed (already so): nothing is written and the revision stays, so a retry answers the same.
    if (decision.kind === "noop") return { applied: true, revision: this.record.revision, view: this.view() };

    const now = this.now();
    const at = new Date(now).toISOString();
    const before = this.record;
    const wasOn = hostAllows(before);
    const next = { ...this.next(now), ...decision.next, receipts: [...before.receipts], updatedAt: at };
    if (next.consent.state !== before.consent.state) next.consent = { ...next.consent, at };
    const isOn = hostAllows(next);
    const agentOff = decision.changes.find((c) => c.kind === "agent" && c.to === false)?.botId ?? null;
    if ((wasOn && !isOn) || agentOff) next.epoch += 1;
    next.receipts.push(...decision.changes.filter((c) => !c.silent).map((c) => this.receipt(now, { ...c, requestId: change.requestId, revision: next.revision, on: isOn })));
    next.receipts = next.receipts.slice(-RECEIPTS_MAX);
    next.requests = next.requests.map((r) => (r.id === change.requestId && !r.at ? { ...r, at } : r));
    // The commit point: the record with its receipts and the request id, in one atomic write.
    this.commit(next);
    // Every effective change reaches the local window and paired devices once, through the snapshot's marker:
    // the projection's save tells them, or a notify does when nothing was saved.
    if (!this.project()) {
      try {
        this.ws.notify?.();
      } catch {}
    }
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
