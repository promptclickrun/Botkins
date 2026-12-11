import { useEffect } from "react";
import { create } from "zustand";
import { onComputerChange, useApp } from "@/state/store";
import {
  COMPACTION_FAILED_MS,
  COMPACTION_OPTIMISTIC_MAX_MS,
  reconcileCompaction,
  type CompactionEntry,
  type CompactionPillView,
  type LocalCompaction,
} from "./compactionPill";

type Entry = {
  local?: LocalCompaction;
  dismissedKey?: string;
};

type CompactionStoreState = {
  entries: Record<string, Entry>;
  setEntry: (chatId: string, entry: Entry | undefined) => void;
  clearAll: () => void;
};

const timers = new Map<string, ReturnType<typeof setTimeout>>();

function clearTimer(chatId: string) {
  const timer = timers.get(chatId);
  if (timer) {
    clearTimeout(timer);
    timers.delete(chatId);
  }
}

export const useCompactionStore = create<CompactionStoreState>((set) => ({
  entries: {},
  setEntry: (chatId, entry) =>
    set((state) => {
      const next = { ...state.entries };
      if (!entry || (!entry.local && !entry.dismissedKey)) delete next[chatId];
      else next[chatId] = entry;
      return { entries: next };
    }),
  clearAll: () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    set({ entries: {} });
  },
}));

onComputerChange(() => {
  useCompactionStore.getState().clearAll();
});

function scheduleClear(chatId: string, startedAt: number, ms: number) {
  clearTimer(chatId);
  const timer = setTimeout(() => {
    timers.delete(chatId);
    const current = useCompactionStore.getState().entries[chatId];
    if (current?.local?.startedAt === startedAt) {
      useCompactionStore.getState().setEntry(chatId, current.dismissedKey ? { dismissedKey: current.dismissedKey } : undefined);
    }
  }, ms);
  timers.set(chatId, timer);
}

function acknowledgeHost(chatId: string, host: CompactionEntry | undefined) {
  const current = useCompactionStore.getState().entries[chatId];
  if (!current?.local || !host) return;
  const local = current.local;
  const freshHost = host.status === "compacting" || (host.finishedAt ?? host.startedAt) >= local.startedAt - 2_000;
  if (!freshHost) return;
  clearTimer(chatId);
  useCompactionStore.getState().setEntry(chatId, current.dismissedKey ? { dismissedKey: current.dismissedKey } : undefined);
}

/**
 * Triggers compaction with immediate optimistic "Compacting…" pill feedback when idle,
 * reconciling with host state or switching in place to the failure pill if the RPC rejects.
 */
export async function triggerCompaction(
  chatId: string,
  run: () => Promise<unknown>,
  options: { busy?: boolean } = {},
): Promise<boolean> {
  const current = useCompactionStore.getState().entries[chatId];
  if (current?.local?.status === "compacting" && !current.local.acknowledged) return false;
  const startedAt = Date.now();
  if (!options.busy) {
    clearTimer(chatId);
    useCompactionStore.getState().setEntry(chatId, {
      local: { status: "compacting", startedAt },
    });
    scheduleClear(chatId, startedAt, COMPACTION_OPTIMISTIC_MAX_MS);
  }
  try {
    await run();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || "Compaction could not be completed.");
    clearTimer(chatId);
    useCompactionStore.getState().setEntry(chatId, {
      local: { status: "failed", startedAt, finishedAt: Date.now(), error: message },
    });
    scheduleClear(chatId, startedAt, COMPACTION_FAILED_MS);
    return false;
  }
}

export function dismissCompaction(chatId: string, key: string) {
  const current = useCompactionStore.getState().entries[chatId];
  clearTimer(chatId);
  const local = current?.local?.status === "failed" ? undefined : current?.local;
  useCompactionStore.getState().setEntry(chatId, { ...(local && { local }), dismissedKey: key });
}

export function useCompactionPill(chatId: string): CompactionPillView | null {
  const host = useApp((state) => (chatId ? state.parts.live?.compactions?.[chatId] : undefined));
  const entry = useCompactionStore((state) => (chatId ? state.entries[chatId] : undefined));
  useEffect(() => {
    if (chatId && host) acknowledgeHost(chatId, host);
  }, [chatId, host]);
  if (!chatId) return null;
  return reconcileCompaction(host, entry?.local, entry?.dismissedKey);
}
