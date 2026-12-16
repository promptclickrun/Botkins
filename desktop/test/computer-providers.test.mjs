import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { RTCPeerConnection } from "werift";
import { chatGPTEvents } from "../desktop/computer-rtc.mjs";
import { computerCatalog, computerProtocol, CHATGPT_LIVE, GEMINI } from "../desktop/computer-models.mjs";
import { checkRealtimeModel, openComputerDuplex, realtimeComputerText } from "../desktop/computer-duplex.mjs";
import { KeyedProvider } from "../desktop/providers/keyed/index.mjs";
import { runComputerStream } from "../desktop/computer-stream.mjs";

const gemini = { provider: GEMINI, model: "gemini-live-fixture" };
const sub = { provider: "codex", model: CHATGPT_LIVE };
const frame = (id) => ({ id, jpeg: Buffer.from([255, 216, id, 255, 217]), width: 420, height: 300 });
const cmd = (frame) => ({ frame, action: "click", x: 0.3, y: 0.2, reason: "Select the blue tab" });

function fixture(t) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const provider = { id: "codex", metered: false };
  const voice = {
    hasKey: (k) => k === "gemini",
    options: async () => ({ models: [{ id: gemini.model, name: "Gemini Live" }] }),
  };
  const ws = {
    active: new Map(),
    providers: {
      byId: new Map([[provider.id, provider]]),
      enabled: () => [provider],
      status: async () => ({ installed: true, connected: true, plan: "Plus" }),
    },
    computerConnections: { voice, chatgpt: {} },
    models: async () => computerCatalog(ws, []),
  };
  const events = [],
    waiters = [];
  const receive = (e) => {
    events.push(e);
    for (const resolve of waiters.splice(0)) resolve();
  };
  const next = async (fn) => {
    for (;;) {
      const n = events.findIndex(fn);
      if (n >= 0) return events.splice(n, 1)[0];
      await new Promise((resolve) => waiters.push(resolve));
    }
  };
  const calls = [],
    errors = [];
  const options = {
    signal: controller.signal,
    system: "Return only checked commands.",
    onCommand: (id, command) => {
      calls.push([id, command]);
      receive({ incoming: id });
    },
    onError: (e) => errors.push(e),
  };
  return { ws, voice, provider, controller, options, next, receive, calls, errors, events };
}

test("connection ownership and capability declaration, not a model name or voice subscription alone, decide routing", async (t) => {
  const { ws, voice, provider, options } = fixture(t);
  ws.computerConnections.chatgpt.computer = () => {};
  assert.deepEqual(
    (await ws.models()).map((m) => m.id),
    [CHATGPT_LIVE, gemini.model],
  );
  assert.deepEqual(await checkRealtimeModel(ws, sub, options.signal), sub);
  assert.deepEqual(await checkRealtimeModel(ws, gemini, options.signal), gemini);
  provider.metered = true;
  voice.hasKey = () => false;
  assert.deepEqual(await ws.models(), []);
  await assert.rejects(checkRealtimeModel(ws, sub, options.signal));
  await assert.rejects(checkRealtimeModel(ws, gemini, options.signal));
  const dataDir = mkdtempSync(join(tmpdir(), "duplex-catalog-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const endpoint = new KeyedProvider({
    id: "openai-api",
    dataDir,
    fetch: async () =>
      Response.json({
        data: [
          { id: "local-screen", capabilities: { realtime: true, vision: true, tools: true } },
          { id: "only-audio", capabilities: { realtime: true, tools: true }, input_modalities: ["audio"] },
          { id: "wrong-wire", capabilities: { realtime: true, vision: true, tools: true, protocol: "unsupported" } },
          { id: "gpt-realtime", capabilities: { realtime: true, vision: false, tools: true } },
        ],
      }),
  });
  endpoint.config = () => ({ baseUrl: "http://127.0.0.1:9089/v1", models: [], api: "responses" });
  endpoint.connection = () => ({ baseUrl: "http://127.0.0.1:9089/v1", headers: {} });
  await endpoint.models();
  ws.providers.byId.set(endpoint.id, endpoint);
  assert.deepEqual(
    endpoint.computerModels().map((m) => m.id),
    ["local-screen"],
  );
  assert.equal(computerProtocol(ws, { provider: endpoint.id, model: "local-screen" }), "realtime-events");
  assert.equal(computerProtocol(ws, { provider: "elsewhere", model: "gpt-realtime" }), null);
  const custom = new KeyedProvider({
    id: "openai-api",
    dataDir,
    fetch: async () => Response.json({ data: [{ id: "my-video-model" }] }),
  });
  custom.configure({ baseUrl: "http://localhost:9000/v1", models: [{ id: "my-video-model", api: "realtime" }] });
  assert.deepEqual(
    (await custom.models()).map((m) => m.id),
    [],
  );
  assert.deepEqual(
    custom.computerModels().map((m) => m.id),
    ["my-video-model"],
  );
  assert.equal(custom.snapshot().keyed.realtime, true);
  const azure = new KeyedProvider({ id: "foundry", dataDir });
  azure.configure({ endpoint: "https://example.openai.azure.com", models: [{ id: "display-control", api: "realtime" }] });
  assert.equal(azure.computerModels()[0].id, "display-control");
  assert.deepEqual(await azure.models(), []);
});

