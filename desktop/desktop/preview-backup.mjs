// The copy of the data folder's database and settings made before the first preview build goes on
// (Settings › Updates › Preview builds). It is only ever written: going back to stable opens the
// data as it is now, and nothing here restores it.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeAtomic } from "./atomic-write.mjs";

export const BACKUP_FOLDER = "before-preview";
// What latest.json said before each copy this process made, for discardBeforePreview.
const before = new Map();

function copy(source, to) {
  if (/\.(db|sqlite)$/.test(source)) {
    // One consistent snapshot, with what is still in the write-ahead log.
    const db = new DatabaseSync(source, { readOnly: true });
    try {
      db.prepare("VACUUM INTO ?").run(to);
    } finally {
      db.close();
    }
  } else copyFileSync(source, to);
  chmodSync(to, 0o600);
}

/**
 * Saves the databases and settings files of `dataDir`, and `files` beside it (the terminal host's
 * config.json), and records where. Throws, leaving nothing behind, when any of it can't be saved.
 * @returns the folder.
 */
export function saveBeforePreview({ dataDir, files = [], from, to, now = () => new Date() }) {
  const at = now().toISOString();
  const root = join(dataDir, BACKUP_FOLDER);
  const path = join(root, from + "-" + at.replace(/[:.]/g, "-"));
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try {
    const own = readdirSync(dataDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(db|sqlite|json)$/.test(entry.name))
      .map((entry) => join(dataDir, entry.name));
    // The phone link's settings and pairings are in a folder of their own.
    for (const source of [...own, join(dataDir, "link", "link.json"), ...files]) if (existsSync(source)) copy(source, join(path, basename(source)));
    const record = join(root, "latest.json");
    before.set(path, existsSync(record) ? readFileSync(record, "utf8") : null);
    writeAtomic(record, JSON.stringify({ path, from, to, at }));
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
  return path;
}

/**
 * Removes a copy whose preview never ran, and names the copy before it again. Without this, an
 * install that keeps failing (it is tried again by itself) would leave a whole copy each time.
 * Only a copy this process made is removed.
 */
export function discardBeforePreview(path) {
  if (!before.has(path)) return;
  const record = join(dirname(path), "latest.json");
  const earlier = before.get(path);
  before.delete(path);
  rmSync(path, { recursive: true, force: true });
  if (earlier === null) rmSync(record, { force: true });
  else writeAtomic(record, earlier);
}

/** Where the last copy is, or null when none was made or it has been removed. */
export function previewBackupPath(dataDir) {
  try {
    const { path } = JSON.parse(readFileSync(join(dataDir, BACKUP_FOLDER, "latest.json"), "utf8"));
    return typeof path === "string" && existsSync(path) ? path : null;
  } catch {
    return null;
  }
}
