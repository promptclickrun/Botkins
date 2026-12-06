// Usage in tabs and its export (desktop/usage.mjs, desktop/usage-export.mjs, src/shared/usageExport.ts):
// how turns went, where they came from and when; the CSV, HTML and PNG of a view or the full report;
// the brand colors and marks; and what a paired device may ask for.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { outcomeOf, sourceOf, usageReport } from "../desktop/usage.mjs";
import { usageExportFile } from "../desktop/usage-export.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { MAX_FILE } from "../desktop/phonefiles.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const now = Date.UTC(2026, 11, 5, 15);
const H = 3600_000;
const run = (id, extra) => ({ id, chatId: "c1", title: id, status: "Completed", time: now - H, finished: now - H + 30_000, usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0 }, ...extra });
const state = {
  bots: [{ id: "pip", name: "Pip" }],
  chats: [{ id: "c1", botId: "pip", title: "One" }],
  runs: [
    run("a", { model: { model: "opus", provider: "claude", harness: "botkins" }, firstTokenMs: 900, usedTools: ["read", "bash"] }),
    run("b", { model: { model: "opus", provider: "claude", harness: "botkins" }, finished: now - H + 50_000, firstTokenMs: 1500, usedTools: [] , scheduleId: "r1" }),
    run("c", { model: { model: "gpt", provider: "codex", harness: "codex" }, status: "Stopped", ending: "stopped", taskId: "t1" }),
    run("d", { model: { model: "gpt", provider: "codex", harness: "codex" }, status: "Needs you", ending: "failed", detail: "boom", workflowRunId: "w" }),
  ],
};
const report = (options) => usageReport(state, { days: 7, now, timeZone: "UTC", ...options });

test("how a turn ended and what started it", () => {
  assert.deepEqual(state.runs.map(outcomeOf), ["finished", "finished", "stopped", "failed"]);
  assert.deepEqual(state.runs.map(sourceOf), ["chat", "routine", "task", "workflow"]);
  assert.equal(outcomeOf({ status: "Interrupted" }), "interrupted");
  assert.equal(outcomeOf({ status: "Completed", ending: "timed-out" }), "failed");
});

test("each row says how its turns went: typical time, first token, tools and endings", () => {
  const all = report();
  assert.deepEqual(all.totals.performance, { medianMs: 30_000, firstTokenMs: 1200, firstTokenSamples: 2, toolsPerTurn: 1, finished: 2, failed: 1, stopped: 1, interrupted: 0 });
  const botkins = all.byHarness.find((row) => row.harness === "botkins");
  assert.deepEqual([botkins.performance.medianMs, botkins.performance.firstTokenMs, botkins.performance.firstTokenSamples, botkins.performance.toolsPerTurn], [40_000, 1200, 2, 1]);
  const codex = all.byHarness.find((row) => row.harness === "codex");
  assert.deepEqual([codex.performance.firstTokenMs, codex.performance.firstTokenSamples, codex.performance.toolsPerTurn, codex.performance.failed], [null, 0, null, 1], "nothing recorded is null, never a guess");
  assert.deepEqual(all.bySource.map((s) => [s.source, s.turns]), [["chat", 1], ["routine", 1], ["task", 1], ["workflow", 1]]);
  assert.equal(all.byHour.length, 24);
  assert.equal(all.byHour[14].turns, 4, "started at 14:00 UTC");
  assert.deepEqual(all.byDay.at(-1).harnessTokens, { botkins: 220, codex: 220 });
  const none = usageReport({ ...state, runs: [] }, { days: 7, now, timeZone: "UTC" });
  assert.deepEqual(none.totals.performance, { medianMs: null, firstTokenMs: null, firstTokenSamples: 0, toolsPerTurn: null, finished: 0, failed: 0, stopped: 0, interrupted: 0 });
});

const tools = (extra = {}) => ({
  state,
  timeZone: "UTC",
  now,
  limits: async () => [{ provider: "claude", name: "Claude", plan: "Claude Max", limits: [{ label: "Weekly", percentUsed: 40 }], account: "secret-should-not-pass" }],
  snapshot: async (html, options) => ((tools.shot = { html, options }), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])),
  ...extra,
});

