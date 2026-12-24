// Golden cases for device-policy.mjs and notify-targets.mjs.
import { createHash } from "node:crypto";
import * as P from "../../../../../mobile/link-host/device-policy.mjs";
import * as N from "../../../../../mobile/link-host/notify-targets.mjs";
import * as X from "../../../../../mobile/link-host/proactive-rules.mjs";
import { recorder, share, resetRefs, bulk } from "./lib.mjs";
import * as W from "../world.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest();

/** A notify context as the golden writes it: `push` says which kind of `pushEnabled` to build. */
const real = (c = {}) => {
  const { push, ...rest } = c;
  const pushEnabled = push == null ? undefined : push.map ? push.map : push.set ? new Set(push.set) : push.fn ? (id) => push.fn.includes(id) : null;
  return { ...rest, ...(push !== undefined && { pushEnabled }) };
};
const setOut = (value) => ({ host: value.host, deviceIds: [...value.deviceIds] });
const routing = (value) => ({ ...value, deviceIds: value.deviceIds === null ? null : [...value.deviceIds] });

/** A patch's answer: what it sets as JSON shows it, and which fields it sets to undefined. */
const change = (args) => {
  const out = X.proactivePatch(args);
  return { set: out, cleared: Object.keys(out).filter((key) => out[key] === undefined) };
};

export const registry = {
  normalizeRecordTypes: X.normalizeRecordTypes,
  activeHoursField: X.activeHoursField,
  proactiveSees: X.proactiveSees,
  proactiveManages: X.proactiveManages,
  proactiveChats: X.proactiveChats,
  proactiveEligible: (team, botId, ownerName) => X.proactiveEligible(team, botId, ownerName),
  proactivePatch: change,
  proactiveStart: X.proactiveStart,
  sourceAvailable: (source, ...lists) => P.sourceAvailable(source, ...lists),
  choicesOf: P.choicesOf,
  decisionOf: P.decisionOf,
  meet: P.meet,
  allowsLevel: P.allowsLevel,
  widens: P.widens,
  cleanPolicy: (raw, options) => P.cleanPolicy(raw, options),
  migrateSources: P.migrateSources,
  resolve: (policy, source, who) => P.resolve(policy, source, who),
  reachOf: P.reachOf,
  legacySources: (policy, sources) => P.legacySources(policy, sources),
  hostPolicy: P.hostPolicy,
  canonical: P.canonical,
  actionDigest: (request) => P.actionDigest(sha256, request),
  sessionScope: P.sessionScope,
  grantCovers: P.grantCovers,
  sourceRules: () => Object.fromEntries(Object.entries(P.SOURCE_RULES).map(([name, rule]) => [name, Object.fromEntries(Object.entries(rule).sort(([a], [b]) => (a < b ? -1 : 1)))])),
  memberSeesBot: N.memberSeesBot,
  isEligiblePerson: N.isEligiblePerson,
  isNotifiableDevice: N.isNotifiableDevice,
  ownerOfDevice: N.ownerOfDevice,
  discoverNotifyTargets: (ctx, actor) => N.discoverNotifyTargets({ ...real(ctx), ...(actor !== undefined && { actor }) }),
  validateNotifyTargets: (raw, ctx, options) => N.validateNotifyTargets(raw, real(ctx), options),
  normalizeRunNotifyTargets: (input, ctx, options) => N.normalizeRunNotifyTargets(input, real(ctx), options),
  expandExplicitTargets: (targets, ctx) => setOut(N.expandExplicitTargets(targets, real(ctx))),
  resolveRoutineTargets: (run, chat, entry, ctx) => routing(N.resolveRoutineTargets({ run, chat, entry, ...real(ctx) })),
  countRemovedTargets: (targets, ctx) => N.countRemovedTargets(targets, real(ctx)),
  summarizeNotifyTargets: (targets, ctx) => N.summarizeNotifyTargets(targets, real(ctx)),
};

const SOURCES = Object.keys(P.SOURCE_RULES);
const choices = ["off", "ask", "read", "interact", "x", "", undefined, null, 5, "toString", ["read"]];
const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));

