// Usage totals from recorded runs: `run.usage = {input, output, cacheRead?, cacheWrite?, cost?, aiCredits?, model?, durationMs?,
// apiCost?, priced?, billing?, speed?, requests?}` (canvas.mjs, priced by desktop/pricing).
// `apiCost` is what the turn's tokens cost at the provider's public list price, whoever paid, and
// `billing` who did: "plan", "api", "credits" or "local". `cost` stays the USD really charged
// (none for a plan or a local model). A run from before pricing has no `apiCost`: it is unpriced,
// never $0, and its own `cost` is still read as before.
// `input` is the input that was neither read from nor written to the prompt cache. A run with
// `cacheWrite` was counted that way by every provider; older runs counted it differently (some
// with the cached part inside `input`), so only the newer ones go into the cache hit rate.
// `cost` is USD. Earlier Copilot runs stored the SDK's non-USD model multiplier in `cost`, so
// Copilot runs only count toward USD totals when recorded with `aiCredits` ($0.01 per credit).
import { ACP_AGENTS } from "./providers/acp/agents.mjs";
import { normalizeHarnessEngine } from "./harness/engines.mjs";
import { decisionSummary } from "./decision-savings.mjs";
import { canonicalModelId, isFamilyAlias, modelFamily } from "./model-ids.mjs";
import { pricer } from "./pricing/index.mjs";

const DAY = 86400000;

// ICU formatters own native memory. Bind one per traversal, including custom ranges and CSV.
export function dayFormatter(timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format;
}

/** YYYY-MM-DD for an instant in a time zone. */
export function dayKey(t, timeZone) {
  return dayFormatter(timeZone)(t);
}

const blank = () => ({ turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, aiCredits: 0, priced: 0, apiCost: 0, apiPriced: 0, cacheHitRate: null, billing: {}, fastTurns: 0, fastApiCost: 0, longContext: 0, longContextCost: 0, cacheSaved: 0, unpriced: 0 });
const blankBilling = () => ({ turns: 0, apiCost: 0, apiPriced: 0, cost: 0, priced: 0, aiCredits: 0 });
// How a turn went, for the comparisons: its time start to finish and to its first token, its tools and how it ended.
// "prompt-size-v1": the median prompt tokens of a turn's first model request and the median tool-schema tokens
// it carried in full, measured on the first request sent (an estimate, desktop/tool-schema-size.mjs), each with its count of turns that recorded
// it. A row with none has null: unavailable, never 0.
const blankPerformance = () => ({ medianMs: null, firstTokenMs: null, firstTokenSamples: 0, firstPromptTokens: null, firstPromptSamples: 0, toolSchemaTokens: null, toolSchemaSamples: 0, toolsPerTurn: null, finished: 0, failed: 0, stopped: 0, interrupted: 0, samples: { firstTokenMs: [], firstPromptTokens: [], toolSchemaTokens: [] } });
/** A report without the samples behind its medians (usage_report, and anything read by a model). */
export function withoutSamples(value) {
  if (Array.isArray(value)) return value.map(withoutSamples);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key === "samples" && inner && typeof inner === "object" && !Array.isArray(inner) && "firstTokenMs" in inner) continue;
    out[key] = withoutSamples(inner);
  }
  // Keys a report keeps out of sight (symbols, such as a row's measured totals) stay as they are.
  for (const key of Object.getOwnPropertySymbols(value)) out[key] = value[key];
  return out;
}
/** The parent model's first prompt (input, cache read and cache write), or null when not recorded. */
export function firstPromptTokens(run) {
  // Workers can report before their parent, even on the same model. addRequest folds
  // overflow into the last row, which is no longer a single request in that case.
  const rows = run?.usage?.requests;
  if (!Array.isArray(rows)) return null;
  const first = rows.find(row => !row?.agent);
  if (!first || typeof first !== "object" || (first === rows.at(-1) && run.usage.requestCount > rows.length)) return null;
  const total = (Number(first.input) || 0) + (Number(first.cacheRead) || 0) + (Number(first.cacheWrite) || 0);
  return total > 0 ? total : null;
}
/** The estimated tool-schema tokens a run's first request carried in full, or null when not recorded. */
export const toolSchemaTokens = (run) => (Number.isFinite(run?.toolSchema?.tokens) && run.toolSchema.tokens >= 0 ? run.toolSchema.tokens : null);
/** How a finished turn ended: "failed", "stopped", "interrupted" or "finished". */
export function outcomeOf(run) {
  if (run.ending === "failed" || run.ending === "timed-out") return "failed";
  if (run.ending === "stopped" || /^Stopped/.test(run.status ?? "")) return "stopped";
  if (run.ending === "interrupted" || run.status === "Interrupted") return "interrupted";
  if (run.status === "Needs you" && run.detail) return "failed";
  return "finished";
}
/** What started a turn: a routine, a task, a workflow, a panel, background upkeep, or a person in a chat. */
export function sourceOf(run) {
  if (run.upkeep) return "upkeep";
  if (run.scheduleId != null || run.trigger === "scheduled") return "routine";
  if (run.taskId || run.taskReviewId) return "task";
  if (run.workflowRunId) return "workflow";
  if (run.panelId) return "panel";
  return "chat";
}
export const SOURCE_LABELS = { chat: "Chats", routine: "Routines", task: "Tasks", workflow: "Workflows", panel: "Panels", upkeep: "Upkeep" };
const median = (list) => {
  if (!list.length) return null;
  const sorted = list.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};
