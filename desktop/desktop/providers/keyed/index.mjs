// Model providers that answer on a key: OpenRouter, Azure Foundry and an OpenAI endpoint
// (Settings › Model providers, `botkins providers login|set`).
//
// None of them has a program of its own. A chat on one of their models runs in a harness (Botkins,
// Pi, or the Copilot runtime, see desktop/harness/index.mjs), and the harness sends its model
// requests to the local gateway (desktop/harness/gateway.mjs, POST /key/<id>/…), which adds the
// real key from the credential vault and forwards them. So the key never reaches a harness, a
// log or the app's page: this class reads it from the vault only to say whether there is one
// (status) and to give the gateway its connection (connection).
//
// The settings that are not secret (an endpoint, the models a person deployed) are kept in
// <data>/keyed/<id>.json, checked by config.mjs.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ModelProvider } from "../provider.mjs";
import { modelDetails } from "../../modeldetails.mjs";
import { KEYED, KEYED_EFFORTS, KEYED_IDS, OPENROUTER_BASE, isLocalAddress, isRealtimeVision, modelApi, needs, normaliseConfig } from "./config.mjs";
import { setProviderBilling } from "../../pricing/index.mjs";

/**
 * A server's model list is often every model it has, most of which can't hold a chat: an Azure
 * resource listed 501, from DALL·E and Whisper up (Nov 2026). These are left out of the picker. A
 * person can still name one by hand (the configured models).
 */
const NOT_CHAT = /(^|[/:_-])(text-embedding|embedding|embed|tts|whisper|dall-e|gpt-image|image|moderation|transcribe|realtime|audio|davinci|babbage|sora|computer-use|search-preview)(?=$|[/:_.-])/i;
/** An entry whose server says it can't chat (Azure's `capabilities`), or whose retirement date has passed. */
function chats(item) {
  if (!item || typeof item !== "object") return false;
  const can = item.capabilities;
  if (can && typeof can === "object" && can.chat_completion === false) return false;
  const retired = Date.parse(item.deprecation?.inference ?? "");
  return !(Number.isFinite(retired) && retired < Date.now());
}

/** An entry whose only output is decisions (OpenRouter's `architecture.output_modalities`, or a gateway's `output_modalities`). */
function decisionOnly(item) {
  const out = item?.architecture?.output_modalities ?? item?.output_modalities;
  return Array.isArray(out) && out.length > 0 && out.every((m) => m === "decisions");
}

/**
 * The thinking levels a server's model list declares for a model, or [] when it says nothing.
 * Only an explicit declaration counts: a list of levels (`supported_reasoning_efforts`, as some
 * gateways send, or `supportedReasoningEfforts`), or OpenRouter's `supported_parameters` naming
 * `reasoning` or `reasoning_effort` (copied by gateways that mirror its list). A plain OpenAI
 * `/models` entry has no such field, and a model with no declaration offers no levels rather than
 * guessed ones; the person can still set them by hand (Settings › Model providers).
 */
export function declaredEfforts(item) {
  if (!item || typeof item !== "object") return [];
  const listed = item.supported_reasoning_efforts ?? item.supportedReasoningEfforts ?? item.capabilities?.supported_reasoning_efforts;
  if (Array.isArray(listed)) return KEYED_EFFORTS.filter((level) => listed.some((given) => typeof given === "string" && given.toLowerCase() === level));
  const params = item.supported_parameters;
  if (Array.isArray(params) && (params.includes("reasoning") || params.includes("reasoning_effort"))) return EFFORTS;
  return [];
}

export { KEYED, KEYED_EFFORTS, KEYED_IDS, KEY_PATHS } from "./config.mjs";

/** Where a provider's key is kept in the vault: the same place as a token pasted for any provider (desktop/terminal/signin.mjs). */
export const keyVaultId = (id) => "terminal-provider-" + id;

const LIST_MS = 7000;
/** A configured model that is a decision classifier, by its name (Microsoft-Decision-1.1, jev-1.14, systemone). */
const DECISION_ID = /decision|systemone|system-one|(^|[/_-])jev([._-]|$)/i;
/** OpenRouter's list is large and changes slowly. */
const OPENROUTER_FRESH = 10 * 60_000;
const MAX_LISTED = 500;
/** What OpenRouter takes as `reasoning.effort`. */
const EFFORTS = ["low", "medium", "high"];

