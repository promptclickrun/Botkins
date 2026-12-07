// The workspace's list of subagents and teammate workers ("child-work-v1"): what each row says,
// how long a finished one stays, what the Link sends a member, and the capability.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir, tick } from "./fake-copilot.mjs";
import { CHILD_WORK_KEEP, CHILD_WORK_KEEP_MS, childWorkList } from "../desktop/child-work.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { filterParts, ownerParts } from "../desktop/link/team.mjs";
import { CAPABILITIES, linkCapabilities } from "../desktop/runtime.mjs";

function setup(t, reply) {
  const fake = fakeClient(reply);
  const ws = new Workspace(join(tempDir(t), "data"), fake.client, () => {});
  return { ws, ...fake };
}

test("a running subagent is a row with its label, model, status and latest step; Open shows its task and steps", async (t) => {
  const child = Promise.withResolvers();
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) return { data: { content: await child.promise } };
    if (options.prompt.includes("result")) return { data: { content: "[SILENT]" } };
    await session.tool("subagent_run", { task: "Read the repo", label: "Repo scan", async: true });
    return { data: { content: "Started" } };
  });
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Go");
  const run = ws.state.runs[0];
  const agent = run.agents[0];
  (run.steps ??= []).push({ id: "s1", agentId: agent.id, label: "Read README.md", status: "Done", started: 1 });

  const [row] = ws.snapshot().childWork;
  assert.equal(row.id, agent.id);
  assert.equal(row.kind, "subagent");
  assert.equal(row.label, "Repo scan");
  assert.equal(row.status, "running");
  assert.equal(row.chatId, chatId);
  assert.equal(row.botId, "pip");
  assert.equal(row.stoppable, true);
  assert.ok(row.model, "the model the child runs on");
  assert.equal(row.latest.label, "Read README.md");
  assert.equal(row.steps, 1);

  const open = ws.childWorkDetail(chatId, agent.id);
  assert.equal(open.prompt, "Read the repo");
  assert.deepEqual(open.log.map((step) => step.label), ["Read README.md"]);
  assert.equal(ws.childWorkDetail(chatId, "nope"), null);
  assert.equal(ws.childWorkDetail("other-chat", agent.id), null, "a child is found only in its own chat");

  child.resolve("Found it");
  await tick(20);
  const done = ws.snapshot().childWork[0];
  assert.equal(done.status, "done");
  assert.ok(done.finished >= done.started);
  assert.equal(done.stoppable, undefined);
  assert.equal(ws.childWorkDetail(chatId, agent.id).result, "Found it");
});

test("childWorkDetail projects reasoningEffort, captured reasoning, step tool metadata and teammate chat messages without inventing missing data", async (t) => {
  const { ws } = setup(t);
  const chatId = ws.createChat("pip");
  const now = Date.now();
  const chat = ws.state.chats.find((c) => c.id === chatId);
  chat.helpers = {
    scout: {
      messages: [
        { role: "user", text: "Message from Pip:\nCheck the build", time: now - 1500 },
        { role: "assistant", text: "Build is green", time: now - 500 },
      ],
    },
  };
  ws.state.runs.unshift({
    id: "r-detail",
    chatId,
    time: now - 2000,
    status: "Working",
    agents: [
      {
        id: "sub-1",
        childWork: true,
        name: "Code reviewer",
        model: "openai/gpt-5.3-codex",
        reasoningEffort: "high",
        prompt: "Review the diff",
        status: "Running",
        started: now - 2000,
        reasoning: [{ id: "r1", text: "Checking edge cases in child-work.mjs", started: now - 1800, finished: now - 1700 }],
      },
      {
        id: "tm-1",
        childWork: true,
        name: "Scout",
        model: "anthropic/claude-sonnet-4-6",
        prompt: "Check the build",
        status: "Done",
        started: now - 1600,
        finished: now - 400,
      },
    ],
    steps: [
      { id: "st-1", agentId: "sub-1", name: "read", label: "Read desktop/desktop/child-work.mjs", status: "Done", started: now - 1900, finished: now - 1850, input: "{\"path\":\"child-work.mjs\"}", output: "ok" },
    ],
    teamwork: [
      {
        id: "tm-1",
        botId: "scout",
        message: "Check the build",
        reply: "Build is green",
        status: "answered",
        started: now - 1600,
        finished: now - 400,
        steps: [{ id: "ts-1", name: "bash", label: "Run tests", status: "Done", started: now - 1200, finished: now - 600, output: "pass" }],
      },
    ],
  });

  const rows = ws.snapshot().childWork;
  const subRow = rows.find((r) => r.id === "sub-1");
  const tmRow = rows.find((r) => r.id === "tm-1");
  assert.equal(subRow.reasoningEffort, "high");
  assert.equal(tmRow.reasoningEffort, undefined, "unreported reasoning effort stays omitted");

  const subDetail = ws.childWorkDetail(chatId, "sub-1");
  assert.equal(subDetail.log[0].name, "read");
  assert.equal(subDetail.log[0].more, true);
  assert.equal(subDetail.reasoning[0].text, "Checking edge cases in child-work.mjs");
  assert.equal(subDetail.messages, undefined, "subagent has no separate helper transcript");

  const tmDetail = ws.childWorkDetail(chatId, "tm-1");
  assert.equal(tmDetail.log[0].name, "bash");
  assert.equal(tmDetail.log[0].more, true);
  assert.equal(tmDetail.reasoning, undefined);
  assert.equal(tmDetail.messages.length, 2);
  assert.equal(tmDetail.messages[1].text, "Build is green");
});

