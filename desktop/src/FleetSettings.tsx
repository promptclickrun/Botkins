// Settings › Computers: one list of every computer this window reaches (ComputersAndTeams draws it),
// with what each one's Botkins says about its version (desktop/fleet.mjs) and Update all when there is
// something to install, and one page per computer laid out the same for each.
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, CheckCircle2, Copy, Link2, Monitor, MonitorSmartphone, Server, Users } from "lucide-react";
import type { AppUpdate, FleetDevice, FleetHost, FleetPairing, FleetView, State } from "./types";
import { EmptyRow, Group, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import { SettingsLink } from "./SettingsNavigation";
import type { SectionId } from "./settingsLayout";
import { ComputersAndTeams } from "./RemoteHosts";
import LocalDevice from "./LocalDevice";
import { useMenu } from "./Pages";
import { plural } from "./wikiModel";
import "./fleet.css";

const api = window.botkins;

const STATE_WORDS: Record<FleetHost["state"], string> = { online: "Connected", connecting: "Connecting…", offline: "Can't be reached", revoked: "No longer paired", idle: "Not connected" };

/** "ABCD1234EFGH" as "ABCD-1234-EFGH". */
const grouped = (code: string) => (code.replace(/[^0-9A-Za-z]/g, "").match(/.{1,4}/g) ?? []).join("-").toUpperCase();

/** "5 minutes", "1 minute", or "40 seconds" in the last minute. */
function remaining(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return seconds > 60 ? plural(Math.ceil(seconds / 60), "minute") : plural(seconds, "second");
}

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
  return host.local ? "This computer" : "";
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

export default function FleetSettings({ state, initialJoin, openPage }: { state: State; initialJoin?: string; openPage: (page: SectionId) => void }) {
  const [view, setView] = useState<FleetView | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [working, setWorking] = useState<"" | "check" | "install">("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const menu = useMenu();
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
  if (host && view) return <HostPage host={host} view={view} back={() => setOpen(null)} changed={setView} refresh={refresh} openPage={openPage} />;

  const hosts = view?.hosts ?? [];
  const pairable = hosts.filter((h) => h.canPair);
  const ready = installable(view);
  return (
    <>
      <div className="fleet-ready" aria-live="polite">
        {ready.length > 0 && (
          <Group>
            <div className="set-row">
              <div className="set-label">
                <span className="set-name">{plural(ready.length, "update")} ready</span>
                <small>{ready.map((h) => h.name).join(", ")}</small>
              </div>
              <div className="set-control">
                <button
                  type="button"
                  className="set-button primary"
                  disabled={!!working}
                  onClick={() => {
                    const names = ready.map((h) => h.name).join(", ");
                    const self = ready.some((h) => h.local);
                    if (!window.confirm("Update " + names + "?" + (self ? "\n\nThis computer updates last and restarts this window." : ""))) return;
                    void run("install", () => api.fleetInstall(ready.map((h) => h.id)), (v) => (Object.keys(v.errors).length ? "" : ready.length === 1 ? "Updating " + names + "." : "Updating " + ready.length + " computers."));
                  }}
                >
                  {working === "install" ? "Updating…" : ready.length > 1 ? "Update all (" + ready.length + ")" : "Update"}
                </button>
              </div>
            </div>
          </Group>
        )}
      </div>
      <LocalDevice state={state} settings openProfile={() => openPage("profile")} />
      <ComputersAndTeams
        state={state}
        menu={menu}
        initialJoin={initialJoin}
        open={setOpen}
        fleet={(id) => {
          const h = hosts.find((item) => item.id === id);
          if (!h) return undefined;
          const badge = updateBadge(h, view?.updates[id], view?.errors[id]);
          return { bots: h.bots, version: h.version ?? view?.updates[id]?.current, badge: badge && badge.label !== "Current" && <Badge {...badge} />, error: view?.errors[id] };
        }}
        foot={
          <div className="fleet-foot">
            <button type="button" className="set-link" disabled={!!working || !view} onClick={() => void run("check", () => api.fleetCheck(), (v) => (installable(v).length ? "" : "Every reachable computer is up to date."))}>
              {working === "check" ? "Checking…" : "Check for updates"}
            </button>
            {hosts.some((h) => !h.local && h.state !== "online" && !h.member) && <small>Offline computers update when they reconnect.</small>}
            {error && <small className="host-error" role="alert">{error}</small>}
            {note && <small role="status">{note}</small>}
          </div>
        }
        pair={pairable.length ? (close) => <PairPanel hosts={pairable} first={state.remote?.using?.id} close={close} /> : undefined}
      />
    </>
  );
}

/** Pair a new device from the list: which computer it is for when there are several, then its code. */
function PairPanel({ hosts, first, close }: { hosts: FleetHost[]; first?: string; close: () => void }) {
  const [id, setId] = useState(() => (hosts.find((h) => h.id === first) ?? hosts[0]!).id);
  const host = hosts.find((h) => h.id === id) ?? hosts[0]!;
  return (
    <Group>
      {hosts.length > 1 && (
        <Row label="Computer" help="The new device pairs with this one.">
          {(select, describedBy) => (
            <select id={select} aria-describedby={describedBy} value={host.id} onChange={(e) => setId(e.target.value)}>
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name + (h.local ? " (This computer)" : "")}
                </option>
              ))}
            </select>
          )}
        </Row>
      )}
      <PairDevicePanel host={host} autoStart onClose={close} />
    </Group>
  );
}

