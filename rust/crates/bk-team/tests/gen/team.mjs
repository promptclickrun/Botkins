// Golden cases for team.mjs: roles, groups, invites, the cuts of the parts, and `authorize`.
import * as T from "../../../../../mobile/link-host/team.mjs";
import { REMOTE_METHODS } from "../../../../../mobile/link-host/methods.mjs";
import { readFileSync } from "node:fs";
import { recorder, clone, share, resetRefs } from "./lib.mjs";
import * as W from "../world.mjs";

const link = (relay) => (share) => (relay === "off" ? null : "https://relay.example/s/" + share.id + "#" + share.key);
/** The context a golden case names, as the JavaScript takes it. */
const contextOf = (c = {}, role) => ({
  ...(role && { role }),
  ...(c.names && { names: new Map(Object.entries(c.names)) }),
  ...(c.here && { here: new Map(Object.entries(c.here)) }),
  ...(c.link && { linkOf: link(c.link === "off" ? "off" : "on") }),
  ...(c.leaving && { leaving: new Set(c.leaving) }),
  ...(c.partOnly && { partOnly: true }),
  ...(c.serverId && { serverId: c.serverId }),
});
const names = { owner: "Sam", m_avery: "Avery", m_blake: "Blake", m_casey: "Casey", m_drew: "Drew", m_eli: "Eli" };
const readable = (ids) => (id) => ids.includes(id);

export const registry = {
  expandedRole: (role, previous) => T.expandedRole(role, previous),
  builtinRoles: () => T.BUILTIN_ROLES,
  everyoneGroup: () => T.EVERYONE_GROUP,
  defaultTeam: () => T.defaultTeam(),
  cleanRole: T.cleanRole,
  cleanGroup: T.cleanGroup,
  normalizeCode: T.normalizeCode,
  formatCode: T.formatCode,
  inviteLookup: T.inviteLookup,
  inviteLink: (...args) => T.inviteLink(...args),
  hasAction: T.hasAction,
  bundleCreateRefusal: T.bundleCreateRefusal,
  chatPeople: T.chatPeople,
  inChat: T.inChat,
  viewOf: T.viewOf,
  chatSectionsOf: T.chatSectionsOf,
  withChatSections: T.withChatSections,
  messagePinsOf: T.messagePinsOf,
  messagePinsMapOf: T.messagePinsMapOf,
  withMessagePins: (chats, byChat) => T.withMessagePins(chats, byChat),
  spaceShare: T.spaceShare,
  spaceCan: T.spaceCan,
  widensShare: T.widensShare,
  spacesViewOf: T.spacesViewOf,
  seenItemsOf: T.seenItemsOf,
  itemSeenAt: T.itemSeenAt,
  panelOfFrame: T.panelOfFrame,
  panelView: (panel, options) => T.panelView(panel, { ...options, inChat: readable(options?.inChats ?? []) }),
  withBotFlags: T.withBotFlags,
  withChatFlags: T.withChatFlags,
  sharedBotFlags: T.sharedBotFlags,
  privateProactiveChat: T.privateProactiveChat,
  withoutProactiveAlerts: (...args) => T.withoutProactiveAlerts(...args),
  ownerApprovalChats: (live) => [...T.ownerApprovalChats(live)],
  memberVoice: T.memberVoice,
  roleOfMember: T.roleOfMember,
  visible: T.visible,
  projectAllowed: T.projectAllowed,
  taskAllowed: T.taskAllowed,
  roleLimits: T.roleLimits,
  pageAllowed: T.pageAllowed,
  memberPage: T.memberPage,
  memberTree: T.memberTree,
  workflowVisible: (role, workflow, readableChats) => T.workflowVisible(role, workflow, readable(readableChats)),
  memberWorkflows: (role, workflows, runs, readableChats) => T.memberWorkflows(role, workflows, runs, readable(readableChats)),
  cleanAvatar: T.cleanAvatar,
  cleanAvatars: T.cleanAvatars,
  avatarOf: T.avatarOf,
  teamPeople: T.teamPeople,
  teamPart: T.teamPart,
  memberProactive: (part, me, botIds) => T.memberProactive(part, me, new Set(botIds)),
  ownerProactive: T.ownerProactive,
  spaceView: (team, records, person, context, role) => T.spaceView(team, records, person, contextOf(context, role)),
  spaceNews: (team, records, person, context, since, role) => T.spaceNews(team, records, person, contextOf(context, role), since),
  filterParts: (parts, principal, team, extra) => T.filterParts(parts, principal, team, extraOf(extra)),
  ownerParts: (parts, team, extra) => T.ownerParts(parts, team, extraOf(extra)),
  authorize: (principal, team, method, args, lookups) => T.authorize(principal, team, method, args, lookups),
};

function extraOf(extra = {}) {
  return {
    ...(extra.spaces && { spaces: extra.spaces }),
    ...(extra.names && { names: new Map(Object.entries(extra.names)) }),
    ...(extra.here && { here: new Map(Object.entries(extra.here)) }),
    ...(extra.link && { linkOf: link(extra.link) }),
    ...(extra.leaving && { leaving: new Set(extra.leaving) }),
    ...(extra.sectionMatches && { sectionMatches: extra.sectionMatches }),
    ...(extra.memberDevices && { memberDevices: extra.memberDevices }),
  };
}

const png = (size, extra = "") => {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(size, 16);
  bytes.writeUInt32BE(size, 20);
  return "data:image/png;base64," + bytes.toString("base64") + extra;
};
const jpeg = (width, height) => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x01, 0x01, 0x11, 0x00, 0x00, 0x00, 0x00]);
  return "data:image/jpeg;base64," + bytes.toString("base64");
};

const allActions = Object.entries(T.SCOPE_ACTIONS);

