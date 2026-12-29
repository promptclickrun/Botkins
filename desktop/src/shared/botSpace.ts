// Bots and each bot's own space (Botkins Face spec pages 6, 7, 26 and 28), for both apps: which bot
// owns a task, a panel or a space, which groups its page shows, how the roster is searched and put in
// order, when a new primary is offered, and where every link to the old Today, Spaces, Tasks and
// Activity screens goes now. Pure: no React, DOM or native APIs.
import { effectiveAssignee, effectiveOrchestrator, effectiveReviewers, STATUS_ORDER, PRIORITY_ORDER, type TaskViewTask } from "./taskViews.ts";

/** The parts of a bot's page. `edit` is Edit bot. */
export const BOT_VIEWS = ["updates", "feed", "idea", "goal", "threads", "work", "activity", "files", "spaces", "edit"] as const;
export type BotView = (typeof BOT_VIEWS)[number];
export const isBotView = (value: unknown): value is BotView => BOT_VIEWS.includes(value as BotView);
export const VIEW_TITLES: Record<BotView, string> = {
  updates: "Updates", feed: "Feed", idea: "Ideas", goal: "Goals", threads: "Threads", work: "Work", activity: "Activity", files: "Files", spaces: "Spaces", edit: "Edit bot",
};

/* ------------------------------------------------------------------ roster */

type RosterBot = { id: string; name: string; role?: string; summary?: string; hostName?: string; hidden?: boolean; pinned?: boolean; sectionId?: string | null };

