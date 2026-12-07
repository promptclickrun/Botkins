// Agent calls in a chat: one bot called another (ask_teammate, a Task Board handoff to another bot,
// an @mention or a project chat's pick of who answers). Each call is a row in the chat's Workers
// notch (desktop/desktop/child-work.mjs) and two dividers in the chat history: "Alfie called Glory"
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

/** A task handoff ends when the task is done, blocked or put away; until then it still works. */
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
  const add = (callId: string, from: string, to: string, started: number, status: string | undefined, finished: number | undefined) => {
    out.push({ id: callId + ":called", callId, at: started, edge: "called", text: from + " called " + to, live: !status });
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
    add(handoff.id, nameOf(bots, handoff.fromBotId ?? run.botId, "A bot"), nameOf(bots, handoff.botId, "A bot"), handoff.started, handoff.stopped ? "stopped" : TASK_ENDED[handoff.status], handoff.finished);
  }
  // Same moment: a call's start before its end, then the order the calls were recorded in.
  return out.map((d, i) => ({ d, i })).sort((a, b) => a.d.at - b.d.at || a.i - b.i).map(({ d }) => d);
}

/** Where a divider at `at` goes among a turn's time-ordered events: after anything at the same moment that is itself a divider. */
export const dividerSlot = (events: readonly { at: number; kind?: string }[], at: number) => {
  const i = events.findIndex((event) => event.at > at || (event.at === at && event.kind !== "handoff" && event.kind !== "call"));
  return i < 0 ? events.length : i;
};

/**
 * The divider over a message another bot sent into this chat (a teammate's ask, a task given to
 * this chat's bot, a remote dispatch): "Alfie called Glory". The message itself stays in the chat.
 */
export function incomingCallLine(
  from: { botId: string; name?: string; hostName?: string },
  calledBotId: string | undefined,
  bots: readonly Named[],
): string {
  const sender = (from.name || nameOf(bots, from.botId, "A bot")).trim() + (from.hostName ? " on " + from.hostName : "");
  return sender + " called " + nameOf(bots, calledBotId, "this bot");
}
