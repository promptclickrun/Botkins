// The cost meter on the phone: the shared math (desktop/src/shared/costMeter.ts, re-exported at
// src/features/chat/costMeter.ts) gives the same panel and line as the computer; the usage line's two
// settings sync with the computer's chatDisplay; and the demo computer answers the cost reports
// ("usage-cost-v2") through the link, while a member is refused them.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatCost, chatLine, kindRow, runningApi, usd, type CostRun } from "../src/features/chat/costMeter";
import { chatCost as viaContextMath } from "../src/features/chat/contextMath";
import { billingMetrics, checkOverride, groupBars, groupLabel, hasCost, modelCostRows, type Report } from "../src/features/usage/view";
import { chatDisplayField, cleanChatDisplay, DEFAULT_CHAT_DISPLAY } from "../link-host/settings-sync.mjs";
import { remoteArgs } from "../link-host/methods.mjs";
import { authorize } from "../link-host/team.mjs";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";

const u = (extra: Partial<NonNullable<CostRun["usage"]>> = {}) => ({ input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0, apiCost: 0.1, priced: true, billing: "plan" as const, apiParts: { input: 0.04, cacheRead: 0.02, cacheWrite: 0, output: 0.04 }, cacheSaved: 0.03, ...extra });
const run = (id: string, time: number, usage?: CostRun["usage"], status = "Completed"): CostRun => ({ id, time, status, usage });

test("the phone's panel math is the computer's: one module, re-exported", () => {
  assert.equal(viaContextMath, chatCost);
  const runs = [run("a", 1, u()), run("b", 2, u({ apiCost: 0.2, speed: "fast" })), run("old", 0, { input: 10, output: 1 }), run("live", 3, u(), "Working")];
  const cost = chatCost(runs);
  assert.equal(cost.turns, 3, "the working turn is left out by default");
  const liveCost = chatCost(runs, { includeWorking: true });
  assert.equal(liveCost.turns, 4, "includeWorking includes the active turn's live usage");
  assert.equal(liveCost.latest?.id, "live");
  assert.equal(cost.billing, "mixed");
  assert.equal(Math.round(cost.apiCost * 100) / 100, 0.3);
  assert.equal(cost.apiPriced, 2);
  assert.deepEqual(cost.points.map((p) => p.id), ["old", "a", "b"]);
  assert.equal(cost.points[0].apiCost, null, "an old run is –, never $0");
  assert.equal(cost.points[2].fast, true);
  assert.equal(kindRow(cost.byBilling.find((k) => k.billing === "unknown")!).value, "–");
  assert.equal(usd(null), "–");
});

test("the line under a reply, and the chat's running API price", () => {
  const runs = [run("a", 1, u()), run("b", 2, u({ billing: "credits", aiCredits: 4.1, cost: 0.041 })), run("c", 3, u({ billing: "api", cost: 0.04, apiCost: 0.04 }))];
  const running = runningApi(runs);
  assert.equal(chatLine(runs[0], "cost", running.get("a")), "10k in · 100 out · 90% cached · $0.10 API · chat $0.10");
  assert.equal(chatLine(runs[1], "cost", running.get("b")), "10k in · 100 out · 90% cached · 4.1 credits · chat $0.20");
  assert.equal(chatLine(runs[2], "cost", running.get("c")), "10k in · 100 out · 90% cached · $0.040 · chat $0.24");
  assert.equal(chatLine(runs[2], "tokens"), "10k in · 100 out · 90% cached");
});

test("the usage line's settings: off by default, tokens or cost, and synced with the computer", () => {
  assert.equal(DEFAULT_CHAT_DISPLAY.usageLine, false);
  assert.equal(DEFAULT_CHAT_DISPLAY.usageLineShows, "cost");
  assert.deepEqual(chatDisplayField({ usageLine: true, usageLineShows: "tokens" }), { ...DEFAULT_CHAT_DISPLAY, usageLine: true, usageLineShows: "tokens" });
  assert.throws(() => chatDisplayField({ usageLine: "yes" }), /on or off/);
  assert.throws(() => chatDisplayField({ usageLineShows: "dollars" }), /tokens or cost/);
  assert.deepEqual(cleanChatDisplay({ usageLine: true, usageLineShows: "nope" }), { usageLine: true });
});

