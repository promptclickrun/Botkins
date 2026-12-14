import assert from "node:assert/strict";
import { test } from "node:test";
import { routeUnifiedCall } from "../../desktop/desktop/unified-hosts.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { canonicalRecipeJson } from "../link-host/a2ui-recipe.mjs";
import { routeMobileCall, scopeId } from "../src/state/unified";

test("Card Studio never routes by usage or sends scoped bot IDs to another computer", () => {
  const phone = { primaryId: "one", poolIds: ["one", "two"], settingsHostId: "two" };
  const desktop = { availableHostIds: phone.poolIds, settingsHost: "two" };
  const usage = scopeId("one", "note");
  const method = "chat.confirmRecipeWorkflow";
  const args = [scopeId("one", "chat"), "x".repeat(32), true];
  const plain = ["chat", ...args.slice(1)];
  assert.deepEqual(routeMobileCall(method, args, phone), { kind: "single", hostId: "one", args: plain });
  assert.deepEqual(routeUnifiedCall(method, args, desktop), { kind: "remote", name: method, hostId: "one", args: plain });
  for (const name of ["market.recipeDraftPreview", "market.recipeDraftExport", "market.recipeDraftInstall"]) {
    const args = name.endsWith("Install") ? ["token", { usage, botIds: [scopeId("two", "a")] }] : ["item"];
    const expected = name.endsWith("Install") ? ["token", { usage, botIds: ["a"] }] : args;
    assert.deepEqual(routeMobileCall(name, args, phone), { kind: "single", hostId: "two", args: expected });
    assert.deepEqual(routeUnifiedCall(name, args, desktop), { kind: "remote", name, hostId: "two", args: expected });
  }
  const wrong = ["token", { botIds: [scopeId("one", "b")] }];
  assert.equal(routeMobileCall("market.recipeDraftInstall", wrong, phone).kind, "unavailable");
  assert.equal(routeUnifiedCall("market.recipeDraftInstall", wrong, desktop).kind, "unavailable");
});

test("the demo computer can review, install and export a private copy", async () => {
  const demo = new MockBackend();
  const owner = { principal: { kind: "owner" } };
  assert.ok(demo.capabilities.includes("a2ui-recipe-drafts-v1"));
  await assert.rejects(demo.call("market.recipeDraftExport", ["botkins/daily-brief"], { principal: { kind: "member", memberId: "m" } }), /owner/i);
  const source = await demo.call("market.recipeDraftExport", ["botkins/daily-brief"], owner);
  assert.equal(demo.demoRecipeTokens.size, 0);
  const preview = await demo.call("market.recipePreview", ["botkins/daily-brief", {clientCatalogVersion:3}], owner);
  assert.equal(canonicalRecipeJson(preview.recipe), canonicalRecipeJson(source));
  const review = await demo.call("market.recipeDraftPreview", [JSON.stringify(source)], owner);
  const result = await demo.call("market.recipeDraftInstall", [review.reviewToken, {}], owner);
  assert.equal(result.id, "local/daily-brief");
  const list = await demo.call("market.recipeList", [], owner);
  assert.ok(list.recipes.some((row: { id: string; installed: boolean }) => row.id === result.id && row.installed));
  assert.deepEqual(await demo.call("market.recipeDraftExport", [result.id], owner), review.envelope);
  await assert.rejects(demo.call("market.recipeDraftInstall", [review.reviewToken, {}], owner));
});