/** The bots whose name, role, About line or computer has every word of the search, in the order given. */
export function searchBots<B extends RosterBot>(bots: readonly B[], query: string): B[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...bots];
  return bots.filter((bot) => {
    const text = [bot.name, bot.role, bot.summary, bot.hostName].filter(Boolean).join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export type BotGroup<B> = { id: string; title: string; bots: B[] };

/**
 * The Bots page's groups. `ordered` is the visible roster exactly as Home shows it, primary first, so
 * both read the same way. Titles appear only once there is more than one group to tell apart.
 */
export function rosterGroups<B extends RosterBot>(ordered: readonly B[], sections: readonly { id: string; name: string }[] | undefined): BotGroup<B>[] {
  const [primary, ...others] = ordered;
  if (!primary) return [];
  const known = new Set((sections ?? []).map((section) => section.id));
  const pinned = others.filter((bot) => bot.pinned);
  const groups: BotGroup<B>[] = [
    { id: "primary", title: "Primary", bots: [primary] },
    { id: "pinned", title: "Pinned", bots: pinned },
    ...(sections ?? []).map((section) => ({ id: section.id, title: section.name, bots: others.filter((bot) => !bot.pinned && bot.sectionId === section.id) })),
    { id: "rest", title: "Other bots", bots: others.filter((bot) => !bot.pinned && !(bot.sectionId && known.has(bot.sectionId))) },
  ];
  return groups.filter((group) => group.bots.length > 0);
}

/** `ids` with `id` put before or after `target`, or null when nothing changes. */
export function placeBeside(ids: readonly string[], id: string, target: string, after: boolean): string[] | null {
  if (id === target || !ids.includes(id) || !ids.includes(target)) return null;
  const next = ids.filter((one) => one !== id);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, id);
  return next.every((one, index) => one === ids[index]) ? null : next;
}

/** One step up or down among its own group, in the whole roster's order. Null at either end, and for the primary. */
export function stepInGroup<B extends { id: string }>(ids: readonly string[], groups: readonly BotGroup<B>[], id: string, by: -1 | 1): string[] | null {
  const group = groups.find((one) => one.bots.some((bot) => bot.id === id));
  if (!group || group.id === "primary") return null;
  const neighbor = group.bots[group.bots.findIndex((bot) => bot.id === id) + by];
  return neighbor ? placeBeside(ids, id, neighbor.id, by > 0) : null;
}

/**
 * The computer's whole order after the visible roster was put in `visible`. Hidden bots keep their
 * places, and the primary stays first: a new primary is its own choice, never the result of a drag.
 */
export function wholeOrder(all: readonly { id: string }[], visible: readonly string[]): string[] {
  const shown = new Set(visible);
  const queue = all.length && shown.has(all[0].id) ? [all[0].id, ...visible.filter((id) => id !== all[0].id)] : [...visible];
  let at = 0;
  return all.map((bot) => (shown.has(bot.id) ? queue[at++] : bot.id));
}

/* ------------------------------------------------------------------ the primary bot */

export type PrimaryStatus =
  | { kind: "ok" }
  /** The bot the person had as primary is gone. `next` is who the computer put first meanwhile. */
  | { kind: "missing"; name: string; next?: string }
  /** It is on a computer that can't be reached. Nothing is replaced. */
  | { kind: "away"; name: string; computer?: string }
  /** No bot can load at all. */
  | { kind: "none" };

/** What this device last knew of the person's primary. */
export type KeptPrimary = { id: string; name: string; hostId?: string };

/**
 * One primary per person. When it was deleted or is no longer shared, the next bot is not quietly
 * promoted: a replacement is offered. An offline computer is not a missing bot.
 */
export function primaryStatus(kept: KeptPrimary | null | undefined, bots: readonly { id: string; hidden?: boolean }[], offline: readonly { id: string; name?: string }[] = []): PrimaryStatus {
  const visible = bots.filter((bot) => !bot.hidden);
  if (kept && !bots.some((bot) => bot.id === kept.id)) {
    const host = offline.find((one) => one.id === (kept.hostId ?? "local"));
    if (host) return { kind: "away", name: kept.name, ...(host.name && { computer: host.name }) };
    if (visible.length) return { kind: "missing", name: kept.name, next: visible[0].id };
  }
  return visible.length ? { kind: "ok" } : { kind: "none" };
}

/** What to keep now. A gone or unreachable primary stays kept until the person picks another. */
export function keepPrimary(kept: KeptPrimary | null | undefined, bots: readonly { id: string; name: string; hidden?: boolean; hostId?: string }[], status: PrimaryStatus): KeptPrimary | null {
  if (status.kind !== "ok") return kept ?? null;
  const [first] = bots;
  if (!first) return kept ?? null;
  if (kept && kept.id === first.id && kept.name === first.name && kept.hostId === first.hostId) return kept;
  return { id: first.id, name: first.name, ...(first.hostId && { hostId: first.hostId }) };
}

/** Who can take over from `leaving`: everyone else the person can see, in their order. */
export const replacements = <B extends { id: string; hidden?: boolean }>(bots: readonly B[], leaving: string): B[] => bots.filter((bot) => bot.id !== leaving && !bot.hidden);

/* ------------------------------------------------------------------ whose is it */

type Listed = { id: string };

/** A task's one home: the bot doing it, else the one leading, reviewing or that asked for it. */
export function taskOwner(task: TaskViewTask, bots: readonly Listed[]): string | undefined {
  const known = new Set(bots.map((bot) => bot.id));
  const actors = [effectiveAssignee(task), effectiveOrchestrator(task), ...effectiveReviewers(task)];
  const found = actors.find((actor) => actor?.kind === "bot" && known.has(actor.id));
  if (found) return found.id;
  return known.has(task.createdBy) ? task.createdBy : undefined;
}

/**
 * The tasks on a bot's page. A task no bot owns is in its channel when it has one, and otherwise on
 * the primary bot's page, so nothing is left without a home.
 */
export function botTasks<T extends TaskViewTask>(tasks: readonly T[] | undefined, bot: string, bots: readonly Listed[]): T[] {
  const primary = bots[0]?.id;
  return (tasks ?? [])
    .filter((task) => {
      if (task.status === "archived") return false;
      const owner = taskOwner(task, bots);
      return owner ? owner === bot : !task.projectId && bot === primary;
    })
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || b.updatedAt - a.updatedAt);
}

type SpaceLike = { id: string; builtin?: string; mine?: boolean; count?: number; projectId?: string; apps?: { id: string; hidden?: boolean }[]; merged?: unknown };
type PanelLike = { id: string; botId: string; hidden?: boolean; spaceId?: string };

/** Which bots have a panel in each space. */
function spaceBots(space: SpaceLike, panels: readonly PanelLike[]): Set<string> {
  const inside = new Set((space.apps ?? []).map((app) => app.id));
  return new Set(panels.filter((panel) => inside.has(panel.id) || panel.spaceId === space.id).map((panel) => panel.botId));
}

/**
 * The spaces on a bot's page: the ones holding its panels. One without a panel of any bot here (new,
 * or shared by someone else) is on the primary's page. The person's own Feed, Ideas and Goals are
 * groups of the page itself, so they are not listed again; someone else's, shared with them, are.
 */
