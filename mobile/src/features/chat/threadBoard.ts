// What the Threads list (ChatBoard.tsx) hands its rows (ThreadRows.tsx): the look, read once for
// the whole list, and the list's own handlers. A row has no gesture, shared value or animated style
// of its own: it says when a finger comes down on it (`onTouch`), and only that row then carries the
// list's one sliding style, its swipe mark and its menu. Which row that is, and which one is lifted
// in a drag, is this small store; a row reads it as a number, so a touch redraws two rows.
// Rows that wake only near a touch follow T3 Code's swipe-row activation
// (apps/mobile/src/features/home/swipe-row-activation.ts, MIT; see THIRD-PARTY-NOTICES.txt).
import type { MenuAction } from "@react-native-menu/menu";
import { type ComponentRef, createContext, useSyncExternalStore } from "react";
import type { TextStyle, View, ViewStyle } from "react-native";
import type { AnimatedStyle } from "react-native-reanimated";
import type { Bot, ChatSummary, MessagePin } from "@/link/types";
import type { Colors } from "@/ui/themes";
import type { ChatItem } from "./threadItems";

/** 0: an ordinary row. 1: the row under the finger. 2: the row lifted in a drag (its copy floats over the list). */
export type RowTouch = 0 | 1 | 2;

export function createRowTouches() {
  let touched = "";
  let lifted = "";
  const listeners = new Set<() => void>();
  const tell = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    of: (key: string): RowTouch => (lifted === key ? 2 : touched === key ? 1 : 0),
    touched: () => touched,
    touch(key: string) {
      if (touched === key) return;
      touched = key;
      tell();
    },
    lift(key: string) {
      if (lifted === key) return;
      lifted = key;
      tell();
    },
  };
}
export type RowTouches = ReturnType<typeof createRowTouches>;

const still = () => 0 as const;
export function useRowTouch(touches: RowTouches, key: string): RowTouch {
  return useSyncExternalStore(touches.subscribe, () => touches.of(key), still);
}

/** A row's own view, as the list measures it when its chat is lifted. */
export type RowNode = ComponentRef<typeof View>;

export type RowA11yAction = { name: string; label: string };

export type ThreadBoard = {
  touches: RowTouches;
  /** A finger came down on a chat's row. */
  onTouch: (item: ChatItem, node: RowNode | null) => void;
  open: (chatId: string) => void;
  menuOf: (item: ChatItem) => MenuAction[];
  onMenu: (item: ChatItem, event: string) => void;
  a11yActionsOf: (item: ChatItem) => RowA11yAction[] | undefined;
  onA11yAction: (item: ChatItem, name: string) => void;
  /** Whether a pinned face has its Unpin menu. */
  canUnpin: boolean;
  unpin: (chat: ChatSummary) => void;
  openPin: (chat: ChatSummary, pin: MessagePin) => void;
  unpinMessage: (chat: ChatSummary, pin: MessagePin) => void;
  toggleArchived: () => void;
  /** Every bot, for the faces of a chat's workers. */
  botList: readonly Bot[];
  /** The list's own animated styles, worn only by the row under the finger. */
  slide: AnimatedStyle<ViewStyle>;
  reveal: AnimatedStyle<ViewStyle>;
  revealIcon: AnimatedStyle<ViewStyle>;
};
export const ThreadBoardContext = createContext<ThreadBoard | null>(null);

/** The theme as the rows need it, worked out once for the list. */
export type ThreadLook = {
  colors: Colors;
  /** Room at the row's two ends: the page's margin, plus the side rail's. */
  padLeft: number;
  padRight: number;
  /** A row's least height. */
  rowMin: number;
  text: Record<
    "title" | "titleUnread" | "time" | "timeUnread" | "preview" | "previewUnread" | "live" | "liveWaiting" | "host" | "label" | "face" | "faceUnread" | "pin" | "pinChat" | "rowTitle" | "count" | "empty" | "reveal",
    TextStyle
  >;
};
export const ThreadLookContext = createContext<ThreadLook | null>(null);
