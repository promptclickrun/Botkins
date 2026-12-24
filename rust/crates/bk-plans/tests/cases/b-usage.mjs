import { load, run, write } from "../lib.mjs";

const usage = await load("providerusage.mjs");
const NOW = 1_800_000_000_000;

const instants = ["2026-01-02T03:04:05Z", "2026-01-02T03:04:05.678Z", "2026-01-02", "2026-01-02T03:04:05+02:00", "2026-01-02T03:04:05-0700", "Jan 2 2026 03:04:05 GMT", "Fri, 02 Jan 2026 03:04:05 GMT", "1970-01-01T00:00:00Z", "1969-12-31T23:59:59Z", "garbage", "", "   ", "2026-13-45", "2026-01-02 03:04:05Z", "2026-01-02T03:04Z", "2026-03-07T10:00:00.1234567Z", "2026-03-07T10:00:00.5+05:30", "2026", "2026-06", "+002026-01-02T00:00:00Z",
  1700000000, 1700000000000, 1700000000.5, 99999999999, 100000000000, 0, -5, NaN, Infinity, "1700000000", true, null, undefined, {}, []];
write("usage-instant", instants.map((v) => ({ i: v === undefined ? { undefined: true } : typeof v === "number" && !Number.isFinite(v) ? { number: String(v) } : v, o: run(() => usage.instant(v)) })));

const plans = [];
for (const s of ["pro", "max", "team", "enterprise", "free", "MAX", " Pro ", "", null, undefined, "weird_kind", "x", 5]) for (const t of ["max_20x", "max_5x", "5x", "default_claude_max_20x", "20X", "", null, undefined, "pro", "max_1000x", "x_2x", 7]) plans.push({ i: { s: s ?? { undefined: true }, t: t ?? { undefined: true } }, o: run(() => usage.claudePlan(s, t)) });
write("usage-claude-plan", plans);

const window = (utilization, resets_at) => ({ utilization, resets_at });
const claude = [
  undefined, null, 5, "x", [], {},
  { rate_limits_available: false, subscription_type: "max" },
  { rate_limits_available: false },
  { rate_limits: null, subscription_type: "pro" },
  { rate_limits: {} },
  { rate_limits: { five_hour: window(12.34, "2026-01-02T03:04:05Z"), seven_day: window(80, 1800000000) } },
  { rate_limits: { five_hour: window("50", "2030-01-02T03:04:05Z"), seven_day: window(null, null) } },
  { rate_limits: { five_hour: window(150, null), seven_day: window(-4, null) } },
  { rate_limits: { five_hour: window(10, null), seven_day: window(20, null), seven_day_opus: window(30, null), seven_day_sonnet: window(40, 1800000000000) } },
  { rate_limits: { seven_day: window(20, null), model_scoped: [{ display_name: "Claude Opus 4.1", utilization: 33, resets_at: "2030-01-01T00:00:00Z" }, { display_name: "", utilization: 5 }, { display_name: "Claude Opus 4.1", utilization: 9 }, { display_name: "A very long model name that goes past the forty character mark", utilization: 7 }, null, { display_name: "Haiku", utilization: "x" }] } },
  { rate_limits: { five_hour: window(10, null), extra_usage: { is_enabled: true, utilization: 44.44 } } },
  { rate_limits: { five_hour: window(10, null), extra_usage: { is_enabled: false, utilization: 44 } } },
  { rate_limits: { five_hour: window(10, null), extra_usage: { is_enabled: true } } },
  { rate_limits: { five_hour: "x", seven_day: [], model_scoped: "y" } },
  { rate_limits: { model_scoped: [{ display_name: "Same", utilization: 1 }, { display_name: "same", utilization: 2 }, { display_name: "Same!", utilization: 3 }, { display_name: "!!!", utilization: 4 }] } },
];
write("usage-claude", claude.map((v) => ({ i: v === undefined ? { undefined: true } : v, o: run(() => usage.claudeUsage(v)) })));

