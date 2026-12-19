// Learn as you go on the phone ("learning-policy-v1", desktop/desktop/learning-policy.mjs), kept per computer.
//
// - Every read and write names its computer (callHost): the first-bot step's target computer, or the computer
//   Settings is for. Nothing falls back to another computer, and a reply that arrives after the person moved to
//   another computer, or lost the owner's role there, is dropped.
// - Each change is one intent with one request id (desktop/src/shared/learningConsent.ts). Intents are kept per
//   computer in the keychain before they are sent, one keychain write at a time, so an app closed mid-send or a
//   phone that was offline resends the same id and the computer applies it once. A keychain that can't be read
//   is never taken as empty: edits wait in memory and are not called saved.
// - Replies are matched by request id, never by position: an edit made while an earlier one was in flight is
//   kept and sent after it. Every intent keeps the revision it was made against; the computer applies it when
//   nothing it changes moved since (learning-rules.mjs). A conflict is final: the other device's newer choice
//   stands and the person is told. An intent is never moved onto a newer revision or resent, except that a change
//   made while this phone's earlier write to the same field may have reached the computer waits for it, and takes
//   the revision the computer reported when it applied that write (learningConsent.ts afterAnswer).
// - While the computer holds its learning record for recovery (marker -1), nothing is sent: what waits is kept.
// - Nothing is sent until that computer is online, synced live, has the capability and this person owns it.
import { create } from "zustand";
import { LinkError } from "@/link/client";
import { callHost, hostView, pooledEntries } from "@/state/link";
import { forget, keep, readKept } from "@/state/keep";
import { onComputerChange, useApp } from "@/state/store";
import { afterAnswer, type Intent, LEARNING_COPY, LEARNING_PAUSED, LEARNING_POLICY_CAP, type PolicyResult, type PolicyView, policyAvailable, policyHeld, queueIntent, settle, setupIntent, switchIntent } from "../../../desktop/src/shared/learningConsent";

const KEY = "botkins.learning.intents.v2.";

export type SetupOutcome = { answer: "yes" | "no" | "skip"; requestId: string; result?: "applied" | "answered" | "failed"; consent?: string };
export type HostLearning = {
  view: PolicyView | null;
  queue: (Intent & { attempts?: number })[];
  /** The request id on its way to the computer now. */
  inFlight: string | null;
  /** Whether what waits is in the keychain (false: the keychain couldn't be read or written). */
  durable: boolean;
  message: string;
  readFailed: boolean;
  /** The setup question was shown for this computer by this phone's first-bot step. */
  asked: boolean;
  setup?: SetupOutcome;
};
const blank = (): HostLearning => ({ view: null, queue: [], inFlight: null, durable: true, message: "", readFailed: false, asked: false });

export const useLearning = create<{ hosts: Record<string, HostLearning> }>(() => ({ hosts: {} }));
export const hostLearning = (host: string | null | undefined): HostLearning => (host && useLearning.getState().hosts[host]) || blank();

/** Bumped when a computer's learning state must be forgotten (pairing change, role change): late replies are dropped. */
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
function reset(host?: string) {
  const hosts = host ? [host] : Object.keys(useLearning.getState().hosts);
  for (const id of hosts) generation.set(id, gen(id) + 1);
  useLearning.setState((state) => ({ hosts: Object.fromEntries(Object.entries(state.hosts).filter(([id]) => !hosts.includes(id))) }));
  for (const id of hosts) loaded.delete(id);
}
onComputerChange(() => reset());

// ── Keychain, per computer, one write at a time ──
const keyFor = (host: string) => KEY + host.replace(/[^A-Za-z0-9._-]/g, "_");
const loaded = new Set<string>();
const writes = new Map<string, Promise<void>>();
async function loadKept(host: string) {
  if (loaded.has(host)) return;
  try {
    const raw = await readKept(keyFor(host));
    const kept = raw ? (JSON.parse(raw) as Intent[]) : [];
    loaded.add(host);
    // What waited from an earlier launch goes first; edits made since are queued after it as if made now, so one
    // replaces an unsent kept change and waits for one that may have been sent.
    patch(host, (s) => ({ queue: s.queue.reduce(queueIntent, kept.filter((k) => !s.queue.some((q) => q.requestId === k.requestId))), durable: true, readFailed: false }));
  } catch {
    // Unreadable is not empty: nothing is written over it, and edits stay in memory until it reads.
    patch(host, { readFailed: true, durable: false });
  }
}
function persist(host: string): Promise<void> {
  const run = (writes.get(host) ?? Promise.resolve()).then(async () => {
    if (!loaded.has(host)) {
      await loadKept(host);
      if (!loaded.has(host)) return;
    }
    const queue = hostLearning(host).queue.map(({ attempts, ...intent }) => intent);
    try {
      if (queue.length) await keep(keyFor(host), JSON.stringify(queue));
      else await forget(keyFor(host));
      patch(host, { durable: true });
    } catch {
      patch(host, { durable: false });
    }
  });
  writes.set(host, run.catch(() => {}));
  return run;
}

