// What the JavaScript host does with the skills of a computer, for tests/golden.rs.
//   node tests/generate.mjs            writes tests/golden/scenarios.json
// Each scenario is a list of steps (files made, state set, calls of `ws.integrations`) that runs on the real JavaScript `Workspace` in a
// temporary folder. After each call the answer (or the refusal, word for word), the files of the skill folders (names, modes, bytes) and
// the state that the skills touch are kept; the Rust test makes the same steps on its own workspace and must find the same.
// With SKILLS_FULL=<file> the whole answers are also written there, to see where the Rust side differs.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runScenario } from "./gen/run.mjs";
import { scenarios } from "./gen/scenarios.mjs";

const here = join(dirname(fileURLToPath(import.meta.url)));
const only = process.argv[2];
const done = [];
const full = [];
for (const scenario of scenarios) {
  if (only && scenario.name !== only) continue;
  const result = await runScenario(scenario);
  done.push({ name: scenario.name, ...(scenario.reachable === false && { reachable: false }), steps: result.steps });
  full.push({ name: scenario.name, steps: result.full });
}
// (A run of one scenario only prints, so that the file keeps all of them.)
if (!only) writeFileSync(join(here, "golden/scenarios.json"), JSON.stringify(done) + "\n");
if (process.env.SKILLS_FULL) writeFileSync(process.env.SKILLS_FULL, JSON.stringify(full, null, 1));
console.log(done.map((s) => s.name + ": " + s.steps.length + " steps").join("\n"));
