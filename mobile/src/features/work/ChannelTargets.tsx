// The phone's channel destination picker ("channel-notify-v1"), for the routine editor and the workflow
// Notification step. Plain logic in channelTargets.ts.
import { Check, MessagesSquare } from "lucide-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import type { ChannelNotifyDestination, ChannelNotifyTarget } from "@/link/types";
import { api } from "@/state/link";
import { Badge, Group, Row, space, T, useTheme } from "@/ui";
import { goneTargets, kindName, targetKey, toggleChannelTarget } from "./channelNotify";

/** The approved conversations of every connection. `hint` routes the call to a bot's computer. */
export function useChannelDestinations(enabled: boolean, hint?: string) {
  const [list, setList] = useState<ChannelNotifyDestination[]>([]);
  const [loaded, setLoaded] = useState(!enabled);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    api
      .channelNotifyDestinations(null, hint)
      .then((rows) => live && setList(Array.isArray(rows) ? rows : []))
      .catch(() => live && setList([]))
      .finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [enabled, hint]);
  return { list, loaded };
}

function Tick({ on }: { on: boolean }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        width: 22,
        height: 22,
        borderRadius: 6,
        borderWidth: 1.5,
        borderColor: on ? colors.accent : colors.lineStrong,
        backgroundColor: on ? colors.accent : "transparent",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {on ? <Check size={14} color={colors.onAccent} strokeWidth={3} /> : null}
    </View>
  );
}

export function ChannelTargets({
  destinations,
  loaded,
  value,
  onChange,
  disabled,
  note,
}: {
  destinations: ChannelNotifyDestination[];
  loaded: boolean;
  value: ChannelNotifyTarget[];
  onChange: (next: ChannelNotifyTarget[]) => void;
  disabled?: boolean;
  note?: string;
}) {
  const { colors } = useTheme();
  const chosen = new Set(value.map(targetKey));
  const gone = goneTargets(value, destinations);
  return (
    <View style={{ gap: space.sm }}>
      {note ? (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          {note}
        </T>
      ) : null}
      {!loaded ? (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          Loading channels…
        </T>
      ) : !destinations.length && !gone.length ? (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          No approved channel conversations yet. Pair someone or list a group channel in Settings › Channels.
        </T>
      ) : (
        <Group flat>
          {destinations.map((d) => (
            <Row
              key={targetKey(d)}
              leading={<Tick on={chosen.has(targetKey(d))} />}
              title={d.display || d.conversationId}
              subtitle={kindName(d.kind) + " · " + d.label + (d.type === "group" ? " · Group" : "")}
              trailing={d.paused ? <Badge label="Paused" tone="warning" /> : <MessagesSquare size={16} color={colors.muted} />}
              onPress={disabled ? undefined : () => onChange(toggleChannelTarget(value, d))}
            />
          ))}
          {gone.map((t) => (
            <Row
              key={targetKey(t)}
              leading={<Tick on />}
              title={t.conversationId}
              subtitle="No longer approved, so it is skipped. Tap to remove it."
              trailing={<Badge label="Not approved" tone="warning" />}
              onPress={disabled ? undefined : () => onChange(toggleChannelTarget(value, t))}
            />
          ))}
        </Group>
      )}
    </View>
  );
}
