import { useEffect, useState, type ReactNode } from "react";
import { AudioLines, ChevronRight, CirclePause, Clock, FileText, Monitor, Plus, Smartphone } from "lucide-react";
import { BotAvatar, type AvatarState } from "./Avatar";
import { activityLabel } from "./botkins";
import { cadenceSummary, routineItems, whenLabel } from "./Routines";
import { shortTime } from "./Pages";
import { formatContextTokens } from "./shared/contextBudget";
import type { Artifact, Bot, State, Todo } from "./types";
import "./chatside.css";

/**
 * What the chat itself offers: Details shows its model, how full its context is, and its people.
 * Compact, Clear chat and Reset context are in the ⋯ menu and the Context window popup. ChatView
 * builds it, since the actions are its own.
 */
export type ChatDetails = {
  /** Explicit request from Chat options, even if another pane tab is selected. */
  onRequested?: () => void;
  /** The model and thinking level, and the way to change them. */
  model?: { label: string; badge: ReactNode; change: () => void };
  /** How full the context window is, and the popup with what fills it. */
  context?: { current: number; limit: number; percent: number; open: () => void };
  busy: boolean;
  compacting?: boolean;
  compact?: () => void;
  reset?: () => void;
  clearCanvas?: () => void;
  todos: Todo[];
  /** Who else is here, and the dialog that lists and invites them. */
  people?: { count: number; open?: () => void };
  botSettings?: () => void;
};

/** What the card's Computer control button says and does (SidePane.tsx opens the computer there). */
export type CardComputer = { name: string; state: string; ok: boolean; open: () => void; shown: boolean };

/** The newest things the bot made in this chat, for the card. The Artifacts tab has them all. */
function useMade(botId: string, chatId: string, revision: number) {
  const [items, setItems] = useState<Artifact[]>([]);
  useEffect(() => {
    let live = true;
    const list = window.botkins?.["artifacts.list"];
    if (!list) return;
    list({ botId, chatId })
      .then((page) => {
        if (live) setItems(page.items.filter((i) => i.kind !== "folder").sort((a, b) => b.time - a.time).slice(0, 3));
      })
      .catch(() => {
        if (live) setItems([]);
      });
    return () => {
      live = false;
    };
  }, [botId, chatId, revision]);
  return items;
}

/**
 * The bot's card beside a one-bot chat: who it is and what it is doing, the ways to reach it (Talk,
 * New thread, Bot page), the computer it works on, then this chat, what is coming up and what the
 * bot made here.
 */
