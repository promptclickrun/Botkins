// Shared types, policy helpers, summaries and setup guides for Settings › Team › External agents.
// Kept self-contained so both the desktop window and the phone app import the same rules.

export type ExternalBotGrant = "view" | "send" | "receive" | "delegate";
export type ExternalResourceKind = "chats" | "projects" | "wiki" | "tasks" | "attachments" | "workflows";
export type ExternalSelectorMode = "none" | "selected" | "all" | "allExcept";
export type ExternalUiSelectorMode = "selected" | "all" | "allExcept";
export type ExternalClientKind = "cli" | "mcp" | "sdk" | "a2a" | "json";
export type ExternalPickupMode = "manual" | "scheduled" | "live";

export type ExternalSelector = { mode: ExternalSelectorMode; ids: string[] };
export type ExternalResourceGrant = { mode: ExternalSelectorMode; ids: string[]; actions: string[] };
export type ExternalPolicy = {
  bots: Record<ExternalBotGrant, ExternalSelector>;
  resources: Record<ExternalResourceKind, ExternalResourceGrant>;
  deny: {
    bots: Record<string, (ExternalBotGrant | "*")[]>;
    resources: Partial<Record<ExternalResourceKind, string[]>>;
  };
};
export type ExternalPolicyPartial = {
  bots?: Partial<Record<ExternalBotGrant, { mode: ExternalSelectorMode; ids?: string[] }>>;
  resources?: Partial<Record<ExternalResourceKind, { mode: ExternalSelectorMode; ids?: string[]; actions?: string[] }>>;
  deny?: {
    bots?: Record<string, (ExternalBotGrant | "*")[]>;
    resources?: Partial<Record<ExternalResourceKind, string[]>>;
  };
};

export type ExternalProfile = {
  name: string;
  role?: string;
  about?: string;
  source?: string;
  emoji?: string;
};

export type ExternalRole = {
  id: string;
  name: string;
  policy: ExternalPolicy;
  template?: true;
  createdAt?: number;
  updatedAt?: number;
};

export type ExternalCredential = {
  id: string;
  status: "active" | "rotated" | "revoked";
  createdAt: number;
  replacedBy?: string;
  endedAt?: number;
};

export type ExternalAuditEvent = {
  seq: number;
  at: number;
  actor: { kind: "owner"; deviceId?: string } | { kind: "external"; principalId: string };
  action: string;
  principalId?: string;
  target?: string;
  detail: Record<string, unknown>;
};

export type ExternalSetupPrefs = {
  client?: ExternalClientKind;
  pickup?: ExternalPickupMode;
  intervalMinutes?: number;
};

export type ExternalDeliveryStatus = {
  observed: "offline" | "unverified" | "live" | "disconnected";
  streams?: number;
  webhooks: number;
  queued: number;
  client: ExternalClientKind;
  pickup: ExternalPickupMode;
  intervalMinutes?: number;
};

export type ExternalQueuedItem = {
  requestId: string;
  botId: string;
  botName?: string;
  chatId?: string;
  chatTitle?: string;
  state?: string;
  at?: number;
};

export type ExternalPrincipalSummary = {
  id: string;
  profile: ExternalProfile;
  roleId: string;
  roleName: string;
  overrides: ExternalPolicyPartial;
  effective: ExternalPolicy;
  status: "active" | "revoked";
  origin: string;
  createdAt: number;
  updatedAt: number;
  revokedAt?: number;
  lastActivityAt: number | null;
  activeCredentials: number;
  delivery: ExternalDeliveryStatus;
  queuedItems: ExternalQueuedItem[];
  botCount: number;
  latestEvent: ExternalAuditEvent | null;
};

export type ExternalInvitationSummary = {
  id: string;
  roleId: string;
  roleName: string;
  overrides: ExternalPolicyPartial;
  note?: string;
  createdAt: number;
  expiresAt: number;
  state: "open" | "redeemed" | "expired" | "revoked";
  principalId?: string;
  setup?: ExternalSetupPrefs;
};

export type ExternalListenerInfo = {
  active: boolean;
  stream?: boolean;
  port?: number;
  discoveryPath: "/.well-known/botkins-external";
  enrollPath: "/v1/enroll";
  inboxPath: "/v1/inbox";
  mcpPath: "/mcp";
};

