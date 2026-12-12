// The rail over the message box where the Workers notch was (src/ChildWork.tsx WorkerLedger, drawn
// by src/ContextRail.tsx): hidden with no workers or only an earlier turn's, "N done" when this
// turn's all finished, "running/total" in the info colour while they run, amber when one needs
// you; a tap opens the Agents list in the side pane. The composer keeps room for it, and its
// motion stops with reduced motion.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

globalThis.window ??= { botkins: {} };

const outFile = join(new URL(".", import.meta.url).pathname, `.workers-notch-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: { contents: `export { WorkerLedger, ThreadWorkers, AGENTS_LIST } from "./ChildWork"; export { workersNotch } from "./shared/childWork";`, resolveDir: srcDir, loader: "ts" },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime", "lucide-react"],
  plugins: [
    {
      name: "test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        for (const name of ["Avatar", "ChatActivity", "Pages", "RequestPanel"]) {
          b.onResolve({ filter: new RegExp(`^\\./${name}$`) }, () => ({ path: name, namespace: "stub" }));
        }
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `export const BotAvatar = () => null; export const StepDetailBody = () => null;
export const useNow = () => Date.now(); export const useAsk = () => ({ ask: async () => null, node: null });
export default function RequestPanel() { return null; }`,
          loader: "js",
        }));
      },
    },
  ],
});

let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  try { unlinkSync(outFile); } catch {}
}
const { WorkerLedger, ThreadWorkers, AGENTS_LIST, workersNotch } = mod;

const row = (id, status, runId = "r1") => ({ id, kind: "subagent", label: id, chatId: "c1", runId, botId: "alfie", status, started: 1, steps: 1 });
const render = (rows, activeRunId) => renderToStaticMarkup(React.createElement(WorkerLedger, { rows, bots: [], activeRunId, open: () => {} }));
const segment = (html) => html.match(/<button[^>]*class="cw-rail-seg[^"]*"[^>]*data-key="agents"[^>]*>[^]*?<\/button>/)?.[0] ?? "";

test("a chat that never had workers shows no rail", () => {
  assert.equal(render([]), "");
  assert.equal(workersNotch([]).state, "hidden");
});

test("finished workers from earlier turns hide the Agents segment when no turn or worker is active", () => {
  const finished = [row("a", "done", "r1"), row("b", "failed", "r1")];
  assert.equal(render(finished), "");
  assert.equal(workersNotch(finished).state, "hidden");
  assert.equal(render(finished, "r2"), "", "a newer turn with no workers of its own still hides it");
  assert.equal(workersNotch(finished, "r2").state, "hidden");
});

test("idle: this turn's finished workers show a muted 'N done' that still opens them", () => {
  const html = render([row("a", "done", "r1"), row("b", "failed", "r1")], "r1");
  const button = segment(html);
  assert.match(html, /<div class="cw-rail" role="toolbar" aria-label="Attached to this chat">/);
  assert.match(button, /class="cw-rail-seg tone-muted"/);
  assert.match(button, /aria-label="Agents, 2 finished"/);
  assert.match(button, /aria-description="Opens this chat&#x27;s agents"/);
  assert.match(button, /<span class="cw-rail-text">2 done<\/span>/);
  assert.doesNotMatch(button, /busy/);
});

test("running: running of this turn's total in the info colour, and the icon may breathe", () => {
  const html = render([row("a", "running"), row("b", "running"), row("c", "done")]);
  const button = segment(html);
  assert.match(button, /class="cw-rail-seg tone-active"/);
  assert.match(button, /aria-label="Agents, 2 of 3 working"/);
  assert.match(button, /<span class="cw-rail-icon busy" aria-hidden="true">/);
  assert.match(button, /<span class="cw-rail-text">2\/3<\/span>/);
});

test("waiting wins over running, called out in amber", () => {
  const button = segment(render([row("a", "running"), row("b", "waiting")]));
  assert.match(button, /class="cw-rail-seg tone-attention"/);
  assert.match(button, /aria-label="Agents, 2 of 2 working, 1 needs you"/);
  assert.match(button, /<span class="cw-rail-text">2\/2<\/span>/);
});

test("a tap opens the Agents list (not one worker), and shows as selected while the pane shows it", () => {
  const opened = [];
  const rows = [row("a", "running")];
  const element = WorkerLedger({ rows, bots: [], open: (r) => opened.push(r) });
  const [agents] = element.props.own;
  agents.onPress();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, AGENTS_LIST, "the list, not a worker");
  assert.equal(opened[0].chatId, "c1");
  assert.equal(agents.selected, false);
  assert.equal(WorkerLedger({ rows, bots: [], selectedId: AGENTS_LIST, open: () => {} }).props.own[0].selected, true);
  assert.match(renderToStaticMarkup(React.createElement(WorkerLedger, { rows, bots: [], selectedId: "a", open: () => {} })), /aria-pressed="true"/);
});

test("the composer keeps room for the rail, the capsule sits centred over it, and nothing moves with reduced motion", () => {
  const css = readFileSync(new URL("../src/childwork.css", import.meta.url), "utf8");
  const rule = (selector) => css.split("}").find((r) => r.trim().replace(/\/\*[^]*?\*\//g, "").trim().startsWith(selector + " {")) ?? "";
  assert.match(rule(".cw-rail"), /position:\s*relative/, "the rail reserves its own height even when the controls need a second line");
  assert.match(rule(".cw-rail"), /padding-bottom:\s*8px/, "a gap above the composer");
  assert.match(rule(".cw-rail-seg"), /height:\s*44px/);
  assert.match(rule(".cw-rail-seg"), /min-width:\s*44px/);
  assert.match(rule(".cw-rail"), /justify-content:\s*center/);
  assert.match(rule(".cw-rail"), /pointer-events:\s*none/, "the empty band over the composer passes clicks through");
  assert.match(rule(".cw-rail-capsule"), /pointer-events:\s*auto/);
  assert.match(rule(".cw-rail-seg"), /font-variant-numeric:\s*tabular-nums/);
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /\.cw-rail-capsule \{ transition: none; \}/);
  assert.match(reduced, /\.cw-rail-seg, \.cw-rail-seg\.leaving, \.cw-rail-icon\.busy \{ animation: none; \}/);
  assert.match(rule(".cw-rail-icon.busy"), /animation-play-state:\s*var\(--visible-animation-state, paused\)/, "it breathes only while on screen");
});

test("ThreadWorkers shows person-gated task rows as Waiting on you with their gate reason", () => {
  const html = renderToStaticMarkup(
    React.createElement(ThreadWorkers, {
      rows: [
        { ...row("t-ship", "waiting"), kind: "task", label: "Ship PR", gateReason: "bring_in", detail: "Ready to bring in" },
      ],
      bots: [],
      open: () => {},
    }),
  );
  assert.match(html, /Waiting on you/);
  assert.match(html, /Ready to bring in/);
  assert.match(html, /cw-kid-reason/);
});
