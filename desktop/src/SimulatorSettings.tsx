// Settings section for live iOS Simulator & Android Emulator viewer + Node Host forwarding + opt-in bot tools.
import { useCallback, useEffect, useId, useState } from "react";
import { Download, RefreshCw, Smartphone } from "lucide-react";
import { Switch } from "glisse";
import type { SimulatorHost, SimulatorStatus } from "./types";

export function DeviceSimulatorsSection({
  enabled,
  agentControl,
}: {
  enabled: boolean;
  agentControl: boolean;
}) {
  const enableId = useId();
  const agentId = useId();
  const [status, setStatus] = useState<SimulatorStatus | null>(null);
  const [hosts, setHosts] = useState<SimulatorHost[]>([]);
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async (force = false) => {
    if (!window.botkins?.["simulators.status"]) return;
    setBusy(true);
    setError("");
    try {
      const [s, h] = await Promise.all([
        window.botkins["simulators.status"]({ force }),
        window.botkins["simulators.hosts"](),
      ]);
      setStatus(s);
      setHosts(h);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void refresh(false);
  }, [enabled, agentControl, refresh]);

  const installToolchain = async () => {
    if (!window.botkins?.["simulators.install"]) return;
    setInstalling(true);
    setError("");
    try {
      const next = await window.botkins["simulators.install"]();
      setStatus(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const remoteHosts = hosts.filter((h) => !h.local);

  return (
    <section className="access-cua" aria-label="Device simulators">
      <div className="switch-row">
        <label htmlFor={enableId}>
          <strong>Device simulators (iOS &amp; Android)</strong>
          <small>
            Run and interact with local iOS Simulators / Android Emulators or forward them from paired Node Hosts in the chat Side Pane and on your phone.
          </small>
        </label>
        <Switch
          id={enableId}
          aria-label="Device simulators"
          checked={enabled}
          onCheckedChange={(on) =>
            void window.botkins.setPreferences({ deviceSimulators: on }).catch(() => {})
          }
        />
      </div>

      {enabled && (
        <>
          <div className="switch-row">
            <label htmlFor={agentId}>
              <strong>Allow bots to control simulators</strong>
              <small>
                Opt-in bot tools (list, open, screenshot, tap/swipe/type, close) in attended owner chats only. Never offered to routines, background tasks, or team members.
              </small>
            </label>
            <Switch
              id={agentId}
              aria-label="Allow bots to control simulators"
              checked={agentControl}
              onCheckedChange={(on) =>
                void window.botkins.setPreferences({ deviceSimulatorAgentControl: on }).catch(() => {})
              }
            />
          </div>

          {status && (
            <div className="access-cua-card">
              <div className="access-cua-head">
                <span className="access-cua-title">
                  <Smartphone size={14} />
                  <strong>Simulator runtime &amp; nodes</strong>
                </span>
                <button type="button" className="ghost-btn" onClick={() => void refresh(true)} disabled={busy || installing}>
                  <RefreshCw size={12} /> Refresh
                </button>
              </div>

              <div className="access-cua-notes">
                <p className="access-cua-note">
                  <strong>This computer ({status.platform}):</strong>{" "}
                  {[
                    status.capabilities.ios ? "iOS Simulator (Xcode)" : null,
                    status.capabilities.android ? "Android (adb)" : null,
                    status.capabilities.emulator ? "Android Emulator" : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "No simulator on this computer. Paired node hosts still show."}
                </p>

                <p className="access-cua-note">
                  <strong>Simulator controls:</strong>{" "}
                  {status.toolchain.nativeTouch ? "iOS touch included with Botkins."
                    : status.toolchain.installed ? "Simulator tools installed."
                    : status.capabilities.ios ? "Install simulator tools on this Mac for touch input."
                    : "Android uses adb. Paired computers provide their own controls."}
                </p>

                {remoteHosts.length > 0 && (
                  <p className="access-cua-note">
                    <strong>Paired Node Hosts:</strong>{" "}
                    {remoteHosts
                      .map((h) => `${h.name} (${[h.ios && "iOS", h.android && "Android"].filter(Boolean).join("/") || h.platform})`)
                      .join(", ")}
                  </p>
                )}

                {error && <p className="access-cua-warn">{error}</p>}
                {status.toolchain.error && !error && (
                  <p className="access-cua-warn">{status.toolchain.error}</p>
                )}
              </div>

              {!status.toolchain.installed && !status.toolchain.nativeTouch && (status.capabilities.ios || status.capabilities.android) && (
                <div className="access-cua-actions">
                  <button type="button" onClick={() => void installToolchain()} disabled={installing || busy}>
                    <Download size={13} /> {installing ? "Installing toolchain…" : "Install simulator toolchain"}
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
