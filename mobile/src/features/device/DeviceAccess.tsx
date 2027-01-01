// Settings › Device access: what bots may use on this phone, source by source, and what they used.
import { type Href, router } from "expo-router";
import { ExternalLink, Laptop, Mail, MessageCircle } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState, Linking, Platform, View } from "react-native";
import type { Access } from "@/device/access";
import { useAIChoice } from "@/state/aiChoice";
import { AgentLimits } from "./AgentLimits";
import { APPLE_ACCESS, HOME_V2, isAppleSource, levelsOf, SOURCE_NAMES, SOURCES, toolLabel, toolOf } from "@/device/tools";
import { homeAccess, homeV2Available } from "@/device/home";
import { remindersAvailable } from "@/device/reminders";
import type { DeviceLevel, DeviceSource } from "@/link/types";
import { BACKGROUND_SYNC } from "@/features/bots/proactive";
import { connectionTrust, sourceTrust, TRUST_OPTIONS, trustSummary } from "@/features/tools/shared";
import { setSourceLevel, useDevicePrefs } from "@/state/devicePrefs";
import { useCapability, useHostCapability, useHostMember, useMember, usePart, useSettings } from "@/state/hooks";
import { useApp } from "@/state/store";
import { DesktopEnrollments } from "@/features/settings/DesktopEnrollments";
import { settingsOnline, settingsTarget } from "@/features/settings/SettingsGate";
import { attempt, callHost } from "@/state/link";
import { ago } from "@/state/time";
import { Group, IconTile, Label, Page, Row, Segmented, space, T, useTheme } from "@/ui";
import { ALARM_CAPABILITY } from "../../../link-host/phone-alarms.mjs";
import { SOURCE_UI } from "./sources";

type On = Exclude<DeviceLevel, "off">;
type Held = { access?: Access; refused?: boolean };

const LEVEL_WORDS: Record<DeviceLevel, string> = { off: "Off", read: "Read", interact: "Interact" };
const MAC_WORDS: Record<DeviceLevel, string> = { off: "Off. Turn it on in Botkins on your Mac", read: "Read only", interact: "Read and interact" };
const PHONE_SOURCES = Platform.OS === "ios" ? SOURCES : SOURCES.filter((source) => source !== "music" && source !== "messages" && !isAppleSource(source));

const usable = (access: Access | undefined) => access?.state === "granted" || access?.state === "limited" || access?.state === "asked";
const openSettings = () => void Linking.openSettings().catch(() => {});

/** The short word at the right of a source: what the phone allows, when it matters. */
function statusOf(source: DeviceSource, level: DeviceLevel, held: Held): string | undefined {
  if (held.refused) return "Not allowed";
  const access = held.access;
  if (source === "alarms" && access?.state === "denied") return "Off in Settings";
  if (level === "off" || !access) return undefined;
  if (access.state === "denied") return Platform.OS === "ios" ? "Off in iOS Settings" : "Off in Settings";
  if (access.state === "unavailable") return access.reason ?? "Update the app";
  if (access.state === "undetermined") return "Not set up";
  if (access.state === "asked") return "Allowed in Health";
  if (access.state === "limited") return source === "photos" ? "Some photos" : source === "contacts" ? "Some contacts" : "Partly allowed";
  if (access.approximate) return "Approximate";
  return access.state === "granted" ? "Ready on this phone" : undefined;
}

