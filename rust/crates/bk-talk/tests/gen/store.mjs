// Scenarios for the record store of session-prompts.mjs: files in a folder, what each operation leaves there.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionPrompts } from "../../../../../desktop/desktop/session-prompts.mjs";
import { one } from "./common.mjs";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

const record = (more = {}) => ({ chatId: "c1", botId: "b1", basis: "basis-1", parts: { asking: "ask text" }, told: { asking: "ask text" }, tools: [{ name: "bash", description: "d" }], routes: { srv: "botkins" }, ...more });
const match = (spec) => (r) => r?.[spec.field] === spec.equals;

/** Plays the operations in a new folder and writes down what is left in it. */
export function play(scene) {
  const dir = scene.memoryOnly ? undefined : join(mkdtempSync(join(tmpdir(), "bk-talk-store-")), "records");
  let store = new SessionPrompts(dir);
  const rets = [];
  try {
    for (const op of scene.ops) {
      let ret = null;
      switch (op.op) {
        case "set": ret = store.set(op.key, structuredClone(op.record), { temporary: !!op.temporary }); break;
        case "get": ret = store.get(op.key); break;
        case "save": op.record ? store.save(op.key, structuredClone(op.record)) : store.save(op.key); break;
        case "used": store.used(op.key); break;
        case "stale": store.stale(op.key); break;
        case "delete": store.delete(op.key); break;
        case "stale_where": store.staleWhere(match(op)); break;
        case "forget": store.forget(match(op)); break;
        case "age": utimesSync(store.file(op.key), (NOW - op.days * DAY) / 1000, (NOW - op.days * DAY) / 1000); break;
        case "age_name": utimesSync(join(dir, op.name), (NOW - op.days * DAY) / 1000, (NOW - op.days * DAY) / 1000); break;
        case "sweep": ret = store.sweep(op.days, op.now === "real" ? Date.now() : (op.now ?? NOW)); break;
        case "restart": store = new SessionPrompts(dir); break;
        case "raw": mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, op.name), op.text); break;
        case "unlink": rmSync(store.file(op.key), { force: true }); break;
        case "set_many": for (let i = 0; i < op.count; i++) store.set("k" + i, record({ chatId: "c" + (i % 3) }), {}); break;
        case "mutate": Object.assign(store.get(op.key) ?? {}, op.patch); break;
        default: throw new Error("unknown op " + op.op);
      }
      rets.push(structuredClone(ret ?? null));
    }
    const files = [];
    let dirMode = null;
    try {
      dirMode = statSync(dir).mode & 0o777;
      for (const name of readdirSync(dir).sort()) files.push({ name, mode: statSync(join(dir, name)).mode & 0o777, text: scene.count ? undefined : readFileSync(join(dir, name), "utf8") });
    } catch { /* no folder */ }
    return { rets: JSON.parse(JSON.stringify(rets)), count: files.length, dirMode, files: scene.count ? [] : files };
  } finally {
    if (dir) rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}

