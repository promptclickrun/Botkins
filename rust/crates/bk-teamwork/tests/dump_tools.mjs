// Writes the node tools of teamwork.mjs (the ones whose text never changes) to src/node_tools.json, so
// the Rust crate carries the same descriptions and schemas. Run it again when teamwork.mjs changes:
//   node tests/dump_tools.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Teamwork } from "../../../../desktop/desktop/teamwork.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ws = { state: { settings: {}, bots: [] }, save() {}, notify() {} };
const tools = new Teamwork(ws).tools({ id: "b", name: "B" }, { id: "c", botId: "b" }, {}, {}, { catalog: true });
const fixed = tools.filter((tool) => /^(list_node_|node_)/.test(tool.name));
const out = fixed.map(({ name, description, parameters }) => ({ name, description, parameters }));
writeFileSync(join(here, "..", "src", "node_tools.json"), JSON.stringify(out) + "\n");
const active = tools.filter((tool) => ["active_work", "work_interject"].includes(tool.name));
writeFileSync(join(here, "..", "src", "active_tools.json"), JSON.stringify(active.map(({ name, description, parameters, readOnly, shortDescription }) => ({ name, description, parameters, readOnly, shortDescription }))) + "\n");
console.log(out.length, "node tools,", active.length, "active-work tools");
