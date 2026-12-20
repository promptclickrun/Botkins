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

test("a teammate and subagent keep their own deferred tools and thinking live and after completion", async (t) => {
  const { ws } = setup(t, async (id, options, session) => {
    if (!/-team-|-sub-/.test(id)) {
      await session.tool("ask_teammate", { teammate: "Scout", message: "Check the wiki" });
      await session.tool("subagent_run", { async: false, task: "Check the wiki" });
    } else {
      const run = ws.state.runs[0];
      const agent = run.agents.at(-1);
      const args = { name: "wiki_search", args: { query: "build" } };
      session.emit({ type: "assistant.reasoning_delta", data: { reasoningId: "r", deltaContent: "Checking the wiki" } });
      session.emit({ type: "tool.execution_start", data: { toolCallId: "outer-" + agent.id, toolName: "tool_call", arguments: args } });
      await session.tool("tool_call", args);
      session.emit({ type: "tool.execution_complete", data: { toolCallId: "outer-" + agent.id, success: true } });
      observed.push(ws.childWorkDetail(run.chatId, agent.id));
    }
    return { data: { content: "Done" } };
  });
  const observed = [];
  ws.setPreferences({ toolLoading: "deferred" });
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Check");
  assert.deepEqual(observed.map(row => row.kind), ["teammate", "subagent"]);
  for (const live of observed) {
    assert.equal(live.status, "running");
    const finished = ws.childWorkDetail(chatId, live.id);
    assert.equal(finished.status, "done");
    for (const detail of [live, finished]) {
      assert.equal(detail.reasoning[0].text, "Checking the wiki");
      assert.deepEqual(detail.log.map(step => [step.name, step.status]), [["wiki_search", "Done"]]);
      assert.ok(ws.stepDetail(chatId, detail.runId, detail.log[0].id).input.includes("build"));
    }
  }
  assert.ok(!ws.state.runs[0].steps.some(step => step.name === "wiki_search" && !step.agentId));
});

test("teammate tool labels, inputs, outputs, reasoning, and helper messages scrub active secrets before persistence and in childWorkDetail/stepDetail", async (t) => {
  const secret = "sk-live-super-secret-token-987654";
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-team-")) {
      session.emit({ type: "assistant.reasoning_delta", data: { reasoningId: "r-tm", deltaContent: `Checking key ${secret} now` } });
      session.emit({ type: "assistant.reasoning", data: { reasoningId: "r-tm", content: `Final thought with ${secret}` } });
      session.emit({
        type: "tool.execution_start",
        data: {
          toolCallId: "t-tm-1",
          toolName: "bash",
          arguments: { command: `curl -H "X-Key: ${secret}" https://example.com`, description: `Run with ${secret}` },
        },
      });
      session.emit({ type: "tool.execution_complete", data: { toolCallId: "t-tm-1", success: true, result: { content: `output=${secret}` } } });
      return { data: { content: `Done using ${secret}` } };
    }
    if (!options.prompt.includes("result")) {
      await session.tool("ask_teammate", { teammate: "Scout", message: `Check token ${secret}` });
    }
    return { data: { content: "All set" } };
  });
  ws.activeSecrets = () => [secret];

  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Ask Scout to verify");

  const run = ws.state.runs[0];
  const ask = run.teamwork[0];
  const tmAgent = run.agents[0];
  assert.ok(ask.message && !ask.message.includes(secret), "teammate ask.message must be scrubbed before persistence");
  assert.ok(tmAgent.prompt && !tmAgent.prompt.includes(secret), "teammate agent.prompt must be scrubbed before persistence");
  assert.ok(ask.steps?.[0]?.label && !ask.steps[0].label.includes(secret), "teammate tool label must be scrubbed before persistence");
  assert.ok(ask.steps?.[0]?.input && !ask.steps[0].input.includes(secret), "teammate tool input must be scrubbed before persistence");
  assert.ok(ask.steps?.[0]?.output && !ask.steps[0].output.includes(secret), "teammate tool output must be scrubbed before persistence");
  assert.ok(ask.reasoning?.[0]?.text && !ask.reasoning[0].text.includes(secret), "teammate reasoning must be scrubbed before persistence");
  assert.ok(ask.reply && !ask.reply.includes(secret), "teammate reply must be scrubbed before persistence");
  assert.ok(ask.messages?.length && !ask.messages.some((m) => m.text.includes(secret)), "per-ask messages must be scrubbed");

  const chat = ws.state.chats.find((c) => c.id === chatId);
  const helperMsgs = chat.helpers[ask.botId].messages;
  assert.ok(helperMsgs.length && !helperMsgs.some((m) => m.text.includes(secret)), "persisted helper messages must not contain secrets");

  const listRow = ws.snapshot().childWork.find((r) => r.id === ask.id);
  assert.ok(listRow?.latest?.label && !listRow.latest.label.includes(secret), "childWork snapshot latest label must not leak secrets");

  const detail = ws.childWorkDetail(chatId, ask.id);
  assert.ok(!JSON.stringify(detail).includes(secret), "childWorkDetail must not leak secrets");

  const stepPayload = ws.stepDetail(chatId, run.id, "t-tm-1");
  assert.ok(stepPayload?.input && !stepPayload.input.includes(secret), "stepDetail input must not leak secrets");
  assert.ok(stepPayload?.output && !stepPayload.output.includes(secret), "stepDetail output must not leak secrets");
});

