import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity, ArrowLeft, ArrowUpRight, Check, ChevronLeft, ChevronRight, CircleCheck, CircleDot,
  ClipboardCheck, ClipboardList, Folder, History, Inbox as Tray, ListFilter, MessagesSquare, ShieldCheck,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import RequestPanel from "./RequestPanel";
import { canOpenActivity, inboxRows, type InboxRow } from "./inboxQueue";
import { decisionText } from "./pluginStarts";
import { gateActions } from "./shared/taskPipelines";
import { reviewProgress } from "./shared/taskViews";
import { memberTeam, teamCan } from "./teamAccess";
import type { BotTask, State } from "./types";
import "./inbox.css";

export { inboxCount } from "./inboxQueue";

type Props = {
  state: State;
  openChat: (id: string) => void;
  openTask: (task: BotTask) => void;
  openProject: (id: string) => void;
  fail: (e: unknown) => void;
  back?: () => void;
  openActivity?: () => void;
};

const groups = [
  { id: "needs", title: "Needs you", icon: CircleDot },
  { id: "working", title: "Working", icon: Activity },
  { id: "finished", title: "Finished today", icon: CircleCheck },
] as const;
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function nameOf({ request, bot, task, workflow }: InboxRow) {
  if (workflow) return workflow.workflowName;
  return request?.sourceBotName || bot?.name || request?.botName || request?.hostName || (task ? "Task" : "Your bot");
}

function titleOf({ request, task, run, chat, workflow }: InboxRow) {
  if (workflow) return workflow.pendingApproval?.label || workflow.workflowName;
  if (request) return request.kind === "permission" ? decisionText(request.title) : request.title;
  return run?.title || task?.title || chat?.title || "Activity";
}

function statusOf({ request, task, run, workflow }: InboxRow) {
  if (workflow) return "Approval";
  if (request) return { permission: "Approval", question: "Question", form: "Form", secure: "Secure input" }[request.kind];
  if (run) return run.status === "Completed" ? "Finished" : run.status === "Needs you" ? "Failed" : run.status;
  return task?.status === "blocked" ? "Blocked" : task?.status === "review" ? "Review" : "Assigned to you";
}

function Face({ row, size }: { row: InboxRow; size: number }) {
  if (row.bot) return <BotAvatar bot={row.bot} size={size} state={row.group === "needs" ? "waiting" : "idle"} />;
  const Icon = row.request ? ShieldCheck : row.task ? ClipboardList : MessagesSquare;
  return <span className="inbox-face" style={{ width: size }}><Icon size={size * 0.6} aria-hidden="true" /></span>;
}

