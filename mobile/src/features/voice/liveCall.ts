// Which chat has live voice on. The chat's screen draws the call as its voice dock (VoiceDock.tsx)
// in place of the message box, so a call belongs to the chat on screen and ends when that chat closes.
import { create } from "zustand";

type LiveCall = {
  /** A redial is a different call even when chat, bot and host are unchanged. */
  id: number;
  chatId: string;
  botId: string;
  /** The message box is back, to type, while the call goes on. */
  typing: boolean;
};

export const useLiveCall = create<{ call: LiveCall | null }>(() => ({ call: null }));

/** Whether the car has a call, live or by turns. One started on the phone ends it, and one from the Watch waits for it (features/car). */
export const useCarCall = create<{ on: boolean }>(() => ({ on: false }));

let sequence = 0;
/** Starts live voice in a chat, or brings its dock back when the call is already on there. */
export const startLiveCall = (chatId: string, botId: string) => useLiveCall.setState(({ call }) => ({
  call: call?.chatId === chatId && call.botId === botId ? { ...call, typing: false } : { id: ++sequence, chatId, botId, typing: false },
}));

export const endLiveCall = () => useLiveCall.setState({ call: null });

/** A late PiP event or screen cleanup must never hang up the next call. */
export function endCallIfCurrent(id: number) {
  if (useLiveCall.getState().call?.id === id) endLiveCall();
}

// A route can be replaced in one React commit. Allow the new dock to attach before
// ending the call; hidden tabs that never joined do not get a vote on its lifetime.
const docks = new Map<number, number>();
export function attachVoiceDock(id: number) {
  docks.set(id, (docks.get(id) ?? 0) + 1);
  return () => {
    const left = (docks.get(id) ?? 1) - 1;
    if (left) docks.set(id, left);
    else {
      docks.delete(id);
      queueMicrotask(() => { if (!docks.has(id)) endCallIfCurrent(id); });
    }
  };
}

export const setLiveTyping = (typing: boolean) => useLiveCall.setState(({ call }) => ({ call: call && { ...call, typing } }));
