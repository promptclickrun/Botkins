import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Switch } from "glisse";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { Group, Row, Sheet, SwitchRow, errorText } from "./SettingsRows";
import { LoadingGrid } from "./LoadingGrid";
import Skeleton from "./Skeleton";
import { needsUpdate, UpdateHost } from "./UpdateHost";
import { useAsk } from "./Pages";
import { when } from "./wikiModel";
import type { State } from "./types";
import {
  applyBotSelectorMode,
  auditActionLabel,
  botAccessSummary,
  buildSetupGuide,
  cloneExternalPolicy,
  countAccessibleBots,
  deliveryStatusBadge,
  threadActivity,
  activityLabel,
  diffPolicySummary,
  emptyExternalPolicy,
  EXTERNAL_AGENTS_CAPABILITY,
  EXTERNAL_BOT_GRANT_LABELS,
  EXTERNAL_BOT_GRANTS,
  clientOptions,
  supportedPickup,
  scheduledIntervals,
  EXTERNAL_CLOSED_CLIENT_NOTE,
  EXTERNAL_OWNER_BOUNDARY_NOTE,
  pickupOptions,
  EXTERNAL_RESOURCE_ACTION_LABELS,
  EXTERNAL_RESOURCE_KINDS,
  EXTERNAL_TEMPLATE_NOTES,
  INVITATION_EXPIRY_OPTIONS,
  isBotFullyDenied,
  isBotGrantAllowed,
  policyAsOverrides,
  policyBotMode,
  resourceEnabled,
  resourceSummary,
  revokeImpactText,
  setResourceGrant,
  toggleBotExplicitDeny,
  toggleBotGrant,
  toggleIncludeFutureBots,
  toggleResourceEnabled,
  toggleResourceId,
  type ExternalAgentDetail,
  type ExternalAgentsOverview,
  type ExternalBotGrant,
  type ExternalClientKind,
  type ExternalCreatedInvitation,
  type ExternalIssuedCredential,
  type ExternalPickupMode,
  type ExternalPolicy,
  type ExternalPrincipalSummary,
  type ExternalResourceCatalog,
  type ExternalResourceKind,
  type ExternalRole,
  type ExternalUiSelectorMode,
} from "./shared/externalAgents";

const api = window.botkins;

type Screen =
  | { kind: "directory" }
  | { kind: "revoked" }
  | { kind: "connect" }
  | { kind: "agent"; id: string; tab: AgentTab }
  | { kind: "role"; role: ExternalRole | null };

type AgentTab = "bots" | "resources" | "availability" | "setup" | "history";

const AGENT_TABS: { id: AgentTab; label: string }[] = [
  { id: "bots", label: "Bot access" },
  { id: "resources", label: "Resources" },
  { id: "availability", label: "Availability" },
  { id: "setup", label: "Setup" },
  { id: "history", label: "Access history" },
];

function agentMark(profile: { name?: string; emoji?: string }): string {
  if (profile.emoji) return profile.emoji;
  const ch = (profile.name ?? "").trim()[0];
  return ch ? ch.toUpperCase() : "A";
}

function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(() => true, () => false);
  }
  return Promise.resolve(false);
}

