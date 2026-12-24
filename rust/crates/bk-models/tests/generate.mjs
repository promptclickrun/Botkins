// Writes tests/golden/*.json from the real JavaScript modules:  node tests/generate.mjs [ids] [pricing] [usage] [cache] [failover] [decisions]
// Each file is a list of steps, run in order against the module's state (the Rust test replays them):
//   { call, args, id?, on?, out | throws }
// `call` names a function of the group's table in tests/gen/*.mjs; `id` keeps what a constructor gave, `on` names the
// object a method is called on. Arguments may hold { "$table": document }, { "$shipped": 1 }, { "$pricer": {...} },
// { "$obj": "id" } and { "$undefined": 1 }, which are made into the objects they stand for.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const wanted = process.argv.slice(2);
mkdirSync(join(here, "golden"), { recursive: true });

for (const group of ["ids", "pricing", "usage", "cache", "failover", "decisions"]) {
  if (wanted.length && !wanted.includes(group)) continue;
  let module;
  try {
    module = await import("./gen/" + group + ".mjs");
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND" && String(error.message).includes("/gen/" + group)) continue;
    throw error;
  }
  const steps = await module.steps();
  const file = join(here, "golden", group + ".json");
  writeFileSync(file, JSON.stringify(steps));
  console.log(group + ": " + steps.length + " steps, " + JSON.stringify(steps).length + " bytes");
}
