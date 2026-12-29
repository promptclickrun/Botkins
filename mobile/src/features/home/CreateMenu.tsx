import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { Plus } from "lucide-react-native";
import { View } from "react-native";
import { useCanCreateTopicChannel } from "@/features/chat/useTopicChannelAccess";
import { FACE_TOUCH } from "@/features/face/tokens";
import { useBots } from "@/state/hooks";
import { Glass, radius, useTheme } from "@/ui";
import { canUseChat } from "./homeBot";
import { useWorkViewers } from "./useWorkAccess";

/** The same native menu on Bots and Channels. Each sheet picks its own eligible computer. */
export function useCreateMenu() {
  const { colors } = useTheme();
  const { botHosts, access } = useWorkViewers();
  const thread = useBots().some(bot => {
    const viewer = access(bot.id);
    return !bot.hidden && viewer?.live && canUseChat(viewer);
  });
  const channel = useCanCreateTopicChannel();
  const actions = [
    ...(botHosts.length ? [{ id: "bot", title: "New bot", image: "person.badge.plus" }] : []),
    ...(thread ? [{ id: "thread", title: "New thread", image: "square.and.pencil" }] : []),
    ...(channel ? [{ id: "channel", title: "New channel", image: "number" }] : []),
  ];
  if (!actions.length) return null;
  const run = (event: string) => {
    if (!actions.some(action => action.id === event)) return;
    if (event === "bot") router.push("/bot/new");
    if (event === "thread") router.push("/chat/new");
    if (event === "channel") router.push("/topic-channel");
  };
  const action = { key: "create", label: "Create", symbol: "plus", menu: actions, run };
  const button = (
    <MenuView title={action.label} actions={actions} onPressAction={({ nativeEvent }) => run(nativeEvent.event)}>
      <View accessible accessibilityRole="button" accessibilityLabel={action.label}>
        <Glass interactive style={{ width: FACE_TOUCH, height: FACE_TOUCH, borderRadius: radius.pill, overflow: "hidden", alignItems: "center", justifyContent: "center" }}>
          <Plus size={23} color={colors.ink} />
        </Glass>
      </View>
    </MenuView>
  );
  return { action, button, canCreateChannel: channel };
}
