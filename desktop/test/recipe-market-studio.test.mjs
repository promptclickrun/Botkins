import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildRecipesCatalog } from "../../recipes/scripts/build.mjs";
import { recipeStudioTransition, resolveRecipeStudio, validateRecipe } from "../desktop/link/a2ui-recipe.mjs";
import {
  buildRecipePublishReviewBundle, canonicalCatalogPayload, expandRecipeToPreviewSurface, validateMarketplaceRecipe,
} from "../desktop/link/recipe-market.mjs";
import { sha256Hex, verifyEd25519Signature } from "../desktop/recipe-market-host.mjs";

function draft() {
  return {
    format: "botkins.a2ui-recipe", schemaVersion: 1, protocolVersion: "1.0", minCatalogVersion: 3,
    id: "example/check-in", version: "1.0.0", author: { id: "example", name: "Example" },
    title: "Check in", description: "Confirm arrival.", tags: [],
    dataSchema: { type: "object", properties: { show: { type: "boolean" } } }, sampleData: { show: false },
    components: [
      { id: "root", component: "Column", children: ["status", "button", "note"] },
      { id: "status", component: "Text", text: "Waiting" },
      { id: "button", component: "Button", labelTemplate: "Check in", action: { event: { name: "arrive" } } },
      { id: "note", component: "Text", text: "Extra details" },
    ],
    studio: {
      states: [{ id: "done", label: "Done", patch: { status: { text: "Checked in" } } }],
      transitions: [{ source: "button", event: "arrive", to: "done" }],
      conditions: [{ component: "note", path: "/show", op: "truthy" }],
    },
  };
}

test("review and signed catalog preserve editable Studio transitions while previews use sample visibility", async t => {
  const recipe = draft();
  const review = await buildRecipePublishReviewBundle(recipe, { sha256: sha256Hex });
  assert.equal(review.targetPath, "recipes/example/check-in/1.0.0.recipe.json");
  assert.ok(review.componentText.includes("Checked in"));
  const dir = mkdtempSync(join(tmpdir(), "studio-market-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, review.targetPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, review.publicJson);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const options = { sourceDir: join(dir, "recipes"), outDir: join(dir, "dist"), signingKeyPem: privateKey };
  const { catalog } = buildRecipesCatalog(options);
  assert.ok(verifyEd25519Signature(canonicalCatalogPayload(catalog), catalog.signature,
    publicKey.export({ type: "spki", format: "der" }).toString("base64")));
  const [{ asset }] = catalog.recipes;
  assert.equal(asset.url, `/assets/${review.sha256}/check-in.recipe.json`);
  const raw = readFileSync(join(options.outDir, asset.url), "utf8");
  assert.equal(raw, review.publicJson);
  const saved = validateMarketplaceRecipe(raw).recipe;
  const { surface } = expandRecipeToPreviewSurface(saved);
  assert.deepEqual(surface.components.map(c => c.id), ["root", "status", "button"]);
  assert.equal(surface.components[1].text, "Waiting");
  assert.deepEqual(saved, recipe);
  const state = recipeStudioTransition(saved, "button", "arrive");
  assert.equal(state, "done");
  saved.studio.states[0].patch.status.text = "Welcome";
  assert.equal(resolveRecipeStudio(saved, { show: true }, state)[1].text, "Welcome");
  saved.studio.transitions[0].to = "missing";
  writeFileSync(file, JSON.stringify(saved));
  assert.throws(() => buildRecipesCatalog({ ...options, validateOnly: true }), /studio\/transitions\/0\/to/);
});

test("Studio validation matches canonical errors even when previews require an update", () => {
  for (const studio of [null, { script: "run" }, { states: Array(33).fill({}) },
    { transitions: [{ source: "button", event: "other", to: "done" }] },
    { conditions: [{ component: "note", path: "/constructor", op: "present" }] },
    { states: [{ id: "done", label: "Done", patch: { button: { action: "replace" } } }] },
  ]) {
    const recipe = { ...draft(), studio };
    const canonical = validateRecipe(recipe);
    assert.equal(canonical.valid, false);
    for (const input of [recipe, JSON.stringify(recipe)]) {
      const result = validateMarketplaceRecipe(input, { currentCatalogVersion: 2 });
      assert.equal(result.valid, false);
      assert.deepEqual(result.errors, canonical.errors);
    }
  }
  const future = validateMarketplaceRecipe(draft(), { currentCatalogVersion: 2 });
  assert.equal(future.compatible, false);
  assert.equal(expandRecipeToPreviewSurface(future.recipe, { clientCatalogVersion: 2 }).updateRequired, true);
});

test("ambiguous or excessively nested Studio submissions fail before preview", () => {
  const raw = JSON.stringify(draft());
  const duplicate = raw.replace('"studio":', '"studio":{},"studio":');
  const deep = raw.replace('"truthy"', `${"[".repeat(5000)}0${"]".repeat(5000)}`);
  for (const input of [duplicate, deep]) {
    assert.equal(validateRecipe(input).valid, false);
    assert.equal(validateMarketplaceRecipe(input).valid, false);
  }
});
