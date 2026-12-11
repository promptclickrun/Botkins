// Subagents and teammate workers ("child-work-v1") in the window: the rail over the message box
// (WorkerLedger, where the Workers notch was; ContextRail.tsx), the Agents panel in the side pane
// (nested rows on a rail, live status and elapsed time, a hover card, Stop), a worker's history read
// as a conversation with its Tools beside it, its rows under the parent chat in Threads, and
// Activity's Workers table. The panel's layout follows T3 Code's Agents panel
// (apps/web/src/components/chat/ThreadSubagentsPanel.tsx, MIT; see THIRD-PARTY-NOTICES.txt). The
// plain logic is shared with the phone (src/shared/childWork.ts, src/shared/contextRail.ts).
import { memo, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AtSign, Ban, Bot as BotIcon, Check, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, GitFork, ListTodo, Square, Users, Wrench, X } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { StepDetailBody, useNow } from "./ChatActivity";
import { ContextRail, type RailSegment } from "./ContextRail";
import { useAsk } from "./Pages";
import RequestPanel from "./RequestPanel";
import { observeVisibleAnimation } from "./visibleAnimation";
import { agentsRailSegment } from "./shared/contextRail";
import {
  CHILD_WORK_CAP,
  chatWorkersLine,
  childWorkGroups,
  elapsedWords,
  endedWords,
  isWorking,
  kindWords,
  latestWords,
  modelWords,
  plainLine,
  previewWords,
  reasoningWords,
  statusTone,
  statusWords,
  stepDurationWords,
  waitingReasonWords,
  workerHistory,
  workerSpecWords,
  workerStatusWords,
  workerTree,
  workersLedgerStats,
  workingCount,
  type ChildWorkFilter,
  type ChildWorkRow,
  type ChildWorkStepView,
  type WorkerHistoryItem,
  type WorkerTreeNode,
} from "./shared/childWork";
import type { Bot, ChildWorkDetail, State, Step } from "./types";
import "./childwork.css";

/** Whether this window shows workers: the computer in use has "child-work-v1" and sent the list. */
export function showsWorkers(state: Pick<State, "remote" | "childWork">) {
  const using = state.remote?.using;
  return Array.isArray(state.childWork) && (!using || using.capabilities.includes(CHILD_WORK_CAP));
}

const plainError = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "");

/** A worker's face: its own bot's Bloub for a teammate, a small "S" mark for a subagent. */
export function WorkerMark({ row, bots, size = 20 }: { row: ChildWorkRow; bots: Bot[]; size?: number }) {
  const bot = row.workerBotId ? bots.find((b) => b.id === row.workerBotId) : undefined;
  if (bot) return <BotAvatar bot={bot} size={size} />;
  return (
    <span className="cw-glyph" style={{ width: size, height: size }} aria-hidden="true">
      {row.kind === "teammate" ? "T" : "S"}
    </span>
  );
}

function StatusBadge({ row }: { row: ChildWorkRow }) {
  return <span className={"badge cw-badge tone-" + statusTone[row.status] + " " + row.status}>{statusWords[row.status]}</span>;
}

/** A still dot in the status color: nothing here moves. */
const Dot = ({ row }: { row: ChildWorkRow }) => <i className={"cw-dot " + row.status} aria-hidden="true" />;

/** Stop one worker, after a yes. Answers whether it was asked to stop. */
function useStopWorker() {
  const { ask, node } = useAsk();
  const [error, setError] = useState<string>();
  const [stopping, setStopping] = useState<string>();
  const stop = async (row: ChildWorkRow, parentName: string) => {
    const yes = await ask({
      title: "Stop " + row.label + "?",
      body: "It stops where it is, and " + parentName + " gets what it found so far.",
      confirm: "Stop worker",
      danger: true,
    });
    if (yes === null) return;
    setError(undefined);
    setStopping(row.id);
    try {
      await window.botkins.stopHelper(row.chatId, row.id);
    } catch (e) {
      setError("Couldn't stop it. " + plainError(e));
    } finally {
      setStopping(undefined);
    }
  };
  return { stop, node, error, stopping };
}

/* ------------------------------------------------------------------ Threads */

/**
 * The workers under one chat in Threads. Working ones show as rows; finished ones fold into one
 * "N finished" line that opens them.
 */