export function generate() {
  resetRefs();
  for (const [name, value] of Object.entries({ team: W.team, parts: W.parts, chats: W.chats, bots: W.bots, tasks: W.tasks, projects: W.projects, workflows: W.workflows, workflowRuns: W.workflowRuns, spaces: W.spaces, panels: W.panels, board: W.board, live: W.live, lookups: W.lookupsBase })) share(name, value);
  for (const role of W.team.roles) { share("role:" + role.id, role); share("perms:" + role.id, role.perms); }
  for (const item of W.workflows) share("workflow:" + item.id, item);
  for (const item of W.tasks) share("task:" + item.id, item);
  for (const item of W.chats) share("chat:" + item.id, item);
  for (const item of W.spaces) share("space:" + item.id, item);
  const r = recorder(registry);
  const { team, parts, principals } = W;
  const memberNames = Object.keys(principals).filter((name) => name !== "owner" && name !== "device");

  // ── Roles, groups and invites ────────────────────────────────────────────────────────────
  for (const role of team.roles) r.add("expandedRole", [{ id: role.id, name: role.name, perms: role.perms, bots: role.bots }], [role, role]);
  r.add("expandedRole",
    [{ id: "r_x", name: "X", perms: { agents: ["view"] } }, undefined],
    [{ id: "r_x", name: "X", perms: { agents: ["view", "chat"], today: ["view", "use"] } }, undefined],
    [{ id: "r_x", name: "X", perms: { agents: ["chat"], routines: [] } }, { perms: { chats: ["view"], wiki: ["manage"] }, projects: ["p1"], pages: ["a.md"], workflows: "all", isolated: true }],
    [{ id: "r_x", name: "X", isolated: true, perms: { agents: ["view", "chat", "create"], chats: ["view", "delete"], today: ["view"] }, projects: ["q"] }, undefined],
    [{ id: "r_x", name: "X", pages: [], perms: {} }, { pages: ["z"] }],
  );
  r.add("builtinRoles", []);
  r.add("everyoneGroup", []);
  r.add("defaultTeam", []);
  const role = (patch) => ({ id: "r_guest", name: "Reader", perms: { agents: ["view"], today: ["view"] }, bots: [], ...patch });
  r.add("cleanRole",
    [role({})], [role({ id: "r_0ABCDEFGH1" })], [role({ id: "r_nope" })], [role({ id: 5 })], [role({ name: "" })], [role({ name: "x".repeat(41) })], [role({ name: "x".repeat(40) })], [role({ name: "bad\u0001" })],
    [role({ name: "  Padded  " })], [role({ perms: { nothing: [] } })], [role({ perms: { agents: ["fly"] } })], [role({ perms: { agents: "view" } })], [role({ perms: [] })], [role({ perms: undefined })],
    [role({ perms: { agents: ["chat", "chat", "manage"], today: ["delete"] } })], [role({ perms: { agents: ["view"], chats: ["view", "delete"], wiki: [] } })], [role({ perms: { agents: ["view"], projects: ["files"] } })],
    [role({ bots: "all" })], [role({ bots: ["a", "a", "b"] })], [role({ bots: [""] })], [role({ bots: [5] })], [role({ bots: "some" })], [role({ bots: Array.from({ length: 201 }, (_, i) => "b" + i) })], [role({ bots: Array.from({ length: 200 }, (_, i) => "b" + i) })],
    [role({ projects: ["p", "p", "q"] })], [role({ projects: "p" })], [role({ projects: [""] })], [role({ projects: [] })], [role({ pages: "all" })], [role({ pages: ["a.md", "a.md"] })], [role({ pages: [" "] })], [role({ pages: ["a\u0001"] })],
    [role({ pages: "x" })], [role({ workflows: ["w1"] })], [role({ workflows: Array.from({ length: 501 }, (_, i) => "w" + i) })], [role({ isolated: true })], [role({ isolated: "yes" })], [null], [[]], ["role"], [undefined],
  );
  const group = (patch) => ({ id: "g_ok", name: "Group", roleId: "r_guest", ...patch });
  r.add("cleanGroup", [group({})], [group({ id: "g_everyone" })], [group({ id: "g_" })], [group({ id: "x" })], [group({ id: "g_" + "a".repeat(45) })], [group({ id: "g_" + "a".repeat(46) })], [group({ id: "g_a b" })], [group({ id: " g_ok " })],
    [group({ roleId: "r_nope" })], [group({ roleId: "r_ABCDEFGHJK" })], [group({ roleId: "r_0MAKER0001" })], [group({ name: 5 })], [group({ name: "x".repeat(41) })], [null], [[]], [5]);
  for (const code of ["abcd-2345 efgh", "ILO1l0", "", null, undefined, 5, "ab cd", "ab-cd-ef-gh-ij", "ABCDE12345", "abcde-12345", "AAAAAAAAAAAAAAAAAAAA", "ünï"]) r.add("normalizeCode", [code]);
  for (const code of ["abcde12345", "ABCD2345EFGH", "abc", "abcde", "abcdefg", "", null, 123456, "ab cd ef gh ij kl"]) r.add("formatCode", [code]);
  for (const code of ["abcde12345", "ABCDE-12345", "abcde 12345", "x", null, undefined]) r.add("inviteLookup", [code]);
  r.add("inviteLink", ["abcde12345", "KEY+/="], ["abc de", "k"], ["abcde12345", "k", "https://relay.example/x/y?z"], ["abcde12345", "k", "not a url"], ["abcde12345", "k", "http://localhost:8080/path"], ["abcde12345", "k", ""], ["abcde12345", "k", null], ["abcde12345", "k", "ftp://h/"], ["ab", "ü k&=?"]);
  for (const r_ of team.roles) for (const [scope, actions] of allActions) for (const action of actions) r.add("hasAction", [r_.perms, scope, action]);
  r.add("hasAction", [undefined, "chats", "view"], [{ agents: ["chat"] }, "chats", "invite"], [{ agents: ["view"] }, "chats", "export"], [{ agents: ["view"] }, "chats", "view"], [{ agents: ["chat"] }, "chats", "view"],
    [{ today: ["view", "use"] }, "routines", "use"], [{ today: ["view", "use"] }, "workflows", "approve"], [{ today: ["view", "create"] }, "workflows", "create"], [{ today: ["view", "use"] }, "workflows", "use"], [{ chats: [] , agents: ["chat"] }, "chats", "view"],
    [{ agents: "view" }, "agents", "view"], [{}, "nothing", "view"], [{ agents: ["view"] }, "agents", 5], [{ projects: ["view"] }, "projects", "view"], [{ wiki: ["view"] }, "tasks", "view"]);
  r.add("bundleCreateRefusal", [{}, undefined], [{ skills: [] }, { skills: [{}] }], [{ skills: ["create"] }, { skills: [{}] }], [{ routines: ["create"] }, { routines: [{}] }], [{ skills: ["create"], routines: ["create"] }, { skills: [{}], routines: [{}] }], [{ skills: ["create"] }, { skills: [], routines: [1] }], [{ skills: ["create"] }, { routines: [{}] }], [{}, { skills: [] }], [undefined, { skills: [1] }], [{}, null]);

  // ── Chats' people, views and flags ───────────────────────────────────────────────────────
  const everyChat = W.chats;
  for (const chat of everyChat) {
    r.add("chatPeople", [team, chat]);
    for (const person of ["owner", "m_avery", "m_blake", "m_casey", "m_drew", "m_eli", "nobody"]) r.add("inChat", [team, chat, person]);
  }
  r.add("chatPeople", [undefined, undefined], [team, null], [{}, { id: "x" }], [{ chats: { x: "m_a" } }, { id: "x" }], [{ chats: { x: ["a", "b"] } }, { id: "x", createdBy: "" }], [{ chats: { x: ["a"] } }, { id: "x", main: true }]);
  r.add("inChat", [team, null, "owner"], [undefined, { id: "q" }, "owner"], [undefined, { id: "q", createdBy: "m" }, "m"]);
  for (const person of ["owner", "m_avery", "m_casey", "m_blake", "m_none", ""]) {
    r.add("viewOf", [team, person]);
    r.add("chatSectionsOf", [team, person]);
    r.add("messagePinsMapOf", [team, person]);
    r.add("spacesViewOf", [team, person]);
    for (const chat of ["c_own", "c_none"]) r.add("messagePinsOf", [team, person, chat]);
  }
  r.add("viewOf", [undefined, "m"], [{ views: { m: { bots: 1, order: "x", chats: null, showRoutineChats: "yes", chatDisplay: [], carouselOrder: [1], chatChipOrder: {}, taskFilters: [], spaces: 0, chatSections: "", messagePins: 5 } } }, "m"]);
  const sections = clone(W.team.views.m_avery.chatSections);
  const held = { list: [{ id: "sec_1", name: "Work" }], of: { c_own: "sec_1" } };
  r.add("withChatSections", [W.chats.slice(0, 4), held, undefined], [W.chats.slice(0, 4), held, { c_own: ["sec_1"], c_other: [], c_main: 0 }], [undefined, held, undefined], [[{ id: "c", sectionId: "old", matchedSectionIds: [1] }], { list: [], of: {} }, null], [[{ id: "toString" }], held, undefined]);
  r.add("withMessagePins", [W.chats.slice(0, 3), { c_own: [{ index: 1 }], c_other: "x" }], [W.chats.slice(0, 2)], [[{ id: "c", messagePins: [9] }], {}], [[]]);
  r.add("messagePinsOf", [{ views: { m: { messagePins: { c: [{ index: 1.5, preview: "p", pinnedAt: 1 }, { index: 1, preview: 5, pinnedAt: 1 }, { index: 1, preview: "p", pinnedAt: "x" }, null, 5, { index: 0, preview: "", pinnedAt: 0, time: "t", fork: "" }, { index: 9007199254740992, preview: "p", pinnedAt: 1 }, { index: 2, preview: "ok", pinnedAt: 3, time: 4.5, fork: "f" }] } } } }, "m", "c"]);
  const view = { bots: { b1: { pinned: true, hidden: true } }, order: [], chats: { c1: { pinned: true, seen: 5, unread: true } } };
  for (const flags of [{ hidden: true }, { hidden: false }, { pinned: false, hidden: false }, { pinned: true }, { pinned: "yes" }, {}, undefined, null, { hidden: 1 }]) { r.add("withBotFlags", [view, "b1", flags], [view, "b2", flags]); }
  for (const flags of [{ pinned: true }, { archived: true }, { archived: false, pinned: false }, { unread: true }, { unread: false }, { unread: false, pinned: true }, {}, undefined, null]) { r.add("withChatFlags", [view, "c1", flags, 77], [view, "c2", flags, 12.5], [view, "c3", flags, null], [view, "c3", flags, "5"]); }
  for (const flags of [{ hidden: true, pinned: true, sectionId: "s", other: 1, more: [1] }, {}, null, undefined, [], "x", { sectionId: "s" }]) r.add("sharedBotFlags", [flags]);

  // ── Spaces ───────────────────────────────────────────────────────────────────────────────
  for (const space of [...W.spaces, undefined, null, { id: "s_none" }, { createdBy: "m_avery" }, { id: "toString" }]) {
    for (const person of ["owner", "m_avery", "m_blake", "m_casey", "m_drew", "", undefined, 5]) {
      r.add("spaceCan", [team, space, person, {}]);
      if (space && ["owner", "m_avery", "m_blake"].includes(person)) r.add("spaceCan", [team, space, person, { plain: true }]);
    }
    r.add("spaceShare", [team, space?.id]);
  }
  r.add("spaceShare", [undefined, "s"], [{ spaces: { s: { access: "wat", teamCan: "edit", grants: [{ id: "a" }] } } }, "s"], [{ spaces: { s: { access: "members", grants: "x" } } }, "s"], [{ spaces: { s: { access: "team", teamCan: "edit", share: { id: 1 } } } }, "s"], [team, "constructor"]);
  const shares = ["private", "members", "team", "link"].flatMap((access) => ["view", "edit"].map((teamCan) => ({ access, teamCan, grants: access === "members" ? [{ id: "a", can: "view" }, { id: "b", can: "edit" }] : [] })));
  for (const before of shares) for (const after of shares) r.add("widensShare", [before, after]);
  r.add("widensShare", [{ access: "members", teamCan: "view", grants: [{ id: "a", can: "edit" }] }, { access: "members", teamCan: "view", grants: [{ id: "a", can: "view" }, { id: "c", can: "view" }] }]);
  for (const person of ["owner", "m_avery", "m_casey", "m_blake"]) {
    const view = clone(registry.spacesViewOf(team, person));
    for (const answer of [{ id: "s_team", panels: [{ id: "it_team1" }, { id: 5 }], cards: [{ id: "it_team2" }, null] }, { id: "none" }, undefined, { id: "s_team" }]) r.add("seenItemsOf", [view, answer]);
    for (const [space, item] of [["s_team", "it_team1"], ["s_team", "x"], ["none", "it_team1"], ["s_team", undefined]]) r.add("itemSeenAt", [view, space, item]);
  }
  const rolesById = Object.fromEntries(team.roles.map((x) => [x.id, x]));
  const roleOfPerson = { m_avery: "r_collab", m_blake: "r_guest", m_casey: "r_0MAKER0001", m_drew: "r_00TEXT0001", m_eli: "r_admin" };
  const contexts = [
    {}, { names, link: "on" }, { names, link: "off", leaving: ["s_link"] }, { names, here: { s_team: [{ id: "m_blake", panelId: "pn_1" }, { id: "m_avery" }, { id: "owner" }], s_today: [{ id: "m_casey" }] }, link: "on" }, { partOnly: true, names }, { serverId: "srv1", link: "on" },
  ];
  for (const person of ["owner", ...Object.keys(roleOfPerson)]) {
    for (const context of contexts) r.add("spaceView", [team, W.spaces, person, context, rolesById[roleOfPerson[person]]]);
    r.add("spaceNews", [team, W.spaces, person, { names }, 0, rolesById[roleOfPerson[person]]], [team, W.spaces, person, { names }, 450, rolesById[roleOfPerson[person]]], [team, W.spaces, person, {}, "x", rolesById[roleOfPerson[person]]]);
  }
  const pinned = clone(team);
  pinned.views.m_avery.spaces = { pinned: null, order: ["s_members"], pinOrder: ["host:srv1:s_team", "builtin:today"] };
  pinned.views.m_casey = { spaces: { pinned: ["s_link"], notify: { s_link: "weekly" } } };
  r.add("spaceView", [pinned, W.spaces, "m_avery", { serverId: "srv1" }, rolesById.r_collab], [pinned, W.spaces, "m_casey", {}, rolesById.r_0MAKER0001], [pinned, W.spaces, "owner", { partOnly: true }, undefined], [pinned, undefined, "owner", {}], [pinned, [null, { id: 5 }, { id: "x" }], "owner", {}], [pinned, W.spaces, "m_avery", {}, undefined], [pinned, W.spaces, "m_avery", {}, { perms: { today: [] } }]);
  for (const panel of [...W.panels, { id: "x" }]) {
    for (const options of [{}, { member: true }, { member: true, inChats: ["c_own", "c_owner"] }, { member: true, mayChange: true, inChats: ["c_own"] }]) r.add("panelView", [panel, options]);
  }
  for (const frame of ["fr1", "fr2", undefined, null]) r.add("panelOfFrame", [W.panels, frame], [[{ blocks: "x" }, null], frame]);
  r.add("panelOfFrame", [undefined, "fr1"]);

  // ── Proactive alerts, voice, approvals ──────────────────────────────────────────────────
  for (const chat of [...W.chats, undefined, null, { messages: [{ alert: 1 }] }, { messages: [5, { proactiveRunId: "r" }] }, { schedules: [{}], messages: [] }]) {
    r.add("privateProactiveChat", [chat]);
    r.add("withoutProactiveAlerts", [chat], [chat, true], [chat, false]);
  }
  r.add("ownerApprovalChats", [W.live], [undefined], [{ requests: [] }], [{ requests: [{ kind: "permission" }, { kind: "secure", chatId: 1 }] }]);
  for (const voice of [parts.voice, undefined, {}, { providers: {} }, { stt: 1, providers: { azure: { kind: "other" }, local: { models: "x" } } }, { providers: { custom: { baseUrl: "" }, azure: { endpoint: "e", region: "" } } }, null]) r.add("memberVoice", [voice]);
  const people = (names) => names.map((id) => ({ id }));
  void people;
  for (const [me, ids] of [["m_avery", ["b_pip", "b_ink", "b_secret"]], ["m_blake", ["b_pip"]], ["m_casey", []], ["m_eli", ["b_pip", "b_ink", "b_secret", "bad"]]]) r.add("memberProactive", [parts.proactive, me, ids]);
  r.add("memberProactive", [undefined, "m", []], [{ enabled: true, bots: { a: { people: [1], activity: { m: { z: 1 } } } }, chatMode: "x", newChatPeople: "xm" }, "m", ["a"]], [{ bots: { a: { people: { m: 0 }, activity: { m: "str" } } } }, "m", ["a"]], [{ enabled: 1, bots: { a: [1, 2] } }, "m", ["a"]]);
  for (const part of [parts.proactive, undefined, null, 5, "x", {}, { bots: { a: null, b: { activity: { m: 1 }, keep: 1 } }, newChatPeople: ["m"], enabled: true }]) r.add("ownerProactive", [part]);

  // ── Roles, tasks, wiki and workflows ─────────────────────────────────────────────────────
  for (const person of ["m_avery", "m_blake", "m_casey", "m_drew", "m_eli", "m_ghost", "owner"]) r.add("roleOfMember", [team, person]);
  for (const x of [...team.roles, undefined, {}, { bots: "all" }, { bots: "none" }]) {
    for (const bot of ["b_pip", "b_ink", "b_secret", undefined, ""]) r.add("visible", [x, bot]);
    for (const project of ["p_alpha", "p_beta", undefined, "nope"]) r.add("projectAllowed", [x, project]);
    for (const task of [...W.tasks, undefined, { projectId: "p_alpha" }]) r.add("taskAllowed", [x, task]);
    r.add("roleLimits", [x]);
    for (const path of ["notes.md", "index.md", "log.md", "guides/start.md", "other.md", undefined, ""]) r.add("pageAllowed", [x, path]);
  }
  const page = { path: "notes.md", title: "Notes", record: { x: 1 }, links: ["guides/start.md", "other.md"], backlinks: ["index.md", "notes.md"], missing: ["gone.md"] };
  for (const x of [rolesById.r_admin, rolesById.r_0MAKER0001, rolesById.r_guest]) {
    for (const value of [page, { ...page, path: "other.md" }, { path: "guides/start.md" }, undefined, null, {}]) r.add("memberPage", [x, value]);
    const tree = { pages: [page, { path: "other.md" }, { path: "guides/start.md", links: ["x"] }], folders: ["guides", "other"], guide: "notes.md", revision: "r1" };
    r.add("memberTree", [x, tree], [x, { ...tree, guide: "other.md" }], [x, { ...tree, guide: undefined }], [x, { ...tree, revision: undefined }]);
  }
  for (const x of team.roles) for (const wf of [...W.workflows, undefined, null, { id: "wf_1" }, { id: "wf_n", nodes: [{}, { config: {} }] }]) {
    r.add("workflowVisible", [x, wf, []], [x, wf, ["c_own", "c_owner"]]);
  }
  for (const x of [...team.roles, undefined]) r.add("memberWorkflows", [x, W.workflows, W.workflowRuns, ["c_own"]], [x, undefined, undefined, []]);

  // ── Pictures, people and the parts ───────────────────────────────────────────────────────
  const longBody = "A".repeat(96 * 1024 + 1);
  for (const value of [undefined, null, "", 5, {}, "text", "data:image/gif;base64,AAAA", png(256), png(32), png(512), png(31), png(513), png(256, "=="), "data:image/png;base64,iVBORw0KGgo=", "data:image/jpeg;base64," + longBody, jpeg(256, 256), jpeg(256, 100), jpeg(32, 32), jpeg(600, 600), "data:image/jpeg;base64,/9j/", "data:image/jpeg;base64,/9j/4AAQ", "data:image/png;base64,", "data:image/png;base64,AA A"]) r.add("cleanAvatar", [value]);
  r.add("cleanAvatars", [{ owner: png(256), m_a: "junk", "": png(256), m_b: png(300), m_c: null, m_d: jpeg(64, 64) }], [undefined], [[png(256)]], ["x"], [null]);
  const withAvatars = { ...clone(team), avatars: { owner: png(256), m_avery: jpeg(64, 64), m_blake: "junk", m_casey: "" } };
  share("teamWithAvatars", withAvatars);
  for (const id of ["owner", "m_avery", "m_blake", "m_casey", "m_eli", undefined]) r.add("avatarOf", [withAvatars, id]);
  r.add("avatarOf", [undefined, "owner"], [{ avatars: [] }, "0"], [withAvatars, "constructor"]);
  for (const t of [team, withAvatars, undefined, { members: [{ id: "m", name: "M" }, { id: "n" }] }]) for (const owner of [undefined, "", "Sam", 5]) r.add("teamPeople", [t, owner]);
  for (const t of [team, withAvatars, undefined, {}]) {
    r.add("teamPart", [t, true, { kind: "owner" }, "Sam"], [t, true, undefined, undefined]);
    for (const key of ["avery", "blake", "casey", "drew", "eli", "ghost"]) r.add("teamPart", [t, false, principals[key], "Sam", undefined], [t, false, principals[key], undefined, W.memberDevices.m_avery]);
  }
  r.add("teamPart", [team, false, { kind: "member", memberId: "m_avery" }, "Sam", "no"], [team, false, { kind: "member", memberId: "m_avery", groupId: "g_makers", name: "A" }, "Sam"], [{ ...team, roles: [{ ...team.roles[3], projects: [] }], groups: [{ id: "g_makers", roleId: "r_0MAKER0001" }], members: [] }, false, principals.casey, "Sam"], [{ ...team, requests: [{ id: "q", status: "pending", person: "" }, { id: "r" }] }, true, undefined, "S"]);

  // ── filterParts and ownerParts ───────────────────────────────────────────────────────────
  const extras = [
    {}, { spaces: W.spaces, names, link: "on" }, { spaces: W.spaces, names, here: { s_team: [{ id: "owner" }] }, link: "off", leaving: ["s_link"], sectionMatches: { c_own: ["sec_1"] }, memberDevices: W.memberDevices.m_avery },
    { spaces: [], memberDevices: [{ id: "dev-c1" }] }, { sectionMatches: { c_own: [] } },
  ];
  for (const key of memberNames) for (const extra of extras) r.add("filterParts", [parts, principals[key], team, extra]);
  r.add("filterParts", [parts, principals.owner, team, {}], [parts, principals.device, team, {}], [parts, { kind: "member", memberId: "m_avery" }, team, {}]);
  const small = { chats: [], bots: [], meta: {}, live: null, proactive: {}, "chat:c_none": { messages: [] }, "run:x": 5, "context:y": 1, "chat:": 5, "chat:a\nb": 1, settings: { showRoutineChats: true }, revs: { artifacts: "3", feedBrief: Infinity, wiki: null } };
  for (const key of memberNames) r.add("filterParts", [small, principals[key], team, {}], [{}, principals[key], team, {}]);
  const odd = { ...parts, tasks: [{ id: "t", parentId: "e", createdBy: "m_avery", projectId: "p_alpha" }, { id: "e", kind: "epic" }, { id: "t_x", createdBy: "m_avery", status: "later", projectId: "p_alpha" }], chats: [{ id: "c1", createdBy: "m_avery", botId: "b_pip", time: "10", count: "2", unread: 1 }, { id: "c2", createdBy: "m_avery", botId: "b_pip", time: 5, count: 0 }], settings: { appearance: {}, secret: 1 }, skills: null, mcp: [null, 5, { person: "m_avery", secret: true, value: "v" }] };
  for (const key of ["avery", "casey", "eli"]) r.add("filterParts", [odd, principals[key], team, { spaces: W.spaces }]);
  for (const extra of extras.slice(0, 3)) r.add("ownerParts", [parts, team, extra]);
  r.add("ownerParts", [small, team, {}], [{ chats: [W.chats[1], W.chats[12]], live: { requests: [{ chatId: "c_waiting", kind: "secure" }] }, "chat:c_waiting": { messages: [{ role: "assistant", text: "x" }, { role: "user", text: "y", alert: true }] }, proactive: { bots: { a: { activity: { x: 1 }, keep: 1 } }, newChatPeople: ["x"] } }, team, {}]);
  return r.cases;
}

