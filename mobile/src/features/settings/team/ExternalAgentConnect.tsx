// Settings › Team › External agents › Connect an agent (Design A · 03 Connect + 06 Setup).
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { Check, Copy, Eye, EyeOff } from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { Alert, Switch, View } from "react-native";
import { GateView, useGate } from "@/features/credentials/shared";
import { useCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import {
  applyBotSelectorMode,
  botAccessSummary,
  buildSetupGuide,
  cloneExternalPolicy,
  emptyExternalPolicy,
  EXTERNAL_AGENTS_CAPABILITY,
  EXTERNAL_BOT_GRANT_LABELS,
  EXTERNAL_BOT_GRANTS,
  EXTERNAL_CLIENT_OPTIONS,
  EXTERNAL_OWNER_BOUNDARY_NOTE,
  EXTERNAL_PICKUP_OPTIONS,
  EXTERNAL_RESOURCE_KINDS,
  EXTERNAL_TEMPLATE_NOTES,
  INVITATION_EXPIRY_OPTIONS,
  isBotFullyDenied,
  policyAsOverrides,
  policyBotMode,
  refreshExternalAgentsOverview,
  resourceEnabled,
  resourceSummary,
  toggleBotExplicitDeny,
  toggleBotGrant,
  toggleIncludeFutureBots,
  toggleResourceEnabled,
  useExternalAgentsStore,
  type ExternalClientKind,
  type ExternalCreatedInvitation,
  type ExternalPickupMode,
  type ExternalPolicy,
  type ExternalUiSelectorMode,
} from "@/state/externalAgents";
import { Badge, Button, EmptyState, Field, Group, Label, Page, Row, Segmented, space, switchColors, T, useTheme } from "@/ui";

export default function ExternalAgentConnect() {
  const gate = useGate();
  const supported = useCapability(EXTERNAL_AGENTS_CAPABILITY);
  const meta = usePart("meta");
  const online = useOnline();

  if (gate !== "open") {
    return (
      <Page title="Connect an agent" caption="Owner device only">
        <GateView gate={gate} />
      </Page>
    );
  }
  if (!supported) {
    const hostName = meta?.name?.trim() || "your computer";
    return (
      <Page title="Connect an agent">
        <EmptyState title="Update your computer" text={`Update ${hostName} to manage external agents from here.`} />
      </Page>
    );
  }
  return <ConnectBody online={online} hostName={meta?.name?.trim() || "This computer"} />;
}

function ConnectBody({ online, hostName }: { online: boolean; hostName: string }) {
  const { colors } = useTheme();
  const overview = useExternalAgentsStore((s) => s.overview);
  const roles = overview?.roles ?? [];
  const bots = overview?.resources.bots ?? [];
  const botIds = useMemo(() => bots.map((b) => b.id), [bots]);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [name, setName] = useState("");
  const [roleId, setRoleId] = useState("xt_messenger");
  const [client, setClient] = useState<ExternalClientKind>("cli");
  const [pickup, setPickup] = useState<ExternalPickupMode>("scheduled");
  const [intervalMinutes, setIntervalMinutes] = useState(10);
  const [ttlMs, setTtlMs] = useState(INVITATION_EXPIRY_OPTIONS[1]!.ms);
  const [policy, setPolicy] = useState<ExternalPolicy>(() => emptyExternalPolicy());
  const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
  const [created, setCreated] = useState<ExternalCreatedInvitation | null>(null);
  const [revealCode, setRevealCode] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!overview && online) void refreshExternalAgentsOverview();
  }, [online, overview]);

  useEffect(() => {
    const role = roles.find((r) => r.id === roleId);
    if (role && step === 1) setPolicy(cloneExternalPolicy(role.policy));
  }, [roleId, roles, step]);

  // Clear one-time secret on unmount.
  useEffect(() => {
    return () => {
      setCreated(null);
      setRevealCode(false);
    };
  }, []);

  const labelName = name.trim() || "External agent";
  const selectedRole = roles.find((r) => r.id === roleId);
  const selectedExpiry = INVITATION_EXPIRY_OPTIONS.find((opt) => opt.ms === ttlMs) ?? INVITATION_EXPIRY_OPTIONS[1]!;
  const { mode, includeFutureBots } = policyBotMode(policy);
  const guide = useMemo(
    () =>
      buildSetupGuide({
        name: labelName,
        client,
        pickup,
        intervalMinutes,
        listener: overview?.listener,
        hostName,
      }),
    [client, hostName, intervalMinutes, labelName, overview?.listener, pickup],
  );

  const pickRole = () => {
    Alert.alert("Starting template", undefined, [
      ...roles.map((r) => ({
        text: (r.id === roleId ? "✓ " : "") + r.name,
        onPress: () => {
          setRoleId(r.id);
          setPolicy(cloneExternalPolicy(r.policy));
        },
      })),
      { text: "Cancel", style: "cancel" },
    ]);
  };

  const pickExpiry = () => {
    Alert.alert("Invitation expiry", undefined, [
      ...INVITATION_EXPIRY_OPTIONS.map((opt) => ({
        text: (opt.ms === ttlMs ? "✓ " : "") + opt.label,
        onPress: () => setTtlMs(opt.ms),
      })),
      { text: "Cancel", style: "cancel" },
    ]);
  };

  const createInvitation = async () => {
    if (!online || busy) return;
    setBusy(true);
    try {
      const result = await attempt(
        api.externalAgentCreateInvitation({
          roleId,
          overrides: policyAsOverrides(policy),
          ...(name.trim() ? { note: name.trim() } : {}),
          ttlMs,
          setup: {
            client,
            pickup,
            ...(pickup === "scheduled" ? { intervalMinutes } : {}),
          },
        }),
      );
      if (result) {
        setCreated(result);
        setRevealCode(false);
        setStep(3);
        void refreshExternalAgentsOverview();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={step === 3 ? `Set up ${labelName}` : "Connect an agent"}
      caption={
        step === 1
          ? "1 of 3 · Identity, access, setup"
          : step === 2
            ? "2 of 3 · Bot access & resources"
            : "3 of 3 · Client instructions"
      }
    >
      {step === 1 && (
        <>
          <Field
            label="Display name"
            value={name}
            onChangeText={setName}
            placeholder="e.g. Juniper"
            maxLength={120}
            hint="Shown on this invitation and in your setup guide."
          />

          <View style={{ gap: space.xs }}>
            <Label>Starting template</Label>
            <Group>
              <Row
                title={selectedRole?.name ?? "Messenger"}
                subtitle={EXTERNAL_TEMPLATE_NOTES[roleId] ?? "Custom template policy."}
                subtitleLines={3}
                chevron
                onPress={pickRole}
              />
            </Group>
          </View>

          <View style={{ gap: space.xs }}>
            <Label>Connection</Label>
            <Segmented
              value={client}
              onChange={(v) => setClient(v as ExternalClientKind)}
              options={EXTERNAL_CLIENT_OPTIONS.map((opt) => ({ value: opt.id, label: opt.label }))}
            />
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
              Choose a supported client interface.
            </T>
          </View>

          <View style={{ gap: space.xs }}>
            <Label>Pickup</Label>
            <Group>
              {EXTERNAL_PICKUP_OPTIONS.map((opt) => (
                <Row
                  key={opt.id}
                  title={opt.label}
                  subtitle={opt.connectHelp}
                  trailing={pickup === opt.id ? <Check size={18} color={colors.accent} /> : undefined}
                  onPress={() => setPickup(opt.id)}
                />
              ))}
            </Group>
          </View>

          {pickup === "scheduled" && (
            <View style={{ gap: space.xs }}>
              <Label>Check cadence</Label>
              <Segmented
                value={String(intervalMinutes)}
                onChange={(v) => setIntervalMinutes(Number(v))}
                options={[
                  { value: "5", label: "5m" },
                  { value: "10", label: "10m" },
                  { value: "15", label: "15m" },
                  { value: "30", label: "30m" },
                ]}
              />
            </View>
          )}

          <Group>
            <Row title="Invitation expiry" value={selectedExpiry.label} chevron onPress={pickExpiry} />
          </Group>

          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            This connects one agent without adding its computer as an owner.
          </T>

          <Button title="Choose bots" size="lg" wide disabled={!online} onPress={() => setStep(2)} />
        </>
      )}

      {step === 2 && (
        <>
          <View style={{ gap: space.xs }}>
            <Label>Bot access</Label>
            <Segmented
              value={mode}
              onChange={(v) => setPolicy(applyBotSelectorMode(policy, v as ExternalUiSelectorMode, botIds))}
              options={[
                { value: "selected", label: "Selected" },
                { value: "all", label: "All" },
                { value: "allExcept", label: "All except" },
              ]}
            />
            <Group>
              <Row
                title="Include future bots"
                subtitle="Explicit denials always win."
                trailing={
                  <Switch
                    accessibilityLabel="Include future bots"
                    value={includeFutureBots}
                    onValueChange={(on) => setPolicy(toggleIncludeFutureBots(policy, on, botIds))}
                    {...switchColors(colors, includeFutureBots)}
                  />
                }
              />
            </Group>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
              From {labelName}’s perspective. Only checked permissions apply.
            </T>
            <Group>
              {bots.length === 0 ? (
                <Row title="No bots yet" subtitle="You can grant bot access later." />
              ) : (
                bots.map((bot) => {
                  const info = botAccessSummary(policy, bot.id);
                  const open = expandedBotId === bot.id;
                  return (
                    <View key={bot.id}>
                      <Row
                        title={bot.name}
                        subtitle={info.summary}
                        value={info.deniedAll ? "Denied" : `${info.count} of 4`}
                        chevron
                        onPress={() => setExpandedBotId(open ? null : bot.id)}
                      />
                      {open && (
                        <View style={{ paddingLeft: space.md }}>
                          {EXTERNAL_BOT_GRANTS.map((grant) => (
                            <Row
                              key={grant}
                              title={EXTERNAL_BOT_GRANT_LABELS[grant].row}
                              trailing={
                                <Switch
                                  accessibilityLabel={`${bot.name}: ${EXTERNAL_BOT_GRANT_LABELS[grant].row}`}
                                  value={info.grants[grant]}
                                  onValueChange={(on) => setPolicy(toggleBotGrant(policy, bot.id, grant, on, botIds))}
                                  {...switchColors(colors, info.grants[grant])}
                                />
                              }
                            />
                          ))}
                          <Row
                            title={`Deny all access to ${bot.name}`}
                            subtitle="Explicit denials always win."
                            trailing={
                              <Switch
                                accessibilityLabel={`Deny all access to ${bot.name}`}
                                value={isBotFullyDenied(policy, bot.id)}
                                onValueChange={(on) => setPolicy(toggleBotExplicitDeny(policy, bot.id, on))}
                                {...switchColors(colors, isBotFullyDenied(policy, bot.id))}
                              />
                            }
                          />
                        </View>
                      )}
                    </View>
                  );
                })
              )}
            </Group>
          </View>

          <View style={{ gap: space.xs }}>
            <Label>Resource access</Label>
            <Group>
              {EXTERNAL_RESOURCE_KINDS.map((kind) => {
                const on = resourceEnabled(policy.resources[kind.id]);
                return (
                  <Row
                    key={kind.id}
                    title={kind.label}
                    subtitle={on ? resourceSummary(policy.resources[kind.id]) : kind.help}
                    subtitleLines={2}
                    trailing={
                      <Switch
                        accessibilityLabel={kind.label}
                        value={on}
                        onValueChange={(checked) => setPolicy(toggleResourceEnabled(policy, kind.id, checked))}
                        {...switchColors(colors, on)}
                      />
                    }
                  />
                );
              })}
            </Group>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
              Additional access starts off. {EXTERNAL_OWNER_BOUNDARY_NOTE}
            </T>
          </View>

          <View style={{ gap: space.sm }}>
            <Button
              title={busy ? "Creating invitation…" : "Create invitation"}
              size="lg"
              wide
              loading={busy}
              disabled={!online || busy}
              onPress={() => void createInvitation()}
            />
            <Button title="Back" variant="ghost" wide disabled={busy} onPress={() => setStep(1)} />
          </View>
        </>
      )}

      {step === 3 && created && (
        <>
          <T variant="subhead" color="muted" style={{ paddingHorizontal: space.xs }}>
            {guide.headline}
          </T>

          <Group>
            {guide.steps.map((item, idx) => (
              <Row
                key={item.title}
                title={item.title}
                subtitle={item.detail}
                subtitleLines={3}
                trailing={idx === 2 ? <Badge label="Pending" tone="neutral" /> : undefined}
              />
            ))}
          </Group>

          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            {overview?.listener.active
              ? `Local Inbox listener active on 127.0.0.1:${overview.listener.port}. Expose only over private HTTPS.`
              : "External Inbox listener is off on this computer. Set BOTKINS_EXTERNAL_PORT and expose over private HTTPS before enrolling."}
          </T>

          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            {guide.note}
          </T>

          <View style={{ gap: space.sm }}>
            {revealCode ? (
              <Group>
                <View style={{ padding: space.md, gap: space.sm }}>
                  <T variant="label" color="muted">
                    Private invitation (shown once)
                  </T>
                  <T variant="mono" selectable>
                    {created.code}
                  </T>
                  <View style={{ flexDirection: "row", gap: space.sm }}>
                    <Button
                      title="Copy invitation"
                      icon={Copy}
                      onPress={() => void Clipboard.setStringAsync(created.code)}
                    />
                    <Button
                      title="Hide"
                      icon={EyeOff}
                      variant="ghost"
                      onPress={() => setRevealCode(false)}
                    />
                  </View>
                </View>
              </Group>
            ) : (
              <Button
                title="Show private invitation"
                icon={Eye}
                size="lg"
                wide
                onPress={() => setRevealCode(true)}
              />
            )}

            <Button
              title="Copy guide"
              icon={Copy}
              variant="secondary"
              size="lg"
              wide
              onPress={() => void Clipboard.setStringAsync(guide.copyText)}
            />

            <Button
              title="Done"
              variant="ghost"
              wide
              onPress={() => {
                setCreated(null);
                setRevealCode(false);
                router.back();
              }}
            />
          </View>
        </>
      )}
    </Page>
  );
}
