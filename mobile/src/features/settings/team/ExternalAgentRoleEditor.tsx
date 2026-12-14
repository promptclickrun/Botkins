// Settings › Team › External agents › Custom Template / Role Editor.
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Alert, Switch, View } from "react-native";
import { GateView, useGate } from "@/features/credentials/shared";
import { useCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import {
  applyBotSelectorMode,
  botAccessSummary,
  cloneExternalPolicy,
  emptyExternalPolicy,
  EXTERNAL_AGENTS_CAPABILITY,
  EXTERNAL_BOT_GRANT_LABELS,
  EXTERNAL_BOT_GRANTS,
  EXTERNAL_OWNER_BOUNDARY_NOTE,
  EXTERNAL_RESOURCE_KINDS,
  isBotFullyDenied,
  policyBotMode,
  refreshExternalAgentsOverview,
  resourceEnabled,
  resourceSummary,
  setExternalAgentsOverview,
  toggleBotExplicitDeny,
  toggleBotGrant,
  toggleIncludeFutureBots,
  toggleResourceEnabled,
  useExternalAgentsStore,
  type ExternalPolicy,
  type ExternalUiSelectorMode,
} from "@/state/externalAgents";
import { Button, EmptyState, Field, Group, Label, Page, Row, Segmented, space, switchColors, T, useTheme } from "@/ui";

export default function ExternalAgentRoleEditor() {
  const gate = useGate();
  const supported = useCapability(EXTERNAL_AGENTS_CAPABILITY);
  const meta = usePart("meta");
  const online = useOnline();
  const params = useLocalSearchParams<{ id?: string }>();

  if (gate !== "open") {
    return (
      <Page title="External template" caption="Owner device only">
        <GateView gate={gate} />
      </Page>
    );
  }
  if (!supported) {
    const hostName = meta?.name?.trim() || "your computer";
    return (
      <Page title="External template">
        <EmptyState title="Update your computer" text={`Update ${hostName} to manage external agents from here.`} />
      </Page>
    );
  }
  return <RoleEditorBody id={typeof params.id === "string" ? params.id : "new"} online={online} />;
}

function RoleEditorBody({ id, online }: { id: string; online: boolean }) {
  const { colors } = useTheme();
  const overview = useExternalAgentsStore((s) => s.overview);
  const existing = useMemo(
    () => (id && id !== "new" ? overview?.roles.find((r) => r.id === id) ?? null : null),
    [id, overview],
  );
  const bots = overview?.resources.bots ?? [];
  const botIds = useMemo(() => bots.map((b) => b.id), [bots]);

  const [name, setName] = useState(existing?.name ?? "");
  const [policy, setPolicy] = useState<ExternalPolicy>(() =>
    existing ? cloneExternalPolicy(existing.policy) : emptyExternalPolicy(),
  );
  const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!overview && online) void refreshExternalAgentsOverview();
  }, [online, overview]);

  useEffect(() => {
    if (existing) {
      setName(existing.name);
      setPolicy(cloneExternalPolicy(existing.policy));
    }
  }, [existing]);

  const { mode, includeFutureBots } = policyBotMode(policy);
  const usedBy = existing ? (overview?.principals ?? []).filter((p) => p.roleId === existing.id).length : 0;

  const save = async () => {
    if (!online || busy || !name.trim()) return;
    setBusy(true);
    try {
      const res = await attempt(
        api.externalAgentSaveRole({
          ...(existing?.id ? { id: existing.id } : {}),
          name: name.trim(),
          policy,
        }),
        "Template saved",
      );
      if (res && overview) {
        setExternalAgentsOverview({ ...overview, roles: res.roles });
        router.back();
      }
    } finally {
      setBusy(false);
    }
  };

  const askDelete = () => {
    if (!existing) return;
    Alert.alert(
      `Delete template “${existing.name}”?`,
      "This custom external agent template will be permanently removed.",
      [
        { text: "Keep template", style: "cancel" },
        {
          text: "Delete template",
          style: "destructive",
          onPress: () => {
            void attempt(api.externalAgentDeleteRole(existing.id), "Template deleted").then((res) => {
              if (res && overview) setExternalAgentsOverview({ ...overview, roles: res.roles });
              router.back();
            });
          },
        },
      ],
    );
  };

  return (
    <Page title={existing ? `Edit ${existing.name}` : "New external template"}>
      <Field label="Template name" value={name} onChangeText={setName} placeholder="e.g. Reviewer" maxLength={60} />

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
          {bots.map((bot) => {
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
          })}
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
          {EXTERNAL_OWNER_BOUNDARY_NOTE}
        </T>
      </View>

      <View style={{ gap: space.sm }}>
        <Button
          title={busy ? "Saving…" : "Save template"}
          size="lg"
          wide
          loading={busy}
          disabled={!online || busy || !name.trim()}
          onPress={() => void save()}
        />
        {existing && !existing.template && (
          <Button
            title="Delete template"
            variant="danger"
            wide
            disabled={!online || busy || usedBy > 0}
            onPress={askDelete}
          />
        )}
      </View>
    </Page>
  );
}
