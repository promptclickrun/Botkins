// Updates: what lands in a chat without the person asking for it at that moment. They don't fill the
// conversation; one pill under the face counts the unseen ones and opens them. Anything that needs the
// person stays in the chat as before. The same rules on the computer and the phone.

export type UpdateKind = "bot" | "agent" | "task" | "flow" | "routine" | "alert";

export type UpdateMessage = {
  role: string;
  text?: string;
  time?: number;
  automatic?: boolean;
  taskCardId?: string;
  interim?: boolean;
  from?: { kind?: string; botId?: string; name?: string };
  handoffFrom?: { botId?: string; name?: string };
  botId?: string;
  projectCard?: { kind: string; state: string; title: string; botId?: string; summary?: string; needsYou?: boolean };
  taskTitle?: string;
  taskUpdate?: boolean;
  taskResult?: { title?: string; workerName?: string; result?: string; status?: string };
  fromWorkflow?: { workflowName?: string };
  fromRoutine?: { name?: string };
  proactiveRunId?: string;
  alert?: { offer?: string; chosen?: string };
  actionCard?: { needsYou?: boolean; state?: string; title?: string };
  a2uiSurfaces?: readonly unknown[];
};

export type Update = { kind: UpdateKind; who: string; botId?: string; title: string; line: string };

const firstLine = (text = "") => text.replace(/MEDIA:\S+/g, "").split("\n").map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).find(Boolean)?.slice(0, 140) ?? "";

/** The name of a bot, or of the chat's own without an id. */
export type NameOf = (botId?: string) => string | undefined;

/** What kind of update a message is, or nothing: the person's own words and the bot's replies to them are not. */
export function updateOf(message: UpdateMessage, nameOf: NameOf = () => undefined): Update | null {
  const { taskResult, fromWorkflow, fromRoutine, projectCard } = message;
  const from = message.from ?? (message.handoffFrom && { kind: "bot", ...message.handoffFrom });
  if (message.interim || message.role === "command" || from?.kind === "guest") return null;
  const made = (kind: UpdateKind, who: string, title: string, botId?: string): Update => {
    const line = firstLine(taskResult?.result ?? message.text);
    return { kind, who, ...(botId && { botId }), title: title || line || who, line };
  };
  // A project's notice about one of its threads or tasks.
  if (projectCard) {
    const line = firstLine(projectCard.summary);
    const who = (projectCard.botId && nameOf(projectCard.botId)) || (projectCard.kind === "thread" ? "Thread" : "Task");
    return { kind: "task", who, ...(projectCard.botId && { botId: projectCard.botId }), title: projectCard.title, line };
  }
  if (taskResult) return made("task", taskResult.workerName || "Task", taskResult.title ?? "");
  if (message.role === "user") {
    if (message.taskUpdate || (message.automatic && message.taskTitle)) return made("task", from?.name || "Task Board", message.taskTitle ?? "", from?.botId);
    if (from?.kind === "bot" || from?.kind === "agent") return made(from.kind, from.name || "A bot", "", from.botId);
    return null;
  }
  if (fromWorkflow) return made("flow", fromWorkflow.workflowName || "Flow", message.actionCard?.title ?? "");
  if (fromRoutine) return made("routine", fromRoutine.name || "Routine", "");
  if (message.proactiveRunId) return made("alert", nameOf(message.botId) || "Bot", "", message.botId);
  return null;
}

const ASKS = /"component":"(Button|TextField|CheckBox|ChoicePicker|Slider|DateTimeInput|ApprovalCard|QuestionCard|OptionList|SlotGrid|CompareCards|ControlGrid|Checklist|TriageList|ActionRow|CardDeck)"/;

/** It waits on an answer or an approval, so it is never only a number in a pill. */
export function needsPerson(message: UpdateMessage): boolean {
  if (message.projectCard?.needsYou || message.projectCard?.state === "blocked" || message.taskResult?.status === "blocked") return true;
  if (message.actionCard?.needsYou && message.actionCard.state === "open") return true;
  if (message.alert?.offer && !message.alert.chosen) return true;
  return !!message.a2uiSurfaces?.length && ASKS.test(JSON.stringify(message.a2uiSurfaces));
}