export const ThreadWorkers = memo(function ThreadWorkers({ rows, bots, selected, open }: { rows: ChildWorkRow[]; bots: Bot[]; selected?: string; open: (row: ChildWorkRow) => void }) {
  const working = rows.filter(isWorking);
  const finished = rows.filter((row) => !isWorking(row));
  const [unfolded, setUnfolded] = useState(() => finished.some((row) => row.id === selected));
  const shown = unfolded ? rows : working;
  return (
    <ul className="cw-thread-kids" aria-label={chatWorkersLine(rows)}>
      {shown.map((row) => {
        const reason = waitingReasonWords(row);
        return (
          <li key={row.id}>
            <button
              type="button"
              className={"cw-kid" + (row.id === selected ? " selected" : "")}
              aria-current={row.id === selected ? "true" : undefined}
              aria-label={[row.label, statusWords[row.status], reason].filter(Boolean).join(", ")}
              title={reason ? row.label + " · " + reason : undefined}
              onClick={() => open(row)}
            >
              <Dot row={row} />
              <WorkerMark row={row} bots={bots} size={18} />
              <span className="cw-kid-text">
                <span className="cw-kid-name">{row.label}</span>
                {reason && <span className="cw-kid-reason">{reason}</span>}
              </span>
              {row.status === "waiting" ? <span className="badge cw-badge tone-warning">{statusWords.waiting}</span> : <span className="cw-kid-time">{elapsedWords(row)}</span>}
            </button>
          </li>
        );
      })}
      {finished.length > 0 && (
        <li>
          <button type="button" className="cw-kid cw-more" aria-expanded={unfolded} onClick={() => setUnfolded((v) => !v)}>
            {unfolded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            {unfolded ? "Hide finished" : finished.length + " finished"}
          </button>
        </li>
      )}
    </ul>
  );
});

/* ------------------------------------------------------------------ the rail over the message box */

/** The id `open` is given to show the Agents list itself rather than one worker's history. */
export const AGENTS_LIST = "";

/**
 * The rail over the message box, where the Workers notch was (the same name and props, so the
 * chat mounts it as before): the Agents segment ("1/2": running of this turn's workers; amber when
 * one needs you), the side pane's segment, and any segment another feature registered
 * (ContextRail.tsx). A tap on Agents opens the Agents panel in the side pane.
 */
export function WorkerLedger({
  chatId,
  rows,
  activeRunId,
  selectedId,
  open,
}: {
  /** The chat the rail sits in: a chat with no agents still has a rail (its side pane, pull requests, files). */
  chatId?: string;
  rows: ChildWorkRow[];
  bots: Bot[];
  activeRunId?: string;
  selectedId?: string;
  open: (row: ChildWorkRow) => void;
}) {
  const words = agentsRailSegment(rows, activeRunId);
  const first = rows[0];
  const agents: RailSegment | null =
    words && first ? { ...words, Icon: Users, selected: selectedId !== undefined, onPress: () => open({ ...first, id: AGENTS_LIST }) } : null;
  return <ContextRail chatId={chatId ?? first?.chatId} own={[agents]} />;
}

/* ------------------------------------------------------------------ the Agents panel */

const KIND_ICONS = { subagent: BotIcon, teammate: Users, helper: Wrench, agent: AtSign, task: ListTodo } as const;

/** A row's 24px round mark: the worker bot's own Bloub (bare, as Bloubs are shown), or its kind's icon in a circle. */
function AgentMark({ row, bots }: { row: ChildWorkRow; bots: Bot[] }) {
  const bot = row.workerBotId ? bots.find((b) => b.id === row.workerBotId) : undefined;
  if (bot) return <span className="cw-agent-mark bare"><BotAvatar bot={bot} size={24} /></span>;
  const Icon = KIND_ICONS[row.kind] ?? BotIcon;
  return (
    <span className="cw-agent-mark" aria-hidden="true">
      <Icon size={13} strokeWidth={2} />
    </span>
  );
}

/**
 * How long a worker has run. While it runs, the text ticks once a second, but only while the row is
 * on screen and the window is visible (visibleAnimation.ts); the tick writes the text node in place,
 * so nothing else renders.
 */
function Elapsed({ row }: { row: ChildWorkRow }) {
  const ref = useRef<HTMLSpanElement>(null);
  const live = isWorking(row);
  useEffect(() => {
    const element = ref.current;
    if (!element || !live) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const write = () => {
      const node = element.firstChild;
      if (node && node.nodeType === Node.TEXT_NODE) node.nodeValue = elapsedWords(row, Date.now());
    };
    const halt = () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    };
    const release = observeVisibleAnimation(element, (_state, visible) => {
      if (visible && !timer) {
        write();
        timer = setInterval(write, 1000);
      } else if (!visible) halt();
    });
    return () => {
      halt();
      release?.();
    };
  }, [live, row.started, row.finished]);
  return <span ref={ref} className="cw-agent-elapsed">{elapsedWords(row)}</span>;
}