/** Nearest-rank percentile on a pre-sorted ascending array of numbers, or null when empty. */
export function percentileSorted(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return Math.round(sorted[0]);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index]);
}
/** Extracts a valid 4-part context breakdown snapshot from a run, or null when absent or empty. */
export function runContextBreakdown(run) {
  const b = run?.contextBreakdown;
  if (!b || typeof b !== "object") return null;
  const part = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  const system = part(b.system);
  const tools = part(b.tools);
  const subagents = part(b.subagents);
  const conversation = part(b.conversation);
  if (system === null || tools === null || subagents === null || conversation === null) return null;
  const total = system + tools + subagents + conversation;
  if (total <= 0) return null;
  return { system, tools, subagents, conversation, total };
}
// The samples behind each row's performance, kept apart while a report is made.
const SAMPLES = Symbol("samples");
function measure(total, run) {
  const samples = (total[SAMPLES] ??= { ms: [], first: [], prompt: [], schema: [], tools: 0, counted: 0 });
  const perf = (total.performance ??= blankPerformance());
  perf[outcomeOf(run)]++;
  if (Number.isFinite(run.finished) && run.finished >= run.time) samples.ms.push(run.finished - run.time);
  if (Number.isFinite(run.firstTokenMs) && run.firstTokenMs >= 0) samples.first.push(run.firstTokenMs);
  const prompt = firstPromptTokens(run);
  if (prompt !== null) samples.prompt.push(prompt);
  const schema = toolSchemaTokens(run);
  if (schema !== null) samples.schema.push(schema);
  if (Array.isArray(run.usedTools)) {
    samples.tools += run.usedTools.length;
    samples.counted++;
  }
}
function settle(total) {
  const samples = total[SAMPLES];
  if (!samples) return total;
  Object.assign(total.performance, {
    medianMs: median(samples.ms),
    firstTokenMs: median(samples.first),
    firstTokenSamples: samples.first.length,
    firstPromptTokens: median(samples.prompt),
    firstPromptSamples: samples.prompt.length,
    toolSchemaTokens: median(samples.schema),
    toolSchemaSamples: samples.schema.length,
    // The samples behind the three medians, sorted, so a report merged from several computers takes the
    // median of all their turns (usageView.ts mergePerformance), not an average of medians. usage_report drops them.
    samples: {
      firstTokenMs: samples.first.toSorted((x, y) => x - y),
      firstPromptTokens: samples.prompt.toSorted((x, y) => x - y),
      toolSchemaTokens: samples.schema.toSorted((x, y) => x - y),
    },
    toolsPerTurn: samples.counted ? samples.tools / samples.counted : null,
  });
  return total;
}
/** A run's cost in USD, or null when it has none or is a legacy Copilot multiplier value. */
export function runCost(run) {
  const u = run?.usage;
  if (!Number.isFinite(u?.cost)) return null;
  // A plan or a local model charges nothing per token; whatever a run of one recorded isn't spend.
  if (u.billing === "plan" || u.billing === "local") return null;
  // Before billing kinds, a plan's turn run by the Copilot harness recorded Copilot's credits as
  // cost though GitHub charged none: only a turn on Copilot's own models has credits.
  if (!u.billing && Number.isFinite(u.aiCredits) && run?.model?.provider && run.model.provider !== "copilot") return null;
  // A key's turn in the Copilot harness is really charged. Only turns counted by request never held a multiplier.
  const charged = u.billing === "api" && u.requestCount > 0;
  const copilot = run?.model?.provider === "copilot" || (run?.model?.harness === "copilot" && !charged);
  if (copilot && !Number.isFinite(u.aiCredits)) return null;
  return u.cost;
}
/** A run's tokens at API list price in USD, or null when unpriced (a model without a price, or a run from before pricing). */
export function runApiCost(run) {
  const u = run?.usage;
  return Number.isFinite(u?.apiCost) && u.priced !== false ? u.apiCost : null;
}
/** Who paid for a run: "plan", "api", "credits", "local", or "unknown" for a run from before billing kinds or with no provider. */
export const billingOfRun = (run) => (typeof run?.usage?.billing === "string" ? run.usage.billing : "unknown");
/** Read from cache, as a share of all the input of the runs counted the current way: null with none. */
export function cacheHitRate({ input = 0, cacheRead = 0, cacheWrite = 0 } = {}) {
  const all = input + cacheRead + cacheWrite;
  return all > 0 ? cacheRead / all : null;
}
// The counts behind each total's cacheHitRate, kept apart while a report is made.
const MEASURED = Symbol("measured");
function add(total, run) {
  const u = run.usage ?? {};
  total.turns++;
  total.input += Number(u.input) || 0;
  total.output += Number(u.output) || 0;
  total.cacheRead += Number(u.cacheRead) || 0;
  total.cacheWrite += Number(u.cacheWrite) || 0;
  const cost = runCost(run);
  if (cost !== null) {
    total.cost += cost;
    total.priced++;
  }
  const credits = Number.isFinite(u.aiCredits) && runCost(run) !== null ? u.aiCredits : null;
  if (credits !== null) total.aiCredits += credits;
  const api = runApiCost(run);
  if (api !== null) {
    total.apiCost = Math.round((total.apiCost + api) * 1e9) / 1e9;
    total.apiPriced++;
  }
  // Each billing kind apart: their spends are never added into one. A worker on another provider (a routed
  // subagent or teammate, `usage.workers`) is under its own kind; its list price is in the run's apiCost once,
  // so it is moved, not added again.
  const workers = Object.entries(u.workers ?? {});
  const moved = workers.reduce((n, [, w]) => n + (w.priced !== false ? w.apiCost || 0 : 0), 0);
  const kind = (total.billing[billingOfRun(run)] ??= blankBilling());
  kind.turns++;
  if (api !== null) {
    kind.apiCost = Math.round((kind.apiCost + api - moved) * 1e9) / 1e9;
    kind.apiPriced++;
  }
  if (cost !== null) {
    kind.cost += cost;
    kind.priced++;
  }
  for (const [name, w] of workers) {
    const other = (total.billing[name] ??= blankBilling());
    if (w.priced !== false) {
      other.apiCost = Math.round((other.apiCost + (w.apiCost || 0)) * 1e9) / 1e9;
      other.apiPriced++;
    }
    if (Number.isFinite(w.cost) && (name === "api" || name === "credits")) {
      other.cost += w.cost;
      other.priced++;
      total.cost += w.cost;
    }
  }
  if (credits !== null) kind.aiCredits += credits;
  // Fast mode, long-context tiers and what the cache saved, at API price (pricing/index.mjs addRequest).
  if (u.speed) {
    total.fastTurns++;
    if (api !== null) total.fastApiCost = Math.round((total.fastApiCost + api) * 1e9) / 1e9;
  }
  if (u.longContext > 0) {
    total.longContext += u.longContext;
    total.longContextCost = Math.round((total.longContextCost + (Number(u.longContextCost) || 0)) * 1e9) / 1e9;
  }
  if (api !== null && Number.isFinite(u.cacheSaved)) total.cacheSaved = Math.round((total.cacheSaved + u.cacheSaved) * 1e9) / 1e9;
  // A priced turn whose model has no price (a turn from before pricing is "not recorded", not unpriced).
  if (u.priced === false) total.unpriced++;
  if (Number.isFinite(u.cacheWrite)) {
    const measured = (total[MEASURED] ??= { input: 0, cacheRead: 0, cacheWrite: 0 });
    measured.input += Number(u.input) || 0;
    measured.cacheRead += Number(u.cacheRead) || 0;
    measured.cacheWrite += u.cacheWrite;
    total.cacheHitRate = cacheHitRate(measured);
  }
}
/**
 * The model a run is counted under, one id per model (desktop/model-ids.mjs): a family alias a run
 * recorded ("opus", "claude/opus") is read as the model its own requests say answered, else the one
 * the alias stands for now, and a concrete id is written one way ("claude-opus-5.5" → "claude-opus-5-5").
 * Stored runs are never rewritten; they fold together here.
 */
export function modelOf(run) {
  const recorded = run.usage?.model || run.model?.model;
  if (!recorded) return "Unknown";
  let resolved;
  if (isFamilyAlias(recorded) && Array.isArray(run.usage?.requests)) {
    const family = modelFamily(recorded);
    resolved = run.usage.requests.find((row) => typeof row?.model === "string" && !row.agent && !isFamilyAlias(row.model) && modelFamily(row.model) === family)?.model;
  }
  return canonicalModelId(recorded, { resolved, table: pricer().table }) || "Unknown";
}
/** The provider a run's model belongs to, for runs made since a run records it. */
export const providerOf = (run) => (typeof run.model?.provider === "string" ? run.model.provider : "");

// The runners a turn can go through, by the names Settings › Runtime gives them (Botkins, Copilot,
// Pi) and the names its "Provider default" line gives each provider's own program (Codex,
// Claude Code, OpenCode). An ACP agent goes by its own name (providers/acp/agents.mjs).
const HARNESS_LABELS = {
  botkins: "Botkins",
  legacy: "Botkins legacy",
  copilot: "Copilot",
  pi: "Pi",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  ...Object.fromEntries(ACP_AGENTS.map((agent) => [agent.id, agent.name])),
};
/** A harness id that no run records: the turns whose runner can't be told. */
export const UNKNOWN_HARNESS = "unknown";
/** A harness's name as people read it. */
export const harnessLabel = (id) => (id === UNKNOWN_HARNESS ? "Unknown" : (HARNESS_LABELS[normalizeHarnessEngine(id) ?? id] ?? id));
/**
 * The runner a turn went through. A run records it as `model.harness`; an older one that ran on
 * its own provider's program recorded that program as `model.provider`, and an older turn of a
 * key provider (OpenRouter, Foundry, an OpenAI endpoint) or with no model at all is "unknown".
 */
export function harnessOf(run) {
  const recorded = run?.model?.harness;
  if (typeof recorded === "string" && recorded) return normalizeHarnessEngine(recorded) ?? recorded;
  const provider = providerOf(run);
  return Object.hasOwn(HARNESS_LABELS, provider) ? provider : UNKNOWN_HARNESS;
}
/** The harness filter of a report: a harness id, or undefined for every harness. */
function harnessFilter(harness) {
  if (harness === undefined || harness === null || harness === "") return undefined;
  if (typeof harness !== "string" || harness.length > 64) throw new Error("Choose a harness");
  return normalizeHarnessEngine(harness) ?? harness;
}

