import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { Workspace } from "./starter.mjs";
import { Providers } from "../desktop/providers/index.mjs";
import { KeyedProvider } from "../desktop/providers/keyed/index.mjs";
import { openComputerDisplay } from "../desktop/computer-display.mjs";
import { Screen } from "../desktop/link/screen.mjs";
import { VoiceDesk } from "../desktop/voicedesk.mjs";
import { judgeComputerStep } from "../desktop/computer-tasks.mjs";
import { realtimeComputerText } from "../desktop/computer-duplex.mjs";
import { CuaDriverClient } from "../desktop/computer-use.mjs";

const model = { provider: "openai-api", model: "gpt-realtime" };
const decision = { provider: "openai-api", model: "example-decision" };
const command = (frame, action = "click") => ({
  frame,
  action,
  reason: "Check the selected tab",
  ...(action === "click" ? { x: 0.25, y: 0.5 } : {}),
});

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "computer-routing-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const endpoint = "http://127.0.0.1:" + server.address().port + "/v1";
  const events = [],
    waiters = [],
    decisions = [],
    inputs = [],
    native = [],
    activity = [];
  const state = { pixels: "A", decision: 0.98 };
  const incoming = async (predicate) => {
    for (;;) {
      const index = events.findIndex(predicate);
      if (index >= 0) return events.splice(index, 1)[0];
      await new Promise((resolve) => waiters.push(resolve));
    }
  };
  server.on("connection", (socket, req) => {
    state.socket = socket;
    state.url = req.url;
    socket.on("message", (bytes) => {
      const event = JSON.parse(bytes);
      events.push(event);
      if (event.type === "session.update") socket.send(JSON.stringify({ type: "session.updated" }));
      if (event.setup) socket.send(JSON.stringify({ setupComplete: {} }));
      for (const notify of waiters.splice(0)) notify();
    });
  });
  const fetch = async (url, init) => {
    if (String(url) === endpoint + "/models")
      return Response.json({
        data: [
          { id: "gpt-realtime", capabilities: { chat_completion: false } },
          { id: "gpt-realtime-transcribe" },
          { id: "test-chat" },
        ],
      });
    assert.equal(String(url), endpoint + "/decisions");
    decisions.push(JSON.parse(init.body));
    return Response.json({ answers: { aligned: { noul: state.decision } }, usage: { input_tokens: 8, cost: 0.001 } });
  };
  const provider = new KeyedProvider({ id: model.provider, dataDir: dir, fetch });
  provider.configure({ baseUrl: endpoint, api: "completions", models: [{ id: decision.model, api: "decisions" }] });
  const providers = new Providers([provider]);
  const display = { id: "1", primary: true, width: 720, height: 480 };
  const source = {
    displays: async () => [display],
    permissions: async () => ({ screenRecording: true, accessibility: true }),
    capture: async () => ({
      width: 720,
      height: 480,
      jpeg: Buffer.from([255, 216, ...Buffer.from(state.pixels), 255, 217]),
    }),
  };
  const ws = new Workspace(
    dir,
    async () => {
      throw Error("unexpected external provider");
    },
    () => {},
    {
      storage: "json",
      fetch,
      cliUpdateAutoCheck: false,
      computerUse: {
        platform: "darwin",
        screenAdapter: source,
        onActivity: (item) => activity.push(item),
        client: {
          callTool: async (name) => {
            native.push(name);
            throw Error("unexpected CUA");
          },
          stop() {},
          close() {},
        },
      },
    },
  );
  ws.providers = ws.harness.providers = providers;
  state.gemini = {
    hasKey: (name) => name === "gemini",
    options: async () => ({ models: [{ id: "test-gemini", name: "Test Gemini" }] }),
    liveGemini: async ({ model, tools }) => ({
      url: endpoint.replace("http:", "ws:") + "/live",
      setup: { setup: { model: "models/" + model, tools: [{ functionDeclarations: tools }] } },
    }),
  };
  providers.configure({ enabled: () => true });
  ws.coordinator.fetch = fetch;
  ws.computerUse.sessions.adapters.openDisplay = (computer, options) =>
    openComputerDisplay(computer, {
      ...options,
      inject: async (batch) => {
        inputs.push(batch.events);
        state.pixels += "-changed";
        await state.afterSend?.();
      },
    });
  const bot = ws.bot("pip"),
    chat = ws.chat(ws.createChat(bot.id));
  const run = {
    id: "turn",
    chatId: chat.id,
    botId: bot.id,
    status: "Working",
    steps: [],
    model: { provider: model.provider, model: "test-chat" },
  };
  const controller = new AbortController();
  const task = { run, signal: controller.signal, controller, stopped: false };
  ws.active.set(chat.id, task);
  ws.state.runs.push(run);
  ws.setPreferences({ computerUse: true, approval: "all" });
  const tools = () => new Map(ws.sessionTools(bot, chat, run, task).map((t) => [t.name, t.handler]));
  const enable = async () => {
    await ws.setModel("computerUse", null, model);
    await ws.setModel("decision", null, decision);
    ws.setPreferences({ realtimeComputerUse: true });
  };
  t.after(async () => {
    controller.abort();
    for (const client of server.clients) client.terminate();
    server.close();
    ws.active.delete(chat.id);
    ws.computerUse.close();
    ws.close();
    await ws.mcpClosed;
    rmSync(dir, { recursive: true, force: true });
  });
  const send = (event) => state.socket.send(JSON.stringify(event));
  const start = async (id) => {
    await incoming((e) => e.type === "response.create");
    send({ type: "response.created", response: { id } });
  };
  const emit = (id, c) => {
    send({
      type: "response.output_item.added",
      response_id: id,
      item: { type: "function_call", name: "computer_command", call_id: "call-" + id },
    });
    send({
      type: "response.function_call_arguments.done",
      response_id: id,
      call_id: "call-" + id,
      arguments: JSON.stringify(c),
    });
  };
  const done = (id, status = "completed") =>
    send({ type: "response.done", response: { status, id, usage: { input_tokens: 12, output_tokens: 4 } } });
  const frame = async () =>
    JSON.parse((await incoming((e) => e.item?.content?.[1]?.type === "input_image")).item.content[0].text).frame;
  const answer = async (id) =>
    JSON.parse(
      (await incoming((e) => e.item?.type === "function_call_output" && e.item.call_id === "call-" + id)).item.output,
    );
  const invoke = () => tools().get("computer_task")({ goal: "Check the blue tab" });
  return {
    ws,
    task,
    chat,
    bot,
    run,
    controller,
    tools,
    enable,
    invoke,
    native,
    inputs,
    activity,
    state,
    frame,
    start,
    done,
    send,
    emit,
    answer,
    decisions,
    events,
    incoming,
    source,
  };
}