type CardPlace = { top: number; left: number; width: number };
const CARD_WIDTH = 280;
const CARD_DELAY = 350;

/** Where the hover card goes: to the left of the row when there is room (the pane is on the right), else under it. */
function placeCard(rect: DOMRect): CardPlace {
  const gap = 8;
  const width = Math.min(CARD_WIDTH, window.innerWidth - 2 * gap);
  if (rect.left - gap >= width + gap) return { top: Math.max(gap, Math.min(rect.top, window.innerHeight - 220)), left: rect.left - width - gap, width };
  return { top: Math.min(rect.bottom + 4, window.innerHeight - 220), left: Math.max(gap, Math.min(rect.left, window.innerWidth - width - gap)), width };
}

/** The hover and focus card: what kind of worker it is, its model, effort, where it runs, and the start of its task and of its answer. */
function AgentCard({ id, row, place, task, parentName }: { id: string; row: ChildWorkRow; place: CardPlace; task?: string; parentName: string }) {
  const effort = reasoningWords(row.reasoningEffort);
  const facts: [string, string][] = [
    ["Kind", kindWords(row) + " of " + parentName],
    ["Model", modelWords(row)],
    ...(effort ? [["Effort", effort] as [string, string]] : []),
    ["Runs on", row.host ?? "This computer"],
    ["Status", statusWords[row.status] + " · " + elapsedWords(row)],
  ];
  const answer = row.status === "failed" || row.status === "stopped" ? row.detail : row.resultPreview;
  return createPortal(
    <div id={id} role="tooltip" className="cw-agent-card" style={{ top: place.top, left: place.left, width: place.width }}>
      <strong className="cw-agent-card-title">{row.label}</strong>
      <dl>
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {task && (
        <p className="cw-agent-card-text">
          <span>Task</span>
          {plainLine(task, 220)}
        </p>
      )}
      {answer ? (
        <p className="cw-agent-card-text">
          <span>{row.status === "done" ? "Answer" : "Ended"}</span>
          {plainLine(answer, 220)}
        </p>
      ) : isWorking(row) ? (
        <p className="cw-agent-card-text">
          <span>Now</span>
          {previewWords(row)}
        </p>
      ) : null}
    </div>,
    document.body,
  );
}

/** The start of each worker's task, read once per worker the card is opened on (childWorkDetail). */
const taskCache = new Map<string, string>();

