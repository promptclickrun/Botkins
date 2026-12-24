// Golden cases for team-events.mjs, spaces.mjs, space-links.mjs and space-alerts.mjs (mobile/link-host).
// The classes run as they are, on a fake host described in JSON. Clock, randomness and timers are replaced
// by deterministic ones, so the Rust tests can replay the same steps.
import crypto, { createHash, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { gunzipSync } from "node:zlib";
import * as E from "../../../../../mobile/link-host/team-events.mjs";
import { Spaces } from "../../../../../mobile/link-host/spaces.mjs";
import * as L from "../../../../../mobile/link-host/space-links.mjs";
import * as A from "../../../../../mobile/link-host/space-alerts.mjs";
import { roomOf, signWithRelayKey, validRelayKey } from "../../../../../mobile/link-host/relay.mjs";
import { recorder, clone, resetRefs } from "./lib.mjs";
import * as W from "../world.mjs";

const AT = 1_700_000_000_000;

/** Runs `work` with the clock, the random bytes and the timers made deterministic. */
async function pinned(clock, work) {
  const real = { now: Date.now, bytes: crypto.randomBytes, set: globalThis.setTimeout, clear: globalThis.clearTimeout, zone: process.env.TZ };
  let counter = 0;
  const state = { clock, armed: null };
  Date.now = () => state.clock;
  crypto.randomBytes = (n) => { const k = counter++; return Buffer.from(Array.from({ length: n }, (_, i) => (k * 37 + i * 11 + 5) & 255)); };
  syncBuiltinESMExports();
  globalThis.setTimeout = (fn, ms) => { state.armed = ms; return { unref() {} }; };
  globalThis.clearTimeout = () => {};
  process.env.TZ = "Etc/GMT+5";
  try { return await work(state); } finally {
    Date.now = real.now; crypto.randomBytes = real.bytes; syncBuiltinESMExports(); globalThis.setTimeout = real.set; globalThis.clearTimeout = real.clear;
    if (real.zone === undefined) delete process.env.TZ; else process.env.TZ = real.zone;
  }
}

/** A relay key made from a seed, so it is the same every time. */
function relayKey(seed) {
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]);
  const jwk = createPrivateKey({ key: der, format: "der", type: "pkcs8" }).export({ format: "jwk" });
  return { publicKey: jwk.x, privateKey: jwk.d };
}
const KEY = relayKey(7);
const OTHER_KEY = relayKey(9);

// ── team-events ──────────────────────────────────────────────────────────────────────────────────

const strip = (team) => { const copy = clone(team); if (copy?.audit) copy.audit = copy.audit.map((event) => ({ ...event, id: "-" })); return copy; };
const withClock = (run) => (...args) => { const real = Date.now; Date.now = () => AT; try { return run(...args); } finally { Date.now = real; } };

const eventRegistry = {
  operation: (method, args, answer) => E.operation(method, args, answer) ?? null,
  appendEvent: withClock((team, actor, action, target) => { E.appendEvent(team, actor, action, ...(target === undefined ? [] : [target])); return strip(team); }),
  policyState: (team) => E.policyState(team),
  recordChanges: withClock((team, before, next, actor) => { E.recordChanges(team, before, next, actor); return strip(team); }),
};

function eventCases() {
  const r = recorder(eventRegistry);
  const methods = [...Object.keys({ send: 1, stop: 1, createChat: 1, respond: 1, saveWikiPage: 1, "artifacts.read": 1, saveTask: 1, moveTask: 1, reviewTask: 1, taskStageGate: 1, workflowRespondApproval: 1, workflowCreate: 1, addBot: 1, saveSkill: 1, removeSkill: 1, "link.spaces.share": 1, deleteRoutine: 1, "link.devices.remove": 1, stopped: 1, cancelled: 1 }), "nope", "toString", "constructor", "__proto__"];
  const argLists = [[], ["c1"], ["c1", "approved"], ["c1", "changes_requested"], ["c1", "maybe"], ["c1", 5], ["c1", { offset: 5 }], ["c1", { offset: 0 }], ["c1", { offset: "3" }], ["c1", { offset: "x" }], ["x".repeat(100)], ["x".repeat(101)], ["a b"], ["ok_id-1", "x", "deny"], [5], [null], [{ id: "c1" }], ["ÄÖ"], ["c1\n"]];
  const answers = ["new_1", { id: "a_b-9" }, { id: 5 }, { id: "a b" }, { other: 1 }, null];
  for (const method of methods) for (const args of argLists) r.add("operation", [method, args]);
  for (const method of ["saveTask", "createChat", "createGroupChat", "addBot", "createRoutine", "workflowCreate", "deleteTask", "saveSkill"]) for (const args of [["c1"], ["c1", "approved"], []]) for (const answer of answers) r.add("operation", [method, args, answer]);
  const team = { members: [{ id: "m1", name: "Maya" }, { id: "m2" }], audit: [{ id: "old", at: 1, actor: "owner", name: "Owner", action: "x", target: "" }] };
  const full = { members: team.members, audit: Array.from({ length: 500 }, (_, i) => ({ id: "e" + i })) };
  for (const actor of ["owner", "system", "m1", "m2", "m9", ""]) for (const action of ["send", "Changed role", "stopped", "unknown action"]) for (const target of [undefined, "", "c1", "Casey · Makers", null, 5]) r.add("appendEvent", [team, actor, action, target]);
  r.add("appendEvent", [full, "owner", "send", "c1"], [{ members: [] }, "owner", "send"], [{ members: [], audit: [] }, "system", "paused"]);
  const t = W.team;
  const states = { world: E.policyState(t), none: E.policyState({ roles: [], groups: [], members: [] }), sparse: E.policyState({ roles: [{ id: "r" }], groups: [], members: [{ id: "m" }, { id: "n", name: "N", groupId: "g", extra: 1 }], spaces: { a: {}, "5": { access: "team", grants: [], teamCan: "edit", x: 1 }, b: { access: "link" } }, chats: { c: ["m"] } }) };
  r.add("policyState", [t]);
  r.add("policyState", [{ roles: [{ id: "r" }], groups: [], members: [{ id: "m" }, { id: "n", name: "N", groupId: "g", extra: 1 }], spaces: { a: {}, "5": { access: "team", grants: [], teamCan: "edit", x: 1 }, b: { access: "link" } }, chats: { c: ["m"] } }], [{ roles: [], groups: [], members: [], spaces: null, chats: null }], [{ roles: 5, groups: null, members: [], spaces: {} }]);
  const edit = (fn) => { const copy = clone(states.world); fn(copy); return copy; };
  const next = {
    same: states.world,
    roleAdded: edit((s) => { s.roles.push({ id: "r_new", name: "New", perms: { agents: ["view"] } }); }),
    roleRemoved: edit((s) => { s.roles.pop(); }),
    permsChanged: edit((s) => { const role = s.roles.find((x) => x.id === "r_0MAKER0001"); role.perms.agents = ["view"]; role.perms.wiki = ["view"]; role.bots = ["b_pip"]; role.pages = []; }),
    permAdded: edit((s) => { const role = s.roles.find((x) => x.id === "r_0MAKER0001"); role.perms.extra = ["a"]; role.isolated = true; role.workflows = []; role.projects = []; }),
    renamed: edit((s) => { s.roles[0].name = "Renamed"; s.groups[0].name = "G"; s.members[0].name = "A2"; }),
    groupRole: edit((s) => { s.groups[1].roleId = "r_admin"; }),
    memberMoved: edit((s) => { s.members[1].groupId = "g_admin"; s.members[2].groupId = "g_gone"; }),
    memberGone: edit((s) => { s.members = s.members.slice(1); s.groups.pop(); }),
    chats: edit((s) => { s.chats.c_invited = ["m_avery", "m_drew"]; s.chats.c_new = ["owner", "m_ghost"]; delete s.chats.c_group; s.chats["a b"] = ["m_casey"]; }),
    spaces: edit((s) => { s.spaces = { ...s.spaces, s_new: { access: "team" } }; }),
    everything: edit((s) => { s.roles = []; s.groups = []; s.members = []; s.chats = {}; s.spaces = {}; }),
    dupIds: edit((s) => { s.members.push({ ...s.members[0], name: "Twin" }); s.roles.unshift({ ...s.roles[0], name: "Dup" }); }),
    noNames: edit((s) => { s.members.push({ id: "m_x" }); s.groups.push({ id: "g_x", roleId: "nope" }); s.roles.push({ id: "r_x", perms: {} }); }),
  };
  for (const [key, after] of Object.entries(next)) for (const actor of ["owner", "m_eli"]) r.add("recordChanges", [{ members: [], audit: [] }, states.world, after, actor], [{ members: [{ id: "m_eli", name: "Eli" }] }, states.world, after, actor]);
  r.add("recordChanges", [{ members: [] }, states.world, states.none, "owner"], [{ members: [] }, states.none, states.world, "system"], [{ members: [], audit: Array.from({ length: 499 }, (_, i) => ({ id: "e" + i })) }, states.world, next.everything, "owner"]);
  return r.cases;
}

