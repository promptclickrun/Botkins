// Usage reports, the ledger, /cost and the CSV.
import {
  billingOfRun, cacheHitRate, chatUsage, costText, decisionLine, firstPromptTokens, groupKey, harnessLabel, harnessOf, hourKey, dayKey, jobUsage, modelOf, outcomeOf, percentileSorted, rangeBuckets, rangeField,
  runApiCost, runContextBreakdown, runCost, savingTips, sourceOf, toolSchemaTokens, usageCsv, usageFilters, usageReport, usageTurns,
} from "../../../../../desktop/desktop/usage.mjs";
import { play } from "./run.mjs";

const H = 3_600_000;
const DAY = 24 * H;
const now = Date.UTC(2026, 11, 5, 12);
const clean = (value) => JSON.parse(JSON.stringify(value));

const run = (id, chatId, usage, extra = {}) => ({
  id, chatId, time: now - (extra.ago ?? 1000), finished: now - (extra.ago ?? 1000) + 5000, status: "Completed", title: id,
  model: extra.model ?? { model: "claude-opus-5-5", provider: "claude", harness: "botkins" }, usage, ...(extra.more ?? {}),
});
const u = (extra) => ({ input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0, model: "claude-opus-5-5", apiCost: 0.1, priced: true, billing: "plan", apiParts: { input: 0.04, cacheRead: 0.02, cacheWrite: 0, output: 0.04 }, cacheSaved: 0.03, requestCount: 3, ...extra });

// The cost-finops workspace: two bots on one model with different caches, a fast turn, a metered key, credits, an unpriced model.
const finops = {
  settings: {},
  bots: [{ id: "alfie", name: "Alfie" }, { id: "glory", name: "Glory" }],
  chats: [
    { id: "a1", botId: "alfie", title: "Release", messages: [] }, { id: "a2", botId: "alfie", title: "Triage", messages: [] },
    { id: "g1", botId: "glory", title: "Watch face", messages: [] }, { id: "empty", botId: "glory", title: "Nothing yet", messages: [] },
  ],
  runs: [
    ...[1, 2, 3].map((i) => run("a1-" + i, "a1", u({ input: 500, cacheRead: 9500 }), { ago: i * 60_000 })),
    ...[1, 2, 3].map((i) => run("g1-" + i, "g1", u({ input: 6000, cacheRead: 4000, apiCost: 0.3, cacheSaved: 0.01 }), { ago: i * 60_000 + 5000 })),
    run("fast", "a2", u({ speed: "fast", apiCost: 0.2 }), { ago: 2 * DAY }),
    run("key", "a2", u({ model: "kimi-k3", billing: "api", apiCost: 0.05, cost: 0.05 }), { ago: 3 * DAY, model: { model: "kimi-k3", provider: "openrouter", harness: "botkins" } }),
    run("credits", "a2", u({ model: "gemini-4-neon", billing: "credits", apiCost: 0.04, aiCredits: 4.1, cost: 0.041 }), { ago: 8 * DAY, model: { model: "gemini-4-neon", provider: "copilot", harness: "copilot" } }),
    run("mystery", "a2", u({ model: "mystery-9", priced: false, apiCost: undefined, billing: "api" }), { ago: 9 * DAY, model: { model: "mystery-9", provider: "openrouter", harness: "botkins" } }),
    run("old", "a2", { input: 100, output: 10, model: "gpt-5" }, { ago: 10 * DAY, model: { model: "gpt-5", provider: "codex" } }),
    run("long", "g1", u({ longContext: 1, longContextCost: 1.2, apiCost: 1.5 }), { ago: 40 * DAY }),
    { id: "live", chatId: "a1", time: now - 10, status: "Working", usage: u() },
  ],
};

