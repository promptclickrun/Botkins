// A chat as the voice features see it: what the phone's store (which the computer keeps in step) says
// about it, and a way to send to it and stop it. Live voice and the talk mode use it.
import { randomUUID } from "expo-crypto";
import { useChatPrefs } from "@/state/chatPrefs";
import { callHost, watchChat } from "@/state/link";
import { useApp } from "@/state/store";
import { can } from "@/state/team";
import { unscopeId } from "@/state/unified";
import { type CallMessage, type CallRun, snapshotOfState } from "../../../link-host/voice-call.mjs";
import type { ChatAccess } from "./live/index";
import { isVoiceHostActive, resolveVoiceHost, voicePartsFor } from "./state";

/** Run ids as the chat's own computer has them. With several computers a run's id says which one, but a corrected turn's doesn't. */
const ownRun = <T extends { id: string }>(run: T): T => ({ ...run, id: unscopeId(run.id) });
const ownMessage = (message: CallMessage): CallMessage =>
  message.runId || message.steeredRunId
    ? { ...message, ...(message.runId && { runId: unscopeId(message.runId) }), ...(message.steeredRunId && { steeredRunId: unscopeId(message.steeredRunId) }) }
    : message;

/** The chat as a call sees it: pinned to the chat's computer with no cross-host fallback. */
export function chatAccess(chatId: string, hostId?: string | null): ChatAccess {
  const targetHost = resolveVoiceHost(hostId !== undefined ? { hostId, chatId } : { chatId });
  const rawChatId = unscopeId(chatId);
  const active = () => !!targetHost && isVoiceHostActive(targetHost);
  const parts = () => voicePartsFor(targetHost ? { hostId: targetHost } : { chatId });
  const call = <T>(method: string, ...args: unknown[]): Promise<T> =>
    active() ? callHost<T>(targetHost!, method as never, ...(args as never[])) : Promise.reject(new Error("That computer is not connected."));
  const first = parts();
  const botId = first.chats?.find((chat) => chat.id === chatId)?.botId;
  return {
    name: first.bots?.find((bot) => bot.id === botId)?.name ?? "The bot",
    send: async (text, key) => {
      // The same choice a typed message goes by (ChatScreen.tsx). Who can't stop a turn can't interrupt it.
      const chosen = useChatPrefs.getState().busyDelivery ?? "steer";
      const delivery = chosen === "interrupt" && !can(parts(), "chats", "control") ? "queue" : chosen;
      await call("send", rawChatId, text, { ...key, delivery });
      return { delivery };
    },
    stop: () => call("stop", rawChatId),
    tag: () => (parts().meta?.capabilities?.includes("client-message-id-v1") ? { clientMessageId: randomUUID() } : {}),
    mine: (message) => {
      const you = parts().meta?.you;
      return message.author?.memberId === (you?.kind === "member" ? you.memberId : undefined);
    },
    read: () => {
      const now = parts();
      if (!active() || !now.live) return null;
      const state = useApp.getState();
      const view = state.chats[chatId];
      const summary = now.chats?.find((chat) => chat.id === chatId);
      // The turn under way comes with its steps; an ended one with its messages; the list knows the rest.
      const runs = new Map<string, CallRun>();
      const full = state.running?.[chatId];
      for (const run of [...((now.runs ?? []) as CallRun[]).filter((run) => (run as { chatId?: string }).chatId === chatId), ...(Object.values(view?.runs ?? {}) as CallRun[])]) runs.set(unscopeId(run.id), { ...runs.get(unscopeId(run.id)), ...ownRun(run) });
      const working = full?.status === "Working" ? ownRun(full as unknown as CallRun) : undefined;
      if (working && (runs.get(working.id)?.status ?? "Working") === "Working") runs.set(working.id, working);
      const list = [...runs.values()];
      return snapshotOfState(now.live, { id: chatId }, {
        member: now.meta?.you?.kind === "member",
        run: list.find((run) => run.status === "Working"),
        runs: list,
        messages: ((view?.messages ?? []) as CallMessage[]).map(ownMessage),
        from: view?.from ?? summary?.count ?? 0,
        todos: view?.todos,
      });
    },
    follow: (listener) => {
      const unwatch = watchChat(chatId, true);
      const off = useApp.subscribe((state, before) => {
        if (
          state.parts.live !== before.parts.live ||
          state.texts?.[chatId]?.stream !== before.texts?.[chatId]?.stream ||
          state.parts.runs !== before.parts.runs ||
          state.parts.chats !== before.parts.chats ||
          state.running !== before.running ||
          state.chats !== before.chats ||
          state.unifiedHosts !== before.unifiedHosts ||
          state.unified !== before.unified
        )
          listener();
      });
      return () => {
        off();
        unwatch();
      };
    },
  };
}
