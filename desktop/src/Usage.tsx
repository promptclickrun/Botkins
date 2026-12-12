import { useEffect, useRef, useState } from "react";
import { BarChart3, Bookmark, CalendarRange, ChevronRight, Clock3, CreditCard, Download, FileChartColumn, Gauge, Lightbulb, Tag, Trash2, X } from "lucide-react";
import { DetailBack, settingsComputer, useDetail } from "./IntelligenceDetail";
import { memberTeam } from "./teamAccess";
import { UpdateHost } from "./UpdateHost";
import type { State, UsageFilter, UsageReport } from "./types";
import ProviderIcon from "./ProviderIcon";
import { useModelCatalog, friendlyModel, useProviderUsage } from "./providers";
import ProviderLimits, { pickerLine } from "./ProviderLimits";
import { LoadingGrid } from "./LoadingGrid";
import { cacheNeedsTick, cacheTone, formatCacheShort } from "./shared/cacheWindow";
import { summaryPeriods, usageSummary } from "./shared/usageSummary";
import {
  apiPrice,
  billingMetrics,
  decisionMetrics,
  botCostRows,
  chatSplitSegments,
  checkOverride,
  CONTEXT_SORTS,
  type ContextSortKey,
  contextDataStatus,
  contextSplitRows,
  contextSplitSegments,
  formatContextTokens,
  formatTtft,
  GROUPS,
  groupBars,
  groupTitle,
  hasCost,
  modelCostRows,
  perMillion,
  type PriceInfo,
  priceSource,
  RANGES as RANGE_CHOICES,
  sortChatContextRows,
  TIP_TITLES,
  ttftSeries,
  type UsageGroup,
  chartBars,
  COMPARE_CHARTS,
  COMPARE_COLUMNS,
  compareRows,
  count,
  EXPORT_FORMATS,
  EXPORT_ORIENTATIONS,
  EXPORT_SCOPES,
  type ExportFormat,
  type ExportOrientation,
  type ExportScope,
  type Grouping,
  harnessShares,
  hourLabel,
  outcomes,
  plainMetrics,
  quietColor,
  type Report,
  SOURCE_COLORS,
  tokens,
  USAGE_TABS,
  type UsageTab,
  bucketLabel,
  newViewId,
  QUICK_SPANS,
  rangeLabel,
  rangeProblem,
  type TimeRange,
  type UsageView,
  type ViewRange,
  viewRange,
  viewRangeLabel,
} from "./shared/usageView";
import "./routines.css";
import "./usage.css";