// ── space-alerts, pure ───────────────────────────────────────────────────────────────────────────

const clean = (event) => A.cleanSpaceEvent(event) ?? null;
const alertRegistry = {
  cleanSpaceEvent: clean,
  spaceName: (space) => A.spaceName(space),
  eventAlert: (event, space, byName, panelTitle, previews) => A.eventAlert(clean(event), space, byName, panelTitle, ...(previews === undefined ? [] : [previews])),
  digestAlert: (news, previews) => A.digestAlert(news, ...(previews === undefined ? [] : [previews])) ?? null,
};

function alertCases() {
  const r = recorder(alertRegistry);
  const base = { spaceId: "s1", by: "m1" };
  const events = [undefined, null, 5, "x", [], {}, base, { ...base, kind: "note" }, { ...base, kind: "change" }, { ...base, kind: "other" }, { spaceId: "s1", kind: "note" }, { by: "m1", kind: "note" },
    { ...base, kind: "note", text: "Hello **world**" }, { ...base, kind: "note", text: "   " }, { ...base, kind: "note", text: "x".repeat(5000) }, { ...base, kind: "note", text: 5 },
    { ...base, kind: "note", panelId: "p1", text: "# Heading\nSecond line" }, { ...base, kind: "note", panelId: "" }, { ...base, kind: "note", panelId: "p\0" }, { ...base, kind: "note", panelId: "p".repeat(200) }, { ...base, kind: "note", panelId: "p".repeat(201) },
    { ...base, kind: "change", label: "  added   a\n card " }, { ...base, kind: "change", label: "é".repeat(100) }, { ...base, kind: "change", label: "   " }, { ...base, kind: "change", label: 5 }, { ...base, kind: "change", label: "ǆ is" },
    { spaceId: "s".repeat(200), by: "b".repeat(200), kind: "note" }, { spaceId: "s".repeat(201), by: "m1", kind: "note" }, { spaceId: "s\0", by: "m1", kind: "note" }, { spaceId: 5, by: "m1", kind: "note" }, { ...base, kind: "note", extra: 1 }];
  for (const event of events) r.add("cleanSpaceEvent", [event]);
  const spaces = [{ id: "s1", name: "Launch" }, { id: "s1", name: "Today", builtin: "today", mine: true }, { id: "s1", name: "Today", builtin: "today", by: { name: "Maya Lopez" } }, { id: "s1", name: "Feed", builtin: "feed", by: { name: "  " } }, { id: "s1", name: "Feed", builtin: "feed", by: { name: "Maya" }, mine: false }, { id: "s1", name: "L".repeat(100) }, { id: "s1", name: "Ideas", builtin: "ideas", by: { name: "Zoë" } }, { id: "s1", name: "Today", builtin: "today" }];
  for (const space of spaces) r.add("spaceName", [space]);
  const texts = ["Wrote something", "# Title", "###### six", "####### seven", "#nospace", "  \n\n  [link](http://x.y) and `code` ~~gone~~ _it_ __bold__", "![img](a.png) text", "[a](b) [c](d)", "x".repeat(200), "é".repeat(181), "\n\n", "*", "[x]()", "[](y)", "### \t spaced", "a\r\nb", "\u00a0lead", "a" + "😀".repeat(100)];
  for (const text of texts) for (const byName of ["Maya Lopez", "", "  Jo  ", undefined, "A".repeat(100)]) r.add("eventAlert", [{ ...base, kind: "note", text }, spaces[0], byName, undefined], [{ ...base, kind: "note", text }, spaces[2], byName, undefined, false]);
  for (const label of [undefined, "added a card", "x", "é", "ß", "ǆ", "😀 happy"]) for (const title of [undefined, "", "Signups", "# Signups", "t".repeat(100)]) for (const previews of [undefined, true, false]) r.add("eventAlert", [{ ...base, kind: "change", ...(label && { label }), panelId: "p" }, spaces[1], "Maya", title, previews]);
  r.add("eventAlert", [{ ...base, kind: "note" }, spaces[0], "Maya"], [{ ...base, kind: "note", text: "\n\nlater" }, spaces[5], "Maya", "x"]);
  const one = (extra) => [{ space: spaces[0], titles: ["Signups", "Runway", "Hiring"], ...extra }];
  const newsSets = [[], one({}), one({ total: 5 }), one({ cards: true }), one({ cards: true, total: 1 }), one({ total: 1, titles: ["Only"] }), one({ titles: [] }), one({ total: 2, titles: ["# One", "[Two](x)"] }), one({ titles: ["", "  ", "Real"] }), one({ titles: ["t".repeat(100)] }), one({ total: 0, titles: [] }),
    [{ space: spaces[0], titles: ["a"] }, { space: spaces[1], titles: ["b"] }], [{ space: spaces[0], titles: [] }, { space: spaces[2], titles: [] }, { space: spaces[3], titles: [] }], [{ space: spaces[0], titles: [] }, { space: spaces[2], titles: [] }, { space: spaces[3], titles: [] }, { space: spaces[4], titles: [] }],
    [{ space: { id: "x", name: "L".repeat(100) }, titles: ["a"] }]];
  for (const news of newsSets) for (const previews of [undefined, true, false]) r.add("digestAlert", [news, previews]);
  return r.cases;
}

