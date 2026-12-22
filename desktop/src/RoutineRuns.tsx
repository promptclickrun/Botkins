// A flow's run history ("routine-runs-v1"): every run on the left, newest first, with a filter; the
// chosen run on the right with its length, model, tokens, where its result went, the script's output
// and the reply. The same layout as a Workflow's Runs tab. The rows come from the computer
// (link/routine-runs.mjs) and are asked for again whenever one of the routine's runs changes.
import { useEffect, useMemo, useState } from "react";
import { MessageCircle, Zap } from "lucide-react";
import { useNow } from "./ChatActivity";
import type { State } from "./types";
import {
  filterCounts,
  matchesFilter,
  OUTCOMES,
  RUN_FILTERS,
  runDeliveryLabel,
  runLength,
  runLengthWords,
  runModelLabel,
  runSummary,
  tokensShort,
  type RoutineRunDetail,
  type RoutineRunList,
  type RunFilter,
} from "./shared/routineRuns";
import { whenLabel } from "./Routines";

const api = window.botkins;

/** Whether the computer in use answers the Runs calls: this one always does, another one says so. */
export function canShowRuns(state: State) {
  const using = state.remote?.using;
  return typeof api.routineRuns === "function" && (!using || !!using.capabilities?.includes("routine-runs-v1"));
}

export function RoutineRuns({
  state,
  chatId,
  scheduleId,
  running,
  busy,
  openChat,
  runNow,
  initial,
}: {
  state: State;
  chatId: string;
  scheduleId: number;
  running: boolean;
  busy: boolean;
  openChat: () => void;
  runNow: () => void;
  /** The run to open on, from a link or a notification. The newest without one. */
  initial?: string;
}) {
  const [list, setList] = useState<RoutineRunList | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [filter, setFilter] = useState<RunFilter>("all");
  const [chosen, setChosen] = useState<string | null>(initial ?? null);
  // What the window knows of this routine's runs: a change asks for the list again.
  const changes = useMemo(
    () =>
      state.runs
        .filter((r) => r.chatId === chatId && r.scheduleId === scheduleId)
        .map((r) => r.id + r.status + (r.finished ?? ""))
        .join(),
    [state.runs, chatId, scheduleId],
  );
  useEffect(() => {
    let live = true;
    api.routineRuns!(chatId).then(
      (next) => live && (setList(next), setFailed(null)),
      (error: Error) => live && setFailed(error.message),
    );
    return () => {
      live = false;
    };
  }, [chatId, changes]);

  const runs = list?.runs ?? [];
  const counts = useMemo(() => filterCounts(runs), [runs]);
  const shown = runs.filter((r) => matchesFilter(r, filter));
  const selected = shown.find((r) => r.id === chosen) ?? shown[0];
  const now = useNow(runs.some((r) => r.outcome === "running"));

  if (failed) return <p className="routine-runs-empty">The runs couldn't be read: {failed}</p>;
  if (!list) return <p className="routine-runs-empty">Loading runs…</p>;
  if (!runs.length)
    return (
      <div className="routine-runs-empty">
        <p>No runs yet.</p>
        <button type="button" className="btn primary small" disabled={busy || running} onClick={runNow}>
          <Zap size={14} aria-hidden="true" />
          Run now
        </button>
      </div>
    );
  return (
    <div className="routine-runs">
      <div className="chip-row routine-runs-filters" role="toolbar" aria-label="Show runs">
        {RUN_FILTERS.map(({ id, label }) => (
          <button key={id} type="button" className="chip" aria-pressed={filter === id} disabled={id !== "all" && !counts[id]} onClick={() => setFilter(id)}>
            {label}
            {id !== "all" && counts[id] ? " · " + counts[id] : ""}
          </button>
        ))}
        {list.total > runs.length && <span className="routine-runs-note">Latest {runs.length} of {list.total}</span>}
      </div>
      <div className="routine-runs-split">
        <div className="group routine-runs-list" role="listbox" aria-label="Runs">
          {shown.length ? (
            shown.map((r) => {
              const { label, tone } = OUTCOMES[r.outcome];
              return (
                <button
                  key={r.id}
                  type="button"
                  role="option"
                  aria-selected={r.id === selected?.id}
                  className={"group-row routine-runs-row" + (r.id === selected?.id ? " active" : "")}
                  onClick={() => setChosen(r.id)}
                >
                  <span className={"routine-run-dot " + tone} aria-hidden="true" />
                  <span className="row-main">
                    <span className="row-title">{label}</span>
                    <span className="row-sub">
                      {whenLabel(r.started)} · {runSummary(r)}
                    </span>
                  </span>
                  <span className="routine-run-len">{runLength(r, now)}</span>
                </button>
              );
            })
          ) : (
            <div className="group-row">
              <span className="row-sub">No runs match.</span>
            </div>
          )}
        </div>
        {selected && <RunDetail key={selected.id} chatId={chatId} run={selected} now={now} busy={busy || running} openChat={openChat} runNow={runNow} />}
      </div>
    </div>
  );
}

