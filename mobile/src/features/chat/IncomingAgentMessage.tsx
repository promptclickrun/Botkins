// A message nobody typed into this chat: another bot's (a teammate's ask, a task handed to this
// chat's bot, a remote dispatch), or an agent outside Botkins writing from a terminal under the
// identity it set. The same as the computer's (desktop/src/IncomingAgentMessage.tsx): a divider
// naming who it was ("Alfie called Glory", "🦞 Gus (Muse) wrote to Gordie"; ChatDivider, as a
// model handoff), then the message as plain text, so nothing it said leaves the history. A call's
// run is in the calling chat's Workers notch.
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
      <ChatDivider text={incomingCallLine(message.from, calledBotId, [...bots.values()])} />
      {!!title && title !== body && <T variant="footnote" style={{ fontWeight: "600" }}>{title}</T>}
      <Markdown text={body} />
    </View>
  );
}
