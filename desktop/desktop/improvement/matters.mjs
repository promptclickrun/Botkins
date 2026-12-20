// Host runtime for the owner's private follow-up matters. Rows never enter ws.state,
// which is spread into snapshots and Link parts. Like Inbox to-dos they join the
// workspace only at the atomic save boundary (JSON or SQLite). Transitions run
// synchronously, so each is one serialized host transaction with compare-and-set on
// the matter revision. following.mjs wires the Link calls and tools, and follow-up-runner.mjs
// the scheduler, only while Following up is on: no timers or learning or outreach switch here.
//
// Every entry point re-authorizes the store's host and each bot a row involves (its
// assignee, the sender of its current alert and the sender of any reused delivery)
// before it reads, writes or returns a deduplicated row.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isPrivateChatOf } from "../continuity-guard.mjs";
import {
  access, applied, authorizedWork, command, compact, id, journalEntry, matterEvent, preflight, query, resolutionRecord, revision, time,
} from "./contract.mjs";
import {
  afterCheck, delivered as deliveredSchema, deliveryKey, due, editMatter, followingRows, matterKey, operationalMatter,
  privateMatter, recommendationContext, resolveDelivery,
} from "./follow-up.mjs";

export const MATTERS_FIELD = "improvementMatters";
const OWNER = "owner";
const WATCH_COMMANDS = new Set(["track", "snooze", "handle", "stop", "reassign", "linkGoal"]);
// Bounded detail caches, not a context window. Rows a matter still points at are kept.
// The delivery ledger (`sent`) is the durable dedupe identity and is never pruned.
const KEEP = { deliveries: 1000, sources: 2000, identities: 5000, receipts: 500, lifecycle: 2000, reminders: 500 };
// One watch's lifecycle for the owner's detail read: what changed, when, by which command.
const lifecycleRow = matterEvent.extend({ matterId: id });
const EVENT_OF = { snooze: "snoozed", handle: "handled", stop: "stopped", reassign: "reassigned" };
const UNAVAILABLE = "Private matter unavailable";

const identity = z.strictObject({ matterId: id, evidenceKey: id, eventKey: id, at: time });
// What one bot was host-verified to observe. Another bot never reuses or updates this row.
const source = z.strictObject({ sourceId: id, botId: id, matterId: id, sourceRevision: id, at: time });
const ledger = z.strictObject({ deliveryId: id, matterId: id, botId: id, key: z.string().min(1).max(2000), at: time });
const observation = z.strictObject({
  botId: id, sourceId: id, evidenceKey: id, eventKey: id, sourceRevision: id,
});
const watchFields = z.strictObject({ botId: id, sourceId: id, title: compact, next: compact, nextCheckAt: time });
const answer = z.strictObject({
  outcome: resolutionRecord.shape.outcome, summary: compact, expectedRevision: revision.optional(),
  // Only with outcome "remind": the exact time the person asked for.
  remindAt: time.optional(),
});
// An occurrence the person explicitly agreed to: the existing runner sends one reminder at `at`.
const reminderRow = z.strictObject({ matterId: id, jobId: id, reminderId: id, resolutionId: id, at: time });
const REMIND_MIN = 60_000;
const REMIND_MAX = 366 * 86_400_000;
const response = answer.extend({ resolutionId: id.optional(), at: time.optional() });
// Same shape as workspace.mjs clientMessageTag: a client-typed message's durable identity.
const clientMessageId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
// Marks of a message no person typed in this chat, or one that points somewhere else.
const NOT_A_REPLY = ["author", "from", "automatic", "taskResult", "taskUpdate", "taskTitle", "taskCardId", "agent",
  "also", "quote", "recipeEvent", "workflowRunId", "reaction"];

const refused = status => ({ version: 1, status });
const conflict = (reason, currentRevision) => ({ version: 1, status: "conflict", reason, currentRevision });
const terminal = m => m.state === "handled" || m.state === "stopped";
const senderOf = m => m.lastDeliveryOrigin?.deliveryId === m.lastDeliveryId ? m.lastDeliveryOrigin.botId : m.botId;
// The one order for "current" alert, context and resolution: newest first, then deliveryId.
// recommendationContext in follow-up.mjs sorts the same way.
const newestFirst = (a, b) => b.at - a.at || (a.deliveryId < b.deliveryId ? -1 : a.deliveryId > b.deliveryId ? 1 : 0);
const keep = (rows, limit, pinned) => rows.length <= limit ? rows : rows.filter((row, i) => i < limit || pinned(row));
const parsedRows = (rows, schema) => (Array.isArray(rows) ? rows : []).flatMap(row => {
  const parsed = schema.safeParse(row);
  return parsed.success ? [parsed.data] : [];
});

