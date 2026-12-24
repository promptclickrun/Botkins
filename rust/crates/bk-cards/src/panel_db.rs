//! The SQLite database a panel's page may keep (`frames/<id>.db`, at most 16 MiB) and the strict
//! allowlist every statement passes. Follows `desktop/desktop/panel-sqlite.mjs`.
//!
//! Only one statement is run at a time: a read-only `SELECT` or `WITH … SELECT` in `query`, and table
//! DML or table and index DDL in `exec`. Stacked statements, `ATTACH`, `PRAGMA`, `VACUUM`, triggers,
//! views, other schemas and extension loading are refused before SQLite sees them.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use bk_base::json::number;
use bk_base::{Error, Map, Result, Value, js, refuse, time::now_ms};
use parking_lot::Mutex;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags};

use crate::fsx::restrict;
use crate::pattern;

/// The page size every panel database is created with.
pub const PAGE_SIZE: u64 = 4096;
/// The most pages a panel database may have.
pub const MAX_PAGES: u64 = 4096;
/// The size cap: 16 MiB.
pub const MAX_BYTES: u64 = PAGE_SIZE * MAX_PAGES;
/// The longest statement.
pub const MAX_SQL_CHARS: usize = 16 * 1024;
/// The most parameters of a statement.
pub const MAX_PARAMS: usize = 100;
/// The most bytes the parameters of a statement take as JSON.
pub const MAX_PARAM_BYTES: usize = 4 * 1024 * 1024;
/// The most rows a query gives back.
pub const MAX_ROWS: usize = 1000;
/// The most bytes of rows a query gives back.
pub const MAX_RESULT_BYTES: usize = 2 * 1024 * 1024;
/// A write-ahead log bigger than this is folded back into the database.
pub const WAL_CHECKPOINT_BYTES: u64 = 2 * 1024 * 1024;

pattern!(SAFE_FRAME_ID, r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");
pattern!(CAP_ERROR, r"(?i)database or disk is full|SQLITE_FULL|max_page_count");
pattern!(TRAILING_SEMI, r"[;]+\s*$");

const FORBIDDEN_ANYWHERE: [&str; 16] = [
    "ATTACH",
    "DETACH",
    "PRAGMA",
    "VACUUM",
    "REINDEX",
    "LOAD_EXTENSION",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT",
    "RELEASE",
    "EXPLAIN",
    "TRIGGER",
    "VIRTUAL",
    "TEMP",
    "TEMPORARY",
];
const FORBIDDEN_IN_QUERY: [&str; 7] = ["INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "DROP", "ANALYZE"];
const FORBIDDEN_FUNCTIONS: [&str; 5] = ["load_extension", "sqlite_load_extension", "fts3_tokenizer", "zeroblob", "randomblob"];
const FORBIDDEN_WRITE_TARGETS: [&str; 5] = ["sqlite_master", "sqlite_schema", "sqlite_temp_master", "sqlite_temp_schema", "sqlite_sequence"];
const SCHEMA_TARGET_KEYWORDS: [&str; 6] = ["TABLE", "INDEX", "INTO", "UPDATE", "FROM", "JOIN"];
const CONFLICT_ACTIONS: [&str; 5] = ["ABORT", "FAIL", "IGNORE", "REPLACE", "ROLLBACK"];

/// What kind of piece of SQL a token is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A keyword, name or function.
    Word,
    /// A name in quotes or brackets.
    Quoted,
    /// A string or blob literal.
    Str,
    /// `;`
    Semi,
    /// `(`
    LParen,
    /// `)`
    RParen,
    /// A number or an operator.
    Other,
}

impl Kind {
    /// The word the apps use for it.
    pub fn name(self) -> &'static str {
        match self {
            Kind::Word => "word",
            Kind::Quoted => "quoted",
            Kind::Str => "string",
            Kind::Semi => "semi",
            Kind::LParen => "lparen",
            Kind::RParen => "rparen",
            Kind::Other => "other",
        }
    }
}

/// One piece of a statement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Token {
    /// What it is.
    pub kind: Kind,
    /// Its text, without quotes.
    pub value: String,
    /// Its text in capitals (names and operators only).
    pub upper: String,
}

fn token(kind: Kind, value: impl Into<String>, upper: impl Into<String>) -> Token {
    Token { kind, value: value.into(), upper: upper.into() }
}

/// Reads up to the closing `quote` (a doubled one is a quote inside); the position after it.
fn quoted(chars: &[char], mut i: usize, quote: char, doubled: bool) -> Option<(String, usize)> {
    let mut text = String::new();
    while i < chars.len() {
        if chars[i] == quote {
            if doubled && chars.get(i + 1) == Some(&quote) {
                text.push(quote);
                i += 2;
                continue;
            }
            return Some((text, i + 1));
        }
        text.push(chars[i]);
        i += 1;
    }
    None
}