function SourceCard({ source, held, onHeld, homeV2 }: { source: DeviceSource; held: Held; onHeld: (source: DeviceSource, held: Held) => void; homeV2: boolean }) {
  const ui = SOURCE_UI[source];
  const level = useDevicePrefs((state) => state.sources[source] ?? "off");
  const legacy = useDevicePrefs(state => source === "homekit" && level === "interact" && !state.homekitV2);
  const [busy, setBusy] = useState(false);
  const oldHome = source === "homekit" && !homeV2;
  const selected = legacy && homeV2 ? "legacy" : oldHome && level === "read" ? "off" : level;
  const options: { value: DeviceLevel | "legacy"; label: string }[] = levelsOf(source)
    .filter(value => !oldHome || value !== "read")
    .map(value => ({ value, label: oldHome && value === "interact" ? "Allow control" : ui.labels?.[value] ?? LEVEL_WORDS[value] }));
  if (selected === "legacy") options.splice(1, 0, { value: "legacy", label: "By name" });

  const change = async (next: DeviceLevel | "legacy") => {
    if (next === "legacy" || (next === level && selected !== "legacy") || busy) return;
    if (next === "off") {
      await setSourceLevel(source, "off").catch(() => Alert.alert('Could not save this change. Try again before closing Botkins.'));
      onHeld(source, { access: held.access });
      return;
    }
    setBusy(true);
    let access: Access;
    try {
      access = await ui.ask(next as On);
    } catch {
      access = { state: "unavailable" };
    }
    setBusy(false);
    // If the phone said no, keep the previous level and offer Settings.
    if (!usable(access)) return onHeld(source, { access, refused: access.state === "denied" || access.state === "undetermined" });
    await setSourceLevel(source, next, source === "homekit" ? { homekitV2: homeV2 } : undefined).catch(() => Alert.alert('Could not save this change. Try again before closing Botkins.'));
    onHeld(source, { access });
  };

  const status = statusOf(source, level, held);
  const denied = held.refused || ((level !== "off" || source === "alarms") && held.access?.state === "denied");
  const limited = level !== "off" && held.access?.state === "limited" && ui.more;
  const unavailable = held.access?.state === "unavailable";
  const name = SOURCE_NAMES[source];

  const summary = oldHome ? (level === "interact" ? "Bots can control accessories by name only." : "Apple Home is off for this computer.")
    : selected === "legacy" ? "You allow control by name only. Read shares rooms, accessories and live values. Interact also lets bots run scenes and change devices."
    : source === "alarms" && unavailable ? held.access?.reason : ui.says[source === "alarms" && !usable(held.access) ? "off" : level];
  const note = oldHome ? "Update Botkins on both devices for readings and scenes." : ui.note;
  return (
    <Group>
      <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <IconTile icon={ui.icon} color={ui.color} size={32} />
          <T variant="callout" weight="600" style={{ flex: 1 }}>
            {name}
          </T>
          {!!(status || unavailable) && (
            <T variant="footnote" color="muted" style={{ maxWidth: "55%" }}>
              {unavailable && source === "alarms" ? "Unavailable" : status ?? held.access?.reason ?? "Update the app"}
            </T>
          )}
        </View>
        <Segmented
          options={options}
          value={selected}
          onChange={(next) => void change(next)}
        />
        <View style={{ gap: 2 }}>
          <T variant="footnote" color="muted">
            {summary}
          </T>
          {!!note && (
            <T variant="footnote" color="muted">
              {note}
            </T>
          )}
        </View>
      </View>
      {denied && <Row title="Open Settings" tone="accent" leading={<IconTile icon={ExternalLink} size={28} />} onPress={openSettings} />}
      {!denied && limited && <Row title={ui.more!.label} tone="accent" onPress={() => void ui.more!.run().then(() => ui.check(level as On).then((access) => onHeld(source, { access })), () => {})} />}
      {!denied && source === "health" && level !== "off" && held.access?.state === "asked" && <Row title="Health settings" subtitle="Choose what Botkins may read" tone="accent" onPress={openSettings} />}
      {!denied && source === "location" && level === "interact" && held.access?.approximate && <Row title="Turn on Precise Location" subtitle="Bots get only an approximate area until you do" tone="accent" onPress={openSettings} />}
    </Group>
  );
}