test("teammate BOTKINS_SESSION_LOST recovery scrubs recovered reply and records per-ask transcript", async (t) => {
  const secret = "sk-recovered-secret-token-445566";
  let helperEventId = "";
  const isHelper = (id) => id.includes("-team-") || id.includes("-fresh-");
  const fake = fakeClient(
    async () => ({ data: { content: "unused" } }),
    {
      send: async (id, _options, session) => {
        if (!isHelper(id)) {
          const messageId = id + ":request";
          session.emit({ type: "user.message", id: id + ":root", data: { messageId } });
          const keepAlive = setInterval(() => session.emit({ type: "assistant.intent", data: { intent: "Waiting for Scout" } }), 5);
          try {
            const ask = JSON.parse(await session.tool("ask_teammate", { teammate: "Scout", message: `Recover with ${secret}`, session: "fresh" }));
            session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "Recovered: " + ask.reply } });
            session.emit({ type: "session.idle", data: { mode: "interactive" } });
            return messageId;
          } finally {
            clearInterval(keepAlive);
          }
        }
        helperEventId = id + ":root";
        session.emit({ type: "user.message", id: helperEventId, data: { messageId: id + ":request" } });
        throw Object.assign(new Error("simulated lost session"), { code: "BOTKINS_SESSION_LOST" });
      },
      events: (id) =>
        isHelper(id)
          ? [
              { type: "user.message", id: helperEventId, data: { messageId: id + ":request" } },
              { type: "assistant.message", data: { originatingMessageId: id + ":request", content: `Recovered answer ${secret}` } },
              { type: "assistant.turn_end", data: {} },
            ]
          : [],
    },
  );
  const ws = new Workspace(join(tempDir(t), "data"), fake.client, () => {});
  ws.activeSecrets = () => [secret];

  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Ask Scout");
  await tick(50);

  const run = ws.state.runs[0];
  const ask = run.teamwork[0];
  assert.equal(ask.status, "answered");
  assert.ok(ask.reply && !ask.reply.includes(secret), "recovered reply must be scrubbed");
  assert.equal(ask.messages?.length, 2, "recovered ask records per-ask transcript");
  assert.ok(!ask.messages.some((m) => m.text.includes(secret)), "recovered per-ask transcript must be scrubbed");

  const detail = ws.childWorkDetail(chatId, ask.id);
  assert.equal(detail.messages?.length, 2, "childWorkDetail exposes recovered per-ask transcript even for fresh asks");
  assert.ok(!JSON.stringify(detail).includes(secret), "recovered childWorkDetail must not leak secrets");
});

