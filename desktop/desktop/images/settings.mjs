// Image generation's settings: which provider makes pictures, its model, the default shape, and a
// server's address. Plain rules, no file, network or key (tested by test/image-settings.test.mjs).
//
// Kept in <data>/images.json. Keys are never here: each is in the credential vault under
// `images-<provider>` (KEY_IDS), and Azure Foundry and the ChatGPT subscription reuse what their
// model providers already keep. An address is where a key goes, so changing a server's address
// drops the key saved for it (`keyDropped`), as Voice does.
import { isLocalHost } from "../providers/keyed/config.mjs";
import { FAL_DEFAULT_MODEL, FAL_MODELS, FAL_MODEL_ID } from "./fal.mjs";
import { GEMINI_DEFAULT_MODEL, GEMINI_MODELS } from "./gemini.mjs";
import { A1111_DEFAULT, COMFY_DEFAULT } from "./local.mjs";
import { OPENAI_DEFAULT_MODEL, OPENAI_MODELS } from "./openai.mjs";

export const IMAGE_ASPECTS = ["1:1", "3:2", "2:3", "16:9", "9:16"];

/**
 * The ways to make pictures, in the order settings lists them.
 *   key      "own": a key kept here; "optional": a key only if the server needs one; "reuse": another
 *            provider's sign-in or key; false: none.
 *   server   it has an address the person sets (with the address it starts from).
 *   model    "required" when there is no default.
 *   edits    it can change pictures it is given.
 */
export const IMAGE_PROVIDERS = {
  openai: { name: "OpenAI", key: "own", model: OPENAI_DEFAULT_MODEL, models: OPENAI_MODELS, edits: true, keyUrl: "https://platform.openai.com/api-keys" },
  chatgpt: { name: "ChatGPT subscription", key: "reuse", reuses: "codex", model: "gpt-image-2", models: ["gpt-image-2"], edits: true, fixedModel: true },
  foundry: { name: "Azure Foundry", key: "reuse", reuses: "foundry", model: "required", models: [], edits: true },
  gemini: { name: "Gemini", key: "own", model: GEMINI_DEFAULT_MODEL, models: GEMINI_MODELS, edits: true, keyUrl: "https://aistudio.google.com/apikey" },
  fal: { name: "fal", key: "own", model: FAL_DEFAULT_MODEL, models: FAL_MODELS, edits: true, keyUrl: "https://fal.ai/dashboard/keys" },
  compatible: { name: "OpenAI-compatible server", key: "optional", server: "", model: "required", models: [], edits: true },
  a1111: { name: "AUTOMATIC1111 / Forge", key: false, server: A1111_DEFAULT, model: "", models: [], edits: true },
  comfyui: { name: "ComfyUI", key: false, server: COMFY_DEFAULT, model: "required", models: [], edits: false },
};
export const IMAGE_PROVIDER_IDS = Object.keys(IMAGE_PROVIDERS);
/** Where each provider's own key is kept in the vault. */
export const KEY_IDS = { openai: "images-openai", gemini: "images-gemini", fal: "images-fal", compatible: "images-compatible" };
export const MODEL_NAME = /^[\w.:/@+\- ]{1,160}$/;
export const FOUNDRY_ROUTES = ["auto", "images", "mai"];

const fail = (message) => {
  throw Object.assign(new Error(message), { code: "BAD_CONFIG" });
};
const blank = (value) => value === undefined || value === null || value === "";

