// Card Studio's owner review. The real host and demo computer use the same validation and tokens.
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { A2UI_RECIPE_LIMITS, canonicalRecipeJson, formatRecipeErrors, parseRecipeId, recipeStudioTransition, resolveRecipeStudio, validateRecipe } from "./a2ui-recipe.mjs";

const REVIEW_MS = 10 * 60 * 1000;
const MAX_REVIEWS = 64;
const digest = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// Only fixed buttons reachable in the sample view. A hidden control, a template row,
// a modal opener and a local state transition must never double as a workflow request.
export function recipeButtons(recipe, data, stateId) {
  // Workflow grants may point to a button in a pre-migration installed recipe.
  const components = resolveRecipeStudio(recipe, data, stateId, { stored: true });
  const byId = new Map(components.map(c => [c.id, c]));
  const openers = new Set(components.filter(c => c.component === "Modal").map(c => c.trigger));
  const visible = new Set(["root"]);
  const events = [];
  for (const source of visible) {
    const c = byId.get(source);
    if (!c) continue;
    if (["Card", "Column", "Row", "List"].includes(c.component)) {
      if (c.child) visible.add(c.child);
      if (Array.isArray(c.children)) for (const child of c.children) visible.add(child);
    }
    const event = c.action?.event?.name;
    if (c.component === "Button" && !openers.has(source) && !c.disabled && typeof event === "string" &&
        /^[a-z][a-z0-9_.:-]{0,127}$/.test(event) && !/^(?:payment|goal_letter_mark_read)(?:$|[_.:-])/.test(event) &&
        !recipeStudioTransition(recipe, source, event)) events.push({ source, event });
  }
  return events;
}

// runManual also accepts paused workflows and falls back to other triggers. Never rely
// on that fallback here. updatedAt is the host's edit revision, not the last run time.
export function manualRecipeWorkflow(wf) {
  if (wf?.enabled !== true || !Array.isArray(wf.nodes) || typeof wf.id !== "string" || !/^[\w.-]{1,128}$/.test(wf.id) ||
      typeof wf.name !== "string" || !wf.name.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(wf.name)) return null;
  const trigger = wf.nodes.find(n => n?.kind === "trigger" && n.triggerKind === "manual");
  const inputs = trigger?.config?.inputs ?? [];
  if (!trigger?.id || !Array.isArray(inputs) || inputs.some(input => input?.required)) return null;
  const revision = digest(JSON.stringify([wf.id, wf.name, wf.updatedAt, trigger.id]));
  return { id: wf.id, name: wf.name, triggerNodeId: trigger.id, revision };
}

function selection(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3 ||
      !["source", "event", "workflowId"].every(key => Object.hasOwn(value, key) && typeof value[key] === "string" && value[key].length > 0 && value[key].length <= 128)) {
    throw new Error("Choose a button and a workflow from this review.");
  }
  return { source: value.source, event: value.event, workflowId: value.workflowId };
}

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
    if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some((k) => !["usage", "botIds", "ifMatch", "workflow"].includes(k))) {
      throw new Error("Check the recipe install options.");
    }
    const { ifMatch } = options;
    if (ifMatch !== undefined && (typeof ifMatch !== "string" || !/^[a-f0-9]{64}$/.test(ifMatch))) {
      throw new Error("Review the recipe again before replacing it.");
    }
    return [value, { ...recipePreferences(options), ...(ifMatch && { ifMatch }),
      ...(Object.hasOwn(options, "workflow") && { workflow: selection(options.workflow) }) }];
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

  constructor({ hostId, now = Date.now, current, bots, workflows, catalogVersion }) {
    Object.assign(this, { hostId, now, current, bots, workflows, catalogVersion });
  }

  preview(json, { agent = false } = {}) {
    recipeDraftArgs("market.recipeDraftPreview", [json]);
    const source = checkedRecipe(json, this.catalogVersion);
    // A file can name a publisher, but can never install as one or supply permissions.
    const envelope = checkedRecipe({ ...source, id: `local/${parseRecipeId(source.id).slug}`, author: { id: "local", name: "You" } }, this.catalogVersion);
    const canonical = canonicalRecipeJson(envelope);
    const sha256 = digest(canonical);
    const current = this.current(envelope.id);
    if (agent && current?.preferences?.binding) throw new Error("Replace a workflow-linked recipe in Card Studio on your phone or computer.");
    const events = !agent && this.workflows ? recipeButtons(envelope, envelope.sampleData) : [];
    const choices = events.length ? this.workflows().map(manualRecipeWorkflow).filter(Boolean) : [];
    const now = this.now();
    for (const [key, record] of this.#reviews) if (record.expiresAt <= now) this.#reviews.delete(key);
    if (this.#reviews.size >= MAX_REVIEWS) this.#reviews.delete(this.#reviews.keys().next().value);
    const reviewToken = `draft_${randomBytes(24).toString("base64url")}`;
    // Retain immutable bytes, not the object handed to the client. Pin scope changes too.
    this.#reviews.set(reviewToken, { hostId: this.hostId(), expiresAt: now + REVIEW_MS, canonical, sha256, current, choices });
    return { reviewToken, envelope, sha256, ...(current && { existingSha256: current.sha256 }),
      ...(!agent && current?.preferences && { existingPreferences: recipePreferences(current.preferences) }),
      ...(events.length && { workflowChoices: { events, workflows: choices.map(({ id, name }) => ({ id, name })) } }) };
  }

  take(token, options) {
    const [, { ifMatch, workflow, ...preferences }] = recipeDraftArgs("market.recipeDraftInstall", [token, options]);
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
    if (workflow) {
      const choice = review.choices.find(w => w.id === workflow.workflowId);
      if (!choice || !recipeButtons(envelope, envelope.sampleData).some(b => b.source === workflow.source && b.event === workflow.event) ||
          manualRecipeWorkflow(this.workflows().find(w => w.id === choice.id))?.revision !== choice.revision) {
        throw new Error("Review the button and workflow again on this computer.");
      }
      preferences.binding = { ...workflow, revision: choice.revision, sha256: review.sha256, grant: randomBytes(16).toString("hex") };
    }
    return { envelope, sha256: review.sha256, ifMatch, preferences };
  }
}
