import { useEffect, useMemo, useState } from "react";
import { Check } from "lucide-react";
import A2uiSurface from "../A2uiSurface";
import { FrostSheet } from "../FrostSheet";
import { statusSurface } from "../shared/statusSurface";
import { canReview, Review } from "../TaskReview";
import { inboxRows } from "../inboxQueue";
import { useInboxDay } from "../useInboxDay";
import { safeStreamingText } from "../transcriptViewport";
import type { BotTask, State } from "../types";

function Sheet({ task, chatId, close }: { task: BotTask; chatId: string; close: () => void }) {
  const [error, fail] = useState("");
  return <FrostSheet title={task.title} close={close}>
    <A2uiSurface chatId={chatId} readOnly surface={statusSurface({ id: `review-${task.id}`, title: task.title,
      summary: task.result && safeStreamingText(task.result, true), badge: { label: "Needs review", tone: "warning" } })} />
    {error && <p role="alert">{error}</p>}
    <Review task={task} fail={reason => fail(reason instanceof Error ? reason.message : String(reason))} onDone={close} />
  </FrostSheet>;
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
    <button type="button" className="studio-review-button" aria-label="Review task" title="Review task" onClick={() => setSelected(id)}>
      <Check size={17} aria-hidden="true" /><span>Review<span className="studio-review-more"> task</span></span>
    </button>
    {selected === id && <Sheet key={id} task={task} chatId={chatId} close={() => setSelected(undefined)} />}
  </>;
}