export function generate() {
  resetRefs();
  const r = recorder(registry);
  r.add("sourceRules", []);
  for (const source of [...SOURCES, "nope", "", "toString", "__proto__", "constructor", undefined, 5]) {
    r.add("choicesOf", [source]);
    for (const choice of choices) r.add("decisionOf", [source, choice]);
    r.add("sourceAvailable", [source], [source, []], [source, ["device-reminders-v1"]], [source, ["device-reminders-v1", "device-homekit-v1", "device-messages-v1", "device-screen-v1"]], [source, ["device-reminders-v1"], ["device-homekit-v1"]], [source, ["device-homekit-v1", "device-messages-v1", "device-screen-v1", "device-reminders-v1"], ["device-reminders-v1"]], [source, "device-reminders-v1"], [source, null, []], [source, undefined]);
  }
  const decisions = [{ level: "off", ask: false }, { level: "read", ask: false }, { level: "read", ask: true }, { level: "interact", ask: false }, { level: "interact", ask: true }];
  for (const a of decisions) {
    for (const b of decisions) { r.add("meet", [a, b]); r.add("widens", [a, b]); }
    for (const level of ["off", "read", "interact", "x", undefined, null, 5]) r.add("allowsLevel", [a, level]);
  }
  r.add("allowsLevel", [undefined, "read"], [null, "off"], [{}, "read"]);

  const base = { v: 2, ceiling: { calendar: "read", mail: "interact", location: "ask", screen: "ask", homekit: "interact" }, overrides: [] };
  const ov = (patch) => ({ person: "owner", agent: "b_pip", source: "calendar", choice: "ask", ...patch });
  const policies = [
    undefined, null, 5, "x", [], {}, { v: 1 }, { v: "2" }, { v: 2 }, { v: 2, ceiling: null }, { v: 2, ceiling: [] }, { v: 2, ceiling: "x" },
    { v: 2, ceiling: Object.fromEntries(SOURCES.map((s) => [s, "interact"])) }, { v: 2, ceiling: Object.fromEntries(SOURCES.map((s) => [s, "read"])) }, { v: 2, ceiling: Object.fromEntries(SOURCES.map((s) => [s, "ask"])) }, { v: 2, ceiling: Object.fromEntries(SOURCES.map((s) => [s, "off"])) },
    { v: 2, ceiling: { alarms: "bogus", calendar: 5, contacts: null, nope: "read", mail: "read", screen: "read", messages: "read", homekit: "read" } }, { v: 2, ceiling: { toString: "read", constructor: "ask" } },
    base, { ...base, homekitV2: true }, { ...base, homekitV2: "yes" }, { ...base, homekitV2: true, ceiling: { calendar: "read" } }, { ...base, overrides: "x" }, { ...base, overrides: null }, { ...base, overrides: undefined },
    { ...base, overrides: [ov()] }, { ...base, overrides: [ov(), ov({ choice: "off" })] }, { ...base, overrides: [ov({ agent: "*" }), ov({ person: "*", agent: "b_ink" }), ov({ source: "mail", choice: "interact" })] },
    { ...base, overrides: [ov({ host: "h1" }), ov({ host: "h2" }), ov({ host: "h1", choice: "read" })] }, { ...base, overrides: [ov({ host: "h1", agent: "*", person: "*" })] },
    { ...base, overrides: [null] }, { ...base, overrides: [5] }, { ...base, overrides: ["x"] }, { ...base, overrides: [ov({ agent: "" })] }, { ...base, overrides: [ov({ agent: 5 })] }, { ...base, overrides: [ov({ person: undefined })] },
    { ...base, overrides: [ov({ agent: "a".repeat(200) })] }, { ...base, overrides: [ov({ agent: "a".repeat(201) })] }, { ...base, overrides: [ov({ person: "a\u0001b" })] }, { ...base, overrides: [ov({ person: "a\u001fb" })] }, { ...base, overrides: [ov({ person: "a b\u007f" })] },
    { ...base, overrides: [ov({ source: "nope" })] }, { ...base, overrides: [ov({ source: "screen", choice: "read" })] }, { ...base, overrides: [ov({ source: "screen", choice: "ask" })] }, { ...base, overrides: [ov({ source: "mail", choice: "read" })] }, { ...base, overrides: [ov({ source: ["calendar"] })] }, { ...base, overrides: [ov({ choice: 5 })] },
    { ...base, overrides: bulk(400, ov({ agent: "b$i" })) }, { ...base, overrides: bulk(401, ov({ agent: "b$i" })) },
    { v: 2.0, ceiling: { calendar: "read" }, overrides: [] }, { ...base, extra: 1, overrides: [{ ...ov(), extra: 1 }] },
  ];
  for (const raw of policies) { r.add("cleanPolicy", [raw], [raw, { hosted: true }]); r.add("reachOf", [raw]); r.add("legacySources", [raw]); }
  r.add("cleanPolicy", [base, {}], [base, { hosted: false }], [policies[18], { hosted: true }]); r.add("legacySources", [base, ["calendar", "mail", "screen", "nope"]], [base, []]);
  for (const raw of [undefined, null, {}, { calendar: "read" }, { calendar: "interact", mail: "interact", location: "read", screen: "read", health: "ask", alarms: "off", messages: "interact", nope: "read", music: 5 }, { mail: "read" }, [], "x", { toString: "read" }]) r.add("migrateSources", [raw]);

  const hosted = { v: 2, ceiling: { calendar: "read", mail: "interact", homekit: "interact" }, homekitV2: true, overrides: [ov({ host: "h1" }), ov({ host: "h2", source: "mail", choice: "ask" }), ov({ host: "h1", agent: "*", person: "m_a", source: "mail", choice: "interact" })] };
  for (const host of ["h1", "h2", "h3", undefined, null, "", 5]) r.add("hostPolicy", [hosted, host], [base, host], [undefined, host], [{ ...hosted, overrides: [ov()] }, host]);

  const policy = { v: 2, ceiling: { calendar: "interact", mail: "interact", location: "ask", screen: "ask", alarms: "read", health: "read" }, overrides: [ov({ host: "h1", agent: "b_pip", person: "m_a", source: "calendar", choice: "read" }), ov({ agent: "*", person: "*", source: "mail", choice: "ask" }), ov({ agent: "b_ink", person: "owner", source: "alarms", choice: "off" }), ov({ host: "h2", agent: "*", person: "*", source: "health", choice: "ask" })] };
  const whos = [undefined, {}, { host: "h1" }, { host: "h2" }, { agent: "b_pip" }, { agent: "b_ink" }, { person: "m_a" }, { person: "owner" }, { people: ["m_a", "owner"] }, { people: ["m_b"] }, { people: [] }, { people: "m_a" }, { person: 5 }, { person: "" }, { agent: "" }, { agent: 5 },
    { host: "h1", agent: "b_pip", people: ["m_a"] }, { host: "h1", agent: "b_pip", people: ["m_b"] }, { host: "h2", agent: "b_ink", person: "owner" }, { host: "h3", agent: "b_x", people: ["m_a", 5, "", "x\u0001"] }, { host: 5, agent: "b_pip", person: "m_a" }];
  share("policy", policy);
  for (const source of [...SOURCES, "nope"]) for (const who of whos) r.add("resolve", [policy, source, who]);
  for (const raw of [undefined, null, {}, base, { ceiling: { calendar: "read" } }, { ceiling: { calendar: "read" }, overrides: "x" }, { ceiling: { calendar: "read" }, overrides: [null, 5, { source: "calendar", choice: "off" }, { source: "calendar", choice: "bogus" }] }, { ceiling: { calendar: "ask" }, overrides: [{ source: "calendar", choice: "read" }] }]) for (const who of [undefined, { agent: "a" }]) r.add("resolve", [raw, "calendar", who]);

  for (const value of [undefined, null, 0, 1, 1.5, -2, "x", "é", "\u2028", "a\"b", true, false, [], [1, null, "x"], {}, { b: 1, a: 2 }, { a: { d: 1, c: [3, { z: 1, y: 2 }] }, B: null, 1: "one" }, { "é": 1, e: 2, "\ud83d\ude00": 3, "\uffff": 4 }, [[]], [{}], { a: [undefined], b: undefined }]) r.add("canonical", [value]);
  const request = { deviceId: "dev", tool: "calendar_read", args: { b: 1, a: [1, 2], c: { y: 1, x: 2 } }, agent: "b_pip", people: ["owner", "m_a"] };
  for (const patch of [{}, { deviceId: undefined }, { deviceId: null }, { tool: undefined }, { args: undefined }, { args: null }, { args: {} }, { args: { a: "é" } }, { agent: undefined }, { people: undefined }, { people: null }, { people: [] }, { people: ["m_a", "owner"] }, { people: ["owner", "owner"] }, { people: ["b", "a", "", "x\u0001", 5, null, "c".repeat(201), "c".repeat(200)] }, { people: "ab" }, { people: "a😀" }, { deviceId: "other" }, { args: { a: [1, 2], b: 1, c: { x: 2, y: 1 } } }])
    r.add("actionDigest", [{ ...request, ...patch }]);
  const scope = { deviceId: "dev", source: "location", level: "read", agent: "b_pip", chatId: "c1", people: ["owner"] };
  for (const patch of [{}, { deviceId: undefined }, { source: undefined }, { level: undefined }, { agent: undefined }, { chatId: undefined }, { people: undefined }, { people: ["m_a", "owner", "m_a"] }, { people: [] }, { chatId: "c2" }, { people: "xy" }]) r.add("sessionScope", [{ ...scope, ...patch }]);
  const digest = "a".repeat(64);
  for (const grant of [undefined, null, 5, "x", [], {}, { v: 1 }, { v: 1, id: "g" }, { v: 1, id: "g", kind: "once", digest }, { v: 1, id: "g", kind: "once", digest: "b".repeat(64) }, { v: 1, id: "g", kind: "once" }, { v: 1, id: "g", kind: "once", digest: 5 }, { v: 1, id: "g", kind: "session", scope: "S" }, { v: 1, id: "g", kind: "session", scope: "T" }, { v: 1, id: "g", kind: "session" }, { v: 1, id: "g", kind: "session", scope: 5 },
    { v: 2, id: "g", kind: "once", digest }, { v: 1, id: "", kind: "once", digest }, { v: 1, id: "a\u0001", kind: "once", digest }, { v: 1, id: "g", kind: "forever", digest, scope: "S" }, { v: 1.0, id: "g", kind: "once", digest }, { v: "1", id: "g", kind: "once", digest }])
    for (const wants of [{ digest, scope: "S" }, { digest: "b".repeat(64), scope: "T" }, {}, { digest: undefined, scope: undefined }]) r.add("grantCovers", [grant, wants]);

  // Notification targets.
  const team = W.team;
  const devices = [{ id: "d_phone", name: "Sam's phone", kind: "phone", platform: "ios" }, { id: "d_ipad", name: "iPad", kind: "tablet", platform: "ios", canNotify: false }, { id: "d_avery", name: "Avery's phone", memberId: "m_avery" }, { id: "d_avery2", name: "  Avery\u0001watch  ", memberId: "m_avery", platform: "watchos", kind: "watch" },
    { id: "d_casey", name: "Casey", memberId: "m_casey", canNotify: true }, { id: "d_blake", name: "Blake", memberId: "m_blake" }, { id: "d_gone", name: "Gone", memberId: "m_gone" }, { id: "d_gadget", name: "Gadget", kind: "gadget" }, { id: "d_browser", name: "Browser", kind: "browser", memberId: "m_avery" },
    { id: "", name: "No id" }, { name: "Nameless" }, { id: "d_same", name: "Same" }, { id: "d_same2", name: "same", memberId: "m_eli" }, { id: "d_long", name: "x".repeat(100), memberId: "m_eli" }, null, 5, "d_str", { id: 5 }, { id: "d_empty", name: "", memberId: "" }, { id: "d_cons", name: "Cons", memberId: "m_casey" }];
  const host = { name: "Studio Mac", platform: "macos" };
  share("team", team);
  share("devices", devices);
  const ctxs = [
    {}, { team }, { team, devices }, { team, devices, host }, { team, devices, host, botId: "b_pip" }, { team, devices, host, botId: "b_ink" }, { team, devices, host, botId: "b_nobody" }, { team, devices, host: { ...host, headless: true } }, { team, devices, host: { ...host, canNotify: false } }, { team, devices, host: { ...host, headless: true }, hostHeadless: true },
    { team, devices, host, push: { map: { d_phone: true, d_avery: 1, d_casey: false } } }, { team, devices, host, push: { set: ["d_phone", "d_avery", "d_blake"] } }, { team, devices, host, push: { fn: ["d_phone", "d_ipad", "d_cons"] } }, { team, devices, host, push: { map: { d_cons: false } } }, { team, devices, host, push: { map: {} } }, { team, devices, host, push: null }, { team, devices, host, push: { map: true } },
    { team, devices, host, ownerName: "Sam" }, { team, devices, host, ownerName: "  Sam\u0001Q  " }, { team, devices, host, ownerName: 5 }, { team: { ...team, people: [{ id: "owner", name: "Pat" }] }, devices, host }, { team: { ...team, people: [{ id: "owner" }] }, devices, host, ownerName: "" },
    { team, devices, host, profiles: { owner: true } }, { team, devices, host, profiles: { members: { m_avery: true } } }, { team, devices, host, profiles: { m_casey: 1 } }, { team, devices, host, profiles: [{ personId: "owner" }, { memberId: "m_blake" }] }, { team, devices, host, profiles: [{ owner: true }] }, { team, devices, host: { ...host, profileLinked: true } }, { team: { ...team, members: team.members.map((m) => (m.id === "m_eli" ? { ...m, profileId: "p1" } : m)) }, devices, host },
    { team: { ...team, members: [...team.members, null, { name: "No id" }, { id: "m_dup", name: "Dup" }, { id: "m_dup", name: "Dup" }, { id: "m_short" }, { id: "owner", name: "Other owner" }] }, devices, host }, { team: { ...team, members: [] }, devices, host }, { team: { ...team, members: undefined }, devices, host }, { team: { ...team, members: [{ id: "m_nogroup", name: "No group" }, { id: "m_nonrole", name: "No role", groupId: "g_nonrole" }], groups: [...team.groups, { id: "g_nonrole" }] }, devices, host },
    { team, devices: "x", host }, { team, devices: null, host }, { team, devices: [], host }, { team, devices: [{ id: "d_phone", name: "A" }, { id: "d_phone", name: "B", memberId: "m_casey" }], host },
  ];
  ctxs.forEach((c, i) => c.team && c.team !== team && share("ctx" + i + "team", c.team));
  ctxs.forEach((c, i) => Object.keys(c).length > 3 && share("ctx" + i, c));
  const actors = [undefined, null, "", "owner", "m_avery", "m_casey", "m_gone", "m_eli", "m_blake", 5];
  ctxs.forEach((ctx, i) => { for (const actor of i < 6 ? actors : [undefined, "m_avery", "m_eli"]) r.add("discoverNotifyTargets", [ctx, actor]); });
  const rich = { team, devices, host, botId: "b_pip", push: { set: ["d_phone", "d_avery"] } };
  for (const person of [undefined, null, "", "owner", "m_avery", "m_blake", "m_casey", "m_drew", "m_eli", "m_gone", 5, "m_avery ", "OWNER"]) for (const bot of [undefined, null, "", "b_pip", "b_ink", "b_none", 5]) { r.add("memberSeesBot", [person, team, bot]); r.add("isEligiblePerson", [person, team, bot]); }
  for (const t of [undefined, null, {}, { members: [] }, { members: [{ id: "m_x" }] }, { members: [{ id: "m_x", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", bots: "all" }] }, { members: [{ id: "m_x", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", bots: ["b1"] }] }, { members: [{ id: "m_x", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", bots: "b1" }] }, { members: [{ id: "m_x" }], groups: [{}], roles: [{ bots: "all" }] }, { members: [{ id: "m_x" }], groups: [{}], roles: [{ bots: ["b1"] }] }, { members: [{ id: "m_x" }], groups: [{ id: "g" }], roles: [{ id: "r", bots: "all" }] }])
    for (const bot of [undefined, "b1", "b2"]) r.add("memberSeesBot", ["m_x", t, bot]);
  for (const device of [undefined, null, 5, "x", {}, { id: "" }, { id: "a" }, { id: 5 }, { id: "a", kind: "gadget" }, { id: "a", kind: "browser" }, { id: "a", kind: "phone" }, { id: "a", memberId: "m_a" }, { id: "a", memberId: "" }, { id: "a", memberId: 5 }, { memberId: "m_a" }]) { r.add("isNotifiableDevice", [device]); r.add("ownerOfDevice", [device]); }

  const tokens = ["owner", "host", "d_phone", "d_ipad", "d_avery", "d_avery2", "d_casey", "d_blake", "d_gone", "d_gadget", "d_browser", "d_same", "d_same2", "d_long", "d_cons", "m_avery", "m_blake", "m_casey", "m_drew", "m_eli", "m_gone", "nope", " owner ", "Sam", "SAM", "avery", "Avery", "iPad", "ipad", "same", "Same", "Casey", "Studio Mac", "this computer", "Owner"];
  const targetsOf = (people, devs) => ({ ...(people && { people }), ...(devs && { devices: devs }) });
  const asked = [];
  for (const t of tokens) { asked.push(targetsOf([t]), targetsOf(undefined, [t])); }
  asked.push(targetsOf(["owner", "m_avery", "owner"], ["host", "d_phone"]), targetsOf(["m_avery", "m_casey"], ["d_avery", "d_casey", "d_ipad"]), targetsOf([], []), {}, { people: [], devices: ["d_ipad"] }, { people: ["m_eli"], devices: ["d_phone"] }, targetsOf(["m_blake"], ["d_blake"]), targetsOf(["owner", "m_blake", "m_gone"]),
    { people: "x" }, { people: [5] }, { people: ["a", 5] }, { devices: {} }, { people: null }, { devices: null }, { people: ["  m_avery  ", " ", "\t", "owner"] }, { people: many(50, (i) => "p" + i) }, { people: many(51, (i) => "p" + i) }, { people: many(50, (i) => "p" + (i % 25)) }, { devices: many(51, (i) => "d" + i) }, { people: ["m_avery"], devices: [5] }, { people: [5], devices: "x" }, { people: undefined, devices: undefined, other: 1 });
  const actorsV = [undefined, "owner", "m_avery", "m_casey", "m_gone", null, "", "m_eli"];
  const vctx = [rich, { ...rich, botId: "b_ink" }, { ...rich, botId: undefined }, { ...rich, host: { ...host, headless: true } }, { team, devices, host }, { team, devices: [...devices, { id: "d_dup", name: "Twin", memberId: "m_avery" }, { id: "d_dup2", name: "twin", memberId: "m_casey" }], host, botId: "b_pip" }, { team: { ...team, members: [...team.members, { id: "m_sam2", name: "Sam", groupId: "g_admin" }] }, devices, host, botId: "b_pip" }, { team: { ...team, members: [...team.members, { id: "m_avery2", name: "avery", groupId: "g_admin" }] }, devices, host, botId: "b_pip" }, {}];
  share("rich", rich);
  for (const t of asked) for (const options of [undefined, {}, { resolveNames: true }]) r.add("validateNotifyTargets", [t, rich, options]);
  for (const t of [undefined, null, 5, "x", [], ...asked.slice(0, 8)]) r.add("validateNotifyTargets", [t, rich, undefined]);
  vctx.forEach((c, i) => { if (c.team && c.team !== team) share("vctx" + i + "team", c.team); share("vctx" + i, c); });
  for (const c of vctx) for (const actor of actorsV) for (const t of [targetsOf(["owner"], ["host"]), targetsOf(["m_avery", "m_eli"], ["d_avery", "d_casey", "d_gone", "d_gadget"]), targetsOf(["Sam", "avery"], ["twin", "iPad", "Studio Mac"]), targetsOf(["m_casey"]), targetsOf(undefined, ["d_phone", "d_ipad"])])
    for (const resolveNames of [false, true]) r.add("validateNotifyTargets", [t, c, { actor, resolveNames }]);
  for (const input of [undefined, null, 5, "x", [], {}, { mode: "bad" }, { mode: "none" }, { mode: "default", people: ["x"] }, { mode: "only" }, { mode: "only", people: [] }, { mode: "only", people: ["owner"] }, { mode: "only", people: ["Sam", "Avery"], devices: ["iPad"], message: "  Hello\nthere  " }, { mode: "only", devices: ["host"], message: "m".repeat(300) }, { mode: "only", devices: ["host"], message: 5 }, { mode: "only", people: ["m_avery"], message: "\u0001\u0002" }, { mode: "only", people: ["m_gone"] }, { mode: "only", people: [5] }, { mode: "only", devices: ["d_gadget"] }, { mode: "only", devices: ["nope"] }, { mode: "only", people: ["m_avery"], devices: ["d_avery", "d_casey"], extra: 1 }])
    for (const options of [undefined, {}, { resolveNames: false }, { actor: "m_avery" }, { actor: "m_avery", resolveNames: false }, { actor: "m_casey", resolveNames: true }]) r.add("normalizeRunNotifyTargets", [input, rich, options]);

  const exTargets = [undefined, null, {}, { people: ["owner"] }, { people: ["m_avery"] }, { people: ["m_avery", "owner", "m_casey", "m_blake"] }, { devices: ["host"] }, { devices: ["d_phone", "d_avery", "d_gone", "d_gadget", "nope", "d_casey", "d_phone"] }, { people: ["m_gone", "m_drew", "m_eli"], devices: ["d_long", "d_same2"] }, { people: "owner" }, { people: [5, null, "owner"] }, { devices: [5, "host"] }];
  for (const t of exTargets) for (const c of [rich, { ...rich, botId: "b_ink" }, { ...rich, botId: undefined }, { ...rich, hostHeadless: true }, { team, devices: "x" }, { team, devices: [{ id: "d_phone" }, { id: "d_phone", memberId: "m_avery" }, { id: "d_other" }] }, {}]) { r.add("expandExplicitTargets", [t, c]); r.add("countRemovedTargets", [t, c]); r.add("countRemovedTargets", [t, { ...c, host: { headless: true } }]); }

  const run = (patch) => ({ id: "r1", status: "Completed", scheduleId: "sch1", ...patch });
  const chat = (patch) => ({ id: "c1", botId: "b_pip", schedules: [{ id: "sch1" }, { id: "sch2", notify: false }, { id: "sch3", deliver: { to: "none" } }, { id: "sch4", notifyTargets: { people: ["m_avery"], devices: ["host"] } }, { id: "sch5", notifyTargets: { people: [], devices: [] } }, { id: "sch6", notifyTargets: { people: ["m_gone"] } }, { id: "sch7", notifyTargets: { devices: "x" } }], ...patch });
  share("chat", chat());
  const runs = [undefined, null, run(), run({ status: "Stopped" }), run({ status: "Working" }), run({ notify: false }), run({ scheduleId: undefined }), run({ scheduleId: undefined, trigger: "scheduled" }), run({ scheduleId: null, trigger: "manual" }), run({ noOutput: true }), run({ status: "Failed", noOutput: true }), run({ panelId: "p1" }), run({ scheduleId: "sch2" }), run({ scheduleId: "sch3" }), run({ scheduleId: "sch4" }), run({ scheduleId: "sch5" }), run({ scheduleId: "sch6" }), run({ scheduleId: "sch7" }), run({ scheduleId: "nope" }),
    run({ notifyTargets: { mode: "none" } }), run({ notifyTargets: { mode: "default" } }), run({ notifyTargets: { mode: "only", people: ["m_casey"], message: " Hi\n " } }), run({ notifyTargets: { mode: "only", people: ["m_gone"] } }), run({ notifyTargets: { mode: "only", devices: ["host", "d_phone"], message: "x".repeat(300) } }), run({ notifyTargets: { mode: "only" } }), run({ notifyTargets: { mode: "only", message: 5 } }), run({ scheduleId: "sch2", notifyTargets: { mode: "only", people: ["owner"] } }), run({ scheduleId: "sch3", notifyTargets: { mode: "only", people: ["owner"] } }), run({ scheduleId: "sch4", notifyTargets: { mode: "default" } }), run({ scheduleId: "sch4", notifyTargets: { mode: "none" } }), run({ notifyTargets: 5 }), run({ scheduleId: 0 })];
  const entries = [undefined, null, { id: "e1" }, { notify: false }, { deliver: { to: "none" } }, { deliver: { to: "chat" }, notifyTargets: { people: ["owner"] } }, { notifyTargets: { people: ["m_avery", "m_blake"], devices: ["d_casey", "host"] }, notify: true }, { notifyTargets: { devices: [] } }, { notifyTargets: { people: "ab" } }, { notifyTargets: { people: [], devices: ["d_phone"] } }];
  const chats = [chat(), chat({ temporary: true }), undefined, null, chat({ botId: "b_ink" }), chat({ botId: undefined, schedules: undefined }), chat({ schedules: [] })];
  const ctxsR = [rich, { ...rich, botId: "b_ink" }, { ...rich, hostHeadless: true }, { ...rich, botId: undefined }];
  for (const rn of runs) { r.add("resolveRoutineTargets", [rn, chat(), undefined, rich]); r.add("resolveRoutineTargets", [rn, chat(), { notifyTargets: { people: ["m_avery", "m_blake"], devices: ["d_casey", "host"] } }, ctxsR[2]]); }
  for (const entry of entries) for (const c of ctxsR) r.add("resolveRoutineTargets", [run(), chat(), entry, c]);
  for (const c of chats) for (const rn of [run(), run({ scheduleId: "sch4" }), run({ notifyTargets: { mode: "only", people: ["owner"] } })]) r.add("resolveRoutineTargets", [rn, c, undefined, rich], [rn, c, undefined, { ...rich, botId: undefined }]);
  r.add("resolveRoutineTargets", [run(), chat(), undefined, undefined], [undefined, undefined, undefined, undefined]);

  const sums = [undefined, null, {}, { mode: "none" }, { mode: "default" }, { mode: "only" }, { mode: "only", people: ["owner"] }, { mode: "only", people: ["owner", "m_avery"], devices: ["host"] }, { mode: "only", people: ["owner", "m_avery", "m_casey", "m_blake"] }, { mode: "only", devices: ["d_phone", "d_ipad", "host", "d_gone", "d_gadget"] }, { people: ["m_gone"] }, { people: ["m_gone", "m_gone2"] }, { people: ["owner"], devices: ["nope"] }, { people: [] }, { devices: [] }, { people: [], devices: [] }, { people: "ab" }, { people: ["m_eli", "m_casey"], devices: ["d_casey"] }, { people: ["m_avery"], devices: ["d_avery", "d_avery2"] }, { people: [5] }];
  for (const s of sums) for (const c of [{ team, devices, host, botId: "b_pip" }, { team, devices, host, botId: "b_pip", actor: "m_avery" }, { team, devices, host, botId: "b_ink", actor: "m_casey" }, { team, devices, host, actor: "m_eli", notify: false }, { team, devices, host: { headless: true }, ownerName: "Sam", notify: false }, { team, devices, notify: true }, {}, { team, devices, host, notify: false, actor: "m_gone" }]) r.add("summarizeNotifyTargets", [s, c]);

  // Proactive agent rules.
  for (const value of [undefined, null, "auto", "", "x", [], ["a"], [" a ", "a", "b"], ["a", 5], [""], ["  "], ["a\u0001"], ["x".repeat(200)], ["x".repeat(201)], many(64, (i) => "h" + i), many(65, (i) => "h" + i), many(70, (i) => "h" + (i % 3)), {}, 5, true, [null], [["a"]], ["é", "é "]]) r.add("normalizeRecordTypes", [value]);
  const hours = (patch) => ({ enabled: true, from: "07:00", to: "22:00", ...patch });
  for (const value of [undefined, null, 5, "x", [], {}, hours(), hours({ enabled: false }), hours({ enabled: "yes" }), hours({ enabled: undefined }), hours({ extra: 1 }), hours({ days: undefined }), hours({ days: null }), hours({ days: [] }), hours({ days: [1] }), hours({ days: [0, 6] }), hours({ days: [6, 0, 3, 3, 1] }), hours({ days: [0, 1, 2, 3, 4, 5, 6] }), hours({ days: [0, 1, 2, 3, 4, 5, 6, 0] }), hours({ days: [7] }), hours({ days: [-1] }), hours({ days: [1.5] }), hours({ days: ["1"] }), hours({ days: "1" }), hours({ days: {} }), hours({ days: [1.0, 2] }),
    hours({ from: "00:00", to: "23:59" }), hours({ from: "24:00" }), hours({ from: "7:00" }), hours({ from: "07:60" }), hours({ from: "07:00", to: "07:00" }), hours({ from: "19:00", to: "02:30" }), hours({ from: "07:00\n" }), hours({ from: "０７:00" }), hours({ from: 700 }), hours({ to: undefined }), hours({ from: "20:00", to: "08:00", days: [5, 6] }), hours({ from: "ab:cd" }), hours({ from: "1a:00" }), hours({ from: "29:00" }), hours({ from: "07:5x" })]) r.add("activeHoursField", [value]);
  const t = W.team;
  const persons = [undefined, null, "", "owner", "m_avery", "m_blake", "m_casey", "m_drew", "m_eli", "m_gone", 5];
  const botIds = [undefined, "b_pip", "b_ink", "b_none"];
  for (const person of persons) for (const bot of botIds) { r.add("proactiveSees", [t, person, bot]); r.add("proactiveManages", [t, person, bot]); }
  for (const person of persons) r.add("proactiveChats", [t, person]);
  r.add("proactiveSees", [undefined, "m_avery", "b_pip"], [{}, "owner", "b"], [{ members: [{ id: "m_x" }], groups: [{}], roles: [{ perms: { agents: ["view"] }, bots: "all" }] }, "m_x", "b"], [{ members: [{ id: "m_x" }], groups: [{ id: "g" }], roles: [{ perms: { agents: ["view"] }, bots: "all" }] }, "m_x", "b"], [{ members: [{ id: "m_x", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", perms: { agents: "view" }, bots: "all" }] }, "m_x", "b"], [{ members: [{ id: "m_x", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", perms: { agents: ["view"] }, bots: ["b"] }] }, "m_x", "b"], [{ members: [{ id: "m_x", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", perms: { agents: ["view"] }, bots: ["b"] }] }, "m_x", "c"], [{ members: [{ id: "m_x", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", perms: { agents: ["view"] }, bots: ["b"] }] }, "m_x"]);
  for (const team of [t, undefined, null, {}, { people: [{ id: "owner", name: "Pat" }], members: [] }, { people: [{ id: "owner", name: "" }] }, { people: [{ id: "owner", name: 5 }] }, { members: [{ id: "m_nameless", groupId: "g_collab" }, { name: "No id", groupId: "g_collab" }], groups: t.groups, roles: t.roles }]) for (const bot of botIds) for (const ownerName of [undefined, "", "Sam", null, 7]) r.add("proactiveEligible", [team, bot, ownerName]);
  const start = (patch) => ({ enabled: true, setUp: true, every: 60, sweepHours: 0, maxPerDay: 3, watch: ["mail", "tasks"], deliver: "chat", people: { owner: { on: true }, m_avery: { on: true, notify: true } }, ...patch });
  const starts = [undefined, null, {}, start(), start({ pausedBy: "owner" }), start({ sweepHours: 6 }), start({ sweepHours: undefined, watch: undefined, people: undefined }), start({ people: [] }), start({ people: null }), start({ watch: "tasks" }), start({ watch: "mail" }), start({ watch: ["mail"] }), start({ people: { m_casey: { on: true } } })];
  const patches = [undefined, null, 5, "x", [], {}, { enabled: true }, { enabled: false }, { setUp: false }, { setUp: true, every: 30 }, { every: 15, maxPerDay: 5 }, { sweepHours: 0 }, { sweepHours: 6 }, { sweepHours: "0" }, { sweepHours: null }, { sweepHours: 0.0 }, { watch: ["mail", "tasks", "calendar"] }, { watch: ["tasks"] }, { watch: [] }, { watch: "tasks" }, { watch: ["mail"] }, { deliver: "feed" }, { deliver: "chat" }, { pausedBy: "owner" }, { pausedBy: undefined }, { pausedBy: null },
    { people: {} }, { people: null }, { people: [] }, { people: "x" }, { people: 5 }, { people: { owner: { on: true } } }, { people: { m_avery: { on: false } } }, { people: { m_avery: null } }, { people: { m_blake: { on: true } } }, { people: { m_casey: { on: true }, m_avery: null } }, { people: { m_gone: { on: true } } }, { people: { m_drew: { on: true } } }, { people: { m_blake: null } }, { people: { m_avery: { on: true } }, enabled: true, every: 5 }, { activeHours: { enabled: true, from: "07:00", to: "22:00" }, instructions: "Be brief" }, { unknown: 1 }, { people: { m_eli: { on: true } }, enabled: false }, { enabled: true, people: { m_nameless: { on: true } } }];
  const bys = ["owner", "m_avery", "m_blake", "m_casey", "m_drew", "m_eli", "m_gone", undefined, null, ""];
  for (const by of bys) for (const patch of patches) for (const s of [starts[3], starts[4]]) for (const botId of ["b_pip", "b_ink"]) r.add("proactivePatch", [{ patch, start: s, by, team: t, botId }]);
  for (const by of ["owner", "m_avery", "m_casey", "m_eli"]) for (const s of starts) for (const patch of [{ enabled: true }, { sweepHours: 0 }, { watch: ["mail", "tasks"] }, { people: { m_avery: { on: true } } }, { sweepHours: 6 }, { deliver: "feed" }]) r.add("proactivePatch", [{ patch, start: s, by, team: t, botId: "b_pip" }]);
  const nameless = { ...t, members: [...t.members, { id: "m_blank", name: "  ", groupId: "g_text" }, { id: "m_plain", groupId: "g_text" }, { id: "m_pad", name: "  Pad  ", groupId: "g_text" }, { id: "m_num", name: 7, groupId: "g_text" }] };
  for (const id of ["m_blank", "m_plain", "m_pad", "m_num"]) r.add("proactivePatch", [{ patch: { people: { [id]: { on: true } } }, start: starts[3], by: "owner", team: nameless, botId: "b_ink" }]);
  r.add("proactivePatch", [{ patch: { enabled: true }, by: "owner", team: t, botId: "b_pip" }], [{ patch: { enabled: true }, start: starts[3], by: "owner", botId: "b_pip" }], [{ patch: { people: { m_x: { on: true } } }, start: starts[3], by: "owner", team: {}, botId: "b_pip" }]);
  const usuals = [{ every: 60, sweepHours: 6, watch: ["mail", "tasks"], maxPerDay: 3 }, { watch: [] }, { watch: ["tasks"], sweepHours: 3 }, { sweepHours: 1, extra: true, watch: ["a", "tasks", "b", "tasks"] }];
  for (const usual of usuals) for (const by of ["owner", "m_avery", undefined, null]) r.add("proactiveStart", [usual, by]);
  return r.cases;
}