test(
  "disabling live mode sends the same model through eight background CUA steps, with a final native read",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    await f.enable();
    f.ws.setPreferences({ realtimeComputerUse: false });
    const cua = (f.ws.computerUse.client = new CuaDriverClient({
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/fake-cua-driver.mjs", import.meta.url))],
    }));
    const calls = [],
      request = cua.callTool.bind(cua);
    cua.callTool = async (op, params, options) => {
      calls.push({ op, params });
      return request(op, params, options);
    };
    const win = { pid: 4242, window_id: "1001" };
    const steps = Array.from({ length: 8 }, (_, i) => ({
      action: "set_value",
      element_token: "tok-search",
      text: `sample ${i + 1}`,
    }));
    const pending = f.invoke();
    const plan = [{ tool: "observe", args: win }, { tool: "sequence", args: { ...win, steps } }, { tool: "done" }];
    for (const [index, next] of plan.entries()) {
      const prompt = await Promise.race([pending, f.incoming((e) => e.item?.content?.[0]?.type === "input_text")]);
      assert.equal(f.state.url, "/v1/realtime?model=gpt-realtime");
      const view = JSON.parse(prompt.item.content[0].text);
      if (index === 1) assert.match(view.history.at(-1).result, /tok-search/);
      if (index === 2) assert.match(view.history.at(-1).after, /sample 8/);
      await f.start("step" + index);
      f.send({ type: "response.output_text.delta", delta: JSON.stringify({ ...next, reason: "Check the search field" }) });
      f.done("step" + index);
    }
    const result = JSON.parse(await pending);
    assert.equal(result.mode, "standard");
    assert.equal(result.model, model.model);
    assert.equal(result.status, "completed");
    assert.equal(result.actions, 8);
    assert.deepEqual(
      calls.filter((c) => c.op === "set_value").map((c) => c.params.value),
      steps.map((s) => s.text),
    );
    assert.ok(calls.every((c) => c.params.delivery_mode !== "foreground"));
    assert.equal(calls.at(-1).op, "get_window_state");
    assert.deepEqual(f.inputs, []);
    assert.deepEqual(f.decisions, []);
  },
);

