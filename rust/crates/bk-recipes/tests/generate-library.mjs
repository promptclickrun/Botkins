// Vectors for a2ui-recipes.mjs and recipe-preferences.mjs: a run of calls on a real folder, each answer written down.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRecipe, listRecipes, matchingLocalCards, pinnedStudioRecipe, recipeAccess, resolveRecipeId, saveLocalRecipe, uninstallLocalRecipe, computeRecipeDigest, matchesPreUaxPin, loadBuiltinRecipes } from "../../../../desktop/desktop/a2ui-recipes.mjs";
import { readRecipePreferences, readRecipeSettings, saveReviewedRecipe, writeRecipePreferences } from "../../../../desktop/desktop/recipe-preferences.mjs";
import { apply, base, hash, section, write } from "./lib.mjs";

const NOW = 1_700_000_000_000;

/** The path from a folder to each file in it, with what is in them hashed. */
function listing(dir) {
  const out = {};
  const walk = (at, rel) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(at, entry.name);
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, name);
      else out[name.replace(/\.[0-9]+\.[0-9a-f]{8}\.tmp$/, ".tmp")] = hash(fs.readFileSync(full, "utf8"));
    }
  };
  if (fs.existsSync(dir)) walk(dir, "");
  return out;
}

const recipeOf = (spec) => spec === undefined ? undefined : (typeof spec === "object" && spec.b ? apply(base(spec.b), spec.o) : spec);
const local = (slug, extra = []) => ({ b: "draft", o: [["set", "/id", `local/${slug}`], ...extra] });

/** A recipe record with its bulky parts replaced by their hashes. */
function slim(value) {
  if (Array.isArray(value)) return value.map(slim);
  if (!value || typeof value !== "object" || !value.envelope) return value;
  return { ...value, envelope: hash(value.envelope), dataSchema: hash(value.dataSchema), sampleData: hash(value.sampleData) };
}

/** Runs one step of a scenario. Words like "@last" stand for what an earlier step answered. */
function step(ws, memo, spec) {
  const sub = (value) => value === "@last" ? memo.last : value;
  const viewer = spec.bot === undefined ? {} : { botId: spec.bot };
  switch (spec.op) {
    case "list": return listRecipes(ws, { ...viewer, includeUsage: spec.usage, query: spec.query });
    case "get": return getRecipe(ws, spec.id, { ...viewer, includeUsage: spec.usage, version: spec.version });
    case "save": {
      const result = saveLocalRecipe(ws, { envelope: spec.text ? JSON.stringify(recipeOf(spec.recipe)) : recipeOf(spec.recipe), ifMatch: sub(spec.ifMatch), visibility: spec.visibility, isRoutine: spec.routine, targetScope: spec.target, ...viewer });
      memo.last = result.sha256;
      return result;
    }
    case "uninstall": return uninstallLocalRecipe(ws, spec.id);
    case "matching": return matchingLocalCards(ws, spec.bot, spec.prompt);
    case "access": return recipeAccess(ws, spec.id, { ...viewer, includeUsage: spec.usage }) ?? null;
    case "writePrefs": return writeRecipePreferences(ws, spec.id, spec.prefs) ?? null;
    case "readPrefs": return readRecipePreferences(ws, spec.id);
    case "readSettings": return readRecipeSettings(ws, spec.id);
    case "raw": { const file = path.join(ws.dir, spec.file); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, spec.text ?? JSON.stringify(recipeOf(spec.recipe))); return null; }
    case "saveReviewed": {
      const envelope = recipeOf(spec.recipe);
      const sha = computeRecipeDigest(envelope);
      return saveReviewedRecipe(ws, { envelope, sha256: sha, ifMatch: sub(spec.ifMatch), preferences: spec.prefs });
    }
    case "pinned": return hash(pinnedStudioRecipe(ws, { ownerBotId: spec.bot, recipe: { recipeId: spec.id, version: spec.version, sha256: sub(spec.sha) } }));
    case "resolve": return resolveRecipeId(spec.raw);
    case "digest": return computeRecipeDigest(recipeOf(spec.recipe));
    case "pin": return matchesPreUaxPin(spec.record, spec.pin);
    default: throw new Error(spec.op);
  }
}

