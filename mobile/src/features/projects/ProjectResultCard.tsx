import { router } from "expo-router";
import { View } from "react-native";
import { memo } from "react";
import { openChat as openChatRoute } from "@/features/chat/navigate";
import { Button, space } from "@/ui";
import type { Bot, ProjectCard } from "@/link/types";
import { projectHistory, projectSurface } from "../../../../desktop/src/shared/statusSurface";
import { HandoffBody, type HandoffLinks } from "../chat/HandoffBody";
import type { FoldHold } from "../chat/FoldRow";
import { A2uiSurface } from "../chat/A2uiSurface";
import { cardTarget } from "./coordinator";

export const ProjectResultCard = memo(function ProjectResultCard({ card, bots, onOpenChat, hold, links, id }: { card: ProjectCard; bots: Map<string, Bot>; onOpenChat?: (chatId: string) => void; hold?: FoldHold; links?: HandoffLinks; id?: string }) {
  const target = cardTarget(card);
  const surface = projectSurface(card, key => bots.get(key)?.name);
  const body = <A2uiSurface rich chatId={card.chatId ?? ""} surface={surface} localContent={{ id: "handoffBody", children:
    <HandoffBody id={`${id ?? surface.surfaceId}:${card.seq ?? card.at}`} text={card.summary} history={projectHistory(card)} links={links} hold={hold} /> }} />;
  if (!target) return body;
  const title = "chatId" in target ? "Open chat" : card.kind === "epic" ? "Open Epic" : "Open task";
  const action = <Button title={title} variant="secondary" onPress={() => {
    if ("chatId" in target) (onOpenChat ?? openChatRoute)(target.chatId);
    else router.push({ pathname: "/task/[id]", params: { id: target.taskId } });
  }} />;
  return <View style={{ gap: space.sm }}>{body}{action}</View>;
});
