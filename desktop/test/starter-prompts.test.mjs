// Shared empty-chat starter prompts, warm greeting lines, and name chips (src/shared/starterPrompts.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { STARTERS } from "../desktop/starters.mjs";
import {
  GENERIC_SUGGESTED_NAMES,
  helloLine,
  starterPrompts,
  suggestedNamesForStarter,
} from "../src/shared/starterPrompts.ts";

test("starterPrompts returns 3 tailored prompts for every built-in starter id", () => {
  const seen = new Set();
  for (const s of STARTERS) {
    const prompts = starterPrompts({ name: "Juniper", role: "Assistant", starter: s.id });
    assert.equal(prompts.length, 3, s.id + " returns 3 prompts");
    for (const p of prompts) assert.ok(p.trim().length > 8, s.id + ": non-empty prompt");
    seen.add(prompts.join("|"));
  }
  assert.equal(seen.size, STARTERS.length, "each starter preset gets its own set of prompts");
});

test("starterPrompts falls back to role and instruction keywords, then generic prompts", () => {
  const coder = starterPrompts({ name: "Patch", role: "Software engineer" });
  assert.equal(coder.length, 3);
  assert.match(coder[0], /code/i);

  const researcher = starterPrompts({ name: "Scout", role: "Research analyst" });
  assert.equal(researcher.length, 3);
  assert.match(researcher[0], /research/i);

  const writer = starterPrompts({ name: "Wren", role: "Copy editor" });
  assert.equal(writer.length, 3);
  assert.match(writer[0], /paragraph/i);

  // Generic role ignores instructions so an everyday helper gets everyday prompts.
  const helper = starterPrompts({ name: "Pip", role: "Everyday helper", instructions: "Helps with software debugging" });
  assert.deepEqual(helper, [
    "Help me plan my week",
    "Break a big task into small steps",
    "Draft a short email for me",
  ]);

  assert.equal(starterPrompts(undefined).length, 3);
});

test("helloLine returns one friendly sentence tailored by starter or role", () => {
  assert.equal(
    helloLine({ name: "Juniper", role: "Trip Planner", starter: "trip-planner" }),
    "Hi, I'm Juniper. Ask me anything about your trips, stays, or itineraries.",
  );
  assert.match(helloLine({ name: "Patch", role: "Developer" }), /^Hi, I'm Patch\. Ask me anything about your code/);
  assert.equal(helloLine({ name: "Nova", role: "Everyday helper" }), "Hi, I'm Nova. What would you like to work on first?");
  assert.equal(helloLine(undefined), "Hi there. What would you like to work on first?");
  for (const s of STARTERS) {
    const line = helloLine({ name: s.name, role: s.role, starter: s.id });
    assert.ok(line.startsWith(`Hi, I'm ${s.name}.`), s.id);
    assert.ok(!line.includes("\u2014"), s.id + ": no em-dash");
  }
});

test("suggestedNamesForStarter returns 3-4 names for each starter and generic names otherwise", () => {
  for (const s of STARTERS) {
    const names = suggestedNamesForStarter(s.id);
    assert.ok(names.length >= 3 && names.length <= 4, s.id);
  }
  assert.deepEqual(suggestedNamesForStarter(undefined), GENERIC_SUGGESTED_NAMES);
  assert.deepEqual(suggestedNamesForStarter("unknown"), GENERIC_SUGGESTED_NAMES);
});
