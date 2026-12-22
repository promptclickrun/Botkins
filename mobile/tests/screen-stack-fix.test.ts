// Pairing takes Welcome away while the Pair sheet is open. On Android the native stack then attached
// the open sheet a second time and the app closed (plugins/withScreenStackFix.js).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import config from "../app.config";

const load = createRequire(import.meta.url);
const { fixScreenStack, SOURCE } = load("../plugins/withScreenStackFix.js") as { fixScreenStack: (source: string) => string; SOURCE: string };
const installed = readFileSync(join(dirname(load.resolve("react-native-screens/package.json")), SOURCE), "utf8");

test("Android builds take an attached screen off before adding it again", () => {
  assert.ok(config.plugins?.includes("./plugins/withScreenStackFix.js"));
  const fixed = fixScreenStack(installed);
  const adds = [...fixed.matchAll(/transaction\.add\(id, wrapper\.fragment\)/g)];
  assert.equal(adds.length, 1);
  const before = fixed.slice(0, adds[0]!.index);
  assert.match(before.slice(before.lastIndexOf(".forEach")), /if \(wrapper\.fragment\.isAdded\) \{\s*transaction\.remove\(wrapper\.fragment\)\s*\}/);
});

test("the fix is applied once, and only its three lines change", () => {
  const fixed = fixScreenStack(installed);
  assert.equal(fixScreenStack(fixed), fixed);
  const kept = fixed.replace(/ *if \(wrapper\.fragment\.isAdded\) \{\n *transaction\.remove\(wrapper\.fragment\)\n *\}\n/, "");
  assert.ok(installed === kept || installed === fixed);
});

test("a library update that moves or changes this code stops the build instead of dropping the fix", () => {
  assert.throws(() => fixScreenStack(""), /pull request 4157/);
  assert.throws(() => fixScreenStack(installed.replaceAll("transaction.add(id, wrapper.fragment)", "attach(wrapper)")), /pull request 4157/);
});