const SCENARIOS = {
  life: [
    { op: "list" }, { op: "list", query: "FLIGHT" }, { op: "list", bot: "b1" }, { op: "list", bot: "" },
    { op: "get", id: "contact-card" }, { op: "get", id: "botkins/daily-brief" }, { op: "get", id: "  Botkins/Trip-Day  " }, { op: "get", id: "nope" }, { op: "get", id: 5 }, { op: "get", id: "Bad Id" }, { op: "get", id: "botkins/daily-brief", bot: "b1" },
    { op: "resolve", raw: "daily-brief" }, { op: "resolve", raw: "  A/B " }, { op: "resolve", raw: "" }, { op: "resolve", raw: 5 },
    { op: "save", recipe: local("parcel") },
    { op: "save", recipe: local("parcel") },
    { op: "save", recipe: local("parcel"), ifMatch: "abc" },
    { op: "save", recipe: local("parcel", [["set", "/version", "1.1.0"], ["set", "/title", "Parcel two"]]), ifMatch: "@last" },
    { op: "save", recipe: local("fresh"), ifMatch: "abc" },
    { op: "save", recipe: local("fresh"), visibility: "shared" }, { op: "save", recipe: local("fresh"), visibility: "shared", routine: true }, { op: "save", recipe: local("fresh"), routine: true, target: "shared" },
    { op: "save", recipe: local("fresh"), visibility: "private", text: true },
    { op: "save", recipe: { b: "draft", o: [["set", "/id", "botkins/mine"]] } }, { op: "save", recipe: { b: "draft", o: [["set", "/id", "acme/mine"]] } },
    { op: "save", recipe: { b: "draft", o: [["del", "/title"]] } }, { op: "save", recipe: "not json", text: false },
    { op: "list" }, { op: "list", query: "parcel two" },
    { op: "get", id: "local/parcel" }, { op: "get", id: "local/parcel", version: "1.0.0" }, { op: "get", id: "local/parcel", version: "9.9.9" }, { op: "get", id: "local/parcel", usage: true },
    { op: "readPrefs", id: "local/parcel" }, { op: "readPrefs", id: "bad id" },
    { op: "writePrefs", id: "local/parcel", prefs: { usage: "  Track where the parcel delivery is  ", botIds: ["b1", "b1", "b2"] } },
    { op: "readPrefs", id: "local/parcel" }, { op: "writePrefs", id: "local/parcel", prefs: { usage: 5 } }, { op: "writePrefs", id: "local/parcel", prefs: { botIds: ["bad id"] } }, { op: "writePrefs", id: "local/parcel", prefs: { botIds: null } },
    { op: "access", id: "local/parcel", bot: "b3" }, { op: "access", id: "local/parcel", bot: "b1" }, { op: "access", id: "local/parcel", bot: "b1", usage: true }, { op: "access", id: "local/parcel", bot: "" }, { op: "access", id: "local/parcel" },
    { op: "get", id: "local/parcel", bot: "b3" }, { op: "get", id: "local/parcel", bot: "b2", usage: true }, { op: "list", bot: "b3" }, { op: "list", bot: "b1", usage: true, query: "where the parcel" },
    { op: "matching", bot: "b1", prompt: "where is my parcel delivery" }, { op: "matching", bot: "b1", prompt: "weather" }, { op: "matching", bot: "b3", prompt: "where is my parcel delivery" }, { op: "matching", bot: "", prompt: "parcel" }, { op: "matching", bot: "b1", prompt: "the and for" },
    { op: "matching", bot: "b2", prompt: "Parcels deliveries parcel" },
    { op: "writePrefs", id: "local/fresh", prefs: {} },
    { op: "save", recipe: local("fresh") },
    { op: "matching", bot: "b9", prompt: "fresh parcel" },
    { op: "pinned", id: "local/parcel", bot: "b1", version: "1.1.0", sha: "@last" }, { op: "pinned", id: "local/parcel", bot: "b3", version: "1.1.0", sha: "@last" }, { op: "pinned", id: "botkins/contact-card", bot: "b1", version: "1.0.1", sha: "x" },
    { op: "uninstall", id: "local/parcel" }, { op: "uninstall", id: "local/parcel" }, { op: "uninstall", id: "botkins/contact-card" }, { op: "get", id: "local/parcel" }, { op: "list" },
  ],
  reviewed: [
    { op: "saveReviewed", recipe: local("rev"), prefs: { usage: "rev things", botIds: ["b1"] } },
    { op: "readSettings", id: "local/rev" }, { op: "get", id: "local/rev" },
    { op: "saveReviewed", recipe: local("rev"), ifMatch: "@last", prefs: { usage: "rev things 2", botIds: [] } },
    { op: "readSettings", id: "local/rev" },
    { op: "saveReviewed", recipe: local("rev", [["set", "/version", "2.0.0"]]), ifMatch: "bad", prefs: { usage: null, botIds: [] } },
    { op: "readSettings", id: "local/rev" },
    { op: "saveReviewed", recipe: local("rev", [["set", "/version", "2.0.0"]]), ifMatch: "@last", prefs: { usage: null, botIds: ["b2"], binding: { source: "submit", event: "receive", workflowId: "w", revision: "r", sha256: "s", grant: "g" } } },
    { op: "readSettings", id: "local/rev" }, { op: "readPrefs", id: "local/rev" },
    { op: "raw", file: "a2ui-recipes/.preferences/local.rev.json", text: JSON.stringify({ pending: true, sha256: "nope", previous: { usage: "old", botIds: ["x"] }, next: { usage: "new", botIds: [] } }) },
    { op: "readSettings", id: "local/rev" },
    { op: "raw", file: "a2ui-recipes/.preferences/local.rev.json", text: JSON.stringify({ usage: "x" }) }, { op: "readSettings", id: "local/rev" }, { op: "access", id: "local/rev", bot: "b1" },
    { op: "raw", file: "a2ui-recipes/.preferences/local.rev.json", text: "null" }, { op: "readSettings", id: "local/rev" },
  ],
  installed: [
    { op: "raw", file: "a2ui-recipes/acme/brief.recipe.json", recipe: { b: "draft", o: [["set", "/id", "acme/brief"], ["set", "/title", "Acme brief"]] } },
    { op: "raw", file: "a2ui-recipes/acme/brief.meta.json", text: JSON.stringify({ source: "marketplace-acme" }) },
    { op: "raw", file: "a2ui-recipes/acme/broken.recipe.json", text: "{" },
    { op: "raw", file: "a2ui-recipes/acme/other.recipe.json", recipe: { b: "draft", o: [["set", "/id", "acme/other"]] } },
    { op: "raw", file: "a2ui-recipes/acme/other.meta.json", text: "not json" },
    { op: "raw", file: "a2ui-recipes/.hidden/x.recipe.json", recipe: { b: "draft", o: [["set", "/id", "acme/hidden"]] } },
    { op: "raw", file: "a2ui-recipes/loose.recipe.json", recipe: { b: "draft", o: [["set", "/id", "acme/loose"]] } },
    { op: "list" }, { op: "list", query: "acme" },
    { op: "get", id: "acme/brief" }, { op: "get", id: "acme/brief", version: "1.0.0" }, { op: "get", id: "acme/brief", version: "2.0.0" }, { op: "get", id: "acme/other" }, { op: "get", id: "acme/loose" }, { op: "get", id: "acme/hidden" },
    { op: "save", recipe: { b: "draft", o: [["set", "/id", "local/x"]] } },
    { op: "pinned", id: "acme/brief", bot: "b1", version: "1.0.0", sha: "@none" },
    { op: "raw", file: "a2ui-recipes/index.json", text: JSON.stringify({ schemaVersion: 1, recipes: { "acme/brief": { id: "acme/brief", activeVersion: "1.0.0", source: "marketplace", versions: { "1.0.0": { digest: "0".repeat(64), title: "T" } } }, "local/ghost": { activeVersion: "1.0.0", source: "local", versions: { "1.0.0": { digest: "1".repeat(64), title: "Ghost", tags: ["g"], minCatalogVersion: 4, description: "d" } } }, "local/nodigest": { activeVersion: "1.0.0", versions: { "1.0.0": {} } }, "bad": null } }, null, 1) },
    { op: "list" }, { op: "get", id: "acme/brief" }, { op: "get", id: "local/ghost" }, { op: "matching", bot: "b1", prompt: "ghost" },
    { op: "raw", file: "a2ui-recipes/index.json", text: "{nope" }, { op: "list" }, { op: "get", id: "acme/other" },
    { op: "raw", file: "a2ui-recipes/index.json", text: "[]" }, { op: "list" },
    { op: "raw", file: "a2ui-recipes/index.json", text: JSON.stringify({ schemaVersion: 1, recipes: [] }) }, { op: "list" },
  ],
};

