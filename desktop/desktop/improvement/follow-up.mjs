// Private reference records. The job references the existing schedule; the projection
// points TO a goal. Neither a goal nor a shared board row gets a back-reference.
import { z } from 'zod';
import {
  access, authorized, authorizedWork, command, compact, followingRow, id, resolutionRecord, revision, scoped, time,
} from './contract.mjs';

/** @typedef {import('./contract.mjs').HostContext} HostContext */
/** @typedef {z.infer<typeof privateMatter>} Matter */
/** @typedef {z.infer<typeof delivered>} Delivery */

// Operational outcomes also exist without a watch, job or Goals row.
const outcome = {
  ...scoped, matterId: id, revision, lastDeliveryId: id.nullable(), resolution: resolutionRecord.nullable(),
};
export const operationalMatter = z.strictObject(outcome)
  .refine(m => !m.resolution || m.resolution.matterId === m.matterId);
export const privateMatter = z.strictObject({
  ...outcome, sourceId: id, evidenceKey: id, eventKey: id, sourceRevision: id,
  title: compact, next: compact, state: z.enum(['pending', 'waiting', 'snoozed', 'handled', 'stopped']),
  checkPending: z.boolean(), job: z.strictObject({ jobId: id, nextCheckAt: time.nullable() }),
  projection: z.strictObject({ projectionId: id, visibility: z.literal('private'), goalId: id.optional() }).optional(),
}).refine(m => !m.resolution || m.resolution.matterId === m.matterId)
  .refine(m => ['handled', 'stopped'].includes(m.state)
    ? m.job.nextCheckAt === null && !m.checkPending : m.job.nextCheckAt !== null);

// evidenceKey is the host's stable source/account namespace, not a receipt ID.
// Neither a new copy, a new revision, a new assignee nor a goal creates a second watch.
/** @param {Pick<Matter, 'hostId'|'person'|'evidenceKey'|'eventKey'>} m */
export const matterKey = m => JSON.stringify([m.hostId, m.person, m.evidenceKey, m.eventKey]);
export const watches = z.array(privateMatter).refine(rows => {
  const projections = rows.flatMap(m => m.projection ? [m.projection.projectionId] : []);
  return new Set(rows.map(matterKey)).size === rows.length && new Set(rows.map(m => m.matterId)).size === rows.length &&
    new Set(rows.map(m => m.job.jobId)).size === rows.length && new Set(projections).size === projections.length;
});

// One row per independent existing schedule. No learning or unsolicited outreach
// switch here. Checking never authorizes a send or overrides explicit silence rules.
/** @param {Matter[]} rows @param {number} now */
export function due(rows, now) {
  return watches.parse(rows).filter(m => m.job.nextCheckAt !== null && m.job.nextCheckAt <= now);
}

/** @param {Matter[]} rows @param {HostContext} ctx */
export function followingRows(rows, ctx) {
  if (!authorized(ctx, ctx.hostId)) return [];
  return watches.parse(rows).flatMap(m => {
    if (!authorized(ctx, m.hostId, m.botId) || !m.projection || m.job.nextCheckAt === null) return [];
    const { matterId, revision, botId, title, next, state, checkPending } = m;
    const { projectionId, goalId } = m.projection;
    return [followingRow.parse({ matterId, revision, botId, title, next, state, checkPending,
      projectionId, nextCheckAt: m.job.nextCheckAt, ...(goalId && { goalId }) })];
  });
}

/** @param {Matter} m @param {number} expectedRevision */
function requireActive(m, expectedRevision) {
  if (m.revision !== expectedRevision) throw new Error('Revision conflict');
  if (m.job.nextCheckAt === null) throw new Error('Terminal watch');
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
    case 'reassign': m.botId = op.botId; break;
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
export const compactRecord = delivered.extend({ resolution: resolutionRecord.nullable() })
  .refine(r => !r.resolution || r.resolution.matterId === r.matterId);

// Identity for an exact send retry, not a semantic veto. An agreed occurrence
// has its own stable reminderId, unlike a scheduler attempt or message rewrite.
/** @param {Delivery} d */
export const deliveryKey = d => JSON.stringify([d.hostId, d.person, d.matterId, d.sourceRevision, d.reminderId ?? null]);

/** @param {Matter | z.infer<typeof operationalMatter>} input @param {Delivery} original @param {unknown} response */
export function resolveDelivery(input, original, response) {
  const m = 'job' in input ? privateMatter.parse(input) : operationalMatter.parse(input);
  const d = delivered.parse(original);
  const r = resolutionRecord.parse(response);
  if (m.hostId !== d.hostId || m.botId !== d.botId || m.matterId !== d.matterId ||
      r.deliveryId !== d.deliveryId || r.matterId !== d.matterId || r.sourceRevision !== d.sourceRevision ||
      r.at < d.at || (m.resolution && r.at < m.resolution.at)) throw new Error('Unmatched or stale response');
  if (m.resolution?.resolutionId === r.resolutionId) {
    if (JSON.stringify(m.resolution) !== JSON.stringify(r)) throw new Error('Resolution ID conflict');
    return m;
  }
  return { ...m, revision: revision.parse(m.revision + 1), resolution: r };
}

const outcomeSource = z.union([operationalMatter, privateMatter]);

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
    const resolution = outcomes.get(parsed.data.matterId)?.resolution ?? null;
    return [compactRecord.parse({ ...parsed.data, resolution })];
  }).sort((a, b) => b.at - a.at || (a.deliveryId < b.deliveryId ? -1 : a.deliveryId === b.deliveryId ? 0 : 1));
  return { recent: records.slice(0, limit), matching: records.find(r => r.matterId === matterId) ?? null };
}