test(
  "standard paired tools keep the peer identity and cannot write through a stale native handler",
  { timeout: 9000 },
  async (t) => {
    const f = await fixture(t);
    const invocations = [];
    f.ws.teamworkPeers = {
      available: () => true,
      hosts: async () => [{ serverId: "node", pin: "stable-identity" }],
      call: async (host, op, body, pin) => {
        assert.equal(host, "node");
        assert.equal(pin, "stable-identity");
        if (op === "capabilities") return { name: "Desktop", online: true, operations: [{ id: "computer.observe" }] };
        if (op === "job.submit") {
          invocations.push(body.operation);
          return {
            status: "completed",
            result: { window_id: "1", pid: 3, elements: [{ label: "Blue tab", selected: true }] },
          };
        }
        throw new Error("Unexpected peer request");
      },
    };
    f.task.helpers = new Set();
    const native = f.tools().get("node_computer_observe");
    await f.ws.setModel("computerUse", null, model);
    const tools = f.tools();
    assert.ok(tools.has("node_computer_task"));
    for (const name of ["node_computer_observe", "node_computer_act", "node_screen_input", "node_screen_capture"])
      assert.equal(tools.has(name), false);
    await assert.rejects(native({ host: "node", pid: 3 }), /node_computer_task/);
    const pending = tools.get("node_computer_task")({ host: "node", goal: "Check the blue tab" });
    for (const [i, c] of [{ tool: "observe", args: { pid: 3 } }, { tool: "done" }].entries()) {
      await Promise.race([pending, f.start(String(i))]);
      f.send({ type: "response.output_text.delta", delta: JSON.stringify({ ...c, reason: "Check tab" }) });
      f.done(String(i));
    }
    const result = JSON.parse(await pending);
    assert.equal(result.status, "completed");
    assert.equal(result.mode, "standard");
    assert.deepEqual(invocations, ["computer.observe"]);
    assert.deepEqual(f.native, []);
  },
);

test(
  "Gemini selected through Default Models runs in the actual workspace, waits for fresh pixels and never opens CUA",
  { timeout: 9000 },
  async (t) => {
    const f = await fixture(t);
    const choice = { provider: "gemini-live", model: "test-gemini" };
    f.ws.computerConnections = { voice: f.state.gemini };
    assert.equal(
      (await f.ws.models()).some((m) => m.id === choice.model),
      false,
    );
    await f.ws.setModel("computerUse", null, choice);
    await f.ws.setModel("decision", null, decision);
    f.ws.setPreferences({ realtimeComputerUse: true });
    const pending = f.invoke();
    const next = (predicate) => Promise.race([pending, f.incoming(predicate)]);
    const event = await next((e) => e.realtimeInput?.text);
    assert.equal(JSON.parse(event.realtimeInput.text).frame, 1);
    assert.equal(f.state.url, "/v1/live");
    f.send({ toolCall: { functionCalls: [{ id: "gem-1", name: "computer_command", args: command(1) }] } });
    const response = (await next((e) => e.toolResponse)).toolResponse.functionResponses[0];
    assert.equal(response.id, "gem-1");
    assert.equal(response.response.status, "sent");
    const changed = await next((e) => e.realtimeInput?.text && JSON.parse(e.realtimeInput.text).frame > 1);
    const number = JSON.parse(changed.realtimeInput.text).frame;
    f.send({ toolCall: { functionCalls: [{ id: "gem-2", name: "computer_command", args: command(number, "done") }] } });
    const outcome = JSON.parse(await pending);
    assert.equal(outcome.mode, "duplex");
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.provider, choice.provider);
    assert.equal(f.inputs.length, 1);
    assert.deepEqual(f.native, []);
    f.state.gemini.hasKey = () => false;
    await assert.rejects(f.invoke(), /unavailable/);
    assert.deepEqual(f.ws.state.settings.computerUseModel, choice);
  },
);

