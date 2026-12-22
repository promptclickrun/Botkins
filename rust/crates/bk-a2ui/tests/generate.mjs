// Runs the real JavaScript host on a large set of inputs and writes what it answered to tests/golden/.
// Run from rust/crates/bk-a2ui with: TZ=America/New_York node tests/generate.mjs
import { write } from "./gen/lib.mjs";
import "./tables.mjs";

process.env.TZ = "America/New_York";
for (const name of ["text", "data", "surfaces", "messages", "decisions", "exec"]) {
  await (await import(`./gen/${name}.mjs`)).run();
}
write();
