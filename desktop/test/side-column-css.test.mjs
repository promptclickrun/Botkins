// Regression checks for desktop side-column styling (redo.css):
// 1. The Threads "+" new-chat button keeps var(--on-accent) contrast on var(--accent)
//    instead of being overridden by `.sidecol .icon-btn { color: var(--muted) }`.
// 2. Main mode's bot list column (`.sidecol .bots-col`) stays single-column, cleanly padded,
//    and does not pick up glisse.css's backdrop card fills/blurs or `.shell > aside` border clashes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const redoCss = readFileSync(new URL("../src/redo.css", import.meta.url), "utf8");

test("Threads side-column '+' button keeps accent contrast over .sidecol .icon-btn", () => {
  const iconBtnIdx = redoCss.indexOf(".sidecol .icon-btn,");
  const newBtnIdx = redoCss.indexOf(".sidecol .chatlist-title .chatlist-new {");
  assert.ok(iconBtnIdx >= 0, "expected .sidecol .icon-btn rule in redo.css");
  assert.ok(newBtnIdx > iconBtnIdx, "expected .sidecol .chatlist-title .chatlist-new after .sidecol .icon-btn");

  const block = redoCss.slice(newBtnIdx, redoCss.indexOf("}", newBtnIdx) + 1);
  assert.match(block, /background:\s*var\(--accent\)/);
  assert.match(block, /color:\s*var\(--on-accent\)/);

  const hoverIdx = redoCss.indexOf(".sidecol .chatlist-title .chatlist-new:hover {");
  assert.ok(hoverIdx > newBtnIdx, "expected :hover override for .sidecol .chatlist-title .chatlist-new");
  const hoverBlock = redoCss.slice(hoverIdx, redoCss.indexOf("}", hoverIdx) + 1);
  assert.match(hoverBlock, /color:\s*var\(--on-accent\)/);
});

test("Main mode side column avoids backdrop/card/grid clashes on .bots-col and aside", () => {
  // Single-column grid in Main's bot column so `.bots` 210px auto-fill doesn't bleed in.
  assert.match(
    redoCss,
    /\.sidecol \.bots-col \.group\.bots[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/,
  );
  // Backdrop specificity beats glisse.css's `:root[data-backdrop]:not([data-backdrop="clean"]) :is(..., .botcard, ...)`
  assert.match(
    redoCss,
    /:root\[data-backdrop\]:not\(\[data-backdrop="clean"\]\)\s+\.sidecol\s+\.bots-col\s+\.botcard\s*\{[\s\S]*?background:\s*none/,
  );
  // Backdrop specificity beats glisse.css's `:root[data-backdrop]:not([data-backdrop="clean"]) .shell > aside`
  assert.match(
    redoCss,
    /:root\[data-backdrop\]:not\(\[data-backdrop="clean"\]\)\s+\.shell\.collapsed\s*>\s*aside\s*\{[\s\S]*?border-right:\s*0/,
  );
  // `.botcard-wrap` clears `.group-row` outer padding so inner `.botcard` isn't double-padded.
  assert.match(
    redoCss,
    /\.sidecol \.bots-col \.botcard-wrap\s*\{[\s\S]*?padding:\s*0/,
  );
});
