import { b64u, fromUtf8, unb64u, utf8 } from "../../link/crypto";
import { A2UI_RECIPE_LIMITS, type A2uiRecipeEnvelope, expandRecipeToA2uiMessages, parseRecipeJsonStrict } from "../../../link-host/a2ui-recipe.mjs";
import { applyA2uiMessages } from "../../../link-host/a2ui.mjs";
import type { A2uiSurface } from "../../link/types";

const limit = A2UI_RECIPE_LIMITS.maxRecipeBytes;

export const STUDIO_URL = "https://botkins.app/studio";
export const isRecipeFile = (name: string) => /\.recipe\.json$/i.test(name);
export const studioLink = (recipe: object) => `${STUDIO_URL}#recipe=${b64u(utf8(JSON.stringify(recipe)))}`;

// Re-expand the reviewed copy, never treat supplied JSON as a live chat surface.
export function samplePreview(raw: string) {
  const { ok, value } = parseRecipeJsonStrict(raw);
  if (!ok || !value) throw new Error("Invalid recipe JSON.");
  const { messages, surfaceId } = expandRecipeToA2uiMessages(value, value.sampleData, { surfaceId: "studio-preview" });
  const surface = applyA2uiMessages([], messages).surfaces.get(surfaceId) as A2uiSurface | undefined;
  if (!surface) throw new Error("Couldn't render this recipe.");
  return { surface, envelope: value as A2uiRecipeEnvelope };
}

type Draft = { raw: string; prompt?: string };
type Request = Draft | { error: string };
let pending: Request | undefined;
let sequence = 0;

// Never put the payload, file path or review token in navigation history.
function stage(request: Request) {
  pending = request;
  return `/market/recipe-review?request=${++sequence}` as const;
}

export function pendingDraft(request?: string) {
  return request === String(sequence) ? pending : undefined;
}

export function clearDraft(request?: string) {
  if (request === String(sequence)) pending = undefined;
}

function draft(raw: string, prompt?: string): Draft {
  if (raw.length > limit || utf8(raw).length > limit) throw new Error("Choose a recipe up to 96 KB.");
  const { ok, value } = parseRecipeJsonStrict(raw);
  if (!ok || !value || typeof value !== "object" || Array.isArray(value)) throw new Error("This file isn't a valid recipe object.");
  return prompt ? { raw, prompt } : { raw };
}

export function fileIntent(name: string, text: string) {
  if (!isRecipeFile(name)) throw new Error("Choose a .recipe.json file.");
  return stage(draft(text));
}

export function recipeIntent(path: string) {
  if (!/^botkins:\/\/recipe(?:[/?#]|$)/i.test(path)) return null;
  const invalid = { error: "This Card Studio link is incomplete or invalid. Export a .recipe.json file and import it instead." };
  try {
    if (path.length > 4 * Math.ceil(limit / 3) + 32) return stage(invalid);
    const match = /^botkins:\/\/recipe\/(import|design)#([A-Za-z0-9_-]+)$/.exec(path);
    if (!match) return stage(invalid);
    const raw = fromUtf8(unb64u(match[2]));
    if (b64u(utf8(raw)) !== match[2]) return stage(invalid);
    if (match[1] === "import") return stage(draft(raw));
    const { ok, value: data } = parseRecipeJsonStrict(raw);
    if (!ok || typeof data?.prompt !== "string" || !data.prompt.trim() || Object.keys(data).length !== 2 || !data.recipe) return stage(invalid);
    return stage(draft(JSON.stringify(data.recipe), data.prompt));
  } catch {
    return stage(invalid);
  }
}
