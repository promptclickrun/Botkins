//! A row of the `cache_windows` table.

use bk_base::{Json, Map, Value};

/// A request, or a break of the prefix.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum EventKind {
    #[default]
    Request,
    Break,
}

impl EventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Request => "request",
            Self::Break => "break",
        }
    }
}

/// The main prompt of a chat, or a helper's.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Scope {
    #[default]
    Main,
    Aux,
}

impl Scope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Main => "main",
            Self::Aux => "aux",
        }
    }
}

/// One model request, or one prefix-breaking event, with no prompt text.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CacheRow {
    pub chat_id: String,
    pub session_id: Option<String>,
    pub run_id: String,
    pub provider: String,
    pub model: String,
    pub harness: Option<String>,
    pub at: i64,
    pub ttl_requested_ms: Option<i64>,
    pub ttl_observed: Option<String>,
    pub write_tokens: i64,
    pub write_1h_tokens: i64,
    pub read_tokens: i64,
    pub input_tokens: i64,
    pub expires_at: Option<i64>,
    pub event_kind: EventKind,
    pub break_reason: Option<String>,
    pub cold_miss: bool,
    pub ttl_mismatch: bool,
    pub estimated: bool,
    pub tool_set_hash: Option<String>,
    pub scope: Scope,
}

impl CacheRow {
    /// The row as SQLite keeps it: its column names, flags as 0 and 1.
    pub fn to_json(&self) -> Value {
        let text = |value: &Option<String>| value.as_deref().map_or(Value::Null, Value::from);
        let flag = |value: bool| Value::from(i64::from(value));
        let mut out = Map::new();
        out.insert("chat_id".into(), self.chat_id.as_str().into());
        out.insert("session_id".into(), text(&self.session_id));
        out.insert("run_id".into(), self.run_id.as_str().into());
        out.insert("provider".into(), self.provider.as_str().into());
        out.insert("model".into(), self.model.as_str().into());
        out.insert("harness".into(), text(&self.harness));
        out.insert("at".into(), self.at.into());
        out.insert("ttl_requested_ms".into(), self.ttl_requested_ms.map_or(Value::Null, Value::from));
        out.insert("ttl_observed".into(), text(&self.ttl_observed));
        out.insert("write_tokens".into(), self.write_tokens.into());
        out.insert("write_1h_tokens".into(), self.write_1h_tokens.into());
        out.insert("read_tokens".into(), self.read_tokens.into());
        out.insert("input_tokens".into(), self.input_tokens.into());
        out.insert("expires_at".into(), self.expires_at.map_or(Value::Null, Value::from));
        out.insert("event_kind".into(), self.event_kind.as_str().into());
        out.insert("break_reason".into(), text(&self.break_reason));
        out.insert("cold_miss".into(), flag(self.cold_miss));
        out.insert("ttl_mismatch".into(), flag(self.ttl_mismatch));
        out.insert("estimated".into(), flag(self.estimated));
        out.insert("tool_set_hash".into(), text(&self.tool_set_hash));
        out.insert("scope".into(), self.scope.as_str().into());
        Value::Object(out)
    }

    /// A row from its SQLite shape. A missing or odd column is what SQLite's own defaults would give.
    pub fn from_json(row: &Value) -> Self {
        let text = |key: &str| row.text(key).map(str::to_owned);
        let number = |key: &str| row.whole(key).unwrap_or(0);
        let flag = |key: &str| row.number(key).is_some_and(|n| n != 0.0) || row.yes(key);
        Self {
            chat_id: text("chat_id").unwrap_or_default(),
            session_id: text("session_id"),
            run_id: text("run_id").unwrap_or_default(),
            provider: text("provider").unwrap_or_default(),
            model: text("model").unwrap_or_default(),
            harness: text("harness"),
            at: number("at"),
            ttl_requested_ms: row.whole("ttl_requested_ms"),
            ttl_observed: text("ttl_observed"),
            write_tokens: number("write_tokens"),
            write_1h_tokens: number("write_1h_tokens"),
            read_tokens: number("read_tokens"),
            input_tokens: number("input_tokens"),
            expires_at: row.whole("expires_at"),
            event_kind: if row.text("event_kind") == Some("break") { EventKind::Break } else { EventKind::Request },
            break_reason: text("break_reason"),
            cold_miss: flag("cold_miss"),
            ttl_mismatch: flag("ttl_mismatch"),
            estimated: flag("estimated"),
            tool_set_hash: text("tool_set_hash"),
            scope: if row.text("scope") == Some("aux") { Scope::Aux } else { Scope::Main },
        }
    }
}
