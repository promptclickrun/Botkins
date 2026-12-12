import assert from "node:assert/strict";
import { test } from "node:test";
import { authorize, cleanRole, defaultTeam, expandedRole, filterParts, memberInChat, SCOPE_ACTIONS, TEAM_METHODS } from "../link-host/team.mjs";

const me = { kind: "member", memberId: "m_one", groupId: "g_everyone", name: "Ana" };
function fixture() {
  const team = defaultTeam();
  team.members.push({ id: me.memberId, name: me.name, groupId: me.groupId });
  const role = team.roles[0];
  role.bots = ["a"];
  const chats = [{ id: "c", botId: "a", createdBy: "m_one" }, { id: "g", botId: "a", botIds: ["a", "b"], createdBy: "m_one" }];
  const projects = [{ id: "p", name: "Shared", folder: "private", artifacts: ["f"], todos: [{ id: "t", text: "Review" }] }, { id: "other", name: "Private" }];
  const tasks = [{ id: "task", projectId: "p", botId: "a", title: "Draft", status: "review", attachments: [{ path: "private" }] },
    { id: "hidden", projectId: "p", botId: "b" }, { id: "other", projectId: "other", botId: "a" }];
  const wf = [{ id: "wf", nodes: [{ kind: "agent", config: { botId: "a" } }] }, { id: "secret", nodes: [{ kind: "agent", config: { botId: "b" } }] }];
  const parts = { chats, projects, tasks, workflows: wf, workflowRuns: [{ id: "r", workflowId: "wf" }, { id: "s", workflowId: "secret" }],
    bots: [{ id: "a" }, { id: "b" }], live: { active: ["c", "g"], requests: [{ kind: "secure", chatId: "c", text: "private" }] },
    "chat:c": { id: "c" }, "run:g": { id: "r" }, futurePart: "private" };
  const may = (method: string, ...args: unknown[]) => authorize(me, team, method, args, { chat: chats, bot: parts.bots, task: tasks, project: projects, projects, workflow: wf, workflowRun: parts.workflowRuns });
  return { team, role, parts, may, view: () => filterParts(parts, me, team) };
}

test("every action is selectable and old roles inherit only existing access", () => {
  for (const [method, rule] of Object.entries(TEAM_METHODS)) {
    if (rule !== "owner") assert.ok(SCOPE_ACTIONS[rule[0]].includes(rule[1]), method);
  }
  const legacy = { id: "r_guest", name: "Reader", perms: { agents: ["view"], today: ["view", "use"], skills: [], mcp: [], plugins: [], settings: [] }, bots: "all" };
  const current = expandedRole(cleanRole(legacy));
  assert.deepEqual(current.perms.chats, ["view", "export"]);
  assert.deepEqual(current.perms.routines, ["view", "use"]);
  assert.deepEqual(current.perms.projects, []);
  assert.deepEqual(current.perms.wiki, []);
  assert.deepEqual(cleanRole({ ...current, perms: { ...current.perms, tasks: ["review"] } }).perms.tasks, ["view", "review"]);
  assert.throws(() => cleanRole({ ...current, projects: "all" }));
  assert.throws(() => cleanRole({ ...current, perms: { ...current.perms, tasks: ["start"] } }));
});

test("chat readers see history and owner wait state, with all participants' bots in scope", () => {
  const { team, role, parts, may, view } = fixture();
  role.perms.agents = ["view"];
  role.perms.chats = ["view"];
  assert.equal(may("link.messages", "c", 0), "");
  assert.ok(may("send", "c", "Hello"));
  assert.ok(may("exportChatText", "c"));
  assert.ok(may("link.messages", "g", 0));
  assert.deepEqual(view().live.active, ["c"]);
  assert.equal(view().chats[0].waitingForOwner, true);
  assert.equal(view()["run:g"], null);
  assert.ok(!JSON.stringify(view()).includes("private"));
  role.perms.agents.push("chat");
  assert.equal(may("send", "c", "Hello"), "");
  assert.equal(may("mentionables", null, "a"), "", "a composer can suggest mentions before a chat exists");
  assert.ok(may("mentionables", "g", "a"), "suggestions respect the current chat");
  role.perms.routines = ["view"];
  assert.ok(may("send", "c", "/every 1h Check progress"));
  assert.ok(may("send", "c", "/after cancel 3"));
  role.perms.routines.push("create");
  assert.equal(may("send", "c", "/every 1h Check progress"), "");
  assert.ok(may("send", "c", "/every stop 3"));
  for (const method of ["stop", "deleteChat", "renameChat", "link.team.inviteToChat", "link.voice.speak", "link.upload"]) assert.ok(may(method, "c"), method);
  role.bots = [];
  assert.equal(memberInChat(team, parts.chats[0], me.memberId), false);
  assert.equal(view()["chat:c"], null);
  assert.deepEqual(view().chats, []);
});

