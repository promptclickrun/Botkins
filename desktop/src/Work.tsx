import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { CalendarClock, Check, ChevronLeft, ChevronRight, MessageSquare, X } from "lucide-react";
import { formatFeedWork, formatWorkingDuration } from "./activityModel";
import { storySteps } from "./activityStory";
import { IconStack, WorkSteps } from "./ChatActivity";
import { shortTime, type PageActions } from "./Pages";
import { scheduleSummary, upcomingRuns, whenLabel } from "./Routines";
import type { Bot, Run, State } from "./types";
import { Folded } from "./WorkBar";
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

/** A bot's Activity: every request it was given, newest first, and what is scheduled next. `state` holds only that bot's part. */
export function ActivityPage({
  state,
  bot: owner,
  actions,
  filter,
  setFilter,
  routines,
  selected,
  select,
  openWorker,
}: {
  state: State;
  /** Whose page this is. Its own rows don't repeat its name. */
  bot?: Bot;
  actions: PageActions;
  filter: string;
  setFilter: (f: string) => void;
  /** Opens Flows, optionally on one flow. */
  routines: (target?: { id?: string }) => void;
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
  const nameOf = (bot?: Bot) => (bot && bot.id !== owner?.id ? bot.name : undefined);
  const run = selectedId ? state.runs.find((r) => r.id === selectedId) : undefined;
  // A run that left the list (pruned, hidden) closes its pane.
  useEffect(() => {
    if (selectedId && !run) setSelected(undefined);
  }, [selectedId, !!run]);
  const showing = !run ? "list" : narrow ? "run" : "both";
  const scroller = () => box.current?.closest<HTMLElement>(".face-page-scroll") ?? null;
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
      {workers && <ActivityViews value={view} set={setView} workers={workingCount(state.childWork)} />}
      {workers && view === "workers" ? (
        <WorkersTable state={state} open={openWorker!} />
      ) : (
      <>
      <div className="chip-row" role="group" aria-label="Filter">
        {FILTERS.map((f) => (
          <button type="button" className="chip" key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {f}
            {counts[f] > 0 && <span className="count">{counts[f]}</span>}
          </button>
        ))}
      </div>
      {shown.length > 0 && (
        <section className="page-section" aria-label="Requests">
          <div className="group">
            <Folded
              limit={25}
              rows={shown.map((r) => {
                const kind = category.get(r.id);
                // The status shows as a small dot and word in its status color.
                const tone = kind === "Working" ? "working" : kind === "Completed" ? "done" : kind === "Needs you" ? "needs" : "";
                const work = formatFeedWork(r);
                const about = [nameOf(chatBot(r.chatId)), r.trigger === "scheduled" ? "Scheduled" : r.scheduleId != null ? "Flow" : "", r.skill && "/" + r.skill].filter((part): part is string => !!part);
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
                    {kind === "Completed" ? <Check size={14} className="work-check" aria-hidden="true" /> : <i className={"work-dot " + tone} aria-hidden="true" />}
                    <span className="row-main">
                      <span className="row-title">{r.title}</span>
                      {/* The check says Completed, so only a screen reader hears the word. */}
                      {kind === "Completed" && <span className="visually-hidden">Completed</span>}
                      {(kind !== "Completed" || about.length > 0) && (
                        <span className="row-sub">
                          {kind !== "Completed" && <span className={"status-word " + tone}>{kind === "Needs you" && r.status === "Working" ? "Waiting for you" : r.status}</span>}
                          {kind !== "Completed" && about.length > 0 && " · "}
                          {about.join(" · ")}
                        </span>
                      )}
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
                    <time>{shortTime(r.time)}</time>
                    {showing !== "both" && <ChevronRight size={15} className="row-chevron" aria-hidden="true" />}
                  </button>
                );
              })}
            />
          </div>
        </section>
      )}
      {!shown.length && !upcoming.length && (
        <p className="work-empty">{filter === "All" ? "No activity yet." : "Nothing here."}</p>
      )}
      {upcoming.length > 0 && (
        <section className="page-section work-upcoming" aria-label="Upcoming">
          <h2 className="group-label">Upcoming</h2>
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
                      {[nameOf(bot), scheduleSummary(entry)].filter(Boolean).join(" · ")}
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
          botName={nameOf(chatBot(run.chatId))}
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
        {run.trigger === "scheduled" ? " · Scheduled" : run.scheduleId != null ? " · Flow" : ""}
        {run.skill ? " · /" + run.skill : ""}
        {run.model?.model ? " · " + run.model.model : ""}
      </p>
      {metrics.length > 0 && <dl className="run-metrics">
        {metrics.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>}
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
            Steps · {steps.length}{failed > 0 ? " · " + failed + " failed" : ""}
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
      {!asks.length && <div className="run-detail-actions">
        <button type="button" className="btn" onClick={openChat}>
          <MessageSquare size={15} aria-hidden="true" />
          Open chat
        </button>
      </div>}
    </article>
  );
}