export class Matters {
  /** The scheduler's snapshot, replaced by every commit (see jobStore). */
  #snapshot;
  /** @param {{save?: (announce?: boolean) => void}} ws @param {unknown} saved
   * @param {{now?: () => number, keep?: Partial<typeof KEEP>}} [options] */
  constructor(ws, saved, { now = Date.now, keep: limits } = {}) {
    this.ws = ws;
    this.now = now;
    this.keep = { ...KEEP, ...limits };
    const data = saved && typeof saved === "object" && saved.version === 1 ? saved : {};
    // Host-local namespace for IDs. It never changes once rows exist, even if the Link server ID does.
    this.hostId = id.safeParse(data.hostId).success ? data.hostId : "host-" + randomUUID();
    const mine = row => row.hostId === this.hostId && row.person === OWNER;
    // Unsupported or foreign rows are dropped, never migrated as owner data.
    this.matters = uniqueBy(parsedRows(data.matters, privateMatter).filter(mine), m => [m.matterId, matterKey(m), m.job.jobId]);
    this.outcomes = uniqueBy(parsedRows(data.outcomes, operationalMatter).filter(mine)
      .filter(o => !this.matters.some(m => m.matterId === o.matterId)), o => [o.matterId]);
    this.identities = uniqueBy(parsedRows(data.identities, identity), i => [i.matterId, keyOf(this.hostId, i)]);
    this.sources = uniqueBy(parsedRows(data.sources, source), s => [JSON.stringify([s.sourceId, s.botId])]);
    this.deliveries = uniqueBy(parsedRows(data.deliveries, deliveredSchema).filter(mine), d => [d.deliveryId]).sort(newestFirst);
    const known = Array.isArray(data.sent) ? parsedRows(data.sent, ledger) : this.deliveries.map(entryOf);
    this.sent = uniqueBy(known, s => [s.deliveryId]).sort(newestFirst);
    this.receipts = uniqueBy(parsedRows(data.receipts, journalEntry).filter(e => e.hostId === this.hostId),
      e => [e.receipt.idempotencyKey]);
    this.lifecycle = parsedRows(data.lifecycle, lifecycleRow);
    this.reminders = parsedRows(data.reminders, reminderRow).filter(r => this.matters.some(m => m.matterId === r.matterId && m.job.jobId === r.jobId));
    // Saved with no rows once a device may address this host (see pinHost).
    this.pinned = data.pinned === true;
  }

  /**
   * Keep this host ID across restarts before the first row exists, so a change a device
   * queued offline against it still reaches this host. Workspace calls it while Following up is on.
   */
  pinHost() {
    if (this.pinned) return;
    this.pinned = true;
    this.ws?.save?.(false);
  }

  /** One matter's lifecycle, oldest first. */
  events(matterId) {
    return this.lifecycle.filter(e => e.matterId === matterId).map(({ matterId: _, ...e }) => e).reverse();
  }

