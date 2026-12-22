import { useState } from "react";
import { Check } from "lucide-react";
import { reviewProgress } from "./shared/taskViews";
import { teamCan } from "./teamAccess";
import { FrostCard } from "./FrostSheet";
import A2uiSurface from "./A2uiSurface";
import { statusSurface } from "./shared/statusSurface";
import type { BotTask, State } from "./types";
import "./decision.css";

export function canReview(state: State, task: BotTask) {
  return task.status === "review" && !task.gate && (task.sharedReview ? teamCan(state, "tasks", "review") : teamCan(state, "today", "view")) && typeof window.botkins.reviewTask === "function";
}

type ReviewProps = { task: BotTask; fail: (error: unknown) => void };

export function TaskReviewCard({ task, fail }: ReviewProps) {
  return <FrostCard title={task.title} keepDraft>
    {close => <>
      <A2uiSurface chatId="" surface={statusSurface({ id: `review-${task.id}`, title: task.title, summary: task.result, badge: { label: "Needs review", tone: "warning" } })} />
      <Review task={task} fail={fail} onDone={close} />
    </>}
  </FrostCard>;
}

/** Only plain reviews use reviewTask. The drawer owns gate-specific prompts, Send back and Bring in. */
export function Review({ task, fail, onDone }: ReviewProps & { onDone?: () => void }) {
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
      setNote(undefined);
      onDone?.();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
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
