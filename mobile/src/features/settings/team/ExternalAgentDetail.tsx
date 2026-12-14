// Settings › Team › External agents › Agent Detail (Design A · 01 Bot access, 04 Resources,
// 05 Availability, 06 Setup, 09 Access history & confirmed Revoke).
import * as Clipboard from "expo-clipboard";
import { router, useLocalSearchParams } from "expo-router";
import { Check, Copy, Eye, EyeOff, KeyRound, ShieldAlert, Trash2 } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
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
  diffPolicySummary,
  EXTERNAL_AGENTS_CAPABILITY,
  EXTERNAL_CLIENT_OPTIONS,
  EXTERNAL_CLOSED_CLIENT_NOTE,
  EXTERNAL_OWNER_BOUNDARY_NOTE,
  EXTERNAL_PICKUP_OPTIONS,
  EXTERNAL_RESOURCE_ACTION_LABELS,
  EXTERNAL_RESOURCE_KINDS,
  EXTERNAL_TEMPLATE_NOTES,
  policyAsOverrides,
  policyBotMode,
  refreshExternalAgentDetail,
  refreshExternalAgentsOverview,
  resourceEnabled,
  resourceSummary,
  revokeImpactText,
  setExternalAgentDetail,
  setExternalAgentsOverview,
  setResourceGrant,
  toggleIncludeFutureBots,
  toggleResourceEnabled,
  toggleResourceId,
  useExternalAgentsStore,
  type ExternalClientKind,
  type ExternalIssuedCredential,
  type ExternalPickupMode,
  type ExternalPolicy,
  type ExternalResourceKind,
  type ExternalUiSelectorMode,
} from "@/state/externalAgents";
import { Badge, Button, EmptyState, Field, Group, IconButton, Label, LoadingGrid, Page, Row, Segmented, space, switchColors, T, useOnShow, useTheme } from "@/ui";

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
  const [wikiInput, setWikiInput] = useState("");
  const [issuedToken, setIssuedToken] = useState<ExternalIssuedCredential | null>(null);
  const [revealToken, setRevealToken] = useState(false);
  const [busy, setBusy] = useState(false);

  const visible = useOnShow();

  const load = useCallback(() => {
    if (!online || !id) return;
    if (!overview) void refreshExternalAgentsOverview();
    void refreshExternalAgentDetail(id);
  }, [id, online, overview]);

  useEffect(() => {
    if (visible) load();
  }, [load, visible]);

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
  const badge = deliveryStatusBadge(principal.delivery);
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

  const itemsFor = (kind: ExternalResourceKind): { id: string; label: string }[] => {
    const r = overview?.resources;
    if (!r) return [];
    switch (kind) {
      case "chats":
        return r.chats.map((c) => ({ id: c.id, label: c.title }));
      case "projects":
        return r.projects.map((p) => ({ id: p.id, label: p.name }));
      case "wiki":
        return r.wiki.map((w) => ({ id: w.path, label: w.title === w.path ? w.path : `${w.title} (${w.path})` }));
      case "tasks":
        return r.tasks.map((t) => ({ id: t.id, label: t.title }));
      case "workflows":
        return r.workflows.map((w) => ({ id: w.id, label: w.name }));
      case "attachments":
        return [];
    }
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
          <T variant="subhead" color="muted" style={{ paddingHorizontal: space.xs }}>
            {principal.profile.name} can only read its own threads. Additional access starts off.
          </T>

          {EXTERNAL_RESOURCE_KINDS.map((kind) => {
            const grant = draft.resources[kind.id];
            const on = resourceEnabled(grant);
            const items = itemsFor(kind.id);
            return (
              <Group key={kind.id}>
                <Row
                  title={kind.label}
                  subtitle={on ? resourceSummary(grant) : kind.help}
                  subtitleLines={2}
                  trailing={
                    <Switch
                      accessibilityLabel={kind.label}
                      value={on}
                      disabled={!online || revoked}
                      onValueChange={(checked) => setDraft(toggleResourceEnabled(draft, kind.id, checked))}
                      {...switchColors(colors, on)}
                    />
                  }
                />
                {on && (
                  <View style={{ paddingHorizontal: space.md, paddingBottom: space.md, gap: space.sm }}>
                    <Segmented
                      value={grant.mode}
                      onChange={(v) => setDraft(setResourceGrant(draft, kind.id, { mode: v as ExternalUiSelectorMode }))}
                      options={[
                        { value: "selected", label: "Selected" },
                        { value: "all", label: "All" },
                        { value: "allExcept", label: "All except" },
                      ]}
                    />
                    {kind.actions.map((action) => {
                      const has = grant.actions.includes(action);
                      return (
                        <Row
                          key={action}
                          title={EXTERNAL_RESOURCE_ACTION_LABELS[action] ?? action}
                          trailing={
                            <Switch
                              accessibilityLabel={`${kind.label}: ${EXTERNAL_RESOURCE_ACTION_LABELS[action] ?? action}`}
                              value={has}
                              disabled={!online || revoked}
                              onValueChange={(checked) => {
                                const nextActions = checked
                                  ? [...new Set([...grant.actions, action])]
                                  : grant.actions.filter((a) => a !== action);
                                setDraft(setResourceGrant(draft, kind.id, { actions: nextActions }));
                              }}
                              {...switchColors(colors, has)}
                            />
                          }
                        />
                      );
                    })}
                    {(grant.mode === "selected" || grant.mode === "allExcept") &&
                      items.map((item) => {
                        const picked = grant.ids.includes(item.id);
                        return (
                          <Row
                            key={item.id}
                            title={item.label}
                            trailing={picked ? <Check size={17} color={colors.accent} /> : undefined}
                            disabled={!online || revoked}
                            onPress={() => setDraft(toggleResourceId(draft, kind.id, item.id, !picked))}
                          />
                        );
                      })}
                    {kind.id === "wiki" && (grant.mode === "selected" || grant.mode === "allExcept") && !revoked && (
                      <View style={{ gap: space.xs }}>
                        <Field
                          placeholder="Add wiki page or folder/ (e.g. plans/)"
                          value={wikiInput}
                          onChangeText={setWikiInput}
                        />
                        <Button
                          title="Add wiki path"
                          variant="secondary"
                          disabled={!wikiInput.trim()}
                          onPress={() => {
                            const raw = wikiInput.trim();
                            if (!raw) return;
                            setDraft(toggleResourceId(draft, "wiki", raw, true));
                            setWikiInput("");
                          }}
                        />
                      </View>
                    )}
                  </View>
                )}
              </Group>
            );
          })}

          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            {EXTERNAL_OWNER_BOUNDARY_NOTE}
          </T>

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
              title="Last activity"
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
              title="Queued requests"
              value={String(principal.queuedItems.length)}
            />
            {principal.queuedItems.map((item) => (
              <Row
                key={item.requestId}
                title={item.chatTitle || item.requestId}
                subtitle={item.botName || item.botId}
                trailing={<Badge label="Queued" tone="neutral" />}
              />
            ))}
          </Group>

          <View style={{ gap: space.xs }}>
            <Label>Delivery modes</Label>
            <Group>
              {EXTERNAL_PICKUP_OPTIONS.map((opt) => {
                const selected = principal.delivery.pickup === opt.id;
                const liveNow = opt.id === "live" && detail.webhooks.length > 0;
                return (
                  <Row
                    key={opt.id}
                    title={opt.label}
                    subtitle={opt.availabilityHelp}
                    subtitleLines={2}
                    trailing={
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        {liveNow && <Badge label={`${detail.webhooks.length} webhook`} tone="success" />}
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
        </>
      )}

      {tab === "setup" && (
        <>
          <View style={{ gap: space.xs }}>
            <Label>Client interface</Label>
            <Segmented
              value={principal.delivery.client}
              onChange={(v) => updateSetup({ client: v as ExternalClientKind })}
              options={EXTERNAL_CLIENT_OPTIONS.map((opt) => ({ value: opt.id, label: opt.label }))}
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
                    <Badge label={revoked ? "Revoked" : "Connected"} tone={revoked ? "danger" : "success"} />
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