// A messier one: every source and outcome, workers, context, first-token times, deleted chats and bots, decision calls.
const ctx = (system, tools, subagents, conversation) => ({ contextBreakdown: { system, tools, subagents, conversation } });
const messy = {
  bots: [{ id: "pip", name: "Pip" }, { id: "max", name: "Max" }, { id: "zed", name: "Zed" }],
  chats: [{ id: "c1", botId: "pip", title: "One" }, { id: "c2", botId: "max", title: "Two" }, { id: "c3", botId: "max", title: "Three" }, { id: "c4", botId: "", title: "" }],
  runs: [
    run("m1", "c1", u({ input: 800, cacheWrite: 100, workers: { api: { apiCost: 0.02, cost: 0.02 }, credits: { apiCost: 0.01, cost: 0.011, priced: false } }, apiCost: 0.15 }), { ago: 1 * H, more: { ...ctx(2000, 3000, 100, 9000), firstTokenMs: 840.4, usedTools: ["a", "b"], toolSchema: { tools: 30, tokens: 25000, loading: "always" } } }),
    run("m2", "c1", u({ cacheWrite: 50, requests: [{ model: "claude-opus-5-5", input: 700, cacheRead: 100, cacheWrite: 0 }, { model: "x", agent: "w", input: 5 }] }), { ago: 2 * H, more: { ...ctx(1000, 1000, 0, 5000), firstTokenMs: 1200, ending: "stopped", upkeep: true, usedTools: [] } }),
    run("m3", "c2", u({ model: "opus", requests: [{ model: "claude-opus-5.5", input: 10 }], requestCount: 1 }), { ago: 3 * H, model: { model: "opus", provider: "claude", harness: "claude" }, more: { ending: "failed", scheduleId: 0, firstTokenMs: 90 } }),
    run("m4", "c2", u({ billing: "api", cost: 0.4, apiCost: 0.4 }), { ago: 5 * H, model: { model: "gpt-6.2-sol", provider: "openai", harness: "pi" }, more: { status: "Stopped by you", taskId: "t1", firstTokenMs: 400, toolSchema: { tools: 30, tokens: 30000, loading: "always" } } }),
    run("m5", "c3", { input: 40, output: 4, cost: 0.02, aiCredits: 2, model: "gpt-6" }, { ago: 7 * H, model: { model: "gpt-6", provider: "copilot" }, more: { status: "Interrupted", workflowRunId: "w1", trigger: "scheduled" } }),
    run("m6", "gone", u({ billing: "local", cost: 0 }), { ago: 9 * H, model: { model: "llama-3.1-8b", provider: "ollama", harness: "opencode" }, more: { botId: "zed", status: "Needs you", detail: "Asked to stop", panelId: "p1", ...ctx(10, 20, 30, 40) } }),
    run("m7", "c4", u({ speed: "fast", speedModel: "x", longContext: 2, longContextCost: 0.5 }), { ago: 26 * H, model: { model: "claude-sonnet-5-5", provider: "claude", harness: "botkins" }, more: { taskReviewId: "r", firstTokenMs: 0 } }),
    run("m8", "", { input: 5, output: 5 }, { ago: 30 * H, model: { model: "grok-5", provider: "grok", harness: "grok" }, more: { botId: "max" } }),
    run("m9", "c1", { input: 1, output: 1 }, { ago: 50 * H, model: { model: "legacy-model", harness: "standard" } }),
    run("m10", "c1", u({ cacheWrite: 10, apiCost: 0.5, input: 100 }), { ago: 70 * H, model: { model: "claude-opus-5-5", provider: "claude", harness: "next" }, more: { ...ctx(1, 1, 1, 1), toolSchema: { tools: 30, tokens: 24000, loading: "always" }, toolLoading: "always" } }),
    run("m11", "c1", u({ cacheWrite: 10, apiCost: 0.5, input: 100 }), { ago: 71 * H, more: { toolSchema: { tools: 28, tokens: 22000 }, toolLoading: "always" } }),
    run("m12", "c2", u({ cacheWrite: 400, cacheRead: 100, input: 100, apiCost: 0.9 }), { ago: 100 * H, more: { firstTokenMs: 2000 } }),
    run("m13", "c3", u({ cacheWrite: 400, cacheRead: 100, input: 100, apiCost: 0.9 }), { ago: 101 * H, more: { firstTokenMs: 3000 } }),
    run("m14", "c3", u({ cacheWrite: 400, cacheRead: 100, input: 100, apiCost: 0.9 }), { ago: 102 * H }),
    { id: "wk", chatId: "c1", time: now - 5, status: "Working", usage: u() },
    { id: "nousage", chatId: "c1", time: now - 6, status: "Completed", title: "bare" },
    { id: "future", chatId: "c1", time: now + 5 * H, status: "Completed", usage: u() },
  ],
  decisionCalls: [
    { id: "dc_1", at: now - 2 * H, kind: "route", surface: "coordinator", provider: "openrouter", model: "tiny", input: 300, output: 5, apiCost: 0.0001, priced: true, billing: "api", cost: 0.0002, avoided: { tokens: 6300, apiCost: 0.05, basis: "baseline", samples: 0 }, savedTokens: 5995, savedUsd: 0.0499, botId: "pip" },
    { id: "dc_2", at: now - 3 * H, kind: "router", surface: "router", provider: "openrouter", model: "tiny", input: 100, output: 2, apiCost: null, priced: false, billing: "api", avoided: { tokens: 0, routedTokens: 5000, apiCost: null, basis: "router", samples: 0 }, routedTokens: 5000, savedTokens: 0, savedUsd: -0.01, keptPlan: 1, healthSkipped: 2, job: "j1" },
    { id: "dc_3", at: now - 4 * H, kind: "router", surface: "router", apiCost: 0, priced: true, keptPlan: 2, keptOnTimeout: 1, healthFallbacks: 1, avoided: { tokens: 10, routedTokens: 3000, apiCost: null, basis: "router", samples: 0 }, routedTokens: 3000, savedTokens: 10, savedUsd: 0.2 },
    { id: "dc_4", at: now - 5 * H, kind: "wake", surface: "coordinator", provider: "ollama", model: "local", input: 10, output: 1, apiCost: 0, priced: true, billing: "local", botId: "max" },
    { id: "dc_5", at: now - 6 * H, kind: "workflow", surface: "workflow", provider: "openrouter", model: "tiny", input: 10, output: 1, apiCost: 0.001, priced: true, billing: "api", avoided: { tokens: 100, apiCost: 0.01, basis: "observed", samples: 4, model: "m" }, savedTokens: 89, savedUsd: 0.009 },
    { id: "dc_6", at: now - 7 * H, kind: "computer", surface: "computer", provider: "openrouter", model: "tiny", input: 10, output: 1, apiCost: 0.001, priced: true, billing: "api", avoided: { tokens: 1, apiCost: null, basis: "baseline", samples: 0 }, savedTokens: 0, savedUsd: null },
    { id: "dc_7", at: now - 40 * DAY, kind: "test", surface: "coordinator", model: "old", input: 1, output: 1, apiCost: 0.001, priced: true },
  ],
};