const docs = {};
const lookupDoc = (mode) => (docs[mode] ??= makeLookupDoc(mode));
const makeLookupDoc = (mode) => {
  const base = clone(W.lookupsBase);
  if (mode === "base") return base;
  if (mode === "old") { const { space, routineOwners, workflow, ...rest } = base; void space; void routineOwners; void workflow; return rest; }
  if (mode === "gadget") return { ...base, gadget: true };
  return { browser: true };
};

/** `authorize` for every call of the link, for each person, with the most telling arguments of each. */
export function generateAuthorize() {
  const methods = new Set([...REMOTE_METHODS]);
  for (const file of ["team.mjs", "server.mjs"]) {
    const text = readFileSync(new URL("../../../../../mobile/link-host/" + file, import.meta.url), "utf8");
    for (const [, name] of text.matchAll(/"(link\.[A-Za-z0-9_.]+)"/g)) methods.add(name);
  }
  for (const extra of ["constructor", "__proto__", "toString", "hasOwnProperty", "setMyAvatar", "", "link.peer.", "nothing.here"]) methods.add(extra);
  const list = [...methods].sort();
  const argSets = [
    [],
    ["c_own"],
    ["b_pip", {}],
    ["b_secret"],
    ["p_alpha", "t_1"],
    ["s_team", { x: 1 }],
    [{ botId: "b_pip", projectId: "p_alpha", nodes: [] }],
    ["c_own", "hello there", { delivery: "queue" }],
    ["t_1", "done"],
    ["wf_1", {}],
  ];
  const names = Object.keys(W.principals);
  const sentences = [];
  const code = (sentence) => {
    let at = sentences.indexOf(sentence);
    if (at < 0) at = sentences.push(sentence) - 1;
    return "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_"[at];
  };
  const modes = { base: argSets, old: argSets.slice(0, 3), gadget: argSets.slice(0, 3), browser: argSets.slice(0, 1) };
  const rows = {};
  for (const [mode, sets] of Object.entries(modes)) {
    const lookups = lookupDoc(mode);
    rows[mode] = list.map((method) => sets.map((args) => names.map((name) => code(T.authorize(W.principals[name], W.team, method, clone(args), lookups))).join("")).join(" "));
  }
  if (sentences.length > 64) throw new Error("More sentences than codes: " + sentences.length);
  return { methods: list, argSets, principals: names, modes: Object.fromEntries(Object.entries(modes).map(([mode, sets]) => [mode, sets.length])), sentences, rows };
}