/// `tokenizeSql`: splits a statement, handling quotes, comments and NUL bytes the way SQLite reads
/// them, and refuses what is unterminated.
pub fn tokenize_sql(sql: &str) -> Result<Vec<Token>> {
    if sql.contains('\0') {
        refuse!("SQL statement contains invalid characters.");
    }
    if js::len(sql) > MAX_SQL_CHARS {
        refuse!("SQL statement exceeds {MAX_SQL_CHARS} characters.");
    }
    let chars: Vec<char> = sql.chars().collect();
    let n = chars.len();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < n {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();
        if matches!(ch, ' ' | '\t' | '\n' | '\r' | '\u{c}') {
            i += 1;
        } else if ch == '-' && next == Some('-') {
            i += 2;
            while i < n && chars[i] != '\n' {
                i += 1;
            }
        } else if ch == '/' && next == Some('*') {
            i += 2;
            let mut closed = false;
            while i + 1 < n {
                if chars[i] == '*' && chars[i + 1] == '/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                refuse!("Unterminated SQL block comment.");
            }
        } else if ch == '\'' {
            let Some((text, after)) = quoted(&chars, i + 1, '\'', true) else { refuse!("Unterminated SQL string literal.") };
            tokens.push(token(Kind::Str, text, ""));
            i = after;
        } else if ch == '"' || ch == '`' {
            let Some((ident, after)) = quoted(&chars, i + 1, ch, true) else { refuse!("Unterminated SQL identifier.") };
            let upper = ident.to_uppercase();
            tokens.push(token(Kind::Quoted, ident, upper));
            i = after;
        } else if ch == '[' {
            let Some((ident, after)) = quoted(&chars, i + 1, ']', false) else { refuse!("Unterminated SQL bracket identifier.") };
            let upper = ident.to_uppercase();
            tokens.push(token(Kind::Quoted, ident, upper));
            i = after;
        } else if ch == ';' {
            tokens.push(token(Kind::Semi, ";", ";"));
            i += 1;
        } else if ch == '(' {
            tokens.push(token(Kind::LParen, "(", "("));
            i += 1;
        } else if ch == ')' {
            tokens.push(token(Kind::RParen, ")", ")"));
            i += 1;
        } else if ch.is_ascii_alphabetic() || ch == '_' {
            if (ch == 'x' || ch == 'X') && next == Some('\'') {
                let Some((hex, after)) = quoted(&chars, i + 2, '\'', false) else { refuse!("Unterminated SQL blob literal.") };
                tokens.push(token(Kind::Str, hex, ""));
                i = after;
                continue;
            }
            let start = i;
            i += 1;
            while i < n && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            let upper = word.to_uppercase();
            tokens.push(token(Kind::Word, word, upper));
        } else if ch.is_ascii_digit() {
            let start = i;
            i += 1;
            while i < n && (chars[i].is_ascii_digit() || matches!(chars[i], '.' | 'e' | 'E' | '+' | '-')) {
                i += 1;
            }
            tokens.push(token(Kind::Other, chars[start..i].iter().collect::<String>(), ""));
        } else {
            tokens.push(token(Kind::Other, ch.to_string(), ch.to_string()));
            i += 1;
        }
    }
    Ok(tokens)
}

/// Takes off at most one closing semicolon and refuses any other.
fn single_statement(tokens: Vec<Token>) -> Result<Vec<Token>> {
    if tokens.is_empty() {
        refuse!("SQL statement is empty.");
    }
    let end = if tokens.last().is_some_and(|last| last.kind == Kind::Semi) { tokens.len() - 1 } else { tokens.len() };
    let trimmed: Vec<Token> = tokens.into_iter().take(end).collect();
    if trimmed.is_empty() {
        refuse!("SQL statement is empty.");
    }
    if trimmed.iter().any(|tok| tok.kind == Kind::Semi) {
        refuse!("Stacked SQL statements are not allowed.");
    }
    Ok(trimmed)
}

/// The verb after a `WITH [RECURSIVE] …` prefix, found by skipping the parenthesised bodies.
fn with_main_keyword(tokens: &[Token]) -> Option<&str> {
    let mut depth: usize = 0;
    let mut saw_as = false;
    for tok in tokens.iter().skip(1) {
        match tok.kind {
            Kind::LParen => depth += 1,
            Kind::RParen => depth = depth.saturating_sub(1),
            Kind::Word if depth == 0 => {
                if tok.upper == "AS" {
                    saw_as = true;
                } else if saw_as && matches!(tok.upper.as_str(), "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "REPLACE" | "VALUES") {
                    return Some(&tok.upper);
                }
            }
            _ => {}
        }
    }
    None
}

fn is_name(tok: Option<&Token>) -> bool {
    tok.is_some_and(|tok| matches!(tok.kind, Kind::Word | Kind::Quoted))
}

fn is_dot(tok: Option<&Token>) -> bool {
    tok.is_some_and(|tok| tok.kind == Kind::Other && tok.value == ".")
}

fn is_word(tok: Option<&Token>, upper: &str) -> bool {
    tok.is_some_and(|tok| tok.kind == Kind::Word && tok.upper == upper)
}

