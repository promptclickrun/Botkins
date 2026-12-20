// Live: subagents and teammate asks outlive the turn that started them, on a real harness
// (Pi or the Botkins harness), with a throwaway HOME and data folder and a loopback model.
// Run: node test/child-work-live.mjs pi
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { withRuntime as runFixture } from "./fixtures/parity-runtime.mjs";
import { BotkinsEngine } from "../desktop/providers/botkins/default/index.mjs";
import { EngineInstall } from "../desktop/providers/botkins/default/install.mjs";
import { Workspace } from "./starter.mjs";

const harness = process.argv[2] ?? process.env.HARNESS ?? "pi";

// Supply the pinned binary to exercise the default engine against the same local model.
const binary = process.env.BOTKINS_ENGINE_BINARY;
const withRuntime = (id, callback) => runFixture(id, callback, id === "botkins" && binary ? {
  mainEngine: ({ dataDir, env, bridge }) => new BotkinsEngine({ dataDir, baseEnv: env, bridge,
    install: new EngineInstall({ dir: join(dataDir, "default", "bin"), onPath: async () => binary }) }),
} : {});

const name = (tools, short) => {
  const found = tools.filter((t) => t.name === short || t.name.endsWith("_" + short));
  assert.equal(found.length, 1, "expected one " + short + " on the wire");
  return found[0].name;
};
const lastTool = (messages) => {
  const m = messages.findLast((x) => x.role === "tool");
  return typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "");
};
const userText = (messages) => JSON.stringify(messages.findLast((m) => m.role === "user")?.content ?? "");
const until = async (check, ms = 30000, what = "condition") => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await delay(50); }
  assert.fail("timed out waiting for " + what);
};

/**
 * Background inference (a child, or the late-result turn) arrives while no scripted turn is active.
 * `background` answers those; the fixture routes them here.
 */
test(`${harness}: sync subagent past its wait, async subagent, teammate ask: results come back as new turns`, async () => {
  await withRuntime(harness, async (ctx) => {
    const { ws, chat, turn } = ctx;
    ws.childWork.waitMs = 1500;
    const gates = { sync: Promise.withResolvers(), async: Promise.withResolvers(), ask: Promise.withResolvers() };
    const late = [];
    ctx.background = async (req) => {
      const u = userText(req.messages);
      if (u.includes("child-sync")) return { text: "SYNC-FINDING " + (await gates.sync.promise) };
      if (u.includes("child-async")) return { text: "ASYNC-FINDING " + (await gates.async.promise) };
      if (u.includes("ask-scout")) return { text: "SCOUT-FINDING " + (await gates.ask.promise) };
      if (u.includes("result data from earlier in this chat")) { late.push(u); return { text: "Late result noted: " + (u.match(/(SYNC|ASYNC|SCOUT)-FINDING \w+/)?.[0] ?? "?") }; }
      return undefined;
    };
    let step = 0;
    const out = await turn("Start three helpers.", ({ tools, messages }) => {
      switch (++step) {
        case 1: return { name: name(tools, "subagent_run"), arguments: { task: "child-sync", label: "Sync", async: false } };
        case 2:
          assert.match(lastTool(messages), /Still running/, "sync wait should return pending, not fail");
          return { name: name(tools, "subagent_run"), arguments: { task: "child-async", label: "Async" } };
        case 3:
          assert.match(lastTool(messages), /"async":true/);
          return { name: name(tools, "ask_teammate"), arguments: { teammate: "Scout", message: "ask-scout" } };
        case 4:
          assert.match(lastTool(messages), /still working/i, "teammate wait should return pending");
          return { text: "Parent turn done." };
        default: assert.fail("extra parent request");
      }
    });
    assert.equal(out.text, "Parent turn done.");
    const run = out.run;
    assert.equal(run.status, "Completed");
    assert.deepEqual(run.agents.map((a) => a.status), ["Running", "Running", "Running"], "all three outlive the turn");
    assert.equal(ws.active.has(chat.id), false, "parent turn is over");
    const before = chat.messages.length;
    for (const key of ["sync", "async", "ask"]) gates[key].resolve(key + "ok");
    await until(() => late.length >= 3 && !ws.active.has(chat.id) && !chat.childWork?.length, 60000, "three late deliveries");
    const texts = chat.messages.slice(before).map((m) => m.text).join("\n");
    for (const tag of ["SYNC-FINDING syncok", "ASYNC-FINDING asyncok", "SCOUT-FINDING askok"]) assert.ok(texts.includes("Late result noted: " + tag), "missing delivery of " + tag + " in\n" + texts);
    console.log("# evidence: late turns in same chat:\n" + chat.messages.slice(before).map((m) => "#   " + m.role + ": " + m.text).join("\n"));
  });
});