/** Settings › Team › External agents (Design A). Strictly owner-only; capability-gated for older hosts. */
export default function ExternalAgentsSettings({ state }: { state: State }) {
  const remote = state.remote?.using;
  const hostName = remote?.name || "This computer";
  const hostId = remote?.id;
  const offline = remote && remote.state !== "online";
  const supported = !remote || (!offline && remote.capabilities.includes(EXTERNAL_AGENTS_CAPABILITY));

  const [overview, setOverview] = useState<ExternalAgentsOverview>();
  const [loading, setLoading] = useState(supported);
  const [error, setError] = useState("");
  const [outdated, setOutdated] = useState(!supported);
  const [screen, setScreen] = useState<Screen>({ kind: "directory" });
  const [busy, setBusy] = useState(false);
  const seqRef = useRef(0);

  const loadOverview = useCallback(async () => {
    if (!supported) {
      setOutdated(true);
      setLoading(false);
      return;
    }
    const seq = ++seqRef.current;
    setError("");
    try {
      const data = await api.externalAgentsOverview();
      if (seq !== seqRef.current) return;
      setOverview(data);
      setOutdated(false);
    } catch (cause) {
      if (seq !== seqRef.current) return;
      const msg = errorText(cause);
      if (hostId && needsUpdate(msg)) setOutdated(true);
      else setError(msg);
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [hostId, supported]);

  useEffect(() => {
    setLoading(supported);
    setOutdated(!supported);
    setScreen({ kind: "directory" });
    void loadOverview();
    return () => {
      seqRef.current++;
    };
  }, [loadOverview, supported]);

  if (offline) return <p role="status">Reconnect to {remote.name} to check external agents.</p>;
  if (outdated && remote) {
    return <UpdateHost name={remote.name} hostId={remote.id} what="manage external agents from here" />;
  }
  if (loading && !overview) {
    return <Skeleton rows={4} label="Loading external agents" />;
  }
  if (!overview) {
    return (
      <div className="ext-section">
        {error ? (
          <p className="set-status error-text" role="alert">
            {error}
          </p>
        ) : (
          <LoadingGrid compact label="Loading external agents" />
        )}
      </div>
    );
  }

  return (
    <div className="ext-section">
      {screen.kind === "directory" && (
        <DirectoryView
          overview={overview}
          busy={busy}
          setBusy={setBusy}
          setError={setError}
          onOverview={setOverview}
          onConnect={() => setScreen({ kind: "connect" })}
          onOpenAgent={(id, tab = "bots") => setScreen({ kind: "agent", id, tab })}
          onOpenRevoked={() => setScreen({ kind: "revoked" })}
          onEditRole={(role) => setScreen({ kind: "role", role })}
          onRefresh={() => void loadOverview()}
        />
      )}
      {screen.kind === "revoked" && (
        <RevokedView
          principals={overview.principals.filter((p) => p.status === "revoked")}
          onBack={() => setScreen({ kind: "directory" })}
          onOpenAgent={(id) => setScreen({ kind: "agent", id, tab: "history" })}
        />
      )}
      {screen.kind === "connect" && (
        <ConnectWizard
          overview={overview}
          hostName={hostName}
          onCancel={() => {
            setScreen({ kind: "directory" });
            void loadOverview();
          }}
          onDone={() => {
            setScreen({ kind: "directory" });
            void loadOverview();
          }}
        />
      )}
      {screen.kind === "agent" && (
        <AgentDetailView
          principalId={screen.id}
          initialTab={screen.tab}
          overview={overview}
          hostName={hostName}
          onBack={() => {
            setScreen({ kind: "directory" });
            void loadOverview();
          }}
          onRevoked={(next) => {
            setOverview(next);
            setScreen({ kind: "directory" });
          }}
          onChanged={() => void loadOverview()}
        />
      )}
      {screen.kind === "role" && (
        <TemplateRoleEditor
          role={screen.role}
          resources={overview.resources}
          onBack={() => setScreen({ kind: "directory" })}
          onSaved={(roles) => {
            setOverview((curr) => (curr ? { ...curr, roles } : curr));
            setScreen({ kind: "directory" });
          }}
        />
      )}
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// ── 02 · Directory ──────────────────────────────────────────────────────────────────────────────

function DirectoryView({
  overview,
  busy,
  setBusy,
  setError,
  onOverview,
  onConnect,
  onOpenAgent,
  onOpenRevoked,
  onEditRole,
  onRefresh,
}: {
  overview: ExternalAgentsOverview;
  busy: boolean;
  setBusy: (on: boolean) => void;
  setError: (msg: string) => void;
  onOverview: (next: ExternalAgentsOverview) => void;
  onConnect: () => void;
  onOpenAgent: (id: string, tab?: AgentTab) => void;
  onOpenRevoked: () => void;
  onEditRole: (role: ExternalRole | null) => void;
  onRefresh: () => void;
}) {
  const dialogs = useAsk();
  const active = useMemo(() => overview.principals.filter((p) => p.status === "active"), [overview.principals]);
  const revoked = useMemo(() => overview.principals.filter((p) => p.status === "revoked"), [overview.principals]);
  const openInvites = useMemo(() => overview.invitations.filter((inv) => inv.state === "open"), [overview.invitations]);

  const run = async (work: () => Promise<void>) => {
    setError("");
    setBusy(true);
    try {
      await work();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Group
        title="External agents"
        aside={
          <button type="button" className="set-button" disabled={busy} onClick={onRefresh} aria-label="Refresh external agents">
            <RefreshCw size={13} aria-hidden="true" />
            Refresh
          </button>
        }
        footer="Each agent has a separate Inbox on this computer."
        actions={
          <button type="button" className="set-button primary" disabled={busy} onClick={onConnect}>
            <Plus size={14} aria-hidden="true" />
            Connect an agent
          </button>
        }
      >
        {active.length === 0 ? (
          <div className="set-row">
            <div className="set-label">
              <strong>No external agents connected</strong>
              <small>Connect an external CLI, MCP, SDK or A2A agent with a single-use invitation. New agents start with zero bot access until you pick bots.</small>
            </div>
          </div>
        ) : (
          active.map((agent) => {
            const badge = deliveryStatusBadge(agent.delivery);
            const botsText = agent.botCount === 1 ? "1 bot" : `${agent.botCount} bots`;
            const activityText = agent.delivery.webhooks > 0
              ? "Webhook registered"
              : agent.lastActivityAt
                 ? `Last change ${when(agent.lastActivityAt)}`
                : "No activity yet";
            return (
              <button
                key={agent.id}
                type="button"
                className="set-row ext-dir-row"
                onClick={() => onOpenAgent(agent.id, "bots")}
              >
                <span className="ext-avatar" aria-hidden="true">
                  {agentMark(agent.profile)}
                </span>
                <div className="set-label">
                  <span className="set-name">{agent.profile.name}</span>
                  <small>
                    {botsText} · {activityText}
                    {agent.delivery.queued > 0 ? ` · ${agent.delivery.queued} open` : ""}
                  </small>
                </div>
                <div className="set-control ext-dir-trail">
                  <span className={"ext-pill" + (badge.tone === "ok" ? " ok" : "")}>{badge.label}</span>
                  <ChevronRight size={15} className="ext-chev" aria-hidden="true" />
                </div>
              </button>
            );
          })
        )}
        <button type="button" className="set-row ext-dir-row" onClick={onOpenRevoked}>
          <div className="set-label">
            <span className="set-name">Revoked agents</span>
            <small>Past messages and access history stay on this computer.</small>
          </div>
          <div className="set-control ext-dir-trail">
            <span className="ext-count-label">{revoked.length}</span>
            <ChevronRight size={15} className="ext-chev" aria-hidden="true" />
          </div>
        </button>
      </Group>

      {openInvites.length > 0 && (
        <Group title="Pending invitations" footer="Single-use invitations expire automatically. Invitation codes are shown once on creation and never stored in plain text.">
          {openInvites.map((inv) => (
            <div className="set-row" key={inv.id}>
              <div className="set-label">
                <span className="set-name">{inv.note || inv.id}</span>
                <small>
                  {inv.roleName} · Expires {when(inv.expiresAt)}
                  {inv.setup?.client ? ` · ${inv.setup.client.toUpperCase()}` : ""}
                </small>
              </div>
              <div className="set-control">
                <button
                  type="button"
                  className="set-button danger"
                  disabled={busy}
                  onClick={() =>
                    void dialogs
                      .ask({
                        title: `Revoke invitation${inv.note ? ` for ${inv.note}` : ""}?`,
                        body: "This invitation code will stop working immediately.",
                        confirm: "Revoke invitation",
                        danger: true,
                      })
                      .then((yes) => {
                        if (!yes) return;
                        void run(async () => onOverview(await api.externalAgentRevokeInvitation(inv.id)));
                      })
                  }
                >
                  Revoke
                </button>
              </div>
            </div>
          ))}
        </Group>
      )}

      <Group
        title="Templates"
        footer="Built-in templates select zero bots by default. Save custom templates for repeatable external agent policies."
        actions={
          <button type="button" className="set-button" disabled={busy} onClick={() => onEditRole(null)}>
            <Plus size={14} aria-hidden="true" />
            New template
          </button>
        }
      >
        {overview.roles.map((role) => {
          const usedBy = overview.principals.filter((p) => p.roleId === role.id).length;
          return (
            <div className="set-row" key={role.id}>
              <div className="set-label">
                <span className="set-name">
                  {role.name}
                  {role.template && <span className="ext-pill ext-pill-inline">Built-in</span>}
                </span>
                <small>
                  {EXTERNAL_TEMPLATE_NOTES[role.id] ??
                    `${countAccessibleBots(role.policy, overview.resources.bots.map((b) => b.id))} bot(s) granted · ${usedBy} agent(s)`}
                </small>
              </div>
              <div className="set-control">
                {!role.template && (
                  <>
                    <button type="button" className="set-button" disabled={busy} onClick={() => onEditRole(role)}>
                      <Pencil size={13} aria-hidden="true" />
                      Edit
                    </button>
                    <button
                      type="button"
                      className="set-button danger"
                      disabled={busy || usedBy > 0}
                      title={usedBy > 0 ? "Reassign agents using this template before deleting it." : undefined}
                      onClick={() =>
                        void dialogs
                          .ask({
                            title: `Delete template “${role.name}”?`,
                            body: "This custom external agent template will be permanently removed.",
                            confirm: "Delete template",
                            danger: true,
                          })
                          .then((yes) => {
                            if (!yes) return;
                            void run(async () => {
                              const res = await api.externalAgentDeleteRole(role.id);
                              onOverview({ ...overview, roles: res.roles });
                            });
                          })
                      }
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      Delete
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </Group>
    </>
  );
}

// ── Revoked directory view ──────────────────────────────────────────────────────────────────────

function RevokedView({
  principals,
  onBack,
  onOpenAgent,
}: {
  principals: ExternalPrincipalSummary[];
  onBack: () => void;
  onOpenAgent: (id: string) => void;
}) {
  return (
    <div className="ext-stack">
      <button type="button" className="set-button ext-back" onClick={onBack}>
        <ChevronLeft size={14} aria-hidden="true" />
        External agents
      </button>
      <Group title="Revoked agents" footer="Revoked agents cannot authenticate, read their Inbox, or receive new requests. Reconnecting requires a new invitation.">
        {principals.length === 0 ? (
          <div className="set-row">
            <div className="set-label">
              <small>No revoked agents.</small>
            </div>
          </div>
        ) : (
          principals.map((agent) => (
            <button key={agent.id} type="button" className="set-row ext-dir-row" onClick={() => onOpenAgent(agent.id)}>
              <span className="ext-avatar ext-avatar-muted" aria-hidden="true">
                {agentMark(agent.profile)}
              </span>
              <div className="set-label">
                <span className="set-name">{agent.profile.name}</span>
                <small>Revoked {agent.revokedAt ? when(agent.revokedAt) : when(agent.updatedAt)}</small>
              </div>
              <div className="set-control ext-dir-trail">
                <span className="ext-pill danger">Revoked</span>
                <ChevronRight size={15} className="ext-chev" aria-hidden="true" />
              </div>
            </button>
          ))
        )}
      </Group>
    </div>
  );
}

// ── 03 · Connect + 06 · Setup (3-step wizard) ───────────────────────────────────────────────────

function ConnectWizard({
  overview,
  hostName,
  onCancel,
  onDone,
}: {
  overview: ExternalAgentsOverview;
  hostName: string;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [name, setName] = useState("");
  const [roleId, setRoleId] = useState(() => overview.roles.find((r) => r.id === "xt_messenger")?.id ?? overview.roles[0]?.id ?? "xt_messenger");
  const [client, setClient] = useState<ExternalClientKind>("cli");
  const [pickup, setPickup] = useState<ExternalPickupMode>("scheduled");
  const [intervalMinutes, setIntervalMinutes] = useState(10);
  const [ttlMs, setTtlMs] = useState(INVITATION_EXPIRY_OPTIONS[1]!.ms);
  const [policy, setPolicy] = useState<ExternalPolicy>(() => {
    const chosen = overview.roles.find((r) => r.id === "xt_messenger");
    return cloneExternalPolicy(chosen?.policy);
  });
  const [created, setCreated] = useState<ExternalCreatedInvitation>();
  const [revealCode, setRevealCode] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedGuide, setCopiedGuide] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameId = useId();
  const roleSelectId = useId();
  const expiryId = useId();

  // Clear one-time invitation code from memory on unmount.
  useEffect(() => {
    return () => {
      setCreated(undefined);
      setRevealCode(false);
    };
  }, []);

  const chooseRole = (nextId: string) => {
    setRoleId(nextId);
    const chosen = overview.roles.find((r) => r.id === nextId);
    if (chosen) setPolicy(cloneExternalPolicy(chosen.policy));
  };

  const createInvitation = async () => {
    setError("");
    setBusy(true);
    try {
      const result = await api.externalAgentCreateInvitation({
        roleId,
        overrides: policyAsOverrides(policy),
        ...(name.trim() ? { note: name.trim() } : {}),
        ttlMs,
        setup: {
          client,
          pickup,
          ...(pickup === "scheduled" ? { intervalMinutes } : {}),
        },
      });
      setCreated(result);
      setRevealCode(false);
      setStep(3);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const labelName = name.trim() || "External agent";
  const guide = useMemo(
    () =>
      buildSetupGuide({
        name: labelName,
        client,
        pickup,
        intervalMinutes,
        listener: overview.listener,
        hostName,
      }),
    [client, hostName, intervalMinutes, labelName, overview.listener, pickup],
  );

  return (
    <div className="ext-stack">
      <button type="button" className="set-button ext-back" onClick={step === 3 ? onDone : onCancel}>
        <ChevronLeft size={14} aria-hidden="true" />
        External agents
      </button>

      {step === 1 && (
        <Group
          title="Connect an agent"
          aside={<span className="ext-step-tag">1 of 3 · Identity, access, setup</span>}
          footer="This connects one agent without adding its computer as an owner."
          actions={
            <>
              <button type="button" className="set-button" onClick={onCancel}>
                Cancel
              </button>
              <button type="button" className="set-button primary" onClick={() => setStep(2)}>
                Choose bots
              </button>
            </>
          }
        >
          <div className="set-row">
            <div className="set-label">
              <label htmlFor={nameId}>Display name</label>
              <small>Shown on this invitation and in your setup guide.</small>
            </div>
            <div className="set-control">
              <input
                id={nameId}
                value={name}
                maxLength={120}
                placeholder="e.g. Juniper"
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          </div>

          <div className="set-row">
            <div className="set-label">
              <label htmlFor={roleSelectId}>Starting template</label>
              <small>{EXTERNAL_TEMPLATE_NOTES[roleId] ?? "Custom template policy. You can tailor bot and resource access next."}</small>
            </div>
            <div className="set-control">
              <select id={roleSelectId} value={roleId} onChange={(e) => chooseRole(e.target.value)}>
                {overview.roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="set-row stacked">
            <div className="set-label">
              <strong>Connection</strong>
              <small>Choose a supported client interface.</small>
            </div>
            <div className="ext-seg" role="radiogroup" aria-label="Connection interface">
              {clientOptions(overview.listener).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={client === opt.id}
                  className={client === opt.id ? "active" : ""}
                  onClick={() => {
                    setClient(opt.id);
                    setPickup(supportedPickup(opt.id, pickup, overview.listener));
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="set-row stacked">
            <div className="set-label">
              <strong>Pickup</strong>
              <small>How this client will read its Inbox.</small>
            </div>
            <div className="ext-radio-list" role="radiogroup" aria-label="Pickup mode">
              {pickupOptions(client, overview.listener).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={pickup === opt.id}
                  className={"ext-choice-row" + (pickup === opt.id ? " active" : "")}
                  onClick={() => setPickup(opt.id)}
                >
                  <div className="set-label">
                    <strong>{opt.label}</strong>
                    <small>{opt.connectHelp}</small>
                  </div>
                  {pickup === opt.id && <Check size={16} aria-hidden="true" />}
                </button>
              ))}
            </div>
          </div>

          {pickup === "scheduled" && (
            <Row label="Check cadence" help="Recommended interval for client polling scripts.">
              {(id) => (
                <select id={id} value={intervalMinutes} onChange={(e) => setIntervalMinutes(Number(e.target.value))}>
                  {scheduledIntervals().map(n => <option key={n} value={n}>Every {n} minutes</option>)}
                </select>
              )}
            </Row>
          )}

          <div className="set-row">
            <div className="set-label">
              <label htmlFor={expiryId}>Invitation expiry</label>
              <small>Single-use code; stops working once redeemed or expired.</small>
            </div>
            <div className="set-control">
              <select id={expiryId} value={ttlMs} onChange={(e) => setTtlMs(Number(e.target.value))}>
                {INVITATION_EXPIRY_OPTIONS.map((opt) => (
                  <option key={opt.ms} value={opt.ms}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </Group>
      )}

      {step === 2 && (
        <div className="ext-stack">
          <div className="ext-step-banner">
            <strong>Choose bot and resource access for {labelName}</strong>
            <span className="ext-step-tag">2 of 3 · Bot access & resources</span>
          </div>
          <BotAccessPolicyEditor
            agentName={labelName}
            policy={policy}
            bots={overview.resources.bots}
            onChange={setPolicy}
          />
          <ResourcesPolicyEditor
            agentName={labelName}
            policy={policy}
            resources={overview.resources}
            onChange={setPolicy}
          />
          <div className="ext-foot-actions">
            <button type="button" className="set-button" disabled={busy} onClick={() => setStep(1)}>
              Back
            </button>
            <button type="button" className="set-button primary" disabled={busy} onClick={() => void createInvitation()}>
              {busy ? "Creating invitation…" : "Create invitation"}
            </button>
          </div>
        </div>
      )}

      {step === 3 && created && (
        <Group
          title={`Set up ${labelName}`}
          aside={<span className="ext-step-tag">3 of 3 · Client instructions</span>}
          footer={guide.note}
          actions={
            <>
              <button
                type="button"
                className="set-button"
                onClick={() =>
                  void copyText(guide.copyText).then((ok) => {
                    if (ok) {
                      setCopiedGuide(true);
                      setTimeout(() => setCopiedGuide(false), 1800);
                    }
                  })
                }
              >
                {copiedGuide ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                {copiedGuide ? "Guide copied" : "Copy guide"}
              </button>
              <button type="button" className="set-button primary" onClick={onDone}>
                Done
              </button>
            </>
          }
        >
          <div className="set-row">
            <div className="set-label">
              <strong>{guide.headline}</strong>
              <small>
                {overview.listener.active
                  ? `Local Inbox listener active on 127.0.0.1:${overview.listener.port} (${overview.listener.discoveryPath}). Expose only over private HTTPS.`
                  : "External Inbox listener is off on this host. Set BOTKINS_EXTERNAL_PORT and expose over private HTTPS before enrolling."}
              </small>
            </div>
          </div>

          {guide.steps.map((item, idx) => (
            <div className="set-row" key={item.title}>
              <div className="set-label">
                <strong>{item.title}</strong>
                <small>{item.detail}</small>
              </div>
              {idx === 2 && (
                <div className="set-control">
                  <span className="ext-pill">Pending</span>
                </div>
              )}
            </div>
          ))}

          <div className="set-row stacked">
            <div className="set-label">
              <strong>Private invitation</strong>
              <small>Shown once. Botkins stores only a SHA-256 hash — save it privately or revoke and create a new invitation.</small>
            </div>
            <div className="ext-secret-box">
              {revealCode ? (
                <>
                  <code className="ext-secret-code">{created.code}</code>
                  <div className="ext-secret-actions">
                    <button
                      type="button"
                      className="set-button primary"
                      onClick={() =>
                        void copyText(created.code).then((ok) => {
                          if (ok) {
                            setCopiedCode(true);
                            setTimeout(() => setCopiedCode(false), 1800);
                          }
                        })
                      }
                    >
                      {copiedCode ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                      {copiedCode ? "Copied" : "Copy invitation"}
                    </button>
                    <button type="button" className="set-button" onClick={() => setRevealCode(false)}>
                      <EyeOff size={14} aria-hidden="true" />
                      Hide
                    </button>
                  </div>
                </>
              ) : (
                <button type="button" className="set-button primary" onClick={() => setRevealCode(true)}>
                  <Eye size={14} aria-hidden="true" />
                  Show private invitation
                </button>
              )}
            </div>
          </div>
        </Group>
      )}

      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// ── 01 · Bot access, 04 · Resources, 05 · Availability, 06 · Setup, 09 · Revoke ─────────────────

function AgentDetailView({
  principalId,
  initialTab,
  overview,
  hostName,
  onBack,
  onRevoked,
  onChanged,
}: {
  principalId: string;
  initialTab: AgentTab;
  overview: ExternalAgentsOverview;
  hostName: string;
  onBack: () => void;
  onRevoked: (next: ExternalAgentsOverview) => void;
  onChanged: () => void;
}) {
  const dialogs = useAsk();
  const [tab, setTab] = useState<AgentTab>(initialTab);
  const [detail, setDetail] = useState<ExternalAgentDetail>();
  const [draftPolicy, setDraftPolicy] = useState<ExternalPolicy>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [issuedToken, setIssuedToken] = useState<ExternalIssuedCredential>();
  const [revealToken, setRevealToken] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedGuide, setCopiedGuide] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [savedNote, setSavedNote] = useState("");
  const reqSeq = useRef(0);

  const loadDetail = useCallback(async () => {
    const seq = ++reqSeq.current;
    setError("");
    try {
      const next = await api.externalAgentDetail(principalId);
      if (seq !== reqSeq.current) return;
      setDetail(next);
      setDraftPolicy(cloneExternalPolicy(next.principal.effective));
      setReviewOpen(false);
    } catch (cause) {
      if (seq !== reqSeq.current) return;
      setError(errorText(cause));
    }
  }, [principalId]);

  useEffect(() => {
    setIssuedToken(undefined);
    setRevealToken(false);
    void loadDetail();
    return () => {
      reqSeq.current++;
    };
  }, [loadDetail]);

  if (!detail || !draftPolicy) {
    return (
      <div className="ext-stack">
        <button type="button" className="set-button ext-back" onClick={onBack}>
          <ChevronLeft size={14} aria-hidden="true" />
          External agents
        </button>
        {error ? <p className="set-status error-text" role="alert">{error}</p> : <LoadingGrid compact label="Loading agent details" />}
      </div>
    );
  }

  const { principal } = detail;
  const revoked = principal.status === "revoked";
  const diff = diffPolicySummary(principal.effective, draftPolicy, overview.resources.bots);
  const dirty = diff.length > 0;
  const badge = deliveryStatusBadge(principal.delivery);
  const impact = revokeImpactText(principal);
  const guide = buildSetupGuide({
    name: principal.profile.name,
    client: principal.delivery.client,
    pickup: principal.delivery.pickup,
    intervalMinutes: principal.delivery.intervalMinutes,
    listener: overview.listener,
    hostName,
  });

  const run = async (work: () => Promise<void>) => {
    setError("");
    setSavedNote("");
    setBusy(true);
    try {
      await work();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const savePolicy = () =>
    void run(async () => {
      const next = await api.externalAgentSetOverrides(principal.id, policyAsOverrides(draftPolicy));
      setDetail(next);
      setDraftPolicy(cloneExternalPolicy(next.principal.effective));
      setReviewOpen(false);
      setSavedNote("Access saved.");
      onChanged();
    });

  const changeRole = (roleId: string) =>
    void run(async () => {
      const next = await api.externalAgentSetRole(principal.id, roleId);
      setDetail(next);
      setDraftPolicy(cloneExternalPolicy(next.principal.effective));
      setSavedNote("Template updated.");
      onChanged();
    });

  const updateSetup = (patch: { client?: ExternalClientKind; pickup?: ExternalPickupMode; intervalMinutes?: number }) =>
    void run(async () => {
      const next = await api.externalAgentSetSetup(principal.id, patch);
      setDetail(next);
      setSavedNote("Delivery preference updated.");
      onChanged();
    });

  const confirmRevoke = () =>
    void run(async () => {
      const nextOverview = await api.externalAgentRevoke(principal.id);
      setRevokeOpen(false);
      onRevoked(nextOverview);
    });

  return (
    <div className="ext-stack">
      <div className="ext-detail-top">
        <button type="button" className="set-button ext-back" onClick={onBack}>
          <ChevronLeft size={14} aria-hidden="true" />
          External agents
        </button>
      </div>

      <div className="ext-profile-head">
        <span className={"ext-avatar ext-avatar-lg" + (revoked ? " ext-avatar-muted" : "")} aria-hidden="true">
          {agentMark(principal.profile)}
        </span>
        <div className="set-label">
          <strong>{principal.profile.name}</strong>
          <small>
            External agent · {principal.roleName}
            {principal.profile.source ? ` · ${principal.profile.source}` : ""}
          </small>
        </div>
        <span className={"ext-pill" + (revoked ? " danger" : badge.tone === "ok" ? " ok" : "")}>
          {revoked ? "Revoked" : badge.label}
        </span>
      </div>

      <div className="team-views" role="tablist" aria-label="External agent sections">
        {AGENT_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === "bots" && (
        <div className="ext-stack">
          <Group title="Template">
            <Row
              label="Base template"
              help={EXTERNAL_TEMPLATE_NOTES[principal.roleId] ?? "Custom external template."}
            >
              {(id) => (
                <select
                  id={id}
                  value={principal.roleId}
                  disabled={busy || revoked}
                  onChange={(e) => changeRole(e.target.value)}
                >
                  {overview.roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              )}
            </Row>
          </Group>

          <BotAccessPolicyEditor
            agentName={principal.profile.name}
            policy={draftPolicy}
            bots={overview.resources.bots}
            disabled={busy || revoked}
            onChange={(next) => {
              setDraftPolicy(next);
              setSavedNote("");
            }}
          />

          {!revoked && (
            <div className="ext-review-bar">
              <div className="ext-foot-actions">
                <button
                  type="button"
                  className="set-button"
                  disabled={!dirty || busy}
                  aria-expanded={reviewOpen}
                  onClick={() => setReviewOpen((o) => !o)}
                >
                  {reviewOpen ? "Hide review" : `Review access${dirty ? ` (${diff.length})` : ""}`}
                </button>
                {dirty && (
                  <button
                    type="button"
                    className="set-button"
                    disabled={busy}
                    onClick={() => {
                      setDraftPolicy(cloneExternalPolicy(principal.effective));
                      setReviewOpen(false);
                    }}
                  >
                    Reset
                  </button>
                )}
                <button type="button" className="set-button primary" disabled={!dirty || busy} onClick={savePolicy}>
                  {busy ? "Saving…" : "Save access"}
                </button>
              </div>
              {reviewOpen && (
                <div className="ext-review-box" aria-live="polite">
                  <strong>Pending access changes</strong>
                  {diff.length === 0 ? (
                    <p>No unsaved changes.</p>
                  ) : (
                    <ul>
                      {diff.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === "resources" && (
        <div className="ext-stack">
          <ResourcesPolicyEditor
            agentName={principal.profile.name}
            policy={draftPolicy}
            resources={overview.resources}
            disabled={busy || revoked}
            onChange={(next) => {
              setDraftPolicy(next);
              setSavedNote("");
            }}
          />
          {!revoked && (
            <div className="ext-foot-actions">
              {dirty && (
                <button
                  type="button"
                  className="set-button"
                  disabled={busy}
                  onClick={() => setDraftPolicy(cloneExternalPolicy(principal.effective))}
                >
                  Reset
                </button>
              )}
              <button type="button" className="set-button primary" disabled={!dirty || busy} onClick={savePolicy}>
                {busy ? "Saving…" : "Save access"}
              </button>
            </div>
          )}
        </div>
      )}

      {tab === "availability" && (
        <div className="ext-stack">
          <Group title="Availability">
            <div className="set-row">
              <div className="set-label">
                <strong>Last change</strong>
                <small>{principal.lastActivityAt ? when(principal.lastActivityAt) : "No activity recorded yet."}</small>
              </div>
              <div className="set-control">
                <span className="ext-count-label">{principal.activeCredentials} active credential(s)</span>
              </div>
            </div>
            <div className="set-row">
              <div className="set-label">
                <strong>External Inbox listener</strong>
                <small>
                  {overview.listener.active
                    ? `Listening on 127.0.0.1:${overview.listener.port}`
                    : "Not listening (set BOTKINS_EXTERNAL_PORT to enable)"}
                </small>
              </div>
              <div className="set-control">
                <span className={"ext-pill" + (overview.listener.active ? " ok" : "")}>
                  {overview.listener.active ? "Active" : "Off"}
                </span>
              </div>
            </div>
            <div className="set-row">
              <div className="set-label">
                <strong>Open requests</strong>
                <small>
                  {principal.queuedItems.length === 0
                    ? "No requests waiting in this agent's Inbox."
                    : `${principal.queuedItems.length} awaiting completion.`}
                </small>
              </div>
              <button type="button" className="set-button" disabled={busy || dirty} onClick={() => void loadDetail()}>Refresh activity</button>
            </div>
            {principal.queuedItems.map((item) => (
              <div className="set-row" key={item.requestId}>
                <div className="set-label">
                  <span className="set-name">{item.chatTitle || item.requestId}</span>
                  <small>
                    {item.botName || item.botId}
                    {item.at ? ` · ${when(item.at)}` : ""}
                  </small>
                </div>
                <div className="set-control">
                  <span className="ext-pill">{(item.state ?? "pending").replaceAll("_", " ")}</span>
                </div>
              </div>
            ))}
          </Group>

          {threadActivity(detail.activity).map(thread => (
            <Group key={thread.id} title={thread.title}>
              {thread.items.map(item => (
                <div className="set-row" key={item.eventId}>
                  <div className="set-label">
                    <strong>{item.actor} · {when(item.at)}</strong>
                    <small>{item.text}</small>
                    {item.attachments.map((name, i) => <small key={i}>Attachment: {name}</small>)}
                    {item.decision && <small>Answer it with the bot it asked.</small>}
                  </div>
                  <span className="ext-pill">{activityLabel(item)}</span>
                </div>
              ))}
            </Group>
          ))}
          <Group title="Pickup preference" footer={EXTERNAL_CLOSED_CLIENT_NOTE}>
            <div className="set-row"><span>Registered webhooks</span><span>{detail.webhooks.length}</span></div>
            {pickupOptions(principal.delivery.client, overview.listener).map((opt) => {
              const selected = principal.delivery.pickup === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={busy || revoked}
                  className={"set-row ext-choice-row" + (selected ? " active" : "")}
                  onClick={() => updateSetup({ pickup: opt.id })}
                >
                  <div className="set-label">
                    <strong>{opt.label}</strong>
                    <small>{opt.availabilityHelp}</small>
                  </div>
                  <div className="set-control ext-dir-trail">
                    {opt.id === "scheduled" && selected && principal.delivery.intervalMinutes && (
                      <span className="ext-count-label">Every {principal.delivery.intervalMinutes} min</span>
                    )}
                    {selected && <Check size={16} aria-hidden="true" />}
                  </div>
                </button>
              );
            })}
            {principal.delivery.pickup === "scheduled" && !revoked && (
              <Row label="Expected check interval">
                {(id) => (
                  <select
                    id={id}
                    value={principal.delivery.intervalMinutes ?? 10}
                    disabled={busy}
                    onChange={(e) => updateSetup({ intervalMinutes: Number(e.target.value) })}
                  >
                    {scheduledIntervals(principal.delivery.intervalMinutes).map(n => <option key={n} value={n}>Every {n} minutes</option>)}
                  </select>
                )}
              </Row>
            )}
          </Group>
        </div>
      )}

      {tab === "setup" && (
        <div className="ext-stack">
          <Group
            title={`Set up ${principal.profile.name}`}
            footer={guide.note}
            actions={
              <>
                <button
                  type="button"
                  className="set-button"
                  onClick={() =>
                    void copyText(guide.copyText).then((ok) => {
                      if (ok) {
                        setCopiedGuide(true);
                        setTimeout(() => setCopiedGuide(false), 1800);
                      }
                    })
                  }
                >
                  {copiedGuide ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  {copiedGuide ? "Guide copied" : "Copy guide"}
                </button>
                {!revoked && (
                  <button
                    type="button"
                    className="set-button primary"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const issued = await api.externalAgentIssueCredential(principal.id);
                        setIssuedToken(issued);
                        setRevealToken(false);
                        await loadDetail();
                        onChanged();
                      })
                    }
                  >
                    <KeyRound size={14} aria-hidden="true" />
                    Issue credential
                  </button>
                )}
              </>
            }
          >
            <div className="set-row stacked">
              <div className="set-label">
                <strong>Client interface</strong>
                <small>{guide.headline}</small>
              </div>
              <div className="ext-seg" role="radiogroup" aria-label="Client interface">
                {clientOptions(overview.listener).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={principal.delivery.client === opt.id}
                    disabled={busy || revoked}
                    className={principal.delivery.client === opt.id ? "active" : ""}
                    onClick={() => updateSetup({ client: opt.id, pickup: supportedPickup(opt.id, principal.delivery.pickup, overview.listener) })}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
            {guide.steps.map((item, idx) => (
              <div className="set-row" key={item.title}>
                <div className="set-label">
                  <strong>{item.title}</strong>
                  <small>{item.detail}</small>
                </div>
                {idx === 2 && (
                  <div className="set-control">
                    <span className={"ext-pill" + (revoked ? " danger" : badge.tone === "ok" ? " ok" : "")}>
                      {revoked ? "Revoked" : badge.label}
                    </span>
                  </div>
                )}
              </div>
            ))}
            {issuedToken && (
              <div className="set-row stacked">
                <div className="set-label">
                  <strong>New private credential ({issuedToken.credentialId})</strong>
                  <small>Shown once. Botkins keeps only a hash.</small>
                </div>
                <div className="ext-secret-box">
                  {revealToken ? (
                    <>
                      <code className="ext-secret-code">{issuedToken.token}</code>
                      <div className="ext-secret-actions">
                        <button
                          type="button"
                          className="set-button primary"
                          onClick={() =>
                            void copyText(issuedToken.token).then((ok) => {
                              if (ok) {
                                setCopiedToken(true);
                                setTimeout(() => setCopiedToken(false), 1800);
                              }
                            })
                          }
                        >
                          {copiedToken ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                          {copiedToken ? "Copied" : "Copy token"}
                        </button>
                        <button type="button" className="set-button" onClick={() => setRevealToken(false)}>
                          <EyeOff size={14} aria-hidden="true" />
                          Hide
                        </button>
                      </div>
                    </>
                  ) : (
                    <button type="button" className="set-button primary" onClick={() => setRevealToken(true)}>
                      <Eye size={14} aria-hidden="true" />
                      Show private credential
                    </button>
                  )}
                </div>
              </div>
            )}
          </Group>
        </div>
      )}

      {tab === "history" && (
        <div className="ext-stack">
          <Group title="Credentials" footer="Up to 10 active credentials per agent. Rotating stops the old token immediately; revoking also stops queued work started under it.">
            {detail.credentials.length === 0 ? (
              <div className="set-row">
                <div className="set-label">
                  <small>No credentials issued.</small>
                </div>
              </div>
            ) : (
              detail.credentials.map((cred) => (
                <div className="set-row" key={cred.id}>
                  <div className="set-label">
                    <span className="set-name ext-mono">{cred.id}</span>
                    <small>
                      Created {when(cred.createdAt)}
                      {cred.endedAt ? ` · Ended ${when(cred.endedAt)}` : ""}
                    </small>
                  </div>
                  <div className="set-control">
                    <span className={"ext-pill" + (cred.status === "active" ? " ok" : cred.status === "revoked" ? " danger" : "")}>
                      {cred.status}
                    </span>
                    {cred.status === "active" && !revoked && (
                      <>
                        <button
                          type="button"
                          className="set-button"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const rotated = await api.externalAgentRotateCredential(cred.id);
                              setIssuedToken(rotated);
                              setRevealToken(false);
                              setTab("setup");
                              await loadDetail();
                              onChanged();
                            })
                          }
                        >
                          Rotate
                        </button>
                        <button
                          type="button"
                          className="set-button danger"
                          disabled={busy}
                          onClick={() =>
                            void dialogs
                              .ask({
                                title: `Revoke credential ${cred.id}?`,
                                body: "This token and any earlier tokens it replaced will stop working immediately.",
                                confirm: "Revoke credential",
                                danger: true,
                              })
                              .then((yes) => {
                                if (!yes) return;
                                void run(async () => {
                                  const next = await api.externalAgentRevokeCredential(cred.id);
                                  setDetail(next);
                                  onChanged();
                                });
                              })
                          }
                        >
                          Revoke
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))
            )}
          </Group>

          <Group title="Access history">
            {detail.audit.length === 0 ? (
              <div className="set-row">
                <div className="set-label">
                  <small>No access history recorded yet.</small>
                </div>
              </div>
            ) : (
              detail.audit.map((entry) => (
                <div className="set-row" key={entry.seq}>
                  <div className="set-label">
                    <span className="set-name">{auditActionLabel(entry.action)}</span>
                    <small>
                      {when(entry.at)} · {entry.actor.kind === "owner" ? "Owner" : "External agent"}
                      {entry.target ? ` · ${entry.target}` : ""}
                    </small>
                  </div>
                </div>
              ))
            )}
          </Group>

          {!revoked && (
            <Group title={`Manage ${principal.profile.name}`}>
              <div className="set-row">
                <div className="set-label">
                  <strong className="ext-danger-text">Revoke access</strong>
                  <small>Stop all connections immediately. Past messages and the audit record stay.</small>
                </div>
                <div className="set-control">
                  <button type="button" className="set-button danger" disabled={busy} onClick={() => setRevokeOpen(true)}>
                    <ShieldAlert size={14} aria-hidden="true" />
                    Revoke access
                  </button>
                </div>
              </div>
            </Group>
          )}
        </div>
      )}

      {savedNote && (
        <p className="set-status" role="status">
          {savedNote}
        </p>
      )}
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}

      {revokeOpen && (
        <Sheet
          title={impact.title}
          close={() => setRevokeOpen(false)}
          submit={confirmRevoke}
          footer={
            <>
              <button type="button" className="set-button" disabled={busy} onClick={() => setRevokeOpen(false)}>
                Keep access
              </button>
              <button type="submit" className="set-button danger" disabled={busy}>
                {busy ? "Revoking…" : "Revoke access"}
              </button>
            </>
          }
        >
          <p className="ext-revoke-copy">{impact.body}</p>
          <p className="ext-revoke-foot">{impact.footnote}</p>
        </Sheet>
      )}
    </div>
  );
}

// ── Reusable Bot access matrix + narrow per-bot detail (Design A Screen 01) ─────────────────────

function BotAccessPolicyEditor({
  agentName,
  policy,
  bots,
  disabled,
  onChange,
}: {
  agentName: string;
  policy: ExternalPolicy;
  bots: { id: string; name: string; role?: string }[];
  disabled?: boolean;
  onChange: (next: ExternalPolicy) => void;
}) {
  const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
  const allBotIds = useMemo(() => bots.map((b) => b.id), [bots]);
  const { mode, includeFutureBots } = policyBotMode(policy);
  const deniedNames = useMemo(
    () => bots.filter((b) => isBotFullyDenied(policy, b.id)).map((b) => b.name),
    [bots, policy],
  );
  const footerNote = [
    deniedNames.length
      ? `${deniedNames.join(", ")} ${deniedNames.length === 1 ? "is" : "are"} explicitly denied.`
      : null,
    includeFutureBots ? "New bots inherit this selector automatically." : "New bots start with no access.",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Group title="Bot access" footer={footerNote}>
      <div className="set-row stacked">
        <div className="set-label">
          <strong>Selector mode</strong>
          <small>From {agentName}’s perspective. Only checked permissions apply.</small>
        </div>
        <div className="ext-seg" role="radiogroup" aria-label="Bot selector mode">
          {(
            [
              ["selected", "Selected"],
              ["all", "All"],
              ["allExcept", "All except"],
            ] as [ExternalUiSelectorMode, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={mode === id}
              disabled={disabled}
              className={mode === id ? "active" : ""}
              onClick={() => onChange(applyBotSelectorMode(policy, id, allBotIds))}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <SwitchRow
        label="Include future bots"
        help="Explicit denials always win."
        checked={includeFutureBots}
        disabled={disabled}
        onChange={(on) => onChange(toggleIncludeFutureBots(policy, on, allBotIds))}
      />

      {bots.length === 0 ? (
        <div className="set-row">
          <div className="set-label">
            <small>No bots exist on this computer yet.</small>
          </div>
        </div>
      ) : (
        <>
          {/* Wide matrix (desktop) */}
          <div className="ext-matrix-wrap">
            <table className="ext-matrix" aria-label={`Per-bot access matrix for ${agentName}`}>
              <thead>
                <tr>
                  <th scope="col">Bot</th>
                  {EXTERNAL_BOT_GRANTS.map((grant) => (
                    <th scope="col" key={grant}>
                      {EXTERNAL_BOT_GRANT_LABELS[grant].short}
                    </th>
                  ))}
                  <th scope="col">Deny</th>
                </tr>
              </thead>
              <tbody>
                {bots.map((bot) => {
                  const fullyDenied = isBotFullyDenied(policy, bot.id);
                  return (
                    <tr key={bot.id} className={fullyDenied ? "ext-row-denied" : undefined}>
                      <th scope="row">
                        <span className="ext-bot-name">{bot.name}</span>
                        {fullyDenied && <span className="ext-pill danger ext-pill-inline">Denied</span>}
                      </th>
                      {EXTERNAL_BOT_GRANTS.map((grant) => {
                        const allowed = isBotGrantAllowed(policy, bot.id, grant);
                        return (
                          <td key={grant}>
                            <button
                              type="button"
                              className={"ext-cell-btn" + (allowed ? " on" : "") + (fullyDenied ? " denied" : "")}
                              aria-pressed={allowed}
                              aria-label={`${bot.name}: ${EXTERNAL_BOT_GRANT_LABELS[grant].row}`}
                              disabled={disabled}
                              onClick={() => onChange(toggleBotGrant(policy, bot.id, grant, !allowed, allBotIds))}
                            >
                              {allowed ? <Check size={14} aria-hidden="true" /> : <span aria-hidden="true">−</span>}
                            </button>
                          </td>
                        );
                      })}
                      <td>
                        <button
                          type="button"
                          className={"ext-cell-btn ext-deny-btn" + (fullyDenied ? " on" : "")}
                          aria-pressed={fullyDenied}
                          aria-label={`Explicitly deny all access to ${bot.name}`}
                          disabled={disabled}
                          onClick={() => onChange(toggleBotExplicitDeny(policy, bot.id, !fullyDenied))}
                        >
                          {fullyDenied ? "Denied" : "Allow"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Narrow stacked per-bot detail (Design A narrow view) */}
          <div className="ext-narrow-list">
            {bots.map((bot) => {
              const info = botAccessSummary(policy, bot.id);
              const open = expandedBotId === bot.id;
              return (
                <div className="ext-narrow-item" key={bot.id}>
                  <button
                    type="button"
                    className="set-row ext-dir-row"
                    aria-expanded={open}
                    onClick={() => setExpandedBotId(open ? null : bot.id)}
                  >
                    <div className="set-label">
                      <span className="set-name">{bot.name}</span>
                      <small>{info.summary}</small>
                    </div>
                    <div className="set-control ext-dir-trail">
                      <span className={"ext-count-label" + (info.deniedAll ? " ext-danger-text" : "")}>
                        {info.deniedAll ? "Denied" : `${info.count} of 4`}
                      </span>
                      <ChevronRight size={15} className={"ext-chev" + (open ? " open" : "")} aria-hidden="true" />
                    </div>
                  </button>
                  {open && (
                    <div className="ext-narrow-body">
                      {EXTERNAL_BOT_GRANTS.map((grant) => (
                        <SwitchRow
                          key={grant}
                          label={EXTERNAL_BOT_GRANT_LABELS[grant].row}
                          help={EXTERNAL_BOT_GRANT_LABELS[grant].help}
                          checked={info.grants[grant]}
                          disabled={disabled}
                          onChange={(on) => onChange(toggleBotGrant(policy, bot.id, grant, on, allBotIds))}
                        />
                      ))}
                      <SwitchRow
                        label={`Deny all access to ${bot.name}`}
                        help="Explicit denials always win over role and future-bot selectors."
                        checked={isBotFullyDenied(policy, bot.id)}
                        disabled={disabled}
                        onChange={(on) => onChange(toggleBotExplicitDeny(policy, bot.id, on))}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </Group>
  );
}

// ── Reusable Resources editor (Design A Screen 04) ──────────────────────────────────────────────

function ResourcesPolicyEditor({
  agentName,
  policy,
  resources,
  disabled,
  onChange,
}: {
  agentName: string;
  policy: ExternalPolicy;
  resources: ExternalResourceCatalog;
  disabled?: boolean;
  onChange: (next: ExternalPolicy) => void;
}) {
  const [wikiInput, setWikiInput] = useState("");
  const itemsFor = (kind: ExternalResourceKind): { id: string; label: string }[] => {
    switch (kind) {
      case "chats":
        return resources.chats.map((c) => ({ id: c.id, label: c.title }));
      case "projects":
        return resources.projects.map((p) => ({ id: p.id, label: p.name }));
      case "wiki":
        return resources.wiki.map((w) => ({ id: w.path, label: w.title === w.path ? w.path : `${w.title} (${w.path})` }));
      case "tasks":
        return resources.tasks.map((t) => ({ id: t.id, label: t.title }));
      case "workflows":
        return resources.workflows.map((w) => ({ id: w.id, label: w.name }));
      case "attachments":
        return [];
    }
  };

  return (
    <Group
      title="Resource access"
      footer={`${agentName} can only read its own threads. Additional access starts off. ${EXTERNAL_OWNER_BOUNDARY_NOTE}`}
    >
      {EXTERNAL_RESOURCE_KINDS.map((kind) => {
        const grant = policy.resources[kind.id];
        const on = resourceEnabled(grant);
        const options = itemsFor(kind.id);
        return (
          <div className="ext-res-block" key={kind.id}>
            <div className="set-row">
              <div className="set-label">
                <strong>{kind.label}</strong>
                <small>{on ? resourceSummary(grant) : kind.help}</small>
              </div>
              <div className="set-control">
                <Switch
                  aria-label={kind.label}
                  checked={on}
                  disabled={disabled}
                  onCheckedChange={(checked) => onChange(toggleResourceEnabled(policy, kind.id, checked))}
                />
              </div>
            </div>
            {on && (
              <div className="ext-res-detail">
                <div className="ext-res-controls">
                  <div className="ext-check-group" role="group" aria-label={`${kind.label} actions`}>
                    {kind.actions.map((action) => {
                      const has = grant.actions.includes(action);
                      return (
                        <label key={action} className="ext-check-pill">
                          <input
                            type="checkbox"
                            checked={has}
                            disabled={disabled}
                            onChange={(e) => {
                              const nextActions = e.target.checked
                                ? [...new Set([...grant.actions, action])]
                                : grant.actions.filter((a) => a !== action);
                              onChange(setResourceGrant(policy, kind.id, { actions: nextActions }));
                            }}
                          />
                          <span>{EXTERNAL_RESOURCE_ACTION_LABELS[action] ?? action}</span>
                        </label>
                      );
                    })}
                  </div>
                  <select
                    aria-label={`${kind.label} scope`}
                    value={grant.mode}
                    disabled={disabled}
                    onChange={(e) =>
                      onChange(setResourceGrant(policy, kind.id, { mode: e.target.value as ExternalUiSelectorMode }))
                    }
                  >
                    <option value="selected">Selected</option>
                    <option value="all">All</option>
                    <option value="allExcept">All except</option>
                  </select>
                </div>

                {(grant.mode === "selected" || grant.mode === "allExcept") && (
                  <div className="ext-res-items">
                    {options.length > 0 ? (
                      <div className="team-agent-list">
                        {options.map((item) => (
                          <label key={item.id}>
                            <input
                              type="checkbox"
                              checked={grant.ids.includes(item.id)}
                              disabled={disabled}
                              onChange={(e) => onChange(toggleResourceId(policy, kind.id, item.id, e.target.checked))}
                            />
                            <span>{item.label}</span>
                          </label>
                        ))}
                      </div>
                    ) : (
                      <small className="ext-muted-line">
                        {kind.id === "attachments"
                          ? "Choose All to cover authorized thread attachments, or keep Selected empty."
                          : `No ${kind.label.toLowerCase()} found on this computer yet.`}
                      </small>
                    )}

                    {kind.id === "wiki" && !disabled && (
                      <div className="ext-wiki-add">
                        <input
                          value={wikiInput}
                          placeholder="Add wiki page or folder/ (e.g. plans/)"
                          aria-label="Add wiki page or folder path"
                          onChange={(e) => setWikiInput(e.target.value)}
                        />
                        <button
                          type="button"
                          className="set-button"
                          disabled={!wikiInput.trim()}
                          onClick={() => {
                            const raw = wikiInput.trim();
                            if (!raw) return;
                            onChange(toggleResourceId(policy, "wiki", raw, true));
                            setWikiInput("");
                          }}
                        >
                          Add path
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </Group>
  );
}

// ── Custom Template / Role Editor ───────────────────────────────────────────────────────────────

function TemplateRoleEditor({
  role,
  resources,
  onBack,
  onSaved,
}: {
  role: ExternalRole | null;
  resources: ExternalResourceCatalog;
  onBack: () => void;
  onSaved: (roles: ExternalRole[]) => void;
}) {
  const [name, setName] = useState(role?.name ?? "");
  const [policy, setPolicy] = useState<ExternalPolicy>(() =>
    role ? cloneExternalPolicy(role.policy) : emptyExternalPolicy(),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameId = useId();

  const save = async () => {
    if (!name.trim()) return;
    setError("");
    setBusy(true);
    try {
      const res = await api.externalAgentSaveRole({
        ...(role?.id ? { id: role.id } : {}),
        name: name.trim(),
        policy,
      });
      onSaved(res.roles);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ext-stack">
      <button type="button" className="set-button ext-back" onClick={onBack}>
        <ChevronLeft size={14} aria-hidden="true" />
        External agents
      </button>
      <Group title={role ? `Edit template: ${role.name}` : "New external template"}>
        <div className="set-row">
          <div className="set-label">
            <label htmlFor={nameId}>Template name</label>
          </div>
          <div className="set-control">
            <input
              id={nameId}
              value={name}
              maxLength={60}
              placeholder="e.g. Reviewer"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
        </div>
      </Group>

      <BotAccessPolicyEditor
        agentName={name.trim() || "this template"}
        policy={policy}
        bots={resources.bots}
        disabled={busy}
        onChange={setPolicy}
      />
      <ResourcesPolicyEditor
        agentName={name.trim() || "this template"}
        policy={policy}
        resources={resources}
        disabled={busy}
        onChange={setPolicy}
      />

      <div className="ext-foot-actions">
        <button type="button" className="set-button" disabled={busy} onClick={onBack}>
          Cancel
        </button>
        <button type="button" className="set-button primary" disabled={busy || !name.trim()} onClick={() => void save()}>
          {busy ? "Saving…" : "Save template"}
        </button>
      </div>
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
