// Subagents and teammate workers ("child-work-v1") in the window: a worker's read-only thread,
// its rows under the parent chat in Threads, Activity's Workers table and the strip above a chat's
// message box. The plain logic is shared with the phone (src/shared/childWork.ts).
import { memo, useEffect, useState, type ReactNode } from "react";
import { Ban, Check, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, Square, X } from "lucide-react";
import { UserText } from "./RichText";
import { BotAvatar } from "./Avatar";
import { useNow } from "./ChatActivity";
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
  statusTone,
  statusWords,
  workingCount,
  type ChildWorkFilter,
  type ChildWorkRow,
} from "./shared/childWork";
import type { Bot, ChildWorkDetail, State } from "./types";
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

/* ------------------------------------------------------------------ the chat strip */

/** "Out working": the chat's workers that still work, above its message box. Finished ones are a count. */
export function WorkerStrip({ rows, bots, open }: { rows: ChildWorkRow[]; bots: Bot[]; open: (row: ChildWorkRow) => void }) {
  const working = rows.filter(isWorking);
  useNow(working.length > 0);
  if (!working.length) return null;
  const finished = rows.length - working.length;
  return (
    <div className="cw-strip" role="group" aria-label="Out working for this chat">
      <span className="cw-strip-label">Out working</span>
      {working.map((row) => (
        <button type="button" key={row.id} className={"cw-pill" + (row.status === "waiting" ? " waiting" : "")} onClick={() => open(row)} title={latestWords(row)}>
          <WorkerMark row={row} bots={bots} size={16} />
          <span className="cw-pill-name">{row.label}</span>
          <span className="cw-pill-time">{row.status === "waiting" ? "needs you" : elapsedWords(row)}</span>
        </button>
      ))}
      {finished > 0 && <span className="cw-strip-more">{finished} finished</span>}
    </div>
  );
}

/* ------------------------------------------------------------------ a worker's thread */

/**
 * A worker as a read-only thread: what it was asked, its steps oldest first, any request it waits
 * on, and its result. A breadcrumb leads back to the parent chat; Stop is in the header.
 */
export function WorkerThread({ state, row, back }: { state: State; row: ChildWorkRow; back: () => void }) {
  const [detail, setDetail] = useState<ChildWorkDetail | null>();
  const [failed, setFailed] = useState<string>();
  const now = useNow(isWorking(row));
  const { stop, node, error, stopping } = useStopWorker();
  const parent = state.chats.find((c) => c.id === row.chatId);
  const parentBot = state.bots.find((b) => b.id === (row.botId ?? parent?.botId));
  // The steps change while it works: read it again when its step count or status changes.
  useEffect(() => {
    let live = true;
    setFailed(undefined);
    const read = window.botkins.childWorkDetail;
    if (typeof read !== "function") {
      setFailed("Update Botkins to see what this worker did.");
      return;
    }
    read(row.chatId, row.id).then(
      (d) => live && setDetail(d),
      (e) => live && setFailed(plainError(e)),
    );
    return () => {
      live = false;
    };
  }, [row.chatId, row.id, row.steps, row.status]);
  const requests = state.requests.filter((r) => row.requests?.includes(r.id));
  const parentName = parentBot?.name ?? "The bot";
  return (
    <section className="cw-thread" aria-label={row.label}>
      <div className="cw-thread-head" role="group" aria-label="Worker">
        <WorkerMark row={row} bots={state.bots} size={36} />
        <div className="cw-thread-title">
          <button type="button" className="cw-crumb" onClick={back}>
            <ChevronLeft size={14} aria-hidden="true" />
            {parent?.title || "Parent chat"}
          </button>
          <h2>{row.label}</h2>
          <p className="cw-thread-sub">
            {kindWords(row)} of {parentName} · {modelWords(row)} · {elapsedWords(row, now)}
            {detail?.log ? " · " + detail.log.length + (detail.log.length === 1 ? " step" : " steps") : ""}
          </p>
        </div>
        <StatusBadge row={row} />
        {row.stoppable && isWorking(row) && (
          <button type="button" className="secondary danger" disabled={stopping === row.id} onClick={() => void stop(row, parentName)}>
            <Square size={13} aria-hidden="true" />
            {stopping === row.id ? "Stopping…" : "Stop"}
          </button>
        )}
      </div>
      {error && <p role="alert" className="cw-error">{error}</p>}
      <ol className="cw-log">
        {detail?.prompt && (
          <li className="cw-ev task">
            <span className="cw-ev-label">{parentName} asked</span>
            <UserText plain={state.settings.chatDisplay?.markdown === false} text={detail.prompt} />
          </li>
        )}
        {detail?.log.map((step) => (
          <li key={step.id} className="cw-ev">
            {step.status === "Done" ? <Check size={13} className="ok" aria-hidden="true" /> : step.status === "Running" ? <i className="cw-dot running" aria-hidden="true" /> : step.status === "Stopped" ? <Ban size={13} aria-hidden="true" /> : <X size={13} className="bad" aria-hidden="true" />}
            <span className="cw-ev-text">{step.label}</span>
            {step.started && <time>{new Date(step.started).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>}
          </li>
        ))}
        {requests.map((req) => (
          <li key={req.id} className="cw-ev request">
            <RequestPanel req={req} count={1} bot={row.label} />
          </li>
        ))}
        {(row.status === "failed" || row.status === "stopped") && row.detail && (
          <li className="cw-ev ended">
            <CircleAlert size={13} aria-hidden="true" />
            <span className="cw-ev-text">{row.detail}</span>
          </li>
        )}
        {detail?.result && (
          <li className="cw-ev result">
            <span className="cw-ev-label">Result</span>
            <p>{detail.result}</p>
          </li>
        )}
        {detail === undefined && !failed && <li className="cw-ev muted">Loading…</li>}
        {detail === null && <li className="cw-ev muted">This worker's record is gone.</li>}
        {failed && <li className="cw-ev muted">{failed}</li>}
      </ol>
      <footer className="cw-thread-foot">
        <span>A worker thread is read-only. Talk to {parentName} in the parent chat.</span>
        <button type="button" className="secondary" onClick={back}>
          Open parent chat
        </button>
      </footer>
      {node}
    </section>
  );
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
      <td className={row.model ? "cw-model" : "cw-model none"} title={modelWords(row)}>{modelWords(row)}</td>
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
