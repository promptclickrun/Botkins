import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, X } from "lucide-react";
import { canReview, Review } from "../TaskReview";
import { inboxRows } from "../inboxQueue";
import { useInboxDay } from "../useInboxDay";
import { safeStreamingText } from "../transcriptViewport";
import type { BotTask, State } from "../types";

function Sheet({ task, close }: { task: BotTask; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, fail] = useState("");
  useEffect(() => { ref.current?.showModal(); }, []);
  return createPortal(<dialog className="studio-review" aria-label="Review task" ref={ref}
    onCancel={close} onClose={close}>
    <div className="inbox-title">
      <h2>{task.title}</h2>
      <button className="icon-btn" type="button" aria-label="Close review" onClick={close}><X size={18} /></button>
    </div>
    {task.result && <p className="inbox-output">{safeStreamingText(task.result, true)}</p>}
    {error && <p role="alert">{error}</p>}
    <Review task={task} fail={reason => fail(reason instanceof Error ? reason.message : String(reason))} />
  </dialog>, document.body);
}

// Only expose the same personal decisions and actions as the Inbox. Never
// approve a gate, a related project task, or an ambiguous review on a click.
export function StudioReview({ state, chatId }: { state: State; chatId: string }) {
  const [selected, setSelected] = useState<string>();
  const day = useInboxDay();
  const task = useMemo(() => {
    const rows = inboxRows(state, day).filter(row => row.group === "needs" && row.chat?.id === chatId && row.task && !row.request && !row.run);
    return rows.length === 1 ? rows[0].task : undefined;
  }, [state.runs, state.tasks, state.chats, state.bots, state.requests, state.workflowRuns, state.remote, state.team, state.inboxMembers, chatId, day]);
  const id = task && canReview(state, task) ? JSON.stringify([task.id, task.hostId, task.runId ?? task.updatedAt]) : undefined;
  useEffect(() => setSelected(undefined), [id, chatId]);
  if (!task || !id) return null;
  return <>
    <button type="button" className="studio-review-button" onClick={() => setSelected(id)}>
      <Check size={17} />Review task
    </button>
    {selected === id && <Sheet key={id} task={task} close={() => setSelected(undefined)} />}
  </>;
}
