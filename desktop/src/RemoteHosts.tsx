// Using another computer's Botkins from this window (desktop/remotehosts.mjs): the switcher in the
// side menu, the line across the top that says whose bots these are, the main window's state while
// that computer can't be reached, the pairing and team join forms (also used by the first-run
// steps, src/SetupChoice.tsx) and the list on Settings › Computers.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Check, ChevronRight, Eye, Layers, Monitor, MonitorSmartphone, MoreHorizontal, Pencil, Plus, QrCode, Trash2, UserPlus, Users } from "lucide-react";
import type { ProfileHost, RemoteHost, State, TeamJoinState, TeamJoinTarget } from "./types";
import { Switch } from "glisse";
import { Group, SwitchRow, errorText } from "./SettingsRows";
// Types only: chats read this file for a computer's name, and don't need the pages.
import type { MenuItem, useMenu } from "./Pages";
import { plural } from "./wikiModel";
import "./remotehosts.css";

const api = window.botkins;
const STATES: Record<string, string> = { connecting: "Connecting…", online: "Connected", offline: "Can't be reached", revoked: "No longer paired", idle: "" };
const said = (e: unknown) => errorText(e);
const memberLabel = (team?: string) => (team ? "Member of " + team : "");
/** A paired computer by its name; a team by the team's name. */
const rowName = (host: RemoteHost) => (host.member && host.team) || host.name;
/** The rename form's id for this computer's own row. */
const LOCAL_ID = "local";

/** How a host in use is doing, in a few words. How it is reached (direct or relay) is on its own page in Settings › Computers. */
export function hostLine(using: NonNullable<State["remote"]>["using"]) {
  if (!using) return "";
  if (using.state === "online") return "Connected";
  return STATES[using.state] ?? "";
}

