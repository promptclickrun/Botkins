// The fleet's pieces shared by Settings › Computers and the card at the top of Settings: a row per
// computer, and the summary over them.
import { Monitor, Users } from "lucide-react-native";
import { View } from "react-native";
import type { AppUpdate } from "@/link/types";
import { Badge, brand, Dot, IconTile, Row, space, T, useTheme } from "@/ui";
import { type FleetHost, type FleetResult, hostLine, resultLine, stateLabel, stateTone, updateBadge } from "./fleet";

export function HostRow({ host, update, result, onPress }: { host: FleetHost; update?: AppUpdate; result?: FleetResult; onPress: () => void }) {
  const badge = updateBadge(host, update);
  const inline = resultLine(result);
  const offline = host.state === "offline" || host.state === "revoked";
  return (
    <Row
      leading={<IconTile icon={host.member ? Users : Monitor} color={host.member ? brand.clay : brand.tide} />}
      title={host.name}
      subtitle={[stateLabel(host.state), inline ?? hostLine(host, update)].join(" · ")}
      subtitleLines={2}
      trailing={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          {result?.kind === "failed" ? <Badge label="Failed" tone="danger" /> : offline ? <T variant="footnote" color="muted">Offline</T> : badge ? <Badge label={badge.label} tone={badge.tone} /> : null}
          <View accessible accessibilityLabel={stateLabel(host.state)}>
            <Dot tone={stateTone(host.state)} size={8} />
          </View>
        </View>
      }
      chevron
      onPress={onPress}
    />
  );
}

/** One small chip per computer: its dot and name. */
export function HostChips({ hosts }: { hosts: readonly FleetHost[] }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
      {hosts.slice(0, 6).map((host) => (
        <View key={host.id} style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, minHeight: 24, paddingVertical: 3, borderRadius: 12, backgroundColor: colors.sunken, maxWidth: 160 }}>
          <Dot tone={stateTone(host.state)} size={6} />
          <T variant="caption" color="ink2" numberOfLines={1} style={{ flexShrink: 1 }}>
            {host.name}
          </T>
        </View>
      ))}
      {hosts.length > 6 && (
        <T variant="caption" color="muted" style={{ alignSelf: "center" }}>
          {"+" + (hosts.length - 6)}
        </T>
      )}
    </View>
  );
}
