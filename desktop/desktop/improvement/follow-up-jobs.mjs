// Host only. No timer, chat projection, learning consent or unsolicited review gate.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { authorized, authorizedWork, compact, id, time, version } from './contract.mjs';
import { afterCheck, delivered, deliveryKey, journal, privateMatter, watches } from './follow-up.mjs';

/** @typedef {z.infer<typeof privateMatter>} Matter */
/** @typedef {z.infer<typeof delivered>} Delivery */
/** @typedef {import('./contract.mjs').WorkContext | import('./contract.mjs').HostContext} Context */
/** @typedef {Pick<Matter, 'matterId'|'sourceId'|'sourceRevision'> & {at: number}} Source */
/** @typedef {{version: 1, hostId: string, matters: Matter[], sources: Source[], deliveries: Delivery[]}} Snapshot */
/** @typedef {(delivery: Delivery) => string | false} StagePrivate */
/** @typedef {(draft: Snapshot, stagePrivate: StagePrivate) => boolean} Change */
/** @typedef {{snapshot(): Snapshot, transact(change: Change): boolean}} Store */
/** @typedef {{id: string, matterId: string, botId: string, nextAt: number, revision: number}} Entry */
/** @typedef {{revision: number, sourceRevision: string | undefined, controller: AbortController}} Ticket */
/** @typedef {{preferences?(botId: string): string, silence(botId: string, candidate: Record<string, string>, signal: AbortSignal): Promise<{stage: string} | null>}} Exclusions */
/** @typedef {{closing?: boolean, followUpJobs?: FollowUpJobs, proactive?: Exclusions}} Workspace */
/** @typedef {Pick<Matter, 'hostId'|'person'|'matterId'> & {jobId: string}} Subject */
/** @typedef {Subject & Pick<Matter, 'botId'|'sourceId'|'evidenceKey'|'eventKey'|'sourceRevision'> & {checkId: string, nextCheckAt: number, reminderId?: string}} Check */

const retryMs = 5 * 60_000;
/** @param {string} key */
const digest = key => createHash('sha256').update(key).digest('hex');
const result = z.strictObject({
  observation: z.unknown(),
  // Neither a rewrite nor a model-supplied ID can mint a new send or recipient.
  alert: z.strictObject({ fact: compact, action: compact, reAlertWhen: compact }).optional(),
});
const ledger = z.array(delivered).refine(deliveries =>
  new Set(deliveries.map(deliveryKey)).size === deliveries.length &&
  new Set(deliveries.map(d => d.deliveryId)).size === deliveries.length);
const agreement = z.strictObject({ hostId: id, person: z.literal('owner'), matterId: id, jobId: id, reminderId: id, at: time });

/** @param {Context} ctx @param {string} hostId @param {string} botId */
function canRead(ctx, hostId, botId) {
  return !!ctx && authorizedWork(ctx, hostId, botId) && (!('device' in ctx) || authorized(ctx, hostId, botId));
}

/** @param {Matter} m @param {number} now */
function pending(m, now) {
  return afterCheck(m, { kind: 'partial', nextCheckAt: now + retryMs }, m);
}

/** @param {Matter} m @param {unknown} raw @param {number} now */
function observed(m, raw, now) {
  const { observation, alert } = result.parse(raw);
  const next = afterCheck(m, observation, m);
  if (next.job.nextCheckAt !== null && next.job.nextCheckAt <= now) return { next: pending(m, now) };
  return { next, alert: next.checkPending ? undefined : alert };
}

/** @param {Snapshot} state @param {Matter} m */
function sourceOf(state, m) {
  return state.sources.find(s => s.sourceId === m.sourceId && s.matterId === m.matterId);
}

// A reminder also communicated this exact revision. Index the ordinary retry
// key in memory only: keep the actual run and occurrence intact for replies.
/** @param {Delivery} d */
function retryKeys(d) {
  const key = deliveryKey(d);
  return d.reminderId ? [key, deliveryKey({ ...d, reminderId: undefined })] : [key];
}

// The deterministic delivery ID is the staging key. A chat post may already have
// a run ID: keep that exact ID for reply reconciliation, never a scheduler attempt.
/** @param {Snapshot} draft @param {StagePrivate} stage @param {Matter} next @param {Delivery} receipt */
function stageDelivery(draft, stage, next, receipt) {
  const key = deliveryKey(receipt);
  if (draft.deliveries.some(d => retryKeys(d).includes(key))) return next;
  if (receipt.reminderId && draft.deliveries.some(d => d.matterId === next.matterId && d.reminderId === receipt.reminderId)) return null;
  const deliveryId = stage({ ...receipt });
  if (!deliveryId || !id.safeParse(deliveryId).success || draft.deliveries.some(d => d.deliveryId === deliveryId)) return null;
  draft.deliveries.unshift({ ...receipt, deliveryId });
  draft.deliveries.sort((a, b) => b.at - a.at || (a.deliveryId < b.deliveryId ? -1 : a.deliveryId === b.deliveryId ? 0 : 1));
  // Preserve the sender of a response from before the journal existed.
  if (next.resolution && !next.resolutionJournal) next.resolutionJournal = journal(next);
  return privateMatter.parse({ ...next, lastDeliveryId: deliveryId, lastDeliveryOrigin: { deliveryId, botId: receipt.botId } });
}

