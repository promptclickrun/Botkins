// What waits on the person, bot by bot (Face spec pages 7, 28 and 40). Home's bands, the item at the
// top of Main, the profile and notifications all read this one list, so they can't disagree.
//
// It holds references, never copies: every item carries the id of the request, task, run, chat or feed
// entry it stands for, and answering, reading or clearing acts on that id. When the original goes, the
// item goes everywhere. What needs a decision comes from the same rules as Inbox (inboxDecisions.ts).
//
// Everything has a bot. Work with no bot, or with one that isn't on Home (hidden or deleted), goes to
// the first bot of its own computer, and failing that to the primary.
//
// What the person put aside on this device (shared/dismissals.ts) is left out here, before anything is
// listed or counted, so no band, list or number can still show it.
import { decisionAccess, decisionItems, decisionRef, isOptionalCard, type InboxAction } from "./inboxDecisions.ts";
import { faceStatus, homePose, type FaceActivity, type FaceStatus } from "./face.ts";
import { inboxDay } from "./inboxUpdates.ts";

export type AttentionKind =
  | "approval" | "question" | "form" | "secure" | "card" | "connection" | "review" | "workflow"
  | "failure" | "answer" | "update";
/** In the order they are shown: what needs an answer, what went wrong, what is new, what is only nice to know. */
export type AttentionGroup = "decision" | "failure" | "answer" | "update";
const GROUPS: AttentionGroup[] = ["decision", "failure", "answer", "update"];

type Hosted = { id: string; hostId?: string; hostMember?: boolean; hostName?: string };
type Decisions = Parameters<typeof decisionItems>[0];
type RequestLike = NonNullable<Decisions["requests"]>[number] & { hostName?: string; botId?: string; title: string };
type TaskLike = NonNullable<Decisions["tasks"]>[number] & { hostName?: string; botId?: string | null; title: string; chatId?: string | null; threadChatId?: string | null; problem?: string | null };
type WorkflowLike = NonNullable<Decisions["workflowRuns"]>[number] & { hostName?: string; workflowName: string };
type ChatLike = Hosted & {
  botId: string; title: string; time: number; unread?: boolean; archived?: boolean; panelId?: string | null; completedAt?: number;
  inboxActions?: InboxAction[]; schedules?: readonly { routine?: boolean; notify?: boolean; deliver?: { to: string } }[] | null;
};
type RunLike = { id: string; chatId: string; time: number; finished?: number; status: string; detail?: string };
type BoardLike = Hosted & { botId: string; kind: string; status: string; read: boolean; title: string; createdAt: number; snoozedUntil?: number; expiresAt?: number; source?: string };

export type AttentionItem<R = RequestLike, T = TaskLike, W = WorkflowLike, C = ChatLike, B = BoardLike> = {
  /** The same for this decision wherever it is shown, and never reused for another. */
  key: string;
  /** A decision's identity, down to the round of it (decisionRef): what a dismissal keeps. News has none; it is read. */
  ref?: string;
  kind: AttentionKind;
  group: AttentionGroup;
  /** The bot whose band and Main carry it. */
  botId: string;
  /** The thread it is in. A flow's approval and a feed entry have none. */
  chatId?: string;
  requestId?: string;
  /** The task, flow run, card or feed entry. */
  itemId?: string;
  /** The message it sits at, for a card in a thread. */
  at?: number;
  time: number;
  title: string;
  detail?: string;
  hostName?: string;
  /** Its computer is away: shown, and answerable once it is back. */
  offline?: true;
  /** Asked before today and still holding up its turn. Inbox drops it at midnight; here it stays, after today's. */
  earlier?: true;
  request?: R; task?: T; workflow?: W; chat?: C; entry?: B;
};

/**
 * What the viewer may do on an item's computer. Here `live` says their identity and role there are known,
 * so nothing is offered to a member whose role hasn't arrived. `offline` is separate: what the computer
 * asked before it went away is still shown.
 */
export type AttentionViewer = ReturnType<typeof decisionAccess> & { viewChats?: boolean; offline?: boolean };