/** Runs in the last `days` calendar days, ending today, in `timeZone`. */
export function usageRuns(state, days, now = Date.now(), timeZone) {
  const dateOf = dayFormatter(timeZone);
  const keys = new Set();
  for (let i = 0; i < days; i++) keys.add(dateOf(now - i * DAY));
  // Walk extra hours either side so DST days aren't cut off; the day key decides.
  const earliest = now - (days + 1) * DAY;
  return state.runs.filter((r) => r.time >= earliest && r.time <= now && r.status !== "Working" && keys.has(dateOf(r.time)));
}

const HOUR = 3_600_000;
/** The shortest and longest custom range: five minutes to 90 days. */
export const RANGE_MIN_MS = 5 * 60_000;
export const RANGE_MAX_MS = 90 * DAY;
/**
 * A custom range of a report, { from, to } in ms since 1970, or a sentence saying what is wrong.
 * `to` may not be after `now` (rounded up a minute), and the range is five minutes to 90 days.
 */
export function rangeField(range, now = Date.now()) {
  if (!range || typeof range !== "object" || Array.isArray(range)) return "Choose a start and an end.";
  const from = Number(range.from);
  const to = Number(range.to);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return "Choose a start and an end.";
  if (to <= from) return "The end must come after the start.";
  if (to - from < RANGE_MIN_MS) return "Choose a range of at least five minutes.";
  if (to - from > RANGE_MAX_MS + HOUR) return "Choose a range of 90 days at most.";
  if (from > now + 60_000) return "The start can't be in the future.";
  return { from: Math.floor(from), to: Math.floor(Math.min(to, now + 60_000)) };
}
/** Finished runs that started in [from, to). */
export function runsBetween(state, from, to) {
  return state.runs.filter((r) => r.time >= from && r.time < to && r.status !== "Working");
}
/**
 * The buckets of a custom range's chart: hours for two days or less, else days, in `timeZone`.
 * Each is { date, start } (`date` is "YYYY-MM-DD" for a day, "YYYY-MM-DDTHH:00" for an hour).
 */
export function rangeBuckets(from, to, timeZone) {
  const unit = to - from <= 2 * DAY ? "hour" : "day";
  const keyOf = unit === "hour" ? hourFormatter(timeZone) : dayFormatter(timeZone);
  const step = unit === "hour" ? HOUR : DAY;
  const keys = [];
  const seen = new Set();
  // Walk in steps from a little before the start, so the first partial bucket is there; the key decides.
  for (let t = from; t < to + step; t += step) {
    const key = keyOf(Math.min(t, to - 1));
    if (!seen.has(key)) seen.add(key), keys.push(key);
  }
  return { unit, keys, keyOf };
}
function hourFormatter(timeZone) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
  return (t) => {
    const parts = Object.fromEntries(format.formatToParts(t).map((p) => [p.type, p.value]));
    return parts.year + "-" + parts.month + "-" + parts.day + "T" + parts.hour + ":00";
  };
}
/** "YYYY-MM-DDTHH:00" for an instant in a time zone. */
export function hourKey(t, timeZone) {
  return hourFormatter(timeZone)(t);
}
// ── FinOps: ranges, groups, filters ─────────────────────────────────────────────────────────────
/** The ranges a report can cover: today, or the last 7, 30 or 90 days. */
export const USAGE_RANGES = [1, 7, 30, 90];
/** How a report's series is grouped. */
export const USAGE_GROUPS = ["day", "week", "month"];
/** The billing kinds a report can be narrowed to. "unknown" is a turn from before billing kinds, or one with no provider. */
export const BILLING_KINDS = ["plan", "api", "credits", "local", "unknown"];

const idFilter = (value, what) => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 200) throw new Error("Choose a " + what);
  return value;
};
/** The narrowing of a report, checked: { harness?, botId?, chatId?, billing? }. */
export function usageFilters({ harness, botId, chatId, billing } = {}) {
  const out = {};
  const h = harnessFilter(harness);
  if (h !== undefined) out.harness = h;
  const bot = idFilter(botId, "bot");
  if (bot !== undefined) out.botId = bot;
  const chat = idFilter(chatId, "chat");
  if (chat !== undefined) out.chatId = chat;
  if (billing !== undefined && billing !== null && billing !== "") {
    if (!BILLING_KINDS.includes(billing)) throw new Error("Choose plan, api, credits, local or unknown billing");
    out.billing = billing;
  }
  return out;
}
const botIdOf = (run, botOf) => (run.chatId ? botOf.get(run.chatId) : undefined) ?? run.botId ?? "";

function matches(run, filters, botOf) {
  if (filters.harness !== undefined && harnessOf(run) !== filters.harness) return false;
  if (filters.chatId !== undefined && run.chatId !== filters.chatId) return false;
  if (filters.botId !== undefined && botIdOf(run, botOf) !== filters.botId) return false;
  if (filters.billing !== undefined && billingOfRun(run) !== filters.billing) return false;
  return true;
}

/** The key of a day's week (its Monday, YYYY-MM-DD) or month (YYYY-MM). */
export function groupKey(date, group) {
  if (group === "month") return date.slice(0, 7);
  if (group === "week") {
    const t = Date.parse(date + "T12:00:00Z");
    const weekday = (new Date(t).getUTCDay() + 6) % 7;
    return new Date(t - weekday * DAY).toISOString().slice(0, 10);
  }
  return date;
}

const roundUsd = (v) => Math.round(v * 1e9) / 1e9;
const pct = (rate) => Math.round(rate * 100) + "%";
const usdText = (v) => (v < 0.1 ? "$" + v.toFixed(3) : v < 100 ? "$" + v.toFixed(2) : "$" + Math.round(v).toLocaleString("en-US"));

/**
 * "Where to save": tips from rules, never a model. Each names its numbers, in a steady order.
 *   cache      two bots on the same model whose cache hit rates differ by 15 points or more
 *   fast       fast mode's share of a model's turns and of their API price
 *   long       requests that went over a long-context price tier; and tool definitions that were
 *              all loaded up front and took 20,000 tokens or more of each request, in three turns
 *              or more (`toolSchemas`: each turn's { tools, tokens, loading, time }), unless the
 *              newest turn loads its tools on demand (the person has switched since). Both make
 *              every prompt long, so they share the kind: a phone or computer from before the
 *              second one shows it under a title it knows. The second is `perHost`: each computer
 *              has its own setting, so a report of several computers names whose it is.
 *   unpriced   turns of models with no known price
 */
