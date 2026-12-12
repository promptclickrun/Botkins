// Settings, cleaned up as the owner laid it out (2026-12-05), in the Channels style: a search at the
// top that finds any row in any group ("harness", "cache", "node", "mcp", "vault") and opens it at
// once on Return; your account and the computers card; then the settings of this phone, "This phone",
// kept apart from the settings that live on the computer, under the computer's own name ("Bots",
// "Safety", "Connections"); and last Usage, Advanced (harness, tool loading, prompt cache, Claude
// artifacts, built-in browser), Experimental, Send feedback and About. Rows carry a value or a
// chevron and say no more than their name unless a line adds something.
import { type Href, router } from "expo-router";
import {
  AudioLines,
  Bell,
  Bug,
  BookOpen,
  ChartColumn,
  FlaskConical,
  FolderLock,
  GitBranch,
  Info,
  KeyRound,
  Layers,
  LibraryBig,
  MapPin,
  MessagesSquare,
  Monitor,
  PanelBottom,
  Radio,
  Search,
  Settings2,
  Smartphone,
  SunMoon,
  UserRound,
  Users,
  UsersRound,
  Watch,
  Wrench,
  X,
  Boxes,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react-native";
import { type ReactNode, useState } from "react";
import { Alert, Platform, ScrollView, TextInput, View } from "react-native";
import type { Preferences } from "@/link/types";
import { useHostMember, usePart, useProviders, useSettings, useSkills } from "@/state/hooks";
import { api, attempt, setSettingsHost, unpair } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useGeofencePrefs } from "@/state/geofencePrefs";
import { locationSettingSummary } from "@/device/geofencesLogic";
import { useApp } from "@/state/store";
import { useProfile } from "@/state/profile";
import { can } from "@/state/team";
import { Badge, backdropById, brand, Button, Chip, Dot, Glass, Group, IconTile, Label, Page, radius, Row, space, T, Tap, tint, useTheme } from "@/ui";
import { themeById } from "@/ui/themes";
import { HostChips } from "./FleetRows";
import { fleetSummary } from "./fleet";
import { HARNESS_MIGRATION_NOTICE_TEXT, hasHarnessMigrationNotice, OMP_MIGRATED_NOTICE } from "./harnessChoices";
import { findSettings } from "./search";
import { useFleetHosts, useFleetUpdates } from "./useFleet";

export const APPROVAL_SHORT: Record<Preferences["approval"], string> = { ask: "Always ask", read: "Reading", assisted: "Model decides", all: "Everything" };

/** Where each row opens, for Return in the search. */
export const ROW_ROUTES: Record<string, string> = {
  profile: "/profile",
  computers: "/settings/computers",
  appearance: "/settings/appearance",
  notifications: "/settings/notifications",
  tabs: "/settings/tabs",
  location: "/settings/location",
  device: "/tools/device",
  watch: "/settings/watch",
  general: "/settings/general",
  models: "/models",
  chat: "/settings/chat",
  teamwork: "/settings/teamwork",
  voice: "/settings/voice",
  team: "/settings/team",
  approvals: "/settings/approvals",
  access: "/settings/access",
  credentials: "/credentials",
  tools: "/tools",
  skills: "/skills",
  channels: "/settings/channels",
  github: "/settings/github",
  wiki: "/wiki",
  people: "/people",
  usage: "/settings/usage",
  advanced: "/settings/advanced",
  experimental: "/settings/experimental",
  feedback: "/settings/feedback",
  about: "/settings/about",
};

/** A row of Settings: what search reads, and the row itself. */
type Item = { key: string; title: string; subtitle?: string; words?: string; node: ReactNode };
type Section = { key: string; label?: string; rows: Item[] };

/** What a search for the computers' own settings finds: the fleet card, as a row. */
/** What a search for Advanced finds: the runtime plumbing that lives there. */
export const ADVANCED_WORDS = "advanced harness botkins next standard engine pi copilot sdk provider cli codex claude code opencode tool loading deferred always on demand prompt cache keep longer tool timeout claude artifacts built-in browser native browser headless node host";

export const COMPUTERS_WORDS = "computers hosts teams pair connect join switch unified update updates version storage cache background running startup control screen remote devices phones gadgets forget unpair";