test("workflows, routines and spaces have separate grants, including runs and approvals", () => {
  const { role, may, view } = fixture();
  role.perms.today = ["view", "use", "create"];
  role.perms.routines = [];
  role.perms.workflows = [];
  assert.ok(may("createRoutine", { botId: "a" }));
  assert.ok(may("workflowRun", "wf"));
  assert.deepEqual(view().workflowRuns, []);
  role.perms.workflows = ["view", "use"];
  assert.equal(may("workflowRun", "wf"), "");
  assert.ok(may("workflowRespondApproval", "r"));
  assert.ok(may("workflowRun", "secret"));
  assert.deepEqual(view().workflowRuns.map((r: any) => r.id), ["r"]);
  role.perms.workflows.push("approve");
  assert.equal(may("workflowRespondApproval", "r"), "");
});

test("project checklists, pinned files, proposals and task reviews require selected projects", () => {
  const { role, may, view } = fixture();
  role.perms.projects = ["view", "contribute", "files"];
  role.perms.tasks = ["view", "create", "review"];
  assert.ok(may("addTodo", "p", "Plan"));
  role.projects = ["p"];
  assert.deepEqual(view().projects.map((p: any) => p.id), ["p"]);
  assert.deepEqual(view().tasks.map((t: any) => t.id), ["task"]);
  assert.ok(!JSON.stringify(view()).includes("private"));
  assert.equal(may("addTodo", "p", "Plan"), "");
  assert.ok(may("deleteTodo", "p", "t"));
  assert.equal(may("artifacts.read", "f"), "");
  role.perms.agents = ["view"];
  assert.ok(may("artifacts.read", "unknown"));
  assert.equal(may("saveTask", { projectId: "p", title: "Proposal", botId: "a" }), "");
  assert.ok(may("saveTask", { projectId: "p", title: "Proposal", status: "ready" }));
  assert.ok(may("saveTask", { projectId: "p", title: "Proposal", botId: "b" }));
  assert.ok(may("moveTask", "task", "ready"));
  assert.ok(may("moveTask", "other", "done"));
  assert.equal(may("moveTask", "task", "done"), "");
  assert.ok(may("startTask", "task"));
  assert.ok(may("wikiPage", "home"));
  role.perms.wiki = ["view"];
  assert.equal(may("wikiPage", "home"), "");
  assert.ok(may("saveWikiPage", "home", "change"));
});

import { SCOPE_ACTIONS as editorActions, allowed, inviteStatus, roleSummary, toggleRoleAction } from "../src/state/team";

test("both role editors offer every host permission and explain invitation eligibility", () => {
  assert.deepEqual(editorActions, SCOPE_ACTIONS);
  const { role, team, parts, may } = fixture();
  role.perms.chats = [];
  assert.equal(inviteStatus(team, me.memberId, parts.chats[0]!), "No access");
  role.perms = toggleRoleAction(role.perms, "chats", "export", true);
  assert.deepEqual(role.perms.chats, ["view", "export"]);
  role.perms.agents = ["view"];
  assert.equal(inviteStatus(team, me.memberId, parts.chats[0]!), "Read only");
  assert.match(roleSummary(role), /Read-only chats/);
  assert.equal(inviteStatus(team, me.memberId, parts.chats[1]!), "No access");
  role.perms.agents.push("chat");
  assert.equal(inviteStatus(team, me.memberId, parts.chats[0]!), "Can chat");
  role.perms = toggleRoleAction(role.perms, "chats", "view", false);
  assert.equal(allowed(role.perms, "agents", "chat"), false);
  assert.deepEqual(role.perms.chats, []);
  role.perms.routines = ["view", "manage"];
  assert.equal(may("changeSchedule", "c", 1, "pause") !== "", true);
  role.perms.chats = ["view"];
  assert.equal(may("changeSchedule", "c", 1, "pause"), "");
  assert.ok(may("changeSchedule", "c", 1, "delete"));
});