export type AttentionSource<R, T, W, C, B> = {
  /** The bots on Home, in the person's order. The first is the primary. */
  bots: readonly { id: string; hostId?: string }[];
  requests?: readonly R[]; tasks?: readonly T[]; workflowRuns?: readonly W[]; chats?: readonly C[];
  runs?: readonly RunLike[]; board?: readonly B[];
};

const always = { start: 0, end: Infinity, includes: () => true };
const failed = (run?: RunLike) => !!run && (run.status === "Needs you" || /^(failed|error)$/i.test(run.status));
const requestKind = (kind: string): AttentionKind => (kind === "permission" ? "approval" : kind === "secure" || kind === "form" ? kind : "question");
const cardKind = (action: InboxAction): AttentionKind => (isOptionalCard(action) || action.kind === "action" ? "card" : action.kind);

/** Everything that waits, by bot. `access` is what the viewer may do on an item's computer; undefined when that isn't known. */
export function buildAttention<R extends RequestLike, T extends TaskLike, W extends WorkflowLike, C extends ChatLike, B extends BoardLike>(
  source: AttentionSource<R, T, W, C, B>,
  access: (id: string, source: { hostId?: string }) => AttentionViewer | undefined,
  now = Date.now(),
  /** Whether the person put this decision aside on this device, by its `ref`. */
  hides?: (ref: string) => boolean,
) {
  type Item = AttentionItem<R, T, W, C, B>;
  const { bots, chats = [] } = source;
  const shown = new Map(bots.map((bot) => [bot.id, bot]));
  const chatById = new Map(chats.map((chat) => [chat.id, chat]));
  const owner = (hostId: string | undefined, ...ids: (string | null | undefined)[]) =>
    ids.find((id) => id && shown.has(id)) ?? bots.find((bot) => bot.hostId === hostId)?.id ?? bots[0]?.id ?? "";
  const place = (id: string, item: Hosted) => ({
    ...(item.hostName && { hostName: item.hostName }),
    ...(access(id, item)?.offline && { offline: true as const }),
  });

  const items: Item[] = [];
  const dismissed: Item[] = [];
  const add = (decision: ReturnType<typeof decisionItems<R, T, W, C>>[number], earlier?: true) => {
    const ref = decisionRef(decision);
    const list = hides?.(ref) ? dismissed : items;
    const base = { key: decision.key, ref, time: decision.time, ...(earlier && { earlier }) };
    if ("request" in decision) {
      const { request } = decision;
      const chat = chatById.get(request.chatId);
      list.push({ ...base, ...place(request.id, request), kind: requestKind(request.kind), group: "decision", botId: owner(request.hostId, request.botId, chat?.botId),
        chatId: request.nodeJob ? undefined : request.chatId, requestId: request.id, title: request.title, request, chat });
    } else if ("run" in decision) {
      const { run, label } = decision;
      list.push({ ...base, ...place(run.id, run), kind: "workflow", group: "decision", botId: owner(run.hostId), itemId: run.id, title: label || run.workflowName, detail: run.workflowName, workflow: run });
    } else if ("action" in decision) {
      const { action, chat, summary } = decision;
      // A routine that posts its result in a chat posts its cards with it, and they are answered there. The
      // original, in the routine's own chat, is not a second one. A connection isn't posted.
      if (action.kind !== "connection" && chat.schedules?.some((entry) => entry.routine && entry.deliver?.to === "chat")) return;
      list.push({ ...base, ...place(chat.id, chat), kind: cardKind(action), group: isOptionalCard(action) ? "update" : "decision", botId: owner(chat.hostId, chat.botId),
        chatId: chat.id, itemId: action.key, at: action.at, title: summary, chat });
    } else {
      const { task, summary } = decision;
      const blocked = task.status === "blocked" && !task.gate;
      const chatId = task.chatId ?? task.threadChatId ?? undefined;
      list.push({ ...base, ...place(task.id, task), kind: blocked ? "failure" : "review", group: blocked ? "failure" : "decision", botId: owner(task.hostId, task.botId),
        chatId, itemId: task.id, title: task.title, detail: (blocked && task.problem) || summary, task });
    }
  };
  const today = decisionItems<R, T, W, C>(source, access, now);
  for (const decision of today) add(decision);
  // Inbox lets go of a question at midnight. A request or a flow that still holds up its work stays in reach here.
  const listed = new Set(today.map((decision) => decision.key));
  for (const decision of decisionItems<R, T, W, C>({ requests: source.requests, workflowRuns: source.workflowRuns }, access, now, always))
    if (!listed.has(decision.key)) add(decision, true);

  // An unread thread is one item: its open decision if it has one, else what went wrong, else the answer.
  const told = new Set(items.map((item) => item.chatId));
  // One whose decision was put aside has nothing new either, until a later turn.
  const aside = new Map<string | undefined, number>();
  for (const { chatId, time } of dismissed) aside.set(chatId, Math.max(time, aside.get(chatId) ?? 0));
  const latest = new Map<string, RunLike>();
  for (const run of source.runs ?? []) if (run.time > (latest.get(run.chatId)?.time ?? -1)) latest.set(run.chatId, run);
  for (const chat of chats) {
    if (!chat.unread || chat.archived || chat.panelId || told.has(chat.id)) continue;
    const run = latest.get(chat.id);
    if (aside.has(chat.id) && !(run && run.time > aside.get(chat.id)!)) continue;
    const flow = chat.schedules?.find((entry) => entry.routine);
    const kind = failed(run) || (flow && run?.status === "Interrupted") ? "failure" : "answer";
    // A flow's results live with the flow. Only one that went wrong comes to its bot, unless it was made quiet.
    if (flow && (kind === "answer" || flow.notify === false)) continue;
    const who = access(chat.id, chat);
    if (!who?.live || who.viewChats === false) continue;
    items.push({ key: JSON.stringify([who.hostId ?? "local", who.personId, "chat", chat.id]), kind, group: kind, botId: owner(chat.hostId, chat.botId), chatId: chat.id,
      time: chat.completedAt ?? chat.time, title: chat.title, ...(kind === "failure" && run?.detail && { detail: run.detail }), ...place(chat.id, chat), chat });
  }
  const day = inboxDay(now);
  for (const entry of source.board ?? []) {
    if (entry.kind !== "feed" || entry.status !== "open" || entry.read || !day.includes(entry.createdAt) || (entry.snoozedUntil ?? 0) > now || (entry.expiresAt ?? Infinity) <= now) continue;
    const who = access(entry.id, entry);
    if (!who?.live || !who.work) continue;
    items.push({ key: JSON.stringify([who.hostId ?? "local", who.personId, "feed", entry.id]), kind: "update", group: "update", botId: owner(entry.hostId, entry.botId), itemId: entry.id,
      time: entry.createdAt, title: entry.title, ...place(entry.id, entry), entry });
  }

  const due = (item: Item) => item.request?.expiresAt ?? Infinity;
  items.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || Number(!!a.earlier) - Number(!!b.earlier)
    // What runs out first, then what has waited longest. News is newest first.
    || (a.group === "decision" ? (due(a) === due(b) ? a.time - b.time : due(a) - due(b)) : b.time - a.time));
  const byBot = new Map<string, Item[]>();
  for (const item of items) {
    const list = byBot.get(item.botId);
    if (list) list.push(item);
    else byBot.set(item.botId, [item]);
  }
  const none: Item[] = [];
  return {
    all: items, attentionFor: (botId: string): Item[] => byBot.get(botId) ?? none,
    /** What "Restore dismissed" brings back: all of it, or one bot's ("" for what no bot carries). */
    dismissed, dismissedFor: (botId: string): Item[] => dismissed.length ? dismissed.filter((item) => item.botId === botId) : none,
  };
}

