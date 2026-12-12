// The gateway's tool-name rewrite for the Botkins harness's Next engine (harness/next-names.mjs):
// the model sees `botkins_<tool>`, the engine gets its session's bridge name back, however the
// answer is chunked or split into deltas.
import test from "node:test";
import assert from "node:assert/strict";
import { engineNamer, toModelNames } from "../desktop/harness/next-names.mjs";

const BRIDGE = "botkins-0123456789abcdef";
const sse = (events) => events.map((data) => "data: " + JSON.stringify(data) + "\n\n").join("") + "data: [DONE]\n\n";
const typed = (events) => events.map((data) => "event: " + data.type + "\ndata: " + JSON.stringify(data) + "\n\n").join("");

/** Runs an answer through the namer split into the given pieces. */
function through(pieces, contentType = "text/event-stream") {
  const namer = engineNamer(BRIDGE);
  namer.type(contentType);
  let out = "";
  for (const piece of pieces) out += namer.push(Buffer.from(piece));
  return out + namer.flush();
}

/** Every way to cut `text` in two, and also byte by byte. */
function everySplit(text, check) {
  const bytes = Buffer.from(text);
  for (let at = 0; at <= bytes.length; at++) check(through([bytes.subarray(0, at), bytes.subarray(at)].map((b) => b.toString("latin1")).map((s) => Buffer.from(s, "latin1"))), at);
  check(through([...bytes].map((byte) => Buffer.from([byte]))), "bytewise");
}

/** The tool names the engine would read from a chat stream (first non-empty name per call index). */
function chatNames(text) {
  const names = new Map();
  for (const block of text.split("\n\n")) {
    const line = block.split("\n").find((l) => l.startsWith("data: {"));
    if (!line) continue;
    for (const call of JSON.parse(line.slice(6)).choices?.[0]?.delta?.tool_calls ?? []) {
      const index = call.index ?? 0;
      if (call.function?.name && !names.has(index)) names.set(index, call.function.name);
    }
  }
  return [...names.values()];
}

const chatStream = sse([
  { id: "x", choices: [{ index: 0, delta: { role: "assistant", content: "I'll leave a note. botkins_note_add is the tool." } }] },
  { id: "x", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "botkins_note_add", arguments: "" } }] } }] },
  { id: "x", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"text":"hi"}' } }] } }] },
  { id: "x", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
]);

test("chat stream: the tool name comes back as the session's bridge at every byte boundary, and model text is untouched", () => {
  everySplit(chatStream, (out, at) => {
    assert.deepEqual(chatNames(out), [BRIDGE + "_note_add"], "split at " + at);
    assert.ok(out.includes("botkins_note_add is the tool."), "model text kept at " + at);
    assert.ok(out.endsWith("data: [DONE]\n\n"), "end kept at " + at);
  });
});

test("chat stream: a name split across deltas, and two calls at once, come back whole and renamed", () => {
  const split = sse([
    { id: "x", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "botk", arguments: "" } }] } }] },
    { id: "x", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "ins_no" } }] } }] },
    { id: "x", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "te_add", arguments: "{}" } }, { index: 1, id: "call_2", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }] } }] },
    { id: "x", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: "" } }] } }] },
    { id: "x", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ]);
  everySplit(split, (out, at) => assert.deepEqual(chatNames(out), [BRIDGE + "_note_add", "read"], "split at " + at));
  // The engine joins name pieces: only the first delta carries the name, so they can't double up.
  const out = through([split]);
  assert.equal((out.match(/"name":/g) ?? []).length, 2);
});

test("Anthropic Messages stream: the tool_use name comes back at every byte boundary", () => {
  const stream = typed([
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "botkins_note_add is next." } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "botkins_note_add", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"text":"hi"}' } },
    { type: "content_block_stop", index: 1 },
    { type: "message_stop" },
  ]);
  everySplit(stream, (out, at) => {
    assert.ok(out.includes('"name":"' + BRIDGE + '_note_add"'), "split at " + at);
    assert.ok(out.includes('"text":"botkins_note_add is next."'), "text kept at " + at);
    assert.ok(out.includes("event: content_block_start\n"), "event lines kept at " + at);
  });
});