/** The chosen run in full. Its script output and reply are asked for when it is opened, and again when it finishes. */
function RunDetail({
  chatId,
  run,
  now,
  busy,
  openChat,
  runNow,
}: {
  chatId: string;
  run: RoutineRunList["runs"][number];
  now: number;
  busy: boolean;
  openChat: () => void;
  runNow: () => void;
}) {
  const [full, setFull] = useState<RoutineRunDetail | null>(null);
  useEffect(() => {
    let live = true;
    api.routineRunDetail?.(chatId, run.id).then(
      (next) => live && setFull(next),
      () => live && setFull(null),
    );
    return () => {
      live = false;
    };
  }, [chatId, run.id, run.status, run.finished]);
  const { label } = OUTCOMES[run.outcome];
  const model = runModelLabel(run);
  const ending = run.outcome === "running" ? "Working now" : run.detail;
  return (
    <section className="group padded routine-run-detail" aria-label="Run">
      <header className="routine-run-detail-head">
        <div className="row-main">
          <h3 className="routine-run-detail-title">
            {label} · {whenLabel(run.started)}
          </h3>
          <span className="row-sub wrap">{[run.trigger === "manual" ? "Run now" : "Scheduled", ending].filter(Boolean).join(" · ")}</span>
        </div>
        <button type="button" className="btn small" onClick={openChat}>
          <MessageCircle size={14} aria-hidden="true" />
          Open in chat
        </button>
        <button type="button" className="btn primary small" disabled={busy} onClick={runNow}>
          <Zap size={14} aria-hidden="true" />
          Run again
        </button>
      </header>
      <dl className="routine-run-tiles">
        <div>
          <dt>Length</dt>
          <dd>{runLengthWords(run, now)}</dd>
        </div>
        <div>
          <dt>{model.note}</dt>
          <dd title={model.value}>{model.value}</dd>
        </div>
        <div>
          <dt>Tokens</dt>
          <dd>{run.tokens ? tokensShort(run.tokens) : "0"}</dd>
        </div>
        <div>
          <dt>Result went to</dt>
          <dd>{runDeliveryLabel(run)}</dd>
        </div>
      </dl>
      {full?.scriptOutput !== undefined && (
        <>
          <h4 className="routine-run-label">Script output{run.script ? " · exit " + (run.script.exitCode ?? "none") : ""}</h4>
          <pre className="routine-run-output">{full.scriptOutput}</pre>
        </>
      )}
      {full?.reply && (
        <>
          <h4 className="routine-run-label">Result</h4>
          <div className="routine-run-reply">{full.reply}</div>
        </>
      )}
      {full && !full.reply && full.scriptOutput === undefined && run.outcome !== "running" && <p className="row-sub">This run left no reply.</p>}
    </section>
  );
}
