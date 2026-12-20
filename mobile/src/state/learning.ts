// Learn as you go on the phone ("learning-policy-v1", desktop/desktop/learning-policy.mjs), kept per computer.
//
// - Every read and write names its computer (callHost): the bot's own computer or the one Settings is for.
//   Nothing falls back to another computer. Nothing is read or sent before that computer is online, synced live,
//   has the capability and this person owns it.
// - Each change is one intent with one request id (desktop/src/shared/learningConsent.ts), every write with the
//   revision it was made against. The computer applies it when nothing it changes moved since
//   (link/learning-rules.mjs). A conflict is final: never resent, never re-minted, so an old tap never becomes a
//   new decision. The one exception is P0's predecessor rule (learningConsent.ts queueIntent and afterAnswer): an
//   intent is marked `sent` (and saved) before it can reach the computer, and a later change to its field waits for
//   its answer (`after`), then takes the revision the computer reported for it. Both survive the keychain, a
//   restart, a computer switch and Try again, which resends the same request id.
// - What waits is kept per computer in the keychain, with an index of the computers that have work, one write at a
//   time. At launch and on every reconnect the index and the paired computers are read and their work is sent once,
//   with no screen open. A keychain that can't be read is never taken as empty or written over: edits wait in memory
//   and are not called saved. When it reads again, an older kept edit never wins over a newer one from this session.
// - Each intent is sent once per try. What the computer couldn't save (a storage error, a record held for recovery)
//   stays, says so, and is tried again with the same request id on the next reconnect, marker change, screen open
//   or Try again: never dropped, never a loop.
// - The owner-only marker `settings.learningRevision` (-1 while held for recovery) reads the view again when it
//   moves, so an answer on another device clears an open question here.
// - Switching computers or losing the owner role drops what showed, never what waits. Each send belongs to one
//   generation; a reply that lands after a switch is not applied, and the new generation sends what is left.
import { create } from "zustand";
import { callHost, hostView, pooledEntries } from "@/state/link";
import { forget, keep, readKept } from "@/state/keep";
import { onComputerChange, showToast, useApp } from "@/state/store";
import { afterAnswer, agentIntent, type Intent, LEARNING_COPY, LEARNING_POLICY_CAP, type PolicyChange, type PolicyResult, type PolicyView, policyAvailable, policyHeld, queueIntent, recoveryMessage, sendIntent, setupIntent, switchIntent } from "../../../desktop/src/shared/learningConsent";

const KEY = "botkins.learning.intents.v2.";
const INDEX = "botkins.learning.hosts.v2";

export type SetupOutcome = { answer: "yes" | "no" | "skip"; requestId: string; result?: "applied" | "answered" | "failed"; consent?: string };
export type HostLearning = {
  view: PolicyView | null;
  queue: Intent[];
  /** Whether what waits is in the keychain (false: it couldn't be read or written yet). */
  durable: boolean;
  /** The automatic sends stopped; what waits is kept until the next trigger or Try again. */
  held: string | null;
  message: string;
  /** The setup question was shown for this computer by this phone's first-bot step. */
  asked: boolean;
  setup?: SetupOutcome;
};
const blank = (): HostLearning => ({ view: null, queue: [], durable: true, held: null, message: "", asked: false });

export const useLearning = create<{ hosts: Record<string, HostLearning> }>(() => ({ hosts: {} }));
export const hostLearning = (host: string | null | undefined): HostLearning => (host && useLearning.getState().hosts[host]) || blank();

/** Bumped when what showed for a computer is dropped (a switch, a role change): late replies are not applied. */
const generation = new Map<string, number>();
const gen = (host: string) => generation.get(host) ?? 0;
function patch(host: string, change: Partial<HostLearning> | ((s: HostLearning) => Partial<HostLearning>), at = gen(host)) {
  if (gen(host) !== at) return false;
  useLearning.setState((state) => {
    const current = state.hosts[host] ?? blank();
    return { hosts: { ...state.hosts, [host]: { ...current, ...(typeof change === "function" ? change(current) : change) } } };
  });
  return true;
}
/** Drops what showed for a computer and moves it to a new generation. What waits stays. */
function forgetShown(host: string) {
  generation.set(host, gen(host) + 1);
  patch(host, (s) => ({ view: null, held: null, message: "", asked: false, setup: undefined, queue: s.queue }));
}
onComputerChange(() => {
  for (const host of Object.keys(useLearning.getState().hosts)) forgetShown(host);
  readyHosts.clear();
  void discover();
});

