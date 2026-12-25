// A page a chat can hold beside itself: the bot's profile, the chat's model, or a turn's activity.
// With a second pane on screen (book, tabletop, open landscape, a tablet on its side) it takes that
// pane and what was there comes back when it closes (Face spec pages 11, 12, 14 and 23). Otherwise it
// opens as its own sheet, by its route.
import { type Href, router } from "expo-router";

export type BesidePage = { kind: "profile"; bot: string } | { kind: "model" } | { kind: "activity"; runId: string; stepId?: string };
/** An HTML file at full size (artifacts/PageView.tsx). On iPhone Duo the chat holds it in every posture, so a fold never makes either again. */
export type HtmlPage = { kind: "html"; id: string; /** Next to the chat rather than over it, where the window has room for both. */ beside?: boolean };
type Host = {
  chatId: string; open: (page: BesidePage | HtmlPage) => void;
  /** It can hold an HTML file. */
  html?: boolean;
  /** One page only: just the HTML file opens in it, and the rest on their own sheets. */
  narrow?: boolean;
};

let host: Host | null = null;
/** An HTML file waiting for its chat to come to the front. */
let waiting: { chatId: string; page: HtmlPage; until: number } | null = null;

/** The chat in front, while it has a second pane. Returns the release. */
export function holdBeside(next: Host): () => void {
  host = next;
  if (waiting && next.html && waiting.chatId === next.chatId) {
    const { page, until } = waiting;
    waiting = null;
    if (Date.now() < until) next.open(page);
  }
  return () => { if (host === next) host = null; };
}

function beside(page: BesidePage, chatId?: string) {
  if (!host || host.narrow || (chatId !== undefined && host.chatId !== chatId)) return false;
  host.open(page);
  return true;
}

/** Opens an HTML file in the chat in front, when it can hold one. */
export function openPageBeside(id: string) {
  if (!host?.html) return false;
  host.open({ kind: "html", id });
  return true;
}

/** Puts an HTML file next to its chat, as soon as that chat is in front. */
export function keepPageFor(chatId: string, id: string) {
  waiting = { chatId, page: { kind: "html", id, beside: true }, until: Date.now() + 10_000 };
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
