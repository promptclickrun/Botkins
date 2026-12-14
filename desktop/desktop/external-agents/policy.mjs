// What an external principal may do: the pure policy engine (no storage, no clock).
//
// An external principal is an agent that lives outside Botkins and enrolled with an invitation
// (principals.mjs). It is never the owner, never a team member and never a bot of this workspace.
// Its access is one policy:
//
//   bots       four independent grants, each a selector over bot ids:
//                view      it may see that the bot exists and read its public profile
//                send      it may send the bot messages, in its own threads
//                receive   the bot may send to it (deliver to its Inbox, ask it things)
//                delegate  work it started may be handed to the bot by another bot
//   resources  separate grants beyond its own threads: shared chats, projects, wiki pages,
//              tasks, attachments and workflows, each a selector plus the actions it covers
//   deny       explicit denies, by bot (per grant) and by resource id. A deny always wins.
//
// A selector is { mode, ids }:
//   none       nothing (the default for every grant)
//   selected   only the listed ids. A bot made later is not included.
//   all        every id, including ones made later
//   allExcept  every id except the listed ones, including ones made later
//
// A role (or a built-in template) is a whole policy. A principal names one and may carry
// overrides: a grant named in the overrides replaces the role's grant, and its denies are added
// to the role's. So the effective policy is predictable: it is the role's, grant by grant, except
// where the principal's own overrides say otherwise, minus every deny from either.
//
// Some actions are never an external principal's, whatever a policy says: approving the owner's
// prompts, administering the team, managing principals, invitations, roles or credentials, and
// anything else this file does not name. An unknown action is refused, never allowed.

export const BOT_GRANTS = Object.freeze(["view", "send", "receive", "delegate"]);
/** Each resource kind and the actions a grant on it can cover. */
export const RESOURCE_KINDS = Object.freeze({
  chats: Object.freeze(["read", "write"]),
  projects: Object.freeze(["read", "write"]),
  wiki: Object.freeze(["read", "write"]),
  tasks: Object.freeze(["read", "write"]),
  attachments: Object.freeze(["read", "write"]),
  workflows: Object.freeze(["read", "run"]),
});
export const SELECTOR_MODES = Object.freeze(["none", "selected", "all", "allExcept"]);
export const POLICY_LIMITS = Object.freeze({ ids: 500, id: 200 });

/**
 * Every action an external principal can be allowed, and what decides it. `thread.*` is about the
 * principal's own threads: another principal's thread is never readable or writable. When a
 * thread action names a bot, the bot grant applies too.
 */
export const ACTIONS = Object.freeze({
  "bot.view": Object.freeze({ bot: "view" }),
  "bot.send": Object.freeze({ bot: "send" }),
  "bot.receive": Object.freeze({ bot: "receive" }),
  "bot.delegate": Object.freeze({ bot: "delegate" }),
  "thread.read": Object.freeze({ thread: true, bot: "view" }),
  "thread.write": Object.freeze({ thread: true, bot: "send" }),
  "chat.read": Object.freeze({ resource: "chats", act: "read" }),
  "chat.write": Object.freeze({ resource: "chats", act: "write" }),
  "project.read": Object.freeze({ resource: "projects", act: "read" }),
  "project.write": Object.freeze({ resource: "projects", act: "write" }),
  "wiki.read": Object.freeze({ resource: "wiki", act: "read" }),
  "wiki.write": Object.freeze({ resource: "wiki", act: "write" }),
  "task.read": Object.freeze({ resource: "tasks", act: "read" }),
  "task.write": Object.freeze({ resource: "tasks", act: "write" }),
  "attachment.read": Object.freeze({ resource: "attachments", act: "read" }),
  "attachment.write": Object.freeze({ resource: "attachments", act: "write" }),
  "workflow.read": Object.freeze({ resource: "workflows", act: "read" }),
  "workflow.run": Object.freeze({ resource: "workflows", act: "run" }),
});

