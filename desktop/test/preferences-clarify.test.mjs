import test from "node:test";
import assert from "node:assert/strict";
import { clarificationMessage, clarificationPrompts } from "../desktop/preferences.mjs";

test("Approve all keeps the person's outbound exceptions in the agent prompt", () => {
  const clarificationInstructions = "Ask before emailing anyone outside my household.";
  const message = clarificationMessage({ clarify: [], clarificationInstructions }, { autonomous: true });
  assert.ok(message.includes(clarificationInstructions));
  assert.match(message, /ask_user/);
  assert.match(message, /ask_person/);
});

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
