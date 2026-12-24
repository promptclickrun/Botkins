import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clone, load, run, runAsync, write } from "../lib.mjs";

const { KEYED_IDS, KEYED, KEY_PATHS, KEYED_EFFORTS, OPENROUTER_BASE, isLocalHost, isLocalAddress, foundryEndpoint, normaliseConfig, modelApi, needs, isRealtimeVision } = await load("providers/keyed/config.mjs");
const { declaredEfforts, KeyedProvider } = await load("providers/keyed/index.mjs");

write("keyed-constants", { KEYED_IDS, KEYED, KEY_PATHS, KEYED_EFFORTS, OPENROUTER_BASE });
const hosts = ["localhost", "LOCALHOST", "a.localhost", "printer.local", "127.0.0.1", "127.255.255.255", "10.1.2.3", "172.15.0.1", "172.16.0.1", "172.31.255.1", "172.32.0.1", "192.168.1.1", "192.169.1.1", "169.254.1.1", "169.253.1.1", "8.8.8.8", "256.1.1.1", "1.2.3", "::1", "[::1]", "fc00::1", "fd12::1", "fe80::1", "febf::1", "fec0::1", "example.com", "", null, undefined, 5, "0.0.0.0", "100.64.0.1", "999.1.1.1", "1.1.1.1.1", "10.0.0.256"];
write("keyed-hosts", hosts.map((h) => ({ i: h === undefined ? { undefined: true } : h, o: isLocalHost(h) })));
const addresses = ["http://localhost:11434/v1", "https://example.com", "http://10.0.0.5", "http://[::1]:8080", "http://[fd00::1]/x", "not a url", "", null, "http://127.0.0.1", "ftp://localhost", "http://LOCALHOST", "//localhost", "localhost:8080", "http://user:pw@192.168.0.1/", "http://1.2.3.4", "http://a.local", "http://x.localhost./"];
write("keyed-addresses", addresses.map((a) => ({ i: a, o: isLocalAddress(a) })));
const endpoints = ["https://res.services.ai.azure.com", "https://res.services.ai.azure.com/", "https://res.services.ai.azure.com/openai", "https://res.services.ai.azure.com/openai/", "https://res.services.ai.azure.com/openai/v1", "https://res.services.ai.azure.com/openai/v1/", "https://res.services.ai.azure.com/other", "http://res.services.ai.azure.com", "https://u:p@res.azure.com", "https://res.azure.com?x=1", "https://res.azure.com#f", "  https://res.azure.com  ", "", "x".repeat(301), "https://" + "a".repeat(300), 5, null, undefined, "not a url", "https://RES.Azure.COM:8443/openai", "https://res.azure.com//", "https://res.azure.com/openai//v1", "https://res.azure.com/OPENAI", "https://res.azure.com:443", "https://[::1]/", "https://user@res.azure.com", "HTTPS://res.azure.com"];
write("keyed-foundry", endpoints.map((e) => ({ i: e === undefined ? { undefined: true } : e, o: run(() => foundryEndpoint(e)) })));
const model = (extra = {}) => ({ id: "m1", ...extra });
const raws = [
  undefined, null, "", {}, [], "x", 5, true, { name: "N" }, { name: "  N  " }, { name: "" }, { name: "x".repeat(81) }, { name: "x".repeat(80) }, { name: "a\nb" }, { name: "a\u007fb" }, { name: 5 }, { name: "ünï" },
  { endpoint: "https://r.azure.com" }, { endpoint: "https://r.azure.com/openai", apiVersion: "2024-10-21", name: "F" }, { endpoint: "ftp://x" }, { apiVersion: "preview" }, { apiVersion: " v1 " }, { apiVersion: "bad version" }, { apiVersion: 5 }, { apiVersion: "x".repeat(41) }, { apiVersion: "x".repeat(40) },
  { baseUrl: "https://api.openai.com/v1" }, { baseUrl: "https://api.openai.com/v1/" }, { baseUrl: "https://api.openai.com/v1///" }, { baseUrl: "http://localhost:11434/v1" }, { baseUrl: "http://example.com/v1" }, { baseUrl: "http://192.168.1.5:8000" }, { baseUrl: "https://u@x.com" }, { baseUrl: "https://x.com/v1?a=1" }, { baseUrl: "https://x.com/v1#a" }, { baseUrl: "https://X.com:8443/v1/" }, { baseUrl: 5 }, { baseUrl: "  " }, { baseUrl: "nope" },
  { api: "responses" }, { api: "completions" }, { api: "other" }, { api: 5 }, { api: "" }, { api: null }, { baseUrl: "https://x.com", api: "completions", name: "O" },
  { models: [] }, { models: "x" }, { models: null }, { models: [model()] }, { models: [model(), model()] }, { models: [5] }, { models: [null] }, { models: [[]] }, { models: [{}] }, { models: [{ id: "" }] }, { models: [{ id: " ok " }] }, { models: [{ id: 5 }] }, { models: [{ id: "a b" }] }, { models: [{ id: "a".repeat(128) }] }, { models: [{ id: "a".repeat(129) }] }, { models: [{ id: "a/b:c@d+e-f.g_h" }] }, { models: [{ id: "é" }] },
  { models: [model({ extra: 1 })] }, { models: [model({ extra: "" })] }, { models: [model({ extra: null })] }, { models: [model({ name: "Nice" })] }, { models: [model({ name: "" })] }, { models: [model({ name: "  " })] }, { models: [model({ name: 5 })] }, { models: [model({ name: "x".repeat(81) })] }, { models: [model({ name: "a\tb" })] },
  ...["responses", "completions", "decisions", "realtime", "other", 5].map((api) => ({ models: [model({ api })] })),
  ...[1, 100000000, 100000001, 0, -1, 1.5, "5", null, "", true].flatMap((n) => [{ models: [model({ contextWindow: n })] }, { models: [model({ maxOutput: n })] }]),
  { models: [model({ efforts: ["low", " HIGH ", "low"] })] }, { models: [model({ efforts: [] })] }, { models: [model({ efforts: "high" })] }, { models: [model({ efforts: ["bogus"] })] }, { models: [model({ efforts: [5] })] }, { models: [model({ efforts: ["xhigh", "max", "medium"] })] }, { models: [model({ efforts: null })] }, { models: [model({ efforts: "" })] },
  { models: Array.from({ length: 50 }, (_, i) => ({ id: "m" + i })) }, { models: Array.from({ length: 51 }, (_, i) => ({ id: "m" + i })) },
  { name: "A", endpoint: "https://r.azure.com", apiVersion: "v1", baseUrl: "https://x.com", api: "completions", models: [model({ name: "M", api: "responses", contextWindow: 8000, maxOutput: 100, efforts: ["low"] })] },
  { zzz: 1 }, { zzz: "" }, { zzz: null }, { zzz: undefined }, { zzz: 0 }, { zzz: false }, { models: [model()], zzz: 1 },
];
const cfgCases = [];
for (const id of ["openrouter", "foundry", "openai-api", "nope"]) for (const raw of raws) {
  if (id !== "foundry" && id !== "openai-api" && raws.indexOf(raw) > 40) continue;
  cfgCases.push({ i: { id, raw: raw === undefined ? { undefined: true } : raw }, o: run(() => normaliseConfig(id, clone(raw))) });
}
write("keyed-config", cfgCases);

