// Pure reference rules for the host's first-run/migration boundary and automatic work.
import { z } from 'zod';
import { access, authorized, authorizedWork, command, id, learningReceipt, policyRecord } from './contract.mjs';

/** @typedef {import('./contract.mjs').HostContext} HostContext */
/** @typedef {import('./contract.mjs').WorkContext} WorkContext */
/** @typedef {import('./contract.mjs').Scope} Scope */
/** @typedef {z.infer<typeof policyRecord>} Policy */

const origin = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('new') }),
  z.strictObject({ kind: z.literal('upgrade'),
    settings: z.object({ selfImprovement: z.boolean().optional() }),
    bots: z.array(z.object({ id, createdBy: id.optional(), learning: z.object({ on: z.boolean().optional() }).optional() })),
  }),
]);

// The host supplies provenance BEFORE applying preference defaults. Only run on
// absent v1 state. Resume an interrupted setup from its persisted policy instead.
/** @param {string} hostId @param {unknown} input */
export function initialPolicy(hostId, input) {
  const source = origin.parse(input);
  const upgrade = source.kind === 'upgrade';
  return policyRecord.parse({
    version: 1, hostId, person: 'owner', revision: 0, consent: upgrade ? 'legacy' : 'new',
    // Preserve HillClimber.hostOn/enabled's old defaults without manufacturing a Yes.
    hostOn: upgrade && source.settings.selfImprovement !== false, showUpdates: false,
    optedOut: upgrade ? source.bots.filter(b => (b.createdBy ?? 'owner') === 'owner' && b.learning?.on === false)
      .map(b => b.id).sort() : [],
  });
}

/** @param {Policy} policy @param {HostContext} ctx @param {'first-agent'|'pair'} flow @param {string} botId */
export function setupDue(policy, ctx, flow, botId) {
  return flow === 'first-agent' && policy.consent === 'new' && policyRecord.safeParse(policy).success &&
    !!ctx.firstBotId && botId === ctx.firstBotId && authorized(ctx, policy.hostId, botId);
}

// Mirror only these old fields for rollback. An absent selfImprovement or report
// used to mean true. This projection is never an input to a second migration.
/** @param {Policy} policy @param {Scope} scope */
export function legacyProjection(policy, scope) {
  const valid = policyRecord.safeParse(policy).success && policy.hostId === scope.hostId;
  const mine = valid && scope.person === 'owner' && id.safeParse(scope.botId).success;
  return { selfImprovement: valid && policy.hostOn,
    learning: { on: mine && !policy.optedOut.includes(scope.botId), report: mine && policy.showUpdates } };
}

/** @param {Policy} current @param {unknown} input @param {HostContext} ctx */
export function policyAfter(current, input, ctx) {
  const policy = policyRecord.parse(current);
  if (access(ctx, input) !== 'ok' || ctx.hostId !== policy.hostId) throw new Error('Owner access required');
  const op = command.parse(input);
  if (op.expectedRevision !== policy.revision) throw new Error('Revision conflict');
  switch (op.type) {
    case 'setup':
      if (!setupDue(policy, ctx, 'first-agent', op.botId)) throw new Error('Setup unavailable');
      policy.consent = op.answer;
      policy.hostOn = op.answer === 'yes';
      break;
    case 'consent':
      policy.consent = op.answer;
      policy.hostOn = op.answer === 'yes';
      break;
    case 'updates':
      policy.showUpdates = op.showUpdates;
      break;
    case 'agent': {
      const ids = new Set(policy.optedOut);
      if (op.optedOut) ids.add(op.botId);
      else ids.delete(op.botId);
      policy.optedOut = [...ids].sort();
      break;
    }
    default: throw new Error('Not a policy mutation');
  }
  return policyRecord.parse({ ...policy, revision: policy.revision + 1 });
}

// For a host-resolved scope only. A default for future owner bots is not an access grant.
// Explicit memory, tracking, reminders, history and outreach have their own permissions.
/** @param {Policy} policy @param {Scope} scope */
export function effective(policy, scope) {
  const { selfImprovement, learning } = legacyProjection(policy, scope);
  return { automatic: selfImprovement && learning.on, showUpdates: learning.report };
}

/** @param {Policy} policy @param {'report'|'idea'|'repair'|'share-suggestion'|'decision'|'reminder'|'failed-work'} kind */
export function visibility(policy, kind) {
  if (['decision', 'reminder', 'failed-work'].includes(kind)) return 'visible';
  return policy.showUpdates ? 'visible' : 'history'; // Visibility never authorizes sharing.
}

// Capture at observation time, never at queue drain. Require this same ticket for
// inference, training, learning upkeep, review and immediately before committing.
/** @param {WorkContext} ctx @param {Policy} policy @param {Scope} scope */
export function reviewTicket(ctx, policy, scope) {
  if (!authorizedWork(ctx, scope.hostId, scope.botId) || !effective(policy, scope).automatic) return null;
  return { version: 1, hostId: scope.hostId, person: scope.person, botId: scope.botId, policyRevision: policy.revision };
}

/** @param {WorkContext} ctx @param {Policy} policy @param {Scope} scope @param {ReturnType<typeof reviewTicket>} ticket */
export function canCommit(ctx, policy, scope, ticket) {
  const now = reviewTicket(ctx, policy, scope);
  return !!now && !!ticket && ticket.version === now.version && ticket.hostId === now.hostId &&
    ticket.person === now.person && ticket.botId === now.botId && ticket.policyRevision === now.policyRevision;
}

// Read the target's live revision under the write lock, not a value from history or the client.
/** @param {HostContext} ctx @param {unknown} entry @param {unknown} input @param {number} currentRevision */
export function canUndo(ctx, entry, input, currentRevision) {
  const saved = learningReceipt.safeParse(entry);
  const op = command.safeParse(input);
  return saved.success && op.success && op.data.type === 'undo' && access(ctx, input) === 'ok' &&
    authorized(ctx, saved.data.hostId, saved.data.botId) && saved.data.status === 'applied' &&
    saved.data.changeId === op.data.changeId && saved.data.afterRevision === currentRevision &&
    op.data.expectedRevision === currentRevision;
}

/** @param {WorkContext} ctx @param {Scope} scope @param {unknown} entry */
export function recoveryFor(ctx, scope, entry) {
  const saved = learningReceipt.safeParse(entry);
  if (!saved.success || saved.data.kind !== 'recovery' || saved.data.status !== 'applied' ||
      !authorizedWork(ctx, scope.hostId, scope.botId) || scope.hostId !== saved.data.hostId ||
      scope.person !== saved.data.person || scope.botId !== saved.data.botId) return null;
  return saved.data.strategy;
}
