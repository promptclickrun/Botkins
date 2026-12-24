import { clone, load, run, runAsync, write } from "../lib.mjs";

const { chatgptSignIn, openAIRequest, planRequest, completeOutput, sessionOf } = await load("harness/chatgpt.mjs");

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (claims) => "h." + b64(claims) + ".s";
const files = {
  good: JSON.stringify({ tokens: { access_token: jwt({ exp: 1900000000 }), account_id: "acct" } }),
  noExp: JSON.stringify({ tokens: { access_token: jwt({}), account_id: "acct" } }),
  floatExp: JSON.stringify({ tokens: { access_token: jwt({ exp: 1900000000.9 }), account_id: 5 } }),
  badToken: JSON.stringify({ tokens: { access_token: "notajwt" } }),
  badPayload: JSON.stringify({ tokens: { access_token: "a.%%%.c" } }),
  nonObjectPayload: JSON.stringify({ tokens: { access_token: "a." + Buffer.from("[1]").toString("base64url") + ".c" } }),
  stringExp: JSON.stringify({ tokens: { access_token: jwt({ exp: "1900000000" }) } }),
  apiKey: JSON.stringify({ OPENAI_API_KEY: "sk-test-not-real" }),
  emptyToken: JSON.stringify({ tokens: { access_token: "" } }),
  numberToken: JSON.stringify({ tokens: { access_token: 5 } }),
  noTokens: "{}",
  nullFile: "null",
  arrayFile: "[]",
  notJson: "{oops",
  empty: "",
  tokensString: JSON.stringify({ tokens: "x" }),
  padded: JSON.stringify({ tokens: { access_token: "a." + b64({ exp: 100 }) + "==.c" } }),
};
write("chatgpt-signin", [...Object.entries(files).map(([name, content]) => ({ i: { name, content }, o: run(() => chatgptSignIn({ home: "/h", read: () => content })) })), { i: { name: "missing", content: null }, o: run(() => chatgptSignIn({ home: "/h", read: () => { throw new Error("ENOENT"); } })) }]);

const astra = "gpt-6.3-astra";
const bodies = [
  null, 5, "x", [], {}, { model: astra }, { model: astra, service_tier: "ultrafast" }, { model: astra, service_tier: "priority" }, { model: astra, reasoning: { mode: "pro" } }, { model: astra, reasoning: { mode: "pro", effort: "high" } }, { model: astra, reasoning: { mode: "fast" } },
  { model: astra, service_tier: "ultrafast", reasoning: { mode: "pro" }, input: [] }, { model: "gpt-6.2", service_tier: "ultrafast", reasoning: { mode: "pro" } }, { model: "openai/gpt-6.3-astra-2026-01-02", service_tier: "ultrafast", a: 1, reasoning: { z: 1, mode: "pro" } }, { model: astra, reasoning: "pro" }, { model: astra, reasoning: null, service_tier: "ultrafast" },
  { model: astra, service_tier: "ultrafast", reasoning: { effort: "low", mode: "pro", summary: "auto" } }, { service_tier: "ultrafast", reasoning: { mode: "pro" } },
];
write("chatgpt-open-ai", bodies.map((b) => ({ i: b, o: run(() => { const out = openAIRequest(clone(b)); return JSON.stringify(out) === JSON.stringify(b) ? { same: true } : out; }) })));

const dev = (t) => ({ type: "message", role: "developer", content: [{ type: "input_text", text: t }] });
const user = { role: "user", content: [{ type: "input_text", text: "hi" }] };
const plan = [
  ...bodies, { instructions: "Be good.", input: [user] }, { instructions: "Be good.", input: "plain" }, { input: [{ role: "system", content: "S" }, user] }, { input: [{ type: "message", role: "system", content: [{ type: "input_text", text: "A" }, { text: "B" }, null, { text: 5 }] }] },
  { instructions: "I", input: [user, { role: "system", content: "late" }] }, { instructions: "", input: [{ role: "system", content: "S" }] }, { instructions: "I", input: [{ type: "function_call", role: "system", content: "x" }] }, { input: [dev("D"), user] }, { input: [dev(""), user] }, { instructions: 5, input: [dev("D")] }, { input: [{ role: "developer", content: "d string" }] },
  { instructions: "I", input: [user], tools: [{ type: "function", name: "a" }, { type: "function", name: "b", strict: true }, { type: "function", name: "c", strict: false }, { type: "function", name: "d", strict: "yes" }, { type: "web_search" }, null, 5], prompt_cache_retention: "24h", store: true, stream: false, parallel_tool_calls: false },
  { instructions: "I", input: [user], tools: [{ type: "web_search" }] }, { instructions: "I", input: [user], tools: [] }, { instructions: "I", input: [user], tools: "x" }, { instructions: "I", input: [user], tools: [{ type: "function", name: "a" }], parallel_tool_calls: null }, { instructions: "I", input: [user], tools: [{ type: "function", name: "a" }], parallel_tool_calls: 0 },
  { model: astra, service_tier: "ultrafast", reasoning: { mode: "pro" }, instructions: "I", input: [user] }, { instructions: "I", a: 1, input: [user], z: 2, store: true }, { input: { not: "a list" }, instructions: "I" }, { input: [null, 5, "x", { role: "system" }], instructions: "I" }, { instructions: "I", messages: [1] },
  { input: [{ role: "system", content: { text: "obj" } }] }, { input: [{ role: "system", content: [{ text: "A" }] }, { role: "system", content: [{ text: "B" }] }] }, { input: [{ role: "system", content: "S" }], instructions: "I", reasoning: { effort: "high" } },
];
write("chatgpt-plan", plan.map((b) => ({ i: b, o: run(() => planRequest(clone(b))) })));
write("chatgpt-session", [null, 5, {}, { prompt_cache_key: "abc" }, { prompt_cache_key: "a".repeat(64) }, { prompt_cache_key: "a".repeat(65) }, { prompt_cache_key: "" }, { prompt_cache_key: "a b" }, { prompt_cache_key: "a.b_c:d-e" }, { prompt_cache_key: "é" }, { prompt_cache_key: "abc\n" }, { prompt_cache_key: 5 }, { prompt_cache_key: "a/b" }, { prompt_cache_key: "ａｂｃ" }].map((b) => ({ i: b, o: run(() => sessionOf(b)) })));

