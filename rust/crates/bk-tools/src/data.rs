//! What the workspace database keeps of tools: the catalog and its search index, each bot's policy,
//! the scopes of routines and Spaces, and how often a bot used each tool.
//!
//! Follows the tool parts of desktop/desktop/workspace-sqlite.mjs (same tables, same statements,
//! same row order).

use std::{collections::HashSet, sync::Arc};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_state::Store;
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

use crate::search::CatalogIndex;
use std::sync::LazyLock;

/// The tool tables of one workspace.
#[derive(Clone)]
pub struct Data {
    store: Arc<Store>,
}

static NAME_SEPARATORS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[_./-]+").expect("a fixed pattern"));
static PARAM_SEPARATORS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[_-]+").expect("a fixed pattern"));

/// A row of `tool_catalog`.
#[derive(Clone, Debug, PartialEq)]
pub struct CatalogRow {
    pub name: String,
    pub family: String,
    pub short_description: String,
    pub full_definition_json: String,
    pub hash: String,
    pub updated_at: i64,
}

impl CatalogRow {
    /// The row as JSON, with the column names.
    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "family": self.family,
            "short_description": self.short_description,
            "full_definition_json": self.full_definition_json,
            "hash": self.hash,
            "updated_at": self.updated_at,
        })
    }

    /// A row from an entry made by [`crate::summary::build_catalog_entry`], stamped `now` when it has no time.
    pub fn from_json(entry: &Value, now: i64) -> Option<Self> {
        let name = entry.text("name").filter(|name| !name.is_empty())?;
        let text = |key: &str| entry.text(key).unwrap_or_default().to_owned();
        Some(Self {
            name: name.to_owned(),
            family: text("family"),
            short_description: text("short_description"),
            full_definition_json: text("full_definition_json"),
            hash: text("hash"),
            updated_at: entry.number("updated_at").filter(|at| at.is_finite()).map_or(now, |at| at as i64),
        })
    }
}

/// The text a catalog row is searched by: its name (also with the separators opened up), family,
/// short description, full description, and each parameter's name and first words.
pub fn catalog_search_text(name: &str, family: &str, short_description: &str, full_definition_json: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !name.is_empty() {
        parts.push(name.to_owned());
        parts.push(NAME_SEPARATORS.replace_all(name, " ").into_owned());
    }
    if !family.is_empty() {
        parts.push(family.to_owned());
    }
    if !short_description.is_empty() {
        parts.push(short_description.to_owned());
    }
    if let Ok(definition) =
        serde_json::from_str::<Value>(full_definition_json).map_err(drop).and_then(|value| if full_definition_json.is_empty() { Err(()) } else { Ok(value) })
    {
        if let Some(description) = definition.text("description") {
            parts.push(description.to_owned());
        }
        if let Some(props) = definition.at("parameters").at("properties").as_object() {
            for (key, value) in props {
                parts.push(key.clone());
                parts.push(PARAM_SEPARATORS.replace_all(key, " ").into_owned());
                if let Some(description) = value.text("description") {
                    parts.push(js::head(description, 200).to_owned());
                }
            }
        }
    }
    parts.join(" ")
}