  #event(matterId, kind, extra = {}) {
    this.lifecycle.unshift(lifecycleRow.parse({ matterId, at: this.now(), kind, ...extra }));
  }

  persisted() {
    const { hostId, matters, outcomes, identities, sources, deliveries, sent, receipts, lifecycle, reminders, pinned } = this;
    const any = [matters, outcomes, identities, sources, deliveries, sent, receipts].some(rows => rows.length);
    if (!any && !pinned) return {};
    return { [MATTERS_FIELD]: { version: 1, hostId, matters, outcomes, identities, sources, deliveries, sent, receipts, lifecycle,
      ...(reminders.length && { reminders }), ...(pinned && { pinned }) } };
  }

  // One transaction: apply in memory, save, or restore every collection.
  commit(change) {
    const before = this.rows();
    try {
      const result = change();
      this.prune();
      this.ws?.save?.(false);
      return result;
    } catch (error) {
      Object.assign(this, before);
      throw error;
    } finally {
      this.#snapshot = undefined;
    }
  }

  /**
   * The store FollowUpJobs (follow-up-jobs.mjs) runs on. snapshot() is the same frozen object until
   * the next commit. transact(change) applies the scheduler's draft in one commit: the next check,
   * the source revision the assignee observed, the delivery receipt and its owner-only post, then
   * tells the owner's windows and devices. `guard(row)` rechecks a decided row's source just before
   * the commit. `post(delivery)` returns null when there is no private chat for it, else a function
   * that applies the post inside the commit and returns its undo for a failed save.
   * @param {{post: (delivery: object) => (null | (() => () => void)), guard: (row: object) => boolean}} hooks
   */
  jobStore({ post, guard }) {
    const snapshot = () => this.#snapshot ??= Object.freeze({
      version: 1, hostId: this.hostId, matters: structuredClone(this.matters),
      // One source row per watch: the assignee's own, else the observation it was handed over from.
      sources: this.matters.flatMap((m) => {
        const rows = this.sources.filter((s) => s.sourceId === m.sourceId && s.matterId === m.matterId);
        const s = rows.find((row) => row.botId === m.botId) ?? rows[0];
        return s ? [{ ...s }] : [];
      }),
      deliveries: structuredClone(this.deliveries),
    });
    const transact = (change) => {
      const base = snapshot();
      const draft = structuredClone(base);
      const staged = [];
      const changed = change(draft, (delivery) => {
        const key = deliveryKey(delivery);
        if (this.sent.some((s) => s.deliveryId === delivery.deliveryId || s.key === key)) return false;
        staged.push(delivery.deliveryId);
        return delivery.deliveryId;
      });
      if (!changed || base !== this.#snapshot) return false;
      const rows = draft.matters.filter((row) => {
        const current = this.matters.find((m) => m.matterId === row.matterId);
        return current && JSON.stringify(current) !== JSON.stringify(row);
      });
      // Recheck just before the commit, after every await: a decided result needs its exact source.
      if (rows.some((row) => !guard(row))) return false;
      const deliveries = staged.map((deliveryId) => deliveredSchema.parse(draft.deliveries.find((row) => row.deliveryId === deliveryId)));
      const posts = deliveries.map((d) => post(structuredClone(d)));
      if (posts.some((p) => !p)) return false;
      const undo = [];
      try {
        this.commit(() => {
          for (const row of rows) {
            const current = this.matters.find((m) => m.matterId === row.matterId);
            this.put(row);
            if (row.state === "handled" && current.state !== "handled") this.#event(row.matterId, "handled");
          }
          for (const s of draft.sources) {
            const m = this.matters.find((row) => row.matterId === s.matterId);
            if (m?.botId !== s.botId) continue;
            this.sources = this.sources.map((row) => row.sourceId === s.sourceId && row.botId === s.botId && row.matterId === s.matterId
              ? { ...row, sourceRevision: s.sourceRevision, at: s.at } : row);
          }
          for (const d of deliveries) {
            this.sent = [entryOf(d), ...this.sent].sort(newestFirst);
            this.deliveries = [d, ...this.deliveries].sort(newestFirst);
          }
          // The posts join the same save. A failed save takes them back with the store's rows.
          for (const apply of posts) undo.push(apply());
        });
      } catch (error) {
        for (const back of undo.reverse()) back();
        throw error;
      }
      // Only now, after the save, tell the owner's windows and devices.
      this.ws?.save?.();
      return true;
    };
    return { snapshot, transact };
  }

  rows() {
    const { matters, outcomes, identities, sources, deliveries, sent, receipts, lifecycle, reminders } = this;
    return structuredClone({ matters, outcomes, identities, sources, deliveries, sent, receipts, lifecycle, reminders });
  }

  prune() {
    const live = new Set([...this.matters, ...this.outcomes].map(m => m.matterId));
    const told = new Set([...this.matters, ...this.outcomes].map(m => m.lastDeliveryId).filter(Boolean));
    const watched = new Set(this.matters.map(m => m.sourceId));
    this.deliveries = keep(this.deliveries, this.keep.deliveries, d => told.has(d.deliveryId));
    this.sources = keep(this.sources, this.keep.sources, s => watched.has(s.sourceId));
    this.identities = keep(this.identities, this.keep.identities, i => live.has(i.matterId));
    this.receipts = this.receipts.slice(0, this.keep.receipts);
    this.lifecycle = keep(this.lifecycle, this.keep.lifecycle, e => live.has(e.matterId));
    this.reminders = this.reminders.filter(r => this.matters.some(m => m.matterId === r.matterId && m.job.jobId === r.jobId && m.job.nextCheckAt !== null))
      .slice(0, this.keep.reminders);
  }

  /**
   * The occurrence FollowUpJobs may send for this job now: the newest reminder the person asked
   * for that is due. Stable for the same state, so a retry is the same occurrence.
   */
  agreedReminder(subject, now) {
    const r = this.reminders.find(row => row.matterId === subject?.matterId && row.jobId === subject?.jobId && row.at <= now);
    return r && { hostId: this.hostId, person: OWNER, matterId: r.matterId, jobId: r.jobId, reminderId: r.reminderId, at: r.at };
  }

  /** Background work for the owner's own bots on this host. Never a member's bot or chat. */
  ownerWork() {
    const ownerBotIds = (this.ws?.state?.bots ?? []).filter(bot => !bot.createdBy).map(bot => bot.id);
    return { hostId: this.hostId, principal: { kind: OWNER }, privateContext: true, ownerBotIds };
  }

  /** The context may act for this bot on this store's host. */
  may(ctx, botId) {
    return authorizedWork(ctx, this.hostId, botId);
  }

  /** The context may see this row: its assignee and the sender of its current alert. */
  visible(ctx, m) {
    return this.may(ctx, m.botId) && this.may(ctx, senderOf(m));
  }

  matter(matterId) {
    return this.matters.find(m => m.matterId === matterId) ?? this.outcomes.find(o => o.matterId === matterId);
  }

  /** Writes a matter row in place, wherever it lives. */
  put(next) {
    const at = this.matters.findIndex(m => m.matterId === next.matterId);
    if (at >= 0) this.matters[at] = privateMatter.parse(next);
    else {
      const other = this.outcomes.findIndex(o => o.matterId === next.matterId);
      const row = operationalMatter.parse(next);
      if (other >= 0) this.outcomes[other] = row;
      else this.outcomes.unshift(row);
    }
  }

  // Evidence identity --------------------------------------------------------------

  /**
   * Host evidence about an underlying event. A new copy, receipt or wording with the same
   * evidenceKey and eventKey joins the same matter. Nothing here creates a watch or alert.
   * Returns the matter ID and how the fresh evidence compares, for the agent to judge.
   * @param {import('./contract.mjs').WorkContext} work @param {unknown} input
   */
  observe(work, input) {
    const o = observation.parse(input);
    if (!this.may(work, o.botId)) throw new Error(UNAVAILABLE);
    const key = keyOf(this.hostId, o);
    const known = this.identities.find(i => keyOf(this.hostId, i) === key);
    const claimed = this.sources.find(s => s.sourceId === o.sourceId && s.botId === o.botId);
    // A source is one event's evidence. It never moves to another event or evidence namespace.
    if (claimed && claimed.matterId !== known?.matterId) throw new Error("Source belongs to another matter");
    const matterId = known?.matterId ?? "matter-" + randomUUID();
    const at = this.now();
    // Only this bot's own source row changes; an existing identity is never rewritten.
    if (claimed?.sourceRevision !== o.sourceRevision) this.commit(() => {
      if (!known) this.identities = [{ matterId, evidenceKey: o.evidenceKey, eventKey: o.eventKey, at }, ...this.identities];
      this.sources = [{ sourceId: o.sourceId, botId: o.botId, matterId, sourceRevision: o.sourceRevision, at },
        ...this.sources.filter(s => s !== claimed)];
    });
    return { matterId, assessment: this.assess(work, o.botId, matterId, o.sourceRevision) };
  }

  /**
   * What changed since this bot last told the person, and since their answer. Context,
   * not a veto: no field blocks a send, and one resolution never bans the matter. Only
   * this bot's own alerts and answers; watch state only when the context may see the watch.
   * @param {import('./contract.mjs').WorkContext} work
   */
  assess(work, botId, matterId, sourceRevision) {
    if (!this.may(work, botId) || !id.safeParse(sourceRevision).success) return null;
    const m = this.matter(matterId);
    const watch = m && "job" in m && this.visible(work, m) ? m : null;
    const told = this.deliveries.find(d => d.matterId === matterId && d.botId === botId) ?? null;
    const answers = m ? journalOf(m).filter(e => e.botId === botId).map(e => e.response) : [];
    const answered = told && answers.findLast(r => r.deliveryId === told.deliveryId);
    const latest = answers.at(-1) ?? null;
    return {
      matterId,
      tracked: !!watch,
      state: watch ? watch.state : null,
      nextCheckAt: watch ? watch.job.nextCheckAt : null,
      lastCommunicated: told && {
        deliveryId: told.deliveryId, at: told.at, sourceRevision: told.sourceRevision,
        fact: told.fact, action: told.action, reAlertWhen: told.reAlertWhen,
      },
      resolution: answered ? brief(answered) : null,
      priorResolution: !answered && latest ? brief(latest) : null,
      changedSinceCommunicated: !told || told.sourceRevision !== sourceRevision,
      changedSinceResolution: latest ? latest.sourceRevision !== sourceRevision : null,
    };
  }

  // Watches (owner devices through Link, and the agent's own commitments) ----------

  /** @param {import('./contract.mjs').HostContext & {authorizedGoalIds?: string[]}} ctx @param {unknown} input */
  mutate(ctx, input) {
    const status = access(ctx, input);
    if (status !== "ok") return refused(status);
    if (ctx.hostId !== this.hostId) return refused("wrong-host");
    const cmd = command.parse(input);
    if (!WATCH_COMMANDS.has(cmd.type)) return refused("unsupported");
    const prior = this.receipts.find(e => e.receipt.idempotencyKey === cmd.idempotencyKey);
    if (prior) {
      // A replay returns its acknowledgement only to a context that may still see the row.
      const row = this.matter(prior.receipt.targetId);
      if (!row || !this.visible(ctx, row)) return refused("not-found");
      const plan = preflight(ctx, input, row.revision, prior);
      return plan.kind === "return" ? plan.result : refused("invalid");
    }
    // The owner may give evidence any bot they authorize observed to the watch's assignee.
    const target = cmd.type === "track" ? this.trackTarget(ctx, cmd.sourceId, cmd.botId, false)
      : this.matters.find(m => m.matterId === cmd.matterId);
    if (target === null || (cmd.type !== "track" && !target)) return refused("not-found");
    // Another bot's watch or alert is not disclosed: no state, revision or receipt.
    if (target && !target.unseen && !this.visible(ctx, target)) return refused("not-found");
    // A new watch addresses revision 0 even when the event already has an alert outcome.
    const watched = !!target && "job" in target;
    const current = target && (cmd.type !== "track" || watched) ? target.revision : 0;
    if (cmd.type === "track" && watched && terminal(target)) return conflict("terminal", current);
    const plan = preflight(ctx, input, current, undefined);
    if (plan.kind === "return") return plan.result;
    if (cmd.type === "track") {
      const created = this.watch(target, cmd, target.source);
      const entry = applied({ ...plan, revision: created.revision }, created.matterId);
      return this.commit(() => {
        this.adopt(created);
        this.receipts.unshift(entry);
        this.#event(created.matterId, "tracked", { botId: created.botId, nextCheckAt: created.job.nextCheckAt });
        return entry.receipt;
      });
    }
    let next;
    try {
      next = editMatter(structuredClone(target), cmd, ctx);
    } catch (error) {
      const message = String(error?.message);
      if (message === "Terminal watch") return conflict("terminal", current);
      if (message === "Revision conflict") return conflict("revision", current);
      return refused("forbidden");
    }
    const entry = applied(plan, next.matterId);
    return this.commit(() => {
      this.put(next);
      this.receipts.unshift(entry);
      // A later snooze, stop or handled from the owner replaces any reminder they asked for.
      if (cmd.type === "snooze" || cmd.type === "stop" || cmd.type === "handle") this.reminders = this.reminders.filter(r => r.matterId !== next.matterId);
      if (cmd.type === "linkGoal") this.#event(next.matterId, cmd.goalId ? "linked" : "unlinked", cmd.goalId ? { goalId: cmd.goalId } : {});
      else this.#event(next.matterId, EVENT_OF[cmd.type], {
        ...(cmd.type === "reassign" && { botId: cmd.botId }), ...(cmd.type === "snooze" && { nextCheckAt: cmd.nextCheckAt }),
      });
      return entry.receipt;
    });
  }

  /**
   * The agent's own commitment, from verified work context. A duplicate request for the
   * same event returns the existing watch: no second row, job or reminder.
   * @param {import('./contract.mjs').WorkContext} work @param {unknown} input
   */
  track(work, input) {
    const fields = watchFields.parse(input);
    if (!this.may(work, fields.botId)) throw new Error(UNAVAILABLE);
    // An agent's commitment uses only evidence the host saw that same bot observe.
    const target = this.trackTarget(work, fields.sourceId, fields.botId, true);
    if (target === null || (!target.unseen && !this.visible(work, target))) throw new Error(UNAVAILABLE);
    if ("job" in target) return { matter: this.view(work, target), created: false };
    const created = this.watch(target, fields, target.source);
    return this.commit(() => {
      this.adopt(created);
      this.#event(created.matterId, "committed", { botId: created.botId, nextCheckAt: created.job.nextCheckAt });
      return { matter: this.view(work, created), created: true };
    });
  }

  /**
   * The source row the context may use, then its matter. The assignee's own observation
   * wins. Otherwise the owner may hand over another bot's, only when every such row is the
   * same event. null: none, or ambiguous. {unseen}: no watch or alert yet.
   */
  trackTarget(ctx, sourceId, botId, ownOnly) {
    const rows = this.sources.filter(s => s.sourceId === sourceId && this.may(ctx, s.botId));
    const own = rows.find(row => row.botId === botId);
    const events = new Set(rows.map(row => row.matterId));
    const s = own ?? (ownOnly || events.size !== 1 ? undefined : rows[0]);
    if (!s) return null;
    const m = this.matter(s.matterId);
    return m ? Object.assign(structuredClone(m), { source: s }) : { matterId: s.matterId, revision: 0, unseen: true, source: s };
  }

  /** A watch as the caller may see it: no evidence keys, and only answers to alerts it may see. */
  view(ctx, m) {
    const { matterId, revision, botId, title, next, state, checkPending, sourceId, sourceRevision } = m;
    return { matterId, revision, botId, title, next, state, checkPending, nextCheckAt: m.job.nextCheckAt, sourceId,
      sourceRevision, history: journalOf(m).filter(e => this.may(ctx, e.botId)).map(e => e.response) };
  }

  // A watch adopts the operational outcome of the same event: one identity and history.
  watch(target, fields, s) {
    const ident = this.identities.find(i => i.matterId === s.matterId);
    const { source: _, ...rest } = target ?? {};
    const outcome = target && !target.unseen ? rest : null;
    return privateMatter.parse({
      version: 1, hostId: this.hostId, person: OWNER, botId: fields.botId, matterId: s.matterId,
      revision: (outcome?.revision ?? 0) + 1, lastDeliveryId: outcome?.lastDeliveryId ?? null,
      resolution: outcome?.resolution ?? null,
      // The alert keeps its sender: a reply binds to whoever delivered it, not the new assignee.
      ...(outcome?.lastDeliveryId && { lastDeliveryOrigin: { deliveryId: outcome.lastDeliveryId, botId: senderOf(outcome) } }),
      ...(outcome?.resolution && { resolutionJournal: journalOf(outcome) }),
      sourceId: s.sourceId, evidenceKey: ident.evidenceKey, eventKey: ident.eventKey, sourceRevision: s.sourceRevision,
      title: fields.title, next: fields.next, state: "pending", checkPending: false,
      job: { jobId: "follow-up-" + s.matterId, nextCheckAt: fields.nextCheckAt },
      projection: { projectionId: "following-" + randomUUID(), visibility: "private" },
    });
  }

  adopt(created) {
    this.outcomes = this.outcomes.filter(o => o.matterId !== created.matterId);
    this.matters.unshift(created);
  }

  /** The owner's private Following up rows. No evidence, journal or source keys. */
  following(ctx) {
    if (ctx?.hostId !== this.hostId) return [];
    return followingRows(this.matters.filter(m => this.visible(ctx, m)), ctx);
  }

  /** One matter's detail for the owner device: source and the answers to alerts it may see. */
  read(ctx, input) {
    const status = access(ctx, input);
    if (status !== "ok") return refused(status);
    if (ctx.hostId !== this.hostId) return refused("wrong-host");
    const q = query.parse(input);
    if (q.type !== "matter") return refused("unsupported");
    const m = this.matters.find(row => row.matterId === q.matterId);
    if (!m || !this.visible(ctx, m)) return refused("not-found");
    return {
      version: 1, hostId: this.hostId, type: "matter", matterId: m.matterId, revision: m.revision,
      sourceId: m.sourceId, sourceRevision: m.sourceRevision,
      history: journalOf(m).filter(e => this.may(ctx, e.botId)).map(e => e.response),
      events: this.events(m.matterId).filter(e => !e.botId || this.may(ctx, e.botId)),
    };
  }

  // Checks on the existing schedule ------------------------------------------------

  due(now = this.now()) {
    return due(this.matters, now).map(m => structuredClone(m));
  }

  /**
   * Result of a check started from `snapshot`. A concurrent stop, snooze, reassignment or
   * reply wins over a late result. A partial or failed source leaves the check pending.
   */
  finishCheck(snapshot, result) {
    const current = this.matters.find(m => m.matterId === snapshot?.matterId);
    if (!current) return { applied: false, reason: "not-found" };
    let next;
    try {
      next = afterCheck(snapshot, result, current);
    } catch (error) {
      const message = String(error?.message);
      return { applied: false, reason: message === "Terminal watch" ? "terminal" : message === "Revision conflict" ? "revision" : "invalid" };
    }
    return this.commit(() => {
      // Only the assignee's own observation of this exact event; otherwise just the watch changes.
      if (next.sourceRevision !== current.sourceRevision) this.sources = this.sources.map(s =>
        s.sourceId === next.sourceId && s.botId === next.botId && s.matterId === next.matterId ? { ...s, sourceRevision: next.sourceRevision, at: this.now() } : s);
      this.put(next);
      return { applied: true, matter: next };
    });
  }

  // Deliveries and replies ---------------------------------------------------------

  /**
   * What the person actually saw. Use the proactive run ID as deliveryId so a reply in that
   * chat binds to it. An exact retry (same deliveryId, or deliveryKey) records nothing new,
   * even after its detail has left the cache. The newest delivery (newestFirst) is current,
   * whatever order they arrive in.
   * @param {import('./contract.mjs').WorkContext} work @param {unknown} input
   */
  recordDelivery(work, input) {
    const d = deliveredSchema.parse(input);
    if (d.hostId !== this.hostId || !this.may(work, d.botId)) throw new Error(UNAVAILABLE);
    if (!this.identities.some(i => i.matterId === d.matterId)) throw new Error("Unknown matter");
    const m = this.matter(d.matterId);
    if (m && !this.visible(work, m)) throw new Error(UNAVAILABLE);
    const key = deliveryKey(d);
    const same = this.sent.find(s => s.deliveryId === d.deliveryId);
    if (same) {
      if (same.key !== key || same.botId !== d.botId || same.matterId !== d.matterId) throw new Error("Delivery ID conflict");
      return { recorded: false, delivery: this.detail(work, same) };
    }
    const retry = this.sent.find(s => s.key === key);
    if (retry) return { recorded: false, delivery: this.detail(work, retry) };
    const newest = this.sent.find(s => s.matterId === d.matterId);
    const current = !newest || newestFirst(entryOf(d), newest) < 0;
    return this.commit(() => {
      this.sent = [entryOf(d), ...this.sent].sort(newestFirst);
      this.deliveries = [d, ...this.deliveries].sort(newestFirst);
      if (current) {
        const base = m ? structuredClone(m) : {
          version: 1, hostId: d.hostId, person: OWNER, botId: d.botId, matterId: d.matterId, revision: 0,
          lastDeliveryId: null, resolution: null,
        };
        // Pin an earlier answer to its own sender before the new alert changes the sender.
        if (base.resolution && !base.resolutionJournal) base.resolutionJournal = journalOf(base);
        this.put({ ...base, revision: base.revision + 1, lastDeliveryId: d.deliveryId,
          lastDeliveryOrigin: { deliveryId: d.deliveryId, botId: d.botId } });
      }
      return { recorded: true, current, delivery: structuredClone(d) };
    });
  }

  /** A cached delivery's detail, only for a context that may act for its sender. */
  detail(work, entry) {
    if (!this.may(work, entry.botId)) return null;
    const d = this.deliveries.find(row => row.deliveryId === entry.deliveryId);
    return d ? structuredClone(d) : null;
  }

  /**
   * The alert a chat message answers, or null. Fails closed: only a client-typed message
   * from the owner in their own one-to-one chat with the alert's bot, sent directly after
   * that alert and not before it was delivered. A quote, another sender, an automatic or task
   * message, a shared chat or anything between the alert and the reply binds to nothing.
   */
  replyTarget(chat, index) {
    const message = chat?.messages?.[index];
    const alert = index > 0 ? chat.messages[index - 1] : null;
    if (!message || !this.ownersOwn(chat) || message.role !== "user" || !clientMessageId.safeParse(message.clientMessageId).success ||
        !Number.isSafeInteger(message.time) || NOT_A_REPLY.some(field => message[field] !== undefined)) return null;
    if (!alert || alert.role !== "assistant" || typeof alert.proactiveRunId !== "string") return null;
    const d = this.deliveries.find(row => row.deliveryId === alert.proactiveRunId);
    if (!d || d.botId !== chat.botId || message.time < d.at) return null;
    return d;
  }

  // continuity-guard's private-chat rule (unknown or malformed audiences fail closed), plus a
  // one-to-one chat the workspace actually holds.
  ownersOwn(chat) {
    if (!chat || typeof chat.id !== "string" || typeof chat.botId !== "string" || chat.group || chat.botIds?.length ||
        chat.isolated || chat.workflowId) return false;
    const chats = this.ws?.state?.chats;
    if (chats && !chats.includes(chat)) return false;
    return isPrivateChatOf(this.ws, chat, OWNER);
  }

  /**
   * Record the person's answer to one exact alert. A replay of the same resolutionId is a
   * no-op; a reply to a superseded alert, from the wrong sender, or dated before the alert
   * is refused.
   * @param {import('./contract.mjs').WorkContext} work
   */
  resolve(work, deliveryId, input) {
    const given = response.parse(input);
    const d = this.deliveries.find(row => row.deliveryId === deliveryId);
    const m = d && this.matter(d.matterId);
    if (!d || !m || !this.may(work, d.botId) || !this.visible(work, m)) return { applied: false, reason: "not-found" };
    const at = given.at ?? this.now();
    if (at < d.at) return { applied: false, reason: "chronology" };
    // A reminder is claimed only when it is scheduled: an explicit time on a live watch.
    const remind = given.outcome === "remind";
    if (remind !== (given.remindAt !== undefined)) return { applied: false, reason: "remind-time" };
    if (remind && (!("job" in m) || terminal(m) || given.remindAt < this.now() + REMIND_MIN || given.remindAt > this.now() + REMIND_MAX)) {
      return { applied: false, reason: "not-scheduled" };
    }
    const record = resolutionRecord.parse({
      resolutionId: given.resolutionId ?? "resolution-" + randomUUID(), matterId: d.matterId, deliveryId,
      sourceRevision: d.sourceRevision, at, outcome: given.outcome, summary: given.summary,
    });
    let next;
    try {
      next = resolveDelivery(structuredClone(m), d, record, { ...work, expectedRevision: given.expectedRevision ?? m.revision });
    } catch (error) {
      return { applied: false, reason: reasonOf(error) };
    }
    if (next.revision === m.revision) return { applied: true, replay: true, resolution: record };
    if (remind) next = { ...next, job: { ...next.job, nextCheckAt: Math.min(next.job.nextCheckAt ?? Infinity, given.remindAt) } };
    return this.commit(() => {
      this.put(next);
      // The newest answer to this matter supersedes any reminder asked for earlier; only "remind" adds one.
      this.reminders = this.reminders.filter(r => r.matterId !== next.matterId);
      if (remind) this.reminders.unshift(reminderRow.parse({ matterId: next.matterId, jobId: next.job.jobId,
        reminderId: "remind-" + record.resolutionId, resolutionId: record.resolutionId, at: given.remindAt }));
      return { applied: true, replay: false, resolution: record, ...(remind && { remindAt: given.remindAt }) };
    });
  }

  /**
   * A chat reply, bound to its original alert. The message's clientMessageId and time are
   * the answer's identity and time, so every retry of the same message is the same answer.
   */
  resolveReply(work, chat, index, input) {
    const given = answer.parse(input);
    const d = this.replyTarget(chat, index);
    if (!d) return { applied: false, reason: "not-found" };
    const message = chat.messages[index];
    return this.resolve(work, d.deliveryId, {
      ...given, resolutionId: "reply-" + chat.id + "-" + message.clientMessageId, at: message.time,
    });
  }

  /**
   * The bot's follow_up_answer tool (following.mjs) in the private owner turn started by the
   * reply passes that turn's run. Its starting message is the reply.
   */
  answerTurn(work, chat, runId, input) {
    const index = chat?.messages?.findIndex(m => m.role === "user" && m.runId === runId) ?? -1;
    return index < 0 ? { applied: false, reason: "not-found" } : this.resolveReply(work, chat, index, input);
  }

  /** Recent delivered recommendations for one bot, newest first, with their latest answers. */
  context(work, botId, limit, matterId) {
    return recommendationContext(work, botId, this.deliveries, [...this.matters, ...this.outcomes], limit, matterId);
  }
}

