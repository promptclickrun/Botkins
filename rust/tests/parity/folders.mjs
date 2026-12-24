// What a data folder holds, for comparing what each host leaves of the same one
// (takeover.mjs --folders): every table, index and row of its databases, the JSON files as values,
// other files as their words or their size.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";

// The engine's program and what the engine keeps for itself, which neither host writes; a trial's
// home; and what only lasts as long as a run.
const SKIPPED = [/^data\/botkins-harness\/[^/]+\/(bin|engine)\//, /-(wal|shm|journal)$/, /(^|\/)\.[^/]*\.(tmp|lock)$/];

// What is secret is only said to be there: a key, and what was sealed with a new random start each time.
const SECRET = /^(privateKey|publicKey|secretKey|secret|token|accessToken|refreshToken|iv|tag)$/;
const veiled = (key, value) => (typeof value === "string" && value && SECRET.test(key) ? "<secret>" : value);
const sealed = (key, value) => (value && typeof value === "object" && value.iv && value.tag && value.data ? { ...value, iv: "<secret>", tag: "<secret>", data: "<secret>" } : veiled(key, value));

const json = (text) => {
  try {
    return JSON.parse(text, sealed);
  } catch {
    return text;
  }
};

function files(root, folder = join(root, "data"), out = []) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    const name = relative(root, path);
    if (SKIPPED.some((rule) => rule.test(name))) continue;
    if (entry.isDirectory()) {
      out.push([name + "/", "a folder"]);
      files(root, path, out);
    } else if (entry.isFile()) out.push([name, path]);
    else out.push([name, entry.isSymbolicLink() ? "a link" : "a special file"]);
  }
  return out;
}

function database(path) {
  // Read from a copy, so that looking changes nothing.
  const work = mkdtempSync(join(tmpdir(), "bk-db-"));
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        cpSync(path + suffix, join(work, basename(path) + suffix));
      } catch {}
    }
    const db = new DatabaseSync(join(work, basename(path)));
    const pragma = (name) => Object.values(db.prepare("PRAGMA " + name).get())[0];
    const schema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
    const out = {
      userVersion: pragma("user_version"),
      journal: pragma("journal_mode"),
      autoVacuum: pragma("auto_vacuum"),
      // How the statement was spaced says nothing about the table.
      schema: Object.fromEntries(schema.map((one) => [one.type + " " + one.name, one.sql?.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")") ?? null])),
      tables: {},
    };
    for (const { type, name, sql } of schema) {
      // A full-text index's own tables are how it stores its words, not what it holds.
      if (type !== "table" || /_fts_(data|idx|content|docsize|config)$/.test(name)) continue;
      const rows = db.prepare(`SELECT * FROM "${name}"`).all().map((row) =>
        Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === "string" && /^[[{"]/.test(value) ? json(value) : value instanceof Uint8Array ? `<${value.length} bytes>` : value])));
      // Rows are matched by what they say, not by the place the database gave them.
      const key = (row) => JSON.stringify(row).replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\b1[5-9]\d{11}\b/g, "");
      // Tables whose rows have a name of their own are matched by it, so that one row more doesn't shift the rest.
      const by = name === "kv" ? "key" : name === "tool_catalog" ? "name" : rows.length && rows.every((row) => typeof row.id === "string") ? "id" : null;
      if (by) out.tables[name] = Object.fromEntries(rows.sort((a, b) => (a[by] < b[by] ? -1 : 1)).map((row) => [row[by], name === "kv" ? row.value : row]));
      else out.tables[name] = /fts/i.test(sql ?? "") || name.endsWith("_doc") ? rows.length : rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    }
    db.close();
    return out;
  } catch (error) {
    return "unreadable: " + error.message;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The folder's `data`, as a value that two hosts' folders can be compared by. */
export function folderShape(root) {
  const out = {};
  for (const [name, path] of files(root).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (name.endsWith("/") || path === "a link" || path === "a special file") out[name] = "there";
    else if (/\.(db|sqlite)$/.test(name)) out[name] = database(path);
    else if (/\.json$/.test(name)) out[name] = json(readFileSync(path, "utf8"));
    else if (/key/i.test(basename(name))) {
      const found = json(readFileSync(path, "utf8"));
      out[name] = found && typeof found === "object" ? found : `<a key file, ${statSync(path).size} bytes>`;
    }
    else if (/\.jsonl$/.test(name)) out[name] = readFileSync(path, "utf8").split("\n").filter(Boolean).map(json);
    else {
      const size = statSync(path).size;
      const text = size < 65536 ? readFileSync(path, "utf8") : null;
      out[name] = text === null || text.includes("\u0000") || text.includes("�") ? `<${size} bytes>` : text;
    }
  }
  return out;
}