export type ExternalResourceCatalog = {
  bots: { id: string; name: string; role?: string }[];
  chats: { id: string; title: string; botId: string; shared: boolean }[];
  projects: { id: string; name: string }[];
  wiki: { path: string; title: string }[];
  tasks: { id: string; title: string; status?: string }[];
  workflows: { id: string; name: string }[];
};

export type ExternalAgentsOverview = {
  listener: ExternalListenerInfo;
  roles: ExternalRole[];
  principals: ExternalPrincipalSummary[];
  invitations: ExternalInvitationSummary[];
  resources: ExternalResourceCatalog;
};

export type ExternalWebhookSummary = {
  subscriptionId: string;
  botId: string;
  threadId: string;
  attempts: number;
  hasPending: boolean;
};

export type ExternalAgentDetail = {
  principal: ExternalPrincipalSummary;
  activity?: ExternalThreadEvent[];
  credentials: ExternalCredential[];
  audit: ExternalAuditEvent[];
  webhooks: ExternalWebhookSummary[];
};

export type ExternalThreadEvent = {
  eventId: string;
  threadId: string;
  actor: string;
  at: number;
  type: string;
  text: string;
  attachments: string[];
  decision?: boolean;
};

export function threadActivity(activity: ExternalThreadEvent[] = []) {
  const byThread = new Map<string, ExternalThreadEvent[]>();
  for (const item of activity) {
    const items = byThread.get(item.threadId) ?? [];
    items.unshift(item);
    byThread.set(item.threadId, items);
  }
  return Array.from(byThread, ([id, items]) => ({ id, title: `Thread ${id.slice(0, 8)}`, items }));
}

export function activityLabel(event: ExternalThreadEvent) {
  if (event.decision) return "Needs your decision";
  const labels: Record<string, string> = { request: "Request", progress: "In progress", reply: "Reply", complete: "Completed", fail: "Failed", decline: "Declined", cancel: "Cancelled" };
  return labels[event.type] ?? event.type;
}

export type ExternalCreatedInvitation = {
  invitation: ExternalInvitationSummary;
  code: string;
  setup: Required<Pick<ExternalSetupPrefs, "client" | "pickup">> & { intervalMinutes?: number };
};

export type ExternalIssuedCredential = {
  principalId: string;
  credentialId: string;
  token: string;
};

export const EXTERNAL_AGENTS_CAPABILITY = "external-agents-v1";

export const EXTERNAL_BOT_GRANTS: readonly ExternalBotGrant[] = ["view", "send", "receive", "delegate"];

export const EXTERNAL_BOT_GRANT_LABELS: Record<ExternalBotGrant, { short: string; row: string; help: string }> = {
  view: { short: "See", row: "See bot", help: "Know this bot exists and read its public profile." },
  send: { short: "Send", row: "Send to bot", help: "Send messages and requests to this bot in its own threads." },
  receive: { short: "Receive", row: "Receive from bot", help: "Receive requests and messages from this bot in its Inbox." },
  delegate: { short: "Delegate", row: "Delegate to bot", help: "Let another bot hand off work this agent started to this bot." },
};

export const EXTERNAL_RESOURCE_KINDS: readonly {
  id: ExternalResourceKind;
  label: string;
  actions: readonly string[];
  help: string;
}[] = [
  { id: "chats", label: "Shared chats", actions: ["read", "write"], help: "Explicitly chosen shared or group chats beyond this agent's own threads." },
  { id: "projects", label: "Projects", actions: ["read", "write"], help: "Project context, checklists and files." },
  { id: "wiki", label: "Wiki", actions: ["read", "write"], help: "Selected wiki pages or folders (ending with /)." },
  { id: "tasks", label: "Tasks", actions: ["read", "write"], help: "Tasks on the Task Board." },
  { id: "attachments", label: "Attachments", actions: ["read", "write"], help: "File uploads and downloads in authorized threads." },
  { id: "workflows", label: "Workflows", actions: ["read", "run"], help: "View or start selected workflows." },
];

export const EXTERNAL_RESOURCE_ACTION_LABELS: Record<string, string> = {
  read: "Read",
  write: "Write",
  run: "Run",
};

export const EXTERNAL_TEMPLATE_NOTES: Record<string, string> = {
  xt_none: "No bot or resource access until you explicitly grant it.",
  xt_messenger: "See, send and receive on selected bots. Starts with zero bots.",
  xt_collaborator: "Bot access plus read-only grants on selected chats, projects, tasks and attachments. Starts with zero bots.",
};

