// Marketplace › Added: everything added to the computer, what needs the person first. A row opens
// the item's own page: what it adds, which bots get it, how it stands, and how to change or remove it.
import { type Href, router, useLocalSearchParams } from "expo-router";
import { AppWindow, Bot as BotIcon, Puzzle, Workflow as FlowIcon, type LucideIcon } from "lucide-react-native";
import { useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { useOlderComputer } from "@/features/market/plugins/calls";
import { askToRun } from "@/features/market/plugins/PluginPage";
import { useCan, useHostMember, useOnline, usePart } from "@/state/hooks";
import { attempt } from "@/state/link";
import { BotAvatar, Button, Chip, Dot, EmptyState, Group, IconTile, Label, Page, PlainRows, Row, space, T } from "@/ui";
import { ADDON_KINDS, type AddonKind, type AddonTone, needsPerson } from "../../../../desktop/src/shared/addons";
import { type Addon, addonHref, checkConnection, giveBot, hasAddon, itemHref, removeAddon, resumeSignIn, setOn, useAdded, useAddonBots } from "./addons";

const ICONS: Record<AddonKind, LucideIcon> = { bot: BotIcon, app: AppWindow, plugin: Puzzle, flow: FlowIcon };
const DOT: Record<AddonTone, "success" | "warning" | "danger" | "neutral"> = { ok: "success", wait: "warning", warn: "warning", bad: "danger", off: "neutral" };
const go = (href: string) => router.push(href as Href);

/** Does the one step an item needs, or opens the page where it is done. */
export function fixAddon(item: Addon): void {
  if (item.fix?.serverId && (item.fix.kind === "sign-in" || item.fix.kind === "waiting")) void resumeSignIn(item);
  else if (item.fix?.kind === "check") void checkConnection(item);
  else go(addonHref(item));
}

function AddonRow({ item }: { item: Addon }) {
  return <Row leading={<IconTile icon={ICONS[item.kind]} />} title={item.name} titleLines={2} subtitle={item.state + " · " + item.who} subtitleLines={3}
    trailing={item.tone === "off" ? undefined : <Dot tone={DOT[item.tone]} />} chevron onPress={() => go(itemHref(item))} />;
}

export default function Added() {
  const items = useAdded();
  const [kind, setKind] = useState<AddonKind>();
  const kinds = ADDON_KINDS.filter((entry) => items.some((item) => item.kind === entry.id));
  const shown = items.filter((item) => !kind || item.kind === kind);
  const waiting = shown.filter(needsPerson);
  const rest = shown.filter((item) => !needsPerson(item));
  return (
    <Page title="Added">
      {kinds.length > 1 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm }}>
          <Chip label="All" selected={!kind} onPress={() => setKind(undefined)} />
          {kinds.map((entry) => <Chip key={entry.id} label={entry.label} selected={kind === entry.id} onPress={() => setKind(entry.id)} />)}
        </ScrollView>
      )}
      <PlainRows.Provider value>
      {waiting.length > 0 && <View><Label>Needs you</Label><Group>{waiting.map((item) => <AddonRow key={item.key} item={item} />)}</Group></View>}
      {rest.length > 0 && <View>{waiting.length > 0 && <Label>Added</Label>}<Group>{rest.map((item) => <AddonRow key={item.key} item={item} />)}</Group></View>}
      </PlainRows.Provider>
      {!shown.length && <EmptyState icon={Puzzle} title="Nothing added yet" text="Bots, apps, plugins and flows you add are listed here." />}
    </Page>
  );
}

const SCOPES = { bot: "agents", app: "mcp", plugin: "plugins", flow: "workflows" } as const;
const REMOVE = { bot: "delete", app: "delete", plugin: "uninstall", flow: "delete" } as const;

export function AddonPage() {
  const { key } = useLocalSearchParams<{ key: string }>();
  const item = useAdded().find((entry) => entry.key === key);
  return item ? <Item key={item.key} item={item} /> : <Page title="Added"><EmptyState title="This is no longer added" action="See what is added" onAction={() => router.replace("/market/added" as Href)} /></Page>;
}

function Item({ item }: { item: Addon }) {
  const online = useOnline();
  const canManage = useCan(SCOPES[item.kind], "manage");
  const canRemove = useCan(SCOPES[item.kind], REMOVE[item.kind]);
  const bots = useAddonBots();
  const installed = usePart("plugins");
  const plugin = item.kind === "plugin" ? installed?.find((entry) => entry.id === item.id) : undefined;
  const older = useOlderComputer();
  const member = useHostMember();
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    const ok = await attempt(work().then(() => true), done);
    setBusy(false);
    return ok;
  };
  /** Turning a plugin on first says what it starts, as its own page does. */
  const turn = (on: boolean) => {
    const go = () => void run(() => setOn(item, on, plugin));
    if (on && plugin) askToRun(plugin, "turn on", go, older);
    else go();
  };
  const fix = () => {
    if (item.fix?.kind === "check" || item.fix?.serverId) void run(() => (item.fix?.kind === "check" ? checkConnection(item) : resumeSignIn(item)));
    else fixAddon(item);
  };
  const verb = item.kind === "plugin" ? "Uninstall" : "Remove";
  const remove = () => Alert.alert(verb + " " + item.name + "?", item.remove + " This can't be undone.", [
    { text: "Cancel", style: "cancel" },
    { text: verb, style: "destructive", onPress: () => void run(() => removeAddon(item), verb === "Uninstall" ? "Uninstalled" : "Removed").then((ok) => { if (ok) router.back(); }) },
  ]);
  // Only the owner may change which apps a bot has.
  const chooses = item.kind === "plugin" || (item.kind === "app" && !member);
  const off = !online || busy || !canManage;
  return (
    <Page title={item.name}>
      <Group>
        <View style={{ padding: space.lg, gap: space.md }}>
          <View accessible accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Dot tone={DOT[item.tone]} />
            <T variant="headline" style={{ flex: 1 }}>{item.state}</T>
          </View>
          <T color="ink2">{"Adds: " + item.adds}</T>
          <T color="ink2">{"For: " + item.who}</T>
          {item.fix && canManage && <Button title={item.fix.label} wide loading={busy} disabled={!online} onPress={fix} />}
        </View>
      </Group>
      <Group>
        {item.on !== undefined && <Row title="On" toggled={item.on} disabled={off} onToggle={turn} />}
        {item.kind === "app" && item.on && !item.fix && <Row title="Check connection" tone="accent" disabled={off} onPress={() => void run(() => checkConnection(item))} />}
        <Row title={item.kind === "bot" ? "Open bot" : item.kind === "flow" ? "Open flow" : "Settings"} chevron onPress={() => go(addonHref(item))} />
      </Group>
      {chooses && bots.length > 0 && (
        <View>
          <Label>Which bots get it</Label>
          <Group>
            {bots.map((bot) => <Row key={bot.id} title={bot.name} leading={<BotAvatar bot={bot} size={32} badge={false} />} disabled={off || !item.on}
              toggled={hasAddon(item, bot, plugin)} onToggle={(on) => void run(() => giveBot(item, bot, on, bots, plugin))} />)}
          </Group>
        </View>
      )}
      {item.keep && <T variant="footnote" color="muted">{item.keep}</T>}
      {item.remove && canRemove && <Group><Row title={verb + " " + item.name} titleLines={2} tone="danger" disabled={!online || busy} onPress={remove} /></Group>}
    </Page>
  );
}
