// Subagents and teammate workers ("child-work-v1") in the window: the top WorkerLedger dock above
// a chat, a worker's tabbed inspector/thread (Steps, Tools, Chat activity), its rows under the
// parent chat in Threads, and Activity's Workers table. The plain logic is shared with the phone
// (src/shared/childWork.ts).
import { memo, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Ban, Check, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, Square, X } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { PipIcon } from "./PipIcon";
import { StepDetailBody, useNow } from "./ChatActivity";
import { useAsk } from "./Pages";
import RequestPanel from "./RequestPanel";
import {
  CHILD_WORK_CAP,
  chatWorkersLine,
  childWorkGroups,
  elapsedWords,
  isWorking,
  kindWords,
  latestWords,
  modelWords,
  reasoningWords,
  statusTone,
  statusWords,
  stepDurationWords,
  workerSpecWords,
  workersLedgerStats,
  workersNotch,
  workingCount,
  type ChildWorkFilter,
  type ChildWorkRow,
  type ChildWorkStepView,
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
      {shown.map((row) => (
        <li key={row.id}>
          <button type="button" className={"cw-kid" + (row.id === selected ? " selected" : "")} aria-current={row.id === selected ? "true" : undefined} onClick={() => open(row)}>
            <Dot row={row} />
            <WorkerMark row={row} bots={bots} size={18} />
            <span className="cw-kid-name">{row.label}</span>
            {row.status === "waiting" ? <span className="badge cw-badge tone-warning">Needs you</span> : <span className="cw-kid-time">{elapsedWords(row)}</span>}
          </button>
        </li>
      ))}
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

/* ------------------------------------------------------------------ the top worker ledger */

/** The notch's widths: idle ("Workers"), and with a count, the same for running and waiting. */
export const WORKER_NOTCH_WIDTH = { idle: 124, count: 142 } as const;

/** The flared tab outline for a notch `w` wide and 34 tall: a flat top, round shoulders, flared feet. */
export const workerNotchPath = (w: number) =>
  `M0 33 C10 33 15 29 15 22 L15 18 A16 16 0 0 1 31 2 L${w - 31} 2 A16 16 0 0 1 ${w - 15} 18 L${w - 15} 22 C${w - 15} 29 ${w - 10} 33 ${w} 33 L${w} 34 H0 Z`;

/**
 * A compact notch on the composer's top-left edge opens the worker list without shrinking the
 * transcript: Pip, "Workers" and a count (info blue while running, amber when one needs you).
 * With only finished workers it rests idle without a count; with none it is not shown.
 * The list includes active and recent finished workers with model, effort and activity.
 */
export function WorkerLedger({
  rows,
  bots,
  activeRunId,
  selectedId,
  open,
}: {
  rows: ChildWorkRow[];
  bots: Bot[];
  activeRunId?: string;
  selectedId?: string;
  open: (row: ChildWorkRow) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const working = rows.some(isWorking);
  const notch = workersNotch(rows, activeRunId);
  const now = useNow(working && expanded);
  useEffect(() => {
    if (notch.state === "hidden") setExpanded(false);
  }, [notch.state]);
  useEffect(() => {
    if (!expanded) return;
    const pointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setExpanded(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setExpanded(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", pointer);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", pointer);
      document.removeEventListener("keydown", key);
    };
  }, [expanded]);
  if (notch.state === "hidden") return null;
  const stats = workersLedgerStats(rows);
  const width = notch.count ? WORKER_NOTCH_WIDTH.count : WORKER_NOTCH_WIDTH.idle;
  return (
    <div className="cw-dock" ref={root}>
      <button ref={trigger} type="button" className={"cw-dock-trigger " + notch.state} data-state={notch.state} style={{ width }} aria-label={notch.label} aria-expanded={expanded} aria-controls={expanded ? listId : undefined} title={stats || "Workers"} onClick={() => setExpanded((v) => !v)}>
        <svg className="cw-dock-shape" viewBox={`0 0 ${width} 34`} preserveAspectRatio="none" aria-hidden="true"><path d={workerNotchPath(width)} /></svg>
        <PipIcon className="cw-dock-icon" size={17} />
        <span className="cw-dock-label">Workers</span>
        {notch.count > 0 && <span className="cw-dock-count" aria-hidden="true">{notch.count}</span>}
      </button>
      {expanded && (
        <section className="cw-ledger" id={listId} aria-label="Workers for this chat">
          <div className="cw-ledger-top">
            <span className="cw-ledger-title">Workers</span>
            <span className="cw-ledger-stats">{stats}</span>
          </div>
          <div className="cw-ledger-list">
          {rows.map((row) => {
            const spec = workerSpecWords(row);
            const selected = row.id === selectedId;
            return (
              <button
                type="button"
                key={row.id}
                className={"cw-ledger-row " + row.status + (selected ? " selected" : "")}
                aria-current={selected ? "true" : undefined}
                onClick={() => { setExpanded(false); open(row); }}
                title={`${row.label} · ${spec} · ${statusWords[row.status]} · ${latestWords(row)}`}
              >
                <Dot row={row} />
                <WorkerMark row={row} bots={bots} size={20} />
                <span className="cw-ledger-main">
                  <span className="cw-ledger-l1">
                    <span className="cw-ledger-name">{row.label}</span>
                    <span className="cw-ledger-model">{spec}</span>
                  </span>
                  <span className="cw-ledger-l2">{latestWords(row)}</span>
                </span>
                <span className="cw-ledger-right">
                  <span className={"cw-ledger-steps" + (row.status === "waiting" ? " waiting" : "")}>
                    {row.status === "waiting" ? "Needs you" : `${row.steps} ${row.steps === 1 ? "step" : "steps"}`}
                  </span>
                  <span className="cw-ledger-time">{elapsedWords(row, now)}</span>
                </span>
                <ChevronRight size={14} className="cw-ledger-chev" aria-hidden="true" />
              </button>
            );
          })}
          </div>
        </section>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ worker detail (inspector + full thread) */

type DetailTab = "steps" | "tools" | "chat";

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

/** Shared body of a worker's detail view: header specs, Steps / Tools / Chat activity tabs, and Stop footer. */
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
  const [tab, setTab] = useState<DetailTab>("steps");
  const now = useNow(isWorking(row));
  const { stop, node, error, stopping } = useStopWorker();
  const parent = state.chats.find((c) => c.id === row.chatId);
  const parentBot = state.bots.find((b) => b.id === (row.botId ?? parent?.botId));
  const requests = state.requests.filter((r) => row.requests?.includes(r.id));
  const parentName = parentBot?.name ?? "The bot";
  const effort = reasoningWords(row.reasoningEffort);
  const steps = detail?.log ?? [];
  const toolSteps = steps.filter((s) => !!s.name || !!s.more);
  const reasoning = detail?.reasoning ?? [];
  const messages = detail?.messages ?? [];
  const hasChatEntries = !!(detail?.prompt || detail?.result || reasoning.length || messages.length);

  return (
    <section className={"cw-thread" + (compact ? " compact" : "")} aria-label={row.label}>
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
        {!compact && row.stoppable && isWorking(row) && (
          <button type="button" className="secondary danger" disabled={stopping === row.id} onClick={() => void stop(row, parentName)}>
            <Square size={13} aria-hidden="true" />
            {stopping === row.id ? "Stopping…" : "Stop"}
          </button>
        )}
      </div>

      <div className="cw-detail-tabs" role="tablist" aria-label="Worker detail sections">
        <button type="button" role="tab" className="cw-detail-tab" aria-selected={tab === "steps"} onClick={() => setTab("steps")}>
          Steps ({detail ? steps.length : row.steps})
        </button>
        <button type="button" role="tab" className="cw-detail-tab" aria-selected={tab === "tools"} onClick={() => setTab("tools")}>
          Tools ({detail ? toolSteps.length : row.steps})
        </button>
        <button type="button" role="tab" className="cw-detail-tab" aria-selected={tab === "chat"} onClick={() => setTab("chat")}>
          Chat activity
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
        {tab === "steps" && (
          <ol className="cw-log">
            {requests.map((req) => (
              <li key={req.id} className="cw-ev request">
                <RequestPanel req={req} count={1} bot={row.label} />
              </li>
            ))}
            {detail?.prompt && (
              <li className="cw-ev task">
                <span className="cw-ev-label">Task brief</span>
                <p>{detail.prompt}</p>
              </li>
            )}
            {steps.map((step) => (
              <WorkerStepCard key={step.id} step={step} chatId={row.chatId} runId={row.runId} />
            ))}
            {(row.status === "failed" || row.status === "stopped") && row.detail && (
              <li className="cw-ev ended">
                <CircleAlert size={13} aria-hidden="true" />
                <span className="cw-ev-text">{row.detail}</span>
              </li>
            )}
            {detail && !steps.length && !requests.length && !detail.prompt && (
              <li className="cw-ev muted">{isWorking(row) ? "No steps yet." : "No steps were recorded."}</li>
            )}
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
              <li className="cw-ev muted">{isWorking(row) ? "No tool calls yet." : "No tool calls recorded."}</li>
            )}
            {detail === undefined && !failed && <li className="cw-ev muted">Loading…</li>}
            {detail === null && <li className="cw-ev muted">This worker's record is gone.</li>}
          </ol>
        )}

        {tab === "chat" && (
          <ol className="cw-log">
            {detail?.prompt && (
              <li className="cw-ev task">
                <span className="cw-ev-label">{parentName} asked</span>
                <p>{detail.prompt}</p>
              </li>
            )}
            {reasoning.map((r) => (
              <li key={r.id} className="cw-ev thought">
                <span className="cw-ev-label">Reasoning</span>
                <p>{r.text}</p>
              </li>
            ))}
            {messages.map((m, idx) => (
              <li key={idx} className={"cw-ev " + (m.role === "assistant" ? "result" : "task")}>
                <span className="cw-ev-label">{m.role === "assistant" ? row.label : `${parentName} → ${row.label}`}</span>
                <p>{m.text}</p>
              </li>
            ))}
            {detail?.result && !messages.some((m) => m.role === "assistant" && m.text.trim() === detail.result?.trim()) && (
              <li className="cw-ev result">
                <span className="cw-ev-label">{row.label} · result</span>
                <p>{detail.result}</p>
              </li>
            )}
            {(row.status === "failed" || row.status === "stopped") && row.detail && (
              <li className="cw-ev ended">
                <CircleAlert size={13} aria-hidden="true" />
                <span className="cw-ev-text">{row.detail}</span>
              </li>
            )}
            {detail && !hasChatEntries && !(row.status === "failed" || row.status === "stopped") && (
              <li className="cw-ev muted">{isWorking(row) ? "Waiting for response…" : "No chat activity recorded."}</li>
            )}
            {detail === undefined && !failed && <li className="cw-ev muted">Loading…</li>}
            {detail === null && <li className="cw-ev muted">This worker's record is gone.</li>}
          </ol>
        )}
      </div>

      <footer className="cw-thread-foot">
        <span>{kindWords(row)} of {parentName} · read-only</span>
        {compact && row.stoppable && isWorking(row) ? (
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

/** Side-pane inspector for one worker selected from the chat's top Workers ledger. */
export function WorkerInspectorPanel({ state, row }: { state: State; row: ChildWorkRow }) {
  return <WorkerDetailBody key={row.id} state={state} row={row} compact />;
}

/**
 * A worker as a read-only thread (reached from Threads or Activity): breadcrumb back to the parent
 * chat, tabbed Steps / Tools / Chat activity, and Stop in the header.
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
