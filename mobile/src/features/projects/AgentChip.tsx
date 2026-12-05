// The agent chip in a project chat's composer ("project-chat-v1"): the face of the bot the next
// message goes to; a tap opens the native menu of the bots that can use the project.
import { MenuView } from "@react-native-menu/menu";
import { View } from "react-native";
import type { Bot } from "@/link/types";
import { BotAvatar } from "@/ui";

export function AgentChip({ agents, value, pick }: { agents: Bot[]; value: Bot | undefined; pick: (botId: string) => void }) {
  return (
    <MenuView
      title="Agents"
      actions={agents.map((bot) => ({ id: bot.id, title: bot.name, subtitle: bot.role || undefined, state: bot.id === value?.id ? "on" : "off" }))}
      onPressAction={({ nativeEvent }) => pick(nativeEvent.event)}
      shouldOpenOnLongPress={false}
      testID="composer-agent"
    >
      <View accessible accessibilityRole="button" accessibilityLabel={"Agent for this message: " + (value?.name ?? "none")} accessibilityHint="Chooses who answers" style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}>
        {value ? <BotAvatar bot={value} size={26} /> : null}
      </View>
    </MenuView>
  );
}
