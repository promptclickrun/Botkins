// Helpers of the golden generators.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const host = join(here, "../../../../desktop/desktop");
export const mod = (name) => import(pathToFileURL(join(host, name)).href);
export const fixtures = () => import(pathToFileURL(join(host, "../test/fixtures/improvement-v1.mjs")).href);

/** What a call answered: its value, or the message of the error it threw. */
export function record(list, f, args, call) {
  let out;
  try {
    out = { r: JSON.parse(JSON.stringify(call() ?? null, (_k, v) => (v instanceof Set ? [...v] : v instanceof Map ? [...v] : v))) };
  } catch (error) {
    out = { err: String(error?.message ?? error) };
  }
  list.push({ f, a: args, ...out });
}

const PER_FUNCTION = 25;
const PER_OUTCOME = 1;
/** Keeps the first few cases of each kind of answer (the same refusal, the same status), then an even sample of what is left. */
function thin(list, caps) {
  const by = new Map();
  for (const item of list) by.set(item.f, [...(by.get(item.f) ?? []), item]);
  return [...by.values()].flatMap((cases) => {
    const keep = caps[cases[0].f] ?? PER_FUNCTION;
    const seen = new Map();
    const firsts = [];
    const rest = [];
    for (const item of cases) {
      const kind = item.err !== undefined ? "E" + item.err.slice(0, 160) : "R" + JSON.stringify(item.r).slice(0, 48);
      const n = seen.get(kind) ?? 0;
      seen.set(kind, n + 1);
      (n < PER_OUTCOME ? firsts : rest).push(item);
    }
    const sample = (items, n) => (items.length <= n ? items : Array.from({ length: n }, (_, at) => items[Math.floor((at * items.length) / n)]));
    const room = Math.max(0, keep - firsts.length);
    if (firsts.length > keep) return cases.filter((item) => sample(firsts, keep).includes(item));
    const more = sample(rest, room);
    const chosen = new Set([...firsts, ...more]);
    return cases.filter((item) => chosen.has(item));
  });
}

/** Saves the cases: the first of each kind of answer, and an even sample of the rest, up to `caps[f]` or 60 a function. */
export function save(name, cases, caps = {}) {
  // Function cases repeat most of their inputs, so those are folded like a scene's answers.
  const functions = cases.every((item) => typeof item.f === "string");
  const list = functions ? thin(cases, caps) : cases;
  mkdirSync(join(here, "golden"), { recursive: true });
  let written = list;
  if (functions) {
    const { fold, shared } = folding(list.flatMap((item) => [...item.a, item.r ?? null]));
    written = { cases: list.map((item) => ({ ...item, a: item.a.map(fold), ...(item.r === undefined ? {} : { r: fold(item.r) }) })), shared };
  }
  const text = JSON.stringify(written);
  writeFileSync(join(here, "golden", `${name}.json`), text);
  console.log(name, list.length, "cases", text.length, "bytes");
}

/** Variants of a value: each field left out, set to a wrong value of each kind, and one that is not known. */
export function variants(value, bad = [null, "", " ", "x".repeat(321), -1, 0, 1.5, true, [], {}, "a b", "a\nb", 2 ** 53]) {
  const out = [value];
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const key of Object.keys(value)) {
    const { [key]: _gone, ...rest } = value;
    out.push(rest);
    for (const wrong of bad) out.push({ ...value, [key]: wrong });
  }
  out.push({ ...value, extra: 1 });
  return out;
}

// ── Scenes: a script of calls run on a real workspace of the host, with what each call answered ──
import { mkdirSync as mkdir, mkdtempSync, rmSync as rm, writeFileSync as write } from "node:fs";
import { tmpdir } from "node:os";

export const T0 = 1_797_000_000_000;
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** The ids that differ from run to run are numbered by where they first appear, so two runs compare equal. */
export function numbered(steps) {
  const seen = new Map();
  const text = JSON.stringify(steps).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
    if (!seen.has(id)) seen.set(id, `uuid${seen.size + 1}`);
    return seen.get(id);
  });
  return JSON.parse(text);
}

/** A real workspace of the host on a new folder, seeded with `state`, the clock the host reads held where the script puts it. */
export async function open(state, { following = true, keep } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bk-following-scene-"));
  mkdir(dir, { recursive: true });
  write(join(dir, "workspace.json"), JSON.stringify({ settings: { autoSummarize: 0, proactive: { enabled: false } }, ...state }));
  const { Workspace } = await import(pathToFileURL(join(host, "../test/starter.mjs")).href);
  const { fakeClient } = await import(pathToFileURL(join(host, "../test/fake-copilot.mjs")).href);
  const clock = { now: T0 };
  const real = Date.now;
  Date.now = () => clock.now;
  const rig = { dir, clock, ws: null };
  rig.boot = () => {
    rig.ws = new Workspace(dir, fakeClient().client, () => {}, { following: { enabled: following }, onBattery: () => false });
    if (keep) Object.assign(rig.ws.matters.keep, keep);
    return rig.ws;
  };
  rig.stop = async () => {
    const ws = rig.ws;
    ws.feedUpkeep?.stop();
    ws.nodeHost?.close();
    ws.hostDispatch?.close();
    await ws.close();
  };
  rig.boot();
  rig.done = async () => {
    Date.now = real;
    await rig.stop();
    rm(dir, { recursive: true, force: true });
  };
  return rig;
}

/** Runs steps `[op, ...args]` with `ops`, one at a time; a step's answer, or its error. */
export async function play(rig, ops, steps) {
  const out = [];
  for (const [op, ...args] of steps) {
    if (op === "clock") {
      rig.clock.now = args[0];
      out.push({ op, a: args });
      continue;
    }
    let step;
    try {
      step = { op, a: args, r: JSON.parse(JSON.stringify((await ops[op](...args)) ?? null)) };
    } catch (error) {
      step = { op, a: args, err: String(error?.message ?? error) };
    }
    out.push(step);
  }
  return out;
}

/**
 * The same answers come back step after step (the whole store, a chat, the model's instructions): each is written once, in `shared`, and
 * named by `{"$ref": n}` wherever it stood. The replay puts them back before it compares.
 */
export function folded(steps) {
  const { fold, shared } = folding(steps.map((step) => step.r ?? null));
  return { steps: steps.map((step) => (step.r === undefined ? step : { ...step, r: fold(step.r) })), shared };
}

/** A `fold` that writes each value found twice or more among `values` once, into `shared`. */
function folding(values) {
  const seen = new Map();
  const count = (value) => {
    const text = JSON.stringify(value);
    if (text === undefined || text.length < 48) return;
    seen.set(text, (seen.get(text) ?? 0) + 1);
    if (seen.get(text) === 1 && typeof value === "object" && value) Object.values(value).forEach(count);
  };
  values.forEach(count);
  const shared = [];
  const at = new Map();
  const fold = (value) => {
    const text = JSON.stringify(value);
    if (text === undefined || text.length < 48) return value;
    if (at.has(text)) return { $ref: at.get(text) };
    const inner = typeof value !== "object" || !value ? value
      : Array.isArray(value) ? value.map(fold)
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fold(item)]));
    if (seen.get(text) < 2) return inner;
    at.set(text, shared.length);
    shared.push(inner);
    return { $ref: at.get(text) };
  };
  return { fold, shared };
}
