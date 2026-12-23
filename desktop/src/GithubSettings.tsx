import { useCallback, useEffect, useRef, useState } from "react";
import type { GithubAgentStatus, State } from "./types";
import { useAsk } from "./Pages";
import { EmptyRow, Group, More, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";

const api = window.botkins;

function formatTime(iso?: string | null): string {
  if (!iso) return "Never";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export default function GithubSettings({ state }: { state: State }) {
  const bots = state.bots.filter((b) => !b.hidden);
  const [status, setStatus] = useState<GithubAgentStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allowDrafts, setAllowDrafts] = useState<Record<string, string>>({});
  const dialogs = useAsk();
  /** GitHub was opened from here: what changed there is read once, when the window is back. */
  const returning = useRef(false);

  const load = useCallback(async (refreshFromRelay = false) => {
    setError(null);
    try {
      const next = refreshFromRelay ? await api.githubAgentRefresh() : await api.githubAgentStatus();
      setStatus(next);
      setAllowDrafts((prev) => {
        const merged = { ...prev };
        for (const r of next.repos ?? []) {
          if (merged[r.fullName] === undefined) merged[r.fullName] = (r.allowlist ?? []).join(", ");
        }
        return merged;
      });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(true);
    const back = () => {
      if (!returning.current) return;
      returning.current = false;
      void load(true);
    };
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, [load]);

  const openGithub = (url: string) => {
    returning.current = true;
    return api.openLink(url);
  };

  const handleInstall = async () => {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.githubAgentInstallUrl();
      await openGithub(url);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRefresh = async () => {
    setBusy(true);
    try {
      await load(true);
    } finally {
      setBusy(false);
    }
  };

  const handleUnbind = async (installationId: number, account: string) => {
    const ok = await dialogs.ask({
      title: `Disconnect ${account}?`,
      body: `GitHub events for ${account} stop reaching this computer. The app stays installed on GitHub.`,
      confirm: "Disconnect",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.githubAgentUnbind(installationId);
      setStatus(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRepoPatch = async (
    repo: string,
    patch: { answerMentions?: boolean; defaultBotId?: string | null; allowlist?: string[] | string },
  ) => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.githubAgentSetRepo(repo, patch);
      setStatus(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRelayTokenFallback = async (relayUserTokenFallback: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.githubAgentSetSettings({ relayUserTokenFallback });
      setStatus(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const installations = status?.installations ?? [];
  const hasInstallations = installations.length > 0;
  const appSlug = status?.appSlug || "botkins-agent";
  const offline = !loading && !status?.relayConnected;
  const refresh = (label: string) => (
    <button type="button" className="set-button" disabled={busy} onClick={() => void handleRefresh()}>
      {label}
    </button>
  );
  const fallbackOn = Boolean(status?.relayUserTokenFallback);
  // On, it sends a token off the computer: it stays in sight. Off, it waits under More.
  const fallback = (
    <SwitchRow
      label="Send your gh token to the relay"
      help="Only for a self-hosted relay without the app. Your GitHub token goes to the relay."
      checked={fallbackOn}
      disabled={busy}
      onChange={(checked) => void handleRelayTokenFallback(checked)}
    />
  );

  return (
    <div className="set-stack">
      {error && <p className="set-status error-text" role="alert">{error}</p>}
      <Group>
        <Row label="Connection" help={`Mention @${appSlug} on an issue or pull request to call a bot.`}>
          {(id) => (
            <>
              <span id={id} className="set-value" role="status">
                {loading && !status ? "Checking…" : !status?.relayConnected ? "Offline" : hasInstallations ? "Connected" : "Not installed"}
              </span>
              {offline && refresh("Check again")}
              {hasInstallations ? (
                <>
                  <button type="button" className="set-button" disabled={busy} onClick={() => void handleInstall()}>
                    Add installation
                  </button>
                  <button
                    type="button"
                    className="set-button"
                    disabled={busy}
                    onClick={() => void openGithub(installations[0]?.manageUrl || status?.manageAppUrl || `https://github.com/apps/${appSlug}`)}
                  >
                    Manage on GitHub
                  </button>
                </>
              ) : (
                status && (
                  <button type="button" className="set-button primary" disabled={busy} onClick={() => void handleInstall()}>
                    Install Botkins Agent
                  </button>
                )
              )}
            </>
          )}
        </Row>
        {fallbackOn && fallback}
      </Group>

      {(hasInstallations || !!status?.repos?.length) && (
        <Group title="Repositories" footer={`The installer and anyone with write access can call @${appSlug}. Add more logins per repository.`}>
          {!status?.repos?.length ? (
            <EmptyRow>No repositories yet</EmptyRow>
          ) : (
            status!.repos.map((repo) => {
              const draft = allowDrafts[repo.fullName] ?? (repo.allowlist ?? []).join(", ");
              return (
                <div key={repo.fullName} style={{ borderBottom: "1px solid var(--line)", padding: "10px 14px", display: "grid", gap: 8 }}>
                  <SwitchRow
                    label={repo.fullName}
                    help={`Answer @${appSlug} mentions`}
                    checked={repo.answerMentions}
                    disabled={busy}
                    onChange={(answerMentions) => void handleRepoPatch(repo.fullName, { answerMentions })}
                  />
                  <Row label="Default bot" help={`Used when @${appSlug} doesn't name a bot.`}>
                    {(id, describedBy) => (
                      <select
                        id={id}
                        aria-describedby={describedBy}
                        className="set-select"
                        disabled={busy}
                        value={repo.defaultBotId ?? ""}
                        onChange={(e) => void handleRepoPatch(repo.fullName, { defaultBotId: e.target.value || null })}
                      >
                        <option value="">Primary bot</option>
                        {bots.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </Row>
                  <Row
                    label="Extra allowlist (optional)"
                    help="Comma-separated GitHub logins."
                  >
                    {(id, describedBy) => (
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <input
                          id={id}
                          aria-describedby={describedBy}
                          type="text"
                          className="set-input"
                          placeholder="alice, bob"
                          value={draft}
                          disabled={busy}
                          onChange={(e) => setAllowDrafts((prev) => ({ ...prev, [repo.fullName]: e.target.value }))}
                        />
                        <button
                          type="button"
                          className="set-button"
                          disabled={busy}
                          onClick={() => void handleRepoPatch(repo.fullName, { allowlist: draft })}
                        >
                          Save
                        </button>
                      </div>
                    )}
                  </Row>
                </div>
              );
            })
          )}
        </Group>
      )}

      {hasInstallations && (
        <Group title="Installations" footer="After you add repositories on GitHub, choose Add installation again.">
          {installations.map((inst) => (
            <Row
              key={inst.installationId}
              label={`${inst.accountLogin || `Installation #${inst.installationId}`} (${inst.accountType})${inst.suspended ? " · Suspended" : ""}`}
              help={`Installation #${inst.installationId} · ${inst.repos.length} verified ${inst.repos.length === 1 ? "repository" : "repositories"}${inst.installerLogin ? ` · verified as @${inst.installerLogin}` : ""}`}
            >
              {(id) => (
                <div id={id} className="set-buttons">
                  <button
                    type="button"
                    className="set-button"
                    disabled={busy}
                    onClick={() => void openGithub(inst.manageUrl || `https://github.com/settings/installations/${inst.installationId}`)}
                  >
                    Manage
                  </button>
                  <button
                    type="button"
                    className="set-button danger"
                    disabled={busy}
                    onClick={() => void handleUnbind(inst.installationId, inst.accountLogin || `installation #${inst.installationId}`)}
                  >
                    Disconnect
                  </button>
                </div>
              )}
            </Row>
          ))}
        </Group>
      )}

      <More>
        <Group actions={!offline && refresh("Refresh")}>
          <ValueRow label="Events" value={status?.eventsOn ? "On" : "Off"} />
          <ValueRow
            label="Last delivery"
            value={
              status?.lastDelivery
                ? `${status.lastDelivery.event} · ${status.lastDelivery.repository} (${formatTime(status.lastDelivery.receivedAt)})`
                : "None yet"
            }
          />
          {!fallbackOn && fallback}
        </Group>
      </More>
      {dialogs.node}
    </div>
  );
}