section("library", () => {
  const out = [];
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    for (const [name, steps] of Object.entries(SCENARIOS)) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-recipes-gen-"));
      const ws = { dir };
      const memo = {};
      const results = [];
      for (const spec of steps) {
        let result;
        try { result = { ok: slim(step(ws, memo, spec)) ?? null }; } catch (error) { result = { err: String(error?.message) }; }
        results.push({ ...spec, ...result });
      }
      out.push({ name, steps: results, files: listing(dir) });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } finally { Date.now = realNow; }
  out.push({ name: "builtins", ids: [...loadBuiltinRecipes().values()].map((r) => [r.id, r.version, r.sha256]) });
  const record = { id: "botkins/contact-card", source: "builtin", version: "1.0.1", sha256: "x" };
  out.push({ name: "pin", cases: [
    [record, { recipeId: "botkins/contact-card", version: "1.0.0", sha256: "b798c62f1de0918f3fba94bacddd2c39dd917c024e4aec6aa5732f8150c5f96b" }],
    [record, { recipeId: "botkins/contact-card", version: "1.0.0", sha256: "bad" }],
    [{ ...record, version: "1.0.2" }, { recipeId: "botkins/contact-card", version: "1.0.0", sha256: "b798c62f1de0918f3fba94bacddd2c39dd917c024e4aec6aa5732f8150c5f96b" }],
    [{ id: "botkins/question-card", source: "marketplace", version: "1.0.1", sha256: "9c809764805d07c24a641137dc1e8bee6fbd3f101471441851a024dbc85d50ba" }, { recipeId: "botkins/question-card", version: "1.0.0", sha256: "459f08212f8879c467fb99a949155de7e5b57013603bef29885cd7376a291d2c" }],
    [{ id: "botkins/question-card", source: "marketplace", version: "1.0.1", sha256: "9c809764805d07c24a641137dc1e8bee6fbd3f101471441851a024dbc85d50ba" }, { recipeId: "botkins/question-card", version: "1.0.0", sha256: "00" }],
    [{ id: "local/x", source: "local", version: "1.0.1", sha256: "x" }, { recipeId: "local/x", version: "1.0.0", sha256: "y" }],
  ].map(([r, p]) => [r, p, matchesPreUaxPin(r, p)]) });
  write("library", out);
});
