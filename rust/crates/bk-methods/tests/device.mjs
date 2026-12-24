// The goldens of a call from a paired device: what runs, with which arguments, as which person, and what is refused first.
// The JavaScript's own deviceCall runs against a workspace made up here; every handler and every workspace call it makes is written down.
import { BUILTIN_ROLES } from "../../../../mobile/link-host/team.mjs";
import { MEMBER_CATALOG_ADD, REMOTE_METHODS } from "../../../../mobile/link-host/methods.mjs";
import { deviceCall } from "../../../../desktop/desktop/device-call.mjs";
import { readFileSync } from "node:fs";

const clone = (v) => JSON.parse(JSON.stringify(v));
const wfNode = (credentials) => ({ id: "n1", type: "prompt", config: credentials === undefined ? {} : { credentials } });
const wfChat = { id: "c1", messages: [{ role: "bot", text: "?" }, { answer: { requestId: "r1" }, text: "yes" }] };

/** The made-up computer every call is made against. */
export const WORLD = {
  team: {
    name: "Studio",
    roles: clone(BUILTIN_ROLES),
    groups: [
      { id: "g_everyone", name: "Everyone", roleId: "r_guest" },
      { id: "g_collab", name: "Collaborators", roleId: "r_collab" },
      { id: "g_admin", name: "Admins", roleId: "r_admin" },
    ],
    members: [
      { id: "m1", name: "Mia", groupId: "g_collab", joinedAt: 1, deviceIds: ["dev1"] },
      { id: "m2", name: "Max", groupId: "g_everyone", joinedAt: 2, deviceIds: [] },
      { id: "m3", name: "Eli", groupId: "g_admin", joinedAt: 3, deviceIds: [] },
    ],
    invites: [], requests: [], chats: { id1: ["m1"], c1: ["m1"] }, views: {}, spaces: {},
  },
  bots: [{ id: "id1", name: "Ada" }, { id: "bot1", name: "Bo" }],
  projects: [{ id: "id1", name: "Alpha" }, { id: "proj1", name: "Beta" }],
  tasks: [
    { id: "id1", title: "Review me", status: "review", createdBy: "owner" },
    { id: "t2", title: "Reviewed by a bot", status: "review", reviewerBotId: "bot1", createdBy: "owner" },
    { id: "t3", title: "Mine", status: "later", createdBy: "m1", assignee: { kind: "person", id: "m1" } },
    { id: "t4", title: "Theirs", status: "doing", createdBy: "m2", assignee: { kind: "person", id: "m2" } },
  ],
  chats: [{ id: "id1", messages: [] }, wfChat, { id: "c2", messages: [] }, { id: "chan1", botId: "id1", botIds: ["id1"], createdBy: "m1", topicChannel: { purpose: "" }, messages: [] }],
  skills: { scripts: { "daily-brief": {} } },
  workflows: [
    { id: "id1", name: "Plain", nodes: [wfNode()] },
    { id: "wf_creds", name: "With credentials", nodes: [wfNode(["cred1"])] },
    { id: "wf_empty", name: "Empty list", nodes: [wfNode([])] },
    { id: "wf_ext", name: "External", nodes: [{ id: "n2", config: { allowExternalCredentials: true } }] },
  ],
  runs: [{ id: "id1", workflowId: "id1" }, { id: "run_creds", workflowId: "wf_creds" }, { id: "run_gone", workflowId: "wf_gone" }],
  servers: [{ id: "id1", person: "m1" }, { id: "srv_owner", person: "owner" }, { id: "srv_other", person: "m2" }],
  interactions: [{ id: "r1", chatId: "c1" }, { id: "r2", chatId: "c_none" }],
  bundles: { id1: { routines: [{ id: "rt1", name: "Daily" }], skills: [] }, bot1: { routines: [], skills: ["s1"] } },
  folders: { home: "/home/u", platform: "darwin", root: { name: "Home", path: "/home/u" } },
};

