// Writes the golden vectors for what is pure in the channel calls: node tests/channels.mjs
// Every answer comes from the JavaScript modules in desktop/desktop, run as they are. Each file goes to the crate
// that answers like its module: this one, bk-methods, bk-team and bk-fleet.
import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(here, "../../../../desktop/desktop");
const load = (file) => import(pathToFileURL(join(host, file)).href);
const { remotePause } = await load("channel-repo.mjs");
const { channelWorkArgs, CHANNEL_WORK_METHODS } = await load("link/methods.mjs");
const { authorize, filterParts } = await load("link/team.mjs");
const { rescopeResult, routeUnifiedCall, scopeId } = await load("unified-hosts.mjs");

const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const out = (crate, name, value) => writeFileSync(join(here, "../..", crate, "tests/golden", name + ".json"), JSON.stringify(value) + "\n");

// ── channel-repo.mjs: what a failed talk with the remote means ────────────────────────────────
const said = [
  "fatal: couldn't find remote ref refs/heads/main", "error: Could not find remote branch trunk to clone.",
  "fatal: unable to access 'https://github.com/acme/site.git/': Could not resolve host: github.com", "ssh: connect to host github.com port 22: Operation timed out",
  "fatal: unable to access 'x': SSL certificate problem", "fatal: early EOF", "fatal: unable to access 'x': Failed to connect to github.com port 443",
  "remote: Permission to acme/site.git denied.\nfatal: unable to access 'x': The requested URL returned error: 403", "fatal: Authentication failed for 'x'",
  "fatal: could not read Username for 'https://github.com': terminal prompts disabled", "ERROR: Repository not found.", "fatal: '/x' does not appear to be a git repository",
  "fatal: odd thing at https://x-token:abc@github.com/acme/site", "warning: one\nfatal: something else\n", "a\n" + "é".repeat(400), "x".repeat(298) + "😀end", "",
];
out("bk-projects", "channel-pauses", [...said.map((stderr) => ({ stderr, killed: false })), { stderr: "", killed: true }, { stderr: "Command failed", killed: true }].map((error) => {
  const { at: _at, ...pause } = remotePause(error, { repository: "acme/site", base: "main" }).view();
  return { ...error, pause };
}));

// ── link/methods.mjs: each call cut to its shape ──────────────────────────────────────────────
const details = { title: "Site", purpose: "Words", botIds: ["b1", "b2"], leadId: "b1", color: "red" };
const second = [
  undefined, null, "x", 7, [], {}, details, { title: "t".repeat(121) }, { purpose: "p".repeat(501) }, { title: 3 }, { botIds: "b1" }, { botIds: Array(33).fill("b") },
  { botIds: [""] }, { botIds: [2] }, { leadId: "" }, { leadId: null }, { text: "Ship", author: { name: "Boss" }, done: 1 }, { id: "g1", text: "Ship", done: true, base: 12 },
  { id: "", text: "x" }, { text: "x".repeat(501) }, { text: "a\u0000b" }, { done: false, base: "12" }, { base: null }, { repository: "acme/site", base: "main", root: "/etc" },
  { repository: "r".repeat(301) }, { repository: "acme/site", base: "b".repeat(251) }, true, "g".repeat(201), "v1", "words",
];
const third = [undefined, null, 5, "5", { title: "Old", botIds: ["b1"] }, "chat1"];
const args = [];
for (const method of [...CHANNEL_WORK_METHODS, "send"]) {
  const cases = [[], [""], [7], ["a\u0000"], ["p".repeat(201)], ["p1"]];
  for (const b of second) for (const c of third) cases.push(c === undefined ? ["p1", b] : ["p1", b, c]);
  for (const given of cases) {
    // What arrives over the wire has no `undefined`: a missing argument is missing, one in the middle is null.
    const sent = copy(given);
    try {
      args.push({ method, args: sent, ok: copy(channelWorkArgs(method, structuredClone(sent))) });
    } catch (error) {
      args.push({ method, args: sent, error: error.message });
    }
  }
}
out("bk-methods", "channel-args", args);