async function geminiFixture(t) {
  const f = fixture(t);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
  });
  f.voice.liveGemini = async ({ model, tools }) => ({
    url: `ws://127.0.0.1:${server.address().port}`,
    setup: {
      setup: {
        model: `models/${model}`,
        generationConfig: { responseModalities: ["AUDIO"] },
        tools: [{ functionDeclarations: tools }],
        inputAudioTranscription: {},
      },
    },
  });
  server.on("connection", (socket) => {
    f.send = (event) => socket.send(JSON.stringify(event));
    socket.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.setup) f.send({ setupComplete: {} });
      f.receive(event);
    });
  });
  return f;
}

test(
  "Gemini sends a second video frame mid-answer, accepts one call and sends its matching response without turnComplete",
  { timeout: 6000 },
  async (t) => {
    const f = await geminiFixture(t);
    const channel = await openComputerDuplex(f.ws, gemini, f.options);
    const { setup } = await f.next((x) => x.setup);
    assert.equal(setup.tools[0].functionDeclarations[0].name, "computer_command");
    assert.equal(setup.inputAudioTranscription, undefined);
    await channel.frame(frame(1));
    channel.steer("Blue tab");
    await f.next((x) => x.realtimeInput?.video);
    f.send({ serverContent: { modelTurn: { parts: [{ text: "Unfinished output must never run" }] } } });
    await channel.waitForFrame();
    await channel.frame(frame(2));
    assert.equal((await f.next((x) => x.realtimeInput?.video)).realtimeInput.video.data, frame(2).jpeg.toString("base64"));
    f.send({ toolCall: { functionCalls: [{ name: "computer_command", id: "g1", args: cmd(2) }] } });
    await f.next((x) => x.incoming);
    assert.deepEqual(f.calls, [["g1", cmd(2)]]);
    channel.result("g1", { status: "sent", frame: 2, waitForNextFrame: true });
    assert.deepEqual((await f.next((x) => x.toolResponse)).toolResponse.functionResponses, [
      { id: "g1", name: "computer_command", response: { status: "sent", frame: 2, waitForNextFrame: true } },
    ]);
    assert.deepEqual(f.errors, []);
    channel.close();
  },
);

test(
  "Gemini standard mode uses the same live connection for native commands without starting video",
  { timeout: 5000 },
  async (t) => {
    const f = await geminiFixture(t);
    const answer = Array.fromAsync(realtimeComputerText(f.ws, gemini, { ...f.options, prompt: "Observe" }));
    await f.next((x) => x.clientContent);
    const json = JSON.stringify({ tool: "apps", args: {}, reason: "Observe" });
    f.send({ toolCall: { functionCalls: [{ name: "native_command", id: "g1", args: { json } }] } });
    assert.deepEqual(await answer, [json]);
    assert.ok(!f.events.some((x) => x.realtimeInput?.video));
  },
);

test("Gemini refuses a second command while the first awaits a result", { timeout: 5000 }, async (t) => {
  const f = await geminiFixture(t);
  const stopped = Promise.withResolvers();
  const channel = await openComputerDuplex(f.ws, gemini, { ...f.options, onError: stopped.resolve });
  channel.frame(frame(1));
  channel.steer("Blue");
  for (const id of ["a", "b"]) f.send({ toolCall: { functionCalls: [{ id, name: "computer_command", args: cmd(1) }] } });
  assert.match((await stopped.promise).message, /before receiving the previous result/);
  assert.deepEqual(f.calls, [["a", cmd(1)]]);
});

