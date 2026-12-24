// Runs the real JavaScript on many inputs and writes what it answered to tests/golden/.
// Run from rust/crates/bk-cards with: TZ=America/New_York node tests/generate.mjs
import { write } from "./gen/lib.mjs";

process.env.TZ = "America/New_York";
for (const name of ["paths", "look", "panel", "frames", "preview", "sidepane", "files", "host"]) await (await import(`./gen/${name}.mjs`)).run?.();
write();