test("Gemini pauses preserve the failure category without echoing private event data", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  f.ws.computerConnections = { voice: f.state.gemini };
  await f.ws.setModel("computerUse", null, { provider: "gemini-live", model: "test-gemini" });
  await f.ws.setModel("decision", null, decision);
  f.ws.setPreferences({ realtimeComputerUse: true });
  const marker = "private-event-data";
  for (const [event, expected] of [
    [null, /Gemini Live connection closed/],
    [{ error: { message: marker, code: marker } }, /Gemini Live reported an error/],
    [{ error: { message: marker, code: 429 } }, /rate or quota limit/],
    [{ error: { message: marker, code: 403 } }, /denied access/],
    [{ error: { message: marker, code: 400 } }, /rejected the request/],
    [{ goAway: {} }, /Gemini Live ended the session/],
    [{ serverContent: { interrupted: true } }, /interrupted/],
    [{ toolCallCancellation: { ids: [marker] } }, /canceled the command/],
    [{ serverContent: { turnComplete: true } }, /without a command/],
    [{ toolCall: { functionCalls: [{ name: marker }] } }, /invalid tool call/],
    [{ toolCall: { functionCalls: [{ name: "computer_command", id: marker, args: { action: marker } }] } }, /invalid command/],
  ]) {
    const pending = f.invoke();
    await Promise.race([pending, f.incoming((e) => e.realtimeInput?.text)]);
    if (event) f.send(event);
    else f.state.socket.close(1011, marker);
    const outcome = JSON.parse(await pending);
    assert.equal(outcome.status, "paused");
    assert.equal(outcome.actions, 0);
    assert.match(outcome.summary, expected);
    assert.doesNotMatch(JSON.stringify(outcome), /private-event-data/);
  }
  assert.deepEqual(f.inputs, []);
  assert.deepEqual(f.native, []);
});

async function paired(t) {
  const f = await fixture(t),
    target = await fixture(t);
  await f.enable();
  target.ws.nodeHost.setup({ name: "Secondary" });
  t.after(() => target.ws.nodeHost.close());
  const peer = {
    profileId: "owner",
    serverId: "primary",
    serverKey: "source",
    name: "Primary",
    targetId: "node",
    targetKey: "target",
    verify: async () => {},
  };
  const inject = async (input) => {
    target.inputs.push(input.events);
    target.state.pixels += "-new";
  };
  target.ws.nodeAdapters = { screen: target.source, inject, platform: "darwin" };
  f.task.helpers = new Set();
  const calls = [];
  f.ws.teamworkPeers = {
    available: () => true,
    hosts: async () => [{ serverId: "node", pin: "fixture-pin" }],
    call: async (host, op, data, pin) => {
      assert.equal(host, "node");
      assert.equal(pin, "fixture-pin");
      if (op === "job.submit") calls.push(data.operation);
      if (op === "capabilities") return target.ws.nodeHost.capabilities();
      return target.ws.nodeHost.receive(peer, op, structuredClone(data));
    },
  };
  const tools = f.tools();
  for (const name of ["node_computer_observe", "node_computer_act", "node_screen_input", "node_screen_capture"])
    assert.equal(tools.has(name), false);
  return {
    f,
    target,
    calls,
    peer,
    start: () => tools.get("node_computer_task")({ host: "node", goal: "Select the blue tab" }),
  };
}

