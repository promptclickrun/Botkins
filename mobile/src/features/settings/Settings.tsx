import { router } from "expo-router";
import {
  AudioLines, Bell, BookOpen, Boxes, BrainCircuit, Bug, ChartColumn, Clock3, Cpu, FlaskConical, GitBranch, HardDrive, ImagePlus,
  Info, KeyRound, Layers, LibraryBig, MapPin, MessageCircle, MonitorCog, MonitorSmartphone, MoonStar, Palette, Puzzle,
  Radio, Route, Search, SearchX, ShieldCheck, SlidersHorizontal, Smartphone, Store, UserRound, Users, UsersRound, Watch, Webhook, Wrench, X,
  type LucideIcon,
} from "lucide-react-native";
import { useState } from "react";
import { useWindowDimensions, View } from "react-native";
import type { Preferences } from "@/link/types";
import { locationSettingSummary } from "@/device/geofencesLogic";
import { useHooksStore } from "@/features/hooks/data";
import { defaultProviderOf, describeChoice } from "@/features/models/shared";
import { hasProviderUpdate } from "@/features/models/providerSummary";
import { FaceMenuButton } from "@/features/face/FaceMenuButton";
import { MEASURE } from "@/features/face/layout/geometry";
import { leaveFacePage } from "@/features/face/navigation";
import { PersonBadge } from "@/features/chat/PersonBadge";
import { useGeofencePrefs } from "@/state/geofencePrefs";
import { useBots, usePart, useProviders, useSettings, useSkills } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { usePush } from "@/state/push";
import { useApp } from "@/state/store";
import { Button, Group, IconButton, Label, LiquidSearchField, Page, Row, space, T, useShape, useTheme } from "@/ui";
import { changeAppearance } from "./changes";
import { ComputerInUse } from "./ComputerInUse";
import { DesktopEnrollments } from "./DesktopEnrollments";
import { type Destination, destinations, directory, hrefOf, settingsResults } from "./directory";
import { fleetSummary } from "./fleet";
import { OMP_MIGRATED_NOTICE } from "../../../../desktop/src/shared/harness";
import { useSettingsAccess } from "./SettingsGate";
import { useFleetHosts, useFleetUpdates } from "./useFleet";
import { useProfilePerson } from "./useProfilePerson";

export const APPROVAL_SHORT: Record<Preferences["approval"], string> = { ask: "Ask every time", read: "Reading", assisted: "Model decides", all: "Everything" };

const icons: Record<string, LucideIcon> = {
  models: BrainCircuit, providers: Boxes, router: Route, usage: ChartColumn, appearance: Palette, chat: MessageCircle,
  voice: AudioLines, notifications: Bell, peopleHub: UsersRound, connections: Puzzle, security: ShieldCheck,
  devices: MonitorSmartphone, advanced: SlidersHorizontal, profile: UserRound, team: UsersRound, people: Users, personalities: UserRound,
  computers: Layers, tools: Wrench, added: Store, skills: LibraryBig, hooks: Webhook, github: GitBranch, channels: Radio, wiki: BookOpen, harness: Cpu, runtime: MonitorCog, images: ImagePlus, artifacts: LibraryBig,
  location: MapPin, watch: Watch, device: Smartphone, quiet: MoonStar, style: Palette, storage: HardDrive,
  about: Info, experimental: FlaskConical, feedback: Bug, history: Clock3, credentials: KeyRound, approvals: ShieldCheck,
};

type Summaries = Record<string, string | undefined>;

function ProfileRow({ row }: { row: Destination }) {
  const person = useProfilePerson(row.title);
  return <Row leading={<PersonBadge size={42} person={person} />}
    title={person.name} subtitle={person.subtitle} titleLines={0} subtitleLines={0} chevron onPress={() => router.push(hrefOf(row))} />;
}

function HapticsRow() {
  const haptics = usePrefs(s => s.haptics);
  return <Row title="Haptics" toggled={haptics} onToggle={next => changeAppearance({ haptics: next })} />;
}

