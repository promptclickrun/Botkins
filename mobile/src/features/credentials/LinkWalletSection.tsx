// Settings › Credentials — Link Agent Wallet section (mobile).
// Connects a personal Stripe Link wallet on the computer via OAuth 2.0 device flow.
// Tokens remain sealed in the computer's vault and never reach the phone or relay.
import { CreditCard, ExternalLink, History, Link2 } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { Alert, Linking, View } from "react-native";
import type { LinkPaymentAuditEntry, LinkWalletStatus } from "@/link/types";
import { api, attempt } from "@/state/link";
import { Badge, Group, IconTile, Label, Loading, Row, space, T, Tap, useTheme } from "@/ui";

function formatAmount(amount: number, currency = "usd"): string {
  const code = (currency || "usd").toUpperCase();
  const zero = new Set(["JPY", "KRW", "VND", "CLP", "BIF", "DJF", "GNF", "KMF", "MGA", "PYG", "RWF", "UGX", "VUV", "XAF", "XOF", "XPF"]);
  const major = zero.has(code) ? amount : amount / 100;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: code }).format(major);
  } catch {
    return `${zero.has(code) ? major : major.toFixed(2)} ${code}`;
  }
}

function statusTone(status: string): "success" | "warning" | "danger" | "neutral" {
  if (["approved", "submitted", "succeeded"].includes(status)) return "success";
  if (["denied", "failed"].includes(status)) return "danger";
  if (["requires_action", "pending_approval", "created"].includes(status)) return "warning";
  return "neutral";
}

export function LinkWalletSection({ refreshKey = 0 }: { refreshKey?: number }) {
  const { colors } = useTheme();
  const [wallet, setWallet] = useState<LinkWalletStatus | undefined>(undefined);
  const [audit, setAudit] = useState<LinkPaymentAuditEntry[] | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopPolling = () => {
    if (pollTimer.current) {
      clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
  };

  const load = async (refresh = false) => {
    const [w, a] = await Promise.all([
      attempt(api.linkWalletStatus({ refresh })),
      attempt(api.linkWalletAudit({ limit: 25 })),
    ]);
    if (w) setWallet(w);
    if (a) setAudit(a);
  };

  useEffect(() => {
    void load(refreshKey > 0);
    return () => stopPolling();
  }, [refreshKey]);

  const schedulePoll = (id: string, intervalSec: number) => {
    stopPolling();
    pollTimer.current = setTimeout(async () => {
      const res = await attempt(api.linkWalletConnectPoll(id));
      if (!res) {
        stopPolling();
        return;
      }
      if (res.wallet) setWallet(res.wallet);
      if (res.status === "connected") {
        stopPolling();
        void load(false);
        return;
      }
      if (res.status === "pending") {
        schedulePoll(id, res.intervalSec || intervalSec || 5);
        return;
      }
      stopPolling();
    }, Math.max(1000, (intervalSec || 5) * 1000));
  };

  const connect = async () => {
    setBusy(true);
    const pending = await attempt(api.linkWalletConnectStart());
    setBusy(false);
    if (!pending) return;
    setWallet((prev) => ({ ...(prev ?? { connected: false }), connected: false, pending }));
    const url = pending.verificationUrlComplete || pending.verificationUrl;
    if (url) void Linking.openURL(url);
    schedulePoll(pending.id, pending.intervalSec);
  };

  const cancelConnect = async () => {
    stopPolling();
    await attempt(api.linkWalletConnectCancel());
    void load(false);
  };

  const disconnect = () =>
    Alert.alert(
      "Disconnect Link wallet?",
      "Revokes the Link session and wipes its sealed tokens from your computer's vault.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Disconnect",
          style: "destructive",
          onPress: async () => {
            setBusy(true);
            await attempt(api.linkWalletDisconnect(), "Link wallet disconnected");
            setBusy(false);
            void load(false);
          },
        },
      ],
    );

  const cur = wallet?.defaultCurrency || "usd";
  const limits = wallet?.spendLimits;
  const limitSummary = limits
    ? [
        limits.per_transaction?.limit != null ? `Max ${formatAmount(limits.per_transaction.limit, cur)}/tx` : null,
        limits.daily?.remaining != null && limits.daily?.limit != null
          ? `Daily ${formatAmount(limits.daily.remaining, cur)}/${formatAmount(limits.daily.limit, cur)}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined;

  return (
    <>
      <View>
        <Label>Agent payments (Link wallet)</Label>
        {wallet === undefined ? (
          <Loading />
        ) : wallet.connected ? (
          <Group>
            <Row
              leading={<IconTile icon={CreditCard} color={colors.accent} size={36} />}
              title={wallet.email || "Link by Stripe"}
              subtitle={limitSummary || "Connected on your computer. Tokens never leave the vault."}
              trailing={<Badge label="Connected" tone="success" />}
            />
            {wallet.verificationRequirement?.actionUrl ? (
              <Row
                leading={<IconTile icon={ExternalLink} color={colors.warning} size={36} />}
                title="Complete Link verification"
                subtitle={wallet.verificationRequirement.status}
                chevron
                onPress={() => void Linking.openURL(wallet.verificationRequirement!.actionUrl!)}
              />
            ) : null}
            <Row
              title="Disconnect Link"
              tone="danger"
              onPress={busy ? undefined : disconnect}
            />
          </Group>
        ) : wallet.pending ? (
          <Group>
            <Row
              leading={<IconTile icon={Link2} color={colors.accent} size={36} />}
              title={`Approve code ${wallet.pending.userCode}`}
              subtitle="Finish signing in with Link in your browser"
              trailing={<Badge label="Waiting" tone="warning" />}
              onPress={() => void Linking.openURL(wallet.pending!.verificationUrlComplete || wallet.pending!.verificationUrl)}
            />
            <Row title="Cancel sign-in" onPress={() => void cancelConnect()} />
          </Group>
        ) : (
          <Group>
            <Row
              leading={<IconTile icon={CreditCard} color={colors.accent} size={36} />}
              title="Connect Link"
              subtitle="Approve agent purchases directly in Stripe Link"
              tone="accent"
              chevron
              onPress={busy || wallet.vaultLocked ? undefined : () => void connect()}
            />
          </Group>
        )}
      </View>

      {!!audit?.length && (
        <View>
          <Label>Agent payments audit log</Label>
          <Group>
            {audit.slice(0, 15).map((entry) => (
              <Row
                key={entry.id}
                leading={<IconTile icon={History} color={colors.ink2} size={36} />}
                title={`${entry.merchant} · ${formatAmount(entry.amount, entry.currency)}`}
                subtitle={`${entry.botName || entry.botId || "Bot"} · ${entry.spendRequestId}`}
                trailing={<Badge label={entry.status} tone={statusTone(entry.status)} />}
              />
            ))}
          </Group>
        </View>
      )}
    </>
  );
}