/** Families of actions that belong to the owner alone. Named so a refusal can say why. */
export const OWNER_ONLY = /^(owner|approval|team|principal|invitation|role|credential|device|settings|admin)\./;

export class PolicyError extends Error {
  constructor(message, code = "BAD_POLICY") {
    super(message);
    this.name = "PolicyError";
    this.code = code;
  }
}

const NONE = Object.freeze({ mode: "none", ids: Object.freeze([]) });
const freezeSelector = (mode, ids = []) => Object.freeze({ mode, ids: Object.freeze([...ids]) });
const freezeResource = (mode, ids = [], actions = []) => Object.freeze({ mode, ids: Object.freeze([...ids]), actions: Object.freeze([...actions]) });
const NO_RESOURCE = freezeResource("none");

const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// Control characters, marks that turn text around and characters that take no room.
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * A wiki id as the wiki spells it (desktop/wiki.mjs wikiPath and pagePath), or null when it is not
 * one: trimmed, NFC, forward slashes, no leading "./", and ".md" added to a page. One that ends in
 * "/" is a folder and keeps it. Hidden names, "..", empty parts and odd characters are refused.
 * The wiki ignores letter case, so ids are compared after foldWiki.
 */
export function wikiId(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const folder = /[\\/]$/.test(text);
  const path = text.normalize("NFC").replace(/\\/g, "/").replace(/^(\.?\/)+/, "").replace(/\/+$/, "");
  const parts = path.split("/");
  if (!path || path.length > 240 || parts.length > 6 || parts.some((part) => !part || part !== part.trim() || part.startsWith(".") || /[\0-\x1f<>:"|?*]/.test(part))) return null;
  return folder ? path + "/" : /\.md$/i.test(path) ? path : path + ".md";
}
const foldWiki = (id) => id.normalize("NFC").toLowerCase();

/** "*" (every id) is a deny's word only: in a grant it would read as one id named "*". */
function cleanIds(value, label, { kind, star = false } = {}) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PolicyError(label + " lists ids.");
  if (value.length > POLICY_LIMITS.ids) throw new PolicyError(label + " lists more than " + POLICY_LIMITS.ids + " ids.");
  const ids = [];
  for (const raw of value) {
    if (typeof raw !== "string" || !raw || raw.length > POLICY_LIMITS.id || UNSHOWN.test(raw)) throw new PolicyError(label + " holds an id that is not one line of text of up to " + POLICY_LIMITS.id + " characters.");
    if (raw === "*" && !star) throw new PolicyError(label + " can't list \"*\". Use the all mode instead.");
    const id = raw === "*" || kind !== "wiki" ? raw : wikiId(raw);
    if (!id) throw new PolicyError(label + " holds \"" + raw.slice(0, 80) + "\", which isn't a wiki path. Use one such as projects/website.md, or projects/ for a folder.");
    if (!ids.some((kept) => (kind === "wiki" ? foldWiki(kept) === foldWiki(id) : kept === id))) ids.push(id);
  }
  return ids.sort();
}

function cleanMode(value, label) {
  if (!SELECTOR_MODES.includes(value)) throw new PolicyError(label + " is one of " + SELECTOR_MODES.join(", ") + ".");
  return value;
}

/** A bot selector, checked and normalised. `none` and `all` keep no ids. */
export function cleanSelector(value, label = "A selector") {
  if (!plainObject(value)) throw new PolicyError(label + " is { mode, ids }.");
  if (Object.keys(value).some((key) => key !== "mode" && key !== "ids")) throw new PolicyError(label + " holds only mode and ids.");
  const mode = cleanMode(value.mode, label);
  const ids = cleanIds(value.ids, label);
  return freezeSelector(mode, mode === "selected" || mode === "allExcept" ? ids : []);
}

function cleanResource(kind, value, label) {
  if (!plainObject(value)) throw new PolicyError(label + " is { mode, ids, actions }.");
  if (Object.keys(value).some((key) => !["mode", "ids", "actions"].includes(key))) throw new PolicyError(label + " holds only mode, ids and actions.");
  const mode = cleanMode(value.mode, label);
  const ids = cleanIds(value.ids, label, { kind });
  const allowed = RESOURCE_KINDS[kind];
  const actions = value.actions === undefined ? [] : value.actions;
  if (!Array.isArray(actions) || actions.some((action) => !allowed.includes(action))) throw new PolicyError(label + " covers only " + allowed.join(" and ") + ".");
  const kept = allowed.filter((action) => actions.includes(action));
  if (mode === "none" || !kept.length) return NO_RESOURCE;
  return freezeResource(mode, mode === "selected" || mode === "allExcept" ? ids : [], kept);
}

// Bot ids are the caller's words, so maps keyed by them never inherit ("constructor", "__proto__").
const map = () => Object.create(null);
const own = (record, key) => (Object.hasOwn(record, key) ? record[key] : undefined);

function cleanDeny(value) {
  if (value === undefined) return { bots: map(), resources: map() };
  if (!plainObject(value) || Object.keys(value).some((key) => key !== "bots" && key !== "resources")) throw new PolicyError("deny holds bots and resources.");
  const bots = map();
  if (value.bots !== undefined) {
    if (!plainObject(value.bots)) throw new PolicyError("deny.bots maps a bot id to the grants it denies.");
    for (const [botId, grants] of Object.entries(value.bots)) {
      // A key of "*" denies those grants on every bot, including ones made later.
      cleanIds([botId], "deny.bots", { star: true });
      if (!Array.isArray(grants) || !grants.length || grants.some((grant) => grant !== "*" && !BOT_GRANTS.includes(grant))) throw new PolicyError("deny.bots." + botId + " lists grants (" + BOT_GRANTS.join(", ") + ") or \"*\".");
      bots[botId] = grants.includes("*") ? ["*"] : BOT_GRANTS.filter((grant) => grants.includes(grant));
    }
  }
  const resources = map();
  if (value.resources !== undefined) {
    if (!plainObject(value.resources)) throw new PolicyError("deny.resources maps a resource kind to ids.");
    for (const [kind, ids] of Object.entries(value.resources)) {
      if (!Object.hasOwn(RESOURCE_KINDS, kind)) throw new PolicyError("deny.resources has no kind " + kind + ".");
      const kept = cleanIds(ids, "deny.resources." + kind, { kind, star: true });
      if (kept.length) resources[kind] = kept.includes("*") ? ["*"] : kept;
    }
  }
  return { bots, resources };
}

const frozenMap = (record) => {
  const out = map();
  for (const [key, list] of Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1))) out[key] = Object.freeze([...list]);
  return Object.freeze(out);
};
const freezeDeny = ({ bots, resources }) => Object.freeze({ bots: frozenMap(bots), resources: frozenMap(resources) });

