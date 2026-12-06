// The agent chip in a project chat's composer ("project-chat-v1"): the face of the bot the next
// message goes to; a tap opens the native menu of the bots that can use the project. The project's
// coordinator ("project-coordinator-v1") is marked in the menu and answers when nobody is picked.
import { MenuView } from "@react-native-menu/menu";
import { View } from "react-native";
import type { Bot } from "@/link/types";
import { BotAvatar } from "@/ui";

export function AgentChip({ agents, value, pick, coordinatorId }: { agents: Bot[]; value: Bot | undefined; pick: (botId: string) => void; coordinatorId?: string }) {
  const role = (bot: Bot) => (bot.id === coordinatorId ? "Coordinator" + (bot.role ? " · " + bot.role : "") : bot.role || undefined);
  return (
    <MenuView
      title="Agents"
      actions={agents.map((bot) => ({ id: bot.id, title: bot.name, subtitle: role(bot), state: bot.id === value?.id ? "on" : "off" }))}
      onPressAction={({ nativeEvent }) => pick(nativeEvent.event)}
      shouldOpenOnLongPress={false}
      testID="composer-agent"
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={"Agent for this message: " + (value?.name ?? "none") + (value && value.id === coordinatorId ? ", the coordinator" : "")}
        accessibilityHint="Chooses who answers"
        style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
      >
        {value ? <BotAvatar bot={value} size={26} /> : null}
      </View>
    </MenuView>
  );
}
