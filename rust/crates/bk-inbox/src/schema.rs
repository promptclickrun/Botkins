//! The Inbox database: its tables, how it is opened, and where a stream of events is read from.
//! Follows `external-inbox/schema.mjs`. The JavaScript host reads and writes the same file, so the
//! tables, their names and `user_version` are exactly as it makes them.

use std::path::Path;

use rusqlite::{Connection, OptionalExtension};

use crate::{
    fault::{Done, Fault},
    util::{make_private_dir, restrict_file},
};

/// The states a request moves through.
pub const STATES: [&str; 8] = ["pending", "claimed", "acknowledged", "in_progress", "completed", "declined", "failed", "cancelled"];

const SCHEMA: &str = "
  CREATE TABLE conversations (
    conversationId TEXT PRIMARY KEY, scope TEXT NOT NULL, chatHash TEXT, removed INTEGER NOT NULL DEFAULT 0,
    UNIQUE(scope, chatHash)
  ) STRICT;
  CREATE TABLE threads (
    threadId TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations
  ) STRICT;
  CREATE TABLE requests (
    requestId TEXT PRIMARY KEY, scope TEXT NOT NULL, conversationId TEXT NOT NULL REFERENCES conversations,
    threadId TEXT NOT NULL REFERENCES threads, requestMessageId TEXT NOT NULL UNIQUE, requestedBy TEXT NOT NULL,
    origin TEXT, state TEXT NOT NULL, leaseId TEXT, leaseExpiresAt INTEGER, finishedAt INTEGER
  ) STRICT;
  CREATE INDEX by_conversation ON requests(conversationId);
  CREATE INDEX open_requests ON requests(scope, requestedBy, leaseExpiresAt) WHERE finishedAt IS NULL;
  CREATE INDEX terminal_requests ON requests(scope, finishedAt) WHERE finishedAt IS NOT NULL;
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, eventId TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
    threadId TEXT NOT NULL, requestId TEXT NOT NULL REFERENCES requests ON DELETE CASCADE,
    data TEXT NOT NULL, resume INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX replay ON events(scope, seq);
  CREATE INDEX thread_replay ON events(scope, threadId, seq);
  CREATE INDEX request_events ON events(requestId, seq);
  CREATE INDEX pending_resumes ON events(scope, seq) WHERE resume = 1;
  CREATE TABLE receipts (
    keyHash TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL,
    expiresWith TEXT REFERENCES requests ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX expiring_receipts ON receipts(expiresWith);
  CREATE TABLE epochs (scope TEXT NOT NULL, threadId TEXT NOT NULL, epoch TEXT NOT NULL, PRIMARY KEY(scope, threadId)) STRICT;
  PRAGMA user_version = 1;
";

/// Runs `work` in a transaction of the given kind: committed when it succeeds, rolled back when not.
pub fn transaction<T>(db: &Connection, begin: &str, work: impl FnOnce(&Connection) -> Done<T>) -> Done<T> {
    db.execute_batch(begin)?;
    match work(db) {
        Ok(value) => {
            db.execute_batch("COMMIT")?;
            Ok(value)
        }
        Err(error) => {
            if !db.is_autocommit() {
                let _ = db.execute_batch("ROLLBACK");
            }
            Err(error)
        }
    }
}

/// Opens the Inbox database, making its folder and tables when they are not there.
pub fn open_database(file: &Path) -> Done<Connection> {
    if let Some(dir) = file.parent() {
        make_private_dir(dir)?;
    }
    let db = Connection::open(file)?;
    restrict_file(file);
    db.busy_timeout(std::time::Duration::from_millis(5000))?;
    db.execute_batch("PRAGMA foreign_keys = ON;")?;
    db.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))?;
    db.execute_batch("PRAGMA synchronous = FULL")?;
    transaction(&db, "BEGIN IMMEDIATE", |db| {
        let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        match version {
            0 => db.execute_batch(SCHEMA)?,
            1 => {}
            _ => return Err(Fault::Internal("Unsupported Inbox database version.".into())),
        }
        Ok(())
    })?;
    Ok(db)
}

/// Where a read starts: the prefix of every cursor of this stream, and the sequence number after which to read.
pub fn stream_position(db: &Connection, scope: &str, thread_id: Option<&str>, cursor: Option<&str>) -> Done<(String, i64)> {
    let epoch: Option<String> =
        db.query_row("SELECT epoch FROM epochs WHERE scope = ? AND threadId = ?", [scope, thread_id.unwrap_or("")], |row| row.get(0)).optional()?;
    let prefix = format!("1.{}.{}.", if thread_id.is_some_and(|id| !id.is_empty()) { "t" } else { "i" }, epoch.as_deref().unwrap_or("0"));
    let Some(cursor) = cursor else { return Ok((prefix, 0)) };
    let found: Option<(i64, String)> = match cursor.strip_prefix(prefix.as_str()) {
        Some(event_id) => db
            .query_row("SELECT seq, threadId FROM events WHERE scope = ? AND eventId = ?", [scope, event_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?,
        None => None,
    };
    match found {
        Some((seq, event_thread)) if thread_id.is_none_or(|id| id.is_empty() || id == event_thread) => Ok((prefix, seq)),
        _ => Err(Fault::inbox("CURSOR_EXPIRED", "Read the retained Inbox again without a cursor.")),
    }
}
