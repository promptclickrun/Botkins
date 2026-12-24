// Writes the golden cases the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript in mobile/link-host, desktop/desktop and the capability lists of runtime.mjs, run as they are.
// For each call it looks for arguments the call accepts (seeds from the JavaScript tests first), then changes one field at a time:
// removed, of a wrong type, and past each limit. Of a run of lengths or numbers only the cases at a change of answer are kept.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import * as M from "../../../../mobile/link-host/methods.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SEEDS } from "./seeds.mjs";
import * as device from "./device.mjs";
import { CONTEXTS, CONTEXT_NAMES, contextsFile, fatten, getAt, isError, run, search, setAt, sign, wire } from "./lib.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const out = here + "golden/";
mkdirSync(out, { recursive: true });
// How large the files may grow: the cases kept per call are cut back until they fit.
const BUDGET = 600_000;

// ---------- seeds: the arguments the JavaScript's own tests give remoteArgs ----------
const seeds = new Map();
function seedsFrom(dir) {
  for (const name of readdirSync(dir)) {
    if (!/\.(mjs|ts)$/.test(name)) continue;
    const text = readFileSync(dir + name, "utf8");
    for (let at = text.indexOf("remoteArgs("); at >= 0; at = text.indexOf("remoteArgs(", at + 1)) {
      if (/[\w.]/.test(text[at - 1] ?? "")) continue;
      let depth = 0, i = at + "remoteArgs".length, end = -1, quote = null;
      for (; i < text.length; i++) {
        const ch = text[i];
        if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = null; continue; }
        if (ch === '"' || ch === "'" || ch === "`") quote = ch;
        else if ("([{".includes(ch)) depth++;
        else if (")]}".includes(ch) && --depth === 0) { end = i; break; }
      }
      if (end < 0) continue;
      const parts = [];
      let level = 0, from = at + "remoteArgs(".length;
      quote = null;
      for (let j = from; j < end; j++) {
        const ch = text[j];
        if (quote) { if (ch === "\\") j++; else if (ch === quote) quote = null; continue; }
        if (ch === '"' || ch === "'" || ch === "`") quote = ch;
        else if ("([{".includes(ch)) level++;
        else if (")]}".includes(ch)) level--;
        else if (ch === "," && level === 0) { parts.push(text.slice(from, j)); from = j + 1; }
      }
      parts.push(text.slice(from, end));
      const method = /^\s*(["'])([\w.]+)\1\s*$/.exec(parts[0])?.[2];
      if (!method || !parts[1]) continue;
      try {
        const args = new Function(`"use strict"; return (${parts[1]});`)();
        if (Array.isArray(args) && JSON.stringify(args) !== undefined) {
          if (!seeds.has(method)) seeds.set(method, []);
          seeds.get(method).push(JSON.parse(JSON.stringify(args)));
        }
      } catch { /* a seed built from the test's own variables is left out */ }
    }
  }
}
seedsFrom(root + "desktop/test/");
seedsFrom(root + "mobile/tests/");
for (const [method, list] of Object.entries(SEEDS)) seeds.set(method, [...list, ...(seeds.get(method) ?? [])]);

// ---------- changes to one field ----------
const LENGTHS = [1, 2, 3, 5, 8, 10, 16, 20, 24, 32, 40, 41, 48, 50, 51, 60, 61, 64, 65, 80, 81, 100, 101, 120, 121, 128, 129, 160, 161, 200, 201, 240, 241, 256, 257, 300, 301, 400, 401, 500, 501, 512, 513, 1000, 1001, 2000, 2001, 4000, 4001, 4096, 4097, 8000, 8001, 8192, 8193, 16000, 16001, 20000, 20001, 65536, 65537];
const NUMBERS = [-1e9, -1, 0, 1, 2, 3, 5, 10, 11, 20, 50, 60, 100, 101, 200, 201, 500, 1000, 1001, 5000, 86400000, 1e6, 2 ** 31, 2 ** 32, 2 ** 53, 1e21, 0.5, 1.5, 2.5, -0.5, 1e-7];
const WRONG = [null, true, false, 0, 1, -1, 1.5, "", " ", "x", [], {}, ["x"], [{}], [null], { a: 1 }];
const STRINGS = ["\t padded \n", "../x", "a/../b", "/abs/path", "C:\\win", "a\u0000b", "Ünï\u0301code", "e\u0301", "\u{1F600}", "line\nbreak", "\u200bzero", "UPPER", "a b", "a-b_c.d", "-", ".", "..", "a".repeat(3)];

/** Of answers in order, those at a change of answer (`edge`) and the two ends. */
function transitions(items) {
  const edges = new Set();
  for (let i = 1; i < items.length; i++) {
    if (sign(items[i].out) !== sign(items[i - 1].out)) { edges.add(i - 1); edges.add(i); }
  }
  const keep = new Set([0, items.length - 1, ...edges]);
  return [...keep].filter((i) => i >= 0).sort((a, b) => a - b).map((i) => ({ ...items[i], edge: edges.has(i) }));
}

function pathsOf(value, prefix = "", depth = 0, found = []) {
  if (depth > 3 || value === null || typeof value !== "object") return found;
  // Every argument of a call is its own field; of a list inside one only the first item stands for the rest.
  const entries = Array.isArray(value) ? (depth === 0 ? value : value.slice(0, 1)).map((v, i) => [String(i), v]) : Object.entries(value);
  for (const [key, inner] of entries) {
    const path = prefix ? `${prefix}.${key}` : key;
    found.push(path);
    pathsOf(inner, path, depth + 1, found);
  }
  return found;
}

/** The call to change a field of: the plain good call with just the field's own part of the full one, so no case carries fields it is not about. */
function slim(target, plain, full, path, context) {
  const prefix = path.split(".").slice(0, 2).join(".");
  if (getAt(plain, prefix) !== undefined || getAt(full, prefix) === undefined) return full;
  const trial = setAt(plain, prefix, getAt(full, prefix));
  return isError(run(target, trial, context)) ? full : trial;
}

function mutations(target, full, paths, context, add, plain = full) {
  // The wider ladders (text of two-unit characters, padded text, special words) say the same of every field of a call, so only its first two text fields get them.
  let texts = 0;
  for (const path of paths) {
    const base = slim(target, plain, full, path, context);
    const current = getAt(base, path);
    const name = path.split(".").pop();
    const trial = (value) => { const args = setAt(base, path, value); return { args, out: run(target, args, context) }; };
    // Left out.
    const gone = trial(undefined);
    add(path + ":gone", gone.args, gone.out);
    // Of the wrong type, one case for each distinct answer.
    const wrong = new Map();
    for (const value of WRONG) {
      const t = trial(value);
      if (!wrong.has(sign(t.out))) wrong.set(sign(t.out), t);
    }
    [...wrong.values()].forEach((t) => add(path + ":wrong", t.args, t.out));
    // Past the limits.
    const ladders = [];
    const isText = typeof current === "string" || current === undefined || current === null;
    if (isText) {
      ladders.push(LENGTHS.map((n) => "a".repeat(n)));
      if (/path|dir|folder|file|url|uri|root|cwd|ref|source|name/i.test(name)) ladders.push(LENGTHS.map((n) => "/" + "a".repeat(n)));
      if (texts++ < 2) {
        ladders.push(LENGTHS.map((n) => "\u{1F600}".repeat(Math.ceil(n / 2))));
        ladders.push(LENGTHS.map((n) => "  " + "a".repeat(n) + "  "));
        ladders.push(STRINGS);
      }
    }
    if (typeof current === "number" || current === undefined || current === null) ladders.push(NUMBERS);
    if (Array.isArray(current) || current === undefined || current === null) {
      const item = Array.isArray(current) && current.length ? current[0] : "id1";
      ladders.push([0, 1, 2, 3, 4, 5, 8, 9, 10, 11, 16, 17, 20, 21, 25, 26, 32, 33, 50, 51, 64, 65, 100, 101, 200, 201, 500, 501, 1000, 1001].map((n) => Array.from({ length: n }, () => item)));
    }
    if (current !== null && typeof current === "object" && !Array.isArray(current)) {
      ladders.push([{}, { ...current, extra: 1 }, { extra: 1 }, Object.fromEntries(Object.entries(current).slice(0, 1))]);
    }
    // A ladder that changes its answer at the same size, with the same words, as one before it says nothing more of the field.
    const told = new Set();
    for (const ladder of ladders) {
      const items = ladder.map((value) => { const t = trial(value); return { value, args: t.args, out: t.out }; });
      const kept = transitions(items);
      const size = (value) => (typeof value === "string" ? value.replace(/^[\s/]+|\s+$/g, "").length : Array.isArray(value) ? value.length : value);
      const shape = JSON.stringify(kept.filter((k) => k.edge).map((k) => [sign(k.out), size(getAt(k.args, path))]));
      if (told.has(shape)) continue;
      told.add(shape);
      kept.forEach((k) => add(path + (k.edge ? ":limit" : ":end"), k.args, k.out));
    }
  }
}

// ---------- the calls ----------
// With --device-only the answers of the link are read from the last run and only the calls of a device are made again.
const deviceOnly = process.argv.includes("--device-only");
const STARTS = [["id1"], ["id1", "id1"], ["id1", "id1", "id1"], [{}], [{ id: "id1" }], ["id1", {}], ["id1", "id1", {}], [{}, {}], ["id1", "id1", "id1", "id1"], ["id1", ["id1"]], ["id1", "id1", "id1", {}]];
const methods = [...M.REMOTE_METHODS];
const cases = {}; // method -> [{ tag, ctx, args, out }]
let missed = [];
for (const method of deviceOnly ? [] : methods) {
  const target = wire(method);
  const found = [];
  const keys = new Map();
  const add = (tag, args, out, ctx = "owner") => {
    if (out.t) return;
    const key = ctx + JSON.stringify(args) + JSON.stringify(out);
    // A case found on the way that turns out to be a seed or a good one is that.
    if (keys.has(key)) {
      if (tag === "seed" || (tag === "good" && keys.get(key).tag !== "seed")) keys.get(key).tag = tag;
      return;
    }
    const entry = { tag, ctx, args, out };
    keys.set(key, entry);
    found.push(entry);
  };
  const bases = [];
  const first = search(target, [], "owner", (args, out) => add("search", args, out));
  if (!isError(first.out)) bases.push(first.base);
  // A call that wants some number of arguments says so the same way however few it gets, so a few shapes are tried whole.
  if (isError(first.out)) {
    for (const start of STARTS) {
      const result = search(target, start, "owner", (args, out) => add("search", args, out));
      if (!isError(result.out)) { bases.push(result.base); break; }
    }
  }
  for (const seed of (seeds.get(method) ?? []).slice(0, 150)) {
    const result = search(target, seed, "owner", (args, out) => add("search", args, out));
    add("seed", seed, run(target, seed, "owner"));
    if (!isError(result.out)) bases.push(result.base);
  }
  const distinct = [...new Map(bases.map((base) => [JSON.stringify(base), base])).values()].slice(0, 6);
  if (!distinct.length) missed.push(method);
  for (const base of distinct) {
    add("good", base, run(target, base, "owner"));
    // The limits of an optional field are tried on the call with every field filled in.
    const full = fatten(target, base, "owner");
    add("good", full, run(target, full, "owner"));
    mutations(target, full, pathsOf(full), "owner", (tag, args, out) => add(tag, args, out), base);
    // A call with more or fewer arguments than it takes.
    add("arity", [], run(target, [], "owner"));
    add("arity", [...base, "extra"], run(target, [...base, "extra"], "owner"));
    add("arity", base.slice(0, -1), run(target, base.slice(0, -1), "owner"));
    add("arity", [...base].reverse(), run(target, [...base].reverse(), "owner"));
    // The same call in the other contexts.
    const owned = JSON.stringify(run(target, base, "owner"));
    for (const ctx of CONTEXT_NAMES) {
      const out = run(target, base, ctx);
      if (ctx !== "owner" && JSON.stringify(out) !== owned) add("context", base, out, ctx);
    }
  }
  if (!distinct.length) {
    const none = first.base;
    for (const ctx of CONTEXT_NAMES) if (ctx !== "owner") add("context", none, run(target, none, ctx), ctx);
  }
  cases[method] = found;
}

// Calls the link does not carry.
const unknown = ["", "nosuch", "toString", "constructor", "__proto__", "hasOwnProperty", "send ", "Send", "plugins.nosuch", "spaces.", "files.nosuch", "mcpCatalog.addForMember"];
if (!deviceOnly) cases.$unknown = unknown.map((method) => ({ tag: "unknown", ctx: "owner", args: [], out: run(wire(method), [], "owner"), method }));

// ---------- fit the budget ----------
const cost = (c) => JSON.stringify(c).length + 2;
/** An answer that is the arguments as they came is written as `{ s: 1 }`. */
const squeeze = (args, out) => (out.r && JSON.stringify(out.r) === JSON.stringify(args) ? { s: 1 } : out);
const weigh = (c) => cost([c.ctx, pack(c.args), pack(squeeze(c.args, c.out))]);
const PRIORITY = ["good", "seed", "context", "limit", "gone", "wrong", "search", "arity", "end"];
function pick(budget) {
  const picked = Object.fromEntries(Object.keys(cases).map((method) => [method, []]));
  picked.$unknown = cases.$unknown;
  let spent = bytes(picked);
  const kinds = {};
  for (const [method, list] of Object.entries(cases)) {
    if (method === "$unknown") continue;
    const seenKeys = new Set();
    for (const c of list) {
      const kind = c.tag.includes(":") ? c.tag.split(":").pop() : c.tag;
      // One case of each distinct answer for each field in each context, except at the limits, where every case at a change of answer stays, and for seeds and other contexts, which are chosen by hand.
      const key = kind + "|" + c.tag.split(":")[0] + "|" + c.ctx + "|" + (["limit", "end", "seed", "context"].includes(kind) ? JSON.stringify(c.args) : sign(c.out));
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      (kinds[kind] ??= []).push([method, c]);
    }
  }
  // The classes go in by their priority.
  for (const kind of PRIORITY) {
    const list = kinds[kind] ?? [];
    const room = budget - spent;
    const size = list.reduce((sum, [, c]) => sum + weigh(c), 0);
    if (process.env.SIZES) console.log(kind, list.length, size);
    // The one that no longer fits is thinned by a fixed shuffle, so no pattern in the list decides what stays.
    let chosen = list;
    if (size > room) {
      let seed = 12345;
      const next = () => (seed = (seed * 48271) % 2147483647);
      // A limit is proved by both sides of it, so the cases of one field in one context go in or out together.
      const groupOf = ([method, c]) => (kind === "limit" || kind === "end" ? method + "|" + c.tag.split(":")[0] + "|" + c.ctx : JSON.stringify(c.args));
      const groups = new Map();
      for (const entry of list) groups.set(groupOf(entry), [...(groups.get(groupOf(entry)) ?? []), entry]);
      const shuffled = [...groups.values()].map((entries) => ({ entries, key: next() })).sort((a, b) => a.key - b.key);
      const rank = new Map(list.map((entry, at) => [entry, at]));
      let used = 0;
      chosen = shuffled
        .filter(({ entries }) => {
          const bytesOf = entries.reduce((sum, entry) => sum + weigh(entry[1]), 0);
          if (used + bytesOf > room) return false;
          used += bytesOf;
          return true;
        })
        .flatMap(({ entries }) => entries)
        .sort((a, b) => rank.get(a) - rank.get(b));
    }
    for (const [method, c] of chosen) {
      picked[method].push(c);
      spent += weigh(c);
    }
  }
  return picked;
}
const bytes = (picked) => Object.values(picked).flat().reduce((sum, c) => sum + weigh(c), 0);

// ---------- write down ----------
/** A long run of one character is written as `{ $rep: [before, unit, count, after] }`. */
function pack(value) {
  if (typeof value === "string") {
    const m = /^(.{0,24}?)(.)\2{39,}(.{0,24})$/su.exec(value);
    if (m) {
      const count = [...value].length - [...m[1]].length - [...m[3]].length;
      if (m[1] + m[2].repeat(count) + m[3] === value) return { $rep: [m[1], m[2], count, m[3]] };
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 20 && value.every((v) => JSON.stringify(v) === JSON.stringify(value[0]))) return { $list: [pack(value[0]), value.length] };
    return value.map(pack);
  }
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pack(v)]));
  return value;
}
const picked = deviceOnly ? {} : pick(BUDGET);
const table = {};
for (const [method, list] of Object.entries(picked)) {
  table[method] = list.map((c) => [CONTEXT_NAMES.indexOf(c.ctx), pack(c.args), pack(squeeze(c.args, c.out)), ...(c.method !== undefined ? [c.method] : [])]);
}
if (!deviceOnly) writeFileSync(out + "remote.json", JSON.stringify({ contexts: CONTEXT_NAMES, world: contextsFile(), methods, cases: table }));
if (!deviceOnly) console.log("remote cases:", Object.values(table).flat().length, "bytes:", bytes(picked), "no good args for", missed.length, "calls");
if (missed.length && !deviceOnly) console.log("no good arguments found for:", missed.join(" "));

