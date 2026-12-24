// Writes tests/golden/*.json from the real JavaScript modules:  node tests/generate.mjs [policy] [plan] [prompts] [rules]
// Each file is a list of steps, run in order against the module's state (the Rust test replays them):
//   { call, args, id?, out | throws }
// `call` names a function of the group's table in tests/gen/*.mjs. Arguments may hold { "$obj": id } (what a step
// with that `id` made), { "$undefined": 1 }, { "$repeat": [text, times] } and { "$base": level, set?, del? }, a shipped
// policy table with fields set or removed (a path like "legs.judge.maxTokens").
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const wanted = process.argv.slice(2);
mkdirSync(join(here, "golden"), { recursive: true });

for (const group of ["policy", "plan", "prompts", "rules"]) {
  if (wanted.length && !wanted.includes(group)) continue;
  const module = await import("./gen/" + group + ".mjs");
  const steps = await module.steps();
  const file = join(here, "golden", group + ".json");
  writeFileSync(file, JSON.stringify(steps));
  console.log(group + ": " + steps.length + " steps, " + JSON.stringify(steps).length + " bytes");
}
