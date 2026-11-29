// The menus of sections on the Chats screen ("chat-sections-v1"), in the words bot sections on Home
// already use (src/features/bots/menus.ts): a chat's "Move to section", and a section's own
// Edit, Move up and Move down.
import type { MenuAction } from "@react-native-menu/menu";
import { router } from "expo-router";
import { Alert } from "react-native";
import type { ChatSummary, Section } from "@/link/types";
import { api, attempt } from "@/state/link";
import { parseScopedId } from "@/state/unified";
import { moveChoices, sectionMoves } from "./sections";

/** "Move to section": each section (the chat's own checked), "None", then "New section…". */
export function moveToSection(chat: ChatSummary, sections: Section[] | undefined): MenuAction {
  return {
    id: "section",
    title: "Move to section",
    image: "folder",
    subactions: moveChoices(chat, sections?.filter(section => parseScopedId(section.id)?.hostId === parseScopedId(chat.id)?.hostId)).map((choice): MenuAction => (choice.id === "section:new" ? { id: choice.id, title: choice.title, image: "folder.badge.plus" } : { id: choice.id, title: choice.title, state: choice.on ? "on" : "off" })),
  };
}

export function newSection(chatId?: string) {
  router.push({ pathname: "/chat/section", params: chatId ? { chatId } : {} });
}

export function editSection(id: string) {
  router.push({ pathname: "/chat/section", params: { id } });
}

export function confirmDeleteSection(name: string, remove: () => void) {
  Alert.alert("Delete “" + name + "”?", "All chats in this section will stay in Chats.", [
    { text: "Cancel", style: "cancel" },
    { text: "Delete section", style: "destructive", onPress: remove },
  ]);
}

/** Carries out one of `moveToSection`'s choices. Answers false for any other menu choice. */
export function runSectionChoice(chat: ChatSummary, event: string): boolean {
  if (!event.startsWith("section:")) return false;
  const choice = event.slice("section:".length);
  if (choice === "new") newSection(chat.id);
  else void attempt(api["link.chats.setSection"](chat.id, choice === "none" ? null : choice));
  return true;
}

/** The selected section's menu. A group header also offers reordering. */
export function sectionActions(section: Section, sections?: Section[]): MenuAction[] {
  const moves = sections && sectionMoves(sections, section.id);
  return [
    { id: "edit", title: "Edit section…", image: "pencil" },
    ...(moves ? [
      { id: "up", title: "Move up", image: "arrow.up", attributes: { disabled: !moves.up } },
      { id: "down", title: "Move down", image: "arrow.down", attributes: { disabled: !moves.down } },
    ] : []),
  ];
}

export function runSectionAction(section: Section, event: string, sections?: Section[]) {
  const moves = sections && sectionMoves(sections, section.id);
  if (event === "up" && moves?.up) void attempt(api["link.chats.orderSections"](moves.up));
  else if (event === "down" && moves?.down) void attempt(api["link.chats.orderSections"](moves.down));
  else if (event === "edit") editSection(section.id);
}
