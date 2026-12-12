// Usage's compact summary (src/shared/usageSummary.ts, shared with the phone): the periods a computer
// can answer, input and output as meters of the period's tokens, and the context and cache rows,
// each only from what the report says. Nothing is made up for an older computer or an empty range.
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { renderKitStub } from "./render-kit-stub.mjs";

// The shared file imports its neighbours without extensions, as Metro and Vite want, so bundle it once.
const outFile = join(new URL(".", import.meta.url).pathname, `.usage-summary-bundle-${process.pid}.mjs`);
await build({ entryPoints: [new URL("../src/shared/usageSummary.ts", import.meta.url).pathname], outfile: outFile, bundle: true, format: "esm", platform: "node", logLevel: "silent" });
const { summaryPeriods, usageSummary } = await import(pathToFileURL(outFile).href);
unlinkSync(outFile);

const blank = { turns: 0, input: 0, output: 0, cacheRead: 0, cost: 0, priced: 0 };
const base = { days: 7, byDay: [], byModel: [], byBot: [] };
const now = Date.UTC(2026, 11, 11, 15, 0);

test("the periods: Today only where the computer has the cost reports", () => {
  assert.deepEqual(summaryPeriods(true).map((p) => [p.days, p.label]), [[1, "Today"], [7, "7 days"], [30, "30 days"]]);
  assert.deepEqual(summaryPeriods(false).map((p) => p.days), [7, 30]);
});

test("input counts every prompt token, cached or not, and the two meters share the period's tokens", () => {
  const summary = usageSummary({ ...base, totals: { ...blank, turns: 12, input: 8_000, cacheRead: 116_000, cacheWrite: 4_000, output: 64_000, cacheHitRate: 0.906 } }, now);
  assert.equal(summary.state, "ready");
  const [input, output] = summary.meters;
  assert.deepEqual([input.id, input.value, input.percent, input.note], ["input", "128K", 67, "91% read from cache"]);
  assert.deepEqual([output.id, output.value, output.percent, output.note], ["output", "64K", 33, "Across 12 turns"]);
  assert.equal(input.valueText, "128K tokens, 67% of this period's tokens");
});

test("no cache rate is guessed, and an empty or unreported range says so with no meters", () => {
  const noRate = usageSummary({ ...base, totals: { ...blank, turns: 1, input: 50, output: 50 } }, now);
  assert.equal(noRate.meters[0].note, "Sent to models");
  assert.equal(noRate.meters[1].note, "Across 1 turn");
  const empty = usageSummary({ ...base, totals: blank }, now);
  assert.deepEqual([empty.state, empty.message, empty.meters], ["empty", "No turns in this range.", []]);
  const unreported = usageSummary({ ...base, totals: { ...blank, turns: 3 } }, now);
  assert.deepEqual([unreported.state, unreported.message, unreported.meters], ["unreported", "These turns didn't report token use.", []]);
});