/** Cases that name the whole call, for the calls whose answer turns on what they name. */
export function generateCurated() {
  const names = Object.keys(W.principals);
  const sentences = [];
  const code = (sentence) => {
    let at = sentences.indexOf(sentence);
    if (at < 0) at = sentences.push(sentence) - 1;
    return "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_"[at];
  };
  const argsTable = [];
  const argsIndex = new Map();
  const seen = new Map();
  const cases = [];
  let crashes = 0;
  const tell = (name, method, args, mode = "base") => {
    const text = JSON.stringify(args);
    if (!argsIndex.has(text)) argsIndex.set(text, argsTable.push(clone(args)) - 1);
    const key = method + "\u0000" + argsIndex.get(text) + "\u0000" + mode;
    if (!seen.has(key)) {
      let outcomes;
      try {
        outcomes = names.map((who) => code(T.authorize(W.principals[who], W.team, method, clone(args), lookupDoc(mode)))).join("");
      } catch {
        crashes++; // The JavaScript itself throws a TypeError on this input: there is no answer to match.
        outcomes = null;
      }
      seen.set(key, true);
      if (outcomes !== null) cases.push([method, argsIndex.get(text), mode, outcomes]);
    }
  };
  const everyone = Object.keys(W.principals);
  const for_ = (fn) => everyone.forEach((name) => fn(name));
  const chatIds = W.chats.map((chat) => chat.id).concat(["none"]);
  for (const id of chatIds) for_((name) => {
    for (const method of ["send", "stop", "renameChat", "deleteChat", "link.messages", "link.step", "link.push.activity", "link.team.inviteToChat", "link.team.removeFromChat", "setChatFlags", "exportChatText", "changeSchedule", "compact", "link.voice.live", "retry", "catalog", "mentionables", "artifacts.resolve", "respond"]) {
      tell(name, method, [id, "x", { y: 1 }]);
    }
    tell(name, "link.chat.typing", [id, true]); tell(name, "link.chat.typing", [id, false]);
    tell(name, "link.push.activity", [id, "token"]); tell(name, "link.push.activity", [id, null]);
    tell(name, "link.team.removeFromChat", [id, "m_avery"]); tell(name, "link.team.removeFromChat", [id, name === "casey" ? "m_casey" : "m_x"]);
    tell(name, "link.messages", [id], "gadget"); tell(name, "link.step", [id], "gadget"); tell(name, "send", [id, "hi"], "gadget");
  });
  for_((name) => {
    for (const text of ["/every day check", "/after 5m ping", "/every list", "/every", "/every stop x", "/every cancel x", "/compact", "/compact now", "/help", "  /every  List", "/EVERY remove 1", "plain"]) { tell(name, "send", ["c_own", text, {}]); tell(name, "send", ["c_invited", text, {}]); tell(name, "send", ["c_text", text, { attachments: [1] }]); }
    for (const delivery of ["interrupt", "queue", undefined]) tell(name, "send", ["c_own", "hi", { delivery, attachments: [1], mentions: [] }]);
    tell(name, "send", ["c_own", "hi", { agent: { botId: "b_pip" } }]); tell(name, "send", ["c_own", "hi", { agent: { botId: "b_secret" } }]);
    for (const request of ["rq_1", "rq_2", "rq_3", "rq_4", "rq_5", "rq_6", "rq_7", "none"]) { tell(name, "respond", [request, { action: "today" }]); tell(name, "respond", [request, { action: "yes" }]); tell(name, "respond", [request, { action: "remember" }], "gadget"); tell(name, "respond", [request, { action: "today" }], "gadget"); }
    for (const bot of ["b_pip", "b_ink", "b_secret", "none", undefined]) {
      for (const method of ["updateBot", "setBotFlags", "deleteBot", "mainChat", "createChat", "createRoutine", "link.voice.live", "link.voice.speak", "botMemory", "proactiveAct", "exportTemplateText"]) tell(name, method, [bot, {}]);
      tell(name, "createRoutine", [{ botId: bot, schedule: {} }]); tell(name, "exportTemplateText", [{ botId: bot }]); tell(name, "spaces.newPanel", [{ botId: bot }]); tell(name, "spaces.ask", [{ botId: bot }, "x"]); tell(name, "duplicateRoutine", ["c_own", bot]);
      tell(name, "setModel", ["bot", bot, "gpt"]); tell(name, "setModel", ["chat", "c_own", "gpt"]); tell(name, "mentionables", ["c_own", bot]); tell(name, "plugins.setBots", ["pl", [bot]]); tell(name, "plugins.install", ["pl", { bots: [bot, "b_ink"] }]);
    }
    // Several bots at once: every one of them has to be there and be the member's to use.
    for (const bots of [["b_pip"], ["b_pip", "b_ink"], ["b_pip", "b_secret"], ["b_pip", "none"], ["b_pip", "b_pip"], [], [null], "b_pip", { botId: "b_pip" }, null]) {
      for (const method of ["createGroupChat", "createTopicChannel", "createChat", "mainChat", "catalog"]) tell(name, method, [bots, "T", ""]);
      for (const chat of chatIds) tell(name, "updateTopicChannel", [chat, bots, "T", ""]);
    }
    for (const sel of ["all", ["b_pip"], ["b_secret"], [], "none", undefined]) for (const method of ["saveSkill", "skills.upload", "saveMcpServer"]) tell(name, method, [{ bots: sel, name: "s" }]);
    tell(name, "plugins.setBots", ["pl", "all"]);
    tell(name, "saveSkill", [{ name: "deploy" }]); tell(name, "saveSkill", [{ name: "x", original: "deploy" }]); tell(name, "saveSkill", [{ name: "x", original: "x" }]); tell(name, "removeSkill", ["deploy"]); tell(name, "removeSkill", ["other"]); tell(name, "setSkillEnabled", ["deploy", false]);
    tell(name, "skills.upload", [{ replace: ["deploy"] }]); tell(name, "skills.upload", [{ replace: ["x"] }]); tell(name, "skills.upload", [{ replace: [] }]);
    tell(name, "saveMcpServer", [{ backgroundSync: true }]); tell(name, "saveMcpServer", [{ recordTypes: [] }]); tell(name, "saveMcpServer", [{ name: "x" }]);
    for (const server of ["mc1", "mc2", "mc3", "none"]) for (const method of ["setMcpServerEnabled", "removeMcpServer", "testMcpServer", "link.startMcpSignIn", "link.finishMcpSignIn", "signOutMcpServer"]) tell(name, method, [server]);
    tell(name, "addBot", [{ name: "x" }]); tell(name, "addBot", [{ bundle: { skills: [1] } }]); tell(name, "addBot", [{ bundle: { routines: [1] } }]); tell(name, "addBot", [{ bundle: {} }]);
    for (const bot of ["b_pip", "b_ink", "none"]) tell(name, "duplicateBot", [bot]);
    tell(name, "setBotFlags", ["b_pip", { hidden: true }]); tell(name, "setBotFlags", ["b_pip", { pinned: true, sectionId: "s" }]); tell(name, "setBotFlags", ["b_pip", { name: "x" }]); tell(name, "setBotFlags", ["b_pip", null]);
    for (const patch of [{ unread: false }, { unread: true }, { unread: false, pinned: true }, {}, null, "x", { archived: true }]) tell(name, "setChatFlags", ["c_own", patch]);
    for (const patch of [{ appearance: {} }, { showRoutineChats: true }, { showRoutineChats: "x" }, { chatDisplay: { steps: "open" } }, { chatDisplay: { steps: "nope" } }, { chatDisplay: 5 }, { carouselOrder: ["a"] }, { carouselOrder: "a" }, { chatChipOrder: ["all"] }, { chatChipOrder: 5 }, { taskFilters: [] }, { taskFilters: 5 }, { taskFilters: [{ id: "f", name: "F" }] }, { secret: 1 }, { appearance: {}, showRoutineChats: true }, {}, null, [], "x", { fastMode: true }]) tell(name, "setPreferences", [patch]);
    for (const m of [["decision", "x"], ["upkeep", "y"], ["avatar", "z"], ["chat", "c_own", "x"], ["bot", "b_pip", "x"], [undefined, "x"], ["main", null, "router"], ["main", null, "botkins-router/router"], ["main", null, { provider: "botkins-router", model: "router" }], ["main", null, { model: "router" }], ["main", null, { provider: "other", model: "router" }], ["main", null, { provider: "openai", model: "gpt" }], ["chat", "c_own", { model: "router" }], ["bot", "b_pip", "router"]]) { tell(name, "setModel", m); tell(name, "setModel", m, "gadget"); }
    tell(name, "models", [{ refresh: true }]); tell(name, "models", [{ computerUse: true }]); tell(name, "models", [{}]); tell(name, "models", []); tell(name, "models", ["x"]);
    for (const call of [["setComputerUse", []], ["computerUseSettings", []], ["setSettings", [{ computerUse: { model: "x" } }]]]) { tell(name, call[0], call[1]); tell(name, call[0], call[1], "gadget"); }
    tell(name, "inboxTodos", [{ assignTo: "m_avery" }]); tell(name, "inboxTodos", [{}]); tell(name, "inboxTodos", []);
    // Work
    for (const project of ["p_alpha", "p_beta", "none", undefined]) for (const method of ["projectArtifacts", "addTodo", "deleteTodo", "moveTodo", "projects.get", "updateProject"]) tell(name, method, [project, { text: "x" }]);
    for (const file of ["a1.png", "a2.png", "zzz", undefined]) { tell(name, "artifacts.read", [file]); tell(name, "artifacts.thumbnail", [file]); }
    for (const patch of [{ text: "x" }, { done: true }, { text: "x", done: false }, { title: "x" }, {}, undefined, null, "x", []]) tell(name, "updateTodo", ["p_alpha", "td1", patch]);
    for (const data of [{ title: "x", projectId: "p_alpha" }, { title: "x", projectId: "p_alpha", status: "later" }, { title: "x", projectId: "p_alpha", status: "todo" }, { title: "x", projectId: "p_alpha", botId: "b_pip" }, { title: "x", projectId: "p_alpha", botId: "b_secret" }, { title: "x", projectId: "p_alpha", botId: "none" }, { title: "x", projectId: "p_alpha", botId: null }, { title: "x", projectId: "p_beta" }, { title: "x", projectId: "p_alpha", extra: 1 }, { title: "x" }, undefined, null, { projectId: "p_alpha", body: "b", priority: "high" }]) tell(name, "saveTask", [data]);
    for (const task of ["t_1", "t_2", "t_3", "t_4", "e_1", "t_5", "t_6", "none"]) for (const to of ["done", "later", "todo"]) tell(name, "moveTask", [task, to]);
    for (const task of ["t_1", "t_2", "t_3", "t_4", "e_1", "t_5", "t_6", "none"]) for (const method of ["reviewTask", "taskNotes", "moveTaskStage", "taskStageGate", "interjectTask", "tasks.get"]) tell(name, method, [task, {}]);
    for (const page of ["notes.md", "guides/start.md", "other.md", "index.md", "log.md", undefined]) { tell(name, "wikiPage", [page]); tell(name, "saveWikiPage", [page, "rev", "text"]); tell(name, "saveWikiPage", [page, "rev", ""]); tell(name, "saveWikiPage", [page, "rev"]); }
    // Routines, workflows
    for (const chat of ["c_own", "c_routine", "c_geo", "c_pro", "c_other", "c_hidden", "none", undefined]) for (const method of ["updateRoutine", "setRoutineEnabled", "deleteRoutine", "runRoutine", "routineRuns", "routineRunDetail"]) { tell(name, method, [chat, {}]); tell(name, method, [chat, {}], "old"); }
    tell(name, "createRoutine", [{ botId: "b_pip", script: "x" }]); tell(name, "createRoutine", [{ botId: "b_pip", scriptInput: {} }]); tell(name, "createRoutine", [{ botId: "b_pip", cadence: { kind: "geofence" } }]); tell(name, "createRoutine", [{ botId: "b_pip", notifyChannels: [] }]); tell(name, "createRoutine", [{ botId: "b_pip", notifyChannels: null }]); tell(name, "createRoutine", [{ botId: "b_pip", cadence: { kind: "daily" } }]);
    tell(name, "updateRoutine", ["c_own", { script: "x" }]); tell(name, "updateRoutine", ["c_own", { scriptInput: null }]); tell(name, "updateRoutine", ["c_own", { cadence: { kind: "geofence" } }]); tell(name, "updateRoutine", ["c_own", { notifyChannels: [] }]); tell(name, "updateRoutine", ["c_own", { name: "n" }]);
    tell(name, "routine", ["c_own", { action: "remove" }]); tell(name, "routine", ["c_own", { action: "add" }]); tell(name, "changeSchedule", ["c_own", "s1", "delete"]); tell(name, "changeSchedule", ["c_own", "s1", "edit"]); tell(name, "changePanel", ["pn_1", "delete"]); tell(name, "changePanel", ["pn_1", "edit"]);
    tell(name, "boardAct", ["bd_1", "delete"]); tell(name, "boardAct", ["bd_1", "yes"]); tell(name, "boardAct", ["bd_1", "goal"]); tell(name, "boardAct", ["bd_1", "no"]);
    for (const act of ["take", "alternative", "dismiss", undefined]) tell(name, "proactiveAct", ["b_pip", "alert1", act]);
    const channels = [{ connectionId: "slack1", conversationId: "C1" }];
    const nodes = (config, kind = "output", id = "n3") => [{ id, kind, config }];
    for (const wf of ["wf_1", "wf_2", "wf_geo", "wf_cred", "wf_chat", "wf_gate", "none", undefined]) {
      for (const method of ["workflowRun", "workflowPause", "workflowResume", "workflowDelete", "workflowGithubReplayLast", "workflowGet", "workflowRuns"]) { tell(name, method, [wf]); tell(name, method, [wf], "old"); }
      for (const patch of [{ name: "x" }, { nodes: nodes({ channels }) }, { nodes: nodes({ channels: [{ connectionId: "other", conversationId: "C2" }] }) }, { nodes: nodes({ channels: [] }) }, { nodes: nodes({ channels }, "agent") }, { nodes: nodes({ gate: { enabled: true, question: "ok?" } }, "agent", "n1") }, { nodes: nodes({ gate: { enabled: true, question: " ok? " } }, "agent", "n1") }, { nodes: nodes({ gate: { enabled: false } }, "agent", "n1") }, { nodes: nodes({ gate: true }, "agent", "n1") }, { nodes: nodes({ gate: { question: "new" }, prompt: "p" }, "agent", "n2") }, { nodes: nodes({ credentials: [{ id: "c" }] }, "agent", "n1") }, { nodes: nodes({ credentials: [] }, "agent", "n1") }, { nodes: nodes({ allowExternalCredentials: true }, "agent", "n1") }, { nodes: [{ id: "n1", kind: "trigger", triggerKind: "geofence" }] }, { nodes: [{ id: "n1", kind: "agent", config: { botId: "b_secret" } }] }, { nodes: [{ id: "n1", kind: "model", config: { chatId: "c_owner" } }] }, { nodes: [] }, { nodes: "x" }, undefined, null]) tell(name, "workflowUpdate", [wf, patch]);
    }
    for (const draft of [{ name: "x", nodes: nodes({ channels }) }, { name: "x", nodes: [{ id: "n1", kind: "agent", config: { botId: "b_pip" } }] }, { name: "x", nodes: [{ id: "n1", kind: "agent", config: { botId: "b_secret" } }] }, { name: "x", nodes: [{ id: "n1", kind: "trigger", triggerKind: "geofence" }] }, { nodes: nodes({ credentials: [{ id: "c" }] }, "agent", "n1") }, { nodes: nodes({ gate: { enabled: true } }, "agent", "n1") }, { nodes: [] }, undefined, null]) { tell(name, "workflowCreate", [draft]); tell(name, "workflowCreate", [draft], "old"); }
    for (const run of ["wr_1", "wr_2", "wr_3", "wr_4", "wr_5", "none"]) for (const method of ["workflowRetryRun", "workflowCancelRun", "workflowRespondApproval"]) { tell(name, method, [run, {}, { allowUncertainRetry: true }]); tell(name, method, [run, {}, {}]); tell(name, method, [run], "old"); }
    for (const method of ["workflowsList", "workflowGithubStatus", "workflowGithubCatalog"]) tell(name, method, []);
    // Spaces
    for (const space of ["s_today", "s_team", "s_members", "s_link", "s_view", "s_private", "s_stand", "none", undefined, 5]) for (const method of ["spaces.read", "spaces.rename", "spaces.remove", "spaces.share", "spaces.newPanel", "link.spaces.seen", "link.spaces.notify", "link.spaces.here", "link.spaces.share", "link.spaces.newLink", "link.spaces.arrange", "spaces.write", "spaces.addItem", "spaces.openPanel"]) { tell(name, method, [space, {}]); tell(name, method, [space, {}], "old"); }
    for (const panel of ["pn_1", "pn_2", "pn_3", "pn_4", "pn_5", "none"]) for (const method of ["changePanel", "spaces.panel", "spaces.removePanel", "spaces.refreshPanel", "panels.get", "spaces.updatePanel"]) { tell(name, method, [panel, "edit"]); tell(name, method, [panel, "x", {}]); }
    for (const card of ["bd_1", "bd_2", "bd_3", "bd_4", "bd_5", "none"]) for (const method of ["boardAct", "spaces.card", "spaces.removeCard"]) tell(name, method, [card, "x"]);
    // Gadget and the owner's device
    for (const method of ["link.credentials.items", "link.screen.frame", "resetVault", "hostResources", "link.host.setRelay", "link.devices.list", "market.recipePreview", "market.recipeUninstall", "setMyAvatar", "link.sync"]) { tell(name, method, ["local/x"], "gadget"); tell(name, method, ["remote/x"], "gadget"); tell(name, method, [{ $credential: "id" }], "gadget"); tell(name, method, [[{ nested: { $credential: "c" } }]], "gadget"); tell(name, method, ["x"], "browser"); }
    tell(name, "saveMcpServer", [{ headers: { a: { $credential: "k" } } }], "gadget"); tell(name, "saveMcpServer", [{ headers: [{ $credential: "k" }] }], "gadget"); tell(name, "saveMcpServer", [{ headers: { a: "b" } }], "gadget");
    for (const model of ["decision", "upkeep", "avatar", "chat"]) tell(name, "setModel", [model, "x", "y"], "browser");
  });
  if (crashes) console.warn(crashes + " curated authorize inputs make the JavaScript throw and were left out");
  return { principals: names, args: argsTable, sentences, cases };
}