/// Refuses the `temp` schema anywhere, and any schema but `main` where a table or index is named.
fn no_forbidden_schema(tokens: &[Token]) -> Result<()> {
    for (i, tok) in tokens.iter().enumerate() {
        let next = tokens.get(i + 1);
        if is_name(Some(tok)) && (tok.upper == "TEMP" || tok.upper == "TEMPORARY") && is_dot(next) {
            refuse!("Accessing the temp schema is not allowed in panel databases.");
        }
        if tok.kind == Kind::Word && SCHEMA_TARGET_KEYWORDS.contains(&tok.upper.as_str()) {
            let mut j = i + 1;
            if is_word(tokens.get(j), "IF") {
                j += 1;
                if is_word(tokens.get(j), "NOT") {
                    j += 1;
                }
                if is_word(tokens.get(j), "EXISTS") {
                    j += 1;
                }
            }
            if tok.upper == "UPDATE" && is_word(tokens.get(j), "OR") {
                j += 1;
                if tokens.get(j).is_some_and(|t| t.kind == Kind::Word && CONFLICT_ACTIONS.contains(&t.upper.as_str())) {
                    j += 1;
                }
            }
            let target = tokens.get(j);
            if is_name(target)
                && is_dot(tokens.get(j + 1))
                && let Some(target) = target.filter(|t| t.upper != "MAIN")
            {
                refuse!("Schema qualifier {} is not allowed in panel databases.", target.value);
            }
        }
    }
    Ok(())
}

/// The statement as it is run: trimmed, without its closing semicolons.
fn clean(sql: &str) -> String {
    TRAILING_SEMI.replace(js::trim(sql), "").into_owned()
}

/// How a statement is run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Read-only.
    Query,
    /// Table writes.
    Exec,
}

/// `validatePanelSql`: the statement to run, or why it may not be.
pub fn validate_panel_sql(sql: &str, mode: Mode) -> Result<String> {
    let tokens = single_statement(tokenize_sql(sql)?)?;
    no_forbidden_schema(&tokens)?;
    for (i, tok) in tokens.iter().enumerate() {
        if tok.kind == Kind::Word && FORBIDDEN_ANYWHERE.contains(&tok.upper.as_str()) {
            refuse!("SQL keyword {} is not allowed in panel databases.", tok.upper);
        }
        if matches!(tok.kind, Kind::Word | Kind::Quoted) && tokens.get(i + 1).is_some_and(|next| next.kind == Kind::LParen) {
            let lower = tok.value.to_lowercase();
            if FORBIDDEN_FUNCTIONS.contains(&lower.as_str()) || lower.starts_with("pragma_") {
                refuse!("SQL function {} is not allowed in panel databases.", tok.value);
            }
        }
    }
    let first = &tokens[0];
    if first.kind != Kind::Word {
        refuse!("SQL statement must begin with an allowed keyword.");
    }
    if mode == Mode::Query {
        if let Some(tok) = tokens.iter().find(|tok| tok.kind == Kind::Word && FORBIDDEN_IN_QUERY.contains(&tok.upper.as_str())) {
            refuse!("SQL keyword {} is not allowed in read-only queries.", tok.upper);
        }
        if first.upper == "SELECT" {
            return Ok(clean(sql));
        }
        if first.upper == "WITH" {
            if with_main_keyword(&tokens) != Some("SELECT") {
                refuse!("WITH queries must execute a read-only SELECT.");
            }
            return Ok(clean(sql));
        }
        refuse!("Only read-only SELECT or WITH queries are allowed in query().");
    }
    if let Some(tok) =
        tokens.iter().find(|tok| matches!(tok.kind, Kind::Word | Kind::Quoted) && FORBIDDEN_WRITE_TARGETS.contains(&tok.value.to_lowercase().as_str()))
    {
        refuse!("Modifying system table {} is not allowed.", tok.value);
    }
    let second = tokens.get(1);
    match first.upper.as_str() {
        "INSERT" | "UPDATE" | "DELETE" => Ok(clean(sql)),
        "CREATE" => {
            let Some(second) = second.filter(|t| t.kind == Kind::Word) else { refuse!("CREATE statements must create a TABLE or INDEX.") };
            if second.upper == "TABLE" || second.upper == "INDEX" || (second.upper == "UNIQUE" && is_word(tokens.get(2), "INDEX")) {
                Ok(clean(sql))
            } else {
                refuse!("Only CREATE TABLE and CREATE [UNIQUE] INDEX are allowed in exec().")
            }
        }
        "ALTER" => {
            if is_word(second, "TABLE") {
                Ok(clean(sql))
            } else {
                refuse!("Only ALTER TABLE is allowed in exec().")
            }
        }
        "DROP" => {
            if is_word(second, "TABLE") || is_word(second, "INDEX") {
                Ok(clean(sql))
            } else {
                refuse!("Only DROP TABLE and DROP INDEX are allowed in exec().")
            }
        }
        verb => refuse!("SQL statement {verb} is not allowed in exec()."),
    }
}

/// One bound value.
#[derive(Clone, Debug, PartialEq)]
pub enum Param {
    /// NULL.
    Null,
    /// Text.
    Text(String),
    /// A number: JavaScript has only doubles, and binds them as such.
    Number(f64),
}

/// A statement's parameters, by place or by name.
#[derive(Clone, Debug, PartialEq)]
pub enum Params {
    /// `?` placeholders, in order.
    Positional(Vec<Param>),
    /// `:name`, `@name` or `$name` placeholders.
    Named(Vec<(String, Param)>),
}

