// A flow that waits for the person: what it asks, an optional note, Approve and Reject. The answer goes
// to the run itself, so every place that shows it clears together.
import { useState } from "react";
import A2uiSurface from "./A2uiSurface";
import { statusSurface } from "./shared/statusSurface";
import type { WorkflowRun } from "./types";
import "./decision.css";

export function WorkflowDecision({ run, fail, told }: { run: WorkflowRun; fail: (error: unknown) => void; /** Its place already names the step and the flow. */ told?: boolean }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = run.pendingApproval;
  if (!pending) return null;
  const decide = async (decision: "approved" | "rejected") => {
    if (busy) return;
    setBusy(true);
    try { await window.botkins.workflowRespondApproval(run.id, pending.nodeId, decision, note.trim()); }
    catch (error) { fail(error); setBusy(false); }
  };
  return <div className="inbox-review">
    {told ? pending.message && <p className="face-wait-text">{pending.message}</p> : <A2uiSurface chatId="" surface={statusSurface({ id: `workflow-${run.id}`, title: pending.label, caption: [run.workflowName, run.hostName].filter(Boolean).join(" · "), summary: pending.message })} />}
    <textarea aria-label="Decision note" placeholder="Optional note" value={note} onChange={e => setNote(e.target.value)} />
    <div className="inbox-actions">
      <button type="button" disabled={busy} className="btn soft" onClick={() => void decide("rejected")}>Reject</button>
      <button type="button" disabled={busy} className="btn primary" onClick={() => void decide("approved")}>Approve</button>
    </div>
  </div>;
}
