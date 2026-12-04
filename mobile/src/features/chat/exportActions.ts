// Export a chat's transcript from the phone ("chat-export-v1"): the chat list's hold menu has
// Export, then the format, then the share sheet (Save to Files, AirDrop, Mail). The computer lays
// the file out (link-host/chat-export.mjs) and checks the caller may read the chat; the phone only
// hands the file on. The time zone is the phone's, so the times read as the person's own.
import { api } from "@/state/link";
import { shareFrom } from "@/state/files";
import type { ExportFormat } from "./exportMenu";

export { canExport, exportA11yActions, exportFormatOf, exportMenuAction } from "./exportMenu";

function phoneTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/** Asks the computer for the file and opens the share sheet. A failure is a toast. */
export function exportChat(chatId: string, format: ExportFormat): Promise<void> {
  const timeZone = phoneTimeZone();
  return shareFrom(api.exportChatText(chatId, { format, ...(timeZone && { timeZone }) }), "Exported");
}