// ── space-links, pure ────────────────────────────────────────────────────────────────────────────

const unseal = (body, share) => {
  const key = Buffer.from(share.key, "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, body.subarray(0, 12));
  decipher.setAAD(Buffer.from("botkins-space-v1:" + share.id, "utf8"));
  decipher.setAuthTag(body.subarray(body.length - 16));
  return JSON.parse(gunzipSync(Buffer.concat([decipher.update(body.subarray(12, body.length - 16)), decipher.final()])).toString("utf8"));
};

const linkRegistry = {
  retiredCopy: (spaceId, share, base) => L.retiredCopy(spaceId ?? undefined, share, base),
  validRelayKey: (key) => validRelayKey(key),
  roomOf: (publicKey) => roomOf(publicKey),
  sign: (key, text) => signWithRelayKey(key, text),
};

function linkCases() {
  const r = recorder(linkRegistry);
  const shares = [{ id: "ID1", salt: "SALT", key: Buffer.alloc(32, 3).toString("base64url") }, { id: "ID2", salt: "S", key: Buffer.alloc(32, 250).toString("base64url"), putAt: 5, until: 9, relay: "wss://r.example", rev: 3, tried: true }, { id: "ID3", key: Buffer.alloc(32, 1).toString("base64url"), putAt: 0, until: 0 }, { id: "ID4", salt: "s", relay: "" }, { id: 5, salt: 6 }];
  for (const share of shares) for (const [space, base] of [["s1", "wss://relay.example"], [undefined, "https://x"], ["", ""]]) r.add("retiredCopy", [space, share, base]);
  const keys = [KEY, OTHER_KEY, undefined, null, {}, { publicKey: KEY.publicKey }, { privateKey: KEY.privateKey }, { publicKey: KEY.publicKey, privateKey: OTHER_KEY.privateKey }, { publicKey: "short", privateKey: "short" }, { publicKey: KEY.publicKey + "=", privateKey: KEY.privateKey }, { publicKey: 5, privateKey: 6 }];
  for (const key of keys) r.add("validRelayKey", [key]);
  r.add("roomOf", [KEY.publicKey], [OTHER_KEY.publicKey], [""], ["é"]);
  for (const text of ["", "hello", "botkins-relay-space-v1:room:id:1:hash:2", "é😀"]) r.add("sign", [KEY, text], [OTHER_KEY, text]);
  return r.cases;
}

/** Copies the JavaScript sealed, for Rust to open: the share, what is inside, and the sealed bytes. */
function openCases() {
  const shares = [{ id: "ID1", salt: "SALT", key: Buffer.alloc(32, 3).toString("base64url") }, { id: "ID2", key: Buffer.alloc(32, 250).toString("base64url") }];
  const snapshots = [{ id: "s1", name: "Launch", panels: [{ id: "p", title: "Hi" }], text: "é😀" }, { text: "\u0000 \"quoted\"", list: [1, 2.5, null, true] }, [], {}, { big: "abcdefghij".repeat(3000) }];
  const out = [];
  for (const share of shares) for (const snapshot of snapshots) {
    const body = L.sealSpaceCopy(snapshot, share);
    if (JSON.stringify(unseal(body, share)) !== JSON.stringify(snapshot)) throw new Error("the JavaScript's own copy does not open");
    const bad = Buffer.from(body); bad[bad.length - 1] ^= 1;
    out.push({ share, snapshot, body: body.toString("base64"), bad: bad.toString("base64") });
  }
  return out;
}

// ── Spaces, on a fake host ───────────────────────────────────────────────────────────────────────

/** The part of a world that does not change while the steps run. */
const host = (world, log) => {
  let team = clone(world.team);
  let records = world.records === undefined ? [] : world.records;
  const api = {
    records: () => records, team: () => team, setTeam: (next) => { team = clone(next); log.push("set"); },
    names: () => new Map(Object.entries(world.names ?? {})), relay: () => world.relay ?? { on: false, base: "wss://relay.example", publicKey: KEY.publicKey },
    changed: () => log.push("changed"),
    app: () => ({ ensure: async (person) => { log.push("ensure:" + person); if ((world.ensureFails ?? []).includes(person)) throw new Error("no"); }, release: async (person) => { log.push("release:" + person); } }),
    ...(world.serverId && { serverId: () => world.serverId }),
    get current() { return team; },
    setRecords: (list) => { records = list; },
  };
  return api;
};

const plain = (value) => (value instanceof Map ? Object.fromEntries([...value].map(([k, v]) => [k, plain(v)])) : value instanceof Set ? [...value] : Array.isArray(value) ? value.map(plain) : value);

/** Runs steps on a Spaces object. Each step is [name, ...args]; its answer, effects and the team it left are recorded. */
async function spacesRun(world, steps) {
  return pinned(world.clock ?? AT, async (state) => {
    const log = [];
    const api = host(world, log);
    const spaces = new Spaces({ ...api, demoLinks: world.demo === true });
    spaces.onShare = (id) => log.push("share:" + id);
    spaces.leaving = () => new Set(world.leaving ?? []);
    let seen = JSON.stringify(api.current);
    const out = [];
    for (const [name, ...args] of steps) {
      log.length = 0; state.armed = null;
      let answer;
      try {
        if (name === "tick") { state.clock += args[0]; answer = {}; }
        else if (name === "records") { api.setRecords(clone(args[0])); answer = {}; }
        else if (name === "withoutMember") { const next = spaces.withoutMember(clone(args[0]), args[1]); answer = { v: plain(next) }; }
        else if (name === "ensure") { await spaces.ensure(...args); answer = {}; }
        else if (name === "on") answer = { v: spaces.on };
        else if (name === "for") answer = { v: spaces.for(args[0], args[1]) };
        else if (name === "here") answer = { v: Object.fromEntries([...spaces.here()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v])) };
        else if (name === "dispose") { spaces.dispose(); answer = {}; }
        else { const value = spaces[name](...args); answer = value === undefined ? {} : { v: plain(value) }; }
      } catch (error) { answer = { e: error.message }; }
      const step = { ...answer };
      if (log.length) step.fx = [...log];
      if (state.armed !== null) step.timer = state.armed;
      const now = JSON.stringify(api.current);
      if (now !== seen) { step.team = JSON.parse(now); seen = now; }
      out.push(step);
    }
    return out;
  });
}

