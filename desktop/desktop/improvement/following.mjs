// Goals > Following up: the owner's private follow-up rows ("continuous-improvement-v1").
// Only an explicit "Track this" or a commitment the agent itself undertakes creates a row.
// Incidental observations, dismissed suggestions and experiments never do. One matter per
// (host, person, evidence, event): a repeat, a duplicate receipt, an offline replay or a
// promotion to a goal reuses the same row and the same scheduled check, never a second watcher.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { writeAtomic } from '../atomic-write.mjs';
import { defineTool } from '../providers/provider.mjs';
import { isOwnerOnlyChat } from '../continuity-guard.mjs';
import { turnLive } from '../child-work.mjs';
import { IMPROVEMENT, access, applied, command, compact, id, journalEntry, matterEvent, preflight, time, version } from './contract.mjs';
import { editMatter, followingRows, matterKey, privateMatter, watches } from './follow-up.mjs';

/** Off until integration enables it after the benchmark passes. */
export const followingEnabled = (env = process.env) => env.BOTKINS_ENABLE_FOLLOWING === '1';
export const FOLLOWING_METHODS = ['improvementRead', 'improvementMutate'];
/** What may create a row. Anything else (an observation, a dismissal, an experiment) is refused. */
export const ORIGINS = Object.freeze(['person', 'commitment']);
const MATTER_COMMANDS = new Set(['track', 'snooze', 'handle', 'stop', 'reassign', 'linkGoal']);
const JOURNAL_LIMIT = 1000;
const EVENT_LIMIT = 50;

/** The synced owner-only part. `policy` joins it at integration; clients read only `following`. */
export const followingPart = z.strictObject({
  version, hostId: id,
  following: z.array(z.strictObject({
    matterId: id, revision: z.int().nonnegative(), botId: id, title: compact, next: compact, nextCheckAt: time,
    state: z.enum(['pending', 'waiting', 'snoozed']), checkPending: z.boolean(), projectionId: id, goalId: id.optional(),
  })),
});
const stored = z.strictObject({
  version, hostId: id, matters: watches, events: z.record(id, z.array(matterEvent)), journal: z.array(journalEntry),
});

/** A source reference names its namespace first: `chat:<chatId>[:<messageId>]`. */
export function sourceParts(sourceId) {
  const [kind, chatId, messageId] = String(sourceId).split(':');
  return { kind, ...(chatId && { chatId }), ...(messageId && { messageId }) };
}

const refuse = status => ({ version: 1, status });
const conflict = (reason, currentRevision) => ({ version: 1, status: 'conflict', reason, currentRevision });

export class Following {
  /**
   * @param {{ dir?: string, state?: any, save?: () => void }} ws
   * @param {{ file?: string|null, now?: () => number, newId?: () => string, enabled?: boolean }} [options]
   */
  constructor(ws, options = {}) {
    this.ws = ws;
    this.enabled = options.enabled ?? followingEnabled();
    this.file = options.file !== undefined ? options.file : ws?.dir ? join(ws.dir, 'following.json') : null;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.state = this.#load();
  }

