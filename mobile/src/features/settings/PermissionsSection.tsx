// The pages under Settings › Permissions › Bot access:
// Bots (project access + tools), Flows, Spaces, Recipients (owner-gated), Verification codes (owner-gated,
// zero digits) and Device simulators.
import { router, useLocalSearchParams } from "expo-router";
import { CalendarClock, KeyRound, Layers, ShieldCheck, ShieldOff } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { Alert, Switch, View } from "react-native";
import { GateView, useGate } from "@/features/credentials/shared";
import { grantSummary } from "./computer";
import { useHeld } from "./shared";
import type { SimulatorStatus } from "@/link/types";
import { useCapability, usePart } from "@/state/hooks";
import { useHostView } from "./useFleet";
import { api, attempt } from "@/state/link";
import { Badge, BotAvatar, brand, EmptyState, Group, IconTile, Label, Page, Row, Skeleton, space, switchColors, T, Tap, useTheme } from "@/ui";
import {
  auditOutcomeLabel,
  connectorShortLabel,
  formatOtpRemaining,
  hostOfOrigin,
  recipientChannelLabel,
  type OtpHandleMeta,
  type PermissionsSectionId,
  type RecipientAuditEntry,
  type RecipientGrant,
  type RoutineScopeSummary,
  type SpaceScopeSummary,
} from "./permissionsShared";

type SectionKey = PermissionsSectionId | "computer";

export const TITLES: Record<SectionKey, string> = {
  bots: "Bots",
  routines: "Flows",
  spaces: "Spaces",
  recipients: "Recipients",
  codes: "Verification codes",
  computer: "Device simulators",
};

function isSection(value: string): value is SectionKey {
  return value === "bots" || value === "routines" || value === "spaces" || value === "recipients" || value === "codes" || value === "computer";
}

export default function PermissionsSection() {
  const params = useLocalSearchParams<{ section?: string }>();
  const section: SectionKey = params.section && isSection(params.section) ? params.section : "bots";
  const needsOwnerGate = section === "recipients" || section === "codes";
  const gate = useGate();

  if (needsOwnerGate && gate !== "open") {
    return (
      <Page title={TITLES[section]} caption="Owner device only">
        <GateView gate={gate} />
      </Page>
    );
  }
  return <SectionBody section={section} />;
}

