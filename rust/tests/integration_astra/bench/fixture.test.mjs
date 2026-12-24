import assert from "node:assert/strict";
import { test } from "node:test";

import { FRAMES, MODEL, TOOL_TURN_ID, paritySignature, prompt, reply, startFixture } from "./fixture.mjs";

const readFile = { path: '/synthetic/fixture "read".txt', contents: "synthetic-read-canary-0bdfa88d\n" };
const tool = (name, parameters) => ({ type: "function", function: { name, parameters } });
const nativeRead = tool("read", { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] });
const inventory = [nativeRead, tool("botkins_note", {
  type: "object", properties: { note: { description: "See botkins_note", type: "string" } },
})];
const user = id => ({ role: "user", content: [{ type: "text", text: prompt(id) }] });
const assistant = id => ({ role: "assistant", content: reply(id) });
const phase = (name, width) => ({ name, width, peakRequests: 0, turns: [] });
const row = ({ id, requests, frames, proof }) => ({ id, requests, frames, proof, firstTextMs: 120, completedMs: 400 });
const post = (fixture, messages, tools = inventory, overrides = {}) => fetch(`${fixture.baseUrl}/chat/completions`, {
  method: "POST", body: JSON.stringify({ model: MODEL, stream: true, messages, tools, ...overrides }),
});

async function choices(response, finish) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const data = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6));
  assert.equal(data.pop(), "[DONE]");
  const rows = data.map(line => JSON.parse(line).choices[0]);
  assert.equal(rows.pop().finish_reason, finish);
  assert.ok(rows.every(row => row.finish_reason === null));
  return rows.map(row => row.delta);
}

async function textReply(response, id) {
  const deltas = await choices(response, "stop");
  assert.equal(deltas.length, FRAMES);
  assert.ok(deltas.every(delta => typeof delta.content === "string" && !delta.tool_calls));
  assert.equal(deltas.map(delta => delta.content).join(""), reply(id));
}

test("the first turn needs one plain completion and remains in the warm chat's history", async () => {
  const fixture = await startFixture({ readFile });
  try {
    const first = fixture.expect(0, phase("first-turn", 1), 0);
    await textReply(await post(fixture, [user(0)]), first.id);
    assert.equal(first.requests, 1);
    assert.equal(first.proof.toolCalls, 0);
    assert.deepEqual(first.proof.steps[0].history, []);
    const warm = fixture.expect(2, phase("warm", 1), 0);
    await textReply(await post(fixture, [user(0), assistant(0), user(2)]), warm.id);
    assert.deepEqual(warm.proof.steps[0].history, [0]);
    fixture.expect(3, phase("warm", 1), 0);
    const dropped = await post(fixture, [user(2), assistant(2), user(3)]);
    assert.equal(dropped.ok, false);
  } finally {
    await fixture.close();
  }
});

async function readMessages(response, file = readFile) {
  const deltas = await choices(response, "tool_calls");
  assert.equal(deltas[0].role, "assistant");
  assert.equal(deltas.length, 2);
  assert.ok(deltas.every(delta => !delta.content && delta.tool_calls?.length === 1 && delta.tool_calls[0].index === 0));
  const [first, second] = deltas.map(delta => delta.tool_calls[0]);
  assert.equal(first.type, "function");
  assert.equal(first.function.name, "read");
  assert.ok(first.id && !second.id && !second.function.name);
  const args = first.function.arguments + second.function.arguments;
  assert.deepEqual(JSON.parse(args), { filePath: file.path });
  assert.ok(!JSON.stringify(deltas).includes(file.contents.trimEnd()));
  return [
    { role: "assistant", content: null, tool_calls: [{ id: first.id, type: first.type, function: { name: first.function.name, arguments: args } }] },
    { role: "tool", tool_call_id: first.id, content: [{ type: "text", text: `<content>\n1: ${file.contents}</content>` }] },
  ];
}

