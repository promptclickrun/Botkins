// The usage export as files: a CSV, or one self-contained HTML page (also the source of the PNG).
// Portrait lays the page out the way the phone shows Usage; landscape the way the computer does.
// "view" is one tab with its range and harness; "full" is every tab of the range, every harness.
// No scripts, nothing loads from anywhere: styles and brand marks are inline.
// Pure, so desktop/generated/usage-export-doc.mjs can carry it into the main process.
import { MARKS } from "./providerMarks";
import {
  brandColor,
  markOf,
  chartBars,
  chatSplitSegments,
  COMPARE_CHARTS,
  COMPARE_COLUMNS,
  compareRows,
  contextDataStatus,
  contextSplitRows,
  contextSplitSegments,
  count,
  duration,
  formatContextTokens,
  formatTtft,
  type Grouping,
  harnessShares,
  hourLabel,
  money,
  outcomes,
  overviewMetrics,
  quietColor,
  rangeLabel,
  RANGES,
  bucketLabel,
  sortChatContextRows,
  SOURCE_COLORS,
  tabLabel,
  tokens,
  ttftSeries,
  type CompareRow,
  type Report,
  type UsageExportRequest,
  type UsageTab,
  USAGE_TABS,
} from "./usageView";

/** A plan's limits, as the computer reads them (docs/PROVIDER_USAGE.md). */
export type LimitsCard = { provider: string; name: string; plan?: string; limits: { label: string; percentUsed?: number; percentRemaining?: number; unlimited?: boolean; used?: number; limit?: number; unit?: string }[]; note?: string; error?: string };

const esc = (text: unknown) => String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A brand's mark as inline SVG, or its initial on a tile in its color. */
export function markSvg(id: string | undefined, size: number, color: string, label = "") {
  const mark = id ? MARKS[id] : undefined;
  if (!mark) return `<span class="mk tile" style="width:${size}px;height:${size}px;background:${color}">${esc((label || id || "?").trim().charAt(0).toUpperCase())}</span>`;
  const paths = mark.paths.map((p) => `<path d="${p.d}"${p.fill ? ` fill="${p.fill}"` : ""}${p.evenOdd ? ' fill-rule="evenodd" clip-rule="evenodd"' : ""}/>`).join("");
  return `<svg class="mk" width="${size}" height="${size}" viewBox="${mark.viewBox}" fill="${mark.fill ?? "currentColor"}" aria-hidden="true">${paths}</svg>`;
}

