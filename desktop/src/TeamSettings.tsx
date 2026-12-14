import { useEffect, useMemo, useState } from "react";
import { Switch } from "glisse";
import {
  Check,
  ChevronLeft,
  Copy,
  Laptop,
  Link,
  Pencil,
  Plus,
  Smartphone,
  Trash2,
  Users,
} from "lucide-react";
import { qrPath } from "../desktop/qr.mjs";
import { BotAvatar } from "./Avatar";
import { Group, Row, Sheet, SwitchRow, errorText } from "./SettingsRows";
import { hasSpaces } from "./spaces";
import { useAsk } from "./Pages";
import { when } from "./wikiModel";
import type {
  Bot,
  OwnerTeam,
  State,
  TeamGroup,
  TeamInvite,
  TeamRequest,
  TeamRole,
  TeamScope,
} from "./types";
import { isolationHelp, reductionHelp, isolate, isolatedActions, changeSelection, accessRows, actionLabel, ownerOnly, roleScopes, roleGuidance, roleSummary, scopeHelp, toggleRoleAction } from "./shared/teamRoles";
import ExternalAgentsSettings from "./ExternalAgentsSettings";
import "./team.css";

const api = window.botkins;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const roleForGroup = (team: OwnerTeam, id: string) => team.roles.find((role) => role.id === team.groups.find((group) => group.id === id)?.roleId);
export type TeamView = "audit" | "requests" | "invite" | "members" | "groups" | "roles" | "external";
const VIEWS: { id: TeamView; label: string }[] = [
  { id: "requests", label: "Requests" },
  { id: "invite", label: "Invite" },
  { id: "members", label: "Members" },
  { id: "groups", label: "Groups" },
  { id: "roles", label: "Roles" },
  { id: "external", label: "External agents" },
  { id: "audit", label: "Activity" },
];
const ownerTeam = (state: State): OwnerTeam | undefined =>
  state.team && "roles" in state.team ? state.team : undefined;
const formatCode = (code: string) => {
  const clean = code.replace(/[^0-9A-Z]/gi, "").toUpperCase();
  return clean.length === 10 ? clean.slice(0, 5) + "-" + clean.slice(5) : clean;
};
const roleId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return "r_" + [...bytes].map((byte) => CROCKFORD[byte % CROCKFORD.length]).join("");
};
const groupId = () => "g_" + crypto.randomUUID();
const deviceName = (kind: string, platform: string) =>
  [kind === "desktop" ? "Computer" : "Phone", platform].filter(Boolean).join(" · ");

type Actions = {
  busy: boolean;
  fail: (error: unknown) => void;
  run: (work: () => Promise<void>) => Promise<void>;
  team: OwnerTeam;
  update: (team: OwnerTeam) => void;
};

/** Settings › Team: people, their groups and what their roles may use. */
export default function TeamSettings({ state, initialView }: { state: State; initialView?: TeamView }) {
  if (state.team && "me" in state.team) {
    const { me, team } = state.team;
    return (
      <div className="int-section team-settings">
        <Group title={team.name}>
          <div className="set-row"><div className="set-label">
            <strong>{me.name} · {me.group.name}</strong>
            <small>{roleSummary(me.role)}</small>
          </div></div>
        </Group>
        <Group title="Your access">
          {accessRows(me.role).map(({ label, detail }) => (
            <div className="set-row" key={label}><div className="set-label"><strong>{label}</strong><small>{detail}</small></div></div>
          ))}
          <div className="set-row"><small className="muted">{ownerOnly}</small></div>
        </Group>
      </div>
    );
  }
  return state.remote?.using?.member ? null : <OwnerSettings state={state} initialView={initialView} />;
}

