import { clone, load, privates, run, write } from "../lib.mjs";

const { relayNames, transcript, completion, usageOf, RELAY_AGENT, CONTINUE } = await load("harness/opencode.mjs");
const { missingText } = await load("providers/opencode/stream.mjs");
const { finishOf, failure } = await privates("harness/opencode.mjs", ["finishOf", "failure"]);

const long = (n, c = "a") => c.repeat(n);
const toolSets = [
  [], ["note_add", "read"], ["a", "a", "b"], [long(60)], [long(60), long(61)], [long(60), long(60) + "x"], [long(40)], [long(64)], [long(30), long(54), long(55)], ["", "x", 5, null, undefined, "y"], ["é".repeat(30)], ["日本語".repeat(20)],
  [long(55 - 9 + 9)], ["x".repeat(48), "x".repeat(49), "x".repeat(50)],
];
const servers = ["botkins", "a-very-long-server-name-that-takes-most-of-the-room-for-tool-names", "x".repeat(60)];
const lookups = ["note_add", "zzz", "botkins_note_add", "botkins_zzz", "", "botkins_", "s_a", "s_" + long(60)];
const names = [];
for (const server of servers) for (const tools of toolSets) {
  const out = run(() => { const n = relayNames(server, tools); return { prefix: n.prefix, listed: tools.map((t) => n.listed(t)), native: tools.map((t) => n.native(t)), lookups: lookups.map((l) => ({ listed: n.listed(l), native: n.native(l), original: n.original(l) })) }; });
  names.push({ i: { server, tools: tools.map((t) => (t === undefined ? { undefined: true } : t)), lookups: lookups.map((l) => (l === undefined ? { undefined: true } : l)) }, o: out });
}
write("opencode-names", names);

