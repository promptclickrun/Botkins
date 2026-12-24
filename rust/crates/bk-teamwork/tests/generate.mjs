// Writes tests/golden/*.json from the JavaScript host, so the Rust crate is held to its answers.
// Run it again when the JS modules change:  node tests/generate.mjs
// Each case in child_work.json is a state (`input`) with what `childWorkList` and `childWorkDetail`
// of desktop/child-work.mjs say of it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "../../../../desktop/test/starter.mjs";
import { fakeClient } from "../../../../desktop/test/fake-copilot.mjs";
import { CHILD_WORK_KEEP, CHILD_WORK_KEEP_MS, childWorkDetail, childWorkList } from "../../../../desktop/desktop/child-work.mjs";
import { helperSessionId, scopedSessionId } from "../../../../desktop/desktop/teamwork.mjs";
import { HostDispatch } from "../../../../desktop/desktop/host-dispatch.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const golden = join(here, "golden");
mkdirSync(golden, { recursive: true });
const NOW = 1_700_000_000_000;
const dirs = [];
const workspace = () => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-gen-"));
  dirs.push(dir);
  return new Workspace(join(dir, "data"), fakeClient().client, () => {});
};
const workspaceOnce = () => workspace();
const copy = (value) => JSON.parse(JSON.stringify(value));

/** Runs one scenario: `build` puts the state in `ws`; every id in `ids` is opened in each chat. */
function scenario(name, build, ids = []) {
  const ws = workspace();
  const chats = build(ws);
  const input = copy({ bots: ws.state.bots, chats: ws.state.chats, runs: ws.state.runs, tasks: ws.state.tasks ?? [], settings: ws.state.settings });
  const list = copy(childWorkList(ws, NOW));
  const details = [];
  for (const chat of ws.state.chats) {
    for (const id of [...ids, ...list.map((row) => row.id)]) details.push({ chatId: chat.id, id, detail: copy(childWorkDetail(ws, chat.id, id) ?? null) });
  }
  void chats;
  return { name, now: NOW, input, list, details };
}

const cases = [];

cases.push(scenario("detail projects effort, reasoning, step metadata and helper messages", (ws) => {
  const chatId = ws.createChat("pip");
  const chat = ws.state.chats.find((c) => c.id === chatId);
  chat.helpers = { scout: { messages: [{ role: "user", text: "Message from Pip:\nCheck the build", time: NOW - 1500 }, { role: "assistant", text: "Build is green", time: NOW - 500 }] } };
  ws.state.runs.unshift({
    id: "r-detail", chatId, time: NOW - 2000, status: "Working",
    agents: [
      { id: "sub-1", childWork: true, name: "Code reviewer", model: "openai/gpt-5.3-codex", reasoningEffort: "high", prompt: "Review the diff", status: "Running", started: NOW - 2000,
        reasoning: [{ id: "r1", text: "Checking edge cases in child-work.mjs", started: NOW - 1800, finished: NOW - 1700 }] },
      { id: "tm-1", childWork: true, name: "Scout", model: "anthropic/claude-sonnet-4-6", prompt: "Check the build", status: "Done", started: NOW - 1600, finished: NOW - 400 },
    ],
    steps: [{ id: "st-1", agentId: "sub-1", name: "read", label: "Read desktop/desktop/child-work.mjs", status: "Done", started: NOW - 1900, finished: NOW - 1850, input: "{\"path\":\"child-work.mjs\"}", output: "ok" }],
    teamwork: [{ id: "tm-1", botId: "scout", message: "Check the build", reply: "Build is green", status: "answered", started: NOW - 1600, finished: NOW - 400,
      steps: [{ id: "ts-1", name: "bash", label: "Run tests", status: "Done", started: NOW - 1200, finished: NOW - 600, output: "pass" }] }],
  });
}, ["nope"]));

cases.push(scenario("running rows first; finished ones stay a day and at most CHILD_WORK_KEEP", (ws) => {
  const chatId = ws.createChat("pip");
  const now = NOW;
  const agent = (id, status, finished) => ({ id, name: id, status, started: finished - 1000, ...(status !== "Running" && { finished }) });
  const many = Array.from({ length: CHILD_WORK_KEEP + 5 }, (_, i) => agent("done-" + i, "Done", now - 1000 - i));
  ws.state.runs.unshift(
    { id: "old", chatId, time: now - 2 * CHILD_WORK_KEEP_MS, finished: now - 2 * CHILD_WORK_KEEP_MS, status: "Done", agents: [agent("ancient", "Done", now - 2 * CHILD_WORK_KEEP_MS)] },
    { id: "recent", chatId, time: now - 5000, status: "Done", agents: many },
    { id: "live", chatId, time: now - 2 * CHILD_WORK_KEEP_MS, status: "Working", agents: [agent("busy", "Running", now - 3000)] },
  );
}));