export class KeyedProvider extends ModelProvider {
  /**
   * @param options.id       "openrouter", "foundry" or "openai-api".
   * @param options.dataDir  Where the settings file is kept.
   * @param options.vault    () => the credential vault.
   * @param options.fetch    For tests.
   */
  constructor({ id, dataDir, vault, fetch: fetcher = globalThis.fetch }) {
    super();
    if (!KEYED[id]) throw new Error("Unknown keyed provider " + id);
    const spec = KEYED[id];
    this.id = id;
    this.spec = spec;
    this.description = spec.description;
    // Off until the person adds a key (or settings) for it.
    this.defaultEnabled = false;
    this.file = join(dataDir, id + ".json");
    this.vault = vault;
    this.fetch = fetcher;
    this.saved = undefined;
    this.listed = null;
    this.name = this.config().name || spec.name;
  }

  // ── Key and settings ────────────────────────────────────────────────────────────────────────

  /** The key, or null. Only the gateway and the model list read it. */
  key() {
    try {
      return this.vault()?.get(keyVaultId(this.id)) || null;
    } catch {
      return null;
    }
  }
  hasKey() {
    try {
      return !!this.vault()?.has(keyVaultId(this.id));
    } catch {
      return false;
    }
  }
  /** The settings kept, as normaliseConfig makes them; a missing or damaged file is no settings. */
  config() {
    if (this.saved === undefined) {
      try {
        this.saved = normaliseConfig(this.id, JSON.parse(readFileSync(this.file, "utf8")));
      } catch {
        this.saved = normaliseConfig(this.id, {});
      }
    }
    return structuredClone(this.saved);
  }
  /** Replaces the settings (the whole of them). Throws a sentence when a value isn't acceptable. */
  configure(raw) {
    const config = normaliseConfig(this.id, raw);
    if (this.spec.fields.length) {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file + ".tmp", JSON.stringify(config), { mode: 0o600 });
      renameSync(this.file + ".tmp", this.file);
    }
    this.saved = config;
    this.realtimeIds = [];
    this.name = config.name || this.spec.name;
    this.listed = null;
    return this.config();
  }
  /** The API a model is spoken to in. */
  apiFor(modelId) {
    const config = this.config();
    return modelApi(config, config.models?.find((model) => model.id === modelId));
  }

  // ── What the gateway needs ──────────────────────────────────────────────────────────────────

  /**
   * Where the gateway sends this provider's requests: { baseUrl, query?, headers, secrets }, or null
   * when something is missing. `secrets` are the values to keep out of any error text.
   */
  connection() {
    const key = this.key();
    const config = this.config();
    if (needs(this.id, config, !!key)) return null;
    if (this.id === "openrouter") return { baseUrl: OPENROUTER_BASE, headers: { authorization: "Bearer " + key, "http-referer": "https://botkins.app", "x-title": "Botkins" }, secrets: [key] };
    if (this.id === "foundry") return { baseUrl: config.endpoint, ...(config.apiVersion && { query: { "api-version": config.apiVersion } }), headers: { "api-key": key }, secrets: [key] };
    // A server on this computer or the private network (Ollama, llama.cpp) is a local model: its turns cost $0 (pricing/index.mjs).
    setProviderBilling(this.id, { local: isLocalAddress(config.baseUrl) });
    return { baseUrl: config.baseUrl, headers: key ? { authorization: "Bearer " + key } : {}, secrets: key ? [key] : [] };
  }

  // ── The contract ────────────────────────────────────────────────────────────────────────────

  /** The status, by what is kept: asks nothing. */
  snapshot() {
    const config = this.config();
    const hasKey = this.hasKey();
    const missing = needs(this.id, config, hasKey);
    return {
      installed: true,
      connected: !missing,
      signIn: "key",
      signOut: hasKey,
      ...(hasKey && { plan: "API key" }),
      ...(missing && { message: missing }),
      keyed: {
        fields: [...this.spec.fields],
        ...(this.id !== "openrouter" && { realtime: true }),
        hasKey,
        keyOptional: this.spec.keyOptional,
        config,
        needs: missing,
        ...(this.spec.keyUrl && { keyUrl: this.spec.keyUrl }),
      },
    };
  }
  async status() {
    return this.snapshot();
  }
  /** While switched off the provider still shows its settings, so they can be filled in before it is turned on. */
  dormant() {
    const { connected: _connected, ...rest } = this.snapshot();
    return rest;
  }
  async auth() {
    const status = await this.status();
    return { connected: status.connected, type: status.plan };
  }
  /** The key is removed by the sign-in code (desktop/terminal/signin.mjs); the settings stay. */
  async signOut() {
    this.listed = null;
    this.realtimeIds = [];
  }
  refreshModels() {
    this.listed = null;
    this.decisions = null;
    this.realtimeIds = [];
  }
  // Discover these on the same /models read. Never offer a WebSocket-only
  // model to chats, routing, automatic failover or the global default picker.
  computerModels() {
    if (this.id !== "openai-api" && this.id !== "foundry") return [];
    const configured = (this.config().models ?? []).filter(m => m.api === "realtime" || (m.api !== "decisions" && isRealtimeVision(m.id)));
    return [...new Set([...configured.map(m => m.id), ...(this.realtimeIds ?? [])])].map(id => ({
      id, name: configured.find(m => m.id === id)?.name || id, efforts: [], vision: true, tools: true, available: true,
      provider: this.id, providerName: this.name, computerDuplex: true, description: "Two-way live screen and commands",
    }));
  }
  async models() {
    if (this.id === "openrouter") return this.openRouterModels();
    const config = this.config();
    // Decision models (`api: "decisions"` or known decision-only names) never hold a chat: they belong in the Decision model picker only.
    const configured = (config.models ?? [])
      .filter((model) => model.api !== "decisions" && model.api !== "realtime" && !DECISION_ID.test(model.id) && !isRealtimeVision(model.id))
      .map((model) => this.entry(model.id, model, config));
    if (this.id === "foundry") return configured;
    // The server's own list (ids only), with the configured models over it.
    let found = [];
    try {
      found = await this.serverModels(config);
    } catch (error) {
      if (!configured.length && !this.computerModels().length) throw error;
    }
    // A configured model's own levels win; one configured without levels takes what the server declares.
    const declared = new Map(found.map((item) => [item.id, item.efforts]));
    for (const model of configured) if (!model.efforts.length && declared.get(model.id)?.length) model.efforts = [...declared.get(model.id)];
    const known = new Set((config.models ?? []).map((model) => model.id));
    return [...configured, ...found.filter((item) => !known.has(item.id) && !DECISION_ID.test(item.id)).map((item) => this.entry(item.id, item, config))];
  }
  entry(id, model, config) {
    return {
      id,
      name: model.name ?? id,
      provider: this.id,
      api: modelApi(config, model),
      efforts: Array.isArray(model.efforts) ? [...model.efforts] : [],
      // The endpoint's models are used for what a bot does: calling tools.
      ...modelDetails({ tools: true, vision: model.vision, contextWindow: model.contextWindow, maxOutput: model.maxOutput }),
      available: true,
    };
  }
  async json(url, headers) {
    const answer = await this.fetch(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(LIST_MS), redirect: "error" });
    if (!answer.ok) throw new Error(this.name + " answered " + answer.status + " to the model list.");
    return answer.json();
  }
  /** `GET <baseUrl>/models`: the models a server lists that a bot can chat with, as { id, efforts }. */
  async serverModels(config) {
    if (!config.baseUrl) return [];
    const key = this.key();
    let body;
    try {
      body = await this.json(config.baseUrl + "/models", key ? { authorization: "Bearer " + key } : {});
    } catch (error) {
      throw new Error("Couldn't read the model list from " + new URL(config.baseUrl).host + ": " + (error?.cause?.code ?? error?.message ?? error));
    }
    // A decision model (`output_modalities` naming decisions, "decision-routing-v1") never holds a chat: it is offered in the Decision model picker only.
    const raw = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
    if (this.id === "openai-api" && config.baseUrl === this.config().baseUrl) {
      this.realtimeIds = raw.filter(m => {
        if (typeof m === "string") return isRealtimeVision(m);
        if (!m || typeof m.id !== "string" || !/^[\w.:/@+~-]{1,128}$/.test(m.id) || decisionOnly(m) || Date.parse(m.deprecation?.inference ?? "") < Date.now()) return false;
        const inputs = m.input_modalities ?? m.architecture?.input_modalities;
        const caps = m.capabilities ?? {};
        if (caps.vision === false || caps.tools === false || caps.function_calling === false || caps.realtime === false || (Array.isArray(inputs) && !inputs.includes("image")) || (caps.protocol && caps.protocol !== "openai-realtime")) return false;
        // Compatible endpoints can advertise their own deployment IDs. A name
        // or a streaming text flag alone cannot confer image or tool support.
        return isRealtimeVision(m.id) || (caps.realtime === true && (caps.vision === true || (Array.isArray(inputs) && inputs.includes("image"))) &&
          (caps.function_calling === true || caps.tools === true));
      }).map(m => typeof m === "string" ? m : m.id).slice(0, 32);
    }
    const items = raw.filter((item) => typeof item === "string" || (chats(item) && !decisionOnly(item) && (!this.realtimeIds?.includes(item.id) || item.capabilities?.chat_completion === true)));
    const seen = new Map();
    for (const item of items) {
      const id = typeof item === "string" ? item : item?.id;
      if (typeof id !== "string" || !id || id.length > 200 || NOT_CHAT.test(id) || seen.has(id)) continue;
      const inputs = item?.input_modalities ?? item?.architecture?.input_modalities;
      const vision = Array.isArray(inputs) ? inputs.includes("image") : item?.capabilities?.vision;
      seen.set(id, { id, efforts: declaredEfforts(item), ...(typeof vision === "boolean" && { vision }) });
    }
    return [...seen.values()].slice(0, MAX_LISTED);
  }
  /** OpenRouter's public list, keeping the models that can call tools (a bot's work is tool calls). */
  async openRouterModels() {
    if (this.listed && Date.now() - this.listed.time < OPENROUTER_FRESH) return this.listed.models;
    let body;
    try {
      body = await this.json(OPENROUTER_BASE + "/models", {});
    } catch (error) {
      // An earlier list is better than none.
      if (this.listed) return this.listed.models;
      throw error;
    }
    const models = (Array.isArray(body?.data) ? body.data : [])
      .filter((model) => typeof model?.id === "string" && model.id && Array.isArray(model.supported_parameters) && model.supported_parameters.includes("tools") && !decisionOnly(model))
      .map((model) => {
        const reasoning = model.supported_parameters.includes("reasoning");
        const input = model.architecture?.input_modalities;
        return {
          id: model.id,
          name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : model.id,
          provider: this.id,
          api: "completions",
          efforts: reasoning ? EFFORTS : [],
          ...modelDetails({
            description: model.description,
            vision: Array.isArray(input) ? input.includes("image") : undefined,
            tools: true,
            contextWindow: model.context_length,
            maxOutput: model.top_provider?.max_completion_tokens,
            vendor: model.id.includes("/") ? model.id.split("/")[0] : undefined,
          }),
          available: true,
        };
      });
    this.listed = { time: Date.now(), models };
    return models;
  }
  /**
   * The decision models ("decision-routing-v1", desktop/decisions.mjs) this provider offers: [{ id, name, price? }].
   * OpenRouter lists them by `output_modalities=decisions`; they can't call tools, so its chat list (above) never has
   * them. Foundry and an OpenAI endpoint have no such filter: their configured models whose id names a decision or
   * System One model are offered, and the person can name any other in the picker.
   */
  async decisionModels() {
    if (this.id === "openrouter") {
      if (this.decisions && Date.now() - this.decisions.time < OPENROUTER_FRESH) return this.decisions.models;
      let body;
      try {
        body = await this.json(OPENROUTER_BASE + "/models?output_modalities=decisions", {});
      } catch (error) {
        if (this.decisions) return this.decisions.models;
        throw error;
      }
      const models = (Array.isArray(body?.data) ? body.data : [])
        .filter((m) => typeof m?.id === "string" && m.id && Array.isArray(m.architecture?.output_modalities) && m.architecture.output_modalities.includes("decisions"))
        .slice(0, MAX_LISTED)
        .map((m) => {
          const price = Number(m.pricing?.prompt);
          return { id: m.id, name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id, ...(Number.isFinite(price) && { price: price * 1e6 }) };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      this.decisions = { time: Date.now(), models };
      return models;
    }
    return (this.config().models ?? [])
      .filter((m) => m.api === "decisions" || DECISION_ID.test(m.id) || DECISION_ID.test(m.name ?? ""))
      .map((m) => ({ id: m.id, name: m.name ?? m.id }));
  }
  async openSession() {
    throw new Error(
      this.name + " has no program of its own: a chat on its models runs in Botkins, Pi or the Copilot runtime. Choose one in Settings › General › Harness (and install Pi if it isn't on this computer).",
    );
  }
  async version() {
    return this.name;
  }
}

/** The three providers, for desktop/runtime.mjs. */
export const keyedProviders = (options) => KEYED_IDS.map((id) => new KeyedProvider({ ...options, id }));
