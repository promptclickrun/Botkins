import { test } from "node:test";
import assert from "node:assert/strict";
import { withRuntime } from "./fixtures/parity-runtime.mjs";
import { BotkinsEngine, BotkinsSession } from "../desktop/providers/botkins/default/index.mjs";
import { OpenCodeSession } from "../desktop/providers/opencode/index.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { settle, until } from "./quiet-turns.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Compute } from "../desktop/compute/host.mjs";
import { Tasks } from "../desktop/tasks.mjs";
import { Workspace } from "./starter.mjs";

const file = process.env.BOTKINS_ENGINE_BINARY;
function native(name, body, { approve = true, supervised = false, ...options } = {}) {
  let engine;
  test(name, { skip: !file && "Set BOTKINS_ENGINE_BINARY to the pinned engine", timeout: 30000 }, () =>
    withRuntime("botkins", async ctx => {
      ctx.engine = engine;
      const { ws, chat } = ctx;
      if (approve) ws.events.on("request", view => {
        if (view.chatId === chat.id && view.kind === "permission")
          queueMicrotask(() => ws.interactions.respond(view.id, { action: "approve", reviewed: true }));
      });
      await body(ctx);
    }, { mainEngine: ({ dataDir, env, bridge }) => (engine = new BotkinsEngine({ dataDir, ...(supervised && { compute: new Compute(dataDir) }), baseEnv: env, bridge, install: { locate: async () => ({ ok: true, file }) }, ...options })) }));
}

function plan(req, status) {
  return { name: req.tools.find(t => t.name.endsWith("update_plan")).name,
    arguments: { steps: [{ id: "verify", text: "Verify the job", status }] } };
}

native("steering before the first token keeps one run and the background shell receipt", async ctx => {
  const { ws, chat, requests } = ctx;
  const waiting = Promise.withResolvers(), blocked = Promise.withResolvers();
  ctx.background = req => {
    if (requests.length === 1) return { name: "shell", arguments: { command: "sleep 2 && printf 'checked=%s' 8312", background: true } };
    if (requests.length === 2) {
      waiting.resolve();
      return blocked.promise;
    }
    if (JSON.stringify(req.messages.at(-1)).includes("checked=8312")) return { text: "Verified 8312." };
    return { text: "[SILENT]" };
  };
  const sent = ws.send(chat.id, "Run this check.");
  try {
    await waiting.promise;
    ws.submit(chat.id, "Focus on the exit code", { delivery: "steer" });
    await sent;
    assert.equal(ws.state.runs.length, 1);
    assert.equal(chat.messages.at(-1).text, "Verified 8312.");
    assert.equal(chat.messages.filter(m => m.steeredRunId === ws.state.runs[0].id).length, 1);
    assert.equal(JSON.stringify(requests[2].messages).match(/Focus on the exit code/g)?.length, 1);
    assert.equal(requests.length, 4, "no replay of the original tool");
  } finally { blocked.resolve({ text: "Stale answer" }); }
});

native("a late shell result belongs to the original plan and its final reply reaches the chat once", async ctx => {
  const { ws, chat } = ctx;
  let calls = 0, reminders = 0, deliveries = 0, checkpointed = false;
  ctx.background = req => {
    const last = JSON.stringify(req.messages.at(-1));
    if (last.includes("plan steps are still open")) { reminders++; return { text: "[SILENT]" }; }
    if (++calls === 1) return plan(req, "in_progress");
    if (calls === 2) return { name: "shell", arguments: { command: "sleep 2 && printf 'checked=%s' 7319", background: true } };
    if (last.includes("checked=7319")) { deliveries++; return plan(req, "completed"); }
    return { text: deliveries ? "Verified 7319." : "The check is running." };
  };
  const save = ws.saveRecovery.bind(ws);
  ws.saveRecovery = run => {
    save(run);
    if (run.recovery?.waitingShells && !run.recovery.draft) checkpointed = true;
  };
  await ws.send(chat.id, "Verify the job.");
  const [run] = ws.state.runs;
  assert.equal(reminders, 0, "no continuation budget spent while a confirmed job is running");
  assert.equal(deliveries, 1);
  assert.equal(checkpointed, true);
  assert.equal(ws.state.runs.length, 1);
  assert.equal(run.status, "Completed");
  assert.equal(run.stoppedOpen, undefined);
  assert.equal(run.plan.open, 0);
  assert.equal(run.steps.find(step => step.name === "shell").background, true);
  assert.equal(chat.messages.filter(m => !m.interim && m.text === "Verified 7319.").length, 1);
  assert.equal(chat.messages.filter(m => m.interim && m.text === "The check is running.").length, 1);
});

native("a command that times out into the background wakes a silent chat, including a nonzero exit", async ctx => {
  const { ws, chat } = ctx;
  let calls = 0;
  ctx.background = req => {
    if (++calls === 1) return { name: "shell", arguments: { command: "sleep 2 && exit 7", timeout: 150 } };
    const last = JSON.stringify(req.messages.at(-1));
    return { text: last.includes("Exit code: 7") ? "The check failed with exit 7." : "[SILENT]" };
  };
  await ws.send(chat.id, "Check the exit code.");
  assert.equal(calls, 3);
  assert.equal(chat.messages.at(-1).text, "The check failed with exit 7.");
  assert.equal(chat.messages.some(m => m.text.includes("[SILENT]")), false);
});

