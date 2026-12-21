// The menus of sections on the Threads screen ("chat-sections-v1"), in the words bot sections on Home
// already use (src/features/bots/menus.ts): a chat's "Move to section", and the routes of the
// Sections sheet (Threads › More › Sections) and the section form.
import type { MenuAction } from "@react-native-menu/menu";
import { router } from "expo-router";
import { Alert } from "react-native";
import type { ChatSummary, Section } from "@/link/types";
import { api, attempt } from "@/state/link";
import { parseScopedId } from "@/state/unified";
import { moveChoices } from "./sections";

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

/** Asks before a section goes. `remove` runs only on "Delete section"; Cancel changes nothing. */
export function confirmDeleteSection(name: string, remove: () => void) {
  Alert.alert("Delete “" + name + "”?", "Only the section will be deleted. Your threads will stay.", [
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
