// The Usage screen's export ("usage-export-v1"): CSV, PNG or HTML, of the view that is open (its
// tab, range and harness) or of the full report (every tab, every harness). PNG and HTML come in
// portrait, laid out as the phone shows Usage, or landscape, as the computer does.
//
// The layout is the window's own (src/shared/usageExport.ts), compiled for this process into
// generated/usage-export-doc.mjs by scripts/build-usage-export.mjs, so every device gets the same file.
import { fileAnswer } from "./phonefiles.mjs";
import { usageCsv, usageReport } from "./usage.mjs";

/** The phone may offer the new export menu only when the computer says so. */
export const USAGE_EXPORT = "usage-export-v1";
/** A usage report or export may cover a custom range ({ from, to }) in place of 7, 30 or 90 days. */
export const USAGE_RANGE = "usage-range-v1";

const load = () => import("./generated/usage-export-doc.mjs");

/** Plans and limits as a card of the export: only what is shown, never an account's secrets. */
const limitsCards = (list) =>
  (Array.isArray(list) ? list : []).map((entry) => ({
    provider: entry.provider,
    name: entry.name,
    ...(entry.plan && { plan: entry.plan }),
    limits: (entry.limits ?? []).map((l) => ({ label: l.label, percentUsed: l.percentUsed, percentRemaining: l.percentRemaining, unlimited: l.unlimited, used: l.used, limit: l.limit, unit: l.unit })),
    ...(entry.note && { note: entry.note }),
    ...(entry.error && { error: entry.error }),
  }));

/**
 * The export as a file: { name, text } or { name, base64 }.
 * @param tools.state     The workspace state the report is made from.
 * @param tools.timeZone  The computer's time zone.
 * @param tools.limits    async () → the providers' plans and limits (ProviderUsage.list), for that tab.
 * @param tools.snapshot  async (html, { width }) → a PNG (the host's snapshot).
 * @param tools.modelName (id, provider) → a model's name as people read it, or the id.
 */
export async function usageExportFile(request, { state, timeZone, limits = async () => [], snapshot, modelName, now = Date.now(), maxBytes } = {}) {
  const doc = await load();
  const checked = doc.checkExportRequest(request);
  if (typeof checked === "string") throw new Error(checked);
  const name = doc.exportName(checked);
  const reportOf = (harness, botId) => usageReport(state, { days: checked.days, now, timeZone, ...(harness && { harness }), ...(botId && { botId }), ...(checked.range && { range: checked.range }) });
  const report = reportOf(checked.harness, checked.botId);
  const needsLimits = checked.scope === "full" || checked.tab === "limits";
  const cards = needsLimits ? limitsCards(await limits().catch(() => [])) : [];
  const answer = (data) => (maxBytes === Infinity ? (typeof data === "string" ? { name, text: data } : { name, base64: Buffer.from(data).toString("base64") }) : fileAnswer(name, data));

  if (checked.format === "csv") {
    // The full report is every turn, one row each; a view is the table its tab shows.
    if (checked.scope === "full") return answer(usageCsv(state, { days: checked.days, now, timeZone, ...(checked.range && { range: checked.range }) }));
    return answer(doc.tabCsv(report, checked.tab, cards));
  }
  const full = checked.scope === "full" ? report : reportOf(undefined, undefined);
  const html = doc.usageHtml({ report, full, limits: cards, request: checked, made: new Date(now), modelName });
  if (checked.format === "html") return answer(html);
  if (typeof snapshot !== "function") throw new Error("This computer can't make a picture. Export HTML or CSV instead.");
  // A long portrait page at twice the pixels would be too big to send to a phone in one piece.
  const png = await snapshot(html, { width: doc.exportWidth(checked), scale: checked.scope === "full" && checked.orientation === "portrait" ? 1 : 2 });
  return answer(png);
}
