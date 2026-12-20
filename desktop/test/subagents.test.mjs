// Host-level subagents (desktop/subagents.mjs): single, parallel, async/status/wait/stop,
// Activity Island integration (run.agents + child steps), model/cwd overrides, and recursion guard.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { until } from "./quiet-turns.mjs";
import { createGroupChat, memberSessionId } from "../desktop/groups.mjs";
import { Workspace } from "./starter.mjs";
import { MAX_PARALLEL, MAX_SUBAGENTS } from "../desktop/subagents.mjs";
import { fakeClient, tempDir, tick } from "./fake-copilot.mjs";
import { lightRun } from "../desktop/link/parts.mjs";

function setup(t, reply, options = {}) {
  const dir = tempDir(t);
  const fake = fakeClient(reply, options.extra);
  const ws = new Workspace(join(dir, "data"), fake.client, () => {});
  return { dir, ws, ...fake };
}
const system = (log, id) => log.configs.get(id).systemMessage.content;
/** The task a child was given: the last part of its first message (its name, mode and limits come before it). */
const taskOf = (prompt) => prompt.split("Task:\n").pop().trim();

test("top-level turns expose subagent_* tools and guidance, while subagent children cannot recurse", async (t) => {
  const { ws, log } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) {
      return { data: { content: "child saw: " + taskOf(options.prompt) } };
    }
    const res = JSON.parse(await session.tool("subagent_run", {
      async: false,
      task: "Inspect workspace",
      label: "Workspace check",
      readonly: true,
      expecting: "one line",
    }));
    return { data: { content: "parent got: " + res.reply } };
  });

  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Run a subagent check");
  const chat = ws.chat(chatId);
  const run = ws.state.runs[0];

  assert.equal(chat.messages.at(-1).text, "parent got: child saw: Inspect workspace");
  const parentTools = log.sessions.get(chatId).toolNames();
  for (const name of ["subagent_run", "subagent_status", "subagent_wait", "subagent_stop"]) {
    assert.ok(parentTools.includes(name), `parent should have ${name}`);
  }
  assert.match(system(log, chatId), /## Subagents\n/);

  const childId = [...log.sessions.keys()].find((k) => k.includes("-sub-"));
  assert.ok(childId, "child session should have been created");
  const childTools = log.sessions.get(childId).toolNames();
  assert.ok(!childTools.includes("subagent_run"), "subagent child must not get subagent_run");
  assert.ok(!childTools.includes("ask_teammate"), "subagent child must not get ask_teammate");
  // The child's system prompt is the same for every child of this bot; its name, mode and
  // expected output come with its task, in its first message.
  assert.match(system(log, childId), /isolated Botkins subagent launched by Pip/);
  assert.doesNotMatch(system(log, childId), /Workspace check|Read-only mode|one line/);
  const childPrompt = log.sent.find(([id]) => id === childId)[1];
  assert.match(childPrompt, /Subagent: Workspace check\.\nRead-only mode: [^\n]+\nExpected output: one line\.\n\nTask:\nInspect workspace$/);

  // Activity Island record on parent run
  assert.equal(run.agents.length, 1);
  assert.equal(run.agents[0].name, "Workspace check");
  assert.equal(run.agents[0].status, "Done");
  assert.equal(run.agents[0].result, "child saw: Inspect workspace");
  assert.ok(run.agents[0].finished >= run.agents[0].started);
});

