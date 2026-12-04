// A chat's transcript from the workspace, for one person ("chat-export-v1").
//
// The window's Export menu, `botkins chats export` and a paired phone (`exportChatText`) all come
// here. The file itself is laid out by link/chat-export.mjs; this only finds the chat, checks that
// the person may read it, and gives the layout the names and runs it needs.
import { chatExport, exportOptions } from "./link/chat-export.mjs";
import { withoutProactiveAlerts } from "./link/team.mjs";
import { personName } from "./team-turn.mjs";

export const CHAT_EXPORT = "chat-export-v1";

/**
 * `{ name, text, mime, format, transcript }` for a chat, as `person` ("owner" or a member's id) may read it.
 * A member gets only a chat they started or were invited to; the link checked that already, and it
 * is checked here again so that no other caller can skip it. Another person's proactive alerts are
 * never in it. Throws a sentence.
 */
export function exportChatFor(workspace, chatId, options, person = "owner") {
  const chat = typeof chatId === "string" ? workspace.state.chats.find((item) => item.id === chatId) : undefined;
  if (!chat || chat.temporary || chat.helper) throw new Error("This chat no longer exists.");
  if (person !== "owner" && !workspace.inChat(chat.id, person)) throw new Error("That chat belongs to the owner or another member.");
  const checked = exportOptions(options);
  // The owner looking at a member's chat (Admin mode) sees it as the chat list does: no one else's
  // alerts. The cut runs on the fork that is exported, so a saved fork is cut too.
  const mine = workspace.inChat(chat.id, person);
  const team = workspace.teamOf?.();
  const bots = new Map(workspace.state.bots.map((bot) => [bot.id, bot.name]));
  return chatExport(chat, {
    ...checked,
    redact: (conversation) => (mine ? conversation : withoutProactiveAlerts(conversation)),
    botName: (id) => bots.get(id) ?? "",
    personName: (id) => personName(team, id),
    runs: (workspace.state.runs ?? []).filter((run) => run?.chatId === chat.id),
  });
}