const HEAVY_TOOLS_TOKENS = 20_000;
const HEAVY_TOOLS_TURNS = 3;
const kTokens = (n) => (n >= 1000 ? Math.round(n / 1000) + "k" : String(n));
export function savingTips({ byBotModel, byModel, totals, toolSchemas = [] }) {
  const tips = [];
  const models = new Map();
  for (const row of byBotModel) {
    if (row.cacheHitRate === null || row.turns < 3 || !row.apiPriced) continue;
    (models.get(row.model) ?? models.set(row.model, []).get(row.model)).push(row);
  }
  for (const [model, rows] of [...models].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (rows.length < 2) continue;
    const sorted = rows.toSorted((a, b) => b.cacheHitRate - a.cacheHitRate || a.name.localeCompare(b.name));
    const best = sorted[0];
    const worst = sorted.at(-1);
    if (best.cacheHitRate - worst.cacheHitRate < 0.15) continue;
    const perTurn = (row) => row.apiCost / row.apiPriced;
    const more = perTurn(best) > 0 ? perTurn(worst) / perTurn(best) - 1 : 0;
    tips.push({
      kind: "cache",
      model,
      botId: worst.botId,
      text:
        worst.name + "'s turns on " + model + " cost " + (more > 0 ? pct(more) + " more" : "about the same") + " per turn than " + best.name + "'s (" + usdText(perTurn(worst)) + " against " + usdText(perTurn(best)) + "). " +
        "Its cache hit rate is " + pct(worst.cacheHitRate) + ", against " + pct(best.cacheHitRate) + " for " + best.name + ". Changing its folder, tools or instructions between turns resets the cache.",
    });
  }
  for (const row of byModel) {
    if (!row.fastTurns || !row.turns) continue;
    const priceShare = row.apiCost > 0 ? row.fastApiCost / row.apiCost : 0;
    tips.push({ kind: "fast", model: row.model, text: "Fast mode made up " + pct(row.fastTurns / row.turns) + " of " + row.model + " turns (" + row.fastTurns + " of " + row.turns + ") and " + pct(priceShare) + " of their API price (" + usdText(row.fastApiCost) + ")." });
  }
  if (totals.longContext > 0)
    tips.push({ kind: "long", text: totals.longContext + (totals.longContext === 1 ? " request went" : " requests went") + " over a long-context price tier, at " + usdText(totals.longContextCost) + " API price. Compacting a long chat sooner keeps its prompts under the tier." });
  const heavy = toolSchemas.filter((schema) => schema.loading === "always" && schema.tokens >= HEAVY_TOOLS_TOKENS);
  const latest = toolSchemas.reduce((newest, schema) => (!newest || schema.time > newest.time ? schema : newest), null);
  if (heavy.length >= HEAVY_TOOLS_TURNS && latest?.loading === "always") {
    const tools = median(heavy.map((schema) => schema.tools).filter((count) => Number.isFinite(count)));
    tips.push({
      kind: "long",
      perHost: true,
      text:
        "Tool definitions took about " + kTokens(median(heavy.map((schema) => schema.tokens))) + " tokens of each request in " + heavy.length + " turns (" + (tools ? tools + " tools, " : "") + "all loaded up front). " +
        "With Tool loading on Deferred (Settings › Tools and context), extra tools load only when a bot searches for them.",
    });
  }
  const unpriced = byModel.filter((row) => row.unpriced > 0);
  if (unpriced.length) {
    const turns = unpriced.reduce((sum, row) => sum + row.unpriced, 0);
    tips.push({ kind: "unpriced", text: turns + (turns === 1 ? " turn" : " turns") + " of " + unpriced.length + (unpriced.length === 1 ? " model" : " models") + " (" + unpriced.map((row) => row.model).slice(0, 5).join(", ") + ") have no known price, so their API price is not counted. Set a price for each under Usage › Prices." });
  }
  return tips;
}

/**
 * Totals, a by-day series (oldest first, every day present), and by-model, by-bot and by-harness
 * rows (largest first). With `harness`, every one of them counts only that harness's turns;
 * `harnesses` names every harness of the range all the same, for the picker.
 */