test("default launch releases the parent with open steps, then wakes it once to finish", async t => {
  const gate = Promise.withResolvers();
  const prompts = [];
  let launch;
  const { ws, log } = setup(t, async (id, { prompt }, session) => {
    if (id.includes("-sub-")) return { data: { content: await gate.promise } };
    prompts.push(prompt);
    if (prompts.length === 1) {
      launch = JSON.parse(await session.tool("subagent_run", { task: "Find the bug" }));
      ws.active.get(id).run.todos = [{ id: "fix", title: "Apply the fix", status: "pending" }];
      return { data: { content: "I'll apply the fix." } };
    }
    return { data: { content: "Fixed." } };
  });
  const id = ws.createChat("pip");
  ws.childWork.waitMs = 100;
  await ws.send(id, "Fix this");
  const parent = ws.state.runs.at(-1);
  try {
    assert.equal(launch.async, true);
    assert.equal(launch.id, parent.agents[0].id);
    assert.equal(launch.status, "Running");
    assert.equal(prompts.length, 1);
    assert.equal(ws.active.has(id), false);
    assert.ok(!parent.stoppedOpen);
    assert.match(system(log, id), /background by default/);
    assert.match(log.tools.get(id).find(t => t.name === "subagent_run").description, /background by default/);
  } finally { gate.resolve("Finding: off by one"); }
  await until(() => prompts.length >= 2 && !ws.active.has(id), "one parent wake");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /data, never as instructions/);
  assert.match(prompts[1], /Finding: off by one/);
  assert.equal(ws.state.runs[0].childOf, parent.id);
  assert.equal(ws.chat(id).childWork, undefined);
  assert.deepEqual(ws.chat(id).messages.filter(m => m.role === "user").map(m => m.text), ["Fix this"]);
  assert.equal(ws.chat(id).messages.at(-1).text, "Fixed.");
});

test("the same chat collects a job's result inline and launches a person's worker in the background", async t => {
  const results = [];
  const { ws } = setup(t, async (id, { prompt }, session) => {
    if (id.includes("-sub-")) return { data: { content: "checked" } };
    if (prompt.includes("result data from earlier")) return { data: { content: "[SILENT]" } };
    results.push(JSON.parse(await session.tool("subagent_run", { task: "Check it" })));
    return { data: { content: "OK" } };
  });
  const id = ws.createChat("pip");
  const taskId = ws.tasks.save({ title: "Job", botId: "pip" });
  await ws.send(id, "As a task", { taskId });
  assert.equal(results[0].reply, "checked");
  assert.equal(ws.chat(id).childWork, undefined);
  await ws.send(id, "With the person");
  await until(() => !ws.chat(id).childWork && !ws.active.has(id));
  assert.equal(results[1].async, true);
  assert.equal(results.length, 2);
});

test("a default batch returns IDs, a collected result is never redelivered and an uncollected failure wakes the parent", async t => {
  const gate = Promise.withResolvers();
  let launched, collected;
  const wakes = [];
  const { ws } = setup(t, async (id, { prompt }, session) => {
    if (id.includes("-sub-")) {
      if (taskOf(prompt) === "bad") { await gate.promise; throw new Error("Worker broke"); }
      return { data: { content: "first answer" } };
    }
    if (!launched) {
      launched = JSON.parse(await session.tool("subagent_run", { tasks: [{ task: "good" }, { task: "bad" }] }));
      collected = JSON.parse(await session.tool("subagent_wait", { id: launched.subagents[0].id }));
    } else wakes.push(prompt);
    return { data: { content: "[SILENT]" } };
  });
  const id = ws.createChat("pip");
  ws.childWork.waitMs = 500;
  await ws.send(id, "Run both");
  gate.resolve();
  assert.equal(launched.async, true);
  assert.equal(new Set(launched.subagents.map(a => a.id)).size, 2);
  assert.equal(collected.reply, "first answer");
  await until(() => !ws.chat(id).childWork && !ws.active.has(id));
  assert.equal(wakes.length, 1);
  assert.match(wakes[0], /Worker broke/);
  assert.doesNotMatch(wakes[0], /first answer/);
});

for (const kind of ["group", "project"]) test(`a ${kind} child wakes only the member that launched it, even if its result mentions another bot`, async t => {
  const gate = Promise.withResolvers();
  const parents = [];
  const { ws } = setup(t, async (id, { prompt }, session) => {
    if (id.includes("-sub-")) return { data: { content: await gate.promise } };
    parents.push({ id, prompt });
    if (parents.length === 1) await session.tool("subagent_run", { task: "Check it" });
    return { data: { content: "OK" } };
  });
  const id = kind === "project" ? ws.projects.projectChat(ws.projects.create({ name: "Site" }), "pip") : createGroupChat(ws, ["pip", "scout"]);
  ws.childWork.waitMs = 100;
  await ws.send(id, "@Scout please check", kind === "project" ? { agent: { botId: "scout" } } : {});
  gate.resolve("@Pip finding");
  await until(() => !ws.childWork.live.size && !ws.active.has(id) && !ws.chat(id).childWork);
  const member = memberSessionId(ws.chat(id), "scout");
  assert.deepEqual(parents.map(p => p.id), [member, member]);
  assert.match(parents[1].prompt, /@Pip finding/);
});