export const EXTERNAL_CLIENT_OPTIONS: readonly { id: ExternalClientKind; label: string; help: string }[] = [
  { id: "cli", label: "CLI", help: "botkins-inbox command line on the agent's machine." },
  { id: "mcp", label: "MCP", help: "Remote MCP over private HTTPS (/mcp)." },
  { id: "sdk", label: "SDK", help: "TypeScript or Python Inbox client." },
  { id: "a2a", label: "A2A", help: "Interoperable Agent-to-Agent endpoint." },
  { id: "json", label: "JSON", help: "Inbox HTTP API with optional event streaming." },
];

export const EXTERNAL_PICKUP_OPTIONS: readonly { id: ExternalPickupMode; label: string; connectHelp: string; availabilityHelp: string }[] = [
  { id: "manual", label: "Manual", connectHelp: "Check on demand.", availabilityHelp: "Waits for someone to check." },
  { id: "scheduled", label: "Scheduled", connectHelp: "Set up a schedule on the client.", availabilityHelp: "Saving this preference does not install a schedule." },
  { id: "live", label: "Live", connectHelp: "Subscribe to the Inbox event stream.", availabilityHelp: "The client must open an event stream." },
];

type Listener = Pick<ExternalListenerInfo, "active" | "stream" | "port">;

export function scheduledIntervals(current?: number) {
  const values = [5, 10, 15, 30];
  if (current && Number.isInteger(current) && current >= 5 && current <= 60 && !values.includes(current)) {
    values.push(current);
    values.sort((a, b) => a - b);
  }
  return values;
}

export function clientOptions(listener?: Listener) {
  return EXTERNAL_CLIENT_OPTIONS.filter(c => c.id !== "json" || listener?.stream !== undefined);
}

export function pickupOptions(client: ExternalClientKind, listener?: Listener) {
  return EXTERNAL_PICKUP_OPTIONS.filter(option => option.id === "manual" ||
    (option.id === "scheduled" && (client === "cli" || client === "sdk")) ||
    (option.id === "live" && client === "json" && listener?.active && listener.stream));
}

export function supportedPickup(client: ExternalClientKind, pickup: ExternalPickupMode, listener?: Listener) {
  return pickupOptions(client, listener).some(option => option.id === pickup) ? pickup : "manual";
}

export const INVITATION_EXPIRY_OPTIONS: readonly { label: string; ms: number }[] = [
  { label: "1 hour", ms: 60 * 60_000 },
  { label: "1 day", ms: 24 * 60 * 60_000 },
  { label: "7 days", ms: 7 * 24 * 60 * 60_000 },
  { label: "30 days", ms: 30 * 24 * 60 * 60_000 },
];

export const EXTERNAL_OWNER_BOUNDARY_NOTE = "Team administration and owner approvals are never available.";
export const EXTERNAL_CLOSED_CLIENT_NOTE = "Botkins cannot open a closed client.";

export function emptyExternalPolicy(): ExternalPolicy {
  return {
    bots: {
      view: { mode: "none", ids: [] },
      send: { mode: "none", ids: [] },
      receive: { mode: "none", ids: [] },
      delegate: { mode: "none", ids: [] },
    },
    resources: {
      chats: { mode: "none", ids: [], actions: [] },
      projects: { mode: "none", ids: [], actions: [] },
      wiki: { mode: "none", ids: [], actions: [] },
      tasks: { mode: "none", ids: [], actions: [] },
      attachments: { mode: "none", ids: [], actions: [] },
      workflows: { mode: "none", ids: [], actions: [] },
    },
    deny: { bots: {}, resources: {} },
  };
}

export function cloneExternalPolicy(policy?: ExternalPolicy | null): ExternalPolicy {
  const base = emptyExternalPolicy();
  if (!policy) return base;
  for (const grant of EXTERNAL_BOT_GRANTS) {
    const sel = policy.bots?.[grant];
    if (sel) base.bots[grant] = { mode: sel.mode, ids: [...(sel.ids ?? [])] };
  }
  for (const kind of EXTERNAL_RESOURCE_KINDS) {
    const res = policy.resources?.[kind.id];
    if (res) base.resources[kind.id] = { mode: res.mode, ids: [...(res.ids ?? [])], actions: [...(res.actions ?? [])] };
  }
  for (const [botId, grants] of Object.entries(policy.deny?.bots ?? {})) {
    base.deny.bots[botId] = [...grants];
  }
  for (const [kind, ids] of Object.entries(policy.deny?.resources ?? {})) {
    if (Array.isArray(ids) && ids.length) base.deny.resources[kind as ExternalResourceKind] = [...ids];
  }
  return base;
}