test(
  "live paired control keeps the session on its pinned host and never calls native apps",
  { timeout: 18000 },
  async (t) => {
    const { f, target, calls, start } = await paired(t);
    const pending = start();
    const first = await Promise.race([pending, f.frame()]);
    assert.equal(first, 1);
    await f.start("paired");
    f.emit("paired", command(first));
    const result = await Promise.race([pending, f.answer("paired")]);
    assert.equal(result.status, "sent");
    assert.ok(result.changed);
    f.done("paired");
    await f.start("confirm");
    f.emit("confirm", command(result.frame, "done"));
    assert.equal(JSON.parse(await pending).status, "completed");
    assert.equal(
      calls.some((op) => op.startsWith("computer.")),
      false,
    );
    assert.deepEqual(target.inputs, [[{ type: "click", x: 0.25, y: 0.5 }]]);
    assert.deepEqual([...f.native, ...target.native, ...f.inputs], []);
    assert.equal(target.ws.nodeHost.computerView, null);
    assert.doesNotMatch(JSON.stringify([f.run, target.ws.nodeHost.persisted()]), /\/9hBLW5ld|data:image|"jpeg"/);
  },
);

test("a single-display X11 node has no inputBounds and uses its own injector", { timeout: 8000 }, async (t) => {
  const { f, target, start } = await paired(t);
  const injected = [];
  target.ws.nodeAdapters = {
    platform: "linux",
    get screen() {
      return target.source;
    },
    injector: async (id, events) => {
      injected.push({ id, events });
      target.state.pixels = "blue";
    },
  };
  const pending = start();
  const frame = await Promise.race([pending, f.frame()]);
  await f.start("x11");
  f.emit("x11", command(frame));
  const result = await Promise.race([pending, f.answer("x11")]);
  assert.equal(result.status, "sent");
  assert.deepEqual(injected, [{ id: "1", events: [{ type: "click", x: 0.25, y: 0.5 }] }]);
  f.done("x11");
  await f.start("confirmed");
  f.emit("confirmed", command(result.frame, "done"));
  assert.equal(JSON.parse(await pending).status, "completed");
});

test("an old node cannot receive a live screenshot request or fall back to CUA", { timeout: 5000 }, async (t) => {
  const { f, target, calls, start } = await paired(t);
  target.ws.setPreferences({ computerUse: false });
  await assert.rejects(start(), /Update the selected node/);
  assert.deepEqual(calls, []);
  assert.deepEqual(target.inputs, []);
  assert.deepEqual(f.native, []);
});

test("a changed screen during a paired input approval is rejected on the destination", { timeout: 14000 }, async (t) => {
  const { f, target, start } = await paired(t);
  target.ws.setPreferences({ approval: "ask" });
  const call = f.ws.teamworkPeers.call;
  let answered = 0;
  f.ws.teamworkPeers.call = async (...args) => {
    if (args[1] === "job.answer" && ++answered === 2) target.state.pixels = "other app";
    return call(...args);
  };
  const pending = start();
  const frame = await Promise.race([pending, f.frame()]);
  await f.start("pair-review");
  f.emit("pair-review", command(frame));
  const outcome = JSON.parse(await pending);
  assert.equal(outcome.status, "paused");
  assert.match(outcome.summary, /check the current state/i);
  assert.equal(answered, 2);
  assert.deepEqual(target.inputs, []);
  assert.equal(target.ws.nodeHost.computerView, null);
});

test(
  "the paired view expires immediately on destination disable, including off then on again",
  { timeout: 9000 },
  async (t) => {
    const { f, target, start } = await paired(t);
    const pending = start();
    await Promise.race([pending, f.frame()]);
    target.ws.setPreferences({ computerUse: false });
    target.ws.setPreferences({ computerUse: true });
    const result = JSON.parse(await pending);
    assert.equal(result.status, "paused");
    assert.deepEqual(target.inputs, []);
    assert.equal(target.ws.nodeHost.computerView, null);
  },
);