test("Responses stream: the function_call name comes back at every byte boundary", () => {
  const item = { id: "fc_1", type: "function_call", call_id: "call_1", name: "botkins_note_add", arguments: "" };
  const stream = typed([
    { type: "response.created", response: { id: "r", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: "{}" },
    { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: "{}" } },
    { type: "response.completed", response: { id: "r", output: [{ ...item, arguments: "{}" }] } },
  ]);
  everySplit(stream, (out, at) => {
    assert.equal((out.match(new RegExp('"name":"' + BRIDGE + '_note_add"', "g")) ?? []).length, 3, "split at " + at);
    assert.ok(!out.includes('"name":"botkins_note_add"'), "none left stable at " + at);
  });
});

test("non-streamed answers are renamed whole, in all three formats", () => {
  const chat = { choices: [{ message: { role: "assistant", content: "botkins_note_add", tool_calls: [{ id: "c", type: "function", function: { name: "botkins_note_add", arguments: "{}" } }] } }] };
  const messages = { content: [{ type: "text", text: "botkins_note_add" }, { type: "tool_use", id: "t", name: "botkins_note_add", input: {} }] };
  const responses = { output: [{ type: "function_call", call_id: "c", name: "botkins_note_add", arguments: "{}" }] };
  for (const body of [chat, messages, responses]) {
    const text = JSON.stringify(body);
    everySplit(text, () => {});
    const out = JSON.parse(through([text.slice(0, 17), text.slice(17)], "application/json"));
    const json = JSON.stringify(out);
    assert.ok(json.includes('"name":"' + BRIDGE + '_note_add"'));
    assert.ok(!json.includes('"name":"botkins_note_add"'));
  }
  assert.equal(JSON.parse(through([JSON.stringify(chat)], "application/json")).choices[0].message.content, "botkins_note_add");
});

test("the request side renames the session's bridge to the stable name everywhere, history included", () => {
  const body = { tools: [{ type: "function", function: { name: BRIDGE + "_note_add" } }], messages: [{ role: "assistant", tool_calls: [{ id: "c", function: { name: BRIDGE + "_note_add", arguments: "{}" } }] }] };
  assert.ok(!JSON.stringify(toModelNames(body, BRIDGE)).includes(BRIDGE));
});

test("chat stream: a usage chunk, an empty choices list or model text between name pieces never releases a partial name", () => {
  const stream = sse([
    { id: "x", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "botk", arguments: "" } }] } }] },
    { id: "x", choices: [], usage: { prompt_tokens: 5, completion_tokens: 1 } },
    { id: "x", choices: [{ index: 0, delta: { content: "thinking out loud" } }] },
    { id: "x", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "ins_note_add", arguments: "{}" } }] } }] },
    { id: "x", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ]);
  everySplit(stream, (out, at) => {
    assert.deepEqual(chatNames(out), [BRIDGE + "_note_add"], "split at " + at);
    assert.ok(out.includes('"content":"thinking out loud"') && out.includes('"usage"'), "nothing dropped at " + at);
    // Order is kept: the usage chunk still comes before the text, and both before the finish.
    assert.ok(out.indexOf('"usage"') < out.indexOf("thinking out loud") && out.indexOf("thinking out loud") < out.indexOf("finish_reason"), "order kept at " + at);
  });
});

test("renaming a tool leaves unmodified request history and schemas in place", () => {
  const history = [{ role: "user", content: [{ type: "text", text: "Review the file" }] }];
  const parameters = { type: "object", properties: { query: { type: "string" } } };
  const body = { messages: history, tools: [{ name: BRIDGE + "_search", parameters }] };
  const renamed = toModelNames(body, BRIDGE);
  assert.equal(renamed.tools[0].name, "botkins_search");
  assert.equal(body.tools[0].name, BRIDGE + "_search", "the input stays unchanged");
  assert.equal(renamed.messages, history);
  assert.equal(renamed.tools[0].parameters, parameters);
});