/** How much waits for one bot. Equal amounts are the same object, so a memoized band stays still. */
export type AttentionCount = Readonly<Record<AttentionGroup, number>>;
const counts = new Map<string, AttentionCount>();
export function countAttention(items: readonly Pick<AttentionItem, "group">[]): AttentionCount {
  const count = { decision: 0, failure: 0, answer: 0, update: 0 };
  for (const item of items) count[item.group]++;
  const key = Object.values(count).join();
  let held = counts.get(key);
  if (!held) counts.set(key, held = Object.freeze(count));
  return held;
}

/** A band's state and pose. A decision outranks work, and work outranks what went wrong or is new (shared/face.ts). */
export function attentionStatus(activity: FaceActivity, count: AttentionCount, lastActive: number | undefined, now: number): { status: FaceStatus; pose: FaceActivity } {
  if (count.decision) return { status: { label: "Needs you", tone: "needs" }, pose: activity === "needs-input" ? activity : "waiting" };
  // The activity can still say "waiting" for a request this person can't answer: that isn't theirs to act on.
  const doing = activity === "waiting" || activity === "needs-input" ? "pending" : activity;
  const status = faceStatus(doing, count.answer, lastActive, now);
  if (status.tone === "busy") return { status, pose: doing };
  if (count.failure) return { status: { label: "Something went wrong", tone: "needs" }, pose: "error" };
  if (status.tone !== "answer" && count.update) return { status: { label: count.update === 1 ? "Has an update" : count.update + " updates", tone: "answer" }, pose: doing };
  return { status, pose: homePose(doing, status) };
}

