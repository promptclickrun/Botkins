import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity, ArrowLeft, ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleCheck,
  ClipboardCheck, ClipboardList, History, ListFilter, MessageSquare, MessagesSquare, Plus,
  Search, ShieldCheck, SquareCheck, UserPlus, Users, X,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import InboxBots, { useInboxList } from "./InboxBots";
import { inboxSession, resumeChats, updateRef } from "./inboxView";
import { useMenu, type MenuItem } from "./Pages";
import RequestPanel from "./RequestPanel";
import A2uiSurface from "./A2uiSurface";
import { statusSurface } from "./shared/statusSurface";
import { FrostSheet } from "./FrostSheet";
import { canOpenActivity, inboxAvailability, inboxRows, type InboxRow } from "./inboxQueue";
import { decisionText } from "./pluginStarts";
import { isSecretField, looksSecret } from "./CredentialPicker";
import { decisionRef, reviewGroup, reviewGroups, reviewStep } from "./shared/inboxDecisions";
import { useInboxDay } from "./useInboxDay";
import { useInboxDismissals } from "./useInboxDismissals";
import { gateActions } from "./shared/taskPipelines";
import { Review, canReview } from "./TaskReview";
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
  newBot?: () => void;
  allBots?: () => void;
  newTodo?: () => void;
  navigation?: ReactNode;
  composer?: ReactNode;
  openStudio?: (chatId: string, panelId?: string) => void;
  renderHeader?: (actions: ReactNode, summary: string) => ReactNode;
  todos?: ReactNode;
};

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function workflowLabel(run: NonNullable<InboxRow["workflow"]>) {
  return [run.workflowName, run.hostName].filter(Boolean).join(" · ");
}

function nameOf({ request, bot, task, workflow }: InboxRow) {
  if (workflow) return workflowLabel(workflow);
  return request?.sourceBotName || bot?.name || request?.botName || request?.hostName || (task ? "Task" : "Your bot");
}

function titleOf({ request, task, run, chat, workflow, action, summary }: InboxRow) {
  if (action && summary) return summary;
  if (workflow) return workflow.pendingApproval?.label || workflow.workflowName;
  if (request) {
    if (request.kind === "secure" || (request.kind === "question" && looksSecret(request.title, request.label)) ||
      (request.kind === "form" && Object.entries(request.schema?.properties ?? {}).some(([name, field]) => isSecretField(name, field)))) return "Secure input";
    return request.kind === "permission" ? decisionText(request.title) : request.title;
  }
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

function Result({ row, state, openTask, fail }: Pick<Props, "state" | "openTask" | "fail"> & { row: InboxRow }) {
  const { request, task, run, chat } = row;
  if (row.workflow?.pendingApproval) return <WorkflowDecision key={row.workflow.id + row.workflow.pendingApproval.nodeId} run={row.workflow} fail={fail} />;
  if (request) return <RequestPanel embedded req={request} count={1} bot={nameOf(row)} botInfo={row.bot} />;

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
      <A2uiSurface chatId={chat?.id ?? ""} surface={statusSurface({ id: `inbox-${row.time}`, title: titleOf(row), summary: text ? safeStreamingText(text, true) : undefined })} />
      {run && run.detail && run.detail !== text && run.status !== "Completed" && <p className="inbox-output">{safeStreamingText(run.detail, true)}</p>}
      {gate && <p className="inbox-output">{gate.prompt}</p>}
      {task && !run && canReview(state, task)
        ? <Review task={task} fail={fail} />
        : task && <div className="inbox-actions">
            <button type="button" className={run ? "btn soft" : "btn primary"} onClick={() => openTask(task)}>
              {gate ? "Respond" : "View task"}
            </button>
          </div>}
    </>
  );
}