// ── Keychain: per computer, an index of computers with work, one write at a time ──
const keyFor = (host: string) => KEY + host.replace(/[^A-Za-z0-9._-]/g, "_");
const loaded = new Set<string>();
/** The newest edit of each switch this session already settled: an older kept edit never wins over it. */
const settledAt = new Map<string, number>();
const markSettled = (host: string, intent: Intent) => settledAt.set(host + ":" + intent.key, Math.max(settledAt.get(host + ":" + intent.key) ?? 0, intent.at));
const newer = (host: string, kept: Intent, queue: Intent[]) =>
  kept.at > (settledAt.get(host + ":" + kept.key) ?? 0) && !queue.some((q) => q.key === kept.key && q.at >= kept.at);

let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(work: () => Promise<T>): Promise<T> => {
  const run = chain.then(work, work);
  chain = run.catch(() => {});
  return run;
};

async function loadKept(host: string): Promise<boolean> {
  if (loaded.has(host)) return true;
  return serial(async () => {
    if (loaded.has(host)) return true;
    try {
      const raw = await readKept(keyFor(host));
      const kept = raw ? (JSON.parse(raw) as Intent[]) : [];
      loaded.add(host);
      // Kept edits go first, in their saved order with their `sent` and `after`; edits made this session are queued
      // after them as if made now (one replaces an unsent kept change and waits for one that may have been sent). An
      // unsent kept edit older than one this session already settled or still has is dropped; a sent one never is,
      // since it may have reached the computer and a follower waits for its answer.
      let changed = false;
      patch(host, (s) => {
        const fresh = kept.filter((k) => !s.queue.some((q) => q.requestId === k.requestId));
        const stale = new Set(fresh.filter((k) => !k.sent && !newer(host, k, s.queue)).map((k) => k.requestId));
        const base = fresh.filter((k) => !stale.has(k.requestId)).map((k) => (k.after && stale.has(k.after) ? (({ after: _released, ...free }) => free)(k) : k));
        const queue = s.queue.reduce(queueIntent, base);
        changed = stale.size > 0 || s.queue.length > 0 || !s.durable;
        return { queue };
      }, gen(host));
      // What the keychain holds now matches what waits: stale edits go, unsaved ones are written (after this read).
      if (changed) void persist(host);
      return true;
    } catch {
      patch(host, { durable: false });
      return false;
    }
  });
}

let indexed: Set<string> | null = null;
async function readIndex(): Promise<Set<string> | null> {
  if (indexed) return indexed;
  try {
    const raw = await readKept(INDEX);
    indexed = new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return null;
  }
  return indexed;
}

/** Writes what waits for a computer, after its kept edits are read and merged. Never over what couldn't be read. */
async function persist(host: string): Promise<void> {
  if (!(await loadKept(host))) return;
  await serial(async () => {
    const queue = hostLearning(host).queue;
    try {
      if (queue.length) await keep(keyFor(host), JSON.stringify(queue));
      else await forget(keyFor(host));
      const index = await readIndex();
      if (!index) throw new Error("index unreadable");
      const had = index.has(host);
      if (queue.length) index.add(host);
      else index.delete(host);
      if (had !== index.has(host)) {
        if (index.size) await keep(INDEX, JSON.stringify([...index]));
        else await forget(INDEX);
      }
      patch(host, { durable: true });
    } catch {
      patch(host, { durable: false });
    }
  });
}

// ── Whether a computer can take a learning read or write now ──
function hostStatus(host: string) {
  const view = hostView(host);
  const pooled = pooledEntries().find((entry) => entry.pairing.serverId === host);
  const app = useApp.getState();
  const synced = pooled ? pooled.synced : app.pairing?.serverId === host && app.synced;
  const meta = view.parts.meta;
  return {
    paired: !!pooled || app.pairing?.serverId === host,
    synced: !!synced && view.link === "online",
    capable: !!meta?.capabilities?.includes(LEARNING_POLICY_CAP),
    owner: !!meta && meta.you?.kind !== "member",
    member: !!meta && meta.you?.kind === "member",
    marker: (view.parts.settings as { learningRevision?: number } | undefined)?.learningRevision,
  };
}
export const learningReady = (host: string) => {
  const s = hostStatus(host);
  return s.paired && s.synced && s.capable && s.owner;
};

/** Reads the computer's view and what this phone still has to send there, then sends it. */
export async function loadLearning(host: string | null | undefined): Promise<void> {
  if (!host) return;
  await loadKept(host);
  if (!learningReady(host)) return;
  const at = gen(host);
  try {
    const view = await callHost<PolicyView>(host, "learningPolicy");
    // A slower read never replaces a newer view. A record held for recovery shows its message and holds what waits.
    const held = recoveryMessage(view);
    patch(host, (s) => (fresher(s.view, view) ? { view, message: held ?? (s.held ? s.message : ""), held } : {}), at);
    if (held) return;
  } catch (error) {
    patch(host, { message: error instanceof Error ? error.message : "Botkins couldn't read the learning settings." }, at);
  }
  await flushLearning(host);
}
const fresher = (held: PolicyView | null, next: PolicyView) => !policyAvailable(held) || !policyAvailable(next) || next.revision >= held.revision;