// #1418.
const WAITING = "Waiting on the full suite; it will wake me when it finishes. Nothing is pushed yet.";
native("a task that says it is waiting reaches Review only with the command's answer", async ctx => {
  const { ws, bot } = ctx;
  let calls = 0, early;
  const tasks = new Tasks(ws);
  ctx.background = req => {
    if (++calls === 1) return { name: "shell", arguments: { command: "sleep 3 && printf 'passed=%s' 5150", background: true } };
    if (!JSON.stringify(req.messages.at(-1)).includes("passed=5150")) return { text: WAITING };
    early = tasks.get(id).status;
    return { text: "All 5150 tests passed." };
  };
  const id = tasks.save({ title: "Run the suite", botId: bot.id, status: "ready" });
  ws.events.on("request", view => {
    if (view.chatId === tasks.get(id).chatId && view.kind === "permission")
      queueMicrotask(() => ws.interactions.respond(view.id, { action: "approve", reviewed: true }));
  });
  tasks.tick();
  await until(() => tasks.get(id).status !== "working", "the task to end", 25000);
  assert.equal(early, "working");
  assert.equal(tasks.get(id).status, "review");
  assert.equal(tasks.get(id).result, "All 5150 tests passed.");
  assert.equal(calls, 3);
});

/**
 * #1362: steers the reply `steers` times while the model is writing it, then runs `command`, which
 * says nothing for many quiet checks. `checks` counts the checks that found the turn alive.
 */
function steerThenQuietTool(ctx, { steers = 1, command = "sleep 2 && echo passed" } = {}) {
  const { ws, chat, engine, requests } = ctx;
  const held = [];
  const seen = { running: false, checks: 0 };
  ctx.background = req => {
    const at = requests.length;
    if (at <= steers) {
      const blocked = Promise.withResolvers();
      held.push(blocked);
      queueMicrotask(() => ws.submit(chat.id, "Correction " + at, { delivery: "steer" }));
      return blocked.promise;
    }
    if (at === steers + 1) return { text: "Running the tests now.", name: "shell", arguments: { command } };
    return { text: "The tests passed." };
  };
  const dispatch = engine.dispatch.bind(engine);
  engine.dispatch = event => {
    if (event?.type === "session.tool.called") seen.running = true;
    if (event?.type === "session.tool.success" || event?.type === "session.tool.failed") seen.running = false;
    return ctx.lose?.(event) ? undefined : dispatch(event);
  };
  const sent = ws.send(chat.id, "Run the tests.");
  // The engine can take a while to start on a busy computer.
  void until(() => engine.open.size && [...engine.open.values()][0].turn, "the turn to start", 20000).then(() => {
    const [session] = engine.open.values();
    const alive = session.alive.bind(session);
    session.alive = () => alive().finally(() => { if (seen.running && session.turn && !session.turn.ended) seen.checks++; });
  });
  return { sent, seen, release: () => held.forEach(blocked => blocked.resolve({ text: "Stale answer" })) };
}

for (const steers of [1, 2]) native(`a quiet tool after ${steers} steer(s) never ends the turn with its progress line`, async ctx => {
  const { ws, chat, requests } = ctx;
  const { sent, seen, release } = steerThenQuietTool(ctx, { steers });
  try {
    await sent;
    assert.equal(chat.messages.at(-1).text.endsWith("The tests passed."), true, chat.messages.at(-1).text);
    assert.equal(ws.state.runs.length, 1);
    assert.equal(ws.state.runs[0].status, "Completed");
    assert.ok(seen.checks >= 3, "the tool was quiet for many checks: " + seen.checks);
    assert.equal(requests.length, steers + 2);
  } finally { release(); }
}, { quietCheckMs: 100 });

native("a steered turn whose end was never heard is still finished with its stored reply", async ctx => {
  const { ws, chat } = ctx;
  let lost = 0;
  ctx.lose = event => event?.type === "session.execution.succeeded" && ++lost;
  const { sent, release } = steerThenQuietTool(ctx, { command: "sleep 1 && echo passed" });
  try {
    await sent;
    assert.equal(lost, 1);
    assert.equal(ws.state.runs[0].status, "Completed");
    assert.equal(chat.messages.at(-1).text.endsWith("The tests passed."), true, chat.messages.at(-1).text);
  } finally { release(); }
}, { quietCheckMs: 100 });

native("Stop ends a steered turn while its tool is quiet, even when the ending is never heard", async ctx => {
  const { ws, chat, requests } = ctx;
  let stopping = false;
  ctx.lose = event => stopping && event?.type === "session.execution.interrupted";
  const { sent, seen, release } = steerThenQuietTool(ctx, { command: "sleep 20 && echo passed" });
  try {
    await until(() => seen.checks >= 2, "quiet checks during the tool", 20000);
    assert.equal(ws.active.has(chat.id), true, "the turn is still open");
    const at = Date.now();
    stopping = true;
    await ws.stop(chat.id);
    await sent;
    assert.ok(Date.now() - at < 5000);
    assert.equal(ws.state.runs[0].status, "Stopped");
    assert.equal(requests.length, 2, "nothing goes on after Stop");
  } finally { release(); }
}, { quietCheckMs: 100 });