export function cases() {
  const out = [];
  const scene = (name, s) => {
    const made = one("store", [{ name, ...s }], play);
    if (!made) console.error("store scene dropped:", name);
    out.push(made);
  };
  const r = record;
  scene("set and read back", { ops: [{ op: "set", key: "chat:1", record: r() }, { op: "get", key: "chat:1" }, { op: "restart" }, { op: "get", key: "chat:1" }, { op: "get", key: "chat:2" }] });
  scene("memory only", { memoryOnly: true, ops: [{ op: "set", key: "k", record: r() }, { op: "get", key: "k" }, { op: "save", key: "k" }, { op: "used", key: "k" }, { op: "stale", key: "k" }, { op: "get", key: "k" }, { op: "sweep", days: 1 }, { op: "delete", key: "k" }, { op: "get", key: "k" }] });
  scene("temporary sessions stay in memory", { ops: [{ op: "set", key: "t", record: r(), temporary: true }, { op: "get", key: "t" }, { op: "used", key: "t" }, { op: "save", key: "t" }, { op: "restart" }, { op: "get", key: "t" }] });
  scene("keys that look alike", { ops: [{ op: "set", key: "a", record: r() }, { op: "set", key: "A", record: r({ basis: "x" }) }, { op: "set", key: "a ", record: r() }, { op: "set", key: "é", record: r() }, { op: "set", key: "", record: r() }, { op: "set", key: "😀", record: r() }, { op: "set", key: 'q"uote', record: r() }] });
  scene("the key is the record's own", { ops: [{ op: "set", key: "k1", record: r({ key: "other" }) }, { op: "restart" }, { op: "get", key: "k1" }, { op: "raw", name: "x.json", text: JSON.stringify(r({ key: "k2" })) }, { op: "get", key: "k2" }] });
  scene("records that are not records", { ops: [{ op: "set", key: "bad1", record: { key: "bad1" } }, { op: "set", key: "bad2", record: r({ basis: 5 }) }, { op: "set", key: "bad3", record: r({ parts: [] }) }, { op: "set", key: "bad4", record: r({ tools: {} }) }, { op: "set", key: "bad5", record: r({ routes: null }) }, { op: "set", key: "bad6", record: r({ told: "x" }) }, { op: "set", key: "good", record: r({ routes: {} }) }, { op: "restart" }, { op: "get", key: "bad1" }, { op: "get", key: "bad2" }, { op: "get", key: "bad3" }, { op: "get", key: "bad4" }, { op: "get", key: "bad5" }, { op: "get", key: "bad6" }, { op: "get", key: "good" }] });
  scene("damaged files", { ops: [{ op: "set", key: "d1", record: r() }, { op: "unlink", key: "d1" }, { op: "raw", name: "junk.json", text: "{oops" }, { op: "raw", name: "empty.json", text: "" }, { op: "raw", name: "list.json", text: "[1]" }, { op: "raw", name: "null.json", text: "null" }, { op: "get", key: "d1" }, { op: "forget", field: "chatId", equals: "c1" }, { op: "stale_where", field: "chatId", equals: "c1" }, { op: "sweep", days: 0, now: 1 }] });
  scene("stale after a compaction", { ops: [{ op: "set", key: "s", record: r() }, { op: "stale", key: "s" }, { op: "stale", key: "s" }, { op: "restart" }, { op: "get", key: "s" }, { op: "stale", key: "nobody" }] });
  scene("stale of a record that was let go", { ops: [{ op: "set", key: "s", record: r() }, { op: "restart" }, { op: "stale", key: "s" }, { op: "restart" }, { op: "get", key: "s" }] });
  scene("delete", { ops: [{ op: "set", key: "x", record: r() }, { op: "set", key: "y", record: r() }, { op: "delete", key: "x" }, { op: "delete", key: "x" }, { op: "delete", key: "nobody" }, { op: "restart" }, { op: "get", key: "x" }, { op: "get", key: "y" }] });
  scene("records that must not stay", { ops: [{ op: "set", key: "a", record: r({ chatId: "gone", parts: { memory: "private" }, told: { memory: "private" } }) }, { op: "set", key: "b", record: r({ chatId: "kept" }) }, { op: "set", key: "c", record: r({ chatId: "gone", stale: false }) }, { op: "stale_where", field: "chatId", equals: "gone" }, { op: "get", key: "a" }, { op: "get", key: "b" }, { op: "restart" }, { op: "get", key: "c" }, { op: "stale_where", field: "chatId", equals: "nobody" }] });
  scene("forget a chat", { ops: [{ op: "set", key: "a", record: r({ chatId: "gone" }) }, { op: "set", key: "b", record: r({ chatId: "kept" }) }, { op: "set", key: "c", record: r({ chatId: "gone" }), temporary: true }, { op: "forget", field: "chatId", equals: "gone" }, { op: "get", key: "a" }, { op: "get", key: "c" }, { op: "restart" }, { op: "get", key: "a" }, { op: "get", key: "b" }, { op: "forget", field: "botId", equals: "b1" }, { op: "get", key: "b" }] });
  scene("forget what was let go from memory", { ops: [{ op: "set", key: "a", record: r({ chatId: "gone" }) }, { op: "restart" }, { op: "forget", field: "chatId", equals: "gone" }, { op: "get", key: "a" }] });
  scene("sweep by age", { ops: [{ op: "set", key: "old", record: r() }, { op: "set", key: "edge", record: r() }, { op: "set", key: "young", record: r() }, { op: "set", key: "fresh", record: r() }, { op: "age", key: "old", days: 31 }, { op: "age", key: "edge", days: 30 }, { op: "age", key: "young", days: 29 }, { op: "sweep" }, { op: "get", key: "old" }, { op: "restart" }, { op: "get", key: "old" }, { op: "get", key: "edge" }, { op: "get", key: "young" }, { op: "sweep", days: 1, now: NOW }, { op: "sweep", days: 1, now: NOW }] });
  scene("sweep takes any file", { ops: [{ op: "set", key: "a", record: r() }, { op: "raw", name: "stray.tmp", text: "x" }, { op: "raw", name: "junk.json", text: "{" }, { op: "age_name", name: "stray.tmp", days: 40 }, { op: "age_name", name: "junk.json", days: 40 }, { op: "sweep" }] });
  scene("use keeps a record", { ops: [{ op: "set", key: "a", record: r() }, { op: "set", key: "b", record: r() }, { op: "age", key: "a", days: 40 }, { op: "age", key: "b", days: 40 }, { op: "used", key: "a" }, { op: "used", key: "nobody" }, { op: "sweep", days: 30, now: "real" }, { op: "get", key: "a" }, { op: "get", key: "b" }, { op: "restart" }, { op: "get", key: "a" }, { op: "get", key: "b" }] });
  scene("a turn saves its own record", { ops: [{ op: "set", key: "a", record: r() }, { op: "restart" }, { op: "save", key: "a", record: r({ basis: "turn's own" }) }, { op: "restart" }, { op: "get", key: "a" }, { op: "save", key: "never held" }, { op: "save", key: "temp", record: r({ temporary: true }) }, { op: "restart" }, { op: "get", key: "temp" }] });
  scene("a change in memory is written by save", { ops: [{ op: "set", key: "a", record: r() }, { op: "mutate", key: "a", patch: { basis: "changed" } }, { op: "restart" }, { op: "get", key: "a" }, { op: "mutate", key: "a", patch: { basis: "changed again" } }, { op: "save", key: "a" }, { op: "restart" }, { op: "get", key: "a" }] });
  scene("more than are held", { count: true, ops: [{ op: "set_many", count: 404 }, { op: "unlink", key: "k0" }, { op: "unlink", key: "k3" }, { op: "unlink", key: "k4" }, { op: "unlink", key: "k403" }, { op: "get", key: "k0" }, { op: "get", key: "k3" }, { op: "get", key: "k4" }, { op: "get", key: "k403" }, { op: "get", key: "k10" }] });
  scene("the longest unused is let go first", { count: true, ops: [{ op: "set_many", count: 400 }, { op: "get", key: "k0" }, { op: "set", key: "extra", record: r() }, { op: "unlink", key: "k0" }, { op: "unlink", key: "k1" }, { op: "get", key: "k0" }, { op: "get", key: "k1" }] });
  scene("set twice", { ops: [{ op: "set", key: "a", record: r() }, { op: "set", key: "a", record: r({ basis: "second" }) }, { op: "restart" }, { op: "get", key: "a" }, { op: "set", key: "a", record: r({ basis: "third" }), temporary: true }, { op: "restart" }, { op: "get", key: "a" }] });
  scene("big record", { ops: [{ op: "set", key: "big", record: r({ parts: { memory: "é".repeat(300) + "😀".repeat(300) }, told: {}, tools: Array.from({ length: 4 }, (_, i) => ({ name: "tool" + i, description: "d".repeat(100), parameters: { type: "object" } })) }) }, { op: "restart" }, { op: "get", key: "big" }] });
  return out;
}
