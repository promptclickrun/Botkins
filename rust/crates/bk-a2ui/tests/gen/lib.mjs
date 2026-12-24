// Shared machinery for the golden-vector generator: a fixed clock, the corpus of shared inputs, and
// the recorder that runs the real JavaScript and writes down what it answered.
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as host from "../../../../../mobile/link-host/a2ui.mjs";

export const here = join(dirname(fileURLToPath(import.meta.url)), "..");
export const repo = join(here, "../../../..");
export const FIXED_NOW = Date.UTC(2026, 0, 15, 12, 30, 45, 123);

const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(FIXED_NOW);
    else super(...args);
  }
  static now() {
    return FIXED_NOW;
  }
};

console.warn = () => {};
export { host };
export const corpus = {};
export const groups = {};
export const refOf = (name) => ({ $ref: `corpus:${name}` });
export function share(name, value) {
  corpus[name] = value;
  return refOf(name);
}

function deref(value) {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 && value.$undef === 1) return undefined;
  return derefDeep(value);
}

/** A shared input with one place changed (or dropped when `value` is undefined); `path` is a key or a list of them. */
export const M = (name, path, value) => ({ $mut: [`corpus:${name}`, Array.isArray(path) ? path : [path], value === undefined ? { $drop: 1 } : value] });

/** A long string, written as its parts so the golden file stays small. */
export const R = (prefix, unit, count) => ({ $rep: [prefix, unit, count] });
/** A JSON file of the repository (or a part of it, by key), read where it is used. */
export const F = (path, ...get) => ({ $file: path, ...(get.length ? { $get: get } : {}) });

function derefDeep(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$mut") {
      const [name, path, to] = value.$mut;
      const base = structuredClone(corpus[name.slice(7)]);
      let at = base;
      for (const key of path.slice(0, -1)) at = at[key];
      const last = path[path.length - 1];
      if (to && typeof to === "object" && Object.keys(to).length === 1 && to.$drop === 1) {
        if (Array.isArray(at)) at.splice(last, 1);
        else delete at[last];
      } else at[last] = derefDeep(to);
      return base;
    }
    if (keys.length === 1 && keys[0] === "$rep") return value.$rep[0] + value.$rep[1].repeat(value.$rep[2]);
    if (keys[0] === "$file" && keys.every((k) => k === "$file" || k === "$get")) {
      let v = JSON.parse(readFileSync(join(repo, value.$file), "utf8"));
      for (const key of value.$get ?? []) v = v[key];
      return structuredClone(v);
    }
  }
  if (Array.isArray(value)) return value.map(derefDeep);
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$ref" && typeof value.$ref === "string" && value.$ref.startsWith("corpus:")) {
      return structuredClone(corpus[value.$ref.slice(7)]);
    }
    return Object.fromEntries(keys.map((k) => [k, derefDeep(value[k])]));
  }
  return value;
}

// 64-bit FNV-1a over the UTF-8 bytes; the Rust test computes the same.
export function fnv(text) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(text, "utf8")) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

const INLINE_LIMIT = 160;
function pack(value) {
  const text = JSON.stringify(value);
  if (text === undefined) return null;
  return text.length > INLINE_LIMIT ? { $h: fnv(text), $n: text.length } : value;
}

function failure(error) {
  if (error instanceof host.A2uiValidationError) return { err: pack(error.message), problems: pack(error.problems) };
  // A TypeError the host raises on purpose is a refusal; one the engine raises is a bug the Rust host need not copy.
  if ((error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError) && !/^Invalid A2UI URL allowlist/.test(error.message)) return { throws: error.name };
  return { err: pack(error?.message ?? String(error)) };
}

/** Runs `call(...args)` on the real JavaScript and records the answer under `group`. */
export async function rec(group, f, args, call, note) {
  const list = (groups[group] ??= []);
  const stored = args.map((a) => (a === undefined ? { $undef: 1 } : JSON.parse(JSON.stringify(a))));
  let out;
  let full;
  try {
    const result = await call(...stored.map(deref));
    full = JSON.stringify(result);
    out = result === undefined ? { undef: 1 } : { ok: pack(result) };
  } catch (error) {
    out = failure(error);
  }
  const entry = { f, a: stored, o: out };
  // What the JavaScript said in full, for a person comparing a case that differs (DUMP=folder).
  Object.defineProperty(entry, "full", { value: full ?? JSON.stringify(out), enumerable: false });
  if (note) entry.n = note;
  list.push(entry);
  return out;
}

// Strings and values that repeat are written once, in dict.json, and named by position.
function squeezer(files) {
  const counts = new Map();
  const walk = (v) => {
    if (v && typeof v === "object") {
      const key = JSON.stringify(v);
      if (key.length >= 40) counts.set(key, (counts.get(key) ?? 0) + 1);
      (Array.isArray(v) ? v : Object.values(v)).forEach(walk);
    } else if (typeof v === "string" && v.length >= 20) {
      const key = JSON.stringify(v);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  };
  files.forEach(walk);
  const dict = [...counts].filter(([, n]) => n >= 3).sort((a, b) => b[1] * b[0].length - a[1] * a[0].length).map(([text]) => text);
  const index = new Map(dict.map((text, i) => [text, i]));
  const squeeze = (v) => {
    if (v && typeof v === "object") {
      const at = index.get(JSON.stringify(v));
      if (at !== undefined) return { $s: at };
      return Array.isArray(v) ? v.map(squeeze) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, squeeze(x)]));
    }
    if (typeof v === "string") {
      const at = index.get(JSON.stringify(v));
      return at !== undefined ? { $s: at } : v;
    }
    return v;
  };
  return { dict: dict.map((text) => JSON.parse(text)), squeeze };
}