test("a view's CSV is the table its tab shows; the full report's is every turn", async () => {
  const harnesses = await usageExportFile({ days: 7, tab: "harnesses", scope: "view", format: "csv" }, tools());
  assert.equal(harnesses.name, "botkins-usage-7d-harnesses.csv");
  const rows = harnesses.text.trim().split("\n");
  assert.match(rows[0], /^harness,label,turns,.*,cache_hit_rate,.*,median_turn_ms,median_first_token_ms,tools_per_turn,finished,failed,stopped,interrupted$/);
  assert.equal(rows.length, 3);
  const narrowed = await usageExportFile({ days: 7, tab: "models", scope: "view", format: "csv", harness: "codex" }, tools());
  assert.equal(narrowed.name, "botkins-usage-7d-models-codex.csv");
  assert.deepEqual(narrowed.text.trim().split("\n").slice(1).map((line) => line.split(",")[0]), ["gpt"]);
  const activity = await usageExportFile({ days: 7, tab: "activity", scope: "view", format: "csv" }, tools());
  assert.match(activity.text, /^kind,name,turns,tokens\nsource,Chats,1,110/);
  const limits = await usageExportFile({ days: 7, tab: "limits", scope: "view", format: "csv" }, tools());
  assert.match(limits.text, /Claude,Claude Max,Weekly,40,/);
  assert.doesNotMatch(limits.text, /secret/);
  const full = await usageExportFile({ days: 7, tab: "bots", scope: "full", format: "csv", harness: "codex" }, tools());
  assert.equal(full.name, "botkins-usage-7d-full.csv");
  assert.equal(full.text.trim().split("\n").length, 5, "every turn, every harness: the full report ignores the harness");
});

