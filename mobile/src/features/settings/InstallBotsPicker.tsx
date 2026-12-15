import { useState } from "react";
import { View } from "react-native";
import type { InstallBots } from "@/link/types";
import { hostView } from "@/state/link";
import { useApp } from "@/state/store";
import { installHost } from "@/state/unified";
import { BotAvatar, Group, Label, Row, T } from "@/ui";
import { useHostView } from "./useFleet";

export function useInstallBots(item?: string) {
  const host = useApp(installHost);
  const synced = useApp(state => state.synced);
  const { parts, link } = useHostView(host ?? "");
  const [choice, setChoice] = useState<{ host?: string; item?: string; bots: InstallBots }>();
  const selected = choice?.host === host && choice?.item === item ? choice?.bots : undefined;
  const supported = parts.meta?.capabilities.includes("install-bots-v1");
  const online = synced && link === "online";
  const role = parts.team && "me" in parts.team ? parts.team.me.role : undefined;
  const allowAll = (!role && parts.meta?.you?.kind !== "member") || role?.bots === "all";
  const available = (parts.bots ?? []).filter(bot => allowAll || role?.bots.includes(bot.id));
  const stale = Array.isArray(selected) && selected.some(id => !available.some(bot => bot.id === id));
  const valid = selected === "all" ? allowAll : selected?.length && !stale;
  const current = () => {
    const state = useApp.getState();
    return !!host && host === installHost(state) && state.synced && hostView(host).link === "online";
  };
  return { host, online, supported, current, available, allowAll, selected, stale,
    bots: online && supported && valid ? selected : undefined,
    choose: (bots: InstallBots) => setChoice({ host, item, bots }),
  };
}

export function InstallBotsPicker({ selection, busy }: { selection: ReturnType<typeof useInstallBots>; busy: boolean }) {
  const { online, supported, available, allowAll, selected, choose, stale } = selection;
  if (!online || !supported) return <T color="muted">{online ? "Update the app on your computer to choose bots." : "Connect to your computer to choose bots."}</T>;
  const all = allowAll && selected === "all";
  const ids = Array.isArray(selected) ? selected : [];
  return (
    <View>
      <Label>Use for</Label>
      <Group>
        {stale && <Row title="Clear selection" subtitle="A selected bot is no longer available." disabled={busy} onPress={() => choose([])} />}
        {allowAll && <Row title="All bots" subtitle="Includes new bots" disabled={busy} toggled={all} onToggle={on => choose(on ? "all" : [])} />}
        {!all && available.map(bot => (
          <Row key={bot.id} title={bot.name} leading={<BotAvatar bot={bot} size={32} badge={false} />} disabled={busy}
            toggled={ids.includes(bot.id)} onToggle={on => choose(on ? [...ids, bot.id] : ids.filter(id => id !== bot.id))} />
        ))}
        {!available.length && !allowAll && <Row title="No bots available" />}
      </Group>
    </View>
  );
}
