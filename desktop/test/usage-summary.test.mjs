// Usage's compact summary (src/shared/usageSummary.ts, shared with the phone): the periods a computer
// can answer, input and output as meters of the period's tokens, and the context and cache rows,
// each only from what the report says. Nothing is made up for an older computer or an empty range.
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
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

test("Usage navigation and limits support in Chromium", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from "react-dom/client";
        import "./style.css";
        import "./settings.css";
        import "./tasks.css";
        import "./workspaces.css";
        import Usage from "./Usage";
        createRoot(document.getElementById("app")).render(<Usage runCount={1} saveViews={() => {}} />);`,
      loader: "tsx", resolveDir: new URL("../src/", import.meta.url).pathname,
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out",
    loader: { ".ttf": "empty", ".webp": "dataurl" },
    plugins: [{
      name: "stub-reset-confirmation",
      setup(b) {
        b.onResolve({ filter: /^\.\/Pages$/ }, () => ({ path: "pages", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const useAsk = () => ({ node: null });" }));
      },
    }],
  });
  async function open(t, width) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    t.after(() => page.close());
    page.setDefaultTimeout(3000);
    await page.route("**/*", (route) => route.abort());
    await page.setContent('<html style="--text-scale: 1.25"><body><div id="app" class="set-scroll" style="height: 100vh; padding: 0 24px"></div></body></html>');
    await page.addStyleTag({ content: outputFiles.find((file) => file.path.endsWith(".css")).text });
    await page.evaluate(() => {
      window.limitReads = [];
      const listeners = new Set();
      const hosts = [
        { id: "old", name: "Office", state: "online", capabilities: [] },
        { id: "new", name: "Home", state: "online", capabilities: ["provider-usage-v1"] },
        { id: "team", name: "Team", state: "online", member: true, capabilities: ["provider-usage-v1"] },
      ];
      const state = (settingsHost) => ({ remote: { unified: true, settingsHost, unifiedHosts: hosts } });
      window.showComputer = (id) => listeners.forEach((notify) => notify(state(id)));
      window.botkins = {
        subscribe: (notify) => { listeners.add(notify); return () => listeners.delete(notify); },
        snapshot: async () => state("old"),
        providerUsage: async (options) => {
          window.limitReads.push(options?.hostId);
          return [{ provider: "claude", name: "Claude", limits: [{ id: "weekly", label: "Weekly", window: "week", percentRemaining: 72 }] }];
        },
        models: async () => [],
        usage: async (days) => ({
          days, byDay: [{ date: "2026-12-11", turns: 2, input: 600, output: 100 }], byModel: [], byHarness: [], byBot: [], harnesses: [], bots: [],
          totals: { turns: 2, input: 600, output: 100, cacheRead: 0, cost: 0, priced: 0, apiCost: 0, billing: {} },
        }),
        usagePrices: async () => ({ models: 0, source: { name: "test" }, overrides: [] }),
        saveUsageExport: async () => { throw new Error("Escape should not save"); },
      };
    });
    await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });
    return page;
  }

  await t.test("Escape closes only the dialog or Prices, then the report, without reopening a dialog", async (t) => {
    const page = await open(t, 320);
    await page.locator('[data-detail="report"]').click();
    const panel = page.getByRole("tabpanel");
    await panel.waitFor();
    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth), "tables must not widen the report");
    for (const name of ["Custom", "Views", "Export"]) {
      const button = page.getByRole("button", { name, exact: true });
      await button.click();
      const dialog = page.locator("dialog[open]");
      await dialog.locator("button").first().focus();
      assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), `${name} must fit at large type`);
      if (name === "Custom") {
        const fieldsFit = await dialog.locator('input[type="datetime-local"]').evaluateAll((fields) => fields.every((field) => {
          const width = field.getBoundingClientRect().width;
          field.style.width = "max-content";
          const natural = field.getBoundingClientRect().width;
          field.style.removeProperty("width");
          return width >= natural;
        }));
        assert.ok(fieldsFit, "both native fields must show the whole date and time");
      }
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.ok(await panel.isVisible(), `${name} should return to the report`);
      assert.ok(await button.evaluate((el) => document.activeElement === el), `focus should return to ${name}`);
    }
    const prices = page.getByRole("button", { name: /^Prices/ });
    await prices.click();
    await page.locator(".usage-lookup input").focus();
    assert.ok(await page.locator(".usage-prices").evaluate((el) => el.scrollWidth <= el.clientWidth));
    await page.keyboard.press("Escape");
    await panel.waitFor();
    assert.ok(await prices.evaluate((button) => document.activeElement === button));
    await page.keyboard.press("Escape");
    await page.locator('[data-detail="report"]').click();
    await panel.waitFor();
    assert.equal(await page.locator("dialog[open]").count(), 0);
  });

  await t.test("Export stays enabled for Today and Last 24 hours", async (t) => {
    const page = await open(t, 840);
    await page.locator('[data-detail="report"]').click();
    await page.getByRole("tabpanel").waitFor();
    await page.getByRole("button", { name: "Today", exact: true }).click();
    const exportBtn = page.getByRole("button", { name: "Export", exact: true });
    assert.equal(await exportBtn.isDisabled(), false);
    await exportBtn.click();
    const dialog = page.locator("dialog[open]");
    await dialog.getByText(/Overview · Today/).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Custom", exact: true }).click();
    await page.getByRole("button", { name: "Last 24 hours", exact: true }).click();
    await page.getByRole("tabpanel").waitFor();
    assert.equal(await exportBtn.isDisabled(), false);
  });

  await t.test("an old Settings computer is never asked for limits from the summary, detail, or report", async (t) => {
    const page = await open(t, 320);
    const limits = page.locator('[data-detail="limits"]');
    await limits.waitFor();
    await page.locator(".usage-meter").first().waitFor();
    assert.deepEqual(await page.evaluate(() => window.limitReads), []);
    assert.match(await limits.innerText(), /Update Botkins/);
    await limits.click();
    const notice = page.getByText("Update Office to see plans and limits.");
    await notice.waitFor();
    assert.ok(await page.getByRole("button", { name: "Update", exact: true }).isVisible());
    await page.getByRole("button", { name: "Back to Usage" }).click();
    await page.locator('[data-detail="report"]').click();
    await page.getByRole("tab", { name: "Plans & limits" }).click();
    await notice.waitFor();
    assert.equal(await page.getByRole("button", { name: "Export" }).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.limitReads), []);
  });

  await t.test("the selected computer supplies limits and a member sees neither quotas nor update actions", async (t) => {
    const page = await open(t, 840);
    const limits = page.locator('[data-detail="limits"]');
    await limits.getByText(/Update Botkins/).waitFor();
    await page.evaluate(() => window.showComputer("new"));
    await limits.getByText(/Claude.*72% of weekly left/).waitFor();
    await limits.click();
    await page.getByText("72% left").waitFor();
    await page.evaluate(() => window.showComputer("team"));
    await page.getByText(/Only the owner/).waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /Claude|72%|Update/);
    assert.deepEqual(await page.evaluate(() => [...new Set(window.limitReads)]), ["new"]);
  });
});
