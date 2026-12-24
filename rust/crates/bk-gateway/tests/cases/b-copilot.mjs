import { clone, load, run, write } from "../lib.mjs";

const { initiator, copilotHeaders, choiceSchema, filledSchema, flatParameters, copilotBody, copilotUrl } = await load("harness/copilot.mjs");
const { isModelRequest } = await load("providers/copilot/relay.mjs");

const str = (extra = {}) => ({ type: "string", ...extra });
const schemas = [
  true, false, null, 5, "x", [], {}, { type: "object" }, { type: "object", properties: {} }, { type: "array" }, { type: ["array", "null"] }, { type: "array", items: { type: "string" } }, { prefixItems: [{ type: "string" }] },
  { properties: { a: str() } }, { required: ["a"] }, { additionalProperties: false }, { additionalProperties: true }, { items: { type: "string" } }, { items: true }, { not: true }, { if: true, then: true, else: true }, { contains: true, propertyNames: true, unevaluatedProperties: true, unevaluatedItems: true },
  { type: "object", properties: { a: true, b: str(), c: { type: "array" } } }, { type: "object", properties: { default: str(), enum: { type: "array" }, format: str({ format: "lower" }) } },
  { type: "object", properties: { a: str({ format: "strip" }), b: str({ format: "date-time" }), c: str({ format: 5 }), d: { type: "array", items: str({ format: "lower" }) } } },
  { anyOf: [{ properties: { a: str() } }, { properties: { b: str() }, required: ["b"] }] }, { type: "object", required: ["z"], anyOf: [{ properties: { a: str() }, required: ["a"] }, { properties: { b: str() } }], description: "d", title: "t" },
  { oneOf: [{ type: "string" }, { type: "number" }] }, { oneOf: [{ type: "string" }, null, 5, [], { items: {} }], minimum: 3 }, { type: "object", properties: { x: str() }, oneOf: [{ properties: { x: str({ minLength: 2 }), y: str() }, required: ["x"] }] },
  { anyOf: [{ type: "object", properties: { a: str() }, required: ["a"] }, { type: "object", properties: { b: str() }, required: ["b", "a"] }] }, { anyOf: [{ type: "string" }, { type: "object" }] }, { anyOf: [{ type: "object" }, { type: "array" }] }, { anyOf: [] }, { anyOf: "x" }, { anyOf: [{ properties: {} }], oneOf: [{ items: {} }] },
  { type: "object", properties: { a: { anyOf: [{ properties: { b: str() } }, { items: { type: "string" } }] } } }, { $ref: "#/$defs/a", $defs: { a: { properties: { x: str() } }, b: true, c: { type: "array" } } }, { allOf: [{ type: "object" }, { properties: { a: str() } }], properties: { z: str() } },
  { definitions: { a: { items: true } }, patternProperties: { "^a": true, "^b": { type: "array" } }, dependentSchemas: { a: true, b: { properties: { c: str() } } }, dependentRequired: { a: ["b"] }, dependencies: { a: ["b"], b: { type: "array" } } },
  { enum: [{ type: "array" }, { properties: { a: 1 } }], const: { type: "array" }, default: { properties: { a: 1 } }, examples: [{ type: "array" }], example: { items: 1 }, type: "object" },
  { type: "object", properties: { a: str() }, required: ["a", "a"], anyOf: [{ required: ["b", "a"] }, { required: ["a"] }] }, { type: "null" }, { type: ["object", "null"] }, { type: ["string", "array"], properties: { a: 1 } },
  { properties: { a: { properties: { b: { properties: { c: { type: "array" } } } } } } }, { type: "object", properties: { list: { type: "array", items: { type: "array" } } } },
  { oneOf: [{ properties: { a: str() }, required: ["a"] }, { properties: { b: str() }, required: ["a", "b"] }], properties: { shared: str() }, required: ["s"] },
  { oneOf: [{ type: "object", properties: { a: str() } }], description: "keep", $schema: "x", $id: "y", $comment: "c", deprecated: true, readOnly: true, writeOnly: false, examples: [1], default: 2, title: "T", example: 3 },
  { type: "object", anyOf: [{ properties: { a: str() } }, { type: "string" }], additionalProperties: false },
  { anyOf: [{ type: "object", properties: { a: { type: "string" } } }], properties: { a: { type: "number" } } },
  { anyOf: [{ properties: { a: str() }, additionalProperties: false }, { items: {} }, { prefixItems: [] }] }, { anyOf: [{ required: "no" }, { required: [] }] },
  { a: [1, [2, { items: true }]], b: { c: { type: "array" } } }, { items: [{ type: "array" }, true] },
];
const apis = ["messages", "responses", "completions"];
write("copilot-choice", schemas.map((s) => ({ i: s, o: run(() => choiceSchema(clone(s))) })));
write("copilot-filled", schemas.flatMap((s) => [true, false].map((top) => ({ i: { schema: s, top }, o: run(() => filledSchema(clone(s), top)) }))));
write("copilot-flat", schemas.map((s) => ({ i: s, o: run(() => flatParameters(clone(s))) })));