test("the Usage page's shared view: billing figures apart, groups, unpriced models and overrides", () => {
  const kind = (turns: number, apiCost: number, extra = {}) => ({ turns, apiCost, apiPriced: turns, cost: 0, priced: 0, aiCredits: 0, ...extra });
  const totals = { turns: 10, input: 0, output: 0, cacheRead: 0, cost: 0.5, priced: 2, cacheHitRate: 0.9, apiCost: 3, apiPriced: 8, cacheSaved: 6, billing: { plan: kind(6, 2), api: kind(2, 0.5, { cost: 0.5, priced: 2 }), credits: kind(2, 0.5, { cost: 0.4, priced: 2, aiCredits: 40 }) } };
  const report = { days: 7, totals, byDay: [], byBot: [], byModel: [{ ...totals, model: "m", provider: "claude", billing: { plan: kind(6, 2) } }, { ...totals, model: "x", apiPriced: 0, apiCost: 0 }], group: "week", byGroup: [{ ...totals, key: "2026-11-30" }] } as unknown as Report;
  assert.ok(hasCost(report));
  assert.deepEqual(billingMetrics(report).map((m) => [m.label, m.value]), [["API price of all turns", "$3.00"], ["Billed on API keys", "$0.50"], ["Copilot credits", "40"], ["Covered by plans", "$2.00"], ["Cache hit rate", "90%"]]);
  assert.equal(billingMetrics(report)[0].note, "8 of 10 turns priced");
  assert.equal(groupBars(report)[0].label, "Week of Nov 30");
  assert.equal(groupLabel("2026-12", "month"), "Dec 2026");
  assert.deepEqual([modelCostRows(report).rows.length, modelCostRows(report).unpriced], [1, 1]);
  assert.ok(!hasCost({ ...report, totals: { ...totals, apiCost: undefined, billing: undefined } } as unknown as Report), "an older computer has none of it");
  assert.deepEqual(checkOverride({ model: " my-llama ", input: "1", output: "2", cacheRead: "" }), { model: "my-llama", prices: { input: 1, output: 2 } });
  assert.equal(checkOverride({ model: "m", input: "1", output: "" }), "Give the output price per 1M tokens.");
  assert.equal(checkOverride({ model: "m", input: "-1", output: "2" }), "The input price is a number from 0 to 100000.");
});

test("the cost calls' arguments, and only the owner may make them", () => {
  assert.deepEqual(remoteArgs("usage", [1, { group: "month", billing: "plan" }]), [1, { group: "month", billing: "plan" }]);
  assert.deepEqual(remoteArgs("usage", [7, { harness: "botkins" }]), [7, { harness: "botkins" }], "an older phone's shape still works");
  assert.throws(() => remoteArgs("usage", [7, { group: "year" }]), /day, week or month/);
  assert.deepEqual(remoteArgs("usageTurns", [{ chatId: "c1", limit: 5 }]), [{ chatId: "c1", limit: 5 }]);
  assert.throws(() => remoteArgs("usageTurns", [{ limit: 501 }]), /1 to 500/);
  assert.deepEqual(remoteArgs("chatUsage", ["c1"]), ["c1"]);
  assert.deepEqual(remoteArgs("usagePrices", ["opus"]), ["opus"]);
  const team = { members: [{ id: "m1", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", perms: { agents: ["view", "chat"] } }] };
  for (const method of ["usageTurns", "chatUsage", "usagePrices"]) {
    assert.equal(authorize({ kind: "owner" }, team, method, []), "");
    assert.equal(authorize({ kind: "member", memberId: "m1" }, team, method, []), "Only the owner can do that.");
  }
});

test("the demo computer answers the cost reports over the link", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-cost-"));
  const backend = new MockBackend({ speed: 0.05 });
  const host = new LinkHost({ relay: false, dir, port: 0, backend, extraHosts: ["127.0.0.1"] });
  await host.setEnabled(true);
  const fetcher = fetch as unknown as FetchLike;
  const pairing = await pair(fetcher, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Phone", platform: "ios" });
  const parts: Record<string, any> = {};
  const client = new LinkClient(pairing, { fetch: fetcher, onParts: (p) => Object.assign(parts, p), onState: () => {} });
  t.after(async () => {
    client.stop();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  client.start();
  const deadline = Date.now() + 5000;
  while (!parts.meta && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.ok(parts.meta?.capabilities?.includes("usage-cost-v2"));
  const report = (await client.call("usage", 7, { group: "week" })) as Record<string, any>;
  assert.equal(report.group, "week");
  assert.ok(report.totals.billing.plan && report.totals.billing.credits);
  assert.ok(report.tips.length > 0 && report.topChats.length > 0);
  const prices = (await client.call("usagePrices", "claude-fable-5-2")) as Record<string, any>;
  assert.equal(prices.price.input, 3);
  await client.call("setPreferences", { pricing: { overrides: { "my-llama": { input: 1, output: 2 } } }, modelMeter: "on" });
  const after = (await client.call("usagePrices", "my-llama")) as Record<string, any>;
  assert.equal(after.price.override, true);
  await assert.rejects(client.call("setPreferences", { modelMeter: "sometimes" }), /auto, on or off/);
});
