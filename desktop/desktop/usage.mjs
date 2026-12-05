// Usage totals from recorded runs: `run.usage = {input, output, cacheRead?, cacheWrite?, cost?, aiCredits?, model?, durationMs?}`.
// `input` is the input that was neither read from nor written to the prompt cache. A run with
// `cacheWrite` was counted that way by every provider; older runs counted it differently (some
// with the cached part inside `input`), so only the newer ones go into the cache hit rate.
// `cost` is USD. Earlier Copilot runs stored the SDK's non-USD model multiplier in `cost`, so
// Copilot runs only count toward USD totals when recorded with `aiCredits` ($0.01 per credit).
import { ACP_AGENTS } from "./providers/acp/agents.mjs";

const DAY = 86400000;

/** YYYY-MM-DD for an instant in a time zone. */
export function dayKey(t, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
}

const blank = () => ({ turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, aiCredits: 0, priced: 0, cacheHitRate: null });
// How a turn went, for the comparisons: its time start to finish and to its first token, its tools and how it ended.
const blankPerformance = () => ({ medianMs: null, firstTokenMs: null, toolsPerTurn: null, finished: 0, failed: 0, stopped: 0, interrupted: 0 });
/** How a finished turn ended: "failed", "stopped", "interrupted" or "finished". */
export function outcomeOf(run) {
  if (run.ending === "failed" || run.ending === "timed-out") return "failed";
  if (run.ending === "stopped" || /^Stopped/.test(run.status ?? "")) return "stopped";
  if (run.ending === "interrupted" || run.status === "Interrupted") return "interrupted";
  if (run.status === "Needs you" && run.detail) return "failed";
  return "finished";
}
/** What started a turn: a routine, a task, a workflow, a panel, or a person in a chat. */
export function sourceOf(run) {
  if (run.scheduleId != null || run.trigger === "scheduled") return "routine";
  if (run.taskId || run.taskReviewId) return "task";
  if (run.workflowRunId) return "workflow";
  if (run.panelId) return "panel";
  return "chat";
}
export const SOURCE_LABELS = { chat: "Chats", routine: "Routines", task: "Tasks", workflow: "Workflows", panel: "Panels" };
const median = (list) => {
  if (!list.length) return null;
  const sorted = list.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};
// The samples behind each row's performance, kept apart while a report is made.
const SAMPLES = Symbol("samples");
function measure(total, run) {
  const samples = (total[SAMPLES] ??= { ms: [], first: [], tools: 0, counted: 0 });
  const perf = (total.performance ??= blankPerformance());
  perf[outcomeOf(run)]++;
  if (Number.isFinite(run.finished) && run.finished >= run.time) samples.ms.push(run.finished - run.time);
  if (Number.isFinite(run.firstTokenMs) && run.firstTokenMs >= 0) samples.first.push(run.firstTokenMs);
  if (Array.isArray(run.usedTools)) {
    samples.tools += run.usedTools.length;
    samples.counted++;
  }
}
function settle(total) {
  const samples = total[SAMPLES];
  if (!samples) return total;
  Object.assign(total.performance, { medianMs: median(samples.ms), firstTokenMs: median(samples.first), toolsPerTurn: samples.counted ? samples.tools / samples.counted : null });
  return total;
}
/** A run's cost in USD, or null when it has none or is a legacy Copilot multiplier value. */
export function runCost(run) {
  const u = run?.usage;
  if (!Number.isFinite(u?.cost)) return null;
  const copilot = run?.model?.provider === "copilot" || run?.model?.harness === "copilot";
  if (copilot && !Number.isFinite(u.aiCredits)) return null;
  return u.cost;
}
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
  if (Number.isFinite(u.aiCredits)) total.aiCredits += u.aiCredits;
  if (Number.isFinite(u.cacheWrite)) {
    const measured = (total[MEASURED] ??= { input: 0, cacheRead: 0, cacheWrite: 0 });
    measured.input += Number(u.input) || 0;
    measured.cacheRead += Number(u.cacheRead) || 0;
    measured.cacheWrite += u.cacheWrite;
    total.cacheHitRate = cacheHitRate(measured);
  }
}
export const modelOf = (run) => run.usage?.model || run.model?.model || "Unknown";
/** The provider a run's model belongs to, for runs made since a run records it. */
export const providerOf = (run) => (typeof run.model?.provider === "string" ? run.model.provider : "");

