// Writes data/a2ui-tools.json: the texts and schemas of render_ui and a2ui_respond as the JavaScript builds them,
// so the Rust crate gives a model the same words. Run: node tests/gen/dump_tools.mjs
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { a2uiTools } from "../../../../../desktop/desktop/a2ui-host.mjs";
import { here } from "./lib.mjs";

const tools = a2uiTools({}, { id: "b" }, { id: "c" }, {}, {}).filter((tool) => tool.name !== "recipe_library");
const out = {};
for (const tool of tools) {
  const { handler, ...fields } = tool;
  out[tool.name] = fields;
}
writeFileSync(join(here, "../data/a2ui-tools.json"), JSON.stringify(out));
console.log(Object.keys(out), Object.keys(out.render_ui));