const png = "data:image/png;base64,iVBORw0KGgo=";
const user = (content) => ({ role: "user", content });
const asst = (content, calls) => ({ role: "assistant", content, ...(calls && { tool_calls: calls }) });
const tc = (id, name, args) => ({ id, type: "function", function: { name, arguments: args } });
const tool = (id, content) => ({ role: "tool", tool_call_id: id, content });
const bodies = [
  { messages: [] }, {}, null, { messages: [{ role: "system", content: "S" }] }, { messages: [user("hi")] }, { messages: [{ role: "system", content: "S1" }, { role: "developer", content: [{ type: "text", text: "D1" }, { type: "text", text: "D2" }] }, { role: "system", content: "" }, user("hi")] },
  { messages: [user("one"), asst("two"), user("three")] }, { messages: [user("q"), asst(null, [tc("c1", "note_add", '{"a":1}')]), tool("c1", "done")] },
  { messages: [user("q"), asst("let me", [tc("c1", "note_add", '{"a":1}'), tc("c2", "read", ""), tc("c3", "read", "{bad"), tc("c4", "read", "[1]"), tc("c5", "read", "5"), tc("c6", "read", "null"), tc("", "x", "{}"), tc("c7", "", "{}"), null, { id: "c8" }]), tool("c1", [{ type: "text", text: "r1" }, { type: "image_url", image_url: { url: png } }]), tool("c2", ""), tool("c3", [{ type: "text", text: "x" }, { type: "image_url", image_url: "https://x/y.png" }, { type: "image_url", image_url: { url: "https://x/z.png" } }, { type: "image_url" }, { type: "other" }, null]), tool("nope", "x"), tool("c4", { not: "content" })] },
  { messages: [user([{ type: "text", text: "look" }, { type: "image_url", image_url: { url: png } }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/\n4AAQ SkZJ" } }, { type: "image_url", image_url: { url: "data:text/plain,hello" } }])] },
  { messages: [user("old"), asst("old reply"), user([{ type: "image_url", image_url: { url: png } }])] }, { messages: [{ role: "tool", tool_call_id: "x", content: "orphan" }] }, { messages: [{ role: "function", content: "x" }, user("ok")] }, { messages: [user(5), user(null), user([null]), user("end")] },
  { messages: [user("a"), asst("b", [tc("d1", "read", "{}")]), tool("d1", "ok"), asst("c"), user("d"), asst(null, [tc("d2", "read", '{"p":"é"}')]), tool("d2", "ok2"), tool("d2", "again")] }, { messages: [asst("first")] },
  { messages: [user("q"), asst(null, [tc("n1", "note_add", "{}")]), tool("n1", "r")] },
];
const nameSets = [["note_add", "read", "x"], []];
const fixed = (value) => { for (const m of value.messages ?? []) m.id = "<id>"; return value; };
const ts = [];
for (const body of bodies) for (const [at, toolList] of nameSets.entries()) for (const model of [undefined, { providerID: "p", modelID: "m" }]) for (const nat of [{}, { c1: { sig: "abc" }, d2: { sig: 1 } }]) {
  if (at === 1 && (model || Object.keys(nat).length)) continue;
  const n = relayNames("botkins", toolList);
  const out = run(() => fixed(transcript(clone(body), n, { model, now: 1_700_000_000_000, natives: new Map(Object.entries(nat)) })));
  ts.push({ i: { body: body === null ? { null: true } : body, tools: toolList, model: model ?? null, natives: nat }, o: out });
}
write("opencode-transcript", ts);
write("opencode-constants", { RELAY_AGENT, CONTINUE });

const chunk = (delta, extra = {}) => ({ id: "c1", created: 5, model: "m", choices: [{ index: 0, delta, ...extra }] });
const seqs = [
  [], [chunk({ content: "he" }), chunk({ content: "llo" }), chunk({}, { finish_reason: "stop" })], [chunk({ reasoning_content: "think" }), chunk({ content: "x" }), chunk({ reasoning_content: "ing" }, { finish_reason: "length" })],
  [chunk({ tool_calls: [{ index: 0, id: "t1", function: { name: "read", arguments: '{"a"' } }] }), chunk({ tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }), chunk({ tool_calls: [{ index: 1, id: "t2", function: { name: "bash", arguments: "{}" } }] }), chunk({}, { finish_reason: "tool_calls" })],
  [chunk({ tool_calls: [{ index: 2, id: "t3", function: { name: "x", arguments: "{}" } }] })], [chunk({ tool_calls: [{ index: 0, function: { name: "a" } }, { index: 0, id: "z" }] })], [{ id: "x", choices: [] }, { usage: { prompt_tokens: 1 } }], [{ choices: [{ finish_reason: "stop" }] }],
  [chunk({ content: "" , reasoning_content: ""}), chunk({ content: null })], [{ id: "a", created: 1, model: "m1", choices: [{ delta: { content: "x" } }, { delta: { content: "y" }, finish_reason: "stop" }], usage: { total_tokens: 5 } }, { id: "b", created: 2, model: "m2", usage: { total_tokens: 9 } }],
  [chunk({ tool_calls: [{ index: 0, id: "t1", function: { name: "read" } }] }), chunk({ tool_calls: [{ index: 0, id: "t1b", function: { name: "reads" } }] })],
];
write("opencode-completion", seqs.map((s) => ({ i: s, o: run(() => { const c = completion(); for (const k of s) c.take(clone(k)); return c.message(); }) })));

const tokens = [undefined, null, 0, {}, { input: 1 }, { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 4 } }, { cache: { read: 7 } }, { cache: { write: 7 } }, { input: 1.5, output: 2.5 }, { cache: null, input: 4 }, { input: -1, output: -2 }, { input: null, output: undefined, reasoning: null }];
write("opencode-usage", tokens.map((t) => ({ i: t === undefined ? { undefined: true } : t, o: run(() => usageOf(clone(t))) })));
const raws = [undefined, null, "", "stop", "length", "max_tokens", "MAX-TOKENS", "content_filter", "content-filter", "safety", "SAFETY", "tool-calls", "end_turn", 5, { toString: () => "length" }, ["length"], "Length of the road", "maxtokens"];
write("opencode-finish", raws.map((r) => ({ i: r === undefined ? { undefined: true } : r, o: run(() => finishOf(typeof r === "object" && r && !Array.isArray(r) ? "length" : r)) })).filter((c) => !(typeof c.i === "object" && c.i && !Array.isArray(c.i) && !c.i.undefined)));
const errors = [undefined, null, {}, { status: 429 }, { status: 401, message: "no" }, { status: 403 }, { status: 400, message: "bad" }, { status: 399 }, { status: 400.5, message: "x" }, { status: "500" }, { status: 500, message: "boom" }, { status: 404, message: "" }, { message: "just text" }, "string", 5, { status: 502 }, { status: 0 }];
write("opencode-failure", errors.flatMap((e) => ["OpenCode couldn't finish this reply.", "custom"].map((fallback) => ({ i: { error: e === undefined ? { undefined: true } : e, fallback }, o: run(() => { const p = e === undefined ? failure(undefined, fallback) : failure(clone(e), fallback); return { message: p.message, status: p.status, type: p.type }; }) }))));
write("opencode-missing", [["", ""], ["ab", "abc"], ["abc", "ab"], ["abc", "abc"], ["", "xyz"], ["x", 5], ["x", null], ["日", "日本"], ["本", "日本"], ["a\n", "a\nb"]].map(([s, f]) => ({ i: [s, f], o: run(() => missingText(s, f)) })));
