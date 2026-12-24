import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load, write } from "../lib.mjs";

const { BotkinsContexts } = await load("harness/botkins-context.mjs");

// What a state file makes of a state, and what is written back of it: a file as the app's older run left it.
const full = { v: 1, lastAt: 1700000000000, resultsAtSweep: 4, images: ["m:abc:1", "call_1"], cleared: [["c1", "[cleared c1]"], ["c2", "[cleared c2]"]], meter: [["c1", "read a.txt"], ["c3", "bash ls"]] };
const files = [
  full, { ...full, v: 2 }, { ...full, v: undefined }, { ...full, v: "1" }, [], null, 5, "text", {}, { v: 1 },
  { ...full, lastAt: 0 }, { ...full, lastAt: -5 }, { ...full, lastAt: "1700000000000" }, { ...full, lastAt: null }, { ...full, lastAt: 1e12 },
  { ...full, resultsAtSweep: 0 }, { ...full, resultsAtSweep: -1 }, { ...full, resultsAtSweep: 1.5 }, { ...full, resultsAtSweep: "3" }, { ...full, resultsAtSweep: null }, { ...full, resultsAtSweep: 7 },
  { ...full, images: ["a", 5, null, "a", "b", ["c"]] }, { ...full, images: "a" }, { ...full, images: null },
  { ...full, cleared: [["a", "b"], ["a", "c"], ["x"], ["x", 5], [5, "y"], "z", null, ["k", "v", "extra"], ["", ""]] }, { ...full, cleared: "x" }, { ...full, cleared: {} },
  { ...full, meter: [["m", "line"], ["m", "other"], [1, 2]] }, { ...full, meter: [] },
  { ...full, extra: { more: 1 } },
];
// This host has no sweeps, so it reads past the count that the JavaScript keeps of its last one, and writes none.
const plain = (text) => text.replace(/"resultsAtSweep":(?:null|\d+),/, "");
const outcomes = [];
for (const [index, file] of files.entries()) {
  const dir = mkdtempSync(join(tmpdir(), "ctx-golden-"));
  const text = file === undefined ? "" : JSON.stringify(file);
  writeFileSync(join(dir, "botkins-0001.json"), text);
  const contexts = new BotkinsContexts({ dir });
  const state = contexts.state("botkins-0001");
  contexts.keep("botkins-0001", true);
  outcomes.push({ file: text, written: plain(readFileSync(join(dir, "botkins-0001.json"), "utf8")), images: [...state.images.evicted], lastAt: state.lastAt, index });
}
// A file that is not JSON at all.
{
  const dir = mkdtempSync(join(tmpdir(), "ctx-golden-"));
  for (const text of ["", "{", "not json", "\u0000", "{\"v\":1,"]) {
    writeFileSync(join(dir, "botkins-0002.json"), text);
    const contexts = new BotkinsContexts({ dir });
    const state = contexts.state("botkins-0002");
    contexts.keep("botkins-0002", true);
    outcomes.push({ file: text, written: plain(readFileSync(join(dir, "botkins-0002.json"), "utf8")), images: [...state.images.evicted], lastAt: state.lastAt });
  }
}
write("context-files", outcomes);

// Bridge names that are file names, and ones that are not.
const names = ["botkins-0123456789abcdef", "a", "A.b-c_d", "-a", ".a", "_a", "a b", "a/b", "../a", "a".repeat(128), "a".repeat(129), "é", "a\n", "", "0", "a.json"];
const fileNames = [];
for (const bridge of names) {
  const dir = mkdtempSync(join(tmpdir(), "ctx-golden-"));
  const contexts = new BotkinsContexts({ dir });
  const state = contexts.state(bridge);
  if (state) state.cleared.set("c", "s");
  contexts.keep(bridge, true);
  fileNames.push({ bridge, state: !!state, files: readdirSync(dir) });
}
write("context-names", fileNames);

// The meter lines: kept as first sent, not replaced, and limited.
const meter = [];
{
  const contexts = new BotkinsContexts({});
  const record = (step, o) => meter.push({ step, o });
  record("no bridge", contexts.meterLine("", "id", () => "line"));
  record("no id", contexts.meterLine("b", "", () => "line"));
  record("no make", contexts.meterLine("b", "id"));
  record("make", contexts.meterLine("b", "id", () => "first"));
  record("kept", contexts.meterLine("b", "id", () => "second"));
  record("kept without make", contexts.meterLine("b", "id"));
  record("make gives nothing", contexts.meterLine("b", "id2", () => null));
  record("make gives empty", contexts.meterLine("b", "id3", () => ""));
  record("make gives a number", contexts.meterLine("b", "id4", () => 5));
  record("then a line", contexts.meterLine("b", "id2", () => "later"));
  for (let i = 0; i < 2100; i++) contexts.meterLine("b", "n" + i, () => "line " + i);
  const kept = contexts.get("b").meter;
  record("limit", { size: kept.size, first: kept.keys().next().value, last: [...kept.keys()].at(-1), has: ["id", "n99", "n100", "n2099"].map((key) => kept.has(key)) });
}
write("context-meter", meter);
