import { clone, load, run, write } from "../lib.mjs";

const { friendlyModel } = await load("modelnames.mjs");
const { GATEWAY_PLANS, COPILOT_CONNECTIONS, keyConnection, transportLabel } = await load("harness/connections.mjs");
const { gatewayModel, planModel, PLANS } = await load("harness/index.mjs");
const { copilotApi } = await load("providers/copilot/relay.mjs");
const { normalizeHarnessEngine, migrateHarnessRow } = await load("harness/engines.mjs");
const { isAstra63, tierRejected } = await load("model-speed.mjs");

const ids = ["gpt-6.2-sol", "claude-opus-5-5", "chatgpt/gpt-6-astra", "opus", "sonnet", "auto", "claude-3-5-sonnet", "claude-5-5-sonnet-20260101", "gpt-6.3-astra-2026-01-02", "gemini-2.5-pro", "GPT-4o", "llama-3.1-70b-instruct", "openai/gpt-6.3-astra", "x", "", " spaced name ", "deepseek-r1_distill", "model[1m]", "claude-haiku-4-latest", "anthropic/claude-opus-5-5@20260101", "grok_4_fast", "kimi-k2", "mistral-large-latest", "qwen3-coder", "gpt-oss-120b", "o3-mini", "ai-api", "glm-4.6", "Gemma-3n", "9lives", "-lead", "trail-"];
write("plans-friendly", ids.map((id) => ({ i: id, o: friendlyModel(id) })));

const models = [
  { id: "m1" },
  { id: "m2", name: "Two", efforts: ["low", "high"], vision: false, tools: true, contextWindow: 200000, maxOutput: 32000 },
  { id: "m3", efforts: ["none", "xhigh", "max", "low"], contextWindow: 100000, maxOutput: 100000 },
  { id: "m4", maxPrompt: 12345, contextWindow: 50000, maxOutput: 8000, vision: true, tools: false },
  { id: "m5", adaptiveThinking: true, efforts: ["medium"] },
  { id: "m6", name: null, contextWindow: 0, maxOutput: 5 },
  { id: "claude-opus-5-5", contextWindow: 1000000, maxOutput: 64000, efforts: [] },
  { id: "m7", efforts: "high", vision: "yes" },
];
const compats = [undefined, { supportsDeveloperRole: false }, { a: 1, b: { c: 2 } }];
write("plans-gateway-model", models.flatMap((m) => compats.map((c) => ({ i: { model: m, compat: c ?? null }, o: gatewayModel(clone(m), clone(c)) }))));
write("plans-plan-model", models.map((m) => ({ i: m, o: planModel("prov", clone(m)) })));

write("plans-constants", {
  gatewayPlans: GATEWAY_PLANS,
  copilotConnections: COPILOT_CONNECTIONS,
  plans: PLANS,
  keyConnections: ["openrouter", "foundry", "openai-api"].flatMap((id) => ["completions", "responses", "other", undefined].map((api) => ({ i: [id, api ?? null], o: keyConnection(id, api) }))),
  transport: ["botkins-claude", "botkins-chatgpt", "botkins-opencode", "botkins-copilot", "botkins-copilot-claude", "botkins-copilot-chat", "botkins-openrouter", "botkins-openrouter-responses", "botkins-foundry", "botkins-foundry-responses", "botkins-openai-api", "botkins-openai-api-responses", "botkins-custom", "x", ""].map((s) => ({ i: s, o: transportLabel(s) ?? null })),
});

const apiCases = [
  ["claude-opus-5-5", []], ["claude-opus-5-5", ["/chat/completions"]], ["gpt-6", ["/responses", "/chat/completions"]], ["gpt-6", ["/chat/completions"]], ["gemini-2.5-pro", []], ["gemma-3", []], ["mai-code-2", []],
  ["x", ["/v1/messages", "/responses"]], ["x", ["/other"]], ["Claude-X", []], [undefined, undefined], [null, null], ["x", ["/responses", "/v1/messages"]],
];
write("plans-copilot-api", apiCases.map(([id, endpoints]) => ({ i: [id ?? null, endpoints ?? null], o: copilotApi(id, endpoints) })));

write("plans-engines", [undefined, null, "next", "botkins", "standard", "legacy", "other", 5, ""].map((v) => ({ i: v ?? null, o: normalizeHarnessEngine(v) ?? null })));
const rows = [null, 5, {}, { harness: "next" }, { harnessEngine: "standard", model: { harness: "next" } }, { harnessEngine: "legacy", model: 4 }, { model: { harnessEngine: "botkins", harness: "weird" } }];
write("plans-migrate", rows.map((r) => { const row = clone(r); migrateHarnessRow(row); return { i: r, o: row ?? null }; }));

write("plans-speed", {
  astra: ["gpt-6.3-astra", "openai/gpt-6.3-astra", "gpt-6.3-astra-2026-01-02", "gpt-6.3-astra-2026-1-02", "gpt-6.3-astra\n", "GPT-6.3-ASTRA", "gpt-6.3", "x", 5, null, undefined].map((m) => ({ i: m ?? null, o: isAstra63(m) })),
  tier: ["invalid service tier", "Unsupported service_tier: priority", "priority tier is not available", "ultra fast mode isn't allowed", "ultrafast mode unavailable", "Service-tier not supported", "service tier ok", "rate limited", "", "SERVICE TIER UNKNOWN", "not eligible for the ultra-fast mode", "invalid request"].map((m) => ({ i: m, o: tierRejected(m) })),
});
