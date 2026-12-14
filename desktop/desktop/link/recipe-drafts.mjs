// Card Studio's owner review. The real host and demo computer use the same validation and tokens.
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { A2UI_RECIPE_LIMITS, canonicalRecipeJson, formatRecipeErrors, parseRecipeId, validateRecipe } from "./a2ui-recipe.mjs";

const REVIEW_MS = 10 * 60 * 1000;
const MAX_REVIEWS = 64;
const digest = (text) => createHash("sha256").update(text, "utf8").digest("hex");

export function recipePreferences({ usage, botIds = [] }) {
  if (usage != null && (typeof usage !== "string" || usage.length > 2000 || usage.includes("\0"))) {
    throw new Error("Give usage guidance of up to 2000 characters.");
  }
  if (!Array.isArray(botIds) || botIds.length > 256 || !botIds.every((id) => typeof id === "string" && /^[\w.-]{1,128}$/.test(id))) {
    throw new Error("Choose bots on this computer.");
  }
  return { usage: usage?.trim() || null, botIds: [...new Set(botIds)] };
}

export function recipeDraftArgs(method, args) {
  const [value, options = {}] = args;
  if (method === "market.recipeDraftPreview") {
    if (args.length !== 1 || typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > A2UI_RECIPE_LIMITS.maxRecipeBytes) {
      throw new Error("Choose a recipe JSON file of up to 96 KiB.");
    }
    return [value];
  }
  if (method === "market.recipeDraftExport") {
    if (args.length !== 1 || typeof value !== "string" || !parseRecipeId(value.includes("/") ? value : `botkins/${value}`)) {
      throw new Error("Choose a valid recipe to export.");
    }
    return [value];
  }
  if (method === "market.recipeDraftInstall") {
    if (args.length > 2 || typeof value !== "string" || !/^draft_[A-Za-z0-9_-]{32}$/.test(value)) {
      throw new Error("Review the recipe before installing it.");
    }
    if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some((k) => !["usage", "botIds", "ifMatch"].includes(k))) {
      throw new Error("Check the recipe install options.");
    }
    const { ifMatch } = options;
    if (ifMatch !== undefined && (typeof ifMatch !== "string" || !/^[a-f0-9]{64}$/.test(ifMatch))) {
      throw new Error("Review the recipe again before replacing it.");
    }
    return [value, { ...recipePreferences(options), ...(ifMatch && { ifMatch }) }];
  }
  throw new Error("Unknown recipe draft call.");
}

// Open data schemas can carry arbitrary nested objects. Even in those objects, a sample
// is never an action, a function call, or a reference to something in the owner's vault.
function checkDraftValues(value, sample) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const descriptor = child && typeof child === "object" && ["event", "onAction", "submitAction", "dismissAction"].includes(key);
    if (key === "$credential" || (sample && (key === "@call" || descriptor))) {
      throw new Error(`${sample ? "/sampleData" : "/components"}: ${key} is not allowed in a recipe draft.`);
    }
    if (!sample && key === "event" && typeof child?.name === "string" &&
        (!/^[a-z][a-z0-9_.:-]*$/.test(child.name) || /^(?:exec|shell|eval|system)(?:[_.:-]|$)/.test(child.name))) {
      throw new Error("Use a lower-case, non-privileged event name.");
    }
    checkDraftValues(child, sample);
  }
}

export function checkedRecipe(input, catalogVersion) {
  const { recipe, errors } = validateRecipe(input);
  if (!recipe) throw new Error(`Invalid recipe: ${formatRecipeErrors(errors)}`);
  if (recipe.minCatalogVersion > catalogVersion) throw new Error("Update this computer to use that recipe.");
  checkDraftValues(recipe.sampleData, true);
  checkDraftValues(recipe.components, false);
  return recipe;
}

export class RecipeDraftReviews {
  #reviews = new Map();

  constructor({ hostId, now = Date.now, current, bots, catalogVersion }) {
    Object.assign(this, { hostId, now, current, bots, catalogVersion });
  }

  preview(json) {
    recipeDraftArgs("market.recipeDraftPreview", [json]);
    const source = checkedRecipe(json, this.catalogVersion);
    // A file can name a publisher, but can never install as one or supply permissions.
    const envelope = checkedRecipe({ ...source, id: `local/${parseRecipeId(source.id).slug}`, author: { id: "local", name: "You" } }, this.catalogVersion);
    const canonical = canonicalRecipeJson(envelope);
    const sha256 = digest(canonical);
    const current = this.current(envelope.id);
    const now = this.now();
    for (const [key, record] of this.#reviews) if (record.expiresAt <= now) this.#reviews.delete(key);
    if (this.#reviews.size >= MAX_REVIEWS) this.#reviews.delete(this.#reviews.keys().next().value);
    const reviewToken = `draft_${randomBytes(24).toString("base64url")}`;
    // Retain immutable bytes, not the object handed to the client. Pin scope changes too.
    this.#reviews.set(reviewToken, { hostId: this.hostId(), expiresAt: now + REVIEW_MS, canonical, sha256, current });
    return { reviewToken, envelope, sha256, ...(current && { existingSha256: current.sha256 }) };
  }

  take(token, options) {
    const [, { ifMatch, ...preferences }] = recipeDraftArgs("market.recipeDraftInstall", [token, options]);
    const review = this.#reviews.get(token);
    this.#reviews.delete(token);
    if (!review || review.hostId !== this.hostId() || review.expiresAt <= this.now()) {
      throw new Error("This review expired. Review the recipe again on this computer.");
    }
    const envelope = checkedRecipe(review.canonical, this.catalogVersion);
    if (digest(canonicalRecipeJson(envelope)) !== review.sha256) throw new Error("The reviewed recipe changed.");
    if (review.current?.sha256 !== ifMatch || !isDeepStrictEqual(this.current(envelope.id), review.current)) {
      throw new Error("Review the current recipe again to replace it.");
    }
    if (preferences.botIds.some((id) => !this.bots().some((bot) => bot.id === id))) throw new Error("Choose bots on this computer.");
    return { envelope, sha256: review.sha256, ifMatch, preferences };
  }
}
