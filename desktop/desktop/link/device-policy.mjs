// Who may use what on a paired phone ("device-policy-v1"): the phone's own choices, per source, with
// narrower limits for single bots. The phone keeps the whole policy and sends each computer its own
// slice (`link.device.sources`); a computer from before gets only the old switches (`legacySources`).
// Both ends resolve the same policy at execution, deny-first: a missing or unreadable choice is Off,
// a limit for a bot can only narrow the phone's choice, and a caller whose identity is incomplete
// gets the narrowest limit it could match. Plain JavaScript with no Node or React Native APIs: the
// phone (src/device/policy.ts) and the computer (device.mjs) import it as it is.

/** A computer that resolves this policy and asks before each use ("Ask each time"). */
export const DEVICE_POLICY_CAPABILITY = "device-policy-v1";
export const POLICY_VERSION = 2;
/** Every choice a source can have, narrowest first. A source offers only those it supports (`choicesOf`). */
export const CHOICES = ["off", "ask", "read", "interact"];
/** A standing grant for this long after "Allow for this session", at most. */
export const SESSION_GRANT_MS = 10 * 60_000;
/** A one-use approval must be used this soon after it was given. */
export const ONCE_GRANT_MS = 60_000;
const MAX_OVERRIDES = 400;
const MAX_ID = 200;
const RANK = { off: 0, read: 1, interact: 2 };
const OFF = Object.freeze({ level: "off", ask: false });

/**
 * What each source supports. `levels`: the standing levels some tool needs. `session`: a source whose
 * use is sensitive while it lasts, so an approval may be kept for a short session. `askOnly`: no
 * standing grant at all, only Ask each time. `finalConsent`: the person still confirms the last step
 * on the phone (Send, or starting a screen session); device access never replaces it. `capability`:
 * both the computer and the phone must name it before the source is offered. Messages and Screen
 * Assistance are registered here for the tasks that add their tools.
 */
export const SOURCE_RULES = Object.freeze({
  alarms: Object.freeze({ levels: ["read", "interact"] }),
  calendar: Object.freeze({ levels: ["read", "interact"] }),
  reminders: Object.freeze({ levels: ["read", "interact"], capability: "device-reminders-v1" }),
  homekit: Object.freeze({ levels: ["read", "interact"], capability: "device-homekit-v1" }),
  contacts: Object.freeze({ levels: ["read", "interact"] }),
  health: Object.freeze({ levels: ["read", "interact"] }),
  // Interact is the phone's "Always": the phone also reads location in the background. Phones send
  // computers read at most, so older computers keep offering phone_location.
  location: Object.freeze({ levels: ["read", "interact"], session: true }),
  photos: Object.freeze({ levels: ["read", "interact"] }),
  music: Object.freeze({ levels: ["read", "interact"] }),
  mail: Object.freeze({ levels: ["interact"], finalConsent: "send" }),
  // Compose only: a bot fills in a message, the person sends it from the system sheet.
  messages: Object.freeze({ levels: ["interact"], finalConsent: "send", capability: "device-messages-v1" }),
  // One individual screen session at a time, each started by the person.
  screen: Object.freeze({ levels: ["read"], session: true, askOnly: true, finalConsent: "screen-session", capability: "device-screen-v1" }),
});
export const POLICY_SOURCES = Object.freeze(Object.keys(SOURCE_RULES));

/** Whether a source can be offered: known, and every capability it needs is named by both ends. */
export function sourceAvailable(source, ...capabilityLists) {
  const rule = Object.hasOwn(SOURCE_RULES, source) ? SOURCE_RULES[source] : null;
  if (!rule) return false;
  return !rule.capability || capabilityLists.every((list) => Array.isArray(list) && list.includes(rule.capability));
}

/** The choices a source offers, narrowest first. */
export function choicesOf(source) {
  const rule = Object.hasOwn(SOURCE_RULES, source) ? SOURCE_RULES[source] : null;
  if (!rule) return [];
  return ["off", "ask", ...(rule.askOnly ? [] : rule.levels)];
}

