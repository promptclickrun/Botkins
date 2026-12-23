// Settings section for live iOS Simulator & Android Emulator viewer + Node Host forwarding + opt-in bot tools.
import { useCallback, useEffect, useState } from "react";
import { Download, RefreshCw, Smartphone } from "lucide-react";
import { Group, SwitchRow } from "./SettingsRows";
import type { SimulatorHost, SimulatorStatus } from "./types";

export function DeviceSimulatorsSection({
  enabled,
  agentControl,
}: {
  enabled: boolean;
  agentControl: boolean;
}) {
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
  const needsTools = !!status && !status.toolchain.installed && !status.toolchain.nativeTouch && (status.capabilities.ios || status.capabilities.android);

  return (
    <section className="access-cua" aria-label="Device simulators">
      <Group>
        <SwitchRow
          label="Device simulators"
          help="Open iOS and Android simulators beside the chat and on your phone, from this computer or a paired one."
          checked={enabled}
          onChange={(on) => void window.botkins.setPreferences({ deviceSimulators: on }).catch(() => {})}
        />
        {enabled && (
          <SwitchRow
            label="Allow bots to control simulators"
            help="Bots can list, open, screenshot, tap, swipe, type and close, only in your own chats. Never in flows, background tasks or for team members."
            checked={agentControl}
            onChange={(on) => void window.botkins.setPreferences({ deviceSimulatorAgentControl: on }).catch(() => {})}
          />
        )}
      </Group>

      {enabled && (
        <>
          {status && (
            <div className="access-cua-card">
              <div className="access-cua-head">
                <span className="access-cua-title">
                  <Smartphone size={14} aria-hidden="true" />
                  <strong>This computer</strong>
                </span>
                <button type="button" className="ghost-btn" aria-label="Check again" title="Check again" onClick={() => void refresh(true)} disabled={busy || installing}>
                  <RefreshCw size={14} aria-hidden="true" />
                </button>
              </div>

              <div className="access-cua-notes">
                <p className="access-cua-note">
                  {[status.capabilities.ios && "iOS Simulator", status.capabilities.emulator ? "Android Emulator" : status.capabilities.android && "Android devices"]
                    .filter(Boolean)
                    .join(", ") || "No simulators found"}
                </p>
                {remoteHosts.map((h) => (
                  <p className="access-cua-note" key={h.id}>
                    <strong>{h.name}</strong> · {[h.ios && "iOS", h.android && "Android"].filter(Boolean).join(", ") || h.platform}
                  </p>
                ))}
                {needsTools && status.capabilities.ios && <p className="access-cua-note">Install simulator tools on this Mac for touch input.</p>}

                {error && <p className="access-cua-warn">{error}</p>}
                {status.toolchain.error && !error && (
                  <p className="access-cua-warn">{status.toolchain.error}</p>
                )}
              </div>

              {needsTools && (
                <div className="access-cua-actions">
                  <button type="button" onClick={() => void installToolchain()} disabled={installing || busy}>
                    <Download size={13} /> {installing ? "Installing…" : "Install simulator tools"}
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
