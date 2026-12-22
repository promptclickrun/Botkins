// Duo keeps the chosen chat in Threads, even when the list no longer fits beside it.
// A non-Duo split may still hand its chat off to the stack on a narrow window.
import { primeChat } from "@/state/link";
import { readKept, resetKept, saveKept, whenPersonKnown } from "@/state/keptChats";
import { create } from "zustand";
import type { BesidePage } from "@/features/face/layout/beside";
import type { WorkKey } from "./duoActions";
import type { ChatParams } from "./chatNavigation";
import { type DraftMention, mentionKey } from "./compose";
import { type RailRef, refKey } from "./rail";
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
 * the files already uploaded (one still going up is not carried). Until it is sent, also on disk
 * (state/keptChats.ts), for an app the phone threw away.
 */
export type Draft = { source?: boolean; text?: string; quote?: string; mentions?: DraftMention[]; refs?: RailRef[]; files?: Attachment[] };
export const drafts = new Map<string, Draft>();

/** Where the person is in a chat that is open: over once they leave it. */
export type ChatPlace = {
  /** The selection in the message box, while the keyboard is up for it. */
  caret?: [start: number, end: number];
  work?: { key: WorkKey; panel?: string };
  page?: BesidePage;
  /** The row at the top of the list and how far into it, when the reader is not at the end. */
  row?: { key: string; into: number };
  /** The logs opened or closed by hand (useOpenFolds). */
  folds?: Record<string, boolean>;
};
export const places = new Map<string, ChatPlace>();

const lateDrafts = new Set<(chatId: string, draft: Draft) => void>();
/** A kept draft that arrived after its chat was on screen, already joined with what was written since. */
export function onLateDraft(listener: (chatId: string, draft: Draft) => void): () => void {
  lateDrafts.add(listener);
  return () => void lateDrafts.delete(listener);
}

/** What `now` doesn't have yet, before it. */
export const joinKept = <T,>(kept: T[] | undefined, now: T[] | undefined, key: (item: T) => string): T[] =>
  [...(kept ?? []).filter((item) => !now?.some((other) => key(other) === key(item))), ...(now ?? [])];

const loaded = new Set<string>(), waiting = new Set<string>();
/**
 * What the disk still has for a chat, the first time it is opened since the app started. A member can open
 * one before the computer has said who they are. Their draft then comes once it has, and goes before what
 * they wrote in the meantime. Where they were in the chat doesn't: it would move a screen in use.
 */
export function loadKept(chatId: string) {
  if (loaded.has(chatId)) return;
  const kept = readKept<{ draft?: Draft; place?: ChatPlace }>(chatId);
  if (kept === "unknown") {
    if (!waiting.has(chatId)) whenPersonKnown(chatId, () => save(chatId));
    waiting.add(chatId);
    return;
  }
  loaded.add(chatId);
  const late = waiting.delete(chatId), now = drafts.get(chatId);
  if (!late && kept?.place && !places.has(chatId)) places.set(chatId, kept.place);
  if (!kept?.draft) return;
  const { draft } = kept;
  const next: Draft = now ? {
    source: now.source ?? draft.source,
    text: [draft.text, now.text].filter(Boolean).join("\n"),
    quote: now.quote || draft.quote,
    mentions: joinKept(draft.mentions, now.mentions, mentionKey),
    refs: joinKept(draft.refs, now.refs, refKey),
    files: joinKept(draft.files, now.files, (file) => file.key),
  } : draft;
  drafts.set(chatId, next);
  if (late) for (const listener of [...lateDrafts]) listener(chatId, next);
}
function save(chatId: string, now?: boolean) {
  // Never over a draft that was not read yet.
  loadKept(chatId);
  const draft = drafts.get(chatId), place = places.get(chatId);
  saveKept(chatId, draft || place ? { draft, place } : undefined, now || undefined);
}
export function keepPlace(chatId: string, patch: ChatPlace) {
  const next = { ...places.get(chatId), ...patch };
  if (Object.values(next).every((value) => value === undefined)) {
    if (!places.delete(chatId)) return;
  } else places.set(chatId, next);
  save(chatId);
}
export function leavePlace(chatId: string) {
  if (places.delete(chatId)) save(chatId);
}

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
  resetKept();
  places.clear();
  loaded.clear();
  waiting.clear();
  drafts.clear();
  receivers.clear();
  useChatSplit.setState({ id: null, pin: undefined, target: undefined, pushed: null, listShown: false, taps: 0 });
}

/** Changes one chat's kept draft; an empty one is dropped. */
export function keepDraft(chatId: string, patch: Draft) {
  const before = drafts.get(chatId);
  const next = { ...before, ...patch };
  const has = (value: Draft[keyof Draft]) => Array.isArray(value) ? value.length > 0 : !!value;
  // Sent or taken out: it leaves the disk now, also while the chat still keeps a place.
  const removed = (Object.keys(patch) as (keyof Draft)[]).some((key) => key !== "source" && has(before?.[key]) && !has(next[key]));
  const empty = !next.text && !next.quote && !next.mentions?.length && !next.refs?.length && !next.files?.length;
  if (empty) {
    if (!drafts.delete(chatId)) return;
  } else drafts.set(chatId, next);
  save(chatId, removed);
}
