// A subagent or teammate worker as a chat of its own ("child-work-v1", "worker-message-v1"), in the
// chat pane where its parent was. It reads like the parent chat: the task it was given is the
// opening message, what it said are its messages, and each stretch of work folds into the same
// line a parent turn's work folds into (WorkStory, by the Work in chat setting), with the same live
// row while it works (LiveSegment and Ripple). The header leads back to the parent chat. A subagent
// takes the person's messages: one steers it while it works and continues it after it finished.
// The phone shows the same (mobile/src/features/chat/WorkerThread.tsx).
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Glass } from "glisse";
import { ArrowLeft, ChevronDown, CircleAlert, Clock, MessagesSquare, Square, Wrench } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { activeThoughtHeadline } from "./activityStory";
import { useNow } from "./ChatActivity";
import { plainError, StatusBadge, toStep, useStopWorker, useWorkerDetail, WorkerMark, WorkerStepCard } from "./ChildWork";
import Composer from "./Composer";
import { useLiveResponses } from "./FrostSheet";
import { LiveSegment } from "./LiveSegment";
import { LoadingGrid } from "./LoadingGrid";
import RequestPanel from "./RequestPanel";
import { RichText, UserText } from "./RichText";
import { Ripple } from "./Ripple";
import { teamCan } from "./teamAccess";
import { UpdateHost } from "./UpdateHost";
import { observeVisibleAnimation } from "./visibleAnimation";
import { WorkStory } from "./WorkStory";
import { elapsedWords, isWorking, kindWords, modelWords, reasoningWords, statusWords, WORKER_MESSAGE_CAP, workerChat, workerComposerWords, workersOf, type ChildWorkRow, type WorkerChatItem } from "./shared/childWork";
import type { Run, State } from "./types";

/** What the person was writing to each worker, kept while the window is open: leaving its chat and coming back loses nothing. */
const drafts = new Map<string, string>();
const NO_JOBS: [] = [];
const NO_NOTES: [] = [];

type Work = Extract<WorkerChatItem, { kind: "work" }>;

/** A stretch of a worker's work as the run a parent chat's fold and live row read. Its steps open by the parent run's id. */
function workRun(row: ChildWorkRow, item: Work): Run {
  const times = [...item.steps.map((step) => step.started), ...item.thoughts.map((thought) => thought.started)].filter((at): at is number => !!at);
  const ends = [...item.steps.map((step) => step.finished), ...item.thoughts.map((thought) => thought.finished)].filter((at): at is number => !!at);
  const time = times.length ? Math.min(...times) : row.started;
  return {
    id: row.runId,
    chatId: row.chatId,
    title: row.label,
    time,
    status: item.live ? "Working" : "Completed",
    detail: "",
    steps: item.steps.map(toStep),
    reasoning: item.thoughts,
    ...(!item.live && ends.length && { finished: Math.max(time, ...ends) }),
  };
}

/** The header's menu of the parent chat and its other agents. */
function AgentsMenu({ row, rows, parentTitle, back, open }: { row: ChildWorkRow; rows: ChildWorkRow[]; parentTitle: string; back: () => void; open: (row: ChildWorkRow) => void }) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const pick = (action: () => void) => () => {
    menu.current?.hidePopover();
    action();
  };
  return (
    <span className="chathead-menu">
      <button type="button" className="secondary worker-agents" aria-haspopup="menu" aria-expanded={expanded} popoverTarget={id}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          menu.current?.style.setProperty("left", Math.max(8, Math.min(rect.right - 280, innerWidth - 288)) + "px");
          menu.current?.style.setProperty("top", rect.bottom + 6 + "px");
        }}>
        {rows.length} agents
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <Glass id={id} ref={menu} popover="auto" className="chat-options" role="menu" aria-label="Parent chat and its agents"
        onToggle={(event) => setExpanded(event.currentTarget.matches(":popover-open"))}>
        <button type="button" role="menuitem" onClick={pick(back)}>
          <MessagesSquare />
          <span>{parentTitle}<small>Parent chat</small></span>
        </button>
        <hr role="separator" />
        {rows.map((other) => (
          <button type="button" role="menuitemradio" aria-checked={other.id === row.id} key={other.id} onClick={pick(() => open(other))}>
            <i className={"cw-dot " + other.status} aria-hidden="true" />
            <span>{other.label}<small>{statusWords[other.status]}</small></span>
          </button>
        ))}
      </Glass>
    </span>
  );
}

