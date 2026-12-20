import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useRef } from "react";
import { useWindowDimensions } from "react-native";
import { useBot, useChat } from "@/state/hooks";
import { canAnswer } from "../../../../desktop/src/shared/inboxDecisions";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { EmptyState, LinkBanner, Sheet, T } from "@/ui";
import { RequestPanel } from "./RequestPanel";
import { openChat } from "./navigate";

export default function RequestSheet() {
  const { id, chatId, host } = useLocalSearchParams<{ id: string; chatId: string; host?: string }>();
  const request = useApp((state) => {
    const primary = state.pairing?.serverId ?? null;
    if (host && (hostOfId(id, primary) !== host || hostOfId(chatId, primary) !== host)) return;
    return state.parts.live?.requests.find((item) => item.id === id && item.chatId === chatId && (!item.expiresAt || item.expiresAt > Date.now()));
  });
  const chat = useChat(chatId);
  const bot = useBot(request?.botId ?? chat?.botId);
  const online = useApp(state => {
    const target = hostOfId(id, state.pairing?.serverId ?? null);
    return state.unified ? state.unifiedHosts.some(h => h.id === target && h.included && h.state === "online") : state.link === "online";
  });
  const synced = useApp((state) => state.synced);
  const access = useWorkAccess();
  const allowed = request && !request.nodeJob && canAnswer(request, access(request.id));
  const focused = useIsFocused();
  const { height } = useWindowDimensions();
  const seen = useRef(false);
  // Close only when this request leaves the live queue. Never substitute the next question.
  useEffect(() => {
    if (!focused || !synced || !online) return;
    if (request) seen.current = true;
    else if (seen.current) router.back();
  }, [request, focused, online, synced]);
  return (
    <Sheet title="Needs you" action={chat ? "Thread" : undefined} onAction={() => openChat(chatId, undefined, { replace: true })}>
      <LinkBanner />
      {!!chat?.title && <T variant="headline">{chat.title}</T>}
      {!online || !synced ? <EmptyState title="Waiting for your computer" /> : request && allowed ? (
        <RequestPanel key={request.id} request={request} bot={bot} maxHeight={Math.max(200, height - 88)} close={() => router.back()} />
      ) : <EmptyState title="This request is no longer available" />}
    </Sheet>
  );
}
