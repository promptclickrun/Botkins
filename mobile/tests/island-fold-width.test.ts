import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// A folded turn's receipt pill ("Worked 24m 14s · 290 steps · 2 helpers finished · 1 failed") hugs its
// line, but must never run past the chat's width on a phone: the pill is capped at the row and its
// line shrinks and ends in "…".
test("the folded receipt pill can't overrun the chat's width", () => {
  const src = readFileSync(join(__dirname, "../src/features/chat/Island.tsx"), "utf8");
  const at = src.indexOf('accessibilityHint="Shows every step"');
  assert.ok(at > 0, "the folded receipt is still in Island.tsx");
  const folded = src.slice(src.lastIndexOf("<Tap", at), at + 1500);
  const tap = /accessibilityHint="Shows every step"[^>]*style=\{\{([^}]*)\}\}/.exec(folded)?.[1] ?? "";
  assert.match(tap, /alignSelf: "flex-start"/);
  assert.match(tap, /maxWidth: "100%"/, "the tap target is capped at the row");
  const pill = /ref=\{head\}[^>]*style=\{\{([^}]*)\}\}/.exec(folded)?.[1] ?? "";
  assert.match(pill, /maxWidth: "100%"/, "the pill is capped at the row");
  const line = /<T variant="footnote" color="muted" numberOfLines=\{1\} style=\{\{([^}]*)\}\}>\s*\{line\}/.exec(folded)?.[1] ?? "";
  assert.match(line, /flexShrink: 1/, "the line shrinks instead of pushing the pill wider");
  assert.match(line, /minWidth: 0/);
});