export function usageReport(state, { days = 30, now = Date.now(), timeZone, harness, botId, chatId, billing, group = "day", range, cacheWindows } = {}) {
  // A custom range ({ from, to }) takes the place of the days; the chart is then by hour or by day.
  const custom = range === undefined || range === null ? null : rangeField(range, now);
  if (typeof custom === "string") throw new Error(custom);
  if (!custom && !USAGE_RANGES.includes(days)) throw new Error("Choose today, 7, 30 or 90 days");
  if (!USAGE_GROUPS.includes(group)) throw new Error("Group by day, week or month");
  const filters = usageFilters({ harness, botId, chatId, billing });
  const only = filters.harness;
  const every = custom ? runsBetween(state, custom.from, custom.to) : usageRuns(state, days, now, timeZone);
  const botOfChat = new Map(state.chats.map((c) => [c.id, c.botId]));
  const runs = every.filter((run) => matches(run, filters, botOfChat));
  // Decision-model calls and their estimated savings ("decision-savings-v1"): not turns, so kept apart from the
  // totals. A harness or chat filter names turns only, so they leave the decision calls out.
  const decisionCalls = filters.harness !== undefined || filters.chatId !== undefined ? [] : decisionCallsOf(state, { custom, days, now, timeZone, billing: filters.billing, botId: filters.botId });
  const totals = blank();
  const byGroup = new Map();
  const byChat = new Map();
  const byBotModel = new Map();
  const byDay = new Map();
  const bySource = new Map();
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, turns: 0, tokens: 0 }));
  const hourOf = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" });
  const buckets = custom ? rangeBuckets(custom.from, custom.to, timeZone) : null;
  const bucketOf = buckets ? buckets.keyOf : dayFormatter(timeZone);
  if (buckets) for (const key of buckets.keys) byDay.set(key, { date: key, ...blank() });
  else for (let i = days - 1; i >= 0; i--) {
    const date = bucketOf(now - i * DAY);
    byDay.set(date, { date, ...blank() });
  }
  const byModel = new Map(),
    byBot = new Map(),
    byHarness = new Map(),
    byChatCtx = new Map(),
    dayTtft = new Map();
  const ctxTotals = {
    measuredTurns: 0,
    contextTurns: 0,
    peakContext: 0,
    system: 0,
    tools: 0,
    subagents: 0,
    conversation: 0,
    ttftSamples: [],
    ttftSumMs: 0,
  };
  const chatOfId = new Map(state.chats.map((c) => [c.id, c]));
  const botNameOfId = new Map(state.bots.map((b) => [b.id, b.name]));
  const botOf = new Map(state.chats.map((c) => [c.id, c.botId]));
  for (const run of runs) {
    add(totals, run);
    measure(totals, run);
    const dayKeyStr = bucketOf(run.time);
    const day = byDay.get(dayKeyStr) ?? byDay.set(dayKeyStr, { date: dayKeyStr, ...blank() }).get(dayKeyStr);
    add(day, run);
    const period = groupKey(day.date, group);
    if (!byGroup.has(period)) byGroup.set(period, { key: period, ...blank() });
    add(byGroup.get(period), run);
    if (run.chatId) {
      if (!byChat.has(run.chatId)) {
        const chat = chatOfId.get(run.chatId);
        byChat.set(run.chatId, { chatId: run.chatId, title: chat?.title || "Deleted chat", botId: chat?.botId ?? "", ...blank() });
      }
      add(byChat.get(run.chatId), run);
    }
    const runBotId = botIdOf(run, botOfChat);
    const ctx = runContextBreakdown(run);
    const hasTtft = typeof run.firstTokenMs === "number" && Number.isFinite(run.firstTokenMs) && run.firstTokenMs >= 0;
    const ttftMs = hasTtft ? Math.round(run.firstTokenMs) : null;
    if (ctx || ttftMs !== null) {
      ctxTotals.measuredTurns++;
      if (ctx) {
        ctxTotals.contextTurns++;
        ctxTotals.system += ctx.system;
        ctxTotals.tools += ctx.tools;
        ctxTotals.subagents += ctx.subagents;
        ctxTotals.conversation += ctx.conversation;
        if (ctx.total > ctxTotals.peakContext) ctxTotals.peakContext = ctx.total;
      }
      if (ttftMs !== null) {
        ctxTotals.ttftSamples.push(ttftMs);
        ctxTotals.ttftSumMs += ttftMs;
        const bucket = dayTtft.get(dayKeyStr) ?? { sum: 0, count: 0 };
        bucket.sum += ttftMs;
        bucket.count++;
        dayTtft.set(dayKeyStr, bucket);
      }
      if (run.chatId) {
        let entry = byChatCtx.get(run.chatId);
        if (!entry) {
          const chat = chatOfId.get(run.chatId);
          const cidBotId = chat?.botId ?? runBotId;
          entry = {
            chatId: run.chatId,
            title: chat?.title || "Deleted chat",
            botId: cidBotId,
            botName: botNameOfId.get(cidBotId) ?? "Deleted bot",
            turns: 0,
            contextTurns: 0,
            peakContext: 0,
            system: 0,
            tools: 0,
            subagents: 0,
            conversation: 0,
            ttftSamples: [],
            ttftSumMs: 0,
          };
          byChatCtx.set(run.chatId, entry);
        }
        entry.turns++;
        if (ctx) {
          entry.contextTurns++;
          entry.system += ctx.system;
          entry.tools += ctx.tools;
          entry.subagents += ctx.subagents;
          entry.conversation += ctx.conversation;
          if (ctx.total > entry.peakContext) entry.peakContext = ctx.total;
        }
        if (ttftMs !== null) {
          entry.ttftSamples.push(ttftMs);
          entry.ttftSumMs += ttftMs;
        }
      }
    }
    const pair = runBotId + "\n" + modelOf(run);
    if (!byBotModel.has(pair)) {
      byBotModel.set(pair, { botId: runBotId, name: botNameOfId.get(runBotId) ?? "Deleted bot", model: modelOf(run), ...blank() });
    }
    add(byBotModel.get(pair), run);
    // Each day's tokens by harness, for the share-over-time chart.
    const tokens = (Number(run.usage?.input) || 0) + (Number(run.usage?.output) || 0);
    day.harnessTokens ??= {};
    day.harnessTokens[harnessOf(run)] = (day.harnessTokens[harnessOf(run)] ?? 0) + tokens;
    const source = sourceOf(run);
    if (!bySource.has(source)) bySource.set(source, { source, label: SOURCE_LABELS[source], ...blank() });
    add(bySource.get(source), run);
    const hour = byHour[Number(hourOf.format(run.time)) % 24];
    hour.turns++;
    hour.tokens += tokens;
    // Two providers can have a model of the same id; each gets its own row.
    const model = modelOf(run);
    const provider = providerOf(run);
    const key = provider + "\n" + model;
    if (!byModel.has(key)) byModel.set(key, { model, ...(provider && { provider }), ...blank() });
    add(byModel.get(key), run);
    measure(byModel.get(key), run);
    const botId = botIdOf(run, botOf);
    if (!byBot.has(botId))
      byBot.set(botId, { botId, name: botNameOfId.get(botId) ?? "Deleted bot", ...blank() });
    add(byBot.get(botId), run);
    measure(byBot.get(botId), run);
    const id = harnessOf(run);
    if (!byHarness.has(id)) byHarness.set(id, { harness: id, label: harnessLabel(id), ...blank() });
    add(byHarness.get(id), run);
    measure(byHarness.get(id), run);
  }
  if (!runs.length) totals.performance = blankPerformance();
  settle(totals);
  const order = (a, b) => b.input + b.output - (a.input + a.output) || b.turns - a.turns;
  // Every group of the range is there, oldest first, also one with no turns.
  for (const day of byDay.values()) {
    const period = groupKey(day.date, group);
    if (!byGroup.has(period)) byGroup.set(period, { key: period, ...blank() });
    const bucketTtft = dayTtft.get(day.date);
    day.avgFirstTokenMs = bucketTtft && bucketTtft.count > 0 ? Math.round(bucketTtft.sum / bucketTtft.count) : null;
    if (bucketTtft && bucketTtft.count > 0) {
      day.ttftSamples = bucketTtft.count;
      day.ttftSumMs = bucketTtft.sum;
    }
  }
  const cacheChatTitles = new Map(state.chats.map((c) => [c.id, c.title || "Chat"]));
  let cacheAllowedChats = null;
  if (filters.chatId !== undefined || filters.botId !== undefined) {
    cacheAllowedChats = new Set();
    for (const c of state.chats) {
      if (filters.chatId !== undefined && c.id !== filters.chatId) continue;
      if (filters.botId !== undefined && c.botId !== filters.botId) continue;
      cacheAllowedChats.add(c.id);
    }
    if (filters.chatId !== undefined) cacheAllowedChats.add(filters.chatId);
  }
  const cacheRangeFrom = custom ? custom.from : now - days * DAY;
  const cacheRangeTo = custom ? custom.to : now;
  const cacheSummary =
    cacheWindows && typeof cacheWindows.usageSummary === "function"
      ? cacheWindows.usageSummary({
          fromMs: cacheRangeFrom,
          toMs: cacheRangeTo,
          chatIds: cacheAllowedChats,
          harness: only,
          chatTitles: cacheChatTitles,
          now,
        })
      : null;

  if (cacheSummary) {
    for (const [cid] of cacheSummary.byChat) {
      if (byChatCtx.has(cid)) continue;
      const chat = chatOfId.get(cid);
      const runBotId = chat?.botId ?? "deleted";
      byChatCtx.set(cid, {
        chatId: cid,
        title: chat?.title || "Deleted chat",
        botId: runBotId,
        botName: botNameOfId.get(runBotId) ?? "Deleted bot",
        turns: 0,
        contextTurns: 0,
        peakContext: 0,
        system: 0,
        tools: 0,
        subagents: 0,
        conversation: 0,
        ttftSamples: [],
        ttftSumMs: 0,
      });
    }
  }

  const byChatContext = [...byChatCtx.values()]
    .map((entry) => {
      const totalSum = entry.system + entry.tools + entry.subagents + entry.conversation;
      const hasCtx = entry.contextTurns > 0 && totalSum > 0;
      const sortedTtft = entry.ttftSamples.toSorted((a, b) => a - b);
      const ttftTurns = sortedTtft.length;
      const chatCache = cacheSummary?.byChat.get(entry.chatId) ?? null;
      return {
        chatId: entry.chatId,
        title: entry.title,
        botId: entry.botId,
        botName: entry.botName,
        turns: entry.turns,
        contextTurns: entry.contextTurns,
        avgContext: hasCtx ? Math.round(totalSum / entry.contextTurns) : null,
        peakContext: hasCtx ? entry.peakContext : null,
        system: hasCtx ? Math.round(entry.system / entry.contextTurns) : null,
        tools: hasCtx ? Math.round(entry.tools / entry.contextTurns) : null,
        subagents: hasCtx ? Math.round(entry.subagents / entry.contextTurns) : null,
        conversation: hasCtx ? Math.round(entry.conversation / entry.contextTurns) : null,
        overheadPct: hasCtx ? Math.round(((entry.system + entry.tools + entry.subagents) / totalSum) * 100) : null,
        ttftTurns,
        avgFirstTokenMs: ttftTurns > 0 ? Math.round(entry.ttftSumMs / ttftTurns) : null,
        p50FirstTokenMs: median(sortedTtft),
        ...(chatCache
          ? {
              cache: chatCache.cache,
              coldMisses: chatCache.coldMisses,
              ...(chatCache.ttlMismatch && { ttlMismatch: true, ttlMismatchCount: chatCache.ttlMismatchCount }),
            }
          : cacheSummary
            ? { cache: null, coldMisses: 0 }
            : {}),
        sums: {
          system: entry.system,
          tools: entry.tools,
          subagents: entry.subagents,
          conversation: entry.conversation,
          ttftMs: entry.ttftSumMs,
        },
        samples: { firstTokenMs: sortedTtft },
      };
    })
    .sort((a, b) => (b.avgContext ?? -1) - (a.avgContext ?? -1) || (b.avgFirstTokenMs ?? -1) - (a.avgFirstTokenMs ?? -1) || b.turns - a.turns || a.title.localeCompare(b.title));
  const ttftChats = byChatContext
    .filter((row) => row.avgFirstTokenMs !== null)
    .toSorted((a, b) => a.avgFirstTokenMs - b.avgFirstTokenMs || a.title.localeCompare(b.title) || a.chatId.localeCompare(b.chatId));
  const toExtreme = (row) => ({
    chatId: row.chatId,
    title: row.title,
    botId: row.botId,
    botName: row.botName,
    avgFirstTokenMs: row.avgFirstTokenMs,
    ttftTurns: row.ttftTurns,
  });
  const ctxTotalSum = ctxTotals.system + ctxTotals.tools + ctxTotals.subagents + ctxTotals.conversation;
  const hasCtxTotals = ctxTotals.contextTurns > 0 && ctxTotalSum > 0;
  const sortedAllTtft = ctxTotals.ttftSamples.toSorted((a, b) => a - b);
  const allTtftTurns = sortedAllTtft.length;
  const context = {
    measuredChats: byChatContext.length,
    measuredTurns: ctxTotals.measuredTurns,
    contextTurns: ctxTotals.contextTurns,
    avgContext: hasCtxTotals ? Math.round(ctxTotalSum / ctxTotals.contextTurns) : null,
    peakContext: hasCtxTotals ? ctxTotals.peakContext : null,
    system: hasCtxTotals ? Math.round(ctxTotals.system / ctxTotals.contextTurns) : null,
    tools: hasCtxTotals ? Math.round(ctxTotals.tools / ctxTotals.contextTurns) : null,
    subagents: hasCtxTotals ? Math.round(ctxTotals.subagents / ctxTotals.contextTurns) : null,
    conversation: hasCtxTotals ? Math.round(ctxTotals.conversation / ctxTotals.contextTurns) : null,
    shares: hasCtxTotals
      ? {
          system: ctxTotals.system / ctxTotalSum,
          tools: ctxTotals.tools / ctxTotalSum,
          subagents: ctxTotals.subagents / ctxTotalSum,
          conversation: ctxTotals.conversation / ctxTotalSum,
        }
      : null,
    overheadPct: hasCtxTotals ? Math.round(((ctxTotals.system + ctxTotals.tools + ctxTotals.subagents) / ctxTotalSum) * 100) : null,
    overheadTokens: hasCtxTotals ? Math.round((ctxTotals.system + ctxTotals.tools + ctxTotals.subagents) / ctxTotals.contextTurns) : null,
    ttftTurns: allTtftTurns,
    avgFirstTokenMs: allTtftTurns > 0 ? Math.round(ctxTotals.ttftSumMs / allTtftTurns) : null,
    p50FirstTokenMs: median(sortedAllTtft),
    p95FirstTokenMs: percentileSorted(sortedAllTtft, 95),
    fastestChat: ttftChats[0] ? toExtreme(ttftChats[0]) : null,
    slowestChat: ttftChats.length > 1 ? toExtreme(ttftChats.at(-1)) : null,
    ...(cacheSummary
      ? {
          coldMisses: cacheSummary.coldMisses,
          ttlMismatchSessions: cacheSummary.ttlMismatchSessions,
          ...(cacheSummary.ttlMismatches.length && { ttlMismatches: cacheSummary.ttlMismatches }),
        }
      : {}),
    sums: {
      system: ctxTotals.system,
      tools: ctxTotals.tools,
      subagents: ctxTotals.subagents,
      conversation: ctxTotals.conversation,
      ttftMs: ctxTotals.ttftSumMs,
    },
    samples: { firstTokenMs: sortedAllTtft },
  };
  const models = [...byModel.values()].map(settle).sort(order);
  const chats = [...byChat.values()]
    .filter((row) => row.apiPriced > 0)
    .sort((a, b) => b.apiCost - a.apiCost || b.turns - a.turns)
    .slice(0, 10)
    .map((row) => ({ ...row, botName: botNameOfId.get(row.botId) ?? "Deleted bot" }));
  const pickerBots = [...new Set(every.map((run) => botIdOf(run, botOfChat)).filter(Boolean))]
    .map((id) => ({ id, name: botNameOfId.get(id) ?? "Deleted bot" }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {
    days: custom ? Math.max(1, Math.round((custom.to - custom.from) / DAY)) : days,
    ...(custom && { range: custom, bucket: buckets.unit }),
    group,
    ...(filters.botId !== undefined && { botId: filters.botId }),
    ...(filters.chatId !== undefined && { chatId: filters.chatId }),
    ...(filters.billing !== undefined && { billing: filters.billing }),
    byGroup: [...byGroup.values()].sort((a, b) => a.key.localeCompare(b.key)),
    topChats: chats,
    tips: [
      ...(cacheSummary?.ttlMismatchSessions > 0
        ? [{
            kind: "cache",
            text:
              cacheSummary.ttlMismatchSessions +
              (cacheSummary.ttlMismatchSessions === 1 ? " session requested" : " sessions requested") +
              " a 1h prompt cache, but the provider only wrote 5m entries (" +
              cacheSummary.ttlMismatches.slice(0, 3).map((m) => m.model).join(", ") +
              ").",
          }]
        : []),
      ...savingTips({
        byBotModel: [...byBotModel.values()],
        byModel: models,
        totals,
        // What each turn's tool definitions weighed and how they were loaded (workspace.mjs recordToolSchema).
        toolSchemas: runs.filter((run) => toolSchemaTokens(run) !== null).map((run) => ({ tools: run.toolSchema.tools, tokens: run.toolSchema.tokens, loading: run.toolSchema.loading ?? run.toolLoading, time: run.time })),
      }),
    ],
    totals,
    byDay: [...byDay.values()],
    byModel: models,
    byBot: [...byBot.values()].map(settle).sort(order),
    byHarness: [...byHarness.values()].map(settle).sort(order),
    bySource: [...bySource.values()].sort((a, b) => b.turns - a.turns),
    byHour,
    context,
    byChatContext,
    ...(decisionCalls.length && { decisions: decisionSummary(decisionCalls) }),
    ...(only !== undefined && { harness: only }),
    harnesses: [...new Set(every.map(harnessOf))].map((id) => ({ id, label: harnessLabel(id) })).sort((a, b) => a.label.localeCompare(b.label)),
    bots: pickerBots,
  };
}

/** The decision calls of a report's range: a custom range, or the last `days` calendar days in `timeZone`. */
function decisionCallsOf(state, { custom, days, now, timeZone, billing, botId }) {
  const all = state.decisionCalls;
  if (!Array.isArray(all) || !all.length) return [];
  const keep = (c) => (billing === undefined || (c.billing || "unknown") === billing) && (botId === undefined || c.botId === botId);
  if (custom) return all.filter((c) => c.at >= custom.from && c.at < custom.to && keep(c));
  const dateOf = dayFormatter(timeZone);
  const keys = new Set();
  for (let i = 0; i < days; i++) keys.add(dateOf(now - i * DAY));
  const earliest = now - (days + 1) * DAY;
  return all.filter((c) => c.at >= earliest && c.at <= now && keys.has(dateOf(c.at)) && keep(c));
}

function cell(v) {
  if (typeof v === "number") return String(v);
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r']/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ── Turns and chats: the ledger behind /cost, the context panel and `botkins usage turns|chat` ──
/** One turn as the ledger shows it. `apiCost` null is unpriced. */
export function turnRow(run, state) {
  const u = run.usage ?? {};
  const chat = run.chatId ? state?.chats.find((c) => c.id === run.chatId) : undefined;
  const botId = chat?.botId ?? run.botId;
  return {
    runId: run.id,
    chatId: run.chatId,
    ...(chat && { title: chat.title }),
    ...(botId && { botId }),
    time: run.time,
    model: modelOf(run),
    harness: harnessOf(run),
    billing: billingOfRun(run),
    input: Number(u.input) || 0,
    output: Number(u.output) || 0,
    cacheRead: Number(u.cacheRead) || 0,
    cacheWrite: Number(u.cacheWrite) || 0,
    cacheHitRate: Number.isFinite(u.cacheWrite) ? cacheHitRate(u) : null,
    requests: Number(u.requestCount) || (Array.isArray(u.requests) ? u.requests.length : null),
    apiCost: runApiCost(run),
    cost: runCost(run),
    ...(runCost(run) !== null && Number.isFinite(u.aiCredits) && { aiCredits: u.aiCredits }),
    ...(u.speed && { speed: u.speed }),
    ...(Number.isFinite(u.cacheSaved) && runApiCost(run) !== null && { cacheSaved: u.cacheSaved }),
    durationMs: Number.isFinite(run.finished) && run.finished >= run.time ? run.finished - run.time : (u.durationMs ?? null),
  };
}

/** The finished turns that report usage, newest first, of one chat or of every chat, at most `limit`. */
export function usageTurns(state, { chatId, botId, limit = 20 } = {}) {
  const filters = usageFilters({ chatId, botId });
  const most = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 20));
  const botOfChat = new Map(state.chats.map((c) => [c.id, c.botId]));
  return state.runs
    .filter((run) => run.usage && run.status !== "Working" && matches(run, filters, botOfChat))
    .toSorted((a, b) => b.time - a.time)
    .slice(0, most)
    .map((run) => turnRow(run, state));
}

