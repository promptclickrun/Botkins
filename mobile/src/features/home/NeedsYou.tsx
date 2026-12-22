import { router } from "expo-router";
import type { ReactNode } from "react";
import { View } from "react-native";
import { A2uiSurface } from "@/features/chat/A2uiSurface";
import type { AgentRequest, Bot } from "@/link/types";
import { isNodeJobRequest, routeForPendingRequest } from "@/state/pushRouting";
import { useApp } from "@/state/store";
import { Button, space } from "@/ui";
import { shownText } from "@/ui/shownText";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";

export function NeedsYou({ request, bot, todo, dismiss }: { request: AgentRequest; bot?: Bot; todo?: string; dismiss?: ReactNode }) {
  const unified = useApp((s) => s.unified);
  const host = unified ? request.hostName || bot?.hostName : undefined;
  const subtitle = isNodeJobRequest(request)
    ? (request.sourceBotName && request.sourceHostName
        ? `${request.sourceBotName} on ${request.sourceHostName}`
        : request.sourceBotName || "Node host") + " needs approval"
    : (bot?.name ?? "A bot") + (host ? " · " + host : "") + " needs you";
  const title = request.kind === "secure" ? "Secure input" : shownText(request.title) || "Open request";
  return <View style={{ gap: space.sm, padding: space.md }}>
    <A2uiSurface rich chatId={request.chatId} surface={statusSurface({ id: `pending-${request.id}`, title, caption: subtitle, bot, summary: todo })} />
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <Button title="Respond" wide style={{ flex: 1, minHeight: 48 }} accessibilityLabel={`Respond: ${title}`} onPress={() => router.push(routeForPendingRequest(request))} />
      {dismiss}
    </View>
  </View>;
}