test(`${harness}: subagent_stop and Activity Stop end a child after its turn, with no late turn`, async () => {
  await withRuntime(harness, async (ctx) => {
    const { ws, chat, turn } = ctx;
    let late = 0;
    const hold = Promise.withResolvers();
    ctx.background = async (req) => {
      const u = userText(req.messages);
      if (u.includes("result data from earlier")) { late++; return { text: "late" }; }
      if (u.includes("child-")) return { text: await hold.promise };
      return undefined;
    };
    let step = 0, ids = [];
    await turn("Start two, stop one.", ({ tools, messages }) => {
      switch (++step) {
        case 1: return { name: name(tools, "subagent_run"), arguments: { tasks: [{ task: "child-a", label: "A" }, { task: "child-b", label: "B" }] } };
        case 2:
          ids = JSON.parse(lastTool(messages)).subagents.map((s) => s.id);
          // Deferred tool loading exposes stop through the dispatcher.
          return tools.some(t => t.name.endsWith("subagent_stop"))
            ? { name: name(tools, "subagent_stop"), arguments: { id: ids[0] } }
            : { name: name(tools, "tool_call"), arguments: { name: "subagent_stop", args: { id: ids[0] } } };
        case 3:
          assert.match(lastTool(messages), /Stopped/);
          return { text: "ok" };
        default: assert.fail("extra");
      }
    });
    const run = ws.state.runs.find((r) => r.chatId === chat.id && r.agents?.length);
    assert.equal(run.agents.find((a) => a.id === ids[0]).status, "Stopped");
    assert.equal(run.agents.find((a) => a.id === ids[1]).status, "Running");
    await ws.stopHelper(chat.id, ids[1]);
    await until(() => run.agents.find((a) => a.id === ids[1]).status === "Stopped", 15000, "Activity stop");
    hold.resolve("too late");
    await delay(1500);
    assert.equal(late, 0, "a stopped child starts no turn");
    assert.equal(chat.childWork, undefined);
  });
});

test(`${harness}: Stop on the parent turn leaves a child running`, async () => {
  await withRuntime(harness, async (ctx) => {
    const { ws, chat } = ctx;
    const hold = Promise.withResolvers(), started = Promise.withResolvers(), parentHang = Promise.withResolvers();
    const late = [];
    ctx.background = async (req) => {
      const u = userText(req.messages);
      if (u.includes("result data from earlier")) { late.push(u); return { text: "got it" }; }
      if (u.includes("child-x")) { started.resolve(); return { text: "X-FINDING " + (await hold.promise) }; }
      return undefined;
    };
    let step = 0;
    const sent = ctx.turn("Start one then hang.", async ({ tools }) => {
      if (++step === 1) return { name: name(tools, "subagent_run"), arguments: { task: "child-x", label: "X", async: true } };
      await parentHang.promise;
      return { text: "never" };
    }).catch((e) => e);
    await started.promise;
    await until(() => step >= 2, 15000, "parent second request");
    await ws.stop(chat.id);
    parentHang.resolve();
    await sent;
    const run = ws.state.runs.find((r) => r.chatId === chat.id && r.agents?.length);
    assert.equal(run.agents[0].status, "Running", "parent Stop leaves the child");
    hold.resolve("survived");
    await until(() => late.length === 1 && !ws.active.has(chat.id), 30000, "delivery after parent stop");
    assert.match(late[0], /X-FINDING survived/);
  });
});

