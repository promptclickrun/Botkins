// Cost 2 to 4: the FinOps report (desktop/usage.mjs), /cost (costText and Workspace.costCommand),
// the usage_report tool's policy (desktop/usage-tool.mjs), and the shared panel math that the
// desktop and the phone draw with (src/shared/costMeter.ts). One set of numbers everywhere.
import test from "node:test";
import assert from "node:assert/strict";
import { chatUsage, costText, groupKey, savingTips, usageFilters, usageReport, usageTurns, withoutSamples } from "../desktop/usage.mjs";
import { usageAnswer, ownerTurn, usageTools } from "../desktop/usage-tool.mjs";
import { addRequest, Pricer, parseRateTable, requestRow } from "../desktop/pricing/index.mjs";
import { familyForTool } from "../desktop/tool-policy.mjs";
import { resolvePrompt } from "../desktop/providers/commands.mjs";
import { desktopCommands } from "../desktop/providers/copilot/commands.mjs";
import { RESERVED_COMMANDS } from "../desktop/script-commands.mjs";

const { chatCost, chatLine, deltaText, kindRow, runningApi, tokensShort, usd } = await import("../src/shared/costMeter.ts");

const now = Date.UTC(2026, 11, 5, 12);
const DAY = 86_400_000;
const run = (id, chatId, usage, extra = {}) => ({ id, chatId, time: now - (extra.ago ?? 1000), finished: now - (extra.ago ?? 1000) + 5000, status: "Completed", title: id, model: extra.model ?? { model: "claude-opus-5-5", provider: "claude", harness: "botkins" }, usage });
const u = (extra) => ({ input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0, model: "claude-opus-5-5", apiCost: 0.1, priced: true, billing: "plan", apiParts: { input: 0.04, cacheRead: 0.02, cacheWrite: 0, output: 0.04 }, cacheSaved: 0.03, requestCount: 3, ...extra });
const state = {
  settings: {},
  bots: [{ id: "alfie", name: "Alfie" }, { id: "glory", name: "Glory" }],
  chats: [
    { id: "a1", botId: "alfie", title: "Release", messages: [] },
    { id: "a2", botId: "alfie", title: "Triage", messages: [] },
    { id: "g1", botId: "glory", title: "Watch face", messages: [] },
    { id: "empty", botId: "glory", title: "Nothing yet", messages: [] },
  ],
  runs: [
    // Alfie on Opus: a good cache.
    ...[1, 2, 3].map((i) => run("a1-" + i, "a1", u({ input: 500, cacheRead: 9500 }), { ago: i * 60_000 })),
    // Glory on Opus: a poor cache and a dearer turn.
    ...[1, 2, 3].map((i) => run("g1-" + i, "g1", u({ input: 6000, cacheRead: 4000, apiCost: 0.3, cacheSaved: 0.01 }), { ago: i * 60_000 + 5000 })),
    // A fast turn, a metered key, Copilot credits, an unpriced model, and a turn from before pricing.
    run("fast", "a2", u({ speed: "fast", apiCost: 0.2 }), { ago: 2 * DAY }),
    run("key", "a2", u({ model: "kimi-k3", billing: "api", apiCost: 0.05, cost: 0.05 }), { ago: 3 * DAY, model: { model: "kimi-k3", provider: "openrouter", harness: "botkins" } }),
    run("credits", "a2", u({ model: "gemini-4-neon", billing: "credits", apiCost: 0.04, aiCredits: 4.1, cost: 0.041 }), { ago: 8 * DAY, model: { model: "gemini-4-neon", provider: "copilot", harness: "copilot" } }),
    run("mystery", "a2", u({ model: "mystery-9", priced: false, apiCost: undefined, billing: "api" }), { ago: 9 * DAY, model: { model: "mystery-9", provider: "openrouter", harness: "botkins" } }),
    run("old", "a2", { input: 100, output: 10, model: "gpt-5" }, { ago: 10 * DAY, model: { model: "gpt-5", provider: "codex" } }),
    // A long-context request.
    run("long", "g1", u({ longContext: 1, longContextCost: 1.2, apiCost: 1.5 }), { ago: 40 * DAY }),
    // Still working: never counted.
    { id: "live", chatId: "a1", time: now - 10, status: "Working", usage: u() },
  ],
};