function SectionBody({ section }: { section: SectionKey }) {
  const { colors } = useTheme();
  const serverId = usePart("meta")?.serverId;
  const { bots = [], settings, projects = [] } = useHostView(serverId ?? "").parts;
  const capable = useCapability("permissions-v1");
  const supportsSim = useCapability("simulators-v1");

  const [routines, setRoutines] = useState<RoutineScopeSummary[] | null>(null);
  const [spaces, setSpaces] = useState<SpaceScopeSummary[] | null>(null);
  const [recipients, setRecipients] = useState<RecipientGrant[] | null>(null);
  const [audit, setAudit] = useState<RecipientAuditEntry[] | null>(null);
  const [codes, setCodes] = useState<OtpHandleMeta[] | null>(null);
  const [simStatus, setSimStatus] = useState<SimulatorStatus | null>(null);
  const [installingSim, setInstallingSim] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [simPrefs, holdSim] = useHeld(
    settings ? { deviceSimulators: settings.deviceSimulators === true, deviceSimulatorAgentControl: settings.deviceSimulatorAgentControl === true } : undefined,
  );
  const simEnabled = simPrefs?.deviceSimulators === true;
  const simAgent = simPrefs?.deviceSimulatorAgentControl === true;
  const flipSimEnabled = (v: boolean) => {
    void holdSim({ deviceSimulators: v, deviceSimulatorAgentControl: simAgent }, () => api.setPreferences({ deviceSimulators: v }));
  };
  const flipSimAgent = (v: boolean) => {
    void holdSim({ deviceSimulators: simEnabled, deviceSimulatorAgentControl: v }, () => api.setPreferences({ deviceSimulatorAgentControl: v }));
  };

  const load = useCallback(async () => {
    if (section === "computer") {
      if (!supportsSim) return;
      const status = await api["simulators.status"]().catch(() => null);
      if (status) setSimStatus(status);
      return;
    }
    if (!capable || section === "bots") return;
    if (section === "routines") {
      const res = (await attempt(api.routineToolScopes())) as { routines?: RoutineScopeSummary[] } | undefined;
      if (res) setRoutines(res.routines ?? []);
    } else if (section === "spaces") {
      const res = (await attempt(api.spaceToolScopes())) as { spaces?: SpaceScopeSummary[] } | undefined;
      if (res) setSpaces(res.spaces ?? []);
    } else if (section === "recipients") {
      const [g, a] = await Promise.all([
        attempt(api["link.recipients.grants"]()),
        attempt(api["link.recipients.audit"]({ limit: 25 })),
      ]);
      if (g) setRecipients(g);
      if (a) setAudit(a);
    } else if (section === "codes") {
      const list = await attempt(api["link.otp.list"]());
      if (list) setCodes(list);
    }
  }, [capable, section, supportsSim]);

  useEffect(() => {
    void load();
  }, [load]);

  const reload = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const everyone = settings?.access?.allBots !== false;
  const setEveryone = (allBots: boolean) => void attempt(api.setPreferences({ access: { allBots } }));

  const installSimToolchain = async () => {
    if (installingSim) return;
    setInstallingSim(true);
    try {
      const res = await attempt(api["simulators.install"](), "Simulator toolchain installed");
      if (res) setSimStatus(res);
    } finally {
      setInstallingSim(false);
    }
  };

  const revokeRecipient = (grant: RecipientGrant) =>
    Alert.alert(
      "Revoke this approval?",
      `${grant.botName || grant.botId} will ask before sending ${recipientChannelLabel(grant.channel)} messages to ${grant.recipient}.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Revoke",
          style: "destructive",
          onPress: () =>
            void attempt(api["link.recipients.revokeGrant"](grant.id), "Approval revoked").then(() => void load()),
        },
      ],
    );

  const discardCode = (item: OtpHandleMeta) =>
    Alert.alert(
      "Discard verification code?",
      `The protected code for ${hostOfOrigin(item.origin)} will be wiped from memory immediately.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Discard",
          style: "destructive",
          onPress: () =>
            void attempt(api["link.otp.revoke"](item.id), "Code discarded").then(() => void load()),
        },
      ],
    );

  if (section === "computer") {
    return (
      <Page title={TITLES.computer} refreshing={refreshing} onRefresh={reload}>
        {supportsSim ? (
            <Group>
              <Row
                title="Device simulators"
                subtitle="iOS Simulator and Android Emulator screens in chats."
                trailing={
                  <Switch
                    value={simEnabled}
                    onValueChange={flipSimEnabled}
                    {...switchColors(colors, simEnabled)}
                  />
                }
              />
              {simEnabled && (
                <Row
                  title="Allow bots to control simulators"
                  subtitle="Bots can list, open, screenshot, tap, swipe, type and close, only in your own chats. Never in flows, background tasks or for team members."
                  subtitleLines={5}
                  trailing={
                    <Switch
                      value={simAgent}
                      onValueChange={flipSimAgent}
                      {...switchColors(colors, simAgent)}
                    />
                  }
                />
              )}
              {simEnabled && simStatus && !simStatus.toolchain.installed && !simStatus.toolchain.nativeTouch && (simStatus.capabilities.ios || simStatus.capabilities.android) && (
                <Row
                  title={installingSim ? "Installing simulator toolchain…" : "Install simulator toolchain (MIT)"}
                  subtitle={simStatus.capabilities.ios ? "Adds touch input on this Mac" : "Optional streaming tools for this computer"}
                  onPress={installingSim ? undefined : () => void installSimToolchain()}
                  chevron={!installingSim}
                />
              )}
            </Group>
        ) : (
          <EmptyState title="Update your computer" text="Update the app on your computer to change this from your phone." />
        )}
      </Page>
    );
  }

  if (section === "bots") {
    return (
      <Page title="Bots">
        <Group>
          <Row
            title="All bots can use every project"
            subtitle={everyone ? undefined : "Off: choose projects for each bot."}
            trailing={<Switch value={everyone} onValueChange={setEveryone} {...switchColors(colors, everyone)} />}
          />
        </Group>
        {!everyone && (
          <View>
            <Label>Projects</Label>
            <Group>
              {bots.map((bot) => (
                <Row
                  key={bot.id}
                  leading={<BotAvatar bot={bot} size={32} />}
                  title={bot.name}
                  subtitle={grantSummary(false, bot, projects)}
                  chevron
                  onPress={() => router.push({ pathname: "/bot/access", params: { id: bot.id } })}
                />
              ))}
            </Group>
          </View>
        )}
        <View>
          <Label>Tools</Label>
          <Group>
            {bots.map((bot) => (
              <Row
                key={bot.id}
                leading={<BotAvatar bot={bot} size={32} />}
                title={bot.name}
                chevron
                onPress={() => router.push({ pathname: "/bot/[id]/tools", params: { id: bot.id } })}
              />
            ))}
          </Group>
        </View>
      </Page>
    );
  }

  if (!capable) {
    return (
      <Page title={TITLES[section]}>
        <EmptyState title="Update your computer" text="Update the app on your computer to manage this from your phone." />
      </Page>
    );
  }

  if (section === "routines") {
    return (
      <Page title={TITLES.routines} refreshing={refreshing} onRefresh={reload}>
        {routines === null ? (
          <Skeleton rows={4} />
        ) : !routines.length ? (
          <Group><Row title="No flows yet" /></Group>
        ) : (
          <Group>
            {routines.map((r) => (
              <Row
                key={r.id}
                leading={<IconTile icon={CalendarClock} color={brand.honey} />}
                title={r.name}
                subtitle={`${r.botName}${r.overrideCount ? ` · ${r.overrideCount} narrowed` : " · Same as the bot"}`}
                chevron
                onPress={() => router.push({ pathname: "/settings/permissions/scope", params: { kind: "routine", id: r.id } })}
              />
            ))}
          </Group>
        )}
      </Page>
    );
  }

  if (section === "spaces") {
    return (
      <Page title="Spaces" refreshing={refreshing} onRefresh={reload}>
        {spaces === null ? (
          <Skeleton rows={4} />
        ) : !spaces.length ? (
          <Group><Row title="No spaces yet" /></Group>
        ) : (
          <Group>
            {spaces.map((s) => (
              <Row
                key={s.id}
                leading={<IconTile icon={Layers} color={brand.honey} />}
                title={s.name}
                subtitle={s.overrideCount ? `${s.overrideCount} narrowed` : "Same as the bot"}
                chevron
                onPress={() => router.push({ pathname: "/settings/permissions/scope", params: { kind: "space", id: s.id } })}
              />
            ))}
          </Group>
        )}
      </Page>
    );
  }

  if (section === "recipients") {
    return (
      <Page title="Recipients" refreshing={refreshing} onRefresh={reload}>
        <View>
          {recipients === null ? (
            <Skeleton rows={3} />
          ) : !recipients.length ? (
            <Group>
              <Row title="None" subtitle="Choose Always allow on an email or iMessage approval to add one." subtitleLines={3} />
            </Group>
          ) : (
            <Group>
              {recipients.map((g) => (
                <Row
                  key={g.id}
                  leading={<IconTile icon={ShieldCheck} color={brand.clay} size={36} />}
                  title={`${g.botName || g.botId} · ${g.recipient}`}
                  subtitle={`${recipientChannelLabel(g.channel)} · ${connectorShortLabel(g.connector)}${g.account ? ` · ${g.account}` : ""}`}
                  trailing={
                    <Tap
                      onPress={() => revokeRecipient(g)}
                      feel="select"
                      accessibilityLabel={`Revoke approval for ${g.recipient}`}
                      style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm, marginRight: -space.sm }}
                    >
                      <T variant="subhead" weight="600" color="danger">
                        Revoke
                      </T>
                    </Tap>
                  }
                />
              ))}
            </Group>
          )}
          <Note>Unknown recipients and group chats always ask.</Note>
        </View>
        {!!audit?.length && (
          <View>
            <Label>Activity</Label>
            <Group>
              {audit.slice(0, 12).map((a) => (
                <Row
                  key={a.id}
                  leading={<IconTile icon={a.outcome === "denied" || a.outcome === "revoked" ? ShieldOff : ShieldCheck} color={colors.ink2} size={36} />}
                  title={`${a.botName || a.botId} · ${a.recipient}`}
                  subtitle={connectorShortLabel(a.connector)}
                  trailing={<Badge label={auditOutcomeLabel(a.outcome)} tone={a.outcome === "denied" || a.outcome === "revoked" ? "warning" : "success"} />}
                />
              ))}
            </Group>
            <Note>Message content is never logged.</Note>
          </View>
        )}
      </Page>
    );
  }

  return (
    <Page title={TITLES.codes} refreshing={refreshing} onRefresh={reload}>
      <View>
        {codes === null ? (
          <Skeleton rows={2} />
        ) : !codes.length ? (
          <Group>
            <Row title="None right now" />
          </Group>
        ) : (
          <Group>
            {codes.map((c) => (
              <Row
                key={c.id}
                leading={<IconTile icon={KeyRound} color={brand.honey} size={36} />}
                title={hostOfOrigin(c.origin)}
                subtitle={`${c.botName || c.botId} · ${connectorShortLabel(c.source)}${c.sender ? ` · ${c.sender}` : ""} · ${formatOtpRemaining(c.expiresAt)}`}
                trailing={
                  <Tap
                    onPress={() => discardCode(c)}
                    feel="select"
                    accessibilityLabel={`Discard code for ${hostOfOrigin(c.origin)}`}
                    style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm, marginRight: -space.sm }}
                  >
                    <T variant="subhead" weight="600" color="danger">
                      Discard
                    </T>
                  </Tap>
                }
              />
            ))}
          </Group>
        )}
        <Note>Kept in memory only and wiped after one use. The digits are never shown.</Note>
      </View>
    </Page>
  );
}

/** One line under a group: what always holds, whatever is in it. */
function Note({ children }: { children: string }) {
  return (
    <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
      {children}
    </T>
  );
}
