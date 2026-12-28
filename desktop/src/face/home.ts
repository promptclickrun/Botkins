// Home follows the primary until a particular chat, task, bot or deep link was opened.
import { mainOf } from "./attention.ts";
import { primaryStatus, type KeptPrimary } from "../shared/botSpace.ts";
import { allowed } from "../shared/teamRoles.ts";
import { teamCan } from "../teamAccess.ts";
import type { Bot, State } from "../types";

function secondary(state: State, bot: Bot) {
  return state.remote?.unified && bot.hostId && bot.hostId !== "local" ? bot.hostId : undefined;
}

// The primary belongs to this computer in a unified window. Preserve the saved
// order of everything else and never reintroduce a bot omitted by the roster.
export function hostPrimary(state: State) {
  return state.bots.find(bot => !bot.hidden && !secondary(state, bot));
}

export function primaryFirst(state: State, ordered: Bot[]) {
  const first = hostPrimary(state);
  const index = first ? ordered.findIndex(bot => bot.id === first.id) : -1;
  return index <= 0 ? ordered : [ordered[index], ...ordered.slice(0, index), ...ordered.slice(index + 1)];
}

// A member on another computer never inherits the local owner's permissions.
export function sidebarCanOpen(state: State, bot: Bot) {
  if (bot.hidden) return false;
  const other = secondary(state, bot);
  if (!other) return teamCan(state, "agents") && teamCan(state, "chats");
  const host = state.remote?.unifiedHosts?.find(host => host.id === other);
  if (!host || host.state === "revoked") return false;
  const role = state.inboxMembers?.[other];
  if (host.member && !allowed(role?.perms, "chats", "view")) return false;
  if (host.state === "online" && (!host.member || allowed(role?.perms, "chats", "create"))) return true;
  return !!mainOf(state, bot);
}

export function homeMain(state: State, primary: Bot | undefined, kept: KeptPrimary | null) {
  const mode = state.settings.appearance.homeScreen;
  if (mode === "faces" || mode === "bots" || !primary || secondary(state, primary) || !sidebarCanOpen(state, primary)) return;
  // Missing and unreachable primaries both need the existing notice and a choice of replacement.
  if (primaryStatus(kept, state.bots).kind !== "ok") return;
  const main = mainOf(state, primary);
  if (main) return { botId: primary.id, chatId: main.id };
  // A read-only member or an older/offline computer can still use the roster. Never create
  // an ordinary chat as a substitute, or silently use a different person's Main.
  const target = state.remote?.using;
  if (target && (target.state !== "online" || !target.capabilities?.includes("main-chat-v1"))) return;
  if (teamCan(state, "chats", "create")) return { botId: primary.id, chatId: "" };
}