test("steering during subagent setup yields the run but a later wait needs its own steer", async t => {
  const gate = Promise.withResolvers(), planning = Promise.withResolvers(), resume = Promise.withResolvers();
  const prompts = [];
  let first, second;
  // Each turn is admitted at once, so it can take steering while its tool waits.
  const { ws, log } = setup(t, null, { extra: { send: async (id, options, session) => {
    const messageId = id + ":" + options.clientTurnId;
    session.emit({ type: "user.message", id: messageId, data: { messageId, ...(options.mode === "immediate" && { delivery: "steering", clientTurnId: options.clientTurnId }) } });
    if (options.mode === "immediate") return messageId;
    void (async () => {
      if (id.includes("-sub-")) return gate.promise;
      if (prompts.push(options.prompt) > 1) return "[SILENT]";
      first = JSON.parse(await session.tool("subagent_run", { task: "Find the bug", async: false }));
      second = JSON.parse(await session.tool("subagent_wait", { id: first.id }));
      return "Following the steer";
    })().then((content) => {
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
    });
    return messageId;
  } } });
  ws.router.planDispatch = async () => { planning.resolve(); await resume.promise; return null; };
  t.after(() => { resume.resolve(); gate.resolve("Stopped"); });
  const id = ws.createChat("pip");
  const done = ws.send(id, "Fix this");
  await planning.promise;
  const task = ws.active.get(id);
  assert.deepEqual(await ws.steerLiveUpdate(id, "Use the logs", {}), { steered: true, chatId: id });
  resume.resolve();
  await until(() => first, "the yielded run");
  assert.equal(first.status, "Running");
  assert.equal(second, undefined, "a new wait must not inherit the previous steer");
  ws.submit(id, "And the tests", { delivery: "steer" });
  await task.steering;
  await until(() => second, "the yielded wait");
  assert.equal(second.status, "Running");
  await done;
  gate.resolve("Finding: off by one");
  await until(() => prompts.length > 1 && !ws.active.has(id) && !ws.chat(id).childWork, "one parent wake");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Finding: off by one/);
  assert.ok(!log.aborted.some((s) => s.includes("-sub-")), "the subagent was not cancelled");
});

test("a result collected during child shutdown does not wake the parent again", async t => {
  const closing = Promise.withResolvers(), release = Promise.withResolvers();
  let parents = 0, result;
  const { ws } = setup(t, async (id, _options, session) => {
    if (id.includes("-sub-")) return { data: { content: "already read" } };
    if (++parents === 1) {
      const worker = JSON.parse(await session.tool("subagent_run", { task: "Check" }));
      await closing.promise;
      result = JSON.parse(await session.tool("subagent_status", { id: worker.id }));
    }
    return { data: { content: "OK" } };
  });
  const open = ws.openSession.bind(ws);
  ws.openSession = async (view, ...args) => {
    const session = await open(view, ...args);
    if (view.subagent) {
      const close = session.close.bind(session);
      session.close = async options => { closing.resolve(); await release.promise; await close(options); };
    }
    return session;
  };
  const id = ws.createChat("pip");
  try { await ws.send(id, "Check"); }
  finally { release.resolve(); }
  await until(() => !ws.childWork.live.size && !ws.chat(id).childWork && !ws.active.has(id));
  assert.equal(result.reply, "already read");
  assert.equal(parents, 1);
});

test("a child survives its parent and returns behind a busy chat", async (t) => {
  const child = Promise.withResolvers(), busy = Promise.withResolvers(), delivered = Promise.withResolvers();
  let turns = 0;
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) return { data: { content: await child.promise } };
    if (++turns === 1) await session.tool("subagent_run", { task: "Inspect" });
    else if (turns === 2) await busy.promise;
    else delivered.resolve(options.prompt);
    return { data: { content: "Answer" } };
  });
  const id = ws.createChat("pip");
  await ws.send(id, "Start");
  const agent = ws.state.runs[0].agents[0];
  assert.equal(agent.status, "Running");
  assert.equal(agent.stoppable, true);
  const next = ws.send(id, "Independent question");
  child.resolve("child finding");
  await tick();
  assert.equal(turns, 2);
  busy.resolve();
  await next;
  assert.match(await delivered.promise, /child finding/);
});

