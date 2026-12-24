// Writes data/recipe-tools.json: the words and schema of recipe_library as the JavaScript builds them, so the
// Rust crate gives a model the same. Run: node tests/dump-tools.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { a2uiTools } from "../../../../desktop/desktop/a2ui-host.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = {};
for (const tool of a2uiTools({}, { id: "b" }, { id: "c" }, {}, {}).filter((tool) => tool.name === "recipe_library")) {
  const { handler, ...fields } = tool;
  out[tool.name] = fields;
}
writeFileSync(join(here, "../data/recipe-tools.json"), JSON.stringify(out));
console.log(Object.keys(out), Object.keys(out.recipe_library));
