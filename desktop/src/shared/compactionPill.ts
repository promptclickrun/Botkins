export type CompactionStatus = "compacting" | "compacted" | "failed";

export type CompactionEntry = {
  status: CompactionStatus;
  startedAt: number;
  finishedAt?: number;
  error?: string;
};

export type LocalCompaction = {
  status: "compacting" | "failed";
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** Key of the host entry visible when this local trigger started (used to ignore stale host state without comparing clocks). */
  priorHostKey?: string;
  /** True once a host compaction entry has been observed for this request. */
  acknowledged?: boolean;
};

export type CompactionPillTone = "active" | "positive" | "danger";

export type CompactionPillView = {
  status: CompactionStatus;
  label: string;
  tone: CompactionPillTone;
  dismissible: boolean;
  spoken: string;
  key: string;
};

export const COMPACTION_LABELS = {
  compacting: "Compacting…",
  compacted: "Compacted!",
  failed: "Compaction could not be completed.",
} as const;

export const COMPACTION_DONE_MS = 3_500;
export const COMPACTION_FAILED_MS = 6_000;
export const COMPACTION_OPTIMISTIC_MAX_MS = 15_000;

export const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;

export function isCompactCommand(text: string): boolean {
  return COMPACT_COMMAND_PATTERN.test(text.trim());
}

export function compactionKey(entry: Pick<CompactionEntry, "status" | "startedAt" | "finishedAt">): string {
  return `${entry.status}:${entry.startedAt}:${entry.finishedAt ?? 0}`;
}

export function compactionPillFor(entry: CompactionEntry): CompactionPillView {
  if (entry.status === "compacting") {
    return {
      status: "compacting",
      label: COMPACTION_LABELS.compacting,
      tone: "active",
      dismissible: false,
      spoken: "Compacting chat context",
      key: compactionKey(entry),
    };
  }
  if (entry.status === "compacted") {
    return {
      status: "compacted",
      label: COMPACTION_LABELS.compacted,
      tone: "positive",
      dismissible: false,
      spoken: "Chat context compacted",
      key: compactionKey(entry),
    };
  }
  return {
    status: "failed",
    label: COMPACTION_LABELS.failed,
    tone: "danger",
    dismissible: true,
    spoken: COMPACTION_LABELS.failed,
    key: compactionKey(entry),
  };
}

/**
 * Returns true when `host` is the exact pre-existing non-compacting entry that was already
 * present before `local` started. Comparing entry keys instead of timestamps avoids clock skew
 * and quick-retry races.
 */
export function isPriorHostEntry(
  host: CompactionEntry | undefined,
  local: LocalCompaction | undefined,
): boolean {
  return Boolean(
    host &&
      local &&
      !local.acknowledged &&
      host.status !== "compacting" &&
      local.priorHostKey !== undefined &&
      compactionKey(host) === local.priorHostKey,
  );
}

/**
 * Reconciles authoritative host compaction state with immediate optimistic client state and
 * dismissed failure keys into one live pill view (or null when hidden).
 */
export function reconcileCompaction(
  host: CompactionEntry | undefined,
  local: LocalCompaction | undefined,
  dismissedKey: string | undefined,
  now = Date.now(),
): CompactionPillView | null {
  let effective: CompactionEntry | undefined;
  if (host && !isPriorHostEntry(host, local)) {
    effective = host;
  } else if (local) {
    if (local.status === "compacting" && (local.acknowledged || now - local.startedAt > COMPACTION_OPTIMISTIC_MAX_MS)) {
      effective = undefined;
    } else if (local.status === "failed" && local.finishedAt !== undefined && now - local.finishedAt > COMPACTION_FAILED_MS) {
      effective = undefined;
    } else {
      effective = local;
    }
  }
  if (!effective) return null;
  const view = compactionPillFor(effective);
  if (view.dismissible && dismissedKey === view.key) return null;
  return view;
}
