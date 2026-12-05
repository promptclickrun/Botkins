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

/**
 * Totals, a by-day series (oldest first, every day present), and by-model, by-bot and by-harness
 * rows (largest first). With `harness`, every one of them counts only that harness's turns;
 * `harnesses` names every harness of the range all the same, for the picker.
 */
export function usageReport(state, { days = 30, now = Date.now(), timeZone, harness } = {}) {
  if (![7, 30, 90].includes(days)) throw new Error("Choose 7, 30 or 90 days");
  const only = harnessFilter(harness);
  const every = usageRuns(state, days, now, timeZone);
  const runs = only === undefined ? every : every.filter((run) => harnessOf(run) === only);
  const totals = blank();
  const byDay = new Map();
  for (let i = days - 1; i >= 0; i--) byDay.set(dayKey(now - i * DAY, timeZone), { date: dayKey(now - i * DAY, timeZone), ...blank() });
  const byModel = new Map(),
    byBot = new Map(),
    byHarness = new Map();
  const botOf = new Map(state.chats.map((c) => [c.id, c.botId]));
  for (const run of runs) {
    add(totals, run);
    add(byDay.get(dayKey(run.time, timeZone)), run);
    // Two providers can have a model of the same id; each gets its own row.
    const model = modelOf(run);
    const provider = providerOf(run);
    const key = provider + "\n" + model;
    if (!byModel.has(key)) byModel.set(key, { model, ...(provider && { provider }), ...blank() });
    add(byModel.get(key), run);
    const botId = botOf.get(run.chatId) ?? "";
    if (!byBot.has(botId))
      byBot.set(botId, { botId, name: state.bots.find((b) => b.id === botId)?.name ?? "Deleted bot", ...blank() });
    add(byBot.get(botId), run);
    const id = harnessOf(run);
    if (!byHarness.has(id)) byHarness.set(id, { harness: id, label: harnessLabel(id), ...blank() });
    add(byHarness.get(id), run);
  }
  const order = (a, b) => b.input + b.output - (a.input + a.output) || b.turns - a.turns;
  return {
    days,
    totals,
    byDay: [...byDay.values()],
    byModel: [...byModel.values()].sort(order),
    byBot: [...byBot.values()].sort(order),
    byHarness: [...byHarness.values()].sort(order),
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
export function usageCsv(state, { days = 30, now = Date.now(), timeZone, harness } = {}) {
  const only = harnessFilter(harness);
  const chats = new Map(state.chats.map((c) => [c.id, c]));
  const rows = [["time", "date", "bot", "chat", "title", "status", "trigger", "model", "input_tokens", "output_tokens", "cache_read_tokens", "cost", "duration_ms", "provider", "cache_write_tokens", "harness"]];
  for (const run of usageRuns(state, days, now, timeZone).toSorted((a, b) => a.time - b.time)) {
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
