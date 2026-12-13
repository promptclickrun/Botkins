// Agent calls in a chat: one bot called another (ask_teammate, a Task Board handoff to another bot,
// an @mention or a project chat's pick of who answers). A handoff in Later keeps its history without
// a worker row (desktop/desktop/child-work.mjs). The dividers in the chat show "Alfie called Glory"
// where it was sent and "Glory responded" where the answer came. Both dividers are drawn with the
// same ChatDivider as a model handoff (desktop/src/TurnRoute.tsx, mobile/src/features/chat/TurnRoute.tsx).
// Pure logic only: the phone imports it through a re-export.

/** A bot answering a turn because the person or the project's coordinator handed the turn to it (desktop/desktop/workspace.mjs `run.calls`). */
export type AgentCall = {
  id: string;
  /** The bot that was called. */
  botId: string;
  /** The bot that called it. Missing when a person called it (an @mention, a pick in the menu). */
  fromBotId?: string;
  /** The person who called it, when no bot did. */
  fromName?: string;
  via: "mention" | "project" | "routed";
  status: "running" | "done" | "failed" | "stopped";
  started: number;
  finished?: number;
  model?: string;
  reasoningEffort?: string;
};

type Named = { id: string; name: string };
type CallRun = {
  id: string;
  botId?: string;
  speakers?: string[];
  calls?: readonly AgentCall[];
  teamwork?: ReadonlyArray<{ id: string; botId: string; fromBotId?: string; status: string; started: number; finished?: number; remote?: { botName?: string } }>;
  taskHandoffs?: ReadonlyArray<{ id: string; botId: string; fromBotId?: string; status: string; started: number; finished?: number; stopped?: boolean }>;
};

/** One divider: `at` is where it goes in the turn's time order. `id` stays the same across reloads. */
export type CallDivider = { id: string; callId: string; at: number; edge: "called" | "ended"; text: string; live: boolean };

const nameOf = (bots: readonly Named[], id: string | undefined, fallback: string) => (id && bots.find((b) => b.id === id)?.name) || fallback;

/** The second divider's word: an answer, or how the call ended without one. */
const endWord = (status: string) => (status === "failed" ? "failed" : status === "stopped" ? "stopped" : "responded");

/** Later pauses a handoff without adding an end divider. */
const TASK_ENDED: Record<string, "done" | "failed" | "stopped"> = { done: "done", blocked: "failed", archived: "stopped" };
/** An ask ends when it is answered, failed or stopped. */
const ASK_ENDED: Record<string, "done" | "failed" | "stopped"> = { answered: "done", failed: "failed", stopped: "stopped" };

/**
 * The dividers a turn's agent calls draw in the chat, in time order: each call's "called" divider
 * at its start and, once it ended, its "responded" (or "failed", "stopped") divider at its end.
 * A call with no end time on record (an older record) gets its end divider right after its start,
 * so a reload never moves one and never draws one twice.
 */
export function callDividers(run: CallRun, bots: readonly Named[], person = "You"): CallDivider[] {
  const out: CallDivider[] = [];
  const add = (callId: string, from: string, to: string, started: number, status: string | undefined, finished: number | undefined, deferred = false) => {
    out.push({ id: callId + ":called", callId, at: started, edge: "called", text: from + " called " + to, live: !status && !deferred });
    if (status) out.push({ id: callId + ":ended", callId, at: finished ?? started, edge: "ended", text: to + " " + endWord(status), live: false });
  };
  for (const call of run.calls ?? []) {
    const to = nameOf(bots, call.botId, "A bot");
    const from = call.fromBotId ? nameOf(bots, call.fromBotId, "A bot") : call.fromName || person;
    add(call.id, from, to, call.started, call.status === "running" ? undefined : call.status, call.finished);
  }
  for (const ask of run.teamwork ?? []) {
    const to = ask.remote?.botName || nameOf(bots, ask.botId, "A teammate");
    add(ask.id, nameOf(bots, ask.fromBotId ?? run.botId, "A bot"), to, ask.started, ASK_ENDED[ask.status], ask.finished);
  }
  for (const handoff of run.taskHandoffs ?? []) {
    add(handoff.id, nameOf(bots, handoff.fromBotId ?? run.botId, "A bot"), nameOf(bots, handoff.botId, "A bot"), handoff.started, handoff.stopped ? "stopped" : TASK_ENDED[handoff.status], handoff.finished, handoff.status === "later");
  }
  // Same moment: a call's start before its end, then the order the calls were recorded in.
  return out.map((d, i) => ({ d, i })).sort((a, b) => a.d.at - b.d.at || a.i - b.i).map(({ d }) => d);
}

/** Where a divider at `at` goes among a turn's time-ordered events: after anything at the same moment that is itself a divider. */
export const dividerSlot = (events: readonly { at: number; kind?: string }[], at: number) => {
  const i = events.findIndex((event) => event.at > at || (event.at === at && event.kind !== "handoff" && event.kind !== "call"));
  return i < 0 ? events.length : i;
};

/** One line of a divider, from text another computer chose: spaces folded, and cut short by letter, so a long name never pushes the bot it wrote to off the line. */
const clipLine = (text: string | undefined, most: number) => {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  const letters = [...clean];
  return letters.length > most ? letters.slice(0, most - 1).join("").trimEnd() + "…" : clean;
};

/** Who sent a message into this chat: a bot (an older record may carry no `kind`), or an agent outside Botkins. */
export type IncomingFrom =
  | { kind?: "bot"; botId: string; name?: string; hostName?: string }
  | { kind: "agent"; agentId: string; name?: string; source?: string; emoji?: string; hostName?: string };

/**
 * The divider over a message nobody typed into this chat. Another bot (a teammate's ask, a task
 * given to this chat's bot, a remote dispatch) called it: "Alfie called Glory". An agent outside
 * Botkins, writing from a terminal under the identity it set, wrote to it: "🦞 Gus (Muse) wrote
 * to Gordie", with its computer named when that is not already its own name. Its role and about
 * stay off the divider: they are for the bot, and the line has to fit. The message itself stays
 * in the chat either way.
 */
export function incomingCallLine(from: IncomingFrom, calledBotId: string | undefined, bots: readonly Named[]): string {
  const called = nameOf(bots, calledBotId, "this bot");
  if (from.kind === "agent") {
    const name = clipLine(from.name, 40) || "An agent";
    const source = clipLine(from.source, 30);
    const host = clipLine(from.hostName, 30);
    // An emoji is a mark, not a sentence: anything with a space in it, or longer than one mark
    // and its joiners, is left out rather than cut in half.
    const mark = String(from.emoji ?? "").trim();
    const emoji = mark && !/\s/.test(mark) && [...mark].length <= 8 ? mark + " " : "";
    const where = host && host.toLocaleLowerCase() !== name.toLocaleLowerCase() ? " on " + host : "";
    return emoji + name + (source ? " (" + source + ")" : "") + where + " wrote to " + called;
  }
  const sender = (from.name || nameOf(bots, from.botId, "A bot")).trim() + (from.hostName ? " on " + from.hostName : "");
  return sender + " called " + called;
}
