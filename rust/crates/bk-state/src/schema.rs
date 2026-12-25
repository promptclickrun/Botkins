//! The database, as the app has it (`desktop/desktop/workspace-sqlite.mjs`, schema version 2):
//! either host opens what the other wrote.

use std::{path::Path, time::Duration};

use rusqlite::{Connection, OptionalExtension, Result};

pub const VERSION: i64 = 2;

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, name TEXT, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, name TEXT, created_at INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, name TEXT, builtin INTEGER NOT NULL DEFAULT 0, created_at INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS panels (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, space_id TEXT, bot_id TEXT, chat_id TEXT, updated_at INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, bot_id TEXT, created_at INTEGER, archived INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  chat_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT, role TEXT, created_at INTEGER, data TEXT NOT NULL,
  PRIMARY KEY (chat_id, seq), FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS routines (
  id TEXT NOT NULL, chat_id TEXT NOT NULL, seq INTEGER NOT NULL, name TEXT, enabled INTEGER NOT NULL DEFAULT 1, next_at INTEGER, data TEXT NOT NULL,
  PRIMARY KEY (chat_id, id), FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, chat_id TEXT, status TEXT, created_at INTEGER, finished_at INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS run_steps (
  run_id TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, name TEXT, status TEXT, started_at INTEGER, finished_at INTEGER, input TEXT, output TEXT, data TEXT NOT NULL,
  PRIMARY KEY (run_id, id), FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, bot_id TEXT, chat_id TEXT, status TEXT, priority TEXT, created_at INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, task_id TEXT, project_id TEXT, bot_id TEXT, kind TEXT, created_at INTEGER, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_notes_order ON notes(sort_order);
CREATE INDEX IF NOT EXISTS idx_notes_task_order ON notes(task_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_notes_project_order ON notes(project_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_notes_project_kind ON notes(project_id, kind, sort_order);
CREATE INDEX IF NOT EXISTS idx_notes_previous ON notes(project_id, json_extract(data, '$.resolved.replacedBy'))
  WHERE json_extract(data, '$.resolved.replacedBy') IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_notes_duplicate ON notes(project_id, task_id, kind, json_extract(data, '$.text'))
  WHERE json_extract(data, '$.resolved') IS NULL;
CREATE TABLE IF NOT EXISTS workflows (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, name TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workflow_runs (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, workflow_id TEXT, status TEXT, created_at INTEGER, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_chats_bot ON chats(bot_id);
CREATE INDEX IF NOT EXISTS idx_chats_created ON chats(created_at);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_run ON messages(run_id);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
CREATE INDEX IF NOT EXISTS idx_routines_chat ON routines(chat_id, seq);
CREATE INDEX IF NOT EXISTS idx_runs_chat ON runs(chat_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
CREATE INDEX IF NOT EXISTS idx_run_steps_run ON run_steps(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_run_steps_status ON run_steps(status);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_chat ON tasks(chat_id);
CREATE INDEX IF NOT EXISTS idx_panels_space ON panels(space_id);
CREATE INDEX IF NOT EXISTS idx_panels_chat ON panels(chat_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf ON workflow_runs(workflow_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_status ON workflow_runs(status);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_created ON workflow_runs(created_at);

CREATE TABLE IF NOT EXISTS tool_catalog (
  name TEXT PRIMARY KEY, family TEXT NOT NULL, short_description TEXT NOT NULL, full_definition_json TEXT NOT NULL, hash TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_tool_policy (
  bot_id TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('family', 'tool')), target TEXT NOT NULL,
  setting TEXT NOT NULL CHECK (setting IN ('always', 'deferred', 'off')), PRIMARY KEY (bot_id, scope, target)
);
CREATE TABLE IF NOT EXISTS tool_usage (
  bot_id TEXT NOT NULL, tool TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (bot_id, tool)
);
CREATE INDEX IF NOT EXISTS idx_tool_catalog_family ON tool_catalog(family);
CREATE INDEX IF NOT EXISTS idx_bot_tool_policy_bot ON bot_tool_policy(bot_id);
CREATE INDEX IF NOT EXISTS idx_tool_usage_bot ON tool_usage(bot_id);
CREATE TABLE IF NOT EXISTS scope_tool_policy (
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('routine', 'space')), scope_id TEXT NOT NULL, target TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('off', 'read', 'write')), updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (scope_kind, scope_id, target)
);
CREATE INDEX IF NOT EXISTS idx_scope_tool_policy_owner ON scope_tool_policy(scope_kind, scope_id);

CREATE TABLE IF NOT EXISTS mcp_tool_catalog (
  server_id TEXT NOT NULL, server_key TEXT NOT NULL, server_name TEXT NOT NULL, tool_name TEXT NOT NULL, proxy_name TEXT NOT NULL, family TEXT NOT NULL,
  short_description TEXT NOT NULL, definition_json TEXT NOT NULL, hash TEXT NOT NULL, listed_at INTEGER NOT NULL, PRIMARY KEY (server_id, tool_name)
);
CREATE INDEX IF NOT EXISTS idx_mcp_tool_catalog_proxy ON mcp_tool_catalog(proxy_name);
CREATE TABLE IF NOT EXISTS mcp_server_state (
  server_id TEXT PRIMARY KEY, server_key TEXT NOT NULL, last_list_at INTEGER, last_ok_at INTEGER, last_error TEXT, last_error_code TEXT, last_error_at INTEGER,
  failures INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER, fail_key TEXT
);

CREATE TABLE IF NOT EXISTS cache_windows (
  chat_id TEXT NOT NULL, session_id TEXT, run_id TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL, model TEXT NOT NULL, harness TEXT, at INTEGER NOT NULL,
  ttl_requested_ms INTEGER, ttl_observed TEXT, write_tokens INTEGER NOT NULL DEFAULT 0, write_1h_tokens INTEGER NOT NULL DEFAULT 0,
  read_tokens INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, event_kind TEXT NOT NULL DEFAULT 'request',
  break_reason TEXT, cold_miss INTEGER NOT NULL DEFAULT 0, ttl_mismatch INTEGER NOT NULL DEFAULT 0, estimated INTEGER NOT NULL DEFAULT 0, tool_set_hash TEXT,
  scope TEXT NOT NULL DEFAULT 'main', PRIMARY KEY (chat_id, at, run_id)
);
";

/// What was added to tables after they first shipped.
const COLUMNS: [(&str, &str, &str); 9] = [
    ("mcp_server_state", "fail_key", "TEXT"),
    ("cache_windows", "harness", "TEXT"),
    ("cache_windows", "event_kind", "TEXT NOT NULL DEFAULT 'request'"),
    ("cache_windows", "break_reason", "TEXT"),
    ("cache_windows", "cold_miss", "INTEGER NOT NULL DEFAULT 0"),
    ("cache_windows", "ttl_mismatch", "INTEGER NOT NULL DEFAULT 0"),
    ("cache_windows", "estimated", "INTEGER NOT NULL DEFAULT 0"),
    ("cache_windows", "tool_set_hash", "TEXT"),
    ("cache_windows", "scope", "TEXT NOT NULL DEFAULT 'main'"),
];

/// These name columns that may have been added just now.
const LATE_INDEXES: &str = "
CREATE INDEX IF NOT EXISTS idx_cache_windows_chat ON cache_windows(chat_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_cache_windows_prefix ON cache_windows(chat_id, scope, provider, model, at DESC);
CREATE INDEX IF NOT EXISTS idx_cache_windows_at ON cache_windows(at DESC);
CREATE INDEX IF NOT EXISTS idx_cache_windows_break ON cache_windows(chat_id, at) WHERE scope = 'main' AND event_kind = 'break';
CREATE INDEX IF NOT EXISTS idx_cache_windows_mismatch ON cache_windows(chat_id, COALESCE(session_id, '')) WHERE scope = 'main' AND ttl_mismatch = 1;
CREATE INDEX IF NOT EXISTS idx_runs_finished ON runs(finished_at) WHERE finished_at IS NOT NULL;
";

/// Indexes for searching, each of which can be made again from the tables.
const SEARCH: &str = "
CREATE VIRTUAL TABLE IF NOT EXISTS tool_catalog_fts USING fts5(name, family, short_description, search_text, tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS mcp_tool_catalog_fts USING fts5(proxy_name, family, short_description, search_text, tokenize='unicode61');
CREATE TABLE IF NOT EXISTS messages_fts_doc (doc_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, seq INTEGER NOT NULL, UNIQUE (chat_id, seq));
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(chat_id UNINDEXED, seq UNINDEXED, body, tokenize='trigram');
CREATE TABLE IF NOT EXISTS memory_fts_doc (
  doc_id INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL UNIQUE, store TEXT NOT NULL, kind TEXT NOT NULL, bot_id TEXT NOT NULL DEFAULT '',
  bots_json TEXT NOT NULL DEFAULT '[]', sensitivity TEXT NOT NULL DEFAULT 'normal', confidence REAL NOT NULL DEFAULT 0.8, created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT ''
);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(entry_id UNINDEXED, kind UNINDEXED, body, tokenize='unicode61');
";

/// Opens the database and makes sure it has everything.
pub fn open(path: &Path) -> Result<Connection> {
    let connection = Connection::open(path)?;
    // Only a new database can shrink by itself without being written anew.
    if connection.query_row("PRAGMA page_count", [], |row| row.get::<_, i64>(0))? == 0 {
        connection.execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")?;
    }
    settle(&connection)?;
    connection.execute_batch(TABLES)?;
    for (table, column, kind) in COLUMNS {
        let has = connection.prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name = ?1"))?.exists([column])?;
        if !has {
            connection.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {kind};"))?;
        }
    }
    connection.execute_batch(LATE_INDEXES)?;
    connection.execute_batch(SEARCH)?;
    let version: i64 = connection
        .query_row("SELECT value FROM kv WHERE key = '__schema_version'", [], |row| row.get::<_, String>(0))
        .optional()?
        .map_or(0, |text| text.parse().unwrap_or(1));
    if version < VERSION {
        connection.execute("INSERT OR REPLACE INTO kv (key, value) VALUES ('__schema_version', ?1)", [VERSION.to_string()])?;
    }
    fill_message_index(&connection)?;
    private(path);
    Ok(connection)
}

/// One more connection to a database that [`open`] just made ready.
pub fn join(path: &Path) -> Result<Connection> {
    let connection = Connection::open(path)?;
    settle(&connection)?;
    Ok(connection)
}

/// How every connection works.
fn settle(connection: &Connection) -> Result<()> {
    connection.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))?;
    connection.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.set_prepared_statement_cache_capacity(64);
    Ok(())
}

/// A workspace from before the message index gets one, once.
fn fill_message_index(connection: &Connection) -> Result<()> {
    if connection.query_row("SELECT value FROM kv WHERE key = '__messages_fts_v1'", [], |row| row.get::<_, String>(0)).optional()?.as_deref() == Some("1") {
        return Ok(());
    }
    let transaction = connection.unchecked_transaction()?;
    transaction.execute_batch("DELETE FROM messages_fts; DELETE FROM messages_fts_doc;")?;
    {
        let mut rows = transaction.prepare("SELECT chat_id, seq, json_extract(data, '$.text') FROM messages WHERE role IN ('user', 'assistant')")?;
        let mut rows = rows.query([])?;
        while let Some(row) = rows.next()? {
            if let Ok(text) = row.get::<_, String>(2)
                && !text.is_empty()
            {
                index_message(&transaction, &row.get::<_, String>(0)?, row.get(1)?, Some(&text))?;
            }
        }
    }
    transaction.execute("INSERT OR REPLACE INTO kv (key, value) VALUES ('__messages_fts_v1', '1')", [])?;
    transaction.commit()
}

/// Puts one message's words in the search index, or takes them out.
pub fn index_message(connection: &Connection, chat: &str, seq: i64, text: Option<&str>) -> Result<()> {
    let known: Option<i64> = connection
        .prepare_cached("SELECT doc_id FROM messages_fts_doc WHERE chat_id = ?1 AND seq = ?2")?
        .query_row((chat, seq), |row| row.get(0))
        .optional()?;
    if let Some(known) = known {
        connection.prepare_cached("DELETE FROM messages_fts WHERE rowid = ?1")?.execute([known])?;
    }
    match text {
        Some(text) => {
            let doc = match known {
                Some(known) => known,
                None => connection.prepare_cached("INSERT INTO messages_fts_doc (chat_id, seq) VALUES (?1, ?2)")?.insert((chat, seq))?,
            };
            connection.prepare_cached("INSERT INTO messages_fts (rowid, chat_id, seq, body) VALUES (?1, ?2, ?3, ?4)")?.execute((
                doc,
                chat,
                seq,
                text.to_lowercase(),
            ))?;
        }
        None if known.is_some() => {
            connection.prepare_cached("DELETE FROM messages_fts_doc WHERE chat_id = ?1 AND seq = ?2")?.execute((chat, seq))?;
        }
        None => {}
    }
    Ok(())
}

/// The database and the files beside it are the person's alone.
fn private(path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let mut file = path.as_os_str().to_owned();
        file.push(suffix);
        let _ = bk_base::os::chmod(file, 0o600);
    }
}