test(
  "two-way sessions stop immediately on a transport disconnect and never replay a submitted click",
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    await f.enable();
    const pending = f.invoke();
    const initial = await Promise.race([pending, f.frame()]);
    await f.start("one");
    f.emit("one", command(initial));
    await f.answer("one");
    f.state.socket.terminate();
    assert.equal(JSON.parse(await pending).status, "paused");
    assert.equal(f.inputs.length, 1);
    assert.deepEqual(f.native, []);
  },
);

test("a lost paired input receipt cannot submit the operation a second time", { timeout: 9000 }, async (t) => {
  const { f, target, start } = await paired(t);
  let submissions = 0;
  const call = f.ws.teamworkPeers.call;
  f.ws.teamworkPeers.call = async (...args) => {
    if (args[1] === "job.submit" && args[2].operation === "screen.input") {
      ++submissions;
      const reply = await call(...args);
      assert.ok(reply);
      throw Object.assign(new Error("lost receipt"), { code: "TEAMWORK_OFFLINE" });
    }
    return call(...args);
  };
  const pending = start();
  const frame = await Promise.race([pending, f.frame()]);
  await f.start("lost");
  f.emit("lost", command(frame));
  assert.equal(JSON.parse(await pending).status, "paused");
  assert.equal(submissions, 1);
  assert.ok(target.inputs.length <= 1);
  assert.equal(target.ws.nodeHost.computerView, null);
});

test(
  "the inherited chat model streams individual commands through the production gateway without CUA",
  { timeout: 7000 },
  async (t) => {
    const f = await fixture(t);
    await f.ws.setModel("decision", null, decision);
    f.ws.setPreferences({ realtimeComputerUse: true });
    const prompts = [];
    const gateway = f.ws.harness.gateway;
    gateway.fetch = async (url, options) => {
      assert.match(String(url), /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
      const body = JSON.parse(options.body);
      assert.equal(body.model, f.run.model.model);
      assert.ok(body.stream);
      const [text, picture] = body.messages.at(-1).content;
      assert.ok(picture.image_url.url.startsWith("data:image/jpeg;base64,"));
      const prompt = JSON.parse(text.text);
      prompts.push(prompt);
      const action = command(prompt.frame, prompts.length === 1 ? "click" : "done");
      const delta = {
        choices: [{ delta: { content: JSON.stringify(action) + "\n" } }],
        usage: { prompt_tokens: 10, completion_tokens: 7 },
      };
      return new Response("data: " + JSON.stringify(delta) + "\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const outcome = JSON.parse(await f.invoke());
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.mode, "streaming");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].recent[0].changed, true);
    assert.equal(f.inputs.length, 1);
    assert.deepEqual(f.native, []);
  },
);

test("a protected checkout or visible private field stops the display before model startup", async (t) => {
  const f = await fixture(t);
  await f.enable();
  f.ws.workingTab = { engine: { payments: { locked: true }, tabsById: new Map() } };
  await assert.rejects(f.invoke(), /private entry/);
  f.ws.workingTab.engine.payments.locked = false;
  f.ws.workingTab.engine.tabsById.set("fixture", { secretLock: { hasVisibleSecret: true } });
  await assert.rejects(f.invoke(), /private entry/);
  assert.equal(f.state.socket, undefined);
  assert.deepEqual(f.inputs, []);
});