const running = new Map<string, Promise<void>>();
/**
 * Sends what waits for one computer, in order. The send belongs to this generation: after a switch it stops and
 * the new generation sends what is left. Stops when it can't reach the computer or what waits is held.
 */
export function flushLearning(host: string): Promise<void> {
  const owner = host + "#" + gen(host);
  // One send per computer and generation; a caller that finds one running waits for it, then sends what it left.
  const busy = running.get(owner);
  if (busy) return busy.then(() => (hostLearning(host).queue.length && !hostLearning(host).held && learningReady(host) ? flushLearning(host) : undefined));
  const run = flushOnce(host).finally(() => running.delete(owner));
  running.set(owner, run);
  return run;
}

// Removing a bot doesn't advance the policy revision. Only a fresh owner roster can distinguish
// an ineligible bot from a failed delivery. Never infer removal from an error string or a cached view.
async function retireMissingAgent(host: string, botId: string, revision: number, current: () => boolean): Promise<boolean> {
  if (!current() || policyHeld(hostLearning(host).view, hostStatus(host).marker)) return false;
  const pending = hostLearning(host).queue.filter((i) => i.change.agent?.botId === botId);
  let view: PolicyView;
  try {
    view = await callHost<PolicyView>(host, "learningPolicy");
  } catch (error) {
    if (current() && !policyHeld(hostLearning(host).view, hostStatus(host).marker)) {
      const reason = error instanceof Error && error.message ? error.message : LEARNING_COPY.notSavedYet;
      patch(host, { held: reason, message: reason });
    }
    return false;
  }
  if (!current()) return false;
  const state = hostLearning(host);
  const marker = hostStatus(host).marker;
  if (policyHeld(state.view, marker)) return false;
  const held = recoveryMessage(view);
  if (held) {
    patch(host, { view, held, message: held });
    return false;
  }
  if (!policyAvailable(view) || view.v !== 1 || !Number.isSafeInteger(view.revision) || !fresher(state.view, view) ||
      view.revision < Math.max(marker ?? 0, revision)) return false;
  if (!Array.isArray(view.agents) || !view.agents.every((a) => !!a?.id && typeof a.id === "string" && a.id !== botId)) return false;

  // A tap made during verification keeps its place and its original revision.
  let queue = state.queue;
  for (const edit of pending) {
    markSettled(host, edit);
    queue = afterAnswer(queue, edit, null);
  }
  const message = "Couldn't save a learning change. The bot is no longer available to you.";
  patch(host, { view, queue, message });
  showToast(message, "error");
  await persist(host);
  return true;
}

async function flushOnce(host: string): Promise<void> {
  const at = gen(host);
  try {
    while (gen(host) === at && learningReady(host) && !hostLearning(host).held) {
      // Held for recovery (marker -1 or a recovery view): nothing is sent, and what waits stays.
      if (policyHeld(hostLearning(host).view, hostStatus(host).marker)) return;
      const intent = hostLearning(host).queue[0];
      if (!intent) return;
      // It may reach the computer from here on: a later change to its field waits for its answer. Saved first, so a
      // restart mid-send knows too.
      if (!intent.sent) {
        patch(host, (s) => ({ queue: s.queue.map((i) => (i.requestId === intent.requestId ? { ...i, sent: true } : i)) }), at);
        await persist(host);
        if (gen(host) !== at) return;
      }
      const current = () => gen(host) === at && learningReady(host);
      let out;
      try {
        out = await sendIntent({ ...intent, sent: true }, (change: PolicyChange) => callHost<PolicyResult>(host, "setLearningPolicy", change), current);
      } catch (error) {
        if (intent.change.agent) {
          if (await retireMissingAgent(host, intent.change.agent.botId, intent.change.expectedRevision, current)) continue;
          const state = hostLearning(host);
          if (!current() || state.held || policyHeld(state.view, hostStatus(host).marker)) return;
        }
        // Unknown outcome or transient failure: keep the exact request until the next trigger.
        const reason = error instanceof Error && error.message ? error.message : LEARNING_COPY.notSavedYet;
        patch(host, { held: reason, message: reason }, at);
        return;
      }
      if (out.status === "cancelled") return;
      const result = out.result;
      const applied = result.applied || result.reason === "retry";
      markSettled(host, intent);
      patch(host, (s) => ({
        view: fresher(s.view, result.view) ? result.view : s.view,
        // Matched by request id: an edit made while this one was in flight keeps its place. A change waiting for this
        // one (`after`) is released: onto the revision the computer reported if it applied, else as it was made.
        queue: afterAnswer(s.queue, intent, result),
        setup: s.setup?.requestId === intent.requestId
          ? { ...s.setup, result: result.reason === "answered" ? "answered" : applied ? "applied" : "failed", consent: policyAvailable(result.view) ? result.view.consent.state : undefined }
          : s.setup,
        message: out.message ?? "",
      }), at);
      await persist(host);
    }
  } finally {
    // Switched while sending: the new generation picks up what is left.
    if (gen(host) !== at && hostLearning(host).queue.length && learningReady(host)) void flushLearning(host);
  }
}