function pairedLabel(addedAt?: string | number | null): string {
  if (!addedAt) return "";
  const date = new Date(addedAt);
  if (Number.isNaN(date.getTime())) return "";
  return "Paired " + date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** A quiet tag showing which computer an item belongs to when operating all computers in one view. */
export function HostChip({ name, local }: { name?: string; local?: boolean }) {
  if (!name) return null;
  return (
    <span className={"host-chip" + (local ? " local" : "")} title={"On " + name}>
      {name}
    </span>
  );
}

/** The line across the top while another computer is in use, or when an included unified host is offline/revoked. */
export function HostBanner({ state, pairAgain }: { state: State; pairAgain: () => void }) {
  const using = state.remote?.using;
  const unified = state.remote?.unified === true;
  const unifiedHosts = state.remote?.unifiedHosts ?? [];
  const [busy, setBusy] = useState(false);
  const paused = state.remote?.hosts?.find(host => host.pausedUpload);
  const uploadId = paused?.pausedUpload;
  if (paused && uploadId) return (
    <div className="host-banner" data-state="connecting" role="status" aria-label="Upload paused">
      <MonitorSmartphone size={15} aria-hidden="true" />
      <span className="host-banner-text">Upload paused until a direct connection to <strong>{paused.name}</strong> returns.</span>
      <button type="button" className="secondary" onClick={() => void api.cancelPausedUpload(uploadId).catch(e => window.alert(said(e)))}>Cancel upload</button>
    </div>
  );
  if (unified) {
    const troubled = unifiedHosts.filter((h) => !h.local && h.state !== "online");
    if (!troubled.length) return null;
    const revoked = troubled.some((h) => h.state === "revoked");
    const names = troubled.map((h) => h.name).join(", ");
    return (
      <div className="host-banner" data-state={revoked ? "revoked" : "offline"} role="status" aria-label="Connected computers status">
        <Layers size={15} aria-hidden="true" />
        <span className="host-banner-text">
          {revoked ? (
            <>
              <strong>{names}</strong> no longer knows this computer. Pair again to include its bots.
            </>
          ) : (
            <>
              <strong>{names}</strong> {troubled.length === 1 ? "is" : "are"} currently offline or connecting. Other computers remain available.
            </>
          )}
        </span>
        <button type="button" className="secondary" onClick={pairAgain}>
          Manage computers
        </button>
      </div>
    );
  }
  // Settings › Computers says which computer is in use and switches it. The line across the top is
  // for trouble only.
  if (!using || using.state === "online") return null;
  const back = () => {
    setBusy(true);
    void api.useRemoteHost(null).finally(() => setBusy(false));
  };
  return (
    <div className="host-banner" data-state={using.state} role="status" aria-label="Computer in use">
      <MonitorSmartphone size={15} aria-hidden="true" />
      <span className="host-banner-text">
        {using.state === "revoked" ? (
          <>
            <strong>{using.name}</strong> no longer knows this computer. Pair again to use it.
          </>
        ) : using.state === "offline" ? (
          <>
            <strong>{using.name}</strong> can't be reached. Botkins keeps trying; what you see may be out of date.
          </>
        ) : (
          <>
            Using <strong>{using.name}</strong>
            <span className="host-banner-state"> · {using.member ? memberLabel(using.team) : hostLine(using)}</span>
          </>
        )}
      </span>
      {using.state === "revoked" && (
        <button type="button" className="secondary" onClick={pairAgain}>
          Pair again
        </button>
      )}
      <button type="button" className="secondary" disabled={busy} onClick={back}>
        Use this computer
      </button>
    </div>
  );
}

/**
 * The main window while the computer in use has sent nothing yet: it can't be reached, a different
 * computer answered at its address, or it no longer knows this one. Shown in place of the page, so
 * nothing (a first bot, a chat) is sent to a computer that isn't there; Settings still switches computers.
 */
export function HostUnreachable({ state, pairAgain }: { state: State; pairAgain: () => void }) {
  const using = state.remote?.using;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!using) return null;
  const go = (id: string | null) => {
    setBusy(true);
    setError("");
    // Choosing the computer in use again makes it try again at once (desktop/remotehosts.mjs `use`).
    void api
      .useRemoteHost(id)
      .catch((e) => setError(said(e)))
      .finally(() => setBusy(false));
  };
  const connecting = using.state === "connecting" || using.state === "idle";
  return (
    <div className="content host-down" data-state={using.state}>
      <div className="host-down-card" role="status" aria-label="Computer in use">
        <span className="host-row-glyph computer" aria-hidden="true">
          <MonitorSmartphone size={22} />
        </span>
        <h1>{connecting ? "Connecting to " + using.name + "…" : using.state === "revoked" ? using.name + " no longer knows this computer" : using.name + " can't be reached"}</h1>
        <p>
          {connecting
            ? "Its bots and chats appear here once it answers."
            : using.state === "revoked"
              ? "Pair again to use it."
              : "It may be off, asleep or on another network. Botkins keeps trying."}
        </p>
        <div className="host-down-actions">
          <button type="button" className="set-button primary" disabled={busy} onClick={() => go(null)}>
            Use this computer instead
          </button>
          {using.state === "revoked" ? (
            <button type="button" className="set-button" onClick={pairAgain}>
              Pair again
            </button>
          ) : (
            !connecting && (
              <button type="button" className="set-button" disabled={busy} onClick={() => go(using.id)}>
                Try again
              </button>
            )
          )}
        </div>
        {error && (
          <small className="host-error" role="alert">
            {error}
          </small>
        )}
      </div>
    </div>
  );
}

/**
 * Pairing with another computer: its pairing link, or its address and code. `paired` runs with
 * the new pairing and may say what happens next in its own words; a failure in it shows inline too.
 */
export function PairForm({ paired }: { paired: (host: { id: string; name: string }) => Promise<string | void> | string | void }) {
  const [link, setLink] = useState("");
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  // Nearly always one paste: the address and code are one step away.
  const [byCode, setByCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const ready = !!link.trim() || (!!address.trim() && !!code.trim());
  const pair = async () => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const host = await api.pairRemoteHost(link.trim() ? { link: link.trim() } : { address: address.trim(), code: code.trim() });
      setLink("");
      setAddress("");
      setCode("");
      setNote((await paired(host)) || "");
    } catch (e) {
      setError(said(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="host-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !busy) void pair();
      }}
    >
      <label className="host-form-label" htmlFor="host-pair-link">
        Pairing link
      </label>
      <div className="host-form-line">
        <input id="host-pair-link" aria-label="Pairing link" placeholder="Paste the link" value={link} spellCheck={false} autoComplete="off" onChange={(e) => setLink(e.target.value)} />
        <button type="submit" className="set-button primary" disabled={!ready || busy}>
          {busy ? "Connecting…" : "Connect"}
        </button>
      </div>
      {byCode ? (
        <div className="host-form-line">
          <input aria-label="Address of the other computer" placeholder="Address, like 192.168.1.20" value={address} spellCheck={false} autoComplete="off" disabled={!!link.trim()} onChange={(e) => setAddress(e.target.value)} />
          <input aria-label="Pairing code" placeholder="Code" value={code} spellCheck={false} autoComplete="off" disabled={!!link.trim()} onChange={(e) => setCode(e.target.value)} />
        </div>
      ) : (
        <button type="button" className="set-link host-form-more" onClick={() => setByCode(true)}>
          Use an address and code
        </button>
      )}
      <small className="host-form-help">
        On the other computer, open Settings › Phone and choose Pair a phone. On a server, run <code>botkins pair</code>.
      </small>
      {error && (
        <small className="host-error" role="alert">
          {error}
        </small>
      )}
      {note && <small role="status">{note}</small>}
    </form>
  );
}

