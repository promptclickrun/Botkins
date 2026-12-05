import { useEffect, useRef, useState } from "react";
import { BarChart3, Download, X } from "lucide-react";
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
} from "./shared/usageView";
import "./routines.css";
import "./usage.css";

const api = window.botkins;
const RANGES = [7, 30, 90];
/** The harness and tab picked on Usage, kept while the app is open. */
let pickedHarness = "";
let pickedTab: UsageTab = "overview";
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
  const peak = Math.max(1, ...report.byDay.map((d) => d.input + d.output));
  const hasTokens = t.input + t.output > 0;
  return (
    <section className="usage-chart usage-card" aria-label="Tokens by day">
      <h3>Tokens by day</h3>
      {hasTokens ? (
        <div className={"usage-bars d" + days} role="img" aria-label={"Tokens per day over the last " + days + " days"}>
          {report.byDay.map((d) => (
            <span key={d.date} title={dayLabel(d.date, { month: "short", day: "numeric" }) + ": " + d.turns + " turns, " + tokens(d.input) + " in, " + tokens(d.output) + " out"}>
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
          <small>{dayLabel(report.byDay[0].date, { month: "short", day: "numeric" })}</small>
          <small className="usage-legend">
            <i className="in" /> Input <i className="out" /> Output
          </small>
          <small>Today</small>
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

/** Export: CSV, PNG or HTML, of this view or the full report; PNG and HTML as on the phone or as here. */
function ExportDialog({ days, harness, tab, close, done }: { days: number; harness: string; tab: UsageTab; close: () => void; done: (note: string) => void }) {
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
      const saved = await api.saveUsageExport({ days, tab, scope, format, ...(harness && scope === "view" && { harness }), ...(format !== "csv" && { orientation }), ...(dark && format !== "csv" && { dark }) });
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
      <Choice label="What" value={scope} set={setScope} options={EXPORT_SCOPES.map((s) => (s.id === "view" ? { ...s, note: tabName + " · " + days + " days" + (harness ? " · " + harness : "") } : s))} />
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
export default function Usage({ runCount }: { runCount: number }) {
  const [days, setDays] = useState(30);
  const [harness, setHarness] = useState(pickedHarness);
  const [tab, setTabState] = useState<UsageTab>(pickedTab);
  const [report, setReport] = useState<UsageReport>();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [exporting, setExporting] = useState(false);
  const filter: UsageFilter | undefined = harness ? { harness } : undefined;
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
        setReport(r);
      })
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [days, harness, runCount]);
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
                  <button type="button" className="chip" key={d} aria-pressed={days === d} onClick={() => setDays(d)}>
                    {d} days
                  </button>
                ))}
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
      {exporting && <ExportDialog days={days} harness={harness} tab={tab} close={() => setExporting(false)} done={setNote} />}
    </div>
  );
}

