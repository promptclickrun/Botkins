// Settings › Team › External agents (Design A · 02 Directory, Templates, Revoked agents).
// Owner-device-only; gated on "external-agents-v1" for older hosts.
import { router } from "expo-router";
import { Bot, Check, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { GateView, useGate } from "@/features/credentials/shared";
import { useCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import {
  countAccessibleBots,
  deliveryStatusBadge,
  EXTERNAL_AGENTS_CAPABILITY,
  EXTERNAL_TEMPLATE_NOTES,
  refreshExternalAgentsOverview,
  setExternalAgentsOverview,
  useExternalAgentsStore,
} from "@/state/externalAgents";
import { Badge, Button, EmptyState, Group, IconButton, IconTile, Label, Page, Row, Skeleton, space, T, useOnShow, useTheme } from "@/ui";

function markOf(profile: { name?: string; emoji?: string }): string {
  if (profile.emoji) return profile.emoji;
  const ch = (profile.name ?? "").trim()[0];
  return ch ? ch.toUpperCase() : "A";
}

export default function ExternalAgents() {
  const gate = useGate();
  const supported = useCapability(EXTERNAL_AGENTS_CAPABILITY);
  const meta = usePart("meta");
  const online = useOnline();

  if (gate !== "open") {
    return (
      <Page title="External agents" caption="Owner device only">
        <GateView gate={gate} />
      </Page>
    );
  }
  if (!supported) {
    const hostName = meta?.name?.trim() || "your computer";
    return (
      <Page title="External agents">
        <EmptyState
          icon={Bot}
          title="Update your computer"
          text={`Update ${hostName} to manage external agents from here.`}
        />
      </Page>
    );
  }
  return <DirectoryBody online={online} serverId={meta?.serverId ?? ""} />;
}

function DirectoryBody({ online, serverId }: { online: boolean; serverId: string }) {
  const { colors } = useTheme();
  const overview = useExternalAgentsStore((s) => s.overview);
  const loading = useExternalAgentsStore((s) => s.loading);
  const error = useExternalAgentsStore((s) => s.error);
  const [showRevoked, setShowRevoked] = useState(false);

  const visible = useOnShow();

  const load = useCallback(() => {
    if (!online) return;
    void refreshExternalAgentsOverview();
  }, [online]);

  useEffect(() => {
    if (visible) load();
  }, [load, serverId, visible]);

  if (loading && !overview) {
    return (
      <Page title="External agents">
        <Skeleton rows={4} />
      </Page>
    );
  }

  const active = overview ? overview.principals.filter((p) => p.status === "active") : [];
  const revoked = overview ? overview.principals.filter((p) => p.status === "revoked") : [];
  const openInvites = overview ? overview.invitations.filter((inv) => inv.state === "open") : [];
  const roles = overview?.roles ?? [];
  const botIds = overview?.resources.bots.map((b) => b.id) ?? [];

  const revokeInvitation = (id: string, note?: string) => {
    Alert.alert(
      `Revoke invitation${note ? ` for ${note}` : ""}?`,
      "This invitation code will stop working immediately.",
      [
        { text: "Keep invitation", style: "cancel" },
        {
          text: "Revoke invitation",
          style: "destructive",
          onPress: () => {
            void attempt(api.externalAgentRevokeInvitation(id), "Invitation revoked").then((next) => {
              if (next) setExternalAgentsOverview(next);
            });
          },
        },
      ],
    );
  };

  const deleteRole = (id: string, name: string) => {
    Alert.alert(
      `Delete template “${name}”?`,
      "This custom external agent template will be permanently removed.",
      [
        { text: "Keep template", style: "cancel" },
        {
          text: "Delete template",
          style: "destructive",
          onPress: () => {
            void attempt(api.externalAgentDeleteRole(id), "Template deleted").then((res) => {
              if (res && overview) setExternalAgentsOverview({ ...overview, roles: res.roles });
            });
          },
        },
      ],
    );
  };

  return (
    <Page
      title="External agents"
      actions={
        <IconButton
          icon={RefreshCw}
          label="Refresh external agents"
          disabled={!online || loading}
          onPress={load}
        />
      }
    >
      <T variant="subhead" color="muted" style={{ paddingHorizontal: space.xs }}>
        Each agent has a separate Inbox on this computer.
      </T>

      {!!error && (
        <T variant="footnote" color="danger" style={{ paddingHorizontal: space.xs }}>
          {error}
        </T>
      )}

      <View style={{ gap: space.sm }}>
        <Group>
          {active.length === 0 ? (
            <Row
              title="No external agents connected"
              subtitle="Connect a CLI, MCP, SDK or A2A agent with a single-use invitation."
              subtitleLines={3}
            />
          ) : (
            active.map((agent) => {
              const badge = deliveryStatusBadge(online ? agent.delivery : { ...agent.delivery, observed: "unverified" });
              const botsText = agent.botCount === 1 ? "1 bot" : `${agent.botCount} bots`;
              const activityText = agent.delivery.webhooks > 0
                ? "Webhook registered"
                : agent.lastActivityAt
                  ? `Last change ${ago(agent.lastActivityAt)}`
                  : "No activity yet";
              return (
                <Row
                  key={agent.id}
                  leading={
                    <View
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 17,
                        backgroundColor: colors.accentSoft,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <T variant="subhead" weight="700" color="accent">
                        {markOf(agent.profile)}
                      </T>
                    </View>
                  }
                  title={agent.profile.name}
                  subtitle={`${botsText} · ${activityText}${agent.delivery.queued > 0 ? ` · ${agent.delivery.queued} open` : ""}`}
                  subtitleLines={2}
                  trailing={<Badge label={badge.label} tone={badge.tone === "ok" ? "success" : "neutral"} />}
                  chevron
                  onPress={() => router.push({ pathname: "/settings/team/external-agent", params: { id: agent.id } })}
                />
              );
            })
          )}
          <Row
            title="Revoked agents"
            value={String(revoked.length)}
            chevron
            onPress={() => setShowRevoked((v) => !v)}
          />
          {showRevoked &&
            (revoked.length === 0 ? (
              <Row title="No revoked agents" subtitle="Past messages and access history stay on this computer." />
            ) : (
              revoked.map((agent) => (
                <Row
                  key={agent.id}
                  title={agent.profile.name}
                  subtitle={`Revoked ${ago(agent.revokedAt ?? agent.updatedAt)}`}
                  trailing={<Badge label="Revoked" tone="danger" />}
                  chevron
                  onPress={() => router.push({ pathname: "/settings/team/external-agent", params: { id: agent.id, tab: "history" } })}
                />
              ))
            ))}
        </Group>

        <Button
          title="Connect an agent"
          icon={Plus}
          size="lg"
          wide
          disabled={!online}
          onPress={() => router.push("/settings/team/external-connect")}
        />
      </View>

      {openInvites.length > 0 && (
        <View style={{ gap: space.xs }}>
          <Label>Pending invitations</Label>
          <Group>
            {openInvites.map((inv) => (
              <Row
                key={inv.id}
                title={inv.note || inv.id}
                subtitle={`${inv.roleName} · Expires ${new Date(inv.expiresAt).toLocaleString()}`}
                subtitleLines={2}
                trailing={
                  <IconButton
                    icon={Trash2}
                    label={`Revoke invitation ${inv.note || inv.id}`}
                    color={colors.danger}
                    disabled={!online}
                    onPress={() => revokeInvitation(inv.id, inv.note)}
                  />
                }
              />
            ))}
          </Group>
        </View>
      )}

      <View style={{ gap: space.xs }}>
        <Label>Templates</Label>
        <Group>
          {roles.map((role) => {
            const usedBy = (overview?.principals ?? []).filter((p) => p.roleId === role.id).length;
            return (
              <Row
                key={role.id}
                title={role.name}
                subtitle={
                  EXTERNAL_TEMPLATE_NOTES[role.id] ??
                  `${countAccessibleBots(role.policy, botIds)} bot(s) · ${usedBy} agent(s)`
                }
                subtitleLines={3}
                trailing={
                  role.template ? (
                    <Badge label="Built-in" icon={Check} tone="neutral" />
                  ) : (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                      <IconButton
                        icon={Pencil}
                        label={`Edit template ${role.name}`}
                        disabled={!online}
                        onPress={() => router.push({ pathname: "/settings/team/external-role", params: { id: role.id } })}
                      />
                      <IconButton
                        icon={Trash2}
                        label={`Delete template ${role.name}`}
                        color={colors.danger}
                        disabled={!online || usedBy > 0}
                        onPress={() => deleteRole(role.id, role.name)}
                      />
                    </View>
                  )
                }
              />
            );
          })}
          <Row
            leading={<IconTile icon={Plus} />}
            title="New template"
            tone="accent"
            disabled={!online}
            onPress={() => router.push({ pathname: "/settings/team/external-role", params: { id: "new" } })}
          />
        </Group>
      </View>
    </Page>
  );
}
