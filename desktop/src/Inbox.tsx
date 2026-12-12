import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity, ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleCheck,
  ClipboardCheck, ClipboardList, History, ListFilter, LockKeyhole, MessageSquare, MessagesSquare, Plus,
  Search, ShieldCheck, SquareCheck, Users, X,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import InboxBots, { useInboxList } from "./InboxBots";
import { inboxSession, resumeChats, updateRef } from "./inboxView";
import { useMenu, type MenuItem } from "./Pages";
import RequestPanel from "./RequestPanel";
import { canOpenActivity, inboxAvailability, inboxRows, type InboxRow } from "./inboxQueue";
import { decisionText } from "./pluginStarts";
import { gateActions } from "./shared/taskPipelines";
import { reviewProgress } from "./shared/taskViews";
import { teamCan } from "./teamAccess";
import { safeStreamingText } from "./transcriptViewport";
import type { Bot, BotTask, State } from "./types";
import "./inbox.css";

export { inboxCount } from "./inboxQueue";

type Props = {
  state: State;
  openChat: (id: string, at?: number) => void;
  openTask: (task: BotTask) => void;
  openProject: (id: string) => void;
  fail: (e: unknown) => void;
  back?: () => void;
  openActivity?: () => void;
  openMain: (bot: Bot) => Promise<void> | void;
  sheetOpen?: boolean;
  search?: () => void;
  newChat?: () => void;
  newGroup?: () => void;
  newTodo?: () => void;
  renderHeader?: (actions: ReactNode) => ReactNode;
  todos?: ReactNode;
};

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function nameOf({ request, bot, task, workflow }: InboxRow) {
  if (workflow) return workflow.workflowName;
  return request?.sourceBotName || bot?.name || request?.botName || request?.hostName || (task ? "Task" : "Your bot");
}

function titleOf({ request, task, run, chat, workflow, action, summary }: InboxRow) {
  if (action && summary) return summary;
  if (workflow) return workflow.pendingApproval?.label || workflow.workflowName;
  if (request) return request.kind === "permission" ? decisionText(request.title) : request.title;
  return run?.title || task?.title || chat?.title || "Activity";
}

function statusOf({ request, task, run, workflow, action, chat }: InboxRow) {
  if (action) return chat?.title || "Chat";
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
  const liveText = run && live && state.settings.showUpdates !== false
    ? safeStreamingText(state.streams[run.chatId] ?? "", false) || state.intents[run.chatId] : undefined;
  const text = run ? (live ? liveText : reply) || run.detail || run.summary
    : task?.status === "blocked" ? task.problem || task.body : task?.result || task?.body;
  return (
    <>
      <div className="inbox-byline">
        <Face row={row} size={50} />
        <div><strong>{nameOf(row)}</strong><small>{[row.bot?.role, chat?.hostName || task?.hostName, row.time && clock.format(row.time)].filter(Boolean).join(" · ")}</small></div>
        <span data-group={row.group}><Icon size={15} aria-hidden="true" />{statusOf(row)}</span>
      </div>
      <h2 className="inbox-subject">{titleOf(row)}</h2>
      {text && <p className="inbox-output">{safeStreamingText(text, true)}</p>}
      {run && run.detail && run.detail !== text && run.status !== "Completed" && <p className="inbox-output">{safeStreamingText(run.detail, true)}</p>}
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

function NewMenu({ newChat, newGroup, newTodo }: Pick<Props, "newChat" | "newGroup" | "newTodo">) {
  const menu = useMenu();
  const items: MenuItem[] = [];
  if (newChat) items.push({ label: "Chat", icon: MessageSquare, run: newChat });
  if (newGroup) items.push({ label: "Group chat", icon: Users, run: newGroup });
  if (newTodo) items.push({ label: "To do", icon: SquareCheck, run: newTodo });
  if (!items.length) return null;
  return <>
    <button type="button" className="inbox-tool blg-surface" data-rim="true" aria-haspopup="menu" aria-expanded={!!menu.node}
      aria-label="New" title="New" onClick={e => menu.show(e, "New", items)}>{menu.node ? <X size={20} /> : <Plus size={20} />}</button>
    {menu.node}
  </>;
}

function Update({ clear, title, children }: { clear: () => void; title: string; children: ReactNode }) {
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const moved = useRef(false);
  return <div className="inbox-update">
    <span aria-hidden="true">Clear</span>
    <div className="inbox-swipe"
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return;
        moved.current = false;
        start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
      }}
      onPointerMove={e => {
        const at = start.current;
        if (!at || e.pointerId !== at.id || !e.buttons) return;
        const dx = e.clientX - at.x;
        if (!moved.current) {
          if (Math.abs(e.clientY - at.y) > Math.abs(dx) + 6) { start.current = null; return; }
          if (dx > -8) return;
          moved.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
        }
        e.currentTarget.style.transform = `translateX(${Math.max(-140, Math.min(0, dx))}px)`;
      }}
      onPointerCancel={e => { start.current = null; e.currentTarget.style.transform = ""; }}
      onPointerUp={e => {
        const at = start.current;
        if (at?.id !== e.pointerId) return;
        start.current = null;
        e.currentTarget.style.transform = "";
        if (moved.current && e.clientX - at.x < -96) clear();
      }}
      onClickCapture={e => { if (moved.current && e.detail) e.stopPropagation(); }}>
      {children}
      <button type="button" className="inbox-tool" title="Clear update" aria-label={`Clear ${title}`} onClick={clear}><X size={16} /></button>
    </div>
  </div>;
}

