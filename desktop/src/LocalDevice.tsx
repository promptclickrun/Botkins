// The selected host can register this pairing. Tool consent always belongs to this window,
// separately for each bot and tool. Never change the selected host's Node host settings.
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
  calendarCreate: { label: "Calendar", help: "Add events to your default calendar after you approve each one. No reading or editing existing events." },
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
  const key = JSON.stringify([host.id, selection, state.profile?.profile?.profileId, me?.memberId, me?.canEnrollDevices, me?.role?.bots, me?.role?.perms]);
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
  const grants = status?.grants ?? [];
  const configured = grants.length > 0;
  const active = status?.sharing && !status.paused;
  const canPause = configured && !status?.paused;
  const reviewNeeded = status?.nextStep === "aiSharing";
  const calendarUpdate = online && !!status?.calendarAccess && status.calendarAccess !== "unavailable" && !host.capabilities?.includes("desktop-calendar-create-v1");
  const calendarAvailable = !calendarUpdate && status?.available.includes("calendarCreate");
  const resumeBlocked = reviewNeeded || grants.some(g => g.scopes.some(scope => scope === "calendarCreate" ? status?.calendarReason : status?.reason));
  const recipients = grants.length === 1 ? state.bots.find(b => b.id === grants[0].botId)?.name || "one bot" : grants.length + " bots";
  const message = !online ? (host.state === "revoked" ? "Pair again to enroll." : "Waiting to reconnect to " + host.name + ".")
    : !status ? "Checking this computer…"
    : !allowed ? (status.reason || "Ask the owner to allow device enrollment.")
    : status.paused ? "Sharing paused."
    : active ? "Sharing with " + recipients + " on " + host.name + "."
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
  if (!settings && !open && !configured && (!online || !allowed || dismissed || enrolled && isMember && !calendarAvailable)) return null;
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
          <Group footer={active ? "Sharing continues in the background until you pause, switch computers or quit Botkins."
            : isMember ? calendarAvailable ? "Choose which bots can ask to add events in your private chats. This connection supports Calendar only."
              : (enrolled && status?.calendarReason) || "You can register this computer. Adding events requires Calendar support on macOS 14 or later."
            : "Choose tools separately for each bot. All tools start off."}>
            <ValueRow label={state.remote?.localName || "This computer"} help={message} value={
              !enrolled ? <button type="button" className="set-button primary" disabled={busy || !online || !allowed} onClick={() => void run({ op: "enroll" })}>Enroll</button>
              : canPause ? pause : status?.paused && <button type="button" className="set-button" disabled={busy || !online || !allowed || resumeBlocked || !!error} onClick={() => void run({ op: "resume", revision: status.revision })}>Resume</button>
            } />
          </Group>
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          {!enrolled && allowed && <p className="set-status">Enrollment registers this device with {host.name}. You decide here which bots can use each tool. All tools start off.</p>}
          {status && enrolled && online && (reviewNeeded || (!isMember && (status.reason || status.routeReady))) && (
            <Group footer={!reviewNeeded && calendarAvailable && status.reason ? "Calendar uses the signed-in connection and works independently." : undefined}>
              <ValueRow label={reviewNeeded ? "AI sharing" : "Return connection for screen, input and notifications"}
                help={reviewNeeded ? "Review what your AI providers can receive before sharing tools." : status.reason || "The host can reach this computer."} value={
                status.nextStep === "profile" ? <button type="button" className="set-button" disabled={busy} onClick={() => { setOpen(false); openProfile(); }}>Open Profile</button>
                : reviewNeeded ? <button type="button" className="set-button" aria-expanded={reviewAI} disabled={busy} onClick={() => setReviewAI(!reviewAI)}>Review AI sharing</button>
                : status.nextStep === "phone" ? <button type="button" className="set-button" disabled={busy} onClick={() => void configure("enablePhone")}>Turn on Phone access</button>
                : status.nextStep === "relay" ? <button type="button" className="set-button" disabled={busy} onClick={() => void configure("enableRelay")}>Use away from home</button>
                : status.reason ? "Needs attention" : "Verified"
              } />
              {reviewNeeded && reviewAI && <div className="consent-settings">
                <AIConsentBody current={state.settings.aiSharing} done={() => { setReviewAI(false); void run({ op: "status", checkRoute: true }); }} />
              </div>}
            </Group>
          )}
          {enrolled && calendarUpdate && <Group>
            {isMember ? <ValueRow label="Calendar" value={"Ask the owner to update " + host.name + "."} />
              : <UpdateHost name={host.name} hostId={host.id} what="allow Calendar requests on this Mac" />}
          </Group>}
          {status && (configured || (enrolled && (!isMember || calendarAvailable))) && (
            <Tools host={host} state={state} status={status} member={isMember} calendarUpdate={calendarUpdate} ask={dialogs.ask} busy={busy}
              canAdd={!busy && online && !!allowed && !error && !status.paused && !reviewNeeded} run={run} />
          )}
          {enrolled && status?.thisMac && (
            <Group title={"Mac apps from " + host.name} footer="Enrollment leaves these apps private. Their local settings and phone drafts are separate.">
              <ValueRow label="Mail" help="No access to email or updates about new or changed mail." value="Unavailable" />
              <ValueRow label="Messages" help="No access to conversations, sending or new-message alerts." value="Unavailable" />
            </Group>
          )}
          <button className="set-link" type="button" disabled={busy} onClick={() => void run({ op: "status", checkRoute: true })}>{busy ? "Checking…" : "Check again"}</button>
        </div>
      </Sheet>
    )}
    {dialogs.node}
  </>;
}