// #1433: a steer is read while the command it arrived behind keeps running.
/** The model runs one foreground command that notes its process id, then answers each request with `answer`. */
function longCommand(ctx, { seconds = 6, answer, calls = [] }) {
  const mark = join(ctx.root, "pids");
  const command = `echo $$ >> '${mark}'; sleep ${seconds}; echo result=$((8000+123))`;
  const reads = [];
  ctx.background = req => {
    if (ctx.requests.length === 1) return { calls: [{ name: "shell", arguments: { command } }, ...calls] };
    const text = JSON.stringify(req.messages);
    reads.push({ at: Date.now(), text, last: JSON.stringify(req.messages.at(-1)) });
    return answer(text);
  };
  const pids = () => existsSync(mark) ? readFileSync(mark, "utf8").trim().split("\n").map(Number) : [];
  const alive = () => { try { process.kill(pids()[0], 0); return true; } catch { return false; } };
  const steer = text => ctx.ws.submit(ctx.chat.id, text, { delivery: "steer" });
  return { reads, pids, alive, steer, started: () => until(() => pids().length, "the command to start", 20000) };
}
const byResult = text => ({ text: text.includes("result=8123") ? "The result is 8123." : "Noted, the tests are still running." });

native("a steer behind a long command is read at once, and the command's result ends the same turn", async ctx => {
  const { ws, chat } = ctx;
  const { reads, pids, alive, steer, started } = longCommand(ctx, { answer: byResult });
  const sent = ws.send(chat.id, "Run the tests.");
  await started();
  const at = Date.now();
  steer("Use the short report");
  await until(() => reads.length, "the model to read the steer", 4000);
  assert.ok(reads[0].at - at < 3000, "read after " + (reads[0].at - at) + " ms");
  assert.match(reads[0].text, /Use the short report/);
  assert.equal(reads[0].text.includes("result=8123"), false);
  assert.equal(alive(), true, "the command keeps running");
  // Many quiet checks go by with the reply written and the command still running.
  await sleep(1500);
  assert.equal(ws.active.has(chat.id), true, "the turn waits for the result");
  await sent;
  assert.equal(pids().length, 1, "the command ran once");
  assert.equal(ws.state.runs.length, 1);
  assert.equal(ws.state.runs[0].status, "Completed");
  assert.equal(chat.messages.at(-1).text, "The result is 8123.");
  assert.equal(reads.length, 2);
  assert.equal(ws.state.runs[0].steps.find(step => step.name === "shell").background, true);
}, { quietCheckMs: 100 });

native("two steers during one command are read in order", async ctx => {
  const { ws, chat } = ctx;
  for (const together of [true, false]) {
    ctx.requests.length = 0;
    const { reads, steer, pids } = longCommand(ctx, { seconds: 4, answer: byResult });
    const before = pids().length;
    const sent = ws.send(chat.id, "Run the tests.");
    await until(() => pids().length > before, "the command to start", 20000);
    steer("First correction " + together);
    if (!together) await until(() => reads.length, "the first steer to be read", 3000);
    steer("Second correction " + together);
    await until(() => reads.some(r => r.text.includes("Second correction " + together)), "both steers to be read", 3000);
    const { text } = reads.find(r => r.text.includes("Second correction " + together));
    assert.ok(text.indexOf("First correction " + together) > 0 && text.indexOf("First correction " + together) < text.indexOf("Second correction " + together));
    assert.equal(text.split("First correction " + together).length, 2, "delivered once");
    await sent;
    assert.equal(ws.state.runs[0].status, "Completed");
    assert.equal(chat.messages.at(-1).text, "The result is 8123.");
    assert.equal(pids().length, before + 1);
  }
});

// The app supervises each command (compute/shell.mjs), and Stop reaches it there too.
for (const supervised of [false, true]) native(`Stop ends a ${supervised ? "supervised " : ""}command that a steer moved, and the model isn't called again`, async ctx => {
  const { ws, chat, requests } = ctx;
  const { reads, alive, steer, started } = longCommand(ctx, { seconds: 25, answer: byResult });
  const sent = ws.send(chat.id, "Run the tests.");
  await started();
  steer("Use the short report");
  await until(() => reads.length, "the model to read the steer", 4000);
  await sleep(300);
  assert.equal(alive(), true);
  const at = Date.now();
  await ws.stop(chat.id);
  await sent;
  assert.ok(Date.now() - at < 1500, "stopped after " + (Date.now() - at) + " ms");
  await until(() => !alive(), "the command to end", 2000);
  assert.equal(ws.state.runs[0].status, "Stopped");
  const calls = requests.length;
  await sleep(1000);
  assert.equal(requests.length, calls);
  // The chat goes on normally.
  ctx.background = () => ({ text: "Ready." });
  await ws.send(chat.id, "Are you there?");
  assert.equal(chat.messages.at(-1).text, "Ready.");
}, { supervised });

