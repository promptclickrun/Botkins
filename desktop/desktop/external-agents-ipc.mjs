// Owner management handlers for Settings › Team › External agents ("external-agents-v1").
// Delegates all identity, invitation, template/role, policy, credential and audit operations to
// `workspace.inbox.principals` with `ownerActor()`. Never reads or returns stored secrets or hashes.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BOT_GRANTS } from "./external-agents/policy.mjs";
import { ownerActor } from "./external-agents/principals.mjs";

const UI_PREFS_FILE = "external-agents-ui.json";
const VALID_CLIENTS = new Set(["cli", "mcp", "sdk", "a2a", "json"]);
const VALID_PICKUPS = new Set(["manual", "scheduled", "live"]);

function cleanSetup(raw, fallback = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fallback ? { ...fallback } : {};
  }
  const out = {};
  if (VALID_CLIENTS.has(raw.client)) out.client = raw.client;
  else if (fallback?.client) out.client = fallback.client;
  if (VALID_PICKUPS.has(raw.pickup)) out.pickup = raw.pickup;
  else if (fallback?.pickup) out.pickup = fallback.pickup;
  if ((out.pickup === "live" && out.client !== "json") || (out.pickup === "scheduled" && !["cli", "sdk"].includes(out.client))) out.pickup = "manual";
  if (out.pickup !== "scheduled") return out;
  if (Number.isInteger(raw.intervalMinutes) && raw.intervalMinutes >= 5 && raw.intervalMinutes <= 60) {
    out.intervalMinutes = raw.intervalMinutes;
  } else {
    out.intervalMinutes = fallback?.intervalMinutes ?? 10;
  }
  return out;
}

function readUiPrefs(dir) {
  if (!dir) return { invitations: {}, principals: {} };
  try {
    const parsed = JSON.parse(readFileSync(join(dir, UI_PREFS_FILE), "utf8"));
    return {
      invitations: parsed?.invitations && typeof parsed.invitations === "object" && !Array.isArray(parsed.invitations) ? { ...parsed.invitations } : {},
      principals: parsed?.principals && typeof parsed.principals === "object" && !Array.isArray(parsed.principals) ? { ...parsed.principals } : {},
    };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { invitations: {}, principals: {} };
  }
}

function writeUiPrefs(dir, data) {
  if (!dir) return;
  const target = join(dir, UI_PREFS_FILE);
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, target);
}

function selectorMatches(selector, id) {
  if (!selector) return false;
  if (selector.mode === "all") return true;
  if (selector.mode === "selected") return Array.isArray(selector.ids) && selector.ids.includes(id);
  if (selector.mode === "allExcept") return !Array.isArray(selector.ids) || !selector.ids.includes(id);
  return false;
}

function countAccessibleBots(policy, botIds) {
  if (!policy || !Array.isArray(botIds)) return 0;
  let count = 0;
  for (const botId of botIds) {
    const deny = [...(policy.deny?.bots?.[botId] ?? []), ...(policy.deny?.bots?.["*"] ?? [])];
    if (deny.includes("*")) continue;
    const allowed = BOT_GRANTS.some((grant) => !deny.includes(grant) && selectorMatches(policy.bots?.[grant], botId));
    if (allowed) count++;
  }
  return count;
}

function safeWebhooks(workspace) {
  if (!workspace.inbox?.open) return [];
  return workspace.inbox.service.host.webhooks.all().map((row) => ({
      subscriptionId: row.subscriptionId,
      principalId: row.principalId,
      botId: row.botId,
      threadId: row.threadId || "",
      attempts: Number(row.attempts) || 0,
      hasPending: Boolean(row.pendingId),
  }));
}

function safePending(workspace) {
  if (!workspace.inbox?.open) return [];
  const botNames = new Map(workspace.state.bots.map(b => [b.id, b.name]));
  const chatTitles = new Map(workspace.state.chats.map(c => [c.id, c.title || "Chat"]));
  return workspace.inbox.service.host.openRequests().map(item => ({
    ...item, botName: botNames.get(item.botId) ?? item.botId, chatTitle: chatTitles.get(item.chatId) ?? "Chat",
  }));
}

function resourceCatalog(workspace) {
  const bots = (workspace.state?.bots ?? []).map((b) => ({
    id: b.id,
    name: b.name,
    ...(b.role ? { role: b.role } : {}),
  }));
  const chats = (workspace.state?.chats ?? [])
    .slice()
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
    .slice(0, 200)
    .map((c) => ({
      id: c.id,
      title: c.title || "Chat",
      botId: c.botId,
      shared: Array.isArray(c.botIds) && c.botIds.length > 1,
    }));
  const projects = (workspace.state?.projects ?? []).map((p) => ({ id: p.id, name: p.name }));
  const tree = workspace.wiki.tree();
  const folders = tree.folders.map(folder => ({ path: folder + "/", title: folder + "/" }));
  const pages = tree.pages.map(page => ({ path: page.path, title: page.title || page.path }));
  const wiki = [...folders, ...pages].slice(0, 300);
  const tasks = (workspace.state?.tasks ?? [])
    .slice(0, 200)
    .map((t) => ({ id: t.id, title: t.title, ...(t.status ? { status: t.status } : {}) }));
  const workflows = (workspace.workflows?.all ?? workspace.state?.workflows ?? []).map((w) => ({
    id: w.id,
    name: w.name,
  }));
  return { bots, chats, projects, wiki, tasks, workflows };
}