// ── link/team.mjs: who may call what, and what a member is shown ──────────────────────────────
const roles = [
  { id: "writer", perms: { projects: ["view", "contribute"], agents: ["view"] }, projects: ["p1"], bots: "all" },
  { id: "reader", perms: { projects: ["view"], agents: ["view"] }, projects: ["p1"], bots: "all" },
  { id: "all", perms: { projects: ["view", "contribute"], agents: ["view", "contribute"] }, projects: "all", bots: "all" },
  { id: "none", perms: {}, projects: [], bots: [] },
];
const team = {
  roles,
  groups: roles.map((role) => ({ id: "g-" + role.id, roleId: role.id })),
  members: roles.map((role) => ({ id: "m-" + role.id, name: role.id, groupId: "g-" + role.id })),
  chats: {},
};
const principals = [{ kind: "owner" }, ...roles.map((role) => ({ kind: "member", memberId: "m-" + role.id })), { kind: "member", memberId: "gone" }];
const lookups = { project: [{ id: "p1" }, { id: "p2" }] };
const rows = [];
for (const principal of principals) {
  for (const method of CHANNEL_WORK_METHODS) {
    for (const ref of ["p1", "p2", "topic-chat", undefined]) {
      const given = [ref ?? null, method === "channelWork.removeGoal" ? "g1" : { text: "x" }];
      rows.push({ principal, method, args: given, refusal: authorize(principal, team, method, copy(given), lookups) });
    }
  }
}
const project = {
  id: "p1", name: "Site", description: "Words", todos: [], goals: [{ id: "g", text: "Ship" }], channelHistory: [1], folder: "/home/me/site", folders: ["/home/me/site"],
  channel: { chatId: "c9", botIds: ["b1"] },
  repo: { repository: "acme/site", base: "main", state: "paused", syncedAt: 5, checkedAt: 6, root: "/home/me/site", managed: true, pause: { message: "x", files: ["secret.txt"] }, branches: {} },
};
const bare = { id: "p2", name: "Bare", todos: [], folders: [], channel: {}, repo: null };
const parts = { projects: [project, bare], chats: [], bots: [], tasks: [] };
out("bk-team", "channel-rights", {
  team, lookups, rows,
  shown: principals.map((principal) => ({ principal, projects: copy(filterParts(copy(parts), principal, team).projects) })),
  parts,
});

// ── unified-hosts.mjs: a channel's ids with several computers ─────────────────────────────────
const bot = { kind: "bot", id: "b1", name: "Nova" };
const goal = { id: "g1", text: "Ship", done: false, author: bot, createdAt: 1, updatedAt: 2, updatedBy: { kind: "person", id: "owner", name: "You" } };
const brief = { projectId: "p1", text: "One", updatedAt: 3, by: "b1", botId: "b1" };
const repo = { repository: "acme/site", base: "main", state: "synced", branches: [{ chatId: "c1", botId: "b1", branch: "x", state: "synced", title: "T" }] };
const view = { title: "Site", purpose: "", botIds: ["b1", "b2"], leadId: "b1" };
const history = [
  { id: "h", at: 1, what: "details", author: bot, before: { leadId: "b2", botIds: ["b2"], title: "b1" }, after: { leadId: "b1", botIds: ["b1"] } },
  { id: "h2", at: 1, what: "goal", key: "g1", author: bot, before: null, after: { text: "Ship", done: false } },
  { id: "h3", at: 1, what: "goal", key: "g1", author: bot, before: { text: "Ship", done: false, author: bot, createdAt: 1 }, after: null },
  { id: "h4", at: 1, what: "brief", author: bot, before: "One", after: "Two" },
];
// What each call can answer.
const answers = {
  repositories: [["acme/site"], []],
  grow: ["p1"],
  update: [view, { ...view, botIds: [], leadId: null }, { conflict: { current: view } }],
  saveGoal: [goal, { conflict: { current: goal } }, { conflict: { current: null } }],
  removeGoal: [null, { conflict: { current: goal } }],
  saveBrief: [brief, { conflict: { current: brief } }],
  history: [history, []],
  restore: [view, goal, brief, null],
  attachRepo: [repo, { needsBase: true, branches: ["trunk"] }],
  detachRepo: [null],
  syncRepo: [repo],
  resolveConflict: ["c1"],
};
const rescope = [];
for (const name of CHANNEL_WORK_METHODS) for (const value of answers[name.split(".")[1]]) rescope.push({ name, value, out: copy(rescopeResult(name, "srv-a", copy(value))) });
const channel = scopeId("srv-a", "p1");
const [mine, lead, other] = [scopeId("srv-a", "b1"), scopeId("srv-a", "b2"), scopeId("srv-b", "b3")];
const inputs = [
  { botIds: [mine, lead], leadId: mine }, { botIds: [mine, other], leadId: other }, { text: "see " + scopeId("srv-b", "x") }, { id: "g1", text: mine }, scopeId("srv-a", "c1"),
  { repository: "acme/site", base: "main" }, true, "words", "g1",
];
const routes = [];
for (const name of CHANNEL_WORK_METHODS) {
  for (const ref of [channel, "p1", scopeId("srv-b", "c2")]) {
    for (const input of inputs) {
      for (const given of [[ref, input], [ref, input, { botIds: [mine] }]]) routes.push({ name, args: given, out: copy(routeUnifiedCall(name, copy(given))) });
    }
  }
}
out("bk-fleet", "channel-hosts", { rescope, routes });
console.log("pauses", said.length + 2, "args", args.length, "rights", rows.length, "rescope", rescope.length, "routes", routes.length);
process.exit(0);