// ── Whether a computer can take a learning write now ──
function hostStatus(host: string) {
  const view = hostView(host);
  const pooled = pooledEntries().find((entry) => entry.pairing.serverId === host);
  const synced = pooled ? pooled.synced : useApp.getState().pairing?.serverId === host && useApp.getState().synced;
  return {
    online: view.link === "online",
    synced: !!synced && view.link === "online",
    capable: !!view.parts.meta?.capabilities?.includes(LEARNING_POLICY_CAP),
    owner: !!view.parts.meta && view.parts.meta.you?.kind !== "member",
  };
}
export const learningReady = (host: string) => {
  const s = hostStatus(host);
  return s.synced && s.capable && s.owner;
};

/** Reads the computer's view and what this phone still has to send there, then sends it. */
export async function loadLearning(host: string | null | undefined): Promise<void> {
  if (!host) return;
  const at = gen(host);
  await loadKept(host);
  const status = hostStatus(host);
  if (!status.owner && status.synced) {
    // A member never sees or sends the owner's learning.
    reset(host);
    return;
  }
  if (!learningReady(host)) return;
  try {
    const view = await callHost<PolicyView>(host, "learningPolicy");
    // A slower read never replaces a newer view (a reply to a write can arrive first).
    patch(host, (s) => (newer(s.view, view) ? { view, message: "" } : {}), at);
  } catch (error) {
    patch(host, { message: error instanceof Error ? error.message : "Botkins couldn't read the learning settings." }, at);
  }
  await flushLearning(host);
}

const newer = (held: PolicyView | null, next: PolicyView) => !held || !("revision" in held) || !("revision" in next) || next.revision >= held.revision;

const sending = new Set<string>();
/** Sends what waits for one computer, in order, one at a time. Stops when it can't reach it; it goes again later. */
export async function flushLearning(host: string): Promise<void> {
  if (sending.has(host)) return;
  sending.add(host);
  const at = gen(host);
  try {
    while (gen(host) === at && learningReady(host)) {
      // Held for recovery: nothing is sent, and what waits stays (on this phone and in the keychain).
      if (policyHeld(hostLearning(host).view, learningMarker(host))) return;
      const intent = hostLearning(host).queue[0];
      if (!intent) return;
      // It may reach the computer from here on: a later change to its field waits for its answer. Kept first, so a
      // restart mid-send knows too.
      if (!intent.sent) {
        patch(host, (s) => ({ queue: s.queue.map((i) => (i.requestId === intent.requestId ? { ...i, sent: true } : i)) }), at);
        await persist(host);
        if (gen(host) !== at) return;
      }
      patch(host, { inFlight: intent.requestId }, at);
      let result: PolicyResult;
      try {
        result = await callHost<PolicyResult>(host, "setLearningPolicy", intent.change);
      } catch (error) {
        patch(host, { inFlight: null }, at);
        if (gen(host) !== at) return;
        // Not reached, or the computer holds its record for recovery: it stays, same request id, for later.
        if (!(error instanceof LinkError) || error.code !== "remote" || error.message.startsWith(LEARNING_PAUSED)) return;
        // Refused by the computer: dropped, and the reason shown.
        const reason = error.message;
        patch(host, (s) => ({
          queue: afterAnswer(s.queue, intent, null),
          message: reason,
          ...(s.setup?.requestId === intent.requestId && { setup: { ...s.setup, result: "failed" as const } }),
        }), at);
        await persist(host);
        continue;
      }
      // The computer, the pairing or this person's role changed meanwhile: this reply belongs to none of it.
      if (gen(host) !== at) return;
      const next = settle(intent, result);
      const applied = result.applied || result.reason === "retry";
      patch(host, (s) => {
        // Matched by request id: an edit made while this one was in flight keeps its place. What waits keeps the
        // revision it was made against: the computer applies it when nothing it changes moved since, and never
        // has it moved onto a newer revision here (that could skip another device's change).
        const queue = afterAnswer(s.queue, intent, result);
        const setup = s.setup?.requestId === intent.requestId
          ? { ...s.setup, result: (result.reason === "answered" ? "answered" : applied ? "applied" : "failed") as SetupOutcome["result"], consent: policyAvailable(result.view) ? result.view.consent.state : undefined }
          : s.setup;
        return { view: newer(s.view, result.view) ? result.view : s.view, queue, inFlight: null, setup, message: next.message ?? s.message };
      }, at);
      await persist(host);
    }
  } finally {
    sending.delete(host);
    patch(host, { inFlight: null }, at);
  }
}

