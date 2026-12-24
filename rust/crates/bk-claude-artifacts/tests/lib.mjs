// Helpers of the golden generators: the real JavaScript module, and where the answers are written.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const host = join(here, "../../../../desktop/desktop");
export const mod = (name) => import(pathToFileURL(join(host, name)).href);

/** What a call answered: its value, or the sentence of the error it threw. */
export function record(list, f, args, call) {
  let out;
  try {
    out = { r: JSON.parse(JSON.stringify(call() ?? null)) };
  } catch (error) {
    out = { err: String(error?.message ?? error) };
  }
  // A string with half of a surrogate pair cannot be held by Rust (or by serde_json); such an answer is a known difference, not a case.
  if (/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i.test(JSON.stringify(out))) {
    skipped.push(f);
    return;
  }
  list.push({ f, a: args, ...out });
}

/** The functions whose answers were left out for that reason. */
export const skipped = [];

export function save(name, cases) {
  mkdirSync(join(here, "golden"), { recursive: true });
  const text = JSON.stringify(cases);
  writeFileSync(join(here, "golden", `${name}.json`), text);
  console.log(name, Array.isArray(cases) ? cases.length : Object.keys(cases).length, "cases", text.length, "bytes");
}

/** A small seeded generator, so a golden file is the same every time. */
export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
