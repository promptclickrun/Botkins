// v1 specification only. No RPC registration, timers, persistence or capability advertisement.
// One selected host; Link arguments never supply a principal, grant, bot list or setup state.
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const IMPROVEMENT = Object.freeze({
  version: 1, capability: 'continuous-improvement-v1', part: 'improvement',
  read: 'improvementRead', mutate: 'improvementMutate',
});
export const id = z.string().min(1).max(200).regex(/^[^\s\x00-\x1f\x7f]+$/u);
export const revision = z.int().nonnegative();
export const time = z.int().positive(); // Unix milliseconds
export const compact = z.string().min(1).max(320).regex(/^[^\x00-\x1f\x7f]+$/u).refine(s => !!s.trim());
export const version = z.literal(IMPROVEMENT.version);
const base = { version, hostId: id };
const owned = { ...base, person: z.literal('owner') };
export const scoped = { ...owned, botId: id };
const distinctIds = z.array(id).refine(ids => new Set(ids).size === ids.length);
const answer = z.enum(['yes', 'no']);
export const policyRecord = z.strictObject({
  ...owned, revision, consent: z.enum(['new', 'skipped', 'legacy', 'yes', 'no']),
  hostOn: z.boolean(), showUpdates: z.boolean(), optedOut: distinctIds,
}).refine(p => p.consent === 'legacy' || p.hostOn === (p.consent === 'yes'));

const active = z.enum(['pending', 'waiting', 'snoozed']);
export const followingRow = z.strictObject({
  matterId: id, revision, botId: id, title: compact, next: compact, nextCheckAt: time,
  state: active, checkPending: z.boolean(), projectionId: id, goalId: id.optional(),
});
// Owner-only sync part. No journal, evidence, strategies or history in sync, settings or shared goals.
export const linkPart = z.strictObject({ version, policy: policyRecord, following: z.array(followingRow) })
  .refine(({ following }) => new Set(following.map(r => r.matterId)).size === following.length &&
    new Set(following.map(r => r.projectionId)).size === following.length);

const metrics = z.strictObject({ before: z.number(), after: z.number(), inputTokens: revision, outputTokens: revision });
const change = {
  ...scoped, changeId: id, at: time, targetId: id, beforeRevision: revision, afterRevision: revision,
  status: z.enum(['applied', 'undone']), summary: compact, why: compact, evidenceIds: distinctIds.min(1),
  metrics: metrics.optional(),
};
export const learningReceipt = z.discriminatedUnion('kind', [
  z.strictObject({ ...change, kind: z.enum(['correction', 'inference']), target: z.literal('preference') }),
  z.strictObject({ ...change, kind: z.literal('recovery'), target: z.literal('strategy'),
    strategy: z.strictObject({ operation: z.literal('read'), verified: z.literal(true), ref: id }) }),
]).refine(r => r.afterRevision === r.beforeRevision + 1 && (r.kind !== 'inference' || r.evidenceIds.length >= 2));

export const query = z.discriminatedUnion('type', [
  z.strictObject({ ...base, type: z.literal('history'), botId: id }),
  z.strictObject({ ...base, type: z.literal('matter'), matterId: id }),
]);
export const resolutionRecord = z.strictObject({
  resolutionId: id, matterId: id, deliveryId: id, sourceRevision: id, at: time,
  outcome: z.enum(['intentional', 'handled', 'corrected', 'dismissed', 'remind']), summary: compact,
});
// Lifecycle history for the owner's detail read only. Never in the projection or a shared goal.
export const matterEvent = z.strictObject({
  at: time,
  kind: z.enum(['tracked', 'committed', 'reopened', 'snoozed', 'handled', 'stopped', 'linked', 'unlinked', 'reassigned']),
  botId: id.optional(), nextCheckAt: time.optional(), goalId: id.optional(),
});
const refused = z.strictObject({
  version, status: z.enum(['forbidden', 'wrong-host', 'unsynced', 'unsupported', 'invalid', 'not-found']),
});
export const readResult = z.union([
  refused,
  z.strictObject({ ...base, type: z.literal('history'), entries: z.array(learningReceipt) })
    .refine(r => r.entries.every(e => e.hostId === r.hostId)),
  z.strictObject({ ...base, type: z.literal('matter'), matterId: id, revision, sourceId: id, sourceRevision: id,
    history: z.array(resolutionRecord), events: z.array(matterEvent).optional() }).refine(r => r.history.every(e => e.matterId === r.matterId)),
]);