native("a steer behind a goal's command is read at once, and the goal ends with the result", async ctx => {
  const { ws, chat } = ctx;
  const { reads, pids, steer, started } = longCommand(ctx, { answer: text => {
    const done = text.includes("result=8123");
    if (text.includes("reviewer for the session")) return { text: JSON.stringify(done ? { verdict: "done", reason: "Tests passed." } : { verdict: "wait", reason: "The tests are running." }) };
    return byResult(text);
  } });
  await ws.submit(chat.id, "/goal Run the tests.", { allowScript: true });
  const { done } = ws.active.get(chat.id);
  await started();
  const at = Date.now();
  steer("Use the short report");
  await until(() => reads.length, "the model to read the steer", 4000);
  assert.ok(reads[0].at - at < 3000);
  assert.match(reads[0].text, /Use the short report/);
  await done;
  assert.equal(chat.chatGoal.status, "complete");
  assert.equal(chat.messages.at(-1).text.endsWith("The result is 8123."), true, chat.messages.at(-1).text);
  assert.equal(pids().length, 1);
});

native("a turn that fails after a steer leaves no command running and no reply behind it", async ctx => {
  const { ws, chat, requests, engine } = ctx;
  const { reads, alive, steer, started } = longCommand(ctx, { seconds: 25, answer: byResult });
  const dispatch = engine.dispatch.bind(engine);
  engine.dispatch = event => dispatch(reads.length === 1 && event?.type === "session.execution.succeeded" ?
    { ...event, type: "session.execution.failed", data: { ...event.data, error: { message: "The model is unavailable." } } } : event);
  const sent = ws.send(chat.id, "Run the tests.").catch(() => {});
  await started();
  steer("Use the short report");
  await sent;
  assert.equal(ws.state.runs[0].status, "Needs you");
  await until(() => !alive(), "the command to end", 2000);
  const calls = requests.length;
  await sleep(1000);
  assert.equal(requests.length, calls);
});

native("Stop right after a steer ends the command, moved or not", async ctx => {
  const { ws, chat } = ctx;
  for (const wait of [0, 5, 20, 60]) {
    ctx.requests.length = 0;
    rmSync(join(ctx.root, "pids"), { force: true });
    const { alive, steer, started } = longCommand(ctx, { seconds: 25, answer: byResult });
    const sent = ws.send(chat.id, "Run the tests.");
    await started();
    steer("Use the short report");
    await sleep(wait);
    await ws.stop(chat.id);
    await sent;
    await until(() => !alive(), "the command to end after " + wait + " ms", 2000);
    assert.equal(ws.state.runs[0].status, "Stopped");
  }
});

native("an approval beside a moved command stays open, and its command doesn't hold the steer either", async ctx => {
  const { ws, chat } = ctx;
  const mark = join(ctx.root, "second");
  const asks = [];
  ws.events.on("request", view => { if (view.chatId === chat.id && view.kind === "permission") asks.push(view); });
  const { reads, alive, steer, started } = longCommand(ctx, { seconds: 5,
    answer: text => ({ text: text.includes("result=8123") && text.includes("second=9001") ? "Both passed." : "Noted, the tests are still running." }),
    calls: [{ name: "shell", arguments: { command: `echo $$ >> '${mark}'; sleep 5; echo second=$((9000+1))` } }] });
  const approve = which => ws.interactions.respond(asks.find(view => JSON.stringify(view).includes(which)).id, { action: "approve", reviewed: true });
  const sent = ws.send(chat.id, "Run both.");
  await until(() => asks.length === 2, "both approvals", 20000);
  approve("/pids");
  await started();
  steer("Use the short report");
  await sleep(1000);
  assert.equal(existsSync(mark), false);
  assert.equal(alive(), true);
  assert.equal(reads.length, 0, "the engine waits for the approval");
  const at = Date.now();
  approve("/second");
  await until(() => reads.length, "the model to read the steer", 4000);
  assert.ok(Date.now() - at < 3000);
  assert.match(reads[0].text, /Use the short report/);
  await sent;
  assert.equal(ws.state.runs[0].status, "Completed");
  assert.match(chat.messages.at(-1).text, /Both passed\.$/);
}, { approve: false });

// Event-level tests run without an engine binary in ordinary PR CI.
function fixture() {
  const events = [];
  let finishes = 0;
  const provider = { results: new Map(), timings: new Map(), registry: new Map(), sessions: new Map() };
  const session = Object.assign(new BotkinsSession(provider, { sessionId: "s", model: {} }), {
    sessionId: "s", plan: { rows: [{ id: "a", status: "pending" }] },
    turn: { posted: true, started: 100, text: ["Checking."], resolve() { finishes++; } },
  });
  session.on(event => events.push(event));
  const emit = (type, data = {}) => session.received({ type: "session." + type, data: { sessionID: "s", ...data } });
  const launch = (id, background = true, command = "npm test") => {
    session.calls.set(id, { name: "shell", input: { command, background } });
    session.tools.set(id, { name: "shell", started: true });
    emit("tool.success", { id, content: [], metadata: { status: "running", shellID: id } });
  };
  const enqueue = id => emit("inbox.enqueued", { inboxID: "note-" + id, item: { payload: { metadata: { source: "shell", shellID: id, state: "completed" } } } });
  const deliver = id => emit("inbox.delivered", { inboxID: "note-" + id });
  const finish = () => session.finishExecution(session.turn);
  return { session, emit, events, launch, enqueue, deliver, finish, finishes: () => finishes };
}

