import { clone, load, run, write } from "../lib.mjs";

const { toModelNames, engineNamer, bridgeRoute, BRIDGE_NAME } = await load("harness/botkins-names.mjs");

const B = "botkins-0123456789abcdef";
const bridges = [B, "botkins-0123456789ABCDEF", "botkins-0123", "other", "", null, undefined, 5, "botkins-0123456789abcdef0"];
const deep = {
  model: "m",
  tools: [{ name: B + "_note_add", description: "Use " + B + "_note_add. Not x" + B + "_y or " + B + "x", parameters: { type: "object", properties: { [B + "_key"]: { type: "string", enum: [B + "_a", "b"] } } } }, { name: B + "_execute", description: "run" }],
  messages: [{ role: "assistant", content: [{ type: "tool_use", name: B + "_note_add", id: "1", input: { text: B + "_note_add" } }] }, { role: "user", content: "café " + B + "_ünï and " + B + "_x" }],
  note: null, flag: true, count: 3, nested: [[B + "_deep"], { a: { b: B + "_c" } }],
  ["-" + B + "_"]: 1,
};
const requests = [deep, { model: "m" }, { messages: [{ content: "no names" }] }, "string " + B + "_x", [B + "_a"], null, { name: B + "_execute" }, { a: B + "-_x", b: B + "__x", c: "é" + B + "_x", d: "_" + B + "_x" }];
const names = [];
for (const bridge of bridges) for (const codeMode of [false, true]) for (const body of requests) {
  const copy = clone(body);
  names.push({ i: { bridge: bridge ?? null, codeMode, body, bridgeUndefined: bridge === undefined }, o: run(() => toModelNames(copy, bridge, codeMode)) });
}
write("names-model", names.filter((c) => c.i.bridge === B || c.i.body === requests[1]));

write("names-route", ["/b/" + B + "/chatgpt/responses", "/b/" + B + "/", "/b/" + B, "/b/other/chatgpt", "/b/botkins-0123/x/y", "/c/x/y", "/x", "", "/b//x", "/b/" + B + "/a/b/c", "/b/" + B + "/a\nb", "/B/" + B + "/x", "/b/" + B + "?x=1"].map((path) => ({ i: path, o: run(() => bridgeRoute(path)) })));
write("names-pattern", ["botkins-0123456789abcdef", "botkins-0123456789abcdeg", "botkins-0123456789abcde", "x", "botkins-0123456789abcdef\n", "botkins-0123456789abcdef0"].map((s) => ({ i: s, o: BRIDGE_NAME.test(s) })));

const e = (obj, name) => (name ? `event: ${name}\n` : "") + "data: " + JSON.stringify(obj) + "\n\n";
const chatDelta = (delta, extra = {}) => e({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, ...extra }] });
const call = (index, fn, id) => ({ tool_calls: [{ index, ...(id && { id }), type: "function", function: fn }] });
const chatSplit = chatDelta({ role: "assistant" }) + chatDelta(call(0, { name: "botkins_note", arguments: "" }, "call_1")) + chatDelta(call(0, { name: "_add" })) + chatDelta(call(0, { arguments: '{"a"' })) + chatDelta(call(0, { arguments: ":1}" })) + chatDelta({}, { finish_reason: "tool_calls" }) + "data: [DONE]\n\n";
const chatTwo = chatDelta(call(0, { name: "botkins_a", arguments: "" }, "c1")) + chatDelta(call(1, { name: "botkins_b", arguments: "" }, "c2")) + chatDelta(call(0, { arguments: "{}" })) + chatDelta({ content: "hello botkins_x" }) + chatDelta(call(1, { arguments: "{}" })) + chatDelta({}, { finish_reason: "tool_calls" });
const chatReuse = chatDelta(call(0, { name: "botkins_a", arguments: "" }, "c1")) + chatDelta(call(0, { name: "botkins_b", arguments: "" }, "c2")) + chatDelta({}, { finish_reason: "tool_calls" });
const chatComment = chatDelta(call(0, { name: "botkins_a" }, "c1")) + ": keep-alive\n\n" + chatDelta(call(0, { name: "_b", arguments: "{}" })) + chatDelta({}, { finish_reason: "stop" });
const chatUsage = chatDelta(call(0, { name: "botkins_a" }, "c1")) + e({ id: "c1", choices: [], usage: { prompt_tokens: 1 } }) + chatDelta(call(0, { name: "x", arguments: "{}" }));
const chatNoFinish = chatDelta(call(0, { name: "botkins_a" }, "c1")) + chatDelta(call(0, { name: "_b" }));
const chatText = chatDelta({ content: "botkins_note_add is a tool" }) + chatDelta({}, { finish_reason: "stop" });
const msgs = e({ type: "message_start", message: { id: "m", content: [] } }, "message_start") + e({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "botkins_note_add", input: {} } }, "content_block_start") + e({ type: "content_block_start", index: 1, content_block: { type: "server_tool_use", id: "s", name: "botkins_web" } }, "content_block_start") + e({ type: "content_block_start", index: 2, content_block: { type: "text", text: "botkins_x" } }, "content_block_start") + e({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }, "content_block_delta") + e({ type: "message_stop" }, "message_stop");
const resp = e({ type: "response.output_item.added", item: { type: "function_call", name: "botkins_note_add", call_id: "x" } }, "response.output_item.added") + e({ type: "response.function_call_arguments.delta", delta: "{}", name: "botkins_late" }) + e({ type: "response.function_call_arguments.done", name: "botkins_done", arguments: "{}" }) + e({ type: "response.output_text.delta", name: "botkins_text", delta: "x" }) + e({ type: "response.completed", response: { output: [{ type: "function_call", name: "botkins_note_add" }, { type: "message", name: "botkins_note_add" }] } });
const execute = chatDelta(call(0, { name: "execute", arguments: "{}" }, "c1")) + chatDelta({}, { finish_reason: "tool_calls" });
const crlf = chatDelta(call(0, { name: "botkins_a", arguments: "{}" }, "c1")).replace(/\n/g, "\r\n") + "data: [DONE]\r\n\r\n";
const multi = "event: x\ndata: {\"a\":1}\ndata: {\"b\":2}\n\n" + chatDelta(call(0, { name: "botkins_a", arguments: "{}" }, "c1"));
const badJson = "data: {not json\n\n" + chatDelta(call(0, { name: "botkins_a", arguments: "{}" }, "c1"));
const badHeld = chatDelta(call(0, { name: "botkins_a" }, "c1")) + "data: {bad\n\n" + chatDelta(call(0, { name: "_b", arguments: "{}" }));
const tail = chatDelta(call(0, { name: "botkins_a", arguments: "{}" }, "c1")).replace(/\n\n$/, "");
const tailHeld = chatDelta(call(0, { name: "botkins_a" }, "c1")) + chatDelta(call(0, { name: "_b" })).replace(/\n\n$/, "");
const unicode = chatDelta({ content: "héllo wörld 日本語 🌍" }) + chatDelta(call(0, { name: "botkins_ü", arguments: '{"q":"日本語 🌍"}' }, "c1"));
const comments = ": a\n\n: b\n\n" + chatDelta({ content: "x" });
const noSpace = 'data:{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"botkins_a","arguments":"{}"}}]}}]}\n\n';
const choiceIndex = e({ choices: [{ index: 1, delta: call(0, { name: "botkins_a" }, "c1") }, { index: 0, delta: call(0, { name: "botkins_b", arguments: "{}" }, "c2") }] }) + chatDelta({}, { finish_reason: "stop" });

