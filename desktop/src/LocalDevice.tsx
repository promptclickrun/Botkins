// The selected host can register this pairing. Tool consent always belongs to this window,
// separately for one bot and each tool. Never change the selected host's Node host settings.
import { useCallback, useEffect, useRef, useState } from "react";
import { Monitor, Pause } from "lucide-react";
import type { ComputerAccess, LocalDeviceScope, LocalDeviceStatus, State } from "./types";
import { ACCESS_WORDS, accessButton } from "./deviceAccessRows";
import { useAsk } from "./Pages";
import { Group, Row, Sheet, ValueRow, errorText } from "./SettingsRows";
import { memberTeam } from "./teamAccess";
import { UpdateHost } from "./UpdateHost";

const api = window.botkins;
const CHANGED = "botkins-local-device-changed";
type Host = NonNullable<NonNullable<State["remote"]>["using"]>;
type Action = Omit<Parameters<typeof api.localDevice>[0], "hostId" | "selection">;
const later = new Set<string>();
const tools: Record<LocalDeviceScope, { label: string; help: string; permission?: ComputerAccess["id"] }> = {
  screen: { label: "Screen images", help: "See display details and request screenshots.", permission: "screenRecording" },
  input: { label: "Mouse and keyboard", help: "Click and type on this computer.", permission: "accessibility" },
  notify: { label: "Notifications", help: "Show notifications on this computer." },
  imessage: { label: "iMessage", help: "With your approval here, an existing channel can watch incoming messages and send replies.", permission: "fullDisk" },
};

export default function LocalDevice({ state, settings = false }: { state: State; settings?: boolean }) {
  const host = state.remote?.using;
  const selection = state.remote?.selection;
  if (state.remote?.unified && settings) {
    return <Group><ValueRow label="Device enrollment" value="Use one computer at a time to enroll this device." /></Group>;
  }
  if (!host || state.remote?.unified || selection === undefined) return null;
  const me = memberTeam(state)?.me;
  const member = !!host.member || !!me;
  if (host.state === "online" && !host.capabilities?.includes("device-enrollment-v1")) {
    return settings ? <Group title="This computer">
      {member
        ? <ValueRow label="Device enrollment" value="Ask the owner to update Botkins." />
        : <UpdateHost name={host.name} hostId={host.id} what="enroll this computer" />}
    </Group> : null;
  }
  // A change of host, profile or member discards pending dialogs and tool choices.
  const key = JSON.stringify([host.id, selection, state.profile?.profile?.profileId, me?.memberId, me?.canEnrollDevices]);
  return <Enrollment key={key} host={host} state={state} selection={selection} settings={settings} member={member} />;
}

