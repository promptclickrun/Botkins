// A full-height Android sheet opened under the clock (plugins/withSheetRoomFix.js).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import config from "../app.config";

const load = createRequire(import.meta.url);
const { fixSheetRoom, SOURCE } = load("../plugins/withSheetRoomFix.js") as { fixSheetRoom: (source: string) => string; SOURCE: string };
const installed = readFileSync(join(dirname(load.resolve("react-native-screens/package.json")), SOURCE), "utf8");

test("Android builds ask the window for the status bar before a sheet's first layout", () => {
  assert.ok(config.plugins?.includes("./plugins/withSheetRoomFix.js"));
  const fixed = fixSheetRoom(installed);
  assert.match(fixed, /it - knownTopInset\(\)/);
  assert.equal(fixed.split("private fun knownTopInset(): Int").length, 2);
  assert.equal(fixSheetRoom(fixed), fixed, "applied once");
});

test("the app leaves the status bar to the library, so the keyboard can't push a sheet into it", () => {
  assert.doesNotMatch(readFileSync(new URL("../src/app/_layout.tsx", import.meta.url), "utf8"), /sheetShouldOverflowTopInset/);
});

test("a library update that changes this code stops the build instead of dropping the fix", () => {
  assert.throws(() => fixSheetRoom(""), /withSheetRoomFix/);
});
