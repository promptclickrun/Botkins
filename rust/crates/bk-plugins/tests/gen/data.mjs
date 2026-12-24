// The list of words the app ships: written to data/ for the crate to hold.
//   node tests/generate.mjs data
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { here, mod, only } from "./lib.mjs";

if (only === "data") {
  const T = await mod("agent-templates-first-party.mjs");
  const data = join(here, "../data");
  mkdirSync(data, { recursive: true });
  writeFileSync(
    join(data, "first-party-templates.json"),
    JSON.stringify({ marketplace: T.FIRST_PARTY_MARKETPLACE, newerHeads: T.NEWER_HEADS, starterHeads: T.STARTER_HEADS, templates: T.bundledTemplates() }, null, 0) + "\n",
  );
}