function entryOf(d) {
  return { deliveryId: d.deliveryId, matterId: d.matterId, botId: d.botId, key: deliveryKey(d), at: d.at };
}

function brief(r) {
  return { deliveryId: r.deliveryId, sourceRevision: r.sourceRevision, at: r.at, outcome: r.outcome, summary: r.summary };
}

function journalOf(m) {
  return m.resolutionJournal ?? (m.resolution ? [{ botId: senderOf(m), response: m.resolution }] : []);
}

function keyOf(hostId, row) {
  return matterKey({ hostId, person: OWNER, evidenceKey: row.evidenceKey, eventKey: row.eventKey });
}

function reasonOf(error) {
  const message = String(error?.message);
  return {
    "Revision conflict": "revision", "Superseded delivery": "superseded", "Unmatched sender": "sender",
    "Stale response": "stale", "Resolution ID conflict": "key-reuse", "Unmatched response": "unmatched",
  }[message] ?? "forbidden";
}

// Keep the first (newest) row for each identity.
function uniqueBy(rows, keys) {
  const seen = new Set();
  return rows.filter(row => {
    const ids = keys(row).map((key, i) => i + ":" + key);
    if (ids.some(key => seen.has(key))) return false;
    for (const key of ids) seen.add(key);
    return true;
  });
}
