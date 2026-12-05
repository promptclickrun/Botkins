import { useEffect, useRef, useState } from "react";
import { BarChart3, Bookmark, CalendarRange, Download, Trash2, X } from "lucide-react";
import type { UsageFilter, UsageReport } from "./types";
import ProviderIcon from "./ProviderIcon";
import { useModelCatalog, friendlyModel } from "./providers";
import ProviderLimits from "./ProviderLimits";
import {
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
  overviewMetrics,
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
const RANGES = [7, 30, 90];
/** The harness and tab picked on Usage, kept while the app is open. */
let pickedHarness = "";
let pickedTab: UsageTab = "overview";
let pickedRange: TimeRange | null = null;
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
      {overviewMetrics(asReport(report)).map((m) => (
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
  return (id: string, provider?: string) => models.find((m) => m.id === id && (!provider || m.provider === provider))?.name ?? friendlyModel(id);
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

/** Overview: the five figures, tokens by day, and two harness comparisons at a glance. */
function Overview({ report, days }: { report: UsageReport; days: number }) {
  const rows = compareRows(asReport(report), "harnesses");
  return (
    <>
      <Metrics report={report} />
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
    <dialog ref={ref} className="task-dialog pick-dialog usage-range-dialog" aria-label="Custom range" onCancel={close} onClose={close}>
      <div className="sectionhead">
        <h2>Custom range</h2>
        <button type="button" aria-label="Close dialog" onClick={close}>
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
        <button type="button" className="btn" onClick={close}>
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
        <dialog ref={ref} className="task-dialog pick-dialog usage-views" aria-label="Saved views" onCancel={close} onClose={close}>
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
function ExportDialog({ days, range, harness, tab, close, done }: { days: number; range: TimeRange | null; harness: string; tab: UsageTab; close: () => void; done: (note: string) => void }) {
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
      const saved = await api.saveUsageExport({ days, tab, scope, format, ...(range && { range }), ...(harness && scope === "view" && { harness }), ...(format !== "csv" && { orientation }), ...(dark && format !== "csv" && { dark }) });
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
    <dialog ref={ref} className="task-dialog pick-dialog usage-export" aria-label="Export usage" onCancel={close} onClose={close}>
      <div className="sectionhead">
        <h2>Export usage</h2>
        <button type="button" aria-label="Close dialog" onClick={close}>
          <X size={19} />
        </button>
      </div>
      {range && <small className="usage-note">Both use the custom range: {rangeLabel(range)}.</small>}
      <Choice label="What" value={scope} set={setScope} options={EXPORT_SCOPES.map((s) => (s.id === "view" ? { ...s, note: tabName + " · " + (range ? rangeLabel(range) : days + " days") + (harness ? " · " + harness : "") } : s))} />
      <Choice label="Export as" value={format} set={setFormat} options={EXPORT_FORMATS} />
      {format !== "csv" && <Choice label="Layout" value={orientation} set={setOrientation} options={EXPORT_ORIENTATIONS} />}
      {error && <p role="alert">{error}</p>}
      <div className="row-actions">
        <button type="button" className="btn" onClick={close}>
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

/**
 * Usage in tabs: Overview, a comparison of harnesses, models and bots, Activity, and the providers'
 * plans and limits. The range and a harness picked above narrow every tab, and the export.
 */
export default function Usage({ runCount, views = [], saveViews }: { runCount: number; views?: UsageView[]; saveViews?: (views: UsageView[]) => Promise<void> | void }) {
  const [days, setDaysState] = useState(30);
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
  const [harness, setHarness] = useState(pickedHarness);
  const [tab, setTabState] = useState<UsageTab>(pickedTab);
  const [report, setReport] = useState<UsageReport>();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [exporting, setExporting] = useState(false);
  const filter: UsageFilter | undefined = harness || range ? { ...(harness && { harness }), ...(range && { range }) } : undefined;
  const pick = (id: string) => {
    pickedHarness = id;
    setHarness(id);
  };
  const setTab = (next: UsageTab) => {
    pickedTab = next;
    setTabState(next);
  };
  useEffect(() => {
    let live = true;
    api
      .usage(days, filter)
      .then((r) => {
        if (!live) return;
        // A computer from before the harness filter answers for every harness: the choice goes.
        if (harness && !r.harnesses) pick("");
        // One from before custom ranges answers for the days: the range goes.
        if (range && !r.range) setDays(days);
        setReport(r);
      })
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [days, harness, range?.from, range?.to, runCount]);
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
  // A computer from before the export menu only makes the old CSV.
  const canExport = typeof api.saveUsageExport === "function";
  return (
    <div className="usage">
      <div className="segmented usage-tabs" role="tablist" aria-label="Usage">
        {USAGE_TABS.map((t) => (
          <button type="button" role="tab" key={t.id} aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === "limits" ? (
        <ProviderLimits />
      ) : (
        <>
          <div className="usage-top">
            <div className="usage-filters">
              <div className="chip-row usage-range" role="group" aria-label="Range">
                {RANGES.map((d) => (
                  <button type="button" className="chip" key={d} aria-pressed={!range && days === d} onClick={() => setDays(d)}>
                    {d} days
                  </button>
                ))}
                <button type="button" className="chip" aria-pressed={!!range} onClick={() => setPicking(true)} title={range ? rangeLabel(range) : "Pick a start and an end"}>
                  <CalendarRange size={14} />
                  {range ? (span ? "Last " + (QUICK_SPANS.find((q) => q.ms === span)?.label.replace(/^Last /, "") ?? rangeLabel(range)) : rangeLabel(range)) : "Custom"}
                </button>
              </div>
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
              disabled={!report?.totals.turns}
              onClick={() => (canExport ? setExporting(true) : void api.exportUsage(days, filter).then((saved) => setNote(saved ? "Exported." : "")).catch((e) => setError(String(e))))}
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
              {tab === "overview" && <Overview report={report} days={days} />}
              {(tab === "harnesses" || tab === "models" || tab === "bots") && <Breakdown report={report} grouping={tab} />}
              {tab === "activity" && <Activity report={report} />}
            </div>
          )}
        </>
      )}
      {tab === "limits" && canExport && (
        <div className="usage-top usage-limits-export">
          <span />
          <button type="button" className="btn small" onClick={() => setExporting(true)}>
            <Download size={14} />
            Export
          </button>
        </div>
      )}
      {exporting && <ExportDialog days={days} range={range} harness={harness} tab={tab} close={() => setExporting(false)} done={setNote} />}
      {picking && <CustomRange value={range} close={() => setPicking(false)} apply={(r) => setRange(r, QUICK_SPANS.some((q) => Math.abs(r.to - r.from - q.ms) < 1000 && Math.abs(r.to - Date.now()) < 5000) ? r.to - r.from : null)} />}
    </div>
  );
}