function spacesCases() {
  const team = clone(W.team);
  const records = [
    { id: "s_team", name: "Team", createdBy: "m_casey", items: [{ id: "it1", updatedAt: 1000, by: "m_casey" }, { id: "it2", updatedAt: 2000, by: "m_avery" }], rev: 3 },
    { id: "s_members", name: "Members", createdBy: "m_avery", items: [], rev: 1 },
    { id: "s_link", name: "Linked", items: [{ id: "it3", updatedAt: 3000 }], rev: 2, standalone: true },
    { id: "s_private", name: "Mine", items: [] },
    { id: "s_today", name: "Today", builtin: "today", items: [{ id: "it4", updatedAt: 500 }] },
    { id: "s_feed", name: "Feed", builtin: "feed", createdBy: "m_casey", items: [] },
    { id: "s_ideas", name: "Ideas", builtin: "ideas", items: [] },
  ];
  const names = { owner: "Owner", m_avery: "Avery", m_blake: "Blake", m_casey: "Casey", m_drew: "Drew", m_eli: "Eli" };
  const relay = { on: true, base: "wss://relay.example:8443/x", publicKey: KEY.publicKey };
  const world = { team, records, names, relay };
  const noTeam = { ...clone(team), spaces: {}, spaceCopies: [], views: {} };
  const cases = [];
  const add = (label, w, steps) => cases.push([label, w, steps]);
  add("share", { ...world, team: noTeam }, [
    ["share", "owner", "s_team", { access: "team", teamCan: "edit" }], ["share", "owner", "s_team", { access: "members", grants: [{ id: "m_blake", can: "edit" }, { id: "m_blake" }, { id: "m_casey", can: "view" }, { id: "m_gone" }] }],
    ["share", "owner", "s_team", { access: "members", grants: [{ id: "m_blake", can: "edit" }, { id: "m_gone" }] }], ["share", "owner", "s_team", { access: "members", grants: [{ id: "m_casey" }, { id: "m_drew", can: "edit" }, { id: 5 }, null, "x"] }],
    ["share", "owner", "s_team", { access: "members", grants: "x" }], ["share", "owner", "s_team", { access: "members" }], ["share", "owner", "s_team", { access: "other" }], ["share", "owner", "s_team", undefined], ["share", "owner", "s_team", null], ["share", "owner", "s_team", {}],
    ["share", "m_blake", "s_team", { access: "team" }], ["share", "m_casey", "s_team", { access: "link" }], ["share", "m_casey", "s_team", { access: "private" }], ["share", "owner", "nope", { access: "team" }], ["share", "m_casey", "nope", { access: "team" }],
    ["share", "owner", "s_team", { access: "link", teamCan: "view" }], ["share", "owner", "s_team", { access: "link", teamCan: "x" }], ["share", "owner", "s_team", { access: "team", teamCan: "x" }], ["share", "owner", "s_team", { access: "private" }], ["share", "owner", "s_team", { access: "private" }],
    ["share", "owner", "s_team", { access: "link" }], ["share", "owner", "s_team", { access: "team", teamCan: "view" }], ["newLink", "owner", "s_team"], ["newLink", "owner", "s_team"], ["share", "owner", "s_team", { access: "private" }], ["newLink", "owner", "s_team"],
    ["share", "owner", "s_members", { access: "members", grants: Array.from({ length: 61 }, (_, i) => ({ id: "m_blake" })) }], ["share", "m_avery", "s_members", { access: "team", teamCan: "edit" }], ["share", "owner", "s_members", { access: "team" }],
    ["share", "owner", "s_team", { access: "members", grants: [{ id: "m_avery" }, { id: "owner" }] }],
  ]);
  add("standalone", { ...world, team: noTeam }, [
    ["share", "owner", "s_link", { external: true }], ["share", "owner", "s_link", { external: "yes" }], ["share", "owner", "s_link", { external: false }], ["share", "owner", "s_link", { access: "link" }], ["share", "owner", "s_link", { access: "link" }], ["share", "owner", "s_link", { access: "team", teamCan: "edit" }],
    ["share", "owner", "s_link", { external: true, access: "members" }], ["newLink", "owner", "s_link"], ["share", "owner", "s_link", { external: false }], ["share", "owner", "s_team", { external: true }], ["share", "owner", "s_team", { external: false }], ["removed", "s_link"], ["removed", "s_link"], ["removed", "s_team"],
  ]);
  add("relay off", { ...world, relay: { on: false, base: "wss://relay.example", publicKey: KEY.publicKey }, team: noTeam }, [["share", "owner", "s_team", { access: "link" }], ["newLink", "owner", "s_team"], ["share", "owner", "s_team", { access: "team" }]]);
  add("demo links", { ...world, relay: { on: false, base: "not a url", publicKey: KEY.publicKey }, demo: true, team: noTeam }, [["share", "owner", "s_team", { access: "link" }], ["linkOf", { id: "i", key: "k" }], ["newLink", "owner", "s_team"]]);
  add("links", { ...world, team: noTeam }, [["linkOf", { id: "I", key: "K" }], ["linkOf", {}], ["linkOf", { id: 5, key: null }]]);
  for (const base of ["wss://relay.example", "ws://localhost:8080/", "https://r.example/path?q=1", "http://[::1]:3000", "not a url", "", "ws://r:80", "wss://r:443", "foo:bar"]) add("origin " + base, { ...world, relay: { on: true, base, publicKey: KEY.publicKey }, team: noTeam }, [["linkOf", { id: "I", key: "K" }]]);
  const shared = clone(team);
  add("copies", { ...world, team: shared }, [
    ["removed", "s_link"], ["share", "owner", "s_team", { access: "team" }], ["removed", "s_team"], ["removed", "gone"], ["withoutMember", shared, "m_casey"], ["withoutMember", shared, "m_avery"], ["withoutMember", { ...shared, spaces: { x: { share: { id: "z", putAt: 5, until: 9 }, grants: "no" } } }, "m_casey"], ["withoutMember", { members: [] }, "m_casey"],
  ]);
  add("link views", { ...world, team: shared, leaving: ["s_team"] }, [["for", "owner"], ["for", "owner", { partOnly: true }], ["for", "m_avery"], ["for", "m_casey"], ["for", "m_drew"], ["for", "m_blake"], ["for", "m_eli"], ["for", "nobody"], ["can", "s_team", "m_casey"], ["can", "nope", "m_casey"], ["can", "s_link", "m_avery"], ["can", "s_private", "owner"]]);
  add("views", { ...world, team: noTeam }, [
    ["share", "owner", "s_team", { access: "team" }], ["arrange", "m_avery", { order: ["s_team", "s_team", "nope", 5, "s_today"], pinned: ["s_team"] }], ["arrange", "m_avery", { pinOrder: ["a:b", "a:b", "bad key", "c~d-e_f", 5, "x".repeat(221)] }], ["arrange", "m_avery", { pinOrder: null }], ["arrange", "m_avery", { pinOrder: "x" }], ["arrange", "m_avery", {}], ["arrange", "m_avery", undefined],
    ["arrange", "m_avery", { order: "s_team" }], ["arrange", "owner", { order: ["s_team", "s_link", "s_private"], pinned: ["s_private"] }], ["arrange", "m_gone", { order: ["s_team"] }],
    ["arrange", "m_avery", { order: Array.from({ length: 130 }, (_, i) => "s_team"), pinOrder: Array.from({ length: 300 }, (_, i) => "k" + i) }],
    ["notify", "m_avery", "s_team", "all"], ["notify", "m_avery", "s_team", "off"], ["notify", "m_avery", "s_team", "daily"], ["notify", "m_avery", "s_team", "x"], ["notify", "m_avery", "s_team", undefined], ["notify", "m_avery", "nope", "all"], ["notify", "m_drew", "s_team", "all"],
    ["seen", "m_avery", "s_team"], ["seen", "m_avery", "s_team", "it1"], ["seen", "m_avery", "s_team", "it2"], ["seen", "m_avery", "s_team", "nope"], ["seen", "m_avery", "s_team", 5], ["seen", "m_avery", "s_team", null], ["seen", "m_avery", "s_team", ""], ["seen", "m_avery", "nope"], ["seen", "m_avery", "s_team", "it1"], ["seen", "m_avery", "s_team"],
    ["tick", 5000], ["seen", "m_avery", "s_team", "it1"], ["seen", "owner", "s_today", "it4"],
  ]);
  const many = { ...world, team: clone(noTeam), records: [{ id: "s_team", name: "T", items: Array.from({ length: 450 }, (_, i) => ({ id: "i" + i })) }] };
  many.team.spaces = { s_team: { access: "team" } };
  add("many marks", many, [...Array.from({ length: 405 }, (_, i) => ["seen", "m_avery", "s_team", "i" + i]), ["seen", "m_avery", "s_team", "i1"], ["seen", "m_avery", "s_team"]].filter((step, i) => i < 3 || i >= 400));
  add("looking", { ...world, team: shared }, [
    ["lookingAt", "owner", "s_team"], ["here"], ["lookingAt", "owner", "s_team"], ["lookingAt", "owner", "s_team", "p1"], ["lookingAt", "owner", "s_team", "p1"], ["lookingAt", "owner", "s_team", 5], ["lookingAt", "owner", "s_team", "p".repeat(200)], ["lookingAt", "owner", "s_team", "p".repeat(201)], ["lookingAt", "m_avery", "s_team"], ["lookingAt", "m_avery", "nope"],
    ["lookingAt", "m_blake", "s_members"], ["here"], ["tick", 74000], ["here"], ["forget"], ["tick", 2000], ["here"], ["forget"], ["here"], ["forget"], ["lookingAt", "m_avery", null], ["lookingAt", "m_avery", undefined], ["lookingAt", "m_avery", "s_team"], ["lookingAt", "m_avery", "s_team"], ["lookingAt", "owner", "s_team"], ["for", "owner"], ["for", "m_avery"], ["lookingAt", "owner"], ["dispose"],
    ["lookingAt", "m_avery", "s_team"], ["withoutMember", shared, "m_avery"], ["here"], ["tick", 100000], ["forget"], ["forget"],
  ]);
  add("ensure", { ...world, team: shared, ensureFails: ["m_blake"] }, [["ensure", "owner"], ["ensure", "owner"], ["ensure", "m_avery"], ["ensure", "m_drew"], ["ensure", "m_blake"], ["ensure", "m_blake"], ["ensure", "m_gone"], ["withoutMember", shared, "m_avery"], ["ensure", "m_avery"], ["records", null], ["ensure", "m_casey"]]);
  add("move once", { ...world, team: noTeam }, [["moveOnce"], ["moveOnce"]]);
  add("move once, no members", { ...world, team: { ...clone(noTeam), members: [], spaces: { s_today: { access: "private" } } } }, [["moveOnce"]]);
  add("move once, taken", { ...world, team: { ...clone(noTeam), spaces: { s_today: { access: "private" }, s_feed: null, constructor: 1 } }, records: [...records, { id: "constructor", builtin: "today", items: [] }, { id: "toString", builtin: "today", items: [] }] }, [["moveOnce"]]);
  add("move once, no app", { ...world, team: noTeam, records: null }, [["moveOnce"], ["on"], ["for", "owner"], ["seen", "owner", "x"]]);
  add("inherit", { ...world, team: shared }, [["inherit", "s_team", "s_new"], ["inherit", "s_link", "s_copy"], ["inherit", "s_private", "s_x"], ["inherit", "s_members", "s_y"], ["inherit", "s_team", "s_team"], ["inherit", "s_team", ""], ["inherit", "s_team", undefined], ["inherit", "nope", "s_z"]]);
  add("link sharing", { ...world, team: noTeam }, [["setLinkSharing", true], ["setLinkSharing", "yes"], ["setLinkSharing", false], ["setLinkSharing", undefined], ["setLinkSharing", 1]]);
  add("server id", { ...world, team: shared, serverId: "host-1" }, [["for", "owner"]]);
  return cases;
}

