// Golden cases for access.mjs, scoped-chats.mjs and team-revocation.mjs (desktop/desktop).
import * as A from "../../../../../desktop/desktop/access.mjs";
import * as C from "../../../../../desktop/desktop/scoped-chats.mjs";
import { reconcileTeamWork } from "../../../../../desktop/desktop/team-revocation.mjs";
import { normalCut, cutRevision, teamCut, HeldCut, teamFromCut } from "../../../../../desktop/desktop/headless/team-cut.mjs";
import { recorder, clone, share, resetRefs, bulk, expand } from "./lib.mjs";
import * as W from "../world.mjs";

const accessWs = (state, project) => ({ state, bot: (id) => { const bot = state.bots.find((b) => b.id === id); if (!bot) throw new Error("Unknown bot"); return bot; }, save() {}, inbox: { recheckAccess() {} }, projects: { projectOf: () => project } });

/** Scoped chats run on a small workspace: the chats, and a way to make one. */
function scoped(chats, call) {
  const list = clone(chats);
  let saved = 0;
  let made = 0;
  const ws = { state: { chats: list }, save: () => { saved++; }, createChat: (botId, title) => { const id = "new" + ++made; list.push({ id, botId, title }); return id; }, chat: (id) => list.find((c) => c.id === id) };
  const found = call(ws);
  return { index: found ? list.indexOf(found) : null, chats: list.map((c) => [c.id, c.scope ?? null, c.title ?? null]), changed: saved > 0 };
}
const legacyOf = (map) => (map ? (scope) => map[scope.kind]?.[scope.id] : undefined);

/** Reconciles a workspace described in JSON, and answers what happened to it. */
function revoke(world, before, team) {
  const w = clone(world);
  const calls = { cancelled: [], stops: [], saved: 0, rechecked: 0 };
  const queues = new Map(Object.entries(w.queues ?? {}));
  const active = new Map(Object.entries(w.active ?? {}));
  const ws = {
    state: { chats: w.chats },
    workflows: w.workflows ? { runs: w.runs ?? [], all: w.workflows, cancelRun: (id) => calls.cancelled.push(id) } : undefined,
    queues, active,
    stop: async (id, options) => { calls.stops.push([id, options?.discardPrivateOutput === true]); },
    forceEndRun() {},
    save: () => { calls.saved++; },
    inbox: { recheckAccess: () => { calls.rechecked++; } },
  };
  const counts = reconcileTeamWork(ws, clone(before), clone(team));
  return { counts, schedules: Object.fromEntries(w.chats.filter((c) => c.schedules).map((c) => [c.id, c.schedules.map((e) => [e.id ?? null, e.enabled ?? null, e.nextAt ?? null])])), queues: Object.fromEntries([...queues].map(([id, items]) => [id, items.length])), cancelled: calls.cancelled, stops: calls.stops, discards: [...active].filter(([, task]) => task.discardPrivateOutput === true).map(([id]) => id), saved: calls.saved, rechecked: calls.rechecked };
}

/** A held cut driven through steps on a clock that the steps move: what each step answered. */
function held(steps, options = {}) {
  let clock = options.start ?? 0;
  const told = [];
  const cut = new HeldCut({ now: () => clock, ...(options.freshFor !== undefined && { freshFor: options.freshFor }) });
  cut.onAccessChange = (before, now) => told.push([before === undefined ? null : cutRevision(before), cutRevision(now)]);
  const chats = options.chats ?? {};
  const view = teamFromCut(cut, (id) => chats[id]);
  const out = [];
  for (const [step, ...args] of steps) {
    try {
      if (step === "take") out.push({ v: cut.take(...args) });
      else if (step === "heard") out.push({ v: cut.heard(...args) });
      else if (step === "current") out.push({ v: cut.current() });
      else if (step === "tick") { clock += args[0]; out.push({}); }
      else if (step === "team") out.push({ v: view.team() ?? null });
      else if (step === "people") out.push({ v: view.people(args[0]) ?? null });
      else if (step === "notifiesOwner") out.push({ v: view.notifiesOwner(args[0]) ?? null });
      else if (step === "spaceCan") out.push({ v: view.spaceCan(args[0], args[1]) ?? null });
      else throw new Error("no step " + step);
    } catch (error) { out.push({ e: error.message }); }
  }
  return { steps: out, told };
}