/** Whether a bot is explicitly denied for all actions, or for one specific grant. */
export function isBotDenied(policy: ExternalPolicy, botId: string, grant?: ExternalBotGrant): boolean {
  const entries = [policy.deny?.bots?.[botId], policy.deny?.bots?.["*"]];
  for (const list of entries) {
    if (!Array.isArray(list) || !list.length) continue;
    if (list.includes("*")) return true;
    if (grant && list.includes(grant)) return true;
  }
  return false;
}

/** Whether a bot has explicit full deny (`deny.bots[botId]` includes "*" or all 4 grants). */
export function isBotFullyDenied(policy: ExternalPolicy, botId: string): boolean {
  const list = policy.deny?.bots?.[botId];
  if (!Array.isArray(list) || !list.length) return false;
  return list.includes("*") || EXTERNAL_BOT_GRANTS.every((g) => list.includes(g));
}

function selectorMatches(selector: ExternalSelector | undefined, id: string): boolean {
  if (!selector) return false;
  if (selector.mode === "all") return true;
  if (selector.mode === "selected") return selector.ids.includes(id);
  if (selector.mode === "allExcept") return !selector.ids.includes(id);
  return false;
}

/** Effective decision for one (bot, grant) cell: explicit denies always win. */
export function isBotGrantAllowed(policy: ExternalPolicy, botId: string, grant: ExternalBotGrant): boolean {
  if (isBotDenied(policy, botId, grant)) return false;
  return selectorMatches(policy.bots?.[grant], botId);
}

/** Human summary for one bot row in narrow / phone detail views. */
export function botAccessSummary(policy: ExternalPolicy, botId: string): {
  grants: Record<ExternalBotGrant, boolean>;
  deniedAll: boolean;
  count: number;
  summary: string;
} {
  const deniedAll = isBotFullyDenied(policy, botId) || isBotDenied(policy, botId);
  const grants: Record<ExternalBotGrant, boolean> = {
    view: isBotGrantAllowed(policy, botId, "view"),
    send: isBotGrantAllowed(policy, botId, "send"),
    receive: isBotGrantAllowed(policy, botId, "receive"),
    delegate: isBotGrantAllowed(policy, botId, "delegate"),
  };
  const on = EXTERNAL_BOT_GRANTS.filter((g) => grants[g]);
  let summary = "No access";
  if (isBotFullyDenied(policy, botId)) summary = "Denied";
  else if (on.length === 4) summary = "All 4 permissions";
  else if (on.length > 0) {
    const words = on.map((g) => EXTERNAL_BOT_GRANT_LABELS[g].short.toLowerCase());
    summary = words.length === 1
      ? words[0]![0]!.toUpperCase() + words[0]!.slice(1)
      : words[0]![0]!.toUpperCase() + words[0]!.slice(1) + (words.length === 2 ? " and " + words[1] : ", " + words.slice(1, -1).join(", ") + " and " + words[words.length - 1]);
  }
  return { grants, deniedAll, count: on.length, summary };
}

export function countAccessibleBots(policy: ExternalPolicy, botIds: readonly string[]): number {
  return botIds.filter((id) => EXTERNAL_BOT_GRANTS.some((g) => isBotGrantAllowed(policy, id, g))).length;
}

/** Infers the primary selector mode & future-bot switch state from a policy's bot grants. */
export function policyBotMode(policy: ExternalPolicy): { mode: ExternalUiSelectorMode; includeFutureBots: boolean } {
  const modes = EXTERNAL_BOT_GRANTS.map((g) => policy.bots?.[g]?.mode ?? "none");
  if (modes.some((m) => m === "allExcept")) return { mode: "allExcept", includeFutureBots: true };
  if (modes.some((m) => m === "all")) return { mode: "all", includeFutureBots: true };
  return { mode: "selected", includeFutureBots: false };
}

/**
 * Switches all bot grants cleanly between Selected, All, and All except while preserving explicit
 * denies (`deny.bots`) and sensible per-bot state.
 */
