import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Bot as BotIcon, CalendarClock, ChevronRight, KeyRound, Layers, MailCheck, Monitor, ShieldCheck, ShieldOff } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { ComputerUseModes, computerUseHost, openSettingsPage } from "./ComputerUseModes";
import { globalAccess, grantOf, grantSummary, openBotPage } from "./access";
import { DeviceSimulatorsSection } from "./SimulatorSettings";
import { NavList, NavPage } from "./NavRows";
import { EmptyRow, Group, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import { useAsk } from "./Pages";
import { UpdateHost, needsUpdate } from "./UpdateHost";
import {
  SCOPE_OPTIONS,
  connectorShortLabel,
  formatOtpRemaining,
  hostOfOrigin,
  auditOutcomeLabel,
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
  { value: "headless", label: "Hidden" },
  { value: "visible", label: "Visible" },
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
  const dialogs = useAsk();
  const [status, setStatus] = useState<NativeBrowserStatus | null>(null);
  const [clearing, setClearing] = useState(false);
  const [clearNote, setClearNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (remote || !window.botkins?.nativeBrowserStatus) return;
    try {
      setStatus(await window.botkins.nativeBrowserStatus());
    } catch {
      // ignore on remote/older host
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
    const ok = await dialogs.ask({
      title: "Clear built-in browser data?",
      body: "This signs you out of sites in the built-in browser and deletes its cookies and site data. Your own browser is not touched.",
      confirm: "Clear data",
      danger: true,
    });
    if (!ok) return;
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

  const ready = enabled && status?.available;

  return (
    <section className="access-cua" aria-label="Built-in browser">
      <Group footer={ready ? "Public pages only. Private networks and downloads stay blocked." : undefined}>
        <SwitchRow
          label="Built-in browser"
          help="Bots in your chats browse public pages in a separate browser. A paired browser comes first."
          checked={enabled}
          onChange={(on) => void window.botkins.setPreferences({ nativeBrowser: on }).catch(() => {})}
        />
        {enabled && status && !status.available && (
          <div className="set-row">
            <p className="set-status error-text" role="status" title="A browser in another place can be named with BOTKINS_CHROMIUM_PATH">
              No Chrome, Chromium, Edge or Brave was found on this computer. Install one to use this.
            </p>
          </div>
        )}
        {ready && (
          <>
            {status.running && <ValueRow label="Status" value={`Running · ${status.tabs} ${status.tabs === 1 ? "tab" : "tabs"}`} />}
            <div className="set-row">
              <div className="set-label">
                <span className="set-name">Display</span>
                <small>Auto shows it on Screen when this computer can, and hides it otherwise.</small>
              </div>
              <div className="set-control">
                <div className="segmented set-choices" role="group" aria-label="Built-in browser display mode">
                  {NATIVE_DISPLAY_OPTIONS.map((opt) => (
                    <button key={opt.value} type="button" aria-pressed={displayMode === opt.value} onClick={() => void setDisplay(opt.value)}>
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <SwitchRow
              label="Keep cookies and logins"
              help="Kept inside Botkins. Your own browser is never touched."
              checked={persist}
              onChange={(on) => {
                setClearNote(null);
                void window.botkins.setPreferences({ nativeBrowserPersist: on }).catch(() => {});
              }}
            />
            <div className="set-row">
              <div className="set-label">
                <span className="set-name">Browser data</span>
                {clearNote && <small role="status">{clearNote}</small>}
              </div>
              <div className="set-control">
                <button type="button" className="set-button danger" onClick={() => void clearData()} disabled={clearing}>
                  {clearing ? "Clearing…" : "Clear browser data…"}
                </button>
              </div>
            </div>
          </>
        )}
      </Group>
      {dialogs.node}
    </section>
  );
}

/** `modes` (ComputerUseModes) shows under the switch while Computer use is on. */
export function ComputerUseSection({ enabled, remote, modes }: { enabled: boolean; remote?: boolean; modes?: ReactNode }) {
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (remote || !window.botkins?.computerUseStatus) return;
    try {
      setStatus(await window.botkins.computerUseStatus());
    } catch {
      // ignore on remote/older host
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

  const missing: { kind: "accessibility" | "screenRecording"; name: string; why: string }[] = [];
  if (enabled && status?.platform === "darwin") {
    if (!status.permissions.accessibility) missing.push({ kind: "accessibility", name: "Accessibility", why: "Bots need it to read app controls and to click and type." });
    if (!status.permissions.screenRecording) missing.push({ kind: "screenRecording", name: "Screen Recording", why: "Bots need it to see windows and the screen." });
  }

  return (
    <section className="access-cua" aria-label="Computer use">
      <Group>
        <SwitchRow
          label="Computer use on this computer"
          help="Bots in your chats can see and use apps on this computer."
          checked={enabled}
          onChange={(on) => void window.botkins.setPreferences({ computerUse: on }).catch(() => {})}
        />
        {enabled && status && !status.bundled && (
          <div className="set-row"><p className="set-status error-text" role="status">This build doesn't include computer use.</p></div>
        )}
        {missing.map((grant) => (
          <div className="set-row" key={grant.kind}>
            <div className="set-label">
              <span className="set-name">Needs {grant.name}</span>
              <small>{grant.why}</small>
            </div>
            <div className="set-control">
              <button type="button" className="set-button" aria-label={"Allow " + grant.name} onClick={() => void request(grant.kind)} disabled={busy}>Allow</button>
            </div>
          </div>
        ))}
        {enabled && status?.notes?.map((line) => (
          <div className="set-row" key={line}><small>{line}</small></div>
        ))}
      </Group>
      {enabled && modes}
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
            title={!allowed ? "More than the bot itself may do" : undefined}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** Settings › Permissions › Bot access: what every bot may reach, one row per subject, each opening its own list. */
export default function AccessSettings({ state, computer }: { state: State; /** Opens on This computer (the chat's Computer pane links there). */ computer?: boolean }) {
  const dialogs = useAsk();
  const everyone = globalAccess(state);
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
    // Codes run out and approvals change while another window is in front.
    const again = () => void loadSectionData(section);
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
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
      title: "Revoke this approval?",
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
      setNote(`Revoked ${grant.botName || grant.botId}'s approval for ${grant.recipient}.`);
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
      <NavPage back="Bot access" title="Bots" onBack={() => setSection(null)}>
        <div className="access-settings">
          <Group>
            <SwitchRow
              label="All bots can use every project"
              help={everyone ? undefined : "Off: choose on each bot's page."}
              checked={everyone}
              onChange={(on) => void window.botkins.setPreferences({ access: { allBots: on } }).catch(() => {})}
            />
          </Group>
          <Group>
            <ul className="edit-list access-bots" aria-label="Bots">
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
                        {!everyone && <small className={none ? "no-access" : ""}>{grantSummary(state, b)}</small>}
                      </span>
                      <ChevronRight size={15} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </Group>
        </div>
      </NavPage>
    );
  }

  if (section === "routines") {
    const activeRoutine = selectedId ? (routines ?? []).find((r) => r.id === selectedId) ?? null : null;
    if (activeRoutine) {
      return (
        <NavPage
          back="Flows"
          title={activeRoutine.name}
          onBack={() => setSelectedId(null)}
        >
          <div className="access-settings">
            {error && <p className="set-status error-text" role="alert">{error}</p>}
            <Group
              title="Connectors"
              footer={`A flow can do less than ${activeRoutine.botName}, never more.`}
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
        back="Bot access"
        title="Flows"
        onBack={() => {
          setSelectedId(null);
          setSection(null);
        }}
      >
        <div className="access-settings">
          {olderHost && <UpdateHost name={hostName} what="choose connectors for each flow" />}
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          {routines === null ? (
            <div className="perm-skeleton-list" aria-busy="true">
              <div className="perm-skeleton-row" />
              <div className="perm-skeleton-row" />
            </div>
          ) : !routines.length ? (
            <Group><EmptyRow>No flows yet</EmptyRow></Group>
          ) : (
            <Group>
              <NavList
                label="Flows"
                onOpen={(key) => setSelectedId(key)}
                items={routines.map((r) => ({
                  key: r.id,
                  leading: <CalendarClock size={16} aria-hidden="true" />,
                  title: r.name,
                  subtitle: r.botName + (r.overrideCount ? ` · ${r.overrideCount} narrowed` : " · Same as the bot"),
                }))}
              />
            </Group>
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
              title="Connectors"
              footer="Applies to every chat in this space. A bot can do less here, never more."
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
        back="Bot access"
        title="Spaces"
        onBack={() => {
          setSelectedId(null);
          setSection(null);
        }}
      >
        <div className="access-settings">
          {olderHost && <UpdateHost name={hostName} what="choose connectors for each space" />}
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          {spaces === null ? (
            <div className="perm-skeleton-list" aria-busy="true">
              <div className="perm-skeleton-row" />
              <div className="perm-skeleton-row" />
            </div>
          ) : !spaces.length ? (
            <Group><EmptyRow>No spaces yet</EmptyRow></Group>
          ) : (
            <Group>
              <NavList
                label="Spaces"
                onOpen={(key) => setSelectedId(key)}
                items={spaces.map((s) => ({
                  key: s.id,
                  leading: <Layers size={16} aria-hidden="true" />,
                  title: s.name,
                  subtitle: s.overrideCount ? `${s.overrideCount} narrowed` : "Same as the bot",
                }))}
              />
            </Group>
          )}
        </div>
      </NavPage>
    );
  }

  if (section === "recipients") {
    return (
      <NavPage
        back="Bot access"
        title="Recipients"
        onBack={() => setSection(null)}
      >
        <div className="access-settings">
          {olderHost && <UpdateHost name={hostName} what="manage recipients" />}
          {note && <p className="set-status" role="status">{note}</p>}
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          <Group
            footer="Unknown recipients and group chats always ask."
          >
            {recipients === null ? (
              <div className="perm-skeleton-list" aria-busy="true">
                <div className="perm-skeleton-row" />
                <div className="perm-skeleton-row" />
              </div>
            ) : !recipients.length ? (
              <EmptyRow>None. Choose Always allow on an email or iMessage approval to add one.</EmptyRow>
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
                      aria-label={`Revoke approval for ${g.recipient}`}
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
            <Group title="Activity" footer="Message content is never logged.">
              {recipientAudit.slice(0, 15).map((a) => (
                <div className="set-row int-item" key={a.id}>
                  <span className="int-glyph" aria-hidden="true">
                    {a.outcome === "denied" || a.outcome === "revoked" ? <ShieldOff size={14} /> : <ShieldCheck size={14} />}
                  </span>
                  <div className="set-label">
                    <span className="int-title">
                      <span className="set-name">{a.botName || a.botId}</span>
                      <span className="int-origin">{a.recipient}</span>
                      <span className="set-pill">{auditOutcomeLabel(a.outcome)}</span>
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
        back="Bot access"
        title="Verification codes"
        onBack={() => setSection(null)}
      >
        <div className="access-settings">
          {olderHost && <UpdateHost name={hostName} what="show codes in use" />}
          {note && <p className="set-status" role="status">{note}</p>}
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          <Group
            footer="Kept in memory only and wiped after one use. The digits are never shown."
          >
            {codes === null ? (
              <div className="perm-skeleton-list" aria-busy="true">
                <div className="perm-skeleton-row" />
              </div>
            ) : !codes.length ? (
              <EmptyRow>None right now.</EmptyRow>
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
      <NavPage back="Bot access" title="Computer use and simulators" onBack={() => setSection(null)}>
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
      {olderHost && <UpdateHost name={hostName} what="show what bots may do" />}
      {error && <p className="set-status error-text" role="alert">{error}</p>}
      <Group>
        <NavList
          label="Bot access"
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
      </Group>
      <Group>
        <NavList
          label="Computer controls"
          onOpen={() => setSection("computer")}
          items={[
            {
              key: "computer",
              leading: <Monitor size={16} aria-hidden="true" />,
              title: "Computer use and simulators",
              subtitle: [
                state.settings.computerUse ? (state.settings.realtimeComputerUse ? "Computer use on · Real-time" : "Computer use on") : "Computer use off",
                state.settings.deviceSimulators ? "Simulators on" : "Simulators off",
              ].join(" · "),
            },
          ]}
        />
      </Group>
    </div>
  );
}
