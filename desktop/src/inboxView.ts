import { desktopCarouselRef, parseScopedBotId } from "./botRowOrder.ts";
import { memberTeam, teamCan } from "./teamAccess.ts";
import { allowed } from "./shared/teamRoles.ts";
import type { InboxRow } from "./inboxQueue";
import type { Bot, Chat, State } from "./types";

// A new selection invalidates pending opens and request drafts, but not saved preferences.
export function inboxViewer(state: State) {
  return JSON.stringify([state.profile?.profile?.profileId, memberTeam(state)?.me.memberId ?? "owner"]);
}

export function inboxSession(state: State) {
  const { remote } = state;
  return JSON.stringify([inboxViewer(state), remote?.localServerId, remote?.using?.id, remote?.unified, remote?.selection]);
}

/** A thread can be on a computer without Main chat support. Recheck the viewer on
 * that computer, not the primary computer's pin list, while the sheet is open. */
export function inboxThreadSession(state: State, chat: Chat) {
  const { remote } = state;
  const other = remote?.unified && chat.hostId && chat.hostId !== "local" ? chat.hostId : undefined;
  const host = other ? remote?.unifiedHosts?.find(h => h.id === other) : remote?.using;
  if ((other && !host) || (host && host.state !== "online")) return;
  const member = other ? state.inboxMembers?.[other] : undefined;
  const viewer = other ? member?.memberId : memberTeam(state)?.me.memberId;
  if ((host?.member || chat.hostMember) && !viewer) return;
  if (other ? member && !allowed(member.perms, "chats", "view") : !teamCan(state, "chats")) return;
  const person = viewer ?? "owner";
  if (chat.main && (chat.createdBy ?? "owner") !== person) return;
  const bot = state.bots.find(b => b.id === chat.botId);
  if (!bot || (remote?.unified && (bot.hostId ?? "local") !== (chat.hostId ?? "local"))) return;
  return JSON.stringify([inboxSession(state), other, person, chat.id, chat.botId]);
}

/** Unified scopes chat and run IDs. Keep existing run refs, and clear only one revision of a card. */
export function updateRef(state: State, row: InboxRow) {
  const id = row.run?.id ?? row.chat?.id ?? row.key;
  const parsed = parseScopedBotId(id);
  const host = parsed?.hostId ?? row.chat?.hostId ?? row.task?.hostId ?? state.remote?.using?.id ?? "local";
  const member = state.remote?.unified && host !== "local" ? state.inboxMembers?.[host]?.memberId : memberTeam(state)?.me.memberId;
  const ref = [host === "local" ? state.remote?.localServerId ?? host : host, member ?? "owner", parsed?.rawId ?? id, row.time];
  return JSON.stringify(row.action ? [...ref, row.action.key, row.action.revision] : ref);
}

// A joined snapshot has the local role, not the chat grants of a remote team member.
// As in inboxQueue, never lend the local owner's rights to those computers.
function available(state: State, item: Bot | Chat, main = false) {
  const remote = state.remote;
  if (remote?.unified && item.hostMember) return false;
  const other = remote?.unified && item.hostId && item.hostId !== "local";
  const host = other ? remote.unifiedHosts?.find(h => h.id === item.hostId) : remote?.using;
  if (other && (!host || host.member)) return false;
  return !host || (host.state === "online" && (!main || !!host.capabilities?.includes("main-chat-v1")));
}

export function inboxMain(state: State, bot: Bot) {
  const person = memberTeam(state)?.me.memberId ?? "owner";
  return state.chats.find(c => c.main && c.botId === bot.id && (c.createdBy ?? "owner") === person &&
    (!state.remote?.unified || (c.hostId ?? "local") === (bot.hostId ?? "local")) && available(state, c));
}

export function inboxBots(state: State, order: string[] = []) {
  const visible = teamCan(state, "agents", "chat") && teamCan(state, "chats")
    ? state.bots.filter(b => !b.hidden && available(state, b)) : [];
  const create = teamCan(state, "chats", "create");
  const all = visible.filter(b => available(state, b, true) && (create || inboxMain(state, b)));
  // Each computer supplies its bots in primary-first order. Unified clears remote primary flags.
  const primary = new Map<string, Bot>();
  for (const bot of all) if (!primary.has(bot.hostId ?? "local")) primary.set(bot.hostId ?? "local", bot);
  const pins = all.filter(b => b.pinned);
  const shown = pins.length ? pins : [...primary.values()];
  const rank = new Map(order.map((ref, i) => [ref, i]));
  const position = (b: Bot) => rank.get(desktopCarouselRef(b, state)) ?? order.length;
  if (rank.size) shown.sort((a, b) => position(a) - position(b));
  return { all, shown, createWith: create ? visible : [] };
}

export function resumeChats(state: State) {
  if (!teamCan(state, "chats") || !teamCan(state, "agents", "chat")) return [];
  const bots = new Set(state.bots.filter(b => !b.hidden).map(b => b.id));
  return state.chats.filter(c => bots.has(c.botId) && available(state, c) && !c.archived && !c.hostDispatch &&
    !c.panelId && !c.job && !c.schedules?.some(s => s.routine) && (c.count ?? c.messages.length) > 0 &&
    (!c.main || (c.createdBy ?? "owner") === (memberTeam(state)?.me.memberId ?? "owner")))
    .sort((a, b) => b.time - a.time).slice(0, 3);
}
