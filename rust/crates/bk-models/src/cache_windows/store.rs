//! Where the rows are kept. The workspace's SQLite is the real one (`workspace-sqlite.mjs`: `cache_windows`);
//! [`MemoryCacheStore`] is what a workspace without SQLite uses, with the same answers.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Mutex,
};

use super::{CacheRow, EventKind, Scope};

/// What one chat did in a range, for Usage.
#[derive(Clone, Debug, Default)]
pub struct WindowTotals {
    pub chat_id: String,
    pub cold_misses: i64,
    pub ttl_mismatch_count: i64,
    pub requests: i64,
    pub breaks: i64,
    /// How many sessions had a 1h to 5m mismatch.
    pub mismatch_sessions: i64,
    /// The newest row in range, when the store says (SQLite doesn't).
    pub latest: Option<CacheRow>,
    /// The provider and model of the newest mismatch.
    pub last_mismatch: Option<(String, String)>,
}

/// The rows of `cache_windows`. Rows are ordered by `at`, then by when they were written; the newest is the last.
pub trait CacheStore {
    /// The newest main-window row of a chat, a request or a break.
    fn latest_main(&self, chat_id: &str) -> Option<CacheRow> {
        self.list(chat_id, usize::MAX).into_iter().find(|row| row.scope != Scope::Aux)
    }

    /// The newest request row of a `(chat, provider, model, scope)` prefix.
    fn latest_prefix(&self, chat_id: &str, provider: &str, model: &str, scope: Scope) -> Option<CacheRow> {
        self.list(chat_id, usize::MAX)
            .into_iter()
            .find(|row| row.event_kind == EventKind::Request && row.scope == scope && row.provider == provider && row.model == model)
    }

    /// The newest main-window break of a chat.
    fn latest_break(&self, chat_id: &str) -> Option<CacheRow> {
        self.list(chat_id, usize::MAX).into_iter().find(|row| row.event_kind == EventKind::Break && row.scope != Scope::Aux)
    }

    /// Whether a 1h to 5m TTL mismatch was already recorded for `(chat, session)`.
    fn has_session_ttl_mismatch(&self, chat_id: &str, session_id: Option<&str>) -> bool;

    /// A session's first mismatch was just found; a store that can't look it up remembers it.
    fn note_session_mismatch(&mut self, _chat_id: &str, _session_id: Option<&str>) {}

    /// Inserts a row, or replaces the one of the same `(chat, at, run)`.
    fn insert(&mut self, row: CacheRow);

    /// The rows of a chat, newest first, at most `limit`.
    fn list(&self, chat_id: &str, limit: usize) -> Vec<CacheRow>;

    /// The rows in `[from, to]`, oldest first.
    fn list_since(&self, from: i64, to: i64) -> Vec<CacheRow>;

    /// One entry per chat for Usage, in the order the chats first appear.
    fn totals(&self, from: i64, to: i64, chat_ids: Option<&HashSet<String>>, harness: Option<&str>) -> Vec<WindowTotals> {
        aggregate_totals(self.list_since(from, to), chat_ids, harness)
    }

    /// The cold misses among a chat's newest 500 rows (helpers' requests take a slot, and never count).
    fn recent_cold_misses(&self, chat_id: &str) -> i64 {
        self.list(chat_id, 500).iter().filter(|row| row.scope != Scope::Aux && row.cold_miss).count() as i64
    }

    /// Deletes the rows older than `cutoff` (the oldest first, at most `limit`). Gives how many.
    fn prune_before(&mut self, cutoff: i64, limit: Option<usize>) -> usize;

    /// A batch of writes is about to start: one commit for all of them, where the store can.
    fn begin_batch(&mut self) {}

    /// The batch is done.
    fn end_batch(&mut self) {}
}

