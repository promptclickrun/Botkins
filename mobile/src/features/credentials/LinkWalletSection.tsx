// Settings › Credentials — Link Agent Wallet section (mobile).
// Connects a personal Stripe Link wallet on the computer via OAuth 2.0 device flow.
// Tokens remain sealed in the computer's vault and never reach the phone or relay.
import { CreditCard, ExternalLink, History, Link2, Lock, ShieldAlert } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { Alert, Linking, Modal, View } from "react-native";
import { create } from "zustand";
import type { BotToolSetting, HostToolFamilyPolicy, LinkPaymentAuditEntry, LinkWalletStatus } from "@/link/types";
import { usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { onComputerChange } from "@/state/store";
import { Badge, EmptyState, Group, IconTile, Label, Loading, Row, Segmented, Sheet, space, T, useTheme } from "@/ui";

export const PAYMENTS_CAPABILITY = "payments-v1";
const ALLOWED_LINK_HOSTS = new Set(["app.link.com", "login.link.com", "link.com"]);
const POLICY_CHOICES: { value: BotToolSetting; label: string }[] = [
  { value: "always", label: "Always" },
  { value: "deferred", label: "On demand" },
  { value: "off", label: "Off" },
];

function paymentPolicyNote(policy: HostToolFamilyPolicy): string {
  if (policy.auto && policy.reason === "link-wallet" && policy.setting === "deferred") {
    return "Turned on to On demand automatically when Link connected. Bots with their own setting keep it.";
  }
  if (policy.source === "host") {
    return "Set manually for this host. Bots with their own setting keep it.";
  }
  return "Shipped default for this host. Bots with their own setting keep it.";
}

export function isAllowedLinkUrl(raw?: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && ALLOWED_LINK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function openAllowedLink(raw?: string | null) {
  if (isAllowedLinkUrl(raw)) {
    void Linking.openURL(raw!);
  }
}

type LinkWalletStore = {
  wallet?: LinkWalletStatus;
  audit?: LinkPaymentAuditEntry[];
  computerGen: number;
};

export const useLinkWalletStore = create<LinkWalletStore>(() => ({
  wallet: undefined,
  audit: undefined,
  computerGen: 0,
}));

onComputerChange(() =>
  useLinkWalletStore.setState((s) => ({
    wallet: undefined,
    audit: undefined,
    computerGen: s.computerGen + 1,
  })),
);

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

function verificationBadge(status?: string): { label: string; tone: "success" | "warning" } | null {
  if (!status || status === "not_required" || status === "complete") return null;
  if (status === "pending") return { label: "Verification pending", tone: "warning" };
  return { label: "Verification needed", tone: "warning" };
}

export function LinkWalletSection({ refreshKey = 0 }: { refreshKey?: number }) {
  const { colors } = useTheme();
  const meta = usePart("meta");
  const supported = !!meta?.capabilities?.includes(PAYMENTS_CAPABILITY);
  const wallet = useLinkWalletStore((s) => s.wallet);
  const audit = useLinkWalletStore((s) => s.audit);
  const computerGen = useLinkWalletStore((s) => s.computerGen);
  const [busy, setBusy] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingId = useRef<string | null>(null);

  const stopPolling = () => {
    if (pollTimer.current) {
      clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
    pollingId.current = null;
  };

  const load = async (refresh = false) => {
    if (!supported) return;
    const gen = useLinkWalletStore.getState().computerGen;
    const [w, a] = await Promise.all([
      attempt(api.linkWalletStatus({ refresh })),
      attempt(api.linkWalletAudit({ limit: 50 })),
    ]);
    if (useLinkWalletStore.getState().computerGen !== gen) return;
    if (w) useLinkWalletStore.setState({ wallet: w });
    if (a) useLinkWalletStore.setState({ audit: a });
  };

  const schedulePoll = (id: string, intervalSec: number) => {
    stopPolling();
    pollingId.current = id;
    const gen = useLinkWalletStore.getState().computerGen;
    pollTimer.current = setTimeout(async () => {
      const res = await attempt(api.linkWalletConnectPoll(id));
      if (!res || useLinkWalletStore.getState().computerGen !== gen) {
        stopPolling();
        return;
      }
      if (res.wallet) useLinkWalletStore.setState({ wallet: res.wallet });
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

  useEffect(() => {
    setAuditOpen(false);
    stopPolling();
    if (supported) void load(refreshKey > 0);
    return () => stopPolling();
  }, [supported, refreshKey, computerGen]);

  // Resume device-flow polling automatically if Credentials opens while sign-in is already pending.
  useEffect(() => {
    if (supported && wallet?.pending?.id && !wallet.connected && !wallet.vaultLocked) {
      if (pollingId.current !== wallet.pending.id) {
        schedulePoll(wallet.pending.id, wallet.pending.intervalSec);
      }
    } else if (!wallet?.pending) {
      stopPolling();
    }
  }, [supported, wallet?.pending?.id, wallet?.pending?.intervalSec, wallet?.connected, wallet?.vaultLocked]);

  if (!supported) return null;

  const connect = async () => {
    setBusy(true);
    const pending = await attempt(api.linkWalletConnectStart());
    setBusy(false);
    if (!pending) return;
    useLinkWalletStore.setState((prev) => ({
      wallet: { ...(prev.wallet ?? { connected: false }), connected: false, pending },
    }));
    const url = pending.verificationUrlComplete || pending.verificationUrl;
    openAllowedLink(url);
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

  const updatePaymentPolicy = async (setting: BotToolSetting) => {
    const previous = wallet?.toolPolicy;
    if (!previous || previous.setting === setting) return;
    useLinkWalletStore.setState((prev) =>
      prev.wallet
        ? {
            wallet: {
              ...prev.wallet,
              toolPolicy: { ...previous, setting, source: "host", auto: false, reason: null },
            },
          }
        : prev,
    );
    const fresh = await attempt(api.setHostToolPolicy("payments", setting));
    if (fresh) {
      useLinkWalletStore.setState((prev) => (prev.wallet ? { wallet: { ...prev.wallet, toolPolicy: fresh } } : prev));
    } else {
      useLinkWalletStore.setState((prev) => (prev.wallet ? { wallet: { ...prev.wallet, toolPolicy: previous } } : prev));
    }
  };

  const cur = wallet?.defaultCurrency || "usd";
  const limits = wallet?.spendLimits;
  const toolPolicy = wallet?.toolPolicy;
  const limitSummary = limits
    ? [
        limits.per_transaction?.limit != null ? `Max ${formatAmount(limits.per_transaction.limit, cur)}/tx` : null,
        limits.daily?.remaining != null && limits.daily?.limit != null
          ? `Daily ${formatAmount(limits.daily.remaining, cur)}/${formatAmount(limits.daily.limit, cur)}`
          : null,
        limits.thirty_day?.remaining != null && limits.thirty_day?.limit != null
          ? `30-day ${formatAmount(limits.thirty_day.remaining, cur)}/${formatAmount(limits.thirty_day.limit, cur)}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined;
  const verif = wallet?.connected ? verificationBadge(wallet.verificationRequirement?.status) : null;
  const verifUrl = wallet?.verificationRequirement?.actionUrl;
  const auditCount = audit?.length ?? 0;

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
            {verif ? (
              <Row
                leading={<IconTile icon={isAllowedLinkUrl(verifUrl) ? ExternalLink : ShieldAlert} color={colors.warning} size={36} />}
                title={isAllowedLinkUrl(verifUrl) ? "Complete Link verification" : verif.label}
                subtitle={wallet.verificationRequirement?.status || "Check Link to verify your wallet"}
                trailing={<Badge label={verif.label} tone={verif.tone} />}
                chevron={isAllowedLinkUrl(verifUrl)}
                onPress={isAllowedLinkUrl(verifUrl) ? () => openAllowedLink(verifUrl) : undefined}
              />
            ) : null}
            {toolPolicy ? (
              <View
                style={{
                  padding: space.md,
                  gap: space.sm,
                  borderTopWidth: 1,
                  borderTopColor: colors.line,
                }}
              >
                <View style={{ gap: 2 }}>
                  <T variant="callout" weight="600">
                    Agent payment tools
                  </T>
                  <T variant="footnote" color="muted">
                    {paymentPolicyNote(toolPolicy)}
                  </T>
                </View>
                <Segmented
                  options={POLICY_CHOICES}
                  value={toolPolicy.setting}
                  onChange={(setting) => void updatePaymentPolicy(setting)}
                />
              </View>
            ) : null}
            <Row
              leading={<IconTile icon={History} color={colors.ink2} size={36} />}
              title="Payment audit log"
              subtitle={auditCount ? `${auditCount} ${auditCount === 1 ? "entry" : "entries"}` : "No payments yet"}
              chevron
              onPress={() => setAuditOpen(true)}
            />
            <Row
              title="Disconnect Link"
              tone="danger"
              onPress={busy ? undefined : disconnect}
            />
          </Group>
        ) : wallet.vaultLocked ? (
          <Group>
            <Row
              leading={<IconTile icon={Lock} color={colors.warning} size={36} />}
              title="Vault locked"
              subtitle="Unlock or reset the credential vault on your computer before connecting Link."
              trailing={<Badge label="Locked" tone="warning" />}
            />
          </Group>
        ) : wallet.pending ? (
          <Group>
            <Row
              leading={<IconTile icon={Link2} color={colors.accent} size={36} />}
              title={`Approve code ${wallet.pending.userCode}`}
              subtitle="Finish signing in with Link in your browser"
              trailing={<Badge label="Waiting" tone="warning" />}
              onPress={
                isAllowedLinkUrl(wallet.pending.verificationUrlComplete || wallet.pending.verificationUrl)
                  ? () => openAllowedLink(wallet.pending!.verificationUrlComplete || wallet.pending!.verificationUrl)
                  : undefined
              }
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
              onPress={busy ? undefined : () => void connect()}
            />
            {toolPolicy?.source === "host" ? (
              <View
                style={{
                  padding: space.md,
                  gap: space.sm,
                  borderTopWidth: 1,
                  borderTopColor: colors.line,
                }}
              >
                <View style={{ gap: 2 }}>
                  <T variant="callout" weight="600">
                    Agent payment tools
                  </T>
                  <T variant="footnote" color="muted">
                    {paymentPolicyNote(toolPolicy)}
                  </T>
                </View>
                <Segmented
                  options={POLICY_CHOICES}
                  value={toolPolicy.setting}
                  onChange={(setting) => void updatePaymentPolicy(setting)}
                />
              </View>
            ) : null}
            {auditCount > 0 ? (
              <Row
                leading={<IconTile icon={History} color={colors.ink2} size={36} />}
                title="Payment audit log"
                subtitle={`${auditCount} ${auditCount === 1 ? "entry" : "entries"}`}
                chevron
                onPress={() => setAuditOpen(true)}
              />
            ) : null}
          </Group>
        )}
      </View>

      <Modal visible={auditOpen} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => setAuditOpen(false)}>
        <Sheet title="Payment audit log" onClose={() => setAuditOpen(false)}>
          {!auditCount ? (
            <EmptyState icon={History} title="No agent payments yet" text="Spend requests, approvals, denials, and checkouts appear here." />
          ) : (
            <Group>
              {audit!.map((entry) => (
                <Row
                  key={entry.id}
                  leading={<IconTile icon={History} color={colors.ink2} size={36} />}
                  title={`${entry.merchant} · ${formatAmount(entry.amount, entry.currency)}`}
                  subtitle={`${entry.botName || entry.botId || "Bot"} · ${entry.spendRequestId}`}
                  trailing={<Badge label={entry.status} tone={statusTone(entry.status)} />}
                />
              ))}
            </Group>
          )}
        </Sheet>
      </Modal>
    </>
  );
}
