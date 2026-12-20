// Duo keeps the chosen chat in Threads, even when the list no longer fits beside it.
// A non-Duo split may still hand its chat off to the stack on a narrow window.
import { primeChat } from "@/state/link";
import { create } from "zustand";
import type { ChatParams } from "./chatNavigation";
import type { DraftMention } from "./compose";
import type { RailRef } from "./rail";
import type { Attachment } from "./uploads";

type Split = {
  /** Whether Threads owns selection now, including its compact Duo layout. */
  active: boolean;
  /** The chat shown beside the list. */
  id: string | null;
  /** A chat that went on its own page from the list: unfolding brings it back beside the list. */
  pushed?: string | null;
  /** Goes up with every tap on a row, the chosen one too (book pose hands the pages back on it). */
  taps?: number;
  /** A pinned message to reveal in the selected pane. Cleared once shown. */
  pin?: string;
  /** Context from a link or a prefilled conversation, scoped to this selection. */
  target?: Pick<ChatParams, "id" | "draft" | "board" | "at">;
  /** Whether the collapsible Threads side menu is currently open (iPad / book pose). */
  listShown: boolean;
};

// Named like a hook so the React Compiler treats it as one (see AGENTS.md).
export const useChatSplit = create<Split>(() => ({ active: false, id: null, listShown: false }));

/** Opens, closes, or toggles the collapsible Threads side menu without touching parent props. */
export function setChatListShown(shown: boolean) {
  useChatSplit.setState((split) => (split.listShown === shown ? split : { listShown: shown }));
}

export function toggleChatListShown() {
  useChatSplit.setState((split) => ({ listShown: !split.listShown }));
}

/** The focused Threads screen decides whether the selection needs its own page. */
export function openFromList(id: string, pin?: string, target?: Split["target"]) {
  primeChat(id, { withReply: true });
  useChatSplit.setState((split) => ({ id, pin, target, pushed: null, taps: (split.taps ?? 0) + 1 }));
}

/** A late jump or composer effect must not consume the next thread's destination. */
export function clearThreadTarget(id: string, key: "at" | "board" | "draft") {
  useChatSplit.setState(state => {
    if (state.id !== id) return state;
    return { pin: key === "at" ? undefined : state.pin, target: state.target && { ...state.target, [key]: undefined } };
  });
}

/**
 * What a person wrote and did not send, kept while a chat moves between the pane and its own page
 * (folding or unfolding the phone remounts it): the text, a reply's quote, the records, people, bots
 * and pull requests on the rail and
 * the files already uploaded (one still going up is not carried). Only in memory, until it is sent.
 */
export type Draft = { source?: boolean; text?: string; quote?: string; mentions?: DraftMention[]; refs?: RailRef[]; files?: Attachment[] };
export const drafts = new Map<string, Draft>();

type PickedFile = Pick<Attachment, "name" | "uri" | "size" | "kind">;
// Only an existing composer accepts a PDF. Never redirect it into another chat or send a message.
const receivers = new Map<string, (file: PickedFile) => void>();
export function acceptDraftAttachment(chatId: string, add: (file: PickedFile) => void) {
  receivers.set(chatId, add);
  return () => { if (receivers.get(chatId) === add) receivers.delete(chatId); };
}
export function draftAttachmentTarget(chatId?: string) {
  return chatId ? receivers.get(chatId) : undefined;
}

export function resetThreads() {
  drafts.clear();
  receivers.clear();
  useChatSplit.setState({ id: null, pin: undefined, target: undefined, pushed: null, listShown: false, taps: 0 });
}

/** Changes one chat's kept draft; an empty one is dropped. */
export function keepDraft(chatId: string, patch: Draft) {
  const next = { ...drafts.get(chatId), ...patch };
  const empty = !next.text && !next.quote && !next.mentions?.length && !next.refs?.length && !next.files?.length;
  if (empty) drafts.delete(chatId);
  else drafts.set(chatId, next);
}
