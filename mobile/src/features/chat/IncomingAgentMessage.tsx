// A message another bot sent into this chat (a teammate's ask, a task handed to this chat's bot, a
// remote dispatch), the same as the computer's (desktop/src/IncomingAgentMessage.tsx): a
// "Alfie called Glory" divider (ChatDivider, as a model handoff), then the message as plain text,
// so nothing it said leaves the history. The call's run is in the calling chat's Workers notch.
import { View } from "react-native";
import type { Bot, Message } from "@/link/types";
import { Markdown, space, T } from "@/ui";
import { incomingCallLine } from "./agentCalls";
import { readableAgentBody } from "./agentRailModel";
import { ChatDivider } from "./TurnRoute";

export function IncomingAgentMessage({ message, bots, calledBotId }: { message: Message; bots: Map<string, Bot>; calledBotId?: string }) {
  if (!message.from) return null;
  const { title, body } = readableAgentBody(message.text, message.from.via);
  return (
    <View style={{ gap: space.xs }}>
      <ChatDivider line={incomingCallLine(message.from, calledBotId, [...bots.values()])} />
      {!!title && title !== body && <T variant="footnote" style={{ fontWeight: "600" }}>{title}</T>}
      <Markdown text={body} />
    </View>
  );
}