/**
 * One routed job's usage (Botkins Router, desktop/router.mjs): every run that carries the job's policy
 * (`run.routerPolicy.job`), plus the run that began it, each counted once. A subagent's or teammate's
 * requests are on the run that started it, so they count once with it; a task or pipeline stage
 * started from the job is its own run with the same job. `trace` lists each run's level, depth,
 * pattern, models and efforts, and why it was limited or fell back. `estimate` is the summed router
 * estimate against a frontier baseline: it includes judges, reviewers and revisions, can be negative,
 * and is null when any part has no known price. Null for a job with no runs.
 */
export function jobUsage(state, job) {
  if (typeof job !== "string" || !job) return null;
  const runs = state.runs.filter((run) => run.id === job || run.routerPolicy?.job === job).toSorted((a, b) => a.time - b.time);
  if (!runs.length) return null;
  const totals = blank();
  for (const run of runs) if (run.usage) add(totals, run);
  let estimate = 0;
  let priced = true;
  const jobDecisions = (state.decisionCalls ?? []).filter((call) => call.job === job);
  const decisions = jobDecisions.length;
  const decisionTokens = jobDecisions.reduce((acc, call) => ({ input: acc.input + (call.input || 0), output: acc.output + (call.output || 0) }), { input: 0, output: 0 });
  const decisionApiCost = jobDecisions.every((call) => Number.isFinite(call.apiCost))
    ? Math.round(jobDecisions.reduce((n, call) => n + call.apiCost, 0) * 1e9) / 1e9
    : null;
  const trace = runs.map((run) => {
    const r = run.router;
    if (r && (r.savedUsd === null || r.savedUsd === undefined)) priced = false;
    else if (r) estimate += r.savedUsd;
    return {
      runId: run.id,
      chatId: run.chatId,
      ...(run.taskId && { taskId: run.taskId }),
      ...(run.pipelineStageId && { stageId: run.pipelineStageId }),
      depth: run.routerPolicy?.depth ?? 0,
      level: r?.level ?? run.routerPolicy?.level ?? null,
      pattern: r?.pattern ?? null,
      ...(r?.parent && { parent: r.parent }),
      ...(r?.workers?.length && { workers: r.workers }),
      ...(r?.reason && { reason: r.reason }),
      ...(r?.limit && { limit: r.limit }),
      ...(r?.fallback && { fallback: r.fallback }),
      ...(r?.escalated && { escalated: r.escalated }),
      ...((run.agents ?? []).some((a) => a.router) && { children: run.agents.filter((a) => a.router).map((a) => ({ id: a.id, ...a.router })) }),
      ...((run.teamwork ?? []).some((a) => a.router) && { teammates: run.teamwork.filter((a) => a.router).map((a) => ({ id: a.id, botId: a.botId, ...a.router })) }),
    };
  });
  // Delegated dispatch decision calls (subagents/teammates) record their own negative decision cost in
  // `state.decisionCalls` with `routedTokens === 0`; fold them into the job estimate once.
  for (const call of jobDecisions) {
    if ((call.routedTokens || 0) > 0) continue;
    if (!Number.isFinite(call.savedUsd)) priced = false;
    else estimate += call.savedUsd;
  }
  const routed = runs.filter((r) => r.router).length;
  return {
    job,
    runs: runs.length,
    totals,
    trace,
    decisionCalls: decisions,
    decisionSpend: { input: decisionTokens.input, output: decisionTokens.output, apiCost: decisionApiCost },
    estimate: routed ? { estimated: true, savedUsd: priced ? Math.round(estimate * 1e9) / 1e9 : null, note: "Estimated against the frontier pool model, including decision, judge, reviewer and revision calls. It can be negative." } : null,
  };
}

