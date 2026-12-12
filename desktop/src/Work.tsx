import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { BriefcaseBusiness, CalendarClock, ChevronLeft, ChevronRight, MessageSquare, X } from "lucide-react";
import { formatFeedWork, formatWorkingDuration } from "./activityModel";
import { storySteps } from "./activityStory";
import { IconStack, WorkSteps } from "./ChatActivity";
import { dateLabel, shortTime, type PageActions } from "./Pages";
import { scheduleSummary, upcomingRuns, whenLabel } from "./Routines";
import type { Run, State } from "./types";
import { Folded, WorkBack } from "./WorkBar";
import { ActivityViews, showsWorkers, WorkersTable } from "./ChildWork";
import { workingCount, type ChildWorkRow } from "./shared/childWork";
import { currentRequest } from "./shared/inboxDecisions";
import { inboxDay } from "./shared/inboxUpdates";
import { useInboxDay } from "./useInboxDay";
import "./activity.css";
import "./routines.css";

/** Below this width of the page, the selected run takes the page and Back returns to the list. */
export const ACTIVITY_SPLIT_AT = 560;

const FILTERS = ["All", "Working", "Needs you", "Completed"] as const;

/** Which Work filter a run belongs to. A run waiting on the person, or a failed scheduled run, needs you. */
export function workCategory(run: Run, state: Pick<State, "requests">, day = inboxDay(Date.now())) {
  if (run.status === "Working") return state.requests.some((r) => r.chatId === run.chatId && currentRequest(r, day)) ? "Needs you" : "Working";
  if (run.status === "Completed") return "Completed";
  if (!day.includes(run.finished ?? run.time)) return "Other";
  if (run.status === "Needs you") return "Needs you";
  if ((run.trigger === "scheduled" || run.scheduleId != null) && run.status !== "Stopped") return "Needs you";
  return "Other";
}