// ── CSV ───────────────────────────────────────────────────────────────────────────────────────
function cell(v: unknown) {
  if (typeof v === "number") return String(Math.round(v * 1e6) / 1e6);
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r']/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
const csvOf = (rows: unknown[][]) => rows.map((r) => r.map(cell).join(",")).join("\n") + "\n";
const num = (value: number | null | undefined) => (typeof value === "number" ? value : "");
const totalsCells = (t: Report["totals"]) => [t.turns, t.input, t.output, t.cacheRead, t.cacheWrite ?? "", num(t.cacheHitRate), t.priced ? t.cost : "", t.aiCredits || "", num(t.performance?.medianMs), num(t.performance?.firstTokenMs), num(t.performance?.firstPromptTokens), num(t.performance?.toolSchemaTokens), num(t.performance?.toolsPerTurn), t.performance?.finished ?? "", t.performance?.failed ?? "", t.performance?.stopped ?? "", t.performance?.interrupted ?? ""];
const TOTALS_HEAD = ["turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cache_hit_rate", "cost_usd", "ai_credits", "median_turn_ms", "median_first_token_ms", "median_first_prompt_tokens", "median_tool_schema_tokens", "tools_per_turn", "finished", "failed", "stopped", "interrupted"];

/** The table a tab shows, as CSV: Overview is its days, Context its chats, a breakdown its rows, Activity its sources and hours, limits each limit. */
export function tabCsv(report: Report, tab: UsageTab, limits: LimitsCard[] = []) {
  if (tab === "overview") return csvOf([["date", ...TOTALS_HEAD.slice(0, 8)], ...report.byDay.map((d) => [d.date, ...totalsCells(d).slice(0, 8)])]);
  if (tab === "context")
    return csvOf([
      ["chat", "bot", "turns", "avg_context_tokens", "peak_context_tokens", "system_tokens", "tools_tokens", "subagents_tokens", "conversation_tokens", "overhead_pct", "avg_ttft_ms", "p50_ttft_ms"],
      ...sortChatContextRows(report.byChatContext ?? [], "context").map((row) => [
        row.title,
        row.botName,
        row.turns,
        num(row.avgContext),
        num(row.peakContext),
        num(row.system),
        num(row.tools),
        num(row.subagents),
        num(row.conversation),
        num(row.overheadPct),
        num(row.avgFirstTokenMs),
        num(row.p50FirstTokenMs),
      ]),
    ]);
  if (tab === "harnesses") return csvOf([["harness", "label", ...TOTALS_HEAD], ...(report.byHarness ?? []).map((r) => [r.harness, r.label, ...totalsCells(r)])]);
  if (tab === "models") return csvOf([["model", "provider", ...TOTALS_HEAD], ...report.byModel.map((r) => [r.model, r.provider ?? "", ...totalsCells(r)])]);
  if (tab === "bots") return csvOf([["bot", ...TOTALS_HEAD], ...report.byBot.map((r) => [r.name, ...totalsCells(r)])]);
  if (tab === "activity")
    return csvOf([["kind", "name", "turns", "tokens"], ...(report.bySource ?? []).map((s) => ["source", s.label, s.turns, s.input + s.output]), ...(report.byHour ?? []).map((h) => ["hour", String(h.hour).padStart(2, "0") + ":00", h.turns, h.tokens])]);
  return csvOf([["provider", "plan", "limit", "percent_used", "used", "limit_amount", "unit", "unlimited"], ...limits.flatMap((c) => c.limits.map((l) => [c.name, c.plan ?? "", l.label, num(l.percentUsed ?? (typeof l.percentRemaining === "number" ? 100 - l.percentRemaining : undefined)), num(l.used), num(l.limit), l.unit ?? "", l.unlimited ? "yes" : ""]))]);
}

// ── HTML ──────────────────────────────────────────────────────────────────────────────────────
type Shape = "portrait" | "landscape";
type Page = { report: Report; full: Report; limits: LimitsCard[]; request: UsageExportRequest; made: Date; modelName?: (id: string, provider?: string) => string };

function metricsHtml(report: Report, shape: Shape) {
  return `<div class="metrics ${shape}">${overviewMetrics(report)
    .map((m) => `<div class="metric"><small>${esc(m.label)}</small><b>${esc(m.value)}</b>${m.note ? `<i>${esc(m.note)}</i>` : ""}</div>`)
    .join("")}</div>`;
}
function dayChart(report: Report) {
  const peak = Math.max(1, ...report.byDay.map((d) => d.input + d.output));
  if (!report.byDay.some((d) => d.input + d.output)) return `<div class="empty">No turns in this range.</div>`;
  const bars = report.byDay
    .map((d) => {
      const all = d.input + d.output;
      return `<span title="${esc(bucketLabel(d.date))}"><i style="height:${(all / peak) * 100}%"><i style="height:${all ? (d.output / all) * 100 : 0}%"></i></i></span>`;
    })
    .join("");
  return `<div class="days">${bars}</div><div class="axis"><small>${esc(bucketLabel(report.byDay[0].date))}</small><small class="legend"><b class="in"></b>Input <b class="out"></b>Output</small><small>${esc(report.range ? bucketLabel(report.byDay[report.byDay.length - 1].date) : "Today")}</small></div>`;
}
function barsHtml(bars: ReturnType<typeof chartBars>) {
  if (!bars.length) return `<div class="empty">Not recorded for these turns.</div>`;
  return bars.map((b) => `<div class="hb"><span class="who">${markSvg(b.mark, 14, b.color, b.label)}${esc(b.label)}</span><span class="track"><i style="width:${Math.max(2, b.share * 100)}%;background:${b.color}"></i></span><em>${esc(b.text)}</em></div>`).join("");
}
function shareChart(report: Report) {
  const { harnesses, days } = harnessShares(report);
  if (harnesses.length < 2 || !days.some((d) => d.sum)) return "";
  const width = 600, height = 140, step = width / Math.max(1, days.length - 1);
  // Stacked areas from the bottom up, largest harness at the bottom.
  const tops = days.map(() => 0);
  const layers = harnesses.map((h, i) => {
    const lower = tops.slice();
    days.forEach((d, j) => (tops[j] += d.sum ? d.shares[i] : 0));
    const up = tops.map((v, j) => `${(j * step).toFixed(1)},${(height - v * height).toFixed(1)}`);
    const down = lower.map((v, j) => `${(j * step).toFixed(1)},${(height - v * height).toFixed(1)}`).reverse();
    return `<polygon points="${[...up, ...down].join(" ")}" fill="${h.color}"/>`;
  });
  const legend = harnesses.map((h) => `<span><b style="background:${h.color}"></b>${esc(h.label)}</span>`).join("");
  return `<section class="card"><h3>Share of tokens over time</h3><svg class="area" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">${layers.join("")}</svg><div class="legend2">${legend}</div></section>`;
}
function compareTable(rows: CompareRow[], shape: Shape, heading: string) {
  if (!rows.length) return `<section class="card"><h3>${esc(heading)}</h3><div class="empty">No turns in this range.</div></section>`;
  if (shape === "portrait")
    return `<section><h4 class="label">${esc(heading)}</h4><div class="group">${rows
      .map(
        (r) =>
          `<div class="row"><span class="lead">${markSvg(r.mark, 22, r.color, r.label)}</span><span class="body"><b>${esc(r.label)}</b><small>${esc(
            [COMPARE_COLUMNS[0], COMPARE_COLUMNS[1], COMPARE_COLUMNS[2], COMPARE_COLUMNS[5]].map((c) => c.value(r.totals) + " " + c.label.toLowerCase()).join(" · "),
          )}</small></span><span class="val">${esc(COMPARE_COLUMNS[3].value(r.totals))}</span></div>`,
      )
      .join("")}</div></section>`;
  const head = `<tr><th>${esc(heading.replace(/^Compare /, "").replace(/^./, (c) => c.toUpperCase()))}</th>${COMPARE_COLUMNS.map((c) => `<th class="n">${esc(c.label)}</th>`).join("")}</tr>`;
  const body = rows.map((r) => `<tr><td><span class="who">${markSvg(r.mark, 15, r.color, r.label)}${esc(r.label)}</span></td>${COMPARE_COLUMNS.map((c) => `<td class="n">${esc(c.value(r.totals))}</td>`).join("")}</tr>`).join("");
  return `<section class="card"><h3>${esc(heading)}</h3><table>${head}${body}</table></section>`;
}
function breakdownTab(report: Report, grouping: Grouping, shape: Shape, modelName?: Page["modelName"]) {
  const rows = compareRows(report, grouping, modelName);
  const charts = COMPARE_CHARTS.map((chart) => {
    const column = COMPARE_COLUMNS.find((c) => c.id === chart.id)!;
    return `<section class="card"><h3>${esc(chart.title)}</h3>${barsHtml(chartBars(rows, column.measure!, column.value))}<p class="note">${esc(chart.note)}</p></section>`;
  }).join("");
  const noun = grouping === "harnesses" ? "harnesses" : grouping === "models" ? "models" : "bots";
  return `<div class="grid">${charts}</div>${grouping === "harnesses" ? shareChart(report) : ""}${compareTable(rows, shape, "Compare " + noun)}`;
}
function activityTab(report: Report) {
  const segments = outcomes(report.totals);
  const all = segments.reduce((sum, s) => sum + s.amount, 0);
  const outcome = all
    ? `<div class="stack">${segments.map((s) => `<i style="width:${(s.amount / all) * 100}%;background:${s.color}"></i>`).join("")}</div><div class="legend2">${segments.map((s) => `<span><b style="background:${s.color}"></b>${esc(s.label)} ${count(s.amount)}</span>`).join("")}</div>`
    : `<div class="empty">No turns in this range.</div>`;
  const sources = report.bySource ?? [];
  const peak = Math.max(1, ...sources.map((s) => s.turns));
  const sourceBars = sources.length
    ? sources.map((s) => `<div class="hb"><span class="who"><b class="dot" style="background:${SOURCE_COLORS[s.source] ?? quietColor(s.source)}"></b>${esc(s.label)}</span><span class="track"><i style="width:${(s.turns / peak) * 100}%;background:${SOURCE_COLORS[s.source] ?? quietColor(s.source)}"></i></span><em>${count(s.turns)}</em></div>`).join("")
    : `<div class="empty">No turns in this range.</div>`;
  const hours = report.byHour ?? [];
  const hourPeak = Math.max(1, ...hours.map((h) => h.turns));
  const hourBars = hours.length
    ? `<div class="hours">${hours.map((h) => `<span title="${hourLabel(h.hour)}: ${h.turns} turns"><i style="height:${(h.turns / hourPeak) * 100}%"></i></span>`).join("")}</div><div class="axis"><small>12a</small><small>6a</small><small>12p</small><small>6p</small><small>11p</small></div>`
    : `<div class="empty">This computer doesn't report hours.</div>`;
  return `<div class="grid"><section class="card"><h3>How turns ended</h3>${outcome}</section><section class="card"><h3>Where turns came from</h3>${sourceBars}</section></div><section class="card"><h3>Busiest hours</h3>${hourBars}<p class="note">Turns started in each hour of the day, on this computer's clock.</p></section>`;
}
function limitsTab(limits: LimitsCard[]) {
  if (!limits.length) return `<section class="card"><div class="empty">No provider is signed in, so there is no plan to show.</div></section>`;
  return limits
    .map((card) => {
      const rows = card.limits
        .map((l) => {
          const used = typeof l.percentUsed === "number" ? l.percentUsed : typeof l.percentRemaining === "number" ? 100 - l.percentRemaining : null;
          const right = l.unlimited ? "Unlimited" : used === null ? "" : Math.round(100 - used) + "% left";
          return `<div class="limit"><div class="lrow"><span>${esc(l.label)}</span><b>${esc(right)}</b></div>${used === null || l.unlimited ? "" : `<span class="track"><i style="width:${used}%;background:${(markColor(card.provider))}"></i></span>`}${typeof l.used === "number" && typeof l.limit === "number" ? `<small>${count(l.used)} of ${count(l.limit)} ${esc(l.unit ?? "")} used</small>` : ""}</div>`;
        })
        .join("");
      return `<section class="card"><h3 class="who">${markSvg(markId(card.provider), 16, markColor(card.provider), card.name)}${esc(card.plan || card.name)}</h3>${rows || `<div class="empty">${esc(card.note ?? card.error ?? "No limits to show.")}</div>`}</section>`;
    })
    .join("");
}
// Limits cards name providers by their ids; the marks and colors follow the same aliases.
const markColor = (provider: string) => brandColor(provider);
const markId = (provider: string) => markOf(provider);

function contextTab(report: Report, shape: Shape) {
  const status = contextDataStatus(report);
  if (status.isLegacyHost) return `<section class="card"><div class="empty">Update this computer to see cross-chat context and TTFT metrics.</div></section>`;
  if (!status.hasAny) return `<section class="card"><div class="empty">No context or TTFT measurements in this range yet.</div></section>`;
  const ctx = report.context!;
  const kpis = [
    { label: "Avg context / turn", value: ctx.avgContext !== null ? formatContextTokens(ctx.avgContext) : "–", note: ctx.peakContext !== null ? "peak " + formatContextTokens(ctx.peakContext) : "Not measured" },
    { label: "Fixed overhead", value: ctx.overheadPct !== null ? ctx.overheadPct + "%" : "–", note: ctx.overheadTokens !== null ? formatContextTokens(ctx.overheadTokens) + " / turn" : "Not measured" },
    { label: "Avg TTFT", value: formatTtft(ctx.avgFirstTokenMs), note: ctx.ttftTurns > 0 ? "p50 " + formatTtft(ctx.p50FirstTokenMs) + " · p95 " + formatTtft(ctx.p95FirstTokenMs) : "Not measured" },
    { label: "Measured chats", value: count(ctx.measuredChats), note: count(ctx.measuredTurns) + (ctx.measuredTurns === 1 ? " turn" : " turns") },
  ];
  const kpiHtml = `<div class="metrics ctx-metrics ${shape}">${kpis
    .map((m) => `<div class="metric"><small>${esc(m.label)}</small><b>${esc(m.value)}</b><i>${esc(m.note)}</i></div>`)
    .join("")}</div>`;

  const segs = contextSplitSegments(ctx);
  const splitRows = contextSplitRows(ctx);
  const splitHtml = status.hasContext
    ? `<div class="ctx-bar">${segs.map((s) => `<i class="tone-${s.tone}" style="flex:${Math.max(0.001, s.share)}"></i>`).join("")}</div>` +
      splitRows
        .map(
          (r) =>
            `<div class="ctx-row"><div class="ctx-row-head"><span class="who"><b class="dot tone-${r.tone}"></b>${esc(r.label)}</span><span class="ctx-val"><b>${esc(formatContextTokens(r.tokens))}</b> <small>${r.percent}%</small></span></div><span class="track ctx-track"><i class="tone-${r.tone}" style="width:${Math.max(r.tokens > 0 ? 1.5 : 0, r.share * 100)}%"></i></span></div>`,
        )
        .join("")
    : `<div class="empty">No 4-part context breakdowns in this range yet.</div>`;

  const series = ttftSeries(report);
  const hourly = report.bucket === "hour";
  const ttftHtml = series.hasData
    ? `<div class="ttft-wrap"><div class="ttft-avg" style="bottom:${Math.max(4, Math.min(96, Math.round(series.avgShare * 100)))}%"></div><div class="ttft-bars">${series.buckets
        .map((b) => `<span title="${esc(b.label + ": " + (b.hasData ? formatTtft(b.avgMs) : "no samples"))}"><i class="${b.isLatest ? "latest" : b.hasData ? "bar" : "none"}" style="height:${b.hasData ? Math.max(6, Math.round(b.share * 100)) : 4}%"></i></span>`)
        .join("")}</div></div><div class="axis"><small>${esc(series.buckets[0]?.label ?? "")}</small><small>avg ${esc(formatTtft(series.avgMs))}</small><small>${esc(report.range ? series.buckets[series.buckets.length - 1]?.label ?? "" : "Today")}</small></div>${
        ctx.fastestChat
          ? `<div class="ttft-foot"><span>Fastest: ${esc(ctx.fastestChat.title)} (${esc(formatTtft(ctx.fastestChat.avgFirstTokenMs))})</span>${ctx.slowestChat ? `<span>Slowest: ${esc(ctx.slowestChat.title)} (${esc(formatTtft(ctx.slowestChat.avgFirstTokenMs))})</span>` : ""}</div>`
          : ""
      }`
    : `<div class="empty">No TTFT measurements in this range yet.</div>`;

  const rows = sortChatContextRows(report.byChatContext ?? [], "context");
  const chatsHtml = !rows.length
    ? `<section class="card"><h3>Breakdown by chat</h3><div class="empty">No chats measured in this range.</div></section>`
    : shape === "portrait"
      ? `<section><h4 class="label">By chat</h4><div class="group">${rows
          .map((row) => {
            const mini = chatSplitSegments(row);
            const bar = mini.length ? `<div class="ctx-mini">${mini.map((s) => `<i class="tone-${s.tone}" style="flex:${Math.max(0.001, s.share)}"></i>`).join("")}</div>` : "";
            return `<div class="row ctx-crow"><div class="body"><b>${esc(row.title)} · ${esc(row.botName)}</b><small>${esc((row.avgContext !== null ? formatContextTokens(row.avgContext) : "–") + " · " + formatTtft(row.avgFirstTokenMs))}</small>${bar}</div></div>`;
          })
          .join("")}</div></section>`
      : `<section class="card"><h3>Breakdown by chat</h3><table><tr><th>Chat</th><th>Context split (Sys / Tools / Sub / Convo)</th><th class="n">Avg ctx</th><th class="n">Overhead</th><th class="n">Avg TTFT</th></tr>${rows
          .map((row) => {
            const mini = chatSplitSegments(row);
            const bar = mini.length ? `<div class="ctx-mini">${mini.map((s) => `<i class="tone-${s.tone}" style="flex:${Math.max(0.001, s.share)}"></i>`).join("")}</div>` : "–";
            return `<tr><td><b>${esc(row.title)}</b><div class="sub">${esc(row.botName)} · ${count(row.turns)} ${row.turns === 1 ? "turn" : "turns"}</div></td><td>${bar}</td><td class="n">${esc(row.avgContext !== null ? formatContextTokens(row.avgContext) : "–")}</td><td class="n">${esc(row.overheadPct !== null ? row.overheadPct + "%" : "–")}</td><td class="n">${esc(formatTtft(row.avgFirstTokenMs))}</td></tr>`;
          })
          .join("")}</table></section>`;

  return `${kpiHtml}<div class="grid"><section class="card"><h3>Context split across chats</h3>${splitHtml}</section><section class="card"><h3>${hourly ? "Average TTFT by hour" : "Average TTFT by day"}</h3>${ttftHtml}</section></div>${chatsHtml}`;
}

function tabHtml(page: Page, tab: UsageTab, report: Report, shape: Shape) {
  if (tab === "overview") return `${metricsHtml(report, shape)}<section class="card"><h3>Tokens by day</h3>${dayChart(report)}</section>${shape === "landscape" ? `<div class="grid">${COMPARE_CHARTS.slice(0, 2).map((chart) => { const column = COMPARE_COLUMNS.find((c) => c.id === chart.id)!; return `<section class="card"><h3>${esc(chart.title)} by harness</h3>${barsHtml(chartBars(compareRows(report, "harnesses"), column.measure!, column.value))}</section>`; }).join("")}</div>` : ""}`;
  if (tab === "context") return contextTab(report, shape);
  if (tab === "harnesses" || tab === "models" || tab === "bots") return breakdownTab(report, tab, shape, page.modelName);
  if (tab === "activity") return activityTab(report);
  return limitsTab(page.limits);
}

const STYLE = (shape: Shape, dark: boolean) => `
:root{--canvas:${dark ? "#000" : "#fff"};--surface:${dark ? "#131313" : "#f5f5f3"};--sunken:${dark ? "#1a1a1a" : "#ededea"};--ink:${dark ? "#fff" : "#000"};--muted:${dark ? "#a8a8a8" : "#595959"};--line:${dark ? "#242424" : "#e7e7e4"};--track:${dark ? "#2b2b2b" : "#e6e6e3"};--info:${dark ? "#7bb8e0" : "#3a7ca5"};--warning:${dark ? "#e0a960" : "#c77a24"};--success:${dark ? "#6cc07e" : "#2f8548"};--accent:${dark ? "#f0f0ee" : "#1a1a1a"}}
*{box-sizing:border-box}html,body{margin:0;background:var(--canvas);color:var(--ink)}
body{font:${shape === "portrait" ? "15px" : "13px"}/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","Open Sans",system-ui,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.page{width:${shape === "portrait" ? "390px" : "1120px"};margin:0 auto;padding:${shape === "portrait" ? "20px 16px 32px" : "32px 40px 40px"}}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:${shape === "portrait" ? "14px" : "18px"}}
h1{font-size:${shape === "portrait" ? "30px" : "26px"};margin:0;font-weight:700;letter-spacing:-.01em}h2{font-size:${shape === "portrait" ? "20px" : "18px"};margin:26px 0 12px}
.sub{color:var(--muted);margin-top:2px}.brand{display:flex;align-items:center;gap:8px;font-weight:700;color:var(--muted);white-space:nowrap}
.filters{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}.pill{border:1px solid var(--line);border-radius:99px;padding:4px 11px;font-weight:600;font-size:12px}.pill.on{background:var(--ink);color:var(--canvas);border-color:var(--ink)}
.tabs{display:flex;gap:2px;border-bottom:1px solid var(--line);margin-bottom:16px}.tabs span{padding:8px 12px;color:var(--muted);font-weight:600}.tabs .on{color:var(--ink);box-shadow:inset 0 -2px 0 var(--ink)}
.menu{display:inline-flex;align-items:center;gap:6px;background:var(--surface);border-radius:10px;padding:8px 12px;font-weight:600;margin-bottom:14px}
.metrics{display:grid;gap:10px;margin-bottom:14px}.metrics.landscape{grid-template-columns:repeat(5,1fr)}.metrics.ctx-metrics.landscape{grid-template-columns:repeat(4,1fr)}.metrics.portrait{grid-template-columns:1fr 1fr}.metrics.portrait .metric:last-child{grid-column:span 2}.metrics.ctx-metrics.portrait .metric:last-child{grid-column:span 1}
.metric{background:var(--surface);border-radius:${shape === "portrait" ? "14px" : "12px"};padding:12px 14px}.metric small{color:var(--muted)}.metric b{display:block;font-size:${shape === "portrait" ? "22px" : "24px"};margin:2px 0}.metric i{font-style:normal;color:var(--muted);font-size:11px}
.card{background:var(--surface);border-radius:${shape === "portrait" ? "14px" : "12px"};padding:14px;margin-bottom:12px;break-inside:avoid}.card h3{margin:0 0 10px;font-size:13px}
.grid{display:grid;grid-template-columns:${shape === "portrait" ? "1fr" : "1fr 1fr"};gap:12px;margin-bottom:0}.grid .card{margin-bottom:12px}
.hb{display:grid;grid-template-columns:${shape === "portrait" ? "110px" : "150px"} 1fr 64px;align-items:center;gap:8px;margin:7px 0}.track{display:block;height:9px;border-radius:5px;background:var(--track);overflow:hidden}.track i{display:block;height:100%;border-radius:5px}
.hb em{font-style:normal;text-align:right;font-weight:600;font-variant-numeric:tabular-nums}.who{display:inline-flex;align-items:center;gap:7px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mk{flex:none;display:inline-block}.mk.tile{border-radius:4px;color:#fff;font-size:9px;font-weight:700;display:inline-flex;align-items:center;justify-content:center}
.dot{display:inline-block;width:9px;height:9px;border-radius:5px;flex:none}
.days{display:flex;align-items:flex-end;gap:2px;height:130px}.days span{flex:1;height:100%;display:flex;align-items:flex-end}.days span>i{display:flex;flex-direction:column;width:100%;background:var(--ink);border-radius:2px 2px 0 0;overflow:hidden}.days span>i>i{background:${dark ? "#8a8a8a" : "#7a7a76"};width:100%}
.axis{display:flex;justify-content:space-between;color:var(--muted);margin-top:6px}.legend b{display:inline-block;width:8px;height:8px;border-radius:2px;margin:0 4px 0 10px}.legend .in{background:var(--ink)}.legend .out{background:${dark ? "#8a8a8a" : "#7a7a76"}}
.legend2{display:flex;flex-wrap:wrap;gap:12px;color:var(--muted);font-size:11px;margin-top:8px}.legend2 b{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:5px;vertical-align:-1px}
.area{width:100%;height:140px;display:block;border-radius:6px}
.stack{display:flex;height:14px;border-radius:7px;overflow:hidden}.stack i{display:block}
.hours{display:flex;align-items:flex-end;gap:3px;height:90px}.hours span{flex:1;height:100%;display:flex;align-items:flex-end}.hours i{display:block;width:100%;background:#548376;border-radius:2px 2px 0 0}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th{text-align:left;color:var(--muted);font-weight:600;padding:6px 8px;border-bottom:1px solid var(--line);white-space:nowrap}td{padding:8px;border-bottom:1px solid var(--line)}tr:last-child td{border-bottom:0}.n{text-align:right}
.label{color:var(--muted);font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.03em;margin:18px 4px 6px}
.group{background:var(--surface);border-radius:14px;overflow:hidden}.row{display:flex;align-items:center;gap:12px;padding:11px 14px;border-bottom:1px solid var(--line)}.row:last-child{border-bottom:0}.row .body{flex:1;min-width:0}.row b{display:block;font-weight:600}.row small{color:var(--muted);font-size:12px}.row .val{color:var(--muted);font-variant-numeric:tabular-nums}
.limit{margin:10px 0}.lrow{display:flex;justify-content:space-between;margin-bottom:5px}.limit small{color:var(--muted);display:block;margin-top:4px}
.note{color:var(--muted);font-size:11px;margin:8px 0 0}.empty{color:var(--muted);padding:12px 0}
.tone-info{background:var(--info)}.tone-warning{background:var(--warning)}.tone-success{background:var(--success)}.tone-accent{background:var(--accent)}
.ctx-bar{display:flex;gap:2px;height:10px;border-radius:999px;overflow:hidden;background:var(--track);margin-bottom:12px}.ctx-bar i{display:block;height:100%}
.ctx-row{margin:8px 0}.ctx-row-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;font-size:12px}.ctx-val{font-variant-numeric:tabular-nums}.ctx-val small{color:var(--muted)}
.ctx-track{height:5px}
.ctx-mini{display:flex;gap:1.5px;height:6px;width:100%;max-width:220px;border-radius:999px;overflow:hidden;background:var(--track);margin-top:4px}.ctx-mini i{display:block;height:100%}
.ttft-wrap{position:relative;height:110px}.ttft-avg{position:absolute;left:0;right:0;border-top:1px dashed var(--muted);z-index:1}.ttft-bars{display:flex;align-items:flex-end;gap:4px;height:100%}.ttft-bars span{flex:1;height:100%;display:flex;align-items:flex-end}.ttft-bars i{display:block;width:100%;border-radius:3px 3px 0 0}.ttft-bars i.bar{background:var(--muted);opacity:.45}.ttft-bars i.latest{background:var(--info)}.ttft-bars i.none{background:var(--track)}
.ttft-foot{display:flex;justify-content:space-between;gap:12px;margin-top:10px;font-size:11px;color:var(--muted)}
footer{color:var(--muted);font-size:11px;margin-top:20px;border-top:1px solid var(--line);padding-top:10px}
.section{break-before:page}.section:first-of-type{break-before:auto}
`;

/** The export as one HTML page. */
export function usageHtml(page: Page) {
  const { request } = page;
  const shape: Shape = request.orientation ?? "landscape";
  const dark = request.dark === true;
  const harnessLabel = request.harness ? (page.report.harnesses?.find((h) => h.id === request.harness)?.label ?? request.harness) : "All harnesses";
  const botLabel = request.botId
    ? (page.report.bots?.find((b) => b.id === request.botId)?.name ?? page.report.byBot.find((b) => b.botId === request.botId)?.name ?? request.botId)
    : "";
  const made = page.made.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
  const span = request.range ? rangeLabel(request.range, "en-US") : page.report.days === 1 ? "today" : "last " + page.report.days + " days";
  const filters = (report: Report, harness: string, bot?: string) =>
    `<div class="filters">${request.range ? `<span class="pill on">${esc(rangeLabel(request.range, "en-US"))}</span>` : RANGES.map((r) => `<span class="pill${r.days === report.days ? " on" : ""}">${r.label}</span>`).join("")}<span class="pill on">${esc(harness)}</span>${bot ? `<span class="pill on">${esc(bot)}</span>` : ""}</div>`;
  const nav = (tab: UsageTab) =>
    shape === "landscape"
      ? `<div class="tabs">${USAGE_TABS.map((t) => `<span class="${t.id === tab ? "on" : ""}">${esc(t.label)}</span>`).join("")}</div>`
      : `<div class="menu">${esc(tabLabel(tab))} ▾</div>`;
  const body =
    request.scope === "view"
      ? `${nav(request.tab)}${filters(page.report, harnessLabel, botLabel)}${tabHtml(page, request.tab, page.report, shape)}`
      : `${filters(page.full, "All harnesses")}${USAGE_TABS.map((t) => `<div class="section"><h2>${esc(t.label)}</h2>${tabHtml(page, t.id, page.full, shape)}</div>`).join("")}`;
  const title = "Botkins usage" + (request.scope === "view" ? " · " + tabLabel(request.tab) : " · Full report");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>${esc(title)}</title><style>${STYLE(shape, dark)}</style></head><body><div class="page"><header><div><h1>Usage</h1><div class="sub">${esc(request.scope === "full" ? "Full report" : tabLabel(request.tab))} · ${esc(span)} · ${esc(made)}</div></div><span class="brand">${markSvg("botkins", 22, "#A83519")}Botkins</span></header>${body}<footer>Made by Botkins on ${esc(made)}. Token counts and costs are as each provider reported them. Copilot turns are counted in AI credits.</footer></div></body></html>`;
}

/** The page's own width, for a picture of it. */
export const exportWidth = (request: UsageExportRequest) => (request.orientation === "portrait" ? 390 : 1120);
export { count, duration, money, tokens };