export const registry = {
  normalCut,
  cutRevision,
  teamCut: (team, people) => teamCut(team, people),
  heldCut: held,
  defaultBotAccess: A.defaultBotAccess,
  botAccess: A.botAccess,
  globalAccess: A.globalAccess,
  canUseProject: (state, bot, project) => A.canUseProject(state, bot, project),
  projectRefusal: (state, bot, project) => A.projectRefusal(state, bot, project),
  assertProject: (state, bot, project) => { A.assertProject(state, bot, project); },
  accessField: (state, value) => A.accessField(state, value),
  normalizeBots: (state) => { new A.Access({ state }); return state.bots; },
  setBotAccess: (state, botId, value) => { new A.Access(accessWs(state)).setBotAccess(botId, value); return state.bots; },
  assertChat: (state, project, bots) => { new A.Access(accessWs({ bots: [], ...state }, project)).assertChat({}, bots); },
  inScope: (chat, botId, scope) => C.inScope(chat, botId, scope),
  findScopedChat: (chats, botId, scopes, legacy) => scoped(chats, (ws) => C.findScopedChat(ws, botId, scopes, legacyOf(legacy))),
  scopedChat: (chats, botId, scope, title, legacy) => scoped(chats, (ws) => C.scopedChat(ws, botId, scope, title, legacyOf(legacy))),
  reconcileTeamWork: revoke,
};

const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));

