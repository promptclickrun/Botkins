import { test } from "node:test";
import assert from "node:assert/strict";
import { withRuntime } from "./fixtures/parity-runtime.mjs";
import { BotkinsEngine, BotkinsSession } from "../desktop/providers/botkins/default/index.mjs";

const file = process.env.BOTKINS_ENGINE_BINARY;
function native(name, body) {
  test(name, { skip: !file && "Set BOTKINS_ENGINE_BINARY to the pinned engine", timeout: 30000 }, () =>
    withRuntime("botkins", async ctx => {
      const { ws, chat } = ctx;
      ws.events.on("request", view => {
        if (view.chatId === chat.id && view.kind === "permission")
          queueMicrotask(() => ws.interactions.respond(view.id, { action: "approve", reviewed: true }));
      });
      await body(ctx);
    }, { mainEngine: ({ dataDir, env, bridge }) => new BotkinsEngine({ dataDir, baseEnv: env, bridge, install: { locate: async () => ({ ok: true, file }) } }) }));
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
  const launch = (id, background = true) => {
    session.calls.set(id, { name: "shell", input: { background } });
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
