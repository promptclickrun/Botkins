import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "./starter.mjs";
import { parseStandardCommand, runStandardComputer } from "../desktop/computer-standard.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-cua-driver.mjs", import.meta.url));
const say = (tool, args, reason = "Next step") => JSON.stringify({ tool, ...(args && { args }), reason });

// A scripted model: each entry sees the parsed prompt and the request, and returns reply text.
function model(script) {
  const requests = [];
  const stream = async function* (request) {
    const prompt = JSON.parse(request.prompt);
    requests.push({ ...request, parsed: prompt });
    const next = script[requests.length - 1];
    assert.ok(next, `unexpected model request ${requests.length}`);
    const text = typeof next === "function" ? await next(prompt, request) : next;
    yield text.slice(0, 7);
    yield text.slice(7);
  };
  return { stream, requests };
}

const actSchema = { type: "object", additionalProperties: false, required: ["action", "pid"], properties: {
  action: { type: "string", enum: ["click", "type_text"] }, pid: { type: "integer", minimum: 1 }, window_id: { type: "string" },
  element_token: { type: "string" }, text: { type: "string" }, delivery_mode: { type: "string", enum: ["background", "foreground"] } } };
const observeSchema = { type: "object", additionalProperties: false, required: ["pid"], properties: {
  pid: { type: "integer", minimum: 1 }, window_id: { type: "string" }, include_screenshot: { type: "boolean" } } };

function fakeTools({ remote = false, act, observe } = {}) {
  const p = remote ? "node_computer_" : "computer_";
  const host = remote ? { host: { type: "string" } } : {};
  const calls = [];
  const wrap = (name, fn) => async (args, invocation) => { calls.push([name, args, invocation]); return fn(args); };
  const tools = [
    { name: p + "observe", parameters: { ...observeSchema, required: [...(remote ? ["host"] : []), "pid"], properties: { ...host, ...observeSchema.properties } },
      handler: wrap("observe", observe ?? (() => JSON.stringify({ ...(remote && { host: { serverId: "node-1", name: "Mac" } }), pid: 7, elements: [{ element_token: "t1", role: "AXButton" }] }))) },
    { name: p + "act", parameters: { ...actSchema, required: [...(remote ? ["host"] : []), "action", "pid"], properties: { ...host, ...actSchema.properties } },
      handler: wrap("act", act ?? (() => JSON.stringify({ ok: true, delivery_mode: "background", effect: { delivered: true }, escalation: { suggested: false } }))) },
  ];
  return { tools, calls };
}

function run(opts) {
  const controller = new AbortController();
  const checks = [];
  return {
    controller, checks,
    promise: runStandardComputer({ goal: "Press OK", signal: controller.signal, check: name => checks.push(name), invocation: { toolCallId: "call-1" }, ...opts }),
  };
}

test("standard protocol accepts one schema-bound command and rejects extra fields, unknown tools, host overrides and bad reasons", () => {
  const { tools } = fakeTools({ remote: true });
  const available = new Map(tools.map(t => [t.name.slice(14), { ...t, parameters: { ...t.parameters, properties: { pid: { type: "integer", minimum: 1 } }, required: ["pid"] } }]));
  assert.deepEqual(parseStandardCommand("```json\n" + say("observe", { pid: 7 }) + "\n```", available), { tool: "observe", args: { pid: 7 }, reason: "Next step" });
  assert.deepEqual(parseStandardCommand(say("done", null, "Saw it"), available), { tool: "done", reason: "Saw it" });
  for (const bad of [say("observe", { pid: 7, host: "other" }), say("observe", { pid: 0 }), say("observe", { pid: 7 }, "a\nb"), say("shell", {}),
    say("done", {}), JSON.stringify({ tool: "observe", args: { pid: 7 }, reason: "x", extra: 1 }), say("observe", { pid: 7 }) + say("done"), "[]", "OK"])
    assert.throws(() => parseStandardCommand(bad, available), /invalid command/);
});

