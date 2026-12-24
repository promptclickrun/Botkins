// Writes tests/golden/*.json: what the JavaScript gives for inputs of every function and scenario of this crate.
// Run: /opt/homebrew/opt/node@24/bin/node tests/generate.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("./golden/", import.meta.url));
mkdirSync(here, { recursive: true });

const groups = {
  ask: "./gen/ask.mjs",
  small: "./gen/small.mjs",
  prompts: "./gen/prompts.mjs",
  canvas: "./gen/canvas.mjs",
  model: "./gen/model.mjs",
  time: "./gen/time.mjs",
  scenes: "./gen/scenes.mjs",
  store: "./gen/store.mjs",
};

// A long text of a few repeated characters is written as runs, which the Rust side writes out again.
function runs(value) {
  if (typeof value === "string") {
    if (value.length < 64) return value;
    const parts = [];
    for (const ch of value) {
      const last = parts.at(-1);
      if (last && last[0] === ch) last[1]++;
      else parts.push([ch, 1]);
    }
    return parts.length <= 10 ? { $rle: parts } : value;
  }
  if (Array.isArray(value)) return value.map(runs);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, runs(v)]));
  return value;
}

// A big value that comes up again and again is kept once, in `refs`, and the Rust side puts it back.
function share(list) {
  const counts = new Map();
  const walk = (value, visit) => {
    if (value && typeof value === "object") {
      if (JSON.stringify(value).length >= 120) visit(value);
      for (const child of Object.values(value)) walk(child, visit);
    }
  };
  for (const item of list) walk(item, (value) => counts.set(JSON.stringify(value), (counts.get(JSON.stringify(value)) ?? 0) + 1));
  const refs = [];
  const index = new Map();
  const swap = (value) => {
    if (!value || typeof value !== "object") return value;
    const key = JSON.stringify(value);
    if (key.length >= 120 && (counts.get(key) ?? 0) > 1) {
      if (!index.has(key)) {
        index.set(key, refs.length);
        refs.push(null);
        refs[index.get(key)] = Array.isArray(value) ? value.map(swap) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v)]));
      }
      return { $ref: index.get(key) };
    }
    return Array.isArray(value) ? value.map(swap) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v)]));
  };
  return { refs, cases: list.map(swap) };
}

// The files stay small: of the cases of one function that run past what it needs, an even sample stays, the first
// ones always (the hand-made edge cases come first, the generated ones after them).
const KEEP_FIRST = 24;
const MAX_CASES = 70;
const MAX_BYTES = 4_500;
// Each scenario is made by hand and stands for itself.
const WHOLE = new Set(["scene", "store"]);
function thin(list) {
  const byFunction = new Map();
  for (const item of list) byFunction.set(item.f, [...(byFunction.get(item.f) ?? []), item]);
  const kept = new Set();
  for (const items of byFunction.values()) {
    const bytes = items.reduce((n, item) => n + JSON.stringify(item).length, 0);
    const allowed = WHOLE.has(items[0].f) ? items.length : Math.max(8, Math.min(MAX_CASES, Math.floor((items.length * MAX_BYTES) / Math.max(bytes, 1))));
    if (items.length <= allowed) { for (const item of items) kept.add(item); continue; }
    const first = Math.min(KEEP_FIRST, Math.ceil(allowed / 2));
    for (const item of items.slice(0, first)) kept.add(item);
    const rest = items.slice(first);
    const room = allowed - first;
    for (let i = 0; i < room; i++) kept.add(rest[Math.floor(((i + 0.5) * rest.length) / room)]);
  }
  return list.filter((item) => kept.has(item));
}

let total = 0;
for (const [name, path] of Object.entries(groups)) {
  const { cases } = await import(path);
  const seen = new Set();
  const list = thin((await cases()).filter((c) => c && !seen.has(JSON.stringify(c)) && seen.add(JSON.stringify(c))));
  const shared = share(list);
  const body = `{"refs":[\n${shared.refs.map((r) => JSON.stringify(runs(r))).join(",\n")}\n],"cases":[\n${shared.cases.map((c) => JSON.stringify(runs(c))).join(",\n")}\n]}\n`;
  writeFileSync(here + name + ".json", body);
  total += body.length;
  console.log(name.padEnd(12), String(list.length).padStart(5), "cases", String(body.length).padStart(8), "bytes");
}
console.log("total", total, "bytes");