const ids = ["gpt-realtime", "gpt-realtime-mini", "gpt-realtime-2", "gpt-realtime-2.1", "gpt-realtime-2.1-mini", "gpt-realtime-2-mini-2026-01-02", "gpt-realtime-2026-01-02", "gpt-realtime-1", "gpt-realtime-x", "gpt-realtime-mini-mini", "GPT-REALTIME", "gpt-6", "gpt-realtime-2-2026-1-02", "xgpt-realtime"];
write("keyed-realtime", ids.map((i) => ({ i, o: isRealtimeVision(i) })));
const needsCases = [];
for (const [id, cfg] of [["openrouter", {}], ["foundry", {}], ["foundry", { endpoint: "https://r.azure.com" }], ["foundry", { endpoint: "https://r.azure.com", models: [] }], ["foundry", { endpoint: "https://r.azure.com", models: [{ id: "d" }] }], ["foundry", { models: [{ id: "d" }] }], ["openai-api", {}], ["openai-api", { baseUrl: "https://api.openai.com/v1" }], ["openai-api", { baseUrl: "http://localhost:1/v1" }], ["openai-api", { baseUrl: "http://10.0.0.1/v1" }], ["openai-api", { baseUrl: "not a url" }], ["nope", {}]]) for (const hasKey of [false, true]) needsCases.push({ i: { id, config: cfg, hasKey }, o: run(() => needs(id, cfg, hasKey)) });
write("keyed-needs", needsCases);
write("keyed-model-api", [[{}, undefined], [{ api: "responses" }, undefined], [{ api: "responses" }, {}], [{ api: "responses" }, { api: "completions" }], [{}, { api: "decisions" }], [{ api: "responses" }, null], [{}, { id: "x" }]].map(([config, m]) => ({ i: { config, model: m ?? null }, o: modelApi(config, m === null ? undefined : m) })));
const items = [
  null, undefined, 5, "x", [], {}, { supported_reasoning_efforts: ["low", "HIGH", "bogus", 5, "max"] }, { supportedReasoningEfforts: ["medium"] }, { capabilities: { supported_reasoning_efforts: ["xhigh", "low"] } }, { supported_reasoning_efforts: [] }, { supported_reasoning_efforts: "high" },
  { supported_reasoning_efforts: ["low"], supportedReasoningEfforts: ["high"] }, { supported_reasoning_efforts: null, supportedReasoningEfforts: ["high"] }, { supported_parameters: ["tools", "reasoning"] }, { supported_parameters: ["reasoning_effort"] }, { supported_parameters: ["tools"] }, { supported_parameters: "reasoning" }, { supported_parameters: [] },
  { supported_reasoning_efforts: [], supported_parameters: ["reasoning"] }, { capabilities: null, supported_parameters: ["reasoning"] }, { capabilities: { supported_reasoning_efforts: "x" }, supported_parameters: ["reasoning"] }, { capabilities: {} },
];
write("keyed-efforts", items.map((i) => ({ i: i === undefined ? { undefined: true } : i, o: run(() => declaredEfforts(i)) })));