test("where to save: tool definitions sent in full with every request are named, with their size", async () => {
  const heavy = (id, tokens, ago, loading = "always") => ({ ...run(id, "a1", u(), { ago }), toolLoading: loading, toolSchema: { tools: 229, chars: tokens * 4, tokens, loading } });
  const tipOf = (runs) => usageReport({ ...state, runs }, { days: 1, now, timeZone: "UTC" }).tips.find((each) => /Tool definitions/.test(each.text));
  // Three heavy turns, a small one with every tool loaded and an older one on demand: only the heavy ones are counted.
  const tip = tipOf([heavy("h1", 53_444, 1000), heavy("h2", 53_444, 2000), heavy("h3", 51_000, 3000), heavy("h4", 900, 4000), heavy("h5", 11_000, 5000, "deferred")]);
  assert.ok(tip, "three turns that sent every tool");
  // The same kind as other long prompts, so a phone or computer from before this tip shows it under a title it knows.
  assert.equal(tip.kind, "long");
  assert.equal(tip.text, "Tool definitions took about 53k tokens of each request in 3 turns (229 tools, all loaded up front). With Tool loading on Deferred (Settings › General › Harness), extra tools load only when a bot searches for them.");
  // Loaded on demand, or small, or too few turns to say: no tip.
  assert.equal(tipOf([heavy("l1", 11_000, 1000, "deferred"), heavy("l2", 11_000, 2000, "deferred"), heavy("l3", 11_000, 3000, "deferred")]), undefined);
  assert.equal(tipOf([heavy("s1", 9_000, 1000), heavy("s2", 9_000, 2000), heavy("s3", 9_000, 3000)]), undefined);
  assert.equal(tipOf([heavy("f1", 53_444, 1000), heavy("f2", 53_444, 2000), heavy("f3", 900, 3000)]), undefined, "two heavy turns and a small one are not three");
  // The person has switched since: the newest turn loads on demand, so there is nothing left to tell.
  assert.equal(tipOf([heavy("n0", 11_000, 500, "deferred"), heavy("n1", 53_444, 1000), heavy("n2", 53_444, 2000), heavy("n3", 51_000, 3000)]), undefined);
  // Each computer has its own setting: in a report of several computers the tip says whose it is.
  const { mergeUsageReports } = await import("../src/shared/usageView.ts");
  const a = usageReport({ ...state, runs: [heavy("h1", 53_444, 1000), heavy("h2", 53_444, 2000), heavy("h3", 51_000, 3000)] }, { days: 1, now, timeZone: "UTC" });
  const b = usageReport({ ...state, runs: [heavy("l1", 11_000, 1000, "deferred")] }, { days: 1, now, timeZone: "UTC" });
  const merged = mergeUsageReports([{ hostId: "a", hostName: "Mac Studio", isPrimary: true, report: a }, { hostId: "b", hostName: "Cloud", report: b }]);
  assert.match(merged.tips.find((each) => /Tool definitions/.test(each.text)).text, /^Mac Studio: Tool definitions took about 53k tokens/);
});

// ── The report ────────────────────────────────────────────────────────────────────────────────
test("ranges and groups: today, 7, 30 and 90 days, by day, week or month, every group present", () => {
  const today = usageReport(state, { days: 1, now, timeZone: "UTC" });
  assert.equal(today.totals.turns, 6);
  assert.equal(today.byGroup.length, 1);
  const month = usageReport(state, { days: 90, now, timeZone: "UTC", group: "month" });
  assert.deepEqual(month.byGroup.map((g) => g.key), ["2026-09", "2026-10", "2026-11", "2026-12"]);
  assert.equal(month.byGroup.reduce((sum, g) => sum + g.turns, 0), month.totals.turns);
  const weeks = usageReport(state, { days: 30, now, timeZone: "UTC", group: "week" });
  assert.ok(weeks.byGroup.every((g) => new Date(g.key + "T12:00:00Z").getUTCDay() === 1), "weeks start on Monday");
  assert.equal(groupKey("2026-12-05", "week"), "2026-11-30");
  assert.throws(() => usageReport(state, { days: 14, now }), /today, 7, 30 or 90/);
  assert.throws(() => usageReport(state, { days: 7, now, group: "year" }), /day, week or month/);
});

