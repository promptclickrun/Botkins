// The providers set up with a key ("keyed-providers-v1"): OpenRouter, Azure Foundry and an OpenAI
// endpoint. The plain logic behind their settings: which fields show, the words for them, the form
// built from the computer's config and the config built back from the form, and the checks run
// before Save. No React Native imports: tests/keyed-providers.test.ts runs it. The desktop app has
// the same file (desktop/src/keyedProviders.ts), and its test checks that the two match.
import type { KeyApi, KeyModelApi, KeyedConfig, KeyedModel, KeyedProvider } from "@/link/types";
// ---- Everything below this line is the same in both apps.

/** The computer's capability for the configure fields. */
export const KEYED_CAPABILITY = "keyed-providers-v1";

/** The two ways to call a chat model at provider level. */
export const API_CHOICES: { value: KeyApi; label: string }[] = [
  { value: "completions", label: "Chat Completions" },
  { value: "responses", label: "Responses" },
];
/** Per-model API choices (Foundry deployments), including Decisions (System One). */
export const MODEL_API_CHOICES: { value: KeyModelApi; label: string }[] = [
  { value: "completions", label: "Chat Completions" },
  { value: "responses", label: "Responses" },
  { value: "decisions", label: "Decisions" },
];
/** The endpoint's API when none was saved. */
export const DEFAULT_API: KeyApi = "responses";
/** A new Foundry model row's API. */
export const DEFAULT_MODEL_API: KeyModelApi = "completions";

/** The thinking levels a manually configured keyed model can offer. */
export const EFFORT_CHOICES = ["low", "medium", "high", "xhigh", "max"] as const;
export const DEFAULT_EFFORTS = ["low", "medium", "high"] as const;

/** One model row in the editor. `row` keeps the row's place while rows come and go. */
export type ModelRow = { row: string; id: string; name: string; api: KeyModelApi; efforts: string[]; extra?: Pick<KeyedModel, "contextWindow" | "maxOutput"> };
export type KeyedForm = { name: string; endpoint: string; baseUrl: string; api: KeyApi; apiVersion: string; models: ModelRow[] };
/** What is wrong with the form, by field; a model's problem is under its row. */
export type FormProblems = { name?: string; endpoint?: string; baseUrl?: string; apiVersion?: string; models?: Record<string, string> };

/** The words and placeholders of one provider's settings. */
export type KeyedWords = {
  keyLabel: string;
  /** The key's name inside a sentence. */
  keyName: string;
  keyHint?: string;
  name: { label: string; placeholder: string };
  endpoint: { label: string; placeholder: string };
  baseUrl: { label: string; placeholder: string };
  apiVersion: { label: string; placeholder: string };
  api: { label: string };
  models: { label: string; hint: string; id: string; idPlaceholder: string; name: string; namePlaceholder: string; reasoning: string; add: string };
};

export function keyedWords(providerId: string, keyed: Pick<KeyedProvider, "keyOptional">): KeyedWords {
  const foundry = providerId === "foundry";
  return {
    keyLabel: foundry ? "Resource key" : "API key",
    keyName: foundry ? "resource key" : "API key",
    keyHint: keyed.keyOptional ? "Leave empty for a server that needs none." : undefined,
    name: { label: "Display name", placeholder: foundry ? "Azure Foundry" : "OpenAI endpoint" },
    endpoint: { label: "Endpoint", placeholder: "https://your-resource.services.ai.azure.com" },
    baseUrl: { label: "Base URL", placeholder: "https://api.openai.com/v1" },
    apiVersion: { label: "API version", placeholder: "Leave empty for the v1 API" },
    api: { label: "API" },
    models: foundry
      ? {
          label: "Models",
          hint: "Each deployment in your resource that bots may use.",
          id: "Deployment name",
          idPlaceholder: "gpt-5-mini",
          name: "Display name",
          namePlaceholder: "Optional",
          reasoning: "Thinking levels",
          add: "Add a model",
        }
      : {
          label: "Extra models",
          hint: "Models the server doesn't list by itself, or models with custom names or thinking levels. Thinking levels come from the server's model list only when it declares them; most servers don't, so set them here. Levels set here win. Optional.",
          id: "Model id",
          idPlaceholder: "llama-4-scout",
          name: "Display name",
          namePlaceholder: "Optional",
          reasoning: "Thinking levels",
          add: "Add a model",
        },
  };
}

/** Which parts of the settings show for a provider. */
export function keyedParts(keyed: Pick<KeyedProvider, "fields">) {
  const has = (field: KeyedProvider["fields"][number]) => keyed.fields.includes(field);
  return {
    name: has("name"),
    endpoint: has("endpoint"),
    baseUrl: has("baseUrl"),
    api: has("api"),
    apiVersion: has("apiVersion"),
    models: has("models"),
    /** Each model chooses its API when the provider has no API of its own (Foundry). */
    modelApi: has("models") && !has("api"),
    /** Anything besides the key. */
    any: keyed.fields.length > 0,
  };
}

let rows = 0;
/** A new, empty model row. */
export const newRow = (api: KeyModelApi = DEFAULT_MODEL_API): ModelRow => ({ row: "r" + ++rows, id: "", name: "", api, efforts: [] });