// Most inputs of a group end the same way (a boolean, "no match"): past a few of each answer, more of the
// same teach nothing, so only the first few are kept. Groups whose answers differ every time keep all.
const SAME_ANSWER = { avatar: 3, url: 4, data: 6, dynamic: 3, labels: 3, misc: 6, catalog: 3 };

function thin() {
  for (const [group, cap] of Object.entries(SAME_ANSWER)) {
    const seen = new Map();
    groups[group] = (groups[group] ?? []).filter((entry) => {
      const key = `${entry.f}|${JSON.stringify(entry.o)}`;
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      return n < cap;
    });
  }
}

// A function with very many inputs keeps an even spread of them: every case is a check, but past this the
// fixtures grow faster than what they prove.
const PER_FUNCTION = 150;
const MORE = { dyn: 450, call: 330, validateComponent: 400, validateMessages: 220, apply: 220, normalizeA2uiTable: 200, bundle: 150 };

function spread() {
  for (const [group, list] of Object.entries(groups)) {
    const by = new Map();
    for (const entry of list) by.set(entry.f, [...(by.get(entry.f) ?? []), entry]);
    const keep = new Set();
    for (const entries of by.values()) {
      const cap = MORE[entries[0].f] ?? PER_FUNCTION;
      const step = entries.length / cap;
      const rest = entries.length <= cap ? entries : entries.filter((_, i) => Math.floor(i / step) !== Math.floor((i - 1) / step) || i === 0);
      // Answers that are a refusal or a short sentence are the ones that teach most: all stay.
      for (const entry of entries) if (rest.includes(entry) || (entry.o.err !== undefined && JSON.stringify(entry.o).length < 200)) keep.add(entry);
    }
    groups[group] = list.filter((entry) => keep.has(entry));
  }
}

export function write() {
  thin();
  spread();
  mkdirSync(join(here, "golden"), { recursive: true });
  let total = 0;
  const { dict, squeeze } = squeezer([corpus, ...Object.values(groups)]);
  const put = (name, data) => {
    const text = `${JSON.stringify(name === "dict" ? data : squeeze(data))}\n`;
    writeFileSync(join(here, "golden", `${name}.json`), text);
    total += text.length;
    console.log(`${name}.json ${text.length}`);
  };
  if (process.env.DUMP) {
    mkdirSync(process.env.DUMP, { recursive: true });
    for (const [group, list] of Object.entries(groups)) list.forEach((entry, i) => writeFileSync(join(process.env.DUMP, `${group}-${i}.js.json`), `${entry.full}\n`));
  }
  put("dict", dict);
  put("corpus", corpus);
  for (const [name, list] of Object.entries(groups)) put(name, list);
  console.log(`total ${total} bytes, ${Object.values(groups).reduce((n, list) => n + list.length, 0)} cases`);
}

/** String literals of the given shapes found in a test source, as extra inputs. */
export function literals(source, pattern) {
  const found = new Set();
  for (const match of source.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
    if (pattern.test(match[2])) {
      try {
        found.add(match[1] === "`" && match[2].includes("${") ? null : JSON.parse(`"${match[2].replace(/\\'/g, "'").replace(/"/g, '\\"').replace(/\\`/g, "`")}"`));
      } catch {
        /* a literal that is not plain text is not an input */
      }
    }
  }
  found.delete(null);
  return [...found];
}

const JUNK = [null, 5, -1, 1e9, "", " ", "x", R("", "x", 5000), [], {}, true, false, "__proto__", "/a/b", "a b", { a: 1 }, ["x"], 1.5, "https://example.com/"];

/**
 * Breaks a valid input one place at a time: every key and element (to depth 4) is dropped or replaced by
 * each of a few wrong things. Only the first few distinct answers to each field are kept, so every
 * wording the host can say is written down once without writing the same case a hundred times.
 */
export async function fuzz(group, f, name, base, call, { perField = 2, perShape = 6, skip = () => false, depth = 4, junk = JUNK } = {}) {
  const ref = share(name, base);
  const paths = [];
  const walk = (value, path) => {
    if (path.length >= depth || !value || typeof value !== "object") return;
    const keys = Array.isArray(value) ? value.slice(0, 2).map((_, i) => i) : Object.keys(value);
    for (const key of keys) {
      paths.push([...path, key]);
      walk(value[key], [...path, key]);
    }
  };
  walk(base, []);
  const shapes = new Map();
  const fields = new Map();
  let kept = 0;
  for (const path of paths) {
    if (skip(path)) continue;
    const field = path.filter((k) => typeof k === "string").slice(-1)[0] ?? "";
    for (const value of [undefined, ...junk]) {
      const mutated = structuredClone(base);
      let at = mutated;
      for (const key of path.slice(0, -1)) at = at[key];
      const last = path[path.length - 1];
      if (value === undefined) {
        if (Array.isArray(at)) at.splice(last, 1);
        else delete at[last];
      } else at[last] = value?.$rep ? value.$rep[0] + value.$rep[1].repeat(value.$rep[2]) : structuredClone(value);
      let answer;
      try {
        const result = await call(structuredClone(mutated));
        answer = `ok:${typeof result === "object" ? "" : String(result).slice(0, 20)}`;
      } catch (error) {
        answer = error.message ?? String(error);
      }
      const shape = answer.replace(/\d+/g, "#").replace(/"[^"]{1,30}"/g, '"_"').slice(0, 160);
      const here = fields.get(field) ?? new Set();
      const everywhere = shapes.get(shape) ?? 0;
      if (here.has(shape) || here.size >= perField || everywhere >= perShape) continue;
      here.add(shape);
      fields.set(field, here);
      shapes.set(shape, everywhere + 1);
      kept += 1;
      await rec(group, f, [M(name, path, value)], call);
    }
  }
  void ref;
  return kept;
}