cases.push(scenario("teammate messages stay with their ask", (ws) => {
  const chatId = ws.createChat("pip");
  const now = NOW;
  const chat = ws.state.chats.find((c) => c.id === chatId);
  chat.helpers = { scout: { messages: [
    { role: "user", text: "Ask 1 prompt", time: now - 5000, askId: "tm-1" }, { role: "assistant", text: "Ask 1 reply", time: now - 4500, askId: "tm-1" },
    { role: "user", text: "Ask 2 prompt", time: now - 3000, askId: "tm-2" }, { role: "assistant", text: "Ask 2 reply", time: now - 2500, askId: "tm-2" } ] } };
  ws.state.runs.unshift({
    id: "r-iso", chatId, time: now - 6000, status: "Done",
    agents: [
      { id: "tm-1", childWork: true, name: "Scout", status: "Done", started: now - 5000, finished: now - 4400 },
      { id: "tm-2", childWork: true, name: "Scout", status: "Done", started: now - 3000, finished: now - 2400 },
      { id: "tm-fresh", childWork: true, name: "Scout", status: "Done", started: now - 2000, finished: now - 1500 },
      { id: "tm-proj", childWork: true, name: "Scout", status: "Done", started: now - 1400, finished: now - 1000 },
    ],
    teamwork: [
      { id: "tm-1", botId: "scout", message: "Ask 1", reply: "Ask 1 reply", status: "answered", started: now - 5000, finished: now - 4400 },
      { id: "tm-2", botId: "scout", message: "Ask 2", reply: "Ask 2 reply", status: "answered", started: now - 3000, finished: now - 2400 },
      { id: "tm-fresh", botId: "scout", session: "fresh", message: "Fresh ask", reply: "Fresh reply", status: "answered", started: now - 2000, finished: now - 1500,
        messages: [{ role: "user", text: "Fresh ask", time: now - 2000 }, { role: "assistant", text: "Fresh reply", time: now - 1500 }] },
      { id: "tm-proj", botId: "scout", session: "project", message: "Project ask", reply: "Project reply", status: "answered", started: now - 1400, finished: now - 1000 },
    ],
  });
}));

cases.push(scenario("Main chat forks: only the active fork's workers", (ws) => {
  const chatId = ws.createChat("pip");
  const chat = ws.state.chats.find((c) => c.id === chatId);
  chat.main = true;
  chat.activeFork = "fork-b";
  ws.state.runs.unshift(
    { id: "run-fork-a", chatId, forkId: "fork-a", time: NOW - 5000, status: "Done", agents: [{ id: "w-fork-a", childWork: true, name: "Fork A worker", status: "Done", started: NOW - 5000, finished: NOW - 4000 }] },
    { id: "run-fork-b", chatId, forkId: "fork-b", time: NOW - 2000, status: "Done", agents: [{ id: "w-fork-b", childWork: true, name: "Fork B worker", status: "Done", started: NOW - 2000, finished: NOW - 1000 }] },
  );
}, ["w-fork-a"]));

cases.push(scenario("Router pre-work rolls up into the parent row", (ws) => {
  const chatId = ws.createChat("pip");
  const now = NOW;
  ws.state.runs.unshift({
    id: "run-rollup", chatId, time: now - 5000, status: "Working",
    agents: [
      { id: "sub-parent", childWork: true, name: "Voice lookup controls", status: "Running", model: "codex/gpt-6.2-astra", started: now - 5000 },
      { id: "sub-draft", childWork: true, parentAgentId: "sub-parent", name: "Router · Draft", status: "Done", model: "codex/gpt-6.2-sol", started: now - 4900, finished: now - 2000, reasoning: [{ id: "r", text: "Reading voice.ts", started: now - 4600 }] },
      { id: "sub-rev1", childWork: true, parentAgentId: "sub-parent", name: "Router · Review 1", status: "Running", model: "claude/fable", started: now - 1900, reasoning: [{ id: "r", text: "Checking cancellation", started: now - 1600 }] },
    ],
    steps: [
      { id: "s1", agentId: "sub-draft", name: "read", label: "read voice.ts", status: "Done", started: now - 4500, finished: now - 4400 },
      { id: "s2", agentId: "sub-rev1", name: "grep", label: "grep cancelVoice", status: "Running", started: now - 1500 },
    ],
  });
}));