export default function Inbox(props: Props) {
  return <Daybreak key={inboxSession(props.state)} {...props} />;
}

function Daybreak({ state, openChat, openTask, openProject, fail, back, openActivity, openMain, sheetOpen, search,
  renderHeader, todos, newChat, newGroup, newTodo }: Props) {
  const [onlyNeeds, setOnlyNeeds] = useState(false);
  const [reading, setReading] = useState<boolean>();
  const [cleared, saveCleared] = useInboxList(state, "cleared");
  const [undo, setUndo] = useState<string[]>([]);
  useEffect(() => {
    if (!undo.length) return;
    const timer = window.setTimeout(() => setUndo([]), 6000);
    return () => window.clearTimeout(timer);
  }, [undo]);
  const [cursor, setCursor] = useState({ key: "", index: 0 });
  const [day, setDay] = useState(() => new Date().setHours(0, 0, 0, 0));
  const root = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const reader = useRef<HTMLElement>(null);
  const { needs, updates, working, rows } = useMemo(() => {
    const all = inboxRows(state, day);
    const hidden = new Set(cleared);
    const needs = all.filter(item => item.group === "needs");
    const updates = all.filter(item => item.group === "finished" && !hidden.has(updateRef(state, item)));
    const working = all.filter(item => item.group === "working");
    return { needs, updates, working, rows: onlyNeeds ? needs : [...needs, ...updates, ...working] };
  }, [state.requests, state.tasks, state.workflowRuns, state.runs, state.chats, state.projects, state.bots, state.remote, state.team, state.inboxMembers, day, onlyNeeds, cleared]);
  const availability = inboxAvailability(state);
  const recent = useMemo(() => resumeChats(state), [state.chats, state.bots, state.remote, state.team]);
  // Pin by identity even for the first auto-selection. If it leaves, take its successor or the last row.
  const found = rows.findIndex(row => row.key === cursor.key);
  const index = found >= 0 ? found : Math.min(cursor.index, Math.max(0, rows.length - 1));
  const row = rows[index];
  const key = row?.key ?? "";

  useLayoutEffect(() => {
    if (cursor.key !== key || cursor.index !== index) setCursor({ key, index });
    if (!key) setReading(undefined);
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
    if (focus) requestAnimationFrame(() => {
      (open ? reader : current).current?.focus({ preventScroll: true });
      current.current?.scrollIntoView({ block: "nearest" });
    });
  }
  const shortcut = useEffectEvent((e: KeyboardEvent) => {
    if (!row || sheetOpen || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    const target = e.target;
    if (!(target instanceof HTMLElement) || target.isContentEditable || target.closest("input,textarea,select,[role=textbox]")) return;
    if (root.current?.closest("[inert]") || document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]')) return;
    const at = target.closest<HTMLElement>(".inbox-item")?.dataset.index;
    const onRow = at !== undefined;
    const k = e.key.toLowerCase();
    if (k === "j" || k === "k" || (onRow && (k === "arrowdown" || k === "arrowup"))) {
      choose((onRow ? Number(at) : index) + (k === "j" || k === "arrowdown" ? 1 : -1), reading ?? row.group === "needs", true);
    } else if (onRow && (k === "home" || k === "end")) {
      choose(k === "home" ? 0 : rows.length - 1, false, true);
    } else if (onRow && k === "arrowright") {
      choose(Number(at), true, true);
    } else if ((target === current.current || reader.current?.contains(target)) && (k === "escape" || k === "arrowleft")) {
      choose(index, false, true);
    } else return;
    e.preventDefault();
  });
  useEffect(() => {
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  function dismiss(item: InboxRow) {
    const ref = updateRef(state, item);
    saveCleared([...cleared, ref].slice(-2000));
    setUndo(prev => [...prev, ref]);
    if (row === item) setReading(false);
  }
  function section(title: string, items: InboxRow[], start: number) {
    if (!items.length) return null;
    const decisions = items === needs;
    return <section aria-label={title}>
      <div className="inbox-title"><h2>{title}{decisions && <span className="inbox-count">{items.length}</span>}</h2>
        {decisions && rows.length > 1 && <span className="inbox-keys"><kbd>J</kbd><kbd>K</kbd> Move</span>}
      </div>
      {items.map((item, i) => {
        const { chat, task, project, request, run } = item;
        const selected = item === row;
        const expanded = selected && (reading ?? decisions);
        const at = start + i;
        const active = item.group === "working";
        const plan = active ? run?.todos : undefined;
        const progress = plan?.length ? `${plan.filter(step => step.status === "done").length} of ${plan.length} steps` : undefined;
        const context = active && state.settings.showUpdates !== false ? state.intents[run?.chatId ?? ""] || plan?.find(step => step.status === "in_progress")?.title || run?.summary : undefined;
        const meta = [nameOf(item), chat?.hostName || task?.hostName || request?.hostName, context || statusOf(item), progress,
          item.time > 0 && (item.time < day ? date : clock).format(item.time)].filter(Boolean).join(" · ");
        const trigger = <button type="button" className="inbox-item" data-index={at} aria-current={selected || undefined}
          ref={selected ? current : undefined} aria-expanded={expanded} aria-keyshortcuts="J K ArrowUp ArrowDown Enter"
          onClick={() => choose(at, !expanded)}>
          {!expanded && <Face row={item} size={40} />}
          <span className="inbox-item-text"><strong>{titleOf(item)}</strong><small title={meta}>{expanded ? project?.name || chat?.title || statusOf(item) : meta}</small></span>
          {decisions && <span className="inbox-verb">{request?.kind === "secure" && <LockKeyhole size={14} />}
            {expanded ? "Close" : request?.kind === "question" ? "Answer" : request?.kind === "secure" || request?.kind === "form" ? "Open" : "Review"}</span>}
          {active && <Activity size={17} />}{expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </button>;
        // The panel owns credentials, remembered choices and review drafts. A new round must
        // never inherit the previous one's state, even on the same computer and task.
        const round = JSON.stringify([request?.hostId, request?.time, task?.hostId, !request && !run && (task?.runId ?? task?.updatedAt),
          item.workflow?.pendingApproval?.nodeId, item.workflow?.pendingApproval?.requestedAt]);
        return <div className="inbox-entry" key={item.key} data-expanded={expanded}>
          {items === updates ? <Update clear={() => dismiss(item)} title={titleOf(item)}>{trigger}</Update> : trigger}
          {expanded && <article className="inbox-reader" aria-label={titleOf(item)} ref={reader} tabIndex={-1} key={round}>
            <Result row={item} state={state} openTask={openTask} fail={fail} />
            <div className="inbox-foot">
              {chat && <button type="button" className="inbox-link" onClick={() => openChat(chat.id, item.action?.at)}><MessagesSquare size={16} />{item.action ? "Open request" : "Open thread"}</button>}
              {project && <button type="button" className="inbox-link" onClick={() => openProject(project.id)}><ArrowUpRight size={16} />Open project</button>}
              {task && (request || (!run && task.status === "review" && !task.gate)) &&
                <button type="button" className="inbox-link" onClick={() => openTask(task)}><ClipboardList size={16} />Open task</button>}
              <div className="inbox-nav">
                <button type="button" className="inbox-tool" aria-label="Back to Inbox" onClick={() => choose(index, false, true)}><ArrowLeft size={17} /></button>
                {rows.length > 1 && <>
                  <button type="button" className="inbox-tool" aria-label="Previous item" onClick={() => choose(index - 1, true, true)}><ChevronLeft size={17} /></button>
                  <span aria-live="polite">{index + 1} of {rows.length}</span>
                  <button type="button" className="inbox-tool" aria-label="Next item" onClick={() => choose(index + 1, true, true)}><ChevronRight size={17} /></button>
                </>}
              </div>
            </div>
          </article>}
        </div>;
      })}
    </section>;
  }
  const actions = <div className="inbox-tools">
    {back && <button type="button" className="inbox-tool blg-surface" aria-label="Back" onClick={back}><ArrowLeft size={17} /></button>}
    {search && <button type="button" className="inbox-tool blg-surface" aria-label="Search Inbox" onClick={search}><Search size={18} /></button>}
    <button type="button" className="inbox-tool blg-surface" aria-label="Show decisions only" title={onlyNeeds ? "Show all items" : "Show decisions only"}
      aria-pressed={onlyNeeds} onClick={() => setOnlyNeeds(!onlyNeeds)}><ListFilter size={18} /></button>
    <NewMenu key={`${!!newChat}:${!!newGroup}:${!!newTodo}`} newChat={newChat} newGroup={newGroup}
      newTodo={newTodo && (() => { setOnlyNeeds(false); newTodo(); })} />
  </div>;
  return <div className="inbox" ref={root} inert={sheetOpen} role="region" aria-label="Inbox">
    <div className="inbox-scroll">
      {renderHeader ? renderHeader(actions) : <div className="inbox-mast"><div className="inbox-wrap">
        <div><time>{new Date(day).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</time><h1>Inbox</h1></div>{actions}
      </div></div>}
      <div className="inbox-wrap inbox-columns">
        <div className="inbox-primary">
          {section("Needs you", needs, 0)}
          {availability !== "live" && <div role="status">{availability === "offline" ? "Reconnect to check pending requests." : availability === "partial" ? "Some computers haven’t synced. More requests may be waiting." : "Checking for requests…"}</div>}
          {onlyNeeds && !needs.length && <div>{availability === "live" && <span role="status">Nothing needs you right now. </span>}<button type="button" className="inbox-link" onClick={() => setOnlyNeeds(false)}>Show all items</button></div>}
          {!onlyNeeds && <InboxBots state={state} openMain={openMain} fail={fail} />}
          {!onlyNeeds && section("While you were away", updates, needs.length)}
        </div>
        {!onlyNeeds && <div className="inbox-extra">
          {todos}
          {section("In progress", working, needs.length + updates.length)}
          {!!recent.length && <section aria-label="Resume">
            <div className="inbox-title"><h2>Resume</h2></div>
            {recent.map(chat => <button type="button" key={chat.id} className="inbox-resume" onClick={() => openChat(chat.id)}>
              <MessageSquare size={18} /><span className="inbox-item-text"><strong>{chat.title}</strong>
                <small>{[state.bots.find(b => b.id === chat.botId)?.name, chat.hostName].filter(Boolean).join(" · ")}</small></span><ChevronRight size={16} />
            </button>)}
          </section>}
          {openActivity && canOpenActivity(state) && <button type="button" className="inbox-link inbox-activity" onClick={openActivity}><History size={16} /> Activity <ChevronRight size={15} /></button>}
        </div>}
      </div>
    </div>
    {!!undo.length && <div className="inbox-undo blg-surface" data-material="elevated" role="status">
      {undo.length === 1 ? "Update cleared" : `${undo.length} updates cleared`}
      <button type="button" className="inbox-link" onClick={() => { saveCleared(cleared.filter(ref => !undo.includes(ref))); setUndo([]); }}>Undo</button>
    </div>}
  </div>;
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
