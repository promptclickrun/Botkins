// Drill-down screens for Settings › Safety › Permissions:
// Bots, Routines, Spaces, Recipients (owner-gated), and Codes (owner-gated, zero digits).
import { router, useLocalSearchParams } from "expo-router";
import { CalendarClock, KeyRound, Layers, ShieldCheck, ShieldOff } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { Alert, Switch, View } from "react-native";
import { GateView, useGate } from "@/features/credentials/shared";
import { useBots, useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Badge, BotAvatar, brand, EmptyState, Group, IconTile, Label, Page, Row, Skeleton, space, switchColors, T, Tap, useTheme } from "@/ui";
import {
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

function botProjectSummary(bot: { access?: { all?: boolean; projects?: string[] } }, totalProjects: number): string {
  if (!bot.access || bot.access.all !== false) return "All projects";
  const count = bot.access.projects?.length ?? 0;
  if (!count) return "No projects";
  return `${count} of ${totalProjects} ${totalProjects === 1 ? "project" : "projects"}`;
}

const TITLES: Record<PermissionsSectionId, string> = {
  bots: "Bots",
  routines: "Routines",
  spaces: "Spaces",
  recipients: "Recipients",
  codes: "Codes",
};

function isSection(value: string): value is PermissionsSectionId {
  return value === "bots" || value === "routines" || value === "spaces" || value === "recipients" || value === "codes";
}

export default function PermissionsSection() {
  const params = useLocalSearchParams<{ section?: string }>();
  const section: PermissionsSectionId = params.section && isSection(params.section) ? params.section : "bots";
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

function SectionBody({ section }: { section: PermissionsSectionId }) {
  const { colors } = useTheme();
  const bots = useBots();
  const settings = usePart("settings");
  const projects = usePart("projects") ?? [];
  const capable = useCapability("permissions-v1");

  const [routines, setRoutines] = useState<RoutineScopeSummary[] | null>(null);
  const [spaces, setSpaces] = useState<SpaceScopeSummary[] | null>(null);
  const [recipients, setRecipients] = useState<RecipientGrant[] | null>(null);
  const [audit, setAudit] = useState<RecipientAuditEntry[] | null>(null);
  const [codes, setCodes] = useState<OtpHandleMeta[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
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
  }, [capable, section]);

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

  const revokeRecipient = (grant: RecipientGrant) =>
    Alert.alert(
      "Revoke standing approval?",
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

  if (section === "bots") {
    return (
      <Page title="Bots">
        <Group>
          <Row
            title="All bots can use every project"
            subtitle={everyone ? "Any bot can access any project." : "Managed per bot on each bot's page."}
            trailing={<Switch value={everyone} onValueChange={setEveryone} {...switchColors(colors, everyone)} />}
          />
        </Group>
        <View>
          <Label>Access &amp; tools by bot</Label>
          <Group>
            {bots.map((bot) => (
              <Row
                key={bot.id}
                leading={<BotAvatar bot={bot} size={32} />}
                title={bot.name}
                subtitle={everyone ? "All projects · Open bot tools" : botProjectSummary(bot, projects.length)}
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
        <EmptyState title="Update your computer" text="Update the app on your computer to manage these permissions from your phone." />
      </Page>
    );
  }

  if (section === "routines") {
    return (
      <Page title="Routines" refreshing={refreshing} onRefresh={reload}>
        {routines === null ? (
          <Skeleton rows={4} />
        ) : !routines.length ? (
          <EmptyState title="No routines yet" text="Create a routine to narrow which connectors it can use." />
        ) : (
          <Group>
            {routines.map((r) => (
              <Row
                key={r.id}
                leading={<IconTile icon={CalendarClock} color={brand.honey} />}
                title={r.name}
                subtitle={`${r.botName}${r.overrideCount ? ` · ${r.overrideCount} narrowed` : " · Inheriting bot access"}`}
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
          <EmptyState title="No Spaces found" text="Spaces appear here once created." />
        ) : (
          <Group>
            {spaces.map((s) => (
              <Row
                key={s.id}
                leading={<IconTile icon={Layers} color={brand.honey} />}
                title={s.name}
                subtitle={s.overrideCount ? `${s.overrideCount} narrowed` : "Inheriting bot access"}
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
          <Label>Standing recipient approvals</Label>
          {recipients === null ? (
            <Skeleton rows={3} />
          ) : !recipients.length ? (
            <EmptyState
              title="No standing recipient approvals"
              text="Choose Always allow on an email or iMessage approval card to add one."
            />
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
        </View>
        {!!audit?.length && (
          <View>
            <Label>Recent approvals</Label>
            <Group>
              {audit.slice(0, 12).map((a) => (
                <Row
                  key={a.id}
                  leading={<IconTile icon={a.outcome === "denied" || a.outcome === "revoked" ? ShieldOff : ShieldCheck} color={colors.ink2} size={36} />}
                  title={`${a.botName || a.botId} · ${a.recipient}`}
                  subtitle={connectorShortLabel(a.connector)}
                  trailing={<Badge label={a.outcome} tone={a.outcome === "denied" || a.outcome === "revoked" ? "warning" : "success"} />}
                />
              ))}
            </Group>
          </View>
        )}
      </Page>
    );
  }

  return (
    <Page title="Codes" refreshing={refreshing} onRefresh={reload}>
      <View>
        <Label>Active verification codes</Label>
        {codes === null ? (
          <Skeleton rows={2} />
        ) : !codes.length ? (
          <EmptyState
            title="No active verification codes"
            text="Protected one-time code handles live in memory only and disappear after use or expiry."
          />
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
      </View>
    </Page>
  );
}
