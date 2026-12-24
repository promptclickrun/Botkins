// Shared machinery of the golden generator: a fixed clock and the recorder that runs the real
// JavaScript and writes down what it answered (value, or the refusal's message).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = join(dirname(fileURLToPath(import.meta.url)), "..");
export const repo = join(here, "../../../..");
export const desktop = join(repo, "desktop/desktop");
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

/** A long string, written as its parts so the golden file stays small: prefix + unit repeated count times + suffix. */
export const R = (prefix, unit, count, suffix = "") => ({ $rep: [prefix, unit, count, suffix] });

/** Puts every `R(...)` of an input back into its long string. */
export function expand(value) {
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") {
    if (Object.keys(value).length === 1 && value.$rep) return value.$rep[0] + value.$rep[1].repeat(value.$rep[2]) + (value.$rep[3] ?? "");
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  }
  return value;
}

// 64-bit FNV-1a over the UTF-8 bytes; the Rust test computes the same.
export function fnv(text) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(text, "utf8")) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return hash.toString(16).padStart(16, "0");
}

/** A long string in an answer is kept as its length and hash, so the golden files stay small. */
export function shrink(value) {
  if (typeof value === "string") return value.length > 400 ? { $h: fnv(value), n: value.length } : value;
  if (Array.isArray(value)) return value.map(shrink);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrink(v)]));
  return value;
}

const files = {};

/** Runs `fn` on every input and keeps `{i, o}` (the value) or `{i, e}` (the message of what it threw). */
export function rec(file, name, inputs, fn) {
  const rows = ((files[file] ??= {})[name] ??= []);
  for (const input of inputs) {
    try {
      const out = fn(expand(input));
      rows.push(out === undefined ? { i: input } : { i: input, o: shrink(out) });
    } catch (error) {
      rows.push({ i: input, e: String(error?.message ?? error) });
    }
  }
}

/** The async twin of `rec`. */
export async function recAsync(file, name, inputs, fn) {
  const rows = ((files[file] ??= {})[name] ??= []);
  for (const input of inputs) {
    try {
      const out = await fn(expand(input));
      rows.push(out === undefined ? { i: input } : { i: input, o: shrink(out) });
    } catch (error) {
      rows.push({ i: input, e: String(error?.message ?? error) });
    }
  }
}

export function write() {
  mkdirSync(join(here, "golden"), { recursive: true });
  for (const [file, body] of Object.entries(files)) writeFileSync(join(here, "golden", `${file}.json`), JSON.stringify(body));
}
