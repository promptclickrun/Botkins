import { useCallback, useEffect, useMemo } from "react";
import type { ChatSummary, MessagePin, Meta } from "@/link/types";
import { api } from "@/state/link";
import { type AppState, useApp } from "@/state/store";
import { hostOfId, unscopeId } from "@/state/unified";
import { messagePinKey } from "./messagePins";
import { loadPhonePins, phonePinKey, setPhonePin, usePhonePins, visiblePins } from "./phoneMessagePins";

type PinSource = Pick<AppState, "pairing" | "pairings" | "unifiedHosts">;
function localKeyFor(source: PinSource, you: Meta["you"], id: string) {
  const host = hostOfId(id, source.pairing?.serverId ?? null);
  const paired = host === source.pairing?.serverId ? source.pairing : source.pairings.find(p => p.serverId === host);
  if (!paired) return undefined;
  const status = source.unifiedHosts.find(h => h.id === host);
  const memberId = status ? status.memberId : you?.kind === "member" ? you.memberId : undefined;
  if (paired.member && !memberId) return undefined;
  return phonePinKey(paired, memberId ? "member:" + memberId : "owner", unscopeId(id));
}

export function useMessagePins() {
  const pairing = useApp(s => s.pairing);
  const pairings = useApp(s => s.pairings);
  const hosts = useApp(s => s.unifiedHosts);
  const you = useApp(s => s.parts.meta?.you);
  const byChat = usePhonePins(s => s.byChat);
  const loaded = usePhonePins(s => s.loaded);
  useEffect(() => { if (pairing) void loadPhonePins().catch(() => {}); }, [pairing]);

  const localKey = useCallback((id: string) => localKeyFor({ pairing, pairings, unifiedHosts: hosts }, you, id), [pairing, pairings, hosts, you]);

  const forChat = useCallback((chat: ChatSummary) => {
    const key = localKey(chat.id);
    return visiblePins(chat.messagePins, key ? byChat[key] : undefined);
  }, [localKey, byChat]);

  const setPin = useCallback(async (chat: ChatSummary, pin: MessagePin, add: boolean) => {
    const key = localKey(chat.id);
    const current = useApp.getState();
    const currentChat = current.parts.chats?.find(one => one.id === chat.id);
    if (!currentChat || key !== localKeyFor(current, current.parts.meta?.you, chat.id)) {
      throw new Error("This chat is no longer open on this computer.");
    }
    const synced = currentChat.messagePins;
    if (synced === undefined) {
      if (!key) throw new Error("Reconnect to this computer to pin a message.");
      await setPhonePin(key, pin, add);
      return;
    }
    if (add || synced.some(one => messagePinKey(one) === messagePinKey(pin))) {
      await api["link.chats.setMessagePin"](chat.id, pin.index, add, pin.time, pin.fork);
    }
    // A computer may have been updated since this phone saved the original pin.
    if (!add && key) await setPhonePin(key, pin, false);
  }, [localKey]);
  return useMemo(() => ({ forChat, setPin, loaded }), [forChat, setPin, loaded]);
}
