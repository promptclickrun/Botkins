import { useCallback, useEffect, useId, useState } from "react";
import { ChevronRight, Globe, Monitor, RefreshCw, ShieldCheck } from "lucide-react";
import { Switch } from "glisse";
import { BotAvatar } from "./Avatar";
import { globalAccess, grantOf, grantSummary, openBotPage } from "./access";
import { DeviceSimulatorsSection } from "./SimulatorSettings";
import type { ComputerUseStatus, NativeBrowserStatus, State } from "./types";
import "./records.css";
import "./access.css";

export function NativeBrowserSection({ enabled }: { enabled: boolean }) {
  const id = useId();
  const [status, setStatus] = useState<NativeBrowserStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!window.botkins?.nativeBrowserStatus) return;
    setBusy(true);
    try {
      setStatus(await window.botkins.nativeBrowserStatus());
    } catch {
      // ignore on remote/older host
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled, refresh]);

  return (
    <section className="access-cua" aria-label="Built-in browser">
      <div className="switch-row">
        <label htmlFor={id}>
          <strong>Built-in browser on this computer</strong>
          <small>
            Allow interactive owner-chat bots to browse public web pages in an isolated Chromium
            instance (paired browser extensions still take precedence).
          </small>
        </label>
        <Switch
          id={id}
          aria-label="Built-in browser on this computer"
          checked={enabled}
          onCheckedChange={(on) =>
            void window.botkins.setPreferences({ nativeBrowser: on }).catch(() => {})
          }
        />
      </div>

      {enabled && status && (
        <div className="access-cua-card">
          <div className="access-cua-head">
            <span className="access-cua-title">
              <Globe size={14} />
              <strong>Isolated Chromium engine</strong>
            </span>
            <button type="button" className="ghost-btn" onClick={() => void refresh()} disabled={busy}>
              <RefreshCw size={12} /> Refresh
            </button>
          </div>
          {!status.available ? (
            <p className="access-cua-warn">
              No Chrome, Chromium, Edge, or Brave executable was found on this computer. Install one
              or set BOTKINS_CHROMIUM_PATH.
            </p>
          ) : (
            <div className="access-cua-notes">
              <p className="access-cua-note">
                {status.running
                  ? `Running (${status.tabs} open ${status.tabs === 1 ? "tab" : "tabs"}) over private CDP pipe.`
                  : "Ready (launches on demand over a private CDP pipe with a fresh temporary profile)."}
              </p>
              <p className="access-cua-note">
                Public http(s) pages only. Private networks, downloads, and vault password fills stay blocked.
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function ComputerUseSection({ enabled }: { enabled: boolean }) {
  const id = useId();
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!window.botkins?.computerUseStatus) return;
    setBusy(true);
    try {
      setStatus(await window.botkins.computerUseStatus());
    } catch {
      // ignore on remote/older host
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled, refresh]);

  const request = async (kind: "accessibility" | "screenRecording") => {
    if (!window.botkins?.requestComputerUsePermission) return;
    setBusy(true);
    try {
      setStatus(await window.botkins.requestComputerUsePermission(kind));
    } catch {
      // ignore
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="access-cua" aria-label="Computer use">
      <div className="switch-row">
        <label htmlFor={id}>
          <strong>Computer use on this computer</strong>
          <small>Allow owner-chat bots to inspect and interact with native apps.</small>
        </label>
        <Switch
          id={id}
          aria-label="Computer use on this computer"
          checked={enabled}
          onCheckedChange={(on) => void window.botkins.setPreferences({ computerUse: on }).catch(() => {})}
        />
      </div>

      {enabled && status && (
        <div className="access-cua-card">
          <div className="access-cua-head">
            <span className="access-cua-title">
              <Monitor size={14} />
              <strong>System permissions &amp; driver</strong>
            </span>
            <button type="button" className="ghost-btn" onClick={() => void refresh()} disabled={busy}>
              <RefreshCw size={12} /> Refresh
            </button>
          </div>

          {!status.bundled && (
            <p className="access-cua-warn">
              Bundled CUA driver (v{status.version}) is not present in this build.
            </p>
          )}

          {status.platform === "darwin" && (
            <div className="access-cua-perms">
              <div className="access-cua-perm-row">
                <span>
                  <strong>Accessibility</strong>
                  <small>Read app controls and send background input.</small>
                </span>
                {status.permissions.accessibility ? (
                  <span className="primary-badge"><ShieldCheck size={12} /> Granted</span>
                ) : (
                  <button type="button" onClick={() => void request("accessibility")} disabled={busy}>
                    Grant Accessibility
                  </button>
                )}
              </div>
              <div className="access-cua-perm-row">
                <span>
                  <strong>Screen Recording</strong>
                  <small>Window snapshots and live screen preview.</small>
                </span>
                {status.permissions.screenRecording ? (
                  <span className="primary-badge"><ShieldCheck size={12} /> Granted</span>
                ) : (
                  <button type="button" onClick={() => void request("screenRecording")} disabled={busy}>
                    Grant Screen Recording
                  </button>
                )}
              </div>
            </div>
          )}

          {status.notes?.length > 0 && (
            <div className="access-cua-notes">
              {status.notes.map((line, idx) => (
                <p key={idx} className="access-cua-note">{line}</p>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Settings › Access: whether every bot can use every project, and if not, who can use what. */
export default function AccessSettings({ state }: { state: State }) {
  const allId = useId();
  const everyone = globalAccess(state);
  const projects = state.projects?.length ?? 0;
  return (
    <div className="access-settings">
      <ComputerUseSection enabled={state.settings.computerUse === true} />
      <NativeBrowserSection enabled={state.settings.nativeBrowser === true} />
      <DeviceSimulatorsSection
        enabled={state.settings.deviceSimulators === true}
        agentControl={state.settings.deviceSimulatorAgentControl === true}
      />
      <div className="switch-row">
        <label htmlFor={allId}>
          <strong>All bots can use every project</strong>
          <small>
            {everyone
              ? "Any bot can access any project."
              : "Managed per bot on each bot's page."}
          </small>
        </label>
        <Switch
          id={allId}
          aria-label="All bots can use every project"
          checked={everyone}
          onCheckedChange={(on) => void window.botkins.setPreferences({ access: { allBots: on } }).catch(() => {})}
        />
      </div>
      {!everyone && (
        <section className="access-overview" aria-label="Access by bot">
          <div className="access-overview-head">
            <strong>Access by bot</strong>
            <small>
              {projects} {projects === 1 ? "project" : "projects"}
            </small>
          </div>
          <ul className="edit-list">
            {state.bots.map((b) => {
              const g = grantOf(b);
              const none = !g.all && !g.projects.length;
              return (
                <li key={b.id}>
                  <button className="access-bot" onClick={() => openBotPage(b.id)} aria-label={b.name + ": " + grantSummary(state, b) + ". Open bot page"}>
                    <BotAvatar bot={b} size={30} />
                    <span className="grow">
                      <strong>{b.name}</strong>
                      <small className={none ? "no-access" : ""}>{grantSummary(state, b)}</small>
                    </span>
                    {g.all && (
                      <span className="primary-badge">
                        <ShieldCheck size={12} /> All
                      </span>
                    )}
                    <ChevronRight size={15} />
                  </button>
                </li>
              );
            })}
          </ul>
          <small className="access-foot">Choose a bot to change what it can use.</small>
        </section>
      )}
    </div>
  );
}
