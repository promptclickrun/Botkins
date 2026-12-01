// Settings › Computers: every computer this window reaches on one page, with their versions and
// Update all (desktop/fleet.mjs), and one page per computer laid out the same for each. Pairing,
// joining a team and the unified view switch stay in ComputersAndTeams, shown under the list.
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Monitor, MonitorSmartphone, RefreshCw, Server, Users } from "lucide-react";
import type { AppUpdate, FleetHost, FleetView, State } from "./types";
import { Group, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import { ComputersAndTeams } from "./RemoteHosts";
import LoadingGrid from "./LoadingGrid";
import "./fleet.css";

const api = window.botkins;

const STATE_WORDS: Record<FleetHost["state"], string> = { online: "Online", connecting: "Connecting", offline: "Offline", revoked: "No longer paired", idle: "Not connected" };

/** The badge for a computer's version: what its own Botkins says about updates. */
export function updateBadge(host: FleetHost, update: AppUpdate | undefined, error: string | undefined): { label: string; tone: "positive" | "warning" | "negative" | "neutral" } | null {
  if (host.member) return null;
  if (error) return { label: "Couldn't check", tone: "negative" };
  if (!update) return null;
  if (update.status === "available") return { label: update.canInstall ? "Update ready" : "Update available", tone: "warning" };
  if (update.status === "downloading") return { label: "Downloading", tone: "warning" };
  if (update.status === "restarting") return { label: "Restarting", tone: "warning" };
  if (update.status === "checking") return { label: "Checking", tone: "neutral" };
  if (update.status === "error") return { label: "Update failed", tone: "negative" };
  if (update.status === "current") return { label: "Current", tone: "positive" };
  return null;
}

/** The computers Update all would install on: reachable, owned, with an update it can install. */
export function installable(view: FleetView | null): FleetHost[] {
  if (!view) return [];
  return view.hosts.filter((h) => (h.local || (!h.member && h.state === "online")) && view.updates[h.id]?.status === "available" && view.updates[h.id]?.canInstall);
}

function roleOf(host: FleetHost) {
  if (host.member) return host.team ? "Member of " + host.team : "Team member";
  return host.local ? "This computer" : "Host";
}

function Badge({ label, tone }: { label: string; tone: string }) {
  return <span className={"badge tone-" + tone}>{label}</span>;
}

function Glyph({ host }: { host: FleetHost }) {
  const Icon = host.member ? Users : host.local ? Monitor : host.route === "relay" ? Server : MonitorSmartphone;
  return (
    <span className={"host-row-glyph " + (host.member ? "team" : "computer")} aria-hidden="true">
      <Icon size={17} />
    </span>
  );
}

export default function FleetSettings({ state, initialJoin }: { state: State; initialJoin?: string }) {
  const [view, setView] = useState<FleetView | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [working, setWorking] = useState<"" | "check" | "install">("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const live = useRef(true);
  // The list follows the hosts' connections (the snapshot changes when one comes or goes).
  const hostsKey = JSON.stringify((state.remote?.hosts ?? []).map((h) => [h.id, h.state, h.version, h.included]));
  const refresh = () =>
    api
      .fleetStatus()
      .then((next) => live.current && setView(next))
      .catch((e) => live.current && setError(errorText(e)));
  useEffect(() => {
    live.current = true;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => {
      live.current = false;
      window.clearInterval(timer);
    };
  }, [hostsKey]);

  async function run(kind: "check" | "install", action: () => Promise<FleetView>, done: (v: FleetView) => string) {
    setWorking(kind);
    setError("");
    setNote("");
    try {
      const next = await action();
      if (!live.current) return;
      setView(next);
      setNote(done(next));
    } catch (e) {
      setError(errorText(e));
    } finally {
      if (live.current) setWorking("");
    }
  }

  const host = open ? view?.hosts.find((h) => h.id === open) : undefined;
  if (host && view) return <HostPage host={host} view={view} back={() => setOpen(null)} changed={setView} refresh={refresh} />;

  const hosts = view?.hosts ?? [];
  const ready = installable(view);
  const online = hosts.filter((h) => h.state === "online").length;
  const waiting = hosts.filter((h) => !h.member && view?.updates[h.id]?.status === "available").length;
  return (
    <>
      <div className="fleet-summary" aria-live="polite">
        <div className="fleet-metric">
          <b>{view ? online + " of " + hosts.length : "…"}</b>
          <span>online</span>
        </div>
        <div className="fleet-metric">
          <b>{view ? waiting : "…"}</b>
          <span>{waiting === 1 ? "update ready" : "updates ready"}</span>
        </div>
        <div className="fleet-actions">
          <button type="button" className="set-button" disabled={!!working || !view} onClick={() => void run("check", () => api.fleetCheck(), (v) => (installable(v).length ? "" : "Every computer that could be asked is up to date."))}>
            <RefreshCw size={14} aria-hidden="true" className={working === "check" ? "spin" : undefined} />
            {working === "check" ? "Checking…" : "Check all"}
          </button>
          <button
            type="button"
            className="set-button primary"
            disabled={!!working || ready.length === 0}
            onClick={() => {
              const names = ready.map((h) => h.name).join(", ");
              const self = ready.some((h) => h.local);
              if (!window.confirm("Update " + names + "?" + (self ? "\n\nThis computer updates last and restarts this window." : ""))) return;
              void run("install", () => api.fleetInstall(ready.map((h) => h.id)), (v) => (Object.keys(v.errors).length ? "" : ready.length === 1 ? "Updating " + names + "." : "Updating " + ready.length + " computers."));
            }}
          >
            {working === "install" ? "Updating…" : ready.length > 1 ? "Update all (" + ready.length + ")" : ready.length === 1 ? "Update " + ready[0].name : "Update all"}
          </button>
        </div>
      </div>
      <Group title="Computers">
        {!view && !error && <div className="set-row fleet-loading"><LoadingGrid compact label="Loading computers" /></div>}
        {hosts.map((h) => {
          const badge = updateBadge(h, view?.updates[h.id], view?.errors[h.id]);
          return (
            <button key={h.id} type="button" className="set-row host-row fleet-row" aria-label={"Open " + h.name} onClick={() => setOpen(h.id)}>
              <Glyph host={h} />
              <span className="set-label">
                <span className="set-name">{h.name}</span>
                <small className="int-line">
                  {[roleOf(h), h.bots !== undefined ? (h.bots === 1 ? "1 bot" : h.bots + " bots") : ""].filter(Boolean).join(" · ")}
                </small>
              </span>
              <span className="fleet-version">{h.version ?? view?.updates[h.id]?.current ?? "—"}</span>
              <span className="fleet-badge">{badge && <Badge {...badge} />}</span>
              <span className="fleet-state">
                <span className="fleet-dot" data-state={h.state} aria-hidden="true" />
                {STATE_WORDS[h.state]}
                {h.state === "online" && h.route === "relay" ? " · relay" : ""}
              </span>
              <ChevronRight size={16} className="fleet-chevron" aria-hidden="true" />
            </button>
          );
        })}
      </Group>
      {Object.entries(view?.errors ?? {}).map(([id, message]) => (
        <small key={id} className="host-error host-note" role="alert">
          {(hosts.find((h) => h.id === id)?.name ?? id) + ": " + message}
        </small>
      ))}
      {error && <small className="host-error host-note" role="alert">{error}</small>}
      {note && <small className="host-note" role="status">{note}</small>}
      {hosts.some((h) => !h.local && h.state !== "online" && !h.member) && (
        <p className="set-foot">A computer that isn't connected is updated once it is. Turn on the unified view to keep every computer connected here.</p>
      )}
      <ComputersAndTeams state={state} initialJoin={initialJoin} />
    </>
  );
}

/** One computer: the same page for this one, a paired one and a team's. */
function HostPage({ host, view, back, changed, refresh }: { host: FleetHost; view: FleetView; back: () => void; changed: (v: FleetView) => void; refresh: () => Promise<unknown> }) {
  const update = view.updates[host.id];
  const failed = view.errors[host.id];
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const badge = updateBadge(host, update, failed);
  const reachable = host.local || (!host.member && host.state === "online");
  async function act(action: () => Promise<unknown>) {
    setWorking(true);
    setError("");
    try {
      await action();
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  }
  const last = update?.last;
  return (
    <>
      <button type="button" className="set-button fleet-back" onClick={back}>
        <ArrowLeft size={15} aria-hidden="true" />
        All computers
      </button>
      <div className="fleet-host-head">
        <Glyph host={host} />
        <div>
          <h3>{host.name}</h3>
          <small>
            <span className="fleet-dot" data-state={host.state} aria-hidden="true" /> {STATE_WORDS[host.state]}
            {host.route === "relay" ? " through the relay" : host.route === "direct" ? " directly" : ""}
            {" · " + roleOf(host)}
            {host.bots !== undefined ? " · " + (host.bots === 1 ? "1 bot" : host.bots + " bots") : ""}
          </small>
        </div>
        {update?.status === "available" && update.canInstall && reachable && (
          <button
            type="button"
            className="set-button primary"
            disabled={working}
            onClick={() => {
              if (host.local && !window.confirm("Update this computer? Botkins restarts after the current request.")) return;
              void act(async () => changed(await api.fleetInstall([host.id])));
            }}
          >
            {working ? "Updating…" : "Update to " + update.latest}
          </button>
        )}
      </div>
      <Group title="Botkins">
        <ValueRow label="Version" value={<>{update?.current ?? host.version ?? "Unknown"} {badge && <Badge {...badge} />}</>} help={failed || update?.message || (update?.status === "available" ? "Version " + update.latest + " is ready." : undefined)} />
        {last && (
          <ValueRow label="Last update" value={new Date(last.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })} help={last.from + " to " + last.to + (last.ok ? "" : ", failed" + (last.message ? ": " + last.message : ""))} />
        )}
        {typeof update?.auto === "boolean" && (
          <SwitchRow
            label="Install updates automatically"
            help="Restart to install a signed update when the bots are idle."
            checked={update.auto}
            disabled={working || !reachable}
            onChange={(on) => void act(() => api.fleetSetAuto(host.id, on))}
          />
        )}
        {!reachable && <ValueRow label="Updates" value="—" help={host.member ? "A team's owner updates its computer." : "Connect to this computer to see and install its updates."} />}
        {reachable && (
          <div className="set-actions">
            <button type="button" className="set-button" disabled={working} onClick={() => void act(async () => changed(await api.fleetCheck()))}>
              Check for updates
            </button>
          </div>
        )}
      </Group>
      {error && <small className="host-error host-note" role="alert">{error}</small>}
      <p className="set-foot">
        {host.local
          ? "This computer's running, storage, phones and node host settings are under Settings › This computer."
          : "To change this computer's running, storage and phones, choose it in “Applying to computer” at the top of those pages."}
      </p>
    </>
  );
}
