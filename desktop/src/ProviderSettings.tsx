import { useEffect, useRef, useState, type HTMLAttributes, type SyntheticEvent } from "react";
import { ArrowDownCircle, ArrowLeft, LoaderCircle, RefreshCw, Search } from "lucide-react";
import type { AuthStatus, ProviderService, ProviderStatus } from "./types";
import { ProviderToken } from "./ProviderSetup";
import { ProviderTool } from "./ProviderCommand";
import { ProviderKeyed } from "./ProviderKeyed";
import ProviderIcon from "./ProviderIcon";
import ProviderLimits, { ago, useNow } from "./ProviderLimits";
import { DetailBack, DetailRow, useDetail } from "./IntelligenceDetail";
import { availableModels, cliStatus, hasProviderUpdate, modelCountLabel, pendingUpdates, providerCopyLabel, runtimeChannel, runtimeSourceLabel, type RuntimeChannel } from "./shared/providerSummary";
import { LoadingGrid } from "./LoadingGrid";
import { useAsk } from "./Pages";
import { Group, More, SwitchRow, ValueRow } from "./SettingsRows";
import { COPILOT_PLANS, GitHubMark, useProviderSignIn } from "./Welcome";
import { describe, inSetupOrder, plainError, refreshModels, reloadProviders, signInLabel, toolName, updateProviderCli, useModelCatalog, useProviders } from "./providers";
import "./settings.css";
import "./models.css";

const api = window.botkins;
type Ask = ReturnType<typeof useAsk>["ask"];

/** React bubbles a nested dialog's cancel (Escape) through the component tree; this stops it at a wrapper. */
const stopCancel = { onCancel: (e: SyntheticEvent) => e.stopPropagation() } as HTMLAttributes<HTMLDivElement>;

/** How a Copilot sign-in that Botkins didn't make reached the runtime. */
const VIA: Record<string, string> = {
  "gh-cli": "the GitHub CLI",
  env: "an environment token",
  token: "a token",
  "api-key": "an API key",
  hmac: "a GitHub App",
};

/** What signing out also does on this computer, per provider. */
const SIGN_OUT_NOTE: Record<string, string> = {
  copilot: "Copilot CLI may also sign out if it shares this account.",
  codex: "The Codex CLI on this computer is signed out too.",
  claude: "Claude Code on this computer is signed out too.",
};

function pill(p: ProviderStatus): { text: string; tone?: "ok" | "warn" } {
  if (p.starting) return { text: "Starting…" };
  if (p.error) return { text: "Problem", tone: "warn" };
  if (!p.installed) return { text: "Not installed" };
  if (p.connected) return { text: "Connected", tone: "ok" };
  if (p.signIn === "key") return { text: "Not set up" };
  return { text: p.signIn === "browser" ? "Signed out" : "Not connected" };
}