function NewMenu({ newChat, newGroup, newBot, newTodo }: Pick<Props, "newChat" | "newGroup" | "newBot" | "newTodo">) {
  const menu = useMenu();
  const items: MenuItem[] = [];
  if (newChat) items.push({ label: "Chat", icon: MessageSquare, run: newChat });
  if (newGroup) items.push({ label: "Group chat", icon: Users, run: newGroup });
  if (newBot) items.push({ label: "New bot", icon: UserPlus, run: newBot });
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
      <button type="button" className="inbox-tool" title="Clear" aria-label={`Clear ${title}`} onClick={clear}><X size={16} /></button>
    </div>
  </div>;
}

type ReviewGroup = typeof reviewGroups[number];
type ReviewPass = { keys: string[]; skipped: string[]; group?: ReviewGroup };
const optionalTitles = { optional: "Chat cards", finished: "While you were away" };
type OptionalGroup = keyof typeof optionalTitles;

function DismissSheet({ needs, single, close, dismiss, open }: {
  needs: InboxRow[]; single?: string; close: () => void; dismiss: (refs: string[]) => void; open: boolean;
}) {
  // Never expand a selection on refresh or keep a copy of a request that lost access.
  const [batch, setBatch] = useState(() => single ? [single] : needs.map(decisionRef));
  const [selected, setSelected] = useState(() => new Set(single ? [single] : []));
  const current = new Map(needs.map(item => [decisionRef(item), item]));
  const rows = batch.flatMap(ref => {
    const item = current.get(ref);
    return item ? [{ ref, item }] : [];
  });
  const picked = rows.filter(row => selected.has(row.ref)).map(row => row.ref);
  const all = picked.length === rows.length;
  useLayoutEffect(() => {
    if (!rows.length) return close();
    // Reconnecting is a new arrival, even when the round has the same ID.
    if (rows.length < batch.length) {
      setBatch(rows.map(row => row.ref));
      setSelected(new Set(picked));
    }
  });
  const title = single ? "Dismiss from Inbox?" : "Select items to dismiss";
  return <FrostSheet title={title} open={open} close={close}>
    <div className="inbox-title"><h2>{title}</h2></div>
    <p className="inbox-explain">This only hides {single ? "this item" : "selected items"} on this device. Requests stay open.</p>
    {!single && <button type="button" className="inbox-link" onClick={() => setSelected(new Set(all ? [] : rows.map(row => row.ref)))}>
      {all ? "Deselect all" : "Select all"}
    </button>}
    <div className="inbox-picks">
      {rows.map(({ item, ref }) => <label key={ref} className="inbox-pick">
        {!single && <input type="checkbox" checked={selected.has(ref)} onChange={e => {
          const next = new Set(selected);
          if (e.target.checked) next.add(ref); else next.delete(ref);
          setSelected(next);
        }} />}
        <span className="inbox-item-text"><strong>{titleOf(item)}</strong>
          <small>{[nameOf(item), item.chat?.hostName || item.task?.hostName || item.request?.hostName, statusOf(item), item.time && clock.format(item.time)].filter(Boolean).join(" · ")}</small>
        </span>
      </label>)}
    </div>
    <div className="inbox-actions">
      <button type="button" className="btn soft" onClick={close}>Cancel</button>
      <button type="button" className="btn primary" disabled={!picked.length} onClick={() => dismiss(picked)}>
        {single ? "Dismiss item" : `Dismiss ${picked.length}`}
      </button>
    </div>
  </FrostSheet>;
}

function Category({ title, count, hint, open }: { title: string; count: number; hint?: string; open: () => void }) {
  if (!count) return null;
  return <button type="button" className="group-row inbox-category" data-category={title} onClick={open} aria-keyshortcuts="J K ArrowUp ArrowDown ArrowRight Enter">
    <span className="row-main"><span className="row-title">{title}</span>{hint && <span className="row-sub">{hint}</span>}</span>
    <span className="row-value">{count}</span><ChevronRight size={16} className="row-chevron" aria-hidden="true" />
  </button>;
}

export default function Inbox(props: Props) {
  return <Daybreak key={inboxSession(props.state)} {...props} />;
}