/**
 * Owner runtime handlers for external agents.
 * Every management mutation runs with `ownerActor()` from `external-agents/principals.mjs`.
 */
export function externalAgentHandlers({ workspace, getExternal = () => null, notify = () => {} }) {
  const principalsStore = () => {
    if (!workspace.inbox?.principals) throw new Error("External agents are not available on this host.");
    return workspace.inbox.principals;
  };
  const actor = (deviceId) => (deviceId ? ownerActor({ deviceId }) : ownerActor());

  const listenerInfo = () => {
    const ext = getExternal?.();
    const port = ext?.active !== false && Number.isInteger(ext?.port) && ext.port > 0 ? ext.port : undefined;
    return {
      active: Boolean(port),
      stream: Boolean(port && ext.streamStatus),
      ...(port ? { port } : {}),
      discoveryPath: "/.well-known/botkins-external",
      enrollPath: "/v1/enroll",
      inboxPath: "/v1/inbox",
      mcpPath: "/mcp",
    };
  };

  function validateSetup(change, previous) {
    if (change?.client !== undefined && !VALID_CLIENTS.has(change.client)) throw new Error("Choose a supported client.");
    const setup = cleanSetup({ ...previous, ...change });
    if (change?.pickup !== undefined && change.pickup !== setup.pickup) throw new Error("Choose a pickup mode supported by this client.");
    if (setup.pickup === "live" && !listenerInfo().stream) throw new Error("Start the external listener before choosing live pickup.");
    if (change?.intervalMinutes !== undefined && change.intervalMinutes !== setup.intervalMinutes) throw new Error("Choose scheduled pickup and a whole interval from 5 to 60 minutes.");
    return setup;
  }

  function buildOverview() {
    const store = principalsStore();
    const roles = store.listRoles();
    const roleNames = new Map(roles.map((r) => [r.id, r.name]));
    const invitationsRaw = store.listInvitations();
    const principalsRaw = store.listPrincipals();
    const uiPrefs = readUiPrefs(workspace.dir);
    const webhooks = safeWebhooks(workspace);
    const pending = safePending(workspace);
    const resources = resourceCatalog(workspace);
    const listener = listenerInfo();
    const botIds = resources.bots.map((b) => b.id);

    const invitationSetupByPrincipal = new Map();
    for (const inv of invitationsRaw) {
      if (inv.principalId && uiPrefs.invitations[inv.id]) {
        invitationSetupByPrincipal.set(inv.principalId, uiPrefs.invitations[inv.id]);
      }
    }

    const invitations = invitationsRaw.map((inv) => ({
      ...inv,
      roleName: roleNames.get(inv.roleId) ?? inv.roleId,
      ...(uiPrefs.invitations[inv.id] ? { setup: cleanSetup(uiPrefs.invitations[inv.id]) } : {}),
    }));

    const principals = principalsRaw.map((p) => {
      const effective = store.effectivePolicy(p.id);
      const latestEvent = store.auditLog({ principalId: p.id, limit: 1 })[0] ?? null;
      const ownWebhooks = webhooks.filter((w) => w.principalId === p.id);
      const ownQueued = pending.filter((q) => q.principalId === p.id).map(({ principalId: _pid, ...rest }) => rest);
      const savedSetup = cleanSetup(uiPrefs.principals[p.id] ?? invitationSetupByPrincipal.get(p.id), { client: "cli", pickup: "manual" });
      const pickup = savedSetup.pickup ?? "manual";
      const client = savedSetup.client ?? "cli";
      const connection = !listener.active ? { observed: "offline", streams: 0 }
        : getExternal()?.streamStatus?.(p.id) ?? { observed: "unverified", streams: 0 };
      return {
        id: p.id,
        profile: { ...p.profile },
        roleId: p.roleId,
        roleName: roleNames.get(p.roleId) ?? p.roleId,
        overrides: p.overrides ?? {},
        effective,
        status: p.status,
        origin: p.origin,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        ...(p.revokedAt ? { revokedAt: p.revokedAt } : {}),
        lastActivityAt: latestEvent?.at ?? p.updatedAt ?? null,
        activeCredentials: (p.credentials ?? []).filter((c) => c.status === "active").length,
        delivery: {
          ...connection,
          webhooks: ownWebhooks.length,
          queued: ownQueued.length,
          client,
          pickup,
          ...(savedSetup.intervalMinutes ? { intervalMinutes: savedSetup.intervalMinutes } : {}),
        },
        queuedItems: ownQueued,
        botCount: p.status === "active" ? countAccessibleBots(effective, botIds) : 0,
        latestEvent,
      };
    });

    return {
      listener,
      roles,
      principals,
      invitations,
      resources,
    };
  }

  function buildDetail(principalId) {
    const store = principalsStore();
    const raw = store.principal(principalId);
    if (!raw) throw new Error("There is no external agent " + principalId + ".");
    const overview = buildOverview();
    const principal = overview.principals.find((p) => p.id === principalId);
    if (!principal) throw new Error("There is no external agent " + principalId + ".");
    const webhooks = safeWebhooks(workspace)
      .filter((w) => w.principalId === principalId)
      .map(({ principalId: _pid, ...rest }) => rest);
    const bots = new Map(overview.resources.bots.map(b => [b.id, b.name]));
    const activity = workspace.inbox.service.host.activity(principalId, [...bots.keys()]).map(({ event, botId, open }) => ({
      eventId: event.eventId, threadId: event.threadId, type: event.type, at: event.at,
      actor: event.sender.kind === "external" ? principal.profile.name : bots.get(botId),
      text: workspace.scrubOutput(event.message?.text ?? "").slice(0, 500),
      attachments: (event.message?.attachments ?? []).map(file => workspace.scrubOutput(file.name)),
      decision: open && !!event.message?.choices,
    }));
    return {
      principal,
      activity,
      credentials: raw.credentials ?? [],
      audit: store.auditLog({ principalId, limit: 100 }),
      webhooks,
    };
  }

  return {
    externalAgentsOverview: () => buildOverview(),
    externalAgentDetail: (principalId) => buildDetail(principalId),
    externalAgentCreateInvitation: (input = {}) => {
      const store = principalsStore();
      const { roleId, overrides, note, ttlMs, setup: rawSetup } = input && typeof input === "object" ? input : {};
      const setup = validateSetup(rawSetup, { client: "cli", pickup: "scheduled", intervalMinutes: 10 });
      const { invitation, code } = store.createInvitation(
        {
          ...(roleId !== undefined && { roleId }),
          ...(overrides !== undefined && { overrides }),
          ...(note !== undefined && { note }),
          ...(ttlMs !== undefined && { ttlMs }),
        },
        actor(),
      );
      const uiPrefs = readUiPrefs(workspace.dir);
      uiPrefs.invitations[invitation.id] = setup;
      writeUiPrefs(workspace.dir, uiPrefs);
      const roleName = store.listRoles().find((r) => r.id === invitation.roleId)?.name ?? invitation.roleId;
      notify();
      return {
        invitation: { ...invitation, roleName, setup },
        code,
        setup,
      };
    },
    externalAgentRevokeInvitation: (invitationId) => {
      principalsStore().revokeInvitation(invitationId, actor());
      notify();
      return buildOverview();
    },
    externalAgentSetRole: (principalId, roleId) => {
      principalsStore().setPrincipalRole(principalId, roleId, actor());
      notify();
      return buildDetail(principalId);
    },
    externalAgentSetOverrides: (principalId, overrides) => {
      principalsStore().setPrincipalOverrides(principalId, overrides ?? {}, actor());
      notify();
      return buildDetail(principalId);
    },
    externalAgentSetSetup: (principalId, setup) => {
      const store = principalsStore();
      if (!store.principal(principalId)) throw new Error("There is no external agent " + principalId + ".");
      const uiPrefs = readUiPrefs(workspace.dir);
      const invitation = store.listInvitations().find(inv => inv.principalId === principalId);
      const prev = uiPrefs.principals[principalId] ?? uiPrefs.invitations[invitation?.id] ?? { client: "cli", pickup: "manual" };
      uiPrefs.principals[principalId] = validateSetup(setup, prev);
      writeUiPrefs(workspace.dir, uiPrefs);
      notify();
      return buildDetail(principalId);
    },
    externalAgentRevoke: (principalId) => {
      principalsStore().revokePrincipal(principalId, actor());
      notify();
      return buildOverview();
    },
    externalAgentSaveRole: (input) => {
      const store = principalsStore();
      const role = store.saveRole(input, actor());
      notify();
      return { role, roles: store.listRoles() };
    },
    externalAgentDeleteRole: (roleId) => {
      const store = principalsStore();
      store.deleteRole(roleId, actor());
      notify();
      return { roles: store.listRoles() };
    },
    externalAgentIssueCredential: (principalId) => {
      const issued = principalsStore().issueCredential(principalId, actor());
      notify();
      return issued;
    },
    externalAgentRotateCredential: (credentialId) => {
      const issued = principalsStore().rotateCredential(credentialId, actor());
      notify();
      return issued;
    },
    externalAgentRevokeCredential: (credentialId) => {
      const updated = principalsStore().revokeCredential(credentialId, actor());
      notify();
      return buildDetail(updated.id);
    },
    externalAgentAudit: (options = {}) => {
      const opts = options && typeof options === "object" ? options : {};
      return principalsStore().auditLog({
        ...(opts.principalId ? { principalId: opts.principalId } : {}),
        ...(Number.isInteger(opts.before) ? { before: opts.before } : {}),
        ...(Number.isInteger(opts.limit) ? { limit: opts.limit } : {}),
      });
    },
  };
}