// The host supplies a current private work context, a read-only source check
// and, optionally, the agreed occurrence from the existing reminder schedule.
// snapshot() returns the immutable private v1 matter state. Use its existing
// deliveries for all alerts, including those sent before a watch was created.
// transact(change) calls change(draft, stagePrivate) synchronously under the same
// writer lock as edits and replies. Only true commits. stagePrivate must stage
// an owner-only post in that draft and return its run ID, or false to refuse.
// Publish only after the atomic save. Never write ledger and inbox separately.
export class FollowUpJobs {
  #hostId;
  #store;
  #context;
  #check;
  #reminderFor;
  #now;
  /** @type {Map<string, Ticket>} */
  #running = new Map();
  /** @type {{state: Snapshot, byId: Map<string, Matter>, records: Delivery[], sent: Set<string>} | undefined} */
  #cache;

  /** @param {{hostId: string, store: Store, context: () => Context, now?: () => number,
   * check: (input: Check, signal: AbortSignal) => unknown, reminderFor?: (subject: Subject, now: number) => unknown}} options */
  constructor({ hostId, store, context, check, reminderFor, now = Date.now }) {
    this.#hostId = id.parse(hostId);
    this.#store = store;
    this.#context = context;
    this.#check = check;
    this.#reminderFor = reminderFor;
    this.#now = now;
  }