test("a teammate worker is a row with its worker bot, and a stop through stopHelper marks it stopped", async (t) => {
  const gate = Promise.withResolvers();
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-team-")) return { data: { content: await gate.promise } };
    if (!options.prompt.includes("result")) await session.tool("ask_teammate", { teammate: "Scout", message: "Inspect" });
    return { data: { content: "[SILENT]" } };
  });
  ws.childWork.waitMs = 20;
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Ask Scout");
  const [row] = ws.snapshot().childWork;
  assert.equal(row.kind, "teammate");
  assert.equal(row.label, "Scout");
  assert.equal(row.status, "running");
  assert.ok(row.workerBotId);
  assert.equal(ws.childWorkDetail(chatId, row.id).prompt, "Inspect");

  await ws.stopHelper(chatId, row.id);
  gate.resolve("late");
  await tick(20);
  assert.equal(ws.snapshot().childWork[0].status, "stopped");
});

test("running rows come first; finished ones stay a day and at most CHILD_WORK_KEEP of them", (t) => {
  const { ws } = setup(t);
  const now = 10 * CHILD_WORK_KEEP_MS;
  const chatId = ws.createChat("pip");
  const agent = (id, status, finished) => ({ id, name: id, status, started: finished - 1000, ...(status !== "Running" && { finished }) });
  const many = Array.from({ length: CHILD_WORK_KEEP + 5 }, (_, i) => agent("done-" + i, "Done", now - 1000 - i));
  ws.state.runs.unshift(
    { id: "old", chatId, time: now - 2 * CHILD_WORK_KEEP_MS, finished: now - 2 * CHILD_WORK_KEEP_MS, status: "Done", agents: [agent("ancient", "Done", now - 2 * CHILD_WORK_KEEP_MS)] },
    { id: "recent", chatId, time: now - 5000, status: "Done", agents: many },
    { id: "live", chatId, time: now - 2 * CHILD_WORK_KEEP_MS, status: "Working", agents: [agent("busy", "Running", now - 3000)] },
  );
  const list = childWorkList(ws, now);
  assert.equal(list[0].id, "busy", "a running child first, however old its run");
  assert.equal(list.length, 1 + CHILD_WORK_KEEP);
  assert.equal(list[1].id, "done-0", "then the newest finished");
  assert.ok(!list.some((row) => row.id === "ancient"), "a child that ended over a day ago is gone");
});

test("the Link sends childWork with the parts, cut to a member's own chats", () => {
  const state = { chats: [{ id: "a", botId: "pip", messages: [] }, { id: "b", botId: "pip", messages: [] }], childWork: [{ id: "c1", chatId: "a" }, { id: "c2", chatId: "b" }] };
  const parts = baseParts(state, {});
  assert.deepEqual(parts.childWork.map((row) => row.id), ["c1", "c2"]);
  assert.equal("childWork" in baseParts({ chats: [] }, {}), false, "an app without the list sends none");

  const team = { roles: [{ id: "r", perms: { agents: ["view", "chat"] } }], members: [{ id: "m", role: "r" }], chats: { a: ["m"] } };
  const owner = ownerParts({ ...parts, chats: [{ id: "a", botId: "pip" }] }, { ...team, chats: {} });
  assert.ok(Array.isArray(owner.childWork));
  const member = filterParts({ ...parts, chats: [{ id: "a", botId: "pip", createdBy: "m" }, { id: "b", botId: "pip" }] }, { kind: "member", memberId: "m" }, team);
  assert.ok(member.childWork.every((row) => row.chatId !== "b"), "never a child of a chat the member isn't in");
});

test("child-work-v1 is advertised only with its calls", () => {
  assert.ok(CAPABILITIES.includes("child-work-v1"));
  assert.equal(linkCapabilities(new Set(["stopHelper"])).includes("child-work-v1"), false);
  assert.equal(linkCapabilities(new Set(["stopHelper", "childWorkDetail"])).includes("child-work-v1"), true);
  assert.ok(linkCapabilities().includes("child-work-v1"), "the Link's own methods include both calls");
});