/**
 * Joining a team with the invite code or link its owner sent: find the team, accept, then wait for
 * the owner's approval (checked every ten seconds while the window is visible, and on focus).
 * `approved` runs once with the team's host id when the owner lets this computer in.
 */
export function TeamJoin({ initialJoin, approved }: { initialJoin?: string; approved?: (hostId: string) => void }) {
  const [teamInput, setTeamInput] = useState("");
  const [teamTarget, setTeamTarget] = useState<TeamJoinTarget>();
  const [teamJoin, setTeamJoin] = useState<TeamJoinState>();
  const [teamBusy, setTeamBusy] = useState(false);
  const [teamError, setTeamError] = useState("");
  const showTeam = (next: TeamJoinState) => {
    setTeamJoin(next);
    setTeamError("");
  };
  const findTeam = async (input: string) => {
    setTeamBusy(true);
    setTeamError("");
    setTeamInput(input);
    try {
      setTeamTarget(await api.findTeamInvite(input));
    } catch (e) {
      const message = said(e);
      setTeamError(/expired|closed|ten-character|couldn't be opened/i.test(message) ? "This invite has expired or was used." : message);
    } finally {
      setTeamBusy(false);
    }
  };
  const acceptTeam = async () => {
    if (!teamTarget) return;
    setTeamBusy(true);
    setTeamError("");
    try {
      showTeam(await api.startTeamJoin(teamTarget));
    } catch (e) {
      setTeamError(said(e));
    } finally {
      setTeamBusy(false);
    }
  };
  const cancelTeam = async () => {
    if (teamJoin) await api.cancelTeamJoin(teamJoin.id).catch(() => {});
    setTeamJoin(undefined);
    setTeamTarget(undefined);
    setTeamInput("");
    setTeamError("");
  };
  const checkTeam = async () => {
    if (!teamJoin || !["pending", "offline"].includes(teamJoin.status)) return;
    try {
      showTeam(await api.checkTeamJoin(teamJoin.id));
    } catch (e) {
      setTeamError(said(e));
    }
  };
  useEffect(() => {
    if (initialJoin) void findTeam(initialJoin);
  }, [initialJoin]);
  useEffect(() => {
    let live = true;
    api
      .teamJoins()
      .then((items) => {
        if (live && items[0] && !teamJoin) showTeam(items[0]);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (!teamJoin || !["pending", "offline"].includes(teamJoin.status)) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void checkTeam();
    }, 10_000);
    const focus = () => {
      if (document.visibilityState === "visible") void checkTeam();
    };
    window.addEventListener("focus", focus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, [teamJoin?.id, teamJoin?.status]);
  // Once per approval: the id of an approved join is the team's host.
  const told = useRef("");
  useEffect(() => {
    if (teamJoin?.status !== "approved" || !approved || told.current === teamJoin.id) return;
    told.current = teamJoin.id;
    approved(teamJoin.id);
  }, [teamJoin?.id, teamJoin?.status]);
  return (
    <div className="host-team">
      {teamJoin?.status === "pending" || teamJoin?.status === "offline" ? (
        <div className="host-join-message" role="status">
          <strong>Request sent to the team owner.</strong>
          <small>Waiting for {teamJoin.team}.</small>
          {teamJoin.status === "offline" && <small>Can't reach {teamJoin.team} right now. Try again when the owner's computer is on.</small>}
          <div className="host-join-actions">
            <button type="button" className="set-button" disabled={teamBusy} onClick={() => void checkTeam()}>
              Check now
            </button>
            <button type="button" className="set-button" disabled={teamBusy} onClick={() => void cancelTeam()}>
              Cancel
            </button>
          </div>
        </div>
      ) : teamJoin?.status === "approved" ? (
        <div className="host-join-message" role="status">
          <strong>You're in. Welcome to {teamJoin.team}.</strong>
          {!approved && (
            <>
              <small>Press Use beside the team to switch to it.</small>
              <button type="button" className="set-button" onClick={() => void cancelTeam()}>
                Done
              </button>
            </>
          )}
        </div>
      ) : teamJoin?.status === "denied" ? (
        <div className="host-join-message" role="status">
          <strong>The owner didn't approve this request.</strong>
          <button type="button" className="set-button" onClick={() => void cancelTeam()}>
            Done
          </button>
        </div>
      ) : teamJoin?.status === "closed" ? (
        <div className="host-join-message" role="status">
          <strong>This invite has expired or was used.</strong>
          <button type="button" className="set-button" onClick={() => void cancelTeam()}>
            Try another
          </button>
        </div>
      ) : teamTarget ? (
        <div className="host-join-confirm" role="status">
          <strong>Join {teamTarget.name}?</strong>
          <div className="host-join-actions">
            <button type="button" className="set-button primary" disabled={teamBusy} onClick={() => void acceptTeam()}>
              Accept
            </button>
            <button type="button" className="set-button" disabled={teamBusy} onClick={() => void cancelTeam()}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <form
          className="host-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (teamInput.trim() && !teamBusy) void findTeam(teamInput);
          }}
        >
          <label className="host-form-label" htmlFor="host-team-code">
            Invite code or link
          </label>
          <div className="host-form-line">
            <input
              id="host-team-code"
              aria-label="Team invite code or link"
              placeholder="XXXXX-XXXXX or botkins://join?…"
              value={teamInput}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => {
                setTeamInput(e.target.value);
                setTeamError("");
              }}
            />
            <button type="submit" className="set-button primary" disabled={!teamInput.trim() || teamBusy}>
              {teamBusy ? "Finding…" : "Join with a code"}
            </button>
          </div>
          <small className="host-form-help">The owner sends it from Settings › Team › Invite.</small>
        </form>
      )}
      {teamError && (
        <small className="host-error" role="alert">
          {teamError}
        </small>
      )}
    </div>
  );
}