test("an action is verified by a fresh observation of the same window before done is accepted", async () => {
  const { tools, calls } = fakeTools();
  const reports = [];
  const { stream, requests } = model([
    say("done", null, "Too early"),
    p => { assert.match(p.notice, /Observe the window/); return say("observe", { pid: 7, window_id: "w1" }); },
    say("act", { action: "click", pid: 7, window_id: "w1", element_token: "t1" }),
    p => { assert.ok(p.history.at(-1).after); return say("done", null, "OK pressed"); },
  ]);
  const { promise, checks } = run({ tools, stream, report: r => reports.push(r) });
  const result = await promise;
  assert.deepEqual(result, { status: "completed", summary: "OK pressed", actions: 1, observations: 2 });
  assert.deepEqual(calls.map(c => [c[0], c[1]]), [["observe", { pid: 7, window_id: "w1" }], ["act", { action: "click", pid: 7, window_id: "w1", element_token: "t1" }], ["observe", { pid: 7, window_id: "w1" }]]);
  assert.ok(calls.every(c => c[2].toolCallId === "call-1"));
  assert.ok(checks.includes("computer_act") && checks.includes("computer_observe"));
  assert.deepEqual(reports, [{ action: "click", step: 1, x: undefined, y: undefined }]);
  assert.ok(requests.every(r => !r.images));
});

test("remote tools receive only the pinned host and a result from another computer stops the task", async () => {
  const { tools, calls } = fakeTools({ remote: true });
  const { stream } = model([say("observe", { pid: 7 }), say("done", null, "Seen")]);
  assert.equal((await run({ tools, stream, host: " node-1 " }).promise).status, "completed");
  assert.deepEqual(calls[0][1], { host: "node-1", pid: 7 });
  await assert.rejects(run({ tools, stream: model([]).stream }).promise, /Choose one computer/);
  await assert.rejects(run({ tools: fakeTools().tools, stream: model([]).stream, host: "node-1" }).promise, /Choose one computer/);

  const moved = fakeTools({ remote: true, observe: () => JSON.stringify({ host: { serverId: "node-2" }, pid: 7 }) });
  const r = await run({ tools: moved.tools, stream: model([say("observe", { pid: 7 }), say("observe", { pid: 7 }), say("observe", { pid: 7 }), say("observe", { pid: 7 }), say("pause", null, "x")]).stream, host: "node-1" }).promise;
  assert.equal(r.status, "paused");
  assert.equal(r.observations, 0);
});

test("uncertain, failed or unverified actions pause without replaying the input", async () => {
  const cases = {
    undelivered: { act: () => JSON.stringify({ ok: true, effect: { delivered: false } }) },
    thrown: { act: () => { throw new Error("Native input failed. Observe before retrying."); } },
    unobserved: { observe: (() => { let n = 0; return () => { if (n++) throw new Error("gone"); return JSON.stringify({ pid: 7 }); }; })() },
    declined: { act: () => { throw new Error("The person declined this computer action."); } },
  };
  for (const [name, opts] of Object.entries(cases)) {
    const { tools, calls } = fakeTools(opts);
    const { stream } = model([say("observe", { pid: 7 }), say("act", { action: "click", pid: 7, element_token: "t1" })]);
    const result = await run({ tools, stream }).promise;
    assert.equal(result.status, "paused", name);
    assert.equal(result.actions, 1, name);
    assert.equal(calls.filter(c => c[0] === "act").length, 1, name);
  }
});

test("foreground delivery needs an escalation hint for that app and repeated invalid replies pause", async () => {
  let n = 0;
  const { tools, calls } = fakeTools({ act: () => JSON.stringify({ ok: true, effect: { delivered: true }, escalation: { suggested: n++ === 0 } }) });
  const fg = { action: "click", pid: 7, element_token: "t1", delivery_mode: "foreground" };
  const { stream } = model([
    say("observe", { pid: 7 }), say("act", fg),
    p => { assert.match(p.notice, /background delivery/); return say("act", { ...fg, delivery_mode: "background" }); },
    say("act", fg), say("done", null, "Pressed"),
  ]);
  assert.equal((await run({ tools, stream }).promise).status, "completed");
  assert.deepEqual(calls.filter(c => c[0] === "act").map(c => c[1].delivery_mode), ["background", "foreground"]);

  const bad = await run({ tools, stream: model(["no", "{}", say("act", { action: "click", pid: 7, host: "x" })]).stream }).promise;
  assert.deepEqual(bad, { status: "paused", summary: "The computer model sent an invalid command. Check the screen before continuing.", actions: 0, observations: 0 });
});

