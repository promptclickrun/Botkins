import { useEffect, useSyncExternalStore } from "react";
import {
  COMPACTION_FAILED_MS,
  COMPACTION_OPTIMISTIC_MAX_MS,
  compactionKey,
  isPriorHostEntry,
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
const lastHostKeys = new Map<string, string>();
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

/** Records that the host has produced a fresh compaction state for this chat. */
export function acknowledgeCompactionHost(chatId: string, host: CompactionEntry | undefined) {
  if (host) lastHostKeys.set(chatId, compactionKey(host));
  else lastHostKeys.delete(chatId);
  const existing = entries.get(chatId);
  if (!existing?.local || !host) return;
  if (isPriorHostEntry(host, existing.local)) return;
  clearTimer(chatId);
  existing.local = undefined;
  if (!existing.dismissedKey) entries.delete(chatId);
  emit();
}

/**
 * Triggers compaction with immediate optimistic "Compacting…" pill feedback when idle,
 * reconciling with host state via entry keys (never comparing client and host clocks)
 * or switching in place to the failure pill if the call rejects.
 */
export async function triggerCompaction(
  chatId: string,
  run: () => Promise<unknown>,
  options: { busy?: boolean; priorHost?: CompactionEntry } = {},
): Promise<boolean> {
  const current = entries.get(chatId);
  if (current?.local?.status === "compacting" && !current.local.acknowledged) return false;
  const startedAt = Date.now();
  const priorHostKey = options.priorHost ? compactionKey(options.priorHost) : lastHostKeys.get(chatId);
  if (!options.busy) {
    clearTimer(chatId);
    entries.set(chatId, {
      local: { status: "compacting", startedAt, ...(priorHostKey !== undefined && { priorHostKey }) },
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
      local: {
        status: "failed",
        startedAt,
        finishedAt: Date.now(),
        error: message,
        ...(priorHostKey !== undefined && { priorHostKey }),
      },
      dismissedKey: undefined,
    });
    scheduleClear(chatId, startedAt, COMPACTION_FAILED_MS);
    emit();
    return false;
  }
}

export function dismissCompaction(chatId: string, key: string) {
  const existing = entries.get(chatId) ?? {};
  existing.dismissedKey = key;
  entries.set(chatId, existing);
  emit();
}

export function clearCompactionStore() {
  for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
  entries.clear();
  lastHostKeys.clear();
  emit();
}

export function getCompactionEntry(chatId: string): { local?: LocalCompaction; dismissedKey?: string } | undefined {
  const entry = entries.get(chatId);
  return entry ? { local: entry.local, dismissedKey: entry.dismissedKey } : undefined;
}

export function useCompactionPill(chatId: string, host: CompactionEntry | undefined): CompactionPillView | null {
  useSyncExternalStore(subscribe, () => version);
  useEffect(() => {
    acknowledgeCompactionHost(chatId, host);
  }, [chatId, host]);
  const entry = entries.get(chatId);
  return reconcileCompaction(host, entry?.local, entry?.dismissedKey);
}
