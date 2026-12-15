import { useState } from "react";
import { Check } from "lucide-react";
import { reviewProgress } from "./shared/taskViews";
import { teamCan } from "./teamAccess";
import type { BotTask, State } from "./types";

export function canReview(state: State, task: BotTask) {
  return task.status === "review" && !task.gate && (task.sharedReview ? teamCan(state, "tasks", "review") : teamCan(state, "today", "view")) && typeof window.botkins.reviewTask === "function";
}

/** Only plain reviews use reviewTask. The drawer owns gate-specific prompts, Send back and Bring in. */
export function Review({ task, fail }: { task: BotTask; fail: (error: unknown) => void }) {
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const progress = reviewProgress(task);
  async function decide() {
    if (busy) return;
    setBusy(true);
    try {
      if (task.sharedReview) await window.botkins.moveTask(task.id, note === undefined ? "done" : "later", note === undefined ? undefined : { note: note.trim() });
      else if (!window.botkins.reviewTask) await window.botkins.moveTask(task.id, note === undefined ? "done" : "ready", note === undefined ? undefined : { note: note.trim() });
      else if (note === undefined) await window.botkins.reviewTask(task.id, "approved");
      else await window.botkins.reviewTask(task.id, "changes_requested", note.trim());
    } catch (e) {
      setBusy(false);
      fail(e);
    }
  }
  return (
    <div className="inbox-review">
      {progress.reviewers.length > 1 && <p>{progress.approved.length} of {progress.reviewers.length} approved · {progress.rule === "all" ? "All required" : "Any reviewer"}</p>}
      {note !== undefined && (
        <label>Changes requested
          <textarea autoFocus rows={3} maxLength={4000} value={note} disabled={busy} onChange={e => setNote(e.target.value)} />
        </label>
      )}
      <div className="inbox-actions">
        <button type="button" className="btn soft" disabled={busy} onClick={() => setNote(note === undefined ? "" : undefined)}>
          {note === undefined ? "Request changes" : "Cancel"}
        </button>
        <button type="button" className="btn primary" disabled={busy || note?.trim() === ""} onClick={() => void decide()}>
          {note === undefined ? <><Check size={15} aria-hidden="true" /> Approve</> : "Send back"}
        </button>
      </div>
    </div>
  );
}