test("HTML: one self-contained page, the view's tab or every tab, portrait or landscape, with brand marks and colors", async () => {
  const view = await usageExportFile({ days: 7, tab: "harnesses", scope: "view", format: "html", orientation: "landscape" }, tools());
  assert.equal(view.name, "botkins-usage-7d-harnesses-landscape.html");
  const html = view.text;
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  assert.doesNotMatch(html, /<script|https?:\/\/(?!www\.w3)/i, "no scripts, nothing to load");
  assert.match(html, /class="tabs"/, "landscape has the computer's tabs");
  assert.match(html, /width:1120px/);
  assert.match(html, /Compare harnesses/);
  assert.match(html, /background:#A83519/i, "Botkins' bars in its brand color");
  assert.match(html, /background:#10A37F/i, "Codex's in its own");
  assert.match(html, /viewBox="100 100 411 411"/, "with the OpenAI mark");
  const portrait = await usageExportFile({ days: 7, tab: "harnesses", scope: "view", format: "html", orientation: "portrait" }, tools());
  assert.match(portrait.text, /width:390px/);
  assert.match(portrait.text, /class="menu">Harnesses ▾/, "portrait has the phone's section menu");
  assert.doesNotMatch(portrait.text, /class="tabs"/);
  const full = await usageExportFile({ days: 7, tab: "overview", scope: "full", format: "html" }, tools());
  for (const heading of ["Overview", "Harnesses", "Models", "Bots", "Activity", "Plans &amp; limits"]) assert.match(full.text, new RegExp("<h2>" + heading + "</h2>"));
  assert.match(full.text, /Claude Max/);
  const dark = await usageExportFile({ days: 7, tab: "overview", scope: "view", format: "html", dark: true }, tools());
  assert.match(dark.text, /--canvas:#000/);
  const hostile = await usageExportFile({ days: 7, tab: "bots", scope: "view", format: "html" }, tools({ state: { ...state, bots: [{ id: "pip", name: "<img src=x onerror=alert(1)>" }] } }));
  assert.doesNotMatch(hostile.text, /<img src=x/);
  assert.match(hostile.text, /&lt;img src=x/);
});

test("PNG: the same page drawn by the host at its width, sent as base64", async () => {
  const t = tools();
  const file = await usageExportFile({ days: 30, tab: "activity", scope: "view", format: "png", orientation: "portrait" }, t);
  assert.equal(file.name, "botkins-usage-30d-activity-portrait.png");
  assert.deepEqual([...Buffer.from(file.base64, "base64").subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual(tools.shot.options, { width: 390, scale: 2 });
  assert.match(tools.shot.html, /Busiest hours/);
  await usageExportFile({ days: 30, tab: "overview", scope: "full", format: "png", orientation: "portrait" }, t);
  assert.equal(tools.shot.options.scale, 1, "a long full portrait is drawn at 1x to stay sendable");
  await assert.rejects(usageExportFile({ days: 30, tab: "overview", scope: "view", format: "png" }, tools({ snapshot: undefined })), /can't make a picture/);
  await assert.rejects(usageExportFile({ days: 30, tab: "overview", scope: "view", format: "png" }, tools({ snapshot: async () => Buffer.alloc(MAX_FILE + 1) })), /at most 4 MB/);
  const big = await usageExportFile({ days: 30, tab: "overview", scope: "view", format: "png" }, tools({ snapshot: async () => Buffer.alloc(MAX_FILE + 1), maxBytes: Infinity }));
  assert.ok(big.base64.length > MAX_FILE, "the window saves on the computer, with no link limit");
});

test("a request that isn't one of the choices is refused in words", async () => {
  for (const [bad, said] of [
    [{ days: 10, tab: "overview", scope: "view", format: "csv" }, /7, 30 or 90/],
    [{ days: 7, tab: "secrets", scope: "view", format: "csv" }, /tab/],
    [{ days: 7, tab: "overview", scope: "all", format: "csv" }, /this view or the full report/],
    [{ days: 7, tab: "overview", scope: "view", format: "pdf" }, /CSV, PNG or HTML/],
    [{ days: 7, tab: "overview", scope: "view", format: "png", orientation: "sideways" }, /portrait or landscape/],
    [{ days: 7, tab: "overview", scope: "view", format: "csv", harness: "../x" }, /harness/],
  ])
    await assert.rejects(usageExportFile(bad, tools()), said, JSON.stringify(bad));
});

test("a paired device's export call keeps only the export's own shape", () => {
  assert.deepEqual(remoteArgs("exportUsageFile", [{ days: 7, tab: "harnesses", scope: "view", format: "png", orientation: "portrait", harness: "codex", dark: true }]), [{ days: 7, tab: "harnesses", scope: "view", format: "png", orientation: "portrait", harness: "codex", dark: true }]);
  assert.deepEqual(remoteArgs("exportUsageFile", [{ days: 30, tab: "overview", scope: "full", format: "csv", harness: "" }]), [{ days: 30, tab: "overview", scope: "full", format: "csv" }]);
  for (const bad of [{}, { days: 7, tab: "overview", scope: "view", format: "csv", path: "/etc/passwd" }, { days: 7, tab: "overview", scope: "view", format: "exe" }, { days: 7, tab: "overview", scope: "view", format: "png", orientation: "up" }, { days: 7, tab: "overview", scope: "view", format: "csv", harness: "Not one" }])
    assert.throws(() => remoteArgs("exportUsageFile", [bad]), undefined, JSON.stringify(bad));
});

test("the compiled export layout was made from the shared sources as they are now", () => {
  const made = readFileSync(join(root, "desktop/generated/usage-export-doc.mjs"), "utf8").slice(0, 2000);
  const files = /^\/\/ from: (.+)$/m.exec(made)[1].split(", ");
  assert.ok(files.includes("src/shared/usageExport.ts") && files.includes("src/shared/usageView.ts") && files.includes("src/shared/providerMarks.ts"));
  const hash = createHash("sha256");
  for (const name of [...files].sort()) hash.update(name + "\n").update(readFileSync(join(root, name)));
  assert.equal(/^\/\/ sources: ([0-9a-f]{64})$/m.exec(made)[1], hash.digest("hex"), "run `node scripts/build-usage-export.mjs` after changing how an export looks");
});
