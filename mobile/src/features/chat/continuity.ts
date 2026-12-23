// What a chat holds beyond one mount of its screen. A layout change (folding, a pane handed to its
// own page) can make the screen again; that is not leaving the chat. The chat is left once no screen
// has held it for `LEAVE_GRACE`: only then is an empty chat archived and its draft store let go.
// Everything here belongs to the computer it came from and is dropped when that changes.
import { create, createStore, type StoreApi } from "zustand";
import { onComputerChange } from "@/state/store";
import { drafts, keepDraft, leavePlace, loadKept, onLateDraft, resetThreads } from "./split";

/** Long enough for a pane to come back on its own page, short enough to feel like leaving. */
export const LEAVE_GRACE = 1500;

type Hold = { holders: number; wrote: boolean; left: () => void; timer?: ReturnType<typeof setTimeout> };
const holds = new Map<string, Hold>();
const texts = new Map<string, StoreApi<string>>();
const quotes = new Map<string, StoreApi<string>>();
let epoch = 0;
export const computerEpoch = () => epoch;

/** A send that seemed to fail and was put back in the box: taken out again if it arrives after all. */
export type UnsureSend = { text: string; message: string; quote?: string; before: { length: number; waiting: number; clientMessageId?: string } };
// Named like a hook so the React Compiler treats it as one (see AGENTS.md).
export const useUnsureSends = create<Record<string, UnsureSend>>(() => ({}));

export function setUnsure(chatId: string, unsure: UnsureSend | null) {
  useUnsureSends.setState((all) => {
    if (unsure) return { ...all, [chatId]: unsure };
    if (!(chatId in all)) return all;
    const { [chatId]: _, ...rest } = all;
    return rest;
  }, true);
}

/** A failure can arrive after the composer that sent the draft has already disappeared. */
function fieldStore(chatId: string, field: "text" | "quote", stores: typeof texts): StoreApi<string> {
  let store = stores.get(chatId);
  if (!store) {
    loadKept(chatId);
    store = createStore<string>(() => drafts.get(chatId)?.[field] ?? "");
    store.subscribe((value) => {
      if (stores.get(chatId) === store) keepDraft(chatId, { [field]: value });
    });
    stores.set(chatId, store);
  }
  return store;
}

onLateDraft((chatId, draft) => {
  texts.get(chatId)?.setState(draft.text ?? "", true);
  quotes.get(chatId)?.setState(draft.quote ?? "", true);
});

export const draftStore = (id: string) => fieldStore(id, "text", texts);
export const quoteStore = (id: string) => fieldStore(id, "quote", quotes);

export function restoreQuote(chatId: string, quote: string) {
  if (!quote || drafts.get(chatId)?.quote) return;
  const store = quotes.get(chatId);
  if (store) store.setState(quote);
  else keepDraft(chatId, { quote });
}

/** Puts failed text back before what is in the box now, on whichever screen shows the chat. */
export function restoreDraft(chatId: string, text: string) {
  const join = (current: string) => [text, current].filter(Boolean).join("\n");
  const store = texts.get(chatId);
  if (store) store.setState(join(store.getState()), true);
  else keepDraft(chatId, { text: join(drafts.get(chatId)?.text ?? "") });
}

/** A screen shows the chat. `left` runs once when the last screen is gone for good. Returns the release. */
export function holdChat(chatId: string, left: () => void): () => void {
  const hold = holds.get(chatId) ?? { holders: 0, wrote: false, left };
  holds.set(chatId, hold);
  if (hold.timer) clearTimeout(hold.timer);
  hold.timer = undefined;
  hold.holders++;
  hold.left = left;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--hold.holders > 0) return;
    hold.timer = setTimeout(() => {
      if (holds.get(chatId) !== hold || hold.holders > 0) return;
      holds.delete(chatId);
      if (!hold.wrote) hold.left();
      leavePlace(chatId);
      texts.delete(chatId);
      quotes.delete(chatId);
    }, LEAVE_GRACE);
  };
}

/** A message went from this chat: leaving it never archives it. */
export function markWrote(chatId: string) {
  const hold = holds.get(chatId);
  if (hold) hold.wrote = true;
}

onComputerChange(() => {
  epoch++;
  for (const hold of holds.values()) if (hold.timer) clearTimeout(hold.timer);
  holds.clear();
  texts.clear();
  quotes.clear();
  resetThreads();
  useUnsureSends.setState({}, true);
});