export async function spacesScenarios() {
  const out = [];
  for (const [label, world, steps] of spacesCases()) out.push({ label, clock: world.clock ?? AT, world, steps, answers: await spacesRun(world, steps) });
  return out;
}

// ── SpaceLinks, on a fake relay ──────────────────────────────────────────────────────────────────

/** The sealed copy a request carries, as the snapshot in it. */
function bodyOf(request, shares) {
  if (!request.body) return null;
  const id = request.url.split("/").pop();
  const share = shares[id];
  return share ? unseal(request.body, share) : "unknown";
}

function checkSig(request) {
  const h = request.headers;
  const publicKey = h["x-botkins-key"];
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
  const id = request.url.split("/").pop();
  const text = request.method === "PUT"
    ? `botkins-relay-space-v1:${roomOf(publicKey)}:${id}:${h["x-botkins-expires"]}:${createHash("sha256").update(request.body).digest("base64url")}:${h["x-botkins-time"]}`
    : `botkins-relay-space-del-v1:${roomOf(publicKey)}:${id}:${h["x-botkins-time"]}`;
  return verify(null, Buffer.from(text, "utf8"), key, Buffer.from(h["x-botkins-sig"], "base64url"));
}

async function linksRun(world, steps) {
  return pinned(world.clock ?? AT, async (state) => {
    let team = clone(world.team);
    let records = world.records;
    let relay = world.relay;
    let fresh = 0;
    const requests = [];
    const answers = [...(world.statuses ?? [])];
    const shares = {};
    for (const entry of Object.values(world.team.spaces ?? {})) if (entry?.share?.id) shares[entry.share.id] = entry.share;
    const links = new L.SpaceLinks({
      team: () => team, setTeam: (next) => { team = clone(next); for (const entry of Object.values(team.spaces ?? {})) if (entry?.share?.id) shares[entry.share.id] = entry.share; },
      records: () => records, relay: () => relay,
      snapshot: async (id) => { if ((world.noSnapshot ?? []).includes(id)) throw new Error("gone"); return world.snapshots?.[id] ?? (world.noObject?.includes(id) ? null : { id, name: "Copy of " + id }); },
      newShare: () => { const n = ++fresh; return { id: "NEW" + n, salt: "salt" + n, key: Buffer.alloc(32, n + 40).toString("base64url"), createdAt: state.clock }; },
      fetch: async (url, init) => {
        const request = { method: init.method, url, headers: init.headers, body: init.body };
        requests.push(request);
        const next = answers.length ? answers.shift() : 204;
        if (next === "throw") throw new Error("offline");
        return { status: next };
      },
      log: (line) => requests.push({ log: line }), now: () => state.clock, timing: world.timing ?? {},
    });
    let seen = JSON.stringify(team);
    const out = [];
    for (const [name, ...args] of steps) {
      requests.length = 0; state.armed = null;
      let answer = {};
      try {
        if (name === "tick") state.clock += args[0];
        else if (name === "records") records = clone(args[0]);
        else if (name === "relay") relay = clone(args[0]);
        else if (name === "statuses") answers.push(...args[0]);
        else if (name === "sync") links.sync();
        else if (name === "run") await links.run();
        else if (name === "rekey") { links.rekey(args[0]); }
        else if (name === "stop") links.stop();
        else if (name === "leaving") answer = { v: [...links.leaving()].sort() };
        else throw new Error("no step " + name);
      } catch (error) { answer = { e: error.message }; }
      const step = { ...answer };
      const sent = requests.filter((request) => request.method).map((request) => ({
        method: request.method, url: request.url, headers: Object.fromEntries(Object.entries(request.headers).filter(([key]) => key !== "x-botkins-sig")), copy: bodyOf(request, shares), sig: checkSig(request),
      }));
      if (sent.length) step.sent = sent;
      const logs = requests.filter((request) => request.log).map((request) => request.log);
      if (logs.length) step.log = logs;
      if (state.armed !== null) step.timer = state.armed;
      const now = JSON.stringify(team);
      if (now !== seen) { step.team = JSON.parse(now); seen = now; }
      out.push(step);
    }
    return out;
  });
}

