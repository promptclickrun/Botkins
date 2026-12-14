import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { recipeLinkFrom, studioLink, studioPreview } from "../desktop/recipe-link.mjs";
import { designMessage, studioEditUrl, studioFile } from "../src/recipeStudio.ts";

const recipe = JSON.parse(readFileSync(new URL("../desktop/a2ui-recipes/flight-status.recipe.json", import.meta.url)));
recipe.id = "local/flight-status";
recipe.author = { id: "local", name: "You" };
recipe.title = "Vol à Montréal ✈";
const raw = JSON.stringify(recipe);
const link = (mode, text) => `botkins://recipe/${mode}#${Buffer.from(text).toString("base64url")}`;

test("startup and second-instance links round-trip a Studio export and build a sample surface", () => {
  const url = new URL(studioEditUrl(recipe));
  assert.equal(url.origin + url.pathname + url.search, "https://botkins.app/studio");
  const incoming = link("import", raw);
  assert.equal(url.hash, "#recipe=" + incoming.split("#")[1]);
  assert.equal(recipeLinkFrom(["app", "--hidden", incoming]), incoming);
  assert.equal(recipeLinkFrom(["botkins://recipe/install#anything"]), undefined);
  const input = studioLink(incoming);
  assert.equal(input.raw, raw);
  assert.equal(input.title, recipe.title);
  assert.deepEqual(input.surface.dataModel, recipe.sampleData);
  assert.equal(input.surface.dispatch, undefined);
  assert.equal(input.surface.workflow, undefined);
});

test("design links contain only a request and recipe, both visible in the unsent draft", () => {
  const prompt = "Change the heading to Arrivées";
  const input = studioLink(link("design", JSON.stringify({ prompt, recipe })));
  const text = designMessage(input.prompt, input.raw);
  assert.ok(text.includes(prompt) && text.endsWith(raw));
  for (const bad of [{ prompt, recipe, send: true }, { prompt: " ", recipe }, { prompt, recipe: {} }]) {
    assert.throws(() => studioLink(link("design", JSON.stringify(bad))));
  }
});

test("malformed, ambiguous and privileged inputs fail closed", () => {
  for (const bad of ["botkins://recipe/design#_w", "botkins://recipe/import#", link("import", raw) + "=",
    link("import", "a".repeat(100000)), link("import", `{\"id\":\"other\",${raw.slice(1)}`),
    link("import", JSON.stringify({ ...recipe, workflow: { onAction: "trigger" } }))]) {
    assert.throws(() => studioLink(bad));
  }
});

test("file chooser and drop accept one bounded UTF-8 recipe", async () => {
  const file = new File([raw], "sample.recipe.json");
  assert.equal(studioPreview(await studioFile([file])).id, recipe.id);
  for (const bad of [[file, file], [new File([raw], "sample.json")], [new File([new Uint8Array([255])], file.name)],
    [new File(["a".repeat(100000)], file.name)]]) await assert.rejects(studioFile(bad));
});