export function applyBotSelectorMode(
  policy: ExternalPolicy,
  nextMode: ExternalUiSelectorMode,
  allBotIds: readonly string[],
): ExternalPolicy {
  const next = cloneExternalPolicy(policy);
  const uniqueBots = [...new Set(allBotIds)].sort();
  if (nextMode === "all") {
    // Enable view, send, receive on all bots (including future bots) unless already explicitly granted on delegate too.
    const keepDelegate = next.bots.delegate.mode === "all" || next.bots.delegate.mode === "allExcept" || next.bots.delegate.ids.length > 0;
    next.bots.view = { mode: "all", ids: [] };
    next.bots.send = { mode: "all", ids: [] };
    next.bots.receive = { mode: "all", ids: [] };
    next.bots.delegate = keepDelegate ? { mode: "all", ids: [] } : { mode: "none", ids: [] };
    return next;
  }
  if (nextMode === "selected") {
    for (const grant of EXTERNAL_BOT_GRANTS) {
      const allowed = uniqueBots.filter((id) => isBotGrantAllowed(policy, id, grant));
      next.bots[grant] = allowed.length ? { mode: "selected", ids: allowed } : { mode: "selected", ids: [] };
    }
    return next;
  }
  // nextMode === "allExcept"
  for (const grant of EXTERNAL_BOT_GRANTS) {
    const active = policy.bots[grant].mode !== "none" || uniqueBots.some((id) => isBotGrantAllowed(policy, id, grant));
    if (!active && grant === "delegate") {
      next.bots[grant] = { mode: "none", ids: [] };
      continue;
    }
    const excluded = uniqueBots.filter((id) => !isBotGrantAllowed(policy, id, grant));
    next.bots[grant] = { mode: "allExcept", ids: excluded };
  }
  return next;
}

/** Toggles "Include future bots" on or off while keeping current bot allowances and explicit denies. */
export function toggleIncludeFutureBots(
  policy: ExternalPolicy,
  include: boolean,
  allBotIds: readonly string[],
): ExternalPolicy {
  if (!include) return applyBotSelectorMode(policy, "selected", allBotIds);
  const uniqueBots = [...new Set(allBotIds)].sort();
  const next = cloneExternalPolicy(policy);
  for (const grant of EXTERNAL_BOT_GRANTS) {
    const allowed = uniqueBots.filter((id) => isBotGrantAllowed(policy, id, grant));
    if (allowed.length === 0 && grant === "delegate") {
      next.bots[grant] = { mode: "none", ids: [] };
      continue;
    }
    const excluded = uniqueBots.filter((id) => !allowed.includes(id));
    next.bots[grant] = excluded.length === 0 ? { mode: "all", ids: [] } : { mode: "allExcept", ids: excluded };
  }
  return next;
}

/** Toggles one (botId, grant) permission cell in the policy. */
export function toggleBotGrant(
  policy: ExternalPolicy,
  botId: string,
  grant: ExternalBotGrant,
  enabled: boolean,
  allBotIds: readonly string[],
): ExternalPolicy {
  const next = cloneExternalPolicy(policy);
  // If enabling a grant on an explicitly denied bot, remove the explicit deny for that grant (or "*" -> remaining 3 grants).
  if (enabled && next.deny.bots[botId]?.length) {
    const current = next.deny.bots[botId]!;
    const expanded = current.includes("*") ? [...EXTERNAL_BOT_GRANTS] : [...current];
    const remaining = expanded.filter((g) => g !== grant);
    if (remaining.length) next.deny.bots[botId] = remaining;
    else delete next.deny.bots[botId];
  }
  const sel = next.bots[grant];
  if (sel.mode === "all") {
    if (!enabled) {
      next.bots[grant] = { mode: "allExcept", ids: [botId] };
    }
  } else if (sel.mode === "allExcept") {
    const excluded = new Set(sel.ids);
    if (enabled) excluded.delete(botId);
    else excluded.add(botId);
    const list = [...excluded].sort();
    next.bots[grant] = list.length ? { mode: "allExcept", ids: list } : { mode: "all", ids: [] };
  } else {
    // "none" or "selected"
    const picked = new Set(sel.mode === "selected" ? sel.ids : []);
    if (enabled) picked.add(botId);
    else picked.delete(botId);
    const list = [...picked].sort();
    next.bots[grant] = list.length ? { mode: "selected", ids: list } : { mode: "selected", ids: [] };
  }
  // If the current policy had future bots on for other grants and this grant was "none" when enabling, keep it "selected" unless user picks All/All except.
  void allBotIds;
  return next;
}