/**
 * A policy, checked and normalised. A whole policy (a role) fills every grant it leaves out with
 * none. A partial one (a principal's overrides) keeps only the grants it names.
 */
export function cleanPolicy(value, { partial = false } = {}) {
  if (value === undefined || value === null) value = {};
  if (!plainObject(value)) throw new PolicyError("A policy is an object with bots, resources and deny.");
  if (Object.keys(value).some((key) => !["bots", "resources", "deny"].includes(key))) throw new PolicyError("A policy holds bots, resources and deny, and nothing else.");
  const bots = {};
  if (value.bots !== undefined && !plainObject(value.bots)) throw new PolicyError("bots maps view, send, receive and delegate to selectors.");
  for (const key of Object.keys(value.bots ?? {})) if (!BOT_GRANTS.includes(key)) throw new PolicyError("bots has no grant " + key + ". The grants are " + BOT_GRANTS.join(", ") + ".");
  for (const grant of BOT_GRANTS) {
    if (value.bots?.[grant] !== undefined) bots[grant] = cleanSelector(value.bots[grant], "bots." + grant);
    else if (!partial) bots[grant] = NONE;
  }
  const resources = {};
  if (value.resources !== undefined && !plainObject(value.resources)) throw new PolicyError("resources maps a resource kind to a grant.");
  for (const key of Object.keys(value.resources ?? {})) if (!Object.hasOwn(RESOURCE_KINDS, key)) throw new PolicyError("resources has no kind " + key + ".");
  for (const kind of Object.keys(RESOURCE_KINDS)) {
    if (value.resources?.[kind] !== undefined) resources[kind] = cleanResource(kind, value.resources[kind], "resources." + kind);
    else if (!partial) resources[kind] = NO_RESOURCE;
  }
  const policy = { bots: Object.freeze(bots), resources: Object.freeze(resources) };
  if (!partial || value.deny !== undefined) policy.deny = freezeDeny(cleanDeny(value.deny));
  if (partial && !Object.keys(bots).length) delete policy.bots;
  if (partial && !Object.keys(resources).length) delete policy.resources;
  return Object.freeze(policy);
}