cases.push(scenario("task handoffs: waiting at a gate, done when merged, never running after work ended", (ws) => {
  const chatId = ws.createChat("pip");
  const now = NOW;
  const make = (title, patch) => { const id = ws.tasks.save({ title, botId: "scout", status: "later" }); Object.assign(ws.tasks.get(id), patch); return id; };
  const ship = make("Ship autonomous pipeline", { status: "review", gate: { stageId: "ship", kind: "merged", waitingOn: [{ kind: "person", id: "owner" }], since: now - 3600_000, reason: "bring_in" } });
  const spec = make("Approve spec", { status: "review", gate: { stageId: "spec", kind: "person_approval", waitingOn: [{ kind: "person", id: "owner" }], since: now - 1000, reason: "person_approval" } });
  const merged = make("Already merged PR", { status: "review", prUrl: "https://github.com/acme/app/pull/44", mergeCommit: "deadbeef44", updatedAt: now - 500 });
  const endedChat = ws.createChat("scout");
  const ended = make("Ended working task", { status: "working", chatId: endedChat, runId: "r-ended-task" });
  ws.state.runs.unshift({ id: "r-ended-task", chatId: endedChat, time: now - 10_000, finished: now - 2_000, status: "Completed", steps: [{ id: "st-1", name: "shell", label: "Ran tests", status: "Done", started: now - 9_000, finished: now - 3_000 }] });
  const title = (id) => ws.tasks.get(id).title;
  ws.state.runs.unshift({
    id: "r-handoffs", chatId, time: now - 20_000, finished: now - 15_000, status: "Completed",
    agents: [{ id: "stale-sub", childWork: true, name: "Stale subagent", status: "Running", started: now - 19_000 }],
    taskHandoffs: [
      { id: "h-ship", taskId: ship, botId: "scout", fromBotId: "pip", title: title(ship), status: "review", started: now - 18_000 },
      { id: "h-spec", taskId: spec, botId: "scout", fromBotId: "pip", title: title(spec), status: "review", started: now - 17_000 },
      { id: "h-merged", taskId: merged, botId: "scout", fromBotId: "pip", title: title(merged), status: "review", started: now - 16_000 },
      { id: "h-ended", taskId: ended, botId: "scout", fromBotId: "pip", title: title(ended), status: "working", started: now - 15_000 },
    ],
  });
}));

writeFileSync(join(golden, "child_work.json"), JSON.stringify(cases) + "\n");

// Names of the sessions a teammate keeps, which the files of earlier versions already hold.
const ids = [];
for (const chat of [{ id: "c1" }, { id: "c1", sessionId: "s9" }]) for (const bot of ["scout", "a b"]) ids.push({ chat, bot, id: helperSessionId(chat, bot) });
const scoped = [];
for (const kind of ["task", "epic", "project"]) for (const id of ["t1", "x-y"]) scoped.push({ kind, id, bot: "scout", name: scopedSessionId(kind, id, "scout") });
writeFileSync(join(golden, "sessions.json"), JSON.stringify({ helper: ids, scoped }) + "\n");


