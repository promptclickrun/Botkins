// Outside agents get their own inset. A teammate's ask, task or remote dispatch keeps its call divider.
import { StyleSheet, View } from "react-native";
import type { Bot, Message } from "@/link/types";
import { Badge, Markdown, radius, space, T, useTheme } from "@/ui";
import { externalAgentIdentity, incomingCallLine } from "./agentCalls";
import { readableAgentBody } from "./agentRailModel";
import { ChatDivider } from "./TurnRoute";

export function IncomingAgentMessage({ message, bots, calledBotId }: { message: Message; bots: Map<string, Bot>; calledBotId?: string }) {
  const { colors } = useTheme();
  if (!message.from) return null;
  const { title, body } = message.steeredRunId ? { body: message.text } : readableAgentBody(message.text, message.from.via);
  if (message.from.kind === "agent") {
    const { name, detail } = externalAgentIdentity(message.from);
    return (
      <View style={{ gap: space.sm, padding: space.md, backgroundColor: colors.surface, borderColor: colors.line, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, borderCurve: "continuous" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <T variant="subhead" weight="700" style={{ flex: 1 }}>
            {name}{!!detail && <T variant="footnote" color="muted" weight="400"> {detail}</T>}
          </T>
          <Badge label="External" tone="info" />
        </View>
        <Markdown text={body} />
      </View>
    );
  }
  return (
    <View style={{ gap: space.xs }}>
      <ChatDivider text={incomingCallLine(message.from, calledBotId, [...bots.values()], message.steeredRunId)} />
      {!!title && title !== body && <T variant="footnote" style={{ fontWeight: "600" }}>{title}</T>}
      <Markdown text={body} />
    </View>
  );
}