function Enrollment({ state, host, selection, settings, member }: {
  state: State; host: Host; selection: number; settings: boolean; member: boolean;
}) {
  const [status, setStatus] = useState<LocalDeviceStatus>();
  const [pending, setPending] = useState<Action["op"]>();
  const busy = !!pending;
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const [dismissed, dismiss] = useState(() => later.has(host.id));
  const online = host.state === "online";
  const dialogs = useAsk();
  const request = useRef(0);
  const changing = useRef(false);
  const run = useCallback(async (action: Action) => {
    if (changing.current) return;
    const token = ++request.current;
    changing.current = action.op !== "status";
    setPending(action.op);
    setError("");
    try {
      const next = await api.localDevice({ hostId: host.id, selection, ...action });
      if (request.current === token) setStatus(next);
    } catch (e) {
      // A failed change can still have stopped the previous session locally.
      if (action.op !== "status") {
        const next = await api.localDevice({ hostId: host.id, selection, op: "status" }).catch(() => null);
        if (next && request.current === token) setStatus(next);
      }
      if (request.current === token) setError(errorText(e));
    } finally {
      if (request.current === token) {
        // Another view may have mounted while this write was in flight. The writer
        // already has the result and ignores its own event while changing is set.
        if (changing.current) window.dispatchEvent(new Event(CHANGED));
        changing.current = false;
        setPending(undefined);
      }
    }
  }, [host.id, selection]);
  useEffect(() => {
    // Recheck after reconnect and when returning from the menu bar or System Settings.
    const refresh = () => void run({ op: "status" });
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener(CHANGED, refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener(CHANGED, refresh);
    };
  }, [run, host.state]);

  const isMember = member || status?.member === true;
  const allowed = status?.allowed && (!isMember || memberTeam(state)?.me.canEnrollDevices === true);
  const enrolled = !!status?.enrolled;
  const configured = !!status?.scopes.length;
  const active = status?.sharing && !status.paused;
  const canPause = configured && !status?.paused;
  const bot = status?.botId ? state.bots.find(b => b.id === status.botId) : undefined;
  const message = !online ? (host.state === "revoked" ? "Pair again to enroll." : "Waiting to reconnect to " + host.name + ".")
    : !status ? "Checking this computer…"
    : !allowed ? (status.reason || "Ask the owner to allow device enrollment.")
    : status.paused ? "Sharing paused."
    : active ? "Sharing with " + (bot?.name || "one bot") + " on " + host.name + "."
    : enrolled ? "Enrolled with " + host.name + ". Nothing shared."
    : "Set up this computer with " + host.name + "?";
  const hide = () => { later.add(host.id); dismiss(true); };
  const close = () => { setOpen(false); if (!configured) hide(); };
  const disconnect = async () => {
    if (!await dialogs.ask({
      title: "Disconnect this device?",
      body: "Stop sharing with " + host.name + " and remove this enrollment. The pairing stays in place." +
        (online ? "" : " You may need to disconnect again when it reconnects."),
      confirm: "Disconnect", danger: true,
    })) return;
    await run({ op: "disconnect" });
  };
  const pause = <button type="button" className="set-button" disabled={busy && pending !== "status"} onClick={() => void run({ op: "pause" })}>
    <Pause size={14} aria-hidden="true" />Pause
  </button>;
  const manage = <button type="button" className="set-button" aria-haspopup="dialog" onClick={() => { setOpen(true); void run({ op: "status" }); }}>
    {enrolled || !allowed ? "Manage" : "Set up"}
  </button>;
  if (!settings && !open && !configured && (!online || !allowed || dismissed || enrolled && isMember)) return null;
  return <>
    {settings ? (
      <Group title="This computer">
        <ValueRow label="Device enrollment" help={error && !configured ? error : message} value={manage} />
      </Group>
    ) : (
      <div className="host-banner local-device" role="status" aria-label="Device sharing" data-state={active && online ? "sharing" : "setup"}>
        <Monitor size={16} aria-hidden="true" />
        <span className="host-banner-text">{error && !configured ? error : message}</span>
        {canPause && pause}
        {manage}
        {!configured && <button type="button" className="set-button" onClick={hide}>Later</button>}
      </div>
    )}
    {open && (
      <Sheet title="This computer" close={close} submit={close} footer={<>
        {enrolled && <button type="button" className="set-button danger int-foot-left" disabled={busy} onClick={() => void disconnect()}>Disconnect</button>}
        <button type="button" className="set-button" onClick={close}>Close</button>
      </>}>
        <div className="device-setup">
          <Group footer={isMember ? "Team members can register their own device. Sharing tools with team bots isn’t available." :
            status?.reason || (enrolled ? "Tools stay shared in the background until you quit Botkins or switch computers." :
              "To share tools, sign in to the same profile on both computers and turn on Phone access on this computer.")}>
            <ValueRow label={state.remote?.localName || "This computer"} help={message} value={
              !enrolled ? <button type="button" className="set-button primary" disabled={busy || !online || !allowed} onClick={() => void run({ op: "enroll" })}>Enroll</button>
              : canPause ? pause : status?.paused && <button type="button" className="set-button" disabled={busy || !online || !allowed || !!status.reason || !!error} onClick={() => void run({ op: "resume", revision: status.revision })}>Resume</button>
            } />
          </Group>
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          {!enrolled && allowed && <p className="set-status">Enrollment registers this device with {host.name}. It shares no tools.</p>}
          {status && enrolled && !isMember && <Tools host={host} state={state} status={status} ask={dialogs.ask} busy={busy || !online || !allowed || !!error} run={run} />}
          <button className="set-link" type="button" disabled={busy} onClick={() => void run({ op: "status" })}>{busy ? "Checking…" : "Check again"}</button>
        </div>
      </Sheet>
    )}
    {dialogs.node}
  </>;
}

