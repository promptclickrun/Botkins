// The Workers notch on the composer's top-left edge (src/ChildWork.tsx WorkerLedger): hidden with
// no workers, idle with only finished ones, a count while running, amber when one needs you, and
// never animated.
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
  stdin: { contents: `export { WorkerLedger, WORKER_NOTCH_WIDTH } from "./ChildWork"; export { workersNotch } from "./shared/childWork";`, resolveDir: srcDir, loader: "ts" },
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
const { WorkerLedger, WORKER_NOTCH_WIDTH, workersNotch } = mod;

const row = (id, status, runId = "r1") => ({ id, kind: "subagent", label: id, chatId: "c1", runId, botId: "alfie", status, started: 1, steps: 1 });
const render = (rows, activeRunId) => renderToStaticMarkup(React.createElement(WorkerLedger, { rows, bots: [], activeRunId, open: () => {} }));
const trigger = (html) => html.match(/<button[^>]*class="cw-dock-trigger[^"]*"[^>]*>/)?.[0] ?? "";

test("a chat that never had workers shows no notch", () => {
  assert.equal(render([]), "");
  assert.equal(workersNotch([]).state, "hidden");
});

test("finished workers from earlier turns hide the notch when no turn or worker is active", () => {
  const finished = [row("a", "done", "r1"), row("b", "failed", "r1")];
  assert.equal(render(finished), "");
  assert.equal(workersNotch(finished).state, "hidden");
  assert.equal(render(finished, "r2"), "", "a newer turn with no workers of its own still hides the notch");
  assert.equal(workersNotch(finished, "r2").state, "hidden");
});

test("idle: finished workers from the same active turn show a muted 'Workers' with no count", () => {
  const html = render([row("a", "done", "r1"), row("b", "failed", "r1")], "r1");
  const button = trigger(html);
  assert.match(button, /class="cw-dock-trigger idle"/);
  assert.match(button, /aria-label="Workers"/);
  assert.match(button, new RegExp(`width:${WORKER_NOTCH_WIDTH.idle}px`));
  assert.match(html, /<span class="cw-dock-label">Workers<\/span>/);
  assert.doesNotMatch(html, /cw-dock-count/);
  assert.match(html, /<rect x="3\.5" y="8\.5" width="17" height="12" rx="5\.5"/, "the Pip icon, not Orbit");
});

test("running: a count pill and 'Workers, N running'", () => {
  const html = render([row("a", "running"), row("b", "running"), row("c", "done")]);
  const button = trigger(html);
  assert.match(button, /class="cw-dock-trigger running"/);
  assert.match(button, /aria-label="Workers, 2 running"/);
  assert.match(button, /aria-expanded="false"/);
  assert.match(button, new RegExp(`width:${WORKER_NOTCH_WIDTH.count}px`));
  assert.match(html, /<span class="cw-dock-count" aria-hidden="true">2<\/span>/);
});

test("waiting wins over running at the same width, as 'Workers, N needs you'", () => {
  const html = render([row("a", "running"), row("b", "waiting")]);
  const button = trigger(html);
  assert.match(button, /class="cw-dock-trigger waiting"/);
  assert.match(button, /aria-label="Workers, 1 needs you"/);
  assert.match(button, new RegExp(`width:${WORKER_NOTCH_WIDTH.count}px`));
  assert.match(html, /<span class="cw-dock-count" aria-hidden="true">1<\/span>/);
});

test("the notch sits on the left and never animates", () => {
  const css = readFileSync(new URL("../src/childwork.css", import.meta.url), "utf8");
  const rules = css.split("}").filter((r) => /\.cw-dock-(trigger|shape|label|count|icon)/.test(r));
  const base = rules.find((r) => /^\s*(\/\*[^]*?\*\/\s*)?\.cw-dock-trigger\s*\{/.test(r)) ?? "";
  assert.match(base, /left:\s*22px/);
  assert.doesNotMatch(base, /right:/);
  assert.match(base, /height:\s*(3[6-9]|[4-9]\d)px/, "at least 36px tall");
  for (const rule of rules) assert.doesNotMatch(rule, /animation:(?!\s*none)|transition:(?!\s*none)/, rule.trim());
  const ledger = css.split("}").find((r) => /^\s*\.cw-ledger\s*\{/.test(r)) ?? "";
  assert.match(ledger, /left:\s*0/, "the list opens anchored at the left, above the notch");
});
