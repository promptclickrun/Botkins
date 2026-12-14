// Owner guidance belongs to this workspace, never to a portable recipe or its digest.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "./atomic-write.mjs";
import { getRecipe, saveLocalRecipe } from "./a2ui-recipes.mjs";
import { parseRecipeId } from "./link/a2ui-recipe.mjs";
import { recipePreferences } from "./link/recipe-drafts.mjs";

function preferencePath(ws, id) {
  const parsed = parseRecipeId(id);
  if (!parsed) throw new Error("Choose a valid recipe.");
  return join(ws.dir, "a2ui-recipes", ".preferences", `${parsed.publisher}.${parsed.slug}.json`);
}

export function readRecipePreferences(ws, id) {
  return recipePreferences(readRecipeSettings(ws, id));
}

// Agent saves and recipe exports must not receive or carry forward a workflow grant.
export function readRecipeSettings(ws, id) {
  if (!ws?.dir) return recipePreferences({});
  let saved;
  try {
    saved = JSON.parse(readFileSync(preferencePath(ws, id), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return recipePreferences({});
    throw error;
  }
  // If interrupted between the two renames, the active blob determines which scope applies.
  if (saved?.pending) saved = getRecipe(ws, id)?.sha256 === saved.sha256 ? saved.next : saved.previous;
  if (!Array.isArray(saved?.botIds)) throw new Error("Review this recipe's bot access before using it.");
  return { ...recipePreferences(saved), ...(saved.binding && { binding: saved.binding }) };
}

function store(ws, id, record) {
  const file = preferencePath(ws, id);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeAtomic(file, JSON.stringify(record) + "\n");
}

export function writeRecipePreferences(ws, id, preferences) {
  store(ws, id, recipePreferences(preferences));
}

export function saveReviewedRecipe(ws, { envelope, sha256, ifMatch, preferences }) {
  const { id } = envelope;
  if (sha256 === ifMatch) {
    store(ws, id, preferences);
    return { id, sha256 };
  }
  const previous = readRecipeSettings(ws, id);
  // Stage the restriction before making a new blob visible. Never expose an unscoped draft
  // on a failed preferences write or widen the old draft if the index write fails.
  store(ws, id, { pending: true, sha256, previous, next: preferences });
  let saved;
  try {
    saved = saveLocalRecipe(ws, { envelope, ifMatch });
    return { id: saved.id, sha256: saved.sha256 };
  } finally {
    try { store(ws, id, saved ? preferences : previous); } catch { /* The staged record remains valid. */ }
  }
}