/** A choice as what it allows: the highest level, and whether each use is asked first. */
export function decisionOf(source, choice) {
  const rule = Object.hasOwn(SOURCE_RULES, source) ? SOURCE_RULES[source] : null;
  if (!rule || choice === "off" || !choicesOf(source).includes(choice)) return OFF;
  if (choice === "ask") return { level: rule.levels[rule.levels.length - 1], ask: true };
  return { level: choice, ask: false };
}

/** The narrower of two decisions: the lower level, and asking when either asks. */
export function meet(a, b) {
  const level = RANK[a?.level] <= RANK[b?.level] ? a.level : b?.level;
  if (!Object.hasOwn(RANK, level) || level === "off") return OFF;
  return { level, ask: !!(a.ask || b.ask) };
}

/** Whether a decision lets a tool that needs `level` run (after the approval it may need). */
export function allowsLevel(decision, level) {
  return RANK[decision?.level ?? "off"] >= (RANK[level] ?? 3) && level !== "off";
}

/** Whether `next` reaches past `before`: a higher level, or no longer asking. */
export function widens(before, next) {
  return RANK[next.level] > RANK[before.level] || (next.level !== "off" && before.ask && !next.ask);
}

const id = (value) => typeof value === "string" && value.length > 0 && value.length <= MAX_ID && !/[\u0000-\u001f]/.test(value);

/**
 * A policy as it may be kept: `{ v: 2, ceiling, overrides }`, with known sources and supported
 * choices only and Off left out. Anything unreadable is all Off. `hosted` keeps each limit's paired
 * computer (`host`), as the phone does; the computer keeps only its own slice, with no `host`.
 */
export function cleanPolicy(raw, { hosted = false } = {}) {
  const ceiling = {};
  const overrides = [];
  if (!raw || typeof raw !== "object" || raw.v !== POLICY_VERSION) return { v: POLICY_VERSION, ceiling, overrides };
  const given = raw.ceiling && typeof raw.ceiling === "object" ? raw.ceiling : {};
  for (const source of POLICY_SOURCES) {
    const choice = given[source];
    if (choice !== "off" && choicesOf(source).includes(choice)) ceiling[source] = choice;
  }
  const seen = new Map();
  if (!Array.isArray(raw.overrides) || raw.overrides.length > MAX_OVERRIDES) return migrateSources({});
  for (const entry of Array.isArray(raw.overrides) ? raw.overrides.slice(0, MAX_OVERRIDES) : []) {
    if (!entry || typeof entry !== "object" || !id(entry.agent) || !id(entry.person) || !choicesOf(entry.source).includes(entry.choice)) return migrateSources({});
    if (hosted && !id(entry.host)) return migrateSources({});
    const kept = { ...(hosted && { host: entry.host }), person: entry.person, agent: entry.agent, source: entry.source, choice: entry.choice };
    seen.set(JSON.stringify([kept.host ?? "", kept.person, kept.agent, kept.source]), kept);
  }
  overrides.push(...seen.values());
  // A v1 control grant promised not to share inventory. Never infer v2 from its level.
  return { v: POLICY_VERSION, ceiling, overrides, ...(ceiling.calendar && raw.calendarAgenda === true && { calendarAgenda: true }), ...(ceiling.homekit && raw.homekitV2 === true && { homekitV2: true }),
    ...(ceiling.homekit === "interact" && raw.homekitV2 === true && raw.homeReadback === true && { homeReadback: true }) };
}

/**
 * The old switches (`{ calendar: "read", … }`, read or interact per source) as a policy. Only levels
 * a source supported become choices, so nothing is granted that wasn't before; the rest is Off.
 */
export function migrateSources(sources) {
  const ceiling = {};
  const given = sources && typeof sources === "object" ? sources : {};
  for (const source of POLICY_SOURCES) {
    const level = given[source];
    if ((level === "read" || level === "interact") && SOURCE_RULES[source].levels.includes(level) && !SOURCE_RULES[source].askOnly) ceiling[source] = level;
  }
  return { v: POLICY_VERSION, ceiling, overrides: [] };
}