test("steering discards a reply planned for old instructions and model failures fail closed", async () => {
  const owner = { revision: 0, text: "" };
  const { tools, calls } = fakeTools();
  const { stream, requests } = model([
    () => { owner.revision++; owner.text = "Press Cancel instead"; return say("act", { action: "click", pid: 7, element_token: "ok" }); },
    p => { assert.equal(p.correction, "Press Cancel instead"); return say("observe", { pid: 7 }); },
    say("pause", null, "Needs the owner"),
  ]);
  const result = await run({ tools, stream, steering: () => owner }).promise;
  assert.equal(result.status, "paused");
  assert.equal(requests.length, 3);
  assert.ok(!calls.some(c => c[0] === "act"));

  // A correction during an approval cancels it; the next action must wait for a fresh observation.
  const steered = { revision: 0, text: "" };
  const interrupted = fakeTools({ act: () => { steered.revision++; steered.text = "Use Cancel"; throw new Error("aborted"); } });
  const replan = model([
    say("observe", { pid: 7 }), say("act", { action: "click", pid: 7, element_token: "ok" }),
    p => { assert.equal(p.correction, "Use Cancel"); return say("act", { action: "click", pid: 7, element_token: "cancel" }); },
    p => { assert.match(p.notice, /may or may not have happened/); return say("pause", null, "Re-check first"); },
  ]);
  assert.equal((await run({ tools: interrupted.tools, stream: replan.stream, steering: () => steered }).promise).status, "paused");
  assert.equal(interrupted.calls.filter(c => c[0] === "act").length, 1);

  const broken = async function* () { yield ""; throw new Error("The computer-use model stream failed."); };
  await assert.rejects(run({ tools, stream: broken }).promise, /model stream failed/);
  const huge = async function* () { yield "x".repeat(9000); };
  assert.equal((await run({ tools, stream: huge, limits: { invalid: 0 } }).promise).status, "paused");
});

test("stop aborts a pending approval and a lost turn wins over the handler's error", async () => {
  const entered = Promise.withResolvers();
  const { tools } = fakeTools({ act: () => { entered.resolve(); return new Promise(() => {}); } });
  const { stream } = model([say("observe", { pid: 7 }), say("act", { action: "click", pid: 7, element_token: "t1" })]);
  const r = run({ tools, stream });
  await entered.promise;
  r.controller.abort();
  await assert.rejects(r.promise, { name: "AbortError" });

  let live = true;
  const lost = fakeTools({ act: () => { live = false; throw new Error("This turn is no longer active."); } });
  const check = () => { if (!live) throw new Error("Computer use is no longer available in this turn."); };
  await assert.rejects(runStandardComputer({ goal: "x", signal: new AbortController().signal, tools: lost.tools, check,
    stream: model([say("observe", { pid: 7 }), say("act", { action: "click", pid: 7, element_token: "t1" })]).stream }), /no longer available/);
});

