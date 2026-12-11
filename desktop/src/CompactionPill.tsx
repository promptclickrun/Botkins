import { AlertCircle, Check, Loader2, X } from "lucide-react";
import type { CompactionPillView } from "./shared/compactionPill";

export function CompactionPill({
  pill,
  onDismiss,
}: {
  pill: CompactionPillView;
  onDismiss: (key: string) => void;
}) {
  return (
    <div
      className={`compaction-pill compaction-pill-${pill.tone}`}
      role="status"
      aria-live={pill.tone === "danger" ? "assertive" : "polite"}
      aria-label={pill.spoken}
    >
      <span className="compaction-pill-icon" aria-hidden="true">
        {pill.status === "compacting" ? (
          <Loader2 size={14} strokeWidth={2.2} className="compaction-pill-spin" />
        ) : pill.status === "compacted" ? (
          <Check size={14} strokeWidth={2.4} />
        ) : (
          <AlertCircle size={14} strokeWidth={2.2} />
        )}
      </span>
      <span className="compaction-pill-label">{pill.label}</span>
      {pill.dismissible && (
        <button
          type="button"
          className="compaction-pill-dismiss"
          aria-label="Dismiss compaction status"
          onClick={() => onDismiss(pill.key)}
        >
          <X size={13} strokeWidth={2.2} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
