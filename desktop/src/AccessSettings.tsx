import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { Bot as BotIcon, CalendarClock, ChevronRight, Globe, KeyRound, Layers, MailCheck, Monitor, RefreshCw, ShieldCheck, ShieldOff } from "lucide-react";
import { Switch } from "glisse";
import { BotAvatar } from "./Avatar";
import { ComputerUseModes, computerUseHost, openSettingsPage } from "./ComputerUseModes";
import { globalAccess, grantOf, grantSummary, openBotPage } from "./access";
import { DeviceSimulatorsSection } from "./SimulatorSettings";
import { NavList, NavPage } from "./NavRows";
import { Group, errorText } from "./SettingsRows";
import { useAsk } from "./Pages";
import { UpdateHost, needsUpdate } from "./UpdateHost";
import {
  SCOPE_OPTIONS,
  connectorShortLabel,
  formatOtpRemaining,
  hostOfOrigin,
  permissionsRows,
  recipientChannelLabel,
  routineCapNote,
  scopeOptionAllowed,
  type ConnectorScopeLevel,
  type OtpHandleMeta,
  type PermissionsOverview,
  type PermissionsSectionId,
  type RecipientAuditEntry,
  type RecipientGrant,
  type RoutineScopeSummary,
  type SpaceScopeSummary,
} from "./shared/permissions";
import type { ComputerUseStatus, NativeBrowserStatus, State } from "./types";
import "./records.css";
import "./access.css";

const NATIVE_DISPLAY_OPTIONS: { value: "auto" | "visible" | "headless"; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "visible", label: "Visible" },
  { value: "headless", label: "Hidden" },
];