function workspace(t, { computerUse = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-standard-cua-"));
  const log = join(dir, "cua.jsonl");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = async () => ({ setTools: async () => {}, on: () => () => {}, disconnect: async () => {}, send: async () => "m1" });
  const ws = new Workspace(dir, async () => ({ createSession: session, resumeSession: session, deleteSession: async () => {} }), () => {}, {
    computerUse: { command: process.execPath, args: [FIXTURE], env: { FAKE_CUA_LOG: log } },
  });
  t.after(() => ws.computerUse.close());
  ws.setPreferences({ computerUse, approval: "ask" });
  ws.state.settings.computerUseModel = { provider: "fake", model: "vision" };
  ws.resolveComputerUseModel = async () => ({ provider: "fake", model: "vision" });
  const readLog = () => { try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  return { ws, readLog };
}

function turn(t, ws) {
  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "run-std", chatId: chat.id, botId: "pip" };
  const task = { stopped: false, run };
  ws.active.set(chat.id, task);
  t.after(() => ws.active.delete(chat.id));
  return { chat, run, task, bot: ws.bot("pip") };
}

function useModel(ws, script) {
  const m = model(script);
  ws.computerUse.sessions.adapters = {
    duplex: { supportsComputerDuplex: () => false },
    inference: { checkComputerModel: async () => {}, streamComputerModel: (_ws, _selection, options) => m.stream(options) },
  };
  return m;
}

// Approves every card until the task returns. Returns the card titles in order.
async function approveAll(ws, pending) {
  const titles = [];
  let finished = false;
  const done = pending.finally(() => { finished = true; });
  while (!finished) {
    const card = ws.interactions.snapshot()[0];
    if (card) { titles.push(card.title); ws.interactions.respond(card.id, { action: "approve" }); continue; }
    await Promise.race([once(ws.events, "request"), done.catch(() => {})]);
  }
  return { titles, result: JSON.parse(await pending) };
}

test("computer_task drives the real local computer_* tools: approval, background delivery and read-back", async t => {
  const { ws, readLog } = workspace(t);
  const { chat, run, task, bot } = turn(t, ws);
  const tools = ws.sessionTools(bot, chat, run, task);
  assert.ok(!tools.some(tool => /^computer_(act|observe)$/.test(tool.name)));
  const computerTask = tools.find(tool => tool.name === "computer_task");
  const { requests } = useModel(ws, [
    say("apps", {}),
    p => { assert.equal(JSON.parse(p.history[0].result).apps[0].pid, 4242); return say("observe", { pid: 4242, include_screenshot: true }); },
    (p, request) => { assert.equal(request.images[0].mimeType, "image/jpeg"); assert.doesNotMatch(request.prompt, /\/9j\//); return say("act", { action: "click", pid: 4242, element_token: "tok-submit" }); },
    p => { assert.ok(JSON.parse(p.history.at(-1).after).elements.length); return say("done", null, "Signed in"); },
  ]);
  const { titles, result } = await approveAll(ws, computerTask.handler({ goal: "Press Sign In" }, { toolCallId: "outer" }));
  assert.equal(titles.length, 2);
  assert.match(titles[0], /Share app observations/);
  assert.equal(result.status, "completed");
  assert.equal(result.mode, "standard");
  assert.equal(result.actions, 1);
  assert.equal(requests.length, 4);
  const calls = readLog().map(c => c.name);
  assert.equal(calls.filter(n => n === "click").length, 1);
  assert.equal(readLog().find(c => c.name === "click").args.delivery_mode, "background");
  assert.equal(calls.slice(calls.indexOf("click") + 1).filter(n => n === "get_window_state").length, 1);
});

test("computer_task refuses typing into a secure field before any prompt and pauses without input", async t => {
  const { ws, readLog } = workspace(t);
  const { chat, run, task, bot } = turn(t, ws);
  const computerTask = ws.sessionTools(bot, chat, run, task).find(tool => tool.name === "computer_task");
  useModel(ws, [say("observe", { pid: 4242 }), say("act", { action: "type_text", pid: 4242, element_token: "tok-password", text: "hunter2" })]);
  const { titles, result } = await approveAll(ws, computerTask.handler({ goal: "Sign in" }, {}));
  assert.equal(result.status, "paused");
  assert.equal(titles.length, 1, "only the consent card: the secure field is refused before an action prompt");
  assert.ok(!readLog().some(c => c.name === "type_text"));
  assert.doesNotMatch(JSON.stringify(result), /hunter2/);
});

test("node_computer_task pins one paired host for every node_computer_* call and verifies after input", async t => {
  const { ws: node, readLog } = workspace(t);
  const { ws } = workspace(t, { computerUse: false });
  const peer = { profileId: "prof-1", serverId: "srv-caller", serverKey: "key-caller", targetId: "srv-node", targetKey: "key-node", name: "Laptop", targetName: "Mac Studio", verify: async () => {} };
  node.nodeHost.setup({ name: "Mac Studio" });
  const targets = [];
  ws.teamworkPeers = {
    available: () => true,
    hosts: () => [{ serverId: "node-1", name: "Mac Studio", pin: "pair" }, { serverId: "node-2", name: "Other", pin: "other" }],
    call: (host, op, body, pin) => {
      targets.push([host, pin]);
      return op === "capabilities" ? node.nodeHost.capabilities() : node.nodeHost.receive(peer, op, body);
    },
  };
  const { chat, run, task, bot } = turn(t, ws);
  const tools = ws.teamwork.tools(bot, chat, run, task);
  assert.ok(!tools.some(tool => /^node_computer_(act|observe)$/.test(tool.name)));
  const nodeTask = tools.find(tool => tool.name === "node_computer_task");
  useModel(ws, [
    say("observe", { pid: 4242 }),
    say("act", { action: "click", pid: 4242, element_token: "tok-submit" }),
    p => { assert.ok(p.history.at(-1).after); assert.doesNotMatch(JSON.stringify(p), /node-1|serverId/); return say("done", null, "Pressed"); },
  ]);
  const { titles, result } = await approveAll(ws, nodeTask.handler({ host: "node-1", goal: "Press Sign In" }, { toolCallId: "outer" }));
  assert.match(titles[0], /Share app observations/);
  assert.equal(result.status, "completed");
  assert.equal(result.mode, "standard");
  assert.ok(targets.length && targets.every(([host, pin]) => host === "node-1" && pin === "pair"));
  assert.equal(readLog().filter(c => c.name === "click").length, 1);
  assert.ok(run.teamwork.every(entry => entry.remote.hostId === "node-1" && entry.toolCallId === "outer"));
});
