import { useEffect, useSyncExternalStore } from "react";
import {
  COMPACTION_FAILED_MS,
  COMPACTION_OPTIMISTIC_MAX_MS,
  reconcileCompaction,
  type CompactionEntry,
  type CompactionPillView,
  type LocalCompaction,
} from "./shared/compactionPill";

type Entry = {
  local?: LocalCompaction;
  dismissedKey?: string;
  timer?: ReturnType<typeof setTimeout>;
};

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function clearTimer(chatId: string) {
  const existing = entries.get(chatId);
  if (existing?.timer) {
    clearTimeout(existing.timer);
    existing.timer = undefined;
  }
}

function scheduleClear(chatId: string, startedAt: number, ms: number) {
  clearTimer(chatId);
  const existing = entries.get(chatId);
  if (!existing) return;
  existing.timer = setTimeout(() => {
    const current = entries.get(chatId);
    if (current?.local?.startedAt === startedAt) {
      current.local = undefined;
      current.timer = undefined;
      if (!current.dismissedKey) entries.delete(chatId);
      emit();
    }
  }, ms);
}

/** Records that the host has taken over compaction state for this chat. */
function acknowledgeHost(chatId: string, host: CompactionEntry | undefined) {
  const existing = entries.get(chatId);
  if (!existing?.local || !host) return;
  const local = existing.local;
  const freshHost = host.status === "compacting" || (host.finishedAt ?? host.startedAt) >= local.startedAt - 2_000;
  if (!freshHost) return;
  clearTimer(chatId);
  existing.local = undefined;
  if (!existing.dismissedKey) entries.delete(chatId);
  emit();
}

/**
 * Triggers compaction with immediate optimistic "Compacting…" pill feedback when idle,
 * reconciling with host state or switching in place to the failure pill if the call rejects.
 */
export async function triggerCompaction(
  chatId: string,
  run: () => Promise<unknown>,
  options: { busy?: boolean } = {},
): Promise<boolean> {
  const current = entries.get(chatId);
  if (current?.local?.status === "compacting" && !current.local.acknowledged) return false;
  const startedAt = Date.now();
  if (!options.busy) {
    clearTimer(chatId);
    entries.set(chatId, {
      local: { status: "compacting", startedAt },
      dismissedKey: undefined,
    });
    scheduleClear(chatId, startedAt, COMPACTION_OPTIMISTIC_MAX_MS);
    emit();
  }
  try {
    await run();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || "Compaction could not be completed.");
    clearTimer(chatId);
    entries.set(chatId, {
      local: { status: "failed", startedAt, finishedAt: Date.now(), error: message },
      dismissedKey: undefined,
    });
    scheduleClear(chatId, startedAt, COMPACTION_FAILED_MS);
    emit();
    return false;
  }
}

export function dismissCompaction(chatId: string, key: string) {
  const existing = entries.get(chatId) ?? {};
  if (existing.local?.status === "failed") {
    clearTimer(chatId);
    existing.local = undefined;
  }
  existing.dismissedKey = key;
  entries.set(chatId, existing);
  emit();
}

export function clearCompactionStore() {
  for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
  entries.clear();
  emit();
}

export function useCompactionPill(chatId: string, host: CompactionEntry | undefined): CompactionPillView | null {
  useSyncExternalStore(subscribe, () => version);
  useEffect(() => {
    if (host) acknowledgeHost(chatId, host);
  }, [chatId, host]);
  const entry = entries.get(chatId);
  return reconcileCompaction(host, entry?.local, entry?.dismissedKey);
}
