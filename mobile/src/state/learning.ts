// Learn as you go on the phone ("learning-policy-v1", desktop/desktop/learning-policy.mjs): the computer's policy
// view, and the person's changes kept on the phone until the computer answers. Each change is one intent with one
// request id (desktop/src/shared/learningConsent.ts): an app closed mid-send or a phone that was offline resends the
// same id, so the computer applies it once. A newer change to the same switch replaces an unsent one, and an edit
// that another device overtook is dropped with a note. Intents are kept per computer in the keychain (keep.ts).
import { create } from "zustand";
import { LinkError } from "@/link/client";
import { api } from "@/state/link";
import { keep, readKept } from "@/state/keep";
import { onComputerChange, useApp } from "@/state/store";
import { type Intent, LEARNING_COPY, LEARNING_POLICY_CAP, type PolicyView, queueIntent, settle, setupIntent, switchIntent, policyAvailable } from "../../../desktop/src/shared/learningConsent";

const KEY = "botkins.learning.intents.v1";

type LearningState = { host: string | null; view: PolicyView | null; queue: Intent[]; message: string; sending: boolean; /** The setup answer given on this phone, shown after it is sent. */ answered?: "yes" | "no" };
const initial: LearningState = { host: null, view: null, queue: [], message: "", sending: false };
export const useLearning = create<LearningState>(() => ({ ...initial }));

let kept: Record<string, Intent[]> | null = null;
async function readAll(): Promise<Record<string, Intent[]>> {
  if (kept) return kept;
  try {
    const raw = await readKept(KEY);
    kept = raw ? (JSON.parse(raw) as Record<string, Intent[]>) : {};
  } catch {
    // An unreadable keychain is not "nothing waiting": keep what is in memory and try again later.
    return {};
  }
  return kept;
}
async function save(host: string, queue: Intent[]) {
  const all = await readAll();
  if (queue.length) all[host] = queue;
  else delete all[host];
  kept = all;
  await keep(KEY, JSON.stringify(all)).catch(() => {});
}

const hostNow = () => useApp.getState().pairing?.serverId ?? null;

onComputerChange(() => {
  useLearning.setState({ ...initial });
});

// Back online (or reconnected after a restart): what waited is sent, once, with its own request id. Only a
// computer that has the policy is asked.
const ready = (state: ReturnType<typeof useApp.getState>) => state.link === "online" && !!state.parts.meta?.capabilities?.includes(LEARNING_POLICY_CAP);
useApp.subscribe((state, prev) => {
  if (ready(state) && !ready(prev)) void loadLearning();
});

/** Reads the computer's view and what this phone still has to send there, then sends it. */
export async function loadLearning(): Promise<void> {
  const host = hostNow();
  if (!host) return;
  const queue = (await readAll())[host] ?? [];
  if (useLearning.getState().host !== host) useLearning.setState({ ...initial, host, queue });
  try {
    const view = (await api.learningPolicy()) as PolicyView;
    if (hostNow() === host) useLearning.setState({ view });
  } catch {}
  await flushLearning();
}

/** Sends what waits, in order. Stops at the first send that couldn't reach the computer; it goes again later. */
export async function flushLearning(): Promise<void> {
  const host = hostNow();
  const state = useLearning.getState();
  if (!host || state.host !== host || state.sending || !state.queue.length) return;
  useLearning.setState({ sending: true });
  try {
    while (useLearning.getState().queue.length && hostNow() === host) {
      const [intent, ...rest] = useLearning.getState().queue;
      let result;
      try {
        result = await api.setLearningPolicy(intent.change);
      } catch (error) {
        // Not reached: keep it, same request id, for the next connection.
        if (!(error instanceof LinkError) || error.code !== "remote") return;
        // The computer refused it: drop it and say why.
        useLearning.setState({ queue: rest, message: error.message });
        await save(host, rest);
        continue;
      }
      const next = settle(intent, result as never);
      const queue = next.done ? rest : [next.resend, ...rest];
      useLearning.setState({ view: result.view as PolicyView, queue, ...(next.done && next.message && { message: next.message }) });
      await save(host, queue);
    }
  } finally {
    useLearning.setState({ sending: false });
  }
}

async function add(intent: Intent) {
  const host = hostNow();
  if (!host) return;
  const queue = queueIntent(useLearning.getState().host === host ? useLearning.getState().queue : [], intent);
  useLearning.setState({ host, queue, message: "" });
  // Kept before it is sent: an app closed mid-send resends the same request id.
  await save(host, queue);
  await flushLearning();
}

/** The setup answer (or "skip" when setup ends without one). */
export const answerSetup = (answer: "yes" | "no" | "skip", botId?: string) => add(setupIntent(answer, botId));

/** A switch in Settings › Learning, made against what the person sees. */
export function changeLearning(key: "learn" | "showUpdates", value: boolean) {
  const view = useLearning.getState().view;
  if (!policyAvailable(view)) return Promise.resolve();
  return add(switchIntent(key, value, view));
}

/** What a switch shows: the person's unsent change while it waits, else the computer's value. */
export function shownValue(state: LearningState, key: "learn" | "showUpdates"): boolean | undefined {
  const waiting = state.queue.find((i) => i.key === key);
  if (waiting) return waiting.change[key];
  if (!policyAvailable(state.view)) return undefined;
  return key === "learn" ? state.view.on : state.view.showUpdates;
}

export { LEARNING_COPY };