test("wait for both receipts, never an enqueue, duplicate, foreign result or user steer", async () => {
  const { session, emit, launch, enqueue, deliver, finish, finishes } = fixture();
  launch("one"); launch("two"); enqueue("one");
  await finish();
  assert.equal(finishes(), 0);
  session.turn.pendingSteers = 1;
  deliver("one"); deliver("one"); launch("one");
  enqueue("two");
  emit("inbox.delivered", { sessionID: "other", inboxID: "note-two" });
  enqueue("unrelated"); deliver("unrelated");
  await finish();
  assert.equal(finishes(), 0);
  assert.equal(session.turn.pendingSteers, 1);
  session.turn.pendingSteers = 0;
  deliver("two"); await finish();
  assert.equal(finishes(), 1);
});

test("foreground timeout still needs its result without a plan or an explicit promise", async () => {
  const { session, launch, finish, finishes } = fixture();
  session.plan.rows = [];
  session.turn.text = ["The tests are still running."];
  launch("timed-out", false); await finish();
  assert.equal(finishes(), 0);
});

test("steering never interrupts a replacement generation or turns a later Stop into a resume", async () => {
  const { session, emit, finishes } = fixture();
  session.promptPayload = () => ({});
  let holds = 0;
  const entry = { owner: session, generation: { hold() { holds++; return () => {}; } } };
  session.provider.registry.set(session.sessionId, entry);
  let posts = 0;
  const api = { async post(path) {
    if (path.endsWith("/prompt")) return { data: { id: "steer-" + ++posts } };
    return { interrupted: false };
  } };
  const admitted = session.postSteer(api, session.sessionId, session.turn, { prompt: "New direction" });
  session.provider.registry.set(session.sessionId, { ...entry });
  assert.equal(await admitted, true);
  assert.equal(holds, 0, "the stream changed owners during admission");
  assert.equal(await session.postSteer(api, session.sessionId, session.turn, { prompt: "Shorter" }), true);
  assert.equal(holds, 1);
  assert.equal(posts, 2, "a declined interrupt must not post a third prompt");
  emit("execution.interrupted", { reason: "user" });
  assert.equal(session.turn.stopReason, "interrupted");
  assert.equal(finishes(), 1);
});

/** A fixture whose engine takes steers and records what else it is asked. */
function steering() {
  const f = fixture();
  const calls = [];
  let steers = 0;
  const api = {
    async post(path) {
      if (path.endsWith("/prompt")) return { data: { id: "steer-" + ++steers } };
      calls.push(path.split("/").at(-1));
      return null;
    },
    async delete(path) { calls.push("delete " + path.split("/").at(-1)); },
  };
  f.session.promptPayload = () => ({});
  f.session.provider.serverIfRunning = async () => api;
  f.session.startShellPoller = () => {};
  const run = (id, name = "shell") => {
    f.emit("tool.input.started", { id, name });
    f.emit("tool.called", { id, name, input: { command: "npm test" } });
    if (name === "shell") f.emit("tool.progress", { id, metadata: { shellID: "sh-" + id } });
  };
  const moved = id => f.emit("tool.success", { id, content: [], metadata: { status: "running", shellID: "sh-" + id } });
  const receipt = id => { f.enqueue("sh-" + id); f.deliver("sh-" + id); };
  const steer = () => f.session.postSteer(api, "s", f.session.turn, {});
  const read = n => f.emit("inbox.delivered", { inboxID: "steer-" + n });
  return { ...f, calls, run, moved, receipt, steer, read };
}

test("a steer moves a running command to the background, and asks again until it has moved", async () => {
  const { session, calls, run, moved, steer, read, receipt, finish, finishes } = steering();
  session.plan.rows = [];
  run("a");
  await sleep(20);
  assert.deepEqual(calls, [], "nothing moves without a steer");
  await steer();
  await until(() => calls.length === 2, "a second request, as the first came too early");
  moved("a"); read(1);
  await sleep(350);
  assert.deepEqual(calls, ["background", "background"]);
  session.turn.text = ["Noted."];
  await finish();
  assert.equal(finishes(), 0, "the result is still owed");
  receipt("a");
  session.turn.text = ["All passed."];
  await finish();
  assert.equal(finishes(), 1);
});

test("a steer leaves tools that can't move alone, and moves a command that starts behind it", async () => {
  const { session, calls, run, moved, steer, read } = steering();
  run("edit", "edit"); run("ask", session.bridgeName + "_ask_user");
  await steer();
  await sleep(150);
  assert.deepEqual(calls, []);
  // Approved only now.
  run("b");
  await until(() => calls.length, "the request");
  assert.equal(calls[0], "background");
  moved("b"); read(1);
  run("c");
  await sleep(250);
  assert.equal(calls.length, 1, "a command the model starts after reading the steer runs in the foreground");
});

test("a failed move keeps the steer and leaves the command alone", async t => {
  t.mock.method(console, "warn", () => {});
  const { session, run, steer, emit } = steering();
  const api = await session.provider.serverIfRunning();
  const post = api.post;
  api.post = async (path, ...rest) => { if (path.endsWith("/background")) throw new Error("busy"); return post(path, ...rest); };
  run("a");
  assert.equal(await steer(), true);
  await sleep(350);
  assert.equal(console.warn.mock.callCount(), 1);
  assert.equal(session.turn.steerIds.size, 1);
  emit("tool.success", { id: "a", content: [], metadata: { status: "completed" } });
  assert.equal(session.movedShells.size, 0);
});

