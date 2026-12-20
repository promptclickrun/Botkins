// Private reference records. The job references the existing schedule; the projection
// points TO a goal. Neither a goal nor a shared board row gets a back-reference.
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  access, authorized, authorizedWork, command, compact, followingRow, id, resolutionRecord, revision, scoped, time,
} from './contract.mjs';

/** @typedef {import('./contract.mjs').HostContext} HostContext */
/** @typedef {z.infer<typeof privateMatter>} Matter */
/** @typedef {z.infer<typeof delivered>} Delivery */

// Operational outcomes also exist without a watch, job or Goals row. The private
// journal is in commit order, independent of timestamps and the recent window.
const journalEntry = z.strictObject({ botId: id, response: resolutionRecord });
const outcome = {
  ...scoped, matterId: id, revision, lastDeliveryId: id.nullable(), resolution: resolutionRecord.nullable(),
  lastDeliveryOrigin: z.strictObject({ deliveryId: id, botId: id }).optional(),
  resolutionJournal: z.array(journalEntry).optional(),
};
const outcomeShape = z.strictObject(outcome);
/** @typedef {z.infer<typeof outcomeShape>} Outcome */
/** @param {Outcome} m */
function validOutcome(m) {
  if (m.resolution && m.resolution.matterId !== m.matterId) return false;
  const log = m.resolutionJournal;
  return !log || (log.every(e => e.response.matterId === m.matterId) &&
    new Set(log.map(e => e.response.resolutionId)).size === log.length &&
    isDeepStrictEqual(log.at(-1)?.response ?? null, m.resolution));
}
export const operationalMatter = outcomeShape.refine(validOutcome);
export const privateMatter = z.strictObject({
  ...outcome, sourceId: id, evidenceKey: id, eventKey: id, sourceRevision: id,
  title: compact, next: compact, state: z.enum(['pending', 'waiting', 'snoozed', 'handled', 'stopped']),
  checkPending: z.boolean(), job: z.strictObject({ jobId: id, nextCheckAt: time.nullable() }),
  projection: z.strictObject({ projectionId: id, visibility: z.literal('private'), goalId: id.optional() }).optional(),
}).refine(validOutcome)
  .refine(m => ['handled', 'stopped'].includes(m.state)
    ? m.job.nextCheckAt === null && !m.checkPending : m.job.nextCheckAt !== null);

// evidenceKey is the host's stable source/account namespace, not a receipt ID.
// Neither a new copy, a new revision, a new assignee nor a goal creates a second watch.
/** @param {Pick<Matter, 'hostId'|'person'|'evidenceKey'|'eventKey'>} m */
export const matterKey = m => JSON.stringify([m.hostId, m.person, m.evidenceKey, m.eventKey]);
/** @param {Matter} m @param {string} value */
const localKey = (m, value) => JSON.stringify([m.hostId, m.person, value]);
export const watches = z.array(privateMatter).refine(rows => {
  const projections = rows.flatMap(m => m.projection ? [localKey(m, m.projection.projectionId)] : []);
  return new Set(rows.map(matterKey)).size === rows.length && new Set(rows.map(m => localKey(m, m.matterId))).size === rows.length &&
    new Set(rows.map(m => localKey(m, m.job.jobId))).size === rows.length && new Set(projections).size === projections.length;
});

// One row per independent existing schedule. No learning or unsolicited outreach
// switch here. Checking never authorizes a send or overrides explicit silence rules.
/** @param {Matter[]} rows @param {number} now */
export function due(rows, now) {
  return watches.parse(rows).filter(m => m.job.nextCheckAt !== null && m.job.nextCheckAt <= now);
}

/** Keep previously tracked replies and agent commitments concise without rewriting their receipts.
 * @param {string} title */
export function followUpSubject(title) {
  const subject = title.replace(/^(?:got it|okay|sure|noted)[,.:!]+\s+/i, '').trim() || title;
  const lead = subject.split(/\s+(?:within|and I['’]ll|so I['’]ll)\s+|[.!?;]\s+/i, 1)[0];
  if (lead.length >= 16 && lead.length <= 60) return lead;
  if (subject.length <= 60) return subject;
  const end = subject.lastIndexOf(' ', 60);
  return subject.slice(0, end >= 16 ? end : 60).replace(/[\uD800-\uDBFF]$/, '');
}

/** @param {Matter[]} rows @param {HostContext} ctx */
export function followingRows(rows, ctx) {
  if (!authorized(ctx, ctx.hostId)) return [];
  return watches.parse(rows.filter(m => m.hostId === ctx.hostId)).flatMap(m => {
    if (!authorized(ctx, m.hostId, m.botId) || !m.projection || m.job.nextCheckAt === null) return [];
    const { matterId, revision, botId, title, next, state, checkPending } = m;
    const { projectionId, goalId } = m.projection;
    return [followingRow.parse({ matterId, revision, botId, title: followUpSubject(title), next, state, checkPending,
      projectionId, nextCheckAt: m.job.nextCheckAt, ...(goalId && { goalId }) })];
  });
}

