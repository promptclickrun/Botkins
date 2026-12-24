// Messages, life cycles and payloads: handwritten cases and every field of a valid one broken in turn.
import { host, rec, share, R, fuzz, FIXED_NOW } from "./lib.mjs";
import { applyWrap } from "./surfaces.mjs";

const BASIC = host.A2UI_BASIC_CATALOG_ID;
const BOTKINS = host.A2UI_BOTKINS_CATALOG_ID;
const V = "1.0";
const nul = (x) => (x === undefined ? null : x);

const card = (extra = {}) => ({
  surfaceId: "s1",
  catalogId: BOTKINS,
  sendDataModel: true,
  components: [
    { id: "root", component: "Column", children: ["t", "go"] },
    { id: "t", component: "Text", text: { "@path": "/title" }, variant: "h2" },
    { id: "go", component: "Button", child: "t2", variant: "primary", action: { event: { name: "go", context: { a: { "@path": "/n" } } } } },
    { id: "t2", component: "Text", text: "Go" },
  ],
  dataModel: { title: "Hi", n: 1 },
  metadata: { extensions: { x: 1 } },
  ...extra,
});

export async function run() {
  // ── single messages ──
  const bases = {
    createSurface: { version: V, createSurface: card() },
    updateComponents: { version: V, updateComponents: { surfaceId: "s1", components: [{ id: "extra", component: "Text", text: "More" }, { id: "go", component: "Button", child: "t2", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.com/" } } } }] } },
    updateDataModel: { version: V, updateDataModel: { surfaceId: "s1", path: "/a/b", value: { c: [1, 2, 3] } } },
    deleteSurface: { version: V, deleteSurface: { surfaceId: "s1" } },
    callRendererFunction: { version: V, callRendererFunction: { surfaceId: "s1", functionCallId: "call-1", callFunction: { "@call": "getThemeMode", catalogId: BOTKINS, args: {} } } },
    agentFunctionResponse: { version: V, agentFunctionResponse: { functionCallId: "call-1", value: { ok: true } } },
    agentFunctionError: { version: V, agentFunctionResponse: { functionCallId: "call-1", error: { code: "FAILED", message: "No" } } },
  };
  for (const [name, base] of Object.entries(bases)) {
    await rec("messages", "validateMessage", [share(`msg:${name}`, base)], (m) => host.validateA2uiMessage(m));
    await rec("messages", "validateMessages", [[share(`msg:${name}`, base)]], (m) => host.validateA2uiMessages(m));
    await fuzz("messages", "validateMessage", `msg:${name}`, base, (m) => host.validateA2uiMessage(m), { perField: 2, perShape: 4, depth: 5 });
  }
  const odd = [undefined, null, 5, "s", [], {}, { version: V }, { createSurface: card() }, { version: "2.0", createSurface: card() }, { version: 1, createSurface: card() }, { version: V, createSurface: card(), deleteSurface: { surfaceId: "s1" } }, { version: V, unknown: {} }, { version: V, createSurface: null }, { version: V, createSurface: [] }, { version: V, createSurface: card({ theme: { primaryColor: "#000" } }) }, { version: V, createSurface: card({ components: [] }) }, { version: V, createSurface: { surfaceId: "s1" } }, { version: V, createSurface: { surfaceId: "  s1  ", components: [{ id: "root", component: "Text", text: "x" }] } }, { version: V, createSurface: card({ surfaceId: R("", "s", 129) }) }, { version: V, createSurface: card({ surfaceId: R("", "s", 128) }) }, { version: V, createSurface: card({ components: Array.from({ length: 201 }, (_, i) => ({ id: i ? `c${i}` : "root", component: "Text", text: "x" })) }) }, { version: V, createSurface: card({ dataModel: [] }) }, { version: V, createSurface: card({ dataModel: { big: R("", "x", 70000) } }) }, { version: V, createSurface: card({ sendDataModel: "yes" }) }, { version: V, createSurface: card({ catalogId: 5 }) }, { version: V, createSurface: card({ catalogId: "https://unknown.example/c.json" }) }, { version: V, createSurface: card({ metadata: 5 }) }, { version: V, createSurface: card({ metadata: { other: 1 } }) }, { version: V, updateDataModel: { surfaceId: "s1" } }, { version: V, updateDataModel: { surfaceId: "s1", path: "", value: { a: 1 } } }, { version: V, updateDataModel: { surfaceId: "s1", path: "a", value: 1 } }, { version: V, updateDataModel: { surfaceId: "s1", path: "/a", value: null } }, { version: V, updateDataModel: { surfaceId: "s1", path: "/__proto__/a", value: 1 } }, { version: V, updateDataModel: { surfaceId: "s1", path: "/" + "a/".repeat(300), value: 1 } }, { version: V, updateDataModel: { surfaceId: "s1", path: "/a", value: { __proto__: 1 } } }, { version: V, updateDataModel: { surfaceId: "s1", value: 5 } }, { version: V, deleteSurface: { surfaceId: "s1", extra: 1 } }, { version: V, deleteSurface: { surfaceId: " " } }, { version: V, callRendererFunction: { surfaceId: "s1", functionCallId: "c", callFunction: { "@call": "x" } } }, { version: V, callRendererFunction: { functionCallId: "c", callFunction: { "@call": "x", catalogId: BASIC } } }, { version: V, callRendererFunction: { functionCallId: "c", callFunction: { "@call": "x", catalogId: BASIC, args: [] } } }, { version: V, callRendererFunction: { functionCallId: "c", callFunction: { "@call": "x", catalogId: BASIC, args: { a: { "@path": "/p" } }, returnType: "string" } } }, { version: V, callRendererFunction: { functionCallId: "c", callFunction: { "@call": "x", catalogId: BASIC, wait: true } } }, { version: V, agentFunctionResponse: { functionCallId: "c" } }, { version: V, agentFunctionResponse: { functionCallId: "c", value: 1, error: { code: "a", message: "b" } } }, { version: V, agentFunctionResponse: { functionCallId: "c", value: null } }, { version: V, agentFunctionResponse: { functionCallId: "c", error: { code: "a" } } }, { version: V, agentFunctionResponse: { functionCallId: "c", error: { code: "a", message: "b", extra: 1 } } }, { version: V, agentFunctionResponse: { functionCallId: R("", "c", 200), value: 1 } }, { version: V, agentFunctionResponse: { functionCallId: "c", value: { big: R("", "x", 70000) } } }];
  for (const m of odd) {
    await rec("messages", "validateMessage", [m], (x) => host.validateA2uiMessage(x));
    await rec("messages", "validateMessages", [[m]], (x) => host.validateA2uiMessages(x));
  }
  for (const list of [undefined, null, 5, "s", {}, [], [{}], [bases.createSurface, bases.createSurface], [bases.createSurface, bases.deleteSurface, bases.createSurface], [bases.updateComponents], Array.from({ length: 101 }, () => bases.updateDataModel), Array.from({ length: 100 }, () => bases.updateDataModel), [bases.createSurface, 5], [bases.createSurface, { version: V }], [{ version: V, createSurface: card({ components: [{ id: "root", component: "Nope" }] }) }, { version: V, createSurface: card({ surfaceId: "s2", components: [{ id: "root", component: "Text" }] }) }]]) {
    await rec("messages", "validateMessages", [list], (x) => host.validateA2uiMessages(x));
  }
  const msgOpts = [{ allowUnknownComponents: true }, { surfaceCatalogId: BOTKINS }, { surfaceCatalogById: { s1: BOTKINS } }, { previousComponentIds: { s1: ["bad id"] } }, { legacyComponentIds: ["bad id", "x-y"] }, { extraCatalogs: [{ catalogId: "https://x.example/c.json", components: { Gauge: { properties: { value: { type: "number" } } } } }] }];
  const optMsgs = [{ version: V, updateComponents: { surfaceId: "s1", components: [{ id: "bad id", component: "Text", text: "x" }, { id: "g", component: "Gauge", value: 5 }, { id: "n", component: "Nope" }] } }, { version: V, createSurface: { surfaceId: "s2", catalogId: "https://x.example/c.json", components: [{ id: "root", component: "Gauge", value: 5 }] } }, { version: V, updateComponents: { surfaceId: "s1", components: [{ id: "root", component: "Text", text: "x" }, { id: "x-y", component: "Text", text: "y" }] } }];
  for (const o of msgOpts) {
    for (const m of optMsgs) {
      await rec("messages", "validateMessageOptions", [m, o], (x, opts) => host.validateA2uiMessage(x, withSets(opts)));
      await rec("messages", "validateMessagesOptions", [[m], o], (x, opts) => host.validateA2uiMessages(x, withSets(opts)));
    }
  }

  // ── life cycles ──
  const surface = (extra = {}) => ({ surfaceId: "s1", version: V, catalogId: BASIC, sendDataModel: false, components: [{ id: "root", component: "Text", text: "x" }], dataModel: {}, createdAt: 5, updatedAt: 5, ...extra });
  const create = (id = "s1", more = {}) => ({ version: V, createSurface: { surfaceId: id, components: [{ id: "root", component: "Text", text: id }], ...more } });
  const upd = (id, components) => ({ version: V, updateComponents: { surfaceId: id, components } });
  const data = (id, path, value) => ({ version: V, updateDataModel: { surfaceId: id, path, value } });
  const del = (id) => ({ version: V, deleteSurface: { surfaceId: id } });
  const call = (id, n, extra = {}) => ({ version: V, callRendererFunction: { ...(id ? { surfaceId: id } : {}), functionCallId: `c${n}`, callFunction: { "@call": "getThemeMode", catalogId: BOTKINS, args: {}, ...extra } } });
  const response = (n) => ({ version: V, agentFunctionResponse: { functionCallId: `c${n}`, value: n } });
  const sequences = [
    [[], [create()], {}, {}], [[], [create(), create()], {}, {}], [[], [create(), del("s1"), create()], {}, {}], [[], [create("a"), create("b"), del("a")], {}, {}],
    [[surface()], [create()], {}, {}], [[surface({ deleted: true })], [create()], {}, {}], [[surface()], [upd("s1", [{ id: "n", component: "Text", text: "n" }, { id: "root", component: "Column", children: ["n"] }])], {}, {}],
    [[surface()], [upd("zz", [])], {}, {}], [[surface({ deleted: true })], [upd("s1", [{ id: "n", component: "Text", text: "n" }])], {}, {}], [[surface()], [data("s1", "/a", 1), data("s1", "/b/c", [1]), data("s1", "/a", null)], {}, {}], [[surface()], [data("s1", "", { z: 1 })], {}, {}], [[surface()], [data("s1", "/__proto__/x", 1)], {}, {}], [[surface()], [data("zz", "/a", 1)], {}, {}],
    [[surface()], [del("s1")], {}, {}], [[surface()], [del("zz")], {}, {}], [[surface({ deleted: true })], [del("s1")], {}, {}], [[surface()], [del("s1"), del("s1")], {}, {}],
    [[surface({ ownerBotId: "alice" })], [data("s1", "/a", 1)], { botId: "bob" }, {}], [[surface({ ownerBotId: "alice" })], [data("s1", "/a", 1)], { botId: "alice" }, {}], [[surface({ ownerBotId: "alice" })], [upd("s1", [{ id: "x", component: "Text", text: "y" }])], { botId: "bob" }, {}], [[surface({ ownerBotId: "alice" })], [del("s1")], { botId: "bob" }, {}], [[surface({ ownerBotId: "alice" })], [call("s1", 1)], { botId: "bob" }, {}], [[surface({ ownerBotId: "alice" })], [data("s1", "/a", 1)], { botId: "" }, {}], [[surface()], [data("s1", "/a", 1)], { botId: "bob" }, {}],
    [[], [create()], { botId: "bob", allowMembers: true, workflow: { onAction: "resume", id: "w" }, dispatch: { prompt: "p" }, now: 99 }, {}], [[], [create()], { botId: "bob", allowMembers: false, workflow: null, dispatch: 0 }, {}], [[], [create()], { now: 0 }, {}], [[], [create()], { now: -5 }, {}],
    [[surface()], [call("s1", 1), call("s1", 1), call("s1", 2), response(1)], {}, {}], [[surface()], [call("zz", 1)], {}, {}], [[surface()], [call(undefined, 1)], {}, {}], [[surface()], Array.from({ length: 12 }, (_, i) => call("s1", i)), {}, {}], [[surface({ pendingRendererCalls: [{ functionCallId: "c1", callFunction: { "@call": "x" }, createdAt: 1 }] })], [call("s1", 1), call("s1", 2)], {}, {}], [[surface({ pendingRendererCalls: "no" })], [call("s1", 3)], {}, {}],
    [[], [{ version: V, createSurface: { surfaceId: "s1", components: [] } }], {}, {}], [[], [{ version: V, createSurface: { surfaceId: "s1" } }], {}, {}], [[], [create("s1", { components: [{ id: "root", component: "Column", children: ["missing"] }] })], {}, {}], [[], [create("s1", { components: [{ id: "root", component: "Column", children: ["root"] }] })], {}, {}], [[], [create("s1", { components: [{ id: "a", component: "Text", text: "x" }] })], {}, {}], [[], [create("s1", { components: [{ id: "root", component: "Text", text: "x" }, { id: "orphan", component: "Text", text: "y" }] })], {}, {}], [[], [create("s1", { components: [{ id: "root", component: "Text", text: "x" }, { id: "root", component: "Text", text: "y" }] })], {}, {}],
    [[], [create("a", { components: [{ id: "root", component: "Column", children: ["m"] }] }), create("b", { components: [{ id: "root", component: "Column", children: ["n"] }] })], {}, {}],
    [[], [create("s1", { components: Array.from({ length: 200 }, (_, i) => ({ id: i ? `c${i}` : "root", component: i ? "Text" : "Column", ...(i ? { text: "x" } : { children: [] }) })) })], {}, {}],
    [[surface({ components: Array.from({ length: 200 }, (_, i) => ({ id: i ? `c${i}` : "root", component: i ? "Text" : "Column", ...(i ? { text: "x" } : { children: [] }) })) })], [upd("s1", [{ id: "extra", component: "Text", text: "x" }])], {}, {}],
    [[], [create("s1", { dataModel: { big: R("", "x", 60000) } }), data("s1", "/more", R("", "y", 10000))], {}, {}],
    [[surface({ dataModel: { big: R("", "x", 60000) } })], [data("s1", "/more", R("", "y", 10000))], {}, {}],
    [[], [create("s1", { components: [{ id: "root", component: "Text", text: R("", "x", 120000) }, { id: "b", component: "Text", text: R("", "x", 120000) }, { id: "c", component: "Text", text: R("", "x", 120000) }] })], {}, {}],
    [[], [create("s1", { catalogId: "https://x.example/c.json", components: [{ id: "root", component: "Gauge", value: 1 }] })], { inlineCatalogs: [{ catalogId: "https://x.example/c.json", components: { Gauge: { properties: { value: { type: "number" } } } } }] }, {}],
    [[], [create("s1", { catalogId: "https://x.example/c.json", components: [{ id: "root", component: "Gauge", value: 1 }] })], {}, { extraCatalogs: [{ catalogId: "https://x.example/c.json", components: { Gauge: { properties: { value: { type: "number" } } } } }] }],
    [[], [create("s1", { catalogId: "https://x.example/c.json", components: [{ id: "root", component: "Gauge", value: 1 }] })], {}, {}],
    [[], [create()], { inlineCatalogs: [{ catalogId: "" }] }, {}], [[], [create()], { inlineCatalogs: [5] }, {}], [[], [create()], { inlineCatalogs: "no" }, {}], [[], [create()], { inlineCatalogs: [{ catalogId: "https://x.example/a.json" }] }, {}],
    [[surface({ inlineCatalogs: [{ catalogId: "https://x.example/c.json", components: { Gauge: { properties: { value: { type: "number" } } } } }], catalogId: "https://x.example/c.json", components: [{ id: "root", component: "Gauge", value: 1 }] })], [upd("s1", [{ id: "root", component: "Gauge", value: 2 }])], {}, {}],
    [[surface({ components: [{ id: "bad id", component: "Text", text: "x" }, { id: "root", component: "Column", children: ["bad id"] }] })], [upd("s1", [{ id: "n", component: "Text", text: "n" }])], {}, {}],
    [[surface({ components: [{ id: "bad id", component: "Text", text: "x" }, { id: "root", component: "Column", children: ["bad id"] }] })], [upd("s1", [{ id: "new id", component: "Text", text: "n" }])], {}, {}],
    [[], [create("s1", { components: [{ id: "bad id", component: "Text", text: "x" }, { id: "root", component: "Column", children: ["bad id"] }] })], {}, { legacyComponentIds: ["bad id"] }], [[], [create("s1", { components: [{ id: "root", component: "Nope" }] })], {}, { allowUnknownComponents: true }], [[], [create("s1", { components: [{ id: "root", component: "Nope" }] })], {}, {}],
    [[surface({ catalogId: BOTKINS })], [upd("s1", [{ id: "m", component: "Metric", label: "L", value: "1" }, { id: "root", component: "Column", children: ["m"] }])], {}, {}], [[surface({ catalogId: BOTKINS })], [upd("s1", [{ id: "m", component: "Metric", label: "L" }])], {}, {}], [[surface({ catalogId: undefined })], [upd("s1", [{ id: "n", component: "Text", text: "n" }])], {}, {}],
    [[surface(), surface({ surfaceId: "s2" })], [upd("s1", [{ id: "n", component: "Text", text: "n" }]), data("s2", "/a", 1), del("s1")], {}, {}], [[surface({ surfaceId: "s2" }), surface()], [create("s3"), data("s1", "/k", "v")], {}, {}],
    [undefined, [create()], {}, {}], [null, [create()], {}, {}], [[], [create()], undefined, undefined],
  ];
  for (const [existing, messages, meta, options] of sequences) await rec("messages", "applyFull", [existing, messages, meta, options], applyWrap);
  for (const [existing, messages, meta, options] of sequences.slice(0, 30)) {
    // The same, one message at a time, so a refusal doesn't hide what comes after it.
    for (const m of messages.slice(0, 2)) await rec("messages", "applyFull", [existing, [m], meta, options], applyWrap);
  }

  // ── envelopes and payloads ──
  const actions = [{ name: "go", surfaceId: "s1", sourceComponentId: "b", timestamp: "2026-01-01T00:00:00Z", context: { a: 1 } }, { name: "go", surfaceId: "s1", sourceComponentId: "b" }, { name: "go", surfaceId: "s1", sourceComponentId: "b", timestamp: "", userMessage: "Hi", metadata: { extensions: {} } }, { name: "go", surfaceId: "s1", sourceComponentId: "b", userMessage: "", context: [] }, { name: "go", surfaceId: "s1", sourceComponentId: "b", context: null, metadata: 0 }, { name: undefined, surfaceId: undefined, sourceComponentId: undefined, context: "x" }, {}, { name: "x", timestamp: 5, userMessage: 5, metadata: "m" }];
  for (const a of actions) await rec("envelope", "buildRendererActionEnvelope", [a], (x) => host.buildRendererActionEnvelope(x));
  for (const a of [{ surfaceId: "s1", functionCallId: "c1", callFunction: { "@call": "x" } }, {}, { callFunction: 5 }, { surfaceId: 5, functionCallId: null }]) await rec("envelope", "buildCallAgentFunctionEnvelope", [a], (x) => host.buildCallAgentFunctionEnvelope(x));
  for (const a of [{ functionCallId: "c1", value: 5 }, { functionCallId: "c1" }, { functionCallId: "c1", value: null }, { functionCallId: "c1", value: false }, { functionCallId: "c1", error: { code: "E", message: "m" } }, { functionCallId: "c1", error: { code: "", message: "" } }, { functionCallId: "c1", error: {} }, { functionCallId: "c1", error: { code: 5, message: 6 } }, { functionCallId: "c1", error: "bad" }, { functionCallId: "c1", error: 0, value: 1 }, { functionCallId: "c1", value: { a: [1] }, error: null }, {}]) await rec("envelope", "buildRendererFunctionResponseEnvelope", [a], (x) => host.buildRendererFunctionResponseEnvelope(x));

  const rendererBases = {
    action: { version: V, action: { name: "go", userMessage: "Hi", surfaceId: "s1", sourceComponentId: "b", timestamp: "2026-01-01T00:00:00Z", context: { a: 1 }, metadata: { extensions: { x: 1 } } } },
    call: { version: V, callAgentFunction: { surfaceId: "s1", functionCallId: "c1", callFunction: { "@call": "computeSummary", catalogId: BOTKINS, args: { topic: "release" } } } },
    response: { version: V, rendererFunctionResponse: { functionCallId: "c1", value: "dark" } },
    responseError: { version: V, rendererFunctionResponse: { functionCallId: "c1", error: { code: "E", message: "m" } } },
    errorGeneric: { version: V, error: { code: "FAILED", message: "m", surfaceId: "s1" } },
    errorCall: { version: V, error: { code: "FAILED", message: "m", functionCallId: "c1" } },
    errorValidation: { version: V, error: { code: "VALIDATION_FAILED", message: "m", surfaceId: "s1", path: "/a" } },
  };
  for (const [name, base] of Object.entries(rendererBases)) {
    await rec("envelope", "validateRendererMessage", [share(`ren:${name}`, base)], (m) => host.validateRendererToAgentMessage(m));
    await fuzz("envelope", "validateRendererMessage", `ren:${name}`, base, (m) => host.validateRendererToAgentMessage(m), { perField: 2, perShape: 4 });
  }
  for (const m of [undefined, null, 5, [], {}, { version: V }, { version: "2", action: {} }, { version: V, action: {}, error: {} }, { version: V, other: {} }, { version: V, action: 5 }, { version: V, error: { code: "X", message: "m" } }, { version: V, error: { code: "X", message: "m", surfaceId: "s", functionCallId: "c" } }, { version: V, error: { code: "UNALLOWED_PARENT", message: "m", surfaceId: "s", path: "/a", extra: 1 } }, { version: V, error: { code: "UNALLOWED_CHILD", message: "m", surfaceId: "s" } }, { version: V, error: { code: " ", message: "m" } }, { version: V, error: { code: "X", message: 5 } }]) await rec("envelope", "validateRendererMessage", [m], (x) => host.validateRendererToAgentMessage(x));

  const payloadBases = {
    action: { surfaceId: " s1 ", sourceComponentId: " b ", name: " go ", actionId: " id ", userMessage: " Hi ", timestamp: " 2026-01-01T00:00:00Z ", context: { a: 1 }, dataModel: { m: 1 } },
    plan: { surfaceId: "plan_1", sourceComponentId: "save", name: "plan_save", dataModel: { markdown: "# Plan" } },
    functionCall: { kind: "callAgentFunction", surfaceId: "s1", functionCallId: "c1", callFunction: { "@call": "computeSummary", catalogId: BOTKINS, args: { a: 1 } }, timeoutMs: 1500.7, dataModel: { m: 1 } },
    functionResponse: { kind: "rendererFunctionResponse", surfaceId: "s1", response: { functionCallId: "c1", value: 5 } },
    functionResponseFlat: { kind: "rendererFunctionResponse", functionCallId: "c1", error: { code: "E", message: "m" } },
    patchOne: { surfaceId: "s1", path: "/a/b", value: { c: 1 } },
    patchMany: { surfaceId: "s1", patches: [{ path: "/a", value: 1 }, { path: "/b", value: null }] },
  };
  const payloadCall = { action: host.validateA2uiActionPayload, plan: host.validateA2uiActionPayload, functionCall: host.validateA2uiFunctionRpcPayload, functionResponse: host.validateA2uiFunctionRpcPayload, functionResponseFlat: host.validateA2uiFunctionRpcPayload, patchOne: host.validateA2uiPatchDataPayload, patchMany: host.validateA2uiPatchDataPayload };
  const fnOf = { action: "validateActionPayload", plan: "validateActionPayload", functionCall: "validateFunctionPayload", functionResponse: "validateFunctionPayload", functionResponseFlat: "validateFunctionPayload", patchOne: "validatePatchPayload", patchMany: "validatePatchPayload" };
  for (const [name, base] of Object.entries(payloadBases)) {
    await rec("envelope", fnOf[name], [share(`pay:${name}`, base)], (m) => payloadCall[name](m));
    await fuzz("envelope", fnOf[name], `pay:${name}`, base, (m) => payloadCall[name](m), { perField: 2, perShape: 4 });
  }
  const long = (n) => R("", "x", n);
  const extraPayloads = [[{ surfaceId: "s", sourceComponentId: "c", name: "go", context: { big: R("", "x", 17000) } }, "validateActionPayload"], [{ surfaceId: "s", sourceComponentId: "c", name: "go", dataModel: { big: R("", "x", 70000) } }, "validateActionPayload"], [{ surfaceId: "s", sourceComponentId: "c", name: long(129) }, "validateActionPayload"], [{ surfaceId: "s", sourceComponentId: "c", name: "go", actionId: long(200), userMessage: long(1500), timestamp: long(100) }, "validateActionPayload"], [{ surfaceId: "s", sourceComponentId: "c", name: "DISMISS" }, "validateActionPayload"], [{ surfaceId: "s", sourceComponentId: "c", name: "dispatch" }, "validateActionPayload"], [{ surfaceId: "plan_1", sourceComponentId: "save", name: "plan_save", dataModel: { markdown: R("", "x", 140000) } }, "validateActionPayload"], [{ surfaceId: "plan_1", sourceComponentId: "save", name: "plan_save", dataModel: { markdown: "  " } }, "validateActionPayload"], [{ surfaceId: "plan_1", sourceComponentId: "other", name: "plan_save", dataModel: { markdown: "x" } }, "validateActionPayload"], [{ surfaceId: "plan_1", sourceComponentId: "save", name: "plan_save", dataModel: { markdown: R("", "é", 70000) } }, "validateActionPayload"], [null, "validateActionPayload"], [[], "validateActionPayload"], [{ kind: "x" }, "validateFunctionPayload"], [{}, "validateFunctionPayload"], [{ kind: "callAgentFunction", surfaceId: "s", functionCallId: "c", callFunction: { "@call": "f", catalogId: BASIC }, timeoutMs: 10 }, "validateFunctionPayload"], [{ kind: "callAgentFunction", surfaceId: "s", functionCallId: "c", callFunction: { "@call": "f", catalogId: BASIC }, timeoutMs: 1e9 }, "validateFunctionPayload"], [{ kind: "callAgentFunction", surfaceId: "s", functionCallId: "c", callFunction: { "@call": "f", catalogId: BASIC }, timeoutMs: "5" }, "validateFunctionPayload"], [{ kind: "callAgentFunction", surfaceId: "s", functionCallId: "c", callFunction: { "@call": "f", catalogId: BASIC }, dataModel: { big: R("", "x", 70000) } }, "validateFunctionPayload"], [{ kind: "callAgentFunction", surfaceId: "s", functionCallId: long(129), callFunction: { "@call": "f", catalogId: BASIC } }, "validateFunctionPayload"], [{ kind: "rendererFunctionResponse", response: { functionCallId: "c" } }, "validateFunctionPayload"], [{ kind: "rendererFunctionResponse", response: { functionCallId: "c", value: 1 }, surfaceId: "  " }, "validateFunctionPayload"], [{ surfaceId: "s", patches: [] }, "validatePatchPayload"], [{ surfaceId: "s", patches: Array.from({ length: 51 }, (_, i) => ({ path: `/a${i}`, value: i })) }, "validatePatchPayload"], [{ surfaceId: "s", patches: Array.from({ length: 50 }, (_, i) => ({ path: `/a${i}`, value: i })) }, "validatePatchPayload"], [{ surfaceId: "s", path: "/", value: 1 }, "validatePatchPayload"], [{ surfaceId: "s", path: "/a/__proto__", value: 1 }, "validatePatchPayload"], [{ surfaceId: "s", path: " /a ", value: 1 }, "validatePatchPayload"], [{ surfaceId: "s", path: "/" + "a".repeat(512), value: 1 }, "validatePatchPayload"], [{ surfaceId: "s", path: "/a" }, "validatePatchPayload"], [{ surfaceId: "s", path: "/a", value: R("", "x", 70000) }, "validatePatchPayload"], [{ surfaceId: "s", patches: [5] }, "validatePatchPayload"], [{ surfaceId: "s", patches: "x" }, "validatePatchPayload"], [{ surfaceId: "s", path: "/a", value: false }, "validatePatchPayload"], [5, "validatePatchPayload"]];
  const byName = { validateActionPayload: host.validateA2uiActionPayload, validateFunctionPayload: host.validateA2uiFunctionRpcPayload, validatePatchPayload: host.validateA2uiPatchDataPayload };
  for (const [payload, name] of extraPayloads) await rec("envelope", name, [payload], (x) => byName[name](x));
}

function withSets(options) {
  const o = { ...options };
  if (Array.isArray(o.legacyComponentIds)) o.legacyComponentIds = new Set(o.legacyComponentIds);
  if (o.surfaceCatalogById) o.surfaceCatalogById = new Map(Object.entries(o.surfaceCatalogById));
  if (o.previousComponentIds) o.previousComponentIds = new Map(Object.entries(o.previousComponentIds).map(([k, v]) => [k, new Set(v)]));
  return o;
}