export function WorkerChat({ state, row, back, open }: { state: State; row: ChildWorkRow; back: () => void; open: (row: ChildWorkRow) => void }) {
  const page = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const [visible, setVisible] = useState(false);
  useEffect(() => observeVisibleAnimation(page.current, (_, onScreen) => setVisible(onScreen)), []);
  const { detail, failed, retry } = useWorkerDetail(row, visible);
  const { stop, node, error, stopping } = useStopWorker();
  const working = isWorking(row);
  const now = useNow(visible && working);
  const [tools, setTools] = useState(false);
  const [draft, setDraft] = useState(() => drafts.get(row.id) ?? "");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string>();

  const parent = state.chats.find((chat) => chat.id === row.chatId);
  const parentBot = state.bots.find((bot) => bot.id === (row.botId ?? parent?.botId));
  const parentName = parentBot?.name ?? "The bot";
  const parentTitle = parent?.title || (parent?.main ? parentName : "Parent chat");
  const siblings = useMemo(() => workersOf(state.childWork ?? [], row.chatId), [state.childWork, row.chatId]);
  const requests = state.requests.filter((request) => row.requests?.includes(request.id));
  const effort = reasoningWords(row.reasoningEffort);
  // The newest row's status and words win over a detail read a moment ago.
  const items = useMemo(() => (detail ? workerChat({ ...detail, status: row.status, ...(row.detail && { detail: row.detail }) }) : []), [detail, row.status, row.detail]);
  const toolSteps = (detail?.log ?? []).filter((step) => !!step.name || !!step.more);

  // The same Chat settings as the parent: how finished work folds, and whether thinking and tool calls show.
  const work = state.settings.work ?? "lines";
  const showTools = state.settings.tools !== false;
  const showThinking = state.settings.showThinking !== false;

  // The computer the parent chat is on takes messages to workers, and this person may write in chats.
  const host = state.remote?.using ?? state.remote?.unifiedHosts?.find((item) => item.id === parent?.hostId);
  const outdated = !!host && !host.capabilities?.includes(WORKER_MESSAGE_CAP);
  const send = window.botkins.messageWorker;
  const canWrite = !!row.messageable && !outdated && typeof send === "function" && teamCan(state, "agents", "chat");

  // The message box floats over the end of the messages, as in the parent chat. Its height, kept in
  // --compose-room on the column, is the room the messages leave below their last row, so a request
  // or the newest message rests above the box and never behind it.
  const main = useRef<HTMLDivElement>(null);
  const composeArea = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const column = main.current;
    const area = composeArea.current;
    if (!column || !area) return;
    const measure = () => {
      column.style.setProperty("--compose-room", area.offsetHeight + "px");
      const el = scroller.current;
      if (el && atEnd.current) el.scrollTop = el.scrollHeight;
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(measure);
    sizes.observe(area);
    return () => sizes.disconnect();
  }, []);
  // A request that arrives while the person reads this chat opens here, as it does in the parent chat.
  // One that was already waiting when the chat opened stays a launcher the person opens.
  useLiveResponses(main, "worker:" + row.chatId + ":" + row.id, !tools && (!host || host.state === "online"),
    requests.filter((request) => !request.restored && !request.detached && (!request.expiresAt || request.expiresAt > Date.now())).map((request) => "request:" + request.id));

  // It follows the newest line while the person reads the end, as a chat does.
  useEffect(() => {
    const el = scroller.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [items, tools, requests.length]);
  // Escape leads back to the parent, unless the person is typing or a menu or dialog is open.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target instanceof HTMLElement ? event.target : undefined;
      if (target?.closest("input, textarea, [contenteditable], dialog, [role=dialog]") || document.querySelector(":popover-open, dialog[open]")) return;
      back();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [back]);

  const change = (value: string) => {
    if (value) drafts.set(row.id, value);
    else drafts.delete(row.id);
    setDraft(value);
  };
  const submit = async (_options?: unknown, onDispatch?: () => void) => {
    const text = draft;
    if (!text.trim() || typeof send !== "function") return false;
    setSending(true);
    setNotice(undefined);
    try {
      onDispatch?.();
      await send(row.chatId, row.id, text);
      if (drafts.get(row.id) === text) change("");
      atEnd.current = true;
      retry();
      return true;
    } catch (e) {
      setNotice("Couldn't send it. " + plainError(e));
      return false;
    } finally {
      setSending(false);
    }
  };

  const speaker = (
    <b className="speaker">
      <WorkerMark row={row} bots={state.bots} size={22} />
      <span className="speaker-name">{row.label}</span>
    </b>
  );
  const draw = (item: WorkerChatItem) => {
    if (item.kind === "task") {
      return (
        <article className="assistant worker-task" key={item.key}>
          <b className="speaker">
            {parentBot && <BotAvatar bot={parentBot} size={22} />}
            <span className="speaker-name">{parentName} asked</span>
          </b>
          <div className="assistant-bubble"><RichText text={item.text} /></div>
        </article>
      );
    }
    if (item.kind === "said" && item.role === "user") {
      return (
        <article className="user" key={item.key}>
          <b className="visually-hidden">{item.by ?? "You"}</b>
          <UserText text={item.text} plain={state.settings.chatDisplay?.markdown === false} />
          {(item.by || item.steered) && <small className="message-agent">{[item.by, item.steered && "Steered"].filter(Boolean).join(" · ")}</small>}
        </article>
      );
    }
    if (item.kind === "said") {
      return (
        <article className="assistant" key={item.key}>
          {speaker}
          <div className="assistant-bubble"><RichText text={item.text} /></div>
        </article>
      );
    }
    if (item.kind === "work") {
      // A worker that waits on the person shows their request, not a turn that moves.
      const live = item.live && !requests.length;
      const run = workRun(row, { ...item, live });
      if (live) {
        const thought = showThinking ? activeThoughtHeadline(item.thoughts.filter((entry) => !entry.finished)) : "";
        return (
          <div key={item.key}>
            {!!thought && <div className="live-thought" aria-live="polite"><p>{thought}</p></div>}
            <LiveSegment run={run} jobs={NO_JOBS} openJob={() => {}} open={() => setTools(true)} intent={row.intent}
              writing={false} showThinking={showThinking} showTools={showTools}>
              <Ripple animate={visible && state.settings.appearance.avatarAnimations !== false} />
            </LiveSegment>
          </div>
        );
      }
      const shows = work !== "off" && ((showTools && item.steps.length > 0) || (showThinking && item.thoughts.length > 0));
      return shows ? (
        <WorkStory key={item.key} chatId={row.chatId + ":" + row.id + ":" + item.key} run={run} updates={NO_NOTES} persons={item.steers}
          open={() => setTools(true)} byDefault={work === "full"} showThinking={showThinking} showTools={showTools} />
      ) : null;
    }
    if (item.kind === "queued") {
      return (
        <section className="queued" aria-label="Queued messages" key={item.key}>
          <div className="queued-row">
            <Clock size={14} />
            <span className="queued-text"><small>{item.by ? "Queued · " + item.by : "Queued"}</small>{item.text}</span>
          </div>
        </section>
      );
    }
    return (
      <div className={"worker-ended " + item.status} role="status" key={item.key}>
        {item.status === "failed" && <CircleAlert size={15} aria-hidden="true" />}
        {item.text}
      </div>
    );
  };

  return (
    <div ref={page} className="conversation worker-chat" role="region" aria-label={row.label}>
      <div className="chat-main" ref={main}>
        <div className="chathead">
          <button type="button" className="chathead-back" aria-label={"Back to " + parentTitle} title={"Back to " + parentTitle} onClick={back}>
            <ArrowLeft size={18} />
          </button>
          <WorkerMark row={row} bots={state.bots} size={32} />
          <div className="chathead-title">
            <h2>{row.label}</h2>
            <small>
              <button type="button" className="cw-crumb" onClick={back}>{parentTitle}</button>
              <span className="worker-kind">· {kindWords(row)} of {parentName}</span>
            </small>
          </div>
          <div className="chathead-tools">
            <div className="cw-specs">
              <StatusBadge row={row} />
              <span className="cw-spec-elapsed">{elapsedWords(row, now)}</span>
              <span className="cw-model-chip">{modelWords(row)}</span>
              {effort && <span className="cw-effort-tag">Reasoning: {effort}</span>}
            </div>
            <button type="button" className="chathead-icon" aria-pressed={tools} aria-label={"Tool calls, " + (detail ? toolSteps.length : row.steps)} title="Tool calls" onClick={() => setTools(!tools)}>
              <Wrench size={17} />
            </button>
            {siblings.length > 1 && <AgentsMenu row={row} rows={siblings} parentTitle={parentTitle} back={back} open={open} />}
            {row.stoppable && working && teamCan(state, "chats", "control") && (
              <button type="button" className="secondary danger" disabled={stopping === row.id} onClick={() => void stop(row, parentName)}>
                <Square size={13} aria-hidden="true" />
                {stopping === row.id ? "Stopping…" : "Stop"}
              </button>
            )}
          </div>
        </div>
        <div className="messages-wrap">
          <div className="messages" ref={scroller} onScroll={(event) => {
            const el = event.currentTarget;
            atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}>
            <div className="chat-column">
              {error && <p role="alert" className="cw-error">{error}</p>}
              {failed && (
                <div role="alert" className="cw-retry-bar">
                  <span className="cw-error">{failed}</span>
                  <button type="button" className="secondary" onClick={retry}>Retry</button>
                </div>
              )}
              {detail === undefined && !failed && <LoadingGrid label="Loading" />}
              {detail === null && <p className="worker-ended stopped" role="status">This worker's record is gone.</p>}
              {tools ? (
                <section aria-label="Tool calls">
                  <button type="button" className="cw-crumb cw-back" onClick={() => setTools(false)}>
                    <ArrowLeft size={14} aria-hidden="true" />
                    Conversation
                  </button>
                  <ol className="cw-log worker-tools">
                    {toolSteps.map((step) => <WorkerStepCard key={step.id} step={step} chatId={row.chatId} runId={row.runId} showToolBadge />)}
                    {detail && !toolSteps.length && <li className="cw-ev muted">{working ? "No tool calls yet." : "No tool calls recorded."}</li>}
                  </ol>
                </section>
              ) : (
                <>
                  {items.map(draw)}
                  {requests.map((request) => <div className="worker-request" key={request.id}><RequestPanel req={request} count={1} bot={row.label} /></div>)}
                  {detail && !items.length && !working && <p className="worker-ended stopped" role="status">Nothing was recorded for this worker.</p>}
                </>
              )}
            </div>
          </div>
        </div>
        <div className="composewrap" ref={composeArea}>
          {notice && <div className="error" role="alert">{notice}</div>}
          {canWrite ? (
            <Composer
              botId={parentBot?.id ?? row.botId ?? ""}
              sourceKey=""
              draft={draft}
              placeholder={workerComposerWords(row)}
              busy={working}
              steerOnly
              sending={sending}
              change={change}
              send={submit}
              canUpload={false}
              canVoice={false}
              textOnly
              noVoice
              above
              botName={row.label}
            />
          ) : row.messageable && outdated && host ? (
            <UpdateHost name={host.name} hostId={host.id} what="do this from here" />
          ) : (
            <div className="chat-typing-bar" role="status">{kindWords(row)} of {parentName} · read-only</div>
          )}
        </div>
      </div>
      {node}
    </div>
  );
}