/**
 * One chat's usage: its totals (each billing kind apart, as `totals.billing`), its newest turn, and
 * its turns newest first. Null for a chat that isn't there.
 */
export function chatUsage(state, chatId, { limit = 20 } = {}) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return null;
  const runs = state.runs.filter((run) => run.chatId === chatId && run.usage && run.status !== "Working").toSorted((a, b) => b.time - a.time);
  const totals = blank();
  for (const run of runs) add(totals, run);
  return {
    chatId,
    title: chat.title,
    botId: chat.botId,
    botName: state.bots.find((b) => b.id === chat.botId)?.name ?? "Deleted bot",
    totals,
    latest: runs[0] ? turnRow(runs[0], state) : null,
    turns: runs.slice(0, Math.max(1, Math.min(500, Math.floor(Number(limit)) || 20))).map((run) => turnRow(run, state)),
  };
}

// ── /cost: plain text from the reports above (never counted again) ─────────────────────────────
const LABEL = { plan: "Plan", api: "API key", credits: "Copilot credits", local: "Local", unknown: "Not recorded" };
const short = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, "") + "k" : String(Math.round(n)));
const apiText = (v) => (v === null || v === undefined ? "–" : usdText(v));
const creditsWords = (v) => (Math.round(v * 10) / 10).toLocaleString("en-US") + " credits";
/** Each billing kind of a total on its own line: what it was charged, or its API price. Never added together. */
function billingLines(totals) {
  return BILLING_KINDS.filter((kind) => totals.billing[kind]?.turns).map((kind) => {
    const k = totals.billing[kind];
    const spend = kind === "credits" && k.aiCredits ? creditsWords(k.aiCredits) + " (" + usdText(k.cost) + ")" : kind === "api" && k.priced ? usdText(k.cost) + " billed" : kind === "local" ? "nothing charged" : kind === "plan" ? "covered by the plan" : "";
    return "  " + LABEL[kind] + ": " + k.turns + (k.turns === 1 ? " turn" : " turns") + " · " + apiText(k.apiPriced ? k.apiCost : null) + " API price" + (spend ? " · " + spend : "");
  });
}
const tokensLine = (t) => short(t.input + t.cacheRead + t.cacheWrite) + " in" + (t.cacheHitRate !== null && t.cacheHitRate !== undefined ? " (" + pct(t.cacheHitRate) + " cached)" : "") + " · " + short(t.output) + " out";
const turnLine = (row) =>
  short(row.input + row.cacheRead + row.cacheWrite) + " in · " + short(row.output) + " out" + (row.cacheHitRate !== null ? " · " + pct(row.cacheHitRate) + " cached" : "") + " · " + apiText(row.apiCost) + " API" + (row.speed ? " ⚡" : "");