test(
  "a real loopback socket receives changed frames during generation and immediate results before response.done",
  { timeout: 9000 },
  async (t) => {
    const f = await fixture(t);
    const parked = f.tools().get("computer_apps");
    assert.ok(parked);
    assert.deepEqual(
      (await f.ws.models()).map((m) => m.id),
      ["test-chat"],
    );
    assert.deepEqual(
      (await f.ws.models({ computerUse: true })).map((m) => m.id),
      [model.model, "test-chat"],
    );
    await f.enable();
    assert.equal(f.tools().has("computer_apps"), false);
    await assert.rejects(parked({}), /computer_task/);
    const pending = f.invoke();
    const first = await Promise.race([f.frame(), pending]);
    assert.equal(first, 1);
    assert.equal(f.state.url, "/v1/realtime?model=gpt-realtime");
    await f.start("a");
    f.state.pixels = "different";
    const second = await f.frame();
    f.emit("a", command(first));
    assert.equal((await f.answer("a")).status, "stale");
    assert.equal(f.inputs.length, 0);
    f.done("a");
    await f.start("b");
    f.emit("b", command(second));
    const result = await f.answer("b");
    assert.equal(f.events.find((e) => e.type === "conversation.item.delete")?.item_id, "frame_1");
    assert.equal(result.status, "sent");
    assert.equal(result.changed, true);
    assert.deepEqual(f.inputs, [[{ type: "click", x: 0.25, y: 0.5 }]]);
    assert.equal(f.decisions.length, 1);
    assert.equal(f.decisions[0].questions.aligned.type, "noul");
    assert.equal(f.decisions[0].model, decision.model);
    assert.equal(f.ws.state.decisionCalls.at(-1).kind, "computer");
    assert.equal(f.ws.state.decisionCalls.at(-1).input, 8);
    assert.equal(f.activity.length, 1);
    f.done("b");
    await f.start("c");
    f.emit("c", command(result.frame, "done"));
    const output = JSON.parse(await pending);
    assert.equal(output.mode, "duplex");
    assert.equal(output.actions, 1);
    assert.equal(output.status, "completed");
    assert.equal(f.run.usage.requests[0].model, model.model);
    assert.deepEqual(f.native, []);
    f.ws.setPreferences({ realtimeComputerUse: false });
    assert.equal(f.tools().has("computer_task"), true);
    await f.ws.setModel("computerUse", null, null);
    assert.equal(f.tools().has("computer_apps"), true);
    assert.equal(f.tools().has("computer_task"), false);
  },
);

test("an owner can steer by text and voice once, even without native parent steering", { timeout: 8000 }, async (t) => {
  const f = await fixture(t);
  await f.enable();
  const pending = f.invoke();
  const frame = await Promise.race([pending, f.frame()]);
  await f.start("a");
  f.ws.submit(f.chat.id, "Choose red instead", { delivery: "steer" });
  await f.task.steering;
  assert.equal(f.ws.queues.has(f.chat.id), false);
  assert.equal(f.chat.messages.filter((m) => m.steeredRunId === f.run.id).length, 1);
  const cancel = await f.incoming((e) => e.type === "response.cancel");
  assert.equal(cancel.response_id, "a");
  f.emit("a", command(frame));
  f.done("a", "cancelled");
  await f.start("b");
  const voice = new VoiceDesk({ workspace: () => f.ws });
  voice.sessions.set("speech", { chatId: f.chat.id });
  assert.match(await voice.liveTool("speech", "ask_bot", { request: "Actually use green" }), /correction/);
  assert.equal((await f.incoming((e) => e.type === "response.cancel")).response_id, "b");
  f.done("b", "cancelled");
  await f.start("c");
  const requests = f.events
    .map((e) => e.item?.content?.[0]?.text)
    .filter(Boolean)
    .map((s) => JSON.parse(s).request)
    .filter(Boolean);
  assert.equal(requests.length, 3);
  assert.match(requests[1], /red/);
  assert.match(requests[2], /green/);
  f.emit("c", command(3, "done"));
  assert.equal(JSON.parse(await pending).status, "completed");
  assert.equal(f.task.computerSteer, undefined);
  assert.deepEqual(f.inputs, []);
});

test(
  "reconfiguration withdraws a pending approval, rejects concurrent sessions and never uses a fallback",
  { timeout: 7000 },
  async (t) => {
    const f = await fixture(t);
    await f.enable();
    f.ws.setPreferences({ approval: "ask" });
    const next = once(f.ws.events, "request");
    const running = f.invoke();
    await Promise.race([next, running]);
    await assert.rejects(f.invoke(), /Another computer task is still running/);
    const stop = assert.rejects(running, /abort|changed|no longer/i);
    await f.ws.setModel("computerUse", null, null);
    await stop;
    assert.equal(f.ws.interactions.snapshot().length, 0);
    assert.equal(f.state.socket, undefined);
    f.ws.state.settings.computerUseModel = { provider: "removed", model: "missing" };
    await assert.rejects(f.invoke(), /unavailable/);
    assert.deepEqual(f.native, []);
  },
);

