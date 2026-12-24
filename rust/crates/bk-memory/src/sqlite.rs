//! The derived full-text index of memory in the workspace's database (`memory_fts` and
//! `memory_fts_doc`), as `workspace-sqlite.mjs` keeps it. It can be dropped and rebuilt at any time
//! from the files under `memory/`.

use std::sync::LazyLock;

use bk_base::Value;
use bk_state::Store;
use regex::Regex;
use rusqlite::{Connection, OptionalExtension as _, params};

use crate::ground::{FtsDoc, FtsRow, Index};

/// The index of memory in a store.
pub struct StoreIndex<'a>(pub &'a Store);

fn bots_json(doc: &FtsDoc) -> String {
    serde_json::to_string(&doc.bots).unwrap_or_else(|_| "[]".to_owned())
}

fn insert(connection: &Connection, doc: &FtsDoc) -> rusqlite::Result<()> {
    let kind = if doc.kind.is_empty() { "world" } else { &doc.kind };
    let store = if doc.store.is_empty() { "bank" } else { &doc.store };
    let confidence = if doc.confidence.is_finite() { doc.confidence } else { 0.8 };
    connection.execute(
        "INSERT INTO memory_fts_doc (entry_id, store, kind, bot_id, bots_json, sensitivity, confidence, created_at, updated_at, day, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![doc.entry_id, store, kind, doc.bot_id, bots_json(doc), doc.sensitivity, confidence, doc.created_at, doc.updated_at, doc.day, doc.body],
    )?;
    let doc_id = connection.last_insert_rowid();
    connection.execute("INSERT INTO memory_fts (rowid, entry_id, kind, body) VALUES (?, ?, ?, ?)", params![doc_id, doc.entry_id, kind, doc.body])?;
    Ok(())
}

fn delete(connection: &Connection, entry_id: &str) -> rusqlite::Result<bool> {
    let Some(doc_id) = connection.query_row("SELECT doc_id FROM memory_fts_doc WHERE entry_id = ?", [entry_id], |row| row.get::<_, i64>(0)).optional()? else {
        return Ok(false);
    };
    connection.execute("DELETE FROM memory_fts WHERE rowid = ?", [doc_id])?;
    connection.execute("DELETE FROM memory_fts_doc WHERE entry_id = ?", [entry_id])?;
    Ok(true)
}

static PHRASE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""([^"]+)""#).unwrap_or_else(|_| unreachable!("a fixed pattern")));
static NOT_WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}\s]+").unwrap_or_else(|_| unreachable!("a fixed pattern")));
static SPLIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]+").unwrap_or_else(|_| unreachable!("a fixed pattern")));

/// The FTS5 query for a person's words: quoted phrases, then each word of two letters or more as a
/// prefix. Nothing when there is nothing to look for.
pub fn match_query(raw: &str) -> Option<String> {
    let text = bk_base::js::trim(raw);
    if text.is_empty() {
        return None;
    }
    let mut clauses: Vec<String> = Vec::new();
    for found in PHRASE.captures_iter(text) {
        let clean = NOT_WORD.replace_all(&found[1], " ");
        let clean = bk_base::js::trim(&clean);
        if !clean.is_empty() {
            clauses.push(format!("\"{}\"", clean.replace('"', "\"\"")));
        }
    }
    let remainder = PHRASE.replace_all(text, " ");
    for token in SPLIT.split(&remainder).map(bk_base::js::trim).filter(|t| bk_base::js::len(t) >= 2) {
        clauses.push(format!("\"{}\"*", token.replace('"', "\"\"")));
    }
    if clauses.is_empty() { None } else { Some(clauses.join(" ")) }
}

impl Index for StoreIndex<'_> {
    fn rebuild(&self, docs: &[FtsDoc]) -> bool {
        self.0
            .with(|connection| {
                let transaction = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                transaction.execute_batch("DELETE FROM memory_fts; DELETE FROM memory_fts_doc;")?;
                for doc in docs {
                    if doc.entry_id.is_empty() || doc.body.is_empty() {
                        continue;
                    }
                    insert(&transaction, doc)?;
                }
                transaction.commit()
            })
            .is_ok()
    }

    fn upsert(&self, doc: &FtsDoc) -> bool {
        if doc.entry_id.is_empty() {
            return false;
        }
        if doc.body.is_empty() {
            self.delete(&doc.entry_id);
            return false;
        }
        self.0
            .with(|connection| {
                delete(connection, &doc.entry_id)?;
                insert(connection, doc)
            })
            .is_ok()
    }

    fn delete(&self, entry_id: &str) -> bool {
        !entry_id.is_empty() && self.0.with(|connection| delete(connection, entry_id)).unwrap_or(false)
    }

    fn count(&self) -> usize {
        self.0.with(|connection| connection.query_row("SELECT COUNT(*) FROM memory_fts_doc", [], |row| row.get::<_, i64>(0))).map_or(0, |n| n.max(0) as usize)
    }

    fn search(&self, query: &str, limit: usize) -> Option<Vec<FtsRow>> {
        let query = match_query(query)?;
        let cap = limit.clamp(1, 200) as i64;
        self.0
            .with(|connection| {
                let mut statement = connection.prepare(
                    "SELECT d.entry_id, bm25(memory_fts) AS rank FROM memory_fts JOIN memory_fts_doc d ON d.doc_id = memory_fts.rowid WHERE memory_fts MATCH ? ORDER BY rank ASC, d.updated_at DESC LIMIT ?",
                )?;
                let rows = statement.query_map(params![query, cap], |row| Ok(FtsRow { entry_id: row.get(0)?, rank: row.get(1)? }))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            })
            .ok()
    }
}

/// The value of a document's bots, for tests that look at the table.
pub fn bots_of(json: &str) -> Vec<Value> {
    serde_json::from_str::<Vec<Value>>(json).unwrap_or_default()
}