const api = window.botkins;
/** The ranges of a computer from before the cost reports: no Today. */
const OLD_RANGES = [7, 30, 90];
/** The harness, bot, tab, and sort picked on Usage, kept while the app is open. */
let pickedHarness = "";
let pickedBot = "";
let pickedTab: UsageTab = "overview";
let pickedRange: TimeRange | null = null;
let pickedContextSort: ContextSortKey = "context";
/** A `<input type="datetime-local">` value for an instant, in this computer's time. */
const toLocalInput = (t: number) => {
  const d = new Date(t - new Date(t).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
};
const fromLocalInput = (value: string) => (value ? new Date(value).getTime() : NaN);
/** The harnesses to offer: the report's, plus the one picked when this range has none of its turns. */
const harnessOptions = (report: UsageReport | undefined, picked: string) => {
  const list = report?.harnesses ?? [];
  return picked && !list.some((h) => h.id === picked) ? [...list, { id: picked, label: report?.byHarness?.find((h) => h.harness === picked)?.label ?? picked }] : list;
};
/** The bots to offer: the report's, plus the one picked when this range has none of its turns. */
const botOptions = (report: UsageReport | undefined, picked: string) => {
  const list = report?.bots ?? [];
  return picked && !list.some((b) => b.id === picked) ? [...list, { id: picked, name: report?.byBot?.find((b) => b.botId === picked)?.name ?? picked }] : list;
};
const dayLabel = (date: string, opts: Intl.DateTimeFormatOptions) => new Date(date + "T12:00").toLocaleDateString(undefined, opts);
const asReport = (report: UsageReport) => report as unknown as Report;

/** A brand's mark beside its name: the provider's or harness's own, or a dot in its color. */
function Who({ label, mark, color }: { label: string; mark?: string; color: string }) {
  return (
    <span className="usage-who">
      {mark ? <ProviderIcon provider={mark} name={label} size={14} /> : <i className="usage-dot" style={{ background: color }} />}
      <span>{label}</span>
    </span>
  );
}

/** One horizontal bar per row, in each row's brand color. */
function Bars({ bars, empty = "Not recorded for these turns." }: { bars: { key: string; label: string; color: string; mark?: string; share: number; text: string }[]; empty?: string }) {
  if (!bars.length) return <small className="usage-empty">{empty}</small>;
  return (
    <div className="usage-hbars">
      {bars.map((b) => (
        <div className="usage-hbar" key={b.key}>
          <Who label={b.label} mark={b.mark} color={b.color} />
          <span className="usage-track" aria-hidden="true">
            <i style={{ width: Math.max(2, b.share * 100) + "%", background: b.color }} />
          </span>
          <strong>{b.text}</strong>
        </div>
      ))}
    </div>
  );
}

/** Tokens per day: input with output stacked on top. */
function DayChart({ report, days }: { report: UsageReport; days: number }) {
  const t = report.totals;
  const hourly = report.bucket === "hour";
  const label = (date: string) => (report.range ? bucketLabel(date) : dayLabel(date, { month: "short", day: "numeric" }));
  const peak = Math.max(1, ...report.byDay.map((d) => d.input + d.output));
  const hasTokens = t.input + t.output > 0;
  return (
    <section className="usage-chart usage-card" aria-label={hourly ? "Tokens by hour" : "Tokens by day"}>
      <h3>{hourly ? "Tokens by hour" : "Tokens by day"}</h3>
      {hasTokens ? (
        <div className={"usage-bars d" + (report.byDay.length > 45 ? 90 : report.byDay.length > 10 ? 30 : 7)} role="img" aria-label={report.range ? "Tokens per " + (hourly ? "hour" : "day") + ", " + rangeLabel(report.range) : "Tokens per day over the last " + days + " days"}>
          {report.byDay.map((d) => (
            <span key={d.date} title={label(d.date) + ": " + d.turns + " turns, " + tokens(d.input) + " in, " + tokens(d.output) + " out"}>
              <i style={{ height: ((d.input + d.output) / peak) * 100 + "%" }}>
                <i style={{ height: d.input + d.output ? (d.output / (d.input + d.output)) * 100 + "%" : 0 }} />
              </i>
            </span>
          ))}
        </div>
      ) : (
        <div className="empty">
          <BarChart3 />
          <small>{t.turns ? "These turns didn't report token use." : "No turns in this range."}</small>
        </div>
      )}
      {hasTokens && (
        <div className="usage-axis">
          <small>{label(report.byDay[0].date)}</small>
          <small className="usage-legend">
            <i className="in" /> Input <i className="out" /> Output
          </small>
          <small>{report.range ? label(report.byDay[report.byDay.length - 1].date) : "Today"}</small>
        </div>
      )}
    </section>
  );
}

function Metrics({ report }: { report: UsageReport }) {
  return (
    <div className="usage-totals">
      {plainMetrics(asReport(report)).map((m) => (
        <div className="metric" key={m.id}>
          <small>{m.label}</small>
          <strong>{m.value}</strong>
          {m.note && <small>{m.note}</small>}
        </div>
      ))}
    </div>
  );
}

/** Each harness's share of the day's tokens, stacked to the top: who did the work over time. */
function ShareChart({ report }: { report: UsageReport }) {
  const { harnesses, days } = harnessShares(asReport(report));
  if (harnesses.length < 2 || !days.some((d) => d.sum)) return null;
  const width = 600,
    height = 140,
    step = width / Math.max(1, days.length - 1);
  const tops = days.map(() => 0);
  const layers = harnesses.map((h, i) => {
    const lower = tops.slice();
    days.forEach((d, j) => (tops[j] += d.sum ? d.shares[i] : 0));
    const up = tops.map((v, j) => `${(j * step).toFixed(1)},${(height - v * height).toFixed(1)}`);
    const down = lower.map((v, j) => `${(j * step).toFixed(1)},${(height - v * height).toFixed(1)}`).reverse();
    return <polygon key={h.id} points={[...up, ...down].join(" ")} fill={h.color} />;
  });
  return (
    <section className="usage-card">
      <h3>Share of tokens over time</h3>
      <svg className="usage-area" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="Each harness's share of the tokens of each day">
        {layers}
      </svg>
      <div className="usage-legend2">
        {harnesses.map((h) => (
          <span key={h.id}>
            <i style={{ background: h.color }} />
            {h.label}
          </span>
        ))}
      </div>
    </section>
  );
}

/** A model's name as the catalog has it. */
function useModelName() {
  const { models } = useModelCatalog();
  const fits = (m: { provider?: string }, provider?: string) => !provider || m.provider === provider;
  // Usage counts a model by its concrete id; an alias's catalog entry ("opus") names it too.
  return (id: string, provider?: string) => (models.find((m) => m.id === id && fits(m, provider)) ?? models.find((m) => m.resolvedModel === id && fits(m, provider)))?.name ?? friendlyModel(id);
}

/** A tab that compares harnesses, models or bots: four charts, then every number side by side. */
function Breakdown({ report, grouping }: { report: UsageReport; grouping: Grouping }) {
  const modelName = useModelName();
  const rows = compareRows(asReport(report), grouping, modelName);
  const noun = grouping === "harnesses" ? "harness" : grouping === "models" ? "model" : "bot";
  if (!rows.length) return <p className="usage-empty">No turns in this range.</p>;
  return (
    <>
      <div className="usage-grid">
        {COMPARE_CHARTS.map((chart) => {
          const column = COMPARE_COLUMNS.find((c) => c.id === chart.id)!;
          return (
            <section className="usage-card" key={chart.id}>
              <h3>{chart.title}</h3>
              <Bars bars={chartBars(rows, column.measure!, column.value)} />
              <small className="usage-note">{chart.note}</small>
            </section>
          );
        })}
      </div>
      {grouping === "harnesses" && <ShareChart report={report} />}
      <section className="usage-card">
        <h3>Compare {grouping}</h3>
        <div className="usage-table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th>{noun.charAt(0).toUpperCase() + noun.slice(1)}</th>
                {COMPARE_COLUMNS.map((c) => (
                  <th key={c.id}>{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <td>
                    <Who label={row.label} mark={row.mark} color={row.color} />
                  </td>
                  {COMPARE_COLUMNS.map((c) => (
                    <td key={c.id}>{c.value(row.totals)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

/** How turns ended, where they came from and when. */
function Activity({ report }: { report: UsageReport }) {
  const segments = outcomes(asReport(report).totals);
  const all = segments.reduce((sum, s) => sum + s.amount, 0);
  const sources = report.bySource ?? [];
  const peak = Math.max(1, ...sources.map((s) => s.turns));
  const hours = report.byHour ?? [];
  const hourPeak = Math.max(1, ...hours.map((h) => h.turns));
  return (
    <>
      <div className="usage-grid">
        <section className="usage-card">
          <h3>How turns ended</h3>
          {all ? (
            <>
              <div className="usage-stack" role="img" aria-label={segments.map((s) => s.label + " " + s.amount).join(", ")}>
                {segments.map((s) => (
                  <i key={s.id} style={{ width: (s.amount / all) * 100 + "%", background: s.color }} />
                ))}
              </div>
              <div className="usage-legend2">
                {segments.map((s) => (
                  <span key={s.id}>
                    <i style={{ background: s.color }} />
                    {s.label} {count(s.amount)}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <small className="usage-empty">{report.totals.turns ? "This computer doesn't report how turns ended." : "No turns in this range."}</small>
          )}
        </section>
        <section className="usage-card">
          <h3>Where turns came from</h3>
          <Bars
            empty="No turns in this range."
            bars={sources.map((s) => ({ key: s.source, label: s.label, color: SOURCE_COLORS[s.source] ?? quietColor(s.source), share: s.turns / peak, text: count(s.turns) }))}
          />
        </section>
      </div>
      <section className="usage-card">
        <h3>Busiest hours</h3>
        {hours.length ? (
          <>
            <div className="usage-hours" role="img" aria-label="Turns started in each hour of the day">
              {hours.map((h) => (
                <span key={h.hour} title={hourLabel(h.hour) + ": " + h.turns + " turns"}>
                  <i style={{ height: (h.turns / hourPeak) * 100 + "%" }} />
                </span>
              ))}
            </div>
            <div className="usage-axis">
              <small>12a</small>
              <small>6a</small>
              <small>12p</small>
              <small>6p</small>
              <small>11p</small>
            </div>
          </>
        ) : (
          <small className="usage-empty">This computer doesn't report hours.</small>
        )}
      </section>
    </>
  );
}

/** The five billing figures: API price of all turns, billed on keys, Copilot credits, covered by plans, the cache. Never one spend. */
function BillingMetrics({ report }: { report: UsageReport }) {
  return (
    <div className="usage-totals usage-billing">
      {billingMetrics(asReport(report)).map((m) => (
        <div className="metric" key={m.id}>
          <small>{m.label}</small>
          <strong>{m.value}</strong>
          {m.note && <small>{m.note}</small>}
        </div>
      ))}
    </div>
  );
}

/** Decision routing ("decision-savings-v1"): estimated savings, its calls, and the Coordinator and Workflows apart. Nothing without calls. */
function DecisionMetrics({ report }: { report: UsageReport }) {
  const items = decisionMetrics(asReport(report));
  if (!items.length) return null;
  return (
    <section className="usage-decisions" aria-label="Decision routing, estimated savings">
      <h3>Decision routing · estimated savings</h3>
      <div className="usage-totals">
        {items.map((m) => (
          <div className="metric" key={m.id}>
            <small>{m.label}</small>
            <strong>{m.value}</strong>
            {m.note && <small>{m.note}</small>}
          </div>
        ))}
      </div>
    </section>
  );
}

/** API price by day, week or month: input and cache under output, each bar's tooltip with its billing kinds. */
function PriceChart({ report }: { report: UsageReport }) {
  const bars = groupBars(asReport(report));
  const group = report.group ?? "day";
  const any = bars.some((b) => b.share > 0);
  return (
    <section className="usage-chart usage-card" aria-label={"API price by " + group}>
      <h3>API price by {group}</h3>
      {any ? (
        <div className={"usage-bars d" + Math.min(90, bars.length)} role="img" aria-label={bars.map((b) => b.label + " " + b.text).join(", ")}>
          {bars.map((b) => (
            <span key={b.key} title={groupTitle(b)}>
              <i className="cost" style={{ height: b.share * 100 + "%" }}>
                <i style={{ height: b.outShare * 100 + "%" }} />
              </i>
            </span>
          ))}
        </div>
      ) : (
        <div className="empty">
          <BarChart3 />
          <small>{report.totals.turns ? "No turn in this range has a known price." : "No turns in this range."}</small>
        </div>
      )}
      {any && (
        <div className="usage-axis">
          <small>{bars[0].label}</small>
          <small className="usage-legend">
            <i className="cost-in" /> Input and cache <i className="out" /> Output
          </small>
          <small>{bars.at(-1)!.label}</small>
        </div>
      )}
    </section>
  );
}

/** Bots and models with their API price; the most expensive chats; the rule-based tips. */
function CostBreakdown({ report }: { report: UsageReport }) {
  const modelName = useModelName();
  const bots = botCostRows(asReport(report));
  const models = modelCostRows(asReport(report), modelName);
  const chats = report.topChats ?? [];
  const tips = report.tips ?? [];
  const share = (rows: { share: number; color: string; key: string }[]) => {
    const all = rows.reduce((sum, row) => sum + row.share, 0);
    return all ? (
      <div className="usage-stack" aria-hidden="true">
        {rows.map((row) => (row.share ? <i key={row.key} style={{ width: (row.share / all) * 100 + "%", background: row.color }} /> : null))}
      </div>
    ) : null;
  };
  return (
    <>
      <div className="usage-grid">
        <section className="usage-card">
          <h3>By bot</h3>
          {share(bots)}
          <table className="usage-table">
            <thead>
              <tr>
                <th>Bot</th>
                <th>Turns</th>
                <th>API / turn</th>
                <th>API price</th>
              </tr>
            </thead>
            <tbody>
              {bots.map((row) => (
                <tr key={row.key}>
                  <td>
                    <Who label={row.label} color={row.color} />
                  </td>
                  <td>{row.turns}</td>
                  <td>{row.perTurn}</td>
                  <td>{row.api}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section className="usage-card">
          <h3>By model</h3>
          {share(models.rows)}
          <table className="usage-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Fast mode</th>
                <th>Cache</th>
                <th>API price</th>
              </tr>
            </thead>
            <tbody>
              {models.rows.map((row) => (
                <tr key={row.key}>
                  <td>
                    <Who label={row.label} mark={row.mark} color={row.color} />
                    {row.billing && <span className={"usage-kind " + row.billing.toLowerCase()}>{row.billing}</span>}
                  </td>
                  <td>{row.fast}</td>
                  <td>{row.cache}</td>
                  <td>{row.api}</td>
                </tr>
              ))}
              {models.unpriced > 0 && (
                <tr>
                  <td>{models.unpriced === 1 ? "1 unpriced model" : models.unpriced + " unpriced models"}</td>
                  <td />
                  <td />
                  <td>–</td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      </div>
      <div className="usage-grid">
        <section className="usage-card">
          <h3>Most expensive chats</h3>
          {chats.length ? (
            <table className="usage-table">
              <thead>
                <tr>
                  <th>Chat</th>
                  <th>Bot</th>
                  <th>Turns</th>
                  <th>API price</th>
                </tr>
              </thead>
              <tbody>
                {chats.map((row) => (
                  <tr key={row.chatId}>
                    <td className="usage-chat-title">{row.title}</td>
                    <td>{row.botName}</td>
                    <td>{count(row.turns)}</td>
                    <td>{apiPrice(row)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <small className="usage-empty">No priced turns in this range.</small>
          )}
        </section>
        <section className="usage-card">
          <h3>Where to save</h3>
          {tips.length ? (
            <ul className="usage-tips">
              {tips.map((tip, i) => (
                <li key={tip.kind + i}>
                  <Lightbulb size={14} aria-hidden="true" />
                  <span>
                    <strong>{TIP_TITLES[tip.kind]}</strong> {tip.text}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <small className="usage-empty">Nothing stands out in this range.</small>
          )}
        </section>
      </div>
      <p className="usage-note">
        API price uses each provider's public list price, with its fast-mode and long-context rates. Plans are billed by subscription, so for them this is what the work would cost on the API, not what you paid. A model with no known price is counted in tokens and shows –, never $0.
      </p>
    </>
  );
}

/** Usage › Prices, one level down: where the prices come from and when, and the person's overrides, each set and taken away. */
function Prices({ fail }: { fail: (e: unknown) => void }) {
  const [info, setInfo] = useState<PriceInfo>();
  const [model, setModel] = useState("");
  const [found, setFound] = useState<PriceInfo>();
  const [form, setForm] = useState({ model: "", input: "", output: "", cacheRead: "", cacheWrite: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api.usagePrices!().then(setInfo).catch(fail);
  useEffect(() => void load(), []);
  const overrides = (info?.overrides ?? []).filter((row) => row.model);
  const save = async (next: PriceInfo["overrides"]) => {
    setBusy(true);
    try {
      await api.setPreferences({ pricing: { overrides: Object.fromEntries(next.map(({ model: id, ...prices }) => [id, prices])) } });
      await load();
      if (found?.model) setFound(await api.usagePrices!(found.model));
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    const checked = checkOverride(form);
    if (typeof checked === "string") return setError(checked);
    setError("");
    await save([...overrides.filter((row) => row.model !== checked.model), { model: checked.model, ...checked.prices }]);
    setForm({ model: "", input: "", output: "", cacheRead: "", cacheWrite: "" });
  };
  const remove = (id: string) => {
    if (!window.confirm("Take away the price override for " + id + "? Its turns are priced from the price list again.")) return;
    void save(overrides.filter((row) => row.model !== id));
  };
  return (
    <div className="usage-prices">
      <section className="usage-card">
        <h3>Price source</h3>
        <p className="usage-source">{info ? priceSource(info) : "Loading…"}</p>
        <form
          className="usage-lookup"
          onSubmit={(e) => {
            e.preventDefault();
            if (model.trim()) void api.usagePrices!(model.trim()).then(setFound).catch(fail);
          }}
        >
          <input aria-label="Look up a model's price" placeholder="Look up a model, such as claude-opus-5-5" value={model} onChange={(e) => setModel(e.target.value)} />
          <button type="submit" className="btn small">Look up</button>
        </form>
        {found?.model && (
          <p className="usage-found" role="status">
            {found.price
              ? found.model + (found.price.override ? " (your override)" : " (as " + found.price.key + ")") + ": input " + perMillion(found.price.input) + ", output " + perMillion(found.price.output) + ", cache read " + perMillion(found.price.cacheRead) + ", cache write " + perMillion(found.price.cacheWrite) + " per 1M tokens" + (found.price.fast ? ". Fast mode: " + perMillion(found.price.fast.input) + " / " + perMillion(found.price.fast.output) : "") + (found.price.tiers?.length ? ". Above " + count(found.price.tiers[0].above) + " tokens: " + perMillion(found.price.tiers[0].input) + " / " + perMillion(found.price.tiers[0].output) : "") + "."
              : found.model + " has no known price. Add an override below."}
          </p>
        )}
      </section>
      <section className="usage-card">
        <h3>Your overrides</h3>
        {overrides.length ? (
          <table className="usage-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Input</th>
                <th>Output</th>
                <th>Cache read</th>
                <th>Cache write</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {overrides.map((row) => (
                <tr key={row.model}>
                  <td>{row.model}</td>
                  <td>{perMillion(row.input)}</td>
                  <td>{perMillion(row.output)}</td>
                  <td>{perMillion(row.cacheRead ?? row.input)}</td>
                  <td>{perMillion(row.cacheWrite ?? row.input)}</td>
                  <td>
                    <button type="button" className="btn small quiet danger" disabled={busy} aria-label={"Remove the override for " + row.model} onClick={() => remove(row.model)}>
                      <Trash2 size={14} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <small className="usage-empty">No overrides. Every model is priced from the list.</small>
        )}
        <form
          className="usage-override"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <input aria-label="Model" placeholder="Model id" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} />
          {(["input", "output", "cacheRead", "cacheWrite"] as const).map((key) => (
            <input key={key} aria-label={{ input: "Input", output: "Output", cacheRead: "Cache read", cacheWrite: "Cache write" }[key] + " per 1M tokens"} placeholder={{ input: "Input $", output: "Output $", cacheRead: "Cache read $", cacheWrite: "Cache write $" }[key]} inputMode="decimal" value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
          ))}
          <button type="submit" className="btn small primary" disabled={busy}>
            {busy ? "Saving…" : "Set price"}
          </button>
        </form>
        {error && <p role="alert">{error}</p>}
        <small className="usage-note">USD per 1M tokens. Cache prices left empty follow the input price. An override applies to turns from now on.</small>
      </section>
    </div>
  );
}

/** Overview: the five figures, tokens by day, and two harness comparisons at a glance. */
function Overview({ report, days, openPrices }: { report: UsageReport; days: number; openPrices?: () => void }) {
  const rows = compareRows(asReport(report), "harnesses");
  const cost = hasCost(asReport(report));
  return (
    <>
      {cost && <BillingMetrics report={report} />}
      <Metrics report={report} />
      <DecisionMetrics report={report} />
      {cost && <PriceChart report={report} />}
      {cost && <CostBreakdown report={report} />}
      {cost && openPrices && (
        <button type="button" className="usage-row-link" data-detail="prices" onClick={openPrices}>
          <Tag size={15} aria-hidden="true" />
          <span>
            <strong>Prices</strong>
            <small>Where prices come from, and your overrides</small>
          </span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      )}
      <DayChart report={report} days={days} />
      {rows.length > 0 && (
        <div className="usage-grid">
          {COMPARE_CHARTS.slice(0, 2).map((chart) => {
            const column = COMPARE_COLUMNS.find((c) => c.id === chart.id)!;
            return (
              <section className="usage-card" key={chart.id}>
                <h3>{chart.title} by harness</h3>
                <Bars bars={chartBars(rows, column.measure!, column.value)} />
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

/**
 * Custom range: quick spans back from now, or a start and an end picked with the system's date and
 * time picker, five minutes to 90 days. "Filter" applies it to every tab.
 */
function CustomRange({ value, apply, close }: { value: TimeRange | null; apply: (range: TimeRange) => void; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const now = Date.now();
  const [from, setFrom] = useState(toLocalInput(value?.from ?? now - 24 * 3_600_000));
  const [to, setTo] = useState(toLocalInput(value?.to ?? now));
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);
  const range = { from: fromLocalInput(from), to: fromLocalInput(to) };
  const problem = rangeProblem(range);
  const quick = (ms: number) => {
    const end = Date.now();
    apply({ from: end - ms, to: end });
  };
  return (
    <dialog ref={ref} className="task-dialog pick-dialog usage-range-dialog" aria-label="Custom range" onClose={close}>
      <div className="sectionhead">
        <h2>Custom range</h2>
        <button type="button" aria-label="Close dialog" onClick={() => ref.current?.close()}>
          <X size={19} />
        </button>
      </div>
      <div className="chip-row usage-quick" role="group" aria-label="Quick ranges">
        {QUICK_SPANS.map((q) => (
          <button type="button" className="chip" key={q.ms} onClick={() => quick(q.ms)}>
            {q.label}
          </button>
        ))}
      </div>
      <div className="usage-range-fields">
        <label>
          <span>Start</span>
          <input type="datetime-local" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          <span>End</span>
          <input type="datetime-local" value={to} min={from} max={toLocalInput(now)} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      <small className="usage-note" role={problem ? "alert" : undefined}>
        {problem || "Five minutes to 90 days. Two days or less is charted by hour."}
      </small>
      <div className="row-actions">
        <button type="button" className="btn" onClick={() => ref.current?.close()}>
          Cancel
        </button>
        <button type="button" className="btn primary" disabled={!!problem} onClick={() => apply(range)}>
          Filter
        </button>
      </div>
    </dialog>
  );
}

/**
 * Saved views: a name with the tab, harness and range open now. A view saved from "Last 6 hours"
 * keeps meaning the last six hours; one saved from picked dates keeps those dates.
 */
function ViewsMenu({ views, current, open, save, remove }: { views: UsageView[]; current: Omit<UsageView, "id" | "name">; open: (view: UsageView) => void; save: (name: string) => void; remove: (view: UsageView) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [shown, setShown] = useState(false);
  const [name, setName] = useState("");
  useEffect(() => {
    if (shown && !ref.current?.open) ref.current?.showModal();
  }, [shown]);
  const close = () => {
    ref.current?.close();
    setShown(false);
    setName("");
  };
  const summary = (v: Omit<UsageView, "id" | "name">) => [USAGE_TABS.find((t) => t.id === v.tab)?.label, viewRangeLabel(v.range), v.harness || "All harnesses"].join(" · ");
  return (
    <>
      <button type="button" className="btn small" onClick={() => setShown(true)} aria-haspopup="dialog">
        <Bookmark size={14} />
        Views{views.length ? " · " + views.length : ""}
      </button>
      {shown && (
        <dialog ref={ref} className="task-dialog pick-dialog usage-views" aria-label="Saved views" onClose={close}>
          <div className="sectionhead">
            <h2>Saved views</h2>
            <button type="button" aria-label="Close dialog" onClick={close}>
              <X size={19} />
            </button>
          </div>
          {views.length ? (
            <ul className="usage-view-list">
              {views.map((v) => (
                <li key={v.id}>
                  <button type="button" className="usage-view-open" onClick={() => (open(v), close())}>
                    <strong>{v.name}</strong>
                    <small>{summary(v)}</small>
                  </button>
                  <button
                    type="button"
                    className="icon"
                    aria-label={"Delete " + v.name}
                    onClick={() => window.confirm("Delete the view \u201c" + v.name + "\u201d?") && remove(v)}
                  >
                    <Trash2 size={15} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <small className="usage-empty">No saved views yet. Save what you have open now.</small>
          )}
          <form
            className="usage-view-save"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim()) {
                save(name.trim());
                setName("");
              }
            }}
          >
            <label>
              <span>Save this view</span>
              <small>{summary(current)}</small>
              <input value={name} maxLength={60} placeholder="Name, such as Last 6 hours on Botkins" onChange={(e) => setName(e.target.value)} />
            </label>
            <button type="submit" className="btn primary" disabled={!name.trim()}>
              Save view
            </button>
          </form>
        </dialog>
      )}
    </>
  );
}

/** Export: CSV, PNG or HTML, of this view or the full report; PNG and HTML as on the phone or as here. */
function ExportDialog({ days, range, harness, botId, botLabel, tab, close, done }: { days: number; range: TimeRange | null; harness: string; botId?: string; botLabel?: string; tab: UsageTab; close: () => void; done: (note: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [scope, setScope] = useState<ExportScope>("view");
  const [orientation, setOrientation] = useState<ExportOrientation>("landscape");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);
  const tabName = USAGE_TABS.find((t) => t.id === tab)!.label;
  const go = async () => {
    setBusy(true);
    setError("");
    try {
      const dark = document.documentElement.dataset.mode === "dark";
      const saved = await api.saveUsageExport({
        days,
        tab,
        scope,
        format,
        ...(range && { range }),
        ...(harness && scope === "view" && { harness }),
        ...(botId && scope === "view" && { botId }),
        ...(format !== "csv" && { orientation }),
        ...(dark && format !== "csv" && { dark }),
      });
      if (saved) done("Exported.");
      close();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
      setBusy(false);
    }
  };
  const Choice = <T extends string>({ label, value, set, options }: { label: string; value: T; set: (v: T) => void; options: { id: T; label: string; note: string }[] }) => (
    <fieldset className="usage-choice">
      <legend>{label}</legend>
      <div className="usage-options" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button type="button" role="radio" aria-checked={value === o.id} key={o.id} onClick={() => set(o.id)}>
            <strong>{o.label}</strong>
            <small>{o.note}</small>
          </button>
        ))}
      </div>
    </fieldset>
  );
  return (
    <dialog ref={ref} className="task-dialog pick-dialog usage-export" aria-label="Export usage" onClose={close}>
      <div className="sectionhead">
        <h2>Export usage</h2>
        <button type="button" aria-label="Close dialog" onClick={() => ref.current?.close()}>
          <X size={19} />
        </button>
      </div>
      {range && <small className="usage-note">Both use the custom range: {rangeLabel(range)}.</small>}
      <Choice
        label="What"
        value={scope}
        set={setScope}
        options={EXPORT_SCOPES.map((s) =>
          s.id === "view"
            ? { ...s, note: tabName + " · " + (range ? rangeLabel(range) : days + " days") + (harness ? " · " + harness : "") + (botLabel ? " · " + botLabel : "") }
            : s,
        )}
      />
      <Choice label="Export as" value={format} set={setFormat} options={EXPORT_FORMATS} />
      {format !== "csv" && <Choice label="Layout" value={orientation} set={setOrientation} options={EXPORT_ORIENTATIONS} />}
      {error && <p role="alert">{error}</p>}
      <div className="row-actions">
        <button type="button" className="btn" onClick={() => ref.current?.close()}>
          Cancel
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void go()}>
          <Download size={14} />
          {busy ? "Exporting…" : "Export"}
        </button>
      </div>
    </dialog>
  );
}

/** Cross-chat Context & TTFT tab (Option 2): 4-up KPIs, 4-part context split, daily/hourly Avg TTFT chart, and sortable per-chat table. */
function ContextTab({ report, days, openChat }: { report: UsageReport; days: number; openChat?: (chatId: string) => void }) {
  const [sort, setSortState] = useState<ContextSortKey>(pickedContextSort);
  const [focusedBucket, setFocusedBucket] = useState<number | null>(null);
  const [cacheNow, setCacheNow] = useState(() => Date.now());
  const setSort = (next: ContextSortKey) => {
    pickedContextSort = next;
    setSortState(next);
  };
  const shared = asReport(report);
  const rawRows = shared.byChatContext ?? [];
  const needsTick = rawRows.some((r) => cacheNeedsTick(r.cache, cacheNow));
  useEffect(() => {
    if (!needsTick) return;
    const id = window.setInterval(() => setCacheNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [needsTick]);
  const status = contextDataStatus(shared);
  if (status.isLegacyHost) {
    return (
      <section className="usage-card">
        <p className="usage-empty">Update this computer to see cross-chat context and TTFT metrics.</p>
      </section>
    );
  }
  if (!status.hasAny) {
    return (
      <section className="usage-card">
        <p className="usage-empty">No context or TTFT measurements in this range yet. Measurements appear after turns complete.</p>
      </section>
    );
  }
  const ctx = shared.context!;
  const splitSegments = contextSplitSegments(ctx);
  const splitRows = contextSplitRows(ctx);
  const series = ttftSeries(shared);
  const hourly = report.bucket === "hour";
  const rows = sortChatContextRows(shared.byChatContext ?? [], sort);
  const activeBucket = focusedBucket !== null ? series.buckets[focusedBucket] ?? null : null;
  const avgTag = report.range ? "range avg" : days === 1 ? "today avg" : days + "d avg";

  const hasCacheStats = typeof ctx.coldMisses === "number" || rows.some((r) => r.cache !== undefined || typeof r.coldMisses === "number");
  const mismatchSessions = ctx.ttlMismatchSessions ?? 0;

  return (
    <>
      {mismatchSessions > 0 && (
        <section className="usage-card usage-ctx-cache-banner" role="status">
          <strong>1h prompt cache downgrade detected</strong>
          <p>
            {count(mismatchSessions)} {mismatchSessions === 1 ? "session requested" : "sessions requested"} a 1h prompt cache, but only 5m writes were observed
            {ctx.ttlMismatches?.length ? " (" + ctx.ttlMismatches.slice(0, 3).map((m) => m.model).join(", ") + ")" : ""}.
          </p>
        </section>
      )}
      <div className="usage-metrics usage-ctx-kpis">
        <div className="usage-metric">
          <small>Avg context / turn</small>
          <strong>{ctx.avgContext !== null ? formatContextTokens(ctx.avgContext) : "–"}</strong>
          <small>{ctx.peakContext !== null ? "peak " + formatContextTokens(ctx.peakContext) : "Not measured"}</small>
        </div>
        <div className="usage-metric" title="System prompt, tool definitions, and subagent definitions">
          <small>Fixed overhead</small>
          <strong>{ctx.overheadPct !== null ? ctx.overheadPct + "%" : "–"}</strong>
          <small>{ctx.overheadTokens !== null ? formatContextTokens(ctx.overheadTokens) + " / turn" : "Not measured"}</small>
        </div>
        <div className="usage-metric">
          <small>Avg TTFT</small>
          <strong>{formatTtft(ctx.avgFirstTokenMs)}</strong>
          <small>{ctx.ttftTurns > 0 ? "p50 " + formatTtft(ctx.p50FirstTokenMs) + " · p95 " + formatTtft(ctx.p95FirstTokenMs) : "Not measured"}</small>
        </div>
        <div className="usage-metric">
          <small>Cold misses</small>
          <strong>{typeof ctx.coldMisses === "number" ? count(ctx.coldMisses) : "–"}</strong>
          <small>
            {mismatchSessions > 0
              ? count(mismatchSessions) + (mismatchSessions === 1 ? " TTL mismatch" : " TTL mismatches")
              : hasCacheStats
                ? "After TTL expiry"
                : "Not measured"}
          </small>
        </div>
        <div className="usage-metric">
          <small>Measured chats</small>
          <strong>{count(ctx.measuredChats)}</strong>
          <small>{count(ctx.measuredTurns) + (ctx.measuredTurns === 1 ? " turn" : " turns")}</small>
        </div>
      </div>

      <div className="usage-grid">
        <section className="usage-card">
          <div className="usage-ctx-card-head">
            <h3>Context split across chats</h3>
            <span className="usage-ctx-head-meta">100% of prompt</span>
          </div>
          {status.hasContext ? (
            <>
              <div className="usage-ctx-bar" aria-label="Context split across chats">
                {splitSegments.map((seg) => (
                  <i
                    key={seg.key}
                    className={"usage-ctx-tone-" + seg.tone}
                    style={{ flexGrow: Math.max(0.001, seg.share) }}
                    title={seg.label + ": " + formatContextTokens(seg.tokens) + " (" + seg.percent + "%)"}
                  />
                ))}
              </div>
              <div className="usage-ctx-rows">
                {splitRows.map((row) => (
                  <div className="usage-ctx-row" key={row.key}>
                    <div className="usage-ctx-row-head">
                      <span className="usage-ctx-row-label">
                        <i className={"usage-ctx-swatch usage-ctx-tone-" + row.tone} />
                        {row.label}
                      </span>
                      <span className="usage-ctx-row-val">
                        <strong>{formatContextTokens(row.tokens)}</strong>
                        <span>{row.percent}%</span>
                      </span>
                    </div>
                    <div className="usage-ctx-row-track">
                      <i className={"usage-ctx-tone-" + row.tone} style={{ width: Math.max(row.tokens > 0 ? 1.5 : 0, row.share * 100) + "%" }} />
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <p className="usage-empty">No 4-part context breakdowns in this range yet.</p>
          )}
        </section>

        <section className="usage-card usage-ctx-ttft-card">
          <div className="usage-ctx-card-head">
            <h3>{hourly ? "Average TTFT by hour" : "Average TTFT by day"}</h3>
            {series.hasData && series.avgMs !== null && <span className="usage-ctx-ttft-pill">{formatTtft(series.avgMs)} avg</span>}
          </div>
          {series.hasData ? (
            <>
              <div className="usage-ctx-ttft-wrap" onMouseLeave={() => setFocusedBucket(null)}>
                <div
                  className="usage-ctx-ttft-avg-line"
                  style={{ bottom: Math.max(4, Math.min(96, Math.round(series.avgShare * 100))) + "%" }}
                  aria-hidden="true"
                />
                <div className="usage-ctx-ttft-bars" role="img" aria-label={(hourly ? "Average TTFT by hour" : "Average TTFT by day") + ", average " + formatTtft(series.avgMs)}>
                  {series.buckets.map((bucket, idx) => {
                    const heightPct = bucket.hasData ? Math.max(8, Math.round(bucket.share * 100)) : 4;
                    const tip = bucket.label + ": " + (bucket.hasData ? formatTtft(bucket.avgMs) : "no TTFT samples");
                    return (
                      <button
                        type="button"
                        key={bucket.date}
                        className={"usage-ctx-ttft-col" + (bucket.isLatest ? " latest" : bucket.hasData ? " measured" : " empty")}
                        aria-label={tip}
                        title={tip}
                        onMouseEnter={() => setFocusedBucket(idx)}
                        onFocus={() => setFocusedBucket(idx)}
                        onBlur={() => setFocusedBucket((cur) => (cur === idx ? null : cur))}
                      >
                        <i style={{ height: heightPct + "%" }} />
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="usage-axis">
                <small>{series.buckets[0]?.label ?? ""}</small>
                <small>
                  {activeBucket
                    ? activeBucket.label + ": " + (activeBucket.hasData ? formatTtft(activeBucket.avgMs) : "no samples")
                    : "dashed line = " + avgTag + " (" + formatTtft(series.avgMs) + ")"}
                </small>
                <small>{report.range ? (series.buckets[series.buckets.length - 1]?.label ?? "") : "Today"}</small>
              </div>
              {ctx.fastestChat && (
                <div className="usage-ctx-ttft-foot">
                  <span>
                    Fastest: <strong>{ctx.fastestChat.title}</strong> ({formatTtft(ctx.fastestChat.avgFirstTokenMs)})
                  </span>
                  {ctx.slowestChat && (
                    <span>
                      Slowest: <strong>{ctx.slowestChat.title}</strong> ({formatTtft(ctx.slowestChat.avgFirstTokenMs)})
                    </span>
                  )}
                </div>
              )}
            </>
          ) : (
            <p className="usage-empty">No TTFT measurements in this range yet.</p>
          )}
        </section>
      </div>

      <section className="usage-card">
        <div className="usage-ctx-table-head">
          <h3>Breakdown by chat</h3>
          <div className="chip-row" role="group" aria-label="Sort chats by">
            {CONTEXT_SORTS.map((opt) => (
              <button type="button" className="chip" key={opt.id} aria-pressed={sort === opt.id} onClick={() => setSort(opt.id)}>
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        {rows.length ? (
          <div className="usage-table-wrap">
            <table className="usage-table usage-ctx-table">
              <thead>
                <tr>
                  <th>Chat</th>
                  <th>Context split (Sys / Tools / Sub / Convo)</th>
                  <th>Avg ctx</th>
                  <th>Overhead</th>
                  <th>Avg TTFT</th>
                  <th>Cache</th>
                  <th>Cold misses</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const mini = chatSplitSegments(row);
                  const splitTitle = mini.length
                    ? mini.map((s) => s.label + " " + formatContextTokens(s.tokens) + " (" + s.percent + "%)").join(" · ")
                    : "No 4-part context breakdown";
                  return (
                    <tr
                      key={row.chatId}
                      className={openChat ? "usage-ctx-clickable" : undefined}
                      onClick={openChat ? () => openChat(row.chatId) : undefined}
                    >
                      <td>
                        {openChat ? (
                          <button
                            type="button"
                            className="usage-ctx-chat-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              openChat(row.chatId);
                            }}
                          >
                            <span className="usage-ctx-chat-name">{row.title}</span>
                            <small className="usage-ctx-chat-sub">
                              {row.botName} · {count(row.turns)} {row.turns === 1 ? "turn" : "turns"}
                            </small>
                          </button>
                        ) : (
                          <div className="usage-ctx-chat-static">
                            <span className="usage-ctx-chat-name">{row.title}</span>
                            <small className="usage-ctx-chat-sub">
                              {row.botName} · {count(row.turns)} {row.turns === 1 ? "turn" : "turns"}
                            </small>
                          </div>
                        )}
                      </td>
                      <td>
                        {mini.length ? (
                          <div className="usage-ctx-mini-bar" title={splitTitle} aria-label={splitTitle}>
                            {mini.map((seg) => (
                              <i key={seg.key} className={"usage-ctx-tone-" + seg.tone} style={{ flexGrow: Math.max(0.001, seg.share) }} />
                            ))}
                          </div>
                        ) : (
                          <span className="usage-ctx-muted">–</span>
                        )}
                      </td>
                      <td className={sort === "context" ? "usage-ctx-em" : undefined}>{row.avgContext !== null ? formatContextTokens(row.avgContext) : "–"}</td>
                      <td className={sort === "overhead" || (row.overheadPct !== null && row.overheadPct >= 40) ? "usage-ctx-em" : undefined}>
                        {row.overheadPct !== null ? row.overheadPct + "%" : "–"}
                      </td>
                      <td className={sort === "ttft" ? "usage-ctx-em" : undefined}>{formatTtft(row.avgFirstTokenMs)}</td>
                      <td className="usage-ctx-cache-cell">
                        <span className={"usage-ctx-cache-val tone-" + cacheTone(row.cache, cacheNow)}>
                          {row.cache ? formatCacheShort(row.cache, cacheNow) : "n/a"}
                        </span>
                        {row.ttlMismatch && (
                          <span className="usage-ctx-cache-flag" title="1h cache requested, 5m writes observed">
                            5m only
                          </span>
                        )}
                      </td>
                      <td className={sort === "coldMisses" || (row.coldMisses ?? 0) > 0 ? "usage-ctx-em" : undefined}>
                        {typeof row.coldMisses === "number" ? count(row.coldMisses) : "–"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="usage-empty">No chats measured in this range.</p>
        )}
      </section>
    </>
  );
}

type LimitsTarget =
  | { kind: "ready"; hostId?: string }
  | { kind: "update"; hostId: string; name: string }
  | { kind: "notice"; text: string };

function limitsTarget(state: State): LimitsTarget {
  const host = settingsComputer(state);
  if (memberTeam(state) || host?.member) return { kind: "notice", text: "Only the owner can see plans and limits." };
  if (host === undefined || (host && host.state !== "online")) return { kind: "notice", text: "Your computer is offline." };
  if (host && !host.capabilities?.includes("provider-usage-v1")) return { kind: "update", hostId: host.id, name: host.name };
  return { kind: "ready", hostId: state.remote?.unified ? host?.id ?? "local" : undefined };
}

/** Usage also opens outside Settings, where no parent supplies the computer's capabilities. */
function useLimitsTarget(supplied?: State): LimitsTarget {
  const [target, setTarget] = useState<LimitsTarget>({ kind: "notice", text: "Checking support…" });
  useEffect(() => {
    if (supplied) return;
    let pending = true;
    const receive = (state: State) => {
      pending = false;
      setTarget(limitsTarget(state));
    };
    const unsubscribe = api.subscribe(receive);
    void api.snapshot().then(
      (state) => { if (pending) receive(state); },
      () => { if (pending) setTarget({ kind: "notice", text: "Couldn't check whether your computer supports limits." }); },
    );
    return () => {
      pending = false;
      unsubscribe();
    };
  }, [supplied]);
  return supplied ? limitsTarget(supplied) : target;
}

function PlansLine({ hostId }: { hostId?: string }) {
  const { usage, error } = useProviderUsage(hostId);
  const plan = usage?.find((entry) => pickerLine(entry));
  if (error) return <small>Couldn't refresh limits</small>;
  if (plan) return <small>{plan.name} · {pickerLine(plan)?.text}</small>;
  return usage && !usage.length ? <small>No model provider is connected</small> : null;
}

/**
 * Usage's first screen: Today (on a computer with the cost reports), 7 and 30 days; input and output
 * as meters; the context window and the warmest cache where the computer measures them; then Plans
 * & limits and the full report, each one level down. Every figure is the report's own.
 */
function Summary({ days, pickDays, costReports, runCount, openReport, openLimits, limits }: {
  days: number;
  pickDays: (days: number) => void;
  costReports: boolean;
  runCount: number;
  openReport: (tab?: "context" | "cache") => void;
  openLimits: () => void;
  limits: LimitsTarget;
}) {
  const periods = summaryPeriods(costReports);
  const period = periods.find((p) => p.days === days)?.days ?? 7;
  const [answer, setAnswer] = useState<{ days: number; report: UsageReport; at: number; tries: number }>();
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let live = true;
    setFailed(false);
    api
      .usage(period)
      .then((report) => {
        if (!live) return;
        const at = Date.now();
        setNow(at);
        setAnswer({ days: period, report, tries, at });
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [period, runCount, tries]);
  const kept = answer?.days === period ? answer : undefined;
  const report = kept?.report;
  const summary = report ? usageSummary(asReport(report), now) : undefined;
  const ticking = !!summary?.cache?.live;
  useEffect(() => {
    if (!ticking) return;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [ticking]);
  const stale = !!kept && (failed || kept.tries !== tries);
  return (
    <div className="usage-summary">
      <div className="segmented usage-periods" role="group" aria-label="Period">
        {periods.map((p) => (
          <button type="button" key={p.days} aria-pressed={period === p.days} onClick={() => pickDays(p.days)}>
            {p.label}
          </button>
        ))}
      </div>
      {!summary ? (
        failed ? (
          <section className="usage-card usage-summary-problem" role="alert">
            <p>Couldn't read usage. Check the connection to your computer.</p>
            <button type="button" className="btn small" onClick={() => setTries((n) => n + 1)}>
              Try again
            </button>
          </section>
        ) : (
          <LoadingGrid compact label="Loading usage" />
        )
      ) : (
        <>
          <h3 className="usage-label">Tokens</h3>
          {stale && (
            <small className="usage-stale" role="status">
              {failed ? "Couldn't update · last read " : "Updating · last read "}
              {new Date(kept.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
              {failed && (
                <button type="button" className="btn small quiet" onClick={() => setTries((n) => n + 1)}>
                  Try again
                </button>
              )}
            </small>
          )}
          <section className="usage-card usage-meters" aria-label="Tokens">
            {summary.meters.length ? (
              summary.meters.map((meter) => (
                <div className="usage-meter" key={meter.id}>
                  <div className="usage-meter-head">
                    <strong>{meter.label}</strong>
                    <strong className="usage-meter-value">{meter.value}</strong>
                  </div>
                  <div className={"usage-meter-track " + meter.id} role="meter" aria-label={meter.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={meter.percent} aria-valuetext={meter.valueText}>
                    <i style={{ width: meter.percent + "%" }} />
                  </div>
                  <small>{meter.note + " · " + meter.percent + "% of tokens"}</small>
                </div>
              ))
            ) : (
              <small className="usage-empty">{summary.message}</small>
            )}
          </section>
          {(summary.context || summary.cache) && (
            <>
              <h3 className="usage-label">Context and cache</h3>
              <div className="usage-rows">
                {summary.context && (
                  <button type="button" data-detail="context" className="usage-row-link" onClick={() => openReport("context")}>
                    <Gauge size={15} aria-hidden="true" />
                    <span>
                      <strong>Context window</strong>
                      <small>Average a turn · {summary.context.note}</small>
                    </span>
                    <b className="usage-row-value">{summary.context.value}</b>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                )}
                {summary.cache && (
                  <button type="button" data-detail="cache" className="usage-row-link" onClick={() => openReport("cache")}>
                    <Clock3 size={15} aria-hidden="true" />
                    <span>
                      <strong>Cache</strong>
                      <small>{summary.cache.note}</small>
                    </span>
                    <b className={"usage-row-value tone-" + (summary.cache.tone ?? "muted")}>{summary.cache.value}</b>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            </>
          )}
        </>
      )}
      <h3 className="usage-label">Plans</h3>
      <div className="usage-rows">
        <button type="button" data-detail="limits" className="usage-row-link" onClick={openLimits}>
          <CreditCard size={15} aria-hidden="true" />
          <span>
            <strong>Plans & limits</strong>
            {limits.kind === "ready" ? <PlansLine hostId={limits.hostId} /> : (
              <small>{limits.kind === "update" ? "Update Botkins on your computer" : limits.text}</small>
            )}
          </span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
        <button type="button" data-detail="report" className="usage-row-link" onClick={() => openReport()}>
          <FileChartColumn size={15} aria-hidden="true" />
          <span>
            <strong>Full report</strong>
            <small>Cost, context, harnesses, models, bots, activity and export</small>
          </span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/**
 * Usage: the summary first, then one level down the full report in tabs (Overview, Context, a
 * comparison of harnesses, models and bots, Activity, and the providers' plans and limits) or Plans &
 * limits alone. The range, harness, and bot picked in the report narrow every tab, and the export.
 */
export default function Usage({
  runCount,
  costReports: hostCostReports = true,
  state,
  canRedeemResetCredits = false,
  views = [],
  saveViews,
  openChat,
}: {
  runCount: number;
  costReports?: boolean;
  state?: State;
  canRedeemResetCredits?: boolean;
  views?: UsageView[];
  saveViews?: (views: UsageView[]) => Promise<void> | void;
  openChat?: (chatId: string) => void;
}) {
  const [days, setDaysState] = useState(7);
  const detail = useDetail();
  const limits = useLimitsTarget(state);
  const level = !detail.page ? "summary" : detail.page === "limits" ? "limits" : "report";
  // A custom range in place of the days, and the span it was picked as ("Last 6 hours"), if one.
  const [range, setRangeState] = useState<TimeRange | null>(pickedRange);
  const [span, setSpan] = useState<number | null>(null);
  const [picking, setPicking] = useState(false);
  const setDays = (d: number) => {
    pickedRange = null;
    setRangeState(null);
    setSpan(null);
    setDaysState(d);
  };
  const setRange = (next: TimeRange, last: number | null = null) => {
    pickedRange = next;
    setRangeState(next);
    setSpan(last);
    setPicking(false);
  };
  const [group, setGroup] = useState<UsageGroup>("day");
  const prices = useDetail();
  const [harness, setHarness] = useState(pickedHarness);
  const [botId, setBotId] = useState(pickedBot);
  const [tab, setTabState] = useState<UsageTab>(pickedTab);
  const [report, setReport] = useState<UsageReport>();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [exporting, setExporting] = useState(false);
  // A computer from before the cost reports takes only a harness and a range, and only 7, 30 or 90 days.
  const costReports = hostCostReports && typeof api.usagePrices === "function";
  const grouped = costReports && group !== "day";
  const activeBot = costReports && botId ? botId : "";
  const filter: UsageFilter | undefined =
    harness || activeBot || range || grouped
      ? { ...(harness && { harness }), ...(activeBot && { botId: activeBot }), ...(range && { range }), ...(grouped && { group }) }
      : undefined;
  const pick = (id: string) => {
    pickedHarness = id;
    setHarness(id);
  };
  const pickBot = (id: string) => {
    pickedBot = id;
    setBotId(id);
  };
  const setTab = (next: UsageTab) => {
    pickedTab = next;
    prices.back();
    setTabState(next);
  };
  useEffect(() => {
    if (level !== "report") return;
    let live = true;
    setError("");
    setReport(undefined);
    api
      .usage(days, filter)
      .then((r) => {
        if (!live) return;
        // A computer from before the harness filter answers for every harness: the choice goes.
        if (harness && !r.harnesses) pick("");
        if (activeBot && !r.bots && !r.botId) pickBot("");
        // One from before custom ranges answers for the days: the range goes.
        if (range && !r.range) setDays(days);
        setReport(r);
      })
      .catch(() => live && setError("Couldn't read the report. Check the connection and try again."));
    return () => {
      live = false;
    };
  }, [level, days, harness, activeBot, group, range?.from, range?.to, runCount]);
  // What is open now, as a saved view would keep it.
  const currentView: Omit<UsageView, "id" | "name"> = { tab, ...(harness && { harness }), range: range ? (span ? { last: span } : range) : ({ days } as ViewRange) };
  const openView = (view: UsageView) => {
    setTab(view.tab);
    pick(view.harness ?? "");
    const r = viewRange(view.range);
    if (r) setRange(r, "last" in view.range ? view.range.last : null);
    else setDays((view.range as { days: number }).days);
  };
  const harnesses = harnessOptions(report, harness);
  const bots = botOptions(report, activeBot);
  // A computer from before the export menu only makes the old CSV.
  const canExport = typeof api.saveUsageExport === "function";
  const back = <DetailBack to="Usage" back={detail.back} />;
  const plans = limits.kind === "ready" ? (
    <ProviderLimits key={limits.hostId} hostId={limits.hostId} canRedeemResetCredits={canRedeemResetCredits} />
  ) : limits.kind === "update" ? (
    <UpdateHost key={limits.hostId} name={limits.name} hostId={limits.hostId} what="see plans and limits" />
  ) : <p className="set-foot" role="status">{limits.text}</p>;
  if (level === "summary")
    return (
      <div className="usage" {...detail.pane}>
        <Summary
          days={range ? 0 : days}
          pickDays={setDays}
          costReports={costReports}
          limits={limits}
          runCount={runCount}
          openReport={(next) => {
            if (next) setTab("context");
            else if (tab === "limits") setTab("overview");
            detail.open(next ?? "report");
          }}
          openLimits={() => detail.open("limits")}
        />
      </div>
    );
  if (level === "limits")
    return (
      <div className="usage" {...detail.pane}>
        {back}
        {plans}
      </div>
    );
  const fullReport = (
    <div {...prices.pane}>
      {prices.page ? <DetailBack to="Full report" back={prices.back} /> : back}
      <div className="segmented usage-tabs" role="tablist" aria-label="Usage">
        {USAGE_TABS.map((t) => (
          <button type="button" role="tab" key={t.id} aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === "limits" ? (
        plans
      ) : prices.page && costReports ? (
        <Prices fail={(e) => setError(String(e instanceof Error ? e.message : e))} />
      ) : (
        <>
          <div className="usage-top">
            <div className="usage-filters">
              <div className="chip-row usage-range" role="group" aria-label="Range">
                {(costReports ? RANGE_CHOICES : RANGE_CHOICES.filter((r) => OLD_RANGES.includes(r.days))).map((r) => (
                  <button type="button" className="chip" key={r.days} aria-pressed={!range && days === r.days} onClick={() => setDays(r.days)}>
                    {r.label}
                  </button>
                ))}
                <button type="button" className="chip" aria-pressed={!!range} onClick={() => setPicking(true)} title={range ? rangeLabel(range) : "Pick a start and an end"}>
                  <CalendarRange size={14} />
                  {range ? (span ? "Last " + (QUICK_SPANS.find((q) => q.ms === span)?.label.replace(/^Last /, "") ?? rangeLabel(range)) : rangeLabel(range)) : "Custom"}
                </button>
              </div>
              {costReports && tab === "overview" && (
                <div className="chip-row usage-group" role="group" aria-label="Group by">
                  {GROUPS.map((g) => (
                    <button type="button" className="chip" key={g.id} aria-pressed={group === g.id} onClick={() => setGroup(g.id)}>
                      {g.label}
                    </button>
                  ))}
                </div>
              )}
              {report?.harnesses && (
                <select className="usage-harness" aria-label="Harness" value={harness} onChange={(e) => pick(e.target.value)}>
                  <option value="">All harnesses</option>
                  {harnesses.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.label}
                    </option>
                  ))}
                </select>
              )}
              {costReports && report?.bots && (bots.length > 0 || activeBot) && (
                <select className="usage-harness usage-bot" aria-label="Bot" value={activeBot} onChange={(e) => pickBot(e.target.value)}>
                  <option value="">All bots</option>
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="usage-actions">
            {saveViews && (
              <ViewsMenu
                views={views}
                current={currentView}
                open={openView}
                save={(name) => void saveViews([...views, { id: newViewId(), name, ...currentView }])}
                remove={(view) => void saveViews(views.filter((v) => v.id !== view.id))}
              />
            )}
            <button
              type="button"
              className="btn small"
              disabled={!report?.totals.turns || days === 1}
              title={days === 1 ? "Exports cover 7, 30 or 90 days" : undefined}
              onClick={() => {
                if (canExport) {
                  setExporting(true);
                  return;
                }
                const legacyFilter: UsageFilter | undefined = harness || range ? { ...(harness && { harness }), ...(range && { range }) } : undefined;
                void api
                  .exportUsage(days, legacyFilter)
                  .then((saved) => setNote(saved ? "Exported." : ""))
                  .catch((e) => setError(String(e)));
              }}
            >
              <Download size={14} />
              Export
            </button>
            </div>
          </div>
          {error && <p role="alert">{error}</p>}
          {note && <small role="status">{note}</small>}
          {report && (
            <div role="tabpanel" aria-label={USAGE_TABS.find((t) => t.id === tab)!.label}>
              {tab === "overview" && <Overview report={report} days={days} openPrices={costReports ? () => prices.open("prices") : undefined} />}
              {tab === "context" && <ContextTab report={report} days={days} openChat={openChat} />}
              {(tab === "harnesses" || tab === "models" || tab === "bots") && <Breakdown report={report} grouping={tab} />}
              {tab === "activity" && <Activity report={report} />}
            </div>
          )}
        </>
      )}
      {tab === "limits" && limits.kind === "ready" && canExport && (
        <div className="usage-top usage-limits-export">
          <span />
          <button
            type="button"
            className="btn small"
            disabled={days === 1}
            title={days === 1 ? "Exports cover 7, 30 or 90 days" : undefined}
            onClick={() => setExporting(true)}
          >
            <Download size={14} />
            Export
          </button>
        </div>
      )}
      {exporting && (
        <ExportDialog
          days={days}
          range={range}
          harness={harness}
          botId={report?.bots && activeBot ? activeBot : ""}
          botLabel={report?.bots && activeBot ? (bots.find((b) => b.id === activeBot)?.name ?? activeBot) : ""}
          tab={tab}
          close={() => setExporting(false)}
          done={setNote}
        />
      )}
      {picking && <CustomRange value={range} close={() => setPicking(false)} apply={(r) => setRange(r, QUICK_SPANS.some((q) => Math.abs(r.to - r.from - q.ms) < 1000 && Math.abs(r.to - Date.now()) < 5000) ? r.to - r.from : null)} />}
    </div>
  );
  return <div className="usage" {...detail.pane}>{fullReport}</div>;
}