/** Account details and provider actions are mounted only for the open provider. */
export default function ProviderSettings({
  setup,
  windows,
  canRedeemResetCredits = false,
  hostId,
  canRefreshModels = true,
  canUpdateCli = true,
  canViewLimits = true,
  canConfigure = true,
  cliSetup = false,
  computer = "This computer",
  computerId = "local",
  olderHost,
}: {
  setup: boolean;
  windows: boolean;
  canRedeemResetCredits?: boolean;
  hostId?: string;
  canRefreshModels?: boolean;
  canUpdateCli?: boolean;
  canViewLimits?: boolean;
  canConfigure?: boolean;
  /** The computer finds and selects each provider's command ("provider-cli-setup-v1"). */
  cliSetup?: boolean;
  /** The Settings computer's name, for confirmations. */
  computer?: string;
  computerId?: string;
  /** A remote Settings computer without "provider-cli-setup-v1": its name and id for Update. */
  olderHost?: { name: string; id: string };
}) {
  const { providers, error, reload } = useProviders(hostId);
  const catalog = useModelCatalog(hostId);
  const detail = useDetail();
  const now = useNow();
  const signin = useProviderSignIn();
  const dialogs = useAsk();
  // "<provider id>:<what>" while an action runs; every provider's buttons wait for it.
  const [busy, setBusy] = useState("");
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [refreshNotes, setRefreshNotes] = useState<Record<string, string>>({});
  const [refreshAllNote, setRefreshAllNote] = useState("");
  const [refreshAllError, setRefreshAllError] = useState(false);
  // After Add or Remove, focus follows the provider to where it now is.
  const [focus, setFocus] = useState<{ id: string; to: "card" | "add" }>();
  const root = detail.pane.ref;
  const [copilotAuth, setCopilotAuth] = useState<AuthStatus>();
  // Tools that were missing or didn't run. Each keeps its place in sight, so the result of an install stays too.
  const [tended, setTended] = useState<Record<string, boolean>>({});
  // ChatGPT, Claude and GitHub Copilot come first, in that order, as on the welcome; then the rest.
  const on = inSetupOrder(providers?.filter((p) => p.enabled) ?? []);
  const off = inSetupOrder(providers?.filter((p) => !p.enabled) ?? []);
  const selected = on.find((p) => p.id === detail.page);
  const lastCheck = canUpdateCli ? Math.max(0, ...on.map((p) => p.cliUpdate?.checkedAt ?? 0)) : 0;
  const counts = (p: ProviderStatus) =>
    !p.connected || p.starting ? "" : catalog.error ? "Models unavailable" : catalog.loading ? "Loading models…" : modelCountLabel(availableModels(catalog.models, p.id));
  const connectedCount = on.filter((p) => p.connected && !p.starting).length;
  const copilot = on.find((p) => p.id === "copilot");
  // Opening the page asks again (the main process keeps answers for half a minute).
  useEffect(() => {
    void reload();
  }, []);
  // A Copilot sign-in from the GitHub CLI or a token can't be signed out here; say where it came from.
  useEffect(() => {
    if (selected?.id === "copilot" && copilot?.connected)
      api
        .auth("copilot")
        .then(setCopilotAuth)
        .catch(() => setCopilotAuth(undefined));
  }, [copilot?.connected, copilot?.signOut, selected?.id]);
  const failing = selected && (!selected.installed || selected.error) ? selected.id : "";
  useEffect(() => {
    if (failing) setTended((ids) => ({ ...ids, [failing]: true }));
  }, [failing]);
  useEffect(() => {
    if (!focus || !providers) return;
    const el =
      focus.to === "add"
        ? root.current?.querySelector<HTMLElement>(`[data-add="${focus.id}"]`)
        : (root.current?.querySelector<HTMLElement>(`[data-provider-card="${focus.id}"] [data-signin]`) ??
          root.current?.querySelector<HTMLElement>(`[data-provider-card="${focus.id}"] h3`));
    if (!el) return;
    el.focus();
    el.scrollIntoView({ block: "nearest" });
    setFocus(undefined);
  }, [focus, providers, root]);

  const note = (id: string, text = "") => setProblems((p) => ({ ...p, [id]: text }));
  async function enable(p: ProviderStatus, enabled: boolean) {
    if (!enabled) {
      const ok = await dialogs.ask({
        title: "Remove " + p.name + " from Botkins?",
        body:
          "Its models leave the model pickers until you add it back under Add a provider." +
          (p.connected && p.signIn === "browser" ? " You stay signed in to " + p.name + "." : ""),
        confirm: "Remove",
      });
      if (!ok) return;
    }
    setBusy(p.id + (enabled ? ":add" : ":remove"));
    note(p.id);
    try {
      await api.setProviderEnabled(p.id, enabled);
      await reloadProviders(enabled, hostId);
      detail.open(enabled ? p.id : "");
      setFocus({ id: p.id, to: enabled ? "card" : "add" });
    } catch (e) {
      const last = "Keep at least one model provider on.";
      note(p.id, plainError(e) === last ? last : "Couldn't change this provider. Check the connection and try again.");
    } finally {
      setBusy("");
    }
  }
  async function signOut(p: ProviderStatus) {
    const ok = await dialogs.ask({
      title: "Sign out of " + p.name + "?",
      body:
        "Bots that use " +
        p.name +
        " models can't reply until you sign in again. " +
        (SIGN_OUT_NOTE[p.id] ? SIGN_OUT_NOTE[p.id] + " " : "") +
        "Your chats and bots stay here.",
      confirm: "Sign out",
      danger: true,
    });
    if (!ok) return;
    setBusy(p.id + ":signout");
    note(p.id);
    try {
      await api.signOut(p.id);
    } catch {
      note(p.id, "Couldn't sign out. Check the connection and try again.");
    }
    await reloadProviders(true, hostId);
    setBusy("");
  }

  /** Asks for the connections, versions and models again: one provider's models, or every provider's. */
  async function refresh(provider?: ProviderStatus) {
    setBusy(provider ? provider.id + ":refresh-models" : "models:all");
    setRefreshAllNote("");
    setRefreshAllError(false);
    await reload(true);
    if (canRefreshModels && (provider ? provider.connected : connectedCount > 0)) await handleRefreshModels(provider);
    else setBusy("");
  }
  async function handleRefreshModels(provider?: ProviderStatus) {
    if (provider) {
      setBusy(provider.id + ":refresh-models");
      note(provider.id);
      setRefreshNotes((prev) => ({ ...prev, [provider.id]: "" }));
      try {
        const list = await refreshModels({ provider: provider.id, ...(hostId ? { hostId } : {}) });
        const count = availableModels(list, provider.id);
        setRefreshNotes((prev) => ({ ...prev, [provider.id]: "Refreshed · " + modelCountLabel(count) }));
      } catch {
        note(provider.id, "Couldn't refresh models. Check the connection and try again.");
      } finally {
        setBusy("");
      }
      return;
    }
    setBusy("models:all");
    setRefreshAllNote("");
    setRefreshAllError(false);
    try {
      const list = await refreshModels(hostId ? { hostId } : undefined);
      const count = availableModels(list);
      setRefreshAllNote("Refreshed · " + modelCountLabel(count));
    } catch {
      setRefreshAllNote("Couldn't refresh models. Check the connection and try again.");
      setRefreshAllError(true);
    } finally {
      setBusy("");
    }
  }
  /** Installs what's available when idle. `channel` (only to a host that reports the runtime) also switches the runtime's release channel. */
  async function handleUpdateCli(p: ProviderStatus, channel?: RuntimeChannel) {
    if (!canUpdateCli) return;
    setBusy(p.id + (channel ? ":channel" : ":cli-update"));
    note(p.id);
    setRefreshNotes((prev) => ({ ...prev, [p.id + ":update"]: "" }));
    try {
      const result = await updateProviderCli(p.id, channel && p.cliUpdate?.runtime ? { channel } : undefined);
      if (result.state === "error") note(p.id, result.message || "Couldn't install the update. Check again.");
      else if (result.state === "idle" && result.runtime?.installedVersion)
        setRefreshNotes((prev) => ({ ...prev, [p.id + ":update"]: "Runtime " + result.runtime!.installedVersion + " is running" }));
    } catch {
      note(p.id, "Couldn't start the update. Check again.");
    } finally {
      setBusy("");
    }
  }
  async function setRuntimeChannel(p: ProviderStatus, prerelease: boolean) {
    if (prerelease) {
      const ok = await dialogs.ask({
        title: "Use prerelease Copilot runtimes?",
        body: "Botkins installs preview runtimes when " + p.name + " is idle. They can reach new models sooner and can be less stable. Turn this off to go back to stable releases.",
        confirm: "Use prereleases",
      });
      if (!ok) return;
    }
    await handleUpdateCli(p, prerelease ? "prerelease" : "stable");
  }

  return (
    // Escape in a question closes only that question, not Settings.
    <div className="set-stack intelligence provider-settings" {...detail.pane} {...stopCancel}>
      {!!detail.page && <DetailBack to="Model providers" back={detail.back} />}
      {error && providers && (
        <p role="alert" className="set-foot">
          Couldn't refresh providers. Showing the last known status.{" "}
          <button className="set-link" onClick={() => void reload()}>
            Retry
          </button>
        </p>
      )}
      {!detail.page && providers && (
        <>
          {on.length ? (
            <Group title="Your providers" aside={refreshAll()}>
              {on.map((p) => (
                <DetailRow
                  key={p.id}
                  id={p.id}
                  title={p.name}
                  open={detail.open}
                  leading={<ProviderIcon provider={p.id} name={p.name} size={22} />}
                  detail={[
                    p.error ? "Unavailable" : pill(p).text,
                    p.connected && p.plan,
                    counts(p),
                    canUpdateCli && (hasProviderUpdate(p.cliUpdate) || p.cliUpdate?.error) && cliStatus(p.cliUpdate, p.id),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                />
              ))}
            </Group>
          ) : (
            <p className="set-foot">No providers are on.</p>
          )}
        </>
      )}
      {!detail.page && providers && on.length > 0 && (
        <>
          {refreshAllNote && (
            <p className={"set-foot" + (refreshAllError ? " error-text" : "")} role={refreshAllError ? "alert" : "status"}>
              {refreshAllNote}
            </p>
          )}
          {(!canRefreshModels || !canUpdateCli) && (
            <small className="set-foot">
              Update Botkins on your computer to {[!canRefreshModels && "refresh models", !canUpdateCli && "check for provider updates"].filter(Boolean).join(" and ")}.
            </small>
          )}
        </>
      )}
      {!providers ? (
        error ? (
          <p className="set-status error-text" role="alert">
            Botkins couldn't reach your model providers.{" "}
            <button type="button" className="set-link" onClick={() => void reload(true)}>
              Try again
            </button>
          </p>
        ) : (
          <LoadingGrid label="Checking your model providers" />
        )
      ) : detail.page && !selected ? (
        <p className="set-foot" role="status">
          This provider is no longer on.
        </p>
      ) : (
        selected && providerDetail(selected)
      )}
      {selected?.connected && (
        <ProviderLimits
          key={selected.id}
          provider={selected.id}
          supported={canViewLimits}
          canRedeemResetCredits={canRedeemResetCredits && !error && !busy}
          hostId={hostId}
        />
      )}
      {selected && providerMore(selected)}
      {!detail.page && off.length > 0 && offers()}
      {dialogs.node}
    </div>
  );

  function refreshAll() {
    const title = lastCheck ? "Checked " + ago(lastCheck, now) : "Refresh providers";
    return (
      <button type="button" className="icon-btn" data-refresh-models="all" aria-label="Refresh providers" title={title} disabled={!!busy} onClick={() => void refresh()}>
        <RefreshCw size={16} className={busy === "models:all" ? "spin" : undefined} aria-hidden="true" />
      </button>
    );
  }

  /** The command on the computer and its copies, for a provider that has one. */
  function providerTool(p: ProviderStatus) {
    return !p.keyed && p.id !== "copilot" && (
      <ProviderTool
        key={p.id}
        hostId={computerId}
        provider={p}
        supported={cliSetup}
        available={setup}
        windows={windows}
        computer={computer}
        olderHost={olderHost}
        onChanged={() => reloadProviders(true, hostId)}
      />
    );
  }

  /** What few people need once a provider works: its versions, its command, a refresh, and taking it off the list. */
  function providerMore(p: ProviderStatus) {
    const cli = p.cliUpdate;
    const versionText = cli?.installedVersion ?? p.version;
    const versionLabel = p.id === "copilot" ? "GitHub Copilot SDK" : toolName(p).replace(/^the /, "").replace(/^./, (c) => c.toUpperCase());
    const copyLabel = providerCopyLabel(p.id, cli);
    // A host with runtime updates reports the Copilot runtime beside the SDK; an older one never does.
    const runtime = p.id === "copilot" ? cli?.runtime : undefined;
    const checked = [cli && !needsUpdate(p) && cliStatus(cli, p.id), !!cli?.checkedAt && "Checked " + ago(cli.checkedAt, now)].filter(Boolean).join(" · ");
    return (
      <More>
        <Group>
          {(versionText || runtime) && (
            <div className="set-row">
              <div className="set-label">
                <span className="set-name">
                  {versionLabel} {versionText}
                </span>
                {copyLabel && (
                  <small className="provider-cli-path" title={cli?.realPath || copyLabel}>
                    {copyLabel}
                  </small>
                )}
                {runtime && (
                  <small data-runtime-version>
                    Copilot runtime {runtime.installedVersion ?? "unknown"}
                    {runtimeSourceLabel(runtime.source) && " · " + runtimeSourceLabel(runtime.source)}
                    {runtime.channel === "prerelease" ? " · Prerelease channel" : " · Stable channel"}
                  </small>
                )}
                {checked && !p.starting && <small>{checked}</small>}
              </div>
            </div>
          )}
          {runtime && canUpdateCli && !p.starting && (
            <SwitchRow
              label="Prerelease runtimes"
              help="Get new Copilot runtimes before they're stable."
              checked={runtimeChannel(cli) === "prerelease"}
              disabled={!!busy || cliUpdating(p)}
              onChange={(on) => void setRuntimeChannel(p, on)}
            />
          )}
          {!failing && !tended[p.id] && providerTool(p)}
          <div className="set-actions">
            <button
              type="button"
              className="set-button quiet provider-remove"
              aria-label={"Remove " + p.name + " from Botkins"}
              disabled={!!busy}
              onClick={() => void enable(p, false)}
            >
              {busy === p.id + ":remove" ? "Removing…" : "Remove from Botkins"}
            </button>
            {p.connected && !p.starting && !p.error && (
              <>
                {refreshNotes[p.id] && (
                  <span className="provider-refresh-note" role="status">
                    {refreshNotes[p.id]}
                  </span>
                )}
                <button
                  type="button"
                  className="set-button provider-refresh-btn"
                  data-refresh-models={p.id}
                  aria-label={"Refresh " + p.name}
                  title="Checks the connection, version and models"
                  disabled={!!busy}
                  onClick={() => void refresh(p)}
                >
                  <RefreshCw size={13} className={busy === p.id + ":refresh-models" ? "spin" : undefined} aria-hidden="true" />
                  {busy === p.id + ":refresh-models" ? "Refreshing…" : "Refresh"}
                </button>
              </>
            )}
          </div>
        </Group>
      </More>
    );
  }

  function cliUpdating(p: ProviderStatus) {
    return ["waiting-for-idle", "updating", "restarting"].includes(p.cliUpdate?.state ?? "");
  }
  /** Whether the provider's own tool has something to say: an update, one running, or one that failed. */
  function needsUpdate(p: ProviderStatus) {
    const cli = p.cliUpdate;
    return !!cli && (cli.updateAvailable || !!cli.runtime?.updateAvailable || cliUpdating(p) || !!cli.error || cli.state === "error" || !!cli.runtime?.fallbackReason);
  }

  function providerDetail(p: ProviderStatus) {
    const state = pill(p);
    const waiting = signin.waiting === p.id;
    const cli = p.cliUpdate;
    const cliBusy = cliUpdating(p);
    const problem = problems[p.id] || (signin.problem?.provider === p.id ? "Couldn't sign in. Check your account and try again." : "");
    const runtime = p.id === "copilot" ? cli?.runtime : undefined;
    const pending = runtime ? pendingUpdates(cli) : "";
    const canInstall = !!cli && hasProviderUpdate(cli) && (cli.canUpdate || !!runtime?.updateAvailable);
    const managed =
      p.id === "copilot" && p.connected && !p.signOut && copilotAuth?.type && copilotAuth.type !== "user"
        ? "Signed in through " + (VIA[copilotAuth.type] ?? copilotAuth.type) + ". Sign out there."
        : "";
    // A Botkins or Copilot CLI sign-in can be signed out here, as before, even if the status doesn't say so.
    const signsOut = p.signIn !== "key" && !p.starting && !p.error && (p.signOut || (p.id === "copilot" && copilotAuth?.connected && copilotAuth.type === "user"));
    // At most one next step, and none once the provider works.
    const step = waiting ? (
      <>
        <span className="set-wait" role="status">
          Finish signing in in your browser…
        </span>
        <button type="button" className="set-button" onClick={() => signin.cancel(p)}>
          Cancel
        </button>
      </>
    ) : !p.installed && !p.starting ? cliSetup ? null : (
      <>
        <button type="button" className="set-button" onClick={() => void reload(true)}>
          Check again
        </button>
        {p.install && (
          <button type="button" className="set-button primary" onClick={() => void api.openLink(p.install!.url).catch(() => {})}>
            Get {toolName(p)}
          </button>
        )}
      </>
    ) : p.error && !p.starting ? (
      <button type="button" className="set-button" onClick={() => void reload(true)}>
        Try again
      </button>
    ) : p.starting || p.connected ? null : p.signIn === "browser" ? (
      <button
        type="button"
        data-signin
        className="set-button primary provider-signin"
        disabled={!!signin.waiting || !!busy}
        onClick={() => void signin.signIn(p)}
      >
        {p.id === "copilot" ? <GitHubMark size={14} /> : <ProviderIcon provider={p.id} name={p.name} size={14} />}
        {signInLabel(p)}
      </button>
    ) : null;
    return (
      <section className="set-group provider-card" data-provider-card={p.id} aria-labelledby={"provider-" + p.id}>
        <div className="set-card">
          <div className="set-row provider-head">
            <span className={"provider-badge" + (p.connected ? " on" : "")} aria-hidden="true">
              <ProviderIcon provider={p.id} name={p.name} size={20} />
            </span>
            <div className="set-label">
              <h3 className="set-name" id={"provider-" + p.id} tabIndex={-1}>
                {p.name}
              </h3>
              <small>{p.connected ? counts(p) : p.description}</small>
              {p.keyed?.needs && <small className="provider-needs">{p.keyed.needs}</small>}
            </div>
            <div className="set-control">
              <span className={"set-pill" + (state.tone ? " " + state.tone : "")}>{state.text}</span>
            </div>
          </div>
          {p.starting && (
            <div className="set-row">
              <small className="provider-quiet">
                <LoaderCircle size={13} className="spin" aria-hidden="true" /> Botkins is starting {p.name}. This can take a minute; this page updates by itself.
              </small>
            </div>
          )}
          {p.error && !p.starting && (
            <div className="set-row">
              <small>Botkins couldn't reach {p.name}. Check the connection and try again.</small>
            </div>
          )}
          {(failing || tended[p.id]) && providerTool(p)}
          {setup && p.installed && !p.connected && p.signInWays?.token && p.signIn !== "key" && !p.starting && !waiting && <ProviderToken provider={p} />}
          {cli && !p.starting && needsUpdate(p) && (
            <div className="set-row provider-cli-update" data-cli-update={p.id}>
              <div className="set-label">
                <span className="set-name">
                  {cliBusy && <LoaderCircle size={13} className="spin" aria-hidden="true" />} {cliStatus(cli, p.id)}
                  {!runtime && cli.updateAvailable && cli.latestVersion && !cliBusy && ` · ${cli.latestVersion}`}
                </span>
                {pending && !cliBusy && <small data-pending-updates>{pending}</small>}
                {runtime?.fallbackReason && !cliBusy && <small role="status">{runtime.fallbackReason}</small>}
                {runtime?.updateAvailable && !cliBusy && <small>Newer Copilot models can need a newer runtime. Install it to use them here.</small>}
                {cliBusy && cli.message && <small role="status">{cli.message}</small>}
                {cli.updateAvailable && !canInstall && <small>{cli.binarySource === "bundled" ? "Updates with Botkins" : "Use the tool's installer to update it."}</small>}
              </div>
              {canUpdateCli && canInstall && !cliBusy && (
                <div className="set-control">
                  <button
                    type="button"
                    className="set-button primary provider-refresh-btn"
                    data-update-cli={p.id}
                    disabled={!!busy}
                    onClick={() => void handleUpdateCli(p)}
                  >
                    {busy === p.id + ":cli-update" ? (
                      <>
                        <LoaderCircle size={13} className="spin" aria-hidden="true" />
                        Starting…
                      </>
                    ) : (
                      <>
                        <ArrowDownCircle size={13} aria-hidden="true" />
                        Install when idle
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          )}
          {refreshNotes[p.id + ":update"] && (
            <p className="set-row" role="status">
              {refreshNotes[p.id + ":update"]}
            </p>
          )}
          {p.connected && (p.account || p.plan || managed || signsOut) && (
            <ValueRow
              label="Account"
              help={[p.account || "Signed in", managed].filter(Boolean).join(" · ")}
              value={
                <>
                  {p.plan}
                  {signsOut && (
                    <button type="button" className="set-button danger" aria-label={"Sign out of " + p.name + "…"} disabled={!!busy} onClick={() => void signOut(p)}>
                      {busy === p.id + ":signout" ? "Signing out…" : "Sign out…"}
                    </button>
                  )}
                </>
              }
            />
          )}
          {p.signIn === "key" &&
            !p.starting &&
            (canConfigure && p.keyed ? (
              <ProviderKeyed provider={p} keyed={p.keyed} ask={dialogs.ask} busy={busy} setBusy={setBusy} />
            ) : (
              <p className="set-foot">Update Botkins on your computer to set up this provider.</p>
            ))}
          {p.signIn === "services" && p.installed && !p.starting && !p.error && <Services provider={p} ask={dialogs.ask} />}
          {step && <div className="set-actions">{step}</div>}
        </div>
        {problem && (
          <p className="set-status error-text provider-problem" role="alert">
            {problem}{" "}
            {p.id === "copilot" && signin.problem?.provider === "copilot" && signin.problem.plans && (
              <button type="button" className="set-link" onClick={() => void api.openLink(COPILOT_PLANS).catch(() => {})}>
                See Copilot plans
              </button>
            )}
          </p>
        )}
      </section>
    );
  }

  function offers() {
    return (
      <Group title="Add a provider">
        {off.map((p) => (
          <div key={p.id} className="set-row provider-offer">
            <span className="provider-badge" aria-hidden="true">
              <ProviderIcon provider={p.id} name={p.name} size={18} />
            </span>
            <div className="set-label">
              <span className="set-name">{p.name}</span>
              <small>{describe(p)}</small>
            </div>
            <div className="set-control">
              <button type="button" className="set-button" data-add={p.id} aria-label={"Add " + p.name} disabled={!!busy} onClick={() => void enable(p, true)}>
                {busy === p.id + ":add" ? "Adding…" : "Add"}
              </button>
            </div>
            {problems[p.id] && (
              <small className="error-text provider-offer-problem" role="alert">
                {problems[p.id]}
              </small>
            )}
          </div>
        ))}
      </Group>
    );
  }
}

/** OpenCode's model services: the connected ones, and Connect a service… */
export function Services({ provider, ask }: { provider: ProviderStatus; ask: Ask }) {
  const [list, setList] = useState<ProviderService[]>();
  const [error, setError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [message, setMessage] = useState("");
  const [removing, setRemoving] = useState("");
  const opener = useRef<HTMLButtonElement>(null);
  const load = () =>
    api
      .providerServices(provider.id)
      .then((l) => {
        setList(l);
        setError("");
      })
      .catch(() => setError("Couldn't load model services."));
  useEffect(() => {
    void load();
  }, [provider.id]);
  const connected = list?.filter((s) => s.connected) ?? [];
  async function remove(s: ProviderService) {
    const ok = await ask({
      title: "Remove " + s.name + "?",
      body: provider.name + " forgets the key or sign-in it keeps for " + s.name + ", and its models leave the pickers.",
      confirm: "Remove",
      danger: true,
    });
    if (!ok) return;
    setRemoving(s.id);
    setMessage("");
    try {
      await api.disconnectProviderService(provider.id, s.id);
      setMessage(s.name + " removed.");
    } catch {
      setError("Couldn't remove the service. Try again.");
      setRemoving("");
      return;
    }
    await Promise.all([load(), reloadProviders()]);
    setRemoving("");
  }
  return (
    <div className="set-row stacked provider-services">
      <div className="set-label">
        <span className="set-name">Model services</span>
        <small>{provider.name}'s free models need nothing more. Connect a service to use its models with your own key or account.</small>
      </div>
      {!list && !error ? (
        <small className="provider-quiet">
          <LoaderCircle size={13} className="spin" aria-hidden="true" /> Looking up services…
        </small>
      ) : (
        list &&
        (connected.length ? (
          <ul className="service-list" aria-label="Connected services">
            {connected.map((s) => (
              <li key={s.id}>
                <span className="set-name">{s.name}</span>
                {s.via === "environment" ? (
                  <small>From this computer's environment</small>
                ) : (
                  <button type="button" className="set-button quiet" aria-label={"Remove " + s.name} disabled={!!removing} onClick={() => void remove(s)}>
                    {removing === s.id ? "Removing…" : "Remove"}
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <small>No services connected yet.</small>
        ))
      )}
      {error && (
        <small className="error-text" role="alert">
          {error}{" "}
          <button type="button" className="set-link" onClick={() => void load()}>
            Try again
          </button>
        </small>
      )}
      {message && (
        <small role="status" className="provider-quiet">
          {message}
        </small>
      )}
      {connecting ? (
        <ConnectService
          provider={provider}
          close={(done) => {
            setConnecting(false);
            if (done) {
              setMessage(done + " connected.");
              void load();
              void reloadProviders();
            }
            requestAnimationFrame(() => opener.current?.focus());
          }}
        />
      ) : (
        <div>
          <button
            ref={opener}
            type="button"
            className="set-button"
            onClick={() => {
              setMessage("");
              setConnecting(true);
            }}
          >
            Connect a service…
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Connect a service: search the services the provider knows, then an API key or one of the
 * service's sign-ins. A sign-in may come back with a code for the person to paste.
 */
function ConnectService({ provider, close }: { provider: ProviderStatus; close: (connected?: string) => void }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ProviderService[]>();
  const [searching, setSearching] = useState(false);
  const [service, setService] = useState<ProviderService>();
  const [phase, setPhase] = useState<"pick" | "method" | "working" | "waiting" | "code">("pick");
  const [key, setKey] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<{ attempt: string; instructions: string }>();
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Each search has a number, so a slow answer to an older query is ignored.
  const asked = useRef(0);
  // A sign-in that is cancelled ignores its late answer.
  const attempt = useRef(0);
  useEffect(() => {
    search.current?.focus();
  }, []);
  useEffect(() => {
    if (phase !== "pick") return;
    const n = ++asked.current;
    setSearching(true);
    const t = setTimeout(
      () =>
        void api
          .providerServices(provider.id, query.trim())
          .then((l) => n === asked.current && (setResults(l), setError("")))
          .catch(() => n === asked.current && setError("Couldn't load model services."))
          .finally(() => n === asked.current && setSearching(false)),
      query ? 250 : 0,
    );
    return () => clearTimeout(t);
  }, [query, phase]);
  useEffect(() => {
    if (phase === "method") heading.current?.focus();
  }, [phase, service?.id]);

  function choose(s: ProviderService) {
    setService(s);
    setKey("");
    setError("");
    setPhase("method");
  }
  async function connect(options: { key: string } | { method: string }) {
    if (!service) return;
    const n = ++attempt.current;
    setError("");
    setPhase("method" in options ? "waiting" : "working");
    try {
      const result = await api.connectProviderService(provider.id, service.id, options);
      if (n !== attempt.current) return;
      setKey("");
      if (result.code) {
        setStep(result.code);
        setCode("");
        setPhase("code");
      } else close(service.name);
    } catch {
      if (n !== attempt.current) return;
      setKey("");
      setError("Couldn't connect the service. Check your sign-in and try again.");
      setPhase("method");
    }
  }
  async function finish() {
    if (!service || !step) return;
    setError("");
    setPhase("working");
    try {
      const result = await api.finishProviderService(provider.id, service.id, step.attempt, code.trim());
      if (result.done) close(service.name);
      else {
        setError("That code didn't work. Check it and try again.");
        setPhase("code");
      }
    } catch {
      setError("Couldn't finish signing in. Check the code and try again.");
      setPhase("code");
    }
  }
  function cancelWait() {
    attempt.current++;
    if (service) void api.cancelProviderService(provider.id, service.id).catch(() => {});
    setPhase("method");
  }
  return (
    <div
      className="service-connect"
      role="group"
      aria-label="Connect a service"
      onKeyDown={(e) => {
        // Escape leaves this panel, not Settings.
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        if (phase === "waiting") cancelWait();
        else close();
      }}
    >
      {phase === "pick" ? (
        <>
          <span className="mp-search service-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={search}
              type="search"
              aria-label="Search services"
              placeholder="Search services, such as OpenAI or Google"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </span>
          <ul className="service-results" aria-label="Services" aria-busy={searching || undefined}>
            {results?.map((s) => (
              <li key={s.id}>
                <button type="button" onClick={() => choose(s)}>
                  <span>{s.name}</span>
                  {s.connected && <small>Connected</small>}
                </button>
              </li>
            ))}
          </ul>
          {results && !results.length && !searching && <small role="status">No services match “{query.trim()}”.</small>}
          {!results && searching && <small className="provider-quiet">Looking up services…</small>}
          <div className="service-buttons">
            <button type="button" className="set-button" onClick={() => close()}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        service && (
          <>
            <div className="service-title">
              <button
                type="button"
                className="set-close"
                aria-label="Back to services"
                disabled={phase === "working" || phase === "waiting"}
                onClick={() => {
                  setError("");
                  setPhase("pick");
                }}
              >
                <ArrowLeft size={15} />
              </button>
              <h4 ref={heading} tabIndex={-1}>
                {service.name}
              </h4>
              {service.connected && <span className="set-pill ok">Connected</span>}
            </div>
            {phase === "waiting" ? (
              <div className="service-buttons">
                <span className="set-wait" role="status">
                  Finish signing in in your browser…
                </span>
                <button type="button" className="set-button" onClick={cancelWait}>
                  Cancel
                </button>
              </div>
            ) : phase === "code" && step ? (
              <form
                className="service-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (code.trim()) void finish();
                }}
              >
                <small>{step.instructions}</small>
                <label>
                  Code
                  <input value={code} autoFocus autoComplete="off" spellCheck={false} onChange={(e) => setCode(e.target.value)} />
                </label>
                <div className="service-buttons">
                  <button type="button" className="set-button" onClick={() => close()}>
                    Cancel
                  </button>
                  <button className="set-button primary" disabled={!code.trim()}>
                    Finish
                  </button>
                </div>
              </form>
            ) : (
              <>
                {!service.methods.length && <small>{service.name} can't be connected from here.</small>}
                {service.methods.some((m) => m.type === "oauth") && (
                  <div className="service-methods">
                    {service.methods
                      .filter((m) => m.type === "oauth")
                      .map((m, i) => (
                        <button
                          key={m.id ?? "oauth" + i}
                          type="button"
                          className="set-button"
                          disabled={phase === "working"}
                          onClick={() => void connect({ method: m.id ?? "" })}
                        >
                          {m.label}
                        </button>
                      ))}
                  </div>
                )}
                {service.methods.map((m, i) =>
                  m.type === "key" ? (
                    <form
                      key={"key" + i}
                      className="service-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (key.trim()) void connect({ key: key.trim() });
                      }}
                    >
                      <label htmlFor={"service-key-" + i}>{service.methods.some((m) => m.type === "oauth") ? "Or use an API key" : "API key"}</label>
                      <div className="service-key">
                        <input
                          id={"service-key-" + i}
                          type="password"
                          value={key}
                          autoComplete="off"
                          spellCheck={false}
                          disabled={phase === "working"}
                          onChange={(e) => setKey(e.target.value)}
                        />
                        <button className="set-button primary" disabled={!key.trim() || phase === "working"}>
                          {phase === "working" ? "Connecting…" : "Connect"}
                        </button>
                      </div>
                      <small>Botkins hands the key to {provider.name}, which keeps it. It isn't shown again.</small>
                    </form>
                  ) : null,
                )}
                <div className="service-buttons">
                  <button type="button" className="set-button" disabled={phase === "working"} onClick={() => close()}>
                    Cancel
                  </button>
                </div>
              </>
            )}
          </>
        )
      )}
      {error && (
        <small className="error-text" role="alert">
          {error}
        </small>
      )}
    </div>
  );
}