test("context and cache come from the report, never for a computer from before them", () => {
  const legacy = usageSummary({ ...base, totals: { ...blank, turns: 2, input: 10, output: 10 } }, now);
  assert.equal(legacy.context, undefined);
  assert.equal(legacy.cache, undefined);
  assert.equal(usageSummary({ ...base, totals: { ...blank, turns: 1 }, byChatContext: [] }, now).cache, undefined, "unmeasured cache is not cold");
  const context = { measuredChats: 3, measuredTurns: 9, contextTurns: 9, avgContext: 118_000, peakContext: 274_000, system: 1, tools: 1, subagents: 1, conversation: 1, shares: null, overheadPct: 26, overheadTokens: 30_700, ttftTurns: 0, avgFirstTokenMs: null, p50FirstTokenMs: null, p95FirstTokenMs: null, fastestChat: null, slowestChat: null, coldMisses: 2 };
  const row = (chatId, cache) => ({ chatId, title: "Private title", botId: "b", botName: "Pip", turns: 1, contextTurns: 1, avgContext: 1, peakContext: 1, system: null, tools: null, subagents: null, conversation: null, overheadPct: null, ttftTurns: 0, avgFirstTokenMs: null, p50FirstTokenMs: null, cache });
  const warm = (minutes) => ({ status: "warm", ttlObserved: "1h", expiresAt: now + minutes * 60_000 });
  const summary = usageSummary({ ...base, totals: { ...blank, turns: 9, input: 10, output: 10 }, context, byChatContext: [row("a", warm(12)), row("b", warm(52)), row("c", null)] }, now);
  assert.deepEqual([summary.context?.value, summary.context?.note], ["118k", "Peak 274k · 3 chats"]);
  assert.deepEqual([summary.cache?.value, summary.cache?.note, summary.cache?.tone, summary.cache?.live], ["52m left", "Warmest of 2 warm chats", "success", true]);
  assert.ok(!JSON.stringify(summary).includes("Private title"), "the summary names no chat");
  const cold = usageSummary({ ...base, totals: { ...blank, turns: 9, input: 10, output: 10 }, context, byChatContext: [row("a", null)] }, now);
  assert.deepEqual([cold.cache?.value, cold.cache?.note, cold.cache?.live], ["2 cold misses", "No warm cache now", false]);
});

test("the window's Usage opens on the summary: periods, then Plans & limits and the full report one level down", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  globalThis.window ??= {};
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.window.botkins = { usage: () => new Promise(() => {}), providerUsage: () => new Promise(() => {}), models: () => new Promise(() => {}), providers: () => new Promise(() => {}), usagePrices() {} };
  const out = join(new URL(".", import.meta.url).pathname, `.usage-render-bundle-${process.pid}.mjs`);
  await build({
    entryPoints: [new URL("../src/Usage.tsx", import.meta.url).pathname],
    outfile: out,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",

    external: ["react", "react-dom", "react/jsx-runtime"],
    plugins: [renderKitStub, {
        name: "stubs",
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
          // The provider stores subscribe with no server snapshot; the summary only reads the plans' line.
          b.onResolve({ filter: /^\.\/providers$/ }, (args) => (/\/(Usage|ProviderLimits)\.tsx$/.test(args.importer) ? { path: "providers", namespace: "providers-stub" } : undefined));
          b.onLoad({ filter: /.*/, namespace: "providers-stub" }, () => ({ contents: "export const useProviderUsage = () => ({ usage: undefined, loading: true, refreshing: false, error: undefined, refresh() {} }); export const useModelCatalog = () => ({ models: [] }); export const friendlyModel = (id) => id; export const redeemBankedReset = async () => {};", loader: "js" }));
          // The avatar kit needs Vite; nothing on Usage's summary draws a bot.
          b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "Avatar", namespace: "avatar-stub" }));
          b.onLoad({ filter: /.*/, namespace: "avatar-stub" }, () => ({ contents: "export const BotAvatar = () => null; export const activityLabel = () => \"\"; export const botActivity = () => \"idle\"; export const chatActivity = () => \"idle\"; export const AvatarAnimations = () => null; export const useOutcome = () => undefined;", loader: "js" }));
        },
      }],
  });
  try {
    const { default: Usage } = await import(pathToFileURL(out).href);
    const html = renderToStaticMarkup(React.createElement(Usage, { runCount: 0 }));
    assert.match(html, /role="group" aria-label="Period"/);
    assert.match(html, /aria-pressed="true">7 days/);
    const periods = (markup) => [...markup.matchAll(/<button [^>]*aria-pressed="(?:true|false)">([^<]+)</g)].map((m) => m[1]);
    assert.deepEqual(periods(html), ["Today", "7 days", "30 days"]);
    assert.match(html, /Plans &amp; limits/);
    assert.match(html, /Full report/);
    assert.ok(!html.includes('role="tablist"'), "the tabs are one level down");
    const old = renderToStaticMarkup(React.createElement(Usage, { runCount: 0, costReports: false }));
    assert.deepEqual(periods(old), ["7 days", "30 days"]);
  } finally {
    unlinkSync(out);
  }
});