/** Only plain reviews use reviewTask. The drawer owns gate-specific prompts, Send back and Bring in. */
function Review({ task, fail }: { task: BotTask; fail: Props["fail"] }) {
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const progress = reviewProgress(task);
  async function decide() {
    if (busy) return;
    setBusy(true);
    try {
      if (task.sharedReview) await window.botkins.moveTask(task.id, note === undefined ? "done" : "later", note === undefined ? undefined : { note: note.trim() });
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

function Result({ row, state, openTask, fail }: Pick<Props, "state" | "openTask" | "fail"> & { row: InboxRow }) {
  const { request, task, run, chat } = row;
  if (row.workflow?.pendingApproval) return <WorkflowDecision key={row.workflow.id + row.workflow.pendingApproval.nodeId} run={row.workflow} fail={fail} />;
  if (request) return <RequestPanel req={request} count={1} bot={nameOf(row)} botInfo={row.bot} />;

  const live = row.group === "working";
  const Icon = live ? Activity : run ? CircleCheck : ClipboardCheck;
  // A remote transcript may not have loaded yet. Never substitute a different turn's reply.
  const reply = run && chat && !live && !run.noOutput
    ? chat.messages.filter(m => m.runId === run.id && m.role === "assistant" && !m.interim && m.text.trim()).at(-1)?.text
    : undefined;
  const gate = task && !run ? gateActions(task) : null;
  const text = run ? (live ? state.streams[run.chatId] || state.intents[run.chatId] : reply) || run.detail || run.summary
    : task?.status === "blocked" ? task.problem || task.body : task?.result || task?.body;
  return (
    <>
      <div className="inbox-byline">
        <Face row={row} size={50} />
        <div><strong>{nameOf(row)}</strong><small>{[row.bot?.role, chat?.hostName || task?.hostName, row.time && clock.format(row.time)].filter(Boolean).join(" · ")}</small></div>
        <span data-group={row.group}><Icon size={15} aria-hidden="true" />{statusOf(row)}</span>
      </div>
      <h2 className="inbox-subject">{titleOf(row)}</h2>
      {text && <p className="inbox-output">{text}</p>}
      {run && run.detail && run.detail !== text && run.status !== "Completed" && <p className="inbox-output">{run.detail}</p>}
      {gate && <p className="inbox-output">{gate.prompt}</p>}
      {task && !run && task.status === "review" && !task.gate && (task.sharedReview ? teamCan(state, "tasks", "review") : teamCan(state, "today", "view")) && typeof window.botkins.reviewTask === "function"
        ? <Review task={task} fail={fail} />
        : task && <div className="inbox-actions">
            <button type="button" className={run ? "btn soft" : "btn primary"} onClick={() => openTask(task)}>
              {gate ? "Review task" : "View task"}
            </button>
          </div>}
    </>
  );
}

export default function Inbox({ state, openChat, openTask, openProject, fail, back, openActivity }: Props) {
  const [onlyNeeds, setOnlyNeeds] = useState(false);
  const [reading, setReading] = useState(false);
  const [cursor, setCursor] = useState({ key: "", index: 0 });
  const [day, setDay] = useState(() => new Date().setHours(0, 0, 0, 0));
  const root = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const reader = useRef<HTMLElement>(null);
  const rows = useMemo(() => {
    const all = inboxRows(state, day);
    return onlyNeeds ? all.filter(row => row.group === "needs") : all;
  }, [state.requests, state.tasks, state.runs, state.chats, state.projects, state.bots, state.remote, state.team, day, onlyNeeds]);
  // Pin by identity even for the first auto-selection. If it leaves, take its successor or the last row.
  const found = rows.findIndex(row => row.key === cursor.key);
  const index = found >= 0 ? found : Math.min(cursor.index, Math.max(0, rows.length - 1));
  const row = rows[index];
  const key = row?.key ?? "";
  const { chat, project, task } = row ?? {};

  useLayoutEffect(() => {
    if (cursor.key !== key || cursor.index !== index) setCursor({ key, index });
    if (!key) setReading(false);
    current.current?.scrollIntoView({ block: "nearest" });
  }, [key, index]);
  useEffect(() => {
    const update = () => setDay(new Date().setHours(0, 0, 0, 0));
    const timer = setTimeout(update, new Date().setHours(24, 0, 0, 0) - Date.now());
    window.addEventListener("focus", update);
    return () => { clearTimeout(timer); window.removeEventListener("focus", update); };
  }, [day]);

  function choose(at: number, open: boolean, focus = false) {
    const next = (at + rows.length) % rows.length;
    setCursor({ index: next, key: rows[next].key });
    setReading(open);
    if (focus) requestAnimationFrame(() => (open ? reader : current).current?.focus({ preventScroll: true }));
  }
  const shortcut = useEffectEvent((e: KeyboardEvent) => {
    if (!row || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    const target = e.target;
    if (!(target instanceof HTMLElement) || target.isContentEditable || target.closest("input,textarea,select,[role=textbox]")) return;
    if (root.current?.closest("[inert]") || document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]')) return;
    const onRow = target === current.current;
    const inDetail = !current.current?.offsetWidth;
    const k = e.key.toLowerCase();
    if (k === "j" || k === "k" || (onRow && (k === "arrowdown" || k === "arrowup"))) {
      choose(index + (k === "j" || k === "arrowdown" ? 1 : -1), inDetail, true);
    } else if (onRow && (k === "home" || k === "end")) {
      choose(k === "home" ? 0 : rows.length - 1, false, true);
    } else if (onRow && (k === "arrowright" || k === "enter")) {
      choose(index, true, true);
    } else if ((inDetail || reader.current?.contains(target)) && k === "escape") {
      choose(index, false, true);
    } else return;
    e.preventDefault();
  });
  useEffect(() => {
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  // The panel owns draft, picked credentials, remember and busy state. Never reuse them on a
  // different question, review round, computer or member, even when the row index is unchanged.
  const detailKey = JSON.stringify([state.remote?.using?.id, state.remote?.selection, memberTeam(state)?.me.memberId,
    key, row?.request?.hostId, !row?.request && !row?.run && (task?.runId ?? task?.updatedAt)]);
  return (
    <div className="inbox" ref={root} data-reading={reading && !!row}>
      <section className="inbox-queue" aria-label="Inbox">
        <div className="inbox-heading">
          {back && <button type="button" className="inbox-tool" aria-label="Back" onClick={back}><ArrowLeft size={17} /></button>}
          <h1>Inbox</h1>
          <button type="button" className="inbox-tool" aria-label="Show decisions only" title={onlyNeeds ? "Show all items" : "Show decisions only"}
            aria-pressed={onlyNeeds} onClick={() => { setOnlyNeeds(!onlyNeeds); setReading(false); }}><ListFilter size={20} /></button>
        </div>
        <div className="inbox-list">
          {groups.map(({ id, title, icon: Icon }) => {
            const section = rows.filter(item => item.group === id);
            if (!section.length) return null;
            return (
              <section key={id} aria-label={title}>
                <h2 data-group={id}><Icon size={16} aria-hidden="true" />{title}<span>{section.length}</span></h2>
                {section.map(item => {
                  const selected = item === row;
                  const context = item.group === "working" && item.chat ? state.intents[item.chat.id] || item.run?.summary : undefined;
                  return (
                    <button type="button" key={item.key} className="inbox-item" aria-current={selected || undefined}
                      ref={selected ? current : undefined} tabIndex={selected ? 0 : -1} aria-keyshortcuts="J K ArrowUp ArrowDown Enter"
                      onClick={e => choose(rows.indexOf(item), true, !e.detail || !reader.current?.offsetWidth)}>
                      <Face row={item} size={42} />
                      <span className="inbox-item-text"><strong>{titleOf(item)}</strong><small>{nameOf(item)} · {context || item.project?.name || item.chat?.title || statusOf(item)}</small></span>
                      {item.time > 0 && <time title={new Date(item.time).toLocaleString()}>{item.time < day ? date.format(item.time) : clock.format(item.time)}</time>}
                    </button>
                  );
                })}
              </section>
            );
          })}
          {!row && <div className="inbox-empty" role="status"><Tray size={28} aria-hidden="true" />
            {onlyNeeds ? "Nothing needs you right now." : "Your inbox is clear."}
            {onlyNeeds && <button className="btn soft" type="button" onClick={() => setOnlyNeeds(false)}>Show all items</button>}
          </div>}
        </div>
        {openActivity && canOpenActivity(state) && <button type="button" className="inbox-activity" onClick={openActivity}>
          <History size={16} /> Activity <ChevronRight size={15} />
        </button>}
      </section>
      {row && (
        <article className="inbox-reader" aria-label={titleOf(row)} ref={reader} tabIndex={-1}>
          <div className="inbox-toolbar">
            <button type="button" className="inbox-tool inbox-return" aria-label="Back to Inbox" onClick={() => choose(index, false, true)}><ArrowLeft size={17} /></button>
            {project ? <button type="button" className="inbox-link" onClick={() => openProject(project.id)}><Folder size={16} /><span>{project.name}</span></button>
              : <span className="inbox-context">{chat?.title || row.request?.hostName || task?.hostName || "Inbox"}</span>}
            <span className="inbox-position" aria-live="polite">{index + 1} of {rows.length}</span>
            <button type="button" className="inbox-tool" aria-label="Previous item" disabled={rows.length < 2} onClick={() => choose(index - 1, true)}><ChevronLeft size={17} /></button>
            <button type="button" className="inbox-tool" aria-label="Next item" disabled={rows.length < 2} onClick={() => choose(index + 1, true)}><ChevronRight size={17} /></button>
          </div>
          <div className="inbox-scroll" key={detailKey}>
            <div className="inbox-sheet">
              <Result row={row} state={state} openTask={openTask} fail={fail} />
              <div className="inbox-foot">
                {chat && <button type="button" className="inbox-link" onClick={() => openChat(chat.id)}><MessagesSquare size={16} />Open thread</button>}
                {project && <button type="button" className="inbox-link" onClick={() => openProject(project.id)}><ArrowUpRight size={16} />Open project</button>}
                {task && (row.request || (!row.run && task.status === "review" && !task.gate)) &&
                  <button type="button" className="inbox-link" onClick={() => openTask(task)}><ClipboardList size={16} />Open task</button>}
                {rows.length > 1 && <span><kbd>J</kbd><kbd>K</kbd> Move</span>}
              </div>
            </div>
          </div>
        </article>
      )}
    </div>
  );
}

function WorkflowDecision({ run, fail }: { run: NonNullable<InboxRow["workflow"]>; fail: Props["fail"] }) {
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
    <strong>{run.workflowName}</strong>
    <h2 className="inbox-subject">{pending.label}</h2>
    <p className="inbox-output">{pending.message}</p>
    <textarea aria-label="Decision note" placeholder="Optional note" value={note} onChange={e => setNote(e.target.value)} />
    <div className="inbox-actions">
      <button type="button" disabled={busy} className="btn soft" onClick={() => void decide("rejected")}>Reject</button>
      <button type="button" disabled={busy} className="btn primary" onClick={() => void decide("approved")}>Approve</button>
    </div>
  </div>;
}