function Tools({ host, state, status, member, calendarUpdate, busy, canAdd, run, ask }: {
  member: boolean; calendarUpdate: boolean; canAdd: boolean;
  host: Host; state: State; status: LocalDeviceStatus; busy: boolean; ask: ReturnType<typeof useAsk>["ask"]; run: (action: Action) => Promise<void>;
}) {
  const [chosen, choose] = useState(() => status.grants.length === 1 ? status.grants[0].botId : "");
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
      const [{ platform }, rows] = await Promise.all([api.appInfo(), permission ? api.requestComputerAccess(permission, "screen") : api.computerAccess("screen")]);
      if (check.current === token) { setPlatform(platform); setAccess(rows); }
    } catch (e) {
      if (check.current === token) { setAccess([]); setProblem(errorText(e)); }
    } finally {
      if (check.current === token) setChecking(false);
    }
  }, []);
  // The parent refreshes status on focus, reconnect and Check again. Each check
  // re-reads native permissions without prompting, only while the sheet is up.
  useEffect(() => { if (!member) void read(); }, [read, status, member]);

  // Intersect the live roster with the host's current eligibility check. Selection grants nothing.
  const eligible = new Set(status.eligibleBots);
  const bots = state.bots.filter(b => !b.hidden && eligible.has(b.id));
  const bot = bots.find(b => b.id === chosen);
  const scopes = status.grants.find(g => g.botId === bot?.id)?.scopes ?? [];
  const revoke = async (botId: string, name: string) => {
    if (!await ask({
      title: "Revoke access for " + name + "?",
      body: name + " on " + host.name + " will lose access to every tool on this computer. Other bots keep their settings.",
      confirm: "Revoke access", danger: true,
    })) return;
    await run({ op: "share", revision: status.revision, botId, scopes: [] });
  };
  const change = async (scope: LocalDeviceScope, shared: boolean) => {
    if (!bot) return;
    if (shared && !await ask({
      title: "Stop sharing " + tools[scope].label + "?",
      body: bot.name + " on " + host.name + " will lose access." +
        (scope === "screen" && scopes.includes("input") ? " Mouse and keyboard access will stop too." : ""),
      confirm: "Stop sharing", danger: true,
    })) return;
    const next = shared ? scopes.filter(s => s !== scope && !(scope === "screen" && s === "input")) : [...scopes, scope];
    await run({ op: "share", revision: status.revision, botId: bot.id, scopes: next });
  };
  const mac = platform === "darwin";
  const hasCalendar = !calendarUpdate && status.available.includes("calendarCreate");
  const granted = (id: ComputerAccess["id"]) => access.some(row => row.id === id && row.state === "granted");
  return <>
    {status.grants.length > 0 && <Group title={status.paused ? "Paused bots" : "Bots with access"}>
      {status.grants.map(grant => {
        const name = bots.find(b => b.id === grant.botId)?.name || "Unavailable bot";
        return <ValueRow key={grant.botId} label={name} help={grant.scopes.map(scope => tools[scope].label).join(" · ")} value={
          <button type="button" className="set-button danger" aria-label={"Revoke access for " + name} disabled={busy}
            onClick={() => void revoke(grant.botId, name)}>Revoke</button>
        } />;
      })}
    </Group>}
    <Group title="Share local tools" footer="This computer asks you before each sensitive action.">
      <Row label={"Bot on " + host.name} help={bots.length ? "Choose a bot to edit its tools. Other bots keep their settings." : "No eligible bots are available."}>
        {(id, describedBy) => <select id={id} aria-describedby={describedBy} value={bot?.id || ""}
          disabled={busy || !bots.length || (!status.grants.length && (!canAdd || (!!status.reason && !hasCalendar)))} onChange={e => choose(e.target.value)}>
          <option value="">Choose a bot</option>
          {bots.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>}
      </Row>
      {(Object.keys(tools) as LocalDeviceScope[]).map(scope => {
        const calendar = scope === "calendarCreate";
        if (member && !calendar || calendar && calendarUpdate && !scopes.includes(scope)) return null;
        const { label, help, permission } = tools[scope];
        const offered = status.available.includes(scope);
        const shared = scopes.includes(scope);
        const canOffer = canAdd && !(calendar ? calendarUpdate || status.calendarReason : status.reason);
        const needsScreen = scope === "input" && (!scopes.includes("screen") || (mac && !granted("screenRecording")));
        const row = mac && permission ? access.find(item => item.id === permission) : undefined;
        const required = calendar ? status.calendarAccess !== "granted" : mac && permission && !granted(permission);
        const action = row && accessButton(row.id, row.state);
        const blocked = calendar && status.calendarReason ? status.calendarReason
          : calendar && (!offered || !status.calendarAccess || status.calendarAccess === "unavailable") ? "Requires macOS 14 or later and Calendar support."
          : !offered ? "Unavailable on this computer."
          : needsScreen ? "Share screen images first." : "";
        const name = permission && ACCESS_WORDS[permission].name;
        return <ValueRow key={scope} label={label} help={<>
          {help} {blocked}
          {calendar && !blocked && <span className="device-permission">
            {required ? <button type="button" className="set-link" disabled={!canOffer}
              onClick={() => void run({ op: "requestCalendar", revision: status.revision, confirmed: true })}>
              {status.calendarAccess === "denied" ? "Open Calendar settings" : "Allow adding events"}
            </button> : "Adding events · Allowed"}
          </span>}
          {mac && permission && <span className="device-permission">
            {!row ? name + " · Unknown" : !action ? name + " · Allowed" : !offered ? name + " · Not needed" :
              <button type="button" className="set-link" disabled={checking || !canOffer} onClick={() => void read(permission)}>
                {action === "Allow" ? "Allow " + name : "Open settings for " + name}
              </button>}
          </span>}
        </>} value={
          <button type="button" className="set-button" aria-label={(shared ? "Stop sharing " : "Share ") + label}
            disabled={shared ? busy : !canOffer || (!calendar && (!platform || checking)) || !bot || !!blocked || !!required}
            onClick={() => void change(scope, shared)}>{shared ? "Stop sharing" : "Share"}</button>
        } />;
      })}
    </Group>
    {(mac || hasCalendar) && <p className="set-foot">Change macOS permissions in System Settings › Privacy &amp; Security.</p>}
    {problem && <p className="set-status error-text" role="alert">{problem}</p>}
  </>;
}