const tipRuns = (specs) => specs.map(([id, tokens, ago, loading = "always"]) => ({ ...run(id, "a1", u(), { ago }), toolLoading: loading, toolSchema: { tools: 229, tokens, loading } }));
const day = { days: 1, now, timeZone: "UTC" };

// What a report says in short: the narrowing, the totals' headline numbers and the names of its rows.
const brief = (out) => ({
  botId: out.botId, chatId: out.chatId, billing: out.billing, harness: out.harness,
  turns: out.totals.turns, input: out.totals.input, output: out.totals.output, cost: out.totals.cost, apiCost: out.totals.apiCost, kinds: Object.keys(out.totals.billing),
  harnesses: out.byHarness.map((row) => [row.harness, row.turns]), models: out.byModel.map((row) => [row.model, row.provider, row.turns]), bots: out.byBot.map((row) => [row.botId, row.name, row.turns]),
  picker: [out.harnesses.map((h) => h.id), out.bots.map((b) => b.id)], decisions: out.decisions?.calls, days: out.byDay.map((d) => d.turns).join(","),
});

function report(state, options = {}, pick) {
  const { cacheSummary, ...rest } = options;
  const given = { ...rest };
  if (cacheSummary) given.cacheWindows = { usageSummary: () => ({ ...cacheSummary, byChat: new Map(cacheSummary.byChat) }) };
  const out = usageReport(state, given);
  if (!pick) return out;
  if (pick[0] === "@brief") return brief(out);
  return Object.fromEntries(pick.map((key) => [key, out[key]]));
}
const asRuns = (list) => list;

const table = {
  state: (s) => clean(s),
  report: (s, options, pick) => report(s, options, pick),
  tips: (s, options) => report(s, options, ["tips"]),
  chatUsage: (s, id, options) => chatUsage(s, id, options),
  usageTurns: (s, options) => usageTurns(s, options),
  jobUsage: (s, job) => jobUsage(s, job),
  costText: (s, options) => costText(s, options),
  csv: (s, options) => usageCsv(s, options),
  decisionLine: (s, options) => {
    const out = usageReport(s, options);
    return out.decisions ? decisionLine(out.decisions) : null;
  },
  rangeField: (range, at) => rangeField(range, at),
  rangeBuckets: (from, to, zone) => {
    const { unit, keys } = rangeBuckets(from, to, zone);
    return { unit, keys };
  },
  groupKey: (date, group) => groupKey(date, group),
  dayKey: (t, zone) => dayKey(t, zone),
  hourKey: (t, zone) => hourKey(t, zone),
  filters: (options) => usageFilters(options),
  harnessLabels: (ids) => ids.map((id) => harnessLabel(id)),
  percentile: (list, p) => percentileSorted(list, p),
  hitRate: (list) => list.map((each) => cacheHitRate(each)),
  // [cost, api cost, billing, outcome, source, context, first prompt, schema tokens, model, harness]
  runs: (specs) => specs.map(([usage, model, more]) => ({ id: "x", chatId: "c", time: 1000, status: "Completed", ...(model !== undefined && { model }), ...(usage !== undefined && { usage }), ...more })).map((each) => [runCost(each) ?? null, runApiCost(each) ?? null, billingOfRun(each), outcomeOf(each), sourceOf(each), runContextBreakdown(each), firstPromptTokens(each), toolSchemaTokens(each), modelOf(each), harnessOf(each)]),
  savingTips: (input) => savingTips(input),
};

const call = (name, ...args) => ({ call: name, args });

