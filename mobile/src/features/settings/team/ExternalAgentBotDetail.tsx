// Settings › Team › External agents › Per-bot detail (Design A · 01 narrow phone detail).
// Four explicit switches (See, Send, Receive, Delegate) plus explicit full deny.
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Switch, View } from "react-native";
import { GateView, useGate } from "@/features/credentials/shared";
import { useCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import {
  botAccessSummary,
  cloneExternalPolicy,
  EXTERNAL_AGENTS_CAPABILITY,
  EXTERNAL_BOT_GRANT_LABELS,
  EXTERNAL_BOT_GRANTS,
  isBotFullyDenied,
  policyAsOverrides,
  refreshExternalAgentDetail,
  setExternalAgentDetail,
  toggleBotExplicitDeny,
  toggleBotGrant,
  useExternalAgentsStore,
  type ExternalPolicy,
} from "@/state/externalAgents";
import { Button, EmptyState, Group, LoadingGrid, Page, Row, space, switchColors, T, useTheme } from "@/ui";

export default function ExternalAgentBotDetail() {
  const gate = useGate();
  const supported = useCapability(EXTERNAL_AGENTS_CAPABILITY);
  const meta = usePart("meta");
  const online = useOnline();
  const params = useLocalSearchParams<{ principalId?: string; botId?: string; botName?: string }>();

  if (gate !== "open") {
    return (
      <Page title={params.botName || "Bot access"} caption="Owner device only">
        <GateView gate={gate} />
      </Page>
    );
  }
  if (!supported) {
    const hostName = meta?.name?.trim() || "your computer";
    return (
      <Page title={params.botName || "Bot access"}>
        <EmptyState title="Update your computer" text={`Update ${hostName} to manage external agents from here.`} />
      </Page>
    );
  }
  return (
    <BotDetailBody
      principalId={typeof params.principalId === "string" ? params.principalId : ""}
      botId={typeof params.botId === "string" ? params.botId : ""}
      botName={typeof params.botName === "string" ? params.botName : "Bot"}
      online={online}
    />
  );
}

function BotDetailBody({
  principalId,
  botId,
  botName,
  online,
}: {
  principalId: string;
  botId: string;
  botName: string;
  online: boolean;
}) {
  const { colors } = useTheme();
  const overview = useExternalAgentsStore((s) => s.overview);
  const detail = useExternalAgentsStore((s) => (principalId ? s.details[principalId] : undefined));
  const [draft, setDraft] = useState<ExternalPolicy | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!detail && principalId && online) void refreshExternalAgentDetail(principalId);
  }, [detail, online, principalId]);

  useEffect(() => {
    if (detail) setDraft(cloneExternalPolicy(detail.principal.effective));
  }, [detail]);

  const allBotIds = useMemo(() => (overview?.resources.bots ?? []).map((b) => b.id), [overview]);

  if (!principalId || !botId) {
    return (
      <Page title={botName}>
        <EmptyState title="Bot not found" />
      </Page>
    );
  }
  if (!detail || !draft) {
    return (
      <Page title={botName}>
        <LoadingGrid label="Loading bot access" />
      </Page>
    );
  }

  const revoked = detail.principal.status === "revoked";
  const info = botAccessSummary(draft, botId);
  const deniedAll = isBotFullyDenied(draft, botId);

  const save = async () => {
    if (!online || busy || revoked) return;
    setBusy(true);
    try {
      const next = await attempt(api.externalAgentSetOverrides(principalId, policyAsOverrides(draft)), "Bot access saved");
      if (next) {
        setExternalAgentDetail(next);
        router.back();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page title={botName} caption={`From ${detail.principal.profile.name}’s perspective`}>
      <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
        Only checked permissions apply.
      </T>

      <Group>
        {EXTERNAL_BOT_GRANTS.map((grant) => (
          <Row
            key={grant}
            title={EXTERNAL_BOT_GRANT_LABELS[grant].row}
            subtitle={EXTERNAL_BOT_GRANT_LABELS[grant].help}
            subtitleLines={2}
            trailing={
              <Switch
                accessibilityLabel={`${botName}: ${EXTERNAL_BOT_GRANT_LABELS[grant].row}`}
                value={info.grants[grant]}
                disabled={!online || revoked || busy}
                onValueChange={(on) => setDraft(toggleBotGrant(draft, botId, grant, on, allBotIds))}
                {...switchColors(colors, info.grants[grant])}
              />
            }
          />
        ))}
      </Group>

      <Group>
        <Row
          title={`Deny all access to ${botName}`}
          subtitle="Explicit denials always win over templates and future-bot selectors."
          subtitleLines={2}
          tone="danger"
          trailing={
            <Switch
              accessibilityLabel={`Deny all access to ${botName}`}
              value={deniedAll}
              disabled={!online || revoked || busy}
              onValueChange={(on) => setDraft(toggleBotExplicitDeny(draft, botId, on))}
              {...switchColors(colors, deniedAll)}
            />
          }
        />
      </Group>

      {!revoked && (
        <View style={{ gap: space.sm }}>
          <Button
            title={busy ? "Saving…" : "Save access"}
            size="lg"
            wide
            loading={busy}
            disabled={!online || busy}
            onPress={() => void save()}
          />
        </View>
      )}
    </Page>
  );
}