// Requests from another computer: what each call answers or refuses with, and the receipts after.
{
  const bots = [
    { id: "scout", name: "Scout", role: "Research partner" },
    { id: "patch", name: "Patch", role: "Coding companion", teamwork: false },
    { id: "ghost", name: "Ghost", hidden: true },
    { id: "kid", name: "Kid", createdBy: "member-1" },
  ];
  const ws = { state: { settings: {}, bots, chats: [] }, save() {}, closing: false };
  // The work itself needs a whole host: a request here only has to be taken in.
  class Taken extends HostDispatch { start() {} }
  const dispatch = new Taken(ws);
  const peer = { profileId: "p", serverId: "s1", serverKey: "k1", targetId: "t1", targetKey: "k2", name: "Laptop" };
  const A = "0a1b2c3d-0000-4000-8000-000000000001", B = "0a1b2c3d-0000-4000-8000-000000000002", C = "0a1b2c3d-0000-4000-8000-000000000003", D = "0a1b2c3d-0000-4000-8000-000000000004";
  const submit = (id, extra = {}) => ({ id, sourceBotId: "pip", targetBotId: "scout", sourceBotName: "Pip", message: "Find sources", createdAt: { $now: 0 }, ...extra });
  const steps = [
    ["list", {}],
    ["list", { id: "ignored" }],
    ["status", {}],
    ["status", { id: "not-a-uuid" }],
    ["frobnicate", { id: A }],
    ["status", { id: A }],
    ["cancel", { id: A }],
    ["status", { id: A }],
    ["submit", submit(A)],
    ["submit", submit(B, { sourceBotId: "" })],
    ["submit", submit(B, { sourceBotName: "A\u0001B" })],
    ["submit", submit(B, { sourceBotName: "x".repeat(257) })],
    ["submit", submit(B, { message: "   " })],
    ["submit", submit(B, { message: "x".repeat(16001) })],
    ["submit", submit(B, { message: 5 })],
    ["submit", submit(B, { createdAt: 1.5 })],
    ["submit", submit(B, { createdAt: "now" })],
    ["submit", submit(B, { createdAt: { $now: -8 * 86400000 } })],
    ["submit", submit(B, { createdAt: { $now: 600000 } })],
    ["submit", submit(B, { hops: 0 })],
    ["submit", submit(B, { hops: 3 })],
    ["submit", submit(B, { hops: 1.5 })],
    ["submit", submit(B, { hops: null })],
    ["submit", submit(B, { targetBotId: "patch" })],
    ["submit", submit(B, { targetBotId: "ghost" })],
    ["submit", submit(B, { targetBotId: "kid" })],
    ["submit", submit(B, { targetBotId: "nobody" })],
    ["submit", submit(B)],
    ["submit", submit(B)],
    ["submit", submit(B, { message: "Another" })],
    ["submit", submit(C, { hops: 2 })],
    ["status", { id: B }],
    ["status", { id: B, waitMs: 5 }],
    ["cancel", { id: B }],
    ["cancel", { id: B }],
    ["status", { id: B }],
    ["submit", submit(B)],
  ];
  const now = Date.now();
  const fill = (value) => (value && typeof value === "object" && "$now" in value ? now + value.$now : value);
  const results = [];
  for (const [operation, payload] of steps) {
    const real = Object.fromEntries(Object.entries(payload).map(([key, item]) => [key, fill(item)]));
    let said;
    try { said = { ok: await dispatch.receive(peer, operation, real) }; } catch (error) { said = { err: error.message }; }
    results.push({ operation, payload, said });
  }
  // A different computer with the same request id has its own receipt.
  const other = { ...peer, serverId: "s2" };
  const own = [];
  for (const [operation, payload] of [["status", { id: B }], ["submit", submit(B)], ["status", { id: B }]]) {
    try { own.push({ operation, payload, said: { ok: await dispatch.receive(other, operation, { ...payload, createdAt: fill(payload.createdAt) }) } }); } catch (error) { own.push({ operation, payload, said: { err: error.message } }); }
  }
  const receipts = dispatch.records.map(({ id, host, status, error, fingerprint, targetBotId }) => ({ id, host, status, error, targetBotId, hasFingerprint: !!fingerprint }));
  ws.closing = true;
  let closing;
  try { await dispatch.receive(peer, "list", {}); } catch (error) { closing = error.message; }
  // What a restart does to the receipts.
  const kept = new HostDispatch({ ...ws, state: ws.state }, { records: [
    { id: "a", status: "pending", scope: {}, message: "m" }, { id: "b", status: "working", message: "m" }, { id: "c", status: "answered", reply: "r", scope: 1 }, { nope: 1 }, null, { id: 5 },
  ] }).records;
  writeFileSync(join(golden, "dispatch.json"), JSON.stringify({ bots, results, own, receipts, closing, kept }) + "\n");
  console.log(results.length + own.length, "dispatch calls");
}

// What a bot is told about its team and subagents, and the tools it gets with them.
{
  const cases = [];
  const shape = (tools) => copy(tools.map(({ name, description, parameters }) => ({ name, description, parameters })));
  const add = (name, build) => {
    const ws = workspace();
    const { chat, bot } = build(ws);
    const run = { id: "r", chatId: chat.id, botId: bot.id, status: "Working", time: NOW };
    cases.push({
      name,
      input: copy({ bots: ws.state.bots, chats: ws.state.chats, runs: [run], tasks: [], settings: ws.state.settings }),
      chat: chat.id, bot: bot.id,
      brief: ws.teamwork.brief(bot, chat),
      tools: shape(ws.teamwork.tools(bot, chat, { id: "r" }, {})),
      subagentBrief: ws.subagents.brief(chat, run),
      subagentTools: shape(ws.subagents.tools(bot, chat, { id: "r" }, {})),
    });
  };
  add("a bot with a team", (ws) => ({ bot: ws.bot("pip"), chat: ws.chat(ws.createChat("pip")) }));
  add("a bot kept out and one hidden", (ws) => {
    ws.agents.setBotFlags("patch", { teamwork: false });
    ws.agents.setBotFlags("scout", { hidden: true });
    return { bot: ws.bot("pip"), chat: ws.chat(ws.createChat("pip")) };
  });
  add("teamwork off", (ws) => { ws.setPreferences({ teamwork: false }); return { bot: ws.bot("pip"), chat: ws.chat(ws.createChat("pip")) }; });
  add("a helper chat", (ws) => { const chat = ws.chat(ws.createChat("pip")); chat.helper = true; return { bot: ws.bot("pip"), chat }; });
  add("a group chat", (ws) => ({ bot: ws.bot("pip"), chat: ws.chat(ws.createGroupChat(["pip", "scout"])) }));
  writeFileSync(join(golden, "briefs.json"), JSON.stringify({ note: new (workspaceOnce().teamwork.constructor)({ state: { settings: {}, bots: [] } }).helperNote(), cases }) + "\n");
  console.log(cases.length, "brief cases");
}

for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
console.log(cases.length, "child-work cases");