/** Decision routing in one sentence: its calls, their API price, and the estimated saving. */
export function decisionLine(d) {
  const saved = d.savedPriced ? usdText(d.routingSavedUsd) : "–";
  return (
    "Decision routing: " + d.calls + (d.calls === 1 ? " call" : " calls") + " at " + apiText(d.apiPriced ? d.apiCost : null) + " API price; " +
    d.avoided + (d.avoided === 1 ? " turn" : " turns") + " avoided, an estimated " + short(d.routingSavedTokens) + " tokens and " + saved + " saved" +
    (d.savedUnpriced ? " (" + d.savedUnpriced + " unpriced)" : "") + "." +
    // Botkins Router ("model-router-v1"): routed turns, saved against the frontier pool model.
    ((d.bySurface?.router?.routedTurns || d.bySurface?.router?.calls)
      ? " Botkins Router: " + (d.bySurface.router.routedTurns || d.bySurface.router.calls) + ((d.bySurface.router.routedTurns || d.bySurface.router.calls) === 1 ? " routed turn" : " routed turns") + ", an estimated " + (d.bySurface.router.savedPriced ? usdText(d.bySurface.router.routingSavedUsd) : "–") + " saved" +
        "; " + (d.bySurface.router.keptPlan ?? 0) + " kept their plan without a decision call, " + (d.bySurface.router.keptOnTimeout ?? 0) + " kept it on a decision timeout, " + (d.bySurface.router.healthSkipped ?? 0) + " unhealthy models skipped, " + (d.bySurface.router.healthFallbacks ?? 0) + " fallbacks to Single."
      : "")
  );
}

/**
 * What /cost answers, as plain text: `form` is "" (this turn and this chat), "turns" (the last 20
 * turns of the chat), or "day" | "week" | "month" (the workspace). `runId` is the turn to show as
 * "this turn" when it has usage (else the chat's newest finished one).
 */
export function costText(state, { chatId, runId, form = "", now = Date.now(), timeZone } = {}) {
  const word = String(form ?? "").trim().toLowerCase();
  if (word === "day" || word === "today" || word === "week" || word === "month") {
    const days = word === "week" ? 7 : word === "month" ? 30 : 1;
    const report = usageReport(state, { days, now, timeZone });
    const t = report.totals;
    const head = (days === 1 ? "Today" : "The last " + days + " days") + ", every chat: " + t.turns + (t.turns === 1 ? " turn" : " turns") + ".";
    if (!t.turns) return head;
    return [
      head,
      "API price of all turns: " + apiText(t.apiPriced ? t.apiCost : null) + (t.apiPriced < t.turns ? " (" + t.apiPriced + " of " + t.turns + " turns priced)" : "") + ".",
      "Tokens: " + tokensLine(t) + ".",
      ...(t.cacheSaved > 0 ? ["Saved by the cache: " + usdText(t.cacheSaved) + "."] : []),
      ...(report.decisions ? [decisionLine(report.decisions)] : []),
      "By billing:",
      ...billingLines(t),
      ...(report.byBot.length ? ["Top bots: " + report.byBot.filter((b) => b.apiPriced).sort((a, b) => b.apiCost - a.apiCost).slice(0, 3).map((b) => b.name + " " + usdText(b.apiCost)).join(", ") + "."] : []),
    ].join("\n");
  }
  if (word && word !== "turns") throw new Error("Use /cost, /cost turns, or /cost day, week or month.");
  const usage = chatUsage(state, chatId, { limit: 20 });
  if (!usage || !usage.totals.turns) return "No finished turns in this chat yet, so there is nothing to price.";
  if (word === "turns") {
    const rows = usage.turns;
    return [
      "The last " + rows.length + (rows.length === 1 ? " turn" : " turns") + " of this chat, newest first:",
      ...rows.map((row, i) => usage.totals.turns - i + ". " + row.model + " · " + LABEL[row.billing] + " · " + turnLine(row)),
      ...(usage.totals.turns > rows.length ? ["Showing " + rows.length + " of " + usage.totals.turns + " turns. All of them are on the Usage page."] : []),
    ].join("\n");
  }
  const run = state.runs.find((r) => r.id === runId && r.chatId === chatId && r.usage && r.status !== "Working");
  const latest = run ? turnRow(run, state) : usage.latest;
  const t = usage.totals;
  return [
    "This turn · " + latest.model + " · " + LABEL[latest.billing] + ": " + turnLine(latest) + (latest.requests ? " · " + latest.requests + (latest.requests === 1 ? " request" : " requests") : "") + ".",
    "This chat · " + t.turns + (t.turns === 1 ? " turn" : " turns") + ": " + tokensLine(t) + " · " + apiText(t.apiPriced ? t.apiCost : null) + " API price" + (t.apiPriced && t.apiPriced < t.turns ? " (" + t.apiPriced + " of " + t.turns + " turns priced)" : "") + ".",
    ...(t.cacheSaved > 0 ? ["Saved by the cache: " + usdText(t.cacheSaved) + "."] : []),
    ...(Object.keys(t.billing).length > 1 ? ["By billing (never added together):", ...billingLines(t)] : billingLines(t).map((line) => "Billing:" + line.slice(1))),
    "API price is the provider's public list price for the same tokens. A model with no known price shows –.",
  ].join("\n");
}

/** One CSV row per turn in the range, of one harness with `harness`. Text cells are quoted and guarded against spreadsheet formulas. */
export function usageCsv(state, { days = 30, now = Date.now(), timeZone, harness, range } = {}) {
  const only = harnessFilter(harness);
  const custom = range === undefined || range === null ? null : rangeField(range, now);
  if (typeof custom === "string") throw new Error(custom);
  const chats = new Map(state.chats.map((c) => [c.id, c]));
  const dateOf = dayFormatter(timeZone);
  const rows = [["time", "date", "bot", "chat", "title", "status", "trigger", "model", "input_tokens", "output_tokens", "cache_read_tokens", "cost", "duration_ms", "provider", "cache_write_tokens", "harness", "billing", "api_cost", "speed", "decision_kind", "estimated_saved_tokens", "estimated_saved_usd"]];
  for (const run of (custom ? runsBetween(state, custom.from, custom.to) : usageRuns(state, days, now, timeZone)).toSorted((a, b) => a.time - b.time)) {
    if (only !== undefined && harnessOf(run) !== only) continue;
    const chat = run.chatId ? chats.get(run.chatId) : undefined;
    const botId = chat?.botId ?? run.botId;
    const u = run.usage ?? {};
    rows.push([
      new Date(run.time).toISOString(),
      dateOf(run.time),
      state.bots.find((b) => b.id === botId)?.name ?? "",
      chat?.title ?? "",
      run.title,
      run.status,
      run.trigger ?? (run.upkeep ? "upkeep" : "manual"),
      modelOf(run),
      u.input ?? "",
      u.output ?? "",
      u.cacheRead ?? "",
      runCost(run) ?? "",
      u.durationMs ?? "",
      providerOf(run),
      u.cacheWrite ?? "",
      harnessOf(run),
      u.billing ?? "",
      runApiCost(run) ?? "",
      u.speed ?? "",
      "",
      "",
      "",
    ]);
  }
  // Decision-model calls ("decision-savings-v1"), one row each after the turns: status "decision", the kind, and the
  // estimated saving of the turn it let Botkins skip ("" when none, or when its price is unknown).
  if (only === undefined) {
    const from = custom ? custom.from : null;
    const calls = custom ? (state.decisionCalls ?? []).filter((c) => c.at >= from && c.at < custom.to) : decisionCallsOf(state, { days, now, timeZone });
    for (const c of calls.toSorted((a, b) => a.at - b.at)) {
      rows.push([
        new Date(c.at).toISOString(),
        dateOf(c.at),
        state.bots.find((b) => b.id === c.botId)?.name ?? "",
        "",
        "Decision model · " + c.kind,
        "decision",
        c.surface ?? "",
        c.model ?? "",
        c.input ?? 0,
        c.output ?? 0,
        "",
        Number.isFinite(c.cost) ? c.cost : "",
        c.durationMs ?? "",
        c.provider ?? "",
        "",
        "",
        c.billing ?? "",
        Number.isFinite(c.apiCost) ? c.apiCost : "",
        "",
        c.kind,
        c.avoided ? c.savedTokens ?? 0 : "",
        c.avoided && Number.isFinite(c.savedUsd) ? c.savedUsd : "",
      ]);
    }
  }
  return rows.map((r) => r.map(cell).join(",")).join("\n") + "\n";
}
