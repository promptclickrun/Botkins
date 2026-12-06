// Empty-chat starter prompts and greeting lines (src/features/chat/starterPrompts.ts, re-exporting
// desktop/src/shared/starterPrompts.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { STARTERS } from "../link-host/starters.mjs";
import {
  GENERIC_SUGGESTED_NAMES,
  helloLine,
  starterPrompts,
  suggestedNamesForStarter,
} from "../src/features/chat/starterPrompts";

test("phone re-exports the desktop shared module", () => {
  const reexport = readFileSync(new URL("../src/features/chat/starterPrompts.ts", import.meta.url), "utf8");
  assert.match(reexport, /export \* from "\.\.\/\.\.\/\.\.\/\.\.\/desktop\/src\/shared\/starterPrompts"/);
});

test("starterPrompts returns 3 tailored prompts per starter, role regex, and generic fallback", () => {
  for (const s of STARTERS) {
    const prompts = starterPrompts({ name: "Juniper", role: s.role, starter: s.id });
    assert.equal(prompts.length, 3, s.id);
  }
  assert.match(starterPrompts({ name: "Patch", role: "Software engineer" })[0], /code/i);
  assert.match(starterPrompts({ name: "Scout", role: "Researcher" })[0], /research/i);
  assert.match(starterPrompts({ name: "Wren", role: "Blog editor" })[0], /paragraph/i);
  assert.deepEqual(starterPrompts({ name: "Pip", role: "General helper" }), [
    "Help me plan my week",
    "Break a big task into small steps",
    "Draft a short email for me",
  ]);
});

test("helloLine writes one friendly sentence without em-dashes", () => {
  assert.equal(
    helloLine({ name: "Juniper", role: "Trip Planner", starter: "trip-planner" }),
    "Hi, I'm Juniper. Ask me anything about your trips, stays, or itineraries.",
  );
  assert.equal(helloLine({ name: "Sunny", role: "Helper" }), "Hi, I'm Sunny. What would you like to work on first?");
  assert.equal(helloLine(null), "Hi there. What would you like to work on first?");
});

test("suggestedNamesForStarter returns name chips for starters and generic defaults", () => {
  for (const s of STARTERS) {
    const names = suggestedNamesForStarter(s.id);
    assert.ok(names.length >= 3 && names.length <= 4, s.id);
  }
  assert.deepEqual(suggestedNamesForStarter(undefined), GENERIC_SUGGESTED_NAMES);
});