test("billing kinds stay apart; the API price is the one figure across them", () => {
  const r = usageReport(state, { days: 30, now, timeZone: "UTC" });
  const b = r.totals.billing;
  assert.equal(b.plan.turns, 7);
  assert.equal(b.plan.cost, 0, "a plan charges nothing");
  assert.equal(b.api.turns, 2);
  assert.equal(b.api.cost, 0.05, "the unpriced metered turn adds no spend");
  assert.equal(b.credits.aiCredits, 4.1);
  assert.equal(b.unknown.turns, 1, "a turn from before billing kinds");
  // The total API price counts priced turns only: never the unpriced or the pre-pricing one.
  assert.equal(r.totals.apiPriced, 9);
  assert.equal(Math.round(r.totals.apiCost * 1000) / 1000, Math.round((0.3 + 0.9 + 0.2 + 0.05 + 0.04) * 1000) / 1000);
  // Filters narrow every part.
  const key = usageReport(state, { days: 30, now, timeZone: "UTC", billing: "api" });
  assert.equal(key.totals.turns, 2);
  assert.deepEqual(Object.keys(key.totals.billing), ["api"]);
  assert.equal(usageReport(state, { days: 30, now, timeZone: "UTC", botId: "glory" }).totals.turns, 3);
  assert.equal(usageReport(state, { days: 30, now, timeZone: "UTC", chatId: "a2" }).totals.turns, 5);
  assert.throws(() => usageFilters({ billing: "free" }), /plan, api, credits, local or unknown/);
});

test("per-bot cost per turn, fast share per model, top chats", () => {
  const r = usageReport(state, { days: 90, now, timeZone: "UTC" });
  const glory = r.byBot.find((b) => b.botId === "glory");
  assert.equal(Math.round((glory.apiCost / glory.apiPriced) * 1000) / 1000, Math.round((2.4 / 4) * 1000) / 1000);
  const opus = r.byModel.find((m) => m.model === "claude-opus-5-5");
  assert.equal(opus.fastTurns, 1);
  assert.equal(opus.fastApiCost, 0.2);
  assert.deepEqual(r.topChats.map((c) => c.chatId), ["g1", "a1", "a2"]);
  assert.equal(r.topChats[0].botName, "Glory");
  assert.ok(r.topChats.length <= 10);
  assert.equal(r.totals.longContext, 1);
  assert.equal(r.totals.unpriced, 1);
});

test("where to save: rule-based tips, each with its numbers, in a steady order", () => {
  const r = usageReport(state, { days: 90, now, timeZone: "UTC" });
  const kinds = r.tips.map((tip) => tip.kind);
  assert.deepEqual(kinds, ["cache", "fast", "long", "unpriced"]);
  const cache = r.tips[0];
  assert.equal(cache.botId, "glory");
  assert.match(cache.text, /^Glory's turns on claude-opus-5-5 cost \d+% more per turn than Alfie's \(\$[\d.]+ against \$[\d.]+\)\. Its cache hit rate is \d+%, against \d+% for Alfie\./);
  assert.match(r.tips[1].text, /Fast mode made up \d+% of claude-opus-5-5 turns \(1 of \d+\) and \d+% of their API price \(\$0\.20\)\./);
  assert.match(r.tips[2].text, /^1 request went over a long-context price tier, at \$1\.20 API price\./);
  assert.match(r.tips[3].text, /^1 turn of 1 model \(mystery-9\) have no known price/);
  // The same input gives the same tips.
  assert.deepEqual(usageReport(state, { days: 90, now, timeZone: "UTC" }).tips, r.tips);
  // No pair of bots on one model: no cache tip.
  assert.deepEqual(savingTips({ byBotModel: [], byModel: [], totals: { longContext: 0 } }), []);
});

test("the per-turn ledger and one chat's breakdown", () => {
  const turns = usageTurns(state, { chatId: "a2", limit: 2 });
  assert.deepEqual(turns.map((t) => t.runId), ["fast", "key"]);
  assert.equal(turns[0].speed, "fast");
  assert.equal(turns[0].requests, 3);
  const mystery = usageTurns(state, { chatId: "a2", limit: 10 }).find((t) => t.runId === "mystery");
  assert.equal(mystery.apiCost, null, "unpriced is null, never 0");
  const chat = chatUsage(state, "a1");
  assert.equal(chat.totals.turns, 3, "the working turn is left out");
  assert.equal(chat.latest.runId, "a1-1");
  assert.equal(chatUsage(state, "nope"), null);
});

