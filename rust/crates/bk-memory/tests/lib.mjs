// Helpers of the golden generators.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const host = join(here, "../../../../desktop/desktop");
export const mod = (name) => import(pathToFileURL(join(host, name)).href);

/** What a call answered: its value, or the sentence of the error it threw. */
export function record(list, f, args, call) {
  let out;
  try {
    out = { r: call() };
  } catch (error) {
    out = { err: String(error?.message ?? error) };
  }
  list.push({ f, a: args, ...out });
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

// Many cases of one function say little more than a few well spread ones, so each function keeps an even sample.
const PER_FUNCTION = 36;
function thin(list) {
  const by = new Map();
  for (const item of list) by.set(item.f, [...(by.get(item.f) ?? []), item]);
  return [...by.values()].flatMap((cases) => (cases.length <= PER_FUNCTION ? cases : Array.from({ length: PER_FUNCTION }, (_, at) => cases[Math.floor((at * cases.length) / PER_FUNCTION)])));
}

export function save(name, cases) {
  const list = cases.every((item) => typeof item.f === "string") ? thin(cases) : cases;
  mkdirSync(join(here, "golden"), { recursive: true });
  const text = JSON.stringify(list);
  writeFileSync(join(here, "golden", `${name}.json`), text);
  console.log(name, list.length, "cases", text.length, "bytes");
}


// ── Scenes: a script of calls run on a real folder, with what each call answered and asked of its neighbours ──
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";

export const T0 = 1_700_000_000_000;
export const ERASE_KEY = "ab".repeat(32);

/** Every file under a folder, as text by its path relative to it. */
export function tree(dir) {
  const out = {};
  const walk = (folder) => {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[path.slice(dir.length + 1).split(sep).join("/")] = readFileSync(path, "utf8");
    }
  };
  walk(dir);
  return out;
}

/** A workspace of JSON and a folder, with what is asked of its neighbours kept in `asked`. */
export function rig({ bots = [], chats = [], runs = [], settings = {}, files = {}, invited = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bk-scene-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  mkdirSync(join(dir, "memory", "@owner"), { recursive: true });
  writeFileSync(join(dir, "memory", "@owner", ".erase-key"), ERASE_KEY + "\n");
  const asked = new Set();
  const state = { bots: structuredClone(bots), chats: structuredClone(chats), runs: structuredClone(runs), settings: structuredClone(settings) };
  const ws = {
    dir,
    state,
    active: new Map(),
    closing: false,
    bot(id) {
      const bot = state.bots.find((item) => item.id === id);
      if (!bot) throw new Error("Unknown bot");
      return bot;
    },
    chatPeople(id) {
      const chat = state.chats.find((item) => item.id === id);
      return { createdBy: chat?.createdBy ?? "owner", invited: invited[id] ?? [] };
    },
    notify: () => asked.add("changed"),
    save() {},
    sessionPrompts: { staleWhere: (fits) => state.bots.forEach((bot) => fits({ botId: bot.id }) && asked.add("stale:" + bot.id)) },
    voiceContext: { schedule: (id) => asked.add("voice:" + id), removeBot: (id) => asked.add("voiceRemove:" + id) },
    releaseBotSessions: (id) => asked.add("release:" + id),
    rebuildPeopleDerived: () => asked.add("rebuild"),
  };
  return { dir, ws, asked, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Whether what a step changed must not stay in a prompt: something erased, a page deleted, a child's page. The JavaScript host
 * closes sessions or makes their prompts anew after every other change too. The Rust host tells the open chats of those (#1564).
 */
const leavesPrompts = (op, args) => /\.(erase|delete)$/.test(op) || (op === "people.upsert" && args[0]?.isChild === true);

const plain = (_key, value) => (value instanceof Set ? [...value] : value);

/** Runs steps `[op, ...args]` with `ops`, and keeps what each answered, asked of the neighbours, and the folder's files at a "tree" step. */
export function play(rigged, ops, steps) {
  const out = [];
  const resolve = (value) => {
    if (typeof value === "string" && value.startsWith("$r")) {
      const [, n, path] = /^\$r(\d+)\.(.+)$/.exec(value);
      return path.split(".").reduce((found, key) => found?.[key], out[Number(n)].r);
    }
    if (Array.isArray(value)) return value.map(resolve);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item)]));
    return value;
  };
  for (const [op, ...args] of steps) {
    rigged.asked.clear();
    if (op === "tree") {
      out.push({ op, r: tree(rigged.dir) });
      continue;
    }
    let step;
    try {
      step = { op, a: args, r: JSON.parse(JSON.stringify(ops[op](...resolve(args)) ?? null, plain)) };
    } catch (error) {
      step = { op, a: args, err: String(error?.message ?? error) };
    }
    step.asked = [...rigged.asked].filter((what) => leavesPrompts(op, args) || !/^(stale|release):/.test(what)).sort();
    out.push(step);
  }
  return out;
}