function linksCases() {
  const share = (n, extra = {}) => ({ id: "SH" + n, salt: "salt" + n, key: Buffer.alloc(32, n).toString("base64url"), createdAt: 1, ...extra });
  const records = [{ id: "s1", rev: 4, name: "One" }, { id: "s2", rev: 0, name: "Two" }, { id: "s3", rev: "7" }, { id: "s4" }];
  const relay = { on: true, base: "wss://relay.example", key: KEY };
  const team = (spaces, copies) => ({ members: [], spaces, spaceCopies: copies });
  const cases = [];
  const add = (label, world, steps) => cases.push([label, { relay, records, ...world }, steps]);
  add("first put", { team: team({ s1: { access: "link", share: share(1) } }) }, [["sync"], ["run"], ["sync"], ["tick", 86_400_000 - 1], ["sync"], ["tick", 1], ["sync"], ["run"], ["run"]]);
  add("changed space", { team: team({ s1: { access: "link", share: share(1, { putAt: AT - 100_000, rev: 3, until: AT + 1e9, relay: "wss://relay.example" }) } }) }, [["sync"], ["run"], ["run"]]);
  add("changed too soon", { team: team({ s1: { access: "link", share: share(1, { putAt: AT - 5_000, rev: 3 }) } }) }, [["sync"], ["run"], ["tick", 15_000], ["run"], ["tick", 5_000], ["run"]]);
  add("standalone", { team: team({ s1: { access: "private", external: true, share: share(1) }, s2: { access: "link", external: false, share: share(2) }, s3: { access: "team", share: share(3) }, s9: { access: "link", share: share(9) }, s4: { access: "link" } }) }, [["sync"], ["run"], ["run"]]);
  add("failing puts", { team: team({ s1: { access: "link", share: share(1) } }), statuses: [500, "throw", 400, 204] }, [["sync"], ["run"], ["run"], ["tick", 5_000], ["run"], ["tick", 15_000], ["run"], ["tick", 60_000], ["run"], ["run"]]);
  add("no snapshot", { team: team({ s1: { access: "link", share: share(1) }, s2: { access: "link", share: share(2) } }), noSnapshot: ["s1"], noObject: ["s2"] }, [["sync"], ["run"], ["tick", 5_000], ["run"]]);
  add("too big", { team: team({ s1: { access: "link", share: share(1) } }), timing: { max: 100 } }, [["sync"], ["run"], ["tick", 5000], ["run"]]);
  add("relay off", { team: team({ s1: { access: "link", share: share(1, { putAt: AT - 1000, rev: 4, until: AT + 1e9, relay: "wss://relay.example" }) }, s2: { access: "link", share: share(2, { tried: true }) } }) }, [["relay", { ...relay, on: false }], ["sync"], ["run"], ["run"], ["relay", relay], ["sync"], ["run"]]);
  add("relay changed", { team: team({ s1: { access: "link", share: share(1, { putAt: AT - 1000, rev: 4, relay: "wss://old.example" }) } }) }, [["sync"], ["run"], ["run"]]);
  add("take back", { team: team({}, [{ id: "OLD1", salt: "s", relay: "wss://relay.example", space: "s1", after: AT - 10_000, until: AT + 5e8 }, { id: "OLD2", salt: "s", relay: "https://other.example/", until: AT - 1 }, { id: "OLD3", salt: "s", relay: "wss://relay.example" }, { id: "OLD4", salt: "s", relay: "wss://relay.example", key: OTHER_KEY }, { id: "OLD5", salt: "s", relay: "wss://relay.example", key: { publicKey: "x", privateKey: "y" } }]), statuses: [404, 403, 500, 204] }, [["leaving"], ["sync"], ["run"], ["run"], ["tick", 5_000], ["run"], ["tick", 15_000], ["run"], ["run"]]);
  add("take back, offline", { team: team({}, [{ id: "OLD1", salt: "s", relay: "wss://relay.example" }]), statuses: ["throw", "throw", 204] }, [["run"], ["tick", 5000], ["run"], ["tick", 15000], ["run"], ["run"]]);
  add("no key", { relay: { on: true, base: "wss://relay.example", key: null }, team: team({ s1: { access: "link", share: share(1) } }, [{ id: "OLD1", salt: "s", relay: "wss://relay.example" }]) }, [["sync"], ["run"]]);
  add("bad key", { relay: { on: true, base: "wss://relay.example", key: { publicKey: KEY.publicKey, privateKey: OTHER_KEY.privateKey } }, team: team({ s1: { access: "link", share: share(1) } }) }, [["sync"], ["run"]]);
  add("rekey", { team: team({ s1: { access: "link", share: share(1, { putAt: AT - 1000, rev: 4, until: AT + 5e8, relay: "wss://relay.example" }) }, s2: { access: "link", share: share(2, { tried: true }) }, s3: { access: "link", share: share(3) }, s4: { access: "team" }, s5: null }, [{ id: "OLD", salt: "s", relay: "wss://relay.example" }, { id: "OLD2", salt: "s", relay: "wss://relay.example", key: OTHER_KEY }]) }, [["rekey", OTHER_KEY], ["run"], ["run"]]);
  add("settle", { team: team({ s1: { access: "private", share: share(1, { putAt: AT - 1000, rev: 4, until: AT + 5e8, relay: "wss://relay.example" }) }, s2: { access: "link", share: share(2) } }, [{ id: "SH2", salt: "x", relay: "wss://relay.example" }, { id: "SH7", salt: "x", relay: "wss://relay.example" }]) }, [["sync"], ["run"]]);
  add("many copies", { team: team({ s1: { access: "private", share: share(1, { putAt: AT - 1000 }) } }, Array.from({ length: 510 }, (_, i) => ({ id: "C" + i, salt: "s", relay: "wss://relay.example" }))) }, [["sync"]]);
  add("same second", { team: team({ s1: { access: "link", share: share(1) } }) }, [["run"], ["tick", 25_000], ["records", [{ id: "s1", rev: 5 }]], ["run"], ["records", [{ id: "s1", rev: 6 }]], ["tick", 20_000], ["run"]]);
  add("stopped", { team: team({ s1: { access: "link", share: share(1) } }) }, [["stop"], ["sync"], ["run"]]);
  add("no records", { records: null, team: team({ s1: { access: "link", share: share(1) } }) }, [["sync"], ["run"]]);
  add("long wait", { team: team({ s1: { access: "link", share: share(1, { putAt: AT + 1e10, rev: 4 }) } }) }, [["sync"]]);
  return cases.map(([label, world, steps]) => [label, { ...world, relay: world.relay, records: world.records }, steps]);
}