function SearchField({ value, onChange, onSubmit }: { value: string; onChange: (text: string) => void; onSubmit?: () => void }) {
  const { colors, dark, type, control } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const inner = (
    <>
      <Search size={17} color={colors.muted} strokeWidth={2.3} />
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder="Search settings"
        placeholderTextColor={colors.faint}
        keyboardAppearance={dark ? "dark" : "light"}
        selectionColor={colors.accent}
        autoCorrect={false}
        returnKeyType="search"
        onSubmitEditing={onSubmit}
        maxFontSizeMultiplier={1.3}
        accessibilityLabel="Search settings"
        style={[type.callout, { flex: 1, color: colors.ink, paddingVertical: 0, height: control.field }]}
      />
      {!!value && (
        <Tap onPress={() => onChange("")} accessibilityLabel="Clear search" feel="select" sink={0.9} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: colors.faint, alignItems: "center", justifyContent: "center" }}>
            <X size={12} color={colors.sunken} strokeWidth={3} />
          </View>
        </Tap>
      )}
    </>
  );
  const frame = { height: control.field, flexDirection: "row" as const, alignItems: "center" as const, gap: space.sm, paddingLeft: space.md, borderRadius: radius.md, overflow: "hidden" as const };
  if (hasBackdrop) return <Glass tintColor={tint(colors.surface, dark ? 0.28 : 0.42)} style={frame}>{inner}</Glass>;
  return <View style={[frame, { backgroundColor: colors.sunken }]}>{inner}</View>;
}