const msgs = (...m) => ({ messages: m });
const bodies = [
  null, 5, "x", [], {}, msgs(), msgs({ role: "user", content: "hi" }), msgs({ role: "tool", content: "r" }), msgs({ role: "user", content: [{ type: "tool_result" }] }), msgs({ role: "user", content: [null, { type: "text" }] }), msgs({ role: "assistant", content: [{ type: "tool_result" }] }), msgs({ role: "user", content: "tool_result" }),
  { input: [] }, { input: [{ type: "function_call_output" }] }, { input: [{ type: "message" }, { type: "function_call_output", call_id: "c" }, { type: "message" }] }, { input: "x" }, { messages: "x" }, { input: [null] },
];
const inits = [];
for (const api of apis) for (const body of bodies) inits.push({ i: { api, body }, o: run(() => initiator(api, clone(body))) });
write("copilot-initiator", inits);

const lent = { url: "https://api.individual.githubcopilot.com/chat/completions?x=1", headers: { authorization: "Bearer lent", "copilot-integration-id": "vscode-chat", "editor-version": "vscode/1.0" }, at: 1 };
const lentNoAnthropic = { ...lent, headers: { ...lent.headers, "anthropic-version": "2024-01-01" } };
const headerCases = [];
for (const api of apis) for (const body of [msgs({ role: "user", content: "hi" }), msgs({ role: "tool", content: "r" }), { input: [{ type: "function_call_output" }] }, null]) for (const [at, given] of [{}, { accept: "text/event-stream" }, { "anthropic-version": "2024-02-02", "anthropic-beta": "x,y", accept: "text/event-stream", authorization: "Bearer harness-secret", "x-api-key": "k" }, { "anthropic-beta": "" , "anthropic-version": ""}, { accept: 5 }].entries()) for (const l of at === 2 ? [lent, lentNoAnthropic] : [lent]) {
  const headers = clone(run(() => copilotHeaders(clone(l), api, clone(body), clone(given))));
  if (headers.ok) headers.ok["x-request-id"] = "<uuid>";
  headerCases.push({ i: { api, body, given, lent: l }, o: headers });
}
write("copilot-headers", headerCases);
write("copilot-url", [lent, { url: "http://localhost:8080/a/b" }, { url: "not a url" }, { url: "https://h.example:8443/x" }, { url: "https://user:pw@h.example/x" }].flatMap((l) => ["chat/completions", "responses", "v1/messages"].map((endpoint) => ({ i: { lent: l, endpoint }, o: run(() => copilotUrl(l, endpoint)) }))));

const tool = (api, parameters, extra = {}) => (api === "messages" ? { name: "t", description: "d", input_schema: parameters, ...extra } : api === "completions" ? { type: "function", function: { name: "t", parameters, ...extra } } : { type: "function", name: "t", parameters, ...extra });
const bodyCases = [];
for (const api of apis) {
  for (const s of schemas.slice(0, 48)) {
    const body = { model: "m", tools: [tool(api, s)] };
    const text = JSON.stringify(body);
    bodyCases.push({ i: { api, body, text: "$json" }, o: run(() => copilotBody(api, clone(body), text)) });
  }
  const extra = [
    { model: "m", prompt_cache_retention: "24h", input: [] }, { model: "m", tools: "x" }, { model: "m", tools: [null, 5, "x", {}, { name: "t" }] }, { model: "m", tools: [tool(api, { type: "object", properties: { a: { type: "string", format: "lower" } } }), tool(api, { type: "object", properties: { b: { type: "string", format: "date" } } })], stream: true },
    { model: "m" }, { model: "m", tools: [] }, { model: "m", prompt_cache_retention: "x", tools: [tool(api, { type: "array" })] },
  ];
  for (const body of extra) {
    for (const text of [JSON.stringify(body), "  " + JSON.stringify(body) + " ", null]) bodyCases.push({ i: { api, body, text: text === null ? null : text.startsWith(" ") ? "$padded" : "$json" }, o: run(() => copilotBody(api, clone(body), text)) });
  }
  for (const body of [null, 5, "x", []]) bodyCases.push({ i: { api, body, text: "raw text" }, o: run(() => copilotBody(api, clone(body), "raw text")) });
}
write("copilot-body", bodyCases);

write("copilot-model-request", ["https://api.githubcopilot.com/chat/completions", "https://api.githubcopilot.com/chat/completions/", "https://api.githubcopilot.com/responses", "https://x/v1/messages", "https://x/v1/messages?stream=1", "https://x/models", "https://x/responses/abc", "https://x/a/responses", "not a url", "", "/responses", "https://x/chat/completions//", "HTTPS://X/RESPONSES", "https://x/Responses"].map((u) => ({ i: u, o: isModelRequest(u) })));
