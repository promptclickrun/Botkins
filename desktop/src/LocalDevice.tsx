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
import { AIConsentBody } from "./AIConsent";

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

export default function LocalDevice({ state, settings = false, openProfile }: { state: State; settings?: boolean; openProfile: () => void }) {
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
  return <Enrollment key={key} host={host} state={state} selection={selection} settings={settings} member={member} openProfile={openProfile} />;
}

function Enrollment({ state, host, selection, settings, member, openProfile }: {
  openProfile: () => void;
  state: State; host: Host; selection: number; settings: boolean; member: boolean;
}) {
  const [status, setStatus] = useState<LocalDeviceStatus>();
  const [pending, setPending] = useState<Action["op"]>();
  const busy = !!pending;
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const [reviewAI, setReviewAI] = useState(false);
  const [dismissed, dismiss] = useState(() => later.has(host.id));
  const online = host.state === "online";
  const dialogs = useAsk();
  const request = useRef(0);
  const changing = useRef(false);
  const retryAfterChange = useRef(false);
  const run = useCallback(async (action: Action) => {
    if (changing.current) return;
    const token = ++request.current;
    changing.current = action.op !== "status";
    setPending(action.op);
    setError("");
    try {
      const next = await api.localDevice({ hostId: host.id, selection, ...action });
      if (request.current === token) {
        retryAfterChange.current = action.op === "enablePhone" || action.op === "enableRelay";
        setStatus(next);
      }
    } catch (e) {
      // A failed change can still have stopped the previous session locally.
      if (action.op !== "status") {
        const next = await api.localDevice({ hostId: host.id, selection, op: "status", checkRoute: true }).catch(() => null);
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
    const refresh = () => void run({ op: "status", checkRoute: open });
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener(CHANGED, refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener(CHANGED, refresh);
    };
  }, [run, host.state, open]);
  useEffect(() => {
    // The existing Link and profile handlers finish connecting asynchronously.
    // Allow one follow-up after an explicit change, only while setup is visible.
    if (!open || !retryAfterChange.current || !status?.reason) return;
    const timer = window.setTimeout(() => void run({ op: "status", checkRoute: true }), 2000);
    return () => window.clearTimeout(timer);
  }, [run, open, status]);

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
  const close = () => { setOpen(false); setReviewAI(false); if (!configured) hide(); };
  const configure = async (op: "enablePhone" | "enableRelay") => {
    const phone = op === "enablePhone";
    if (!status || !await dialogs.ask({
      title: phone ? "Turn on Phone access here?" : "Use away from home on this computer?",
      body: (phone ? "This computer will accept connections from paired devices and join your profile. Any configured relay can reconnect."
        : "Paired devices can reach this computer through the encrypted Botkins relay outside your network. Current connections may briefly reconnect.") +
        " This setting stays on until you turn it off. No bot receives tool access.",
      confirm: phone ? "Turn on Phone access" : "Enable relay",
    })) return;
    await run({ op, revision: status.revision, confirmed: true });
  };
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
  const manage = <button type="button" className="set-button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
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
          <Group footer={isMember ? "The owner can let you register this computer. Team bots can’t use its tools. Only computers on the same owner profile can share tools." :
            active ? "Sharing continues in the background until you pause, switch computers or quit Botkins." :
              "Only one bot can use this computer at a time. Each tool starts off."}>
            <ValueRow label={state.remote?.localName || "This computer"} help={message} value={
              !enrolled ? <button type="button" className="set-button primary" disabled={busy || !online || !allowed} onClick={() => void run({ op: "enroll" })}>Enroll</button>
              : canPause ? pause : status?.paused && <button type="button" className="set-button" disabled={busy || !online || !allowed || !!status.reason || !!error} onClick={() => void run({ op: "resume", revision: status.revision })}>Resume</button>
            } />
          </Group>
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          {!enrolled && allowed && <p className="set-status">Enrollment registers this device with {host.name}. It shares no tools.</p>}
          {status && enrolled && !isMember && online && (status.reason || status.routeReady) && (
            <Group>
              <ValueRow label={"Connection to " + host.name} help={status.reason || "The host can reach this computer."} value={
                status.nextStep === "profile" ? <button type="button" className="set-button" disabled={busy} onClick={() => { setOpen(false); openProfile(); }}>Open Profile</button>
                : status.nextStep === "aiSharing" ? <button type="button" className="set-button" aria-expanded={reviewAI} disabled={busy} onClick={() => setReviewAI(!reviewAI)}>Review AI sharing</button>
                : status.nextStep === "phone" ? <button type="button" className="set-button" disabled={busy} onClick={() => void configure("enablePhone")}>Turn on Phone access</button>
                : status.nextStep === "relay" ? <button type="button" className="set-button" disabled={busy} onClick={() => void configure("enableRelay")}>Use away from home</button>
                : status.reason ? "Needs attention" : "Verified"
              } />
              {status.nextStep === "aiSharing" && reviewAI && <div className="consent-settings">
                <AIConsentBody current={state.settings.aiSharing} done={() => { setReviewAI(false); void run({ op: "status", checkRoute: true }); }} />
              </div>}
            </Group>
          )}
          {status && enrolled && !isMember && <Tools host={host} state={state} status={status} ask={dialogs.ask} busy={busy || !online || !allowed || !!error} run={run} />}
          <button className="set-link" type="button" disabled={busy} onClick={() => void run({ op: "status", checkRoute: true })}>{busy ? "Checking…" : "Check again"}</button>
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
  const configured = status.scopes.length > 0;
  const botId = configured ? status.botId : chosen;
  const bot = bots.find(b => b.id === botId);
  const canAdd = !busy && !status.paused && !status.reason;
  const selectBot = async (id: string) => {
    if (configured) {
      const next = bots.find(b => b.id === id);
      if (!next || id === botId || !await ask({
        title: "Switch to " + next.name + "?",
        body: (bot?.name || "The current bot") + " on " + host.name + " will lose access to all tools. " + next.name + " starts with no access.",
        confirm: "Stop sharing and switch", danger: true,
      })) return;
      // Revoke under the old selection, even when paused. The new bot is only a local draft.
      await run({ op: "share", revision: status.revision, botId: botId ?? undefined, scopes: [] });
    }
    choose(id);
  };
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
    <Group title={"Share with one bot on " + host.name} footer="This computer asks you before each sensitive action.">
      <Row label="Bot" help={bots.length ? "One bot at a time. Switching stops sharing all tools." : "Choose a visible owner bot with Teamwork on."}>
        {(id, describedBy) => <select id={id} aria-describedby={describedBy} value={bot?.id || ""} disabled={configured ? busy : !canAdd} onChange={e => void selectBot(e.target.value)}>
          <option value="" disabled={configured}>{configured && !bot ? "Current bot unavailable" : "Choose a bot"}</option>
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
