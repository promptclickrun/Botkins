import { clone, load, run, runAsync, write } from "../lib.mjs";

const { Harness, PLANS, COPILOT_AUTO } = await load("harness/index.mjs");

const IDS = ["codex", "claude", "opencode", "copilot", "openrouter", "foundry", "openai-api", "pi", "botkins", "other"];
function registry({ registered, relay, apiFor = {}, names = {}, catalog = [] }) {
  const byId = new Map();
  for (const id of registered) {
    const provider = { id, ...(names[id] && { name: names[id] }), ...(apiFor[id] && { apiFor: (model) => apiFor[id][model] }) };
    if (id === "copilot") provider.relay = relay === undefined ? undefined : () => relay;
    byId.set(id, provider);
  }
  return { byId, for: (selection) => byId.get(selection.provider) ?? { id: selection.provider }, models: async () => clone(catalog) };
}
const harness = (choice, providers) => new Harness({ providers, choice: () => choice, gateway: { start: async () => "http://127.0.0.1:4242", secret: "SECRET", warm() {} } });

// via(): who runs a selection's turns.
const vias = [];
for (const owner of IDS) {
  for (const choice of ["botkins", "pi", "provider", "copilot", "other"]) {
    for (const registered of [["pi", "botkins", "copilot"], ["botkins"], []]) {
      for (const relay of [null, {}]) {
        for (const model of owner === "copilot" ? ["m", COPILOT_AUTO] : ["m"]) {
          const providers = registry({ registered: [...new Set([...registered, owner])], relay });
          const h = harness(choice, providers);
          vias.push({ owner, choice, registered, relay: !!relay, model, o: run(() => h.via({ provider: owner, model }) ?? null) });
        }
      }
    }
  }
}
write("session-via", vias);

