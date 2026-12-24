// What the small windows share (Quick Chat and the dock): the workspace as the main process sends it,
// the live text of one chat, and the chat a message from there goes to. The main window keeps its own.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { readChatDisplay } from "./chatDisplay";
import { type HotMessage, WindowState } from "./hotState";
import { detectClientTimeZone } from "./shared/timezones";
import { defaultThreadProject } from "./threadProject";
import type { Bot, Chat, State } from "./types";
import { pageBefore } from "./windowHistory";

const api = window.botkins;

/** This window's copy of the workspace, kept up to date while the window is there. */
export function useWindowStore(): WindowState {
  const held = useRef<WindowState | null>(null);
  held.current ??= new WindowState();
  const store = held.current;
  useEffect(() => {
    let alive = true;
    const load = () => void api.snapshot().then((snap) => alive && store.whole(snap)).catch(() => {});
    load();
    const stopChanged = api.subscribe((snap: State) => store.whole(snap));
    // A live part that belongs to a state this window doesn't hold: ask for the whole.
    const stopHot = api.subscribeHot?.((hot: HotMessage) => {
      if (!store.hot(hot)) load();
    });
    return () => {
      alive = false;
      stopChanged();
      stopHot?.();
    };
  }, [store]);
  return store;
}

export const useWorkspace = (store: WindowState) => useSyncExternalStore(store.subscribe, store.workspace, store.workspace);

/** The reply being written in a chat: its text so far, and whether one is under way. */
export function useLiveText(store: WindowState, state: State | undefined, chatId: string): { text: string; streaming: boolean } {
  const host = state?.remote?.unified ? "unified" : (state?.remote?.using?.id ?? "local");
  const subscribe = (notify: () => void) => (chatId ? store.subscribeText(chatId, notify) : () => {});
  const text = useSyncExternalStore(subscribe, () => (chatId ? store.text(host, chatId) : ""), () => "");
  const streaming = useSyncExternalStore(subscribe, () => (chatId ? store.streaming(host, chatId) : false), () => false);
  return { text, streaming };
}

const NONE: Chat["messages"] = [];
/** How many messages a chat has, also when only its end is here. */
export const lengthOf = (chat: Chat | undefined): number => chat?.loaded?.total ?? chat?.count ?? chat?.messages.length ?? 0;

/** The messages of a chat from number `from` on: what was said since a small window opened on it. */
export function useSince(chat: Chat | undefined, from: number): Chat["messages"] {
  // The main window may be reading another chat. Its preview is clipped, so fetch only the
  // conversation since this window opened, even if a whole response arrived at once.
  const [held, setHeld] = useState<{ id: string; from: number; messages: Chat["messages"] }>();
  useEffect(() => {
    if (!chat?.loaded?.local) return setHeld(undefined);
    let current = true;
    void (async () => {
      const pages: Chat["messages"][] = [];
      for (let before = chat.loaded!.total; current && before > from;) {
        const page = await pageBefore(chat, before);
        pages.push(page.messages.slice(Math.max(0, from - page.from)));
        before = page.from;
      }
      if (current) setHeld({ id: chat.id, from, messages: pages.reverse().flat() });
    })().catch(() => {});
    return () => { current = false; };
  }, [chat, from]);
  if (chat?.loaded?.local) return held?.id === chat.id && held.from === from ? held.messages : NONE;
  const messages = chat?.messages ?? NONE;
  return messages.slice(Math.max(0, messages.length - Math.max(0, lengthOf(chat) - from)));
}

/** The chat a message to this bot goes to: its Main, or a new thread where the person chose that. */
export async function chatToWriteIn(state: State, bot: Bot): Promise<string> {
  const keepsMain = !state.remote?.using || state.remote.using.capabilities.includes("main-chat-v1");
  if (keepsMain && (state.settings.botTap ?? "main") === "main") return api.mainChat(bot.id);
  const project = defaultThreadProject(state, bot.id, readChatDisplay().defaultProjectRef);
  return project ? api.startProjectChat([bot.id], project.id) : api.createChat(bot.id);
}

export async function sendTo(state: State, chatId: string, text: string): Promise<void> {
  const tz = state.remote?.using?.member !== true ? detectClientTimeZone() : undefined;
  await api.send(chatId, text, tz ? { tz } : undefined);
}
