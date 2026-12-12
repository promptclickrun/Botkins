// The computer's own notifications (its Settings › Notifications): what it alerts about, and quiet
// hours. These are the computer's alerts, not this phone's, so they sit in a group of their own.
import DateTimePicker from "@react-native-community/datetimepicker";
import { router } from "expo-router";
import { AlarmClock, BellOff, BellRing, CircleHelp, Mail, MessageCircle, Repeat } from "lucide-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import type { NotificationSettings } from "@/link/types";
import { attempt, callHost } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { Group, IconTile, Label, Page, Row, space, T, useTheme } from "@/ui";
import { clockToDate, dateToClock } from "./computer";
import { useHeld } from "./shared";
import { settingsOnline, settingsTarget } from "./SettingsGate";
import { useHostView } from "./useFleet";

type Quiet = NotificationSettings["quietHours"];

const timeWords = (clock: string) => clockToDate(clock).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function useComputerAlerts() {
  const serverId = useApp(settingsTarget) ?? "";
  const view = useHostView(serverId);
  const owner = !view.pairing?.member && view.parts.meta?.serverId === serverId && view.parts.meta.you?.kind !== "member";
  const [alerts, hold] = useHeld(owner ? view.parts.settings?.notifications : undefined);
  const online = view.link === "online" && owner;
  const set = (patch: Partial<NotificationSettings>) => {
    const state = useApp.getState();
    if (!online || !alerts || settingsTarget(state) !== serverId || !settingsOnline(state)) return showToast("Reconnect to this computer to change notifications.", "error");
    void hold(patch, () => callHost(serverId, "setPreferences", { notifications: { ...alerts, ...patch } }));
  };
  return { online, alerts, set, serverId, computer: view.parts.meta?.name, capabilities: view.parts.meta?.capabilities ?? [] };
}

export function QuietHours() {
  const theme = useTheme();
  const { colors } = theme;
  const { online, alerts, set, computer } = useComputerAlerts();
  const [picking, setPicking] = useState<"from" | "to">();
  if (!alerts?.quietHours) return <Page title="Quiet hours"><T>Update the app on your computer.</T></Page>;
  const quiet = alerts.quietHours;
  const setQuiet = (patch: Partial<Quiet>) => {
    const quietHours = { ...quiet, ...patch };
    set({ quietHours });
  };

  const timeRow = (which: "from" | "to") => {
    const open = picking === which;
    return (
      <View key={which}>
        <Row title={which === "from" ? "From" : "To"} value={timeWords(quiet[which])} disabled={!online} onPress={() => setPicking(open ? undefined : which)} />
        {online && open && (
          <View style={{ alignItems: "center", paddingHorizontal: space.sm, paddingBottom: space.sm }}>
            <DateTimePicker
              value={clockToDate(quiet[which])}
              mode="time"
              display={Platform.OS === "ios" ? "spinner" : "default"}
              themeVariant={theme.dark ? "dark" : "light"}
              textColor={colors.ink}
              accentColor={colors.accent}
              onValueChange={(_event, date) => {
                if (Platform.OS !== "ios") setPicking(undefined);
                if (date && dateToClock(date) !== quiet[which]) setQuiet({ [which]: dateToClock(date) });
              }}
              onDismiss={() => setPicking(undefined)}
            />
          </View>
        )}
      </View>
    );
  };

  return (
    <Page title="Quiet hours" caption={computer}>
      <Group>
        <Row leading={<IconTile icon={BellOff} color={colors.ink2} />} title="Silence notifications" titleLines={0} toggled={quiet.enabled} disabled={!online} onToggle={(enabled) => { setPicking(undefined); setQuiet({ enabled }); }} />
        {quiet.enabled && timeRow("from")}
        {quiet.enabled && timeRow("to")}
      </Group>
      <T variant="footnote" color="muted">Your computer skips alerts during these hours, in its local time. Phone alerts stay the same.</T>
    </Page>
  );
}

export function ComputerAlerts() {
  const { colors } = useTheme();
  const { online, alerts, set, serverId, capabilities } = useComputerAlerts();
  const canTest = capabilities.includes("maintenance-v1");
  const canRemind = capabilities.includes("proactive-team-v1");
  const canGoalLetters = capabilities.includes("goal-workspaces-v1");
  if (!alerts) return null;
  const quiet = alerts.quietHours;
  return (
    <>
      <View>
        <Label>On your computer</Label>
        <Group>
          {quiet && <Row leading={<IconTile icon={BellOff} color={colors.ink2} />} title="Quiet hours" subtitle={quiet.enabled ? `${timeWords(quiet.from)} to ${timeWords(quiet.to)}` : "Off"} subtitleLines={0} chevron onPress={() => router.push("/settings/quiet-hours")} />}
          <Row leading={<IconTile icon={MessageCircle} color={colors.ink2} />} title="Replies" subtitle="When a bot finishes in the background" toggled={alerts.replies} disabled={!online} onToggle={(replies) => set({ replies })} />
          <Row leading={<IconTile icon={Repeat} color={colors.ink2} />} title="Routines" subtitle="When a routine finishes or fails" toggled={alerts.routines} disabled={!online} onToggle={(routines) => set({ routines })} />
          <Row leading={<IconTile icon={CircleHelp} color={colors.ink2} />} title="Questions and approvals" subtitle="When a bot needs your answer" toggled={alerts.requests} disabled={!online} onToggle={(requests) => set({ requests })} />
          {/* One plain reminder for what is left waiting, for each person and their own phones too. No model. */}
          <Row
            leading={<IconTile icon={AlarmClock} color={colors.ink2} />}
            title="Reminders"
            subtitle={canRemind ? "Once, when a bot is left waiting on someone" : "Update the app on your computer"}
            toggled={canRemind && alerts.reminders !== false}
            disabled={!canRemind || !online}
            onToggle={(reminders) => set({ reminders })}
          />
          {canGoalLetters && (
            <Row
              leading={<IconTile icon={Mail} color={colors.ink2} />}
              title="Goal Briefing Letters"
              subtitle="Opt-in alert when an overnight Goal Briefing Letter arrives"
              subtitleLines={2}
              toggled={alerts.goalLetters === true}
              disabled={!online}
              onToggle={(goalLetters) => set({ goalLetters })}
            />
          )}
          <Row
            leading={<IconTile icon={BellRing} color={colors.ink2} />}
            title="Send test"
            subtitle={canTest ? "Shows on your computer" : "Update the app on your computer"}
            disabled={!canTest || !online}
            onPress={() => void attempt(callHost(serverId, "testNotification"), "Sent. Nothing? Allow Botkins in your computer's system settings.")}
          />
        </Group>
      </View>
    </>
  );
}
