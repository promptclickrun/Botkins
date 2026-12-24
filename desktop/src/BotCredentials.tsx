// The bot page's Credential Vault card: the standing grants this bot holds, each with Revoke behind a
// confirm, its last credential use, and a way into Settings › Credentials for the whole vault.
// The owner's alone, as the vault is. Values never reach the window.
import { useEffect, useState } from "react";
import { KeyRound, ShieldCheck, ShieldOff } from "lucide-react";
import { useAsk } from "./Pages";
import { errorText } from "./SettingsRows";
import type { Bot, CredentialAuditEntry, CredentialGrant } from "./types";

const LEVEL: Record<string, string> = { always: "Always allow", today: "Allow for today", deny: "Always deny", ask: "Ask every time" };
/** How a use that wasn't allowed ended. The phone says the same (mobile/src/features/bots/BotCredentials.tsx). */
const OUTCOME: Record<string, string> = { allowed_by_mode: "Allowed by Approvals", denied: "Denied", cancelled: "Cancelled", origin_mismatch: "Origin blocked", rate_limited: "Rate limited", locked: "Vault locked", ambiguous: "Unclear field", error: "Error" };
const openVault = () => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: "Credentials" }));

export default function BotCredentials({ bot }: { bot: Bot }) {
  const [grants, setGrants] = useState<CredentialGrant[]>();
  const [last, setLast] = useState<CredentialAuditEntry | null>();
  const [error, setError] = useState("");
  const dialogs = useAsk();
  const api = window.botkins;
  // An older computer may ignore the filter, so each list is cut to this bot here too.
  const load = () => {
    void api
      .credentialGrants?.({ botId: bot.id })
      .then((rows) => setGrants(rows.filter((g) => g.botId === bot.id)))
      .catch((e) => setError(errorText(e)));
    void api
      .credentialAudit?.({ limit: 20, botId: bot.id })
      .then((rows) => setLast(rows.find((a) => a.botId === bot.id) ?? null))
      .catch(() => setLast(null));
  };
  useEffect(load, [bot.id]);

  async function revoke(g: CredentialGrant) {
    const ok = await dialogs.ask({
      title: "Revoke access?",
      body: g.destination.startsWith("routine:") ? `${g.destinationLabel} will stop until you approve the API key again.` : `${bot.name} will ask again before using ${g.credentialName || g.credentialId} on ${g.destination}.`,
      confirm: "Revoke",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.revokeCredentialGrant(g.id);
      setGrants((held) => held?.filter((item) => item.id !== g.id));
    } catch (e) {
      setError(errorText(e));
    }
  }

  return (
    <section className="profile-card" aria-label="Credential Vault">
      {grants === undefined && !error ? (
        <p className="muted">Loading…</p>
      ) : !grants?.length ? (
        <p className="muted">{bot.name} asks before it uses a saved credential.</p>
      ) : (
        <ul className="profile-grants">
          {grants.map((g) => (
            <li key={g.id}>
              {g.level === "deny" ? <ShieldOff size={14} aria-hidden="true" /> : <ShieldCheck size={14} aria-hidden="true" />}
              <span className="profile-grant-text">
                <strong>{g.credentialName || g.credentialId}</strong>
                <small className="muted">
                  {g.destinationLabel || g.destination} · {LEVEL[g.level] ?? g.level}
                </small>
              </span>
              <button type="button" className="borderless danger" aria-label={`Revoke ${g.credentialName || g.credentialId} grant`} onClick={() => void revoke(g)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      {last && (
        <p className="muted">
          Last used {last.credentialName || last.credentialId || "a credential"} on {last.destination || "no site"}, {new Date(last.at).toLocaleString()}
          {last.outcome === "allowed" || last.outcome === "used" ? "" : " · " + (OUTCOME[last.outcome] ?? last.outcome)}
        </p>
      )}
      {error && <p className="error">{error}</p>}
      <button className="secondary" onClick={openVault}>
        <KeyRound size={14} />
        All credentials
      </button>
      {dialogs.node}
    </section>
  );
}
