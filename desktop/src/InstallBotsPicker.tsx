import { useId, useState } from "react";
import { Search } from "lucide-react";
import { parseScopedBotId } from "./botRowOrder";
import { settingsHostId, settingsState } from "./settingsHost";
import { Group } from "./SettingsRows";
import { memberTeam, teamCan } from "./teamAccess";
import { UpdateHost } from "./UpdateHost";
import type { InstallBotsScope, State } from "./types";
import "./integrations.css";

/** Capability advertised by hosts that require an explicit bot selection when adding skills or tools. */
export const INSTALL_BOTS_CAP = "install-bots-v1";

/** Unselected until the person picks "All bots" or one or more bots; empty never means all. */
export type InstallBotsSelection = InstallBotsScope | null;

export type InstallTarget = ReturnType<typeof resolveInstallTarget>;

/** Settings keeps scoped entity IDs. Installation takes the selected computer's own IDs. */
export function resolveInstallTarget(state: State) {
  const hostId = settingsHostId(state);
  const scoped = settingsState(state);
  const remoteHost = hostId === "local" ? null : scoped?.remote?.using;
  const offline = hostId !== "local" && remoteHost?.state !== "online";
  const needsUpdate = !!remoteHost && !offline && !remoteHost.capabilities.includes(INSTALL_BOTS_CAP);
  const member = scoped && memberTeam(scoped);
  const isMember = Boolean(remoteHost?.member || member);
  const roleBots = member?.me.role.bots;
  const canView = !!scoped && (!isMember || teamCan(scoped, "agents", "view"));
  const allowAll = canView && (!isMember || roleBots === "all");
  const bots = (canView ? scoped.bots : []).flatMap(bot => {
    const id = parseScopedBotId(bot.id)?.rawId ?? bot.id;
    return allowAll || roleBots?.includes(id) ? [{ id, name: bot.name }] : [];
  });
  return {
    hostId,
    hostName: remoteHost?.name ?? "The selected computer",
    remoteHost,
    offline,
    supported: !offline && !needsUpdate,
    needsUpdate,
    isMember,
    allowAll,
    bots,
    targetState: scoped ?? state,
  };
}

export function validInstallBots(selection: InstallBotsSelection, target: InstallTarget): InstallBotsScope | null {
  if (!target.supported || !selection?.length) return null;
  if (selection === "all") return target.allowAll ? "all" : null;
  const allowed = new Set(target.bots.map((bot) => bot.id));
  return selection.every(id => allowed.has(id)) ? selection : null;
}

export function InstallBotsPicker({
  target,
  value,
  onChange,
  disabled = false,
  what = "choose which bots get new skills and tools",
  grouped = false,
}: {
  target: InstallTarget;
  value: InstallBotsSelection;
  onChange: (next: InstallBotsSelection) => void;
  disabled?: boolean;
  what?: string;
  grouped?: boolean;
}) {
  const [query, setQuery] = useState("");
  const headingId = useId();

  if (target.offline) {
    const notice = (
      <div className="set-row" role="status">
        <div className="set-label">
          <span className="set-name">{target.hostName} is offline</span>
          <small>Wait for {target.hostName} to connect before installing.</small>
        </div>
      </div>
    );
    return grouped ? <Group title="Use for">{notice}</Group> : <div className="install-bots-card">{notice}</div>;
  }

  if (target.needsUpdate && target.remoteHost) {
    const update = <UpdateHost name={target.remoteHost.name} hostId={target.remoteHost.id} what={what} />;
    return grouped ? <Group title="Use for">{update}</Group> : <div className="install-bots-card">{update}</div>;
  }

  const allSelected = target.allowAll && value === "all";
  const selectedIds = Array.isArray(value) ? value : [];
  const q = query.trim().toLowerCase();
  const shownBots = q ? target.bots.filter((bot) => bot.name.toLowerCase().includes(q)) : target.bots;

  function toggleBot(id: string, checked: boolean) {
    const next = checked ? [...selectedIds, id] : selectedIds.filter(item => item !== id);
    onChange(next.length > 0 ? next : null);
  }

  const helper = !target.allowAll
    ? "Only bots available to your role are shown."
    : !allSelected && selectedIds.length === 0
      ? "Choose All bots or specific bots."
      : undefined;

  const content = (
    <div className="install-bots-list" role="group" aria-labelledby={headingId}>
      {selectedIds.some(id => !target.bots.some(bot => bot.id === id)) && (
        <div className="set-status error-text" role="alert">
          A selected bot is no longer available. <button type="button" className="set-button" disabled={disabled} onClick={() => onChange(null)}>Clear selection</button>
        </div>
      )}
      {target.allowAll && (
        <label className="install-bots-row install-bots-all">
          <input
            type="checkbox"
            checked={allSelected}
            disabled={disabled}
            onChange={(e) => onChange(e.target.checked ? "all" : null)}
          />
          <span className="install-bots-copy">
            <span className="install-bots-name">All bots</span>
            <small>Includes new bots</small>
          </span>
        </label>
      )}
      {!allSelected && (
        <>
          {target.bots.length > 8 && (
            <div className="install-bots-search-row">
              <label className="int-filter compact install-bots-search">
                <Search size={13} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Filter bots"
                  placeholder="Filter bots"
                  value={query}
                  disabled={disabled}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
            </div>
          )}
          {target.bots.length === 0 ? (
            <div className="install-bots-empty">
              <small>
                {target.allowAll
                  ? "No bots yet. Choose All bots to include bots you add later."
                  : "No bots are available to your role."}
              </small>
            </div>
          ) : shownBots.length === 0 ? (
            <div className="install-bots-empty">
              <small>No bots match “{query.trim()}”.</small>
            </div>
          ) : (
            shownBots.map((bot) => (
              <label className="install-bots-row" key={bot.id}>
                <input
                  type="checkbox"
                  checked={selectedIds.includes(bot.id)}
                  disabled={disabled}
                  onChange={(e) => toggleBot(bot.id, e.target.checked)}
                />
                <span className="install-bots-copy">
                  <span className="install-bots-name">{bot.name}</span>
                </span>
              </label>
            ))
          )}
        </>
      )}
    </div>
  );

  if (grouped) {
    return (
      <section className="set-group install-bots-group">
        <h3 id={headingId}>Use for</h3>
        <div className="set-card">{content}</div>
        {helper && <p className="set-foot">{helper}</p>}
      </section>
    );
  }

  return (
    <div className="int-field install-bots-field">
      <span className="int-field-label" id={headingId}>
        Use for
      </span>
      <div className="install-bots-card">{content}</div>
      {helper && <small className="int-hint">{helper}</small>}
    </div>
  );
}