test("a legacy editor preserves explicit restrictions and selected projects", () => {
  const { role } = fixture();
  role.perms.chats = [];
  role.perms.projects = ["view"];
  role.projects = ["p"];
  const legacy = cleanRole({ id: role.id, name: "Renamed", bots: "all", perms: { agents: ["view", "chat"], today: [], settings: [], skills: [], plugins: [], mcp: [] } });
  assert.deepEqual(expandedRole(legacy, role).perms.chats, []);
  assert.deepEqual(expandedRole(legacy, role).projects, ["p"]);
  assert.deepEqual(expandedRole(legacy, role).perms.projects, ["view"]);
  assert.deepEqual(expandedRole({ ...legacy, projects: [] }, role).projects, []);
});

test("selected pages and workflows survive older editors and apply to actions, runs and approval decisions", () => {
  const { role, may, view } = fixture();
  role.perms.wiki = ["view", "manage"];
  role.perms.workflows = ["view", "use", "create", "approve"];
  role.pages = ["plans/a.md"];
  role.workflows = ["wf"];
  assert.equal(may("wikiPage", "plans/a.md"), "");
  assert.ok(may("wikiPage", "plans/b.md"));
  assert.ok(may("saveWikiPage", "plans/b.md", "new", "base"));
  assert.equal(may("workflowRespondApproval", "r", "node", "approved"), "");
  assert.ok(may("workflowCreate", { nodes: [] }));
  assert.deepEqual(view().workflows.map((item: any) => item.id), ["wf"]);
  assert.deepEqual(view().workflowRuns.map((item: any) => item.id), ["r"]);
  const old = { ...role, pages: undefined, workflows: undefined, isolated: undefined };
  const edited = expandedRole(cleanRole(old), role);
  assert.deepEqual(edited.pages, role.pages);
  assert.deepEqual(edited.workflows, role.workflows);
  assert.throws(() => cleanRole({ ...role, pages: [false] }));
  assert.throws(() => cleanRole({ ...role, isolated: "false" }));
  role.workflows = [];
  assert.ok(may("workflowRun", "wf"));
  assert.ok(may("workflowRespondApproval", "r", "node", "approved"));
  assert.deepEqual(view().workflowRuns, []);
  assert.deepEqual(view().workflows, []);
  role.pages = [];
  assert.ok(may("wikiPage", "plans/a.md"));
});

test("an isolated role keeps text chat and shared review but strips tool and automation grants", () => {
  const { team, role, may } = fixture();
  const next = expandedRole(cleanRole({ ...role, isolated: true, perms: structuredClone(SCOPE_ACTIONS) }));
  team.roles[0] = next;
  assert.equal(may("send", "c", "hello"), "");
  assert.ok(may("send", "c", " /run something"));
  assert.ok(may("send", "c", "hello", { mentions: [{ id: "a" }] }));
  assert.ok(may("send", "c", "hello", { attachments: ["f"] }));
  assert.ok(may("workflowRun", "wf"));
  assert.deepEqual(next.perms.workflows, ["view"]);
  assert.ok(next.perms.tasks.includes("review"));
  assert.deepEqual(next.perms.mcp, []);
  assert.deepEqual(next.perms.plugins, []);
  assert.deepEqual(next.perms.skills, []);
  assert.equal(expandedRole({ ...role, isolated: undefined }, next).isolated, true);
});

test("sending a message and interrupting an active turn have separate grants", () => {
  const { role, may } = fixture();
  role.perms.chats = ["view"];
  assert.equal(may("send", "c", "hello", { delivery: "queue" }), "");
  assert.ok(may("send", "c", "hello", { delivery: "interrupt" }));
  role.perms.chats.push("control");
  assert.equal(may("send", "c", "hello", { delivery: "interrupt" }), "");
});
