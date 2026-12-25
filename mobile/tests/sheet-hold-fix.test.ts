// Android dragged a sheet with `gestureEnabled: false` away anyway (plugins/withSheetHoldFix.js).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import config from "../app.config";

const load = createRequire(import.meta.url);
const { fixSheetHold, FILES, ROOT } = load("../plugins/withSheetHoldFix.js") as { fixSheetHold: (file: string, source: string) => string; FILES: string[]; ROOT: string };
const library = dirname(load.resolve("react-native-screens/package.json"));

test("Android builds hold a sheet that has its gesture off, against a drag and a tap beside it", () => {
  assert.ok(config.plugins?.includes("./plugins/withSheetHoldFix.js"));
  const fixed = FILES.map(file => {
    const once = fixSheetHold(file, readFileSync(join(library, ROOT, file), "utf8"));
    assert.equal(fixSheetHold(file, once), once, "applied once");
    return once;
  }).join("\n");
  assert.match(fixed, /isDraggable = screen\.isGestureEnabled/);
  assert.match(fixed, /sheetClosesOnTouchOutside && screen\.isGestureEnabled/);
  assert.match(fixed, /sheetBehavior\?\.isDraggable = value/);
});

test("a library update that changes this code stops the build instead of dropping the fix", () => {
  for (const file of FILES) assert.throws(() => fixSheetHold(file, ""), /withSheetHoldFix/);
});
