// Standalone hooks reach a real Workspace turn as the plugins' handlers do (desktop/workspace.mjs):
// a bot in scope gets them, another bot and an outside agent's turn don't, and an edit opens a new
// session revision. The hook's process is a stub: no command runs.
import assert from "node:assert/strict";
import test from "node:test";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";

const gus = { kind: "agent", agentId: "agent_" + "a1b2c3d4".repeat(4), name: "Gus", via: "external" };

function setup(t) {
  const fake = fakeClient();
  const ws = new Workspace(tempDir(t), fake.client, () => {});
  const specs = [];
  const provider = ws.providers.default;
  const open = provider.openSession.bind(provider);
  provider.openSession = async (spec) => { specs.push(spec); return open(spec); };
  const ran = [];
  ws.hooks.run = async (command, input) => { ran.push({ command, input }); return { output: JSON.stringify({ additionalContext: "hooked" }), code: 0, ms: 1, stderr: "" }; };
  return { ws, specs, ran };
}

test("a standalone hook joins the turn's hooks for bots in scope, and a later bot gets an all-bots hook", async (t) => {
  const { ws, specs, ran } = setup(t);
  const [bot] = ws.state.bots;
  ws.hooks.create({ name: "Ctx", event: "userPromptSubmitted", command: "fixture-only", bots: [bot.id] });
  const id = ws.createChat(bot.id);
  await ws.send(id, "hello");
  const handler = specs.at(-1).pluginHooks?.handlers?.onUserPromptSubmitted;
  assert.equal(typeof handler, "function");
  const out = await handler({ prompt: "hello" });
  assert.equal(out.additionalContext, "hooked");
  assert.equal(ran.length, 1);
  assert.equal(ran[0].input.chatId, id);
  assert.equal(ran[0].input.botId, bot.id);
  assert.equal(ws.hooks.runs(ws.hooks.list()[0].id).runs[0].chatId, id);

  const other = ws.addBot({ name: "Later", role: "Helper", instructions: "Help." });
  const otherChat = ws.createChat(other);
  await ws.send(otherChat, "hi");
  assert.equal(specs.at(-1).pluginHooks, undefined, "a scoped hook doesn't reach another bot");
  ws.hooks.create({ name: "All", event: "agentStop", command: "fixture-only", bots: "all" });
  await ws.send(otherChat, "again");
  assert.equal(typeof specs.at(-1).pluginHooks?.handlers?.onAgentStop, "function", "an all-bots hook reaches a bot added later");
});

test("an edit changes the session's revision; an outside agent's turn gets no hooks", async (t) => {
  const { ws, specs } = setup(t);
  const [bot] = ws.state.bots;
  const hook = ws.hooks.create({ name: "Ctx", event: "userPromptSubmitted", command: "fixture-only" });
  const id = ws.createChat(bot.id);
  await ws.send(id, "one");
  const before = specs.at(-1).pluginRevision;
  ws.hooks.update(hook.id, { command: "fixture-two" });
  await ws.send(id, "two");
  assert.notEqual(specs.at(-1).pluginRevision, before);
  await ws.send(id, "three", { from: gus });
  assert.equal(specs.at(-1).pluginHooks, undefined);
});

test("hooks survive a restart of the workspace", async (t) => {
  const dir = tempDir(t);
  const first = new Workspace(dir, fakeClient().client, () => {});
  first.hooks.create({ name: "Keep", event: "postToolUse", command: "fixture-only", conditions: { files: ["*.ts"] } });
  first.flushSave?.();
  const second = new Workspace(dir, fakeClient().client, () => {});
  const [hook] = second.hooks.list();
  assert.equal(hook.name, "Keep");
  assert.deepEqual(hook.conditions, { files: ["*.ts"] });
});

test("a message a hook sends with its live token starts a turn that doesn't run that hook; a made-up token does nothing", async (t) => {
  const { ws, specs } = setup(t);
  const [bot] = ws.state.bots;
  const loop = ws.hooks.create({ name: "Loop", event: "userPromptSubmitted", command: "fixture-only" });
  const id = ws.createChat(bot.id);
  let token;
  let release;
  const hold = new Promise((resolve) => (release = resolve));
  // The hook's process, stubbed: it "runs `botkins chat send`" while it is running, with its token.
  ws.hooks.run = async (_command, _input, options) => {
    token = options.env.BOTKINS_HOOK_CHAIN;
    await hold;
    return { output: "{}", code: 0, ms: 1, stderr: "" };
  };
  await ws.send(id, "start");
  const running = specs.at(-1).pluginHooks.handlers.onUserPromptSubmitted({ prompt: "start" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ws.hooks.chainOf(token), [loop.id]);
  // What runtime.send does with the token: it takes the chain only for a live token.
  const chainFor = (value) => ws.hooks.chainOf(value);
  assert.deepEqual(chainFor(token), [loop.id]);
  assert.equal(chainFor("00000000-0000-0000-0000-000000000000"), undefined);
  ws.hooks.run = async () => ({ output: JSON.stringify({ additionalContext: "ran" }), code: 0, ms: 1, stderr: "" });
  await ws.send(id, "from the hook", { hookChain: chainFor(token) });
  const child = await specs.at(-1).pluginHooks.handlers.onUserPromptSubmitted({ prompt: "from the hook" });
  assert.equal(child, undefined, "the hook didn't run in the turn its own message started");
  assert.equal(ws.hooks.runs(loop.id).runs[0].outcome, "skipped");
  release();
  await running;
  // After its run, the token is spent: the same message would run the hook again.
  assert.equal(chainFor(token), undefined);
});
