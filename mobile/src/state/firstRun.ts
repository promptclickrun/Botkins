// The guided first launch's unfinished stage, kept on this phone apart from device grants, the
// start screen and the computer's own onboarding (src/features/firstRun/logic.ts has the rules).
import { create } from "zustand";
import { router } from "expo-router";
import { keep, readKept } from "./keep";
import { useApp } from "./store";
import { beginsSetup, encodeFirstRun, FIRST_RUN_KEY, type FirstRunRecord, readFirstRun } from "@/features/firstRun/logic";

type FirstRunState = FirstRunRecord & { loaded: boolean; /** Set up finished in this launch: optional prompts wait for another launch. */ finishedNow: boolean };

export const useFirstRun = create<FirstRunState>(() => ({ stage: "unknown", loaded: false, finishedNow: false }));

let loading: Promise<void> | null = null;
let writes: Promise<void> = Promise.resolve();

/** Reads the stage once, after the pairings are known. */
export function loadFirstRun(pairings: number): Promise<void> {
  loading ??= (async () => {
    const saved = await readKept(FIRST_RUN_KEY).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
    const { record, persist } = readFirstRun(saved, pairings);
    useFirstRun.setState({ ...record, loaded: true });
    if (persist) save(persist);
  })();
  return loading;
}

function save(value: string) {
  const write = writes.then(() => keep(FIRST_RUN_KEY, value));
  writes = write.catch(() => {});
  return write;
}

function set(record: FirstRunRecord) {
  useFirstRun.setState({ stage: record.stage, host: record.host, ...(record.stage === "done" && { finishedNow: true }) });
  return save(encodeFirstRun(record)).catch(() => {});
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
    await set({ stage: "access", host: pairing!.serverId });
    router.dismissTo("/first-run");
    return "setup";
  }
  router.dismissTo(fallback as never);
  return "home";
}

export const accessReviewed = () => set({ stage: "next", host: useFirstRun.getState().host });
export const finishFirstRun = () => set({ stage: "done" });