function Tools({ host, state, status, busy, run, ask }: {
  host: Host; state: State; status: LocalDeviceStatus; busy: boolean; ask: ReturnType<typeof useAsk>["ask"]; run: (action: Action) => Promise<void>;
}) {
  const [chosen, choose] = useState("");
  const [platform, setPlatform] = useState("");
  const [access, setAccess] = useState<ComputerAccess[]>([]);
  const [problem, setProblem] = useState("");
  const [checking, setChecking] = useState(false);
  const check = useRef(0);
  const read = useCallback(async (permission?: ComputerAccess["id"]) => {
    const token = ++check.current;
    setChecking(true);
    setProblem("");
    try {
      const [{ platform }, rows] = await Promise.all([api.appInfo(), permission ? api.requestComputerAccess(permission) : api.computerAccess()]);
      if (check.current === token) { setPlatform(platform); setAccess(rows); }
    } catch (e) {
      if (check.current === token) { setAccess([]); setProblem(errorText(e)); }
    } finally {
      if (check.current === token) setChecking(false);
    }
  }, []);
  // The parent refreshes status on focus, reconnect and Check again. Each check
  // re-reads native permissions without prompting, only while the sheet is up.
  useEffect(() => { void read(); }, [read, status]);

  const bots = state.bots.filter(b => !b.hidden && b.teamwork !== false && (!b.createdBy || b.createdBy === "owner"));
  const botId = status.scopes.length ? status.botId : chosen;
  const bot = bots.find(b => b.id === botId);
  const canAdd = !busy && !status.paused && !status.reason;
  const change = async (scope: LocalDeviceScope, shared: boolean) => {
    if (shared && !await ask({
      title: "Stop sharing " + tools[scope].label + "?",
      body: (bot?.name || "The bot") + " on " + host.name + " will lose access." +
        (scope === "screen" && status.scopes.includes("input") ? " Mouse and keyboard access will stop too." : ""),
      confirm: "Stop sharing", danger: true,
    })) return;
    const scopes = shared ? status.scopes.filter(s => s !== scope && !(scope === "screen" && s === "input")) : [...status.scopes, scope];
    await run({ op: "share", revision: status.revision, botId: botId ?? undefined, scopes });
  };
  const mac = platform === "darwin";
  const granted = (id: ComputerAccess["id"]) => access.some(row => row.id === id && row.state === "granted");
  return <>
    <Group title={"Share with one bot on " + host.name} footer="This computer asks you before each sensitive action. Stop sharing all tools to choose another bot.">
      <Row label="Bot" help={bots.length ? undefined : "Choose a visible owner bot with Teamwork on."}>
        {id => <select id={id} value={botId || ""} disabled={!canAdd || !!status.scopes.length} onChange={e => choose(e.target.value)}>
          <option value="">Choose a bot</option>
          {bots.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>}
      </Row>
      {(Object.keys(tools) as LocalDeviceScope[]).map(scope => {
        const { label, help, permission } = tools[scope];
        const offered = status.available.includes(scope);
        const shared = status.scopes.includes(scope);
        const needsScreen = scope === "input" && (!status.scopes.includes("screen") || (mac && !granted("screenRecording")));
        const row = mac && permission ? access.find(item => item.id === permission) : undefined;
        const required = mac && permission && !granted(permission);
        const action = row && accessButton(row.id, row.state);
        const blocked = !offered ? (scope === "imessage" && mac ? "Requires the imsg helper and channel support on this Mac." : "Unavailable on this computer.")
          : needsScreen ? "Share screen images first." : "";
        const name = permission && ACCESS_WORDS[permission].name;
        return <ValueRow key={scope} label={label} help={<>
          {help} {blocked}
          {mac && permission && <span className="device-permission">
            {!row ? name + " · Unknown" : !action ? name + " · Allowed" : !offered ? name + " · Not needed" :
              <button type="button" className="set-link" disabled={checking || !canAdd} onClick={() => void read(permission)}>
                {action === "Allow" ? "Allow " + name : "Open settings for " + name}
              </button>}
          </span>}
        </>} value={
          <button type="button" className="set-button" aria-label={(shared ? "Stop sharing " : "Share ") + label}
            disabled={shared ? busy : !canAdd || !platform || checking || !bot || !!blocked || !!required}
            onClick={() => void change(scope, shared)}>{shared ? "Stop sharing" : "Share"}</button>
        } />;
      })}
      <ValueRow label="Calendar" value="Phone only" help="This desktop connection can’t share calendars." />
    </Group>
    {mac && <p className="set-foot">Change macOS permissions in System Settings › Privacy &amp; Security.</p>}
    {problem && <p className="set-status error-text" role="alert">{problem}</p>}
  </>;
}