function MacTools() {
  const settings = useSettings();
  const meta = usePart("meta");
  const bgSyncSupported = useCapability(BACKGROUND_SYNC);
  const member = useMember();
  const optIn = useCapability("mac-background-opt-in-v1");
  const online = useApp(settingsOnline);
  const target = useApp(settingsTarget);
  const pairing = useApp(state => state.pairings.find(item => item.serverId === target));
  const canBgSync = bgSyncSupported && online;
  const [pendingBg, setPendingBg] = useState<Partial<Record<"imessage" | "mail", boolean>>>({});
  if (!target || !meta || meta.serverId !== target || !pairing || pairing.member || member || !online) return null;
  if (meta.platform !== "darwin")
    return (
      <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
        Mail and Messages on a Mac are unavailable through this host.
      </T>
    );
  const mac = settings?.macTools;
  if (!mac) return null;
  const stop = async (source: "imessage" | "mail") => {
    const current = useApp.getState();
    const device = current.pairings.find(item => item.serverId === target);
    if (!settingsOnline(current) || settingsTarget(current) !== target || current.parts.meta?.you?.kind === "member"
      || !device || device.member || device.deviceId !== pairing.deviceId) return;
    setPendingBg((prev) => ({ ...prev, [source]: false }));
    await attempt(callHost(target, "setBackgroundSync", "mac", source, "deny"));
    setPendingBg(({ [source]: _, ...rest }) => rest);
  };
  const background = (source: "imessage" | "mail", label: string) => {
    if (!canBgSync) return null;
    const policy = settings.backgroundSync?.mac?.[source];
    // Older hosts treated an unset policy as enabled. A phone can always narrow access.
    const on = pendingBg[source] ?? (optIn ? policy === "allow" : policy !== "deny");
    const title = label + " background reads";
    if (!on) return <Row title={title} subtitle="Off. To allow reads, open Settings › MCP servers in Botkins on your Mac." subtitleLines={3} />;
    return <Row title={title} subtitle="Bots may read during flows and upkeep. No live updates." subtitleLines={3}
      toggled={on} onToggle={() => Alert.alert("Stop " + title + "?", "This stops background reads on " + meta.name + ". Access in chats stays unchanged.", [
        { text: "Cancel", style: "cancel" },
        { text: "Stop", style: "destructive", onPress: () => void stop(source) },
      ])} />;
  };
  const imsgEnabled = !!mac.imessage && mac.imessage !== "off";
  const mailEnabled = !!mac.mail && mac.mail !== "off";
  const trust = settings?.sourceRecordTypes?.mac;
  const trustControl = (source: "imessage" | "mail", label: string) => canBgSync && trust && (
    <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm }}>
      <T variant="callout" weight="500">{"How bots treat " + label}</T>
      <Segmented options={TRUST_OPTIONS.filter(o => o.value !== "guide")} value={sourceTrust(trust[source]).mode}
        onChange={(mode) => void attempt(callHost(target, "setSourceRecordTypes", "mac", source, connectionTrust(mode)))} />
      <T variant="footnote" color="muted">{trustSummary(trust[source])}</T>
    </View>
  );
  return (
    <View>
      <Label>{"Mac tools on " + meta.name}</Label>
      <Group>
        <Row leading={<IconTile icon={MessageCircle} size={32} />} title="Messages" subtitle={MAC_WORDS[mac.imessage ?? "off"]} subtitleLines={2} />
        {imsgEnabled && background("imessage", "Messages")}
        {imsgEnabled && trustControl("imessage", "Messages")}
        <Row leading={<IconTile icon={Mail} size={32} />} title="Mail" subtitle={MAC_WORDS[mac.mail ?? "off"]} subtitleLines={2} />
        {mailEnabled && background("mail", "Mail")}
        {mailEnabled && trustControl("mail", "Mail")}
      </Group>
    </View>
  );
}

function Activity() {
  const { colors } = useTheme();
  const activity = useDevicePrefs((state) => state.activity);
  const bots = usePart("bots");
  return (
    <View>
      <Label>Recent activity</Label>
      {activity.length === 0 ? (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          Nothing yet
        </T>
      ) : (
        <Group>
          {activity.map((entry) => {
            const source = toolOf(entry.tool)?.source;
            const bot = bots?.find((candidate) => candidate.id === entry.botId)?.name ?? entry.bot ?? "A bot";
            const outcome = entry.ok ? undefined : entry.error ?? "Didn't work";
            return (
              <Row
                key={entry.id}
                leading={<IconTile icon={source ? SOURCE_UI[source].icon : Laptop} color={entry.ok ? (source ? SOURCE_UI[source].color : undefined) : colors.danger} size={32} />}
                title={toolLabel(entry.tool)}
                subtitle={[bot, ago(entry.at), outcome].filter(Boolean).join(" · ")}
                subtitleLines={outcome ? 2 : 1}
              />
            );
          })}
        </Group>
      )}
    </View>
  );
}