test("subagent tool labels, inputs, and reasoning scrub active secrets before persistence and in childWorkDetail", async (t) => {
  const secret = "ghp_subagent_secret_value_123456";
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) {
      session.emit({ type: "assistant.reasoning_delta", data: { reasoningId: "r-sub", deltaContent: `Found ${secret}` } });
      session.emit({ type: "assistant.reasoning", data: { reasoningId: "r-sub", content: `Reasoning saw ${secret}` } });
      session.emit({
        type: "tool.execution_start",
        data: {
          toolCallId: "t-sub-1",
          toolName: "bash",
          arguments: { command: `echo ${secret}`, description: `Check ${secret}` },
        },
      });
      session.emit({ type: "tool.execution_complete", data: { toolCallId: "t-sub-1", success: true, result: { content: `ok ${secret}` } } });
      return { data: { content: `Result saw ${secret}` } };
    }
    if (!options.prompt.includes("result")) {
      await session.tool("subagent_run", { async: false, task: `Scan repo using ${secret}`, label: "Scanner" });
    }
    return { data: { content: "Done" } };
  });
  ws.activeSecrets = () => [secret];

  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Scan");

  const run = ws.state.runs[0];
  const agent = run.agents[0];
  const subStep = run.steps.find((s) => s.id === "t-sub-1");
  assert.ok(agent.prompt && !agent.prompt.includes(secret), "subagent agent.prompt must be scrubbed before persistence");
  assert.ok(subStep?.label && !subStep.label.includes(secret), "subagent step label must be scrubbed before persistence");
  assert.ok(subStep?.input && !subStep.input.includes(secret), "subagent step input must be scrubbed before persistence");
  assert.ok(agent.reasoning?.[0]?.text && !agent.reasoning[0].text.includes(secret), "subagent reasoning must be scrubbed before persistence");
  assert.ok(agent.result && !agent.result.includes(secret), "subagent result must be scrubbed before persistence");

  const listRow = ws.snapshot().childWork.find((r) => r.id === agent.id);
  assert.ok(listRow?.latest?.label && !listRow.latest.label.includes(secret), "subagent snapshot latest label must not leak secrets");

  const detail = ws.childWorkDetail(chatId, agent.id);
  assert.ok(!JSON.stringify(detail).includes(secret), "subagent childWorkDetail must not leak secrets");
});

test("teammate childWorkDetail isolates messages per ask and across fresh/scoped sessions", (t) => {
  const { ws } = setup(t);
  const chatId = ws.createChat("pip");
  const now = Date.now();
  const chat = ws.state.chats.find((c) => c.id === chatId);
  chat.helpers = {
    scout: {
      messages: [
        { role: "user", text: "Ask 1 prompt", time: now - 5000, askId: "tm-1" },
        { role: "assistant", text: "Ask 1 reply", time: now - 4500, askId: "tm-1" },
        { role: "user", text: "Ask 2 prompt", time: now - 3000, askId: "tm-2" },
        { role: "assistant", text: "Ask 2 reply", time: now - 2500, askId: "tm-2" },
      ],
    },
  };
  ws.state.runs.unshift({
    id: "r-iso",
    chatId,
    time: now - 6000,
    status: "Done",
    agents: [
      { id: "tm-1", childWork: true, name: "Scout", status: "Done", started: now - 5000, finished: now - 4400 },
      { id: "tm-2", childWork: true, name: "Scout", status: "Done", started: now - 3000, finished: now - 2400 },
      { id: "tm-fresh", childWork: true, name: "Scout", status: "Done", started: now - 2000, finished: now - 1500 },
      { id: "tm-proj", childWork: true, name: "Scout", status: "Done", started: now - 1400, finished: now - 1000 },
    ],
    teamwork: [
      { id: "tm-1", botId: "scout", message: "Ask 1", reply: "Ask 1 reply", status: "answered", started: now - 5000, finished: now - 4400 },
      { id: "tm-2", botId: "scout", message: "Ask 2", reply: "Ask 2 reply", status: "answered", started: now - 3000, finished: now - 2400 },
      {
        id: "tm-fresh",
        botId: "scout",
        session: "fresh",
        message: "Fresh ask",
        reply: "Fresh reply",
        status: "answered",
        started: now - 2000,
        finished: now - 1500,
        messages: [
          { role: "user", text: "Fresh ask", time: now - 2000 },
          { role: "assistant", text: "Fresh reply", time: now - 1500 },
        ],
      },
      {
        id: "tm-proj",
        botId: "scout",
        session: "project",
        message: "Project ask",
        reply: "Project reply",
        status: "answered",
        started: now - 1400,
        finished: now - 1000,
      },
    ],
  });

  const d1 = ws.childWorkDetail(chatId, "tm-1");
  assert.deepEqual(d1.messages.map((m) => m.text), ["Ask 1 prompt", "Ask 1 reply"], "ask 1 never pulls ask 2 messages");

  const d2 = ws.childWorkDetail(chatId, "tm-2");
  assert.deepEqual(d2.messages.map((m) => m.text), ["Ask 2 prompt", "Ask 2 reply"], "ask 2 never pulls ask 1 messages");

  const dFresh = ws.childWorkDetail(chatId, "tm-fresh");
  assert.deepEqual(dFresh.messages.map((m) => m.text), ["Fresh ask", "Fresh reply"], "fresh ask shows only its own exchange");

  const dProj = ws.childWorkDetail(chatId, "tm-proj");
  assert.equal(dProj.messages, undefined, "scoped project ask without per-ask messages never falls back to chat helper transcript");
});

