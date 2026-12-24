// A bot's view of the Credential Vault (bot page › Brain): the standing grants it holds, with Revoke
// behind a confirm, and its recent credential use. Values never reach the phone. The whole vault
// is one tap away in Credentials. The owner's alone, as the vault is.
import { router, useLocalSearchParams } from "expo-router";
import { History, KeyRound, ShieldCheck, ShieldOff } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { GateView, useGate } from "@/features/credentials/shared";
import type { CredentialAuditEntry, CredentialGrant } from "@/link/types";
import { useBot, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import { Badge, brand, EmptyState, Group, IconTile, Label, Loading, Page, Row, space, T, Tap, useTheme } from "@/ui";

type Tone = "success" | "warning" | "danger" | "neutral";
const GRANT: Record<string, { label: string; tone: Tone }> = {
  always: { label: "Always allow", tone: "success" },
  today: { label: "Today", tone: "warning" },
  deny: { label: "Always deny", tone: "danger" },
  ask: { label: "Ask", tone: "neutral" },
};
const OUTCOME: Record<string, { label: string; tone: Tone }> = {
  allowed: { label: "Allowed", tone: "success" },
  allowed_by_mode: { label: "Allowed by Approvals", tone: "success" },
  used: { label: "Allowed", tone: "success" },
  denied: { label: "Denied", tone: "warning" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  origin_mismatch: { label: "Origin blocked", tone: "danger" },
  rate_limited: { label: "Rate limited", tone: "warning" },
  locked: { label: "Vault locked", tone: "warning" },
  ambiguous: { label: "Unclear field", tone: "warning" },
  error: { label: "Error", tone: "danger" },
};

export default function BotCredentials() {
  const gate = useGate();
  if (gate === "open") return <Body />;
  return (
    <Page title="Credential Vault">
      <GateView gate={gate} />
    </Page>
  );
}

function Body() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const { colors } = useTheme();
  const saved = usePart("credentials");
  const [grants, setGrants] = useState<CredentialGrant[] | null>();
  const [audit, setAudit] = useState<CredentialAuditEntry[] | null>();
  const [refreshing, setRefreshing] = useState(false);

  // An older computer ignores the filter, so each list is cut to this bot here too.
  const load = () =>
    Promise.all([
      attempt(api["link.credentials.grants"]({ botId: id })).then((rows) => setGrants(rows ? rows.filter((g) => g.botId === id) : null)),
      attempt(api["link.credentials.audit"]({ limit: 20, botId: id })).then((rows) => setAudit(rows ? rows.filter((a) => a.botId === id) : null)),
    ]);
  useEffect(() => {
    void load();
  }, [id]);
  const reload = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const revoke = (grant: CredentialGrant) =>
    Alert.alert("Revoke access?", grant.destination.startsWith("routine:") ? `${grant.destinationLabel} will stop until you approve the API key again.` : `${bot?.name ?? "This bot"} will ask again before using ${grant.credentialName || grant.credentialId} on ${grant.destination}.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Revoke",
        style: "destructive",
        onPress: async () => {
          const done = await attempt(api["link.credentials.revokeGrant"](grant.id), "Revoked");
          if (done) setGrants((held) => held?.filter((item) => item.id !== grant.id));
        },
      },
    ]);

  if (!bot) return <Page title="Credential Vault"><EmptyState title="This bot is gone" /></Page>;
  return (
    <Page title="Credential Vault" caption={bot.name} onRefresh={reload} refreshing={refreshing}>
      <T color="muted" style={{ paddingHorizontal: space.xs }}>
        {bot.name} asks before it uses a saved credential{grants?.length ? ", except as you chose below" : ""}. Values stay encrypted on your computer.
      </T>

      {grants === undefined ? <Loading /> : (grants === null || grants.length > 0) && (
        <View>
          <Label>Remembered approvals</Label>
          <Group>
            {grants === null && <Row title="Grants didn't load" value="Retry" tone="accent" onPress={() => void load()} />}
            {grants?.map((grant) => {
              const meta = GRANT[grant.level] ?? { label: grant.level, tone: "neutral" as const };
              const deny = grant.level === "deny";
              return (
                <Row
                  key={grant.id}
                  leading={<IconTile icon={deny ? ShieldOff : ShieldCheck} color={deny ? colors.danger : brand.clay} size={36} />}
                  title={grant.credentialName || grant.credentialId}
                  subtitle={`${grant.destinationLabel || grant.destination} · ${grant.operation}${grant.lastUsedAt ? " · used " + ago(grant.lastUsedAt) : ""}`}
                  trailing={
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <Badge label={meta.label} tone={meta.tone} />
                      <Tap onPress={() => revoke(grant)} feel="select" accessibilityLabel={"Revoke grant for " + (grant.credentialName || grant.credentialId)} style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm, marginRight: -space.sm }}>
                        <T variant="subhead" weight="600" color="danger">
                          Revoke
                        </T>
                      </Tap>
                    </View>
                  }
                />
              );
            })}
          </Group>
        </View>
      )}

      {!!audit?.length && (
        <View>
          <Label>Recent use</Label>
          <Group>
            {audit.slice(0, 10).map((entry) => {
              const meta = OUTCOME[entry.outcome] ?? { label: entry.outcome, tone: "neutral" as const };
              return (
                <Row
                  key={entry.id}
                  leading={<IconTile icon={History} color={colors.ink2} size={36} />}
                  title={entry.credentialName || entry.credentialId || "Credential"}
                  subtitle={`${entry.destination || "No site"} · ${entry.operation} · ${ago(entry.at)}`}
                  trailing={<Badge label={meta.label} tone={meta.tone} />}
                />
              );
            })}
          </Group>
        </View>
      )}

      <Group>
        <Row leading={<IconTile icon={KeyRound} color={brand.clay} />} title="All credentials" value={saved ? String(saved.length) : undefined} chevron onPress={() => router.push("/credentials")} />
      </Group>
    </Page>
  );
}