test("Stop ends a moved command and interrupts only after its receipt", async () => {
  for (const idle of [true, false]) {
    const { session, calls, run, moved, steer, read, finish, finishes, enqueue, deliver } = steering();
    run("a"); await steer();
    await until(() => calls.length, "the move");
    moved("a"); read(1);
    if (idle) await finish();
    calls.length = 0;
    const stopped = session.abort();
    await until(() => calls.length, "the command to be ended");
    enqueue("sh-a");
    await sleep(20);
    // An idle session starts again on the receipt. A busy one can be interrupted at once.
    assert.deepEqual(calls, idle ? ["delete sh-a"] : ["delete sh-a", "interrupt"]);
    deliver("sh-a");
    await stopped;
    assert.deepEqual(calls, ["delete sh-a", "interrupt"]);
    if (!idle) session.received({ type: "session.execution.interrupted", data: { sessionID: "s", reason: "user" } });
    assert.equal(finishes(), 1);
  }
});

test("a lost enqueue cannot consume an in-flight steer, including delivery before the POST returns", async () => {
  const { session, launch, emit } = fixture();
  session.promptPayload = () => ({});
  session.turn.pendingSteers = 1;
  launch("job");
  const post = Promise.withResolvers();
  const posting = session.postSteer({ post: () => post.promise }, "s", session.turn, {});
  emit("inbox.delivered", { inboxID: "missing-enqueue" });
  assert.equal(session.turn.pendingSteers, 1);
  emit("inbox.delivered", { inboxID: "actual-steer" });
  post.resolve({ data: { id: "actual-steer" } });
  await posting;
  assert.equal(session.turn.pendingSteers, 0);
  session.turn.pendingSteers = 1;
  emit("inbox.delivered", { inboxID: "actual-steer" });
  assert.equal(session.turn.pendingSteers, 1);
});

test("a reconnect snapshot cannot finish the turn with a stale reply after live delivery", async () => {
  const { session, launch, enqueue, deliver, finish, finishes } = fixture();
  launch("job"); enqueue("job"); await finish();
  session.provider.serverIfRunning = async () => ({ get: async path => {
    if (!path.includes("/message?")) return { data: { id: "s", time: { idle: 180 } } };
    deliver("job");
    return { data: [{ type: "assistant", time: { created: 150 }, content: [{ type: "text", text: "Old progress" }] }] };
  } });
  await session.resync({ strict: true });
  assert.equal(finishes(), 0);
  assert.deepEqual(session.turn.text, []);
});

test("only an execution end after a steer delivery can settle a late POST", async () => {
  for (const earlyEnd of [true, false]) {
    const { session, emit, finishes } = fixture();
    session.promptPayload = () => ({});
    session.turn.pendingSteers = 1;
    const post = Promise.withResolvers();
    const posting = session.postSteer({ post: () => post.promise }, "s", session.turn, {});
    if (earlyEnd) emit("execution.succeeded");
    emit("inbox.delivered", { inboxID: "steer" });
    if (!earlyEnd) emit("execution.succeeded");
    post.resolve({ data: { id: "steer" } });
    await posting;
    assert.equal(finishes(), earlyEnd ? 0 : 1);
    if (earlyEnd) emit("execution.succeeded");
    assert.equal(finishes(), 1);
  }
});

test("reconnect must not use an interim answer from between two delivered results", async () => {
  const { session, launch, enqueue, deliver, finish, finishes } = fixture();
  launch("a"); launch("b"); await finish();
  enqueue("a"); deliver("a"); await finish();
  enqueue("b"); deliver("b");
  const receipt = (shellID, created) => ({ type: "synthetic", time: { created }, metadata: { source: "shell", shellID } });
  const answer = (text, created) => ({ type: "assistant", time: { created }, content: [{ type: "text", text }] });
  const list = [receipt("b", 160), answer("A finished; waiting for B", 150), receipt("a", 120)];
  session.provider.serverIfRunning = async () => ({ get: async path => ({ data: path.includes("/message?") ? list : { id: "s", time: { idle: 185 } } }) });
  await session.resync();
  assert.equal(finishes(), 0);
  list.unshift(answer("Both done", 170));
  await session.resync();
  assert.equal(finishes(), 1);
  assert.deepEqual(session.turn.text, ["Both done"]);
});

test("an idle question or finished server launch can be recovered without waiting on the server", async () => {
  for (const [text, open] of [["What address should I use?", true], ["Preview is running.", false]]) {
    const { session, launch, finishes } = fixture();
    if (!open) session.plan.rows = [];
    launch("server");
    session.provider.serverIfRunning = async () => ({ get: async path => ({ data: path.includes("/message?") ?
      [{ type: "assistant", time: { created: 120 }, content: [{ type: "text", text }] }] : { id: "s", time: { idle: 180 } } }) });
    await session.resync({ strict: true });
    assert.equal(finishes(), 1);
    assert.deepEqual(session.turn.text, [text]);
  }
});

