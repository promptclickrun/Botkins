import { applyA2uiMessages } from "./link/a2ui.mjs";
import { A2UI_RECIPE_LIMITS, expandRecipeToA2uiMessages, parseRecipeJsonStrict } from "./link/a2ui-recipe.mjs";

// Only a notification crosses the event channel. The main window claims the
// pending link once, including links delivered before its first snapshot.
export function recipeLinkFrom(argv) {
  return argv.find(value => typeof value === "string" && /^botkins:\/\/recipe\/(?:import|design)(?:#|$)/.test(value));
}

export function studioLink(url) {
  const invalid = new Error("Invalid Studio link. Open the original .recipe.json file instead.");
  const limit = A2UI_RECIPE_LIMITS.maxRecipeBytes;
  if (url.length > 4 * Math.ceil(limit / 3) + 32) throw invalid;
  const match = /^botkins:\/\/recipe\/(import|design)#([A-Za-z0-9_-]+)$/.exec(url);
  if (!match) throw invalid;
  const bytes = Buffer.from(match[2], "base64url");
  if (bytes.length > limit || bytes.toString("base64url") !== match[2]) throw invalid;
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (match[1] === "import") return studioPreview(raw);
  const { ok, value } = parseRecipeJsonStrict(raw);
  if (!ok || typeof value?.prompt !== "string" || !value.prompt.trim() || !value.recipe ||
    typeof value.recipe !== "object" || Array.isArray(value.recipe) || Object.keys(value).length !== 2) throw invalid;
  return { ...studioPreview(JSON.stringify(value.recipe)), prompt: value.prompt };
}

// No remote host receives a draft until its owner chooses to check it there.
export function studioPreview(raw) {
  const { ok, value } = parseRecipeJsonStrict(raw);
  if (!ok || !value) throw new Error("Invalid recipe JSON.");
  const { messages, surfaceId } = expandRecipeToA2uiMessages(value, value.sampleData, { surfaceId: "studio-preview" });
  const surface = applyA2uiMessages([], messages).surfaces.get(surfaceId);
  if (!surface) throw new Error("Could not preview this recipe.");
  return { raw, surface, title: value.title, id: value.id };
}
