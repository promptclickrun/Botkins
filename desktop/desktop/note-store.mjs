import { DatabaseSync } from "node:sqlite";

// Existing rows keep their original order. New entries use an increasing key, including when clocks tie.
export const NOTE_SCHEMA = `
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL,
  task_id TEXT,
  project_id TEXT,
  bot_id TEXT,
  kind TEXT,
  created_at INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_order ON notes(sort_order);
CREATE INDEX IF NOT EXISTS idx_notes_task_order ON notes(task_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_notes_project_order ON notes(project_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_notes_project_kind ON notes(project_id, kind, sort_order);
CREATE INDEX IF NOT EXISTS idx_notes_previous ON notes(project_id, json_extract(data, '$.resolved.replacedBy'))
  WHERE json_extract(data, '$.resolved.replacedBy') IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_notes_duplicate ON notes(project_id, task_id, kind, json_extract(data, '$.text'))
  WHERE json_extract(data, '$.resolved') IS NULL;
`;

export function noteColumns(note) {
  return [
    typeof note?.taskId === "string" ? note.taskId : null,
    typeof note?.projectId === "string" ? note.projectId : null,
    typeof note?.botId === "string" ? note.botId : null,
    typeof note?.kind === "string" ? note.kind : null,
    Number.isFinite(note?.at) ? note.at : null,
  ];
}

export class NoteStore {
  constructor(ws) {
    this.ws = ws;
    // Use the same query and revision semantics in the legacy JSON fallback.
    this.db = ws.sqlite?.db ?? new DatabaseSync(":memory:");
    if (!ws.sqlite) this.db.exec(NOTE_SCHEMA);
    this.insert = this.db.prepare(`INSERT INTO notes (id, sort_order, task_id, project_id, bot_id, kind, created_at, data)
      VALUES (?, (SELECT coalesce(max(sort_order), -1) + 1 FROM notes), ?, ?, ?, ?, ?, ?)`);
    this.update = this.db.prepare(`UPDATE notes SET task_id=?, project_id=?, bot_id=?, kind=?, created_at=?, data=? WHERE id=?`);
    this.drop = this.db.prepare("DELETE FROM notes WHERE id=?");
    this.byId = this.db.prepare("SELECT data FROM notes WHERE id=?");
    this.previous = this.db.prepare(`SELECT id FROM notes WHERE project_id IS ? AND json_extract(data, '$.resolved.replacedBy')=?`);
    this.duplicates = this.db.prepare(`SELECT data FROM notes WHERE project_id IS ? AND task_id IS ? AND kind=?
      AND json_extract(data,'$.text')=? AND json_extract(data,'$.resolved') IS NULL`);
  }

  append(note) {
    this.insert.run(note.id, ...noteColumns(note), JSON.stringify(note));
  }

  change(note) {
    this.update.run(...noteColumns(note), JSON.stringify(note), note.id);
  }

  // A revision and its predecessor's resolution must succeed or fail together.
  write(action, save = true) {
    this.db.exec("SAVEPOINT notebook");
    try {
      action();
      if (!this.ws.sqlite && save) this.ws.save();
      this.db.exec("RELEASE notebook");
    } catch (error) {
      this.db.exec("ROLLBACK TO notebook; RELEASE notebook");
      throw error;
    }
  }

  *rows({ projectId, projectIds, taskIds = [], kind, before, since, until, open, completed, suggested, reverse = true } = {}) {
    const clauses = [];
    const values = [];
    const scopes = [];
    if (projectId) {
      scopes.push("project_id = ?");
      values.push(projectId);
    }
    if (projectIds?.length) {
      scopes.push("(task_id IS NULL AND project_id IN (SELECT value FROM json_each(?)))");
      values.push(JSON.stringify(projectIds));
    }
    if (taskIds.length) {
      scopes.push(taskIds.length === 1 ? "task_id = ?" : "task_id IN (SELECT value FROM json_each(?))");
      values.push(taskIds.length === 1 ? taskIds[0] : JSON.stringify(taskIds));
    }
    if (scopes.length) clauses.push(`(${scopes.join(" OR ")})`);
    for (const [clause, value] of [["kind = ?", kind], ["sort_order < ?", before], ["created_at >= ?", since], ["created_at < ?", until]]) {
      if (value != null) {
        clauses.push(clause);
        values.push(value);
      }
    }
    if (open) clauses.push("json_extract(data,'$.resolved') IS NULL");
    if (suggested) clauses.push("json_extract(data,'$.suggestWiki') = 1");
    if (completed && kind !== "decision" && kind !== "blocker") {
      // The board can have pending changes that aren't in the tasks table yet.
      clauses.push(`(kind IN ('decision','blocker')
        OR (task_id IS NULL AND json_extract(data,'$.retired') IS NOT 1)
        OR (task_id IS NOT NULL AND task_id NOT IN (SELECT value FROM json_each(?))))`);
      values.push(completed);
    }
    const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
    const statement = this.db.prepare(`SELECT sort_order, data FROM notes${where} ORDER BY sort_order ${reverse ? "DESC" : "ASC"}`);
    for (const row of statement.iterate(...values)) yield { order: row.sort_order, note: JSON.parse(row.data) };
  }
}