export async function linkScenarios() {
  const out = [];
  for (const [label, world, steps] of linksCases()) out.push({ label, clock: world.clock ?? AT, world, steps, answers: await linksRun(world, steps) });
  return out;
}

// ── SpaceAlerts, on a fake host ──────────────────────────────────────────────────────────────────

async function alertsRun(world, steps) {
  return pinned(world.clock ?? Date.UTC(2026, 10, 21, 14, 0, 0), async (state) => {
    const log = [];
    const api = host(world, log);
    const spaces = new Spaces(api);
    spaces.leaving = () => new Set();
    const sent = [];
    const devices = world.devices;
    const alerts = new A.SpaceAlerts({
      spaces, team: api.team, setTeam: (next) => api.setTeam(next), devices: () => devices,
      shown: (device) => world.shown[device.id] ?? [], context: (person) => spaces.context(person), records: () => api.records(),
      titles: () => (id) => world.titles?.[id], ...(world.bots && { itemBot: () => (id) => world.bots[id] }), names: () => api.names(),
      wants: (device, botId) => !(world.off ?? []).includes(device.id) && !(botId && (world.hush ?? {})[device.id]?.includes(botId)), previews: (device) => !(world.noPreview ?? []).includes(device.id),
      send: (device, content) => { sent.push([device.id, content]); return !(world.refuse ?? []).includes(device.id); },
    });
    let seen = JSON.stringify(api.current);
    const out = [];
    for (const [name, ...args] of steps) {
      sent.length = 0; log.length = 0;
      let answer = {};
      try {
        if (name === "tick") state.clock += args[0];
        else if (name === "at") state.clock = args[0];
        else if (name === "event") answer = { v: alerts.event(args[0]) };
        else if (name === "daily") answer = { v: alerts.daily() };
        else if (name === "looking") spaces.lookingAt(...args);
        else if (name === "records") api.setRecords(clone(args[0]));
        else throw new Error("no step " + name);
      } catch (error) { answer = { e: error.message }; }
      const step = { ...answer };
      if (sent.length) step.sent = clone(sent);
      const now = JSON.stringify(api.current);
      if (now !== seen) { step.team = JSON.parse(now); seen = now; }
      out.push(step);
    }
    return out;
  });
}

