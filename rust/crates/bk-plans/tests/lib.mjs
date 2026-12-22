// Helpers for the golden-vector generator (see generate.mjs).
// It runs the real JavaScript modules on many
// inputs and writes what they answer, refusals with their exact words, to tests/golden/*.json.
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-gateway/tests/generate.mjs
//
// Nothing here reads a credential or the network.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
const harness = join(here, "../../../../desktop/desktop");
const load = (path) => import(join(harness, path));
const outDir = join(here, "golden");
mkdirSync(outDir, { recursive: true });

/** What a call answers: its value, or the words of its refusal. */
export function run(fn) {
  try {
    const value = fn();
    return value === undefined ? {} : { ok: value };
  } catch (error) {
    return { error: String(error?.message ?? error), ...(error?.status && { status: error.status, type: error.type }), ...(error?.code && { code: error.code }), ...(error?.reason && { reason: error.reason }) };
  }
}
export async function runAsync(fn) {
  try {
    const value = await fn();
    return value === undefined ? {} : { ok: value };
  } catch (error) {
    return { error: String(error?.message ?? error), ...(error?.status && { status: error.status, type: error.type }), ...(error?.code && { code: error.code }), ...(error?.reason && { reason: error.reason }) };
  }
}
export const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const files = {};
export const write = (name, data) => {
  files[name] = data;
};
export const flush = () => {
  let total = 0;
  for (const [name, data] of Object.entries(files)) {
    const text = JSON.stringify(data);
    total += text.length;
    writeFileSync(join(outDir, name + ".json"), text + "\n");
  }
  console.log(`wrote ${Object.keys(files).length} files, ${total} bytes`);
};
export { load };


/** Turns every `{"$rep": [text, count]}` in a recorded input into the long text it stands for. */
export function expand(value) {
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") {
    if (Array.isArray(value.$rep) && Object.keys(value).length === 1) return String(value.$rep[0]).repeat(value.$rep[1]);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
  }
  return value;
}
export const rep = (text, count) => ({ $rep: [text, count] });

/** Long texts in an answer, as `~<length>~<sha256 of the first 12 hex>`, so a golden stays small. */
export function digest(value) {
  if (typeof value === "string") return value.length > 100 ? "~" + value.length + "~" + createHash("sha256").update(value).digest("hex").slice(0, 12) : value;
  if (Array.isArray(value)) return value.map(digest);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, digest(item)]));
  return value;
}

/**
 * A module's private functions: its source with imports made absolute and `names` exported. For a
 * function the module keeps to itself but whose answers must match.
 */
export async function privates(path, names) {
  const { readFileSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const file = join(harness, path);
  const { createRequire } = await import("node:module");
  const needs = createRequire(file);
  // Relative imports and packages (found from the module's own place) become absolute, since a data: module has no place.
  const source = readFileSync(file, "utf8").replace(/(from\s+|import\s*\()\s*(["'])([^"']+)\2/g, (all, lead, quote, spec) => {
    if (/^\.{1,2}\//.test(spec)) return lead + quote + pathToFileURL(join(dirname(file), spec)).href + quote;
    if (spec.startsWith("node:")) return all;
    try {
      return lead + quote + pathToFileURL(needs.resolve(spec)).href + quote;
    } catch {
      return all;
    }
  });
  const text = source + "\nexport { " + names.join(", ") + " };\n";
  return import("data:text/javascript;base64," + Buffer.from(text).toString("base64"));
}