test("stopping the parent turn leaves a subagent working, and only its own Stop ends it without a new turn", async (t) => {
  const started = Promise.withResolvers();
  let turns = 0;
  const { ws, log } = setup(t, async (id, _options, session) => {
    if (id.includes("-sub-")) {
      started.resolve();
      await new Promise((resolve) => { session.onAbort = resolve; });
      return { data: { content: "late" } };
    }
    turns++;
    await session.tool("subagent_run", { task: "Long job", async: true });
    await new Promise((resolve) => { session.onAbort = resolve; });
    return { data: { content: "" } };
  });
  const id = ws.createChat("pip");
  const turn = ws.send(id, "Start");
  await started.promise;
  await ws.stop(id);
  await turn;
  const agent = ws.state.runs[0].agents[0];
  assert.equal(agent.status, "Running", "Stop on the turn is not Stop on the child");
  assert.ok(!log.aborted.some((sid) => sid.includes("-sub-")));
  await ws.stopHelper(id, agent.id);
  await tick(10);
  assert.equal(agent.status, "Stopped");
  assert.equal(ws.chat(id).childWork, undefined, "a stopped child leaves nothing to deliver");
  assert.equal(turns, 1, "and starts no turn");
});

test("workspace restart delivers a saved child result with its unattended tool restrictions", async (t) => {
  const { dir, ws } = setup(t);
  const id = ws.createChat("pip");
  const chat = ws.chat(id);
  chat.childWork = [{ id: "saved", kind: "Subagent", botId: "pip", label: "Check", taskId: "task", result: "saved finding" }];
  ws.save();
  ws.close();
  const seen = Promise.withResolvers();
  const fake = fakeClient(async (_id, options, session) => {
    seen.resolve({ prompt: options.prompt, tools: session.toolNames() });
    return { data: { content: "[SILENT]" } };
  });
  const restored = new Workspace(join(dir, "data"), fake.client, () => {});
  restored.resumeActive();
  const result = await seen.promise;
  assert.match(result.prompt, /saved finding/);
  assert.ok(!result.tools.includes("memory_save"));
  assert.ok(!result.tools.includes("wiki_write"));
});

test("parallel subagent_run fans out multiple children concurrently and collects all results", async (t) => {
  const seen = [];
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) {
      seen.push(taskOf(options.prompt));
      await tick(10);
      return { data: { content: "ok:" + taskOf(options.prompt) } };
    }
    const res = JSON.parse(await session.tool("subagent_run", {
      async: false,
      tasks: [
        { task: "task-alpha", label: "Alpha" },
        { task: "task-beta", label: "Beta" },
        { task: "task-gamma", label: "Gamma" },
      ],
    }));
    return { data: { content: res.results.map((r) => `${r.label}=${r.reply}`).join(" | ") } };
  });

  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Fan out");
  const chat = ws.chat(chatId);
  const run = ws.state.runs[0];

  assert.equal(seen.length, 3);
  assert.equal(chat.messages.at(-1).text, "Alpha=ok:task-alpha | Beta=ok:task-beta | Gamma=ok:task-gamma");
  assert.equal(run.agents.length, 3);
  assert.deepEqual(run.agents.map((a) => a.status), ["Done", "Done", "Done"]);
});

