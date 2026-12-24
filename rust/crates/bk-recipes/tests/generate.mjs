// Writes tests/golden/*.json.gz: what the JavaScript host's own modules answer, so the Rust crate can be held to it.
// Run from anywhere: /opt/homebrew/opt/node@24/bin/node rust/crates/bk-recipes/tests/generate.mjs [section ...]
import fs from "node:fs";
import path from "node:path";
import { HERE, sections } from "./lib.mjs";

await import("./generate-recipes.mjs");
for (const file of ["generate-library.mjs", "generate-market.mjs", "generate-host.mjs", "generate-widgets.mjs", "generate-home.mjs"]) {
  if (fs.existsSync(path.join(HERE, file))) await import(`./${file}`);
}
const wanted = process.argv.slice(2);
for (const [name, fn] of Object.entries(sections)) if (!wanted.length || wanted.includes(name)) await fn();