function OwnerSettings({ state, initialView = "requests" }: { state: State; initialView?: TeamView }) {
  const [team, setTeam] = useState<OwnerTeam | undefined>(() => ownerTeam(state));
  const [view, setView] = useState<TeamView>(initialView);
  const [name, setName] = useState(team?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editingRole, setEditingRole] = useState<TeamRole>();
  // "Members may share by link": shown as set at once, and put back if the computer refuses.
  const [sharing, setSharing] = useState<boolean>();
  useEffect(() => setSharing(undefined), [team?.linkSharing]);
  // Admin mode, the same way. It is this window's own, so it comes with the snapshot, not with the team.
  const [admin, setAdmin] = useState<boolean>();
  useEffect(() => setAdmin(undefined), [state.adminMode]);
  useEffect(() => {
    if (initialView) setView(initialView);
  }, [initialView]);
  useEffect(() => {
    const next = ownerTeam(state);
    if (next) {
      setTeam(next);
      setName(next.name);
    }
  }, [state.team]);
  useEffect(() => {
    if (!team) void api.team().then(setTeam).catch((e) => setError(errorText(e)));
  }, []);
  if (!team)
    return (
      <p className="set-status" role="status">
        Checking team…
      </p>
    );
  const update = (next: OwnerTeam) => {
    setTeam(next);
    setName(next.name);
  };
  const fail = (cause: unknown) => setError(errorText(cause));
  const run = async (work: () => Promise<void>) => {
    setError("");
    setBusy(true);
    try {
      await work();
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  };
  const actions: Actions = { busy, fail, run, team, update };
  const fine = !state.remote?.using || state.remote.using.capabilities.includes("team-controls-v1");
  const extended = !state.remote?.using || state.remote.using.capabilities.includes("team-permissions-v2");
  return (
    <div className="int-section team-settings">
      <Group title="Team">
        <form
          className="set-row team-name-row"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && name.trim() !== team.name)
              void run(async () => update(await api.renameTeam(name)));
          }}
        >
          <div className="set-label">
            <label htmlFor="team-name">Name</label>
          </div>
          <div className="set-control">
            <input
              id="team-name"
              value={name}
              maxLength={60}
              onChange={(event) => setName(event.target.value)}
            />
            <button type="submit" className="set-button" disabled={busy || !name.trim() || name.trim() === team.name}>
              Save
            </button>
          </div>
        </form>
        {/* Admin mode is a row of the same card: one card for the team itself. */}
        {state.adminMode !== undefined && (
          <SwitchRow
            label="Admin mode"
            help="See every member's spaces, bots and chats."
            checked={admin ?? state.adminMode}
            disabled={busy}
            onChange={(on) => {
              setAdmin(on);
              void run(async () => {
                try {
                  await api["link.team.setAdminMode"](on);
                } catch (e) {
                  setAdmin(undefined);
                  throw e;
                }
              });
            }}
          />
        )}
      </Group>
      {team.linkSharing !== undefined && (
        <Group title="Spaces">
          <SwitchRow
            label="Members may share by link"
            checked={sharing ?? team.linkSharing}
            disabled={busy}
            onChange={(on) => {
              setSharing(on);
              void run(async () => {
                try {
                  await api["link.team.setLinkSharing"](on);
                } catch (e) {
                  setSharing(undefined);
                  throw e;
                }
              });
            }}
          />
        </Group>
      )}
      <div className="team-views" role="tablist" aria-label="Team">
        {VIEWS.filter(item => item.id !== "audit" || fine).map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={view === item.id && !editingRole}
            onClick={() => {
              setEditingRole(undefined);
              setView(item.id);
            }}
          >
            {item.label}
            {item.id === "requests" && team.requests.length > 0 && (
              <span className="team-count">{team.requests.length}</span>
            )}
          </button>
        ))}
      </div>
      {editingRole ? (
        <RoleEditor
          extended={extended}
          fine={fine}
          workflows={state.workflows ?? []}
          role={editingRole}
          bots={state.bots}
          projects={state.projects ?? []}
          spaces={hasSpaces(state)}
          back={() => setEditingRole(undefined)}
          {...actions}
        />
      ) : (
        <>
          {view === "audit" && <TeamActivity team={team} />}
          {view === "requests" && <Requests {...actions} />}
          {view === "invite" && <Invites {...actions} />}
          {view === "members" && <Members {...actions} />}
          {view === "groups" && <Groups {...actions} />}
          {view === "roles" && <Roles {...actions} extended={extended} fine={fine} edit={setEditingRole} />}
          {view === "external" && <ExternalAgentsSettings key={state.remote?.using?.id ?? "local"} state={state} />}
        </>
      )}
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Requests({ team, update, run, busy }: Actions) {
  const [groups, setGroups] = useState<Record<string, string>>({});
  const invite = (request: TeamRequest) => team.invites.find((item) => item.id === request.inviteId);
  const picked = (request: TeamRequest) => groups[request.id] || invite(request)?.groupId || team.groups[0]?.id;
  return (
    <Group title="Pending requests">
      {!team.requests.length ? (
        <div className="set-row">
          <div className="set-label">
            <small>No join requests yet.</small>
          </div>
        </div>
      ) : (
        team.requests.map((request) => {
          const source = invite(request);
          const group = team.groups.find((item) => item.id === source?.groupId);
          return (
            <div className="set-row team-request" key={request.id}>
              <span className="team-person" aria-hidden="true">
                <Users size={16} />
              </span>
              <div className="set-label">
                <span className="set-name">{request.person || request.name}</span>
                <small className="int-line">
                  {request.person ? request.name : deviceName(request.kind, request.platform)} · {when(request.at)}
                </small>
                <small className="int-line">
                  Invite {source ? formatCode(source.code) : "no longer available"} · {group?.name ?? "Original group"}
                </small>
                <small>{roleSummary(roleForGroup(team, picked(request)))}</small>
              </div>
              <div className="set-control team-request-actions">
                <select
                  aria-label={"Group for " + (request.person || request.name)}
                  value={picked(request)}
                  onChange={(event) => setGroups((now) => ({ ...now, [request.id]: event.target.value }))}
                >
                  {team.groups.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="set-button primary"
                  disabled={busy || !picked(request)}
                  onClick={() =>
                    void run(async () => update(await api.approveTeamRequest(request.id, picked(request))))
                  }
                >
                  Approve
                </button>
                <button
                  type="button"
                  className="set-button"
                  disabled={busy}
                  onClick={() => void run(async () => update(await api.denyTeamRequest(request.id)))}
                >
                  Deny
                </button>
              </div>
            </div>
          );
        })
      )}
    </Group>
  );
}

/** An invite's link as a QR code, for the phone app's "Join a team" to scan. It draws its own light square, so a camera reads it in every theme. */
function InviteQr({ link }: { link: string }) {
  const qr = useMemo(() => {
    try {
      return qrPath(link);
    } catch {
      return null; // A link too long for a code: the code and the link above still work.
    }
  }, [link]);
  if (!qr) return null;
  return (
    <figure className="team-invite-qr">
      <div role="img" aria-label="Invite QR code">
        <svg viewBox={"0 0 " + qr.size + " " + qr.size} shapeRendering="crispEdges">
          <rect width={qr.size} height={qr.size} fill="#fff" />
          <path d={qr.d} fill="#1a1420" />
        </svg>
      </div>
      <figcaption>Scan to join</figcaption>
    </figure>
  );
}

function Invites({ team, update, run, busy }: Actions) {
  const dialogs = useAsk();
  const [groupId, setGroup] = useState(team.groups[0]?.id ?? "g_everyone");
  const [days, setDays] = useState(7);
  const [maxUses, setMaxUses] = useState(1);
  const [created, setCreated] = useState<TeamInvite>();
  const [copied, setCopied] = useState("");
  const live = team.invites.filter((invite) => !invite.revoked && invite.expiresAt > Date.now() && invite.uses < invite.maxUses);
  useEffect(() => {
    if (!team.groups.some((group) => group.id === groupId)) setGroup(team.groups[0]?.id ?? "g_everyone");
  }, [team.groups, groupId]);
  const copy = async (value: string, kind: string) => {
    await api.copyText(value);
    setCopied(kind);
    setTimeout(() => setCopied(""), 1600);
  };
  const shown = created ?? live[0];
  return (
    <>
      <Group title="Create an invite">
        <Row label="Group">
          {(id) => (
            <select id={id} value={groupId} onChange={(event) => setGroup(event.target.value)}>
              {team.groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
          )}
        </Row>
        <div className="set-row"><small className="muted">{roleSummary(roleForGroup(team, groupId))}</small></div>
        <Row label="Expires">
          {(id) => (
            <select id={id} value={days} onChange={(event) => setDays(Number(event.target.value))}>
              <option value={1}>In 1 day</option>
              <option value={7}>In 7 days</option>
              <option value={30}>In 30 days</option>
            </select>
          )}
        </Row>
        <Row label="Uses">
          {(id) => (
            <select id={id} value={maxUses} onChange={(event) => setMaxUses(Number(event.target.value))}>
              <option value={1}>1 use</option>
              <option value={5}>5 uses</option>
              <option value={25}>25 uses</option>
            </select>
          )}
        </Row>
        <div className="set-actions">
          <button
            type="button"
            className="set-button primary"
            disabled={busy || !groupId}
            onClick={() =>
              void run(async () => {
                const invite = await api.createTeamInvite({ groupId, days, maxUses });
                setCreated(invite);
                update(await api.team());
              })
            }
          >
            Create invite
          </button>
        </div>
      </Group>
      {shown && (
        <Group title="Invite">
          <div className="set-row stacked team-invite-card">
            <div className="team-invite-main">
              <div className="team-invite-words">
                <code className="team-invite-code">{formatCode(shown.code)}</code>
                <button type="button" className="set-button" onClick={() => void copy(formatCode(shown.code), "code")}>
                  {copied === "code" ? <Check size={14} /> : <Copy size={14} />} {copied === "code" ? "Copied" : "Copy code"}
                </button>
              </div>
              <InviteQr link={shown.link} />
            </div>
            <div className="team-invite-link">
              <Link size={14} aria-hidden="true" />
              <code>{shown.link}</code>
              <button type="button" className="set-button" onClick={() => void copy(shown.link, "link")}>
                {copied === "link" ? "Copied" : "Copy link"}
              </button>
            </div>
          </div>
          {shown.published === false && (
            <p className="team-invite-note">
              Codes work when Relay is on in Settings › Phone. This link still works on your network.
            </p>
          )}
        </Group>
      )}
      <Group title="Live invites">
        {!live.length ? (
          <div className="set-row">
            <div className="set-label">
              <small>No live invites.</small>
            </div>
          </div>
        ) : (
          live.map((invite) => (
            <div className="set-row int-item compact team-live-invite" key={invite.id}>
              <div className="set-label">
                <span className="set-name int-mono">{formatCode(invite.code)}</span>
                <small>
                  {team.groups.find((group) => group.id === invite.groupId)?.name ?? "Group"} ·{" "}
                  {invite.uses} of {invite.maxUses} uses · Expires {new Date(invite.expiresAt).toLocaleDateString()}
                </small>
              </div>
              <div className="set-control">
                <button type="button" className="set-button" onClick={() => setCreated(invite)}>
                  Show
                </button>
                <button
                  type="button"
                  className="set-button danger"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      if (!await dialogs.ask({ title: "Revoke invite?", body: "This code will stop working.", confirm: "Revoke", danger: true })) return;
                      update(await api.revokeTeamInvite(invite.id));
                      if (created?.id === invite.id) setCreated(undefined);
                    })
                  }
                >
                  Revoke
                </button>
              </div>
            </div>
          ))
        )}
      </Group>
      {dialogs.node}
    </>
  );
}