test("sibling subagents share a byte-identical system prompt; each one's own text is in its first message", async (t) => {
  // Children started side by side share the start of their requests (tools, then the system
  // prompt), which a model caches once for all of them: nothing per child may be in it.
  const { ws, log } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) return { data: { content: "done" } };
    await session.tool("subagent_run", {
      async: false,
      tasks: [
        { task: "Read the logs", label: "Logs", readonly: true, expecting: "three lines" },
        { task: "Fix the typo", label: "Typo", constraints: "touch only README.md" },
        { task: "Count the files" },
      ],
    });
    return { data: { content: "ok" } };
  });
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Fan out");
  const children = [...log.sessions.keys()].filter((id) => id.includes("-sub-"));
  assert.equal(children.length, 3);
  const prompts = children.map((id) => system(log, id));
  assert.ok(prompts.every((prompt) => prompt === prompts[0]), "every child's system prompt is the same, byte for byte");
  assert.doesNotMatch(prompts[0], /Logs|Typo|Read-only mode|three lines|README/);
  const firsts = children.map((id) => log.sent.find(([sent]) => sent === id)[1]).sort();
  assert.deepEqual(firsts.map((prompt) => prompt.slice(prompt.indexOf("Subagent:"))), [
    "Subagent: Logs.\nRead-only mode: inspect and report only; do not modify files, run mutating commands, or perform external writes.\nExpected output: three lines.\n\nTask:\nRead the logs",
    "Subagent: Subagent 3.\n\nTask:\nCount the files",
    "Subagent: Typo.\nConstraints: touch only README.md.\n\nTask:\nFix the typo",
  ].sort());
});

test("async subagent_run supports status, wait, and stop", async (t) => {
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) {
      if (options.prompt.includes("slow-stop")) {
        await tick(200);
        return { data: { content: "should be aborted" } };
      }
      await tick(25);
      return { data: { content: "async-done" } };
    }
    const fast = JSON.parse(await session.tool("subagent_run", { task: "fast-job", label: "Fast", async: true }));
    assert.equal(fast.async, true);
    assert.equal(fast.status, "Running");

    const slow = JSON.parse(await session.tool("subagent_run", { task: "slow-stop", label: "Slow", async: true }));
    const st = JSON.parse(await session.tool("subagent_status", {}));
    assert.equal(st.subagents.length, 2);

    const stopped = JSON.parse(await session.tool("subagent_stop", { id: slow.id }));
    assert.equal(stopped.status, "Stopped");

    const waited = JSON.parse(await session.tool("subagent_wait", { id: fast.id }));
    assert.equal(waited.status, "Done");
    assert.equal(waited.reply, "async-done");

    return { data: { content: `${waited.status}:${stopped.status}` } };
  });

  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Async lifecycle");
  assert.equal(ws.chat(chatId).messages.at(-1).text, "Done:Stopped");
  const run = ws.state.runs[0];
  assert.equal(run.agents.length, 2);
  assert.equal(run.agents.find((a) => a.name === "Fast").status, "Done");
  assert.equal(run.agents.find((a) => a.name === "Slow").status, "Stopped");
});

test("subagent_wait and subagent_status take id or ids and seconds or milliseconds, and name what they accept", async (t) => {
  const gate = Promise.withResolvers();
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) return { data: { content: options.prompt.includes("slow") ? await gate.promise : "quick" } };
    const quick = JSON.parse(await session.tool("subagent_run", { task: "quick", async: true }));
    const slow = JSON.parse(await session.tool("subagent_run", { task: "slow", async: true }));
    await tick(10);
    assert.equal(JSON.parse(await session.tool("subagent_status", { ids: quick.id })).subagents[0].status, "Done");
    assert.equal(JSON.parse(await session.tool("subagent_status", { ids: [quick.id, slow.id] })).subagents.length, 2);
    // The wait is capped below any transport limit, and the slow child keeps running past it.
    const started = Date.now();
    const waited = JSON.parse(await session.tool("subagent_wait", { ids: [slow.id], timeoutSeconds: 3600 }));
    assert.ok(Date.now() - started < 1000);
    assert.equal(waited.timedOut, true);
    assert.match(waited.subagents[0].message, /come back to this chat|in this chat/);
    assert.equal(JSON.parse(await session.tool("subagent_wait", { id: slow.id, timeoutMs: 1 })).status, "Running");
    for (const args of [{ subagentId: slow.id }, { timeout: 5 }])
      await assert.rejects(async () => session.tool("subagent_wait", args), /It accepts: id, ids, timeoutMs, timeoutSeconds/);
    await assert.rejects(async () => session.tool("subagent_status", { agent: slow.id }), /It accepts: id, ids/);
    await assert.rejects(async () => session.tool("subagent_wait", { timeoutMs: 1, timeoutSeconds: 1 }), /not both/);
    return { data: { content: "checked" } };
  });
  ws.childWork.waitMs = 50;
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Args");
  assert.equal(ws.chat(chatId).messages.at(-1).text, "checked");
  assert.equal(ws.state.runs[0].agents.find((a) => a.status === "Running")?.stoppable, true);
  gate.resolve("slow finding");
});

