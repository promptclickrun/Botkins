import { AlarmClock, X } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { cancelPhoneAlarm, listPhoneAlarms, subscribePhoneAlarms, type PhoneAlarm } from "@/features/alarms/phoneAlarms";
import { useAppActive } from "@/state/useAppActive";
import { useApp } from "@/state/store";
import { Group, IconButton, IconTile, Row, space, T, Tap, useOnShow } from "@/ui";

const when = (at: number) => new Date(at).toLocaleString(undefined, {
  weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

// Alarms belong to this phone, not a host's snapshot. Never request a grant just to open Inbox.
export function InboxAlarms() {
  const privateInbox = useApp(state => !state.hostedDemo && !state.pairing?.member && state.parts.meta?.you?.kind !== "member");
  return privateInbox ? <UpcomingAlarms /> : null;
}

function UpcomingAlarms() {
  const visible = useAppActive(useOnShow());
  const [alarms, show] = useState<PhoneAlarm[]>([]);
  const [expanded, expand] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!visible) return;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const mine = ++generation;
      const list = await listPhoneAlarms().catch(() => []);
      if (mine !== generation) return;
      clearTimeout(timer);
      const now = Date.now();
      const next = list.filter(a => Number.isFinite(a.at) && a.at > now).sort((a, b) => a.at - b.at);
      show(next);
      if (next.length <= 3) expand(false);
      // Do not wait for a network sync or a native event when the next alarm rings.
      if (next.length) timer = setTimeout(() => {
        show(rows => rows.filter(a => a.at > Date.now()));
        void load();
      }, Math.min(next[0].at - now, 2_147_483_647));
    };
    const unsubscribe = subscribePhoneAlarms(() => void load());
    void load();
    return () => { generation++; clearTimeout(timer); unsubscribe(); };
  }, [visible, revision]);

  if (!alarms.length) return null;
  const cancel = (alarm: PhoneAlarm) => Alert.alert("Cancel alarm?", `${alarm.title}\n${when(alarm.at)}`, [
    { text: "Keep alarm", style: "cancel" },
    { text: "Cancel alarm", style: "destructive", onPress: async () => {
      try { await cancelPhoneAlarm(alarm.id); }
      catch { Alert.alert("Couldn’t cancel this alarm", "Check whether it’s still scheduled."); }
      finally { refresh(n => n + 1); }
    } },
  ]);
  return <View>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}>
      <T variant="title2" accessibilityRole="header" style={{ flex: 1 }}>Alarms</T>
      {alarms.length > 3 && <Tap feel="select" accessibilityLabel={expanded ? "Show fewer alarms" : "See all alarms"} accessibilityState={{ expanded }} onPress={() => expand(!expanded)} style={{ minHeight: 44, paddingLeft: space.sm, justifyContent: "center" }}>
        <T color="ink2" weight="500" variant="footnote">{expanded ? "Show less" : "See all"}</T>
      </Tap>}
    </View>
    <Group flat inset={space.lg + 44 + space.md}>
      {(expanded ? alarms : alarms.slice(0, 3)).map(alarm => <Row key={alarm.id}
        leading={<IconTile icon={AlarmClock} size={44} />} title={when(alarm.at)} titleLines={0}
        subtitle={alarm.title} subtitleLines={0}
        trailing={<IconButton icon={X} size={44} label={`Cancel ${alarm.title}, ${when(alarm.at)}`} onPress={() => cancel(alarm)} />} />)}
    </Group>
  </View>;
}
