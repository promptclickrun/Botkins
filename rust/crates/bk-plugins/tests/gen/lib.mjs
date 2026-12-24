// What every part of the generator uses.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = join(dirname(fileURLToPath(import.meta.url)), "..");
export const desk = join(here, "../../../../desktop/desktop");
const out = join(here, "golden");
mkdirSync(out, { recursive: true });
export const only = process.argv[2];
export const mod = (path) => import(join(desk, path));
export const write = (name, value, part = name) => {
  if (only && only !== part) return;
  // (Kept compressed: the answers are long and repeat themselves, and the files are read only by the tests.)
  writeFileSync(join(out, name + ".json.gz"), gzipSync(JSON.stringify(value) + "\n", { level: 9 }));
};
/** What a function answers, or its refusal in its own words. */
export const run = (fn) => {
  try {
    return { ok: fn() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
export const runAsync = async (fn) => {
  try {
    return { ok: await fn() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const file = (value) => (typeof value === "string" ? value : value?.list ? value.list[0] + Array.from({ length: value.list[2] }, (_, i) => value.list[1].replaceAll("{i}", i)).join(",") + value.list[3] : value?.pad ? value.pad[0] + value.pad[1].repeat(value.pad[2]) + value.pad[3] : JSON.stringify(value));
/** A plugin's files as text, name → text, so that a case is written the same way in both languages. */
export const asFiles = (files) => Object.fromEntries(Object.entries(files).map(([name, value]) => [name, file(value)]));
/** The same files as the golden keeps them: a long text is kept as { pad: [before, character, times, after] } or { list: [before, unit with {i}, times, after] }. */
export const keptFiles = (files) => Object.fromEntries(Object.entries(files).map(([name, value]) => [name, value?.pad || value?.list ? value : file(value)]));
/** A text kept short in a golden: "@@repeat:<unit>:<times>" (then "|<text>" if more follows) stands for the unit written that many times; { "@@each": { item, count } } is a list of that many items, "{i}" in them being the number. */
const numbered = (value, i) =>
  typeof value === "string" ? value.replaceAll("{i}", i) : Array.isArray(value) ? value.map((item) => numbered(item, i)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, numbered(item, i)])) : value;
export const expandDeep = (value) =>
  typeof value === "string"
    ? value.startsWith("@@repeat:")
      ? (([, unit, times, rest]) => unit.repeat(Number(times)) + (rest ?? ""))(/^@@repeat:([^|]*):(\d+)(?:\|(.*))?$/s.exec(value))
      : value
    : Array.isArray(value)
      ? value.map(expandDeep)
      : value && typeof value === "object" && !Buffer.isBuffer(value) && !(value instanceof Date)
        ? value["@@each"]
          ? Array.from({ length: value["@@each"].count }, (_, i) => expandDeep(numbered(value["@@each"].item, i)))
          : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandDeep(item)]))
        : value;
/** A small deterministic random source, so that a case can be made again. */
export const random = (seed) => {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4294967296;
  };
};
/** An answer too long to keep in a golden is kept as its length and the SHA-256 of its JSON. */
export const shrink = (value) => {
  const text = JSON.stringify(value);
  return text && text.length > 4000 ? { len: text.length, sha: createHash("sha256").update(text).digest("hex") } : value;
};
/** A long line is kept as its length and the SHA-256 of its text. */
export const lineKept = (line) => (typeof line === "string" && line.length > 300 ? `@@${line.length}:${createHash("sha256").update(line).digest("hex")}` : line);

/** Ids, times and temp names are not the same twice: each id becomes a number in the order it comes. */
export const flat = (text, tokens) => text
  .replace(/hook_[0-9a-f]{16}/g, (id) => tokens.hook.get(id) ?? (tokens.hook.set(id, "#hook" + (tokens.hook.size + 1)), tokens.hook.get(id)))
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => tokens.uuid.get(id) ?? (tokens.uuid.set(id, "#id" + (tokens.uuid.size + 1)), tokens.uuid.get(id)))
  .replace(/(\\?)"(created|updated|started|timestamp)\\?":\s*(?:\\?"[^"\\]*\\?"|\d+)/g, (_all, slash, key) => (slash ? `\\"${key}\\":\\"<t>\\"` : `"${key}":"<t>"`))
  .replace(/\.tmp-\d+-[0-9a-f]{8}/g, ".tmp-<pid>-<id>");