test("a question or a finished server launch does not leave a waiting turn", async () => {
  for (const [text, open] of [["Which server should I use?", true], ["Preview is running.", false]]) {
    const { session, launch, finish, finishes } = fixture();
    if (!open) session.plan.rows = [];
    session.turn.text = [text]; launch("service"); await finish();
    assert.equal(finishes(), 1);
  }
});

// #1418. No plan: only the reply says whether the turn waits.
function unplanned(text, command) {
  const made = fixture();
  made.session.plan.rows = [];
  made.session.turn.text = [text];
  made.launch("one", true, command);
  return made;
}

test("a reply that waits for its own command keeps the turn open until the result is answered", async () => {
  for (const text of [WAITING, "Waiting on the full suite.", "The tests are still running."]) {
    const { session, events, enqueue, deliver, finish, finishes } = unplanned(text);
    await finish();
    assert.equal(finishes(), 0, text);
    assert.equal(events.filter(event => event.type === "session.background_wait").length, 1);
    enqueue("one"); deliver("one");
    assert.equal(finishes(), 0, "delivered, not answered");
    session.turn.text = ["All passed."];
    await finish();
    assert.equal(finishes(), 1);
    assert.deepEqual(session.turn.text, ["All passed."]);
  }
});

test("a wait beside a server ends with the command, not with the server", async () => {
  const { session, launch, enqueue, deliver, finish, finishes } = unplanned("The dev server is up. Waiting on the full suite.");
  launch("server", true, "npm run dev");
  await finish();
  assert.equal(finishes(), 0);
  enqueue("one"); deliver("one");
  session.turn.text = ["All tests passed. The dev server is still running at localhost:3000."];
  await finish();
  assert.equal(finishes(), 1);
});

test("a server left running, or a question while a command runs, ends the turn", async () => {
  for (const [text, command] of [
    ["The dev server is running at localhost:3000.", "npm run dev"],
    ["The dev server is still running at localhost:3000.", "npm run dev"],
    ["The PR is open and CI is still running.", "npm run dev"],
    ["The tests are still running. Should I push when they pass, or wait for you?", "npm test"],
  ]) {
    const { finish, finishes } = unplanned(text, command);
    await finish();
    assert.equal(finishes(), 1, text);
  }
});

test("Stop ends a turn that waits for its own command", async () => {
  const { session, finish, finishes } = unplanned(WAITING);
  session.provider.serverIfRunning = async () => ({ post: async () => {} });
  await finish();
  assert.equal(finishes(), 0);
  await session.abort();
  assert.equal(finishes(), 1);
});

test("a quiet check keeps a waiting turn open when its end was never heard", async () => {
  const { session, finishes } = unplanned("");
  const messages = [{ type: "assistant", time: { created: 120 }, content: [{ type: "text", text: WAITING }] }];
  session.provider.serverIfRunning = async () => ({ get: async path => ({ data: path.includes("/message?") ? messages : { id: "s", time: { idle: 180 } } }) });
  await session.resync({ strict: true });
  assert.equal(finishes(), 0);
  messages.unshift({ type: "assistant", time: { created: 160 }, content: [{ type: "text", text: "All passed." }] },
    { type: "synthetic", time: { created: 150 }, metadata: { source: "shell", shellID: "one" } });
  await session.resync({ strict: true });
  assert.equal(finishes(), 1);
  assert.deepEqual(session.turn.text, ["All passed."]);
});

/** A board whose bot runs `command` in the background and says `text`. The harness decides when its turn ends. */
function board(t, text, command) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-wait-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = new Set();
  const emit = event => handlers.forEach(handler => handler(event));
  let made;
  const session = {
    on: handler => (handlers.add(handler), () => handlers.delete(handler)),
    disconnect: async () => {}, abort: async () => {},
    async send() {
      made = unplanned(text, command);
      const ended = new Promise(resolve => (made.session.turn.resolve = resolve));
      await made.finish();
      await ended;
      emit({ type: "user.message", id: "m", data: { messageId: "m" } });
      emit({ type: "assistant.message", data: { originatingMessageId: "m", content: made.session.turn.text.join("") } });
      emit({ type: "session.idle", data: { mode: "interactive" } });
      return "m";
    },
  };
  const ws = new Workspace(dir, async () => ({ createSession: async () => session, resumeSession: async () => session }), () => {});
  const tasks = new Tasks(ws);
  const id = tasks.save({ title: "Run the suite", botId: ws.state.bots[0].id, status: "ready" });
  tasks.tick();
  return { task: () => tasks.get(id), turn: async () => (await until(() => made, "the task's turn"), made) };
}

test("a task reaches Review only after its command's result is answered", async t => {
  const { task, turn } = board(t, WAITING);
  const { session, enqueue, deliver, finish } = await turn();
  await settle();
  assert.equal(task().status, "working");
  enqueue("one"); deliver("one");
  await settle();
  assert.equal(task().status, "working", "delivered, not answered");
  session.turn.text = ["All passed."];
  await finish();
  await until(() => task().status === "review", "Review");
  assert.equal(task().result, "All passed.");
});

test("a task that leaves a server running reaches Review", async t => {
  const { task } = board(t, "The dev server is still running at localhost:3000.", "npm run dev");
  await until(() => task().status === "review", "Review");
});

