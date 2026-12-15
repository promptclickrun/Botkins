import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useRef } from "react";
import { useWindowDimensions } from "react-native";
import { useBot, useChat, useOnline } from "@/state/hooks";
import { canAnswer } from "../../../../desktop/src/shared/inboxDecisions";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { useApp } from "@/state/store";
import { EmptyState, LinkBanner, Sheet, T } from "@/ui";
import { RequestPanel } from "./RequestPanel";

export default function RequestSheet() {
  const { id, chatId } = useLocalSearchParams<{ id: string; chatId: string }>();
  const request = useApp((state) => state.parts.live?.requests.find((item) => item.id === id && item.chatId === chatId));
  const chat = useChat(chatId);
  const bot = useBot(request?.botId ?? chat?.botId);
  const online = useOnline();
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
    <Sheet title="Needs you" action={chat ? "Thread" : undefined} onAction={() => router.replace({ pathname: "/chat/[id]", params: { id: chatId } })}>
      <LinkBanner />
      {!!chat?.title && <T variant="headline">{chat.title}</T>}
      {!online || !synced ? <EmptyState title="Waiting for your computer" /> : request && allowed ? (
        <RequestPanel key={request.id} request={request} bot={bot} maxHeight={Math.max(200, height - 88)} close={() => router.back()} />
      ) : <EmptyState title="This request is no longer available" />}
    </Sheet>
  );
}
