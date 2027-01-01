// Registration is separate from the local choice of bots that may request Calendar events.
import { useCallback, useEffect, useRef, useState } from "react";
import { Monitor, Pause } from "lucide-react";
import type { LocalDeviceStatus, State } from "./types";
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
  // Discard pending choices when the host or team access changes.
  const key = JSON.stringify([host.id, selection, me?.memberId, me?.canEnrollDevices, me?.role?.bots, me?.role?.perms]);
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
  const [reviewAI, setReviewAI] = useState(false);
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
  }, [run, host.state, open]);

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
  const resumeBlocked = reviewNeeded || !calendarAvailable || !!status?.calendarReason || status?.calendarAccess !== "granted";
  const recipients = grants.length === 1 ? state.bots.find(b => b.id === grants[0].botId)?.name || "one bot" : grants.length + " bots";
  const message = !online ? (host.state === "revoked" ? "Pair again to enroll." : "Waiting to reconnect to " + host.name + ".")
    : !status ? "Checking this computer…"
    : !allowed ? (status.reason || "Ask the owner to allow device enrollment.")
    : status.paused ? "Calendar requests paused."
    : active ? "Calendar requests from " + recipients + " on " + host.name + "."
    : enrolled ? "Enrolled with " + host.name + ". No Calendar requests allowed."
    : "Set up this computer with " + host.name + "?";
  const hide = () => { later.add(host.id); dismiss(true); };
  const close = () => { setOpen(false); setReviewAI(false); if (!configured) hide(); };
  const disconnect = async () => {
    if (!await dialogs.ask({
      title: "Disconnect this device?",
      body: "Stop Calendar requests from " + host.name + " and remove this enrollment. The pairing stays in place." +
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
  if (!settings && !open && !configured && (!online || !allowed || dismissed || enrolled && !calendarAvailable && !calendarUpdate)) return null;
  return <>
    {settings ? (
      <Group title="This computer">
        <ValueRow label="Device enrollment" help={error && !configured ? error : message} value={manage} />
      </Group>
    ) : (
      <div className="host-banner local-device" role="status" aria-label="Device enrollment" data-state={active && online ? "sharing" : "setup"}>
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
          <Group footer={active ? "Review every addition on this Mac. Pause requests here or in the menu bar."
            : !enrolled ? "Registration gives no bot access. On macOS 14 or later, you can choose which bots may ask to add events."
            : !calendarAvailable && !calendarUpdate && !reviewNeeded ? status?.calendarReason || "Adding events requires Calendar support on macOS 14 or later."
            : undefined}>
            <ValueRow label={state.remote?.localName || "This computer"} help={message} value={
              !enrolled ? <button type="button" className="set-button primary" disabled={busy || !online || !allowed} onClick={() => void run({ op: "enroll" })}>Enroll</button>
              : canPause ? pause : status?.paused && <button type="button" className="set-button" disabled={busy || !online || !allowed || resumeBlocked || !!error} onClick={() => void run({ op: "resume", revision: status.revision })}>Resume</button>
            } />
          </Group>
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          {enrolled && online && reviewNeeded && (
            <Group>
              <ValueRow label="AI sharing" help="Review what your AI providers can receive before allowing Calendar requests." value={
                <button type="button" className="set-button" aria-expanded={reviewAI} disabled={busy} onClick={() => setReviewAI(!reviewAI)}>Review AI sharing</button>
              } />
              {reviewAI && <div className="consent-settings">
                <AIConsentBody current={state.settings.aiSharing} done={() => { setReviewAI(false); void run({ op: "status" }); }} />
              </div>}
            </Group>
          )}
          {enrolled && calendarUpdate && <Group>
            {isMember ? <ValueRow label="Calendar" value={"Ask the owner to update " + host.name + "."} />
              : <UpdateHost name={host.name} hostId={host.id} what="allow Calendar requests on this Mac" />}
          </Group>}
          {status && (configured || (enrolled && calendarAvailable)) && (
            <CalendarRequests host={host} state={state} status={status} ask={dialogs.ask} busy={busy} run={run}
              canRequest={!busy && online && !!allowed && !error && !!calendarAvailable && !status.calendarReason && !reviewNeeded} />
          )}
          {enrolled && status?.thisMac && (
            <Group title={"Mac apps from " + host.name} footer="Enrollment leaves these apps private. Their local settings and phone drafts are separate.">
              <ValueRow label="Mail" help="No access to email or updates about new or changed mail." value="Unavailable" />
              <ValueRow label="Messages" help="No access to conversations, sending or new-message alerts." value="Unavailable" />
            </Group>
          )}
          <button className="set-link" type="button" disabled={busy} onClick={() => void run({ op: "status" })}>{busy ? "Checking…" : "Check again"}</button>
        </div>
      </Sheet>
    )}
    {dialogs.node}
  </>;
}

function CalendarRequests({ host, state, status, busy, canRequest, run, ask }: {
  canRequest: boolean;
  host: Host; state: State; status: LocalDeviceStatus; busy: boolean; ask: ReturnType<typeof useAsk>["ask"]; run: (action: Action) => Promise<void>;
}) {
  const [chosen, choose] = useState(() => status.grants.length === 1 ? status.grants[0].botId : "");
  // Intersect the live roster with the host's current eligibility check. Selection grants nothing.
  const eligible = new Set(status.eligibleBots);
  const bots = state.bots.filter(b => !b.hidden && eligible.has(b.id));
  const bot = bots.find(b => b.id === chosen);
  const shared = status.grants.some(grant => grant.botId === bot?.id);
  const granted = status.calendarAccess === "granted";
  const revoke = async (botId: string, name: string) => {
    if (!await ask({
      title: "Revoke access for " + name + "?",
      body: name + " on " + host.name + " will no longer be able to request Calendar additions on this Mac. Other bots keep their settings.",
      confirm: "Revoke access", danger: true,
    })) return;
    await run({ op: "share", revision: status.revision, botId, scopes: [] });
  };
  return <>
    {status.grants.length > 0 && <Group title={status.paused ? "Paused bots" : "Bots allowed to ask"}>
      {status.grants.map(grant => {
        const name = bots.find(b => b.id === grant.botId)?.name || "Unavailable bot";
        return <ValueRow key={grant.botId} label={name} help="Calendar additions" value={
          <button type="button" className="set-button danger" aria-label={"Revoke access for " + name} disabled={busy}
            onClick={() => void revoke(grant.botId, name)}>Revoke</button>
        } />;
      })}
    </Group>}
    <Group title="Calendar requests" footer="Each request needs your approval on this Mac. Bots cannot read or edit existing events.">
      <ValueRow label="Calendar" help="Allow Botkins to add events to your default calendar. This gives no bot access." value={
        status.calendarReason || (granted ? "Adding events · Allowed"
          : <button type="button" className="set-button" disabled={!canRequest}
              onClick={() => void run({ op: "requestCalendar", revision: status.revision, confirmed: true })}>
              {status.calendarAccess === "denied" ? "Open Calendar settings" : "Allow adding events"}
            </button>)
      } />
      <Row label={"Bot on " + host.name} help={bots.length ? "Choose a bot to allow requests in your private chats." : "No eligible bots are available."}>
        {(id, describedBy) => <select id={id} aria-describedby={describedBy} value={bot?.id || ""}
          disabled={busy || !bots.length || status.paused} onChange={e => choose(e.target.value)}>
          <option value="">Choose a bot</option>
          {bots.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>}
      </Row>
      <ValueRow label={bot ? "Requests from " + bot.name : "Requests"} value={
        <button type="button" className="set-button" disabled={!canRequest || !granted || !bot || shared || status.paused}
          onClick={() => bot && void run({ op: "share", revision: status.revision, botId: bot.id, scopes: ["calendarCreate"] })}>
          {shared ? "Already allowed" : "Allow requests"}</button>
      } />
    </Group>
    <p className="set-foot">Change Calendar permissions in System Settings › Privacy &amp; Security.</p>
  </>;
}