// ---------- the lists of calls, and the capabilities told to a device ----------
const lists = {};
for (const [name, value] of Object.entries(M)) if ((Array.isArray(value) || value instanceof Set) && name !== "REMOTE_METHODS") lists[name] = [...value];
const limits = { PLUGIN_LIMITS: M.PLUGIN_LIMITS, PROVIDER_LIMITS: M.PROVIDER_LIMITS, SPACE_SIZES: M.SPACE_SIZES };
writeFileSync(out + "lists.json", JSON.stringify({ lists, limits, forAPerson: device.forAPerson() }));

// What runtime.mjs tells a device depends on the environment it starts in, so each answer comes from a process of its own.
const probe = fileURLToPath(new URL("./capabilities-probe.mjs", import.meta.url));
const capabilities = (env, methods) => {
  const run = spawnSync(process.execPath, [probe], { env: { ...process.env, ...env }, input: JSON.stringify(methods), encoding: "utf8" });
  if (run.status !== 0) throw new Error(run.stderr);
  return JSON.parse(run.stdout);
};
const all = [...M.REMOTE_METHODS];
const NONE = {};
const FLAGS = { BOTKINS_ENABLE_FOLLOWING: "1", BOTKINS_ENABLE_LEARNING_POLICY: "1" };
const sets = [["all", NONE, null], ["flags", FLAGS, null], ["none", NONE, []], ["noneFlags", FLAGS, []]];
// With one call missing, the capabilities that go are the ones that need it.
const full = capabilities(NONE, null);
const oneOut = {};
Object.assign(oneOut, capabilities(NONE, { each: all }));
const capabilityCases = Object.fromEntries(sets.map(([name, env, methods]) => [name, capabilities(env, methods)]));
writeFileSync(out + "capabilities.json", JSON.stringify({ sets: capabilityCases, oneOut, spaceCalls: full.spaceCalls, panelSqliteCalls: full.panelSqliteCalls }));