// ── /cost ─────────────────────────────────────────────────────────────────────────────────────
test("/cost: this turn and this chat, the turns, the workspace; unpriced, mixed billing and an empty chat", () => {
  const plain = costText(state, { chatId: "a1", now, timeZone: "UTC" });
  assert.match(plain, /^This turn · claude-opus-5-5 · Plan: 10k in · 100 out · 95% cached · \$0\.10 API · 3 requests\./);
  assert.match(plain, /\nThis chat · 3 turns: 30k in \(95% cached\) · 300 out · \$0\.30 API price\./);
  assert.match(plain, /\nBilling: Plan: 3 turns · \$0\.30 API price · covered by the plan/);
  const mixed = costText(state, { chatId: "a2", now, timeZone: "UTC" });
  assert.match(mixed, /By billing \(never added together\):/);
  assert.match(mixed, /  API key: 2 turns · \$0\.050 API price · \$0\.050 billed/);
  assert.match(mixed, /  Copilot credits: 1 turn · \$0\.040 API price · 4\.1 credits \(\$0\.041\)/);
  assert.match(mixed, /\(3 of 5 turns priced\)/);
  assert.match(costText(state, { chatId: "empty", now }), /No finished turns in this chat yet/);
  const turns = costText(state, { chatId: "a2", form: "turns", now });
  assert.match(turns, /^The last 5 turns of this chat, newest first:\n5\. claude-opus-5-5 · Plan · .* \$0\.20 API ⚡/);
  assert.match(turns, /mystery-9 · API key · .* – API/);
  const week = costText(state, { chatId: "a1", form: "week", now, timeZone: "UTC" });
  assert.match(week, /^The last 7 days, every chat: 8 turns\.\nAPI price of all turns: \$1\.45\.\n/);
  assert.match(week, /\n  Plan: 7 turns · \$1\.40 API price · covered by the plan\n  API key: 1 turn · \$0\.050 API price · \$0\.050 billed\nTop bots: Glory \$0\.90, Alfie \$0\.55\.$/);
  assert.match(costText(state, { form: "month", now, timeZone: "UTC" }), /\(9 of 11 turns priced\)[\s\S]*\n  Not recorded: 1 turn · – API price\n/);
  assert.match(costText(state, { form: "day", now, timeZone: "UTC" }), /^Today, every chat: 6 turns\./);
  assert.throws(() => costText(state, { chatId: "a1", form: "year" }), /Use \/cost, \/cost turns/);
});

test("/cost is in both command tables, during a turn, and stays reserved", async () => {
  assert.ok(RESERVED_COMMANDS.has("cost"));
  assert.ok(desktopCommands.some(([name]) => name === "cost"));
  const session = { inventory: async () => (await import("../desktop/providers/commands.mjs")).buildInventory({ name: "Test" }) };
  const { choices } = await session.inventory();
  const cost = choices.find((c) => c.command === "cost");
  assert.equal(cost.duringTurn, true);
  assert.equal(cost.hint, "[turns|day|week|month]");
  assert.equal((await resolvePrompt(session, "/cost", {}, {}, {})).kind, "text");
});

