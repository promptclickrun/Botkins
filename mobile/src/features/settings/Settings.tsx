import { router, Stack } from "expo-router";
import {
  AudioLines, Bell, BookOpen, Boxes, BrainCircuit, Bug, ChartColumn, Clock3, Cpu, FlaskConical, GitBranch, HardDrive,
  Info, KeyRound, Layers, LibraryBig, MapPin, MessageCircle, MonitorSmartphone, MoonStar, Palette, PanelBottom, Puzzle,
  Radio, Route, Search, ShieldCheck, SlidersHorizontal, Smartphone, UserRound, Users, UsersRound, Watch, Webhook, Wrench, X,
  type LucideIcon,
} from "lucide-react-native";
import { useRef, useState } from "react";
import { ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import type { Preferences } from "@/link/types";
import { locationSettingSummary } from "@/device/geofencesLogic";
import { useHooksStore } from "@/features/hooks/data";
import { defaultProviderOf, describeChoice } from "@/features/models/shared";
import { hasProviderUpdate } from "@/features/models/providerSummary";
import { dictationSummary } from "@/features/voice/settings/summary";
import { useChatPrefs } from "@/state/chatPrefs";
import { useGeofencePrefs } from "@/state/geofencePrefs";
import { useBots, usePart, useProviders, useSettings, useSkills } from "@/state/hooks";
import { api, attempt, setSettingsHost } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useProfile } from "@/state/profile";
import { usePush } from "@/state/push";
import { useApp } from "@/state/store";
import { brand, Button, Chip, Dot, Group, IconButton, IconTile, Label, Page, radius, Row, space, T, themeById, useShape, useTheme } from "@/ui";
import { type Destination, destinations, directory, settingsResults } from "./directory";
import { fleetSummary } from "./fleet";
import { HARNESS_MIGRATION_NOTICE_TEXT, hasHarnessMigrationNotice, OMP_MIGRATED_NOTICE } from "./harnessChoices";
import { useSettingsAccess } from "./SettingsGate";
import { useFleetHosts, useFleetUpdates } from "./useFleet";

export const APPROVAL_SHORT: Record<Preferences["approval"], string> = { ask: "Always ask", read: "Reading", assisted: "Model decides", all: "Everything" };

const icons: Record<string, LucideIcon> = {
  models: BrainCircuit, providers: Boxes, router: Route, usage: ChartColumn, appearance: Palette, chat: MessageCircle,
  voice: AudioLines, notifications: Bell, peopleHub: UsersRound, connections: Puzzle, security: ShieldCheck,
  devices: MonitorSmartphone, advanced: SlidersHorizontal, profile: UserRound, team: UsersRound, people: Users, personalities: UserRound,
  computers: Layers, tools: Wrench, skills: LibraryBig, hooks: Webhook, github: GitBranch, channels: Radio, wiki: BookOpen, runtime: Cpu,
  location: MapPin, watch: Watch, device: Smartphone, tabs: PanelBottom, quiet: MoonStar, style: Palette, storage: HardDrive,
  about: Info, experimental: FlaskConical, feedback: Bug, history: Clock3, credentials: KeyRound, approvals: ShieldCheck,
};

type Summaries = Record<string, string | undefined>;

export function DirectoryRows({ rows, summaries = {} }: { rows: Destination[]; summaries?: Summaries }) {
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const shape = useShape();
  const width = windowWidth - shape.left - shape.right - (shape.margins.marginRight ?? 0);
  const { type } = useTheme();
  if (!rows.length) return null;
  return (
    <Group inset={60}>
      {rows.map(row => {
        const title = row.key === "profile" && !row.subtitle ? summaries.name || row.title : row.title;
        const value = summaries[row.key];
        const inline = value && !row.subtitle && (title.length + value.length) * type.callout.fontSize * fontScale * 0.6 < width - 175;
        return <Row key={row.key} title={title} titleLines={0} subtitleLines={0} subtitle={row.subtitle ?? (inline ? undefined : value)}
          leading={<IconTile icon={icons[row.key] ?? SlidersHorizontal} color={brand.tide} />}
          value={inline ? value : undefined} chevron onPress={() => router.push(row.href)} />;
      })}
    </Group>
  );
}

function SearchField({ value, onChange, submit }: { value: string; onChange: (value: string) => void; submit: (text: string) => void }) {
  const input = useRef<React.ComponentRef<typeof TextInput>>(null);
  const { colors, control, type, dark } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.md, gap: space.sm, backgroundColor: colors.sunken, borderRadius: radius.md }}>
      <Search size={18} color={colors.muted} />
      <TextInput ref={input} onChangeText={onChange} placeholder="Search settings" accessibilityLabel="Search settings"
        keyboardAppearance={dark ? "dark" : "light"} autoCapitalize="none" autoCorrect={false} returnKeyType="search" onSubmitEditing={event => submit(event.nativeEvent.text)}
        placeholderTextColor={colors.muted} selectionColor={colors.accent} style={[type.callout, { flex: 1, minHeight: control.field, color: colors.ink }]} />
      {!!value && <IconButton icon={X} label="Clear search" onPress={() => { input.current?.clear(); onChange(""); }} />}
    </View>
  );
}