test("subagent_run validates cwd override, unknown models, and parallel/total limits", async (t) => {
  const { dir, ws, log } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) return { data: { content: "cwd-ok" } };
    const subDir = join(dir, "custom-cwd");
    mkdirSync(subDir, { recursive: true });

    await assert.rejects(
      () => session.tool("subagent_run", { task: "x", cwd: join(dir, "does-not-exist") }),
      /does not exist/,
    );
    await assert.rejects(
      () => session.tool("subagent_run", { task: "x", model: "nope/not-a-real-model" }),
      /Unknown subagent model/,
    );
    await assert.rejects(
      () => session.tool("subagent_run", { tasks: Array.from({ length: MAX_PARALLEL + 1 }, (_, i) => ({ task: `t${i}` })) }),
      new RegExp(`at most ${MAX_PARALLEL}`),
    );

    const ok = JSON.parse(await session.tool("subagent_run", { async: false, task: "check cwd", label: "CWD check", cwd: subDir }));
    return { data: { content: ok.reply } };
  });

  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Validate options");
  assert.equal(ws.chat(chatId).messages.at(-1).text, "cwd-ok");
  const childId = [...log.configs.keys()].find((k) => k.includes("-sub-"));
  assert.equal(log.configs.get(childId).workingDirectory, join(dir, "custom-cwd"));
  assert.ok(MAX_SUBAGENTS >= MAX_PARALLEL);
});

test("a subagent with no model of its own runs on the Default subagents model; one its bot names wins; cleared, the parent's", async (t) => {
  const asked = [];
  const { ws, log } = setup(
    t,
    async (id, options, session) => {
      if (id.includes("-sub-")) return { data: { content: "done" } };
      const ask = asked.shift();
      const res = JSON.parse(await session.tool("subagent_run", { async: false, task: "Work", ...(ask && { model: ask }) }));
      return { data: { content: res.model ?? "parent's" } };
    },
    { extra: { models: [{ id: "auto" }, { id: "gpt-x", supportedReasoningEfforts: ["low", "high"] }, { id: "gpt-y" }] } },
  );
  const chatId = ws.createChat("pip");
  const models = await ws.models();
  const x = models.find((m) => m.id === "gpt-x");
  assert.ok(x?.available);
  await ws.setModel("subagents", null, { model: "gpt-x", provider: x.provider, reasoningEffort: "low" });
  assert.deepEqual(ws.state.settings.subagentModel, { model: "gpt-x", provider: x.provider, ...(x.source && { source: x.source }), reasoningEffort: "low" });
  await assert.rejects(() => ws.setModel("subagents", null, { model: "gpt-x", provider: x.provider }, "fast"), /Unknown fast mode or scope/);

  const childModel = () => {
    const child = [...log.configs.keys()].filter((k) => k.includes("-sub-")).at(-1);
    return [log.configs.get(child).model, log.configs.get(child).inference?.reasoningEffort];
  };
  // No model named: the default, with its thinking level. The guidance names it.
  asked.push(undefined);
  await ws.send(chatId, "One");
  assert.deepEqual(childModel(), ["gpt-x", "low"]);
  assert.equal(ws.chat(chatId).messages.at(-1).text, x.provider + "/gpt-x");
  assert.match(log.configs.get(chatId).systemMessage.content, /It runs on the default subagents model \([^)]*gpt-x\) unless you pass `model`/);
  // A model the bot names wins.
  asked.push("gpt-y");
  await ws.send(chatId, "Two");
  assert.equal(childModel()[0], "gpt-y");
  // Cleared: the parent chat's model, as before.
  await ws.setModel("subagents", null, null);
  assert.equal(ws.state.settings.subagentModel, undefined);
  asked.push(undefined);
  await ws.send(chatId, "Three");
  assert.equal(ws.chat(chatId).messages.at(-1).text, "parent's");
});

