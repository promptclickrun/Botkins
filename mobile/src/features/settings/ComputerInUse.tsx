// The top of Settings: the computer these settings change, whether it can be reached now, and a way
// to switch. With all computers in one view it picks whose settings change; otherwise it switches.
import { MenuView } from "@react-native-menu/menu";
import { type Href, router } from "expo-router";
import { ChevronsUpDown, Monitor } from "lucide-react-native";
import { View } from "react-native";
import { switchTo } from "@/features/home/computers";
import { setSettingsHost } from "@/state/link";
import { useApp } from "@/state/store";
import { Dot, Group, IconTile, Row, space, useTheme } from "@/ui";
import type { FleetState } from "./fleet";
import { settingsTarget } from "./SettingsGate";
import { useFleetHosts } from "./useFleet";

export const LINK_WORDS: Record<FleetState, string> = {
  online: "Connected", connecting: "Connecting…", offline: "Can't be reached", revoked: "No longer paired", away: "Not connected",
};
const MANAGE = "manage-computers";

export function ComputerInUse() {
  const { colors } = useTheme();
  const hosts = useFleetHosts();
  const unified = useApp((state) => state.unified);
  const target = useApp(settingsTarget);
  const current = hosts.find((host) => host.id === target);
  // Keep the account at the top when there's no switch or connection problem to show.
  if (!current || (hosts.length === 1 && current.state === "online")) return null;
  const manage = () => router.push("/settings/computers" as Href);
  const row = (many: boolean) => (
    <Row title={current.name} titleLines={2} subtitle={(unified ? "Settings change this computer. " : "") + LINK_WORDS[current.state]} subtitleLines={3}
      leading={<IconTile icon={Monitor} />}
      trailing={<View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Dot tone={current.state === "online" ? "success" : current.state === "connecting" ? "warning" : "danger"} />
        {many && <ChevronsUpDown size={16} color={colors.muted} strokeWidth={2.2} />}
      </View>}
      onPress={many ? undefined : manage} />
  );
  if (hosts.length < 2) return <Group>{row(false)}</Group>;
  return (
    <Group>
      <MenuView title={unified ? "Settings change" : "Switch computer"} isAnchoredToRight
        actions={[
          ...hosts.map((host) => ({ id: host.id, title: host.name, subtitle: LINK_WORDS[host.state], state: host.id === current.id ? "on" as const : "off" as const })),
          { id: MANAGE, title: "Manage computers" },
        ]}
        onPressAction={({ nativeEvent: { event } }) => {
          if (event === MANAGE) manage();
          else if (event !== current.id) (unified ? setSettingsHost : switchTo)(event);
        }}>
        <View accessible accessibilityRole="button" accessibilityLabel={current.name + ", " + LINK_WORDS[current.state]} accessibilityHint="Opens the list of computers">{row(true)}</View>
      </MenuView>
    </Group>
  );
}
