import type { AppState } from "./store";
import { parseScopedId } from "./unified";

let primaryMain: { from: unknown[]; id: string | undefined } | undefined;

/**
 * The person's Main chat with the primary computer's primary bot. Its unread mark belongs to
 * Home, so Threads leaves it out. A store selector: it looks again only when its sources change.
 */
export function primaryMainChatId(state: AppState): string | undefined {
  const { bots, chats, meta } = state.parts;
  const from = [bots, chats, meta, state.pairing, state.unified, state.unifiedHosts];
  if (primaryMain?.from.every((value, index) => value === from[index])) return primaryMain.id;
  const bot = bots?.find(b => !b.hidden && !parseScopedId(b.id));
  // In unified view the merged meta can belong to another computer.
  const member = state.unified ? state.unifiedHosts.find(h => h.id === state.pairing?.serverId)?.memberId
    : meta?.you?.kind === "member" ? meta.you.memberId : undefined;
  const id = bot && chats?.find(c => c.main && c.botId === bot.id && (c.createdBy ?? "owner") === (member ?? "owner"))?.id;
  primaryMain = { from, id };
  return id;
}
