// The chat list's Export entry ("chat-export-v1"): its words and choices, with no React Native, so
// tests run it. exportActions.ts asks the computer for the file and opens the share sheet.
import type { MenuAction } from "@react-native-menu/menu";
import type { ChatSummary } from "@/link/types";

export type ExportFormat = "md" | "txt" | "csv";

export const EXPORT_CHOICES: { format: ExportFormat; title: string; spoken: string; image: string }[] = [
  { format: "md", title: "Markdown (.md)", spoken: "Export as Markdown", image: "doc.richtext" },
  { format: "txt", title: "Plain text (.txt)", spoken: "Export as plain text", image: "doc.plaintext" },
  { format: "csv", title: "CSV (.csv)", spoken: "Export as CSV", image: "tablecells" },
];
const PREFIX = "export:";

/** Whether a chat in the list can be exported: the computer can, the role sees chats, and there is something in it. */
export function canExport(chat: Pick<ChatSummary, "count" | "panelId">, supported: boolean, canView: boolean): boolean {
  return supported && canView && chat.count > 0 && !chat.panelId;
}

/** The hold menu's Export entry, with a format to pick in it. */
export function exportMenuAction(): MenuAction {
  return {
    id: "export",
    title: "Export",
    image: "square.and.arrow.up",
    subactions: EXPORT_CHOICES.map((choice) => ({ id: PREFIX + choice.format, title: choice.title, image: choice.image })),
  };
}

/** The same choices as VoiceOver and TalkBack actions. */
export const exportA11yActions = () => EXPORT_CHOICES.map((choice) => ({ name: PREFIX + choice.format, label: choice.spoken }));

/** The format a menu or accessibility event names, or null when it is not an export. */
export function exportFormatOf(event: string): ExportFormat | null {
  if (!event.startsWith(PREFIX)) return null;
  const format = event.slice(PREFIX.length);
  return format === "md" || format === "txt" || format === "csv" ? format : null;
}