async function add(host: string, intent: Intent) {
  const at = gen(host);
  await loadKept(host);
  patch(host, (s) => ({ queue: queueIntent(s.queue, intent), message: "" }), at);
  // Kept before it is sent: an app closed mid-send resends the same request id.
  await persist(host);
  await flushLearning(host);
}

/** The first-bot step's answer for its computer, once per answer: a second tap resends the same request id. */
export function answerSetup(host: string, answer: "yes" | "no" | "skip", botId?: string) {
  const current = hostLearning(host).setup;
  if (current && current.answer === answer && current.result !== "failed") return flushLearning(host);
  // Made against the view the question was shown with, offline included; without one there was no question.
  const shown = hostLearning(host).view;
  if (!policyAvailable(shown)) return Promise.resolve();
  const intent = setupIntent(answer, shown, botId);
  patch(host, { setup: { answer, requestId: intent.requestId } });
  return add(host, intent);
}
/** The first-bot step showed the question for this computer: only then may leaving it record "skip". */
export const markAsked = (host: string) => patch(host, { asked: true });

/** A switch in Settings › Learning, made against what the person sees there, including an unsent change. */
export function changeLearning(host: string, key: "learn" | "showUpdates", value: boolean) {
  const state = hostLearning(host);
  if (!policyAvailable(state.view)) return Promise.resolve();
  const shown = shownValue(state, key);
  const intent = switchIntent(key, value, state.view);
  return add(host, { ...intent, base: shown });
}

/** What a switch shows: the person's unsent change while it waits, else the computer's value. */
export function shownValue(state: HostLearning, key: "learn" | "showUpdates"): boolean | undefined {
  const waiting = [...state.queue].reverse().find((i) => i.key === key);
  if (waiting) return waiting.change[key];
  if (!policyAvailable(state.view)) return undefined;
  return key === "learn" ? state.view.on : state.view.showUpdates;
}

/**
 * The owner-only revision marker each computer sends with its settings (`settings.learningRevision`, desktop/desktop/
 * learning-policy.mjs). A change from another device (an answer, Skip, No, a switch) moves it, and an open setup
 * step or Settings refetches that computer's view: no polling. Waiting intents are untouched.
 */
export const learningMarker = (host: string): number | undefined => {
  const value = (hostView(host).parts.settings as { learningRevision?: unknown } | undefined)?.learningRevision;
  return typeof value === "number" ? value : undefined;
};
const markers = new Map<string, number | undefined>();

// Back online, synced, or the role arrived: what waited is sent to that computer, once per request id.
const readyHosts = new Set<string>();
useApp.subscribe(() => {
  for (const host of Object.keys(useLearning.getState().hosts)) {
    const status = hostStatus(host);
    // A role change on a computer forgets what this phone showed for it.
    if (status.synced && !status.owner) {
      reset(host);
      continue;
    }
    const ready = learningReady(host);
    const marker = learningMarker(host);
    const moved = markers.has(host) && markers.get(host) !== marker;
    markers.set(host, marker);
    const view = useLearning.getState().hosts[host]?.view;
    // Entering or leaving recovery (-1) always reads the view again; otherwise only a newer revision does.
    const held = marker === -1 || policyHeld(view);
    const behind = moved && marker !== undefined && (held || !(view && "revision" in view && view.revision >= marker));
    if (ready && (!readyHosts.has(host) || behind)) void loadLearning(host);
    if (ready) readyHosts.add(host);
    else readyHosts.delete(host);
  }
});

export { LEARNING_COPY };