test("an unusable Gemini endpoint never reaches the setup error", async (t) => {
  const f = await geminiFixture(t);
  const offer = f.voice.liveGemini;
  f.voice.liveGemini = async (opts) => ({ ...(await offer(opts)), url: "private-endpoint" });
  await assert.rejects(openComputerDuplex(f.ws, gemini, f.options), {
    message: "The Gemini Live connection failed. Check the screen before continuing.",
  });
});

test("the Gemini pacing timer aborts without sending a queued frame", { timeout: 5000 }, async (t) => {
  const f = await geminiFixture(t);
  const channel = await openComputerDuplex(f.ws, gemini, f.options);
  channel.frame(frame(1));
  const wait = channel.waitForFrame();
  f.controller.abort();
  await assert.rejects(wait, { name: "AbortError" });
  assert.deepEqual(f.errors, []);
});

test("takeover does not wait for a stalled Gemini connection", { timeout: 1500 }, async (t) => {
  const f = fixture(t);
  let seen;
  f.voice.liveGemini = ({ signal }) => {
    seen = signal;
    return new Promise(() => {});
  };
  const open = openComputerDuplex(f.ws, gemini, f.options);
  f.controller.abort();
  await assert.rejects(open, { name: "AbortError" });
  assert.ok(seen.aborted);
});

test("closing the data channel cancels an outstanding subscription negotiation", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const ready = Promise.withResolvers();
  const socket = chatGPTEvents(
    {
      computer: ({ signal }) => {
        ready.resolve(signal);
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      },
    },
    f.options,
  );
  const gate = await ready.promise;
  socket.terminate();
  assert.ok(gate.aborted);
  assert.equal(f.options.signal.aborted, false);
  assert.equal(socket.readyState, 3);
});

function localSubscription(t, allowImages) {
  const f = fixture(t);
  const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
  t.after(() => pc.close());
  pc.onDataChannel.subscribe((channel) => {
    f.send = (event) => channel.send(JSON.stringify(event));
    channel.onMessage.subscribe((data) => {
      const e = JSON.parse(data.toString());
      f.receive(e);
      if (e.type === "session.update") {
        f.send({ type: "session.updated", session: { output_modalities: ["audio"], tools: [] } });
        f.send({ type: "session.updated", session: e.session });
      }
      if (e.item?.id === "image_probe")
        f.send(allowImages ? { type: "conversation.item.added", item: e.item } : { type: "error" });
    });
  });
  f.ws.computerConnections.chatgpt = {
    async computer({ sdp }) {
      assert.match(sdp, /m=application/);
      assert.doesNotMatch(sdp, /m=video/);
      await pc.setRemoteDescription({ type: "offer", sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      return { id: "sub", sdp: pc.localDescription.sdp };
    },
    async stopComputer() {
      f.stopped = true;
    },
  };
  return f;
}

test(
  "subscription data channel confirms image and tool support, streams mid-response, and returns one result",
  { timeout: 22000 },
  async (t) => {
    const f = localSubscription(t, true);
    const c = await openComputerDuplex(f.ws, sub, f.options);
    c.frame(frame(1));
    c.steer("Blue tab");
    await f.next((x) => x.type === "response.create");
    f.send({ type: "response.created", response: { id: "r" } });
    c.frame(frame(2));
    await f.next((x) => x.item?.id === "frame_2");
    f.send({
      type: "response.function_call_arguments.done",
      name: "computer_command",
      call_id: "call",
      response_id: "r",
      arguments: JSON.stringify(cmd(2)),
    });
    await f.next((x) => x.incoming);
    assert.deepEqual(f.calls, [["call", cmd(2)]]);
    c.result("call", { status: "sent", frame: 2 });
    assert.equal((await f.next((x) => x.item?.type === "function_call_output")).item.call_id, "call");
    assert.deepEqual(f.errors, []);
    c.close();
    assert.equal(f.stopped, true);
  },
);

test(
  "a subscription refusing the synthetic image receives no display, no action and no API fallback",
  { timeout: 22000 },
  async (t) => {
    const f = localSubscription(t, false);
    let captures = 0;
    await assert.rejects(
      runComputerStream({
        signal: f.options.signal,
        goal: "Select blue",
        check() {},
        display: {
          capture: async () => {
            captures++;
            return frame(1);
          },
          send: async () => assert.fail(),
          close() {},
        },
        open: (opts) => openComputerDuplex(f.ws, sub, opts),
        judge: async () => true,
        approve: async () => true,
      }),
      /didn't confirm screen/,
    );
    assert.equal(captures, 0);
    assert.equal(f.stopped, true);
    assert.equal(f.events.filter((e) => e.item?.content).length, 1);
  },
);
