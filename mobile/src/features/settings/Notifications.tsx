// Settings › Notifications: whether this phone is told about replies, requests and routines, what a
// notification shows, and Live Activities. The choices are kept on the computer for this phone, so
// it knows what to send; the switch that turns everything on is this phone's own. Under them, the
// computer's own notifications (ComputerAlerts).
import { Bell, BellRing, CircleHelp, Download, Eye, LayoutGrid, Mail, MessageCircle, Repeat, Smartphone } from "lucide-react-native";
import { useState } from "react";
import { Linking, View } from "react-native";
import type { PushPrefs } from "@/link/types";
import { useBots } from "@/state/hooks";
import { attempt, callHost } from "@/state/link";
import { disablePush, enablePush, pushDefaults, updatePushPrefs, usePush, usePushPrefs } from "@/state/push";
import { toggleAllowedBot } from "@/state/pushPrefs";
import { showToast, useApp } from "@/state/store";
import { BotAvatar, Group, IconTile, Label, Page, Row, Segmented, space, T, useTheme } from "@/ui";
import { ComputerAlerts } from "./ComputerAlerts";
import { settingsOnline, settingsTarget } from "./SettingsGate";
import { useHostView } from "./useFleet";

export default function Notifications() {
  const serverId = useApp(settingsTarget) ?? "";
  return <PhoneNotifications key={serverId} serverId={serverId} />;
}

