// The guided first launch's unfinished stage, kept on this phone apart from device grants, the
// start screen and the computer's own onboarding (src/features/firstRun/logic.ts has the rules).
// Every write reports whether it was kept: a failed one is shown with Try again, never skipped.
import { create } from "zustand";
import { router } from "expo-router";
import { keep, readKept } from "./keep";
import { useApp } from "./store";
import { beginsSetup, encodeFirstRun, FIRST_RUN_KEY, type FirstRunRecord, readFirstRun } from "@/features/firstRun/logic";

type FirstRunState = FirstRunRecord & {
  loaded: boolean;
  /** Setup finished in this launch: optional prompts wait for another launch. */
  finishedNow: boolean;
  /** The last write failed: `retrySave` tries it again. */
  unsaved: boolean;
};

export const useFirstRun = create<FirstRunState>(() => ({ stage: "unknown", loaded: false, finishedNow: false, unsaved: false }));

let loading: Promise<void> | null = null;
let writes: Promise<unknown> = Promise.resolve();

/** Reads the stage once, after the pairings are known. */
export function loadFirstRun(pairings: number): Promise<void> {
  loading ??= (async () => {
    const saved = await readKept(FIRST_RUN_KEY).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
    const { record, persist } = readFirstRun(saved, pairings);
    useFirstRun.setState({ ...record, loaded: true });
    if (persist) void write(persist);
  })();
  return loading;
}

/** Writes in order. Resolves whether this write was kept. */
function write(value: string): Promise<boolean> {
  const next = writes.then(() => keep(FIRST_RUN_KEY, value)).then(() => true, () => false);
  writes = next;
  return next;
}

/** A failed transition: the stage it was writing and what follows once kept. Retried as it was. */
type Transition = { record: FirstRunRecord; shown: boolean; then?: () => void };
let failed: Transition | null = null;
let retrying = false;
/** Counts transitions as they start. Only the newest may hold a retry, move the screen or run `then`. */
let latest = 0;

/**
 * Records a stage. `shown` is applied on screen at once (the first connection must not lose its
 * setup); otherwise the screen moves only once the stage is kept. `then` runs once, after the write
 * is kept. A failed write is held with its `then` for `retrySave`, which replays that transition.
 * A newer transition supersedes an older one: its success drops the older failed retry with its
 * `then`, and an older write that finishes later never moves the screen or keeps a retry.
 */
async function transition(t: Transition): Promise<boolean> {
  const turn = ++latest;
  // Starting newer progress makes any held retry obsolete at once, before any await: a Try again
  // pressed while this saves has nothing old to replay. (A retry holds its transition as `t`.)
  failed = null;
  if (useFirstRun.getState().unsaved) useFirstRun.setState({ unsaved: false });
  const apply = () => useFirstRun.setState({ stage: t.record.stage, host: t.record.host, ...(t.record.stage === "done" && { finishedNow: true }) });
  if (t.shown) apply();
  const ok = await write(encodeFirstRun(t.record));
  const current = turn === latest;
  if (!ok) {
    if (current) {
      failed = t;
      useFirstRun.setState({ unsaved: true });
    }
    return false;
  }
  if (!current) return true;
  // The newest progress is kept: any earlier failure, and its follow-up, no longer applies.
  failed = null;
  if (!t.shown) apply();
  useFirstRun.setState({ unsaved: false });
  t.then?.();
  return true;
}

/** Tries the failed transition again, once at a time: the same stage and the same next step. */
export async function retrySave(): Promise<boolean> {
  if (!failed || retrying) return false;
  retrying = true;
  try {
    return await transition(failed);
  } finally {
    retrying = false;
  }
}

/**
 * After a real connection (QR, code, link, approved invitation, profile computer): the first one
 * opens Device access; any other goes to `fallback`. Returns where it went.
 */
export async function afterConnection(fallback: string): Promise<"setup" | "home"> {
  await loading;
  const { pairing, hostedDemo } = useApp.getState();
  const current = useFirstRun.getState();
  if (beginsSetup(current, pairing?.serverId, !!hostedDemo)) {
    // Shown at once; a failed write is offered again on the setup screen.
    await transition({ record: { stage: "access", host: pairing!.serverId }, shown: true });
    router.dismissTo("/first-run");
    return "setup";
  }
  router.dismissTo(fallback as never);
  return "home";
}

/** Done on Device access: moves on only once kept, so an interruption never skips or replays it. */
export const accessReviewed = () => transition({ record: { stage: "next", host: useFirstRun.getState().host }, shown: false });
/**
 * Setup is over. `then` (the way out: home, or a new bot's chat) runs once, when the stage is kept,
 * including after Try again. With `shown`, the stage applies at once for a bot that already exists.
 */
export const finishFirstRun = (options: { then?: () => void; shown?: boolean } = {}) => transition({ record: { stage: "done" }, shown: !!options.shown, then: options.then });