// ── usage_report ──────────────────────────────────────────────────────────────────────────────
test("usage_report: own chat and bot always; another bot and the workspace only in the owner's own chat", () => {
  const glory = state.bots[1];
  const mine = state.chats[2];
  const turn = { bot: glory, chat: mine, run: { id: "r" }, owner: false };
  assert.equal(usageAnswer(state, turn, { scope: "chat" }).totals.turns, 4);
  assert.equal(usageAnswer(state, turn, { scope: "turn" }).turn.runId, "g1-1");
  assert.equal(usageAnswer(state, turn, { scope: "bot", days: 90 }).report.totals.turns, 4);
  assert.equal(usageAnswer(state, turn, { scope: "chat", chatId: "empty" }).totals.turns, 0, "another chat of the same bot");
  assert.throws(() => usageAnswer(state, turn, { scope: "workspace" }), /only in the owner's own chat/);
  assert.throws(() => usageAnswer(state, turn, { scope: "bot", botId: "alfie" }), /only in the owner's own chat/);
  assert.throws(() => usageAnswer(state, turn, { scope: "chat", chatId: "a1" }), /only in the owner's own chat/);
  const owner = { ...turn, owner: true };
  assert.equal(usageAnswer(state, owner, { scope: "workspace", days: 7, group: "week" }).report.group, "week");
  assert.equal(usageAnswer(state, owner, { scope: "bot", botId: "alfie", days: 90 }).report.totals.turns, 8);
  assert.throws(() => usageAnswer(state, owner, { scope: "everything" }), /turn, chat, bot, workspace or job/);
  assert.throws(() => usageAnswer(state, owner, { scope: "bot", days: 3 }), /1, 7, 30 or 90/);
  // The JSON is the command line's: a report is usageReport's, a chat is chatUsage's.
  // less the samples behind each median, which only merging reports from several computers needs.
  assert.deepEqual(usageAnswer(state, owner, { scope: "workspace", days: 30 }).report, withoutSamples(usageReport(state, { days: 30, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })));
});

test("usage_report: who counts as the owner, its family and that it's read-only", () => {
  const chat = { id: "c", messages: [{ role: "user", text: "hi" }] };
  assert.equal(ownerTurn(chat, { id: "r" }, {}), true);
  assert.equal(ownerTurn({ ...chat, messages: [{ role: "user", text: "hi", author: { memberId: "m1" } }] }, { id: "r" }, {}), false, "a member's turn");
  assert.equal(ownerTurn(chat, { id: "r", scheduleId: 3 }, {}), false, "a routine");
  assert.equal(ownerTurn(chat, { id: "r", taskId: "t" }, {}), false, "a task");
  assert.equal(ownerTurn({ ...chat, channel: { kind: "slack" } }, { id: "r" }, {}), false, "a channel");
  assert.equal(ownerTurn({ ...chat, helper: true }, { id: "r" }, {}), false, "a helper");
  assert.equal(ownerTurn(chat, { id: "r" }, {}, { chatPeople: () => ({ invited: ["m1"] }) }), false, "shared owner chat");
  assert.throws(
    () => usageAnswer(state, { bot: state.bots[0], chat: state.chats[0], run: { id: "r" }, owner: false, external: true }, { scope: "bot" }),
    /owner's own chat/,
    "external caller cannot read bot-wide report with private chats",
  );
  assert.throws(
    () => usageAnswer(state, { bot: state.bots[0], chat: state.chats[0], run: { id: "r" }, owner: false, external: true }, { scope: "chat", chatId: "a2" }),
    /owner's own chat/,
    "external caller cannot read another chat of same bot",
  );
  assert.equal(familyForTool("usage_report"), "usage");
  const [tool] = usageTools({ state, closing: false }, state.bots[0], state.chats[0], { id: "r" }, {});
  assert.equal(tool.name, "usage_report");
  assert.equal(tool.family, "usage");
  assert.deepEqual(usageTools({ state }, state.bots[0], state.chats[0], null, {}), []);
});

// ── The shared panel math ─────────────────────────────────────────────────────────────────────
test("costMeter: chat totals by billing kind, delta, sparkline, split, saved; old runs are – never $0", () => {
  const runs = state.runs.filter((r) => r.chatId === "a2");
  const cost = chatCost(runs);
  assert.equal(cost.turns, 5);
  assert.equal(cost.billing, "mixed");
  assert.deepEqual(cost.byBilling.map((k) => k.billing), ["api", "credits", "plan", "unknown"]);
  assert.equal(kindRow(cost.byBilling[0]).value, "$0.050");
  assert.equal(kindRow(cost.byBilling[1]).value, "4.1 credits · $0.041");
  assert.equal(kindRow(cost.byBilling.at(-1)).value, "–");
  assert.equal(cost.apiPriced, 3);
  assert.equal(cost.points.length, 5);
  assert.equal(cost.points.at(-1).current, true);
  assert.equal(cost.points.find((p) => p.id === "fast").fast, true);
  assert.equal(cost.points.find((p) => p.id === "old").apiCost, null);
  assert.equal(cost.points.find((p) => p.id === "fast").share, 1);
  // The same panel numbers as /cost and the report.
  assert.equal(cost.apiCost, chatUsage(state, "a2").totals.apiCost);
  const plan = chatCost(state.runs.filter((r) => r.chatId === "a1"));
  assert.equal(plan.billing, "plan");
  assert.equal(plan.cacheHitRate, 0.95);
  assert.equal(Math.round(plan.saved * 100) / 100, 0.09);
  assert.deepEqual(Object.values(plan.split).map((v) => Math.round(v * 100)), [40, 20, 0, 40]);
  assert.equal(plan.delta, 0);
  assert.equal(deltaText(-0.12), "↓ 12% vs avg");
  assert.equal(deltaText(0.4), "↑ 40% vs avg");
  assert.equal(deltaText(0.01), "about avg");
  assert.equal(chatCost([]).billing, null);
  // A chat of only old runs has no price at all.
  const old = chatCost([state.runs.find((r) => r.id === "old")]);
  assert.equal(old.apiPriced, 0);
  assert.equal(old.latestApi, null);
  assert.equal(usd(old.latestApi), "–");
  // includeWorking includes an in-progress turn that already has usage (so the context panel mirrors Main chat on a brand-new thread mid-turn).
  const liveOnly = [state.runs.find((r) => r.id === "live")];
  assert.equal(chatCost(liveOnly).turns, 0);
  const withLive = chatCost(liveOnly, { includeWorking: true });
  assert.equal(withLive.turns, 1);
  assert.equal(withLive.apiPriced, 1);
  assert.equal(withLive.apiCost, 0.1);
  assert.equal(withLive.latest?.id, "live");
});

test("costMeter: the line under a reply, by billing kind and setting", () => {
  const running = runningApi(state.runs.filter((r) => r.chatId === "a2"));
  const byId = (id) => state.runs.find((r) => r.id === id);
  assert.equal(chatLine(byId("fast"), "cost", running.get("fast")), "10k in · 100 out · 90% cached · $0.20 API · chat $0.29");
  assert.equal(chatLine(byId("fast"), "tokens"), "10k in · 100 out · 90% cached");
  assert.equal(chatLine(byId("credits"), "cost"), "10k in · 100 out · 90% cached · 4.1 credits");
  assert.equal(chatLine(byId("key"), "cost"), "10k in · 100 out · 90% cached · $0.050");
  assert.equal(chatLine(byId("old"), "cost"), "100 in · 10 out · – API");
  assert.equal(chatLine({ id: "x", time: 0, status: "Working", usage: u() }, "cost"), null);
  assert.equal(running.get("old"), null, "nothing priced yet");
  assert.equal(tokensShort(1_620_000), "1.62M");
  assert.equal(tokensShort(80_400), "80.4k");
  assert.equal(usd(212.4), "$212");
});

// ── The engine's per-part split ───────────────────────────────────────────────────────────────
test("each request records where its price went, what the cache saved and a long-context tier", () => {
  const table = parseRateTable({ "big-model": { input_cost_per_token: 1e-6, output_cost_per_token: 4e-6, cache_read_input_token_cost: 1e-7, input_cost_per_token_above_200k_tokens: 2e-6, output_cost_per_token_above_200k_tokens: 8e-6 } });
  const price = new Pricer({ table });
  const usage = {};
  addRequest(usage, requestRow({ model: "big-model", inputTokens: 1000, cacheReadTokens: 10_000, outputTokens: 100 }, price));
  addRequest(usage, requestRow({ model: "big-model", inputTokens: 250_000, outputTokens: 100 }, price));
  assert.equal(usage.requestCount, 2);
  assert.equal(usage.longContext, 1);
  assert.equal(usage.longContextCost, 250_000 * 2e-6 + 100 * 8e-6);
  assert.equal(usage.cacheSaved, 10_000 * (1e-6 - 1e-7));
  assert.equal(Math.round((usage.apiParts.input + usage.apiParts.cacheRead + usage.apiParts.output) * 1e9), Math.round(usage.apiCost * 1e9));
  // Parts are kept on the run, never on the compact rows.
  assert.deepEqual(Object.keys(usage.requests[0]).sort(), ["cacheRead", "cacheWrite", "cost", "input", "model", "output"]);
  // An unpriced request adds no parts.
  const none = {};
  addRequest(none, requestRow({ model: "nope", inputTokens: 5 }, price));
  assert.equal(none.apiParts, undefined);
  assert.equal(none.requestCount, 1);
});