// expectedRevision addresses the policy, one matter (0 for a new identity), or the
// current revision of the private undo target. Resolve opaque references on the host.
const write = { ...base, idempotencyKey: id, expectedRevision: revision };
const edit = { ...write, matterId: id };
export const command = z.discriminatedUnion('type', [
  z.strictObject({ ...write, type: z.literal('setup'), botId: id, answer: z.enum(['yes', 'no', 'skipped']) }),
  z.strictObject({ ...write, type: z.literal('consent'), answer }),
  z.strictObject({ ...write, type: z.literal('updates'), showUpdates: z.boolean() }),
  z.strictObject({ ...write, type: z.literal('agent'), botId: id, optedOut: z.boolean() }),
  z.strictObject({ ...write, type: z.literal('undo'), changeId: id }),
  z.strictObject({ ...write, type: z.literal('track'), expectedRevision: z.literal(0), botId: id,
    sourceId: id, title: compact, next: compact, nextCheckAt: time }),
  z.strictObject({ ...edit, type: z.literal('snooze'), nextCheckAt: time }),
  z.strictObject({ ...edit, type: z.enum(['handle', 'stop']) }),
  z.strictObject({ ...edit, type: z.literal('reassign'), botId: id }),
  // Promotion uses the same link after the existing board has created/authorized the goal.
  z.strictObject({ ...edit, type: z.literal('linkGoal'), goalId: id.nullable() }),
]);
const receipt = z.strictObject({
  ...base, idempotencyKey: id, status: z.literal('applied'), targetId: id, revision: revision.positive(),
});
export const mutationResult = z.union([refused, receipt, z.strictObject({
  version, status: z.literal('conflict'), currentRevision: revision,
  reason: z.enum(['revision', 'key-reuse', 'setup-complete', 'terminal', 'stale-target']),
})]);

/** @typedef {{hostId:string, principal:{kind:string}, privateContext:boolean, ownerBotIds:string[]}} WorkContext */
/** @typedef {WorkContext & {device:string, synced:boolean, capabilities?:string[], firstBotId?:string}} HostContext */
/** @typedef {{hostId:string, person:string, botId:string}} Scope */
// The host establishes work scope from the authenticated origin and current bot
// ownership. A background review or operational lookup needs no paired device.
/** @param {WorkContext} ctx @param {string} hostId @param {string} botId */
export function authorizedWork(ctx, hostId, botId) {
  return ctx.privateContext === true && ctx.principal?.kind === 'owner' && ctx.hostId === hostId &&
    id.safeParse(botId).success && Array.isArray(ctx.ownerBotIds) && ctx.ownerBotIds.includes(botId);
}

/** @param {HostContext} ctx */
const privateOwner = ctx => ctx.privateContext === true && ctx.principal?.kind === 'owner' &&
  ['phone', 'desktop'].includes(ctx.device);
/** @param {HostContext} ctx */
const supported = ctx => Array.isArray(ctx.capabilities) && ctx.capabilities.includes(IMPROVEMENT.capability);
/** @param {HostContext} ctx @param {string} hostId @param {string} [botId] */
export function authorized(ctx, hostId, botId) {
  return privateOwner(ctx) && ctx.synced === true && supported(ctx) && ctx.hostId === hostId &&
    (botId === undefined || authorizedWork(ctx, hostId, botId));
}

const requestSchema = z.union([query, command]);
/** @param {HostContext} ctx @param {unknown} input */
export function access(ctx, input) {
  if (!privateOwner(ctx)) return 'forbidden';
  if (!ctx.synced) return 'unsynced';
  if (!supported(ctx) || !input || typeof input !== 'object' ||
      !('version' in input) || input.version !== IMPROVEMENT.version) return 'unsupported';
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return 'invalid';
  const request = parsed.data;
  if (request.hostId !== ctx.hostId) return 'wrong-host';
  return authorized(ctx, request.hostId, 'botId' in request ? request.botId : undefined) ? 'ok' : 'forbidden';
}