export default function ChatSide({
  state,
  chatId,
  bot,
  face,
  openRoutines,
  openBot,
  details,
  talk,
  thread,
  computer,
  simulator,
  openMade,
}: {
  state: State;
  /** The chat the card is beside: what "Made in this chat" lists. */
  chatId?: string;
  bot: Bot;
  /** What the bot is doing now, as the header's avatar shows it. */
  face: AvatarState;
  openRoutines?: (target: { id?: string; botId?: string }) => void;
  openBot?: () => void;
  details?: ChatDetails;
  /** Starts live voice with the bot in this chat. */
  talk?: { start: () => void; on: boolean };
  /** Starts a new thread with the bot. */
  thread?: () => void;
  computer?: CardComputer;
  /** Opens a live device simulator tab in this chat's side pane. */
  simulator?: { open: () => void };
  /** Shows one of the chat's artifacts, or all of them, in the Artifacts tab. */
  openMade?: (item?: Artifact) => void;
}) {
  // Soonest first; paused and finished routines sink to the end.
  const items = routineItems(state, bot.id).sort((a, b) => (a.entry.nextAt ?? Infinity) - (b.entry.nextAt ?? Infinity));
  const d = details;
  // Alone in a chat nobody can be invited to, there is nothing to say about people.
  const people = d?.people && (d.people.count > 1 || d.people.open) ? d.people : undefined;
  const peopleWords = people && (people.count > 1 ? people.count + " people" : "Only you");
  const made = useMade(bot.id, chatId ?? "", state.artifacts?.revision ?? 0);
  const doing = activityLabel(face);
  return (
    <aside className="chat-side" aria-label="Details">
      <div className="chat-side-card">
        <div className="chat-side-bot">
          <BotAvatar bot={bot} state={face} size={76} animated />
          <span className="chat-side-who">
            <strong className="chat-side-name">{bot.name}</strong>
            {bot.role && <small>{bot.role}</small>}
            <small className={"chat-side-state " + (doing ? face : "ready")}>
              <i aria-hidden="true" />
              {doing || "Ready"}
            </small>
          </span>
        </div>
        {(talk || thread || openBot) && (
          <div className="chat-side-actions">
            {talk && (
              <button type="button" className="chat-side-act" disabled={talk.on} title={"Talk with " + bot.name + " out loud"} onClick={talk.start}>
                <AudioLines size={15} aria-hidden="true" />
                Talk
              </button>
            )}
            {thread && (
              <button type="button" className="chat-side-act" title={"Start a new thread with " + bot.name} onClick={thread}>
                <Plus size={15} aria-hidden="true" />
                New thread
              </button>
            )}
            {openBot && (
              <button type="button" className="chat-side-act chat-side-link" onClick={openBot}>
                Bot page
              </button>
            )}
          </div>
        )}
        {computer && (
          <button type="button" className="chat-side-computer" aria-pressed={computer.shown} title={"Show " + computer.name + " here"} onClick={computer.open}>
            <Monitor size={18} aria-hidden="true" />
            <span className="chat-side-computer-text">
              <span className="chat-side-computer-name">Computer control</span>
              <small className={computer.ok ? "ok" : undefined}>
                <i aria-hidden="true" />
                {computer.name} · {computer.state}
              </small>
            </span>
            <ChevronRight size={16} className="row-chevron" aria-hidden="true" />
          </button>
        )}
        {simulator && (
          <button type="button" className="chat-side-computer" title="Open a live iOS or Android simulator in this chat" onClick={simulator.open}>
            <Smartphone size={18} aria-hidden="true" />
            <span className="chat-side-computer-text">
              <span className="chat-side-computer-name">Device simulators</span>
            </span>
            <ChevronRight size={16} className="row-chevron" aria-hidden="true" />
          </button>
        )}
      </div>

      {(d?.model || d?.context || people) && (
        <section className="page-section" aria-label="This chat">
          <h3 className="group-label">This chat</h3>
          <div className="group">
            {d?.model && (
              <button
                type="button"
                className="group-row chat-side-model"
                aria-label={"Model: " + d.model.label + ". Change model and thinking"}
                title="Model and thinking"
                onClick={d.model.change}
              >
                <span className="row-main"><span className="row-title">Model</span></span>
                <span className="row-value">{d.model.badge}</span>
                <ChevronRight size={16} className="row-chevron" aria-hidden="true" />
              </button>
            )}
            {d?.context && (
              <button type="button" className="group-row chat-side-context" aria-haspopup="dialog" aria-label={"Context: " + formatContextTokens(d.context.current) + " of " + formatContextTokens(d.context.limit) + ", " + d.context.percent + "% used. Show details"} onClick={d.context.open}>
                <span className="row-main"><span className="row-title">Context</span></span>
                <span className={"row-value" + (d.context.percent >= 80 ? " high" : "")}>{formatContextTokens(d.context.current)} of {formatContextTokens(d.context.limit)} · {d.context.percent}%</span>
                <ChevronRight size={16} className="row-chevron" aria-hidden="true" />
              </button>
            )}
            {people && (people.open ? (
              <button type="button" className="group-row" aria-haspopup="dialog" aria-label={"People: " + peopleWords + ". See or invite people"} onClick={people.open}>
                <span className="row-main"><span className="row-title">People</span></span>
                <span className="row-value">{peopleWords}</span>
                <ChevronRight size={16} className="row-chevron" aria-hidden="true" />
              </button>
            ) : (
              <div className="group-row">
                <span className="row-main"><span className="row-title">People</span></span>
                <span className="row-value">{peopleWords}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {(items.length > 0 || openRoutines) && <section className="page-section chat-side-routines" aria-label="Coming up">
        <h3 className="group-label">Coming up</h3>
        <div className="group">
          {items.length ? (
            <ul>
              {items.map((i) => {
                const paused = i.entry.enabled === false;
                const body = (
                  <>
                    {paused ? <CirclePause size={16} aria-hidden="true" /> : <Clock size={16} aria-hidden="true" />}
                    <span className="row-main">
                      <strong className="row-title">{i.entry.name ?? i.entry.prompt}</strong>
                      <small className="row-sub">{paused ? "Paused" : cadenceSummary(i.entry.cadence)}</small>
                    </span>
                    {!paused && i.entry.nextAt != null && <span className="row-value chat-side-next">{whenLabel(i.entry.nextAt)}</span>}
                  </>
                );
                return (
                  <li key={i.chat.id + ":" + i.entry.id} className={paused ? "paused" : undefined}>
                    {openRoutines ? (
                      <button type="button" className="group-row" onClick={() => openRoutines({ id: i.chat.id })}>
                        {body}
                      </button>
                    ) : (
                      <div className="group-row">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <button type="button" className="group-row chat-side-none" onClick={() => openRoutines?.({ botId: bot.id })}>
              <Plus size={16} aria-hidden="true" />
              <span className="row-main"><span className="row-title">Add a flow</span></span>
            </button>
          )}
        </div>
      </section>}

      {made.length > 0 && (
        <section className="page-section chat-side-made" aria-label="Made in this chat">
          <h3 className="group-label">Made in this chat</h3>
          <div className="group">
            <ul>
              {made.map((item) => (
                <li key={item.id}>
                  <button type="button" className="group-row" title={item.name} onClick={() => openMade?.(item)}>
                    <FileText size={16} aria-hidden="true" />
                    <span className="row-main">
                      <span className="row-title">{item.name}</span>
                    </span>
                    <span className="row-value chat-side-next">{shortTime(item.time)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
          {openMade && (
            <button type="button" className="chat-side-more" onClick={() => openMade()}>
              See everything it made
            </button>
          )}
        </section>
      )}
    </aside>
  );
}