/** Who calls, and from what. */
export const DEVICE_CONTEXTS = {
  owner: { principal: { kind: "owner" }, deviceKind: "phone" },
  desktop: { principal: { kind: "owner" }, deviceKind: "desktop", resumeDevice: "dev9" },
  m1: { principal: { kind: "member", memberId: "m1", name: "Mia" }, deviceKind: "phone" },
  m2: { principal: { kind: "member", memberId: "m2", name: "Max" }, deviceKind: "phone", resumeDevice: "dev8" },
  m3: { principal: { kind: "member", memberId: "m3", name: "Eli" }, deviceKind: "desktop" },
  nameless: { principal: { kind: "member", memberId: "m1" }, deviceKind: "phone" },
  ownerid: { principal: { kind: "member", memberId: "owner", name: "Imposter" }, deviceKind: "phone" },
  nobody: { principal: undefined, deviceKind: "phone" },
  gadget: { principal: { kind: "owner" }, deviceKind: "gadget", gadget: true },
  memberGadget: { principal: { kind: "member", memberId: "m1", name: "Mia" }, deviceKind: "gadget", gadget: true },
  browser: { principal: { kind: "owner" }, deviceKind: "browser", browser: true },
};
export const DEVICE_CONTEXT_NAMES = Object.keys(DEVICE_CONTEXTS);

const folders = {
  home: WORLD.folders.home,
  platform: WORLD.folders.platform,
  allowed: async (path) => {
    if (typeof path !== "string" || !path.startsWith("/home/u") || path.includes("/.")) throw new Error("That folder can't be chosen.");
    return { path, root: WORLD.folders.root };
  },
};

/** One call, run for real against a fresh copy of the made-up computer; what it did, or what refused it. */
export async function deviceRun(method, args, contextName) {
  const world = clone(WORLD);
  const trace = [];
  // What was passed, as JSON writes it: a missing argument is null, a missing field is not there.
  const log = (op, ...parts) => { trace.push([op, ...JSON.parse(JSON.stringify(parts))]); };
  const answer = (op) => (op === "createGroupChat" ? "c2" : { ok: op });
  const handlers = new Proxy({}, { get: (_, name) => (...a) => { log("h:" + name, ...a); return answer(name); } });
  const task = (id) => world.tasks.find((t) => t.id === id);
  const workspace = {
    state: { bots: world.bots, projects: world.projects, tasks: world.tasks, chats: world.chats, skills: world.skills, team: world.team },
    teamOf: () => world.team,
    interactions: { snapshot: () => world.interactions },
    workflows: {
      all: world.workflows, runs: world.runs, getRun: (id) => world.runs.find((r) => r.id === id),
      runManual: (...a) => (log("workflows.runManual", ...a), answer("run")), retryRun: (...a) => (log("workflows.retryRun", ...a), answer("retry")),
      replayLastGithubEvent: (...a) => (log("workflows.replayLastGithubEvent", ...a), answer("replay")), create: (...a) => (log("workflows.create", ...a), answer("create")),
      update: (...a) => (log("workflows.update", ...a), answer("update")),
    },
    integrations: { servers: world.servers },
    tasks: { get: task, save: (...a) => (log("tasks.save", ...a), answer("save")), move: (...a) => (log("tasks.move", ...a), answer("move")) },
    bot: (id) => world.bots.find((b) => b.id === id),
    bundleForBot: (bot) => (bot ? world.bundles[bot.id] : undefined),
    forkChat: (...a) => (log("forkChat", ...a), answer("fork")),
    createChat: (...a) => (log("createChat", ...a), answer("create")),
    createTopicChannel: (...a) => (log("createTopicChannel", ...a), answer("channel")),
    mentions: { candidates: (...a) => (log("mentions.candidates", ...a), answer("mentions")) },
    panels: { routines: { createWithModel: (...a) => (log("panels.routines.createWithModel", ...a), answer("c")), updateWithModel: (...a) => (log("panels.routines.updateWithModel", ...a), answer("u")), duplicate: (...a) => (log("panels.routines.duplicate", ...a), answer("d")) } },
    save: () => log("save"),
  };
  const call = deviceCall({ workspace, handlers, folders });
  const context = clone(DEVICE_CONTEXTS[contextName]);
  const started = clone(world.chats);
  try {
    const result = await call(method, JSON.parse(JSON.stringify(args)), context);
    const out = { t: trace, r: JSON.parse(JSON.stringify(result ?? null)) };
    // Only the chats the call changed.
    const changed = world.chats.filter((chat, at) => JSON.stringify(chat) !== JSON.stringify(started[at]));
    if (changed.length) out.c = changed;
    return out;
  } catch (error) {
    return { t: trace, e: String(error?.message ?? error) };
  }
}