impl Data {
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }

    #[track_caller]
    fn run<T>(&self, work: impl FnOnce(&mut Connection) -> rusqlite::Result<T>) -> Result<T> {
        self.store.with(work)
    }

    /// For what only reads: a turn's tools are chosen while the state is held.
    #[track_caller]
    fn look<T>(&self, work: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T> {
        self.store.look(work)
    }

    // ── catalog ─────────────────────────────────────────────────────────────────────────────────

    /// Whether full-text search over the catalog is there.
    pub fn has_fts(&self) -> bool {
        self.look(|db| db.query_row("SELECT 1 FROM sqlite_master WHERE name = 'tool_catalog_fts'", [], |_| Ok(())).optional().map(|row| row.is_some()))
            .unwrap_or(false)
    }

    /// The version the catalog was last built for.
    pub fn catalog_version(&self) -> Option<String> {
        self.look(|db| db.query_row("SELECT value FROM kv WHERE key = '__tool_catalog_version'", [], |row| row.get::<_, String>(0)).optional()).ok().flatten()
    }

    fn row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CatalogRow> {
        Ok(CatalogRow {
            name: row.get(0)?,
            family: row.get(1)?,
            short_description: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
            full_definition_json: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
            hash: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
            updated_at: row.get::<_, Option<i64>>(5)?.unwrap_or(0),
        })
    }

    /// Every catalog row, by family and name.
    pub fn catalog(&self) -> Vec<CatalogRow> {
        self.look(|db| {
            let mut statement =
                db.prepare_cached("SELECT name, family, short_description, full_definition_json, hash, updated_at FROM tool_catalog ORDER BY family, name")?;
            statement.query_map([], Self::row)?.collect()
        })
        .unwrap_or_default()
    }

    /// One catalog row.
    pub fn catalog_entry(&self, name: &str) -> Option<CatalogRow> {
        if name.is_empty() {
            return None;
        }
        self.look(|db| {
            db.query_row("SELECT name, family, short_description, full_definition_json, hash, updated_at FROM tool_catalog WHERE name = ?", [name], Self::row)
                .optional()
        })
        .ok()
        .flatten()
    }

    /// Makes the catalog match the live tools: rows that did not change keep their time, new and
    /// changed ones are written with their index entry, the rest go. Records the version.
    pub fn rebuild_catalog(&self, entries: &[CatalogRow], version: Option<&str>) -> Result<Value> {
        let fts = self.has_fts();
        self.run(|db| {
            let existing: Vec<CatalogRow> = {
                let mut statement = db
                    .prepare_cached("SELECT name, family, short_description, full_definition_json, hash, updated_at FROM tool_catalog ORDER BY family, name")?;
                statement.query_map([], Self::row)?.collect::<rusqlite::Result<_>>()?
            };
            let by_name: std::collections::HashMap<&str, &CatalogRow> = existing.iter().map(|row| (row.name.as_str(), row)).collect();
            let backfill = fts && db.query_row("SELECT COUNT(*) FROM tool_catalog_fts", [], |row| row.get::<_, i64>(0))? as usize != existing.len();
            let (mut added, mut updated, mut removed, mut unchanged) = (0, 0, 0, 0);
            let mut seen: HashSet<&str> = HashSet::new();
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for entry in entries {
                if entry.name.is_empty() || !seen.insert(entry.name.as_str()) {
                    continue;
                }
                let prev = by_name.get(entry.name.as_str());
                let same = prev.is_some_and(|prev| prev.hash == entry.hash && prev.family == entry.family);
                if same && !backfill {
                    unchanged += 1;
                    continue;
                }
                tx.execute(
                    "INSERT INTO tool_catalog (name, family, short_description, full_definition_json, hash, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?)
                     ON CONFLICT(name) DO UPDATE SET
                       family = excluded.family,
                       short_description = excluded.short_description,
                       full_definition_json = excluded.full_definition_json,
                       hash = excluded.hash,
                       updated_at = excluded.updated_at",
                    params![entry.name, entry.family, entry.short_description, entry.full_definition_json, entry.hash, entry.updated_at],
                )?;
                if fts {
                    tx.execute("DELETE FROM tool_catalog_fts WHERE name = ?", [&entry.name])?;
                    tx.execute(
                        "INSERT INTO tool_catalog_fts (name, family, short_description, search_text) VALUES (?, ?, ?, ?)",
                        params![
                            entry.name,
                            entry.family,
                            entry.short_description,
                            catalog_search_text(&entry.name, &entry.family, &entry.short_description, &entry.full_definition_json)
                        ],
                    )?;
                }
                if same {
                    unchanged += 1;
                } else if prev.is_some() {
                    updated += 1;
                } else {
                    added += 1;
                }
            }
            for old in &existing {
                if !seen.contains(old.name.as_str()) {
                    tx.execute("DELETE FROM tool_catalog WHERE name = ?", [&old.name])?;
                    if fts {
                        tx.execute("DELETE FROM tool_catalog_fts WHERE name = ?", [&old.name])?;
                    }
                    removed += 1;
                }
            }
            if let Some(version) = version {
                tx.execute("INSERT OR REPLACE INTO kv (key, value) VALUES ('__tool_catalog_version', ?)", [version])?;
            }
            tx.commit()?;
            Ok(json!({"total": seen.len(), "added": added, "updated": updated, "removed": removed, "unchanged": unchanged}))
        })
    }

    /// Fills the search index from the catalog when it is empty (a database an earlier version made).
    pub fn backfill_fts(&self) -> Result<()> {
        if !self.has_fts() {
            return Ok(());
        }
        let rows = self.catalog();
        self.run(|db| {
            if rows.is_empty() || db.query_row("SELECT COUNT(*) FROM tool_catalog_fts", [], |row| row.get::<_, i64>(0))? != 0 {
                return Ok(());
            }
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for row in &rows {
                tx.execute(
                    "INSERT INTO tool_catalog_fts (name, family, short_description, search_text) VALUES (?, ?, ?, ?)",
                    params![
                        row.name,
                        row.family,
                        row.short_description,
                        catalog_search_text(&row.name, &row.family, &row.short_description, &row.full_definition_json)
                    ],
                )?;
            }
            tx.commit()
        })
    }

    /// Full-text search of the catalog: `(name, relevance)` best first. Nothing when it failed.
    pub fn search_fts(&self, query: &str, allowed: Option<&HashSet<String>>, limit: usize) -> Option<Vec<(String, f64)>> {
        if !self.has_fts() {
            return None;
        }
        let lower = query.to_lowercase();
        let tokens: Vec<&str> = lower.split(|c: char| !c.is_ascii_alphanumeric()).filter(|token| !token.is_empty()).collect();
        if tokens.is_empty() {
            return Some(Vec::new());
        }
        let fts_query = tokens.iter().map(|token| format!("\"{}\"*", token.replace('"', ""))).collect::<Vec<_>>().join(" OR ");
        let cap = limit.clamp(1, 200);
        self.look(|db| {
            let mut statement = db.prepare_cached(
                "SELECT name, family, short_description, bm25(tool_catalog_fts, 4.0, 2.0, 2.0, 1.0) AS score
                 FROM tool_catalog_fts
                 WHERE tool_catalog_fts MATCH ?
                 ORDER BY score ASC, name ASC
                 LIMIT ?",
            )?;
            let rows = statement.query_map(params![fts_query, (cap * 4).max(64) as i64], |row| Ok((row.get::<_, String>(0)?, row.get::<_, f64>(3)?)))?;
            let mut out = Vec::new();
            for row in rows {
                let (name, raw) = row?;
                if allowed.is_some_and(|allowed| !allowed.contains(&name)) {
                    continue;
                }
                out.push((name, if raw.is_finite() { -raw } else { 0.0 }));
                if out.len() >= cap {
                    break;
                }
            }
            Ok(out)
        })
        .ok()
    }

    // ── bot policy ──────────────────────────────────────────────────────────────────────────────

    fn policy_rows(&self, bot: Option<&str>) -> Vec<(String, String, String, String)> {
        self.look(|db| {
            let (sql, args): (&str, Vec<&str>) = match bot {
                Some(bot) => ("SELECT bot_id, scope, target, setting FROM bot_tool_policy WHERE bot_id = ? ORDER BY scope, target", vec![bot]),
                None => ("SELECT bot_id, scope, target, setting FROM bot_tool_policy ORDER BY bot_id, scope, target", Vec::new()),
            };
            let mut statement = db.prepare_cached(sql)?;
            statement.query_map(rusqlite::params_from_iter(args), |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?.collect()
        })
        .unwrap_or_default()
    }

    /// `{ families, tools }` a bot saved.
    pub fn bot_policy(&self, bot: &str) -> Value {
        let mut out = json!({"families": {}, "tools": {}});
        if bot.is_empty() {
            return out;
        }
        for (_, scope, target, setting) in self.policy_rows(Some(bot)) {
            match scope.as_str() {
                "family" => out["families"][target.as_str()] = setting.into(),
                "tool" => out["tools"][target.as_str()] = setting.into(),
                _ => {}
            }
        }
        out
    }

    /// Every bot's `{ families, tools }`, by bot.
    pub fn all_bot_policies(&self) -> Map {
        let mut out = Map::new();
        for (bot, scope, target, setting) in self.policy_rows(None) {
            let entry = out.entry(bot).or_insert_with(|| json!({"families": {}, "tools": {}}));
            match scope.as_str() {
                "family" => entry["families"][target.as_str()] = setting.into(),
                "tool" => entry["tools"][target.as_str()] = setting.into(),
                _ => {}
            }
        }
        out
    }

    /// Sets one row of a bot's policy, or clears it when there is no setting.
    pub fn set_bot_policy(&self, bot: &str, scope: &str, target: &str, setting: Option<&str>) -> Result<()> {
        if bot.is_empty() || target.is_empty() {
            return Ok(());
        }
        if scope != "family" && scope != "tool" {
            return Err(Error::new(format!("Invalid tool policy scope: {scope}")));
        }
        self.run(|db| match setting {
            None => db.execute("DELETE FROM bot_tool_policy WHERE bot_id = ? AND scope = ? AND target = ?", params![bot, scope, target]),
            Some(setting) => db.execute(
                "INSERT INTO bot_tool_policy (bot_id, scope, target, setting) VALUES (?, ?, ?, ?)
                 ON CONFLICT(bot_id, scope, target) DO UPDATE SET setting = excluded.setting",
                params![bot, scope, target, setting],
            ),
        })
        .map(drop)
    }

    /// A deleted bot's policy and usage go.
    pub fn delete_bot(&self, bot: &str) -> Result<()> {
        if bot.is_empty() {
            return Ok(());
        }
        self.run(|db| {
            db.execute("DELETE FROM bot_tool_policy WHERE bot_id = ?", [bot])?;
            db.execute("DELETE FROM tool_usage WHERE bot_id = ?", [bot]).map(drop)
        })
    }

    /// A cloned bot has the policy of the bot it was cloned from.
    pub fn copy_bot(&self, from: &str, to: &str) -> Result<()> {
        if from.is_empty() || to.is_empty() {
            return Ok(());
        }
        let rows = self.policy_rows(Some(from));
        if rows.is_empty() {
            return Ok(());
        }
        self.run(|db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for (_, scope, target, setting) in &rows {
                tx.execute(
                    "INSERT INTO bot_tool_policy (bot_id, scope, target, setting) VALUES (?, ?, ?, ?)
                     ON CONFLICT(bot_id, scope, target) DO UPDATE SET setting = excluded.setting",
                    params![to, scope, target, setting],
                )?;
            }
            tx.commit()
        })
    }

    // ── scopes of routines and Spaces ───────────────────────────────────────────────────────────

    /// `{ target: { scope, updatedAt } }` of a routine (`kind` "routine") or a Space ("space").
    pub fn scope_policy(&self, kind: &str, id: &str) -> Value {
        let mut out = Map::new();
        if id.is_empty() || (kind != "routine" && kind != "space") {
            return Value::Object(out);
        }
        let rows: Vec<(String, String, i64)> = self
            .look(|db| {
                let mut statement =
                    db.prepare_cached("SELECT target, level, updated_at FROM scope_tool_policy WHERE scope_kind = ? AND scope_id = ? ORDER BY target")?;
                statement
                    .query_map(params![kind, id], |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, Option<i64>>(2)?.unwrap_or(0))))
                    .and_then(Iterator::collect)
            })
            .unwrap_or_default();
        for (target, level, at) in rows {
            out.insert(target, json!({"scope": level, "updatedAt": at}));
        }
        Value::Object(out)
    }

    /// Every routine's and every Space's scopes: `(routines, spaces)`, each by id.
    pub fn all_scope_policies(&self) -> (Map, Map) {
        let rows: Vec<(String, String, String, String, i64)> = self
            .look(|db| {
                let mut statement =
                    db.prepare_cached("SELECT scope_kind, scope_id, target, level, updated_at FROM scope_tool_policy ORDER BY scope_kind, scope_id, target")?;
                statement
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get::<_, Option<i64>>(4)?.unwrap_or(0))))
                    .and_then(Iterator::collect)
            })
            .unwrap_or_default();
        let (mut routines, mut spaces) = (Map::new(), Map::new());
        for (kind, id, target, level, at) in rows {
            let bucket = match kind.as_str() {
                "routine" => &mut routines,
                "space" => &mut spaces,
                _ => continue,
            };
            bucket.entry(id).or_insert_with(|| Value::Object(Map::new()))[target.as_str()] = json!({"scope": level, "updatedAt": at});
        }
        (routines, spaces)
    }

    /// Sets one scope of a routine or Space, or clears it for `None` and "inherit".
    pub fn set_scope_policy(&self, kind: &str, id: &str, target: &str, level: Option<&str>, at: i64) -> Result<()> {
        if id.is_empty() || target.is_empty() {
            return Ok(());
        }
        if kind != "routine" && kind != "space" {
            return Err(Error::new(format!("Invalid scope kind: {kind}")));
        }
        match level {
            None | Some("inherit") => self
                .run(|db| db.execute("DELETE FROM scope_tool_policy WHERE scope_kind = ? AND scope_id = ? AND target = ?", params![kind, id, target]))
                .map(drop),
            Some(level @ ("off" | "read" | "write")) => self
                .run(|db| {
                    db.execute(
                        "INSERT INTO scope_tool_policy (scope_kind, scope_id, target, level, updated_at) VALUES (?, ?, ?, ?, ?)
                         ON CONFLICT(scope_kind, scope_id, target) DO UPDATE SET level = excluded.level, updated_at = excluded.updated_at",
                        params![kind, id, target, level, at],
                    )
                })
                .map(drop),
            Some(other) => Err(Error::new(format!("Invalid connector scope level: {other}"))),
        }
    }

    /// A deleted routine's or Space's scopes go.
    pub fn delete_scope_policies(&self, kind: &str, id: &str) -> Result<()> {
        if id.is_empty() || (kind != "routine" && kind != "space") {
            return Ok(());
        }
        self.run(|db| db.execute("DELETE FROM scope_tool_policy WHERE scope_kind = ? AND scope_id = ?", params![kind, id])).map(drop)
    }

    // ── usage ───────────────────────────────────────────────────────────────────────────────────

    /// Counts one use of a tool.
    pub fn count_use(&self, bot: &str, tool: &str, at: i64) -> Result<()> {
        if bot.is_empty() || tool.is_empty() {
            return Ok(());
        }
        self.run(|db| {
            db.execute(
                "INSERT INTO tool_usage (bot_id, tool, count, last_used) VALUES (?, ?, 1, ?)
                 ON CONFLICT(bot_id, tool) DO UPDATE SET
                   count = count + 1,
                   last_used = CASE WHEN excluded.last_used > tool_usage.last_used THEN excluded.last_used ELSE tool_usage.last_used END",
                params![bot, tool, at],
            )
        })
        .map(drop)
    }

    /// `{ tool: { count, lastUsed } }` of a bot, the most used first.
    pub fn usage(&self, bot: &str) -> Value {
        let mut out = Map::new();
        if bot.is_empty() {
            return Value::Object(out);
        }
        let rows: Vec<(String, i64, i64)> = self
            .look(|db| {
                let mut statement = db.prepare_cached("SELECT tool, count, last_used FROM tool_usage WHERE bot_id = ? ORDER BY count DESC, tool ASC")?;
                statement
                    .query_map([bot], |row| Ok((row.get(0)?, row.get::<_, Option<i64>>(1)?.unwrap_or(0), row.get::<_, Option<i64>>(2)?.unwrap_or(0))))
                    .and_then(Iterator::collect)
            })
            .unwrap_or_default();
        for (tool, count, last) in rows {
            out.insert(tool, json!({"count": count, "lastUsed": last}));
        }
        Value::Object(out)
    }

    /// Every bot's usage, by bot.
    pub fn all_usage(&self) -> Map {
        let rows: Vec<(String, String, i64, i64)> = self
            .look(|db| {
                let mut statement = db.prepare_cached("SELECT bot_id, tool, count, last_used FROM tool_usage ORDER BY bot_id, count DESC, tool ASC")?;
                statement
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, Option<i64>>(2)?.unwrap_or(0), row.get::<_, Option<i64>>(3)?.unwrap_or(0))))
                    .and_then(Iterator::collect)
            })
            .unwrap_or_default();
        let mut out = Map::new();
        for (bot, tool, count, last) in rows {
            out.entry(bot).or_insert_with(|| Value::Object(Map::new()))[tool.as_str()] = json!({"count": count, "lastUsed": last});
        }
        out
    }
}

impl CatalogIndex for Data {
    fn has_fts(&self) -> bool {
        Data::has_fts(self)
    }

    fn search(&self, query: &str, allowed: &HashSet<String>, limit: usize) -> Option<Vec<(String, f64)>> {
        self.search_fts(query, Some(allowed), limit)
    }

    fn has_entry(&self, name: &str) -> bool {
        self.catalog_entry(name).is_some()
    }
}