const streams = { chatSplit, chatTwo, chatReuse, chatComment, chatUsage, chatNoFinish, chatText, msgs, resp, execute, crlf, multi, badJson, badHeld, tail, tailHeld, unicode, comments, noSpace, choiceIndex };
const whole = {
  chat: JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: "botkins_note_add", arguments: "{}" } }, { function: null }, null] } }, null, {}] }),
  messages: JSON.stringify({ type: "message", content: [{ type: "tool_use", name: "botkins_note_add" }, { type: "text", text: "botkins_note_add" }, null] }),
  responses: JSON.stringify({ output: [{ type: "function_call", name: "botkins_note_add" }], response: { output: [{ type: "function_call", name: "botkins_x" }] } }),
  executeJson: JSON.stringify({ content: [{ type: "tool_use", name: "execute" }] }),
  error: JSON.stringify({ error: { message: "botkins_note_add failed", type: "x" } }),
  notJson: "plain botkins_note_add text",
  empty: "",
  pretty: '{\n  "content": [\n    {"type": "tool_use", "name": "botkins_a"}\n  ]\n}\n',
  number: "5", nul: "null", array: '[{"type":"function_call","name":"botkins_a"}]',
};

const run1 = (bridge, codeMode, type, pieces) => {
  const seen = [];
  const namer = engineNamer(bridge, codeMode, (data) => seen.push(data === undefined ? null : clone(data)));
  const out = [];
  namer.type(type);
  for (const piece of pieces) out.push(namer.push(piece));
  out.push(namer.flush());
  return { out, seen };
};
const splitAt = (buffer, cuts) => { const pieces = []; let last = 0; for (const cut of [...cuts, buffer.length]) { pieces.push(buffer.subarray(last, cut)); last = cut; } return pieces; };
const namerCases = [];
for (const [name, text] of Object.entries(streams)) {
  const buffer = Buffer.from(text);
  const small = name === "unicode" || name === "chatSplit" || name === "comments";
  const four = Array.from({ length: 4 }, (_, k) => Math.floor(((k + 1) * buffer.length) / 5));
  const cutSets = [[], [Math.floor(buffer.length / 2)], ...(small || ["chatTwo", "resp", "chatUsage"].includes(name) ? [four] : []), ...(name === "chatSplit" ? [Array.from({ length: Math.floor(buffer.length / 9) }, (_, k) => (k + 1) * 9)] : [])];
  for (const codeMode of name === "execute" || name === "msgs" ? [false, true] : [false]) for (const cuts of cutSets) {
    const pieces = splitAt(buffer, cuts);
    namerCases.push({ i: { name, bridge: B, codeMode, type: "text/event-stream", text, cuts }, o: run(() => run1(B, codeMode, "text/event-stream", pieces)) });
  }
}
for (const [name, text] of Object.entries(whole)) {
  const buffer = Buffer.from(text);
  for (const type of ["application/json", undefined, "text/plain; charset=utf-8"]) for (const codeMode of name === "executeJson" ? [false, true] : [false]) for (const cuts of type === "application/json" ? [[], [Math.floor(buffer.length / 2)]] : [[]]) {
    namerCases.push({ i: { name, bridge: B, codeMode, type: type ?? null, text, cuts }, o: run(() => run1(B, codeMode, type, splitAt(buffer, cuts))) });
  }
}
for (const type of ["Text/Event-Stream", "application/x-ndjson", "text/event-stream"]) namerCases.push({ i: { name: "type " + type, bridge: B, codeMode: false, type, text: chatSplit, cuts: [] }, o: run(() => run1(B, false, type, [Buffer.from(chatSplit)])) });
write("names-engine", namerCases);