// ---------- a call from a device ----------
const goods = {};
if (deviceOnly) {
  // The first recorded answer of each call that gave arguments back is the one the search found good.
  const unpack = (v) => (Array.isArray(v) ? v.map(unpack) : v && typeof v === "object" ? (v.$rep ? v.$rep[0] + v.$rep[1].repeat(v.$rep[2]) + (v.$rep[3] ?? "") : v.$list ? Array.from({ length: v.$list[1] }, () => unpack(v.$list[0])) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)]))) : v);
  const recorded = JSON.parse(readFileSync(out + "remote.json", "utf8"));
  for (const [method, list] of Object.entries(recorded.cases)) {
    const good = list.find((c) => recorded.contexts[c[0]] === "owner" && (c[2].r || c[2].s));
    if (good) goods[method] = unpack(good[2].s ? good[1] : good[2].r);
  }
} else {
  for (const [method, list] of Object.entries(cases)) {
    const good = list.find((c) => c.out.r && c.ctx === "owner");
    if (good) goods[method] = good.out.r;
  }
}
const rows = await device.generate(goods);
writeFileSync(out + "device.json", JSON.stringify({ world: device.WORLD, contexts: device.DEVICE_CONTEXTS, names: device.DEVICE_CONTEXT_NAMES, cases: rows.map(([m, a, outs, only]) => [m, pack(a), outs.map((o) => (o === 0 ? 0 : pack(o))), ...(only ? [only] : [])]) }));
console.log("device cases:", rows.length, "calls,", rows.reduce((sum, row) => sum + row[2].length, 0), "answers");
