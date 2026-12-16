// The Chats tab with room for two panes (iPhone Duo opened, an iPad): the list on one side and the
// chosen chat beside it, the Mail pattern. Closed again, the chosen chat is pushed on its own, so
// folding never drops a person back on the list; and its draft goes with it (`drafts`).
import { primeChat } from "@/state/link";
import { openChat } from "./navigate";
import { create } from "zustand";
import type { DraftMention } from "./compose";
import type { RailRef } from "./rail";
import type { Attachment } from "./uploads";

type Split = {
  /** Whether the Chats tab is showing two panes now. */
  active: boolean;
  /** The chat shown beside the list. */
  id: string | null;
  /** A chat that went on its own page from the list: unfolding brings it back beside the list. */
  pushed?: string | null;
  /** Goes up with every tap on a row, the chosen one too (book pose hands the pages back on it). */
  taps?: number;
  /** A pinned message to reveal in the selected pane. Cleared once shown. */
  pin?: string;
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

/** A chat chosen in the Chats list: beside it when there is room, otherwise on its own page. */
export function openFromList(id: string, pin?: string) {
  if (useChatSplit.getState().active) {
    primeChat(id, { withReply: true });
    useChatSplit.setState((split) => ({ id, pin, taps: (split.taps ?? 0) + 1 }));
  } else {
    useChatSplit.setState({ pushed: id });
    openChat(id, pin ? { pin } : undefined);
  }
}

/**
 * What a person wrote and did not send, kept while a chat moves between the pane and its own page
 * (folding or unfolding the phone remounts it): the text, a reply's quote, the records, people, bots
 * and pull requests on the rail and
 * the files already uploaded (one still going up is not carried). Only in memory, until it is sent.
 */
export type Draft = { text?: string; quote?: string; mentions?: DraftMention[]; refs?: RailRef[]; files?: Attachment[] };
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

/** Changes one chat's kept draft; an empty one is dropped. */
export function keepDraft(chatId: string, patch: Draft) {
  const next = { ...drafts.get(chatId), ...patch };
  const empty = !next.text && !next.quote && !next.mentions?.length && !next.refs?.length && !next.files?.length;
  if (empty) drafts.delete(chatId);
  else drafts.set(chatId, next);
}