const snap = (usedPercent, mins, resets) => ({ usedPercent, windowDurationMins: mins, resetsAt: resets });
const codex = [
  undefined, null, {}, { rateLimits: null }, { rateLimits: "x" },
  { rateLimits: { limitId: "codex", primary: snap(12, 300, 1800000000), secondary: snap(30, 10080, "2030-01-01T00:00:00Z"), planType: "plus" } },
  { rateLimits: { primary: snap(5, 60, null), secondary: snap(5, 1440, null), planType: "  pro  " } },
  { rateLimits: { primary: snap(5, 2880, null), secondary: snap(5, 43200, null) } },
  { rateLimits: { primary: snap(5, 40320, null), secondary: snap(5, 44640, null) } },
  { rateLimits: { primary: snap(5, 44641, null), secondary: snap(5, 40319, null) } },
  { rateLimits: { primary: snap(5, 90, null), secondary: snap(5, 0, null) } },
  { rateLimits: { primary: snap(5, 180, null), secondary: snap(5, 300, null) } },
  { rateLimits: { primary: snap(5, 300, null), secondary: snap(6, 300, null) } },
  { rateLimits: { primary: snap(null, 300, null), secondary: { windowDurationMins: 300 } } },
  { rateLimits: { primary: snap(" 7.77 ", "300", null), secondary: snap("", 300, 1) } },
  { rateLimits: { limitId: "a", primary: snap(5, 300, null) }, rateLimitsByLimitId: { a: { primary: snap(9, 300, null) }, b: { limitName: "GPT-5 Codex Spark", primary: snap(1, 300, null), secondary: snap(2, 10080, null) }, c_d: { primary: snap(3, 300, null) }, e: null, f: "x", g: { limitName: "Same", primary: snap(1, 300, null) }, h: { limitName: "Same", primary: snap(1, 300, null) } } },
  { rateLimits: { primary: snap(5, 300, null), credits: { hasCredits: true, unlimited: false, balance: "12.3456" } } },
  { rateLimits: { primary: snap(5, 300, null), credits: { hasCredits: true, unlimited: true, balance: "12" } } },
  { rateLimits: { primary: snap(5, 300, null), credits: { hasCredits: true, balance: "-3" } } },
  { rateLimits: { primary: snap(5, 300, null), credits: { hasCredits: false, balance: "3" } } },
  { rateLimits: { primary: snap(5, 300, null), credits: { hasCredits: true, balance: "abc" } } },
  { rateLimits: { primary: snap(5, 300, null) }, ordinaryUsageAllowed: false },
  { rateLimits: { primary: snap(5, 300, null) }, ordinaryUsageAllowed: "yes" },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: { availableCount: 2, credits: [{ id: "c1", resetType: "codexRateLimits", status: "available", grantedAt: 1700000000, expiresAt: "2030-01-01T00:00:00Z", title: " Bonus ", description: "d", extra: "ignored" }, { id: "c1" }, { id: "c2", resetType: "other", status: "weird" }, { id: "" }, null, "x", { id: "c3", title: "t".repeat(200), description: "d".repeat(400) }] } },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: { availableCount: "3" } },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: { availableCount: " 4 ", credits: [] } },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: { availableCount: -1 } },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: { availableCount: 2.9 } },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: { availableCount: "x" } },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: { credits: [] } },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: [] },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: "x" },
  { rateLimits: { primary: snap(5, 300, null) }, rateLimitResetCredits: { availableCount: 60, credits: Array.from({ length: 60 }, (_v, n) => ({ id: "id" + n })) } },
];
write("usage-codex", codex.map((v) => ({ i: v === undefined ? { undefined: true } : v, o: run(() => usage.codexUsage(v)) })));

const cplans = ["free", "individual", "individual_pro", "business", "enterprise", "FREE", " Business ", "pro_plus", "some_new-plan", "", null, undefined, 5, "x".repeat(60)];
write("usage-copilot-plan", cplans.map((v) => ({ i: v === undefined ? { undefined: true } : v, o: run(() => usage.copilotPlan(v)) })));

