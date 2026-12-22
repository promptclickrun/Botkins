// The runner every group of tests/generate.mjs uses: it plays a list of steps against a table of functions.
import { isDeepStrictEqual } from "node:util";
import { LEVELS } from "../../../../../desktop/desktop/router.mjs";

/** What a function gave, as JSON: undefined is left out, Map and Set become lists. */
export function plain(value) {
  if (value === undefined) return undefined;
  if (value instanceof Map) return [...value].map(([k, v]) => [k, plain(v)]);
  if (value instanceof Set) return [...value].map(plain);
  return JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === "number" && !Number.isFinite(v) ? null : v)));
}

/**
 * Plays `steps` (`{ call, args, id?, on? }`) and fills in `out` or `throws`.
 * `table` maps a name to a function of the arguments; a name `a.b` is called as `table["a"]`'s method `b` of the object `on`.
 */
function based({ $base, set = {}, del = [] }) {
  const table = structuredClone(LEVELS[$base]);
  const walk = (path, last) => path.split(".").slice(0, -1).reduce((node, key) => node[key], table);
  for (const [path, value] of Object.entries(set)) walk(path)[path.split(".").at(-1)] = value;
  for (const path of del) delete walk(path)[path.split(".").at(-1)];
  return table;
}

export async function play(steps, table) {
  const objects = new Map();
  const make = (value) => {
    if (Array.isArray(value)) return value.map(make);
    if (value && typeof value === "object") {
      if ("$undefined" in value) return undefined;
      if ("$obj" in value) return objects.get(value.$obj);
      // { "$base": level, set: { "a.b": v }, del: ["a.b"] } is a shipped policy table, changed.
      if ("$base" in value) return based(value);
      // { "$world": { ... } } is the world a step with the id "world" kept, with these fields on top.
      if ("$world" in value) return { ...objects.get("world"), ...make(value.$world) };
      // { "$repeat": [text, times] } is `text.repeat(times)`: a long text is written short.
      if ("$repeat" in value) return value.$repeat[0].repeat(value.$repeat[1]);
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, make(v)]));
    }
    return value;
  };
  // An argument that is undefined is written as { "$undefined": 1 }, not as null.
  const enc = (value) => (value === undefined ? { $undefined: 1 } : Array.isArray(value) ? value.map(enc) : value);
  const done = [];
  for (const step of steps) {
    const entry = { call: step.call, ...(step.id !== undefined && { id: step.id }), args: (step.args ?? []).map(enc) };
    for (const key of Object.keys(step)) if (!(key in entry) && key !== "out" && key !== "throws") entry[key] = step[key];
    try {
      const fn = table[step.call];
      if (!fn) throw new Error("no function " + step.call);
      const result = await fn.call({ objects, make }, ...(step.args ?? []).map(make));
      if (step.id !== undefined) objects.set(step.id, result);
      const out = plain(step.id !== undefined && table[step.call].show ? table[step.call].show(result) : step.id !== undefined ? undefined : result);
      if (out !== undefined) entry.out = out;
    } catch (error) {
      // A TypeError is the JavaScript's own accident, not a sentence the app says: such an input is not one to replay.
      if (error instanceof TypeError || error instanceof RangeError) throw new Error("step " + JSON.stringify(step) + " threw " + error.message);
      entry.throws = String(error?.message ?? error);
    }
    done.push(entry);
  }
  return done;
}
export { isDeepStrictEqual };

/** A text longer than 80 UTF-16 units, as `len|first 30|last 30`: a long text is checked by its size and its two ends. */
export function brief(value) {
  if (typeof value === "string") return value.length > 80 ? `${value.length}|${value.slice(0, 30)}|${value.slice(-30)}` : value;
  if (Array.isArray(value)) return value.map(brief);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, brief(field)]));
  return value;
}