export default function DeviceAccess() {
  const meta = usePart("meta");
  const sources = useDevicePrefs((state) => state.sources);
  const [held, setHeld] = useState<Partial<Record<DeviceSource, Held>>>({});
  const [homeAvailable, setHomeAvailable] = useState(false);
  const onHeld = useCallback((source: DeviceSource, next: Held) => setHeld((all) => ({ ...all, [source]: next })), []);

  const heldNow = useRef(held);
  useEffect(() => {
    heldNow.current = held;
  }, [held]);

  // Recheck when the person returns from Settings. Check alarm support even while off.
  const look = useCallback(async () => {
    const levels = useDevicePrefs.getState().sources;
    if (Platform.OS === "ios") setHomeAvailable((await homeAccess()).state !== "unavailable");
    const found = await Promise.all(
      PHONE_SOURCES.map(async (source) => {
        const level = levels[source] ?? "off";
        const refused = heldNow.current[source]?.refused;
        if (level === "off" && !refused && source !== "alarms") return [source, undefined] as const;
        try {
          const access = await SOURCE_UI[source].check(level === "off" ? (levelsOf(source)[1] as On) : level);
          // A refusal stands until Settings allows it.
          return [source, { access, refused: level === "off" && !!refused && !usable(access) }] as const;
        } catch {
          return [source, undefined] as const;
        }
      }),
    );
    setHeld((all) => {
      const next = { ...all };
      for (const [source, value] of found) if (value) next[source] = value;
      return next;
    });
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => state === "active" && void look());
    return () => subscription.remove();
  }, [look]);
  // A level that changed elsewhere (another screen, a restore) is checked too.
  useEffect(() => {
    void look();
  }, [sources, look]);

  const sharing = useAIChoice((state) => state.status === "allow");
  const old = meta && !meta.capabilities?.includes("device-v1");
  const alarms = useHostCapability(ALARM_CAPABILITY);
  const messages = useHostCapability("device-messages-v1");
  const policy = useHostCapability("device-policy-v1");
  const home = useHostCapability(APPLE_ACCESS.homekit);
  const homeV2 = useHostCapability(HOME_V2) && homeV2Available();
  const reminders = useHostCapability(APPLE_ACCESS.reminders);
  // A member's own phone serves their bots on a computer with "member-device-v1".
  const ownPhone = useHostCapability("member-device-v1");
  const member = useHostMember() && !ownPhone;

  return (
    <Page title="Device access" caption="Choose what bots may use on this phone. Review your computers separately.">
      {old && (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: -space.md }}>
          Update Botkins on your computer
        </T>
      )}
      {!member && meta && !old && !alarms && <T variant="footnote" color="muted">Update Botkins on your computer to use alarms.</T>}
      <Group>
        <Row title="AI sharing" subtitle="What AI providers can receive from this phone" value={sharing ? "Allowed" : "Off"} chevron onPress={() => router.push("/ai-sharing" as Href)} />
      </Group>
      <DesktopEnrollments />
      <Label>On this phone</Label>
      {PHONE_SOURCES.filter(source => {
        if (source === "homekit") return !member && policy && home && homeAvailable;
        if (source === "reminders") return !member && policy && reminders && remindersAvailable();
        return source === "messages" ? messages && !member : source !== "alarms" || (alarms && !member);
      }).map((source) => (
        <SourceCard key={source} source={source} held={held[source] ?? {}} onHeld={onHeld} homeV2={homeV2} />
      ))}
      {!member && <AgentLimits appleHome={homeAvailable && home} homeV2={homeV2} reminders={Platform.OS === "ios" && reminders && remindersAvailable()} />}
      <MacTools key={meta?.serverId} />
      <Activity />
    </Page>
  );
}