// session(): what the harness is given to run a selection.
const model = (provider, id, extra = {}) => ({ provider, id, name: id, ...extra });
const catalog = [
  model("codex", "gpt-6", { efforts: ["low", "high"], contextWindow: 200000, maxOutput: 32000, fastModes: { fast: "priority" } }), model("codex", "hidden", { available: false }),
  model("claude", "opus", { efforts: ["low"], vision: true }), model("claude", "sonnet", { contextWindow: 1000000 }),
  model("opencode", "oc/model", { tools: true }),
  model("copilot", "gpt-6", { contextWindow: 128000 }), model("copilot", "claude-5"), model("copilot", "old-chat"), model("copilot", COPILOT_AUTO),
  model("openrouter", "a/one", { api: "completions", efforts: ["low"] }), model("openrouter", "a/two", { api: "responses" }),
  model("foundry", "dep1", { api: "responses" }), model("openai-api", "local-1", { api: "completions" }), model("openai-api", "local-2", { api: "responses", efforts: ["high"] }),
];
write("session-catalog", catalog);
const copilotApis = new Map([["gpt-6", "responses"], ["claude-5", "messages"], ["old-chat", "completions"]]);
const sessions = [];
const base = { registered: ["codex", "claude", "opencode", "copilot", "openrouter", "foundry", "openai-api", "pi", "botkins"], names: { openrouter: "Router", "openai-api": "" } };
async function session(name, { owner, selection, route, sessionId = null, setup = {}, apis = copilotApis, supplied = true }) {
  const merged = { ...base, ...setup, catalog };
  const relay = merged.relay === undefined ? { endpoints: async () => new Map(apis), endpointList: { map: new Map(apis) } } : merged.relay;
  const providers = registry({ ...merged, relay, apiFor: { openrouter: { "a/one": "completions", "a/two": "responses" }, foundry: { dep1: "responses" }, "openai-api": { "local-2": "responses" } } });
  const h = harness("botkins", providers);
  const o = await runAsync(() => h.session({ provider: owner, ...selection }, route, { sessionId, ...(supplied && { catalog: clone(catalog) }) }));
  sessions.push({ name, i: { owner, selection, route, sessionId, keyed: [...providers.byId.values()].filter((p) => ["openrouter", "foundry", "openai-api"].includes(p.id)).map((p) => [p.id, p.name ?? ""]), copilot: !!relay && !!providers.byId.get("copilot"), apis: Object.fromEntries(apis), apiFor: Object.fromEntries(["openrouter", "foundry", "openai-api"].map((id) => [id, providers.byId.get(id)?.apiFor ? Object.fromEntries(catalog.filter((m) => m.provider === id).map((m) => [m.id, providers.byId.get(id).apiFor(m.id) ?? null])) : null])) }, o });
}
const subset = { pi: [1, 6, 11, 17, 21], botkins: [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 14, 15, 17, 18, 19, 20, 22, 23, 24, 25, 26], copilot: [1, 6, 10, 17, 19, 22] };
for (const route of ["pi", "botkins", "copilot"]) {
  for (const [index, [owner, selection]] of [
    ["codex", { model: "gpt-6" }], ["codex", { model: "gpt-6", reasoningEffort: "high", fastMode: "fast" }], ["codex", { model: "gpt-6", fastMode: "ultrafast" }], ["codex", { model: "gpt-6", fastMode: "slow" }], ["codex", { model: "not-listed", reasoningEffort: "low" }], ["codex", { model: "hidden" }],
    ["claude", { model: "opus", fastMode: "fast" }], ["claude", { model: "sonnet", reasoningEffort: "" }], ["opencode", { model: "oc/model" }], ["opencode", { model: "oc/new" }],
    ["copilot", { model: "gpt-6" }], ["copilot", { model: "claude-5", reasoningEffort: "low" }], ["copilot", { model: "old-chat" }], ["copilot", { model: "gemini-3" }], ["copilot", { model: COPILOT_AUTO }], ["copilot", { model: "unlisted" }],
    ["openrouter", { model: "a/one" }], ["openrouter", { model: "a/two" }], ["openrouter", { model: "a/new", reasoningEffort: "low" }], ["foundry", { model: "dep1" }], ["foundry", { model: "dep2" }], ["openai-api", { model: "local-1" }], ["openai-api", { model: "local-2", reasoningEffort: "high" }], ["openai-api", { model: "other" }],
    ["codex", { model: "  " }], ["codex", { model: 5 }], ["codex", {}],
  ].entries()) {
    if (subset[route] && !subset[route].includes(index)) continue;
    // The Copilot runtime never runs a model of its own plan through the relay: the JS reaches no answer there.
    if (route === "copilot" && owner === "copilot") continue;
    await session(route + " " + owner + " " + JSON.stringify(selection), { owner, selection, route });
  }
}
await session("claude session id", { owner: "claude", selection: { model: "opus" }, route: "botkins", sessionId: " chat 1/é " });
await session("claude blank session id", { owner: "claude", selection: { model: "opus" }, route: "pi", sessionId: "   " });
await session("claude session id copilot route", { owner: "claude", selection: { model: "opus" }, route: "copilot", sessionId: "c-1" });
await session("no copilot relay", { owner: "codex", selection: { model: "gpt-6" }, route: "botkins", setup: { relay: null } });
await session("no copilot", { owner: "codex", selection: { model: "gpt-6" }, route: "botkins", setup: { registered: ["codex", "openrouter"] } });
await session("copilot owner no relay", { owner: "copilot", selection: { model: "gpt-6" }, route: "botkins", setup: { relay: null } });
await session("no key providers", { owner: "codex", selection: { model: "gpt-6" }, route: "pi", setup: { registered: ["codex", "pi"] } });
await session("empty api map", { owner: "copilot", selection: { model: "claude-5" }, route: "botkins", apis: new Map() });
await session("no supplied catalog", { owner: "codex", selection: { model: "gpt-6" }, route: "botkins", supplied: false });
write("session-config", sessions);