test("Main chat fork isolation: childWorkList and childWorkDetail exclude workers from inactive forks", (t) => {
  const { ws } = setup(t);
  const chatId = ws.createChat("pip");
  const chat = ws.state.chats.find((c) => c.id === chatId);
  chat.main = true;
  chat.activeFork = "fork-b";
  const now = Date.now();
  ws.state.runs.unshift(
    {
      id: "run-fork-a",
      chatId,
      forkId: "fork-a",
      time: now - 5000,
      status: "Done",
      agents: [{ id: "w-fork-a", childWork: true, name: "Fork A worker", status: "Done", started: now - 5000, finished: now - 4000 }],
    },
    {
      id: "run-fork-b",
      chatId,
      forkId: "fork-b",
      time: now - 2000,
      status: "Done",
      agents: [{ id: "w-fork-b", childWork: true, name: "Fork B worker", status: "Done", started: now - 2000, finished: now - 1000 }],
    },
  );

  const list = ws.snapshot().childWork;
  assert.deepEqual(list.map((r) => r.id), ["w-fork-b"]);
  assert.equal(ws.childWorkDetail(chatId, "w-fork-a"), null, "inactive fork worker detail must not be readable");
  assert.equal(ws.childWorkDetail(chatId, "w-fork-b")?.id, "w-fork-b");
});

test("nested Router pre-work rolls up into the parent worker row instead of showing duplicate Starting rows", (t) => {
  const { ws } = setup(t);
  const chatId = ws.createChat("pip");
  const now = Date.now();
  ws.state.runs.unshift({
    id: "run-rollup",
    chatId,
    time: now - 5000,
    status: "Working",
    agents: [
      { id: "sub-parent", childWork: true, name: "Voice lookup controls", status: "Running", model: "codex/gpt-6.2-astra", started: now - 5000 },
      { id: "sub-draft", childWork: true, parentAgentId: "sub-parent", name: "Router · Draft", status: "Done", model: "codex/gpt-6.2-sol", started: now - 4900, finished: now - 2000,
        reasoning: [{ id: "r", text: "Reading voice.ts", started: now - 4600 }] },
      { id: "sub-rev1", childWork: true, parentAgentId: "sub-parent", name: "Router · Review 1", status: "Running", model: "claude/fable", started: now - 1900,
        reasoning: [{ id: "r", text: "Checking cancellation", started: now - 1600 }] },
    ],
    steps: [
      { id: "s1", agentId: "sub-draft", name: "read", label: "read voice.ts", status: "Done", started: now - 4500, finished: now - 4400 },
      { id: "s2", agentId: "sub-rev1", name: "grep", label: "grep cancelVoice", status: "Running", started: now - 1500 },
    ],
  });

  const rows = ws.snapshot().childWork.filter((r) => r.chatId === chatId);
  assert.equal(rows.length, 1, "single row per task; nested pre-work rows are folded in");
  assert.equal(rows[0].id, "sub-parent");
  assert.equal(rows[0].label, "Voice lookup controls");
  assert.equal(rows[0].steps, 2, "steps from nested pre-work roll up so row does not sit at 0 / Starting");
  assert.equal(rows[0].latest?.label, "grep cancelVoice");
  assert.equal(rows[0].intent, "Router · Review 1");

  const detail = ws.childWorkDetail(chatId, "sub-parent");
  assert.equal(detail?.log.length, 2, "childWorkDetail includes rolled-up pre-work steps in chronological order");
  assert.deepEqual(detail?.log.map((s) => s.label), ["read voice.ts", "grep cancelVoice"]);
  assert.deepEqual(detail.reasoning.map(r => r.text), ["Reading voice.ts", "Checking cancellation"]);
  assert.notEqual(detail.reasoning[0].id, detail.reasoning[1].id);
});