/** Activity: every request a bot was given, newest first, and what is scheduled next. Opened from Work. */
export function ActivityPage({
  state,
  actions,
  filter,
  setFilter,
  routines,
  back,
  side,
  selected,
  select,
  openWorker,
}: {
  state: State;
  actions: PageActions;
  filter: string;
  setFilter: (f: string) => void;
  /** Opens Routines, optionally on one routine. */
  routines: (target?: { id?: string }) => void;
  /** Back to Work. */
  back: () => void;
  /** Work's side list is showing, so it is the way back. */
  side?: boolean;
  /** The run open beside the list, kept by the app so it is still open after a visit to its chat. */
  selected?: string;
  select?: (runId: string | undefined) => void;
  /** Opens a subagent or teammate worker as its own thread ("child-work-v1"). Without it there is no Workers view. */
  openWorker?: (row: ChildWorkRow) => void;
}) {
  const [view, setView] = useState<"runs" | "workers">("runs");
  const workers = !!openWorker && showsWorkers(state);
  const [ownSelected, setOwnSelected] = useState<string>();
  const selectedId = select ? selected : ownSelected;
  const setSelected = select ?? setOwnSelected;
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLElement>(null);
  const runPane = useRef<HTMLElement>(null);
  // Wide, the run opens beside the list; narrow, it takes the page and Back returns to the list where it was.
  const [narrow, setNarrow] = useState(false);
  const listScroll = useRef(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < ACTIVITY_SPLIT_AT));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const day = inboxDay(useInboxDay());
  const category = new Map(state.runs.map((r) => [r.id, workCategory(r, state, day)]));
  const counts = Object.fromEntries(
    FILTERS.map((f) => [f, f === "All" ? state.runs.length : state.runs.filter((r) => category.get(r.id) === f).length]),
  );
  const shown = state.runs.filter((r) => filter === "All" || category.get(r.id) === filter);
  const upcoming = filter === "All" ? upcomingRuns(state) : [];
  const chatBot = (chatId: string) => state.bots.find((b) => b.id === state.chats.find((c) => c.id === chatId)?.botId);
  const run = selectedId ? state.runs.find((r) => r.id === selectedId) : undefined;
  // A run that left the list (pruned, hidden) closes its pane.
  useEffect(() => {
    if (selectedId && !run) setSelected(undefined);
  }, [selectedId, !!run]);
  const showing = !run ? "list" : narrow ? "run" : "both";
  const scroller = () => box.current?.closest<HTMLElement>(".content") ?? null;
  const rows = () => [...(list.current?.querySelectorAll<HTMLButtonElement>("[data-run]") ?? [])];
  const rowOf = (id?: string) => rows().find((el) => el.dataset.run === id);
  const focusDetail = () => requestAnimationFrame(() => runPane.current?.querySelector<HTMLElement>("[data-run-title]")?.focus());
  const open = (id: string, focus: boolean) => {
    if (narrow) listScroll.current = scroller()?.scrollTop ?? 0;
    setSelected(id);
    if (focus || narrow) focusDetail();
  };
  // Back to the list: on the row that was open, where the list was.
  const toList = (close: boolean) => {
    const id = selectedId;
    if (close || narrow) setSelected(undefined);
    requestAnimationFrame(() => {
      const s = scroller();
      if (narrow && s) s.scrollTop = listScroll.current;
      rowOf(id)?.focus({ preventScroll: narrow });
    });
  };
  // The rows are one stop for Tab: the arrows (and j/k) move between them, Enter or → opens one.
  // While the run shows beside the list, the open run follows the row, as in Mail.
  const onListKey = (e: KeyboardEvent<HTMLElement>) => {
    const all = rows();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0 || e.altKey || e.metaKey || e.ctrlKey) return;
    const last = all.length - 1;
    const to =
      e.key === "ArrowDown" || e.key === "j" ? Math.min(last, at + 1)
      : e.key === "ArrowUp" || e.key === "k" ? Math.max(0, at - 1)
      : e.key === "Home" ? 0
      : e.key === "End" ? last
      : undefined;
    if (to !== undefined) {
      e.preventDefault();
      all[to].focus();
      if (showing === "both") setSelected(all[to].dataset.run);
      return;
    }
    // From the keyboard, opening moves focus into the run; a click leaves it on the row.
    if (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      open(all[at].dataset.run!, true);
    } else if (e.key === "Escape" && run) {
      e.preventDefault();
      setSelected(undefined);
    }
  };
  const onRunKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented) return;
    const onTitle = (e.target as HTMLElement).hasAttribute("data-run-title");
    if (e.key === "Escape" || (e.key === "ArrowLeft" && onTitle)) {
      e.preventDefault();
      toList(false);
    }
  };
  // Only the focused row (or the open one, else the first) is in the Tab order.
  const [focusRow, setFocusRow] = useState<string>();
  const tabRow = shown.some((r) => r.id === focusRow) ? focusRow : shown.some((r) => r.id === selectedId) ? selectedId : shown[0]?.id;
  return (
    <div ref={box} className="activity-split" data-showing={showing}>
    <section ref={list} className="page work-page activity-page activity-list" aria-label="Activity" hidden={showing === "run"} onKeyDown={onListKey} onFocus={(e) => e.target instanceof HTMLElement && e.target.dataset.run && setFocusRow(e.target.dataset.run)}>
      <WorkBack back={back} side={side} />
      <header className="page-head">
        <div className="page-heading">
          <h1 className="page-title">Activity</h1>
          <p className="page-sub">What your bots were asked, newest first, and what's scheduled.</p>
        </div>
      </header>
      {workers && <ActivityViews value={view} set={setView} workers={workingCount(state.childWork)} />}
      {workers && view === "workers" ? (
        <WorkersTable state={state} open={openWorker!} />
      ) : (
      <>
      <div className="chip-row" role="group" aria-label="Filter">
        {FILTERS.map((f) => (
          <button type="button" className="chip" key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {f}
            <span className="count">{counts[f]}</span>
          </button>
        ))}
      </div>
      {shown.length > 0 && (
        <section className="page-section" aria-label="Requests">
          <h2 className="group-label">{filter === "All" ? "Requests" : filter} · {shown.length}</h2>
          <div className="group">
            <Folded
              limit={25}
              rows={shown.map((r) => {
                const kind = category.get(r.id);
                // The status shows as a small dot and word in its status color.
                const tone = kind === "Working" ? "working" : kind === "Completed" ? "done" : kind === "Needs you" ? "needs" : "";
                const work = formatFeedWork(r);
                return (
                  <button
                    type="button"
                    className={"group-row work-row" + (r.id === selectedId ? " selected" : "")}
                    key={r.id}
                    data-run={r.id}
                    aria-current={r.id === selectedId ? "true" : undefined}
                    aria-keyshortcuts="ArrowUp ArrowDown Enter"
                    tabIndex={r.id === tabRow ? 0 : -1}
                    onClick={() => open(r.id, false)}
                  >
                    <i className={"work-dot " + tone} aria-hidden="true" />
                    <span className="row-main">
                      <span className="row-title">{r.title}</span>
                      <span className="row-sub">
                        {chatBot(r.chatId)?.name} ·{" "}
                        <span className={"status-word " + tone}>{kind === "Needs you" && r.status === "Working" ? "Waiting for you" : r.status}</span>
                        {r.trigger === "scheduled" ? " · Scheduled" : r.scheduleId != null ? " · Routine" : ""}
                        {r.skill ? " · /" + r.skill : ""}
                      </span>
                      {(work.kinds.length > 0 || work.summary) && (
                        <span className={"work-activity" + (tone === "working" ? " live" : "")}>
                          {work.kinds.length > 0 && <IconStack kinds={work.kinds} size={11} />}
                          <span className={"work-activity-summary" + (tone === "working" ? " shimmer-text" : "")}>
                            {work.summary || (work.stepCount === 1 ? "1 step" : work.stepCount + " steps")}
                          </span>
                          {work.failedCount > 0 && <span className="work-failed">· {work.failedCount} failed</span>}
                        </span>
                      )}
                    </span>
                    <time>{dateLabel(r.time)}</time>
                    {showing !== "both" && <ChevronRight size={15} className="row-chevron" aria-hidden="true" />}
                  </button>
                );
              })}
            />
          </div>
        </section>
      )}
      {!shown.length && !upcoming.length && (
        <div className="work-empty">
          <span className="icon-tile">
            <BriefcaseBusiness size={16} aria-hidden="true" />
          </span>
          <div>
            <strong>{filter === "All" ? "No activity yet" : "No matching activity"}</strong>
            <small>Each request you send to a bot appears here.</small>
          </div>
        </div>
      )}
      {upcoming.length > 0 && (
        <section className="page-section work-upcoming" aria-label="Upcoming">
          <h2 className="group-label">Upcoming · {upcoming.length}</h2>
          <div className="group">
            <Folded
              rows={upcoming.map(({ chat, entry, bot, at }) => (
                <button
                  className="group-row work-row"
                  key={chat.id + ":" + entry.id}
                  onClick={() => (entry.routine ? routines({ id: chat.id }) : actions.open(chat.id))}
                >
                  <span className="icon-tile work-upcoming-icon">
                    <CalendarClock size={16} aria-hidden="true" />
                  </span>
                  <span className="row-main">
                    <span className="row-title">{entry.routine ? entry.name : entry.prompt}</span>
                    <span className="row-sub">
                      {bot?.name} · {scheduleSummary(entry)} · {entry.routine ? "Routine" : "Chat schedule"}
                    </span>
                  </span>
                  <time>{whenLabel(at)}</time>
                  <ChevronRight size={15} className="row-chevron" aria-hidden="true" />
                </button>
              ))}
            />
          </div>
        </section>
      )}
      </>
      )}
    </section>
    {run && view === "runs" && (
      <aside ref={runPane} className="activity-run" aria-label={"Run: " + run.title} onKeyDown={onRunKey}>
        <RunDetail
          run={run}
          state={state}
          kind={category.get(run.id)}
          botName={chatBot(run.chatId)?.name}
          narrow={narrow}
          back={() => toList(false)}
          close={() => toList(true)}
          openChat={() => actions.open(run.chatId)}
        />
      </aside>
    )}
    </div>
  );
}