function Members({ team, update, run, busy }: Actions) {
  const dialogs = useAsk();
  return (
    <Group title="Members">
      {!team.members.length ? (
        <div className="set-row">
          <div className="set-label">
            <small>No one has joined yet.</small>
          </div>
        </div>
      ) : (
        team.members.map((member) => (
          <div className="set-row team-member" key={member.id}>
            <span className="team-person" aria-hidden="true">
              <Users size={16} />
            </span>
            <div className="set-label">
              <span className="set-name">{member.name}</span>
              <small>{roleSummary(roleForGroup(team, member.groupId))}</small>
              <small>Joined {new Date(member.joinedAt).toLocaleDateString()}</small>
              {!!member.devices?.length && (
                <span className="team-devices">
                  {member.devices.map((device) => (
                    <span key={device.id}>
                      <i className="team-online" data-online={device.connected} />
                      {device.kind === "desktop" ? <Laptop size={12} /> : <Smartphone size={12} />}
                      {device.name} · {deviceName(device.kind, device.platform)}
                    </span>
                  ))}
                </span>
              )}
            </div>
            <div className="set-control team-member-actions">
              <select
                aria-label={"Group for " + member.name}
                value={member.groupId}
                disabled={busy}
                onChange={(event) =>
                  void run(async () => update(await api.moveTeamMember(member.id, event.target.value)))
                }
              >
                {team.groups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="set-button"
                aria-label={"Rename " + member.name}
                disabled={busy}
                onClick={() =>
                  void dialogs
                    .ask({
                      title: "Rename " + member.name,
                      confirm: "Rename",
                      field: { label: "Name", value: member.name, max: 60 },
                    })
                    .then((name) => {
                      if (name && name !== member.name) void run(async () => update(await api.renameTeamMember(member.id, name)));
                    })
                }
              >
                <Pencil size={13} /> Rename
              </button>
              <button
                type="button"
                className="set-button danger"
                aria-label={"Remove " + member.name}
                disabled={busy}
                onClick={() =>
                  void dialogs
                    .ask({
                      title: "Remove " + member.name + "?",
                      body: "Their devices lose access to this team at once.",
                      confirm: "Remove",
                      danger: true,
                    })
                    .then((ok) => {
                      if (ok) void run(async () => update(await api.removeTeamMember(member.id)));
                    })
                }
              >
                <Trash2 size={13} /> Remove
              </button>
            </div>
          </div>
        ))
      )}
      {dialogs.node}
    </Group>
  );
}

function Groups({ team, update, run, busy }: Actions) {
  const [editor, setEditor] = useState<{ group?: TeamGroup; name: string; roleId: string }>();
  const [deleting, setDeleting] = useState<TeamGroup>();
  const [moveTo, setMoveTo] = useState("");
  const openDelete = (group: TeamGroup) => {
    setDeleting(group);
    setMoveTo(team.groups.find((item) => item.id !== group.id)?.id ?? "");
  };
  return (
    <>
      <Group
        title="Groups"
        actions={
          <button
            type="button"
            className="set-button primary"
            onClick={() => setEditor({ name: "", roleId: team.roles[0]?.id ?? "" })}
          >
            <Plus size={14} /> New group
          </button>
        }
      >
        {team.groups.map((group) => (
          <div className="set-row int-item compact team-group" key={group.id}>
            <div className="set-label">
              <span className="set-name">{group.name}</span>
              <small>{team.members.filter((member) => member.groupId === group.id).length} members</small>
            </div>
            <div className="set-control">
              <select
                aria-label={"Role for " + group.name}
                value={group.roleId}
                disabled={busy}
                onChange={(event) =>
                  void run(async () => update(await api.saveTeamGroup({ ...group, roleId: event.target.value })))
                }
              >
                {team.roles.map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="set-button"
                onClick={() => setEditor({ group, name: group.name, roleId: group.roleId })}
              >
                Rename
              </button>
              <button
                type="button"
                className="set-button danger"
                disabled={group.id === "g_everyone" || busy}
                aria-label={"Delete " + group.name}
                onClick={() => openDelete(group)}
              >
                Delete
              </button>
            </div>
          </div>
        ))}
      </Group>
      {editor && (
        <Sheet
          title={editor.group ? "Rename " + editor.group.name : "New group"}
          close={() => setEditor(undefined)}
          submit={() =>
            void run(async () => {
              update(
                await api.saveTeamGroup({
                  id: editor.group?.id ?? groupId(),
                  name: editor.name,
                  roleId: editor.roleId,
                }),
              );
              setEditor(undefined);
            })
          }
          footer={
            <>
              <button type="button" className="set-button" onClick={() => setEditor(undefined)}>
                Cancel
              </button>
              <button className="set-button primary" disabled={busy || !editor.name.trim() || !editor.roleId}>
                {editor.group ? "Save" : "Create group"}
              </button>
            </>
          }
        >
          <label>
            Name
            <input autoFocus required maxLength={40} value={editor.name} onChange={(event) => setEditor({ ...editor, name: event.target.value })} />
          </label>
          <label>
            Role
            <select value={editor.roleId} onChange={(event) => setEditor({ ...editor, roleId: event.target.value })}>
              {team.roles.map((role) => (
                <option key={role.id} value={role.id}>
                  {role.name}
                </option>
              ))}
            </select>
          </label>
        </Sheet>
      )}
      {deleting && (
        <Sheet
          title={"Delete " + deleting.name + "?"}
          close={() => setDeleting(undefined)}
          submit={() =>
            void run(async () => {
              update(await api.deleteTeamGroup(deleting.id, moveTo));
              setDeleting(undefined);
            })
          }
          footer={
            <>
              <button type="button" className="set-button" onClick={() => setDeleting(undefined)}>
                Cancel
              </button>
              <button className="set-button danger" disabled={busy || !moveTo}>
                Delete
              </button>
            </>
          }
        >
          <p>Choose where to move this group's members, invites and pending requests.</p>
          <label>
            Move to
            <select value={moveTo} onChange={(event) => setMoveTo(event.target.value)}>
              {team.groups.filter((group) => group.id !== deleting.id).map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
          </label>
        </Sheet>
      )}
    </>
  );
}

function Roles({ team, update, run, busy, edit, extended, fine }: Actions & { extended: boolean; fine: boolean; edit: (role: TeamRole) => void }) {
  const dialogs = useAsk();
  const makeRole = () =>
    edit({
      id: roleId(),
      name: "New role",
      perms: Object.fromEntries(roleScopes(extended).map(({ id }) => [id, []])),
      ...(extended && { projects: [] }),
      ...(fine && { pages: [], workflows: [] }),
      bots: [],
    });
  return (
    <Group
      title="Roles"
      actions={
        <button type="button" className="set-button primary" onClick={makeRole}>
          <Plus size={14} /> New role
        </button>
      }
    >
      {team.roles.map((role) => {
        const used = team.groups.filter((group) => group.roleId === role.id).length;
        return (
          <div className="set-row int-item compact team-role" key={role.id}>
            <div className="set-label">
              <span className="set-name">{role.name}</span>
              <small>
                {used} {used === 1 ? "group" : "groups"} ·{" "}
                {role.bots === "all" ? "All agents" : role.bots.length + " visible agents"}
              </small>
            </div>
            <div className="set-control">
              <button type="button" className="set-button" onClick={() => edit(structuredClone(role))}>
                Edit
              </button>
              <button
                type="button"
                className="set-button danger"
                disabled={busy || used > 0}
                title={used ? "Move every group off this role before deleting it." : undefined}
                onClick={() => void dialogs.ask({ title: "Delete " + role.name + "?", confirm: "Delete", danger: true }).then((ok) => {
                  if (ok) void run(async () => update(await api.deleteTeamRole(role.id)));
                })}
              >
                Delete
              </button>
            </div>
          </div>
        );
      })}
      {dialogs.node}
    </Group>
  );
}

function RoleEditor({
  fine,
  workflows,
  role,
  team,
  projects,
  extended,
  bots,
  update,
  run,
  busy,
  back,
  spaces,
}: Actions & { role: TeamRole; fine: boolean; workflows: NonNullable<State["workflows"]>; extended: boolean; projects: NonNullable<State["projects"]>; bots: Bot[]; back: () => void; spaces: boolean }) {
  const [draft, setDraft] = useState(structuredClone(role));
  const [pages, setPages] = useState<{path: string; title: string}[]>();
  const [loadError, setLoadError] = useState("");
  const limited = fine && Array.isArray(draft.pages) && !!draft.perms.wiki?.includes("view");
  useEffect(() => {
    if (!limited) return;
    let live = true;
    api.wikiTree().then(t => { if (live) setPages(t.pages); }, e => { if (live) setLoadError(e.message); });
    return () => { live = false; };
  }, [limited]);
  const allAgents = draft.bots === "all";
  const selected = Array.isArray(draft.bots) ? draft.bots : [];
  const groups = team.groups.filter((g) => g.roleId === role.id);
  const affected = team.members.filter((m) => groups.some((g) => g.id === m.groupId)).length;
  const setAction = (scope: TeamScope, action: string, checked: boolean) =>
    setDraft((current) => ({ ...current, perms: toggleRoleAction(current.perms, scope, action, checked) }));
  const setBot = (botId: string, checked: boolean) => {
    setDraft((current) => ({
      ...current,
      bots: checked
        ? [...new Set([...(Array.isArray(current.bots) ? current.bots : []), botId])]
        : Array.isArray(current.bots)
          ? current.bots.filter((id) => id !== botId)
          : [],
    }));
  };
  return (
    <div className="team-role-editor">
      <button type="button" className="set-link team-role-back" onClick={back}>
        <ChevronLeft size={14} /> All roles
      </button>
      <Group title="Role">
        <Row label="Name">
          {(id) => (
            <input
              id={id}
              value={draft.name}
              maxLength={40}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          )}
        </Row>
      </Group>
      {fine && <Group title="Agent runtime">
        <SwitchRow label="Isolated chats" checked={!!draft.isolated} onChange={on => setDraft(d => ({ ...d, isolated: on, perms: on ? isolate(d.perms) : d.perms }))} />
        <div className="set-row"><small>{isolationHelp}</small></div>
      </Group>}
      <Group title="Access preview">
        <div className="set-row"><div className="set-label" aria-live="polite">
          <strong>{roleSummary(draft)}</strong>
          <small>{affected} {affected === 1 ? "member" : "members"} · {groups.map((g) => g.name).join(", ") || "No groups"}</small>
          <small>{ownerOnly}</small>
          {!!affected && <small>{reductionHelp}</small>}
          {extended ? roleGuidance(draft).map((note) => <small key={note}>{note}</small>) : <small>Update the app on your computer for more permissions.</small>}
        </div></div>
      </Group>
      <Group title="Permissions">
        {roleScopes(extended, spaces).map((scope) => (
          <div className="team-scope" key={scope.id}>
            <strong>{scope.id === "today" && !spaces ? "Today" : scope.label}</strong>
            <small className="muted">{scopeHelp[scope.id]}</small>
            <div>
              {scope.actions.map((action) => {
                const permId = `team-perm-${draft.id}-${scope.id}-${action}`;
                return (
                  <div className="team-perm" key={action}>
                    <Switch
                      id={permId}
                      aria-label={scope.label + " · " + actionLabel(scope.id, action)}
                      disabled={!!draft.isolated && !isolatedActions[scope.id]?.includes(action)}
                      checked={!!draft.perms[scope.id]?.includes(action)}
                      onCheckedChange={(on) => setAction(scope.id, action, on)}
                    />
                    <label htmlFor={permId}>{actionLabel(scope.id, action)}</label>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </Group>
      {fine && (["pages", "workflows"] as const).map(key => {
        const wiki = key === "pages";
        if (!draft.perms[wiki ? "wiki" : "workflows"]?.includes("view")) return null;
        const selected = draft[key];
        const list = wiki ? pages?.map(p => ({ id: p.path, name: p.title + " · " + p.path })) : workflows;
        return <Group key={key} title={wiki ? "Shared wiki pages" : "Shared workflows"}>
          <SwitchRow label={wiki ? "All pages" : "All eligible workflows"} checked={!Array.isArray(selected)}
            onChange={on => setDraft(d => ({ ...d, [key]: on ? "all" : [] }))} />
          {Array.isArray(selected) && <>
            {!list?.length && <div className="set-row">{list ? "Nothing available to share." : loadError || "Loading pages…"}</div>}
            {list?.map(item => <SwitchRow key={item.id} label={item.name} checked={selected.includes(item.id)}
              onChange={on => setDraft(d => ({ ...d, [key]: changeSelection(d[key], item.id, on) }))} />)}
          </>}
        </Group>;
      })}
      {!!draft.perms.projects?.includes("view") && (
        <Group title="Shared projects">
          {!projects.length && <div className="set-row">No projects yet.</div>}
          {projects.map((project) => (
            <SwitchRow key={project.id} label={project.name} checked={!!draft.projects?.includes(project.id)}
              onChange={(on) => setDraft((current) => ({ ...current, projects: on
                ? [...(current.projects ?? []), project.id] : current.projects?.filter((id) => id !== project.id) }))} />
          ))}
        </Group>
      )}
      <Group title="Visible agents">
        <div className="set-row team-agent-mode">
          <label>
            <input
              type="radio"
              name={"team-role-bots-" + draft.id}
              checked={allAgents}
              onChange={() => setDraft({ ...draft, bots: "all" })}
            />
            All agents
          </label>
          <label>
            <input
              type="radio"
              name={"team-role-bots-" + draft.id}
              checked={!allAgents}
              onChange={() => setDraft({ ...draft, bots: [] })}
            />
            Pick specific agents
          </label>
        </div>
        {!allAgents && (
          <div className="team-agent-list">
            {bots.map((bot) => (
              <label key={bot.id}>
                <BotAvatar bot={bot} size={28} />
                <span>{bot.name}</span>
                <input type="checkbox" checked={selected.includes(bot.id)} onChange={(event) => setBot(bot.id, event.target.checked)} />
              </label>
            ))}
          </div>
        )}
        <div className="set-actions">
          <button type="button" className="set-button" onClick={back}>
            Cancel
          </button>
          <button
            type="button"
            className="set-button primary"
            disabled={busy || !draft.name.trim()}
            onClick={() =>
              void run(async () => {
                update(await api.saveTeamRole(draft));
                back();
              })
            }
          >
            Save role
          </button>
        </div>
      </Group>
    </div>
  );
}

function TeamActivity({ team }: { team: OwnerTeam }) {
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(30);
  const events = (team.audit ?? []).filter(e => [e.name, e.actor, e.target, e.action].join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
  return <Group title="Team activity">
    <Row label="Find activity">{id => <input id={id} type="search" placeholder="Person, action or item" value={filter} onChange={e => { setFilter(e.target.value); setLimit(30); }} />}</Row>
    {!events.length && <div className="set-row">No matching activity.</div>}
    {events.slice(0, limit).map(e => <div className="set-row" key={e.id}><div className="set-label">
      <strong>{e.action} · {e.name}</strong>
      <small>{new Date(e.at).toLocaleString()}{e.target && " · " + e.target}</small>
    </div></div>)}
    {events.length > limit && <button className="set-button" onClick={() => setLimit(n => n + 30)}>Show more</button>}
  </Group>;
}