test("handoffRow reports waiting with gate reason at a person gate, done when merged, and never running after work ended", (t) => {
  const { ws } = setup(t);
  const chatId = ws.createChat("pip");
  const now = Date.now();
  const shipTaskId = ws.tasks.save({ title: "Ship autonomous pipeline", botId: "scout", status: "later" });
  const shipTask = ws.tasks.get(shipTaskId);
  shipTask.status = "review";
  shipTask.gate = { stageId: "ship", kind: "merged", waitingOn: [{ kind: "person", id: "owner" }], since: now - 3600_000, reason: "bring_in" };

  const specTaskId = ws.tasks.save({ title: "Approve spec", botId: "scout", status: "later" });
  const specTask = ws.tasks.get(specTaskId);
  specTask.status = "review";
  specTask.gate = { stageId: "spec", kind: "person_approval", waitingOn: [{ kind: "person", id: "owner" }], since: now - 1000, reason: "person_approval" };

  const mergedTaskId = ws.tasks.save({ title: "Already merged PR", botId: "scout", status: "later" });
  const mergedTask = ws.tasks.get(mergedTaskId);
  mergedTask.status = "review";
  mergedTask.prUrl = "https://github.com/acme/app/pull/44";
  mergedTask.mergeCommit = "deadbeef44";
  mergedTask.updatedAt = now - 500;

  const endedTaskId = ws.tasks.save({ title: "Ended working task", botId: "scout", status: "later" });
  const endedTask = ws.tasks.get(endedTaskId);
  endedTask.status = "working";
  const endedChat = ws.createChat("scout");
  endedTask.chatId = endedChat;
  endedTask.runId = "r-ended-task";
  ws.state.runs.unshift({
    id: "r-ended-task",
    chatId: endedChat,
    time: now - 10_000,
    finished: now - 2_000,
    status: "Completed",
    steps: [{ id: "st-1", name: "shell", label: "Ran tests", status: "Done", started: now - 9_000, finished: now - 3_000 }],
  });

  ws.state.runs.unshift({
    id: "r-handoffs",
    chatId,
    time: now - 20_000,
    finished: now - 15_000,
    status: "Completed",
    agents: [{ id: "stale-sub", childWork: true, name: "Stale subagent", status: "Running", started: now - 19_000 }],
    taskHandoffs: [
      { id: "h-ship", taskId: shipTaskId, botId: "scout", fromBotId: "pip", title: shipTask.title, status: "review", started: now - 18_000 },
      { id: "h-spec", taskId: specTaskId, botId: "scout", fromBotId: "pip", title: specTask.title, status: "review", started: now - 17_000 },
      { id: "h-merged", taskId: mergedTaskId, botId: "scout", fromBotId: "pip", title: mergedTask.title, status: "review", started: now - 16_000 },
      { id: "h-ended", taskId: endedTaskId, botId: "scout", fromBotId: "pip", title: endedTask.title, status: "working", started: now - 15_000 },
    ],
  });

  const byId = new Map(ws.snapshot().childWork.filter((r) => r.chatId === chatId).map((r) => [r.id, r]));

  const shipRow = byId.get("h-ship");
  assert.equal(shipRow?.status, "waiting");
  assert.equal(shipRow?.gateReason, "bring_in");
  assert.equal(shipRow?.detail, "Ready to bring in");
  assert.equal(shipRow?.finished, undefined);

  const specRow = byId.get("h-spec");
  assert.equal(specRow?.status, "waiting");
  assert.equal(specRow?.gateReason, "person_approval");
  assert.equal(specRow?.detail, "Waiting for your approval");

  const mergedRow = byId.get("h-merged");
  assert.equal(mergedRow?.status, "done");
  assert.equal(mergedRow?.finished, now - 500);

  const endedRow = byId.get("h-ended");
  assert.equal(endedRow?.status, "done");
  assert.equal(endedRow?.finished, now - 2_000);

  const staleRow = byId.get("stale-sub");
  assert.equal(staleRow?.status, "done", "ended turn with no live subagent never stays running");
  assert.equal(staleRow?.finished, now - 15_000);
});
