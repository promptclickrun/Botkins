import { clone, load, privates, write } from "../lib.mjs";

const { clampOutput, applyLongCache } = await privates("harness/gateway.mjs", ["clampOutput", "applyLongCache"]);
const { isWarmingRequest, connectionRoute, WARMING_PROMPT } = await load("harness/botkins-sessions.mjs");

// clampOutput: the cap against each field, the thinking budget against the reply.
const clamps = [];
const bodies = [
  {}, { max_tokens: 100 }, { max_tokens: 5000 }, { max_tokens: 4000 }, { max_tokens: "5000" }, { max_tokens: 5000.5 }, { max_tokens: -1 },
  { max_completion_tokens: 9000 }, { max_output_tokens: 9000 }, { max_tokens: 9000, max_completion_tokens: 9000, max_output_tokens: 9000, other: 1 },
  { max_tokens: 9000, thinking: { type: "enabled", budget_tokens: 8000 } }, { max_tokens: 9000, thinking: { type: "enabled", budget_tokens: 2000 } },
  { max_tokens: 9000, thinking: { type: "enabled", budget_tokens: 7976 } }, { max_tokens: 9000, thinking: { type: "enabled", budget_tokens: 7977 } },
  { max_tokens: 9000, thinking: { type: "enabled" } }, { max_tokens: 9000, thinking: { type: "enabled", budget_tokens: "big" } }, { max_tokens: 9000, thinking: { type: "disabled", budget_tokens: 8000 } },
  { max_tokens: 9000, thinking: "yes" }, { max_tokens: 9000, thinking: null }, { max_tokens: 9000, thinking: [] }, { max_tokens: 9000, thinking: { type: "enabled", budget_tokens: 8000, extra: true } },
  { max_tokens: 2048, thinking: { type: "enabled", budget_tokens: 1500 } }, { max_tokens: 2047, thinking: { type: "enabled", budget_tokens: 1500 } }, { max_tokens: 2049, thinking: { type: "enabled", budget_tokens: 1500 } },
  { thinking: { type: "enabled", budget_tokens: 1500 } }, { max_tokens: "2000", thinking: { type: "enabled", budget_tokens: 1500 } },
];
for (const body of bodies) {
  for (const max of [undefined, 0, 1.5, "4000", 4000, 3000, 2048, Infinity]) {
    const copy = clone(body);
    let error;
    try { clampOutput(copy, max); } catch (thrown) { error = String(thrown.message); }
    clamps.push({ body, max: max === undefined ? { undefined: true } : Number.isNaN(max) ? "NaN" : max === Infinity ? "Infinity" : max, o: error ? { error } : { ok: copy } });
  }
}
write("rewrite-clamp", clamps);

// applyLongCache: the ttl on cache marks and the retention on Copilot's OpenAI formats.
const mark = (extra = {}) => ({ type: "ephemeral", ...extra });
const withMarks = () => ({
  system: [{ type: "text", text: "s", cache_control: mark() }, { type: "text", text: "t", cache_control: mark({ ttl: "5m" }) }, "str", null, 5, { type: "text", cache_control: { type: "persistent" } }, { cache_control: mark({ ttl: "" }) }],
  tools: [{ name: "a", cache_control: mark() }, { name: "b" }, [], { name: "c", cache_control: null }],
  messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: mark() }, "plain", null, { type: "image", cache_control: mark({ extra: 1 }) }] }, { role: "assistant", content: "text" }, null, { role: "user", content: [{ cache_control: mark() }] }, { role: "user" }],
});
const longs = [];
const longBodies = [{}, withMarks(), { system: "text", tools: "x", messages: "y" }, { prompt_cache_retention: "in_memory" }, { prompt_cache_retention: null }, { model: "m", input: [] }];
for (const body of longBodies) {
  for (const api of ["messages", "responses", "chat"]) {
    for (const path of ["/claude/v1/messages", "/claudex/v1/messages", "/copilot/v1/messages", "/copilot/responses", "/copilot/chat/completions", "/copilot/chat/completions/x", "/chatgpt/responses"]) {
      const copy = clone(body);
      let error;
      try { applyLongCache(copy, api, path); } catch (thrown) { error = String(thrown.message); }
      longs.push({ body, api, path, o: error ? { error } : { ok: copy } });
    }
  }
}
write("rewrite-long-cache", longs);

// The warming request and connection routes.
const warming = [];
const text = (value) => ({ role: "user", content: value });
const histories = [
  [], [text(WARMING_PROMPT)], [text("hello"), text(WARMING_PROMPT)], [text(WARMING_PROMPT), text("hello")], [{ role: "assistant", content: WARMING_PROMPT }], [{ role: "system", content: WARMING_PROMPT }],
  [text([{ type: "text", text: WARMING_PROMPT }])], [text([{ type: "input_text", text: WARMING_PROMPT }])], [text([{ type: "image", text: WARMING_PROMPT }])], [text([{ type: "text", text: WARMING_PROMPT }, { type: "text", text: "more" }])],
  [text([])], [text([null])], [text(null)], [text(WARMING_PROMPT + " ")], [text(" " + WARMING_PROMPT)], [text([{ type: "text", text: "other" }])], [null], ["x"], [text([{ type: "text" }])], [text({ type: "text", text: WARMING_PROMPT })], [text(5)],
];
for (const history of histories) {
  for (const key of ["messages", "input"]) {
    for (const api of ["messages", "responses", "chat"]) warming.push({ body: { [key]: history }, api, o: isWarmingRequest({ [key]: history }, api) });
  }
}
for (const body of [null, 5, "x", [], { messages: "x" }, { input: "x" }, { messages: { length: 1 } }]) for (const api of ["messages", "responses"]) {
  let o;
  try { o = isWarmingRequest(body, api); } catch (thrown) { o = { error: String(thrown.message) }; }
  warming.push({ body, api, o });
}
write("rewrite-warming", warming);

const routes = [];
for (const path of ["/c/claude", "/c/claude/v1/messages", "/c/a.b-c_d/x/y", "/c/", "/c", "/c//x", "/c/a b/x", "/c/é/x", "/c/a?x=1", "/c/a/", "/x/c/a", "c/a", "", "/C/a", "/c/a\n/x", "/c/a/b\nc", "/c/" + "a".repeat(300) + "/x", "/c/a#x"]) {
  routes.push({ path, o: connectionRoute(path) });
}
write("rewrite-routes", routes);