fn scalar(value: &Value, label: &str) -> Result<(Param, Value)> {
    match value {
        Value::Null => Ok((Param::Null, Value::Null)),
        Value::String(text) => Ok((Param::Text(text.clone()), value.clone())),
        Value::Number(n) => Ok((Param::Number(n.as_f64().unwrap_or(0.0)), value.clone())),
        Value::Bool(yes) => Ok((Param::Number(f64::from(u8::from(*yes))), Value::from(u8::from(*yes)))),
        _ => refuse!("Unsupported SQL parameter type for {label}."),
    }
}

/// `normalizeSqlParams`: checks a statement's parameters (a list or an object of scalars). Booleans
/// become 1 and 0. Absent parameters are an empty list.
pub fn normalize_sql_params(params: Option<&Value>) -> Result<Params> {
    let Some(params) = params.filter(|value| !value.is_null()) else { return Ok(Params::Positional(Vec::new())) };
    match params {
        Value::Array(items) => {
            if items.len() > MAX_PARAMS {
                refuse!("Too many SQL parameters (maximum {MAX_PARAMS}).");
            }
            let mut values = Vec::new();
            let mut json = Vec::new();
            for (i, item) in items.iter().enumerate() {
                let (param, shown) = scalar(item, &format!("index {i}"))?;
                values.push(param);
                json.push(shown);
            }
            if js::stringify(&Value::Array(json)).len() > MAX_PARAM_BYTES {
                refuse!("SQL parameters exceed size limit.");
            }
            Ok(Params::Positional(values))
        }
        Value::Object(map) => {
            if map.len() > MAX_PARAMS {
                refuse!("Too many SQL parameters (maximum {MAX_PARAMS}).");
            }
            let mut values = Vec::new();
            let mut json = Map::new();
            for (key, item) in map {
                if matches!(key.as_str(), "__proto__" | "constructor" | "prototype" | "") || js::len(key) > 120 {
                    refuse!("Invalid SQL parameter name.");
                }
                let (param, shown) = scalar(item, key)?;
                values.push((key.clone(), param));
                json.insert(key.clone(), shown);
            }
            if js::stringify(&Value::Object(json)).len() > MAX_PARAM_BYTES {
                refuse!("SQL parameters exceed size limit.");
            }
            Ok(Params::Named(values))
        }
        _ => refuse!("SQL parameters must be an array or object."),
    }
}

/// A column of a result as JSON: blobs as base64, whole numbers without a fraction.
fn to_json(value: ValueRef<'_>) -> Result<Value> {
    Ok(match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => {
            // JavaScript cannot hold it: the host's own driver refuses to read such a column.
            if n.unsigned_abs() > 9_007_199_254_740_991 {
                refuse!("Value is too large to be represented as a JavaScript number: {n}");
            }
            Value::from(n)
        }
        ValueRef::Real(f) => number(f),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => Value::String(base64::engine::general_purpose::STANDARD.encode(bytes)),
    })
}

/// An object as JavaScript builds it from named columns: whole-number names first, in order, then the
/// others as they came; a name met again keeps its first place and takes the last value.
fn row_object(names: &[String], values: Vec<Value>) -> Map {
    let mut seen: Vec<(String, Value)> = Vec::new();
    for (name, value) in names.iter().zip(values) {
        match seen.iter_mut().find(|(known, _)| known == name) {
            Some(slot) => slot.1 = value,
            None => seen.push((name.clone(), value)),
        }
    }
    let index = |name: &str| name.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == name);
    let mut numbered: Vec<(u32, String, Value)> = Vec::new();
    let mut rest = Vec::new();
    for (name, value) in seen {
        match index(&name) {
            Some(n) => numbered.push((n, name, value)),
            None => rest.push((name, value)),
        }
    }
    numbered.sort_by_key(|(n, _, _)| *n);
    numbered.into_iter().map(|(_, name, value)| (name, value)).chain(rest).collect()
}

/// An error of the database itself: JavaScript's carry an `ERR_` code, which a phone is told as a system error.
fn failure(error: rusqlite::Error) -> Error {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => Error::system(message),
        other => Error::system(other.to_string()),
    }
}

fn valid_id(frame_id: &str) -> Result<()> {
    if SAFE_FRAME_ID.is_match(frame_id) { Ok(()) } else { refuse!("Invalid panel frame id.") }
}

fn bind(stmt: &mut rusqlite::Statement<'_>, params: &Params) -> Result<()> {
    let value = |param: &Param| -> rusqlite::types::Value {
        match param {
            Param::Null => rusqlite::types::Value::Null,
            Param::Text(text) => rusqlite::types::Value::Text(text.clone()),
            Param::Number(n) => rusqlite::types::Value::Real(*n),
        }
    };
    match params {
        Params::Positional(values) => {
            for (i, param) in values.iter().enumerate() {
                if i + 1 > stmt.parameter_count() {
                    return Err(Error::system("column index out of range"));
                }
                stmt.raw_bind_parameter(i + 1, value(param)).map_err(failure)?;
            }
        }
        Params::Named(values) => {
            for (key, param) in values {
                // A name may be given with or without its `:`, `@` or `$`.
                let found =
                    (1..=stmt.parameter_count()).find(|&i| stmt.parameter_name(i).is_some_and(|name| name == key || name.get(1..) == Some(key.as_str())));
                let Some(index) = found else { return Err(Error::system(format!("Unknown named parameter '{key}'"))) };
                stmt.raw_bind_parameter(index, value(param)).map_err(failure)?;
            }
        }
    }
    Ok(())
}

