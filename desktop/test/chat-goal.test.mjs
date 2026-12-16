import assert from "node:assert/strict";
import test from "node:test";
import { changeGoal } from "../desktop/chat-goals.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { changeMainContext } from "../desktop/link/main-chat.mjs";
import { BotkinsEngine, BotkinsSession } from "../desktop/providers/botkins/default/index.mjs";
import { withRuntime } from "./fixtures/parity-runtime.mjs";

test("Link rejects stale-shaped mutations and non-web links before they can schedule a goal", () => {
  const change = change => remoteArgs("changeChatGoal", ["chat", change]);
  const input = { action: "start", title: "Check links", description: "", links: ["https://example.org", "https://example.org/"] };
  assert.deepEqual(change(input), ["chat", { ...input, links: ["https://example.org/"] }]);
  assert.throws(() => change({ ...input, links: ["file:///etc/hosts"] }), /https/);
  assert.throws(() => change({ ...input, description: "a".repeat(4000) }), /4,000/);
  for (const title of ["pause", "resume", " clear "]) assert.throws(() => change({ action: "start", title }), /commands/);
  assert.throws(() => change({ action: "stop" }), /latest/);
  assert.throws(() => change({ action: "complete", expected: "a" }), /action/);
});

test("main-chat forks keep their own goal and a clean fork starts without a target", () => {
  const chat = { main: true, id: "c", sessionId: "s", messages: [], chatGoal: { id: "g", status: "paused" },
    activeFork: "a", forks: [{ id: "a" }, { id: "b" }], savedForks: { b: { messages: [] } } };
  changeMainContext(chat, "switch", "b");
  assert.equal(chat.chatGoal, undefined);
  changeMainContext(chat, "switch", "a");
  assert.equal(chat.chatGoal.id, "g");
  changeMainContext(chat, "reset");
  assert.equal(chat.chatGoal, undefined);
});

test("a goal uses one native command, keeping context separate from the objective", async () => {
  const posts = [];
  const session = { turn: {}, promptPayload: () => ({ text: "Project context" }) };
  const api = { post: async (path, input) => { posts.push([path, input]); return { data: { id: "message" } }; } };
  await BotkinsSession.prototype.postInitial.call(session, api, "ses_1", { goal: { objective: "Check links" } });
  assert.deepEqual(posts, [
    ["/api/session/ses_1/synthetic", { text: "Project context", metadata: {}, resume: false }],
    ["/api/session/ses_1/command", { name: "goal", text: '"Check links"' }],
  ]);
});

test("clearing a fork targets its saved native session, not its parent", async () => {
  const chat = { id: "chat", sessionId: "parent", sessions: { botkins: { ref: "fork" } }, chatGoal: { status: "complete", revision: "r" } };
  const calls = [];
  const mainEngine = { clearGoal: async id => calls.push(id) };
  const ws = { chat: () => chat, goalsAvailable: () => true, active: new Map(), providers: { byId: new Map([["botkins", { mainEngine }]]) }, save() {} };
  await changeGoal(ws, chat, { action: "stop", expected: "r" });
  assert.deepEqual(calls, ["fork"]);
  assert.equal(chat.chatGoal, undefined);
});

const binary = process.env.BOTKINS_ENGINE_BINARY;
function nativeTest(name, body) {
  test(name, { skip: !binary && "Set BOTKINS_ENGINE_BINARY to the pinned opencode binary" }, () => {
    let engine;
    return withRuntime("botkins", ctx => body(ctx, engine), {
      mainEngine: ({ dataDir, env, bridge }) => engine = new BotkinsEngine({ dataDir, baseEnv: env, bridge, install: { locate: async () => ({ ok: true, file: binary }) } }),
    });
  });
}

