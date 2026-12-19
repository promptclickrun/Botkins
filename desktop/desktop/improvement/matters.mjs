// Host runtime for the owner's private follow-up matters. Rows never enter ws.state,
// which is spread into snapshots and Link parts. Like Inbox to-dos they join the
// workspace only at the atomic save boundary (JSON or SQLite). Transitions run
// synchronously, so each is one serialized host transaction with compare-and-set on
// the matter revision. Inert until integration wires Link calls, tools and the
// scheduler: no timers, no RPC registration and no learning or outreach switch here.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  access, applied, authorizedWork, command, compact, id, journalEntry, preflight, query, resolutionRecord, revision, time,
} from "./contract.mjs";
import {
  afterCheck, delivered as deliveredSchema, deliveryKey, due, editMatter, followingRows, matterKey, operationalMatter,
  privateMatter, recommendationContext, resolveDelivery,
} from "./follow-up.mjs";

export const MATTERS_FIELD = "improvementMatters";
const OWNER = "owner";
const WATCH_COMMANDS = new Set(["track", "snooze", "handle", "stop", "reassign", "linkGoal"]);
// Bounded storage, not a context window. Rows a matter still points at are always kept.
const KEEP = { deliveries: 1000, sources: 2000, identities: 5000, receipts: 500 };

const identity = z.strictObject({ matterId: id, evidenceKey: id, eventKey: id, at: time });
const source = z.strictObject({ sourceId: id, matterId: id, sourceRevision: id, at: time });
const observation = z.strictObject({
  botId: id, sourceId: id, evidenceKey: id, eventKey: id, sourceRevision: id,
});
const watchFields = z.strictObject({ botId: id, sourceId: id, title: compact, next: compact, nextCheckAt: time });
const reply = z.strictObject({
  outcome: resolutionRecord.shape.outcome, summary: compact, resolutionId: id.optional(),
  at: time.optional(), expectedRevision: revision.optional(),
});
// Choices made on the alert itself, elsewhere than the chat (proactive.mjs:act).
const ACTED = {
  later: { outcome: "remind", summary: "Asked to be reminded later" },
  take: { outcome: "handled", summary: "Chose to take care of it" },
  alternative: { outcome: "handled", summary: "Chose the alternative" },
};

const refused = status => ({ version: 1, status });
const conflict = (reason, currentRevision) => ({ version: 1, status: "conflict", reason, currentRevision });
const terminal = m => m.state === "handled" || m.state === "stopped";
const senderOf = m => m.lastDeliveryOrigin?.deliveryId === m.lastDeliveryId ? m.lastDeliveryOrigin.botId : m.botId;
const keep = (rows, limit, pinned) => rows.length <= limit ? rows : rows.filter((row, i) => i < limit || pinned(row));
const parsedRows = (rows, schema) => (Array.isArray(rows) ? rows : []).flatMap(row => {
  const parsed = schema.safeParse(row);
  return parsed.success ? [parsed.data] : [];
});

export class Matters {
  /** @param {{save?: (announce?: boolean) => void}} ws @param {unknown} saved @param {{now?: () => number}} [options] */
  constructor(ws, saved, { now = Date.now } = {}) {
    this.ws = ws;
    this.now = now;
    const data = saved && typeof saved === "object" && saved.version === 1 ? saved : {};
    // Host-local namespace for IDs. It never changes once rows exist, even if the Link server ID does.
    this.hostId = id.safeParse(data.hostId).success ? data.hostId : "host-" + randomUUID();
    const mine = row => row.hostId === this.hostId && row.person === OWNER;
    // Unsupported or foreign rows are dropped, never migrated as owner data.
    this.matters = uniqueBy(parsedRows(data.matters, privateMatter).filter(mine), m => [m.matterId, matterKey(m), m.job.jobId]);
    this.outcomes = uniqueBy(parsedRows(data.outcomes, operationalMatter).filter(mine)
      .filter(o => !this.matters.some(m => m.matterId === o.matterId)), o => [o.matterId]);
    this.identities = uniqueBy(parsedRows(data.identities, identity), i => [i.matterId, keyOf(this.hostId, i)]);
    this.sources = uniqueBy(parsedRows(data.sources, source), s => [s.sourceId]);
    this.deliveries = uniqueBy(parsedRows(data.deliveries, deliveredSchema).filter(mine), d => [d.deliveryId]);
    this.receipts = uniqueBy(parsedRows(data.receipts, journalEntry).filter(e => e.hostId === this.hostId),
      e => [e.receipt.idempotencyKey]);
  }

