// One long-press menu for a thread in the Threads list or under its bot.
import type { MenuAction } from "@react-native-menu/menu";
import { Alert } from "react-native";
import type { ChatSummary, Section } from "@/link/types";
import { api, attempt, boundApi } from "@/state/link";
import type { TextPromptOptions } from "@/ui";
import { canExport, exportChat, exportFormatOf, exportMenuAction } from "./exportActions";
import { myPlace } from "./people";
import { readToggleForChat } from "./readSwipe";
import { moveToSection, runSectionChoice } from "./sectionMenus";
import { regenerateTitle, regenerateTitleAction } from "./titleActions";

function remove(chat: ChatSummary) {
  const { isCurrent } = boundApi();
  Alert.alert("Delete this chat?", chat.title, [
    { text: "Cancel", style: "cancel" },
    { text: "Delete", style: "destructive", onPress: () => { if (isCurrent()) void attempt(api.deleteChat(chat.id)); } },
  ]);
}

function rename(chat: ChatSummary, ask: (options: TextPromptOptions) => void) {
  const { isCurrent } = boundApi();
  ask({
    title: "Rename chat",
    value: chat.title,
    confirm: "Rename",
    onSubmit: (value) => {
      const title = value.slice(0, 120);
      if (isCurrent() && title !== chat.title) void attempt(api.renameChat(chat.id, title));
    },
  });
}

/** What a chat's menu and its VoiceOver actions are worked out from, besides the chat. */
export type ThreadRules = {
  sections: Section[] | undefined;
  canView: boolean;
  canChat: boolean;
  canRegenerateTitle: boolean;
  /** The computer lays transcripts out ("chat-export-v1"). */
  canExportChats: boolean;
  me: string;
  manage: boolean;
  canDelete: boolean;
};

// Renaming and deleting a chat are its starter's (and the owner's); someone invited to it has their own marks only.
const isMine = (chat: ChatSummary, rules: ThreadRules) => myPlace(chat, rules.me) === "manages";
export const canRegenerate = (chat: ChatSummary, rules: ThreadRules) =>
  rules.manage && rules.canRegenerateTitle && rules.canChat && isMine(chat, rules) && chat.count > 0 && !chat.panelId && !chat.schedules?.some((entry) => entry.routine);

/** The Threads list builds this only for the row under the finger. */
export function threadMenu(chat: ChatSummary, rules: ThreadRules): MenuAction[] {
  const readToggle = readToggleForChat(chat, rules);
  const reading = readToggle ? [{ id: "unread", title: readToggle.actionLabel, image: readToggle.menuImage }] : [];
  // Anyone who sees a chat may export it; the computer checks it again ("chat-export-v1").
  const exporting = canExport(chat, rules.canExportChats, rules.canView) ? [exportMenuAction()] : [];
  if (!rules.canChat) return [...reading, ...exporting];
  const mine = isMine(chat, rules);
  const starters = rules.manage && mine && !chat.main ? [{ id: "rename", title: "Rename…", image: "pencil" }, ...(canRegenerate(chat, rules) ? [regenerateTitleAction] : [])] : [];
  const ends = rules.canDelete && mine ? [{ id: "delete", title: "Delete", image: "trash", attributes: { destructive: true } }] : [];
  const filing = rules.sections ? [moveToSection(chat, rules.sections)] : [];
  if (chat.archived) return [{ id: "restore", title: "Restore", image: "tray.and.arrow.up" }, ...starters, ...exporting, ...ends];
  return [
    { id: "pin", title: chat.pinned ? "Unpin" : "Pin", image: chat.pinned ? "pin.slash" : "pin" },
    ...filing,
    ...reading,
    ...starters,
    ...exporting,
    ...(chat.main && !mine ? [] : [{ id: "archive", title: "Archive", image: "archivebox" }]),
    ...ends,
  ];
}

export function toggleRead(chat: ChatSummary, rules: ThreadRules) {
  if (!readToggleForChat(chat, rules)) return;
  void attempt(api.setChatFlags(chat.id, { unread: rules.canChat ? !chat.unread : false }));
}

export function runThreadAction(chat: ChatSummary, action: string, rules: ThreadRules, ask: (options: TextPromptOptions) => void) {
  const format = exportFormatOf(action);
  if (format) return void exportChat(chat.id, format);
  if (runSectionChoice(chat, action)) return;
  if (action === "pin") void attempt(api.setChatFlags(chat.id, { pinned: !chat.pinned }));
  else if (action === "unread") toggleRead(chat, rules);
  else if (action === "archive") void attempt(api.setChatFlags(chat.id, { archived: true }), "Archived");
  else if (action === "restore") void attempt(api.setChatFlags(chat.id, { archived: false }), "Restored");
  else if (action === "rename") rename(chat, ask);
  else if (action === regenerateTitleAction.id) regenerateTitle(chat.id);
  else if (action === "delete") remove(chat);
}