nativeTest("native goal verdict, interrupted pause, resume and clear use the same Botkins session", async (ctx, engine) => {
  const { ws, chat, bot } = ctx;
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let requests = 0;
  ctx.background = async request => {
    if (++requests === 1) { started.resolve(); await release.promise; }
    return { text: JSON.stringify(request.messages.at(-1)).includes("reviewer for the session") ? '{"verdict":"done","reason":"Checked both clients."}' : "Ready." };
  };
  assert.equal((await ws.catalog(bot.id, chat.id)).choices.filter(c => c.command === "goal").length, 1);
  assert.throws(() => ws.submit(chat.id, "/goal Report Ready."), /owner/);
  assert.throws(() => ws.submit(chat.id, "/goal Report Ready.", { allowScript: true, author: { memberId: "guest" } }), /owner/);
  const change = (action, expected = chat.chatGoal?.revision) => ws.changeChatGoal(chat.id, { action, expected });
  await ws.submit(chat.id, "/goal Report Ready.", { allowScript: true });
  const first = chat.chatGoal;
  assert.equal(first.status, "active");
  try {
    await started.promise;
    await change("pause");
  } finally { release.resolve(); }
  assert.equal(chat.chatGoal.status, "paused");
  await assert.rejects(change("stop", first.revision), /changed/);
  await change("resume");
  await ws.active.get(chat.id).done;
  assert.equal(chat.chatGoal.status, "complete");
  assert.equal(chat.chatGoal.id, first.id);
  assert.equal(chat.chatGoal.reason, "Checked both clients.");
  assert.equal(chat.messages.at(-1).text, "Ready.");
  await change("stop");
  assert.equal(chat.chatGoal, undefined);
  assert.equal(await engine.warm.get(chat.id).readGoal(await engine.server()), null);
});

nativeTest("pausing before admission cancels the staged context, and clearing a missing goal unlocks the chat", async ({ ws, chat, turn }, engine) => {
  await turn("Warm up", () => ({ text: "Ready." }));
  const api = await engine.server(), post = api.post;
  const staged = Promise.withResolvers(), release = Promise.withResolvers();
  api.post = async (path, ...args) => {
    const response = await post(path, ...args);
    if (path.endsWith("/synthetic")) { staged.resolve(); await release.promise; }
    return response;
  };
  await ws.changeChatGoal(chat.id, { action: "start", title: "Not admitted" });
  await staged.promise;
  const session = ws.active.get(chat.id).session;
  const pause = ws.changeChatGoal(chat.id, { action: "pause", expected: chat.chatGoal.revision });
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await pause;
  assert.equal(chat.chatGoal.status, "paused");
  assert.equal(session.sending, false);
  assert.equal(await session.readGoal(api), null);
  await ws.changeChatGoal(chat.id, { action: "stop", expected: chat.chatGoal.revision });
  assert.equal(chat.chatGoal, undefined);
  await turn("New message", req => {
    assert.doesNotMatch(JSON.stringify(req.messages.at(-1)), /Not admitted/);
    return { text: "Next reply." };
  });
});

nativeTest("a background wait resumes in the same Botkins turn and reaches a native verdict", async (ctx, engine) => {
  const { ws, chat } = ctx;
  let reviews = 0, calls = 0;
  const command = "sleep 2 && printf fixture-done";
  ws.events.on("request", view => {
    if (view.chatId === chat.id && view.kind === "permission") queueMicrotask(() => ws.interactions.respond(view.id, { action: "approve", reviewed: true }));
  });
  ctx.background = req => {
    if (++calls === 1) return { name: "shell", arguments: { command, background: true } };
    if (JSON.stringify(req.messages.at(-1)).includes("reviewer for the session")) {
      return { text: JSON.stringify({ verdict: ++reviews === 1 ? "wait" : "done", reason: "Check the result." }) };
    }
    return { text: "Working." };
  };
  await ws.changeChatGoal(chat.id, { action: "start", title: "Check a background task" });
  const task = ws.active.get(chat.id);
  await task.done;
  assert.equal(task.run.status, "Completed");
  assert.equal(chat.chatGoal.status, "complete");
  assert.equal(reviews, 2);
  assert.equal((await engine.warm.get(chat.id).readGoal(await engine.server())).status, "complete");
});