/// Totals per chat from rows oldest first, as the memory store and Usage count them.
pub fn aggregate_totals(rows: Vec<CacheRow>, chat_ids: Option<&HashSet<String>>, harness: Option<&str>) -> Vec<WindowTotals> {
    let mut order: Vec<String> = Vec::new();
    let mut by_chat: HashMap<String, (WindowTotals, BTreeSet<String>)> = HashMap::new();
    for row in rows {
        if row.scope == Scope::Aux || chat_ids.is_some_and(|ids| !ids.contains(&row.chat_id)) {
            continue;
        }
        if harness.is_some_and(|wanted| row.harness.as_deref().is_some_and(|own| !own.is_empty() && own != wanted)) {
            continue;
        }
        let entry = by_chat.entry(row.chat_id.clone()).or_insert_with(|| {
            order.push(row.chat_id.clone());
            (WindowTotals { chat_id: row.chat_id.clone(), ..WindowTotals::default() }, BTreeSet::new())
        });
        if row.event_kind == EventKind::Break {
            entry.0.breaks += 1;
        } else {
            entry.0.requests += 1;
        }
        if row.cold_miss {
            entry.0.cold_misses += 1;
        }
        if row.ttl_mismatch {
            entry.0.ttl_mismatch_count += 1;
            entry.1.insert(row.session_id.clone().unwrap_or_default());
            entry.0.last_mismatch = Some((row.provider.clone(), row.model.clone()));
        }
        entry.0.latest = Some(row);
    }
    order
        .into_iter()
        .filter_map(|chat| by_chat.remove(&chat))
        .map(|(mut totals, sessions)| {
            totals.mismatch_sessions = sessions.len() as i64;
            totals
        })
        .collect()
}

/// The rows in memory: at most 2000 a chat, sorted by time.
#[derive(Debug, Default)]
pub struct MemoryCacheStore {
    chats: Vec<(String, Vec<CacheRow>)>,
    /// Sessions where the 1h-requested, 5m-only-write mismatch was already found.
    flagged: Mutex<HashSet<String>>,
}

const MAX_PER_CHAT: usize = 2000;

impl MemoryCacheStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn rows(&self, chat_id: &str) -> &[CacheRow] {
        self.chats.iter().find(|(id, _)| id == chat_id).map_or(&[], |(_, rows)| rows.as_slice())
    }

    fn key(chat_id: &str, session_id: Option<&str>) -> String {
        format!("{chat_id}\0{}", session_id.unwrap_or(""))
    }
}

impl CacheStore for MemoryCacheStore {
    fn has_session_ttl_mismatch(&self, chat_id: &str, session_id: Option<&str>) -> bool {
        let key = Self::key(chat_id, session_id);
        let mut flagged = self.flagged.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if flagged.contains(&key) {
            return true;
        }
        let wanted = session_id.unwrap_or("");
        let found = self.rows(chat_id).iter().any(|row| row.scope != Scope::Aux && row.session_id.as_deref().unwrap_or("") == wanted && row.ttl_mismatch);
        if found {
            flagged.insert(key);
        }
        found
    }

    fn note_session_mismatch(&mut self, chat_id: &str, session_id: Option<&str>) {
        self.flagged.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(Self::key(chat_id, session_id));
    }

    fn insert(&mut self, row: CacheRow) {
        let at = self.chats.iter().position(|(id, _)| *id == row.chat_id).unwrap_or_else(|| {
            self.chats.push((row.chat_id.clone(), Vec::new()));
            self.chats.len() - 1
        });
        let list = &mut self.chats[at].1;
        match list.iter().position(|each| each.at == row.at && each.run_id == row.run_id) {
            Some(index) => list[index] = row,
            None => list.push(row),
        }
        list.sort_by_key(|each| each.at);
        if list.len() > MAX_PER_CHAT {
            list.drain(..list.len() - MAX_PER_CHAT);
        }
    }

    fn list(&self, chat_id: &str, limit: usize) -> Vec<CacheRow> {
        self.rows(chat_id).iter().rev().take(limit).cloned().collect()
    }

    fn list_since(&self, from: i64, to: i64) -> Vec<CacheRow> {
        let mut out: Vec<CacheRow> = self.chats.iter().flat_map(|(_, rows)| rows.iter()).filter(|row| row.at >= from && row.at <= to).cloned().collect();
        out.sort_by_key(|row| row.at);
        out
    }

    fn prune_before(&mut self, cutoff: i64, _limit: Option<usize>) -> usize {
        let mut removed = 0;
        for (_, rows) in &mut self.chats {
            let before = rows.len();
            rows.retain(|row| row.at >= cutoff);
            removed += before - rows.len();
        }
        self.chats.retain(|(_, rows)| !rows.is_empty());
        removed
    }
}