export function NativeBrowserSection({
  remote = false,
  enabled,
  displayMode = "auto",
  persist = true,
}: {
  enabled: boolean;
  remote?: boolean;
  displayMode?: "auto" | "visible" | "headless";
  persist?: boolean;
}) {
  const id = useId();
  const persistId = useId();
  const [status, setStatus] = useState<NativeBrowserStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearNote, setClearNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (remote || !window.botkins?.nativeBrowserStatus) return;
    setBusy(true);
    try {
      setStatus(await window.botkins.nativeBrowserStatus());
    } catch {
      // ignore on remote/older host
    } finally {
      setBusy(false);
    }
  }, [remote]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled, displayMode, persist, refresh]);

  const setDisplay = async (next: "auto" | "visible" | "headless") => {
    if (next === displayMode) return;
    setClearNote(null);
    await window.botkins.setPreferences({ nativeBrowserDisplay: next }).catch(() => {});
    void refresh();
  };

  const clearData = async () => {
    if (!window.botkins?.clearNativeBrowserProfile || clearing) return;
    if (typeof window.confirm === "function" && !window.confirm("Clear built-in browser cookies, logins, and site data?")) {
      return;
    }
    setClearing(true);
    setClearNote(null);
    try {
      await window.botkins.clearNativeBrowserProfile();
      setClearNote("Built-in browser data cleared.");
      await refresh();
    } catch {
      setClearNote("Could not clear built-in browser data.");
    } finally {
      setClearing(false);
    }
  };

  const activeVisible = status ? status.visible : displayMode === "visible";
  const activePersistent = status ? status.persistent : persist;

  return (
    <section className="access-cua" aria-label="Built-in browser">
      <div className="switch-row">
        <label htmlFor={id}>
          <strong>Built-in browser on this computer</strong>
          <small>
            Allow interactive owner-chat bots to browse public web pages in an isolated Chromium
            instance (paired browser extensions still take precedence).
          </small>
        </label>
        <Switch
          id={id}
          aria-label="Built-in browser on this computer"
          checked={enabled}
          onCheckedChange={(on) =>
            void window.botkins.setPreferences({ nativeBrowser: on }).catch(() => {})
          }
        />
      </div>

      {enabled && status && (
        <div className="access-cua-card">
          <div className="access-cua-head">
            <span className="access-cua-title">
              <Globe size={14} />
              <strong>Isolated Chromium engine</strong>
            </span>
            <button type="button" className="ghost-btn" onClick={() => void refresh()} disabled={busy}>
              <RefreshCw size={12} /> Refresh
            </button>
          </div>
          {!status.available ? (
            <p className="access-cua-warn">
              No Chrome, Chromium, Edge, or Brave executable was found on this computer. Install one
              or set BOTKINS_CHROMIUM_PATH.
            </p>
          ) : (
            <>
              <div className="access-cua-notes">
                <p className="access-cua-note">
                  {status.running
                    ? `Running with ${status.tabs} ${status.tabs === 1 ? "tab" : "tabs"} open, ${activeVisible ? "shown on Screen" : "hidden"}, ${activePersistent ? "keeping sign-ins" : "forgetting sign-ins when it closes"}.`
                    : `Ready. It opens when a bot needs it, ${activeVisible ? "shown on Screen" : "hidden"}, ${activePersistent ? "keeping sign-ins" : "forgetting sign-ins when it closes"}.`}
                </p>
                <p className="access-cua-note">
                  Public http(s) pages only. Private networks, downloads, and Chromium password-save prompts stay blocked.
                </p>
              </div>

              <div className="access-cua-perms">
                <div className="access-cua-perm-row">
                  <span>
                    <strong>Display mode</strong>
                    <small>Auto shows the browser on Screen when this computer has one to show it on, and keeps it hidden otherwise.</small>
                  </span>
                  <div className="segmented set-choices" role="group" aria-label="Built-in browser display mode">
                    {NATIVE_DISPLAY_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={displayMode === opt.value}
                        onClick={() => void setDisplay(opt.value)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="access-cua-perm-row">
                  <label htmlFor={persistId} className="access-cua-label">
                    <strong>Keep cookies and logins</strong>
                    <small>Kept inside Botkins. Your own browser is never touched.</small>
                  </label>
                  <Switch
                    id={persistId}
                    aria-label="Keep cookies and logins"
                    checked={persist}
                    onCheckedChange={(on) => {
                      setClearNote(null);
                      void window.botkins.setPreferences({ nativeBrowserPersist: on }).catch(() => {});
                    }}
                  />
                </div>

                <div className="access-cua-perm-row">
                  <span>
                    <strong>Built-in browser data</strong>
                    <small>{clearNote ?? "Sign out of sites and clear cookies stored by Botkins."}</small>
                  </span>
                  <button
                    type="button"
                    className="ghost-btn"
                    onClick={() => void clearData()}
                    disabled={clearing}
                  >
                    {clearing ? "Clearing…" : "Clear built-in browser data"}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

/** `modes` (ComputerUseModes) shows under the switch while Computer use is on. */
export function ComputerUseSection({ enabled, remote, modes }: { enabled: boolean; remote?: boolean; modes?: ReactNode }) {
  const id = useId();
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (remote || !window.botkins?.computerUseStatus) return;
    setBusy(true);
    try {
      setStatus(await window.botkins.computerUseStatus());
    } catch {
      // ignore on remote/older host
    } finally {
      setBusy(false);
    }
  }, [remote]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled, refresh]);

  const request = async (kind: "accessibility" | "screenRecording") => {
    if (!window.botkins?.requestComputerUsePermission) return;
    setBusy(true);
    try {
      setStatus(await window.botkins.requestComputerUsePermission(kind));
    } catch {
      // ignore
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="access-cua" aria-label="Computer use">
      <div className="switch-row">
        <label htmlFor={id}>
          <strong>Computer use on this computer</strong>
          <small>Allow owner-chat bots to inspect and interact with native apps.</small>
        </label>
        <Switch
          id={id}
          aria-label="Computer use on this computer"
          checked={enabled}
          onCheckedChange={(on) => void window.botkins.setPreferences({ computerUse: on }).catch(() => {})}
        />
      </div>

      {enabled && modes}

      {enabled && status && (
        <div className="access-cua-card">
          <div className="access-cua-head">
            <span className="access-cua-title">
              <Monitor size={14} />
              <strong>System permissions &amp; driver</strong>
            </span>
            <button type="button" className="ghost-btn" onClick={() => void refresh()} disabled={busy}>
              <RefreshCw size={12} /> Refresh
            </button>
          </div>

          {!status.bundled && (
            <p className="access-cua-warn">
              The bundled CUA driver is not present in this build.
            </p>
          )}

          {status.platform === "darwin" && (
            <div className="access-cua-perms">
              <div className="access-cua-perm-row">
                <span>
                  <strong>Accessibility</strong>
                  <small>Read app controls and send background input.</small>
                </span>
                {status.permissions.accessibility ? (
                  <span className="primary-badge"><ShieldCheck size={12} /> Granted</span>
                ) : (
                  <button type="button" onClick={() => void request("accessibility")} disabled={busy}>
                    Grant Accessibility
                  </button>
                )}
              </div>
              <div className="access-cua-perm-row">
                <span>
                  <strong>Screen Recording</strong>
                  <small>Window snapshots and live screen preview.</small>
                </span>
                {status.permissions.screenRecording ? (
                  <span className="primary-badge"><ShieldCheck size={12} /> Granted</span>
                ) : (
                  <button type="button" onClick={() => void request("screenRecording")} disabled={busy}>
                    Grant Screen Recording
                  </button>
                )}
              </div>
            </div>
          )}

          {status.notes?.length > 0 && (
            <div className="access-cua-notes">
              {status.notes.map((line, idx) => (
                <p key={idx} className="access-cua-note">{line}</p>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const SECTION_ICONS: Record<PermissionsSectionId, typeof BotIcon> = {
  bots: BotIcon,
  routines: CalendarClock,
  spaces: Layers,
  recipients: MailCheck,
  codes: KeyRound,
};

function formatAuditTime(ms: number | null | undefined): string {
  if (!ms) return "Never";
  try {
    return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  } catch {
    return "Recently";
  }
}

function ScopeSegmentControl({
  value,
  maxLevel,
  disabled,
  label,
  onChange,
}: {
  value: ConnectorScopeLevel;
  maxLevel?: "off" | "read" | "write";
  disabled?: boolean;
  label: string;
  onChange: (next: ConnectorScopeLevel) => void;
}) {
  return (
    <div className="perm-seg" role="radiogroup" aria-label={`${label} scope`}>
      {SCOPE_OPTIONS.map((opt) => {
        const active = value === opt.value;
        const allowed = scopeOptionAllowed(opt.value, maxLevel);
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            className={"perm-seg-btn" + (active ? " active" : "")}
            disabled={disabled || !allowed}
            title={!allowed ? "Routines cannot widen access beyond their bot's policy." : undefined}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** Settings › Safety › Permissions: grouped overview (Bots, Routines, Spaces, Recipients, Codes) with one-tap drill-downs. */
export default function AccessSettings({ state, computer }: { state: State; /** Opens on This computer (the chat's Computer pane links there). */ computer?: boolean }) {
  const allId = useId();
  const dialogs = useAsk();
  const everyone = globalAccess(state);
  const projects = state.projects?.length ?? 0;
  const hostName = "this computer";

  const [section, setSection] = useState<PermissionsSectionId | "computer" | null>(computer ? "computer" : null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [overview, setOverview] = useState<PermissionsOverview | null>(null);
  const [routines, setRoutines] = useState<RoutineScopeSummary[] | null>(null);
  const [spaces, setSpaces] = useState<SpaceScopeSummary[] | null>(null);
  const [recipients, setRecipients] = useState<RecipientGrant[] | null>(null);
  const [recipientAudit, setRecipientAudit] = useState<RecipientAuditEntry[] | null>(null);
  const [codes, setCodes] = useState<OtpHandleMeta[] | null>(null);
  const [busyKey, setBusyKey] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [olderHost, setOlderHost] = useState(false);

  const loadOverview = useCallback(async () => {
    try {
      if (!window.botkins?.permissionsOverview) {
        setOlderHost(true);
        return;
      }
      const data = await window.botkins.permissionsOverview();
      setOverview(data);
      setOlderHost(false);
    } catch (e) {
      const msg = errorText(e);
      if (needsUpdate(msg)) setOlderHost(true);
      else setError(msg);
    }
  }, []);

  const loadSectionData = useCallback(
    async (target: PermissionsSectionId | "computer" | null) => {
      if (!target || target === "bots" || target === "computer") return;
      setError("");
      try {
        if (target === "routines") {
          const res = (await window.botkins.routineToolScopes()) as { routines: RoutineScopeSummary[] };
          setRoutines(res?.routines ?? []);
        } else if (target === "spaces") {
          const res = (await window.botkins.spaceToolScopes()) as { spaces: SpaceScopeSummary[] };
          setSpaces(res?.spaces ?? []);
        } else if (target === "recipients") {
          const [list, audit] = await Promise.all([
            window.botkins.recipientGrants(),
            window.botkins.recipientAudit({ limit: 30 }).catch(() => []),
          ]);
          setRecipients(list ?? []);
          setRecipientAudit(audit ?? []);
        } else if (target === "codes") {
          const list = await window.botkins.otpHandles();
          setCodes(list ?? []);
        }
      } catch (e) {
        const msg = errorText(e);
        if (needsUpdate(msg)) setOlderHost(true);
        else setError(msg);
      }
    },
    [],
  );

  useEffect(() => {
    void loadOverview();
  }, [loadOverview, state.bots.length, state.chats.length, state.spaces?.length, state.settings.access?.allBots]);

  useEffect(() => {
    void loadSectionData(section);
  }, [section, loadSectionData]);

  const setRoutineScope = async (routineId: string, connectorId: string, level: ConnectorScopeLevel) => {
    const key = `r:${routineId}:${connectorId}`;
    setBusyKey(key);
    setError("");
    setNote("");
    try {
      const updated = await window.botkins.setRoutineToolScope(routineId, connectorId, level);
      setRoutines((prev) => (prev ? prev.map((r) => (r.id === updated.id ? updated : r)) : [updated]));
      void loadOverview();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyKey("");
    }
  };

  const setSpaceScope = async (spaceId: string, connectorId: string, level: ConnectorScopeLevel) => {
    const key = `s:${spaceId}:${connectorId}`;
    setBusyKey(key);
    setError("");
    setNote("");
    try {
      const updated = await window.botkins.setSpaceToolScope(spaceId, connectorId, level);
      setSpaces((prev) => (prev ? prev.map((s) => (s.id === updated.id ? updated : s)) : [updated]));
      void loadOverview();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyKey("");
    }
  };

  const revokeRecipient = async (grant: RecipientGrant) => {
    const ok = await dialogs.ask({
      title: "Revoke standing recipient approval?",
      body: `${grant.botName || grant.botId} will ask before sending ${recipientChannelLabel(grant.channel)} messages to ${grant.recipient}.`,
      confirm: "Revoke",
      danger: true,
    });
    if (!ok) return;
    setBusyKey(`rcpt:${grant.id}`);
    setError("");
    setNote("");
    try {
      await window.botkins.revokeRecipientGrant(grant.id);
      setNote(`Revoked standing approval for ${grant.recipient}.`);
      await loadSectionData("recipients");
      void loadOverview();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyKey("");
    }
  };

  const discardCode = async (item: OtpHandleMeta) => {
    const ok = await dialogs.ask({
      title: "Discard verification code?",
      body: `The protected code for ${hostOfOrigin(item.origin)} will be wiped from memory immediately.`,
      confirm: "Discard",
      danger: true,
    });
    if (!ok) return;
    setBusyKey(`otp:${item.id}`);
    setError("");
    setNote("");
    try {
      await window.botkins.revokeOtpHandle(item.id);
      setNote(`Discarded verification code for ${hostOfOrigin(item.origin)}.`);
      await loadSectionData("codes");
      void loadOverview();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyKey("");
    }
  };

  if (section === "bots") {
    return (
      <NavPage back="Permissions" title="Bots" onBack={() => setSection(null)}>
        <div className="access-settings">
          <div className="switch-row">
            <label htmlFor={allId}>
              <strong>All bots can use every project</strong>
              <small>
                {everyone ? "Any bot can access any project." : "Managed per bot on each bot's page."}
              </small>
            </label>
            <Switch
              id={allId}
              aria-label="All bots can use every project"
              checked={everyone}
              onCheckedChange={(on) => void window.botkins.setPreferences({ access: { allBots: on } }).catch(() => {})}
            />
          </div>
          <section className="access-overview" aria-label="Bots">
            <div className="access-overview-head">
              <strong>Bot access &amp; tools</strong>
              <small>
                {state.bots.length} {state.bots.length === 1 ? "bot" : "bots"} · {projects} {projects === 1 ? "project" : "projects"}
              </small>
            </div>
            <ul className="edit-list">
              {state.bots.map((b) => {
                const g = grantOf(b);
                const none = !everyone && !g.all && !g.projects.length;
                return (
                  <li key={b.id}>
                    <button
                      type="button"
                      className="access-bot"
                      onClick={() => openBotPage(b.id)}
                      aria-label={b.name + ": " + grantSummary(state, b) + ". Open bot page"}
                    >
                      <BotAvatar bot={b} size={30} />
                      <span className="grow">
                        <strong>{b.name}</strong>
                        <small className={none ? "no-access" : ""}>
                          {everyone ? "All projects · Open bot tools & credentials" : grantSummary(state, b)}
                        </small>
                      </span>
                      {(everyone || g.all) && (
                        <span className="primary-badge">
                          <ShieldCheck size={12} /> All
                        </span>
                      )}
                      <ChevronRight size={15} />
                    </button>
                  </li>
                );
              })}
            </ul>
            <small className="access-foot">Select a bot to manage its project access, tools, and credentials.</small>
          </section>
        </div>
      </NavPage>
    );
  }

  if (section === "routines") {
    const activeRoutine = selectedId ? (routines ?? []).find((r) => r.id === selectedId) ?? null : null;
    if (activeRoutine) {
      return (
        <NavPage
          back="Routines"
          title={activeRoutine.name}
          onBack={() => setSelectedId(null)}
        >
          <div className="access-settings">
            {error && <p className="set-status error-text" role="alert">{error}</p>}
            <Group
              title={`Connector scopes (${activeRoutine.botName})`}
              footer="Routines can only narrow their bot's access, never widen it. Options above this bot's policy are disabled."
            >
              {activeRoutine.connectors.map((c) => {
                const capNote = routineCapNote(c.maxLevel);
                return (
                  <div className="set-row perm-scope-row" key={c.id}>
                    <div className="set-label">
                      <span className="set-name">{c.label}</span>
                      <small>{capNote || connectorShortLabel(c.id)}</small>
                    </div>
                    <ScopeSegmentControl
                      value={c.scope}
                      maxLevel={c.maxLevel}
                      disabled={busyKey === `r:${activeRoutine.id}:${c.id}`}
                      label={c.label}
                      onChange={(next) => void setRoutineScope(activeRoutine.id, c.id, next)}
                    />
                  </div>
                );
              })}
            </Group>
          </div>
        </NavPage>
      );
    }
    return (
      <NavPage
        back="Permissions"
        title="Routines"
        onBack={() => {
          setSelectedId(null);
          setSection(null);
        }}
      >
        <div className="access-settings">
          {olderHost && <UpdateHost name={hostName} what="manage routine connector scopes" />}
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          {routines === null ? (
            <div className="perm-skeleton-list" aria-busy="true">
              <div className="perm-skeleton-row" />
              <div className="perm-skeleton-row" />
            </div>
          ) : !routines.length ? (
            <div className="int-empty">
              <span className="int-empty-icon" aria-hidden="true"><CalendarClock size={20} /></span>
              <strong>No routines yet</strong>
              <p>Create a routine to narrow which connectors it can use when running on a schedule.</p>
            </div>
          ) : (
            <NavList
              label="Routines"
              onOpen={(key) => setSelectedId(key)}
              items={routines.map((r) => ({
                key: r.id,
                leading: <CalendarClock size={16} aria-hidden="true" />,
                title: r.name,
                subtitle: `${r.botName}${r.overrideCount ? ` · ${r.overrideCount} narrowed` : " · Inheriting bot access"}`,
                count: r.overrideCount || undefined,
                countLabel: "narrowed connectors",
              }))}
            />
          )}
        </div>
      </NavPage>
    );
  }

  if (section === "spaces") {
    const activeSpace = selectedId ? (spaces ?? []).find((s) => s.id === selectedId) ?? null : null;
    if (activeSpace) {
      return (
        <NavPage
          back="Spaces"
          title={activeSpace.name}
          onBack={() => setSelectedId(null)}
        >
          <div className="access-settings">
            {error && <p className="set-status error-text" role="alert">{error}</p>}
            <Group
              title="Connector scopes"
              footer="Applied at dispatch for every chat and panel run in this Space. Scopes narrow bot access and never widen it."
            >
              {activeSpace.connectors.map((c) => (
                <div className="set-row perm-scope-row" key={c.id}>
                  <div className="set-label">
                    <span className="set-name">{c.label}</span>
                    <small>{connectorShortLabel(c.id)}</small>
                  </div>
                  <ScopeSegmentControl
                    value={c.scope}
                    disabled={busyKey === `s:${activeSpace.id}:${c.id}`}
                    label={c.label}
                    onChange={(next) => void setSpaceScope(activeSpace.id, c.id, next)}
                  />
                </div>
              ))}
            </Group>
          </div>
        </NavPage>
      );
    }
    return (
      <NavPage
        back="Permissions"
        title="Spaces"
        onBack={() => {
          setSelectedId(null);
          setSection(null);
        }}
      >
        <div className="access-settings">
          {olderHost && <UpdateHost name={hostName} what="manage Space connector scopes" />}
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          {spaces === null ? (
            <div className="perm-skeleton-list" aria-busy="true">
              <div className="perm-skeleton-row" />
              <div className="perm-skeleton-row" />
            </div>
          ) : !spaces.length ? (
            <div className="int-empty">
              <span className="int-empty-icon" aria-hidden="true"><Layers size={20} /></span>
              <strong>No Spaces found</strong>
              <p>Spaces appear here once created.</p>
            </div>
          ) : (
            <NavList
              label="Spaces"
              onOpen={(key) => setSelectedId(key)}
              items={spaces.map((s) => ({
                key: s.id,
                leading: <Layers size={16} aria-hidden="true" />,
                title: s.name,
                subtitle: s.overrideCount ? `${s.overrideCount} narrowed` : "Inheriting bot access",
                count: s.overrideCount || undefined,
                countLabel: "narrowed connectors",
              }))}
            />
          )}
        </div>
      </NavPage>
    );
  }

  if (section === "recipients") {
    return (
      <NavPage
        back="Permissions"
        title="Recipients"
        onBack={() => setSection(null)}
      >
        <div className="access-settings">
          {olderHost && <UpdateHost name={hostName} what="manage standing recipient approvals" />}
          {note && <p className="set-status" role="status">{note}</p>}
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          <Group
            title="Standing recipient approvals"
            footer="Exact single-recipient grants for private owner chats. Unknown recipients and group chats always ask."
            actions={
              <button type="button" className="set-button" onClick={() => void loadSectionData("recipients")}>
                <RefreshCw size={14} aria-hidden="true" />
                Refresh
              </button>
            }
          >
            {recipients === null ? (
              <div className="perm-skeleton-list" aria-busy="true">
                <div className="perm-skeleton-row" />
                <div className="perm-skeleton-row" />
              </div>
            ) : !recipients.length ? (
              <div className="int-empty">
                <span className="int-empty-icon" aria-hidden="true"><MailCheck size={20} /></span>
                <strong>No standing recipient approvals</strong>
                <p>Choose “Always allow for …” when approving an email or iMessage send.</p>
              </div>
            ) : (
              recipients.map((g) => (
                <div className="set-row int-item" key={g.id}>
                  <span className="int-glyph" aria-hidden="true"><ShieldCheck size={14} /></span>
                  <div className="set-label">
                    <span className="int-title">
                      <span className="set-name">{g.botName || g.botId}</span>
                      <span className="int-origin">{g.recipient}</span>
                      <span className="set-pill ok">{recipientChannelLabel(g.channel)}</span>
                    </span>
                    <small className="int-line">
                      {connectorShortLabel(g.connector)}
                      {g.account ? ` · ${g.account}` : ""} · Last used: {formatAuditTime(g.lastUsedAt)}
                    </small>
                  </div>
                  <div className="set-control int-trailing">
                    <button
                      type="button"
                      className="set-button scred-small danger"
                      disabled={busyKey === `rcpt:${g.id}`}
                      aria-label={`Revoke standing approval for ${g.recipient}`}
                      onClick={() => void revokeRecipient(g)}
                    >
                      Revoke
                    </button>
                  </div>
                </div>
              ))
            )}
          </Group>
          {!!recipientAudit?.length && (
            <Group title="Recent outbound approvals" footer="Message content is never logged.">
              {recipientAudit.slice(0, 15).map((a) => (
                <div className="set-row int-item" key={a.id}>
                  <span className="int-glyph" aria-hidden="true">
                    {a.outcome === "denied" || a.outcome === "revoked" ? <ShieldOff size={14} /> : <ShieldCheck size={14} />}
                  </span>
                  <div className="set-label">
                    <span className="int-title">
                      <span className="set-name">{a.botName || a.botId}</span>
                      <span className="int-origin">{a.recipient}</span>
                      <span className="set-pill">{a.outcome}</span>
                    </span>
                    <small className="int-line">
                      {connectorShortLabel(a.connector)} · {formatAuditTime(a.at)}
                    </small>
                  </div>
                </div>
              ))}
            </Group>
          )}
        </div>
      </NavPage>
    );
  }

  if (section === "codes") {
    return (
      <NavPage
        back="Permissions"
        title="Codes"
        onBack={() => setSection(null)}
      >
        <div className="access-settings">
          {olderHost && <UpdateHost name={hostName} what="inspect active verification code handles" />}
          {note && <p className="set-status" role="status">{note}</p>}
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          <Group
            title="Active verification codes"
            footer="Codes stay in memory only, expire automatically, and are wiped immediately after one approved fill. Digits are never shown or stored."
            actions={
              <button type="button" className="set-button" onClick={() => void loadSectionData("codes")}>
                <RefreshCw size={14} aria-hidden="true" />
                Refresh
              </button>
            }
          >
            {codes === null ? (
              <div className="perm-skeleton-list" aria-busy="true">
                <div className="perm-skeleton-row" />
              </div>
            ) : !codes.length ? (
              <div className="int-empty">
                <span className="int-empty-icon" aria-hidden="true"><KeyRound size={20} /></span>
                <strong>No active verification codes</strong>
                <p>When a bot retrieves a protected one-time code for a site or checkout, its handle appears here until used or expired.</p>
              </div>
            ) : (
              codes.map((c) => (
                <div className="set-row int-item" key={c.id}>
                  <span className="int-glyph" aria-hidden="true"><KeyRound size={14} /></span>
                  <div className="set-label">
                    <span className="int-title">
                      <span className="set-name">{hostOfOrigin(c.origin)}</span>
                      <span className="int-origin">{c.botName || c.botId}</span>
                      <span className="set-pill ok">{formatOtpRemaining(c.expiresAt)}</span>
                    </span>
                    <small className="int-line">
                      {connectorShortLabel(c.source)}
                      {c.sender ? ` · ${c.sender}` : ""}
                    </small>
                  </div>
                  <div className="set-control int-trailing">
                    <button
                      type="button"
                      className="set-button scred-small danger"
                      disabled={busyKey === `otp:${c.id}`}
                      aria-label={`Discard verification code for ${hostOfOrigin(c.origin)}`}
                      onClick={() => void discardCode(c)}
                    >
                      Discard
                    </button>
                  </div>
                </div>
              ))
            )}
          </Group>
        </div>
      </NavPage>
    );
  }

  if (section === "computer") {
    return (
      <NavPage back="Permissions" title="This computer" onBack={() => setSection(null)}>
        <div className="access-settings">
          <ComputerUseSection enabled={state.settings.computerUse === true} remote={!!state.remote?.using} modes={
            <ComputerUseModes settings={state.settings} host={computerUseHost(state)} openDefaults={openSettingsPage("Default models")} openDecision={openSettingsPage("Decision")} />
          } />
          <DeviceSimulatorsSection
            enabled={state.settings.deviceSimulators === true}
            agentControl={state.settings.deviceSimulatorAgentControl === true}
          />
        </div>
      </NavPage>
    );
  }

  const rows = permissionsRows(overview);
  return (
    <div className="access-settings">
      {olderHost && <UpdateHost name={hostName} what="use the unified Permissions screen" />}
      {error && <p className="set-status error-text" role="alert">{error}</p>}
      <NavList
        label="Permissions"
        onOpen={(key) => {
          setSelectedId(null);
          setSection(key as PermissionsSectionId);
        }}
        items={rows.map((row) => {
          const Icon = SECTION_ICONS[row.id];
          return {
            key: row.id,
            leading: <Icon size={16} aria-hidden="true" />,
            title: row.title,
            subtitle: row.subtitle,
            count: row.count,
            countLabel: row.title.toLowerCase(),
          };
        })}
      />
      <NavList
        label="Computer controls"
        onOpen={() => setSection("computer")}
        items={[
          {
            key: "computer",
            leading: <Monitor size={16} aria-hidden="true" />,
            title: "This computer",
            subtitle: [
              state.settings.computerUse ? (state.settings.realtimeComputerUse ? "Computer use on · Real-time" : "Computer use on") : "Computer use off",
              state.settings.deviceSimulators ? "Simulators on" : "Simulators off",
            ].join(" · "),
          },
        ]}
      />
    </div>
  );
}