  #load() {
    // A host-local identity, kept with the rows so a matter's key never changes across restarts.
    const empty = { version: 1, hostId: 'h-' + this.newId(), matters: [], events: {}, journal: [] };
    if (!this.file || !existsSync(this.file)) return empty;
    // A damaged file keeps its bytes for repair; the rows stay empty rather than guessing.
    const parsed = stored.safeParse(JSON.parse(readFileSync(this.file, 'utf8')));
    if (!parsed.success) throw new Error('Following up could not be read. Nothing was changed.');
    return parsed.data;
  }

  #commit(next) {
    const checked = stored.parse(next);
    if (this.file) writeAtomic(this.file, JSON.stringify(checked));
    this.state = checked;
    this.ws?.save?.();
  }

  /** The owner's bots: a member's bot never carries the owner's follow-ups. */
  ownerBotIds() {
    return (this.ws?.state?.bots ?? []).filter(b => !b.createdBy || b.createdBy === 'owner').map(b => b.id);
  }

  /** The host's view of an owner request from the window or a trusted paired device (desktop/device-call.mjs refuses the rest). */
  context() {
    return {
      hostId: this.state.hostId, principal: { kind: 'owner' }, device: 'desktop', synced: true,
      capabilities: [IMPROVEMENT.capability], privateContext: true, ownerBotIds: this.ownerBotIds(),
    };
  }

  /** The owner-only sync part, or undefined while the feature is off. */
  part() {
    if (!this.enabled) return undefined;
    const ctx = this.context();
    return followingPart.parse({ version: 1, hostId: ctx.hostId, following: followingRows(this.state.matters, ctx) });
  }

  /** Owner detail read: source, resolution history and lifecycle history for one matter. */
  read(input) {
    if (!this.enabled) return refuse('unsupported');
    const ctx = this.context();
    const status = access(ctx, input);
    if (status !== 'ok') return refuse(status);
    if (input.type !== 'matter') return refuse('unsupported');
    const m = this.state.matters.find(row => row.matterId === input.matterId && ctx.ownerBotIds.includes(row.botId));
    if (!m) return refuse('not-found');
    const history = (m.resolutionJournal ?? (m.resolution ? [{ response: m.resolution }] : [])).map(e => e.response);
    return {
      version: 1, hostId: ctx.hostId, type: 'matter', matterId: m.matterId, revision: m.revision,
      sourceId: m.sourceId, sourceRevision: m.sourceRevision, history, events: this.state.events[m.matterId] ?? [],
    };
  }

  /** A person's change from Goals (`origin` person), or an agent's own commitment (`origin` commitment). */
  mutate(input, { origin = 'person', authorizedGoalIds = [], eventKey } = {}) {
    if (!this.enabled) return refuse('unsupported');
    if (!ORIGINS.includes(origin)) return refuse('forbidden');
    const ctx = this.context();
    const status = access(ctx, input);
    if (status !== 'ok') return refuse(status);
    const cmd = command.parse(input);
    if (!MATTER_COMMANDS.has(cmd.type)) return refuse('unsupported');
    const prior = this.state.journal.find(e => e.hostId === cmd.hostId && e.receipt.idempotencyKey === cmd.idempotencyKey);
    if (cmd.type === 'track') return this.#track(ctx, cmd, prior, origin, eventKey);
    const m = this.state.matters.find(row => row.matterId === cmd.matterId);
    if (!m || !ctx.ownerBotIds.includes(m.botId)) return refuse('not-found');
    const plan = preflight(ctx, cmd, m.revision, prior);
    if (plan.kind === 'return') return plan.result;
    if (m.job.nextCheckAt === null) return conflict('terminal', m.revision);
    let next;
    try {
      next = editMatter(m, cmd, { ...ctx, authorizedGoalIds });
    } catch (error) {
      if (/goal/i.test(String(error?.message))) return refuse('not-found');
      return refuse('forbidden');
    }
    const at = this.now();
    const event = cmd.type === 'snooze' ? { at, kind: 'snoozed', nextCheckAt: cmd.nextCheckAt }
      : cmd.type === 'handle' ? { at, kind: 'handled' }
      : cmd.type === 'stop' ? { at, kind: 'stopped' }
      : cmd.type === 'reassign' ? { at, kind: 'reassigned', botId: cmd.botId }
      : cmd.goalId ? { at, kind: 'linked', goalId: cmd.goalId } : { at, kind: 'unlinked' };
    return this.#write(plan, next, event);
  }

  #track(ctx, cmd, prior, origin, eventKey) {
    const key = { hostId: cmd.hostId, person: 'owner', evidenceKey: sourceParts(cmd.sourceId).kind || 'source', eventKey: eventKey ?? cmd.sourceId };
    const existing = this.state.matters.find(m => matterKey(m) === matterKey(key));
    const plan = preflight(ctx, cmd, 0, prior);
    if (plan.kind === 'return') return plan.result;
    const at = this.now();
    if (existing) {
      // The same event again: one row. An agent never revives a watch the person stopped or
      // that closed; the person's own Track this reopens the same identity.
      const terminal = existing.job.nextCheckAt === null;
      if (terminal && origin !== 'person') return conflict('terminal', existing.revision);
      if (!terminal) return this.#write({ ...plan, revision: existing.revision }, existing, null);
      const reopened = privateMatter.parse({
        ...existing, revision: existing.revision + 1, state: 'waiting', checkPending: false,
        title: cmd.title, next: cmd.next, job: { ...existing.job, nextCheckAt: cmd.nextCheckAt },
      });
      return this.#write({ ...plan, revision: reopened.revision }, reopened, { at, kind: 'reopened', nextCheckAt: cmd.nextCheckAt });
    }
    const matterId = 'm-' + this.newId();
    const matter = privateMatter.parse({
      version: 1, hostId: cmd.hostId, person: 'owner', botId: cmd.botId, matterId, revision: 1,
      sourceId: cmd.sourceId, evidenceKey: key.evidenceKey, eventKey: key.eventKey, sourceRevision: '1',
      title: cmd.title, next: cmd.next, state: 'waiting', checkPending: false,
      job: { jobId: 'job-' + matterId, nextCheckAt: cmd.nextCheckAt },
      projection: { projectionId: 'p-' + matterId, visibility: 'private' },
      lastDeliveryId: null, resolution: null,
    });
    return this.#write(plan, matter, { at, kind: origin === 'commitment' ? 'committed' : 'tracked', botId: cmd.botId, nextCheckAt: cmd.nextCheckAt });
  }

  /** Persist the receipt WITH the change, never before or after it. */
  #write(plan, matter, event) {
    const entry = applied(plan, matter.matterId);
    const matters = this.state.matters.some(m => m.matterId === matter.matterId)
      ? this.state.matters.map(m => (m.matterId === matter.matterId ? matter : m))
      : [...this.state.matters, matter];
    const events = event
      ? { ...this.state.events, [matter.matterId]: [...(this.state.events[matter.matterId] ?? []), event].slice(-EVENT_LIMIT) }
      : this.state.events;
    this.#commit({ version: 1, hostId: this.state.hostId, matters, events, journal: [...this.state.journal, entry].slice(-JOURNAL_LIMIT) });
    return entry.receipt;
  }

  /**
   * An agent's own commitment from the owner's private chat. `eventKey` names the underlying
   * event (an order, a refund) so a duplicate receipt or a second wording adds no second row.
   */
  commit(bot, chat, { title, next, nextCheckAt, eventKey }) {
    if (!this.enabled) throw new Error('Following up is off on this computer.');
    if (!this.ownerBotIds().includes(bot.id)) throw new Error('Only the owner\'s agents keep follow-ups.');
    const ctx = this.context();
    const sourceId = 'chat:' + chat.id;
    const key = eventKey ? 'commit:' + String(eventKey).slice(0, 120) : sourceId;
    return this.mutate({
      version: 1, hostId: ctx.hostId, idempotencyKey: 'commit-' + this.newId(), expectedRevision: 0,
      type: 'track', botId: bot.id, sourceId, title, next, nextCheckAt,
    }, { origin: 'commitment', eventKey: key });
  }

  /** `follow_up_commit`: only in the owner's own chat, only while on, never for an observation. */
  tools(bot, chat, run, task) {
    if (!this.enabled || !chat || !task || !isOwnerOnlyChat(this.ws, chat) || !this.ownerBotIds().includes(bot.id)) return [];
    return [defineTool('follow_up_commit', {
      description: 'Add a follow-up you yourself commit to, to the person\'s Goals > Following up. Use only when you promise to check back on something (for example "I\'ll follow up until the refund arrives") or the person asks you to track it. Never for something you merely noticed, a suggestion they dismissed, or an experiment. eventKey names the underlying thing (an order or refund number) so a repeat or a duplicate receipt reuses the same row. nextCheckAt is an ISO 8601 time.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['title', 'next', 'nextCheckAt'],
        properties: { title: { type: 'string' }, next: { type: 'string' }, nextCheckAt: { type: 'string' }, eventKey: { type: 'string' } },
      },
      handler: (args) => {
        if (task.stopped || this.ws.closing || !turnLive(this.ws, chat, task)) throw new Error('This turn is no longer active');
        const at = Date.parse(String(args?.nextCheckAt ?? ''));
        if (!Number.isFinite(at)) throw new Error('Give nextCheckAt as an ISO 8601 time.');
        const result = this.commit(bot, chat, { title: String(args.title ?? '').trim().slice(0, 320), next: String(args.next ?? '').trim().slice(0, 320), nextCheckAt: at, ...(args.eventKey && { eventKey: String(args.eventKey) }) });
        return JSON.stringify(result.status === 'applied'
          ? { ok: true, matterId: result.targetId, note: 'Shown privately in Goals > Following up.' }
          : { ok: false, reason: result.reason ?? result.status, note: result.reason === 'terminal' ? 'The person stopped or closed this follow-up. Do not restart it.' : undefined });
      },
    })];
  }
}