/** The person's own words: the computer also writes task briefs, reviews and prompts in their place. */
const byPerson = (m: UpdateMessage) => m.role === "user" && !m.from && !m.handoffFrom && !m.automatic && !m.taskUpdate && !m.taskResult && !m.taskCardId;

/** The computer keeps how far the updates were seen; without it they stay in the conversation. */
export const CHAT_UPDATES_CAP = "chat-updates-v1";

type TuckChat = { main?: boolean; topicChannel?: unknown; projectChat?: boolean; schedules?: readonly { routine?: boolean }[] };

/** A chat whose updates are kept out of the conversation: one the person uses, not a routine's own log or two bots talking. */
export const tucksUpdates = (chat: TuckChat | undefined, messages: readonly UpdateMessage[], from: number): boolean =>
  !!chat && !chat.schedules?.some((entry) => entry.routine) &&
  (!!(chat.main || chat.topicChannel || chat.projectChat) || from > 0 || messages.some(byPerson));

/** Kept out of the conversation. What opened a chat stays in it: it is what the chat is about. */
export const isTucked = (message: UpdateMessage, index: number): boolean => index > 0 && !needsPerson(message) && !!updateOf(message);

export type Listed<M> = { message: M; index: number; update: Update };

export type ChatUpdates<M> = {
  /** Every update kept out of the loaded messages, newest first. */
  all: Listed<M>[];
  /** Those newer than what was seen. */
  unseen: Listed<M>[];
  /** Those that wait on the person, asked since they last wrote. They stay in the chat: seeing them answers nothing. */
  waiting: Listed<M>[];
  needsYou: boolean;
  /** Updates after this time are unseen. */
  since: number;
  /** What to save as seen once they are shown. */
  latest: number;
};

/**
 * `from` is the first message's place in the chat. With nothing saved as seen, what came before the
 * person last wrote counts as seen, so an old chat doesn't open with a pile.
 */
export function chatUpdates<M extends UpdateMessage>(messages: readonly M[], from: number, seenAt: number | undefined, nameOf?: NameOf): ChatUpdates<M> {
  const asked = messages.reduce((last, m) => (byPerson(m) ? Math.max(last, m.time ?? 0) : last), 0);
  const since = seenAt ?? asked;
  const all: Listed<M>[] = [];
  const waiting: Listed<M>[] = [];
  let latest = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const update = updateOf(message, nameOf);
    if (!update) continue;
    const at = message.time ?? 0;
    latest = Math.max(latest, at);
    if (needsPerson(message)) {
      if (at > asked) waiting.push({ message, index: from + i, update });
    } else if (from + i > 0) all.push({ message, index: from + i, update });
  }
  return { all, unseen: all.filter((one) => (one.message.time ?? 0) > since), waiting, needsYou: waiting.length > 0, since, latest };
}

/** Those in the chat that wait on the person, without the notice of a task that is listed itself. */
export const waitingHere = <M>(waiting: readonly Listed<M>[], tasks: readonly string[]): readonly Listed<M>[] =>
  waiting.filter((one) => !(one.update.kind === "task" && tasks.includes(one.update.title)));

/**
 * The pill under the face: "2 need you · 3 updates", and for a screen reader "2 need you, 3 updates from
 * Alfie and Glory". `news` are the updates that aren't in this chat: answers in other threads and feed entries.
 */
export function updatesLabel(unseen: readonly Listed<unknown>[], needs: number, news = 0): { text: string; spoken: string } {
  const total = unseen.length + news;
  const count = total ? total + (total === 1 ? " update" : " updates") : "";
  const need = needs ? needs + (needs === 1 ? " needs you" : " need you") : "";
  const names = news ? [] : [...new Set(unseen.map((one) => one.update.who))];
  const who = names.length > 3 ? names.slice(0, 2).join(", ") + " and " + (names.length - 2) + " others" : names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names.at(-1) : names[0];
  return { text: [need, count].filter(Boolean).join(" · "), spoken: [need, count + (who ? " from " + who : "")].filter(Boolean).join(", ") };
}
