// A page a chat can hold beside itself: the bot's profile, the chat's model, or a turn's activity.
// With a second pane on screen (book, tabletop, open landscape, a tablet on its side) it takes that
// pane and what was there comes back when it closes (Face spec pages 11, 12, 14 and 23). Otherwise it
// opens as its own sheet, by its route.
import { type Href, router } from "expo-router";

export type BesidePage = { kind: "profile"; bot: string } | { kind: "model" } | { kind: "activity"; runId: string; stepId?: string };
type Host = { chatId: string; open: (page: BesidePage) => void };

let host: Host | null = null;

/** The chat in front, while it has a second pane. Returns the release. */
export function holdBeside(next: Host): () => void {
  host = next;
  return () => { if (host === next) host = null; };
}

function beside(page: BesidePage, chatId?: string) {
  if (!host || (chatId !== undefined && host.chatId !== chatId)) return false;
  host.open(page);
  return true;
}

/** The bot's profile from its chat. */
export function openFaceProfile(bot: string) {
  if (!beside({ kind: "profile", bot })) router.push({ pathname: "/face-profile", params: { bot, from: "chat" } } as unknown as Href);
}

/** The model of one chat. */
export function openChatModel(chatId: string) {
  if (!beside({ kind: "model" }, chatId)) router.push({ pathname: "/chat/model", params: { scope: "chat", id: chatId } });
}

/** A turn's whole activity, at one step when it is named. */
export function openActivity(chatId: string, runId: string, stepId?: string) {
  if (!beside({ kind: "activity", runId, stepId }, chatId)) router.push({ pathname: "/chat/activity", params: { chatId, runId, ...(stepId && { stepId }) } });
}
