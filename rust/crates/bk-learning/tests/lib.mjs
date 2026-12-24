// Helpers of the golden generators.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const host = join(here, "../../../../desktop/desktop");
export const mod = (name) => import(join(host, name));

/** What a call answered: its value, or the sentence of the error it threw. */
export function record(list, f, args, call) {
  let out;
  try {
    out = { r: JSON.parse(JSON.stringify(call() ?? null, (_k, v) => (v instanceof Set ? [...v] : v instanceof Map ? [...v] : v))) };
  } catch (error) {
    out = { err: String(error?.message ?? error) };
  }
  list.push({ f, a: args, ...out });
}

// Many cases of one function say little more than a few well spread ones, so each function keeps an even sample.
const PER_FUNCTION = 36;
function thin(list, caps) {
  const by = new Map();
  for (const item of list) by.set(item.f, [...(by.get(item.f) ?? []), item]);
  return [...by.values()].flatMap((cases) => {
    const keep = caps[cases[0].f] ?? PER_FUNCTION;
    return cases.length <= keep ? cases : Array.from({ length: keep }, (_, at) => cases[Math.floor((at * cases.length) / keep)]);
  });
}

/** Saves the cases, an even sample of each function: at most 36, or what `caps` says for it. */
export function save(name, cases, caps = {}) {
  const list = cases.every((item) => typeof item.f === "string") ? thin(cases, caps) : cases;
  mkdirSync(join(here, "golden"), { recursive: true });
  const text = JSON.stringify(list);
  writeFileSync(join(here, "golden", `${name}.json`), text);
  console.log(name, list.length, "cases", text.length, "bytes");
}

/**
 * A module of the host with some of its private names exported too: a copy whose relative imports point at the
 * host's files. The host's own files are never changed. The copy is removed when the generator ends.
 */
export async function internal(name, names) {
  const { readFileSync, rmSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const source = readFileSync(join(host, name), "utf8").replace(/(from\s+|import\s*\()\s*(["'])(\.{1,2}\/[^"']+)\2/g, (_all, head, quote, path) => `${head}${quote}${pathToFileURL(join(host, dirname(name), path)).href}${quote}`);
  const copy = join(here, `.copy-${name.replace(/\W/g, "_")}.mjs`);
  writeFileSync(copy, `${source}\nexport { ${names.join(", ")} };\n`);
  try {
    return await import(pathToFileURL(copy).href);
  } finally {
    rmSync(copy, { force: true });
  }
}

/** A workspace made of JSON, as the guard reads it. */
export function world({ chats = [], runs = [], bots = [], settings = {}, invited = {} } = {}) {
  const state = { chats: structuredClone(chats), runs: structuredClone(runs), bots: structuredClone(bots), settings: structuredClone(settings) };
  return {
    dir: "/nowhere",
    state,
    bot: (id) => state.bots.find((bot) => bot.id === id) ?? null,
    chatPeople(id) {
      const chat = state.chats.find((item) => item.id === id);
      return { createdBy: chat?.createdBy ?? "owner", invited: invited[id] ?? [] };
    },
    active: new Map(),
  };
}

// ── Scenes: a script of calls run on a real workspace, with what each call answered and the files it wrote ──
import { mkdirSync as mkdir, mkdtempSync, readdirSync, readFileSync, rmSync as rm, statSync, writeFileSync as write } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

export const T0 = 1_700_000_000_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** Every file under a folder as text by its path relative to it, for the given first folders. */
export function tree(dir, only) {
  const out = {};
  const walk = (folder) => {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else {
        const rel = path.slice(dir.length + 1);
        if (only.some((prefix) => rel.startsWith(prefix))) out[rel] = readFileSync(path, "utf8");
      }
    }
  };
  walk(dir);
  return out;
}

/** The ids that differ from run to run are numbered by where they first appear, so two runs compare equal. */
export function numbered(steps) {
  const seen = new Map();
  const text = JSON.stringify(steps).replace(/\bc[0-9a-z]{8}[0-9a-f]{4}\b|rep_[0-9A-Z]{26}|lrc_[0-9a-z]+_[0-9a-z]{2}[0-9a-f]{6}|\bp[0-9a-z]{8}[0-9a-z]{4}\b/g, (id) => {
    if (!seen.has(id)) seen.set(id, `id${seen.size + 1}`);
    return seen.get(id);
  });
  return JSON.parse(text);
}

/** A real workspace of the host on a new folder, seeded with `state`, and the clock the host reads held where the script puts it. */
export async function open(state, { policy = false, settings } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bk-learn-scene-"));
  mkdir(dir, { recursive: true });
  write(join(dir, "workspace.json"), JSON.stringify({ settings: { autoSummarize: 0, ...settings }, ...state }));
  const { Workspace } = await import(pathToFileURL(join(host, "../test/starter.mjs")).href);
  const { fakeClient } = await import(pathToFileURL(join(host, "../test/fake-copilot.mjs")).href);
  const ws = new Workspace(dir, fakeClient().client, () => {}, { learningPolicy: { enabled: policy }, onBattery: () => false });
  const clock = { now: T0 };
  const real = Date.now;
  Date.now = () => clock.now;
  return {
    dir,
    ws,
    clock,
    async done() {
      Date.now = real;
      await ws.close();
      rm(dir, { recursive: true, force: true });
    },
  };
}

/** Runs steps `[op, ...args]` with `ops`; a step's last answer, or its error. "tree" gives the files. */
export function play(rigged, ops, steps) {
  const out = [];
  for (const [op, ...args] of steps) {
    if (op === "tree") {
      out.push({ op, r: tree(rigged.dir, args) });
      continue;
    }
    if (op === "clock") {
      rigged.clock.now = args[0];
      out.push({ op, a: args });
      continue;
    }
    let step;
    try {
      step = { op, a: args, r: JSON.parse(JSON.stringify((ops[op](...args) ?? null))) };
    } catch (error) {
      step = { op, a: args, err: String(error?.message ?? error) };
    }
    out.push(step);
  }
  return out;
}