function AgentRow({ node, bots, parentName, open, stop, stopping }: { node: WorkerTreeNode; bots: Bot[]; parentName: string; open: (row: ChildWorkRow) => void; stop?: () => void; stopping: boolean }) {
  const { row } = node;
  const cardId = useId();
  const [card, setCard] = useState<CardPlace>();
  const [task, setTask] = useState(() => taskCache.get(row.chatId + "/" + row.id));
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  const words = workerStatusWords(row);
  const ended = endedWords(row);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = (delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const rect = trigger.current?.getBoundingClientRect();
      if (rect) setCard(placeCard(rect));
      const key = row.chatId + "/" + row.id;
      if (!taskCache.has(key) && typeof window.botkins.childWorkDetail === "function") {
        window.botkins.childWorkDetail(row.chatId, row.id).then(
          (detail) => {
            const text = detail?.prompt ?? detail?.messages?.find((m) => m.role === "user")?.text;
            if (!text) return;
            taskCache.set(key, text);
            setTask(text);
          },
          () => {},
        );
      }
    }, delay);
  };
  const hide = () => {
    clearTimeout(timer.current);
    setCard(undefined);
  };
  const style = { "--indent": node.indent } as CSSProperties;
  return (
    <li className={"cw-agent " + row.status + (node.depth ? " nested" : "") + (stop ? " stoppable" : "")} style={style} onMouseLeave={hide}>
      {node.through.map((level) => (
        <i key={level} className="cw-agent-through" style={{ "--level": level } as CSSProperties} aria-hidden="true" />
      ))}
      {node.depth > 0 && <i className={"cw-agent-elbow" + (node.last ? " last" : "")} aria-hidden="true" />}
      <button
        ref={trigger}
        type="button"
        className="cw-agent-open"
        aria-describedby={card ? cardId : undefined}
        aria-label={row.label + ", " + words.status + ", " + words.elapsed + ". " + previewWords(row)}
        onClick={() => {
          hide();
          open(row);
        }}
        onMouseEnter={() => show(CARD_DELAY)}
        onFocus={() => show(0)}
        onBlur={hide}
        onKeyDown={(event) => {
          if (event.key === "Escape" && card) {
            event.stopPropagation();
            hide();
          }
        }}
      >
        <AgentMark row={row} bots={bots} />
        <span className="cw-agent-main">
          <span className="cw-agent-l1">
            <span className="cw-agent-title">{row.label}</span>
            {node.children > 0 && (
              <span className="cw-agent-kids" title={node.children === 1 ? "Started 1 worker" : "Started " + node.children + " workers"}>
                <GitFork size={11} aria-hidden="true" />
                {node.children}
              </span>
            )}
            <span className={"cw-agent-status tone-" + words.tone}>
              {words.status}
              <span aria-hidden="true"> · </span>
              <Elapsed row={row} />
            </span>
          </span>
          <span className="cw-agent-l2">
            <span className="cw-agent-model">{workerSpecWords(row)}</span>
            <span className={"cw-agent-preview" + (row.status === "failed" ? " bad" : "")}>
              <span aria-hidden="true">· </span>
              {previewWords(row)}
            </span>
            {ended && <span className="cw-agent-ended">{ended}</span>}
          </span>
        </span>
      </button>
      {stop && (
        <button type="button" className="cw-agent-stop" aria-label={"Stop " + row.label} title={"Stop " + row.label} disabled={stopping} onClick={stop}>
          <Square size={12} aria-hidden="true" />
          {stopping ? "Stopping…" : "Stop"}
        </button>
      )}
      {card && <AgentCard id={cardId} row={row} place={card} task={task} parentName={parentName} />}
    </li>
  );
}

/**
 * The Agents panel: a chat's workers as a tree, each row with its mark, name, child count, status
 * and elapsed time, and a second line with its model, effort and progress. Nested rows hang from a
 * rail with an elbow. Stop shows on hover and focus for a worker that can be stopped, and asks
 * first. Opening a row shows that worker's history here, with a way back to the list.
 */
function AgentsList({ state, rows, open }: { state: State; rows: ChildWorkRow[]; open: (row: ChildWorkRow) => void }) {
  const tree = useMemo(() => workerTree(rows), [rows]);
  const { stop, node, error, stopping } = useStopWorker();
  const chat = rows[0] ? state.chats.find((c) => c.id === rows[0].chatId) : undefined;
  const parentName = state.bots.find((b) => b.id === (rows[0]?.botId ?? chat?.botId))?.name ?? "The bot";
  const stats = workersLedgerStats(rows);
  return (
    <section className="cw-agents" aria-label="Agents">
      <div className="cw-agents-head">
        <span className="cw-agents-title">Agents</span>
        {stats && <span className="cw-agents-stats">{stats}</span>}
      </div>
      {error && <p role="alert" className="cw-error">{error}</p>}
      {tree.length === 0 ? (
        <div className="cw-agents-empty">
          <BotIcon size={22} strokeWidth={1.75} aria-hidden="true" />
          <p>No agents in this chat yet</p>
          <span>When the bot hands work to a subagent or a teammate, it shows here.</span>
        </div>
      ) : (
        <ul className="cw-agents-list">
          {tree.map((entry) => (
            <AgentRow
              key={entry.row.id}
              node={entry}
              bots={state.bots}
              parentName={parentName}
              open={open}
              stop={entry.row.stoppable && isWorking(entry.row) ? () => void stop(entry.row, parentName) : undefined}
              stopping={stopping === entry.row.id}
            />
          ))}
        </ul>
      )}
      {node}
    </section>
  );
}