  // Idle ticks reuse the same index. A change replaces the snapshot, including
  // a concurrent edit from a phone. Unsupported ledgers must not start empty.
  #index() {
    const state = this.#store.snapshot();
    if (this.#cache?.state === state) return this.#cache;
    if (!version.safeParse(state.version).success || state.hostId !== this.#hostId) throw new Error('Unknown private state');
    const rows = watches.parse(state.matters);
    const records = ledger.parse(state.deliveries);
    if (rows.some(m => m.hostId !== this.#hostId) || records.some(d => d.hostId !== this.#hostId)) {
      throw new Error('Wrong private host');
    }
    const byId = new Map(rows.map(m => [m.matterId, m]));
    const sent = new Set(records.flatMap(retryKeys));
    this.#cache = { state, byId, records, sent };
    return this.#cache;
  }

  /** @param {Context} ctx @param {string} botId */
  deliveries(ctx, botId) {
    if (!canRead(ctx, this.#hostId, botId) || !canRead(this.#context(), this.#hostId, botId)) return [];
    return this.#index().records.filter(d => d.botId === botId).map(d => ({ ...d }));
  }

  *schedules() {
    const ctx = this.#context();
    if (!ctx?.ownerBotIds?.some(botId => canRead(ctx, this.#hostId, botId))) {
      for (const active of this.#running.values()) active.controller.abort();
      this.#running.clear();
      this.#cache = undefined;
      return;
    }
    const { byId, state } = this.#index();
    // A source can refresh without an edit to its matter. Release either kind
    // of obsolete ticket even when the old read ignores cancellation.
    for (const [matterId, active] of this.#running) {
      const m = byId.get(matterId);
      if (!m || active.revision !== m.revision || !canRead(ctx, m.hostId, m.botId) ||
          active.sourceRevision !== sourceOf(state, m)?.sourceRevision) {
        this.#running.delete(matterId);
        active.controller.abort();
      }
    }
    for (const m of byId.values()) {
      if (m.job.nextCheckAt !== null && !this.#running.has(m.matterId) && canRead(ctx, m.hostId, m.botId)) {
        yield { id: m.job.jobId, matterId: m.matterId, botId: m.botId, nextAt: m.job.nextCheckAt, revision: m.revision };
      }
    }
  }

  /** @param {Workspace} ws @param {Entry} entry @param {Matter | undefined} m */
  #current(ws, entry, m) {
    return !ws.closing && ws.followUpJobs === this && m && m.hostId === this.#hostId && m.person === 'owner' &&
      m.matterId === entry.matterId && m.botId === entry.botId && m.revision === entry.revision && m.job.jobId === entry.id &&
      m.job.nextCheckAt !== null && m.job.nextCheckAt === entry.nextAt && canRead(this.#context(), m.hostId, m.botId);
  }

  /** @param {Matter} m @param {number} now */
  #occurrence(m, now) {
    if (!this.#reminderFor) return;
    const parsed = agreement.safeParse(this.#reminderFor({ hostId: m.hostId, person: m.person,
      matterId: m.matterId, jobId: m.job.jobId }, now));
    if (!parsed.success) return;
    const r = parsed.data;
    if (r.hostId !== m.hostId || r.matterId !== m.matterId || r.jobId !== m.job.jobId) return;
    return r;
  }

  /** @param {Workspace} ws @param {Entry} entry @param {number} now */
  async dispatch(ws, entry, now) {
    if (!canRead(this.#context(), this.#hostId, entry.botId)) return;
    const { byId, state } = this.#index();
    const m = byId.get(entry.matterId);
    if (!m || this.#running.has(entry.matterId) || entry.nextAt > now || !this.#current(ws, entry, m)) return;
    const ticket = { revision: m.revision, sourceRevision: sourceOf(state, m)?.sourceRevision, controller: new AbortController() };
    this.#running.set(m.matterId, ticket);
    try {
      await this.#run(ws, entry, m, now, ticket);
    } finally {
      if (this.#running.get(m.matterId) === ticket) this.#running.delete(m.matterId);
    }
  }

  /** @param {Workspace} ws @param {Entry} entry @param {Matter} m @param {number} now @param {Ticket} ticket */
  async #run(ws, entry, m, now, ticket) {
    const { sourceRevision, controller: { signal } } = ticket;
    const { hostId, person, matterId, botId, sourceId, evidenceKey, eventKey } = m;
    const jobId = m.job.jobId, nextCheckAt = entry.nextAt;
    const checkId = digest(JSON.stringify([hostId, person, matterId, jobId, nextCheckAt]));
    const { records } = this.#index();
    const occurrence = this.#occurrence(m, now);
    const spent = occurrence && records.some(d => d.matterId === matterId && d.reminderId === occurrence.reminderId);
    const reminderId = occurrence && !spent && occurrence.at <= now ? occurrence.reminderId : undefined;
    const live = () => {
      if (signal.aborted || !canRead(this.#context(), hostId, botId)) return false;
      const latest = this.#index();
      return this.#current(ws, entry, latest.byId.get(matterId)) && sourceOf(latest.state, m)?.sourceRevision === sourceRevision;
    };
    const clock = () => Math.max(this.#now(), now);
    let checked;
    try {
      // Do not pass a former assignee's reply journal or goal to the source.
      const raw = await this.#check({ hostId, person, matterId, botId, jobId, nextCheckAt, checkId,
        sourceId, evidenceKey, eventKey, sourceRevision: id.parse(sourceRevision), ...(reminderId && { reminderId }) }, signal);
      checked = observed(m, raw, clock());
    } catch {
      checked = { next: pending(m, clock()) };
    }
    if (!live()) return;
    let { next, alert } = checked;
    /** @type {Delivery | undefined} */
    let receipt;
    if (alert) {
      const key = deliveryKey({ hostId, person, matterId, sourceRevision: next.sourceRevision, reminderId });
      if (!this.#index().sent.has(key)) {
        const exclusions = ws.proactive;
        const rules = exclusions?.preferences?.(botId);
        let silence;
        try {
          silence = await exclusions?.silence(botId, { title: m.title, why: alert.fact,
            next: alert.action, rationale: alert.reAlertWhen }, signal);
        } catch { /* Never turn an unavailable silence check into permission. */ }
        if (!live() || ws.proactive !== exclusions || exclusions?.preferences?.(botId) !== rules) return;
        if (silence === null) {
          receipt = delivered.parse({ version: 1, hostId, person, matterId, botId, at: clock(), status: 'delivered',
            deliveryId: digest(key), sourceRevision: next.sourceRevision, ...alert, ...(reminderId && { reminderId }) });
        } else if (silence?.stage !== 'term' && silence?.stage !== 'model') {
          next = pending(m, clock());
        }
      }
    }
    this.#store.transact((draft, stagePrivate) => {
      const index = draft.matters.findIndex(row => row.matterId === matterId);
      const current = draft.matters[index];
      const source = sourceOf(draft, m);
      if (signal.aborted || draft.version !== 1 || draft.hostId !== hostId || !this.#current(ws, entry, current) ||
          source?.sourceRevision !== sourceRevision) return false;
      const agreed = this.#occurrence(current, now);
      if (agreed?.reminderId !== occurrence?.reminderId || agreed?.at !== occurrence?.at) return false;
      // An intervening automatic check may run earlier, but must not skip the agreed time.
      if (agreed && !spent && agreed.at > now && next.job.nextCheckAt !== null) {
        next.job.nextCheckAt = Math.min(next.job.nextCheckAt, agreed.at);
      }
      const row = receipt ? stageDelivery(draft, stagePrivate, next, receipt) : next;
      if (!row) return false;
      if (source && !row.checkPending && source.sourceRevision !== row.sourceRevision) {
        source.sourceRevision = row.sourceRevision;
        source.at = clock();
      }
      draft.matters[index] = row;
      return true;
    });
  }
}