// Reject responses from a previous host, agent or detail view after an async hop.
/** @param {HostContext} ctx @param {unknown} request @param {unknown} reply */
export function matchesRead(ctx, request, reply) {
  if (access(ctx, request) !== 'ok') return false;
  const q = query.safeParse(request);
  const r = readResult.safeParse(reply);
  if (!q.success || !r.success || !('type' in r.data) || r.data.hostId !== ctx.hostId) return false;
  const target = q.data;
  return target.type === 'history'
    ? r.data.type === 'history' && r.data.entries.every(entry => entry.botId === target.botId)
    : r.data.type === 'matter' && r.data.matterId === target.matterId;
}

// An old settings patch may update unrelated fields. Never translate an unversioned
// full-form save into consent, an opt-out reset or a change of visibility.
/** @param {string} method @param {object} patch */
export function legacyEdit(method, patch) {
  const fields = method === 'setPreferences' ? ['selfImprovement'] : method === 'setBotLearning' ? ['on', 'report'] : [];
  return fields.some(key => Object.hasOwn(patch, key)) ? 'upgrade-required' : 'unrelated';
}

export const journalEntry = z.strictObject({ ...owned, fingerprint: z.string().regex(/^[a-f0-9]{64}$/), receipt })
  .refine(e => e.hostId === e.receipt.hostId);
/** @typedef {{kind:'commit', hostId:string, idempotencyKey:string, fingerprint:string, revision:number}} Commit */
/** @typedef {{kind:'return', result:z.infer<typeof mutationResult>}} Return */

// Under ONE serialized host transaction: re-authorize the resolved private subject,
// look up (hostId, owner, idempotencyKey), then call preflight. Only commit branches
// can change state. Persist applied(...) WITH the change, never before or after it.
// Replays return the old acknowledgement, not a replacement for current sync state.
/** @param {HostContext} ctx @param {unknown} input @param {number} currentRevision
 * @param {unknown} [prior] @returns {Commit | Return} */
export function preflight(ctx, input, currentRevision, prior) {
  const status = access(ctx, input);
  if (status !== 'ok') return { kind: 'return', result: { version: 1, status } };
  const parsed = command.safeParse(input);
  if (!parsed.success || !revision.safeParse(currentRevision).success) {
    return { kind: 'return', result: { version: 1, status: 'invalid' } };
  }
  const { hostId, idempotencyKey, expectedRevision } = parsed.data;
  // v1 commands are flat with scalar values. Hash canonical field order, not incoming wire order.
  const canonical = JSON.stringify(parsed.data, Object.keys(parsed.data).sort());
  const fingerprint = createHash('sha256').update(canonical).digest('hex');
  if (prior !== undefined) {
    const saved = journalEntry.safeParse(prior);
    if (!saved.success || saved.data.hostId !== hostId || saved.data.receipt.idempotencyKey !== idempotencyKey) {
      return { kind: 'return', result: { version: 1, status: 'forbidden' } };
    }
    if (saved.data.fingerprint === fingerprint) return { kind: 'return', result: saved.data.receipt };
    return { kind: 'return', result: { version: 1, status: 'conflict', reason: 'key-reuse', currentRevision } };
  }
  if (expectedRevision !== currentRevision) {
    return { kind: 'return', result: { version: 1, status: 'conflict', reason: 'revision', currentRevision } };
  }
  if (currentRevision === Number.MAX_SAFE_INTEGER) return { kind: 'return', result: { version: 1, status: 'invalid' } };
  return { kind: 'commit', hostId, idempotencyKey, fingerprint, revision: currentRevision + 1 };
}

/** @param {Commit} plan @param {string} targetId */
export function applied(plan, targetId) {
  const { hostId, fingerprint, idempotencyKey, revision } = plan;
  return journalEntry.parse({ version: 1, hostId, person: 'owner', fingerprint,
    receipt: { version: 1, hostId, idempotencyKey, status: 'applied', targetId, revision } });
}
