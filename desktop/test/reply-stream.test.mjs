import assert from "node:assert/strict";
import test from "node:test";
import { inkRuns } from "../src/shared/replyStream.ts";

test("only the growing word and the previous word get a fade, even across mixed glyphs", () => {
  assert.deepEqual(inkRuns("My first choice  ", 1), ["My ", "first ", "choice  "]);
  assert.deepEqual(inkRuns("My pick 🧑🏽‍🍳", 1), ["My ", "pick ", "🧑🏽‍🍳"]);
  assert.deepEqual(inkRuns("already shown", 0), ["already shown"]);
});