/** Sets or clears an explicit deny for all actions on a bot (`deny.bots[botId] = ["*"]`). */
export function toggleBotExplicitDeny(policy: ExternalPolicy, botId: string, denied: boolean): ExternalPolicy {
  const next = cloneExternalPolicy(policy);
  if (denied) {
    next.deny.bots[botId] = ["*"];
  } else {
    delete next.deny.bots[botId];
  }
  return next;
}

/** Switches a resource kind on (defaults to Selected + Read only) or off (None). */
export function toggleResourceEnabled(
  policy: ExternalPolicy,
  kind: ExternalResourceKind,
  enabled: boolean,
): ExternalPolicy {
  const next = cloneExternalPolicy(policy);
  if (!enabled) {
    next.resources[kind] = { mode: "none", ids: [], actions: [] };
    return next;
  }
  const current = next.resources[kind];
  next.resources[kind] = {
    mode: current.mode === "none" ? "selected" : current.mode,
    ids: current.mode === "none" ? [] : [...current.ids],
    actions: current.actions.length ? [...current.actions] : ["read"],
  };
  return next;
}

export function setResourceGrant(
  policy: ExternalPolicy,
  kind: ExternalResourceKind,
  patch: Partial<ExternalResourceGrant>,
): ExternalPolicy {
  const next = cloneExternalPolicy(policy);
  const current = next.resources[kind];
  const mode = patch.mode ?? current.mode;
  const actions = patch.actions ?? current.actions;
  const ids = mode === "selected" || mode === "allExcept" ? [...new Set(patch.ids ?? current.ids)].sort() : [];
  if (mode === "none" || actions.length === 0) {
    next.resources[kind] = { mode: "none", ids: [], actions: [] };
  } else {
    next.resources[kind] = { mode, ids, actions: [...actions] };
  }
  return next;
}

export function toggleResourceId(
  policy: ExternalPolicy,
  kind: ExternalResourceKind,
  id: string,
  checked: boolean,
): ExternalPolicy {
  const current = policy.resources[kind];
  const ids = new Set(current.ids);
  if (checked) ids.add(id);
  else ids.delete(id);
  return setResourceGrant(policy, kind, {
    mode: current.mode === "none" ? "selected" : current.mode,
    actions: current.actions.length ? current.actions : ["read"],
    ids: [...ids],
  });
}

export function resourceEnabled(grant: ExternalResourceGrant | undefined): boolean {
  return !!grant && grant.mode !== "none" && grant.actions.length > 0;
}

export function resourceSummary(grant: ExternalResourceGrant | undefined): string {
  if (!resourceEnabled(grant)) return "Off";
  const acts = grant!.actions.map((a) => EXTERNAL_RESOURCE_ACTION_LABELS[a] ?? a).join(" & ");
  if (grant!.mode === "all") return `All · ${acts}`;
  if (grant!.mode === "allExcept") return `All except ${grant!.ids.length} · ${acts}`;
  return grant!.ids.length === 0 ? `Selected (0) · ${acts}` : `${grant!.ids.length} selected · ${acts}`;
}

/** Converts an edited full policy into the exact overrides object sent to setPrincipalOverrides / createInvitation. */
export function policyAsOverrides(policy: ExternalPolicy): ExternalPolicyPartial {
  const bots: ExternalPolicyPartial["bots"] = {};
  for (const grant of EXTERNAL_BOT_GRANTS) {
    const sel = policy.bots[grant];
    bots[grant] = sel.mode === "selected" || sel.mode === "allExcept"
      ? { mode: sel.mode, ids: [...sel.ids] }
      : { mode: sel.mode };
  }
  const resources: ExternalPolicyPartial["resources"] = {};
  for (const kind of EXTERNAL_RESOURCE_KINDS) {
    const res = policy.resources[kind.id];
    if (!resourceEnabled(res)) {
      resources[kind.id] = { mode: "none", actions: [] };
    } else {
      resources[kind.id] = res.mode === "selected" || res.mode === "allExcept"
        ? { mode: res.mode, ids: [...res.ids], actions: [...res.actions] }
        : { mode: res.mode, actions: [...res.actions] };
    }
  }
  return {
    bots,
    resources,
    deny: {
      bots: Object.fromEntries(Object.entries(policy.deny.bots).filter(([, list]) => list.length > 0)),
      resources: Object.fromEntries(Object.entries(policy.deny.resources).filter(([, list]) => Array.isArray(list) && list.length > 0)),
    },
  };
}

