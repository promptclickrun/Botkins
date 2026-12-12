// Export a chat's transcript from the window ("chat-export-v1"): the chat list's Export menu and the
// chat header's. The computer that holds the chat lays the file out (desktop/link/chat-export.mjs),
// and this computer saves it with the save dialog, so it works the same for another computer's chat.
import type { Chat, ChatExportFormat, State } from "./types";
import { teamCan } from "./teamAccess";

export const CHAT_EXPORT_FORMATS: { format: ChatExportFormat; label: string }[] = [
  { format: "md", label: "Markdown (.md)" },
  { format: "txt", label: "Plain text (.txt)" },
  { format: "csv", label: "CSV (.csv)" },
];

/** Whether this chat can be exported here: the computer that holds it can lay one out, and the chat has messages. */
export function canExportChat(state: State, chat: Chat): boolean {
  const host = state.remote?.using;
  if (host && !host.capabilities.includes("chat-export-v1")) return false;
  if (!teamCan(state, "chats", "export")) return false;
  return !!(chat.count ?? chat.messages.length) && !chat.panelId;
}

/**
 * Asks for the file, then the save dialog. Resolves the saved path, or null when the person
 * cancelled. The time zone is this computer's, so the times read as the person's own.
 */
export async function exportChat(state: State, chat: Chat, format: ChatExportFormat): Promise<string | null> {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const options = { format, ...(timeZone && { timeZone }) };
  // This computer's own chat comes with no link between, so it has no size limit; another computer's comes over the link.
  const here = !state.remote?.using && (!chat.hostId || chat.hostId === "local");
  const file = here ? await window.botkins.exportChatHere(chat.id, options) : await window.botkins.exportChatText(chat.id, options);
  const saved = await window.botkins.saveChatExport(file);
  return saved.saved ? saved.path ?? null : null;
}
