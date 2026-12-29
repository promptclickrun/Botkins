// Regenerate the list of public examples already seen during development.
// Retain equality checks only. Neither public source text nor answers belong
// in the release registration.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import logs from "./loghub.json" with { type: "json" };
import { fingerprint } from "./provenance.mjs";
import { collectCases, plan } from "./transfer.mjs";
import { digest } from "./workloads.mjs";

const [prompts, references, root] = process.argv.slice(2);
const lookup = await collectCases(prompts, references);
const exposed = new Set([await fingerprint(prompts), await fingerprint(references)]);
for (const row of plan()) {
  if (row.arm !== "original" || row.mode === "multipart") continue;
  const questions = lookup(row).map(({ question }) => question);
  for (const value of [...questions, questions]) exposed.add(digest(value));
}
for (const [name, hash] of Object.entries(logs)) {
  if (name === "LICENSE") continue;
  const file = join(root, name);
  assert.equal(await fingerprint(file), hash, "different public log");
  exposed.add(hash);
  exposed.add(digest(await readFile(file, "utf8")));
}
process.stdout.write([...exposed].sort().join("\n") + "\n");