/** One computer: the same page for this one, a paired one and a team's. */
function HostPage({ host, view, back, changed, refresh, openPage }: { host: FleetHost; view: FleetView; back: () => void; changed: (v: FleetView) => void; refresh: () => Promise<unknown>; openPage: (page: SectionId) => void }) {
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
        Computers
      </button>
      <div className="fleet-host-head">
        <Glyph host={host} />
        <div>
          <h3>{host.name}</h3>
          <small>
            <span className="fleet-dot" data-state={host.state} aria-hidden="true" /> {STATE_WORDS[host.state]}
            {host.route === "relay" ? " through the relay" : host.route === "direct" ? " directly" : ""}
            {roleOf(host) && " · " + roleOf(host)}
            {host.bots !== undefined ? " · " + plural(host.bots, "bot") : ""}
          </small>
        </div>
      </div>
      <Group>
        <ValueRow label="Version" value={<>{update?.current ?? host.version ?? "Unknown"} {badge && !["Current", "Update ready"].includes(badge.label) && <Badge {...badge} />}</>} help={failed || update?.message} />
        {!reachable ? (
          <ValueRow label="Updates" value={host.member ? "Updated by the team's owner" : host.state === "revoked" ? "After you pair again" : "When it reconnects"} />
        ) : (
          <ValueRow label="Updates" help={badge?.label === "Current" ? "Up to date." : update?.status === "available" && !update.canInstall ? "Version " + update.latest + " is available." : undefined}
            value={
              update?.status === "available" && update.canInstall ? (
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
              ) : (
                <button type="button" className="set-button" disabled={working} onClick={() => void act(async () => changed(await api.fleetCheck()))}>
                  Check for updates
                </button>
              )
            }
          />
        )}
        {last && (
          <ValueRow label="Last update" value={new Date(last.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })} help={last.from + " to " + last.to + (last.ok ? "" : ", failed" + (last.message ? ": " + last.message : ""))} />
        )}
        {/* This computer's own choice has one home, on About. */}
        {!host.local && typeof update?.auto === "boolean" && (
          <SwitchRow
            label="Install updates automatically"
            help="Restarts to install when the bots are idle."
            checked={update.auto}
            disabled={working || !reachable}
            onChange={(on) => void act(() => api.fleetSetAuto(host.id, on))}
          />
        )}
        {host.local && <SettingsLink page="about" open={openPage} detail="Automatic updates and preview builds." />}
      </Group>
      <Group>
        {host.canPair ? (
          <PairDevicePanel host={host} />
        ) : (
          <EmptyRow>
            {host.member
              ? "Only this computer's owner can pair new devices."
              : host.local
                ? "Phone access is managed by the installed Botkins app on this computer."
                : host.state === "online"
                  ? "Update Botkins on " + host.name + " to pair new devices from here."
                  : "Connect to " + host.name + " to pair a new device with it."}
          </EmptyRow>
        )}
      </Group>
      {error && <small className="host-error host-note" role="alert">{error}</small>}
    </>
  );
}

