import assert from "node:assert/strict";
import test from "node:test";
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

test("a goal uses one native command, keeping context separate and treating reserved words as objectives", async () => {
  const posts = [];
  const session = { turn: {}, promptPayload: () => ({ text: "Project context" }) };
  const api = { post: async (path, input) => { posts.push([path, input]); return { data: { id: "message" } }; } };
  await BotkinsSession.prototype.postInitial.call(session, api, "ses_1", { goal: { objective: "pause" } });
  assert.deepEqual(posts, [
    ["/api/session/ses_1/synthetic", { text: "Project context", metadata: {}, resume: false }],
    ["/api/session/ses_1/command", { name: "goal", text: '"pause"' }],
  ]);
});

const binary = process.env.BOTKINS_ENGINE_BINARY;
test("native goal verdict, interrupted pause, resume and clear use the same Botkins session", { skip: !binary && "Set BOTKINS_ENGINE_BINARY to the pinned opencode binary" }, async () => {
  let engine;
  await withRuntime("botkins", async ctx => {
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
  }, { mainEngine: ({ dataDir, env, bridge }) => engine = new BotkinsEngine({ dataDir, baseEnv: env, bridge, install: { locate: async () => ({ ok: true, file: binary }) } }) });
});
