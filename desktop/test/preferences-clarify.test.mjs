import test from "node:test";
import assert from "node:assert/strict";
import { clarificationMessage, clarificationPrompts } from "../desktop/preferences.mjs";

test("approve-all drops the stock ask prompts but keeps 'changes' and the person's own situations", () => {
  const settings = { clarify: ["missing", "choices", "changes"], clarificationInstructions: "Before spending money." };
  const normal = clarificationMessage(settings);
  assert.ok(normal.includes(clarificationPrompts.missing));
  const away = clarificationMessage(settings, { autonomous: true });
  assert.ok(!away.includes(clarificationPrompts.missing));
  assert.ok(!away.includes(clarificationPrompts.choices));
  assert.ok(away.includes(clarificationPrompts.changes));
  assert.ok(away.includes("Before spending money."));
  assert.equal(clarificationMessage({ clarify: ["missing"], clarificationInstructions: "" }, { autonomous: true }), "");
});
