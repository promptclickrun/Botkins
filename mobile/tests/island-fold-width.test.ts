import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// A finished turn's done chip ("Worked 24m 14s · 290 steps · 2 helpers finished · 1 failed") hugs its
// line, but must never run past the chat's width on a phone: the chip is capped at the row and its
// line shrinks and ends in "…".
test("the done chip can't overrun the chat's width", () => {
  const src = readFileSync(join(__dirname, "../src/features/chat/IslandChip.tsx"), "utf8");
  const tap = /<Tap onPress=\{onPress\}[^>]*style=\{\{([^}]*)\}\}/.exec(src)?.[1] ?? "";
  assert.match(tap, /alignSelf: "flex-start"/);
  assert.match(tap, /maxWidth: "100%"/, "the tap target is capped at the row");
  const chip = /onLayout=\{onBox\} style=\{\{([^}]*)\}\}/.exec(src)?.[1] ?? "";
  assert.match(chip, /maxWidth: "100%"/, "the chip is capped at the row");
  const roll = /<View style=\{\{ height: 20, overflow: "hidden"([^}]*)\}\}>/.exec(src)?.[1] ?? "";
  assert.match(roll, /flexShrink: 1/, "the line shrinks instead of pushing the chip wider");
  assert.match(roll, /minWidth: 0/);
  assert.match(src, /way === "out" \? \{[^}]*\} : \{ maxWidth: "100%" \}/, "the shown words are capped at their box");
  assert.match(src, /numberOfLines=\{1\}/, "and end in an ellipsis");
});