/* ------------------------------------------------------------------ worker detail (inspector + full thread) */

type DetailTab = "history" | "tools";

function useWorkerDetail(row: ChildWorkRow) {
  const [detail, setDetail] = useState<ChildWorkDetail | null>();
  const [failed, setFailed] = useState<string>();
  const [retrySeq, setRetrySeq] = useState(0);
  const working = isWorking(row);
  // Reset cached detail when switching to a different worker so stale data never lingers.
  useEffect(() => {
    setDetail(undefined);
    setFailed(undefined);
  }, [row.chatId, row.id]);
  useEffect(() => {
    let live = true;
    const read = window.botkins.childWorkDetail;
    if (typeof read !== "function") {
      setFailed("Update Botkins to see what this worker did.");
      return;
    }
    const fetchDetail = () => {
      read(row.chatId, row.id).then(
        (d) => {
          if (!live) return;
          setFailed(undefined);
          setDetail(d);
        },
        (e) => {
          if (!live) return;
          setFailed(plainError(e));
        },
      );
    };
    fetchDetail();
    // While the worker runs, reasoning, intent, or tool progress can update without changing step count.
    const timer = working ? setInterval(fetchDetail, 2000) : undefined;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [row.chatId, row.id, row.steps, row.status, row.latest?.id, row.latest?.status, row.intent, row.finished, working, retrySeq]);
  const retry = () => {
    setFailed(undefined);
    setRetrySeq((n) => n + 1);
  };
  return { detail, failed, retry };
}

function StepIconGlyph({ status }: { status?: string }) {
  if (status === "Done") return <Check size={13} className="ok" aria-hidden="true" />;
  if (status === "Running") return <i className="cw-dot running" aria-hidden="true" />;
  if (status === "Stopped") return <Ban size={13} aria-hidden="true" />;
  return <X size={13} className="bad" aria-hidden="true" />;
}

function toStep(step: ChildWorkStepView): Step {
  return {
    id: step.id,
    name: step.name ?? step.label,
    ...(step.source && { source: step.source }),
    label: step.label,
    status: (step.status as Step["status"]) ?? "Done",
    started: step.started ?? 0,
    ...(step.finished && { finished: step.finished }),
    ...(step.more && { more: true }),
  };
}

function WorkerStepCard({
  step,
  chatId,
  runId,
  showToolBadge,
}: {
  step: ChildWorkStepView;
  chatId: string;
  runId: string;
  showToolBadge?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const canExpand = !!step.more;
  const dur = stepDurationWords(step);
  const clock = step.started ? new Date(step.started).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const timeText = showToolBadge ? dur || clock : clock || dur;
  return (
    <li className={"cw-step-card" + (expanded ? " open" : "")}>
      {canExpand ? (
        <button type="button" className="cw-step-head" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          <StepIconGlyph status={step.status} />
          <span className="cw-step-body">
            {showToolBadge ? (
              <>
                <span className="cw-model-chip">{step.name ?? step.label}</span>
                {step.label !== step.name && <span className="cw-step-sub">{step.label}</span>}
              </>
            ) : (
              <>
                <span className="cw-step-title">{step.label}</span>
                {step.name && step.name !== step.label && <span className="cw-step-sub">{step.name}</span>}
              </>
            )}
          </span>
          {timeText && <time className="cw-step-time">{timeText}</time>}
          {expanded ? <ChevronDown size={13} className="cw-step-chev" aria-hidden="true" /> : <ChevronRight size={13} className="cw-step-chev" aria-hidden="true" />}
        </button>
      ) : (
        <div className="cw-step-head static">
          <StepIconGlyph status={step.status} />
          <span className="cw-step-body">
            {showToolBadge ? (
              <>
                <span className="cw-model-chip">{step.name ?? step.label}</span>
                {step.label !== step.name && <span className="cw-step-sub">{step.label}</span>}
              </>
            ) : (
              <>
                <span className="cw-step-title">{step.label}</span>
                {step.name && step.name !== step.label && <span className="cw-step-sub">{step.name}</span>}
              </>
            )}
          </span>
          {timeText && <time className="cw-step-time">{timeText}</time>}
        </div>
      )}
      {expanded && canExpand && (
        <div className="cw-step-detail">
          <StepDetailBody step={toStep(step)} chatId={chatId} runId={runId} />
        </div>
      )}
    </li>
  );
}

/** One entry of the history, drawn with the steps' and messages' own pieces. */
function HistoryEntry({ item, row, parentName }: { item: WorkerHistoryItem; row: ChildWorkRow; parentName: string }) {
  switch (item.kind) {
    case "task":
      return (
        <li className="cw-ev task">
          <span className="cw-ev-label">{parentName} asked</span>
          <p>{item.text}</p>
        </li>
      );
    case "step":
      return <WorkerStepCard step={item.step} chatId={row.chatId} runId={row.runId} />;
    case "thought":
      return (
        <li className="cw-ev thought">
          <span className="cw-ev-label">Thinking</span>
          <p>{item.text}</p>
        </li>
      );
    case "message":
      return (
        <li className={"cw-ev " + (item.role === "assistant" ? "said" : "task")}>
          <span className="cw-ev-label">{item.role === "assistant" ? row.label : parentName + " → " + row.label}</span>
          <p>{item.text}</p>
        </li>
      );
    case "reply":
      return (
        <li className="cw-ev result">
          <span className="cw-ev-label">{row.label} answered</span>
          <p>{item.text}</p>
        </li>
      );
    case "ended":
      return (
        <li className={"cw-ev ended " + item.status}>
          <CircleAlert size={13} aria-hidden="true" />
          <span className="cw-ev-text">{item.text}</span>
        </li>
      );
  }
}

/**
 * Shared body of a worker's detail view: its specs, then History (its task, steps, thinking and
 * messages in time order, then its answer or how it ended, as a conversation) and Tools, with Stop.
 */
function WorkerDetailBody({
  state,
  row,
  compact,
  back,
  backLabel,
}: {
  state: State;
  row: ChildWorkRow;
  compact?: boolean;
  back?: () => void;
  backLabel?: string;
}) {
  const { detail, failed, retry } = useWorkerDetail(row);
  const [tab, setTab] = useState<DetailTab>("history");
  const now = useNow(isWorking(row));
  const { stop, node, error, stopping } = useStopWorker();
  const parent = state.chats.find((c) => c.id === row.chatId);
  const parentBot = state.bots.find((b) => b.id === (row.botId ?? parent?.botId));
  const requests = state.requests.filter((r) => row.requests?.includes(r.id));
  const parentName = parentBot?.name ?? "The bot";
  const effort = reasoningWords(row.reasoningEffort);
  const steps = detail?.log ?? [];
  const toolSteps = steps.filter((s) => !!s.name || !!s.more);
  // The newest row's status and words win over a detail read a moment ago.
  const history = useMemo(() => (detail ? workerHistory({ ...detail, status: row.status, ...(row.detail && { detail: row.detail }) }) : []), [detail, row.status, row.detail]);
  const working = isWorking(row);

  return (
    <section className={"cw-thread" + (compact ? " compact" : "")} aria-label={row.label}>
      {compact && back && (
        <button type="button" className="cw-crumb cw-back" onClick={back}>
          <ChevronLeft size={14} aria-hidden="true" />
          {backLabel || "All agents"}
        </button>
      )}
      <div className="cw-thread-head" role="group" aria-label="Worker">
        <WorkerMark row={row} bots={state.bots} size={compact ? 28 : 36} />
        <div className="cw-thread-title">
          {back && !compact && (
            <button type="button" className="cw-crumb" onClick={back}>
              <ChevronLeft size={14} aria-hidden="true" />
              {backLabel || parent?.title || "Parent chat"}
            </button>
          )}
          <h2>{row.label}</h2>
          <div className="cw-specs">
            <StatusBadge row={row} />
            <span className="cw-spec-elapsed">{elapsedWords(row, now)}</span>
            <span className="cw-model-chip">{modelWords(row)}</span>
            {effort && <span className="cw-effort-tag">Reasoning: {effort}</span>}
          </div>
        </div>
        {!compact && row.stoppable && working && (
          <button type="button" className="secondary danger" disabled={stopping === row.id} onClick={() => void stop(row, parentName)}>
            <Square size={13} aria-hidden="true" />
            {stopping === row.id ? "Stopping…" : "Stop"}
          </button>
        )}
      </div>

      <div className="cw-detail-tabs" role="tablist" aria-label="Worker detail sections">
        <button type="button" role="tab" className="cw-detail-tab" aria-selected={tab === "history"} onClick={() => setTab("history")}>
          History
        </button>
        <button type="button" role="tab" className="cw-detail-tab" aria-selected={tab === "tools"} onClick={() => setTab("tools")}>
          Tools ({detail ? toolSteps.length : row.steps})
        </button>
      </div>

      {error && <p role="alert" className="cw-error cw-detail-err">{error}</p>}
      {failed && (
        <div role="alert" className="cw-detail-err cw-retry-bar">
          <span className="cw-error">{failed}</span>
          <button type="button" className="secondary" onClick={retry}>Retry</button>
        </div>
      )}

      <div className="cw-detail-scroll">
        {tab === "history" && (
          <ol className="cw-log cw-history">
            {history.map((item) => (
              <HistoryEntry key={item.key} item={item} row={row} parentName={parentName} />
            ))}
            {requests.map((req) => (
              <li key={req.id} className="cw-ev request">
                <RequestPanel req={req} count={1} bot={row.label} />
              </li>
            ))}
            {detail && working && !requests.length && (
              <li className="cw-ev live" aria-live="polite">
                <i className={"cw-dot " + row.status} aria-hidden="true" />
                <span className="cw-ev-text">{previewWords(row)}</span>
              </li>
            )}
            {detail && !history.length && !working && <li className="cw-ev muted">Nothing was recorded for this worker.</li>}
            {detail === undefined && !failed && <li className="cw-ev muted">Loading…</li>}
            {detail === null && <li className="cw-ev muted">This worker's record is gone.</li>}
          </ol>
        )}

        {tab === "tools" && (
          <ol className="cw-log">
            {toolSteps.map((step) => (
              <WorkerStepCard key={step.id} step={step} chatId={row.chatId} runId={row.runId} showToolBadge />
            ))}
            {detail && !toolSteps.length && (
              <li className="cw-ev muted">{working ? "No tool calls yet." : "No tool calls recorded."}</li>
            )}
            {detail === undefined && !failed && <li className="cw-ev muted">Loading…</li>}
            {detail === null && <li className="cw-ev muted">This worker's record is gone.</li>}
          </ol>
        )}
      </div>

      <footer className="cw-thread-foot">
        <span>{kindWords(row)} of {parentName} · read-only</span>
        {compact && row.stoppable && working ? (
          <button type="button" className="secondary danger" disabled={stopping === row.id} onClick={() => void stop(row, parentName)}>
            <Square size={13} aria-hidden="true" />
            {stopping === row.id ? "Stopping…" : "Stop worker"}
          </button>
        ) : !compact && back ? (
          <button type="button" className="secondary" onClick={back}>
            Open parent chat
          </button>
        ) : (
          <StatusBadge row={row} />
        )}
      </footer>
      {node}
    </section>
  );
}

/**
 * The side pane's Agents tab: the list of the chat's workers, or one worker's history with a way
 * back to the list. `selectedId` is the worker shown (AGENTS_LIST or none: the list); `select`
 * changes it. Rows are the chat's workers (workersOf).
 */
export function WorkerInspectorPanel({ state, rows, selectedId, select }: { state: State; rows: ChildWorkRow[]; selectedId?: string; select: (id: string | undefined) => void }) {
  const row = selectedId ? rows.find((r) => r.id === selectedId) : undefined;
  if (row) return <WorkerDetailBody key={row.id} state={state} row={row} compact back={() => select(AGENTS_LIST)} backLabel="All agents" />;
  return <AgentsList state={state} rows={rows} open={(picked) => select(picked.id)} />;
}

/**
 * A worker as a read-only thread (reached from Threads or Activity): breadcrumb back to the parent
 * chat, its History and Tools, and Stop in the header.
 */
export function WorkerThread({ state, row, back }: { state: State; row: ChildWorkRow; back: () => void }) {
  return <WorkerDetailBody key={row.id} state={state} row={row} back={back} />;
}

/* ------------------------------------------------------------------ Activity */

/** Activity's Workers view: one table, grouped by the bot of each parent chat. */
export function WorkersTable({ state, open }: { state: State; open: (row: ChildWorkRow) => void }) {
  const [filter, setFilter] = useState<ChildWorkFilter>("working");
  const now = useNow(workingCount(state.childWork) > 0);
  const { stop, node, error, stopping } = useStopWorker();
  const groups = childWorkGroups(state.childWork, filter);
  const chatTitle = (id: string) => state.chats.find((c) => c.id === id)?.title || "Chat";
  const recent = state.childWork?.length ?? 0;
  return (
    <section className="page-section cw-table-wrap" aria-label="Workers">
      <div className="chip-row" role="group" aria-label="Which workers">
        <button type="button" className="chip" aria-pressed={filter === "working"} onClick={() => setFilter("working")}>
          Running<span className="count">{workingCount(state.childWork)}</span>
        </button>
        <button type="button" className="chip" aria-pressed={filter === "recent"} onClick={() => setFilter("recent")}>
          Last day<span className="count">{recent}</span>
        </button>
      </div>
      {error && <p role="alert" className="cw-error">{error}</p>}
      {groups.length === 0 ? (
        <p className="cw-empty">{filter === "working" ? "No subagent or teammate is working now." : "No subagent or teammate worked in the last day."}</p>
      ) : (
        <table className="cw-table">
          <colgroup>
            <col className="who" />
            <col className="model" />
            <col className="status" />
            <col />
            <col className="acts" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">Worker</th>
              <th scope="col">Model</th>
              <th scope="col">Status</th>
              <th scope="col">Latest step</th>
              <th scope="col"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          {groups.map((group) => {
            const bot = state.bots.find((b) => b.id === group.botId);
            return (
              <tbody key={group.botId || "none"}>
                <tr className="cw-botline">
                  <th scope="rowgroup" colSpan={5}>
                    <span className="cw-botname">
                      {bot && <BotAvatar bot={bot} size={20} />}
                      {bot?.name ?? "A bot that is gone"}
                      <span className="cw-bot-count">{group.working ? group.working + " working" : group.rows.length + " finished"}</span>
                    </span>
                  </th>
                </tr>
                {group.rows.map((row) => (
                  <WorkerTableRow key={row.id} row={row} bots={state.bots} now={now} chat={chatTitle(row.chatId)} open={open} stop={row.stoppable && isWorking(row) ? () => void stop(row, bot?.name ?? "The bot") : undefined} stopping={stopping === row.id} />
                ))}
              </tbody>
            );
          })}
        </table>
      )}
      {node}
    </section>
  );
}

function WorkerTableRow({ row, bots, now, chat, open, stop, stopping }: { row: ChildWorkRow; bots: Bot[]; now: number; chat: string; open: (row: ChildWorkRow) => void; stop?: () => void; stopping: boolean }) {
  return (
    <tr className={"cw-row " + row.status}>
      <td>
        <span className="cw-who">
          <WorkerMark row={row} bots={bots} size={20} />
          <span>
            <span className="cw-name">{row.label}</span>
            <span className="cw-sub">{chat}</span>
          </span>
        </span>
      </td>
      <td className={row.model ? "cw-model" : "cw-model none"} title={workerSpecWords(row)}>{workerSpecWords(row)}</td>
      <td>
        <StatusBadge row={row} />
        <span className="cw-time">{elapsedWords(row, now)}</span>
      </td>
      <td className="cw-latest" title={latestWords(row)}>{latestWords(row)}</td>
      <td className="cw-acts">
        <button type="button" className="secondary" onClick={() => open(row)}>
          Open
        </button>
        {stop && (
          <button type="button" className="secondary danger" disabled={stopping} onClick={stop}>
            {stopping ? "Stopping…" : "Stop"}
          </button>
        )}
      </td>
    </tr>
  );
}

/** The table's place on Activity: a Runs / Workers switch above the page's own list. */
export function ActivityViews({ value, set, workers }: { value: "runs" | "workers"; set: (v: "runs" | "workers") => void; workers: number }): ReactNode {
  return (
    <div className="segmented cw-views" role="tablist" aria-label="Activity">
      <button type="button" role="tab" aria-selected={value === "runs"} onClick={() => set("runs")}>
        Requests
      </button>
      <button type="button" role="tab" aria-selected={value === "workers"} onClick={() => set("workers")}>
        Workers{workers ? " · " + workers : ""}
      </button>
    </div>
  );
}
