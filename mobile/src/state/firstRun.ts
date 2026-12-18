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

/**
 * Records a stage. `shown` is applied on screen at once (the first connection must not lose its
 * setup); otherwise the screen moves only once the stage is kept.
 */
async function set(record: FirstRunRecord, shown: boolean): Promise<boolean> {
  const apply = () => useFirstRun.setState({ stage: record.stage, host: record.host, ...(record.stage === "done" && { finishedNow: true }) });
  if (shown) apply();
  const ok = await write(encodeFirstRun(record));
  if (ok && !shown) apply();
  useFirstRun.setState({ unsaved: !ok });
  return ok;
}

/** Tries the current stage's write again. */
export function retrySave(): Promise<boolean> {
  const { stage, host } = useFirstRun.getState();
  return set({ stage, host }, true);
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
    await set({ stage: "access", host: pairing!.serverId }, true);
    router.dismissTo("/first-run");
    return "setup";
  }
  router.dismissTo(fallback as never);
  return "home";
}

/** Done on Device access: moves on only once kept, so an interruption never skips or replays it. */
export const accessReviewed = () => set({ stage: "next", host: useFirstRun.getState().host }, false);
/** Setup is over: home, a new bot or an import. Kept before the screen moves. */
export const finishFirstRun = () => set({ stage: "done" }, false);