/// What `query` gives back.
#[derive(Clone, Debug, PartialEq)]
pub struct QueryResult {
    /// The rows, as objects.
    pub rows: Vec<Map>,
    /// The first row's column names.
    pub columns: Vec<String>,
    /// Whether rows were left out for the limits.
    pub truncated: bool,
}

impl QueryResult {
    /// As the page gets it: `{rows, columns, truncated?}`.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("rows".into(), Value::Array(self.rows.iter().cloned().map(Value::Object).collect()));
        out.insert("columns".into(), Value::Array(self.columns.iter().cloned().map(Value::String).collect()));
        if self.truncated {
            out.insert("truncated".into(), Value::Bool(true));
        }
        Value::Object(out)
    }
}

/// What `exec` gives back.
#[derive(Clone, Debug, PartialEq)]
pub struct ExecResult {
    /// Rows changed by the last write.
    pub changes: i64,
    /// The row id of the last insert.
    pub last_insert_rowid: i64,
}

impl ExecResult {
    /// As the page gets it.
    pub fn to_value(&self) -> Value {
        bk_base::json!({"changes": self.changes, "lastInsertRowid": self.last_insert_rowid})
    }
}

/// The per-panel databases under a folder.
pub struct PanelDb {
    dir: PathBuf,
    max_bytes: u64,
    max_pages: u64,
    handles: Mutex<HashMap<String, Connection>>,
}

