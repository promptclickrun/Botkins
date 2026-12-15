// Regression checks for desktop side-column styling (redo.css):
// 1. The Threads "+" new-chat button keeps var(--on-accent) contrast on var(--accent)
//    instead of being overridden by `.sidecol .icon-btn { color: var(--muted) }`.
// 2. Main mode's bot list column (`.sidecol .bots-col`) stays single-column, cleanly padded,
//    and does not pick up glisse.css's backdrop card fills/blurs or `.shell > aside` border clashes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  clampSideColumnWidth,
  defaultSideColumnWidth,
  maxSideColumnWidth,
  SIDE_COL_MAX,
  SIDE_COL_MIN,
} from "../src/sideColumnWidth.ts";

const redoCss = readFileSync(new URL("../src/redo.css", import.meta.url), "utf8");
const pagesTsx = readFileSync(new URL("../src/Pages.tsx", import.meta.url), "utf8");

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

test("Main mode side column pins .bots-head above scrollable .bots-scroll so chips cannot overlap rows", () => {
  assert.match(redoCss, /\.sidecol \.bots-col\s*\{[\s\S]*?overflow:\s*hidden/);
  assert.match(redoCss, /\.sidecol \.bots-col \.bots-head\s*\{[\s\S]*?flex:\s*none/);
  assert.match(redoCss, /\.sidecol \.bots-col \.bots-scroll\s*\{[\s\S]*?flex:\s*1;[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto/);
  // Crossfade time when the row menu button appears, and reserve room on touch devices.
  assert.match(redoCss, /\.sidecol \.bots-col \.botcard-wrap:hover \.botcard-top time[\s\S]*?opacity:\s*0/);
  assert.match(redoCss, /@media\s*\(hover:\s*none\)\s*\{[\s\S]*?\.sidecol \.bots-col \.botcard-wrap \.botcard-top\s*\{[\s\S]*?padding-right:/);
  // Drag-resize handle and CSS variable width wiring.
  assert.match(redoCss, /:root \.shell\.collapsed\.with-side\s*\{[\s\S]*?var\(--side-col-width,\s*320px\)/);
  assert.match(redoCss, /\.sidecol-resizer\s*\{[\s\S]*?cursor:\s*col-resize/);
  // BotCard keeps HostChip and Primary off `.botcard-top` so names own Line 1.
  const topLines = [...pagesTsx.matchAll(/<span className="botcard-top">([\s\S]*?)<\/span>/g)].map((m) => m[1]);
  assert.ok(topLines.length, "expected a bot name row");
  for (const block of topLines) {
    assert.doesNotMatch(block, /HostChip|botbadge/, "badges must not share .botcard-top with the bot name");
  }
});

test("sideColumnWidth defaults and clamps safely across viewport sizes", () => {
  assert.equal(defaultSideColumnWidth(1440), 320);
  assert.equal(defaultSideColumnWidth(1280), 284);
  assert.equal(defaultSideColumnWidth(1190), 284);
  assert.equal(defaultSideColumnWidth(900), 256);
  assert.equal(defaultSideColumnWidth(760), 256);

  // Unset or invalid saved widths fall back to the responsive default.
  assert.equal(clampSideColumnWidth(null, 1440), 320);
  assert.equal(clampSideColumnWidth(undefined, 1190), 284);
  assert.equal(clampSideColumnWidth(Number.NaN, 900), 256);

  // Saved widths clamp to [SIDE_COL_MIN, maxSideColumnWidth(viewport)] while keeping chat room.
  assert.equal(clampSideColumnWidth(120, 1440), SIDE_COL_MIN);
  assert.equal(clampSideColumnWidth(900, 1440), SIDE_COL_MAX);
  assert.equal(clampSideColumnWidth(400, 1440), 400);

  // Narrow viewport caps max width so the main chat pane keeps at least 360px.
  assert.equal(maxSideColumnWidth(760), 392);
  assert.equal(clampSideColumnWidth(450, 760), 392);
  assert.equal(maxSideColumnWidth(500), SIDE_COL_MIN);
});

test("a side pane beside the chat folds the side column on a medium window, and gives it back", async () => {
  const { autoCompactSide, SIDE_COL_AUTO_COMPACT_BELOW } = await import("../src/sideColumnWidth.ts");
  assert.equal(autoCompactSide(true, 1190), true, "the usual window folds the column for the pane");
  assert.equal(autoCompactSide(false, 1190), false, "pane closed: the column is back");
  assert.equal(autoCompactSide(true, 1190, true), false, "asked for while the pane is open: it stays");
  assert.equal(autoCompactSide(true, SIDE_COL_AUTO_COMPACT_BELOW), false, "a wide window fits all four");
  assert.equal(autoCompactSide(true, Number.NaN), false);
  // Folding only widens the chat, so it can never turn the pane into a drawer and back (no flip-flop).
  const app = readFileSync(new URL("../src/app.tsx", import.meta.url), "utf8");
  const chat = readFileSync(new URL("../src/ChatView.tsx", import.meta.url), "utf8");
  assert.match(chat, /const narrow = useNarrow\(\)/, "the width breakpoint is independent of the folding sidebar");
  assert.match(app, /const sideShown = !collapsed && !compacted && !inCanvas/);
  assert.match(app, /onPaneBeside: setPaneBeside/);
  assert.equal((app.match(/\.\.\.studioProps/g) ?? []).length, 2, "both project and regular chat report visibility");
});