/** The card at the top: every computer in one line, each as a small chip, opening Settings › Computers. */
function ComputersCard() {
  const { colors } = useTheme();
  const hosts = useFleetHosts();
  const { updates } = useFleetUpdates(hosts);
  const summary = fleetSummary(hosts, updates);
  const one = hosts.length === 1 ? hosts[0] : undefined;
  return (
    <Tap onPress={() => router.push("/settings/computers")} feel="select" accessibilityRole="button" accessibilityLabel={(one ? one.name : "All computers") + ", " + summary.line} style={{ backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.lg, gap: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <IconTile icon={one ? Monitor : Layers} color={one ? brand.tide : brand.fern} size={40} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="headline" numberOfLines={1}>
            {one ? one.name : "All computers"}
          </T>
          <T variant="footnote" color="muted" numberOfLines={1}>
            {summary.line}
          </T>
        </View>
        {summary.ready > 0 && <Badge label="Update" tone="warning" />}
      </View>
      {hosts.length > 1 && <HostChips hosts={hosts} />}
    </Tap>
  );
}

export default function Settings() {
  const { colors } = useTheme();
  const [query, setQuery] = useState("");
  const primaryId = useApp((state) => state.pairing?.serverId);
  const unified = useApp((state) => state.unified);
  const unifiedHosts = useApp((state) => state.unifiedHosts);
  const settingsHostPref = usePrefs((prefs) => prefs.settingsHost);
  const settings = useSettings();
  const providers = useProviders();
  const servers = usePart("mcp");
  const skills = useSkills();
  const skillsOff = usePart("skills")?.disabled;
  const meta = usePart("meta");
  const team = usePart("team");
  const channels = usePart("channels");
  const pendingPairings = (channels ?? []).reduce((n, c) => n + (c.pendingPairings?.length ?? 0), 0);
  const lightTheme = usePrefs((prefs) => prefs.lightTheme);
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const geofenceEnabled = useGeofencePrefs((state) => state.enabled);
  const geofenceBoundHostId = useGeofencePrefs((state) => state.boundHostId);
  const geofencePlaces = useGeofencePrefs((state) => state.places);
  const member = meta?.you?.kind === "member" && team && "me" in team ? team : undefined;
  const profile = useProfile((state) => state.session);
  const permission = (scope: Parameters<typeof can>[1], action: string) => can({ meta, team }, scope, action);
  const owner = meta?.you?.kind !== "member";

  const includedHosts = unifiedHosts.filter((h) => h.included);
  const activeSettingsHost = includedHosts.some((h) => h.id === settingsHostPref) ? settingsHostPref : primaryId ?? includedHosts[0]?.id ?? null;
  const toolsOn = servers?.filter((server) => server.enabled).length;
  const skillsOn = skills?.filter((skill) => skill.enabled && !skillsOff?.includes(skill.name)).length;
  const signedIn = providers?.filter((provider) => provider.connected).length;
  const settingsMember = useHostMember(activeSettingsHost);
  const cliUpdateCount = !settingsMember ? (providers?.filter((provider) => provider.enabled && provider.cliUpdate?.updateAvailable).length ?? 0) : 0;
  const count = (value: number | undefined, word: string) => (value === undefined ? undefined : value + " " + word);
  const go = (path: string) => () => router.push(path as Href);
  const row = (key: string, title: string, node: ReactNode, extra: { subtitle?: string; words?: string } = {}): Item => ({ key, title, ...extra, node });
  const requests = team && "requests" in team ? team.requests.length : 0;
  const chatSettings = permission("settings", "view") || (!!meta?.capabilities.includes("main-chat-v1") && permission("agents", "view"));

  // The computer the rest of Settings is for, by its own name, so "This phone" and it never mix.
  const computerName = (unified && includedHosts.length > 1 ? includedHosts.find((h) => h.id === activeSettingsHost)?.name : undefined) || meta?.name?.trim() || "Your computer";
  const sections: Section[] = [
    {
      key: "phone",
      label: "This phone",
      rows: [
        row("appearance", "Appearance", <Row leading={<IconTile icon={SunMoon} color={brand.tide} />} title="Appearance" value={themeById(lightTheme).name + " · " + backdropById(backdrop).name} chevron onPress={go("/settings/appearance")} />, { words: "theme dark light mode color backdrop grid font text size motion animations thinking style coast current orbit" }),
        row("notifications", "Notifications", <Row leading={<IconTile icon={Bell} color={brand.tide} />} title="Notifications" chevron onPress={go("/settings/notifications")} />, { words: "alerts push quiet replies requests live activities" }),
        row("tabs", "Tabs", <Row leading={<IconTile icon={PanelBottom} color={brand.tide} />} title="Tabs" chevron onPress={go("/settings/tabs")} />, { words: "tab bar order pin all" }),
        row("location", "Location", <Row leading={<IconTile icon={MapPin} color={brand.tide} />} title="Location" value={locationSettingSummary({ enabled: geofenceEnabled, boundHostId: geofenceBoundHostId, places: geofencePlaces }, owner ? settings?.timezones?.home : null)} chevron onPress={go("/settings/location")} />, { words: "location timezone time zone home work geofence geofences places arrival departure" }),
        row("device", "Device access", <Row leading={<IconTile icon={Smartphone} color={brand.tide} />} title="Device access" chevron onPress={go("/tools/device")} />, { words: "calendar contacts health location photos music mail" }),
        ...(Platform.OS === "ios" ? [row("watch", "Apple Watch", <Row leading={<IconTile icon={Watch} color={brand.tide} />} title="Apple Watch" chevron onPress={go("/settings/watch")} />, { words: "watch watchos wrist voice primary agent bot session" })] : []),
      ],
    },
    {
      key: "bots",
      label: computerName + " · Bots",
      rows: [
        ...(owner || permission("agents", "view")
          ? [row("general", "General", <Row leading={<IconTile icon={Settings2} color={brand.fern} />} title="General" chevron onPress={go("/settings/general")} />, { words: "default model" })]
          : []),
        ...(permission("agents", "view") ? [row("models", "Model providers", <Row leading={<IconTile icon={Boxes} color={brand.fern} />} title="Model providers" value={cliUpdateCount > 0 ? undefined : count(signedIn, "signed in")} trailing={cliUpdateCount > 0 ? <Badge label={cliUpdateCount === 1 ? "Update" : `${cliUpdateCount} updates`} tone="accent" /> : undefined} chevron onPress={go("/models")} />, { words: "models default sign in api key copilot chatgpt claude opencode openrouter limits subscription update cli" })] : []),
        ...(chatSettings
          ? [
              row(
                "chat",
                "Chat",
                <Row leading={<IconTile icon={MessagesSquare} color={brand.fern} />} title="Chat" chevron onPress={go("/settings/chat")} />,
                { words: "steps thinking rich cards markdown streaming bot tap typing return sends keep keyboard open after send composer style compressed full width threads side menu sticky auto-close sidebar drawer width" },
              ),
            ]
          : []),
        ...(owner ? [row("teamwork", "Teamwork", <Row leading={<IconTile icon={UsersRound} color={brand.fern} />} title="Teamwork" value={settings ? (settings.teamwork !== false ? "On" : "Off") : undefined} chevron onPress={go("/settings/teamwork")} />, { words: "handoff delegate help other computer" })] : []),
        ...(owner ? [row("voice", "Voice", <Row leading={<IconTile icon={AudioLines} color={brand.fern} />} title="Voice" chevron onPress={go("/settings/voice")} />, { words: "speech microphone speak dictation reading aloud live voice" })] : []),
        ...(owner && meta?.capabilities.includes("teams-v1")
          ? [
              row(
                "team",
                "Team",
                <Row
                  leading={<IconTile icon={Users} color={brand.fern} />}
                  title="Team"
                  value={team && "roles" in team ? team.name : undefined}
                  trailing={requests > 0 ? <Badge label={requests === 1 ? "1 request" : requests + " requests"} tone="warning" /> : undefined}
                  chevron
                  onPress={go("/settings/team")}
                />,
                { words: "members invite requests roles groups admin mode" },
              ),
            ]
          : []),
      ],
    },
    {
      key: "safety",
      label: "Safety",
      rows: [
        ...(chatSettings ? [row("approvals", "Approvals", <Row leading={<IconTile icon={ShieldCheck} color={brand.honey} />} title="Approvals" value={owner && settings ? APPROVAL_SHORT[settings.approval] : undefined} chevron onPress={go("/settings/approvals")} />, { words: "approvals ask first allow permissions yolo tools" })] : []),
        ...(owner && !!settings?.access ? [row("access", "Permissions", <Row leading={<IconTile icon={FolderLock} color={brand.honey} />} title="Permissions" chevron onPress={go("/settings/access")} />, { words: "access permissions bots routines spaces recipients codes otp verification approvals projects folders files" })] : []),
        ...(owner ? [row("credentials", "Credential Vault", <Row leading={<IconTile icon={KeyRound} color={brand.honey} />} title="Credential Vault" chevron onPress={go("/credentials")} />, { words: "credentials keys secrets passwords vault 1password bitwarden proton grants audit totp autofill" })] : []),
      ],
    },
    {
      key: "connections",
      label: "Connections",
      rows: [
        ...(permission("mcp", "view") ? [row("tools", "Apps", <Row leading={<IconTile icon={Wrench} color={brand.clay} />} title="Apps" value={count(toolsOn, "on")} chevron onPress={go("/tools")} />, { words: "tools mcp servers apps" })] : []),
        ...(permission("skills", "read") ? [row("skills", "Skills", <Row leading={<IconTile icon={BookOpen} color={brand.clay} />} title="Skills" value={count(skillsOn, "on")} chevron onPress={go("/skills")} />, { words: "skill scripts commands plugins" })] : []),
        ...(owner
          ? [
              row(
                "channels",
                "Channels",
                <Row
                  leading={<IconTile icon={Radio} color={brand.clay} />}
                  title="Channels"
                  value={channels?.length ? count(channels.filter((c) => c.enabled && !c.paused).length, "active") : undefined}
                  trailing={pendingPairings > 0 ? <Badge label={pendingPairings === 1 ? "1 pairing" : `${pendingPairings} pairings`} tone="warning" /> : undefined}
                  chevron
                  onPress={go("/settings/channels")}
                />,
                { words: "channel hooks slack telegram discord imessage pairing allowlist publish" },
              ),
              row("github", "GitHub", <Row leading={<IconTile icon={GitBranch} color={brand.clay} />} title="GitHub" chevron onPress={go("/settings/github")} />, { words: "github app botkins-agent mention repo install webhook pull request issue" }),
            ]
          : []),
        ...(owner ? [row("wiki", "Wiki", <Row leading={<IconTile icon={LibraryBig} color={brand.clay} />} title="Wiki" chevron onPress={go("/wiki")} />, { words: "pages notes knowledge" })] : []),
        ...(owner ? [row("people", "People", <Row leading={<IconTile icon={UsersRound} color={brand.clay} />} title="People" chevron onPress={go("/people")} />, { words: "people groups relationships aliases closeness contacts family" })] : []),
      ],
    },
    {
      key: "more",
      rows: [
        ...(owner ? [row("usage", "Usage", <Row leading={<IconTile icon={ChartColumn} color={colors.ink2} />} title="Usage" chevron onPress={go("/settings/usage")} />, { words: "tokens cost plans limits" })] : []),
        ...(owner
          ? [
              row("advanced", "Advanced", <Row leading={<IconTile icon={SlidersHorizontal} color={colors.ink2} />} title="Advanced" chevron onPress={go("/settings/advanced")} />, { words: ADVANCED_WORDS }),
            ]
          : []),
        ...(owner && meta?.capabilities.includes("proactive-agent-v2")
          ? [row("experimental", "Experimental", <Row leading={<IconTile icon={FlaskConical} color={colors.ink2} />} title="Experimental" value={settings?.proactive?.enabled ? "Proactive agent on" : undefined} chevron onPress={go("/settings/experimental")} />, { words: "proactive beta" })]
          : []),
        row("feedback", "Send feedback", <Row leading={<IconTile icon={Bug} color={colors.ink2} />} title="Send feedback" chevron onPress={go("/settings/feedback")} />, { words: "bug issue report feature" }),
        row("about", "About", <Row leading={<IconTile icon={Info} color={colors.ink2} />} title="About" chevron onPress={go("/settings/about")} />, { words: "version update energy battery diagnostics" }),
      ],
    },
  ];
  // While searching, the card is a row like the others, so "storage" or "update" still finds it.
  const computersRow: Section = {
    key: "computers",
    rows: [row("computers", "Computers", <Row leading={<IconTile icon={Layers} color={brand.fern} />} title="Computers" subtitle="Updates, running, storage, devices" chevron onPress={go("/settings/computers")} />, { subtitle: "Updates, running, storage, devices", words: COMPUTERS_WORDS })],
  };
  const searching = !!query.trim();
  // You, as the account row at the top. A search finds it like the others.
  const accountRow: Section = {
    key: "account",
    rows: [
      row(
        "profile",
        "Profile",
        <Row
          leading={<IconTile icon={UserRound} color={brand.tide} />}
          title={profile?.name || "Your profile"}
          value={profile ? undefined : "Optional"}
          chevron
          onPress={go("/profile")}
        />,
        { words: "botkins profile account name picture photo sign in identity" },
      ),
    ],
  };
  const found = findSettings(searching ? [accountRow, computersRow, ...sections] : sections, query);
  // Return in the search opens the first row it found, so "harness" takes one key to get there.
  const openFirst = () => {
    const first = found[0]?.rows[0];
    if (!first) return;
    const target = ROW_ROUTES[first.key];
    if (target) router.push(target as Href);
  };

  return (
    <Page title="Settings" keyboard>
      <SearchField value={query} onChange={setQuery} onSubmit={openFirst} />
      {!searching && (
        <Group>
          <Row
            leading={<IconTile icon={UserRound} color={brand.tide} />}
            title={profile?.name || "Your profile"}
            subtitle={profile?.email || undefined}
            value={profile ? undefined : "Optional"}
            chevron
            onPress={go("/profile")}
          />
        </Group>
      )}
      {!searching && <ComputersCard />}

      {member && !searching && (
        <Group>
          <Row leading={<IconTile icon={Users} color={brand.fern} />} title={"Member of " + member.team.name} subtitle={member.me.group.name + " · " + member.me.role.name} trailing={<Badge label="Member" tone="accent" />} />
          <Row
            title="Leave team"
            tone="danger"
            onPress={() =>
              Alert.alert("Leave " + member.team.name + "?", "This phone will be disconnected from the team.", [
                { text: "Cancel", style: "cancel" },
                { text: "Leave", style: "destructive", onPress: () => void unpair() },
              ])
            }
          />
        </Group>
      )}

      {!searching && unified && includedHosts.length > 1 && (
        <View>
          <Label>Settings for computer</Label>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -space.xl }} contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }}>
            {includedHosts.map((host) => (
              <Chip
                key={host.id}
                label={host.name}
                selected={host.id === activeSettingsHost}
                leading={<Dot tone={host.state === "online" ? "success" : "warning"} size={6} />}
                onPress={() => setSettingsHost(host.id)}
              />
            ))}
          </ScrollView>
        </View>
      )}

      {!searching && owner && settings?.ompMigrated ? (
        <Group>
          <View style={{ padding: space.lg, gap: space.md }}>
            <T variant="subhead">{OMP_MIGRATED_NOTICE}</T>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button title="Harness" variant="secondary" size="sm" onPress={go("/settings/harness")} />
              <Button
                title="Dismiss"
                variant="ghost"
                size="sm"
                onPress={() => void attempt(api.setPreferences({ ompMigrated: null }))}
              />
            </View>
          </View>
        </Group>
      ) : !searching && owner && hasHarnessMigrationNotice(settings) && (
        <Group>
          <View style={{ padding: space.lg, gap: space.md }}>
            <T variant="subhead">{HARNESS_MIGRATION_NOTICE_TEXT}</T>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button title="Harness" variant="secondary" size="sm" onPress={go("/settings/harness")} />
              <Button
                title="Dismiss"
                variant="ghost"
                size="sm"
                onPress={() => void attempt(api.setPreferences({ harnessMigrationNotice: null }))}
              />
            </View>
          </View>
        </Group>
      )}

      {found.map((section) => (
        <View key={section.key}>
          {!!section.label && <Label>{section.label}</Label>}
          <Group>
            {section.rows.map((item) => (
              <View key={item.key}>{item.node}</View>
            ))}
          </Group>
        </View>
      ))}

      {searching && found.length === 0 && (
        <T variant="callout" color="muted" center style={{ paddingVertical: space.xl }}>
          {"No settings match “" + query.trim() + "”"}
        </T>
      )}
    </Page>
  );
}