  persisted() {
    const { hostId, matters, outcomes, identities, sources, deliveries, receipts } = this;
    const any = [matters, outcomes, identities, sources, deliveries, receipts].some(rows => rows.length);
    return any ? { [MATTERS_FIELD]: { version: 1, hostId, matters, outcomes, identities, sources, deliveries, receipts } } : {};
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
    }
  }

  rows() {
    const { matters, outcomes, identities, sources, deliveries, receipts } = this;
    return structuredClone({ matters, outcomes, identities, sources, deliveries, receipts });
  }

  prune() {
    const live = new Set([...this.matters, ...this.outcomes].map(m => m.matterId));
    const told = new Set([...this.matters, ...this.outcomes].map(m => m.lastDeliveryId).filter(Boolean));
    const watched = new Set(this.matters.map(m => m.sourceId));
    this.deliveries = keep(this.deliveries, KEEP.deliveries, d => told.has(d.deliveryId));
    this.sources = keep(this.sources, KEEP.sources, s => watched.has(s.sourceId));
    this.identities = keep(this.identities, KEEP.identities, i => live.has(i.matterId));
    this.receipts = this.receipts.slice(0, KEEP.receipts);
  }

  /** Background work for the owner's own bots on this host. Never a member's bot or chat. */
  ownerWork() {
    const ownerBotIds = (this.ws?.state?.bots ?? []).filter(bot => !bot.createdBy).map(bot => bot.id);
    return { hostId: this.hostId, principal: { kind: OWNER }, privateContext: true, ownerBotIds };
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
    if (!authorizedWork(work, this.hostId, o.botId)) throw new Error("Private matter unavailable");
    const key = keyOf(this.hostId, o);
    const known = this.identities.find(i => keyOf(this.hostId, i) === key);
    const claimed = this.sources.find(s => s.sourceId === o.sourceId);
    // A source is one event's evidence. It never moves to another event or evidence namespace.
    if (claimed && claimed.matterId !== known?.matterId) throw new Error("Source belongs to another matter");
    const matterId = known?.matterId ?? claimed?.matterId ?? "matter-" + randomUUID();
    const at = this.now();
    const unchanged = known && claimed?.sourceRevision === o.sourceRevision;
    if (!unchanged) this.commit(() => {
      this.identities = [{ matterId, evidenceKey: o.evidenceKey, eventKey: o.eventKey, at },
        ...this.identities.filter(i => i.matterId !== matterId)];
      this.sources = [{ sourceId: o.sourceId, matterId, sourceRevision: o.sourceRevision, at },
        ...this.sources.filter(s => s.sourceId !== o.sourceId)];
    });
    return { matterId, assessment: this.assess(work, o.botId, matterId, o.sourceRevision) };
  }

  /**
   * What changed since this bot last told the person, and since their answer. Context,
   * not a veto: no field blocks a send, and one resolution never bans the matter.
   * @param {import('./contract.mjs').WorkContext} work
   */
  assess(work, botId, matterId, sourceRevision) {
    if (!authorizedWork(work, this.hostId, botId) || !id.safeParse(sourceRevision).success) return null;
    const m = this.matter(matterId);
    const told = this.deliveries.find(d => d.matterId === matterId && d.botId === botId) ?? null;
    const answers = m ? journalOf(m).filter(e => e.botId === botId).map(e => e.response) : [];
    const answer = told && answers.findLast(r => r.deliveryId === told.deliveryId);
    const latest = answers.at(-1) ?? null;
    return {
      matterId,
      tracked: !!m && "job" in m,
      state: m && "job" in m ? m.state : null,
      nextCheckAt: m && "job" in m ? m.job.nextCheckAt : null,
      lastCommunicated: told && {
        deliveryId: told.deliveryId, at: told.at, sourceRevision: told.sourceRevision,
        fact: told.fact, action: told.action, reAlertWhen: told.reAlertWhen,
      },
      resolution: answer ? brief(answer) : null,
      priorResolution: !answer && latest ? brief(latest) : null,
      changedSinceCommunicated: !told || told.sourceRevision !== sourceRevision,
      changedSinceResolution: latest ? latest.sourceRevision !== sourceRevision : null,
    };
  }

  // Watches (owner devices through Link, and the agent's own commitments) ----------

  /** @param {import('./contract.mjs').HostContext & {authorizedGoalIds?: string[]}} ctx @param {unknown} input */
  mutate(ctx, input) {
    const status = access(ctx, input);
    if (status !== "ok") return refused(status);
    const cmd = command.parse(input);
    if (!WATCH_COMMANDS.has(cmd.type)) return refused("unsupported");
    const prior = this.receipts.find(e => e.receipt.idempotencyKey === cmd.idempotencyKey);
    const target = cmd.type === "track" ? this.trackTarget(cmd.sourceId) : this.matters.find(m => m.matterId === cmd.matterId);
    // A new watch addresses revision 0 even when the event already has an alert outcome.
    const watched = !!target && "job" in target;
    const current = target && (cmd.type !== "track" || watched) ? target.revision : 0;
    // A replay returns its original acknowledgement before any check of current state.
    if (!prior && cmd.type === "track" && watched && terminal(target)) return conflict("terminal", current);
    const plan = preflight(ctx, input, current, prior);
    if (plan.kind === "return") return plan.result;
    if (cmd.type === "track") {
      if (target === null) return refused("not-found");
      const created = this.watch(target, cmd);
      const entry = applied({ ...plan, revision: created.revision }, created.matterId);
      return this.commit(() => {
        this.adopt(created);
        this.receipts.unshift(entry);
        return entry.receipt;
      });
    }
    if (!target) return refused("not-found");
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
    if (!authorizedWork(work, this.hostId, fields.botId)) throw new Error("Private matter unavailable");
    const target = this.trackTarget(fields.sourceId);
    if (target === null) throw new Error("Unknown source");
    if (target && "job" in target) return { matter: target, created: false };
    const created = this.watch(target, fields);
    return this.commit(() => {
      this.adopt(created);
      return { matter: created, created: true };
    });
  }

  /** undefined: a known event with no watch or alert yet. null: an unknown source. */
  trackTarget(sourceId) {
    const s = this.sources.find(row => row.sourceId === sourceId);
    if (!s) return null;
    return this.matter(s.matterId) ?? { matterId: s.matterId, revision: 0, unseen: true };
  }

  // A watch adopts the operational outcome of the same event: one identity and history.
  watch(target, fields) {
    const s = this.sources.find(row => row.sourceId === fields.sourceId);
    const ident = this.identities.find(i => i.matterId === s.matterId);
    const outcome = target && !target.unseen ? target : null;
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
    return followingRows(this.matters, ctx);
  }

  /** One matter's detail for the owner device: source and the person's own answers. */
  read(ctx, input) {
    const status = access(ctx, input);
    if (status !== "ok") return refused(status);
    const q = query.parse(input);
    if (q.type !== "matter") return refused("unsupported");
    const m = this.matters.find(row => row.matterId === q.matterId);
    if (!m || !ctx.ownerBotIds.includes(m.botId)) return refused("not-found");
    return {
      version: 1, hostId: this.hostId, type: "matter", matterId: m.matterId, revision: m.revision,
      sourceId: m.sourceId, sourceRevision: m.sourceRevision, history: journalOf(m).map(e => e.response),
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
      if (next.sourceRevision !== current.sourceRevision) this.sources = this.sources.map(s =>
        s.sourceId === next.sourceId ? { ...s, sourceRevision: next.sourceRevision, at: this.now() } : s);
      this.put(next);
      return { applied: true, matter: next };
    });
  }

  // Deliveries and replies ---------------------------------------------------------

  /**
   * What the person actually saw. Use the proactive run ID as deliveryId so a reply in that
   * chat binds to it. An exact retry (same deliveryId, or deliveryKey) records nothing new.
   * @param {import('./contract.mjs').WorkContext} work @param {unknown} input
   */
  recordDelivery(work, input) {
    const d = deliveredSchema.parse(input);
    if (d.hostId !== this.hostId || !authorizedWork(work, d.hostId, d.botId)) throw new Error("Private matter unavailable");
    if (!this.identities.some(i => i.matterId === d.matterId)) throw new Error("Unknown matter");
    const same = this.deliveries.find(row => row.deliveryId === d.deliveryId);
    if (same) {
      if (deliveryKey(same) !== deliveryKey(d)) throw new Error("Delivery ID conflict");
      return { delivery: same, recorded: false };
    }
    const retry = this.deliveries.find(row => deliveryKey(row) === deliveryKey(d));
    if (retry) return { delivery: retry, recorded: false };
    const m = this.matter(d.matterId);
    const base = m ? structuredClone(m) : {
      version: 1, hostId: d.hostId, person: OWNER, botId: d.botId, matterId: d.matterId, revision: 0,
      lastDeliveryId: null, resolution: null,
    };
    // Pin an earlier answer to its own sender before the new alert changes the sender.
    if (base.resolution && !base.resolutionJournal) base.resolutionJournal = journalOf(base);
    const next = { ...base, revision: base.revision + 1, lastDeliveryId: d.deliveryId,
      lastDeliveryOrigin: { deliveryId: d.deliveryId, botId: d.botId } };
    return this.commit(() => {
      this.put(next);
      this.deliveries.unshift(d);
      this.deliveries.sort((a, b) => b.at - a.at || (a.deliveryId < b.deliveryId ? -1 : 1));
      return { delivery: d, recorded: true };
    });
  }

  /**
   * The alert a person's chat message answers: the nearest earlier delivered alert in the
   * same chat. Only the owner's own message binds; a member or bot message never does.
   */
  replyTarget(chat, index) {
    const message = chat?.messages?.[index];
    if (!message || message.role !== "user" || message.author || (chat.createdBy ?? OWNER) !== OWNER) return null;
    for (let i = index - 1; i >= 0; i--) {
      const runId = chat.messages[i]?.proactiveRunId;
      if (!runId) continue;
      return this.deliveries.find(d => d.deliveryId === runId) ?? null;
    }
    return null;
  }

  /**
   * Record the person's answer to one exact alert. A replay of the same resolutionId is a
   * no-op; a reply to a superseded alert or from the wrong sender is refused.
   * @param {import('./contract.mjs').WorkContext} work
   */
  resolve(work, deliveryId, input) {
    const answer = reply.parse(input);
    const d = this.deliveries.find(row => row.deliveryId === deliveryId);
    const m = d && this.matter(d.matterId);
    if (!d || !m) return { applied: false, reason: "not-found" };
    const response = resolutionRecord.parse({
      resolutionId: answer.resolutionId ?? "resolution-" + randomUUID(), matterId: d.matterId, deliveryId,
      sourceRevision: d.sourceRevision, at: Math.max(answer.at ?? this.now(), d.at), outcome: answer.outcome,
      summary: answer.summary,
    });
    let next;
    try {
      next = resolveDelivery(structuredClone(m), d, response, { ...work, expectedRevision: answer.expectedRevision ?? m.revision });
    } catch (error) {
      return { applied: false, reason: reasonOf(error) };
    }
    if (next.revision === m.revision) return { applied: true, replay: true, resolution: response };
    return this.commit(() => {
      this.put(next);
      return { applied: true, replay: false, resolution: response };
    });
  }

  /** A chat reply, bound to its original alert. Retrying the same message is idempotent. */
  resolveReply(work, chat, index, input) {
    const d = this.replyTarget(chat, index);
    if (!d) return { applied: false, reason: "not-found" };
    const message = chat.messages[index];
    const resolutionId = "reply-" + chat.id + "-" + (message.time ?? index);
    return this.resolve(work, d.deliveryId, { ...input, resolutionId, ...(Number.isFinite(message.time) && { at: message.time }) });
  }

  /** The person acted on the alert itself (take, alternative or later). */
  acted(work, runId, action, at = this.now()) {
    const choice = ACTED[action];
    if (!choice || !this.deliveries.some(d => d.deliveryId === runId)) return { applied: false, reason: "not-found" };
    return this.resolve(work, runId, { ...choice, resolutionId: "acted-" + runId + "-" + action, at });
  }

  /** Recent delivered recommendations for one bot, newest first, with their latest answers. */
  context(work, botId, limit, matterId) {
    return recommendationContext(work, botId, this.deliveries, [...this.matters, ...this.outcomes], limit, matterId);
  }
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
