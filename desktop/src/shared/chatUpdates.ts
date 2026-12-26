// Updates: what lands in a chat without the person asking for it at that moment. They don't fill the
// conversation; one pill under the face counts the unseen ones and opens them. Anything that needs the
// person stays in the chat. `isTucked` decides which, so a message is in the chat or in the pill, never
// in both. The same rules on the computer and the phone.

export type UpdateKind = "bot" | "agent" | "task" | "flow" | "routine" | "alert";

export type UpdateMessage = {
  role: string;
  text?: string;
  time?: number;
  automatic?: boolean;
  runId?: string;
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

/** Saved and live posts carry the same source. A flow's approval is a separate kind of notice. */
export function deliveryName(message: UpdateMessage): string | undefined {
  if (message.role !== "assistant" || message.taskResult || message.projectCard) return;
  if (message.fromWorkflow && !message.actionCard?.needsYou) return message.fromWorkflow.workflowName?.trim() || "Flow";
  if (message.fromRoutine) return message.fromRoutine.name?.trim() || "Routine";
}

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

/** The person already dealt with it in the chat, so it is not news to them. */
const answered = (message: UpdateMessage) => !!message.alert?.chosen || (!!message.actionCard?.needsYou && message.actionCard.state !== "open");

/** The person's own words: the computer also writes task briefs, reviews and prompts in their place. */
const byPerson = (m: UpdateMessage) => m.role === "user" && !m.from && !m.handoffFrom && !m.automatic && !m.taskUpdate && !m.taskResult && !m.taskCardId;

/** The computer keeps how far the updates were seen; without it they stay in the conversation. */
export const CHAT_UPDATES_CAP = "chat-updates-v1";

type TuckChat = { main?: boolean; topicChannel?: unknown; projectChat?: boolean; schedules?: readonly { routine?: boolean }[] };

/** A chat whose updates are kept out of the conversation: one the person uses, not a routine's own log or two bots talking. */
export const tucksUpdates = (chat: TuckChat | undefined, messages: readonly UpdateMessage[], from: number): boolean =>
  !!chat && !chat.schedules?.some((entry) => entry.routine) &&
  (!!(chat.main || chat.topicChannel || chat.projectChat) || from > 0 || messages.some(byPerson));

/** Whether a turn is one of this chat's own that the app holds. */
export type TurnHere = (runId: string) => boolean;

/**
 * Kept out of the conversation, and so in the pill. What opened a chat stays in it: it is what the chat is
 * about. So does the reply of a turn here, which carries that turn's work and cards. A project's notice
 * is only filed under a turn. Routine deliveries and flow posts belong in the destination chat,
 * even in saved history. A flow's approval still goes under Earlier once answered.
 */
export function isTucked(message: UpdateMessage, index: number, turnHere?: TurnHere): boolean {
  if (index <= 0 || deliveryName(message) || !updateOf(message)) return false;
  if (message.role === "assistant" && !message.projectCard && message.runId && turnHere?.(message.runId)) return false;
  return !needsPerson(message);
}

/** `quiet`: it can be read in the panel, but adds nothing to the pill. */
export type Listed<M> = { message: M; index: number; update: Update; quiet: boolean };

export type ChatUpdates<M> = {
  /** Every update kept out of the loaded messages, newest first. */
  all: Listed<M>[];
  /** Those the pill counts: newer than what was seen, and not quiet. */
  unseen: Listed<M>[];
  /** Updates after this time are unseen. */
  since: number;
  /** What to save as seen once they are shown. */
  latest: number;
};

/** What the panel lists, of what came after `since`: the news, then what was quiet, under Earlier. */
export function panelUpdates<M>(all: readonly Listed<M>[], since: number): { fresh: Listed<M>[]; earlier: Listed<M>[] } {
  const newer = all.filter((one) => ((one.message as UpdateMessage).time ?? 0) > since);
  return { fresh: newer.filter((one) => !one.quiet), earlier: newer.filter((one) => one.quiet) };
}

/**
 * `from` is the first message's place in the chat. With nothing saved as seen, what came before the
 * person last wrote counts as seen, so an old chat doesn't open with a pile. `routines` is this device's
 * Routines notification setting: off, a routine's messages are quiet.
 */
export function chatUpdates<M extends UpdateMessage>(messages: readonly M[], from: number, seenAt: number | undefined,
  { nameOf, turnHere, routines = true }: { nameOf?: NameOf; turnHere?: TurnHere; routines?: boolean } = {}): ChatUpdates<M> {
  const asked = messages.reduce((last, m) => (byPerson(m) ? Math.max(last, m.time ?? 0) : last), 0);
  const since = seenAt ?? asked;
  const all: Listed<M>[] = [];
  let latest = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const update = updateOf(message, nameOf);
    if (!update) continue;
    latest = Math.max(latest, message.time ?? 0);
    if (isTucked(message, from + i, turnHere)) all.push({ message, index: from + i, update, quiet: answered(message) || (!routines && update.kind === "routine") });
  }
  return { all, unseen: panelUpdates(all, since).fresh, since, latest };
}

/**
 * The pill under the face: "2 need you · 3 updates", and for a screen reader "2 need you, 3 updates from
 * Alfie and Glory". `needs` and `news` are outside this chat (faceAttention.ts): what it asks itself is in it.
 */
export function updatesLabel(unseen: readonly Listed<unknown>[], needs: number, news = 0): { text: string; spoken: string } {
  const total = unseen.length + news;
  const count = total ? total + (total === 1 ? " update" : " updates") : "";
  const need = needs ? needs + (needs === 1 ? " needs you" : " need you") : "";
  const names = news ? [] : [...new Set(unseen.map((one) => one.update.who))];
  const who = names.length > 3 ? names.slice(0, 2).join(", ") + " and " + (names.length - 2) + " others" : names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names.at(-1) : names[0];
  return { text: [need, count].filter(Boolean).join(" · "), spoken: [need, count + (who ? " from " + who : "")].filter(Boolean).join(", ") };
}