export function DirectoryRows({ rows, summaries = {}, home = false }: { rows: Destination[]; summaries?: Summaries; home?: boolean }) {
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const shape = useShape();
  const width = Math.min(MEASURE, windowWidth - shape.left - shape.right - (shape.margins.marginRight ?? 0));
  const { colors, type } = useTheme();
  if (!rows.length) return null;
  return (
    <Group inset={home ? space.lg : space.lg + 20 + space.md}>
      {rows.map(row => {
        if (row.key === "haptics") return <HapticsRow key={row.key} />;
        if (row.key === "profile" && home) return <ProfileRow key={row.key} row={row} />;
        const Icon = icons[row.key] ?? SlidersHorizontal;
        const title = row.title;
        const value = summaries[row.key];
        const inline = value && !row.subtitle && (title.length + value.length) * type.callout.fontSize * fontScale * 0.6 < width - 175;
        return <Row key={row.key} title={title} titleLines={0} subtitleLines={0} subtitle={row.subtitle ?? (inline ? undefined : value)}
          leading={!home && <Icon size={20} color={colors.muted} strokeWidth={1.9} />}
          value={inline ? value : undefined} chevron onPress={() => router.push(hrefOf(row))} />;
      })}
    </Group>
  );
}

function MigrationNotice() {
  const settings = useSettings();
  if (!settings?.ompMigrated) return null;
  return <Group><View style={{ padding: space.lg, gap: space.md }}>
    <T variant="subhead">{OMP_MIGRATED_NOTICE}</T>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      <Button title="Dismiss" variant="ghost" size="sm" onPress={() => void attempt(api.setPreferences({ ompMigrated: null }))} />
    </View>
  </View></Group>;
}

function useFleetSummary() {
  const hosts = useFleetHosts();
  const { updates } = useFleetUpdates(hosts);
  return fleetSummary(hosts, updates).line;
}

export default function Settings() {
  const access = useSettingsAccess();
  const shape = useShape();
  const [toolbarInRail, setToolbarInRail] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState("");
  const searching = !!query.trim();
  const pages = directory(access);
  const found = settingsResults(pages, query);
  const settings = useSettings();
  const team = usePart("team");
  const mode = usePrefs(s => s.mode);
  const push = usePush(s => s.status === "on" ? "On" : s.status === "off" ? (s.wanted ? "Pending" : "Off") : undefined);
  const meta = usePart("meta");
  const providers = useProviders(access.agents);
  const models = useApp(s => s.modelsHostId === meta?.serverId ? s.models : undefined);
  const devices = useFleetSummary();
  const updates = access.owner && providers?.filter(p => p.enabled && hasProviderUpdate(p.cliUpdate)).length;
  const requests = access.owner && team && "requests" in team ? team.requests.length : 0;
  const bots = useBots().filter(bot => !bot.hostId || bot.hostId === meta?.serverId);
  const summary: Summaries = {
    models: settings?.model && describeChoice(settings.model, models, defaultProviderOf(providers)).name,
    providers: updates ? `${updates} update${updates === 1 ? "" : "s"}` : providers && `${providers.filter(p => p.connected && p.enabled).length} connected`,
    router: settings?.router?.enabled && settings.router.pool?.length ? "On" : "Off",
    appearance: mode === "system" ? "System" : mode === "dark" ? "Dark" : "Light",
    notifications: access.owner && access.quiet && settings?.notifications?.quietHours?.enabled ? "Quiet hours" : push,
    peopleHub: requests ? `${requests} pending` : access.agents ? `${bots.length} bot${bots.length === 1 ? "" : "s"}` : undefined,
    security: access.owner && settings?.approval ? APPROVAL_SHORT[settings.approval] : undefined, devices,
  };
  const submit = () => {
    const first = found[0]?.rows[0];
    if (searching && first && first.key !== "haptics") router.push(hrefOf(first));
  };
  const search = {
    key: "search", label: showSearch ? "Close search" : "Search settings", symbol: showSearch ? "xmark.circle" : "magnifyingglass",
    run: () => { setQuery(""); setShowSearch(!showSearch); },
  };
  const close = { key: "close", label: "Close settings", symbol: "xmark", run: leaveFacePage };
  return (
    <Page destination title="Settings" leading={<FaceMenuButton variant="glass" toolbar={[close, search]} onToolbarPlaced={setToolbarInRail} />}
      keyboard viewKey={query} contentStyle={{ maxWidth: MEASURE + shape.left + shape.right, alignSelf: "center", width: "100%" }}
      actions={!toolbarInRail && <>
        <IconButton icon={showSearch ? SearchX : Search} size={48} variant="glass" label={search.label} onPress={search.run} />
        <IconButton icon={X} size={48} variant="glass" label={close.label} onPress={close.run} />
      </>}
      pinned={showSearch && <LiquidSearchField autoFocus value={query} onChangeText={setQuery} placeholder="Search settings" onSubmit={submit}
        style={{ maxWidth: MEASURE - 2 * space.xl, alignSelf: "center", width: "100%" }} />}>
      {!searching && <ComputerInUse />}
      {!searching && access.owner && <MigrationNotice />}
      {found.map(section => <View key={section.label}>
        {section.label !== "Account" && <T variant="subhead" color="muted" accessibilityRole="header" style={{ marginStart: space.lg, marginBottom: space.sm }}>{section.label}</T>}
        <DirectoryRows rows={section.rows} summaries={searching ? undefined : summary} home={!searching} />
      </View>)}
      {!found.length && <View style={{ alignItems: "center", gap: space.sm, paddingTop: space.lg }}>
        <T center color="muted">No settings found</T>
        <Button title="Show all settings" variant="ghost" onPress={() => setQuery("")} />
      </View>}
    </Page>
  );
}