// The provider as a whole: settings, connection and model lists, with a stand-in for the network.
const future = "2099-01-01", past = "2000-01-01";
const lists = {
  plain: { data: ["gpt-6", "gpt-6", { id: "gpt-6-mini" }, { id: "text-embedding-3-small" }, { id: "whisper-1" }, { id: "dall-e-3" }, { id: "gpt-image-1" }, { id: "omni-moderation" }, { id: "o-audio-preview" }, { id: "my-tts-model" }, { id: "gpt-4o-search-preview" }, { id: "computer-use-preview" }, { id: "x".repeat(201) }, { id: "x".repeat(200) }, { id: 5 }, { id: "" }, null, 7, { notId: 1 }, "embed", "text-embedding", "a/embed-x", "model:embed", "embedded"] },
  caps: { data: [{ id: "a", capabilities: { chat_completion: false } }, { id: "b", capabilities: { chat_completion: true, vision: true } }, { id: "c", capabilities: { vision: false } }, { id: "d", capabilities: null }, { id: "e", capabilities: "x" }, { id: "f", deprecation: { inference: past } }, { id: "g", deprecation: { inference: future } }, { id: "h", deprecation: { inference: "garbage" } }, { id: "i", deprecation: null }, { id: "j", output_modalities: ["decisions"] }, { id: "k", architecture: { output_modalities: ["decisions"] } }, { id: "l", output_modalities: ["text", "decisions"] }, { id: "m", output_modalities: [] }, { id: "n", architecture: { output_modalities: ["decisions", "decisions"] } }, { id: "decision-model-1" }, { id: "jev-1.14" }, { id: "my-systemone" }, { id: "x-jev" }, { id: "projev" }] },
  vision: { data: [{ id: "v1", input_modalities: ["text", "image"] }, { id: "v2", input_modalities: ["text"] }, { id: "v3", architecture: { input_modalities: ["image"] } }, { id: "v4", capabilities: { vision: true } }, { id: "v5", capabilities: { vision: false } }, { id: "v6", capabilities: { vision: "yes" } }, { id: "v7", input_modalities: "image" }, { id: "v8", input_modalities: [], capabilities: { vision: true } }, { id: "v9", input_modalities: null, architecture: { input_modalities: ["text"] } }] },
  efforts: { data: [{ id: "e1", supported_reasoning_efforts: ["low", "high"] }, { id: "e2", supported_parameters: ["reasoning"] }, { id: "e3", capabilities: { supported_reasoning_efforts: ["max"] } }, { id: "e4" }] },
  realtime: { data: [{ id: "gpt-realtime" }, "gpt-realtime-mini", { id: "my-rt", capabilities: { realtime: true, vision: true, tools: true } }, { id: "my-rt2", capabilities: { realtime: true, vision: true, tools: true, chat_completion: true } }, { id: "my-rt3", capabilities: { realtime: true, vision: true, function_calling: true, protocol: "other" } }, { id: "my-rt4", input_modalities: ["image"], capabilities: { realtime: true, function_calling: true } }, { id: "gpt-realtime-2", capabilities: { chat_completion: true } }, { id: "gpt-realtime-2.1", deprecation: { inference: past } }, { id: "bad id!", capabilities: { realtime: true } }, { id: "gpt-realtime-mini", capabilities: { tools: false } }, { id: "gpt-realtime-mini", input_modalities: ["text"] }, { id: "plain-chat" }] },
  bare: ["gpt-a", "gpt-b", { id: "gpt-c" }],
  notList: { error: "x" }, empty: { data: [] }, nullBody: null, text: "str",
};
const openRouterList = { data: [
  { id: "a/one", name: "  One  ", supported_parameters: ["tools", "reasoning"], architecture: { input_modalities: ["text", "image"] }, context_length: 200000, top_provider: { max_completion_tokens: 8000 }, description: "x" },
  { id: "b/two", supported_parameters: ["tools"], architecture: { input_modalities: ["text"] }, context_length: 0, top_provider: { max_completion_tokens: 1.5 } },
  { id: "c/three", name: "", supported_parameters: ["reasoning"] }, { id: "d/four", supported_parameters: ["tools", "reasoning_effort"], architecture: { output_modalities: ["decisions"] } }, { id: "plain", supported_parameters: ["tools"] },
  { id: "", supported_parameters: ["tools"] }, { id: 5, supported_parameters: ["tools"] }, null, { id: "e/five", name: 5, supported_parameters: ["tools"], context_length: "1000", architecture: { input_modalities: "image" } }, { id: "f/six", supported_parameters: "tools" }, { id: "g/seven", supported_parameters: ["tools"], architecture: { output_modalities: ["text", "decisions"] } },
] };
const scenarios = [];
const fresh = () => mkdtempSync(join(tmpdir(), "keyed-golden-"));
async function scenario(name, id, raw, key, listing, extra = {}) {
  const dir = fresh();
  const log = [];
  let calls = 0;
  const fetcher = async (url, init = {}) => {
    calls++;
    const answer = typeof listing === "function" ? listing(calls, url) : listing;
    log.push({ url: String(url), headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])), redirect: init.redirect ?? null, answer: clone(answer ?? {}) });
    if (answer?.reject) throw Object.assign(new Error(answer.reject), answer.cause ? { cause: { code: answer.cause } } : {});
    return { ok: (answer?.status ?? 200) >= 200 && (answer?.status ?? 200) < 300, status: answer?.status ?? 200, json: async () => { if (answer?.badJson) throw new Error("Unexpected token"); return clone(answer?.body); } };
  };
  const provider = new KeyedProvider({ id, dataDir: dir, vault: () => ({ get: () => key, has: () => !!key }), fetch: fetcher });
  const steps = [];
  const configured = run(() => provider.configure(clone(raw)));
  steps.push({ step: "configure", o: configured });
  steps.push({ step: "config", o: provider.config() });
  steps.push({ step: "connection", o: run(() => provider.connection()) });
  const rounds = extra.rounds ?? 1;
  for (let round = 0; round < rounds; round++) {
    const o = await runAsync(async () => (await provider.models()).map(({ id: mid, name: mname, provider: p, api, efforts, contextWindow, maxOutput, vision, tools, available }) => ({ id: mid, name: mname, provider: p, api, efforts, contextWindow, maxOutput, vision, tools, available })));
    steps.push({ step: "models", o });
  }
  const files = readdirSync(dir).map((f) => ({ f, mode: (statSync(join(dir, f)).mode & 0o777).toString(8), text: readFileSync(join(dir, f), "utf8") }));
  scenarios.push({ name, id, raw, key: key ?? null, steps, log, files });
}
const oa = { baseUrl: "https://api.example.com/v1", api: "completions" };
for (const [name, body] of Object.entries(lists)) await scenario("openai-api list " + name, "openai-api", oa, "sk-test-key", { body });
await scenario("openai-api no key local", "openai-api", { baseUrl: "http://localhost:11434/v1" }, null, { body: lists.bare });
await scenario("openai-api no key remote", "openai-api", oa, null, { body: lists.bare });
await scenario("openai-api configured and listed", "openai-api", { ...oa, models: [{ id: "gpt-6", name: "Six", efforts: ["low"], contextWindow: 100, maxOutput: 10, api: "responses" }, { id: "gpt-6-mini" }, { id: "dec", api: "decisions" }, { id: "decision-x" }, { id: "rt", api: "realtime" }, { id: "gpt-realtime-mini" }, { id: "e1" }, { id: "own" , efforts: ["max"]}] }, "sk-test-key", { body: { data: [{ id: "gpt-6", supported_reasoning_efforts: ["high"] }, { id: "gpt-6-mini", supported_reasoning_efforts: ["medium", "high"] }, { id: "e1", supported_reasoning_efforts: ["low"] }, { id: "own", supported_reasoning_efforts: ["low"] }, { id: "new-one", supported_reasoning_efforts: ["high"], input_modalities: ["image"] }, { id: "decision-y" }, { id: "gpt-realtime" }] } });
await scenario("openai-api list fails, configured", "openai-api", { ...oa, models: [{ id: "only" }] }, "k", { status: 500 });
await scenario("openai-api list fails, none", "openai-api", oa, "k", { status: 500 });
await scenario("openai-api list 404", "openai-api", { baseUrl: "https://api.example.com:8443/v1" }, "k", { status: 404 });
await scenario("openai-api reject", "openai-api", { baseUrl: "https://api.example.com:8443/v1" }, "k", { reject: "boom" });
await scenario("openai-api reject code", "openai-api", oa, "k", { reject: "fetch failed", cause: "ECONNREFUSED" });
await scenario("openai-api bad json", "openai-api", oa, "k", { badJson: true });
await scenario("openai-api named", "openai-api", { ...oa, name: "My Server" }, "k", { status: 503 });
await scenario("openai-api no base", "openai-api", {}, "k", { body: lists.plain });
await scenario("foundry configured", "foundry", { endpoint: "https://r.services.ai.azure.com", apiVersion: "preview", name: "Mine", models: [{ id: "dep1", name: "One", efforts: ["low"] }, { id: "dep2", api: "decisions" }, { id: "jev-1" }, { id: "dep3", api: "responses", contextWindow: 5000 }, { id: "gpt-realtime" }] }, "azure-key", { body: lists.plain });
await scenario("foundry none", "foundry", {}, null, {});
await scenario("openrouter", "openrouter", {}, "sk-or-test", { body: openRouterList }, { rounds: 2 });
await scenario("openrouter fails", "openrouter", {}, "sk-or-test", { status: 500 });
await scenario("openrouter no key", "openrouter", {}, null, { body: openRouterList });
await scenario("openrouter then fails", "openrouter", {}, "sk-or-test", (n) => (n === 1 ? { body: openRouterList } : { status: 500 }), { rounds: 2 });
await scenario("openrouter not a list", "openrouter", {}, "k", { body: { data: "x" } });
write("keyed-provider", scenarios);