/** @param {Matter} m @param {number} expectedRevision */
function requireActive(m, expectedRevision) {
  if (m.revision !== expectedRevision) throw new Error('Revision conflict');
  if (m.job.nextCheckAt === null) throw new Error('Terminal watch');
}

// A later delivery belongs to its sender, not to the sender of an earlier alert.
/** @param {Outcome} m */
function sender(m) {
  return m.lastDeliveryOrigin?.deliveryId === m.lastDeliveryId ? m.lastDeliveryOrigin.botId : m.botId;
}

/** @param {Matter} input @param {unknown} request @param {HostContext & {authorizedGoalIds?:string[]}} ctx */
export function editMatter(input, request, ctx) {
  const m = privateMatter.parse(input);
  const op = command.parse(request);
  if (!authorized(ctx, m.hostId, m.botId) || access(ctx, op) !== 'ok' || !('matterId' in op) || op.matterId !== m.matterId) {
    throw new Error('Private matter unavailable');
  }
  requireActive(m, op.expectedRevision);
  switch (op.type) {
    case 'reassign':
      // Both assignments have passed owner checks. Pin the sender of an older
      // snapshot's reply before changing the assignee, even if a new alert follows.
      if (m.resolution && !m.resolutionJournal) m.resolutionJournal = journal(m);
      if (m.lastDeliveryId) m.lastDeliveryOrigin = { deliveryId: m.lastDeliveryId, botId: sender(m) };
      m.botId = op.botId;
      break;
    case 'snooze': m.state = 'snoozed'; m.job.nextCheckAt = op.nextCheckAt; break;
    case 'handle': case 'stop':
      m.state = op.type === 'stop' ? 'stopped' : 'handled';
      m.checkPending = false;
      m.job.nextCheckAt = null;
      break;
    case 'linkGoal':
      if (!m.projection || (op.goalId && !ctx.authorizedGoalIds?.includes(op.goalId))) throw new Error('Goal unavailable');
      if (op.goalId) m.projection.goalId = op.goalId;
      else delete m.projection.goalId;
      break;
  }
  return privateMatter.parse({ ...m, revision: m.revision + 1 });
}

const check = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('partial'), nextCheckAt: time }),
  z.strictObject({ kind: z.literal('verified'), sourceRevision: id, nextCheckAt: time }),
  z.strictObject({ kind: z.literal('resolved'), sourceRevision: id, nextCheckAt: z.null() }),
]);
// Supply the checked snapshot and the current row under the same commit lock.
// A concurrent stop, reassignment or snooze wins over a late result.
/** @param {Matter} snapshot @param {unknown} result @param {Matter} current */
export function afterCheck(snapshot, result, current) {
  const checked = privateMatter.parse(snapshot);
  const m = privateMatter.parse(current);
  if (checked.hostId !== m.hostId || checked.matterId !== m.matterId || checked.job.jobId !== m.job.jobId) {
    throw new Error('Job mismatch');
  }
  requireActive(m, checked.revision);
  const observed = check.parse(result);
  m.checkPending = observed.kind === 'partial';
  m.state = observed.kind === 'partial' ? 'pending' : observed.kind === 'resolved' ? 'handled' : 'waiting';
  if (observed.kind !== 'partial') m.sourceRevision = observed.sourceRevision;
  m.job.nextCheckAt = observed.nextCheckAt;
  return privateMatter.parse({ ...m, revision: m.revision + 1 });
}

export const delivered = z.strictObject({
  ...scoped, deliveryId: id, matterId: id, at: time, status: z.literal('delivered'), sourceRevision: id,
  fact: compact, action: compact, reAlertWhen: compact, reminderId: id.optional(),
});
/** @param {z.infer<typeof resolutionRecord>} r @param {Delivery} d */
const answers = (r, d) => r.matterId === d.matterId && r.deliveryId === d.deliveryId && r.sourceRevision === d.sourceRevision;
export const compactRecord = delivered.extend({
  resolution: resolutionRecord.nullable(), priorResolution: resolutionRecord.nullable(),
}).refine(d => (!d.resolution || (answers(d.resolution, d) && d.resolution.at >= d.at)) &&
  (!d.priorResolution || (!d.resolution && d.priorResolution.matterId === d.matterId &&
    !answers(d.priorResolution, d) && d.priorResolution.at <= d.at)));

