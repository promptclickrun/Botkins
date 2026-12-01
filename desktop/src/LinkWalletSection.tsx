// Settings › Credentials — Link Agent Wallet section (desktop).
// Connects a personal Stripe Link wallet via OAuth 2.0 device flow (no client secret).
// Tokens remain sealed in vault.mjs on the host and never enter the renderer.
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, CreditCard, ExternalLink, History, Link2, Lock, RefreshCw, ShieldAlert, Unlink } from "lucide-react";
import type { BotToolSetting, HostToolFamilyPolicy, LinkPaymentAuditEntry, LinkWalletStatus } from "./types";
import { useAsk } from "./Pages";
import { Group, errorText } from "./SettingsRows";
import "./bot-tools.css";

const api = window.botkins;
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

function isAllowedLinkUrl(raw?: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && ALLOWED_LINK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function openAllowedLink(raw?: string | null) {
  if (isAllowedLinkUrl(raw) && api?.openLink) {
    void api.openLink(raw!);
  }
}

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

function formatWhen(ms?: number | null): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "Just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function statusPillTone(status: string): string {
  if (["approved", "submitted", "succeeded"].includes(status)) return "ok";
  if (["denied", "failed"].includes(status)) return "bad";
  if (["requires_action", "pending_approval", "created"].includes(status)) return "warn";
  return "";
}

function verificationLabel(status?: string): { text: string; tone: string } | null {
  if (!status || status === "not_required" || status === "complete") return { text: "Verified", tone: "ok" };
  if (status === "pending") return { text: "Verification pending", tone: "warn" };
  return { text: "Verification needed", tone: "warn" };
}