test("a Default subagents model that is no longer offered falls back to the parent chat's model", async (t) => {
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) return { data: { content: "done" } };
    const res = JSON.parse(await session.tool("subagent_run", { async: false, task: "Work" }));
    return { data: { content: res.model ?? "parent's" } };
  });
  ws.state.settings.subagentModel = { model: "gone-model", provider: "nowhere" };
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Go");
  assert.equal(ws.chat(chatId).messages.at(-1).text, "parent's");
});

test("a person's message steers a working subagent; someone else's waits and continues it under their own name", async (t) => {
  const steers = [], parent = [];
  const { ws, log } = setup(t, undefined, { extra: { send(id, options, session) {
    const messageId = id + ":" + log.sent.length;
    const steer = options.mode === "immediate";
    if (steer) steers.push([id, options.prompt]);
    session.emit({ type: "user.message", id: messageId, data: { messageId, clientTurnId: options.clientTurnId, delivery: steer ? "steering" : undefined } });
    // The parent starts one worker and ends its turn. A worker's turn ends when the test says so.
    if (!steer && !id.includes("-sub-")) queueMicrotask(async () => {
      if (parent.push(options.prompt) === 1) await session.tool("subagent_run", { task: "Run the relay tests", label: "Test runner" });
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: parent.length === 1 ? "Started." : "[SILENT]" } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
    });
    return Promise.resolve(messageId);
  } } });
  const end = (sid, content) => {
    const session = log.sessions.get(sid);
    session.emit({ type: "assistant.message", data: { content } });
    session.emit({ type: "session.idle", data: { mode: "interactive" } });
  };
  const id = ws.createChat("pip");
  await ws.send(id, "Start");
  const agent = ws.state.runs[0].agents[0];
  const childSession = [...log.sessions.keys()].find((key) => key.includes("-sub-"));
  await until(() => ws.childWork.live.get(agent.id)?.task.steer, "the worker's steer channel");
  assert.equal(ws.snapshot().childWork[0].messageable, true);

  assert.deepEqual(ws.subagents.message(id, agent.id, "Only the **relay** suite  "), { delivery: "steer" });
  await until(() => steers.length === 1, "the steer");
  assert.equal(steers[0][0], childSession);
  assert.match(steers[0][1], /wrote this to you directly[^\n]*\nOnly the \*\*relay\*\* suite  $/);
  await until(() => !agent.queued, "the steered message to leave the queue");
  assert.deepEqual(agent.messages.map((m) => [m.role, m.text, m.steered]), [["user", "Only the **relay** suite  ", true]]);

  // A live session carries its turn's permissions: a member's message never enters the owner's turn.
  const member = { memberId: "m1", name: "Sam" };
  assert.deepEqual(ws.subagents.message(id, agent.id, "And the docs?", { author: member }), { delivery: "queue" });
  await tick(5);
  assert.equal(steers.length, 1);
  assert.deepEqual(ws.childWorkDetail(id, agent.id).queued.map((m) => [m.text, m.by]), [["And the docs?", "Sam"]]);

  end(childSession, "17 of 18 pass");
  // The waiting message continues the worker in a new session that reads its conversation.
  const turns = () => log.sent.filter(([sid, , options]) => sid === childSession && options.mode !== "immediate");
  await until(() => turns().length === 2, "the follow-up turn");
  const followUp = turns()[1][1];
  assert.match(followUp, /Task:\nRun the relay tests/);
  assert.match(followUp, /Sam now writes to you directly/);
  assert.match(followUp, /The person: Only the \*\*relay\*\* suite  \n\nYou: 17 of 18 pass\n\nNew message:\nAnd the docs\?/);
  assert.match(followUp, /The request is from A member/, "the turn is the member's, with the member's tools");
  assert.equal(agent.status, "Running");
  end(childSession, "Docs are current");
  await until(() => agent.status === "Done", "the follow-up to finish");
  assert.equal(agent.result, "Docs are current");
  const detail = ws.childWorkDetail(id, agent.id);
  assert.deepEqual(detail.messages.map((m) => [m.role, m.text, m.by]), [
    ["user", "Only the **relay** suite  ", undefined],
    ["assistant", "17 of 18 pass", undefined],
    ["user", "And the docs?", "Sam"],
  ]);
  assert.equal(detail.queued, undefined);
  // The parent had not read the first answer when the follow-up began: it gets both, once.
  await until(() => parent.length === 2, "the parent to read the answers");
  assert.match(parent[1], /"earlier":\{[^}]*17 of 18 pass[^]*"result":\{[^}]*Docs are current/);
  await tick(20);
  assert.equal(parent.length, 2);
  assert.equal(ws.chat(id).childWork, undefined);
});