/**
 * What a policy allows one caller for one source. `who` is `{ host, agent, people }`: the paired
 * computer's id (the phone's side), the bot's id as that computer knows it (never a name), and
 * whose turn it is ("owner" or member ids). A limit applies when its computer, bot and person
 * match; a field the caller can't name matches every limit, so the narrowest one applies.
 */
export function resolve(policy, source, who = {}) {
  let decision = decisionOf(source, policy?.ceiling?.[source] ?? "off");
  if (decision.level === "off") return OFF;
  const people = (Array.isArray(who.people) ? who.people : who.person != null ? [who.person] : []).filter(id);
  const agent = id(who.agent) ? who.agent : null;
  const host = id(who.host) ? who.host : null;
  for (const entry of Array.isArray(policy?.overrides) ? policy.overrides : []) {
    if (!entry || entry.source !== source) continue;
    if (entry.host !== undefined && host !== null && entry.host !== host) continue;
    if (entry.agent !== "*" && agent !== null && entry.agent !== agent) continue;
    if (entry.person !== "*" && people.length && !people.includes(entry.person)) continue;
    decision = meet(decision, decisionOf(source, entry.choice));
  }
  return decision;
}

/** How far a source reaches at all (ask included): what the OS must allow, and what old views show. */
export function reachOf(policy) {
  const out = {};
  for (const source of POLICY_SOURCES) {
    const decision = decisionOf(source, policy?.ceiling?.[source] ?? "off");
    if (decision.level !== "off") out[source] = decision.level;
  }
  return out;
}

/**
 * The switches for a computer from before this policy. It can't ask first, so Ask each time is Off
 * there; the phone still applies each bot's limit when it answers. Only the original sources.
 */
export function legacySources(policy, sources = ["alarms", "calendar", "contacts", "health", "location", "photos", "music", "mail"]) {
  const out = {};
  for (const source of sources) {
    const decision = decisionOf(source, policy?.ceiling?.[source] ?? "off");
    if (decision.level !== "off" && !decision.ask) out[source] = decision.level;
  }
  return out;
}

/** One computer's slice of the phone's policy: the device-wide choices and that computer's limits. */
export function hostPolicy(policy, host) {
  const clean = cleanPolicy(policy, { hosted: true });
  return {
    v: POLICY_VERSION,
    ceiling: clean.ceiling,
    ...(clean.homekitV2 && { homekitV2: true }),
    ...(clean.homeReadback && { homeReadback: true }),
    ...(clean.calendarAgenda && { calendarAgenda: true }),
    overrides: clean.overrides.filter((entry) => entry.host === host).map(({ host: _host, ...rest }) => rest),
  };
}

/** A value as JSON with its keys sorted, so the same request reads the same on both ends. */
export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map((item) => canonical(item === undefined ? null : item)).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value ?? null);
}

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * The fingerprint of one proposed use: the phone, the tool, its exact arguments, the bot and the
 * people. A one-use approval names it, and the phone checks it again, so changed arguments, another
 * bot or another phone can't use it. `sha256` is the platform's hash ((text) => bytes).
 */
export function actionDigest(sha256, { deviceId, tool, args, agent, people }) {
  const text = canonical({ v: 1, d: deviceId ?? null, t: tool ?? null, a: args ?? {}, b: agent ?? null, p: [...(people ?? [])].filter(id).sort() });
  return hex(sha256(text));
}

/** What a session approval covers: one phone, one source and level, one bot, one chat, the same people. */
export function sessionScope({ deviceId, source, level, agent, chatId, people }) {
  return canonical({ d: deviceId ?? null, s: source ?? null, l: level ?? null, b: agent ?? null, c: chatId ?? null, p: [...(people ?? [])].filter(id).sort() });
}

/**
 * Whether an approval sent with an ask has the right shape and covers it. The caller also keeps a
 * one-use approval from being used twice, and drops session approvals when the link reconnects.
 */
export function grantCovers(grant, { digest, scope }) {
  if (!grant || typeof grant !== "object" || grant.v !== 1 || !id(grant.id)) return false;
  if (grant.kind === "once") return typeof grant.digest === "string" && grant.digest === digest;
  if (grant.kind === "session") return typeof grant.scope === "string" && grant.scope === scope;
  return false;
}
