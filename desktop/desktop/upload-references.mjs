// Which of a phone's old uploads a chat still names, so the link's cleanup (link/uploads.mjs) never
// removes a file a message attached. Messages are read from workspace.db 64 rows at a time, with a
// pause between slices so a large history doesn't hold up the app. Any error reading them rejects,
// and the cleanup then removes nothing.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const REFERENCE_SLICE = 64;

const pause = () => new Promise((done) => setImmediate(done));

/** A path as it appears inside a message's JSON, so a match there is a match on the path itself. */
const asJson = (path) => JSON.stringify(path).slice(1, -1);

/**
 * Resolves to the set of `paths` named by a chat message or a task/epic attachment.
 * @param options.dbFile  workspace.db, read on its own read-only connection. When it doesn't exist, only `chats` is read.
 * @param options.chats   the chats in memory (messages not yet saved count too).
 * @param options.tasks   the tasks/epics in memory whose attachments may reference uploaded files.
 * @param options.open    opens the database (tests pass one that fails).
 */
export async function uploadReferences(paths, { dbFile, chats = () => [], tasks = () => [], open = (file) => new DatabaseSync(file, { readOnly: true }), slice = REFERENCE_SLICE } = {}) {
  const wanted = new Map(paths.map((path) => [asJson(path), path]));
  const found = new Set();
  const look = (text) => {
    if (typeof text !== "string") return;
    for (const [needle, path] of wanted) {
      if (!text.includes(needle)) continue;
      found.add(path);
      wanted.delete(needle);
    }
  };
  const liveTasks = tasks() ?? [];
  for (let at = 0; at < liveTasks.length && wanted.size; at += slice) {
    for (const task of liveTasks.slice(at, at + slice)) if (task?.attachments?.length) look(JSON.stringify(task.attachments));
    await pause();
  }
  const live = chats() ?? [];
  for (let at = 0; at < live.length && wanted.size; at += slice) {
    for (const chat of live.slice(at, at + slice)) for (const message of chat?.messages ?? []) look(JSON.stringify(message));
    await pause();
  }
  if (!wanted.size || !dbFile || !existsSync(dbFile)) return found;
  const db = open(dbFile);
  try {
    const next = db.prepare("SELECT rowid AS id, data FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?");
    let after = 0;
    while (wanted.size) {
      const rows = next.all(after, slice);
      for (const row of rows) look(row.data);
      if (rows.length < slice) break;
      after = rows[rows.length - 1].id;
      await pause();
    }
  } finally {
    db.close();
  }
  return found;
}