export function LinkWalletSection({
  initialWallet,
  initialAudit,
}: {
  initialWallet?: LinkWalletStatus;
  initialAudit?: LinkPaymentAuditEntry[];
} = {}) {
  const dialogs = useAsk();
  const [wallet, setWallet] = useState<LinkWalletStatus | undefined>(initialWallet);
  const [audit, setAudit] = useState<LinkPaymentAuditEntry[] | undefined>(initialAudit);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const pollTimer = useRef<number | null>(null);
  const pollingId = useRef<string | null>(null);

  const stopPolling = () => {
    if (pollTimer.current != null) {
      window.clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
    pollingId.current = null;
  };

  const loadWallet = async (refresh = false) => {
    if (!api?.linkWalletStatus) return;
    try {
      const next = await api.linkWalletStatus({ refresh });
      setWallet(next);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const loadAudit = async () => {
    if (!api?.linkWalletAudit) return;
    try {
      const rows = await api.linkWalletAudit({ limit: 50 });
      setAudit(rows);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const schedulePoll = (id: string, intervalSec: number) => {
    if (!api?.linkWalletConnectPoll) return;
    stopPolling();
    pollingId.current = id;
    pollTimer.current = window.setTimeout(async () => {
      try {
        const res = await api.linkWalletConnectPoll(id);
        if (res.wallet) setWallet(res.wallet);
        if (res.status === "connected") {
          stopPolling();
          const autoOnDemand =
            res.wallet?.toolPolicy?.auto &&
            res.wallet.toolPolicy.reason === "link-wallet" &&
            res.wallet.toolPolicy.setting === "deferred";
          setNote(
            autoOnDemand
              ? "Connected Link wallet. Agent payment tools are now On demand."
              : "Connected Link wallet.",
          );
          setError("");
          void loadAudit();
          return;
        }
        if (res.status === "pending") {
          schedulePoll(id, res.intervalSec || intervalSec || 5);
          return;
        }
        stopPolling();
        if (res.error) setError(res.error);
      } catch (e) {
        stopPolling();
        setError(errorText(e));
      }
    }, Math.max(1000, (intervalSec || 5) * 1000));
  };

  useEffect(() => {
    if (!initialWallet) void loadWallet(false);
    if (!initialAudit) void loadAudit();
    return () => stopPolling();
  }, []);

  // Resume device-flow polling automatically if Settings opens while sign-in is already pending.
  useEffect(() => {
    if (wallet?.pending?.id && !wallet.connected && !wallet.vaultLocked) {
      if (pollingId.current !== wallet.pending.id) {
        schedulePoll(wallet.pending.id, wallet.pending.intervalSec);
      }
    } else if (!wallet?.pending) {
      stopPolling();
    }
  }, [wallet?.pending?.id, wallet?.pending?.intervalSec, wallet?.connected, wallet?.vaultLocked]);

  const startConnect = async () => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const pending = await api.linkWalletConnectStart();
      setWallet((prev) => ({ ...(prev ?? { connected: false }), connected: false, pending }));
      const url = pending.verificationUrlComplete || pending.verificationUrl;
      openAllowedLink(url);
      schedulePoll(pending.id, pending.intervalSec);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const cancelConnect = async () => {
    stopPolling();
    try {
      await api.linkWalletConnectCancel();
      await loadWallet(false);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const disconnect = async () => {
    const ok = await dialogs.ask({
      title: "Disconnect Link wallet?",
      body: "Revokes your Link session and wipes its sealed tokens from this computer's vault.",
      confirm: "Disconnect",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.linkWalletDisconnect();
      setNote("Disconnected Link wallet and wiped sealed tokens.");
      await loadWallet(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const updatePaymentPolicy = async (setting: BotToolSetting) => {
    if (!api?.setHostToolPolicy || !wallet?.toolPolicy) return;
    const previous = wallet.toolPolicy;
    setError("");
    setWallet((prev) =>
      prev
        ? {
            ...prev,
            toolPolicy: { ...previous, setting, source: "host", auto: false, reason: null },
          }
        : prev,
    );
    try {
      const fresh = await api.setHostToolPolicy("payments", setting);
      setWallet((prev) => (prev ? { ...prev, toolPolicy: fresh } : prev));
    } catch (e) {
      setWallet((prev) => (prev ? { ...prev, toolPolicy: previous } : prev));
      setError(errorText(e));
    }
  };

  const cur = wallet?.defaultCurrency || "usd";
  const verif = wallet?.connected ? verificationLabel(wallet.verificationRequirement?.status) : null;
  const limits = wallet?.spendLimits;
  const toolPolicy = wallet?.toolPolicy;
  const showToolPolicy = Boolean(toolPolicy && (wallet?.connected || toolPolicy.source === "host"));

  return (
    <>
      <Group
        title="Agent payments (Link wallet)"
        footer="Every purchase is approved inside Link. Botkins never stores card numbers or exposes tokens to models or the phone."
        actions={
          wallet?.connected ? (
            <button type="button" className="set-button" disabled={busy} onClick={() => void loadWallet(true)}>
              <RefreshCw size={14} aria-hidden="true" />
              Refresh
            </button>
          ) : null
        }
      >
        {!wallet ? (
          <div className="set-row">
            <small>Checking Link wallet…</small>
          </div>
        ) : wallet.connected ? (
          <>
            <div className="set-row scred-manager" role="group" aria-label="Link wallet">
              <span className="scred-mark" aria-hidden="true">
                <CreditCard size={17} />
              </span>
              <div className="set-label">
                <span className="int-title">
                  <span className="set-name">Link by Stripe</span>
                  <span className="set-pill ok">Connected</span>
                  {verif && <span className={`set-pill ${verif.tone}`}>{verif.text}</span>}
                </span>
                <small>
                  {wallet.email || "Connected Link account"}
                  {wallet.name ? ` · ${wallet.name}` : ""}
                </small>
                {limits && (
                  <small>
                    {[
                      limits.per_transaction?.limit != null ? `Per tx: ${formatAmount(limits.per_transaction.limit, cur)}` : null,
                      limits.daily?.remaining != null && limits.daily?.limit != null ? `Daily: ${formatAmount(limits.daily.remaining, cur)} / ${formatAmount(limits.daily.limit, cur)}` : null,
                      limits.thirty_day?.remaining != null && limits.thirty_day?.limit != null ? `30-day: ${formatAmount(limits.thirty_day.remaining, cur)} / ${formatAmount(limits.thirty_day.limit, cur)}` : null,
                    ].filter(Boolean).join(" · ")}
                  </small>
                )}
                {isAllowedLinkUrl(wallet.verificationRequirement?.actionUrl) && (
                  <button
                    type="button"
                    className="set-link scred-guide"
                    onClick={() => openAllowedLink(wallet.verificationRequirement!.actionUrl)}
                  >
                    <ShieldAlert size={12} aria-hidden="true" />
                    Complete verification in Link
                  </button>
                )}
              </div>
              <div className="set-control">
                <button type="button" className="set-button danger" disabled={busy} onClick={() => void disconnect()}>
                  <Unlink size={14} aria-hidden="true" />
                  Disconnect
                </button>
              </div>
            </div>
          </>
        ) : wallet.vaultLocked ? (
          <div className="set-row scred-manager" role="group" aria-label="Link wallet locked">
            <span className="scred-mark" aria-hidden="true">
              <Lock size={17} />
            </span>
            <div className="set-label">
              <span className="int-title">
                <span className="set-name">Link by Stripe</span>
                <span className="set-pill warn">Vault locked</span>
              </span>
              <small>Unlock or reset the Botkins credential vault above before connecting or using Link.</small>
            </div>
          </div>
        ) : wallet.pending ? (
          <div className="set-row scred-manager" role="group" aria-label="Link wallet sign-in">
            <span className="scred-mark" aria-hidden="true">
              <Link2 size={17} />
            </span>
            <div className="set-label">
              <span className="int-title">
                <span className="set-name">Finish sign-in in Link</span>
                <span className="set-pill warn">Waiting for approval</span>
              </span>
              <small>
                Confirm code <code className="int-mono">{wallet.pending.userCode}</code> in your browser.
              </small>
            </div>
            <div className="set-control">
              {isAllowedLinkUrl(wallet.pending.verificationUrlComplete || wallet.pending.verificationUrl) && (
                <button
                  type="button"
                  className="set-button primary"
                  onClick={() => openAllowedLink(wallet.pending!.verificationUrlComplete || wallet.pending!.verificationUrl)}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  Open Link
                </button>
              )}
              <button type="button" className="set-button" onClick={() => void cancelConnect()}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="set-row scred-manager" role="group" aria-label="Link wallet">
            <span className="scred-mark" aria-hidden="true">
              <CreditCard size={17} />
            </span>
            <div className="set-label">
              <span className="int-title">
                <span className="set-name">Link by Stripe</span>
                <span className="set-pill">Not connected</span>
              </span>
              <small>Connect your Link wallet so bots can request purchases you approve directly in Link.</small>
            </div>
            <div className="set-control">
              <button
                type="button"
                className="set-button primary"
                disabled={busy || wallet.vaultLocked}
                onClick={() => void startConnect()}
              >
                <CheckCircle2 size={14} aria-hidden="true" />
                Connect Link
              </button>
            </div>
          </div>
        )}
        {showToolPolicy && toolPolicy && (
          <div className="set-row" role="group" aria-label="Agent payment tools default">
            <div className="set-label">
              <span className="set-name">Agent payment tools</span>
              <small>{paymentPolicyNote(toolPolicy)}</small>
            </div>
            <div className="set-control">
              <div className="bot-tools-segment" role="radiogroup" aria-label="Host default for agent payment tools">
                {POLICY_CHOICES.map((choice) => {
                  const active = toolPolicy.setting === choice.value;
                  return (
                    <button
                      key={choice.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={(active ? "active" : "") + (choice.value === "off" ? " off" : "")}
                      onClick={() => {
                        if (!active) void updatePaymentPolicy(choice.value);
                      }}
                    >
                      {choice.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
        {note && (
          <div className="set-row">
            <small className="set-status" role="status">{note}</small>
          </div>
        )}
        {error && (
          <div className="set-row">
            <small className="set-status error-text" role="alert">{error}</small>
          </div>
        )}
      </Group>

      <Group
        title="Agent payments audit log"
        footer="Records merchant, amount, status, bot, and time. Never logs card numbers or tokens."
        actions={
          <button type="button" className="set-button" onClick={() => void loadAudit()}>
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
        }
      >
        {audit === undefined ? (
          <div className="set-row">
            <small>Loading…</small>
          </div>
        ) : !audit.length ? (
          <div className="int-empty">
            <span className="int-empty-icon" aria-hidden="true">
              <History size={20} />
            </span>
            <strong>No agent payments yet</strong>
            <p>Spend requests, approvals, denials, and checkouts appear here.</p>
          </div>
        ) : (
          audit.slice(0, 25).map((entry) => (
            <div className="set-row int-item scred-audit-row" key={entry.id}>
              <span className="int-glyph" aria-hidden="true">
                <CreditCard size={14} />
              </span>
              <div className="set-label">
                <span className="int-title">
                  <span className="set-name">{entry.merchant}</span>
                  <span className="int-origin">{formatAmount(entry.amount, entry.currency)}</span>
                  <span className={"set-pill " + statusPillTone(entry.status)}>{entry.status}</span>
                </span>
                <small className="int-line">
                  {entry.botName || entry.botId || "Bot"} · <code className="int-mono">{entry.spendRequestId}</code> · {formatWhen(entry.at)}
                  {entry.cardLast4 ? ` · •••• ${entry.cardLast4}` : ""}
                  {entry.note ? ` · ${entry.note}` : ""}
                </small>
              </div>
            </div>
          ))
        )}
      </Group>
      {dialogs.node}
    </>
  );
}