/** What a computer's own Botkins says, for its row (src/FleetSettings.tsx reads it). */
type FleetRow = { bots?: number; version?: string | null; badge?: ReactNode; error?: string };

/**
 * The list on Settings › Computers: this computer, each paired computer and each team this computer
 * is a member of, one row each. The row opens the computer's page; Use, one view and More are on it.
 * Then the one view, and the ways to add a computer, a device or a team. A team invite link opened
 * from outside lands on the join form.
 */
export function ComputersAndTeams({ state, menu, initialJoin, fleet, open, foot, pair }: {
  state: State;
  /** The page's shared menu, for each computer's More. */
  menu: ReturnType<typeof useMenu>;
  initialJoin?: string;
  fleet: (id: string) => FleetRow | undefined;
  /** Opens a computer's own page. */
  open: (id: string) => void;
  foot?: ReactNode;
  /** Pairing a new device, where a computer here can. */
  pair?: (close: () => void) => ReactNode;
}) {
  const hosts: RemoteHost[] = state.remote?.hosts ?? [];
  const profileHosts: ProfileHost[] = state.profile?.hosts ?? [];
  const using = state.remote?.using ?? null;
  const unified = state.remote?.unified === true;
  const unifiedEnabled = state.remote?.unifiedEnabled === true;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [adding, setAdding] = useState<"" | "computer" | "device" | "team">(initialJoin ? "team" : "");
  // A join request still waiting for its owner keeps the join form open.
  useEffect(() => {
    let live = true;
    api
      .teamJoins()
      .then((items) => live && items.length > 0 && setAdding((now) => now || "team"))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const run = async (action: () => Promise<unknown>, done = "") => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      await action();
      setNote(done);
    } catch (e) {
      setError(said(e));
    } finally {
      setBusy(false);
    }
  };
  // One rename form for this computer and each paired one; `save` answers the note to show.
  const renameForm = (id: string, label: string, save: (name: string) => Promise<string>) => (
    <form
      className="host-rename"
      onSubmit={(e) => {
        e.preventDefault();
        const name = renaming?.name.trim() ?? "";
        if (!name) return;
        void (async () => {
          setBusy(true);
          setError("");
          setNote("");
          try {
            setNote(await save(name));
            setRenaming(null);
          } catch (err) {
            setError(said(err));
          } finally {
            setBusy(false);
          }
        })();
      }}
    >
      <input aria-label={"Name for " + label} value={renaming?.name ?? ""} maxLength={60} autoFocus onChange={(e) => setRenaming({ id, name: e.target.value })} />
      <button type="submit" className="set-button" disabled={busy || !renaming?.name.trim()}>
        Save
      </button>
      <button type="button" className="set-button" onClick={() => setRenaming(null)}>
        Cancel
      </button>
    </form>
  );
  const localName = state.remote?.localName || "This computer";
  const localBots = unified ? state.bots.filter((b) => !b.hostId || b.hostId === "local").length : using ? undefined : state.bots.length;
  /** One computer or team. The name opens its page, and so does the rest of the row. */
  const row = ({ id, name, host, line, inUse, included, use, items, save }: {
    id: string;
    name: string;
    host?: RemoteHost;
    line: string[];
    inUse: boolean;
    /** Whether its bots are in the one view, or undefined for this computer, whose bots always are. */
    included?: boolean;
    use: () => Promise<unknown>;
    items: MenuItem[];
    save: (name: string) => Promise<string>;
  }) => {
    const known = fleet(id);
    // Its pairing can't be opened now, so there is nothing to use, rename or open until it is.
    const locked = host?.state === "locked";
    const Icon = host?.member ? Users : host ? MonitorSmartphone : Monitor;
    const trouble = !locked && host?.state && host.state !== "online" && host.state !== "idle" ? host.state : undefined;
    const rename: MenuItem = { label: "Rename", icon: Pencil, run: () => setRenaming({ id, name: host?.name ?? state.remote?.localName ?? "" }) };
    const choices = locked ? items.filter((item) => item !== "separator") : [...(unified ? [{ label: "Show only this", icon: Eye, run: () => void run(use) }] : []), rename, ...items];
    return (
      <div className={"set-row host-row" + (locked ? " locked" : "")} key={id}>
        <span className={"host-row-glyph " + (host?.member ? "team" : "computer")} aria-hidden="true">
          <Icon size={17} />
        </span>
        <div className="set-label">
          {renaming?.id === id ? (
            renameForm(id, host?.name ?? "this computer", save)
          ) : locked ? (
            <span className="set-name">{name}</span>
          ) : (
            <button type="button" className="host-open" aria-label={"Open " + name} onClick={() => open(id)}>
              {name}
            </button>
          )}
          <small className="int-line">
            {trouble && <span className="fleet-dot" data-state={trouble} aria-hidden="true" />}
            {[...line, trouble ? STATES[trouble]! : "", known?.bots === undefined ? "" : plural(known.bots, "bot"), known?.version ?? ""].filter(Boolean).join(" · ")}
          </small>
          {known?.error && <small className="host-error" role="alert">{known.error}</small>}
        </div>
        <div className="set-control">
          {known?.badge}
          {locked ? (
            <button type="button" className="set-button" disabled={busy} aria-label={"Try " + name + " again"} onClick={() => void run(() => api.setUnifiedHostIncluded(id, true))}>
              Try again
            </button>
          ) : unified ? (
            included === undefined ? (
              <span className="host-in-use">
                <Check size={15} aria-hidden="true" />
                Included
              </span>
            ) : (
              <Switch
                checked={included}
                disabled={busy}
                aria-label={"Include " + name + " in the one view"}
                onCheckedChange={(next: boolean) => void run(() => api.setUnifiedHostIncluded(id, next))}
              />
            )
          ) : hosts.length === 0 ? null : inUse ? (
            <span className="host-in-use">
              <Check size={15} aria-hidden="true" />
              In use
            </span>
          ) : (
            <button type="button" className="set-button" disabled={busy} aria-label={"Use " + (host ? name : "this computer")} onClick={() => void run(use)}>
              Use
            </button>
          )}
          {choices.length === 1 && !locked ? (
            <button type="button" className="set-button host-more-button" disabled={busy} aria-label={"Rename " + name} onClick={rename.run}>
              <Pencil size={15} aria-hidden="true" />
            </button>
          ) : (
            <button type="button" className="set-button host-more-button menu-button" disabled={busy} aria-label={"More for " + (host?.name ?? name)} aria-haspopup="menu" onClick={(e) => menu.show(e, "More for " + (host?.name ?? name), choices)}>
              <MoreHorizontal size={16} aria-hidden="true" />
            </button>
          )}
        </div>
        <ChevronRight className="set-chevron" size={16} aria-hidden="true" />
      </div>
    );
  };
  const paired = (host: RemoteHost) => {
    const name = rowName(host);
    const included = host.included !== false;
    return row({
      id: host.id,
      name,
      host,
      line: [
        host.member ? "Member" + (host.team && host.team !== host.name ? " · on " + host.name : "") : "",
        host.state === "locked" ? "Locked. Your keychain can't open this pairing right now." : unified && !included ? "Not in the one view" : "",
        !host.member && (!host.state || host.state === "idle") ? pairedLabel(host.addedAt) : "",
      ],
      inUse: host.current,
      included,
      use: () => api.useRemoteHost(host.id),
      items: [
        "separator",
        {
          label: host.member ? "Remove" : "Unpair",
          icon: Trash2,
          danger: true,
          run: () => {
            if (!window.confirm(host.member ? "Remove " + name + " from this computer?" : "Unpair " + host.name + "? Pair again to use it here.")) return;
            void run(() => api.forgetRemoteHost(host.id), host.member ? "Removed." : "Unpaired.");
          },
        },
      ],
      save: async (next) => {
        const result = await api.renameRemoteHost(host.id, next);
        return result?.synced ? "Renamed on every device." : "Renamed on this computer only.";
      },
    });
  };
  const profileRow = (host: ProfileHost) => (
    <div className="set-row host-row" key={"profile-" + host.serverId}>
      <span className={"host-row-glyph " + (host.member ? "team" : "computer")} aria-hidden="true">
        {host.member ? <Users size={17} /> : <MonitorSmartphone size={17} />}
      </span>
      <div className="set-label">
        <span className="set-name">{host.name}</span>
        <small className="int-line">{host.member ? "Team member · " : ""}Not connected</small>
      </div>
      <div className="set-control">
        <button type="button" className="set-button" disabled={busy} aria-label={"Connect " + host.name} onClick={() => void run(() => api.profileConnect(host.serverId), "Connected to " + host.name + ".")}>Connect</button>
      </div>
    </div>
  );
  const listedOnly = profileHosts.filter((host) => !hosts.some((item) => item.id === host.serverId));
  const adds = [
    { id: "computer", label: "Connect another computer", Icon: Plus },
    ...(pair ? [{ id: "device", label: "Pair a new device", Icon: QrCode } as const] : []),
    { id: "team", label: "Join a team", Icon: UserPlus },
  ] as const;
  return (
    <>
      <Group>
        {row({
          id: LOCAL_ID,
          name: localName,
          line: ["This computer", fleet(LOCAL_ID)?.bots === undefined && localBots !== undefined ? plural(localBots, "bot") : ""],
          inUse: !using,
          use: () => api.useRemoteHost(null),
          items: [],
          save: async (name) => {
            await api.renameLocalHost(name);
            return "Renamed on every device.";
          },
        })}
        {hosts.filter((host) => !host.member).map(paired)}
        {hosts.filter((host) => host.member).map(paired)}
      </Group>
      {foot}
      {(error || note) && (
        <small className={"host-note" + (error ? " host-error" : "")} role={error ? "alert" : "status"}>
          {error || note}
        </small>
      )}
      {listedOnly.length > 0 && <Group title="In your profile">{listedOnly.map(profileRow)}</Group>}
      {hosts.length > 0 && (
        <Group>
          <SwitchRow
            label="Operate all bots in one view"
            help="Combines bots and chats, and keeps every computer connected."
            checked={unifiedEnabled}
            disabled={busy}
            onChange={(next) => void run(() => api.setUnifiedHosts(next), next ? "All connected computers are now in one view." : "Switched back to single-computer view.")}
          />
        </Group>
      )}
      <div className="host-add">
        {adds.map(({ id, label, Icon }) => (
          <button key={id} type="button" className="set-button host-add-button" aria-expanded={adding === id} onClick={() => setAdding(adding === id ? "" : id)}>
            <Icon size={15} aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
      {adding === "computer" && (
        <div className="host-panel">
          <PairForm paired={(host) => "Paired with " + host.name + ". Press Use beside it to switch."} />
        </div>
      )}
      {adding === "device" && pair?.(() => setAdding(""))}
      {adding === "team" && (
        <div className="host-panel">
          <TeamJoin initialJoin={initialJoin} />
        </div>
      )}
      {menu.node}
    </>
  );
}