export async function steps() {
  const list = [];
  const keep = (id, s) => list.push({ call: "state", id, args: [s] });
  const s = (id) => ({ $obj: id });
  keep("finops", finops);
  keep("messy", messy);
  keep("empty", { bots: [], chats: [], runs: [] });
  keep("range", {
    bots: [{ id: "b", name: "Pip" }], chats: [{ id: "c", botId: "b", title: "One" }],
    runs: [["a", 0.5], ["b", 2], ["c", 5, "claude"], ["d", 30], ["e", 240]].map(([id, hours, harness = "botkins"]) => ({ id, chatId: "c", title: id, status: "Completed", time: Date.UTC(2026, 11, 5, 15, 30) - hours * H, finished: Date.UTC(2026, 11, 5, 15, 30) - hours * H + 20_000, model: { model: "m", harness }, usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0 } })),
  });

  // The report, whole, for the cost-finops workspace and the messy one, in UTC and elsewhere.
  list.push(call("report", s("finops"), { days: 7, now, timeZone: "UTC" }));
  list.push(call("report", s("messy"), { days: 7, now, timeZone: "UTC" }, ["days", "totals", "byModel", "decisions"]));
  list.push(call("report", s("messy"), { days: 30, now, timeZone: "America/New_York", group: "week" }, ["days", "group", "byGroup", "totals", "context", "byChatContext"]));
  // Parts of the rest.
  for (const [days, zone, group] of [[1, "UTC", "day"], [7, "Asia/Tokyo", "week"], [30, "Pacific/Auckland", "month"]]) {
    const pick = days === 1 ? ["byGroup", "byDay", "byHour"] : zone === "Pacific/Auckland" ? ["byGroup", "byHour"] : zone === "Asia/Tokyo" ? ["byGroup", "byDay"] : ["byGroup"];
    list.push(call("report", s("messy"), { days, now, timeZone: zone, group }, pick));
  }
  list.push(call("report", s("finops"), { days: 30, now, timeZone: "UTC", group: "month" }, ["byGroup", "topChats", "tips", "byBot", "bySource"]));
  // Filters.
  for (const filters of [{ harness: "claude" }, { harness: "next" }, { harness: "standard" }, { harness: "unknown" }, { botId: "max" }, { chatId: "c2" }, { billing: "api" }, { billing: "unknown" }, { harness: "botkins", billing: "plan", botId: "pip" }, { botId: "zed" }, { chatId: "nope" }]) {
    list.push(call("report", s("messy"), { days: 7, now, timeZone: "UTC", ...filters }, ["@brief"]));
  }
  for (const filters of [{ harness: "claude" }, { billing: "credits" }]) list.push(call("report", s("finops"), { days: 30, now, timeZone: "UTC", ...filters }, ["@brief"]));
  // Custom ranges.
  const at = Date.UTC(2026, 11, 5, 15, 30);
  for (const range of [{ from: at - H, to: at }, { from: at - 6 * H, to: at }, { from: at - 50 * H, to: at + 5 * DAY }, { from: at - 30 * DAY, to: at }]) {
    const long = range.to - range.from > 10 * DAY;
    list.push(call("report", s("range"), { range, now: at, timeZone: "UTC" }, long ? ["days", "range", "bucket"] : range.to - range.from === 6 * H ? ["days", "range", "bucket", "byDay", "byHarness", "byGroup"] : ["days", "range", "bucket", "byDay", "byGroup"]));
  }
  list.push(call("report", s("range"), { range: { from: at - 6 * H, to: at }, harness: "claude", now: at, timeZone: "UTC" }, ["totals", "harness"]));
  // (An hourly range grouped by week is a RangeError in the JavaScript, "Invalid time value"; it is not replayed.)
  list.push(call("report", s("range"), { range: { from: at - 6 * H, to: at }, group: "month", now: at, timeZone: "UTC" }, ["byGroup"]));
  list.push(call("report", s("messy"), { range: { from: now - 12 * H, to: now }, now, timeZone: "UTC" }, ["@brief"]));
  // What a report refuses.
  for (const bad of [{ days: 3 }, { days: 0 }, { days: "7" }, { group: "year" }, { harness: "x".repeat(65) }, { botId: "b".repeat(201) }, { chatId: "c".repeat(201) }, { billing: "free" }, { range: { from: at, to: at - H } }, { range: { from: at - 60_000, to: at } }, { range: { from: at - 91 * DAY, to: at } }, { range: { from: at + DAY, to: at + 2 * DAY } }, { range: { from: "x", to: at } }, { range: [] }, { range: 5 }, { harness: 5 }]) {
    list.push(call("report", s("messy"), { days: 7, now, timeZone: "UTC", ...bad }, ["totals"]));
  }
  for (const empty of [{ harness: "" }, { harness: null }, { botId: "" }, { billing: null }, { range: null }, { range: undefined }]) list.push(call("report", s("messy"), { days: 1, now, timeZone: "UTC", ...empty }, ["group", "harness", "botId"]));
  // The cache of each chat.
  const cacheSummary = {
    coldMisses: 3, ttlMismatchSessions: 2,
    ttlMismatches: [{ chatId: "c1", title: "One", provider: "claude", model: "claude-opus-5-5", count: 2 }, { chatId: "c9", title: "Gone", provider: "claude", model: "m2", count: 1 }, { chatId: "x", title: "X", model: "m3", count: 1 }, { chatId: "y", title: "Y", model: "m4", count: 1 }],
    byChat: [["c1", { cache: { status: "warm", ttlObserved: "1h", expiresAt: now + 100000 }, coldMisses: 1, ttlMismatch: true, ttlMismatchCount: 2, requests: 4, breaks: 0 }], ["c9", { cache: { status: "cold" }, coldMisses: 2, ttlMismatch: false, ttlMismatchCount: 0 }]],
  };
  list.push(call("report", s("messy"), { days: 7, now, timeZone: "UTC", cacheSummary }, ["tips", "context", "byChatContext"]));
  list.push(call("report", s("messy"), { days: 7, now, timeZone: "UTC", cacheSummary: { coldMisses: 0, ttlMismatchSessions: 0, ttlMismatches: [], byChat: [] } }, ["tips", "context", "byChatContext"]));
  // The tips.
  const tipState = (runs) => ({ ...finops, runs });
  list.push({ call: "state", id: "heavy3", args: [tipState(tipRuns([["h1", 53444, 1000], ["h2", 53444, 2000], ["h3", 51000, 3000], ["h4", 900, 4000], ["h5", 11000, 5000, "deferred"]]))] });
  list.push({ call: "state", id: "light", args: [tipState(tipRuns([["l1", 11000, 1000, "deferred"], ["l2", 11000, 2000, "deferred"], ["l3", 11000, 3000, "deferred"]]))] });
  list.push({ call: "state", id: "two", args: [tipState(tipRuns([["f1", 53444, 1000], ["f2", 53444, 2000], ["f3", 900, 3000]]))] });
  list.push({ call: "state", id: "switched", args: [tipState(tipRuns([["n0", 11000, 500, "deferred"], ["n1", 53444, 1000], ["n2", 53444, 2000], ["n3", 51000, 3000]]))] });
  for (const id of ["heavy3", "light", "two", "switched"]) list.push(call("tips", s(id), day));
  list.push(call("tips", s("finops"), { days: 30, now, timeZone: "UTC" }));
  list.push(call("savingTips", { byBotModel: [], byModel: [], totals: { longContext: 1, longContextCost: 0.005 }, toolSchemas: [] }));
  list.push(call("savingTips", { byBotModel: [], byModel: [{ model: "a", turns: 1, fastTurns: 1, fastApiCost: 0, apiCost: 0, unpriced: 1 }, { model: "b", turns: 2, fastTurns: 0, unpriced: 1 }, { model: "c", turns: 1, unpriced: 2 }, { model: "d", turns: 1, unpriced: 1 }, { model: "e", turns: 1, unpriced: 1 }, { model: "f", turns: 1, unpriced: 1 }, { model: "g", turns: 1, unpriced: 1 }], totals: { longContext: 5, longContextCost: 123.456 }, toolSchemas: [] }));
  list.push(call("savingTips", { byBotModel: [{ model: "m", botId: "x", name: "X", turns: 4, apiPriced: 4, apiCost: 0, cacheHitRate: 0.1 }, { model: "m", botId: "y", name: "Y", turns: 4, apiPriced: 4, apiCost: 1, cacheHitRate: 0.9 }, { model: "n", botId: "p", name: "P", turns: 3, apiPriced: 3, apiCost: 300, cacheHitRate: 0.2 }, { model: "n", botId: "q", name: "Q", turns: 3, apiPriced: 3, apiCost: 90, cacheHitRate: 0.8 }, { model: "n", botId: "r", name: "R", turns: 3, apiPriced: 3, apiCost: 90, cacheHitRate: 0.8 }, { model: "o", botId: "p", name: "P", turns: 2, apiPriced: 2, apiCost: 1, cacheHitRate: 0.1 }, { model: "o", botId: "q", name: "Q", turns: 9, apiPriced: 0, apiCost: 1, cacheHitRate: 0.9 }], byModel: [], totals: {}, toolSchemas: [{ tools: 5, tokens: 30000, loading: "always", time: 3 }, { tools: 7, tokens: 40000, loading: "always", time: 2 }, { tools: 6, tokens: 50000, loading: "always", time: 1 }] }));

  // The ledger.
  for (const options of [{ limit: 2 }, { chatId: "c1", limit: 3 }, { botId: "max", limit: 2 }, { limit: 0, chatId: "c4" }, { limit: "3", botId: "zed" }, { limit: -4, chatId: "c3" }, { limit: 2.7, chatId: "c2" }, { chatId: "c".repeat(201) }]) list.push(call("usageTurns", s("messy"), options));
  list.push(call("usageTurns", s("finops"), { chatId: "a1", limit: 4 }));
  for (const [id, options] of [["c1", { limit: 2 }], ["c2", { limit: 1 }], ["c4", { limit: 1 }], ["gone", {}], ["a1", { limit: 2 }], ["empty", {}]]) list.push(call("chatUsage", s(id === "a1" || id === "empty" ? "finops" : "messy"), id, options));
  for (const job of ["j1", "nope", "", undefined, "m1"]) list.push(call("jobUsage", s("messy"), job));
  list.push({ call: "state", id: "job", args: [{
    bots: [], chats: [{ id: "c", botId: "b", title: "T" }],
    runs: [
      { id: "root", chatId: "c", time: 1000, status: "Completed", usage: u(), router: { level: 2, pattern: "judge", savedUsd: 0.5, workers: ["w1"], reason: "because", limit: "depth", fallback: "single", escalated: true, parent: "p" }, routerPolicy: { job: "root", depth: 0, level: 1 }, agents: [{ id: "a1", router: { level: 1 } }, { id: "a2" }], teamwork: [{ id: "t1", botId: "x", router: { pattern: "p" } }] },
      { id: "kid", chatId: "c", time: 2000, status: "Completed", usage: u({ billing: "api", cost: 0.1 }), router: { savedUsd: null }, routerPolicy: { job: "root", depth: 1 }, taskId: "t", pipelineStageId: "s1" },
      { id: "plain", chatId: "c", time: 3000, status: "Completed", routerPolicy: { job: "root" } },
    ],
    decisionCalls: [{ id: "d1", job: "root", input: 10, output: 2, apiCost: 0.001, savedUsd: -0.001, routedTokens: 0 }, { id: "d2", job: "root", input: 5, apiCost: 0.002, savedUsd: 0.3, routedTokens: 100 }, { id: "d3", job: "other", input: 1 }],
  }] });
  list.push(call("jobUsage", s("job"), "root"));
  list.push({ call: "state", id: "job2", args: [{ bots: [], chats: [], runs: [{ id: "r1", chatId: "c", time: 1, status: "Completed", usage: u(), router: { savedUsd: 0.25 }, routerPolicy: { job: "J" } }, { id: "r2", chatId: "c", time: 2, status: "Completed", usage: u(), routerPolicy: { job: "J" } }], decisionCalls: [{ id: "x", job: "J", savedUsd: 0.5, input: 2, output: 1, apiCost: 0.001 }] }] });
  list.push(call("jobUsage", s("job2"), "J"));

  // /cost.
  for (const form of ["", "turns", "day", "week", " Week ", "year", undefined]) list.push(call("costText", s("finops"), { chatId: "a1", runId: "a1-2", form, now, timeZone: "UTC" }));
  for (const form of ["", "turns", "week"]) list.push(call("costText", s("messy"), { chatId: "c1", runId: "nope", form, now, timeZone: "UTC" }));
  list.push(call("costText", s("finops"), { chatId: "a2", form: "turns", now, timeZone: "UTC" }));
  list.push(call("costText", s("finops"), { chatId: "empty", now, timeZone: "UTC" }));
  list.push(call("costText", s("finops"), { chatId: "nope", now, timeZone: "UTC" }));
  list.push(call("costText", s("empty"), { form: "week", now, timeZone: "UTC" }));
  list.push(call("costText", s("messy"), { chatId: "c2", runId: "m4", now, timeZone: "UTC" }));
  list.push(call("costText", s("messy"), { chatId: "c3", form: "", now, timeZone: "UTC" }));
  list.push(call("decisionLine", s("messy"), { days: 7, now, timeZone: "UTC" }));
  list.push(call("decisionLine", s("messy"), { days: 7, now, timeZone: "UTC", botId: "pip" }));
  list.push(call("decisionLine", s("messy"), { days: 90, now, timeZone: "UTC" }));

  // The CSV.
  for (const options of [{ days: 7 }, { days: 1 }, { days: 7, harness: "next" }, { range: { from: now - 12 * H, to: now } }, { days: 7, harness: "x".repeat(70) }, { range: { from: 5, to: 1 } }]) list.push(call("csv", s("messy"), { now, timeZone: "UTC", ...options }));
  list.push(call("csv", s("finops"), { days: 30, now, timeZone: "Europe/Berlin" }));
  list.push({ call: "state", id: "quotes", args: [{ bots: [{ id: "b", name: "=Pip, \"the bot\"" }], chats: [{ id: "c", botId: "b", title: "+Plus\nline" }], runs: [{ id: "q", chatId: "c", title: "@at 'x'", time: now - 1000, status: "-Done", model: { model: "m,1", provider: "p" }, usage: { input: "12", output: 3, cacheRead: null, durationMs: 5 } }, { id: "q2", chatId: "c", title: "\tTabbed\r", time: now - 2000, status: "Completed", upkeep: true, usage: { input: 1.5, output: 2e-7, billing: "plan", cost: 3 } }, { id: "q3", chatId: "c", time: now - 3000, status: "Completed", trigger: "scheduled" }] }] });
  list.push(call("csv", s("quotes"), { days: 1, now, timeZone: "UTC" }));

  // Ranges, keys, filters.
  const R = (from, to) => ({ from, to });
  for (const [range, when] of [[R(at - H, at), at], [R(at - H, at + DAY), at], [R(at, at - H), at], [R(at - 60_000, at), at], [R(at - 91 * DAY, at), at], [R(at + DAY, at + 2 * DAY), at], [R("x", at), at], [R(at - H + 0.5, at + 0.7), at], [R(String(at - H), String(at)), at], [R(null, at), at], [{}, at], [[], at], [null, at], ["x", at], [R(at - 90 * DAY - H, at), at], [R(at - 90 * DAY - H - 1, at), at], [R(at - 5 * 60_000, at), at]]) list.push(call("rangeField", range, when));
  for (const [from, to, zone] of [[at - 3 * H, at, "UTC"], [at - 2 * DAY, at, "UTC"], [at - 2 * DAY - 1, at, "UTC"], [at - 5 * DAY, at, "Asia/Kolkata"], [at - 5 * DAY, at, "America/New_York"], [Date.UTC(2026, 2, 7, 12), Date.UTC(2026, 2, 10, 12), "America/New_York"], [Date.UTC(2026, 9, 31, 12), Date.UTC(2026, 10, 4, 12), "Europe/Berlin"], [at - 30 * H, at, "Australia/Lord_Howe"]]) list.push(call("rangeBuckets", from, to, zone));
  for (const date of ["2026-12-05", "2026-12-07", "2026-12-06", "2026-01-01", "2024-02-29", "2026-12-05T10:00", "1969-12-31", "x"]) for (const group of ["day", "week", "month", "year"]) if (group !== "week" || /^\d{4}-\d\d-\d\d$/.test(date)) list.push(call("groupKey", date, group));
  for (const t of [0, at, Date.UTC(2026, 2, 8, 7, 30), Date.UTC(2026, 10, 1, 5, 59), Date.UTC(2026, 11, 31, 23, 59, 59), Date.UTC(1999, 11, 31, 23, 59)]) for (const zone of ["UTC", "America/New_York", "Asia/Kolkata", "Pacific/Chatham", "Pacific/Kiritimati"]) { list.push(call("dayKey", t, zone)); list.push(call("hourKey", t, zone)); }
  for (const options of [{}, { harness: "next" }, { harness: "standard" }, { harness: "Next" }, { harness: " botkins " }, { harness: "pi" }, { botId: "b" }, { chatId: "c" }, { billing: "plan" }, { billing: "none" }, { harness: "", botId: "", chatId: "", billing: "" }, { harness: null }, { harness: 5 }, { botId: 5 }, { billing: 5 }, { harness: "x".repeat(65) }, { harness: "x".repeat(64) }, { botId: "é".repeat(201) }]) list.push(call("filters", options));
  list.push(call("harnessLabels", ["botkins", "next", "standard", "legacy", "copilot", "pi", "claude", "codex", "opencode", "grok", "kiro", "antigravity", "fx", "unknown", "something-new", "", "Claude", "constructor"].filter((id) => id !== "constructor")));
  for (const p of [0, 50, 95, 100, 150, -5]) for (const sorted of [[], [7.4], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [1.5, 2.5]]) list.push(call("percentile", sorted, p));
  list.push(call("hitRate", [{}, { input: 100, cacheRead: 900 }, { input: 0, cacheRead: 0, cacheWrite: 0 }, { cacheRead: 5 }, { input: 1, cacheRead: 1, cacheWrite: 2 }, undefined, { input: 3 }]));

  // Single runs: what each says about itself.
  const R1 = (usage, model, more = {}) => [usage, model, more];
  list.push(call("runs", [
    R1({ cost: 0.5 }, { provider: "claude" }), R1({ cost: 0.5, billing: "plan" }), R1({ cost: 0.5, billing: "local" }), R1({ cost: 0.5, billing: "api" }, { provider: "openrouter" }), R1({ cost: 0.5, aiCredits: 5 }, { provider: "claude" }), R1({ cost: 0.5, aiCredits: 5 }, { provider: "copilot" }),
    R1({ cost: 0.5, aiCredits: 5 }), R1({ cost: 0.5 }, { provider: "copilot" }), R1({ cost: 0.5 }, { harness: "copilot" }), R1({ cost: 0.5, aiCredits: 1 }, { harness: "copilot" }), R1({ cost: "1" }), R1({}), R1(undefined), R1({ cost: 0 }),
    R1({ cost: 0.5, billing: "api", requestCount: 1 }, { provider: "openrouter", harness: "copilot" }), R1({ cost: 0.5, billing: "api", requestCount: 0 }, { provider: "openrouter", harness: "copilot" }), R1({ cost: 0.5, billing: "api" }, { provider: "openrouter", harness: "copilot" }),
    R1({ cost: 0.5, billing: "api", requestCount: 2 }, { provider: "copilot", harness: "copilot" }), R1({ cost: 0.5, billing: "credits", requestCount: 2 }, { provider: "openrouter", harness: "copilot" }), R1({ cost: 0.5, billing: "unknown", requestCount: 2 }, { harness: "copilot" }),
    R1({ apiCost: 0.2 }), R1({ apiCost: 0.2, priced: false }), R1({ apiCost: "0.2" }), R1({ apiCost: null }), R1({ billing: "credits" }), R1({ billing: 5 }), R1({ billing: "" }),
    R1({}, {}, { ending: "failed" }), R1({}, {}, { ending: "timed-out" }), R1({}, {}, { ending: "stopped" }), R1({}, {}, { status: "Stopped by user" }), R1({}, {}, { status: "Interrupted" }), R1({}, {}, { ending: "interrupted" }), R1({}, {}, { status: "Needs you", detail: "why" }), R1({}, {}, { status: "Needs you" }), R1({}, {}, { status: "Needs you", detail: { a: 1 } }), R1({}, {}, { status: "Needs you", detail: "" }),
    R1({}, {}, { upkeep: true }), R1({}, {}, { scheduleId: 0 }), R1({}, {}, { scheduleId: null }), R1({}, {}, { trigger: "scheduled" }), R1({}, {}, { taskId: "t" }), R1({}, {}, { taskReviewId: "r" }), R1({}, {}, { workflowRunId: "w" }), R1({}, {}, { panelId: "p" }), R1({}, {}, { upkeep: true, taskId: "t" }), R1({}, {}, { taskId: "" }), R1({}, {}, { trigger: "manual" }),
    R1({}, {}, { contextBreakdown: { system: 1.4, tools: 2.5, subagents: 0, conversation: 3 } }), R1({}, {}, { contextBreakdown: { system: 0, tools: 0, subagents: 0, conversation: 0 } }), R1({}, {}, { contextBreakdown: { system: 1, tools: 2, subagents: 3 } }), R1({}, {}, { contextBreakdown: { system: -1, tools: 2, subagents: 3, conversation: 4 } }), R1({}, {}, { contextBreakdown: { system: "1", tools: 2, subagents: 3, conversation: 4 } }), R1({}, {}, { contextBreakdown: [] }), R1({}, {}, { contextBreakdown: 4 }),
    R1({ requests: [{ input: 100, cacheRead: 50, cacheWrite: 10 }] }), R1({ requests: [{ input: 100, agent: "w" }, { input: 7 }] }), R1({ requests: [{ input: 100 }, { input: 7 }], requestCount: 5 }), R1({ requests: [{ input: 100 }], requestCount: 5 }), R1({ requests: [{ input: 100 }], requestCount: 1 }), R1({ requests: [{ input: 0 }] }), R1({ requests: [] }), R1({ requests: [null] }), R1({ requests: [{ agent: "w" }] }), R1({ requests: "x" }), R1({ requests: [{ input: "5", cacheRead: "x" }] }),
    R1({}, {}, { toolSchema: { tokens: 10 } }), R1({}, {}, { toolSchema: { tokens: -1 } }), R1({}, {}, { toolSchema: { tokens: "5" } }), R1({}, {}, { toolSchema: {} }), R1({}, {}, { toolSchema: { tokens: 0 } }),
    R1({ model: "opus" }), R1({ model: "claude/opus", requests: [{ model: "claude-opus-5.5" }] }), R1({ model: "opus", requests: [{ model: "claude-sonnet-5-5" }, { model: "opus" }, { model: "claude-opus-5-5", agent: "w" }] }), R1({ model: "opus", requests: [{ model: "claude-opus-4-8", agent: "" }] }), R1({}, { model: "claude-opus-5.5" }), R1({}, { model: "Claude-Haiku-4-5-20251001" }), R1({ model: "" }, { model: "m2" }), R1({}), R1({}, {}), R1({ model: "gpt-6" }, { model: "other" }), R1({ model: "opus" }, undefined, { }),
    R1({}, { harness: "next" }), R1({}, { harness: "standard" }), R1({}, { harness: "pi" }), R1({}, { harness: "" }), R1({}, { provider: "codex" }), R1({}, { provider: "grok" }), R1({}, { provider: "openrouter" }), R1({}, { provider: 5 }), R1({}, { provider: "" }), R1({}), R1({}, { provider: "fx" }), R1({}, { provider: "kiro", harness: 5 }), R1({}, { provider: "constructor" }),
  ]));
  return play(list, table);
}
