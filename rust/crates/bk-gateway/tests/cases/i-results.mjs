import { clone, load, runAsync, write } from "../lib.mjs";

const { filterResults, ResultFilters } = await load("harness/botkins-results.mjs");

const bodies = {
  messages: [
    { messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: { path: "/a" } }, { type: "tool_use", id: "t2", name: "shell", input: '{"cmd":"ls"}' }, { type: "text", text: "x" }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file text" }, { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "a" }, { type: "image", source: {} }, { type: "text", text: "b" }] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: "orphan" }] }] },
    { messages: [{ role: "user", content: "plain" }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: 5, content: [{ content: "nested string" }, { content: [{ text: "deep" }] }, null, 7] }] }] },
    { messages: [{ role: "assistant", content: [{ type: "tool_use", id: 5, name: "n", input: "not json" }, { type: "tool_use", id: "", name: "e" }, { type: "tool_use", id: "z", name: 5 }, { type: "tool_use", id: "arr", name: "a", input: "[1,2]" }, { type: "tool_use", id: "nul", name: "a", input: "null" }, { type: "tool_use", id: "num", name: "a", input: 5 }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "5", content: "r" }, { type: "tool_result", content: "no id" }, { type: "tool_result", tool_use_id: "arr", content: "a" }, { type: "tool_result", tool_use_id: "nul", content: "n" }, { type: "tool_result", tool_use_id: "num", content: "m" }] }] },
    { messages: "not a list" }, {}, { messages: [null, 5, { role: "user", content: null }] },
  ],
  responses: [
    { input: [{ type: "function_call", call_id: "c1", name: "read", arguments: '{"p":1}' }, { type: "function_call_output", call_id: "c1", output: "result" }, { type: "function_call_output", call_id: "c2", output: [{ type: "input_text", text: "multi" }, { text: "part" }] }] },
    { input: [{ type: "function_call_output", call_id: "c1", output: 5 }] },
    { input: "string" }, { input: [{ type: "message", role: "user", content: "x" }] }, {},
    { input: [{ type: "function_call", call_id: "c1", name: "a", arguments: { already: "object" } }, { type: "function_call_output", call_id: "c1", output: "o" }, { type: "function_call_output", output: "no id" }] },
  ],
  chat: [
    { messages: [{ role: "assistant", tool_calls: [{ id: "k1", function: { name: "read", arguments: '{"x":2}' } }, null, { id: "k2" }] }, { role: "tool", tool_call_id: "k1", content: "out" }, { role: "tool", tool_call_id: "k2", content: [{ type: "text", text: "p" }] }, { role: "tool", content: "no id" }] },
    { messages: [{ role: "tool", tool_call_id: "x", content: null }] },
    { messages: [{ role: "user", content: "x" }] }, { messages: [{ role: "assistant", tool_calls: "x" }] }, {},
  ],
};
const filters = {
  upper: (r) => (typeof r.text === "string" ? r.text.toUpperCase() : r.text),
  empty: () => "",
  nonstring: () => 5,
  undef: () => undefined,
  throws: () => { throw new Error("boom"); },
  rejects: async () => { throw new Error("boom"); },
  mixed: (r) => (r.id === "t1" || r.id === "c1" || r.id === "k1" ? "ok" : { not: "text" }),
};
const cases = [];
for (const [api, list] of Object.entries(bodies)) for (const [at, body] of list.entries()) for (const [name, filter] of Object.entries(filters)) {
  if (at > 0 && !["upper", "throws", "mixed"].includes(name)) continue;
  const copy = clone(body);
  const seen = [];
  const wrapped = name === "none" ? undefined : async (r) => { seen.push({ ...(r.id !== undefined && { id: r.id }), text: r.text, isLast: r.isLast, ...(r.call && { call: r.call }) }); return filter(r); };
  cases.push({ i: { api, body, filter: name }, o: await runAsync(async () => ({ count: await filterResults(copy, api, wrapped), body: copy, seen })) });
}
for (const [api, list] of Object.entries(bodies)) for (const body of list) {
  const copy = clone(body);
  cases.push({ i: { api, body, filter: "none" }, o: await runAsync(async () => ({ count: await filterResults(copy, api, undefined), body: copy })) });
}
write("results-filter", cases);

const reg = new ResultFilters();
const f1 = () => "1"; const f2 = () => "2";
const log = [];
const step = (n, v) => log.push({ step: n, o: v });
step("empty", reg.get("a") === undefined);
reg.set("a", f1); reg.set("b", f2);
step("get", [reg.get("a") === f1, reg.get("b") === f2]);
reg.delete("a", f2); step("wrong filter", reg.get("a") === f1);
reg.delete("a", f1); step("right filter", reg.get("a") === undefined);
reg.delete("b"); step("no filter", reg.get("b") === undefined);
write("results-registry", log);