/** A server's address, checked: http or https, no login, query or fragment; http only on this computer or the private network. */
export function serverAddress(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 300) fail("The server's address is a web address of at most 300 characters.");
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    fail("The server's address isn't a web address.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost(url.hostname))) fail("The server's address has to start with https:// (http:// works only for this computer or your own network).");
  if (url.username || url.password) fail("The server's address can't hold a user name or password. The key is kept apart.");
  if (url.search || url.hash) fail("The server's address can't hold a query or a fragment.");
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/** The settings as they are kept: unknown fields and bad values are dropped (a damaged file is no settings). */
export function normaliseImageSettings(raw) {
  const given = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = { provider: IMAGE_PROVIDER_IDS.includes(given.provider) ? given.provider : null, aspect: IMAGE_ASPECTS.includes(given.aspect) ? given.aspect : "1:1", models: {}, servers: {}, foundryRoute: FOUNDRY_ROUTES.includes(given.foundryRoute) ? given.foundryRoute : "auto" };
  for (const id of IMAGE_PROVIDER_IDS) {
    const model = given.models?.[id];
    if (typeof model === "string" && MODEL_NAME.test(model.trim()) && !IMAGE_PROVIDERS[id].fixedModel) out.models[id] = model.trim();
    const server = given.servers?.[id];
    if ("server" in IMAGE_PROVIDERS[id] && typeof server === "string") {
      try {
        out.servers[id] = serverAddress(server);
      } catch {
        // A bad address is no address.
      }
    }
  }
  if (out.models.fal && !FAL_MODEL_ID.test(out.models.fal)) delete out.models.fal;
  return out;
}

/**
 * The settings after a change, checked; throws a sentence for the first thing wrong.
 *   patch { provider?: id | null, aspect?, models?: { [id]: string | null }, servers?: { [id]: string | null }, foundryRoute? }
 * Returns { settings, keyDropped: [ids whose address changed] }.
 */
export function applyImageSettings(current, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) fail("The change has to be an object.");
  for (const key of Object.keys(patch)) if (!["provider", "aspect", "models", "servers", "foundryRoute"].includes(key)) fail('Image settings don\'t take "' + key + '".');
  const next = normaliseImageSettings(current);
  const keyDropped = [];
  if ("provider" in patch) {
    if (patch.provider !== null && !IMAGE_PROVIDER_IDS.includes(patch.provider)) fail("The image provider is one of " + IMAGE_PROVIDER_IDS.join(", ") + ".");
    next.provider = patch.provider;
  }
  if ("aspect" in patch) {
    if (!IMAGE_ASPECTS.includes(patch.aspect)) fail("The shape is one of " + IMAGE_ASPECTS.join(", ") + ".");
    next.aspect = patch.aspect;
  }
  if ("foundryRoute" in patch) {
    if (!FOUNDRY_ROUTES.includes(patch.foundryRoute)) fail("The Azure route is auto, images or mai.");
    next.foundryRoute = patch.foundryRoute;
  }
  for (const [id, model] of Object.entries(patch.models ?? {})) {
    if (!IMAGE_PROVIDER_IDS.includes(id)) fail("Unknown image provider " + id + ".");
    if (IMAGE_PROVIDERS[id].fixedModel) fail(IMAGE_PROVIDERS[id].name + " has one model.");
    if (blank(model)) delete next.models[id];
    else if (typeof model !== "string" || !MODEL_NAME.test(model.trim())) fail("A model is its name at the provider: letters, digits, spaces and . _ : / @ + - (at most 160).");
    else if (id === "fal" && !FAL_MODEL_ID.test(model.trim())) fail("A fal model is named like fal-ai/flux/dev.");
    else next.models[id] = model.trim();
  }
  for (const [id, address] of Object.entries(patch.servers ?? {})) {
    if (!IMAGE_PROVIDER_IDS.includes(id) || !("server" in IMAGE_PROVIDERS[id])) fail((IMAGE_PROVIDERS[id]?.name ?? id) + " has no address to set.");
    const before = next.servers[id] ?? null;
    if (blank(address)) delete next.servers[id];
    else next.servers[id] = serverAddress(address);
    if ((next.servers[id] ?? null) !== before && KEY_IDS[id]) keyDropped.push(id);
  }
  return { settings: next, keyDropped };
}

/** The model a provider uses: what the person set, else its default (none for a provider that has none). */
export function modelFor(settings, id) {
  const spec = IMAGE_PROVIDERS[id];
  if (!spec) return "";
  if (spec.fixedModel) return spec.model;
  return settings.models?.[id] || (spec.model === "required" ? "" : spec.model);
}

/** A server's address: what the person set, else where it starts. */
export const serverFor = (settings, id) => settings.servers?.[id] || IMAGE_PROVIDERS[id]?.server || "";

/**
 * The one sentence on what a provider still needs, or null when it is ready.
 *   facts { hasKey, foundry: { endpoint, hasKey }, signedIn }
 */
export function needsFor(settings, id, facts = {}) {
  const spec = IMAGE_PROVIDERS[id];
  if (!spec) return "Unknown image provider.";
  if (id === "chatgpt") return facts.signedIn ? null : "Sign in to ChatGPT in Settings › Model providers › Codex.";
  if (id === "foundry") {
    if (!facts.foundry?.hasKey || !facts.foundry?.endpoint) return "Set up Azure Foundry in Settings › Model providers (its endpoint and key).";
    return modelFor(settings, id) ? null : "Name your Azure resource's image deployment.";
  }
  if (spec.key === "own" && !facts.hasKey) return "Paste your " + spec.name + " key.";
  if (id === "compatible") {
    const base = serverFor(settings, id);
    if (!base) return "Add the server's address, like http://localhost:8080/v1.";
    let local = false;
    try {
      local = isLocalHost(new URL(base).hostname);
    } catch {}
    if (!facts.hasKey && !local) return "Paste the server's key. Only a server on this computer or your own network works without one.";
  }
  if (spec.model === "required" && !modelFor(settings, id)) return id === "comfyui" ? "Name the checkpoint ComfyUI should use." : "Name the model the server should use.";
  return null;
}

/** What the tool tells a bot when nothing makes pictures, in words it can pass on. */
export const NOT_SET_UP = "Image making isn't set up on this computer. Tell the person to choose an image provider in Settings › Advanced › Image generation (OpenAI, a ChatGPT subscription, Azure Foundry, Gemini, fal, or a server of their own).";
