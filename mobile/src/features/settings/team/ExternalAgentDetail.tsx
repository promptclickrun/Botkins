// Settings › Team › External agents › Agent Detail (Design A · 01 Bot access, 04 Resources,
// 05 Availability, 06 Setup, 09 Access history & confirmed Revoke).
import * as Clipboard from "expo-clipboard";
import { router, useLocalSearchParams } from "expo-router";
import { Check, Copy, Eye, EyeOff, KeyRound, ShieldAlert, Trash2 } from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { Alert, Switch, View } from "react-native";
import { GateView, useGate } from "@/features/credentials/shared";
import { useCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import {
  applyBotSelectorMode,
  auditActionLabel,
  botAccessSummary,
  buildSetupGuide,
  cloneExternalPolicy,
  deliveryStatusBadge,
  threadActivity,
  activityLabel,
  diffPolicySummary,
  EXTERNAL_AGENTS_CAPABILITY,
  clientOptions,
  supportedPickup,
  EXTERNAL_CLOSED_CLIENT_NOTE,
  EXTERNAL_OWNER_BOUNDARY_NOTE,
  pickupOptions,
  EXTERNAL_TEMPLATE_NOTES,
  policyAsOverrides,
  policyBotMode,
  refreshExternalAgentDetail,
  refreshExternalAgentsOverview,
  revokeImpactText,
  setExternalAgentDetail,
  setExternalAgentsOverview,
  toggleIncludeFutureBots,
  useExternalAgentsStore,
  type ExternalClientKind,
  type ExternalIssuedCredential,
  type ExternalPickupMode,
  type ExternalPolicy,
  type ExternalUiSelectorMode,
} from "@/state/externalAgents";
import { Badge, Button, EmptyState, Group, IconButton, Label, LoadingGrid, Page, Row, Segmented, space, switchColors, T, useOnShow, useTheme } from "@/ui";
import { ExternalAgentResourceEditor, scheduledIntervalOptions } from "./ExternalAgentResourceEditor";

type DetailTab = "bots" | "resources" | "availability" | "setup" | "history";

export default function ExternalAgentDetail() {
  const gate = useGate();
  const supported = useCapability(EXTERNAL_AGENTS_CAPABILITY);
  const meta = usePart("meta");
  const online = useOnline();
  const params = useLocalSearchParams<{ id?: string; tab?: string }>();

  if (gate !== "open") {
    return (
      <Page title="External agent" caption="Owner device only">
        <GateView gate={gate} />
      </Page>
    );
  }
  if (!supported) {
    const hostName = meta?.name?.trim() || "your computer";
    return (
      <Page title="External agent">
        <EmptyState title="Update your computer" text={`Update ${hostName} to manage external agents from here.`} />
      </Page>
    );
  }
  const id = typeof params.id === "string" ? params.id : "";
  const initialTab: DetailTab =
    params.tab === "resources" || params.tab === "availability" || params.tab === "setup" || params.tab === "history"
      ? params.tab
      : "bots";

  return <AgentDetailBody id={id} initialTab={initialTab} online={online} hostName={meta?.name?.trim() || "This computer"} />;
}

function AgentDetailBody({
  id,
  initialTab,
  online,
  hostName,
}: {
  id: string;
  initialTab: DetailTab;
  online: boolean;
  hostName: string;
}) {
  const { colors } = useTheme();
  const overview = useExternalAgentsStore((s) => s.overview);
  const detail = useExternalAgentsStore((s) => (id ? s.details[id] : undefined));
  const [tab, setTab] = useState<DetailTab>(initialTab);
  const [draft, setDraft] = useState<ExternalPolicy | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [issuedToken, setIssuedToken] = useState<ExternalIssuedCredential | null>(null);
  const [revealToken, setRevealToken] = useState(false);
  const [busy, setBusy] = useState(false);

  const visible = useOnShow();

  useEffect(() => {
    if (visible && online && id && !overview) void refreshExternalAgentsOverview();
  }, [visible, online, id, overview]);

  useEffect(() => {
    if (visible && online && id) void refreshExternalAgentDetail(id);
  }, [visible, online, id]);

  useEffect(() => {
    if (detail) setDraft(cloneExternalPolicy(detail.principal.effective));
  }, [detail]);

  // Clear one-time credentials on unmount.
  useEffect(() => {
    return () => {
      setIssuedToken(null);
      setRevealToken(false);
    };
  }, []);

  const bots = overview?.resources.bots ?? [];
  const botIds = useMemo(() => bots.map((b) => b.id), [bots]);

  if (!id) {
    return (
      <Page title="External agent">
        <EmptyState title="External agent not found" />
      </Page>
    );
  }
  if (!detail || !draft) {
    return (
      <Page title="External agent">
        <LoadingGrid label="Loading agent details" />
      </Page>
    );
  }

  const { principal } = detail;
  const revoked = principal.status === "revoked";
  const roles = overview?.roles ?? [];
  const { mode, includeFutureBots } = policyBotMode(draft);
  const diff = diffPolicySummary(principal.effective, draft, bots);
  const dirty = diff.length > 0;
  const badge = deliveryStatusBadge(online ? principal.delivery : { ...principal.delivery, observed: "unverified" });
  const guide = buildSetupGuide({
    name: principal.profile.name,
    client: principal.delivery.client,
    pickup: principal.delivery.pickup,
    intervalMinutes: principal.delivery.intervalMinutes,
    listener: overview?.listener,
    hostName,
  });

  const savePolicy = async () => {
    if (!online || busy || revoked) return;
    setBusy(true);
    try {
      const next = await attempt(api.externalAgentSetOverrides(principal.id, policyAsOverrides(draft)), "Access saved");
      if (next) {
        setExternalAgentDetail(next);
        setReviewOpen(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const pickRole = () => {
    if (!online || revoked) return;
    Alert.alert("Base template", undefined, [
      ...roles.map((r) => ({
        text: (r.id === principal.roleId ? "✓ " : "") + r.name,
        onPress: () => {
          void attempt(api.externalAgentSetRole(principal.id, r.id), "Template updated").then((next) => {
            if (next) setExternalAgentDetail(next);
          });
        },
      })),
      { text: "Cancel", style: "cancel" },
    ]);
  };

  const updateSetup = (patch: { client?: ExternalClientKind; pickup?: ExternalPickupMode; intervalMinutes?: number }) => {
    if (!online || revoked) return;
    void attempt(api.externalAgentSetSetup(principal.id, patch)).then((next) => {
      if (next) setExternalAgentDetail(next);
    });
  };

  const askRevokeAgent = () => {
    const impact = revokeImpactText(principal);
    Alert.alert(impact.title, `${impact.body}\n\n${impact.footnote}`, [
      { text: "Keep access", style: "cancel" },
      {
        text: "Revoke access",
        style: "destructive",
        onPress: () => {
          void attempt(api.externalAgentRevoke(principal.id), "Access revoked").then((nextOverview) => {
            if (nextOverview) setExternalAgentsOverview(nextOverview);
            router.back();
          });
        },
      },
    ]);
  };

  const askRevokeCredential = (credId: string) => {
    Alert.alert(
      `Revoke credential ${credId}?`,
      "This token and any earlier tokens it replaced will stop working immediately.",
      [
        { text: "Keep credential", style: "cancel" },
        {
          text: "Revoke credential",
          style: "destructive",
          onPress: () => {
            void attempt(api.externalAgentRevokeCredential(credId), "Credential revoked").then((next) => {
              if (next) setExternalAgentDetail(next);
            });
          },
        },
      ],
    );
  };

  return (
    <Page
      title={principal.profile.name}
      caption={`External agent · ${principal.roleName}`}
      actions={
        <Badge
          label={revoked ? "Revoked" : badge.label}
          tone={revoked ? "danger" : badge.tone === "ok" ? "success" : "neutral"}
        />
      }
    >
      <Segmented
        value={tab}
        onChange={(v) => setTab(v as DetailTab)}
        options={[
          { value: "bots", label: "Bots" },
          { value: "resources", label: "Resources" },
          { value: "availability", label: "Status" },
          { value: "setup", label: "Setup" },
          { value: "history", label: "History" },
        ]}
      />

      {tab === "bots" && (
        <>
          <Group>
            <Row
              title="Base template"
              subtitle={EXTERNAL_TEMPLATE_NOTES[principal.roleId] ?? "Custom template."}
              subtitleLines={2}
              value={principal.roleName}
              chevron={!revoked}
              disabled={!online || revoked}
              onPress={pickRole}
            />
          </Group>

          <View style={{ gap: space.xs }}>
            <Label>Bot access</Label>
            <Segmented
              value={mode}
              onChange={(v) => {
                if (revoked) return;
                setDraft(applyBotSelectorMode(draft, v as ExternalUiSelectorMode, botIds));
              }}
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
                    disabled={!online || revoked}
                    onValueChange={(on) => setDraft(toggleIncludeFutureBots(draft, on, botIds))}
                    {...switchColors(colors, includeFutureBots)}
                  />
                }
              />
            </Group>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
              From {principal.profile.name}’s perspective. Only checked permissions apply.
            </T>
            <Group>
              {bots.length === 0 ? (
                <Row title="No bots on this computer yet" />
              ) : (
                bots.map((bot) => {
                  const info = botAccessSummary(draft, bot.id);
                  return (
                    <Row
                      key={bot.id}
                      title={bot.name}
                      subtitle={info.summary}
                      value={info.deniedAll ? "Denied" : `${info.count} of 4`}
                      tone={info.deniedAll ? "danger" : undefined}
                      chevron
                      onPress={() =>
                        router.push({
                          pathname: "/settings/team/external-bot",
                          params: { principalId: principal.id, botId: bot.id, botName: bot.name },
                        })
                      }
                    />
                  );
                })
              )}
            </Group>
          </View>

          {!revoked && (
            <View style={{ gap: space.sm }}>
              {dirty && (
                <Button
                  title={reviewOpen ? "Hide review" : `Review access (${diff.length})`}
                  variant="secondary"
                  wide
                  onPress={() => setReviewOpen((o) => !o)}
                />
              )}
              {reviewOpen && diff.length > 0 && (
                <Group>
                  <View style={{ padding: space.md, gap: 4 }}>
                    <T variant="subhead" weight="600">
                      Pending access changes
                    </T>
                    {diff.map((line) => (
                      <T key={line} variant="footnote" color="muted">
                        • {line}
                      </T>
                    ))}
                  </View>
                </Group>
              )}
              <Button
                title={busy ? "Saving…" : "Save access"}
                size="lg"
                wide
                loading={busy}
                disabled={!dirty || !online || busy}
                onPress={() => void savePolicy()}
              />
            </View>
          )}
        </>
      )}

      {tab === "resources" && (
        <>
          <ExternalAgentResourceEditor
            intro={`${principal.profile.name} can only read its own threads. Additional access starts off.`}
            policy={draft}
            resources={overview?.resources}
            disabled={!online || revoked}
            onChange={setDraft}
            footer={EXTERNAL_OWNER_BOUNDARY_NOTE}
          />

          {!revoked && (
            <Button
              title={busy ? "Saving…" : "Save access"}
              size="lg"
              wide
              loading={busy}
              disabled={!dirty || !online || busy}
              onPress={() => void savePolicy()}
            />
          )}
        </>
      )}

      {tab === "availability" && (
        <>
          <Group>
            <Row
              title="Last change"
              value={principal.lastActivityAt ? ago(principal.lastActivityAt) : "Never"}
            />
            <Row
              title="Active credentials"
              value={String(principal.activeCredentials)}
            />
            <Row
              title="External Inbox listener"
              subtitle={
                overview?.listener.active
                  ? `Listening on 127.0.0.1:${overview.listener.port}`
                  : "Set BOTKINS_EXTERNAL_PORT on the host to enable."
              }
              subtitleLines={2}
              trailing={
                <Badge
                  label={overview?.listener.active ? "Active" : "Off"}
                  tone={overview?.listener.active ? "success" : "neutral"}
                />
              }
            />
            <Row
              title="Open requests"
              value={String(principal.queuedItems.length)}
            />
            {principal.queuedItems.map((item) => (
              <Row
                key={item.requestId}
                title={item.chatTitle || item.requestId}
                subtitle={item.botName || item.botId}
                trailing={<Badge label={(item.state ?? "pending").replaceAll("_", " ")} tone="neutral" />}
              />
            ))}
          </Group>

          <Button title="Refresh activity" disabled={!online || busy || dirty} onPress={() => void refreshExternalAgentDetail(id)} />
          {threadActivity(detail.activity).map(thread => (
            <View key={thread.id} style={{ gap: space.xs }}>
              <Label>{thread.title}</Label>
              <Group>
                {thread.items.map(item => (
                  <Row key={item.eventId} title={`${item.actor} · ${ago(item.at)}`}
                    subtitle={[item.text, ...item.attachments.map(name => `Attachment: ${name}`), item.decision && "Answer it with the bot it asked."].filter(Boolean).join("\n")}
                    subtitleLines={0} trailing={<Badge label={activityLabel(item)} tone="neutral" />} />
                ))}
              </Group>
            </View>
          ))}
          <View style={{ gap: space.xs }}>
            <Label>Pickup preference</Label>
            <Group>
              <Row title="Registered webhooks" value={String(detail.webhooks.length)} />
              {pickupOptions(principal.delivery.client, overview?.listener).map((opt) => {
                const selected = principal.delivery.pickup === opt.id;
                return (
                  <Row
                    key={opt.id}
                    title={opt.label}
                    subtitle={opt.availabilityHelp}
                    subtitleLines={2}
                    trailing={
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        {selected && <Check size={18} color={colors.accent} />}
                      </View>
                    }
                    disabled={!online || revoked}
                    onPress={() => updateSetup({ pickup: opt.id })}
                  />
                );
              })}
            </Group>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
              {EXTERNAL_CLOSED_CLIENT_NOTE}
            </T>
          </View>

          {principal.delivery.pickup === "scheduled" && !revoked && (
            <View
              style={{ gap: space.xs, opacity: !online || busy ? 0.5 : 1 }}
              pointerEvents={!online || busy ? "none" : "auto"}
            >
              <Label>Expected check interval</Label>
              <Segmented
                value={String(principal.delivery.intervalMinutes ?? 10)}
                onChange={(v) => {
                  if (!online || busy || revoked) return;
                  updateSetup({ intervalMinutes: Number(v) });
                }}
                options={scheduledIntervalOptions(principal.delivery.intervalMinutes)}
              />
            </View>
          )}
        </>
      )}

      {tab === "setup" && (
        <>
          <View style={{ gap: space.xs }}>
            <Label>Client interface</Label>
            <Segmented
              value={principal.delivery.client}
              onChange={(v) => updateSetup({ client: v as ExternalClientKind, pickup: supportedPickup(v as ExternalClientKind, principal.delivery.pickup, overview?.listener) })}
              options={clientOptions(overview?.listener).map((opt) => ({ value: opt.id, label: opt.label }))}
            />
          </View>

          <Group>
            {guide.steps.map((item, idx) => (
              <Row
                key={item.title}
                title={item.title}
                subtitle={item.detail}
                subtitleLines={3}
                trailing={
                  idx === 2 ? (
                    <Badge label={revoked ? "Revoked" : badge.label} tone={revoked ? "danger" : badge.tone === "ok" ? "success" : "neutral"} />
                  ) : undefined
                }
              />
            ))}
          </Group>

          {issuedToken && (
            <Group>
              <View style={{ padding: space.md, gap: space.sm }}>
                <T variant="label" color="muted">
                  Private credential ({issuedToken.credentialId}) — shown once
                </T>
                {revealToken ? (
                  <>
                    <T variant="mono" selectable>
                      {issuedToken.token}
                    </T>
                    <View style={{ flexDirection: "row", gap: space.sm }}>
                      <Button
                        title="Copy token"
                        icon={Copy}
                        onPress={() => void Clipboard.setStringAsync(issuedToken.token)}
                      />
                      <Button
                        title="Hide"
                        icon={EyeOff}
                        variant="ghost"
                        onPress={() => setRevealToken(false)}
                      />
                    </View>
                  </>
                ) : (
                  <Button
                    title="Show private credential"
                    icon={Eye}
                    onPress={() => setRevealToken(true)}
                  />
                )}
              </View>
            </Group>
          )}

          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            {guide.note}
          </T>

          <View style={{ gap: space.sm }}>
            <Button
              title="Copy guide"
              icon={Copy}
              variant="secondary"
              size="lg"
              wide
              onPress={() => void Clipboard.setStringAsync(guide.copyText)}
            />
            {!revoked && (
              <Button
                title="Issue credential"
                icon={KeyRound}
                size="lg"
                wide
                disabled={!online || busy}
                onPress={() => {
                  void attempt(api.externalAgentIssueCredential(principal.id)).then((issued) => {
                    if (issued) {
                      setIssuedToken(issued);
                      setRevealToken(false);
                      void refreshExternalAgentDetail(principal.id);
                    }
                  });
                }}
              />
            )}
          </View>
        </>
      )}

      {tab === "history" && (
        <>
          <View style={{ gap: space.xs }}>
            <Label>Credentials</Label>
            <Group>
              {detail.credentials.length === 0 ? (
                <Row title="No credentials" />
              ) : (
                detail.credentials.map((cred) => (
                  <Row
                    key={cred.id}
                    title={cred.id}
                    subtitle={`Created ${ago(cred.createdAt)}${cred.endedAt ? ` · Ended ${ago(cred.endedAt)}` : ""}`}
                    trailing={
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Badge
                          label={cred.status}
                          tone={cred.status === "active" ? "success" : cred.status === "revoked" ? "danger" : "neutral"}
                        />
                        {cred.status === "active" && !revoked && (
                          <IconButton
                            icon={Trash2}
                            label={`Revoke credential ${cred.id}`}
                            color={colors.danger}
                            disabled={!online}
                            onPress={() => askRevokeCredential(cred.id)}
                          />
                        )}
                      </View>
                    }
                    onPress={
                      cred.status === "active" && !revoked && online
                        ? () => {
                            Alert.alert(cred.id, "Rotate or revoke this credential?", [
                              {
                                text: "Rotate credential",
                                onPress: () => {
                                  void attempt(api.externalAgentRotateCredential(cred.id)).then((rotated) => {
                                    if (rotated) {
                                      setIssuedToken(rotated);
                                      setRevealToken(false);
                                      setTab("setup");
                                      void refreshExternalAgentDetail(principal.id);
                                    }
                                  });
                                },
                              },
                              { text: "Revoke credential", style: "destructive", onPress: () => askRevokeCredential(cred.id) },
                              { text: "Cancel", style: "cancel" },
                            ]);
                          }
                        : undefined
                    }
                  />
                ))
              )}
            </Group>
          </View>

          <View style={{ gap: space.xs }}>
            <Label>Access history</Label>
            <Group>
              {detail.audit.length === 0 ? (
                <Row title="No access history yet" />
              ) : (
                detail.audit.map((entry) => (
                  <Row
                    key={entry.seq}
                    title={auditActionLabel(entry.action)}
                    subtitle={`${ago(entry.at)} · ${entry.actor.kind === "owner" ? "Owner" : "External agent"}${entry.target ? ` · ${entry.target}` : ""}`}
                    subtitleLines={2}
                  />
                ))
              )}
            </Group>
          </View>

          {!revoked && (
            <View style={{ gap: space.xs }}>
              <Label>{`Manage ${principal.profile.name}`}</Label>
              <Group>
                <Row
                  title="Revoke access"
                  subtitle="Past messages and the audit record stay. Reconnecting requires a new invitation."
                  subtitleLines={2}
                  tone="danger"
                  trailing={<ShieldAlert size={18} color={colors.danger} />}
                  disabled={!online || busy}
                  onPress={askRevokeAgent}
                />
              </Group>
            </View>
          )}
        </>
      )}
    </Page>
  );
}