function alertsCases() {
  const team = { members: [{ id: "m1", name: "Maya", groupId: "g1" }, { id: "m2", name: "Noor", groupId: "g1" }], roles: [{ id: "r1", name: "R", perms: { today: ["view", "use"] } }], groups: [{ id: "g1", name: "G", roleId: "r1" }], spaces: { sa: { access: "team", teamCan: "edit" }, sb: { access: "team" } }, views: {} };
  const records = [
    { id: "sa", name: "Launch", createdBy: "m1", items: [{ id: "pa", updatedAt: Date.UTC(2026, 10, 21, 3), by: "m1", botId: "b1" }, { id: "pb", updatedAt: Date.UTC(2026, 10, 21, 4), by: "m1" }, { id: "pc", updatedAt: Date.UTC(2026, 10, 21, 5), by: "m2" }] },
    { id: "sb", name: "Money", items: [{ id: "pd", updatedAt: Date.UTC(2026, 10, 21, 5) }, { id: "pe", updatedAt: Date.UTC(2026, 10, 21, 6) }, { id: "pf", updatedAt: Date.UTC(2026, 10, 21, 7) }] },
    { id: "sf", name: "Feed", builtin: "feed", items: [{ id: "cf", updatedAt: Date.UTC(2026, 10, 21, 5) }] },
  ];
  const sum = (id, name, extra = {}) => ({ id, name, notify: "all", ...extra });
  const world = {
    team, records, names: { owner: "Owner", m1: "Maya Lopez", m2: "Noor" }, relay: { on: true, base: "wss://r", publicKey: KEY.publicKey },
    devices: [{ id: "d_owner" }, { id: "d1", memberId: "m1" }, { id: "d1b", memberId: "m1" }, { id: "d2", memberId: "m2" }, { id: "d3", memberId: null }],
    shown: { d_owner: [sum("sa", "Launch"), sum("sb", "Money"), sum("sf", "Feed", { builtin: "feed", by: { name: "Maya Lopez" } })], d1: [sum("sa", "Launch", { notify: "daily" }), sum("sb", "Money", { notify: "off" })], d1b: [sum("sa", "Launch")], d2: [sum("sa", "Launch", { notify: "daily" }), sum("sb", "Money", { notify: "daily" }), sum("sf", "Feed", { builtin: "feed", by: { name: "Maya Lopez" } })], d3: [sum("sa", "Launch")] },
    titles: { pa: "Signups", pb: "Runway", pc: "# Hiring", pd: "Rent", pe: "Payroll", pf: "Tax", cf: "A card" },
  };
  const cases = [];
  const add = (label, extra, steps) => cases.push([label, { ...world, ...extra }, steps]);
  const note = (extra = {}) => ({ spaceId: "sa", by: "m1", kind: "note", text: "Check **this** out\nmore", ...extra });
  const change = (extra = {}) => ({ spaceId: "sa", by: "m1", kind: "change", label: "added a note", panelId: "pa", ...extra });
  add("notes", {}, [["event", note()], ["event", note({ by: "m2" })], ["event", note({ by: "owner" })], ["event", note({ spaceId: "sb" })], ["event", note({ spaceId: "nope" })], ["event", { kind: "note" }], ["event", note({ panelId: "pb", text: "   " })], ["event", note({ text: undefined })]]);
  add("changes", {}, [["event", change()], ["event", change()], ["tick", 599_000], ["event", change()], ["tick", 1_000], ["event", change()], ["event", change({ by: "m2", panelId: undefined, label: undefined })], ["event", change({ panelId: "pb" })]]);
  add("looking", {}, [["looking", "m2", "sa"], ["event", note()], ["looking", "m2", null], ["event", note()]]);
  add("previews", { noPreview: ["d2"], off: ["d3"] }, [["event", note()], ["event", change()]]);
  add("refused sends", { refuse: ["d2"] }, [["event", note()], ["event", change({ by: "owner" })]]);
  add("bots", { bots: { pa: "b1", pb: "b2" }, hush: { d2: ["b1"] }, titles: { pa: "Signups", pb: "Runway" } }, [["event", change()], ["event", change({ panelId: "pb" })], ["event", change({ panelId: "zz", kind: "change" })]]);
  add("no spaces", { records: null }, [["event", note()], ["daily"]]);
  add("daily first", {}, [["daily"], ["daily"], ["at", Date.UTC(2026, 10, 22, 14)], ["daily"], ["daily"]]);
  const marked = clone(team);
  marked.spaceDigest = { day: "2026-11-20", at: Date.UTC(2026, 10, 21, 4) };
  const hours = [[2026, 10, 21, 12], [2026, 10, 21, 13], [2026, 10, 21, 17], [2026, 10, 21, 18], [2026, 10, 21, 16, 30], [2026, 10, 21, 3]].map((when) => Date.UTC(...when));
  for (const [i, when] of [hours[0], hours[3], hours[5]].entries()) add("daily hour " + i, { team: marked }, [["at", when], ["daily"]]);
  add("daily", { team: marked }, [["at", hours[1]], ["daily"], ["daily"], ["at", Date.UTC(2026, 10, 22, 14)], ["daily"]]);
  add("daily, no previews", { team: marked, noPreview: ["d2", "d_owner"] }, [["at", hours[1]], ["daily"]]);
  add("daily, looking", { team: marked }, [["at", hours[1]], ["looking", "m2", "sb"], ["looking", "m1", "sa"], ["daily"]]);
  add("daily, bots", { team: marked, bots: { pa: "b1", pb: "b2", pc: "b1" }, hush: { d1: ["b1"], d1b: ["b1", "b2"] } }, [["at", hours[1]], ["daily"]]);
  add("daily, quiet", { team: { ...marked, spaceDigest: { day: "2026-11-20", at: Date.UTC(2026, 10, 22) } } }, [["at", hours[1]], ["daily"]]);
  add("daily, off", { team: marked, off: ["d_owner", "d1", "d1b", "d2", "d3"] }, [["at", hours[1]], ["daily"]]);
  add("daily, many", { team: marked, devices: [{ id: "d2", memberId: "m2" }], shown: { d2: ["sa", "sb", "sf"].map((id) => sum(id, id, { notify: "daily" })) }, records: [...records, { id: "sg", name: "Extra", items: [{ id: "pg", updatedAt: Date.UTC(2026, 10, 21, 8) }] }] }, [["at", hours[1]], ["daily"]]);
  add("daily, many titles", { team: marked, devices: [{ id: "d2", memberId: "m2" }], records: [{ id: "sb", name: "Money", items: Array.from({ length: 5 }, (_, i) => ({ id: "x" + i, updatedAt: Date.UTC(2026, 10, 21, 8) })) }], shown: { d2: [sum("sb", "Money", { notify: "daily" })] }, titles: { x0: "Rent", x1: "# Pay [it](http://x)", x2: "", x3: "T".repeat(80) } }, [["at", hours[1]], ["daily"]]);
  add("daily, unnamed", { team: { ...marked, spaceDigest: { day: "x", at: "nope" } }, devices: [{ id: "d2", memberId: "m2" }] }, [["at", hours[1]], ["daily"]]);
  return cases;
}

export async function alertScenarios() {
  const out = [];
  for (const [label, world, steps] of alertsCases()) out.push({ label, clock: world.clock ?? Date.UTC(2026, 10, 21, 14), world, steps, answers: await alertsRun(world, steps) });
  return out;
}

export function generate() {
  resetRefs();
  return { events: eventCases(), alerts: alertCases(), links: linkCases(), open: openCases() };
}
export { KEY, OTHER_KEY };
