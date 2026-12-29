// The rules of a Face chat with no React: the bot's own colors for it, who may change its model, and
// what a sideways swipe between bots does when it is let go.
import type { PickerAccess } from "../../../../desktop/src/shared/modelPicker";
import type { ChatSummary } from "@/link/types";
import type { ChatAccentColors } from "@/ui/theme";
import { type FaceColors, mix } from "../../../../desktop/src/shared/face";
import { sendColors } from "../../../../desktop/src/shared/faceTokens";

/** Keep the bot on the user's bubble and action button. The canvas and its frost use the theme. */
export function faceChatColors(face: FaceColors, dark: boolean, canvas: string, more = false): ChatAccentColors {
  return {
    canvas,
    bubble: dark ? mix(face.washDark, face.fill, 0.3) : face.soft,
    onBubble: dark ? "#FFFFFF" : face.ink,
    ...sendColors(face, dark, more),
    top: canvas,
  };
}

/** Whether this person may change the chat's own model and thinking now. A project chat picks a model for each message instead. */
export function canPickModel(chat: Pick<ChatSummary, "projectChat" | "createdBy"> | undefined, picker: { live: boolean; access: Pick<PickerAccess, "manage" | "member" | "memberId"> }): boolean {
  return !!chat && picker.live && picker.access.manage && !chat.projectChat && (!picker.access.member || chat.createdBy === picker.access.memberId);
}

/** The bot `step` places along the roster, or nothing past either end. */
export function neighbor(ids: readonly string[], now: string, step: 1 | -1): string | undefined {
  const at = ids.indexOf(now);
  return at < 0 ? undefined : ids[at + step];
}

/**
 * The title a chat with one bot shows under its face: any but the bot's main chat, however it was opened.
 * Empty until the chat has one. Channels, groups and project chats name themselves beside the face.
 */
export const threadTitle = (chat: { main?: boolean; title?: string }, oneBot: boolean): string | undefined =>
  oneBot && !chat.main ? chat.title?.trim() ?? "" : undefined;
