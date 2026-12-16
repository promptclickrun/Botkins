import { useState } from "react";
import { View } from "react-native";
import type { InstallBots } from "@/link/types";
import { hostView } from "@/state/link";
import { useApp } from "@/state/store";
import { installHost } from "@/state/unified";
import { BotAvatar, Group, Label, Row, T } from "@/ui";
import { installBotSelection, type InstallCapability, type InstallChoice } from "./installBotSelection";
import { useHostView } from "./useFleet";

export function useInstallBots(item?: string, capability?: InstallCapability) {
  const host = useApp(installHost);
  const synced = useApp(state => state.synced);
  const { parts, link } = useHostView(host ?? "");
  const [choice, setChoice] = useState<InstallChoice>();
  const selection = installBotSelection(host, parts, choice, item, capability);
  const online = synced && link === "online";
  const current = () => {
    const state = useApp.getState();
    if (!host || host !== installHost(state) || !state.synced) return false;
    const view = hostView(host);
    return view.link === "online" && (!selection.bots || !!installBotSelection(host, view.parts, choice, item, capability).bots);
  };
  return { ...selection, host, online, current,
    bots: online ? selection.bots : undefined,
    choose: (bots: InstallBots) => setChoice({ host, item, bots }),
  };
}

export function InstallBotsPicker({ selection, busy }: { selection: ReturnType<typeof useInstallBots>; busy: boolean }) {
  const { online, supported, available, allowAll, all, ids, choose, stale } = selection;
  if (!online || !supported) return <T color="muted">{online ? "Update the app on your computer to choose bots." : "Connect to your computer to choose bots."}</T>;
  return (
    <View>
      <Label>Use for</Label>
      <Group>
        {stale && <Row title="Clear selection" subtitle="A selected bot is no longer available." disabled={busy} onPress={() => choose([])} />}
        {allowAll && <Row title="All bots" subtitle="Includes new bots" disabled={busy} toggled={all} onToggle={on => choose(on ? "all" : [])} />}
        {!all && available.map(({ bot, id }) => (
          <Row key={bot.id} title={bot.name} leading={<BotAvatar bot={bot} size={32} badge={false} />} disabled={busy || stale}
            toggled={ids.includes(id)} onToggle={on => choose(on ? [...ids, id] : ids.filter(key => key !== id))} />
        ))}
        {!available.length && !allowAll && <Row title="No bots available" />}
      </Group>
    </View>
  );
}