test("the read round trip and per-chat history produce a portable, private parity signature", async () => {
  assert.match(prompt(TOOL_TURN_ID), /\bnative read\b/);
  assert.ok(!prompt(TOOL_TURN_ID).includes(readFile.contents.trimEnd()));
  async function lane(tools, file = readFile) {
    const fixture = await startFixture({ readFile: file });
    try {
      const readPhase = phase("first-use", 1), wave = phase("concurrent", 2);
      const first = fixture.expect(TOOL_TURN_ID, readPhase, 0);
      const initial = [{ role: "system", content: "host-specific system text" }, user(first.id)];
      const read = await readMessages(await post(fixture, initial, tools), file);
      await textReply(await post(fixture, [...initial, ...read], tools), first.id);
      readPhase.turns.push(row(first));

      const second = fixture.expect(2, wave, 0), third = fixture.expect(3, wave, 1);
      await Promise.all([
        post(fixture, [...initial, ...read, assistant(first.id), user(second.id)], tools).then(response => textReply(response, second.id)),
        post(fixture, [user(third.id)], tools).then(response => textReply(response, third.id)),
      ]);
      wave.turns.push(row(second), row(third));
      const phases = [readPhase, phase("idle", 0), wave];
      assert.equal(fixture.invalid, 0);
      return { phases, signature: paritySignature(phases, fixture.invalid) };
    } finally {
      await fixture.close();
    }
  }

  const { phases, signature } = await lane(inventory);
  const reordered = [
    tool("botkins-a1b2c3d4e5f67890_note", {
      properties: { note: { type: "string", description: "See botkins-a1b2c3d4e5f67890_note" } }, type: "object",
    }),
    tool("read", { required: ["filePath"], properties: { filePath: { type: "string" } }, type: "object" }),
  ];
  assert.deepEqual((await lane(reordered, { path: "/another/lane/sample.txt", contents: "another-synthetic-canary" })).signature, signature);
  assert.deepEqual(signature.flatMap(item => item.turns.map(turn => ({
    id: turn.id, chat: turn.proof.chatIndex, requests: turn.requests, frames: turn.frames,
    history: turn.proof.steps.map(step => step.history), receipts: turn.proof.receipts,
  }))), [
    { id: TOOL_TURN_ID, chat: 0, requests: 2, frames: FRAMES, history: [[], []], receipts: 1 },
    { id: 2, chat: 0, requests: 1, frames: FRAMES, history: [[TOOL_TURN_ID]], receipts: 0 },
    { id: 3, chat: 1, requests: 1, frames: FRAMES, history: [[]], receipts: 0 },
  ]);
  const json = JSON.stringify(signature);
  for (const privateText of [readFile.contents.trimEnd(), JSON.stringify(readFile.path), "botkins_note",
    "filePath", "call_bkbench", "host-specific system text", prompt(TOOL_TURN_ID), reply(TOOL_TURN_ID)]) {
    assert.ok(!json.includes(privateText));
  }

  const corrupt = (change, error) => {
    const bad = structuredClone(phases);
    change(bad);
    assert.throws(() => paritySignature(bad, 0), error);
  };
  corrupt(bad => { bad[0].turns[0].proof.receipts = 0; }, /receipt proof/);
  corrupt(bad => { bad[0].turns[0].proof.steps[1].tools = []; }, /tool proof/);
  corrupt(bad => { bad[2].turns[0].proof.steps[0].tools.pop(); }, /tool proof/);
  corrupt(bad => { bad[2].turns[0].proof.steps[0].history = []; }, /context/);
  corrupt(bad => { bad[2].peakRequests = 1; }, /concurrency proof/);
  corrupt(bad => { bad[2].turns[0].firstTextMs = null; }, /streaming/);
  assert.throws(() => paritySignature([phase("idle", 0)], 0), /Missing benchmark read turn/);
});

test("the fixture refuses invalid calls, receipts, dropped tools and cross-chat or disordered context", async () => {
  const fixture = await startFixture({ readFile });
  const work = phase("serial", 1);
  let failures = 0;
  async function reject(messages, tools, overrides) {
    const response = await post(fixture, messages, tools, overrides);
    assert.equal(response.status, 400);
    assert.equal(await response.text(), "");
    assert.equal(fixture.invalid, ++failures);
  }
  try {
    const id = TOOL_TURN_ID;
    const first = fixture.expect(id, work, 0), initial = [user(id)];
    await reject(initial, [], {});
    await reject(initial, [tool("botkins-0123456789abcdef_read", nativeRead.function.parameters)]);
    await reject(initial, [nativeRead, tool("", {})]);
    await reject(initial, [nativeRead, nativeRead]);
    await reject(initial, inventory, { stream: false });
    await reject(initial, inventory, { model: "other-model" });
    await reject([{ role: "system", content: readFile.contents }, ...initial]);
    assert.equal(first.requests, 0);
    const [call, receipt] = await readMessages(await post(fixture, initial));
    await reject(initial);
    await reject([...initial, call]);
    await reject([...initial, receipt, call]);
    await reject([...initial, call, receipt, receipt]);
    await reject([...initial, call, { ...receipt, tool_call_id: "unrelated" }]);
    await reject([...initial, call, { ...receipt, content: `<path>${readFile.path}</path>\npermission denied` }]);
    await reject([...initial, call, { ...receipt, content: [{ type: "image_url", text: readFile.contents }] }]);
    const wrongPath = structuredClone(call);
    wrongPath.tool_calls[0].function.arguments = JSON.stringify({ filePath: "/synthetic/wrong.txt" });
    await reject([...initial, wrongPath, receipt]);
    const wrongCall = structuredClone(call);
    wrongCall.tool_calls[0].id = "unrelated";
    await reject([...initial, wrongCall, receipt]);
    await reject([...initial, call, receipt], [nativeRead]);
    assert.equal(first.proof.receipts, 0);
    await textReply(await post(fixture, [...initial, call, receipt]), id);
    await reject([...initial, call, receipt]);
    assert.equal(first.requests, 2);

    fixture.expect(2, work, 0);
    await reject([user(2)]);
    await reject([...initial, user(2)]);
    await reject([assistant(id), ...initial, user(2)]);
    await reject([...initial, { ...assistant(id), content: "not the scripted reply" }, user(2)]);
    await reject([...initial, assistant(id), user(2)], [
      tool("read", { ...nativeRead.function.parameters, required: [] }), inventory[1],
    ]);
    await textReply(await post(fixture, [...initial, assistant(id), user(2)]), 2);
    fixture.expect(3, work, 1);
    await reject([...initial, assistant(id), user(3)]);
    await textReply(await post(fixture, [user(3)]), 3);
    fixture.expect(4, work, 0);
    await reject([user(2), assistant(2), ...initial, assistant(id), user(4)]);
    assert.throws(() => paritySignature([], fixture.invalid), /Unexpected inference/);
  } finally {
    await fixture.close();
  }
});
