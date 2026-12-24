//! Which A2A task a request belongs to. Follows `external-inbox/a2a-bindings.mjs`. Each input round
//! has its own lease and wake. The A2A task keeps its first request ID.

use bk_base::{Value, json};
use rusqlite::{Connection, OptionalExtension, params};

use crate::fault::{Done, Fault};

/// Makes the table, when it is not there.
pub fn init(db: &Connection) -> Done<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS a2a_rounds (
           requestId TEXT PRIMARY KEY REFERENCES requests ON DELETE CASCADE,
           taskId TEXT NOT NULL REFERENCES requests(requestId) ON DELETE CASCADE,
           scope TEXT NOT NULL, messageId TEXT NOT NULL, previous TEXT UNIQUE, outcome TEXT, answer TEXT,
           UNIQUE(scope, messageId)
         ) STRICT;
         CREATE INDEX IF NOT EXISTS a2a_task ON a2a_rounds(taskId);",
    )?;
    Ok(())
}

/// One round of a task.
#[derive(Clone, Debug, PartialEq)]
pub struct Round {
    pub request_id: String,
    pub task_id: String,
    pub message_id: String,
    pub previous: Option<String>,
    pub outcome: Option<String>,
    pub answer: Option<String>,
    pub state: String,
    pub thread_id: String,
}

impl Round {
    /// The row as the JavaScript reads it.
    pub fn to_value(&self) -> Value {
        json!({
            "requestId": self.request_id, "taskId": self.task_id, "messageId": self.message_id, "previous": self.previous,
            "outcome": self.outcome, "answer": self.answer, "state": self.state, "threadId": self.thread_id,
        })
    }
}

/// The rounds of a task, oldest first.
pub fn rounds(db: &Connection, scope: &str, task_id: &str) -> Done<Vec<Round>> {
    let mut statement = db.prepare(
        "SELECT a.requestId, a.taskId, a.messageId, a.previous, a.outcome, a.answer, r.state, r.threadId FROM a2a_rounds a JOIN requests r USING(requestId)
         WHERE a.scope = ? AND a.taskId = ? ORDER BY a.rowid",
    )?;
    let rows = statement
        .query_map(params![scope, task_id], |row| {
            Ok(Round {
                request_id: row.get(0)?,
                task_id: row.get(1)?,
                message_id: row.get(2)?,
                previous: row.get(3)?,
                outcome: row.get(4)?,
                answer: row.get(5)?,
                state: row.get(6)?,
                thread_id: row.get(7)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// What an A2A message says about where it belongs.
#[derive(Clone, Debug)]
pub struct Binding {
    pub message_id: String,
    pub task_id: Option<String>,
}

fn state_error(message: &str) -> Fault {
    Fault::inbox("INVALID_STATE", message)
}

/// Ties a new request to a task: the first round of a task, or the answer to a question it asked.
pub fn bind(db: &Connection, scope: &str, receipt: &Value, binding: &Binding) -> Done<()> {
    let request_id = receipt.get("requestId").and_then(Value::as_str).unwrap_or_default();
    let thread_id = receipt.get("threadId").and_then(Value::as_str).unwrap_or_default();
    let cancelled: Option<i64> = db
        .query_row(
            "SELECT 1 FROM a2a_rounds a JOIN requests r USING(requestId) WHERE a.scope = ? AND r.threadId = ?
             AND (r.state = 'cancelled' OR a.outcome = 'canceled')",
            params![scope, thread_id],
            |row| row.get(0),
        )
        .optional()?;
    if cancelled.is_some() {
        return Err(state_error("Start a new context after cancellation."));
    }
    let mut previous: Option<Round> = None;
    if let Some(task_id) = binding.task_id.as_deref().filter(|id| !id.is_empty()) {
        previous = rounds(db, scope, task_id)?.pop();
        let waiting = previous
            .as_ref()
            .is_some_and(|round| round.thread_id == thread_id && round.state == "completed" && round.outcome.as_deref() == Some("input-required"));
        if !waiting {
            return Err(state_error("Task is not waiting for input."));
        }
    }
    let task = binding.task_id.as_deref().filter(|id| !id.is_empty()).unwrap_or(request_id);
    db.execute(
        "INSERT INTO a2a_rounds(requestId, taskId, scope, messageId, previous) VALUES (?, ?, ?, ?, ?)",
        params![request_id, task, scope, binding.message_id, previous.map(|round| round.request_id)],
    )?;
    Ok(())
}

/// Notes how a round was answered.
pub fn answer(db: &Connection, request_id: &str, outcome: &str, event_id: &str) -> Done<()> {
    let changed =
        db.execute("UPDATE a2a_rounds SET outcome = ?, answer = ? WHERE requestId = ? AND outcome IS NULL", params![outcome, event_id, request_id])?;
    if changed == 0 { Err(state_error("This task cannot take another question.")) } else { Ok(()) }
}

/// Cancels a task that waits for input.
pub fn cancel(db: &Connection, scope: &str, request_id: &str) -> Done<()> {
    let changed = db.execute(
        "UPDATE a2a_rounds SET outcome = 'canceled' WHERE scope = ? AND requestId = ?
         AND outcome = 'input-required' AND NOT EXISTS (SELECT 1 FROM a2a_rounds WHERE previous = ?)
         AND EXISTS (SELECT 1 FROM requests WHERE requestId = ? AND state = 'completed')",
        params![scope, request_id, request_id, request_id],
    )?;
    if changed == 0 { Err(state_error("Task is not waiting for input.")) } else { Ok(()) }
}

/// The task a request belongs to.
pub fn lookup(db: &Connection, request_id: &str) -> Done<Option<String>> {
    Ok(db.query_row("SELECT taskId FROM a2a_rounds WHERE requestId = ?", [request_id], |row| row.get(0)).optional()?)
}

/// The task and request an A2A message made, when it has been seen.
pub fn message(db: &Connection, scope: &str, message_id: &str) -> Done<Option<(String, String)>> {
    Ok(db
        .query_row("SELECT taskId, requestId FROM a2a_rounds WHERE scope = ? AND messageId = ?", params![scope, message_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?)
}
