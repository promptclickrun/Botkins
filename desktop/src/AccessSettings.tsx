import { useCallback, useEffect, useId, useState } from "react";
import { ChevronRight, Globe, Monitor, RefreshCw, ShieldCheck } from "lucide-react";
import { Switch } from "glisse";
import { BotAvatar } from "./Avatar";
import { globalAccess, grantOf, grantSummary, openBotPage } from "./access";
import { DeviceSimulatorsSection } from "./SimulatorSettings";
import type { ComputerUseStatus, NativeBrowserStatus, State } from "./types";
import "./records.css";
import "./access.css";

const NATIVE_DISPLAY_OPTIONS: { value: "auto" | "visible" | "headless"; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "visible", label: "Visible" },
  { value: "headless", label: "Hidden" },
];

export function NativeBrowserSection({
  enabled,
  displayMode = "auto",
  persist = true,
}: {
  enabled: boolean;
  displayMode?: "auto" | "visible" | "headless";
  persist?: boolean;
}) {
  const id = useId();
  const persistId = useId();
  const [status, setStatus] = useState<NativeBrowserStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearNote, setClearNote] = useState<string | null>(null);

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
  }, [enabled, displayMode, persist, refresh]);

  const setDisplay = async (next: "auto" | "visible" | "headless") => {
    if (next === displayMode) return;
    setClearNote(null);
    await window.botkins.setPreferences({ nativeBrowserDisplay: next }).catch(() => {});
    void refresh();
  };

  const clearData = async () => {
    if (!window.botkins?.clearNativeBrowserProfile || clearing) return;
    if (typeof window.confirm === "function" && !window.confirm("Clear built-in browser cookies, logins, and site data?")) {
      return;
    }
    setClearing(true);
    setClearNote(null);
    try {
      await window.botkins.clearNativeBrowserProfile();
      setClearNote("Built-in browser data cleared.");
      await refresh();
    } catch {
      setClearNote("Could not clear built-in browser data.");
    } finally {
      setClearing(false);
    }
  };

  const activeVisible = status ? status.visible : displayMode === "visible";
  const activePersistent = status ? status.persistent : persist;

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
            <>
              <div className="access-cua-notes">
                <p className="access-cua-note">
                  {status.running
                    ? `Running with ${status.tabs} ${status.tabs === 1 ? "tab" : "tabs"} open, ${activeVisible ? "shown on Screen" : "hidden"}, ${activePersistent ? "keeping sign-ins" : "forgetting sign-ins when it closes"}.`
                    : `Ready. It opens when a bot needs it, ${activeVisible ? "shown on Screen" : "hidden"}, ${activePersistent ? "keeping sign-ins" : "forgetting sign-ins when it closes"}.`}
                </p>
                <p className="access-cua-note">
                  Public http(s) pages only. Private networks, downloads, and Chromium password-save prompts stay blocked.
                </p>
              </div>

              <div className="access-cua-perms">
                <div className="access-cua-perm-row">
                  <span>
                    <strong>Display mode</strong>
                    <small>Auto shows the browser on Screen when this computer has one to show it on, and keeps it hidden otherwise.</small>
                  </span>
                  <div className="segmented set-choices" role="group" aria-label="Built-in browser display mode">
                    {NATIVE_DISPLAY_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={displayMode === opt.value}
                        onClick={() => void setDisplay(opt.value)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="access-cua-perm-row">
                  <label htmlFor={persistId} className="access-cua-label">
                    <strong>Keep cookies and logins</strong>
                    <small>Kept inside Botkins. Your own browser is never touched.</small>
                  </label>
                  <Switch
                    id={persistId}
                    aria-label="Keep cookies and logins"
                    checked={persist}
                    onCheckedChange={(on) => {
                      setClearNote(null);
                      void window.botkins.setPreferences({ nativeBrowserPersist: on }).catch(() => {});
                    }}
                  />
                </div>

                <div className="access-cua-perm-row">
                  <span>
                    <strong>Built-in browser data</strong>
                    <small>{clearNote ?? "Sign out of sites and clear cookies stored by Botkins."}</small>
                  </span>
                  <button
                    type="button"
                    className="ghost-btn"
                    onClick={() => void clearData()}
                    disabled={clearing}
                  >
                    {clearing ? "Clearing…" : "Clear built-in browser data"}
                  </button>
                </div>
              </div>
            </>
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
              The bundled CUA driver is not present in this build.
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
      <NativeBrowserSection
        enabled={state.settings.nativeBrowser === true}
        displayMode={state.settings.nativeBrowserDisplay ?? "auto"}
        persist={state.settings.nativeBrowserPersist !== false}
      />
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
