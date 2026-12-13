// A chat as the voice features see it: a way to send it a message, and what the phone's store
// (which the computer keeps in step) says about it. Live voice's `ask_bot` and the talk mode use it.
import { callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { unscopeId } from "@/state/unified";
import type { ChatAccess } from "./live/index";
import { isVoiceHostActive, resolveVoiceHost, voicePartsFor } from "./state";

/** The chat as `ask_bot` sees it: pinned to the chat's computer with no cross-host fallback. */
export function chatAccess(chatId: string, hostId?: string | null): ChatAccess {
  const targetHost = resolveVoiceHost(hostId !== undefined ? { hostId, chatId } : { chatId });
  const rawChatId = unscopeId(chatId);
  return {
    send: (text, voiceId) => {
      if (!targetHost || !isVoiceHostActive(targetHost)) {
        return Promise.reject(new Error("That computer is not connected."));
      }
      return callHost<void>(targetHost, "send", rawChatId, text, voiceId ? { voiceId } : undefined);
    },
    snapshot: () => {
      const state = useApp.getState();
      const parts = voicePartsFor(targetHost ? { hostId: targetHost } : { chatId });
      const live = parts.live;
      const view = targetHost && isVoiceHostActive(targetHost) ? state.chats[chatId] : undefined;
      const summary = parts.chats?.find((chat) => chat.id === chatId);
      return {
        busy: !!live && (live.active.includes(chatId) || chatId in live.streams || (live.queued[chatId]?.length ?? 0) > 0),
        asking: !!live?.requests.some((request) => request.chatId === chatId),
        total: view?.total ?? summary?.count ?? 0,
        after: (from) => (view ? view.messages.slice(Math.max(0, from - view.from)) : []),
      };
    },
    subscribe: (listener) => useApp.subscribe((state, before) => {
      if (
        state.parts.live !== before.parts.live ||
        state.parts.chats !== before.parts.chats ||
        state.chats !== before.chats ||
        state.unifiedHosts !== before.unifiedHosts ||
        state.unified !== before.unified
      ) {
        listener();
      }
    }),
  };
}

