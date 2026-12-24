// Helpers of the golden generator: run the real JavaScript, keep what it gave, and make variants of inputs.

/** A value as the JSON file keeps it: no undefined, no functions, NaN as null. */
/** Whether a text holds half of a surrogate pair: JSON can carry it, the Rust side cannot. */
export const lone = (value) => /(?<!\\)(?:\\\\)*\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(JSON.stringify(value));

export const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** One case: `f` the function, `a` its arguments, `o` what the JavaScript did: { ok } | { err } | { none }. */
export function one(f, args, impl) {
  const a = plain(args);
  let o;
  try {
    const result = impl(...structuredClone(a));
    const value = plain(result);
    o = value === undefined ? { none: 1 } : { ok: value };
  } catch (error) {
    // The engine's own errors (a null where an object was read) are crashes, not what the code decides.
    if (error instanceof TypeError || error instanceof RangeError) return null;
    o = { err: String(error?.message ?? error) };
  }
  return lone(o) ? null : { f, a, o };
}

/** The same, for a function that returns a promise. */
export async function oneAsync(f, args, impl) {
  const a = plain(args);
  let o;
  try {
    const value = plain(await impl(...structuredClone(a)));
    o = value === undefined ? { none: 1 } : { ok: value };
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return null;
    o = { err: String(error?.message ?? error) };
  }
  return lone(o) ? null : { f, a, o };
}

/** Cases of one function over a list of argument lists. */
export const over = (f, list, impl) => list.map((args) => one(f, args, impl)).filter(Boolean);

// A small seeded generator, so the same file comes out every time.
export function seeded(seed = 7) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const REPLACEMENTS = [undefined, null, 0, 1, -1, 2.5, "", " ", "x", true, false, [], {}, ["a", "b"], { a: 1 }, "  padded  "];

/** `base` with one node replaced, for a sample of the nodes and replacements. */
export function variants(base, count, seed = 1) {
  const random = seeded(seed);
  const paths = [];
  (function walk(value, path) {
    if (path.length) paths.push(path);
    if (value && typeof value === "object") for (const key of Object.keys(value)) walk(value[key], [...path, key]);
  })(base, []);
  const out = [];
  for (let i = 0; i < count; i++) {
    const path = paths[Math.floor(random() * paths.length)];
    const replacement = REPLACEMENTS[Math.floor(random() * REPLACEMENTS.length)];
    out.push(setAt(structuredClone(base), path, replacement));
  }
  return out;
}

function setAt(root, path, value) {
  if (!path.length) return value === undefined ? {} : structuredClone(value);
  let node = root;
  for (const key of path.slice(0, -1)) node = node[key];
  const last = path.at(-1);
  if (value === undefined) {
    if (Array.isArray(node)) node.splice(Number(last), 1);
    else delete node[last];
  } else node[last] = structuredClone(value);
  return root;
}

/** A text of exactly `n` UTF-16 units. */
export const text = (n, unit = "a") => unit.repeat(n);

import { readFileSync } from "node:fs";

/** The double-quoted text literals of one of the JavaScript tests: real inputs for the same functions. */
export function literals(file, { min = 1, max = 400 } = {}) {
  const source = readFileSync(new URL("../../../../../desktop/test/" + file, import.meta.url), "utf8");
  const found = new Set();
  for (const m of source.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) {
    try {
      const value = JSON.parse(m[0]);
      if (value.length >= min && value.length <= max) found.add(value);
    } catch { /* not a JSON text */ }
  }
  return [...found];
}

/** A fixed sample of a list: the same `count` items every run. */
export function sample(list, count, seed = 3) {
  if (list.length <= count) return list;
  const random = seeded(seed);
  const picked = new Set();
  while (picked.size < count) picked.add(Math.floor(random() * list.length));
  return [...picked].sort((a, b) => a - b).map((i) => list[i]);
}