test(
  "a display input from the phone drains an already-submitted action before handing over",
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    await f.enable();
    const sent = Promise.withResolvers(),
      release = Promise.withResolvers(),
      takeover = Promise.withResolvers();
    f.state.afterSend = () => {
      sent.resolve();
      return release.promise;
    };
    const screen = new Screen({
      dirs: [],
      adapter: () => f.source,
      mode: () => "control",
      inject: async () => f.inputs.push("owner"),
      beforeInput: () => {
        takeover.resolve();
        return f.ws.computerUse.sessions.takeOver();
      },
    });
    t.after(() => screen.dispose());
    const pending = f.invoke();
    const frame = await Promise.race([pending, f.frame()]);
    await f.start("a");
    f.emit("a", command(frame));
    await sent.promise;
    const stopping = assert.rejects(pending, /control|abort/i);
    const person = screen.input("owner", "1", [{ type: "click", x: 0.8, y: 0.4 }]);
    await takeover.promise;
    assert.equal(f.inputs.length, 1);
    release.resolve();
    await Promise.all([person, stopping]);
    assert.equal(f.inputs[1], "owner");
    assert.equal(f.inputs.length, 2);
  },
);

test("a decision is a veto only; a revoked underlying action, a shared chat and an unattended run cannot enter", async (t) => {
  const f = await fixture(t);
  await f.enable();
  f.state.decision = 0.5;
  assert.equal(
    await judgeComputerStep(
      f.ws,
      decision,
      "pip",
      { goal: "Open red", reason: "click", action: "click", step: 1 },
      f.controller.signal,
    ),
    false,
  );
  f.task.from = { kind: "agent" };
  assert.equal(f.tools().has("computer_task"), false);
  delete f.task.from;
  f.run.scheduleId = "job";
  assert.equal(f.tools().has("computer_task"), false);
  delete f.run.scheduleId;
  f.ws.peopleOf = () => ({ invited: ["other"] });
  assert.equal(f.tools().has("computer_task"), false);
  delete f.ws.peopleOf;
  f.ws.setBotToolPolicy(f.bot.id, "computer_act", "off", { scope: "tool" });
  await assert.rejects(f.invoke(), /off|disabled|not allowed/i);
  assert.equal(f.state.socket, undefined);
});

test("the host rejects an insecure transport or a text-only default before any screen data leaves", async (t) => {
  const f = await fixture(t);
  await f.enable();
  const endpoint = f.ws.providers.byId.get("openai-api");
  const connection = endpoint.connection.bind(endpoint);
  endpoint.connection = () => ({ ...connection(), baseUrl: "http://invalid.example/v1" });
  await assert.rejects(f.invoke(), /unavailable|secure/i);
  endpoint.connection = connection;
  const catalog = await f.ws.providers.models();
  const entry = catalog.find((m) => m.id === f.run.model.model);
  f.ws.providers.models = async () => [{ ...entry, vision: false }];
  await f.ws.setModel("computerUse", null, f.run.model);
  await assert.rejects(f.invoke(), /cannot read images/);
  assert.equal(f.state.socket, undefined);
  assert.deepEqual(f.native, []);
  assert.deepEqual(f.inputs, []);
});

test(
  "a Realtime-only default can generate native instructions without opening a live display",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    const result = Array.fromAsync(
      realtimeComputerText(f.ws, model, {
        signal: f.controller.signal,
        chatId: f.chat.id,
        botId: "pip",
        system: "JSON",
        prompt: "List apps",
      }),
    );
    await f.start("text");
    f.send({ type: "response.output_text.delta", delta: '{"tool":"computer_apps"}' });
    f.done("text");
    assert.deepEqual(await result, ['{"tool":"computer_apps"}']);
    assert.deepEqual(f.inputs, []);
  },
);