function Daybreak({ state, openChat, openTask, openProject, fail, back, openActivity, openMain, sheetOpen, search,
  renderHeader, navigation, openStudio, todos, newChat, newGroup, newBot, allBots, newTodo }: Props) {
  const [onlyNeeds, setOnlyNeeds] = useState(false);
  const [review, setReview] = useState<ReviewPass>();
  const [detail, setDetail] = useState<OptionalGroup>();
  const [reading, setReading] = useState("");
  const [cleared, saveCleared] = useInboxList(state, "cleared");
  const [select, setSelect] = useState<{ single?: string }>();
  const [undo, setUndo] = useState<{ refs: string[]; decisions?: boolean }>();
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(undefined), 10000);
    return () => window.clearTimeout(timer);
  }, [undo]);
  const day = useInboxDay();
  const { dismissed, setDismissed } = useInboxDismissals(state, day);
  const root = useRef<HTMLDivElement>(null);
  const decisions = useRef<HTMLElement>(null);
  const reviewEntry = useRef<HTMLDivElement>(null);
  const optional = useRef<HTMLElement>(null);
  const reader = useRef<HTMLElement>(null);
  const { needs, cards, updates, working, restorable } = useMemo(() => {
    const all = inboxRows(state, day);
    const hidden = new Set(cleared);
    const restorable: string[] = [];
    const visible = all.filter(item => {
      if (!dismissed.size || item.group !== "needs" && item.group !== "optional") return true;
      const ref = decisionRef(item);
      if (!dismissed.has(ref)) return true;
      restorable.push(ref);
      return false;
    });
    const needs = visible.filter(item => item.group === "needs");
    const cards = visible.filter(item => item.group === "optional" && !hidden.has(updateRef(state, item)));
    const updates = all.filter(item => item.group === "finished" && !hidden.has(updateRef(state, item)));
    const working = all.filter(item => item.group === "working");
    return { needs, cards, updates, working, restorable };
  }, [state.requests, state.tasks, state.workflowRuns, state.runs, state.chats, state.projects, state.bots, state.remote, state.team, state.inboxMembers, day, cleared, dismissed]);
  const availability = inboxAvailability(state);
  const undoable = useMemo(() => {
    if (!undo?.decisions) return undo?.refs ?? [];
    const active = new Set(restorable);
    return undo.refs.filter(ref => active.has(ref));
  }, [undo, restorable]);
  const recent = useMemo(() => resumeChats(state), [state.chats, state.bots, state.remote, state.team]);
  const activeBots = new Set(working.map(row => row.bot?.id ?? row.chat?.botId).filter(Boolean)).size;
  const summary = [
    needs.length ? needs.length === 1 ? "1 decision needs you." : needs.length + " decisions need you." : "",
    activeBots ? activeBots === 1 ? "1 bot is working." : activeBots + " bots are working." : "",
  ].filter(Boolean).join(" ") || (availability === "live" && !restorable.length ? "You’re all caught up." : "");
  const step = review && reviewStep(review.keys, needs, review.skipped);
  const items = detail === "optional" ? cards : detail === "finished" ? updates : [];
  const eligible = detail ? items : [...cards, ...updates];
  const rows = [...working, ...items];
  const index = rows.findIndex(item => item.key === reading);

  useLayoutEffect(() => {
    if (!review) return;
    if (!step) return done();
  }, [review, step?.item.key]);
  useLayoutEffect(() => {
    if (detail && !items.length) setDetail(undefined);
    // Keep an open run in view when it moves from In progress to today's updates.
    if (reading && index < 0) {
      if (updates.some(item => item.key === reading)) setDetail("finished");
      else setReading("");
    }
  }, [detail, items.length, reading, index, updates]);

  function start(items: InboxRow[], group?: ReviewGroup) {
    setReading("");
    setReview({ keys: items.map(item => item.key), skipped: [], group });
  }
  function done() {
    setReview(undefined);
    if (document.activeElement !== document.body && !decisions.current?.contains(document.activeElement) && !reviewEntry.current?.closest("dialog")?.contains(document.activeElement)) return;
    requestAnimationFrame(() => {
      const section = decisions.current;
      const trigger = review?.group && section?.querySelector<HTMLButtonElement>(`[data-category="${review.group}"]`);
      (trigger || section?.querySelector("button") || root.current?.querySelector<HTMLButtonElement>(".inbox-category"))?.focus();
    });
  }
  function skip() {
    if (review && step) setReview({ ...review, skipped: [...review.skipped, step.item.key] });
  }
  function showDetail(group?: OptionalGroup) {
    const selector = group || !detail ? ".inbox-item" : `[data-category="${optionalTitles[detail]}"]`;
    setReading("");
    setDetail(group);
    requestAnimationFrame(() => optional.current?.querySelector<HTMLButtonElement>(selector)?.focus());
  }
  function choose(at: number, open: boolean) {
    const next = (at + rows.length) % rows.length;
    setReading(open ? rows[next].key : "");
    requestAnimationFrame(() => {
      const trigger = root.current?.querySelector<HTMLButtonElement>(`.inbox-item[data-index="${next}"]`);
      (open ? reader.current : trigger)?.focus({ preventScroll: true });
      trigger?.scrollIntoView({ block: "nearest" });
    });
  }
  const shortcut = useEffectEvent((e: KeyboardEvent) => {
    if (sheetOpen || select || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    const target = e.target;
    if (!(target instanceof HTMLElement) || target.isContentEditable || target.closest("input,textarea,select,[role=textbox]")) return;
    const inReview = reviewEntry.current?.closest("dialog")?.contains(target);
    if (!root.current || root.current.closest("[inert]") || (!inReview && document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]'))) return;
    const k = e.key.toLowerCase();
    const back = k === "escape" || k === "arrowleft";
    const onRow = target.closest<HTMLButtonElement>(".inbox-item, .inbox-category");
    const move = k === "j" || k === "k";
    if (review && (inReview || decisions.current?.contains(target) || target === document.body)) {
      if (back) done();
      else if (k === "j") skip();
      else if (k === "k") setReview({ ...review, skipped: review.skipped.slice(0, -1) });
      else return;
    } else if (index >= 0 && (reader.current?.contains(target) || onRow?.ariaExpanded === "true") && (back || move)) {
      choose(back ? index : index + (k === "j" ? 1 : -1), !back);
    } else if (detail && back && optional.current?.contains(target)) {
      showDetail();
    } else if (onRow && k === "arrowright") {
      if (onRow.dataset.index !== undefined) choose(Number(onRow.dataset.index), true);
      else onRow.click();
    } else if (move || onRow && ["home", "end", "arrowdown", "arrowup"].includes(k)) {
      const buttons = [...root.current.querySelectorAll<HTMLButtonElement>(".inbox-category, .inbox-item")];
      if (!buttons.length) return;
      const forward = k === "j" || k === "arrowdown";
      const at = onRow ? buttons.indexOf(onRow) : forward ? -1 : 0;
      const next = k === "home" ? 0 : k === "end" ? buttons.length - 1 : at + (forward ? 1 : -1);
      buttons[(next + buttons.length) % buttons.length].focus();
    } else return;
    e.preventDefault();
  });
  useEffect(() => {
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  function dismiss(items: InboxRow[]) {
    const refs = items.map(item => updateRef(state, item));
    saveCleared([...cleared, ...refs]);
    setUndo({ refs });
  }
  function dismissDecisions(refs: string[]) {
    setSelect(undefined);
    if (review) done();
    setDismissed(refs, true);
    setUndo({ refs, decisions: true });
  }
  function restoreDecisions(refs: string[]) {
    setDismissed(refs, false);
    if (undo?.decisions) setUndo(undefined);
  }
  function restore() {
    if (!undo) return;
    if (undo.decisions) return restoreDecisions(undoable);
    const refs = new Set(undo.refs);
    saveCleared(cleared.filter(ref => !refs.has(ref)));
    setUndo(undefined);
  }
  function result(item: InboxRow) {
    const { chat, task, project, request, run, workflow } = item;
    const context = item.group === "needs" && !item.action && (chat?.title || project?.name);
    // The panel owns credentials, remembered choices and review drafts. Never reuse them across rounds.
    const round = JSON.stringify([item.key, request?.hostId, request?.time, task?.hostId, !request && !run && (task?.runId ?? task?.updatedAt),
      workflow?.pendingApproval?.nodeId, workflow?.pendingApproval?.requestedAt]);
    return <article className="inbox-reader" aria-label={titleOf(item)} ref={item.group === "needs" ? undefined : reader} tabIndex={-1} key={round}>
      {context && <p className="inbox-context">{context}</p>}
      <Result row={item} state={state} openTask={openTask} fail={fail} />
      <div className="inbox-foot">
        {chat && <button type="button" className="inbox-link" onClick={() => openChat(chat.id, item.action?.at)}><MessagesSquare size={16} />{item.action ? "Open request" : "Open thread"}</button>}
        {project && <button type="button" className="inbox-link" onClick={() => openProject(project.id)}><ArrowUpRight size={16} />Open project</button>}
        {task && (request || (!run && task.status === "review" && !task.gate)) &&
          <button type="button" className="inbox-link" onClick={() => openTask(task)}><ClipboardList size={16} />Open task</button>}
        {item.group === "needs" ? <>
          <button type="button" className="inbox-link" aria-haspopup="dialog" onClick={() => setSelect({ single: decisionRef(item) })}>Dismiss from Inbox</button>
          <button type="button" className="inbox-skip btn soft" onClick={skip}>Skip for now</button>
        </> :
          <div className="inbox-nav">
            <button type="button" className="inbox-tool" aria-label="Back to Inbox" onClick={() => choose(index, false)}><ArrowLeft size={17} /></button>
            {rows.length > 1 && <>
              <button type="button" className="inbox-tool" aria-label="Previous item" onClick={() => choose(index - 1, true)}><ChevronLeft size={17} /></button>
              <span aria-live="polite">{index + 1} of {rows.length}</span>
              <button type="button" className="inbox-tool" aria-label="Next item" onClick={() => choose(index + 1, true)}><ChevronRight size={17} /></button>
            </>}
          </div>}
      </div>
    </article>;
  }
  function entries(items: InboxRow[], start: number) {
    return items.map((item, i) => {
      const { chat, task, project, run } = item;
      const expanded = item.key === reading;
      const active = item.group === "working";
      const plan = active ? run?.todos : undefined;
      const completed = plan?.filter(step => step.status === "done").length ?? 0;
      const context = active && state.settings.showUpdates !== false ? state.intents[run?.chatId ?? ""] || plan?.find(step => step.status === "in_progress")?.title || run?.summary : undefined;
      const meta = [nameOf(item), chat?.hostName || task?.hostName, context || statusOf(item),
        item.time > 0 && (item.time < day ? date : clock).format(item.time)].filter(Boolean).join(" · ");
      const trigger = <button type="button" className="inbox-item" data-index={start + i} aria-current={expanded || undefined}
        aria-expanded={expanded} aria-keyshortcuts="J K ArrowUp ArrowDown Enter" onClick={() => setReading(expanded ? "" : item.key)}>
        {!expanded && <Face row={item} size={navigation ? 52 : 40} />}
        <span className="inbox-item-text"><strong>{titleOf(item)}</strong><small title={meta}>{expanded ? project?.name || chat?.title || statusOf(item) : meta}</small></span>
        {active && !expanded && plan?.length ? <span className="brief-progress">
          <progress aria-label="Steps completed" value={completed} max={plan.length} data-segments={plan.length > 1 && plan.length <= 12}
            style={{ "--steps": plan.length } as React.CSSProperties} />{completed} of {plan.length} steps
        </span> : active && <Activity size={17} />}
        {expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
      </button>;
      const label = item.action && chat ? `${titleOf(item)} in ${chat.title}` : titleOf(item);
      return <div className="inbox-entry" key={item.key} data-expanded={expanded}>
        {active ? trigger : <Update clear={() => dismiss([item])} title={label}>{trigger}</Update>}
        {expanded && result(item)}
      </div>;
    });
  }
  const actions = <div className="inbox-tools">
    {back && <button type="button" className="inbox-tool blg-surface" aria-label="Back" onClick={back}><ArrowLeft size={17} /></button>}
    {search && <button type="button" className="inbox-tool blg-surface" aria-label="Search Inbox" onClick={search}><Search size={18} /></button>}
    <button type="button" className="inbox-tool blg-surface" aria-label="Show decisions only" title={onlyNeeds ? "Show all items" : "Show decisions only"}
      aria-pressed={onlyNeeds} onClick={() => setOnlyNeeds(!onlyNeeds)}><ListFilter size={18} /></button>
    <NewMenu key={`${!!newChat}:${!!newGroup}:${!!newBot}:${!!newTodo}`} newChat={newChat} newGroup={newGroup} newBot={newBot}
      newTodo={newTodo && (() => { setOnlyNeeds(false); newTodo(); })} />
  </div>;
  return <div className="inbox" data-briefing={!!navigation} ref={root} inert={sheetOpen} role="region" aria-label="Inbox">
    <div className="inbox-scroll">
      {renderHeader ? renderHeader(actions, summary) : <div className="inbox-mast"><div className="inbox-wrap">
        <div><time>{new Date(day).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</time><h1>Inbox</h1></div>{actions}
      </div></div>}
      <div className="inbox-wrap inbox-columns">
        <div className="inbox-primary">
          {!!needs.length && <section className="inbox-queue" aria-label="Needs you" ref={decisions}>
            {step ? <FrostSheet key={step.item.key} title={titleOf(step.item)} open={!sheetOpen && !select} close={done}>
              <div className="inbox-title"><h2>{reviewGroup(step.item) === "Tasks" ? "Tasks" : "Respond"}</h2>
                {step.total > 1 && <span className="inbox-position" aria-live="polite">{step.position} of {step.total}</span>}
              </div>
              <div className="inbox-entry" ref={reviewEntry} data-expanded="true">{result(step.item)}</div>
            </FrostSheet> : <>
              <div className="inbox-title inbox-needs-title"><h2>Needs you{navigation && <span className="brief-total">{needs.length}</span>}</h2>
                <span className="inbox-keys"><kbd>J</kbd><kbd>K</kbd> Move</span>
                <button type="button" className="inbox-link" aria-haspopup="dialog" onClick={() => setSelect({})}>Select</button>
                <button type="button" className="btn primary small" aria-haspopup="dialog" onClick={() => start(needs)}>Respond</button>
              </div>
              {navigation && needs.slice(0, 4).map(item => {
                const panel = item.chat?.pane?.panels.find(p => p.id === item.chat?.pane?.active && p.kind !== "screen" && p.kind !== "device");
                const line = [nameOf(item), item.project?.name || item.chat?.hostName, statusOf(item),
                  item.time > 0 && (item.time < day ? date : clock).format(item.time)].filter(Boolean).join(" · ");
                return <div className="brief-decision" key={item.key}>
                  <button type="button" className="inbox-item inbox-category" onClick={() => start([item])}>
                    <Face row={item} size={52} />
                    <span className="inbox-item-text"><strong>{titleOf(item)}</strong><small>{line}</small></span>
                    <span className="brief-act">{item.action ? "Review" : !item.request && item.task?.status === "review" ? "Review task" : "Respond"}<ChevronRight size={15} /></span>
                  </button>
                  {panel && item.chat && openStudio && <button type="button" className="brief-panel"
                    title={panel.title} onClick={() => openStudio(item.chat!.id, panel.id)}>Studio <ArrowUpRight size={14} /></button>}
                </div>;
              })}
              <div className="group inbox-decisions">{reviewGroups.map(group => {
                const items = needs.filter(item => reviewGroup(item) === group);
                const hint = group === "Approvals" ? "Review each request" : group === "Questions" ? "Waiting for an answer" : undefined;
                return <Category key={group} title={group} count={items.length} hint={hint} open={() => start(items, group)} />;
              })}</div>
            </>}
          </section>}
          {select && <DismissSheet needs={needs} single={select.single} open={!sheetOpen} close={() => setSelect(undefined)} dismiss={dismissDecisions} />}
          {!!restorable.length && <button type="button" className="inbox-link inbox-restore" onClick={() => restoreDecisions(restorable)}>Restore dismissed ({restorable.length})</button>}
          {!onlyNeeds && !!working.length && <section aria-label="In progress">
            <div className="inbox-title"><h2>In progress <span className="brief-total">{working.length}</span></h2>
              {openActivity && canOpenActivity(state) && <button type="button" className="inbox-link" onClick={openActivity}>View work <ChevronRight size={15} /></button>}
            </div>
            {entries(working, 0)}
          </section>}
          {availability !== "live" && <div role="status">{availability === "offline" ? "Reconnect to check pending requests." : availability === "partial" ? "Some computers haven’t synced. More requests may be waiting." : "Checking for requests…"}</div>}
          {onlyNeeds && !needs.length && <div>{availability === "live" && !restorable.length && <span role="status">Nothing needs you right now. </span>}<button type="button" className="inbox-link" onClick={() => setOnlyNeeds(false)}>Show all items</button></div>}
          {!onlyNeeds && !!eligible.length && <section className="inbox-queue" aria-label="Optional" ref={optional}>
            <div className="inbox-title"><h2>{detail && <button type="button" className="inbox-tool" aria-label="Back to Optional" onClick={() => showDetail()}><ChevronLeft size={18} /></button>}
              {detail ? optionalTitles[detail] : "Optional"}</h2>
              <button type="button" className="inbox-link" onClick={() => dismiss(eligible)}>Clear all {eligible.length}</button>
            </div>
            {detail ? <section aria-label={optionalTitles[detail]}>{entries(items, working.length)}</section> : <div className="group">
              <Category title={optionalTitles.optional} count={cards.length} open={() => showDetail("optional")} />
              <Category title={optionalTitles.finished} count={updates.length} open={() => showDetail("finished")} />
            </div>}
            <p className="inbox-note">Cleared items stay in their chats.</p>
          </section>}
          {!onlyNeeds && <InboxBots state={state} openMain={openMain} fail={fail} allBots={allBots} newBot={newBot} />}
        </div>
        {!onlyNeeds && <div className="inbox-extra">
          {todos}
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
    {undo && undoable.length > 0 && <div className="inbox-undo blg-surface" data-material="elevated" role="status">
      {undoable.length} {undoable.length === 1 ? "item" : "items"} {undo.decisions ? "dismissed" : "cleared"}
      <button type="button" className="inbox-link" onClick={restore}>Undo</button>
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
    <A2uiSurface chatId="" surface={statusSurface({ id: `workflow-${run.id}`, title: pending.label, caption: workflowLabel(run), summary: pending.message })} />
    <textarea aria-label="Decision note" placeholder="Optional note" value={note} onChange={e => setNote(e.target.value)} />
    <div className="inbox-actions">
      <button type="button" disabled={busy} className="btn soft" onClick={() => void decide("rejected")}>Reject</button>
      <button type="button" disabled={busy} className="btn primary" onClick={() => void decide("approved")}>Approve</button>
    </div>
  </div>;
}