// The runners a turn can go through, by the names Settings › Harness gives them (Botkins, Copilot,
// Pi, OMP) and the names its "Provider default" line gives each provider's own program (Codex,
// Claude Code, OpenCode). An ACP agent goes by its own name (providers/acp/agents.mjs).
const HARNESS_LABELS = {
  botkins: "Botkins",
  copilot: "Copilot",
  pi: "Pi",
  omp: "OMP",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  ...Object.fromEntries(ACP_AGENTS.map((agent) => [agent.id, agent.name])),
};
/** A harness id that no run records: the turns whose runner can't be told. */
export const UNKNOWN_HARNESS = "unknown";
/** A harness's name as people read it. */
export const harnessLabel = (id) => (id === UNKNOWN_HARNESS ? "Unknown" : (HARNESS_LABELS[id] ?? id));
/**
 * The runner a turn went through. A run records it as `model.harness`; an older one that ran on
 * its own provider's program recorded that program as `model.provider`, and an older turn of a
 * key provider (OpenRouter, Foundry, an OpenAI endpoint) or with no model at all is "unknown".
 */
export function harnessOf(run) {
  const recorded = run?.model?.harness;
  if (typeof recorded === "string" && recorded) return recorded;
  const provider = providerOf(run);
  return Object.hasOwn(HARNESS_LABELS, provider) ? provider : UNKNOWN_HARNESS;
}
/** The harness filter of a report: a harness id, or undefined for every harness. */
function harnessFilter(harness) {
  if (harness === undefined || harness === null || harness === "") return undefined;
  if (typeof harness !== "string" || harness.length > 64) throw new Error("Choose a harness");
  return harness;
}

/** Runs in the last `days` calendar days, ending today, in `timeZone`. */
export function usageRuns(state, days, now = Date.now(), timeZone) {
  const keys = new Set();
  for (let i = 0; i < days; i++) keys.add(dayKey(now - i * DAY, timeZone));
  // Walk extra hours either side so DST days aren't cut off; the day key decides.
  const earliest = now - (days + 1) * DAY;
  return state.runs.filter((r) => r.time >= earliest && r.time <= now && r.status !== "Working" && keys.has(dayKey(r.time, timeZone)));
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
  const keyOf = unit === "hour" ? (t) => hourKey(t, timeZone) : (t) => dayKey(t, timeZone);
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
/** "YYYY-MM-DDTHH:00" for an instant in a time zone. */
export function hourKey(t, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(t).map((p) => [p.type, p.value]));
  return parts.year + "-" + parts.month + "-" + parts.day + "T" + parts.hour + ":00";
}

/**
 * Totals, a by-day series (oldest first, every day present), and by-model, by-bot and by-harness
 * rows (largest first). With `harness`, every one of them counts only that harness's turns;
 * `harnesses` names every harness of the range all the same, for the picker.
 */