/** Plain-language summary of changes between two policies for the "Review access" confirmation step. */
export function diffPolicySummary(
  before: ExternalPolicy,
  after: ExternalPolicy,
  bots: readonly { id: string; name: string }[],
): string[] {
  const notes: string[] = [];
  const beforeMode = policyBotMode(before);
  const afterMode = policyBotMode(after);
  if (beforeMode.includeFutureBots !== afterMode.includeFutureBots) {
    notes.push(afterMode.includeFutureBots ? "Future bots will be included automatically." : "Future bots will start with no access.");
  }
  for (const bot of bots) {
    const prevDenied = isBotFullyDenied(before, bot.id);
    const nextDenied = isBotFullyDenied(after, bot.id);
    if (prevDenied !== nextDenied) {
      notes.push(nextDenied ? `${bot.name}: explicitly denied.` : `${bot.name}: explicit denial removed.`);
      continue;
    }
    const added: string[] = [];
    const removed: string[] = [];
    for (const grant of EXTERNAL_BOT_GRANTS) {
      const was = isBotGrantAllowed(before, bot.id, grant);
      const now = isBotGrantAllowed(after, bot.id, grant);
      if (!was && now) added.push(EXTERNAL_BOT_GRANT_LABELS[grant].short);
      if (was && !now) removed.push(EXTERNAL_BOT_GRANT_LABELS[grant].short);
    }
    if (added.length) notes.push(`${bot.name}: + ${added.join(", ")}`);
    if (removed.length) notes.push(`${bot.name}: − ${removed.join(", ")}`);
  }
  for (const kind of EXTERNAL_RESOURCE_KINDS) {
    const prev = resourceSummary(before.resources[kind.id]);
    const next = resourceSummary(after.resources[kind.id]);
    if (prev !== next) notes.push(`${kind.label}: ${prev} → ${next}`);
    else if (before.resources[kind.id].ids.some(id => !after.resources[kind.id].ids.includes(id))) {
      notes.push(`${kind.label}: selected items changed.`);
    }
  }
  return notes;
}

export function deliveryStatusBadge(delivery: Pick<ExternalDeliveryStatus, "observed" | "webhooks" | "streams">): {
  label: string;
  tone: "ok" | "neutral";
} {
  if (delivery.observed === "live" && (delivery.streams ?? 0) > 0) return { label: "Live", tone: "ok" };
  if (delivery.observed === "offline") return { label: "Listener off", tone: "neutral" };
  if (delivery.observed === "disconnected") return { label: "Disconnected", tone: "neutral" };
  return { label: "Unverified", tone: "neutral" };
}

export function auditActionLabel(action: string): string {
  const map: Record<string, string> = {
    "role.save": "Template saved",
    "role.delete": "Template deleted",
    "invitation.create": "Invitation created",
    "invitation.revoke": "Invitation revoked",
    "principal.enroll": "Agent enrolled",
    "principal.adopt": "Legacy identity adopted",
    "principal.role": "Template changed",
    "principal.overrides": "Access updated",
    "principal.revoke": "Access revoked",
    "principal.profile": "Profile updated",
    "credential.issue": "Credential issued",
    "credential.rotate": "Credential rotated",
    "credential.revoke": "Credential revoked",
  };
  return map[action] ?? action;
}

export function revokeImpactText(principal: Pick<ExternalPrincipalSummary, "profile" | "botCount" | "delivery">): {
  title: string;
  body: string;
  footnote: string;
} {
  const name = principal.profile.name || "This agent";
  const botsPhrase = principal.botCount === 0
    ? "all bots"
    : principal.botCount === 1
      ? "1 bot"
      : `${principal.botCount} bots`;
  const queuePhrase = principal.delivery.queued > 0
    ? ` It can no longer pick up ${principal.delivery.queued === 1 ? "the queued request" : `${principal.delivery.queued} queued requests`} or send replies.`
    : " It can no longer pick up queued requests or send replies.";
  return {
    title: `Revoke ${name}’s access?`,
    body: `${name} will lose access to ${botsPhrase} across all connections.${queuePhrase} This affects every thread.`,
    footnote: "Past messages and the audit record stay. Reconnecting requires a new invitation.",
  };
}