/** Shows a single-use pairing QR code, link, and 12-character code for any owned online computer. */
function PairDevicePanel({ host, autoStart = false, onClose }: { host: FleetHost; autoStart?: boolean; onClose?: () => void }) {
  const [pairing, setPairing] = useState<FleetPairing | null>(null);
  const [pairedDevice, setPairedDevice] = useState<FleetDevice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<"" | "link" | "code">("");
  const [now, setNow] = useState(() => Date.now());
  const baselineRef = useRef<Set<string> | null>(null);
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  async function start() {
    setBusy(true);
    setError("");
    setPairedDevice(null);
    setCopied("");
    try {
      const devices = await api.fleetDevices(host.id).catch(() => null);
      baselineRef.current = devices ? new Set(devices.map((d) => d.id)) : null;
      const next = await api.fleetPairStart(host.id);
      if (!liveRef.current) return;
      setPairing(next);
      setNow(Date.now());
    } catch (e) {
      if (liveRef.current) setError(errorText(e));
    } finally {
      if (liveRef.current) setBusy(false);
    }
  }

  async function cancel() {
    setBusy(true);
    setError("");
    try {
      await api.fleetPairCancel(host.id);
      if (!liveRef.current) return;
      setPairing(null);
      onClose?.();
    } catch (e) {
      if (liveRef.current) setError(errorText(e));
    } finally {
      if (liveRef.current) setBusy(false);
    }
  }

  useEffect(() => {
    setPairing(null);
    setPairedDevice(null);
    setError("");
    setCopied("");
    if (autoStart) void start();
  }, [host.id, autoStart]);

  useEffect(() => {
    if (!pairing || pairedDevice) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pairing?.code, pairedDevice]);

  const expired = !!pairing && pairing.expiresAt <= now;

  // Poll the computer's device list while the code is open so the card confirms automatically once paired.
  useEffect(() => {
    if (!pairing || expired || pairedDevice || !baselineRef.current) return;
    let active = true;
    const poll = window.setInterval(() => {
      void api
        .fleetDevices(host.id)
        .then((devices) => {
          if (!active || !baselineRef.current) return;
          const added = devices.find((d) => !baselineRef.current!.has(d.id));
          if (added) {
            setPairedDevice(added);
            setPairing(null);
          }
        })
        .catch(() => {});
    }, 2500);
    return () => {
      active = false;
      window.clearInterval(poll);
    };
  }, [host.id, pairing?.code, expired, pairedDevice]);

  async function copy(kind: "link" | "code", value: string) {
    try {
      await api.copyText(value);
      setCopied(kind);
      window.setTimeout(() => liveRef.current && setCopied((current) => (current === kind ? "" : current)), 2000);
    } catch (e) {
      setError(errorText(e));
    }
  }

  if (pairedDevice) {
    const label = pairedDevice.person || pairedDevice.name || "New device";
    return (
      <div className="set-row stacked fleet-pair-done" role="status">
        <div className="fleet-pair-done-head">
          <CheckCircle2 size={20} aria-hidden="true" />
          <strong>{label} is paired with {host.name}.</strong>
        </div>
        <div className="fleet-pair-buttons">
          <button type="button" className="set-button primary" disabled={busy} onClick={() => void start()}>
            Pair another device
          </button>
          <button type="button" className="set-button" onClick={() => (onClose ? onClose() : setPairedDevice(null))}>
            Done
          </button>
        </div>
      </div>
    );
  }

  if (pairing) {
    const [first, ...others] = pairing.addresses;
    return (
      <div className="set-row stacked phone-pair fleet-pair-card">
        {!expired ? (
          <>
            <div className="phone-qr" role="img" aria-label={"Pairing QR code for " + pairing.name}>
              <svg viewBox={`0 0 ${pairing.qr.size} ${pairing.qr.size}`} shapeRendering="crispEdges" aria-hidden="true">
                <rect width={pairing.qr.size} height={pairing.qr.size} fill="#fff" />
                <path d={pairing.qr.d} fill="#1a1420" />
              </svg>
            </div>
            <code className="phone-code int-mono">{grouped(pairing.code)}</code>
            <div className="fleet-pair-buttons">
              <button type="button" className="set-button" onClick={() => void copy("link", pairing.url)}>
                {copied === "link" ? <Check size={14} aria-hidden="true" /> : <Link2 size={14} aria-hidden="true" />}
                {copied === "link" ? "Copied link" : "Copy link"}
              </button>
              <button type="button" className="set-button" onClick={() => void copy("code", grouped(pairing.code))}>
                {copied === "code" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                {copied === "code" ? "Copied code" : "Copy code"}
              </button>
              <button type="button" className="set-button" disabled={busy} onClick={() => void cancel()}>
                Cancel
              </button>
            </div>
            <ol className="phone-ways" aria-label="Ways to pair">
              <li>Scan the code with your phone's camera.</li>
              <li>Or paste the link in Botkins on another computer.</li>
              {first && (
                <li>
                  Or type the code with this address:{" "}
                  <code className="int-mono">
                    {first.address}:{pairing.port}
                  </code>
                  {others.map((a) => (
                    <span key={a.address}>
                      {" or "}
                      <code className="int-mono">
                        {a.address}:{pairing.port}
                      </code>
                    </span>
                  ))}
                </li>
              )}
            </ol>
            <p className="phone-note" role="status">
              The code works once and expires in {remaining(pairing.expiresAt - now)}.
              {!pairing.relay && " The new device has to be on the same network as " + pairing.name + "."}
            </p>
          </>
        ) : (
          <>
            <p className="phone-note" role="status">
              That pairing code expired. Open a fresh one to pair a device with {pairing.name}.
            </p>
            <div className="fleet-pair-buttons">
              <button type="button" className="set-button primary" disabled={busy} onClick={() => void start()}>
                New code
              </button>
              {onClose && (
                <button type="button" className="set-button" onClick={onClose}>
                  Close
                </button>
              )}
            </div>
          </>
        )}
        {error && <small className="host-error" role="alert">{error}</small>}
      </div>
    );
  }

  return (
    <>
      <Row label="Pair a new device" help={"Shows a code for " + host.name + "."}>
        {(id, describedBy) => (
          <button id={id} type="button" className="set-button" aria-label="Pair a new device" aria-describedby={describedBy} disabled={busy} onClick={() => void start()}>
            {busy ? "Opening…" : "Pair"}
          </button>
        )}
      </Row>
      {error && <small className="set-row host-error" role="alert">{error}</small>}
    </>
  );
}
