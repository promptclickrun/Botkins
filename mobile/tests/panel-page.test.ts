// An opened panel's layout (src/features/spaces/PanelPage.tsx): every opened panel runs full
// screen with its notes in a sheet, and an HTML-only panel fills edge-to-edge with top/bottom
// CSS insets for the floating glass controls and home indicator.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { noteBadge, panelLayout } from "../src/features/spaces/logic";
import type { PanelView } from "../src/link/types";
import { framePage } from "../src/ui/frame";
import { isSheet } from "../src/ui/onShow";

type Blocks = PanelView["blocks"];
const app = [{ type: "html", frame: "f1", height: 400 }] as unknown as Blocks;
const text = [{ type: "markdown", text: "Hello" }] as unknown as Blocks;
const mixed = [...text, ...app] as Blocks;
const note = { id: "n1", by: "u1", name: "Maya Chen", text: "Looks good", at: 1 };

test("a panel that is only an app fills the screen, with its notes in a sheet", () => {
  assert.deepEqual(panelLayout({ blocks: app }, true), { fill: true, notesInSheet: true, notesButton: true });
  assert.deepEqual(panelLayout({ blocks: app, notes: [note] }, false), { fill: true, notesInSheet: true, notesButton: true }, "a viewer reads the notes there");
  assert.deepEqual(panelLayout({ blocks: app }, false), { fill: true, notesInSheet: true, notesButton: false }, "no notes and no way to write one: no button");
});

test("any other opened panel also keeps its notes in a sheet and scrolls its blocks", () => {
  assert.deepEqual(panelLayout({ blocks: text, notes: [note] }, true), { fill: false, notesInSheet: true, notesButton: true });
  assert.deepEqual(panelLayout({ blocks: text, notes: [note] }, false), { fill: false, notesInSheet: true, notesButton: true });
  assert.deepEqual(panelLayout({ blocks: text }, false), { fill: false, notesInSheet: true, notesButton: false });
  assert.deepEqual(panelLayout({ blocks: mixed }, true), { fill: false, notesInSheet: true, notesButton: true }, "an app beside text takes its own height");
  assert.deepEqual(panelLayout({ blocks: [] }, true), { fill: false, notesInSheet: true, notesButton: true });
});

test("the count on the notes button", () => {
  assert.equal(noteBadge(0), undefined);
  assert.equal(noteBadge(1), "1");
  assert.equal(noteBadge(9), "9");
  assert.equal(noteBadge(10), "9+");
});

test("the frame's page keeps top and bottom safe room only on the whole screen", () => {
  const theme = { mode: "dark" as const, colors: {} };
  const full = framePage("<p>hi</p>", null, theme, { fill: true, top: 110, bottom: 34 });
  assert.ok(full.includes("html{padding-top:110px;padding-bottom:34px}"));
  assert.ok(full.includes("--inset-top:110px;--inset-bottom:34px"));
  const bottomOnly = framePage("<p>hi</p>", null, theme, { fill: true, bottom: 150 });
  assert.ok(bottomOnly.includes("html{padding-bottom:150px}"));
  assert.ok(bottomOnly.includes("--inset-bottom:150px"));
  assert.ok(!framePage("<p>hi</p>", null, theme, { fill: true }).includes("padding-bottom"), "no room asked: none added");
  assert.ok(!framePage("<p>hi</p>", null, theme, { top: 110, bottom: 150 }).includes("padding-top"), "a card's frame sizes to its page");
  assert.ok(framePage("<p>hi</p>", null, theme, { fill: true, top: 99999, bottom: 99999 }).includes("padding-top:400px;padding-bottom:400px"), "kept to a sane size");
});

test("the notes open as a sheet route and space/panel hides the native header", () => {
  assert.equal(isSheet("space/notes"), true);
  const layout = readFileSync(new URL("../src/app/_layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /name="space\/notes" options=\{half\}/);
  assert.match(layout, /name="space\/panel" options=\{\{ headerShown: false/);
});