/** The policy that allows nothing. */
export const EMPTY_POLICY = cleanPolicy({});

/**
 * The built-in starting points. Each selects no bots until the owner picks them: `selected` with
 * nothing listed, so "default access is zero bots" holds for every template.
 */
export const TEMPLATES = Object.freeze([
  Object.freeze({ id: "xt_none", name: "No access", template: true, policy: EMPTY_POLICY }),
  Object.freeze({
    id: "xt_messenger",
    name: "Messenger",
    template: true,
    policy: cleanPolicy({ bots: { view: { mode: "selected" }, send: { mode: "selected" }, receive: { mode: "selected" } } }),
  }),
  Object.freeze({
    id: "xt_collaborator",
    name: "Collaborator",
    template: true,
    policy: cleanPolicy({
      bots: { view: { mode: "selected" }, send: { mode: "selected" }, receive: { mode: "selected" }, delegate: { mode: "selected" } },
      resources: {
        chats: { mode: "selected", actions: ["read"] },
        projects: { mode: "selected", actions: ["read"] },
        tasks: { mode: "selected", actions: ["read"] },
        attachments: { mode: "selected", actions: ["read"] },
      },
    }),
  }),
]);
export const DEFAULT_TEMPLATE = "xt_messenger";
export const templateOf = (id) => TEMPLATES.find((template) => template.id === id) ?? null;

/** The policy that applies: the role's, grant by grant, replaced by the overrides it names, plus every deny. */
export function effectivePolicy(rolePolicy, overrides) {
  const role = cleanPolicy(rolePolicy ?? {});
  const own = cleanPolicy(overrides ?? {}, { partial: true });
  const bots = Object.fromEntries(BOT_GRANTS.map((grant) => [grant, own.bots?.[grant] ?? role.bots[grant]]));
  const resources = Object.fromEntries(Object.keys(RESOURCE_KINDS).map((kind) => [kind, own.resources?.[kind] ?? role.resources[kind]]));
  const denyBots = map();
  for (const source of [role.deny, own.deny]) {
    for (const [botId, grants] of Object.entries(source?.bots ?? {})) {
      const merged = new Set([...(denyBots[botId] ?? []), ...grants]);
      denyBots[botId] = merged.has("*") ? ["*"] : BOT_GRANTS.filter((grant) => merged.has(grant));
    }
  }
  const denyResources = map();
  for (const source of [role.deny, own.deny]) {
    for (const [kind, ids] of Object.entries(source?.resources ?? {})) {
      const merged = [...new Set([...(denyResources[kind] ?? []), ...ids])].sort();
      denyResources[kind] = merged.includes("*") ? ["*"] : merged;
    }
  }
  return Object.freeze({ bots: Object.freeze(bots), resources: Object.freeze(resources), deny: freezeDeny({ bots: denyBots, resources: denyResources }) });
}