const q = (o) => o;
const quotas = [
  [undefined, undefined], [null, null], [{}, {}], [{ quotaSnapshots: null }, {}], [{ quotaSnapshots: "x" }, {}], [{ quotaSnapshots: {} }, {}],
  [{ quotaSnapshots: { premium_interactions: { remainingPercentage: 80.55, entitlementRequests: 300, usedRequests: 60, resetDate: "2030-01-01T00:00:00Z" }, chat: { isUnlimitedEntitlement: true }, completions: { hasQuota: false } } }, { copilot_plan: "individual_pro", quota_reset_date_utc: "2030-02-01T00:00:00Z" }],
  [{ quotaSnapshots: { premium_interactions: { remainingPercentage: "50", resetDate: NOW + 30_000 } } }, { copilot_plan: "business" }],
  [{ quotaSnapshots: { premium_interactions: { remainingPercentage: 50, resetDate: NOW + 120_000 } } }, { quota_reset_date: "2031-01-01" }],
  [{ quotaSnapshots: { premium_interactions: { remainingPercentage: 50, resetDate: NOW - 5 } } }, null],
  [{ quotaSnapshots: { premium_interactions: { entitlementRequests: 1000, usedRequests: 5, tokenBasedBilling: true } } }, { copilot_plan: "enterprise" }],
  [{ quotaSnapshots: { premium_interactions: { entitlementRequests: 0, usedRequests: 5 } } }, {}],
  [{ quotaSnapshots: { premium_interactions: { entitlementRequests: 10, usedRequests: -1 } } }, {}],
  [{ quotaSnapshots: { premium_interactions: { remainingPercentage: 120 }, zeta_extra: { remainingPercentage: 10 }, alpha_extra: { remainingPercentage: 20 }, "Weird Key!!": { remainingPercentage: 30 }, "!!!": { remainingPercentage: 40 }, null_one: null, str: "x" } }, { copilot_plan: "mystery_plan" }],
  [{ quotaSnapshots: { chat: { remainingPercentage: -5 }, completions: { isUnlimitedEntitlement: true, hasQuota: true } } }, { copilot_plan: "" }],
];
write("usage-copilot", quotas.map(([quota, user]) => ({ i: { quota: quota ?? { undefined: true }, user: user ?? { undefined: true } }, o: run(() => usage.copilotUsage(quota, user, { now: NOW })) })));

const lim = (o) => o;
const normalize = [
  undefined, null, 5, "x", {}, { limits: "x" }, { limits: [] },
  { limits: [{ id: "a", label: "A", percentUsed: 30 }, { id: "b", label: "B", percentRemaining: 10 }, { id: "a", label: "dup" }, { id: "", label: "x" }, { id: "c" }, null, "x"] },
  { limits: [{ id: "weekly", label: "Weekly", percentRemaining: 40, window: "week" }, { id: "session", label: "Session", percentRemaining: 40, window: "session" }, { id: "month", label: "Month", percentRemaining: 40, window: "month" }] },
  { limits: [{ id: "m", label: "Model", percentRemaining: 1, model: "Opus", window: "week" }, { id: "x", label: "All", percentRemaining: 50, window: "none" }] },
  { limits: [{ id: "r", label: "R", percentRemaining: 50, resetAt: NOW + 1 }, { id: "p", label: "P", percentRemaining: 50, resetAt: NOW }, { id: "q", label: "Q", percentRemaining: 50, resetAt: "2030-01-01T00:00:00Z" }, { id: "s", label: "S", percentRemaining: 50, resetAt: 1900000000 }] },
  { limits: [{ id: "u", label: "U", used: 3, limit: 10, unit: "requests" }, { id: "v", label: "V", used: 3, limit: 10, unit: "furlongs", percentUsed: 30 }, { id: "w", label: "W", used: -1, limit: 10 }, { id: "x", label: "X", used: 3, limit: 0 }] },
  { limits: [{ id: "unl", label: "Unlimited", unlimited: true, percentRemaining: 5 }, { id: "n", label: "N", unlimited: "true", percentUsed: 10 }] },
  { limits: [{ id: "i".repeat(80), label: "l".repeat(120), model: "m".repeat(60), percentUsed: 12.345 }] },
  { plan: "  Plus ", account: "subscription", ordinaryUsageAllowed: true, limits: [], credits: { label: "Credits", amount: 12.5, unit: "credits" }, note: "n".repeat(300), source: "s".repeat(90) },
  { account: "api-key", credits: { label: "", amount: 5 } },
  { account: "other", credits: { label: "L", amount: -1 } },
  { credits: { label: "L", amount: 3 }, resetCredits: { availableCount: 1, credits: [{ id: "z" }] }, ordinaryUsageAllowed: "no" },
  { limits: [{ id: "a", label: "A", percentUsed: 100 }, { id: "b", label: "B", percentUsed: 100, window: "session" }, { id: "c", label: "C", percentUsed: 100, window: "week" }] },
  { limits: [{ id: "a", label: "A", percentUsed: "33.33" }, { id: "b", label: "B", percentRemaining: 200 }, { id: "c", label: "C", percentRemaining: " " }] },
];
write("usage-normalize", normalize.map((v) => ({ i: v === undefined ? { undefined: true } : v, o: run(() => usage.normalizeUsage(v, { now: NOW })) })));