function PhoneNotifications({ serverId }: { serverId: string }) {
  const { colors } = useTheme();
  const view = useHostView(serverId);
  const meta = view.parts.meta;
  const online = useApp(settingsOnline);
  const supported = meta?.capabilities.includes("push-v1");
  const member = view.pairing?.member || meta?.you?.kind === "member";
  const canUpdate = meta?.capabilities.includes("app-update-v1");
  const canSpaces = meta?.capabilities.includes("space-alerts-v1");
  const canGoalLetters = meta?.capabilities.includes("goal-workspaces-v1");
  const bots = useBots();
  const { wanted, status, problem } = usePush();
  const saved = usePushPrefs();
  const [busy, setBusy] = useState(false);
  // A switch holds its new place until the computer says it changed.
  const [pending, setPending] = useState<Partial<PushPrefs>>({});
  const prefs = { ...pushDefaults, ...saved, ...pending };
  const botsFilter = prefs.bots ?? { mode: "all" as const, ids: [] as string[] };
  const canConfigure = online && !!supported;
  const on = wanted && (status === "on" || !canConfigure);

  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      if (next) {
        const result = await enablePush();
        if (result === "denied") showToast("Notifications are off for Botkins in Settings.", "error");
      } else await disablePush();
    } catch {
      showToast("Couldn't change notifications on this phone. Try again.", "error");
    } finally {
      setBusy(false);
    }
  };
  const set = async (patch: Partial<PushPrefs>) => {
    setPending((held) => ({ ...held, ...patch }));
    await attempt(updatePushPrefs(patch));
    setPending((held) => {
      const rest = { ...held };
      for (const name of Object.keys(patch) as (keyof PushPrefs)[]) delete rest[name];
      return rest;
    });
  };

  if (status === "unsupported")
    return (
      <Page title="Notifications">
        <T variant="subhead" color="muted">
          Update the app to get notifications.
        </T>
        {online && !member && <ComputerAlerts />}
      </Page>
    );

  return (
    <Page title="Notifications">
      <Group>
        <Row
          leading={<IconTile icon={on ? BellRing : Bell} color={on ? colors.accent : colors.ink2} />}
          title="Notifications"
          subtitle={!online ? "Reconnect to your computer to change alert options" : !supported ? "Update Botkins on your computer" : status === "denied" ? "Off in Settings" : (problem ?? undefined)}
          subtitleLines={2}
          toggled={on}
          disabled={busy || (!on && !canConfigure)}
          onToggle={(next) => void toggle(next)}
        />
        {status === "denied" && <Row key="settings" title="Open Settings" tone="accent" onPress={() => void Linking.openSettings()} />}
      </Group>

      {on && canConfigure && (
        <>
          <View>
            <Label>Tell me when</Label>
            <Group>
              <Row leading={<IconTile icon={MessageCircle} color={colors.ink2} />} title="A bot replies" toggled={prefs.replies} onToggle={(replies) => void set({ replies })} />
              <Row leading={<IconTile icon={CircleHelp} color={colors.ink2} />} title="A bot needs me" subtitle="Approvals and questions" toggled={prefs.requests} onToggle={(requests) => void set({ requests })} />
              <Row leading={<IconTile icon={Repeat} color={colors.ink2} />} title="A routine finishes" subtitle="Each routine can also be made quiet" toggled={prefs.routines} onToggle={(routines) => void set({ routines })} />
              {/* "space-alerts-v1": each space has its own "Notify me" (Off, Once a day, Every change) in its Share sheet; this turns them all off for this phone. */}
              {canSpaces && <Row leading={<IconTile icon={LayoutGrid} color={colors.ink2} />} title="Spaces" subtitle="Notes and changes, as each space is set" toggled={prefs.spaces !== false} onToggle={(spaces) => void set({ spaces })} />}
              {/* "goal-workspaces-v1": opt-in alerts when an overnight Goal Briefing Letter arrives (off by default). */}
              {canGoalLetters && !member && (
                <Row
                  leading={<IconTile icon={Mail} color={colors.ink2} />}
                  title="Goal Briefing Letters"
                  subtitle="Opt-in alert when an overnight Goal Briefing Letter arrives"
                  subtitleLines={2}
                  toggled={prefs.goalLetters === true}
                  onToggle={(goalLetters) => void set({ goalLetters })}
                />
              )}
              {/* "app-update-v1": a computer from before leaves the choice out, and it counts as on. */}
              {canUpdate && !member && (
                <Row leading={<IconTile icon={Download} color={colors.ink2} />} title="A Botkins update is out" subtitle="For your computer" toggled={prefs.updates !== false} onToggle={(updates) => void set({ updates })} />
              )}
            </Group>
          </View>

          {bots.length > 0 && (
            <View>
              <Label>Bots</Label>
              <Group>
                <View style={{ padding: space.lg }}>
                  <Segmented
                    options={[
                      { value: "all", label: "All bots" },
                      { value: "only", label: "Only these" },
                    ]}
                    value={botsFilter.mode}
                    onChange={(mode) => void set({ bots: { mode: mode === "only" ? "only" : "all", ids: botsFilter.ids } })}
                  />
                </View>
                {botsFilter.mode === "only" &&
                  bots.map((bot) => (
                    <Row
                      key={bot.id}
                      leading={<BotAvatar bot={bot} size={36} badge={false} />}
                      title={bot.name}
                      subtitle={bot.hostName ? bot.hostName : bot.role || undefined}
                      toggled={botsFilter.ids.includes(bot.id)}
                      disabled={!online}
                      onToggle={(checked) => void set({ bots: toggleAllowedBot(botsFilter, bot.id, checked) })}
                    />
                  ))}
              </Group>
              <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
                Filters replies, routines, and spaces. Approvals, questions, @mentions, and updates still come through.
              </T>
            </View>
          )}

          <View>
            <Label>What shows</Label>
            <Group>
              <Row leading={<IconTile icon={Eye} color={colors.ink2} />} title="Show previews" subtitle="The first line of a reply" toggled={prefs.previews} onToggle={(previews) => void set({ previews })} />
              <Row leading={<IconTile icon={Smartphone} color={colors.ink2} />} title="Live Activities" subtitle="A turn on the Lock Screen and in the Dynamic Island" subtitleLines={2} toggled={prefs.activities} onToggle={(activities) => void set({ activities })} />
            </Group>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
              What a notification says is sealed between your computer and this phone. A Live Activity shows a step's name only with previews on.
            </T>
          </View>

          {!member && <Group>
            <Row title="Send a test" tone="accent" disabled={!online} onPress={() => void attempt(callHost(serverId, "link.push.test"), "Sent")} />
          </Group>}
        </>
      )}

      {online && !member && <ComputerAlerts />}
    </Page>
  );
}