export function botSpaces<S extends SpaceLike>(spaces: readonly S[] | undefined, panels: readonly PanelLike[] | undefined, bot: string, bots: readonly Listed[]): S[] {
  const known = new Set(bots.map((one) => one.id));
  return (spaces ?? []).filter((space) => {
    if (boardView(space)) return false;
    // The Today space every computer starts with isn't something to see until it holds a panel.
    if (space.builtin === "today" && space.mine !== false && space.count === 0) return false;
    const owners = [...spaceBots(space, panels ?? [])].filter((id) => known.has(id));
    return owners.length ? owners.includes(bot) : bot === bots[0]?.id;
  });
}

/** The group that took the place of the person's own built-in Feed, Ideas or Goals. */
const boardView = (space: SpaceLike): BotView | undefined => (space.mine === false ? undefined : ({ feed: "feed", ideas: "idea", goals: "goal" } as Record<string, BotView>)[space.builtin ?? ""]);

type CardLike = { id: string; botId: string; kind: string; status: string; read: boolean; snoozedUntil?: number; parentGoalId?: string };

/** A bot's own cards of one kind. Open ones only, unless `finished`. */
export function botCards<C extends CardLike>(board: readonly C[] | undefined, bot: string, kind?: "feed" | "idea" | "goal", now = Date.now(), finished = false): C[] {
  return (board ?? []).filter((card) => card.botId === bot && (!kind || card.kind === kind) && (finished ? card.status !== "open" : card.status === "open" && !((card.snoozedUntil ?? 0) > now)));
}

export type ThreadLike = { id: string; botId: string; botIds?: string[]; title?: string; time: number; main?: boolean; archived?: boolean; pinned?: boolean; panelId?: string; topicChannel?: unknown; projectChat?: boolean };

/** Main, panels and channel conversations have their own destinations. */
export function isBotThread(chat: ThreadLike) {
  return !chat.main && !chat.panelId && !chat.topicChannel && !chat.projectChat;
}

/**
 * A bot's threads, pinned first and then newest first. Its Main chat is the button above them, and a
 * channel or a project's own chat has a page of its own, so neither is repeated here.
 */
export function botThreads<C extends ThreadLike>(chats: readonly C[] | undefined, bot: string, { archived = false, query = "", isRoutine }: { archived?: boolean; query?: string; isRoutine?: (chat: C) => boolean } = {}): C[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return (chats ?? [])
    .filter((chat) => (chat.botId === bot || !!chat.botIds?.includes(bot)) && isBotThread(chat) && !!chat.archived === archived && !isRoutine?.(chat))
    .filter((chat) => words.every((word) => (chat.title ?? "").toLowerCase().includes(word)))
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.time - a.time);
}

/* ------------------------------------------------------------------ the page */

/** How many of each group there are. Undefined is not known yet, or not to this person: never zero. */
/** `aside`: something that needs the person was put aside today, so Updates stays for "Restore dismissed". */
export type BotCounts = Partial<Record<Exclude<BotView, "edit">, number | undefined>> & { aside?: boolean };
export type BotGroupRow = { view: Exclude<BotView, "edit">; title: string; count?: number };

/** What each group needs before it shows at all. */
export type BotSees = { board: boolean; threads: boolean; work: boolean; activity: boolean; files: boolean; spaces: boolean };

/**
 * The groups of a bot's page in order. An empty group is left out. One whose count isn't known shows
 * without a number, and one this person may not open isn't mentioned.
 */
export function botPageGroups(counts: BotCounts, sees: BotSees): BotGroupRow[] {
  const allowed: Record<Exclude<BotView, "edit">, boolean> = {
    updates: true, feed: sees.board, idea: sees.board, goal: sees.board, threads: sees.threads, work: sees.work, activity: sees.activity, files: sees.files, spaces: sees.spaces,
  };
  return BOT_VIEWS.flatMap((view) => {
    if (view === "edit" || !allowed[view] || counts[view] === 0) return [];
    // Nothing waiting is the usual state, not something to look into.
    if (view === "updates" && counts.updates === undefined && !counts.aside) return [];
    return [{ view, title: VIEW_TITLES[view], ...(counts[view] !== undefined && { count: counts[view] }) }];
  });
}

/** A computer in the view that isn't answering, so what the page shows of it may be old. */
export function offlineNote(name: string | undefined, state: string | undefined): string | undefined {
  if (state === undefined || state === "online" || state === "local") return undefined;
  const who = name || "This bot’s computer";
  return state === "connecting" || state === "idle" ? "Connecting to " + who + ". This is what was last known." : who + " is offline. This is what was last known.";
}

/* ------------------------------------------------------------------ Edit bot */

/**
 * Edit bot, in the order people use it. Each row is one place to change one thing. The apps keep their
 * own rules for who sees a row.
 */
