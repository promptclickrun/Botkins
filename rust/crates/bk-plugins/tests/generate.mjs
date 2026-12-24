// What the JavaScript host answers, for tests/golden.rs.
//   node tests/generate.mjs            writes every file of tests/golden/
//   node tests/generate.mjs reading    writes only that one
// The real modules are imported by relative path and run on made-up inputs; their answers, refusals
// included, are kept word for word.
import { only } from "./gen/lib.mjs";

const parts = ["reading", "data", "skills", "zipping", "card", "scripts", "runtime", "hooks", "hooktools", "catalog", "plugins", "skillscatalog"];
for (const part of parts) if (!only || only === part || !parts.includes(only)) await import("./gen/" + part + ".mjs");
