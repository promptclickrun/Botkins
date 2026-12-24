// Settings › Computers: a row per computer.
import { Monitor, Users } from "lucide-react-native";
import { View } from "react-native";
import type { AppUpdate } from "@/link/types";
import { Badge, brand, Dot, IconTile, Row, space, T } from "@/ui";
import { type FleetHost, type FleetResult, hostLine, resultLine, stateLabel, stateTone, updateBadge } from "./fleet";

export function HostRow({ host, update, result, onPress }: { host: FleetHost; update?: AppUpdate; result?: FleetResult; onPress: () => void }) {
  // Only what is waiting gets a badge. An up-to-date computer shows its version in its line.
  const badge = update?.status === "available" ? updateBadge(host, update) : null;
  const inline = resultLine(result);
  const offline = host.state === "offline" || host.state === "revoked";
  return (
    <Row
      leading={<IconTile icon={host.member ? Users : Monitor} color={host.member ? brand.clay : brand.tide} />}
      title={host.name}
      subtitle={[stateLabel(host.state), inline ?? hostLine(host, update)].filter(Boolean).join(" · ")}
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
