// Scoped chats: one long-lived chat per (bot, work item), where the work item is a task, an Epic or a project.
//
// A bot that comes back to the same work (a reviewer asked to re-review after fixes, an orchestrator
// getting the next result under its Epic) lands in the chat it used last time, so it keeps its context
// and its provider's prompt cache instead of rediscovering everything in a fresh chat.
//
// A scoped chat is an ordinary chat with `scope: { kind, id }`; the lookup key is (chat.botId, scope).
// Chats made before scopes existed (an Epic's `orchestrationChatId`, a task's `reviewChatId`) are adopted
// the first time they are looked up for the bot that owns them.

export const SCOPE_KINDS = ["task", "epic", "project"];

const TITLES = { task: "Review · ", epic: "Epic · ", project: "Project · " };

/** Whether a chat is the given bot's chat for the given scope. */
export const inScope = (chat, botId, scope) =>
  chat.botId === botId && chat.scope?.kind === scope.kind && chat.scope.id === scope.id && !chat.archived;

/**
 * The bot's chat for the first scope in `scopes` that has one, or null. `scopes` runs from the narrowest
 * to the widest (task, then its Epic, then its project), so a bot reuses the closest work it already did.
 * `legacy(scope)` may name a chat id made before scopes; it is adopted when it belongs to the bot.
 */
export function findScopedChat(ws, botId, scopes, legacy) {
  for (const scope of scopes) {
    const found = ws.state.chats.find((c) => inScope(c, botId, scope));
    if (found) return found;
    const oldId = legacy?.(scope);
    const old = oldId && ws.state.chats.find((c) => c.id === oldId && c.botId === botId && !c.scope && !c.archived);
    if (old) {
      old.scope = { kind: scope.kind, id: scope.id };
      ws.save();
      return old;
    }
  }
  return null;
}

/** The bot's chat for `scope`, made the first time it is asked for. `title` names the work item. Returns the chat. */
export function scopedChat(ws, botId, scope, title, legacy) {
  if (!SCOPE_KINDS.includes(scope.kind) || !scope.id) throw new Error("Choose a task, Epic or project.");
  const found = findScopedChat(ws, botId, [scope], legacy);
  if (found) return found;
  const chat = ws.chat(ws.createChat(botId, TITLES[scope.kind] + String(title ?? "").slice(0, 70)));
  chat.scope = { kind: scope.kind, id: scope.id };
  ws.save();
  return chat;
}
