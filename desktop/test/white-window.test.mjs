// A bot that works on another computer must not blank this window: what it sends of a live reply is
// always text by the time the page reads it, and a screen that fails is kept to itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { snapshotOf } from "../desktop/remotehosts.mjs";
import { quietLive } from "../desktop/link/parts.mjs";

test("a computer that only says whether there is live text still gives the window text", () => {
  const live = { streams: { idle: "", writing: "Hello" }, thinking: { idle: "Let me see", writing: "" } };
  const full = snapshotOf({ live });
  assert.deepEqual([full.streams, full.thinking], [live.streams, live.thinking]);
  const quiet = snapshotOf({ live: quietLive(live) });
  // Both replies still run, without their words.
  assert.deepEqual(quiet.streams, { idle: "", writing: "" });
  assert.deepEqual(quiet.thinking, { idle: "" });
  assert.deepEqual([snapshotOf({}).streams, snapshotOf({}).thinking], [{}, {}]);
});

test("every window the page draws is inside a guard", () => {
  const app = readFileSync(new URL("../src/app.tsx", import.meta.url), "utf8");
  for (const root of ["App", "QuickChat", "Dock"]) assert.match(app, new RegExp(`render\\(<ScreenGuard><${root} /></ScreenGuard>\\)`));
});