function Hub({ id, summaries, children }: { id: string; summaries?: Summaries; children?: React.ReactNode }) {
  const pages = directory(useSettingsAccess());
  const item = pages.flatMap(page => page.rows).find(row => row.key === id);
  return <Page title={item?.title ?? "Settings"}>
    <DirectoryRows rows={destinations(pages, id)} summaries={summaries} />
    {children}
  </Page>;
}

export function Connections() {
  const tools = usePart("mcp");
  const access = useSettingsAccess();
  const skills = useSkills(access.skills);
  const disabled = usePart("skills")?.disabled;
  const serverId = usePart("meta")?.serverId;
  // Known once Hooks was opened on this computer; the count is not part of the phone's state.
  const hooks = useHooksStore(state => (state.host === serverId ? state.hooks : undefined));
  const pending = usePart("channels")?.filter(channel => !channel.hostId || channel.hostId === serverId)
    .reduce((count, channel) => count + (channel.pendingPairings?.length ?? 0), 0);
  return <Hub id="connections" summaries={{
    tools: tools && tools.filter(tool => tool.enabled).length + " on",
    skills: skills && skills.filter(skill => skill.enabled && !disabled?.includes(skill.name)).length + " on",
    channels: pending ? pending + " pending" : undefined,
    hooks: hooks ? hooks.filter(hook => hook.enabled).length + " on" : undefined,
  }} />;
}

export function Safety() {
  const settings = useSettings();
  return <Hub id="security" summaries={{ approvals: settings && APPROVAL_SHORT[settings.approval] }} />;
}

export function TeamAndPeople() {
  const meta = usePart("meta");
  const team = usePart("team");
  const member = team && "me" in team ? team : undefined;
  const teamwork = useSettings()?.teamwork;
  const bots = useBots().filter(bot => !bot.hostId || bot.hostId === meta?.serverId);
  const access = useSettingsAccess();
  return <Hub id="peopleHub" summaries={{ teamwork: teamwork === undefined ? undefined : teamwork ? "On" : "Off" }}>
    {member && meta && <Group>
      <Row title={member.team.name} subtitle={`${member.me.group.name} · ${member.me.role.name}`} chevron titleLines={0} subtitleLines={0}
        onPress={() => router.push({ pathname: "/settings/host/[id]", params: { id: meta.serverId } })} />
    </Group>}
    {access.agents && !!bots.length && <View><Label>Bots</Label><Group>
      {bots.map(bot => <Row key={bot.id} title={bot.name} subtitle={bot.role} titleLines={0} subtitleLines={0} chevron onPress={() => router.push({ pathname: "/bot/[id]", params: { id: bot.id } })} />)}
    </Group></View>}
  </Hub>;
}

export function SettingsDevices() {
  const devices = useFleetSummary();
  const geo = useGeofencePrefs();
  const settings = useSettings();
  const access = useSettingsAccess();
  return <Hub id="devices" summaries={{ computers: devices, location: locationSettingSummary(geo, access.owner ? settings?.timezones?.home : null) }}>
    <DesktopEnrollments />
  </Hub>;
}