export function usageReport(state, { days = 30, now = Date.now(), timeZone, harness, range } = {}) {
  // A custom range ({ from, to }) takes the place of the days; the chart is then by hour or by day.
  const custom = range === undefined || range === null ? null : rangeField(range, now);
  if (typeof custom === "string") throw new Error(custom);
  if (!custom && ![7, 30, 90].includes(days)) throw new Error("Choose 7, 30 or 90 days");
  const only = harnessFilter(harness);
  const every = custom ? runsBetween(state, custom.from, custom.to) : usageRuns(state, days, now, timeZone);
  const runs = only === undefined ? every : every.filter((run) => harnessOf(run) === only);
  const totals = blank();
  const byDay = new Map();
  const bySource = new Map();
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, turns: 0, tokens: 0 }));
  const hourOf = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" });
  const buckets = custom ? rangeBuckets(custom.from, custom.to, timeZone) : null;
  const bucketOf = buckets ? buckets.keyOf : (t) => dayKey(t, timeZone);
  if (buckets) for (const key of buckets.keys) byDay.set(key, { date: key, ...blank() });
  else for (let i = days - 1; i >= 0; i--) byDay.set(dayKey(now - i * DAY, timeZone), { date: dayKey(now - i * DAY, timeZone), ...blank() });
  const byModel = new Map(),
    byBot = new Map(),
    byHarness = new Map();
  const botOf = new Map(state.chats.map((c) => [c.id, c.botId]));
  for (const run of runs) {
    add(totals, run);
    measure(totals, run);
    const day = byDay.get(bucketOf(run.time)) ?? byDay.set(bucketOf(run.time), { date: bucketOf(run.time), ...blank() }).get(bucketOf(run.time));
    add(day, run);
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
    const botId = botOf.get(run.chatId) ?? "";
    if (!byBot.has(botId))
      byBot.set(botId, { botId, name: state.bots.find((b) => b.id === botId)?.name ?? "Deleted bot", ...blank() });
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
  return {
    days: custom ? Math.max(1, Math.round((custom.to - custom.from) / DAY)) : days,
    ...(custom && { range: custom, bucket: buckets.unit }),
    totals,
    byDay: [...byDay.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    byModel: [...byModel.values()].map(settle).sort(order),
    byBot: [...byBot.values()].map(settle).sort(order),
    byHarness: [...byHarness.values()].map(settle).sort(order),
    bySource: [...bySource.values()].sort((a, b) => b.turns - a.turns),
    byHour,
    ...(only !== undefined && { harness: only }),
    harnesses: [...new Set(every.map(harnessOf))].map((id) => ({ id, label: harnessLabel(id) })).sort((a, b) => a.label.localeCompare(b.label)),
  };
}

function cell(v) {
  if (typeof v === "number") return String(v);
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r']/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** One CSV row per turn in the range, of one harness with `harness`. Text cells are quoted and guarded against spreadsheet formulas. */
export function usageCsv(state, { days = 30, now = Date.now(), timeZone, harness, range } = {}) {
  const only = harnessFilter(harness);
  const custom = range === undefined || range === null ? null : rangeField(range, now);
  if (typeof custom === "string") throw new Error(custom);
  const chats = new Map(state.chats.map((c) => [c.id, c]));
  const rows = [["time", "date", "bot", "chat", "title", "status", "trigger", "model", "input_tokens", "output_tokens", "cache_read_tokens", "cost", "duration_ms", "provider", "cache_write_tokens", "harness"]];
  for (const run of (custom ? runsBetween(state, custom.from, custom.to) : usageRuns(state, days, now, timeZone)).toSorted((a, b) => a.time - b.time)) {
    if (only !== undefined && harnessOf(run) !== only) continue;
    const chat = chats.get(run.chatId);
    const u = run.usage ?? {};
    rows.push([
      new Date(run.time).toISOString(),
      dayKey(run.time, timeZone),
      state.bots.find((b) => b.id === chat?.botId)?.name ?? "",
      chat?.title ?? "",
      run.title,
      run.status,
      run.trigger ?? "manual",
      modelOf(run),
      u.input ?? "",
      u.output ?? "",
      u.cacheRead ?? "",
      runCost(run) ?? "",
      u.durationMs ?? "",
      providerOf(run),
      u.cacheWrite ?? "",
      harnessOf(run),
    ]);
  }
  return rows.map((r) => r.map(cell).join(",")).join("\n") + "\n";
}