const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const item = (i, text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }], id: "i" + i });
const streams = {
  full: ev("response.created", { type: "response.created", response: { id: "r", output: [] } }) + ev("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: item(0, "hello") }) + ev("response.output_item.done", { type: "response.output_item.done", output_index: 1, item: item(1, "wörld 日本語") }) + ev("response.completed", { type: "response.completed", response: { id: "r", output: [], usage: { input_tokens: 1 } } }),
  alreadyFull: ev("response.output_item.done", { output_index: 0, item: item(0, "a") }) + ev("response.completed", { response: { output: [item(0, "kept")] } }),
  noItems: ev("response.completed", { response: { id: "r", output: [] } }),
  noOutputField: ev("response.output_item.done", { output_index: 0, item: item(0, "a") }) + ev("response.completed", { response: { id: "r" } }),
  noIndex: ev("response.output_item.done", { item: item(0, "a") }) + ev("response.output_item.done", { item: item(1, "b") }) + ev("response.completed", { response: { output: [] } }),
  sparse: ev("response.output_item.done", { output_index: 3, item: item(3, "d") }) + ev("response.output_item.done", { output_index: 1, item: item(1, "b") }) + ev("response.completed", { response: { output: [] } }),
  badIndex: ev("response.output_item.done", { output_index: -1, item: item(0, "a") }) + ev("response.output_item.done", { output_index: 1.5, item: item(0, "a") }) + ev("response.output_item.done", { output_index: "2", item: item(2, "s") }) + ev("response.completed", { response: { output: [] } }),
  noItem: ev("response.output_item.done", { output_index: 0 }) + ev("response.completed", { response: { output: [] } }),
  noResponse: ev("response.completed", { type: "x" }),
  otherEvents: ev("response.output_text.delta", { delta: "x" }) + ev("response.in_progress", { response: { output: [] } }) + ": comment\n\n",
  badJson: "event: response.completed\ndata: {bad\n\n" + ev("response.completed", { response: { output: [] } }),
  noData: "event: response.completed\n\nevent: response.output_item.done\n\n",
  crlf: ev("response.output_item.done", { output_index: 0, item: item(0, "a") }).replace(/\n/g, "\r\n") + ev("response.completed", { response: { output: [] } }).replace(/\n/g, "\r\n"),
  tail: ev("response.output_item.done", { output_index: 0, item: item(0, "a") }) + ev("response.completed", { response: { output: [] } }).replace(/\n\n$/, ""),
  tailSingle: "event: response.completed\ndata: " + JSON.stringify({ response: { output: [] } }) + "\n",
  extraLines: "id: 1\nevent: response.completed\nretry: 5\ndata: " + JSON.stringify({ response: { output: [], n: 1.0, big: 1e21, neg: -0 } }) + "\nid: 2\n\n",
  eventSpace: "event:  response.completed \ndata: " + JSON.stringify({ response: { output: [] } }) + "\n\n",
  dataFirst: "data: " + JSON.stringify({ response: { output: [] } }) + "\nevent: response.completed\n\n",
  nullItems: ev("response.output_item.done", { output_index: 0, item: null }) + ev("response.output_item.done", { output_index: 1, item: item(1, "x") }) + ev("response.completed", { response: { output: [] } }),
  spaces: ev("response.completed", { response: { output: [], text: "a  b\n c" } }),
  twice: ev("response.output_item.done", { output_index: 0, item: item(0, "a") }) + ev("response.completed", { response: { output: [] } }) + ev("response.completed", { response: { output: [] } }),
  empty: "", onlyNewlines: "\n\n\n\n", lone: "\r", loneEnd: "data: x\r",
};
const splitAt = (buffer, cuts) => { const pieces = []; let last = 0; for (const cut of [...cuts, buffer.length]) { pieces.push(buffer.subarray(last, cut)); last = cut; } return pieces; };
const outputCases = [];
for (const [name, text] of Object.entries(streams)) {
  const buffer = Buffer.from(text);
  const cutSets = [[], [Math.floor(buffer.length / 2)], Array.from({ length: 5 }, (_, k) => Math.floor(((k + 1) * buffer.length) / 6)), ...(name === "full" || name === "crlf" ? [Array.from({ length: Math.floor(buffer.length / 11) }, (_, k) => (k + 1) * 11)] : [])];
  for (const cuts of cutSets) {
    const o = await runAsync(async () => {
      const seen = [];
      const stream = completeOutput((r) => seen.push(clone(r)));
      const out = [];
      stream.on("data", (chunk) => out.push(chunk.toString("utf8")));
      const finished = new Promise((resolve, reject) => { stream.on("end", resolve); stream.on("error", reject); });
      for (const piece of splitAt(buffer, cuts)) stream.write(piece);
      stream.end();
      await finished;
      return { text: out.join(""), seen };
    });
    outputCases.push({ i: { name, text, cuts }, o });
  }
}
write("chatgpt-output", outputCases);