function HostSelector() {
  const unified = useApp(s => s.unified);
  const hosts = useApp(s => s.unifiedHosts).filter(host => host.included);
  const target = useApp(s => s.settingsHostId ?? s.pairing?.serverId);
  if (!unified || hosts.length < 2) return null;
  return <View>
    <Label>Settings for computer</Label>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm, paddingVertical: space.sm }}>
      {hosts.map(host => <Chip key={host.id} label={host.name} selected={target === host.id}
        leading={<Dot tone={host.state === "online" ? "success" : "warning"} size={6} />} onPress={() => setSettingsHost(host.id)} />)}
    </ScrollView>
  </View>;
}

function MigrationNotice() {
  const settings = useSettings();
  const migrated = settings?.ompMigrated;
  if (!migrated && !hasHarnessMigrationNotice(settings)) return null;
  return <Group><View style={{ padding: space.lg, gap: space.md }}>
    <T variant="subhead">{migrated ? OMP_MIGRATED_NOTICE : HARNESS_MIGRATION_NOTICE_TEXT}</T>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      <Button title="Harness" variant="secondary" size="sm" onPress={() => router.push("/settings/harness")} />
      <Button title="Dismiss" variant="ghost" size="sm" onPress={() => void attempt(api.setPreferences(migrated ? { ompMigrated: null } : { harnessMigrationNotice: null }))} />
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
  const [query, setQuery] = useState("");
  const searching = !!query.trim();
  const pages = directory(access);
  const found = settingsResults(pages, query);
  const settings = useSettings();
  const team = usePart("team");
  const profile = useProfile(s => s.session);
  const mode = usePrefs(s => s.mode);
  const { themeId } = useTheme();
  const work = useChatPrefs(s => s.work);
  const voice = usePart("voice");
  const push = usePush(s => s.status === "on" ? "On" : s.status === "off" ? (s.wanted ? "Pending" : "Off") : undefined);
  const meta = usePart("meta");
  const providers = useProviders(access.agents);
  const models = useApp(s => s.modelsHostId === meta?.serverId ? s.models : undefined);
  const devices = useFleetSummary();
  const updates = access.owner && providers?.filter(p => p.enabled && hasProviderUpdate(p.cliUpdate)).length;
  const requests = access.owner && team && "requests" in team ? team.requests.length : 0;
  const bots = useBots().filter(bot => !bot.hostId || bot.hostId === meta?.serverId);
  const summary: Summaries = {
    name: profile?.name, profile: profile?.email || (meta?.you?.kind === "member" ? "Member" : access.owner ? "Owner" : undefined),
    models: settings?.model && describeChoice(settings.model, models, defaultProviderOf(providers)).name,
    providers: updates ? `${updates} update${updates === 1 ? "" : "s"}` : providers && `${providers.filter(p => p.connected && p.enabled).length} connected`,
    router: settings?.router?.enabled && settings.router.pool?.length ? "On" : "Off",
    appearance: `${mode === "system" ? "System" : mode === "dark" ? "Dark" : "Light"} · ${themeById(themeId).name}`,
    chat: "Work: " + work, voice: voice && dictationSummary(voice).value,
    notifications: access.owner && access.quiet && settings?.notifications?.quietHours?.enabled ? "Quiet hours" : push,
    peopleHub: requests ? `${requests} pending` : access.agents ? `${bots.length} bot${bots.length === 1 ? "" : "s"}` : undefined,
    security: access.owner && settings?.approval ? APPROVAL_SHORT[settings.approval] : undefined, devices,
  };
  const submit = (text: string) => {
    if (!text.trim()) return;
    const first = settingsResults(pages, text)[0]?.rows[0];
    if (first) router.push(first.href);
  };
  return (
    <Page keyboard viewKey={query} pinned={<SearchField value={query} onChange={setQuery} submit={submit} />}>
      <Stack.Screen options={{ headerTitle: "Settings", headerRight: () => <IconButton icon={Clock3} size={44} label="Recent changes" onPress={() => router.push("/settings/history")} /> }} />
      <HostSelector />
      {!searching && access.owner && <MigrationNotice />}
      {found.map(section => <View key={section.label}>
        <Label>{section.label}</Label>
        <DirectoryRows rows={section.rows} summaries={searching ? undefined : summary} />
      </View>)}
      {!found.length && <View style={{ gap: space.sm }}>
        <T center color="muted">No settings found</T>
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
  const pages = directory(access);
  return <Hub id="peopleHub" summaries={{ teamwork: teamwork === undefined ? undefined : teamwork ? "On" : "Off" }}>
    <DirectoryRows rows={pages.filter(page => page.label === "Account").flatMap(page => page.rows)} />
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
    <DirectoryRows rows={directory(access).flatMap(page => page.rows).filter(row => row.key === "device" || row.key === "tabs")} />
  </Hub>;
}