export const EDIT_GROUPS = [
  { title: "Who it is", rows: ["look", "identity", "instructions", "personality", "voice"] },
  { title: "How it thinks", rows: ["intelligence", "memory", "learning"] },
  { title: "What it can do", rows: ["capabilities", "flows", "proactive"] },
  { title: "What it can reach", rows: ["access", "vault", "teamwork", "notifications"] },
] as const;
/** What few people change, folded at the end of the page. */
export const EDIT_MORE = ["loading", "files"] as const;
export type EditRow = (typeof EDIT_GROUPS)[number]["rows"][number] | (typeof EDIT_MORE)[number];
export const EDIT_TITLES: Record<EditRow, string> = {
  look: "Character and palette", identity: "Name and role", personality: "Personality", voice: "Voice", instructions: "Instructions",
  intelligence: "Intelligence", memory: "Memory", files: "Profile files", learning: "Self-improvement",
  capabilities: "Capabilities", flows: "Flows", proactive: "Proactive", loading: "Tool loading",
  access: "Channel access", vault: "Credential Vault", teamwork: "Teamwork", notifications: "Notifications",
};

/* ------------------------------------------------------------------ old links */

/** A link, notification or saved place from before Face. */
export type OldLink =
  | { kind: "today" | "spaces" | "files" }
  | { kind: "feed" | "ideas" | "goals" }
  | { kind: "tasks"; taskId?: string; projectId?: string }
  | { kind: "activity"; runId?: string }
  | { kind: "card"; id: string }
  | { kind: "space"; id: string; panel?: string };

/** Where it goes now: a bot's page, the item itself when it has its own page, or its channel. */
export type NewPlace =
  | { to: "bot"; botId: string; view: BotView; itemId?: string }
  | { to: "space"; spaceId: string; panel?: string; botId?: string }
  | { to: "channel"; projectId: string; taskId?: string };

export type LinkData = {
  bots: readonly Listed[];
  tasks?: readonly TaskViewTask[];
  board?: readonly CardLike[];
  runs?: readonly { id: string; chatId: string }[];
  chats?: readonly { id: string; botId: string }[];
  spaces?: readonly SpaceLike[];
  panels?: readonly PanelLike[];
};

/**
 * Where an old link opens. An item goes to its owner with the item open. A list with no item goes to
 * the primary bot. Null when the thing isn't here (deleted, or not for this person): the caller then
 * says so rather than showing an unrelated page.
 */
export function placeForOldLink(link: OldLink, data: LinkData): NewPlace | null {
  const primary = data.bots[0]?.id;
  const list = (view: BotView): NewPlace | null => (primary ? { to: "bot", botId: primary, view } : null);
  const known = (id: string | undefined) => (id && data.bots.some((bot) => bot.id === id) ? id : undefined);
  switch (link.kind) {
    case "today":
    case "feed":
      return list("feed");
    case "ideas":
      return list("idea");
    case "goals":
      return list("goal");
    case "spaces":
      return list("spaces");
    case "files":
      return list("files");
    case "tasks": {
      if (!link.taskId) return link.projectId ? { to: "channel", projectId: link.projectId } : list("work");
      const task = data.tasks?.find((one) => one.id === link.taskId);
      if (!task) return null;
      const owner = taskOwner(task, data.bots) ?? (task.projectId ? undefined : primary);
      if (owner) return { to: "bot", botId: owner, view: "work", itemId: task.id };
      return task.projectId ? { to: "channel", projectId: task.projectId, taskId: task.id } : null;
    }
    case "activity": {
      if (!link.runId) return list("activity");
      const run = data.runs?.find((one) => one.id === link.runId);
      const owner = known(data.chats?.find((chat) => chat.id === run?.chatId)?.botId);
      return run && owner ? { to: "bot", botId: owner, view: "activity", itemId: run.id } : null;
    }
    case "card": {
      const card = data.board?.find((one) => one.id === link.id);
      const owner = known(card?.botId);
      return card && owner && isBotView(card.kind) ? { to: "bot", botId: owner, view: card.kind, itemId: card.id } : null;
    }
    case "space": {
      const space = data.spaces?.find((one) => one.id === link.id || one.builtin === link.id);
      if (!space) return null;
      const board = boardView(space);
      if (board) return list(board);
      const owner = [...spaceBots(space, data.panels ?? [])].find(known) ?? primary;
      return { to: "space", spaceId: space.id, ...(link.panel && { panel: link.panel }), ...(owner && { botId: owner }) };
    }
  }
}