/** The run open beside Activity's list: its status, what it cost, what it did, and the way to its chat. */
function RunDetail({
  run,
  state,
  kind,
  botName,
  narrow,
  back,
  close,
  openChat,
}: {
  run: Run;
  state: State;
  kind?: string;
  botName?: string;
  narrow: boolean;
  back: () => void;
  close: () => void;
  openChat: () => void;
}) {
  const tone = kind === "Working" ? "working" : kind === "Completed" ? "done" : kind === "Needs you" ? "needs" : "";
  const live = run.status === "Working";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const steps = storySteps(run.steps, run);
  const failed = steps.filter((s) => s.status === "Failed").length;
  const took = run.finished !== undefined ? run.finished - run.time : live ? now - run.time : run.usage?.durationMs;
  const tokens = run.usage ? run.usage.input + run.usage.output + (run.usage.cacheRead ?? 0) + (run.usage.cacheWrite ?? 0) : undefined;
  const asks = live && kind === "Needs you" ? state.requests.filter((r) => r.chatId === run.chatId && currentRequest(r, inboxDay(Date.now()))) : [];
  // The bot's reply in this run, the last thing it said once the run ended.
  const reply = state.chats
    .find((c) => c.id === run.chatId)
    ?.messages.filter((m) => m.role === "assistant" && !m.interim && m.runId === run.id && m.text.trim())
    .at(-1)?.text;
  const metrics: [string, string][] = [
    ["Steps", String(steps.length)],
    ...(took !== undefined ? [["Time", formatWorkingDuration(took)] as [string, string]] : []),
    ...(tokens ? [["Tokens", tokens.toLocaleString()] as [string, string]] : []),
    ...(run.usage?.cost ? [["Cost", "$" + run.usage.cost.toFixed(2)] as [string, string]] : []),
  ];
  return (
    <article className="run-detail">
      <div className="run-detail-bar">
        {narrow ? (
          <button type="button" className="link-button" onClick={back}>
            <ChevronLeft size={16} aria-hidden="true" />
            Activity
          </button>
        ) : (
          <span />
        )}
        {!narrow && (
          <button type="button" className="icon-button" title="Close (Esc)" aria-label="Close run" onClick={close}>
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      <h2 className="run-detail-title" tabIndex={-1} data-run-title>
        {run.title}
      </h2>
      <p className="run-detail-sub">
        {botName ? botName + " · " : ""}
        <span className={"status-word " + tone}>{kind === "Needs you" && live ? "Waiting for you" : run.status}</span>
        {" · " + shortTime(run.time)}
        {run.trigger === "scheduled" ? " · Scheduled" : run.scheduleId != null ? " · Routine" : ""}
        {run.skill ? " · /" + run.skill : ""}
        {run.model?.model ? " · " + run.model.model : ""}
      </p>
      <dl className="run-metrics">
        {metrics.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {asks.length > 0 && (
        <div className="run-asks">
          {asks.map((a) => (
            <p key={a.id}>{a.title}</p>
          ))}
          <button type="button" className="btn primary" onClick={openChat}>
            Answer in chat
          </button>
        </div>
      )}
      {run.detail && run.status !== "Completed" && <p className="run-detail-note">{run.detail}</p>}
      {steps.length > 0 && (
        <section aria-label="Steps">
          <h3 className="group-label">
            Steps{failed > 0 ? " · " + failed + " failed" : ""}
          </h3>
          <WorkSteps steps={steps} live={live} />
        </section>
      )}
      {reply && (
        <section aria-label="Reply">
          <h3 className="group-label">Reply</h3>
          <p className="run-reply">{reply.length > 600 ? reply.slice(0, 600).trimEnd() + "…" : reply}</p>
        </section>
      )}
      <div className="run-detail-actions">
        <button type="button" className="btn" onClick={openChat}>
          <MessageSquare size={15} aria-hidden="true" />
          Open chat
        </button>
      </div>
    </article>
  );
}