async function add(host: string, intent: Intent) {
  patch(host, (s) => ({ queue: queueIntent(s.queue, intent), message: "", held: null }));
  // Kept before it is sent: an app closed mid-send resends the same request id.
  await persist(host);
  await flushLearning(host);
}

/** The first-bot step's answer for its computer, once per answer: a second tap resends the same request id. */
export function answerSetup(host: string, answer: "yes" | "no" | "skip", botId?: string) {
  const state = hostLearning(host);
  if (state.setup && state.setup.answer === answer && state.setup.result !== "failed") return flushLearning(host);
  if (!policyAvailable(state.view)) return Promise.resolve();
  const intent = setupIntent(answer, state.view, botId);
  patch(host, { setup: { answer, requestId: intent.requestId } });
  return add(host, intent);
}
/** The first-bot step showed the question for this computer: only then may leaving it record "skip". */
export const markAsked = (host: string) => patch(host, { asked: true });

/** A switch in Settings › Chat, made against what the person sees there, including an unsent change. */
export function changeLearning(host: string, key: "learn" | "showUpdates", value: boolean) {
  const state = hostLearning(host);
  if (!policyAvailable(state.view)) return Promise.resolve();
  return add(host, switchIntent(key, value, state.view));
}

export function changeAgentLearning(host: string, botId: string, on: boolean, revision: number) {
  return add(host, agentIntent(botId, on, revision));
}

/** Try again: sends what is held now. */
export const retryLearning = (host: string) => {
  patch(host, { held: null });
  return loadLearning(host);
};

/** What a switch shows: the person's unsent change while it waits, else the computer's value. */
export function shownValue(state: HostLearning, key: "learn" | "showUpdates"): boolean | undefined {
  const waiting = [...state.queue].reverse().find((i) => i.key === key);
  if (waiting) return waiting.change[key];
  if (!policyAvailable(state.view)) return undefined;
  return key === "learn" ? state.view.on : state.view.showUpdates;
}

// ── Launch and reconnect: the computers with work, and the paired ones, without a screen ──
const knownHosts = () => {
  const app = useApp.getState();
  return new Set([...Object.keys(useLearning.getState().hosts), ...(indexed ?? []), ...pooledEntries().map((e) => e.pairing.serverId), ...(app.pairing?.serverId ? [app.pairing.serverId] : [])]);
};
async function discover() {
  await readIndex();
  for (const host of knownHosts()) {
    if (!useLearning.getState().hosts[host]) patch(host, {});
    await loadKept(host);
  }
  check();
}

const readyHosts = new Set<string>();
const markers = new Map<string, number | undefined>();
function check() {
  for (const host of knownHosts()) {
    const status = hostStatus(host);
    // Never show the old policy after a rollback or loss of owner access. Keep unsent changes bound to this host.
    if (status.synced && (status.member || !status.capable) && hostLearning(host).view) forgetShown(host);
    const ready = learningReady(host);
    // The owner-only marker (settings.learningRevision): another device's change reads the view again.
    const moved = markers.has(host) && markers.get(host) !== status.marker;
    markers.set(host, status.marker);
    const view = hostLearning(host).view;
    // -1: held for recovery (read again to show why); back from it, or a newer revision: read again.
    // Entering or leaving recovery (-1) always reads the view again; otherwise only a newer revision does.
    const behind = moved && status.marker !== undefined && (policyHeld(view, status.marker) || !(policyAvailable(view) && view.revision >= status.marker));
    if (ready && !readyHosts.has(host) && !indexed) void discover();
    if (ready && (!readyHosts.has(host) || behind)) void loadLearning(host);
    if (ready) readyHosts.add(host);
    else readyHosts.delete(host);
  }
}
// Reconnects, syncs, role and capability changes, and the revision marker all arrive as app state.
useApp.subscribe(check);
void discover();

export { LEARNING_COPY };
