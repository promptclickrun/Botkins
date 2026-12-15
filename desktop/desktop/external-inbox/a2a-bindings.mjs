import { InboxError } from "./contract.mjs";

// Each input round has its own lease and wake. The A2A task keeps its first request ID.
export function a2aBindings(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS a2a_rounds (
    requestId TEXT PRIMARY KEY REFERENCES requests ON DELETE CASCADE,
    taskId TEXT NOT NULL REFERENCES requests(requestId) ON DELETE CASCADE,
    scope TEXT NOT NULL, messageId TEXT NOT NULL, previous TEXT UNIQUE, outcome TEXT, answer TEXT,
    UNIQUE(scope, messageId)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS a2a_task ON a2a_rounds(taskId);`);
  function rounds(scope, taskId) {
    return db.prepare(`SELECT a.*, r.state, r.threadId FROM a2a_rounds a JOIN requests r USING(requestId)
      WHERE a.scope = ? AND a.taskId = ? ORDER BY a.rowid`).all(scope, taskId);
  }
  function bind(scope, receipt, { messageId, taskId }) {
    if (db.prepare(`SELECT 1 FROM a2a_rounds a JOIN requests r USING(requestId) WHERE a.scope = ? AND r.threadId = ?
      AND (r.state = 'cancelled' OR a.outcome = 'canceled')`).get(scope, receipt.threadId)) {
      throw new InboxError("INVALID_STATE", "Start a new context after cancellation.");
    }
    const previous = taskId && rounds(scope, taskId).at(-1);
    if (taskId && (previous?.threadId !== receipt.threadId || previous.state !== "completed" || previous.outcome !== "input-required")) {
      throw new InboxError("INVALID_STATE", "Task is not waiting for input.");
    }
    db.prepare("INSERT INTO a2a_rounds(requestId, taskId, scope, messageId, previous) VALUES (?, ?, ?, ?, ?)")
      .run(receipt.requestId, taskId ?? receipt.requestId, scope, messageId, previous?.requestId ?? null);
  }
  function answer(requestId, outcome, eventId) {
    const changed = db.prepare("UPDATE a2a_rounds SET outcome = ?, answer = ? WHERE requestId = ? AND outcome IS NULL")
      .run(outcome, eventId, requestId);
    if (!changed.changes) throw new InboxError("INVALID_STATE", "This task cannot take another question.");
  }
  function cancel(scope, requestId) {
    const changed = db.prepare(`UPDATE a2a_rounds SET outcome = 'canceled' WHERE scope = ? AND requestId = ?
      AND outcome = 'input-required' AND NOT EXISTS (SELECT 1 FROM a2a_rounds WHERE previous = ?)
      AND EXISTS (SELECT 1 FROM requests WHERE requestId = ? AND state = 'completed')`).run(scope, requestId, requestId, requestId);
    if (!changed.changes) throw new InboxError("INVALID_STATE", "Task is not waiting for input.");
  }
  return { rounds, bind, answer, cancel,
    lookup: requestId => db.prepare("SELECT taskId FROM a2a_rounds WHERE requestId = ?").get(requestId)?.taskId,
    message: (scope, messageId) => db.prepare("SELECT taskId, requestId FROM a2a_rounds WHERE scope = ? AND messageId = ?").get(scope, messageId),
  };
}