/** What Main lists at its top: everything of the bot's except what Main's own transcript already shows. A task isn't in it. */
export const elsewhere = <I extends { chatId?: string; task?: unknown }>(items: readonly I[], mainId: string | undefined) =>
  items.filter((item) => !!item.task || !item.chatId || item.chatId !== mainId);

/**
 * The requests no bot on Home carries, such as a Node host's own when it shows no bots: the window asks these itself.
 * With every bot hidden that includes a chat's request, unless its chat is open and shows it.
 */
export function uncarried<R extends { id: string; chatId: string; nodeJob?: unknown }>(
  requests: readonly R[], items: readonly Pick<AttentionItem, "requestId" | "botId">[], known: (chatId: string) => boolean, open?: string,
  dismissed: readonly Pick<AttentionItem, "requestId">[] = [],
): R[] {
  const owners = new Map(items.map((item) => [item.requestId, item.botId]));
  const aside = new Set(dismissed.map((item) => item.requestId));
  return requests.filter((request) => {
    if (owners.get(request.id) || aside.has(request.id)) return false;
    if (request.nodeJob || !known(request.chatId)) return true;
    // One this person can't answer has no item, and stays in its chat.
    return owners.has(request.id) && request.chatId !== open;
  });
}

/** For the primary's Main: the other bots that need the person, in roster order. Each points at that bot, and copies nothing. */
export function waitingBots(attentionFor: (botId: string) => readonly Pick<AttentionItem, "group">[], bots: readonly { id: string }[], botId: string) {
  if (bots[0]?.id !== botId) return [];
  return bots.slice(1).flatMap(({ id }) => {
    const { decision, failure } = countAttention(attentionFor(id));
    return decision + failure ? [{ botId: id, count: decision + failure }] : [];
  });
}

const NAMES: Record<AttentionKind, string> = {
  approval: "Needs approval", question: "Has a question", form: "Needs some details", secure: "Needs a secure input", card: "Has something to review",
  connection: "Needs an app reconnected", review: "Ready for review", workflow: "Flow needs approval", failure: "Went wrong", answer: "New answer", update: "Update",
};
export const attentionName = (item: Pick<AttentionItem, "kind">) => NAMES[item.kind];

const fromRoutine = ({ chat, entry }: Pick<AttentionItem, "chat" | "entry">) => !!entry?.source || !!chat?.schedules?.some((one) => one.routine);

/** What the pill under a bot's face counts besides the chat's own updates. With `routines` off (this device's notification setting) their news is listed but not counted. */
export type WaitingCount = { needs: number; news: number };
export function waitingCount(items: readonly Pick<AttentionItem, "group" | "chat" | "entry">[], others: readonly { count: number }[], routines = true): WaitingCount {
  const { decision, failure, answer, update } = countAttention(routines ? items : items.filter((item) => item.group !== "update" || !fromRoutine(item)));
  return { needs: others.reduce((sum, other) => sum + other.count, decision + failure), news: answer + update };
}
export const NOTHING_WAITS: WaitingCount = { needs: 0, news: 0 };
