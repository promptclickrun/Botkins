import { router } from "expo-router";
import { View } from "react-native";
import { memo } from "react";
import { openChat as openChatRoute } from "@/features/chat/navigate";
import { Button, space } from "@/ui";
import type { Bot, ProjectCard } from "@/link/types";
import { projectSurface } from "../../../../desktop/src/shared/statusSurface";
import { A2uiSurface } from "../chat/A2uiSurface";
import { cardTarget } from "./coordinator";

export const ProjectResultCard = memo(function ProjectResultCard({ card, bots, onOpenChat }: { card: ProjectCard; bots: Map<string, Bot>; onOpenChat?: (chatId: string) => void }) {
  const target = cardTarget(card);
  const body = <A2uiSurface rich chatId={card.chatId ?? ""} surface={projectSurface(card, id => bots.get(id)?.name)} />;
  if (!target) return body;
  const title = "chatId" in target ? "Open chat" : card.kind === "epic" ? "Open Epic" : "Open task";
  const action = <Button title={title} variant="secondary" onPress={() => {
    if ("chatId" in target) (onOpenChat ?? openChatRoute)(target.chatId);
    else router.push({ pathname: "/task/[id]", params: { id: target.taskId } });
  }} />;
  return <View style={{ gap: space.sm }}>{body}{action}</View>;
});