/**
 * Generates copy-ready, secret-free client setup instructions for Design A's Setup screen.
 * Never embeds an invitation code or credential token directly in the copied guide.
 */
export function buildSetupGuide(input: {
  name: string;
  client: ExternalClientKind;
  pickup: ExternalPickupMode;
  intervalMinutes?: number;
  listener?: Listener;
  hostName?: string;
}): {
  headline: string;
  steps: { title: string; detail: string; badge?: string }[];
  note: string;
  copyText: string;
} {
  const name = input.name.trim() || "External agent";
  const clientLabel = EXTERNAL_CLIENT_OPTIONS.find((c) => c.id === input.client)?.label ?? "CLI";
  const pickup = supportedPickup(input.client, input.pickup, input.listener);
  const pickupLabel = EXTERNAL_PICKUP_OPTIONS.find(p => p.id === pickup)?.label;
  const interval = input.intervalMinutes && Number.isInteger(input.intervalMinutes) && input.intervalMinutes >= 5 && input.intervalMinutes <= 60 ? input.intervalMinutes : 10;
  const headline = input.client === "a2a" ? "A2A · Call Botkins" : `${clientLabel} · ${pickupLabel} pickup`;
  const host = input.listener?.active
    ? `Use a private HTTPS proxy to the listener at 127.0.0.1:${input.listener.port}.`
    : "First set BOTKINS_EXTERNAL_PORT on the host, restart Botkins and connect the loopback listener to a private HTTPS proxy.";
  const enrollment = "POST /v1/enroll once with the invitation code and profile.name in JSON. Store the returned token privately. Use Authorization: Bearer <token> on subsequent requests.";
  const instructions = {
    cli: ["Set BOTKINS_INBOX_HOME to a separate private directory. Replace the example origin and name. Run botkins-inbox connect https://agents.example.org Example < invitation.txt with the invitation in a private file. Run botkins-inbox bots to find the bot ID.",
      pickup === "scheduled" ? `Run botkins-inbox guide BOT_ID --minutes ${interval}. Use the client's scheduler to run botkins-inbox poll BOT_ID --json every ${interval} minutes.` : "Run botkins-inbox poll BOT_ID --json on demand."],
    sdk: ["Use Inbox.connect(origin, code, profile) once with a private BOTKINS_INBOX_HOME. Reopen with Inbox.open() and call poll(botId, deliver).",
      pickup === "scheduled" ? `Schedule the poll example in integrations/inbox/examples every ${interval} minutes on the client. Avoid overlapping runs.` : "Run the TypeScript or Python poll example in integrations/inbox/examples with the bot ID."],
    mcp: [enrollment, "Initialize a stateless Streamable HTTP client at /mcp. Call inbox_bots, then inbox_available with a botId. Use inbox_read with your last processed cursor after a disconnect."],
    json: [enrollment, pickup === "live"
      ? 'POST /v1/inbox/subscribe with {"botId":"BOT_ID","modes":["stream"]}. Read SSE events. Reconnect with the last processed cursor.'
      : "POST /v1/inbox/read with botId and your last processed cursor. Use /v1/inbox/available to check for work."],
    a2a: [enrollment, "After enrollment, authenticate GET /.well-known/agent-card.json and POST /a2a with that bearer token. Select a skill and send message/send using A2A 0.3.0 JSON-RPC. Check the task with tasks/get."],
  };
  const [connect, check] = instructions[input.client];
  const steps = [
    { title: "1. Check the host", detail: `${host} Check GET /.well-known/botkins-external for supported endpoints.` },
    { title: "2. Enroll a separate profile", detail: connect },
    { title: input.client === "a2a" ? "3. Call a Botkins bot" : "3. Check for work", detail: check },
  ];
  const note = input.client === "a2a"
    ? "For the opposite direction, configure a remote peer on the Botkins host with BOTKINS_A2A_PEERS_FILE and restart it. Use a separate credential for the remote endpoint. Enrollment alone does not configure that peer."
    : pickup === "scheduled" ? "This guide does not install a schedule. An empty check should end silently without a model call."
    : "Send a test request and confirm the reply in its original thread. Saving a preference does not start a client.";
  const copyText = [`Set up ${name}${input.hostName ? ` on ${input.hostName}` : ""}`, headline, ...steps.map(s => `${s.title}\n${s.detail}`), note].join("\n\n");
  return { headline, steps, note, copyText };
}