impl PanelDb {
    /// Databases kept in `dir` (the frames folder).
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self::with_limit(dir, MAX_BYTES)
    }

    /// With a smaller size cap, for tests. A cap under four pages is the usual one.
    pub fn with_limit(dir: impl Into<PathBuf>, max_bytes: u64) -> Self {
        let max_bytes = if max_bytes >= PAGE_SIZE * 4 { max_bytes } else { MAX_BYTES };
        Self { dir: dir.into(), max_bytes, max_pages: (max_bytes / PAGE_SIZE).max(4), handles: Mutex::new(HashMap::new()) }
    }

    /// Where a panel's database is.
    pub fn db_path(&self, frame_id: &str) -> Result<PathBuf> {
        valid_id(frame_id)?;
        Ok(self.dir.join(format!("{frame_id}.db")))
    }

    /// Whether a connection to the panel's database is open now.
    pub fn is_open(&self, frame_id: &str) -> bool {
        self.handles.lock().contains_key(frame_id)
    }

    /// Whether the panel has a database file.
    pub fn exists(&self, frame_id: &str) -> bool {
        self.db_path(frame_id).is_ok_and(|path| path.exists())
    }

    fn mebibytes(&self) -> u64 {
        (self.max_bytes as f64 / (1024.0 * 1024.0)).round() as u64
    }

    fn connect(&self, path: &Path, flags: OpenFlags) -> Result<Connection> {
        let conn = Connection::open_with_flags(path, flags).map_err(|e| Error::system(e.to_string()))?;
        conn.busy_timeout(Duration::from_millis(3000)).map_err(|e| Error::system(e.to_string()))?;
        Ok(conn)
    }

    fn opened<T>(&self, frame_id: &str, work: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        valid_id(frame_id)?;
        let mut handles = self.handles.lock();
        if !handles.contains_key(frame_id) {
            fs::create_dir_all(&self.dir)?;
            restrict(&self.dir, 0o700);
            let path = self.db_path(frame_id)?;
            let is_new = !path.exists();
            let conn = self.connect(&path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
            if is_new {
                conn.execute_batch(&format!("PRAGMA page_size = {PAGE_SIZE};")).map_err(|e| Error::system(e.to_string()))?;
            }
            let setup = format!(
                "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY; PRAGMA journal_size_limit = {WAL_CHECKPOINT_BYTES}; PRAGMA max_page_count = {};",
                self.max_pages
            );
            conn.execute_batch(&setup).map_err(|e| Error::system(e.to_string()))?;
            restrict(&path, 0o600);
            handles.insert(frame_id.to_owned(), conn);
        }
        match handles.get(frame_id) {
            Some(conn) => work(conn),
            None => refuse!("Invalid panel frame id."),
        }
    }

    /// Makes sure `<id>.db` exists on disk, with its header written.
    pub fn ensure(&self, frame_id: &str) -> Result<PathBuf> {
        self.opened(frame_id, |conn| {
            let pages: i64 = conn.query_row("PRAGMA page_count;", [], |row| row.get(0)).map_err(|e| Error::system(e.to_string()))?;
            if pages == 0 {
                conn.execute_batch("PRAGMA user_version = 1;").map_err(|e| Error::system(e.to_string()))?;
            }
            Ok(())
        })?;
        self.db_path(frame_id)
    }

    /// The size of the database in bytes: its pages, or its file when that is more.
    pub fn size_bytes(&self, frame_id: &str) -> Result<u64> {
        if !self.exists(frame_id) {
            return Ok(0);
        }
        let (pages, size) = self.opened(frame_id, |conn| {
            let pages: i64 = conn.query_row("PRAGMA page_count;", [], |row| row.get(0)).map_err(failure)?;
            let size: i64 = conn.query_row("PRAGMA page_size;", [], |row| row.get(0)).map_err(failure)?;
            Ok((pages.max(0) as u64, size.max(0) as u64))
        })?;
        let disk = fs::metadata(self.db_path(frame_id)?)?.len();
        Ok((pages * size).max(disk))
    }

    /// Runs a read-only statement.
    pub fn query(&self, frame_id: &str, sql: &str, params: Option<&Value>) -> Result<QueryResult> {
        let clean_sql = validate_panel_sql(sql, Mode::Query)?;
        let bound = normalize_sql_params(params)?;
        self.opened(frame_id, |conn| {
            conn.execute_batch("PRAGMA query_only = ON;").map_err(failure)?;
            let result = (|| {
                let mut stmt = conn.prepare(&clean_sql).map_err(failure)?;
                bind(&mut stmt, &bound)?;
                let names: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
                let mut rows = stmt.raw_query();
                let mut out: Vec<Map> = Vec::new();
                let mut columns: Vec<String> = Vec::new();
                let mut total = 2usize;
                let mut truncated = false;
                while let Some(row) = rows.next().map_err(failure)? {
                    if out.len() >= MAX_ROWS {
                        truncated = true;
                        break;
                    }
                    let values = (0..names.len()).map(|i| row.get_ref(i).map_or(Ok(Value::Null), to_json)).collect::<Result<Vec<Value>>>()?;
                    let object = row_object(&names, values);
                    if columns.is_empty() {
                        columns = object.keys().cloned().collect();
                    }
                    let bytes = js::stringify(&Value::Object(object.clone())).len() + 1;
                    if total + bytes > MAX_RESULT_BYTES {
                        truncated = true;
                        break;
                    }
                    total += bytes;
                    out.push(object);
                }
                Ok(QueryResult { rows: out, columns, truncated })
            })();
            let _ = conn.execute_batch("PRAGMA query_only = OFF;");
            result
        })
    }

    /// Runs a write statement, with the size cap held.
    pub fn exec(&self, frame_id: &str, sql: &str, params: Option<&Value>) -> Result<ExecResult> {
        let clean_sql = validate_panel_sql(sql, Mode::Exec)?;
        let bound = normalize_sql_params(params)?;
        let max_pages = self.max_pages;
        let wal = PathBuf::from(format!("{}-wal", self.db_path(frame_id)?.display()));
        let mebibytes = self.mebibytes();
        self.opened(frame_id, |conn| {
            // Held again in case the handle was reopened or restored.
            conn.execute_batch(&format!("PRAGMA max_page_count = {max_pages};")).map_err(failure)?;
            let run: Result<usize> = (|| {
                let mut stmt = conn.prepare(&clean_sql).map_err(failure)?;
                bind(&mut stmt, &bound)?;
                let changes = stmt.raw_execute().map_err(failure)?;
                Ok(changes)
            })();
            match run {
                Ok(_) => {
                    if fs::metadata(&wal).is_ok_and(|meta| meta.len() > WAL_CHECKPOINT_BYTES) {
                        let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE);", [], |_| Ok(()));
                    }
                    let changes = i64::try_from(conn.changes()).unwrap_or(0);
                    Ok(ExecResult { changes, last_insert_rowid: conn.last_insert_rowid() })
                }
                Err(error) => {
                    if CAP_ERROR.is_match(error.message()) {
                        refuse!("Panel database exceeds the {mebibytes} MiB size limit.");
                    }
                    Err(error)
                }
            }
        })
    }

    /// Writes a consistent copy of the database to `dest` (a temp file, then a rename); its size.
    pub fn snapshot_to(&self, frame_id: &str, dest: &Path) -> Result<u64> {
        valid_id(frame_id)?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
            restrict(parent, 0o700);
        }
        let tmp = PathBuf::from(format!("{}.tmp.{}.{}", dest.display(), std::process::id(), now_ms()));
        let _ = fs::remove_file(&tmp);
        let copy = |conn: &Connection| -> Result<u64> {
            let escaped = tmp.display().to_string().replace('\'', "''");
            conn.execute_batch(&format!("VACUUM INTO '{escaped}';")).map_err(failure)?;
            restrict(&tmp, 0o600);
            let bytes = fs::metadata(&tmp)?.len();
            if bytes > self.max_bytes {
                let _ = fs::remove_file(&tmp);
                refuse!("Panel database snapshot exceeds the {} MiB size limit.", self.mebibytes());
            }
            fs::rename(&tmp, dest)?;
            Ok(bytes)
        };
        let held = self.handles.lock();
        let result = match held.get(frame_id) {
            Some(conn) => copy(conn),
            None => {
                // No handle is open: a transient one recovers whatever the log still holds.
                let conn = self.connect(&self.db_path(frame_id)?, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
                copy(&conn)
            }
        };
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }

    /// Checks a snapshot's size and integrity; its size.
    pub fn verify_snapshot(&self, path: &Path) -> Result<u64> {
        if !path.exists() {
            refuse!("Database snapshot is missing.");
        }
        let size = fs::metadata(path)?.len();
        if size == 0 || size > self.max_bytes {
            refuse!("Database snapshot exceeds size limit.");
        }
        let probe =
            Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| Error::system(e.to_string()))?;
        probe.busy_timeout(Duration::from_millis(2000)).map_err(|e| Error::system(e.to_string()))?;
        let check: Option<String> = probe.query_row("PRAGMA quick_check(1);", [], |row| row.get(0)).ok();
        if check.as_deref() != Some("ok") {
            refuse!("Database snapshot failed integrity check.");
        }
        Ok(size)
    }

    /// Replaces the database with a verified snapshot, all at once.
    pub fn restore_from(&self, frame_id: &str, snapshot: &Path) -> Result<()> {
        valid_id(frame_id)?;
        self.verify_snapshot(snapshot)?;
        self.close(frame_id);
        fs::create_dir_all(&self.dir)?;
        restrict(&self.dir, 0o700);
        let target = self.db_path(frame_id)?;
        let tmp = PathBuf::from(format!("{}.restore.{}.{}", target.display(), std::process::id(), now_ms()));
        let moved = (|| -> Result<()> {
            fs::copy(snapshot, &tmp)?;
            restrict(&tmp, 0o600);
            let _ = fs::remove_file(format!("{}-wal", target.display()));
            let _ = fs::remove_file(format!("{}-shm", target.display()));
            fs::rename(&tmp, &target)?;
            Ok(())
        })();
        if moved.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        moved?;
        // Opened again at once, so WAL mode and the size cap hold.
        self.opened(frame_id, |_| Ok(()))
    }

    /// A bounded read-only dump of the user tables, for a static export.
    pub fn read_static_tables(&self, frame_id: &str, max_tables: usize, max_rows: usize, max_total: usize) -> Result<Map> {
        if !self.exists(frame_id) {
            return Ok(Map::new());
        }
        self.opened(frame_id, |conn| {
            conn.execute_batch("PRAGMA query_only = ON;").map_err(failure)?;
            let result = (|| {
                let names: Vec<String> = {
                    let mut stmt =
                        conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;").map_err(failure)?;
                    let rows = stmt.query_map([], |row| row.get::<_, String>(0)).map_err(failure)?;
                    rows.filter_map(std::result::Result::ok).take(max_tables).collect()
                };
                let mut out = Map::new();
                let mut used = 2usize;
                for name in names {
                    if name.is_empty() || name.starts_with("sqlite_") {
                        continue;
                    }
                    let quoted = format!("\"{}\"", name.replace('"', "\"\""));
                    let mut stmt = conn.prepare(&format!("SELECT * FROM {quoted} LIMIT {};", max_rows + 1)).map_err(failure)?;
                    let columns: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
                    let mut rows = stmt.raw_query();
                    let mut kept: Vec<Map> = Vec::new();
                    let mut truncated = false;
                    while let Some(row) = rows.next().map_err(failure)? {
                        if kept.len() >= max_rows {
                            truncated = true;
                            break;
                        }
                        let object =
                            row_object(&columns, (0..columns.len()).map(|i| row.get_ref(i).map_or(Ok(Value::Null), to_json)).collect::<Result<Vec<Value>>>()?);
                        let bytes = js::stringify(&Value::Object(object.clone())).len() + 2;
                        if used + bytes > max_total {
                            truncated = true;
                            break;
                        }
                        used += bytes;
                        kept.push(object);
                    }
                    let mut entry = Map::new();
                    entry.insert("columns".into(), Value::Array(kept.first().map(|row| row.keys().cloned().map(Value::String).collect()).unwrap_or_default()));
                    entry.insert("rows".into(), Value::Array(kept.into_iter().map(Value::Object).collect()));
                    if truncated {
                        entry.insert("truncated".into(), Value::Bool(true));
                    }
                    out.insert(name, Value::Object(entry));
                }
                Ok(out)
            })();
            let _ = conn.execute_batch("PRAGMA query_only = OFF;");
            result
        })
    }

    /// Folds the write-ahead log into the database before a backup. A database nobody has opened
    /// is looked at only when a log is on disk. Nothing to do gives zeros.
    pub fn checkpoint(&self, frame_id: &str, require_complete: bool) -> Result<(i64, i64, i64)> {
        if !self.exists(frame_id) {
            return Ok((0, 0, 0));
        }
        let path = self.db_path(frame_id)?;
        let held = self.handles.lock();
        let has_wal = PathBuf::from(format!("{}-wal", path.display())).exists();
        if !held.contains_key(frame_id) && !has_wal {
            return Ok((0, 0, 0));
        }
        let run = |conn: &Connection| -> Result<(i64, i64, i64)> {
            let row = conn
                .query_row("PRAGMA wal_checkpoint(TRUNCATE);", [], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)))
                .unwrap_or((0, 0, 0));
            if require_complete && row.0 != 0 {
                refuse!("Panel database WAL checkpoint could not complete because the database is busy.");
            }
            Ok(row)
        };
        match held.get(frame_id) {
            Some(conn) => run(conn),
            None => run(&self.connect(&path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?),
        }
    }

    /// Folds the log of every database, open or not.
    pub fn checkpoint_all(&self, require_complete: bool) -> Result<()> {
        let mut ids: HashSet<String> = self.handles.lock().keys().cloned().collect();
        if let Ok(entries) = fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if let Some(id) = name.strip_suffix(".db").filter(|id| SAFE_FRAME_ID.is_match(id)) {
                    ids.insert(id.to_owned());
                }
            }
        }
        for id in ids {
            self.checkpoint(&id, require_complete)?;
        }
        Ok(())
    }

    /// Closes one open database cleanly.
    pub fn close(&self, frame_id: &str) {
        let removed = self.handles.lock().remove(frame_id);
        if let Some(conn) = removed {
            let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE);", [], |_| Ok(()));
            let _ = conn.close();
        }
    }

    /// Closes every open database.
    pub fn close_all(&self) {
        let ids: Vec<String> = self.handles.lock().keys().cloned().collect();
        for id in ids {
            self.close(&id);
        }
    }

    /// Closes the database and deletes its files.
    pub fn remove(&self, frame_id: &str) {
        if valid_id(frame_id).is_err() {
            return;
        }
        self.close(frame_id);
        if let Ok(base) = self.db_path(frame_id) {
            let _ = fs::remove_file(&base);
            let _ = fs::remove_file(format!("{}-wal", base.display()));
            let _ = fs::remove_file(format!("{}-shm", base.display()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::json;

    const ID: &str = "11111111-2222-3333-4444-555555555555";

    #[test]
    fn the_allowlist_refuses_what_it_should() {
        for sql in [
            "select 1; select 2",
            "attach database 'x' as y",
            "pragma user_version",
            "select * from temp.t",
            "select load_extension('x')",
            "with a as (select 1) delete from t",
            "select 'a",
        ] {
            assert!(validate_panel_sql(sql, Mode::Query).is_err(), "{sql}");
        }
        assert_eq!(validate_panel_sql("  select 1; ", Mode::Query), Ok("select 1".to_owned()));
        assert!(validate_panel_sql("create view v as select 1", Mode::Exec).is_err());
        assert!(validate_panel_sql("insert into sqlite_master values (1)", Mode::Exec).is_err());
        assert!(validate_panel_sql("create unique index i on t(a)", Mode::Exec).is_ok());
    }

    #[test]
    fn writes_and_reads_come_back() {
        let dir = tempfile::tempdir().unwrap();
        let db = PanelDb::new(dir.path());
        db.ensure(ID).unwrap();
        db.exec(ID, "create table t (a integer, b text)", None).unwrap();
        let done = db.exec(ID, "insert into t values (?, :b)", Some(&json!([1, "x"]))).map(|r| r.changes);
        assert_eq!(done, Ok(1));
        let out = db.query(ID, "select b, a from t order by a", None).unwrap();
        assert_eq!(out.to_value(), json!({"rows": [{"b": "x", "a": 1}], "columns": ["b", "a"]}));
        let named = db.exec(ID, "insert into t values (:a, :b)", Some(&json!({"a": 2, "b": "y"}))).unwrap();
        assert_eq!(named.last_insert_rowid, 2);
        assert!(db.query(ID, "select 1", Some(&json!("x"))).is_err());
    }

    #[test]
    fn the_size_cap_holds() {
        let dir = tempfile::tempdir().unwrap();
        let db = PanelDb::with_limit(dir.path(), PAGE_SIZE * 8);
        db.exec(ID, "create table t (a text)", None).unwrap();
        let big = "x".repeat(2000);
        let mut error = None;
        for _ in 0..40 {
            if let Err(e) = db.exec(ID, "insert into t values (?)", Some(&json!([big]))) {
                error = Some(e);
                break;
            }
        }
        assert_eq!(error.map(|e| e.message().to_owned()), Some("Panel database exceeds the 0 MiB size limit.".to_owned()));
    }

    #[test]
    fn snapshots_restore() {
        let dir = tempfile::tempdir().unwrap();
        let db = PanelDb::new(dir.path());
        db.exec(ID, "create table t (a)", None).unwrap();
        db.exec(ID, "insert into t values (1)", None).unwrap();
        let snap = dir.path().join("snap/db.sqlite");
        assert!(db.snapshot_to(ID, &snap).unwrap() > 0);
        db.exec(ID, "insert into t values (2)", None).unwrap();
        db.restore_from(ID, &snap).unwrap();
        assert_eq!(db.query(ID, "select count(*) as n from t", None).unwrap().rows[0]["n"], json!(1));
        assert_eq!(db.read_static_tables(ID, 20, 250, 512 * 1024).unwrap()["t"]["columns"], json!(["a"]));
    }

    #[test]
    fn columns_are_ordered_as_javascript_objects_are() {
        let dir = tempfile::tempdir().unwrap();
        let db = PanelDb::new(dir.path());
        let out = db.query(ID, "select 2 as a, 1", None).unwrap();
        assert_eq!(out.columns, ["1", "a"]);
    }
}