/** The table of calls made as a person, read from the source: the Rust one must be the same. */
export function forAPerson() {
  const text = readFileSync(new URL("../../../../desktop/desktop/device-call.mjs", import.meta.url), "utf8");
  const body = /const FOR_A_PERSON = (\{[\s\S]*?\n\});/.exec(text)[1];
  return new Function(`return (${body});`)();
}

const EXTRA = [
  // A message, and who it is from.
  ["send", ["c1", "hi", { from: { kind: "agent", agentId: "ag1", name: "Bot" } }]],
  ["send", ["c1", "hi", { from: { kind: "agent", agentId: "id1", name: "Bot" } }]],
  ["send", ["c1", "hi", { from: { kind: "agent", agentId: "ag1" } }]],
  ["send", ["c1", "hi", { from: { kind: "person", id: "x" }, allowScript: false, author: { memberId: "m9" } }]],
  ["send", ["c1", "hi", { allowScript: false, agentOrigin: "x", routerPolicy: "y", dispatchModel: "z", hookChain: 1, handoffFrom: 2, model: "m", attachments: [{ path: "/uploads/dev1/a.png" }] }]],
  ["send", ["c1", "hi", []]],
  ["send", ["c1", "hi", { author: { memberId: "m9", name: "Fake" } }]],
  ["send", ["c1", "hi"]],
  ["send", ["c1", "hi", { mentions: [{ path: "/a" }] }, "extra", 5]],
  ["retry", ["c1"]], ["retry", ["c1", { allowScript: false }]], ["compact", ["c1"]], ["compact", ["c1", { x: 1 }]],
  ["respond", ["r1", "yes"]], ["respond", ["r1", "yes", "extra"]], ["respond", ["r2", "yes"]], ["respond", ["gone", "yes"]], ["respond", ["r1"]],
  ["startProjectThread", ["proj1", { prompt: "go", from: { kind: "agent", agentId: "ag1", name: "Bot" } }]],
  ["startProjectThread", ["proj1", { prompt: "go", author: "x", turn: 1, topic: "t", agentOrigin: "y", handoffFrom: "z" }]],
  ["startProjectJob", ["proj1", "not an object"]], ["startProjectJob", ["proj1", [1]]],
  // Who may do what.
  ["previewOrchestration", [{ rules: [] }]], ["setPreferences", [{ orchestrationRules: [] }]], ["setPreferences", [{ theme: "dark" }]], ["setPreferences", ["orchestrationRules"]], ["setPreferences", []],
  ["setModel", ["avatar", "m"]], ["setModel", ["chat", "m"]], ["setModel", []],
  ["chat.a2uiAction", ["c1", { name: " payment_wallet ", surfaceId: "s" }]], ["chat.a2uiAction", ["c1", { name: "other", surfaceId: "s" }]], ["chat.a2uiAction", ["c1", null]],
  ["chat.cardAction", ["c1", "m1", "a2ui", {}]], ["chat.cardAction", ["c1", "m1", "other", {}]],
  ["market.recipeUninstall", ["local/x"]], ["market.recipeUninstall", ["acme/x"]], ["market.recipeUninstall", [5]],
  ["inboxTodos", [{ limit: 5 }]], ["inboxTodos", [{ limit: 5 }, "x"]], ["inboxTodos", []],
  // A member's own routes.
  ["saveTask", [{ title: "A", status: "doing", id: "t3" }]], ["saveTask", [{ title: "A" }]], ["saveTask", ["text"]], ["saveTask", []],
  ["moveTask", ["id1", "done", { note: "ok" }]], ["moveTask", ["t2", "done"]], ["moveTask", ["t3", "doing"]], ["moveTask", ["t4", "doing"]], ["moveTask", ["nope", "doing"]], ["moveTask", []],
  ["workflowCreate", [{ name: "W", nodes: [wfNode(["c"])] }]], ["workflowCreate", [{ name: "W", nodes: [wfNode([])] }]], ["workflowCreate", [{ name: "W", nodes: [wfNode()] }]], ["workflowCreate", [{ name: "W", nodes: [{ config: { allowExternalCredentials: true } }] }]], ["workflowCreate", [{ name: "W", nodes: "x" }]], ["workflowCreate", [{ name: "W", nodes: {} }]], ["workflowCreate", [{ name: "W", nodes: null }]], ["workflowCreate", [{ name: "W", nodes: 5 }]], ["workflowCreate", ["text"]], ["workflowCreate", [null]], ["workflowUpdate", ["id1", { nodes: "x" }]], ["workflowUpdate", ["id1", { nodes: {} }]], ["workflowUpdate", ["id1", { nodes: null }]], ["workflowUpdate", ["id1", null]],
  ["workflowUpdate", ["wf_creds", { name: "x" }]], ["workflowUpdate", ["id1", { nodes: [wfNode(["c"])] }]], ["workflowUpdate", ["wf_creds", { nodes: [wfNode()] }]], ["workflowUpdate", ["id1", { name: "x" }]], ["workflowUpdate", ["nope", { name: "x" }]],
  ["workflowRun", ["wf_creds"]], ["workflowRun", ["id1", { input: "x" }]], ["workflowRun", ["id1", null]], ["workflowRun", ["wf_ext"]], ["workflowRun", ["wf_empty", { a: 1, triggeredBy: "someone" }]],
  ["workflowRetryRun", ["id1", "n1", { allowUncertainRetry: true }]], ["workflowRetryRun", ["id1", "n1", { allowUncertainRetry: false }]], ["workflowRetryRun", ["run_creds"]], ["workflowRetryRun", ["run_gone"]], ["workflowRetryRun", ["id1"]], ["workflowRetryRun", ["id1", null]],
  ["workflowGithubReplayLast", ["wf_creds"]], ["workflowGithubReplayLast", ["id1", "d1"]], ["workflowGithubReplayLast", ["id1"]],
  ["setMcpServerEnabled", ["id1", true]], ["setMcpServerEnabled", ["srv_owner", true]], ["setMcpServerEnabled", ["srv_other", true]], ["removeMcpServer", ["id1"]], ["signOutMcpServer", ["nope"]], ["testMcpServer", ["srv_owner"]],
  ["removeSkill", ["daily-brief"]], ["removeSkill", ["other"]], ["setSkillEnabled", ["daily-brief", false]], ["skills.upload", [{ replace: ["daily-brief"], files: [] }]], ["skills.upload", [{ replace: ["x"], files: [] }]], ["skills.upload", [{ replace: "daily-brief" }]],
  ["addBot", [{ name: "N", bundle: { routines: [{ id: "r" }] } }]], ["addBot", [{ name: "N", bundle: null }]], ["addBot", [{ name: "N", bundle: {} }]], ["addBot", [{ name: "N" }]], ["duplicateBot", ["id1"]], ["duplicateBot", ["bot1"]], ["duplicateBot", ["nope"]],
  ["catalog", ["a", "b", "c"]], ["catalog", []],
  ["forkChat", ["id1", 3]], ["createChat", ["id1"]], ["createChat", []], ["mentionables", ["id1", "x"]], ["createGroupChat", [["id1"], "T"]], ["createTopicChannel", [["id1"], "T", "P", "x"]], ["createTopicChannel", [["id1", "bot1"], "T"]], ["createTopicChannel", ["id1"]], ["updateTopicChannel", ["id1", ["id1"], "T", "P"]], ["updateTopicChannel", ["chan1", ["id1"], "T", "P"]], ["updateTopicChannel", ["chan1", ["bot1"], "T"]], ["updateTopicChannel", ["c1", ["id1"], "T", "P", "x"]], ["updateTopicChannel", ["c2", ["bot1"], "T"]], ["updateTopicChannel", ["nope", ["id1"], "T", "P"]], ["stop", ["c1"]], ["stop", [{ chatId: "c1", clientMessageId: "m1" }]], ["stop", [{ chatId: "nope", clientMessageId: "m1" }]], ["createRoutine", [{ name: "R" }]], ["createRoutine", []], ["updateRoutine", ["rt1", { name: "R" }]], ["updateRoutine", ["rt1"]], ["duplicateRoutine", ["rt1", "n"]],
  ["artifacts.resolve", [["a"]]], ["artifacts.read", ["a/b", "v1"]], ["artifacts.thumbnail", ["a/b", "v1"]], ["projectArtifacts", ["proj1"]], ["wikiTree", []], ["wikiPage", ["a.md"]], ["saveWikiPage", ["a.md", "text"]],
  ["addTodo", ["proj1", { text: "x" }]], ["updateTodo", ["proj1", "t", {}]], ["deleteTodo", ["proj1", "t"]], ["moveTodo", ["proj1", "t", 1]],
  ["recordVoiceLine", ["c1", "user", "hello", 1000, "x"]], ["recordVoiceLine", ["c1", "user"]],
  ["exportChatText", ["id1", "md"]], ["spaces.read", ["s1"]], ["spaces.patchState", ["p1", { a: 1 }, 2, "extra"]], ["feedBrief", []], ["feedBrief", ["x"]], ["goalRead", ["g1"]], ["mcpApps.callTool", ["a", "b"]],
  [MEMBER_CATALOG_ADD, [{ id: "x" }, "y"]], ["mcpCatalog.add", [{ id: "x" }, "y"]], ["mcpCatalog.list", []], ["mcpCatalog.addMail", [{ a: 1 }]],
  // Folders.
  ["plugins.addFolder", ["/home/u/code"]], ["plugins.addFolder", ["/etc"]], ["plugins.addFolder", ["/home/u/.ssh"]], ["plugins.addFolder", [5]], ["plugins.addMarketplace", ["/home/u/m"]], ["plugins.addMarketplace", ["https://example.com/m"]], ["plugins.addMarketplace", ["/etc/m"]],
  ["editProjectFolder", ["proj1", "add", "/home/u/p"]], ["editProjectFolder", ["proj1", "add", "/root"]], ["editProjectFolder", ["proj1", "remove", "/root"]],
  ["cloneProjectRepository", ["acme/app", "/home/u/code"]], ["cloneProjectRepository", ["acme/app"]], ["cloneProjectRepository", ["acme/app", ""]], ["cloneProjectRepository", ["https://github.com/acme/app.git", "/home/u"]], ["cloneProjectRepository", ["acme/.git", "/home/u"]], ["cloneProjectRepository", ["acme/app", "/home/u", "x", "y"]], ["cloneProjectRepository", ["acme/Library", "/home/u"]], ["cloneProjectRepository", ["acme/library", "/home/u"]], ["cloneProjectRepository", ["acme/library", "/home/u/code"]], ["cloneProjectRepository", [5]], ["cloneProjectRepository", ["acme/app", "/etc"]],
  ["updateProject", ["proj1", { folder: "/home/u/p", name: "x" }, "extra"]], ["updateProject", ["proj1", { folder: "/etc" }]], ["updateProject", ["proj1", { name: "x" }]], ["updateProject", ["proj1", { folder: "" }]], ["updateProject", ["proj1"]],
  ["createProject", [{ folder: "/home/u/p", name: "P" }, 1]], ["createProject", [{ folder: "/etc" }]], ["createProject", [{ name: "P" }]], ["createProject", []],
];

/** Every call, in every context: the checked arguments of a call are what the link hands to the app. One row for a call, with its answer in each context (0 when it is the one before's). */
export async function generate(goods) {
  const jobs = [];
  // A call the search found arguments for is made by the owner and a member; the hand-made ones by everyone.
  const SOME = ["owner", "m1"];
  for (const method of [...REMOTE_METHODS, MEMBER_CATALOG_ADD]) if (goods[method]) jobs.push([method, goods[method], SOME]);
  for (const [method, args] of EXTRA) jobs.push([method, args, DEVICE_CONTEXT_NAMES]);
  const rows = [];
  for (const [method, args, names] of jobs) {
    let previous = null;
    const outs = [];
    for (const name of names) {
      const out = await deviceRun(method, args, name);
      outs.push(previous !== null && JSON.stringify(previous) === JSON.stringify(out) ? 0 : out);
      previous = out;
    }
    rows.push([method, args, outs, ...(names === DEVICE_CONTEXT_NAMES ? [] : [names.map((name) => DEVICE_CONTEXT_NAMES.indexOf(name))])]);
  }
  return rows;
}