// Wiki ids are compared as the wiki does, without letter case. One ending in "/" is a folder: it
// covers every page under it.
function matches(kind, listed, id) {
  if (kind !== "wiki") return listed === id;
  const a = foldWiki(listed);
  const b = foldWiki(id);
  return a === b || (a.endsWith("/") && b.startsWith(a));
}
function selects(kind, selector, id) {
  if (selector.mode === "all") return true;
  if (selector.mode === "selected") return selector.ids.some((listed) => matches(kind, listed, id));
  if (selector.mode === "allExcept") return !selector.ids.some((listed) => matches(kind, listed, id));
  return false;
}

const refuse = (code, reason) => Object.freeze({ ok: false, code, reason });
export const ALLOWED = Object.freeze({ ok: true });

function botDecision(policy, grant, botId) {
  if (typeof botId !== "string" || !botId) return refuse("bad_request", "Name the bot.");
  for (const denied of [own(policy.deny.bots, botId), own(policy.deny.bots, "*")]) {
    if (denied && (denied.includes("*") || denied.includes(grant))) return refuse("denied", "Access to that bot is denied.");
  }
  if (!selects("bots", policy.bots[grant], botId)) return refuse("not_granted", "This agent has no " + grant + " access to that bot.");
  return ALLOWED;
}

/**
 * Whether `principalId`, under `policy`, may do `action` with `context`. Pure: the caller loads the
 * current policy each time, so a change or revocation applies to the very next decision.
 *
 * @param context.botId              the bot an action is about. A thread action must name it, or
 *                                   give null for a thread with no bot, so a forgotten field never
 *                                   skips the bot's grants and denies.
 * @param context.id                 the resource id (chat, project, wiki path, task, attachment,
 *                                   workflow). A wiki id must already be in the wiki's own form
 *                                   (wikiId), so no other spelling slips past a deny.
 * @param context.threadPrincipalId  the principal that owns the thread a thread action is about
 * @returns { ok: true } | { ok: false, code, reason }
 */
export function decide(policy, principalId, action, context = {}) {
  if (typeof action !== "string") return refuse("unknown_action", "That is not an action.");
  if (OWNER_ONLY.test(action)) return refuse("owner_only", "Only the owner can do that. An external agent never approves, administers or manages access.");
  const rule = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
  if (!rule) return refuse("unknown_action", "An external agent can't do " + action + ".");
  const ctx = plainObject(context) ? context : {};
  if (rule.thread) {
    if (typeof ctx.threadPrincipalId !== "string" || ctx.threadPrincipalId !== principalId) return refuse("not_own_thread", "An external agent reads and writes only its own threads.");
    return ctx.botId === null ? ALLOWED : botDecision(policy, rule.bot, ctx.botId);
  }
  if (rule.bot) return botDecision(policy, rule.bot, ctx.botId);
  const kind = rule.resource;
  if (typeof ctx.id !== "string" || !ctx.id) return refuse("bad_request", "Name the " + kind + " item.");
  if (kind === "wiki" && wikiId(ctx.id) !== ctx.id) return refuse("bad_request", "Give the wiki path as the wiki spells it, such as projects/website.md.");
  const denied = own(policy.deny.resources, kind);
  if (denied && (denied.includes("*") || denied.some((listed) => matches(kind, listed, ctx.id)))) return refuse("denied", "Access to that item is denied.");
  const grant = policy.resources[kind];
  if (!grant.actions.includes(rule.act) || !selects(kind, grant, ctx.id)) return refuse("not_granted", "This agent has no " + rule.act + " access to that item.");
  return ALLOWED;
}

/** The bots `policy` gives `grant` to, out of `botIds` (the bots that exist now). */
export function botsWith(policy, grant, botIds) {
  return (botIds ?? []).filter((botId) => botDecision(policy, grant, botId).ok);
}