// Identity for an exact send retry, not a semantic veto. An agreed occurrence
// has its own stable reminderId, unlike a scheduler attempt or message rewrite.
/** @param {Pick<Delivery, 'hostId'|'person'|'matterId'|'sourceRevision'|'reminderId'>} d */
export const deliveryKey = d => JSON.stringify([d.hostId, d.person, d.matterId, d.sourceRevision, d.reminderId ?? null]);

// A pre-journal snapshot can seed its one known outcome. Never export the journal
// in followingRows or insert it into recommendation context.
/** @param {Outcome} m */
export function journal(m) {
  return m.resolutionJournal ?? (m.resolution ? [{ botId: sender(m), response: m.resolution }] : []);
}

// Three arguments model an already authorized, serialized host transition on
// verified records. For an optimistic writer pass live work scope plus the revision
// observed before the async hop. Commit the journal and matter together under CAS.
/** @param {Matter | Outcome} input @param {Delivery} original @param {unknown} response
 * @param {import('./contract.mjs').WorkContext & {expectedRevision:number}} [writer] */
export function resolveDelivery(input, original, response, writer) {
  const m = 'job' in input ? privateMatter.parse(input) : operationalMatter.parse(input);
  const d = delivered.parse(original);
  const r = resolutionRecord.parse(response);
  if (writer !== undefined && (!authorizedWork(writer, m.hostId, m.botId) || !authorizedWork(writer, d.hostId, d.botId))) {
    throw new Error('Private matter unavailable');
  }
  if (m.hostId !== d.hostId || m.matterId !== d.matterId || !answers(r, d) || r.at < d.at) {
    throw new Error('Unmatched response');
  }
  const log = journal(m);
  const prior = log.find(entry => entry.response.resolutionId === r.resolutionId);
  if (prior) {
    if (prior.botId !== d.botId || !isDeepStrictEqual(prior.response, r)) throw new Error('Resolution ID conflict');
    return m;
  }
  if (m.lastDeliveryId !== d.deliveryId) throw new Error('Superseded delivery');
  if (sender(m) !== d.botId) throw new Error('Unmatched sender');
  if (writer !== undefined && writer.expectedRevision !== m.revision) throw new Error('Revision conflict');
  if (m.resolution && r.at < m.resolution.at) throw new Error('Stale response');
  return { ...m, revision: revision.parse(m.revision + 1), resolution: r,
    resolutionJournal: [...log, { botId: d.botId, response: r }] };
}

const outcomeSource = z.union([operationalMatter, privateMatter]);

// Prefer the newest correction to this exact delivery. An earlier matter outcome
// is comparison material only, never evidence that this alert was answered.
/** @param {Delivery} d @param {Outcome | undefined} m */
function contextRecord(d, m) {
  const history = m ? journal(m) : [];
  let priorResolution = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const { botId, response } = history[i];
    if (botId !== d.botId) continue;
    if (answers(response, d)) {
      if (response.at >= d.at) return compactRecord.parse({ ...d, resolution: response, priorResolution: null });
    } else if (response.at <= d.at) priorResolution ??= response;
  }
  return compactRecord.parse({ ...d, resolution: null, priorResolution });
}

// Invoke on current snapshots for both planning and the final decision. The caller
// supplies the measured window; it never limits matching, retention or agent judgment.
/** @param {import('./contract.mjs').WorkContext} ctx @param {string} botId @param {unknown[]} rows
 * @param {unknown[]} matters @param {number} limit @param {string} [matterId] */
export function recommendationContext(ctx, botId, rows, matters, limit, matterId) {
  if (!authorizedWork(ctx, ctx.hostId, botId)) return { recent: [], matching: null };
  revision.parse(limit);
  /** @type {Map<string, z.infer<typeof outcomeSource>>} */
  const outcomes = new Map();
  for (const row of matters) {
    const parsed = outcomeSource.safeParse(row);
    if (!parsed.success || parsed.data.hostId !== ctx.hostId || parsed.data.botId !== botId) continue;
    const m = parsed.data;
    if (m.revision > (outcomes.get(m.matterId)?.revision ?? -1)) outcomes.set(m.matterId, m);
  }
  const seen = new Set();
  const records = rows.flatMap(row => {
    const parsed = delivered.safeParse(row);
    if (!parsed.success || parsed.data.hostId !== ctx.hostId || parsed.data.botId !== botId) return [];
    if (seen.has(parsed.data.deliveryId)) return [];
    seen.add(parsed.data.deliveryId);
    return [contextRecord(parsed.data, outcomes.get(parsed.data.matterId))];
  }).sort((a, b) => b.at - a.at || (a.deliveryId < b.deliveryId ? -1 : a.deliveryId === b.deliveryId ? 0 : 1));
  return { recent: records.slice(0, limit), matching: records.find(r => r.matterId === matterId) ?? null };
}