export function generate() {
  resetRefs();
  const r = recorder(registry);
  const projects = [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }, { id: "p3" }];
  const states = [{ projects }, { settings: {}, projects }, { settings: { access: {} }, projects }, { settings: { access: { allBots: true } }, projects }, { settings: { access: { allBots: false } }, projects }, { settings: { access: { allBots: null } }, projects }, { settings: { access: { allBots: 0 } }, projects }, { settings: { access: { allBots: false } } }, { settings: { access: { allBots: false } }, projects: [] }, { settings: { access: { allBots: false } }, projects: [...projects, { id: "p1", name: "Dup" }, {}] }];
  const bots = [undefined, null, {}, { name: "Pip" }, { name: null }, { name: 5 }, { name: "Pip", access: { all: true } }, { name: "Pip", access: { all: "yes", projects: ["p1"] } }, { name: "Pip", access: { projects: ["p2", "p9"] } }, { name: "Pip", access: { projects: "p1" } }, { name: "Pip", access: { all: false, projects: ["p1", "p3"] } }, { name: "Pip", access: null }, { name: "Pip", access: 5 }];
  for (const bot of bots) r.add("botAccess", [bot]);
  r.add("defaultBotAccess", []);
  for (const state of [...states, {}, { settings: null }, { settings: { access: null } }]) r.add("globalAccess", [state]);
  const projectArgs = ["p1", "p2", "p3", "p9", "", undefined, null, 0, 5, {}, { id: "p1" }, { id: "p2", name: "Two" }, { id: "p9", name: "Nine" }, { name: "No id" }, { id: "p1", name: null }, { id: "p1", name: 7 }, []];
  const some = (list, step, offset = 0) => list.filter((_, i) => (i + offset) % step === 0);
  for (const state of states) for (const bot of bots) for (const project of ["p1", "p3", "p9", undefined, { id: "p2", name: "Two" }, { id: "p1", name: 7 }]) { r.add("canUseProject", [state, bot, project]); r.add("projectRefusal", [state, bot, project]); r.add("assertProject", [state, bot, project]); }
  for (const project of projectArgs) for (const bot of [bots[3], bots[6], bots[10]]) for (const state of [states[3], states[4]]) { r.add("canUseProject", [state, bot, project]); r.add("projectRefusal", [state, bot, project]); r.add("assertProject", [state, bot, project]); }
  const values = [undefined, null, 5, "x", [], {}, { all: true }, { all: false }, { all: null }, { all: undefined }, { all: "true" }, { all: 1 }, { projects: ["p1"] }, { projects: ["p1", "p1", "p2"] }, { projects: ["p9"] }, { projects: [5] }, { projects: [null] }, { projects: "p1" }, { projects: null }, { projects: {} }, { projects: bulk(1000, "p1") }, { projects: bulk(1001, "p1") }, { all: true, projects: ["p2", "p1"], extra: 1 }, { projects: [] }, { projects: ["p1", "p3"] }];
  for (const state of [states[4], states[7], states[8], states[9], { settings: {} }]) for (const value of values) r.add("accessField", [state, value]);
  const full = { settings: { access: { allBots: false } }, projects, bots: [{ id: "b1", name: "A" }, { id: "b2", name: "B", access: { all: true, projects: ["p1"], extra: 1 } }, { id: "b3", access: { projects: "x" } }] };
  r.add("normalizeBots", [full], [{ ...full, bots: [] }]);
  for (const [botId, value] of [["b1", { all: true }], ["b2", { projects: ["p2"] }], ["b3", undefined], ["b3", {}], ["b9", { all: true }], ["b1", { projects: ["zz"] }], ["b1", { all: "x" }], ["b9", undefined], [undefined, { all: true }]]) r.add("setBotAccess", [full, botId, value]);
  for (const project of [undefined, null, projects[0], { id: "p9", name: "Nine" }]) for (const botSet of [[], [{ name: "A" }], [{ name: "A", access: { all: true } }, { name: "B" }], [{ name: "A", access: { projects: ["p1"] } }, { name: "B", access: { projects: ["p2"] } }]]) for (const state of [states[3], states[4]]) r.add("assertChat", [state, project, botSet]);

  const chats = [
    { id: "c1", botId: "b1", scope: { kind: "task", id: "t1" } }, { id: "c2", botId: "b1", scope: { kind: "epic", id: "e1" }, archived: true }, { id: "c3", botId: "b2", scope: { kind: "task", id: "t1" } }, { id: "c4", botId: "b1" }, { id: "c5", botId: "b1", archived: true }, { id: "c6", botId: "b2" }, { id: "c7", botId: "b1", scope: { kind: "project", id: "p1" } }, { id: "c8", botId: "b1", scope: { kind: "project" } }, { id: "c9", botId: "b1", scope: { kind: "task", id: "t9" }, archived: false }, { id: "c10", botId: "b1", scope: { id: "t1" } },
  ];
  const scopes = [{ kind: "task", id: "t1" }, { kind: "epic", id: "e1" }, { kind: "task", id: "t2" }, { kind: "project", id: "p1" }, { kind: "task", id: "t9" }, { kind: "project" }, { kind: "task", id: 5 }, { kind: "task", id: "" }];
  for (const chat of chats) for (const botId of ["b1", "b2", undefined]) for (const scope of scopes) r.add("inScope", [chat, botId, scope]);
  const legacies = [undefined, { task: { t2: "c4" } }, { task: { t2: "c5" } }, { task: { t2: "c3" } }, { task: { t2: "c6" } }, { epic: { e1: "c4" } }, { task: { t2: "nope" } }, { task: { t2: "c1" } }, { project: { p1: "c4" }, epic: { e1: "c4" } }, { task: { t2: "" } }];
  const scopeLists = [[], [scopes[0]], [scopes[2]], [scopes[2], scopes[0]], [scopes[1], scopes[2], scopes[3]], [scopes[4], scopes[2]], [scopes[3], scopes[0]], [scopes[5]], [scopes[7]]];
  share("scopeChats", chats);
  for (const botId of ["b1", "b2", "b3", undefined]) for (const list of scopeLists) for (const legacy of legacies) r.add("findScopedChat", [chats, botId, list, legacy]);
  for (const botId of ["b1", "b2"]) for (const scope of [...scopes, { kind: "task", id: "new" }, { kind: "epic", id: "e2" }, { kind: "project", id: "p2" }]) for (const title of [undefined, "Fix the thing", "x".repeat(71), "é".repeat(80), 5, { a: 1 }]) r.add("scopedChat", [chats, botId, scope, title, legacies[1]]);
  r.add("scopedChat", [[], "b1", { kind: "task", id: "t1" }, "T"], [[], "b1", { kind: "bogus", id: "t1" }, "T"], [[], "b1", { kind: "task" }, "T"], [[], "b1", { kind: "task", id: 0 }, "T"]);

  // Reconciling work.
  const team = W.team;
  team.roles.forEach((item, i) => share("role" + i, item));
  for (const key of ["views", "spaces", "requests", "invites", "chats", "groups", "members"]) if (team[key] && JSON.stringify(team[key]).length > 100) share("team_" + key, team[key]);
  share("team", team);
  const edit = (fn) => { const copy = clone(team); fn(copy); return copy; };
  const role = (copy, id) => copy.roles.find((item) => item.id === id);
  const without = (list, value) => list.filter((item) => item !== value);
  const teams = {
    same: team,
    removedCasey: edit((t) => { t.members = t.members.filter((m) => m.id !== "m_casey"); }),
    removedAvery: edit((t) => { t.members = t.members.filter((m) => m.id !== "m_avery"); }),
    makerLosesBot: edit((t) => { role(t, "r_0MAKER0001").bots = ["b_pip"]; }),
    makerLosesProject: edit((t) => { role(t, "r_0MAKER0001").projects = []; }),
    makerLosesPage: edit((t) => { role(t, "r_0MAKER0001").pages = ["notes.md"]; }),
    makerLosesWorkflow: edit((t) => { role(t, "r_0MAKER0001").workflows = []; }),
    makerGainsBot: edit((t) => { role(t, "r_0MAKER0001").bots = "all"; }),
    makerLosesRoutines: edit((t) => { const perms = role(t, "r_0MAKER0001").perms; perms.routines = without(perms.routines, "use"); }),
    makerLosesCreate: edit((t) => { const perms = role(t, "r_0MAKER0001").perms; perms.routines = ["view", "use"]; }),
    makerLosesChat: edit((t) => { const perms = role(t, "r_0MAKER0001").perms; perms.agents = ["view"]; }),
    makerLosesWorkflows: edit((t) => { const perms = role(t, "r_0MAKER0001").perms; perms.workflows = ["view"]; }),
    makerGainsPerms: edit((t) => { const perms = role(t, "r_0MAKER0001").perms; perms.agents = [...perms.agents, "create", "delete"]; perms.wiki = ["view", "manage"]; }),
    collabIsolated: edit((t) => { role(t, "r_collab").isolated = true; }),
    textUnisolated: edit((t) => { delete role(t, "r_00TEXT0001").isolated; }),
    averyDemoted: edit((t) => { t.members.find((m) => m.id === "m_avery").groupId = "g_everyone"; }),
    averyPromoted: edit((t) => { t.members.find((m) => m.id === "m_avery").groupId = "g_admin"; }),
    roleGone: edit((t) => { t.roles = t.roles.filter((item) => item.id !== "r_0MAKER0001"); }),
    renamed: edit((t) => { t.name = "Renamed"; t.members[0].name = "Avery B"; }),
    cOwnLoses: edit((t) => { t.chats.c_own = []; }),
    cInvitedGains: edit((t) => { t.chats.c_invited = [...t.chats.c_invited, "m_blake"]; }),
    cInvitedLosesCasey: edit((t) => { t.chats.c_invited = ["m_avery"]; }),
    cGroupReordered: edit((t) => { t.chats.c_group = ["m_casey", "m_blake"]; }),
    cGroupDup: edit((t) => { t.chats.c_group = ["m_casey", "m_blake", "m_casey"]; }),
    cMainGains: edit((t) => { t.chats.c_main = ["m_avery", "m_casey"]; }),
    cWaitingLoses: edit((t) => { delete t.chats.c_waiting; }),
    chatsGone: edit((t) => { delete t.chats; }),
    noMembers: edit((t) => { t.members = []; }),
  };
  const noteChats = clone(W.chats).map((chat) => chat);
  const worldChats = [...noteChats.filter((c) => c.id !== "c_routine" && c.id !== "c_pro"),
    { id: "c_routine", title: "Routine", botId: "b_pip", createdBy: "m_casey", schedules: [{ id: "r1", routine: true, createdBy: "m_casey", enabled: true, nextAt: 5 }, { id: "r1b", enabled: false, nextAt: null, createdBy: "m_casey" }, { id: "r1c", createdBy: "owner", nextAt: 9 }, { id: "r1d", createdBy: "m_avery", nextAt: 10 }, { id: "r1e", nextAt: 11 }] },
    { id: "c_pro", title: "Looks out", botId: "b_pip", createdBy: "m_avery", schedules: [{ id: "r3", routine: true, proactive: true, nextAt: 3 }, { id: "r3b", createdBy: "m_casey", enabled: true, nextAt: 4 }] },
    { id: "c_sched2", title: "Eli's", botId: "b_ink", createdBy: "m_eli", schedules: [{ id: "q1", nextAt: 1 }] },
    { id: "c_sched3", title: "Blake's", botId: "b_ink", createdBy: "m_blake", schedules: [{ id: "q2", nextAt: 1 }] }];
  const queue = { c_own: [{ author: { memberId: "m_avery" } }, { author: { memberId: "m_casey" } }, { also: ["m_blake"] }, {}, { author: { memberId: "m_gone" } }, { also: ["owner", "m_avery"] }, { also: ["m_gone"] }], c_group: [{ author: { memberId: "m_casey" } }, { author: { memberId: "m_blake" } }], c_invited: [{ author: { memberId: "m_casey" } }], c_owner: [{ author: { memberId: "m_casey" } }], c_nope: [{ author: { memberId: "m_casey" } }], c_proj: [{}], c_main: [{ author: { memberId: "m_avery" } }] };
  const activeAll = { c_own: { run: { scheduleId: null }, author: { memberId: "m_avery" } }, c_group: { run: { workflowRunId: "wr_a" } }, c_routine: { run: { scheduleId: "r1" } }, c_pro: { run: { scheduleId: "r3b" } }, c_invited: { run: { workflowRunId: "wr_b" }, stopped: true }, c_proj: { run: {}, ended: true }, c_sched2: { run: { scheduleId: "q1" } }, c_sched3: { run: { scheduleId: "q2" }, author: { memberId: "m_blake" } }, c_main: { run: {}, author: { memberId: "m_avery" } }, c_waiting: { run: {}, also: ["m_casey"] }, c_text: { run: {}, author: { memberId: "m_drew" } } };
  const runs = [{ id: "wr_a", workflowId: "wf_1", teamMemberId: "m_casey", status: "running" }, { id: "wr_b", workflowId: "wf_1", teamMemberId: "m_avery", status: "waiting_approval" }, { id: "wr_c", workflowId: "wf_2", teamMemberId: "m_casey", status: "running" }, { id: "wr_d", workflowId: "wf_chat", teamMemberId: "m_casey", status: "running" }, { id: "wr_e", workflowId: "wf_1", teamMemberId: "owner", status: "running" }, { id: "wr_f", workflowId: "wf_1", teamMemberId: "m_casey", status: "done" }, { id: "wr_g", workflowId: "wf_none", teamMemberId: "m_eli", status: "running" }, { id: "wr_h", workflowId: "wf_1", status: "running" }, { id: "wr_i", workflowId: "wf_geo", teamMemberId: "m_casey", status: "running" }, { id: "wr_j", workflowId: "wf_1", teamMemberId: "m_gone", status: "running" }];
  share("worldChats", worldChats);
  share("queue", queue);
  share("activeAll", activeAll);
  share("runs", runs);
  share("workflows", W.workflows);
  const full2 = { chats: worldChats, queues: queue, active: activeAll, runs, workflows: W.workflows };
  Object.entries(teams).forEach(([name, next], i) => { if (name !== "same") share("variant_" + name, next); });
  for (const [name, next] of Object.entries(teams)) {
    r.add("reconcileTeamWork", [full2, team, next], [full2, undefined, next], [full2, null, next]);
    if (name !== "same") r.add("reconcileTeamWork", [full2, next, team]);
  }
  for (const [name, next] of Object.entries(teams)) for (const slim of [{ chats: worldChats }, { chats: worldChats, queues: queue }, { chats: worldChats, active: activeAll }, { chats: worldChats, runs, workflows: W.workflows }]) r.add("reconcileTeamWork", [slim, team, next]);
  r.add("reconcileTeamWork", [{ chats: [] }, team, teams.removedCasey], [{ chats: [], queues: { c_x: [{ author: { memberId: "m_casey" } }] } }, team, teams.removedCasey], [{ chats: worldChats, active: { c_own: { run: { scheduleId: "none" } } } }, team, teams.cOwnLoses]);
  r.add("reconcileTeamWork", [{ chats: [{ id: "a", createdBy: "m_casey" }, { id: "a", createdBy: "m_avery" }, { id: "b", createdBy: "m_casey" }], queues: { a: [{}], b: [{}] }, active: { a: { run: {} }, b: { run: {} } } }, team, teams.removedCasey]);

  // The team's cut.
  const people = [{ id: "owner", name: "Sam" }, ...team.members.map((m) => ({ id: m.id, name: m.name }))];
  const real = teamCut(W.team, people);
  const cut = real.cut;
  share("cut", cut);
  r.add("teamCut", [W.team, people], [W.team], [undefined], [null], [{}], [{ name: 5 }], [{ name: "n".repeat(250) }], [W.team, [{ id: "owner" }]], [W.team, [{ id: "owner", name: 7 }, { id: "p2", name: null }]]);
  r.add("teamCut", [{ name: "T", roles: [{ id: "r", name: "R", perms: { agents: ["view"], bad: "x", worse: null }, bots: "all", projects: ["p"] }, { id: "r2", name: null, bots: ["b"], projects: [] }, { id: "r3", perms: {}, bots: 5, isolated: true, pages: ["a"], workflows: "all" }, { id: "r4", perms: {}, bots: [], pages: [], projects: ["z", "a"] }], groups: [{ id: "g", name: "G", roleId: "r" }], members: [{ id: "m", name: "M", groupId: "g" }], chats: { c1: ["m", "", 5, null, "owner"], c2: "x", "123": ["m"], "007": [], "5": ["m"], "10": [] }, spaces: { s1: { access: "members", grants: [{ id: "m", can: "edit" }, { id: "", can: "view" }, { id: "n", can: "bogus" }, null, { can: "edit" }], teamCan: "edit" }, s2: { access: "bogus", teamCan: "bogus" }, s3: null, s4: {}, "9": { access: "team" }, "11": { access: "link", teamCan: "edit", grants: "x" } } }, [{ id: "owner", name: "S" }]]);
  for (const bad of [{ name: "T", roles: [{ id: "", name: "R", perms: {}, bots: [] }] }, { name: "T", roles: [{ name: "R", perms: {}, bots: [] }] }, { name: "T", roles: [{ id: "r", name: "R", perms: { "": ["a"] }, bots: [] }] }, { name: "T", roles: [{ id: "r", name: "R", perms: { a: [""] }, bots: [] }] }, { name: "T", roles: [{ id: "r", name: "R", perms: {}, bots: [], projects: "abc" }] }, { name: "T", roles: [{ id: "r", name: "R", perms: {}, bots: [], pages: "abc" }] }, { name: "T", roles: [{ id: "r", perms: {}, bots: [], pages: ["a"] }] }, { name: "T", members: [{ id: "owner", name: "O", groupId: "g" }] }, { name: "T", members: [{ id: "m", name: "M" }] }, { name: "T", groups: [{ id: "g", name: "G" }] }, { name: "T", groups: [{ id: "g", name: "G", roleId: "r" }, { id: "g", name: "G2", roleId: "r2" }] }, { name: "T", chats: { "": ["m"] } }, { name: "T", spaces: { "": { access: "team" } } }, { name: "T", roles: [{ id: "r", name: "R", perms: {}, bots: [] }, { id: "r", name: "R", perms: {}, bots: [] }] }]) r.add("teamCut", [bad, []]);
  const editCut = (fn) => { const copy = clone(cut); fn(copy); return copy; };
  const cuts = [cut, undefined, null, 5, "x", [], {}, { ...cut, v: 2 }, { ...cut, v: "1" }, { ...cut, v: 1.0 }, { ...cut, extra: 1 }, (() => { const { v, ...rest } = cut; return rest; })(), (() => { const { spaces, ...rest } = cut; return rest; })(),
    editCut((c) => { c.name = 5; }), editCut((c) => { c.name = "n".repeat(200); }), editCut((c) => { c.name = "n".repeat(201); }), editCut((c) => { c.name = "é".repeat(200); }), editCut((c) => { c.name = "😀".repeat(101); }), editCut((c) => { c.roles = "x"; }), editCut((c) => { c.roles = bulk(500, { ...c.roles[0], id: "r$i" }); }), editCut((c) => { c.roles = bulk(501, { ...c.roles[0], id: "r$i" }); }),
    editCut((c) => { c.roles.reverse(); }), editCut((c) => { c.roles[0].extra = 1; }), editCut((c) => { delete c.roles[0].perms; }), editCut((c) => { c.roles[0].perms = []; }), editCut((c) => { c.roles[0].perms = null; }), editCut((c) => { c.roles[0].perms = { zeta: ["b", "a"], alpha: ["z", "y"], "10": ["x"], "9": ["w"] }; }), editCut((c) => { c.roles[0].perms.agents = many(50, (i) => "a" + i); }), editCut((c) => { c.roles[0].perms.agents = many(51, (i) => "a" + i); }), editCut((c) => { c.roles[0].perms.agents = ["a", 5]; }), editCut((c) => { c.roles[0].perms.agents = "view"; }), editCut((c) => { c.roles[0].perms[""] = ["a"]; }), editCut((c) => { c.roles[0].perms.x = ["a".repeat(201)]; }), editCut((c) => { c.roles[0].perms.x = ["a".repeat(200)]; }),
    editCut((c) => { c.roles[0].bots = "all"; }), editCut((c) => { c.roles[0].bots = ["b2", "b1", "b10"]; }), editCut((c) => { c.roles[0].bots = "some"; }), editCut((c) => { c.roles[0].bots = bulk(5000, "b$i"); }), editCut((c) => { c.roles[0].bots = bulk(5001, "b$i"); }), editCut((c) => { c.roles[0].bots = [5]; }), editCut((c) => { c.roles[0].projects = ["p2", "p1"]; }), editCut((c) => { c.roles[0].projects = bulk(200, "p$i"); }), editCut((c) => { c.roles[0].projects = bulk(201, "p$i"); }), editCut((c) => { c.roles[0].projects = null; }), editCut((c) => { c.roles[0].projects = "p"; }),
    editCut((c) => { c.roles[0].pages = "all"; }), editCut((c) => { c.roles[0].pages = ["b.md", "a.md"]; }), editCut((c) => { c.roles[0].pages = ["p".repeat(512)]; }), editCut((c) => { c.roles[0].pages = ["p".repeat(513)]; }), editCut((c) => { c.roles[0].pages = bulk(500, "p$i"); }), editCut((c) => { c.roles[0].pages = bulk(501, "p$i"); }), editCut((c) => { c.roles[0].pages = [5]; }), editCut((c) => { c.roles[0].pages = "x"; }), editCut((c) => { c.roles[0].pages = null; }),
    editCut((c) => { c.roles[0].workflows = ["w2", "w1"]; }), editCut((c) => { c.roles[0].workflows = "all"; }), editCut((c) => { c.roles[0].workflows = {}; }), editCut((c) => { c.roles[0].isolated = true; }), editCut((c) => { c.roles[0].isolated = false; }), editCut((c) => { c.roles[0].isolated = "yes"; }), editCut((c) => { c.roles[0].isolated = null; }), editCut((c) => { c.roles[0].name = "n".repeat(201); }), editCut((c) => { c.roles[0].name = 5; }), editCut((c) => { c.roles[0].id = ""; }), editCut((c) => { c.roles[0].id = "i".repeat(201); }), editCut((c) => { c.roles[0].id = "i".repeat(200); }),
    editCut((c) => { c.groups.reverse(); }), editCut((c) => { c.groups = bulk(501, { id: "g$i", name: "G", roleId: "r" }); }), editCut((c) => { c.groups[0].extra = 1; }), editCut((c) => { delete c.groups[0].roleId; }), editCut((c) => { c.groups[0].name = "g".repeat(201); }), editCut((c) => { c.groups = {}; }),
    editCut((c) => { c.members.reverse(); }), editCut((c) => { c.members[0].id = "owner"; }), editCut((c) => { c.members = bulk(5000, { id: "m$i", name: "M", groupId: "g" }); }), editCut((c) => { c.members = bulk(5001, { id: "m$i", name: "M", groupId: "g" }); }), editCut((c) => { c.members[0].groupId = 5; }), editCut((c) => { c.members[0].extra = 1; }), editCut((c) => { c.members = [{ id: "m_b", name: "B", groupId: "g" }, { id: "m_a", name: "A", groupId: "g" }, { id: "M_c", name: "C", groupId: "g" }]; }),
    editCut((c) => { c.people.reverse(); }), editCut((c) => { c.people = bulk(5001, { id: "p$i", name: "P" }); }), editCut((c) => { c.people = bulk(5002, { id: "p$i", name: "P" }); }), editCut((c) => { c.people[0].extra = 1; }), editCut((c) => { c.people[0].name = "p".repeat(201); }),
    editCut((c) => { c.chats = []; }), editCut((c) => { c.chats = null; }), editCut((c) => { c.chats = { z: ["m"], a: ["n", "m"], "12": ["x"], "3": [] }; }), editCut((c) => { c.chats = { c1: bulk(100, "p$i") }; }), editCut((c) => { c.chats = { c1: bulk(101, "p$i") }; }), editCut((c) => { c.chats = { c1: [5] }; }), editCut((c) => { c.chats = { c1: "x" }; }), editCut((c) => { c.chats = { c1: [""] }; }), editCut((c) => { c.chats = { "": [] }; }), editCut((c) => { c.chats = { ["c".repeat(201)]: [] }; }), editCut((c) => { c.chats = { "007": [], "7": [], "-1": [], "4294967295": [], "4294967294": [], "1.5": [] }; }),
    editCut((c) => { c.spaces = []; }), editCut((c) => { c.spaces = { s: { access: "link", grants: [], teamCan: "edit" } }; }), editCut((c) => { c.spaces = { s: { access: "open", grants: [], teamCan: "edit" } }; }), editCut((c) => { c.spaces = { s: { access: "team", grants: [], teamCan: "own" } }; }), editCut((c) => { c.spaces = { s: { access: "team", grants: [{ id: "m", can: "own" }], teamCan: "view" } }; }), editCut((c) => { c.spaces = { s: { access: "team", grants: [{ id: "m", can: "edit", extra: 1 }], teamCan: "view" } }; }), editCut((c) => { c.spaces = { s: { access: "team", grants: [{ id: "m" }], teamCan: "view" } }; }), editCut((c) => { c.spaces = { s: { access: "team", grants: bulk(5001, { id: "m$i", can: "view" }), teamCan: "view" } }; }), editCut((c) => { c.spaces = { s: { access: "team", grants: bulk(5002, { id: "m$i", can: "view" }), teamCan: "view" } }; }), editCut((c) => { c.spaces = { s: { access: "team", teamCan: "view" } }; }), editCut((c) => { c.spaces = { s: { access: "team", grants: [], teamCan: "view", key: "K" } }; }), editCut((c) => { c.spaces = { s: null }; }), editCut((c) => { c.spaces = { "": { access: "team", grants: [], teamCan: "view" } }; }), editCut((c) => { c.spaces = { b: { access: "team", grants: [], teamCan: "view" }, a: { access: "private", grants: [{ id: "z", can: "edit" }, { id: "y", can: "view" }], teamCan: "edit" }, "2": { access: "members", grants: [], teamCan: "view" } }; }),
    editCut((c) => { c.roles = []; c.groups = []; c.members = []; c.people = []; c.chats = {}; c.spaces = {}; })];
  for (const value of cuts) { r.add("normalCut", [value]); if (value !== undefined) r.add("cutRevision", [value]); }
  for (const value of cuts.slice(0, 1)) { r.add("cutRevision", [real.cut]); }
  r.add("cutRevision", [{}], [{ b: 1, a: 2 }], [{ a: "é\u2028" }], [{ a: 1.5, b: 1e21, c: -0 }], [[]], [null], ["x"]);

  // The cut that is held.
  const rev = (value) => { try { return cutRevision(normalCut(expand(value))); } catch { return "x"; } };
  const second = editCut((c) => { c.name = "Second"; });
  const third = editCut((c) => { c.members = c.members.slice(1); });
  const chatMap = { c_own: { id: "c_own", createdBy: "m_avery" }, c_group: { id: "c_group", createdBy: "m_blake" }, c_main: { id: "c_main", main: true }, c_dispatch: { id: "c_dispatch", hostDispatch: true } };
  const take = (value, revision = rev(value)) => ["take", value, revision];
  const scenarios = [
    [["current"], ["heard", "abc"], ["team"], ["people", "c_own"], ["notifiesOwner", "c_own"], ["spaceCan", W.spaces[2], "owner"], ["spaceCan", W.spaces[2], "m_avery"]],
    [take(cut), ["current"], ["tick", 14999], ["current"], ["tick", 1], ["current"], ["tick", 1], ["current"], ["heard", rev(cut)], ["current"], ["tick", 14000], ["heard", rev(cut)], ["tick", 14000], ["current"]],
    [take(cut), ["heard", "other"], ["current"], ["heard", rev(cut)], ["current"]],
    [take(cut), take(second), ["current"], take(third), take(cut, "wrong"), ["current"], take(cut), ["heard", null], ["current"]],
    [take(cut, undefined), take(cut, ""), take(cut, 5), take(cut, null), take({ ...cut, extra: 1 }), take(undefined, "x"), take(null, "x"), ["current"]],
    [take(cut), take(cut, "wrong"), ["heard", rev(cut)], ["current"]],
    [take({ ...cut, name: "n".repeat(1000), people: bulk(5001, { id: "p$i", name: "x".repeat(200) }) })],
    [take(cut), ["team"], ["people", "c_own"], ["people", "c_none"], ["people", "c_main"], ["people", "c_dispatch"], ["notifiesOwner", "c_own"], ["notifiesOwner", "c_none"], ["notifiesOwner", "c_main"], ["notifiesOwner", "c_dispatch"], ["notifiesOwner", "c_group"], ["spaceCan", W.spaces[2], "owner"], ["spaceCan", W.spaces[2], "m_avery"], ["spaceCan", W.spaces[3], "m_blake"], ["spaceCan", W.spaces[4], "m_casey"], ["spaceCan", W.spaces[2], "m_gone"], ["spaceCan", W.spaces[2], "m_eli"], ["spaceCan", undefined, "owner"], ["spaceCan", undefined, "m_avery"], ["spaceCan", W.spaces[2], ""], ["tick", 20000], ["team"], ["people", "c_own"], ["notifiesOwner", "c_own"], ["spaceCan", W.spaces[2], "owner"], ["spaceCan", W.spaces[2], "m_avery"], ["spaceCan", undefined, "owner"]],
  ];
  for (const steps of scenarios) r.add("heldCut", [steps, { chats: chatMap }], [steps, { chats: chatMap, freshFor: 100, start: 5 }]);
  return r.cases;
}