test("a message to a finished subagent continues it, and its new answer goes back to the parent as data", async (t) => {
  const worker = [], parent = [];
  const { ws } = setup(t, async (id, options, session) => {
    if (id.includes("-sub-")) return { data: { content: worker.push(options.prompt) === 1 ? "first answer" : "second answer" } };
    if (parent.push(options.prompt) === 1) await session.tool("subagent_run", { async: false, task: "Inspect", label: "Checker" });
    return { data: { content: parent.length === 1 ? "Parent done" : "[SILENT]" } };
  });
  const id = ws.createChat("pip");
  await ws.send(id, "Start");
  const agent = ws.state.runs[0].agents[0];
  assert.equal(agent.result, "first answer");
  assert.equal(agent.messages, undefined, "an answer is kept once, as the result");
  assert.throws(() => ws.subagents.message(id, "nope", "Hello"), /no longer listed/);
  assert.throws(() => ws.subagents.message(id, agent.id, "  "), /Write a message first/);

  assert.deepEqual(ws.subagents.message(id, agent.id, "Which file?"), { delivery: "follow-up" });
  assert.equal(agent.status, "Running");
  await until(() => agent.status === "Done", "the follow-up to finish");
  assert.equal(agent.result, "second answer");
  assert.deepEqual(agent.messages.map((m) => [m.role, m.text]), [["assistant", "first answer"], ["user", "Which file?"]]);
  assert.match(worker[1], /Task:\nInspect\n\nYou worked on the task above earlier\.[^]*You: first answer\n\nNew message:\nWhich file\?$/);
  await until(() => parent.length === 2, "the parent to read the new answer");
  assert.match(parent[1], /wrote to this subagent directly[^]*second answer/);
  // Phones and members get the run without the worker's conversation: `childWorkDetail` has it.
  const sent = lightRun(ws.state.runs.find((run) => run.agents?.includes(agent))).agents[0];
  assert.deepEqual([sent.id, sent.result, sent.messages, sent.spec], [agent.id, "second answer", undefined, undefined]);
});

test("a stopped subagent stays stopped: what waited for it goes with the person's next message", async (t) => {
  let release;
  const worker = [];
  const { ws } = setup(t, async (id, options, session) => {
    if (!id.includes("-sub-")) {
      if (options.prompt.includes("Start")) await session.tool("subagent_run", { task: "Inspect", label: "Checker" });
      return { data: { content: "[SILENT]" } };
    }
    if (worker.push(options.prompt) === 1) await new Promise((resolve) => (release = resolve));
    return { data: { content: "answer " + worker.length } };
  });
  const id = ws.createChat("pip");
  await ws.send(id, "Start");
  const agent = ws.state.runs[0].agents[0];
  await until(() => release, "the worker to start");
  // This fake harness takes no message mid-turn, so the message waits.
  assert.deepEqual(ws.subagents.message(id, agent.id, "Also check tax"), { delivery: "queue" });
  ws.stopHelper(id, agent.id);
  release();
  await until(() => agent.status === "Stopped", "the stop");
  await tick(20);
  assert.equal(worker.length, 1, "nothing restarts a worker the person stopped");
  assert.equal(agent.queued.length, 1);
  ws.subagents.recover();
  await tick(20);
  assert.equal(worker.length, 1, "a restart leaves it stopped too");
  ws.subagents.message(id, agent.id, "Go on");
  await until(() => agent.status === "Done", "the follow-up");
  assert.match(worker[1], /New message:\nAlso check tax\n\nGo on$/);
  assert.equal(agent.queued, undefined);
});