test("a stopped idle wait settles immediately without another execution event", async () => {
  const { session, launch, finish, finishes } = fixture();
  session.provider.serverIfRunning = async () => ({ post: async () => {} });
  launch("one"); await finish();
  assert.equal(finishes(), 0);
  await session.abort();
  assert.equal(finishes(), 1);
});

test("reconnect uses a stored answer only after the matching native result was delivered", async () => {
  const { session, launch, finish, finishes } = fixture();
  let messages = [{ type: "assistant", time: { created: 120 }, content: [{ type: "text", text: "Still running" }] }];
  session.provider.serverIfRunning = async () => ({ get: async path => ({ data: path.includes("/message?") ? messages : { id: "s", time: { idle: 180 } } }) });
  launch("one"); await finish();
  await session.resync({ strict: true });
  assert.equal(finishes(), 0);
  messages = [{ type: "assistant", time: { created: 160 }, content: [{ type: "text", text: "Verified" }] },
    { type: "synthetic", time: { created: 150 }, metadata: { source: "shell", shellID: "one", state: "completed" } }, ...messages];
  await session.resync({ strict: true });
  assert.equal(finishes(), 1);
  assert.deepEqual(session.turn.text, ["Verified"]);
});

// #1362. What OpenCode stores for a session: `busy` is its last start, `idle` its last end.
for (const Session of [BotkinsSession, OpenCodeSession]) {
  const running = { type: "tool", id: "t", name: "shell", state: { status: "running" } };
  const says = (text, created, ...parts) => ({ type: "assistant", time: { created }, content: [{ type: "text", text }, ...parts] });
  const stored = (time, messages, outcome = "interrupted") => {
    const { emit, finishes, session: botkins } = fixture();
    const session = Session === BotkinsSession ? botkins : Object.assign(new OpenCodeSession(botkins.provider, botkins.spec), { sessionId: "s", turn: botkins.turn });
    session.plan = { rows: [] };
    const info = { id: "s", time, outcome };
    session.provider.serverIfRunning = async () => ({ get: async path => ({ data: path.includes("/message?") ? messages : info }), post: async () => ({}) });
    return { session, info, messages, finishes, emit: (type, data = {}) => session === botkins ? emit(type, data) : session.received({ type: "session." + type, data: { sessionID: "s", ...data } }) };
  };

  test(Session.name + ": an idle time from before the session went on is not the turn's end", async () => {
    // Steered at 150 and at 170, each time busy again at once. The tool is quiet.
    const { session, info, messages, finishes } = stored({ busy: 156, idle: 150 }, [says("Running the tests.", 160, running)]);
    assert.equal(await session.alive(), true);
    Object.assign(info.time, { idle: 170, busy: 176 });
    messages.unshift(says("Running them again.", 180, running));
    assert.equal(await session.alive(), true);
    // Busy with no tool: the model is thinking.
    messages[0].content.pop();
    assert.equal(await session.alive(), true);
    await session.resync();
    assert.equal(finishes(), 0);
    assert.deepEqual(session.turn.text, ["Checking."]);
    // It really ends, and the event is lost.
    messages.unshift(says("All passed.", 190));
    Object.assign(info, { outcome: "succeeded" }).time.idle = 200;
    await session.alive();
    assert.equal(finishes(), 1);
    assert.deepEqual(session.turn.text, ["All passed."]);
  });

  test(Session.name + ": without a busy time, a running tool keeps the turn open", async () => {
    const { session, messages, finishes } = stored({ idle: 150 }, [says("Running the tests.", 160, running)]);
    assert.equal(await session.alive(), true);
    assert.equal(finishes(), 0);
    messages[0].content[1].state.status = "completed";
    await session.alive();
    assert.equal(finishes(), 1);
  });

  test(Session.name + ": a failure from before the session went on does not fail the turn", async () => {
    const { session, finishes } = stored({ busy: 156, idle: 150 }, [says("Trying again.", 160)], "failed");
    session.turn.reject = assert.fail;
    assert.equal(await session.alive(), true);
    assert.equal(finishes(), 0);
    assert.notEqual(session.turn.ended, true);
  });

  test(Session.name + ": Stop during the quiet tool ends the turn", async () => {
    const { session, emit, finishes } = stored({ busy: 156, idle: 150 }, [says("Running the tests.", 160, running)]);
    assert.equal(await session.alive(), true);
    await session.abort();
    emit("execution.interrupted", { reason: "user" });
    assert.equal(finishes(), 1);
    assert.equal(session.turn.stopReason, "interrupted");
  });
}

test("a server left running does not let a steer's idle time end the turn", async () => {
  const { session, launch, finishes } = fixture();
  session.plan.rows = [];
  launch("server");
  const info = { id: "s", time: { idle: 150, busy: 156 }, outcome: "interrupted" };
  const messages = [{ type: "assistant", time: { created: 140 }, content: [{ type: "text", text: "Preview is running." }] }];
  session.provider.serverIfRunning = async () => ({ get: async path => ({ data: path.includes("/message?") ? messages : info }) });
  assert.equal(await session.alive(), true);
  assert.equal(finishes(), 0);
  Object.assign(info, { outcome: "succeeded" }).time.idle = 180;
  await session.alive();
  assert.equal(finishes(), 1);
  assert.deepEqual(session.turn.text, ["Preview is running."]);
});
