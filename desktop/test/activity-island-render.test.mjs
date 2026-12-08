// The activity island draws (src/ActivityIsland.tsx): the chip while a turn runs, waits and ends,
// and the card with its Now row, a segment per step, the newest three steps and its footer.
import test from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

globalThis.window ??= { botkins: {} };
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const outFile = join(new URL(".", import.meta.url).pathname, `.island-render-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: { contents: `export { ActivityIsland, IslandReceipt, chooseIsland } from "./ActivityIsland";`, resolveDir: srcDir, loader: "ts" },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
  plugins: [
    {
      name: "test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        for (const name of ["Backdrop", "Avatar", "Pages", "RichText"]) {
          b.onResolve({ filter: new RegExp(`^\\./${name}$`) }, () => ({ path: name, namespace: "stub" }));
        }
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `import React from "react";
export const Backdrop = () => null; export const BackdropPreview = () => null;
export function BotAvatar() { return React.createElement("span", { className: "avatar-stub" }); }
export const useAsk = () => ({ ask: async () => null, node: null });
export function RichText({ text }) { return React.createElement("div", null, text); }`,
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
const { ActivityIsland, IslandReceipt, chooseIsland } = mod;

const t0 = 1_000_000;
const step = (id, label, started, finished, status = "Done") => ({ id, name: "bash", label, input: JSON.stringify({ command: "echo " + id, description: label }), status, started, finished });
const steps = [
  step("a", "Collected the issues", t0, t0 + 2_000),
  step("b", "Compared the commits", t0 + 2_000, t0 + 5_000),
  step("c", "Drafted the notes", t0 + 5_000, t0 + 8_000),
  step("d", "Built the preview", t0 + 8_000, t0 + 11_000),
  step("e", "Publishing the release", t0 + 11_000, undefined, "Running"),
];
const liveRun = { id: "run-live", chatId: "chat", time: t0, status: "Working", steps };
const render = (el) => renderToStaticMarkup(React.createElement(el.type, el.props));
const base = { who: "Alfie", subtitle: "Release agent", avatar: null, thoughts: true };

test("the chip shows the running step's label, a spinner and the run's clock", () => {
  const html = render(React.createElement(ActivityIsland, { ...base, run: { ...liveRun, id: "chip-run" }, waiting: false, expanded: false }));
  assert.match(html, /class="island-chip" data-state="run"/);
  assert.match(html, /class="island-rays"/);
  assert.ok(html.includes("Publishing the release"), "the label is the running step's headline");
  assert.doesNotMatch(html, /island-card/);
});

test("the chip waiting on the person reads '<Bot> needs you' in amber", () => {
  const html = render(React.createElement(ActivityIsland, { ...base, run: { ...liveRun, id: "chip-wait" }, waiting: true, expanded: false }));
  assert.match(html, /data-state="wait"/);
  assert.ok(html.includes("Alfie needs you"));
});

test("the card has a status badge, the Now row, a segment per step and the newest three steps", () => {
  const html = render(React.createElement(ActivityIsland, { ...base, run: { ...liveRun, id: "card-run", usage: { input: 1, output: 1, cost: 0.042 } }, waiting: false, expanded: true, onOpen() {}, onStop() {} }));
  assert.match(html, /class="island-badge" data-s="run"/);
  assert.ok(html.includes("Running"));
  assert.ok(html.includes("$0.042"), "the live cost from the run's usage");
  assert.equal((html.match(/class="island-prog"[^]*?<\/div>/)?.[0].match(/<span /g) ?? []).length, 5, "one segment per step");
  assert.match(html, /class="current" style="flex-grow:\d+"/);
  assert.equal((html.match(/class="island-step"/g) ?? []).length, 3, "the newest three finished steps");
  assert.ok(html.indexOf("Built the preview") < html.indexOf("Drafted the notes"), "newest first");
  assert.ok(!html.includes(">Collected the issues<"), "older steps stay out");
  assert.ok(html.includes("4/5"));
  assert.ok(html.includes("Cancel") && html.includes("Log"));
  assert.ok(!html.includes("Pause"), "never a Pause");
});

test("without a stop action the card has no Cancel; without a cost it shows none", () => {
  const html = render(React.createElement(ActivityIsland, { ...base, run: { ...liveRun, id: "card-nostop" }, waiting: false, expanded: true }));
  assert.ok(!html.includes("Cancel"));
  assert.doesNotMatch(html, /island-cost/);
});

test("waiting, the card answers an ordinary approval with Decline and Allow, else goes to the request", () => {
  const approval = { id: "r1", chatId: "chat", botId: "b", kind: "permission", title: "Ready to ship", preview: "gh release create v3.2.0" };
  const allow = render(React.createElement(ActivityIsland, { ...base, run: { ...liveRun, id: "card-wait" }, waiting: true, request: approval, expanded: true }));
  assert.match(allow, /data-s="wait"/);
  assert.ok(allow.includes("Needs you") && allow.includes("Ready to ship") && allow.includes("gh release create v3.2.0"));
  assert.ok(allow.includes("Decline") && allow.includes("Allow"));
  const question = render(React.createElement(ActivityIsland, { ...base, run: { ...liveRun, id: "card-ask" }, waiting: true, request: { ...approval, kind: "question" }, expanded: true }));
  assert.ok(question.includes("Go to request") && !question.includes("Allow"));
});

test("a finished turn is the done chip from history, or the finished card all green", () => {
  const done = { ...liveRun, id: "done-run", status: "Completed", finished: t0 + 42_000, steps: steps.map((s) => ({ ...s, status: "Done", finished: s.finished ?? t0 + 12_000 })) };
  const chip = render(React.createElement(IslandReceipt, { ...base, run: done, expanded: false }));
  assert.match(chip, /data-state="done"/);
  assert.ok(chip.includes("Worked 42s · 5 steps"));
  assert.match(chip, /island-chip-txt still/, "a chip finished at mount does no measuring");
  const card = render(React.createElement(IslandReceipt, { ...base, run: { ...done, id: "done-card" }, expanded: true }));
  assert.ok(card.includes("Finished in 42s") && card.includes("Finished"));
  assert.match(card, /class="island-prog fin"/);
  assert.equal((card.match(/class="finished"/g) ?? []).length, 5);
  assert.ok(!card.includes("Cancel"));
});

test("a finished turn folds to its done chip: the live card's state and Open settings do not hold it open", () => {
  const finished = (id) => ({ ...liveRun, id, status: "Completed", finished: t0 + 42_000, steps: steps.map((s) => ({ ...s, status: "Done", finished: s.finished ?? t0 + 12_000 })) });
  // The person opened the live card by hand (or Steps is Open, or Failed only opened it): it is the card while it runs.
  chooseIsland("opened-live", "live", true);
  assert.match(render(React.createElement(ActivityIsland, { ...base, run: { ...liveRun, id: "opened-live" }, waiting: false, expanded: false })), /class="island-card/);
  // Once it ends, the receipt is the one-row chip; that live choice is not latched into it.
  // (A turn that just ended here first rolls from its last live label, then settles to "Worked …".)
  const receipt = render(React.createElement(IslandReceipt, { ...base, run: finished("opened-live") }));
  assert.match(receipt, /class="island-slot done"><button type="button" class="island-chip"/);
  assert.ok(!receipt.includes("island-card") && !receipt.includes("Finished in"));
  // Steps or Thinking on Open start the live card, and the chat gives the receipt no "expanded": still the chip.
  assert.match(render(React.createElement(ActivityIsland, { ...base, run: { ...liveRun, id: "open-setting" }, waiting: false, expanded: true })), /class="island-card/);
  assert.match(render(React.createElement(IslandReceipt, { ...base, run: finished("open-setting") })), /class="island-slot done"><button type="button" class="island-chip"/);
  // A click on the receipt opens it, and it stays open for that turn when it draws again (an older turn too).
  chooseIsland("open-setting", "receipt", true);
  assert.ok(render(React.createElement(IslandReceipt, { ...base, run: finished("open-setting") })).includes("Finished in 42s"));
  assert.ok(render(React.createElement(IslandReceipt, { ...base, run: finished("open-setting") })).includes("Finished in 42s"));
  // A turn from history, with nothing chosen, is the chip.
  assert.match(render(React.createElement(IslandReceipt, { ...base, run: finished("from-history") })), /data-state="done"/);
});

test("a finished turn whose only activity was its updates still shows the receipt, its updates and Log", () => {
  const run = { id: "updates-only", chatId: "chat", time: t0, finished: t0 + 9_000, status: "Completed", steps: [] };
  const updates = [{ key: "u1", at: t0 + 2_000, text: "Found the config and checked it." }];
  const chip = render(React.createElement(IslandReceipt, { ...base, run, updates, expanded: false, onOpen() {} }));
  assert.match(chip, /class="island-chip" data-state="done"/, "the receipt is not lost");
  assert.ok(chip.includes("Worked 9s"));
  const card = render(React.createElement(IslandReceipt, { ...base, run: { ...run, id: "updates-card" }, updates, expanded: true, onOpen() {} }));
  assert.ok(card.includes("Found the config and checked it."), "the expanded receipt shows the update");
  assert.ok(card.includes("Log"), "Log opens the turn's Activity");
  assert.equal(render(React.createElement(IslandReceipt, { ...base, run: { ...run, id: "nothing" }, expanded: false })), "", "a turn with no activity at all has no receipt");
});

test("a stopped, interrupted or timed-out turn's chip never shows the success check", () => {
  const finished = { ...liveRun, status: "Completed", finished: t0 + 42_000, steps: steps.map((s) => ({ ...s, status: "Done", finished: s.finished ?? t0 + 12_000 })) };
  for (const [ending, said] of [["stopped", "Stopped"], ["interrupted", "Interrupted"], ["timed-out", "Timed out"]]) {
    const chip = render(React.createElement(IslandReceipt, { ...base, run: { ...finished, id: "ended-" + ending, ending }, expanded: false }));
    assert.match(chip, /data-state="ended"/, ending + " is amber, not done");
    assert.doesNotMatch(chip, /M3\.5 8\.4/, ending + " draws no check");
    assert.match(chip, new RegExp(`aria-label="${said}\\. `), ending + " is said first to a screen reader");
    assert.ok(chip.includes(said + " after 42s · 5 steps"), ending + " says how it ended");
    const card = render(React.createElement(IslandReceipt, { ...base, run: { ...finished, id: "ended-card-" + ending, ending }, expanded: true }));
    assert.match(card, new RegExp(`data-s="failed"><i></i>${said}<`), ending + " badge on the card");
  }
  const untimed = { ...finished, finished: undefined, ending: "stopped" };
  for (const [shownSteps, expected] of [[steps, "Stopped · 5 steps"], [[], "Stopped"]]) {
    const chip = render(React.createElement(IslandReceipt, { ...base, run: { ...untimed, id: expected, steps: shownSteps }, updates: [{ key: "u1", at: t0, text: "Checking" }], expanded: false }));
    assert.ok(chip.includes(`class="island-lbl">${expected}<`), "the visible label keeps the outcome without a duration");
  }
  const failed = render(React.createElement(IslandReceipt, { ...base, run: { ...finished, id: "ended-failed", ending: "failed" }, expanded: false }));
  assert.match(failed, /data-state="failed"/);
});