test(`${harness}: a pending delivery survives a restart`, async () => {
  await withRuntime(harness, async (ctx) => {
    const { ws, chat, dataDir, providers, bridge } = ctx;
    // A finished child whose result was saved but not yet delivered when Botkins stopped.
    chat.childWork = [{ id: "sub-restart", kind: "Subagent", botId: chat.botId, label: "Restart", runId: ws.state.runs[0]?.id, result: "RESTART-FINDING kept" }];
    ws.save();
    ws.closing = true;
    const seen = Promise.withResolvers();
    ctx.background = async (req) => {
      const u = userText(req.messages);
      if (u.includes("RESTART-FINDING")) { seen.resolve(u); return { text: "Restart result delivered." }; }
      return undefined;
    };
    const restored = new Workspace(dataDir, providers, () => {}, { bridge });
    ctx.adopt(restored);
    restored.resumeActive();
    assert.match(await seen.promise, /RESTART-FINDING kept/);
    const c = restored.chat(chat.id);
    await until(() => !restored.active.has(c.id), 30000, "restart turn end");
    assert.equal(c.childWork, undefined, "delivered once and cleared");
    assert.ok(c.messages.some((m) => m.text === "Restart result delivered."));
  });
});

test(`${harness}: a subagent can run on another configured provider and model`, async () => {
  await withRuntime(harness, async (ctx) => {
    const { ws, turn } = ctx;
    const seenModels = [];
    ctx.background = async (req) => { seenModels.push(req.model + ":" + userText(req.messages).slice(0, 80)); return userText(req.messages).includes("child-cheap") ? { text: "other-provider child" } : undefined; };
    let step = 0;
    await turn("Use the cheap model.", ({ tools, messages, model }) => {
      if (++step === 1) return { name: name(tools, "subagent_run"), arguments: { task: "child-cheap", model: ctx.altModel, async: false } };
      const res = JSON.parse(lastTool(messages));
      assert.equal(res.status, "Done", JSON.stringify(res));
      assert.equal(res.model, ctx.altModel);
      return { text: "ok" };
    });
    assert.ok(seenModels.some((m) => m.startsWith(ctx.altModel.split("/").pop() + ":")), "child request went to the alternate model, saw " + seenModels);
  });
});

test(`${harness}: a child still running when Botkins stops is reported after restart, not lost`, async () => {
  await withRuntime(harness, async (ctx) => {
    const { ws, chat, dataDir, providers, bridge, turn } = ctx;
    const started = Promise.withResolvers();
    ctx.background = async (req) => {
      const u = userText(req.messages);
      if (u.includes("child-long")) { started.resolve(); await new Promise(() => {}); }
      return undefined;
    };
    let step = 0;
    await turn("Start a long one.", ({ tools }) =>
      ++step === 1 ? { name: name(tools, "subagent_run"), arguments: { task: "child-long", label: "Long", async: true } } : { text: "ok" });
    await started.promise;
    assert.equal(chat.childWork?.length, 1);
    // Simulate a quit: the live handle is gone, the saved record stays.
    ws.save();
    ws.closing = true;
    const seen = Promise.withResolvers();
    ctx.background = async (req) => {
      const u = userText(req.messages);
      if (u.includes("result data from earlier")) { seen.resolve(u); return { text: "Told the person it was interrupted." }; }
      return undefined;
    };
    const restored = new Workspace(dataDir, providers, () => {}, { bridge });
    ctx.adopt(restored);
    restored.resumeActive();
    assert.match(await seen.promise, /Interrupted when Botkins restarted/);
    const run = restored.state.runs.find((r) => r.agents?.length);
    assert.equal(run.agents[0].status, "Failed");
    await until(() => !restored.active.has(chat.id) && !restored.chat(chat.id).childWork, 30000, "restart delivery end");
  });
});
