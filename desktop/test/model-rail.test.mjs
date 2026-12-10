import test from "node:test";
import assert from "node:assert/strict";
import { railFilter, railProviders, railStep } from "../src/modelRail.ts";

const names = { anthropic: "Anthropic", openai: "OpenAI" };
const nameOf = (id) => names[id] ?? id;

test("the rail lists each provider once, in the catalog's order, with its friendly name", () => {
  const models = [
    { id: "a", provider: "openai" },
    { id: "b", provider: "anthropic", providerName: "Claude" },
    { id: "c", provider: "openai" },
    { id: "d" },
  ];
  assert.deepEqual(railProviders(models, nameOf), [
    { provider: "openai", name: "OpenAI" },
    { provider: "anthropic", name: "Claude" },
    { provider: "", name: "" },
  ]);
});

test("a provider picked on the rail shows only its models, never under a search", () => {
  const groups = [{ provider: "openai" }, { provider: "anthropic" }];
  assert.deepEqual(railFilter(groups, undefined, false), { groups, only: false });
  assert.deepEqual(railFilter(groups, "anthropic", false), { groups: [groups[1]], only: true });
  // A search spans every provider.
  assert.deepEqual(railFilter(groups, "anthropic", true), { groups, only: false });
  // A provider that left the catalog falls back to all of them.
  assert.deepEqual(railFilter(groups, "gone", false), { groups, only: false });
});

test("the arrow keys move along the rail and stop at its ends", () => {
  assert.equal(railStep(0, 3, "ArrowDown"), 1);
  assert.equal(railStep(2, 3, "ArrowDown"), 2);
  assert.equal(railStep(1, 3, "ArrowUp"), 0);
  assert.equal(railStep(0, 3, "ArrowUp"), 0);
  assert.equal(railStep(1, 3, "Home"), 0);
  assert.equal(railStep(0, 3, "End"), 2);
  assert.equal(railStep(1, 3, "Enter"), -1);
});