/** The form as the computer's config has it. */
export function formFromConfig(config: KeyedConfig | undefined): KeyedForm {
  const c = config ?? {};
  return {
    name: c.name ?? "",
    endpoint: c.endpoint ?? "",
    baseUrl: c.baseUrl ?? "",
    api: c.api ?? DEFAULT_API,
    apiVersion: c.apiVersion ?? "",
    models: (c.models ?? []).map((m) => {
      const extra = { ...(m.contextWindow !== undefined && { contextWindow: m.contextWindow }), ...(m.maxOutput !== undefined && { maxOutput: m.maxOutput }) };
      const efforts = Array.isArray(m.efforts) ? [...m.efforts] : [];
      return { ...newRow(m.api ?? DEFAULT_MODEL_API), id: m.id, name: m.name ?? "", efforts, ...(Object.keys(extra).length > 0 && { extra }) };
    }),
  };
}

/** A row the person left blank is dropped, not an error. */
const blankRow = (r: ModelRow) => !r.id.trim() && !r.name.trim() && r.efforts.length === 0;

/** The whole config to send (providerConfigure replaces it): only this provider's fields, trimmed, empty ones left out. */
export function configFromForm(keyed: Pick<KeyedProvider, "fields">, form: KeyedForm): KeyedConfig {
  const parts = keyedParts(keyed);
  const config: KeyedConfig = {};
  if (parts.name && form.name.trim()) config.name = form.name.trim();
  if (parts.endpoint && form.endpoint.trim()) config.endpoint = trimUrl(form.endpoint);
  if (parts.baseUrl && form.baseUrl.trim()) config.baseUrl = trimUrl(form.baseUrl);
  if (parts.api) config.api = form.api;
  if (parts.apiVersion && form.apiVersion.trim()) config.apiVersion = form.apiVersion.trim();
  if (parts.models)
    config.models = form.models
      .filter((r) => !blankRow(r))
      .map((r) => ({
        id: r.id.trim(),
        ...(r.name.trim() && { name: r.name.trim() }),
        ...((parts.modelApi || r.api === "realtime") && { api: r.api }),
        ...(r.api !== "decisions" && r.api !== "realtime" && r.efforts.length > 0 && { efforts: [...r.efforts] }),
        ...r.extra,
      }));
  return config;
}

/** An address without spaces around it or a slash at its end. */
const trimUrl = (url: string) => url.trim().replace(/\/+$/, "");

/** Why an address can't be used, or null when it can. `secure` asks for https only. */
export function urlProblem(url: string, secure: boolean): string | null {
  const text = url.trim();
  if (!text) return null;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return "Type the whole address, starting with " + (secure ? "https://" : "https:// or http://") + ".";
  }
  if (parsed.protocol === "https:") return null;
  if (parsed.protocol === "http:" && !secure) return null;
  return secure ? "Use an address that starts with https://." : "Use an address that starts with https:// or http://.";
}

/** What must change before the form can be saved; empty when it can be. */
export function formProblems(providerId: string, keyed: Pick<KeyedProvider, "fields">, form: KeyedForm): FormProblems {
  const parts = keyedParts(keyed);
  const words = keyedWords(providerId, { keyOptional: false });
  const problems: FormProblems = {};
  if (parts.name && form.name.trim().length > 80) problems.name = "The name is at most 80 characters.";
  const endpoint = parts.endpoint ? urlProblem(form.endpoint, true) : null;
  if (endpoint) problems.endpoint = endpoint;
  const baseUrl = parts.baseUrl ? urlProblem(form.baseUrl, false) : null;
  if (baseUrl) problems.baseUrl = baseUrl;
  if (parts.apiVersion && /\s/.test(form.apiVersion.trim())) problems.apiVersion = "An API version has no spaces, such as 2025-04-01-preview.";
  if (parts.models) {
    const seen = new Set<string>();
    const models: Record<string, string> = {};
    for (const r of form.models) {
      if (blankRow(r)) continue;
      const id = r.id.trim();
      if (!id) models[r.row] = "Type the " + words.models.id.toLowerCase() + ".";
      else if (/\s/.test(id)) models[r.row] = "A " + words.models.id.toLowerCase() + " has no spaces.";
      else if (seen.has(id)) models[r.row] = id + " is in the list twice.";
      seen.add(id);
    }
    if (Object.keys(models).length) problems.models = models;
  }
  return problems;
}

export const hasProblems = (problems: FormProblems) => Object.keys(problems).length > 0;

/** True when saving the form would change what the computer has. */
export function formChanged(keyed: Pick<KeyedProvider, "fields" | "config">, form: KeyedForm): boolean {
  return !sameConfig(configFromForm(keyed, form), configFromForm(keyed, formFromConfig(keyed.config)));
}

function sameConfig(a: KeyedConfig, b: KeyedConfig) {
  const norm = (c: KeyedConfig) =>
    JSON.stringify({
      name: c.name,
      endpoint: c.endpoint,
      baseUrl: c.baseUrl,
      api: c.api,
      apiVersion: c.apiVersion,
      models: c.models?.map((m) => [m.id, m.name, m.api, m.efforts, m.contextWindow, m.maxOutput]),
    });
  return norm(a) === norm(b);
}

/** The provider's line while something is missing, else null. */
export const keyedNeeds = (keyed: KeyedProvider | undefined) => keyed?.needs ?? null;

/** A "Get a key" page the apps may open: https only. */
export function keyPage(keyed: Pick<KeyedProvider, "keyUrl"> | undefined): string | null {
  if (!keyed?.keyUrl) return null;
  try {
    return new URL(keyed.keyUrl).protocol === "https:" ? keyed.keyUrl : null;
  } catch {
    return null;
  }
}
