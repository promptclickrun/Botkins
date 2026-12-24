//! Owner-managed standing grants, an audit log and per-bot rate limiting for the use of saved
//! credentials (`desktop/desktop/credential-grants.mjs`).
//!
//! A standing grant is keyed by `(botId, credentialId, destination, operation)`, where the
//! destination is a canonical pinned origin for web and HTTP targets, a pinned command signature for
//! `env_exec`, or an app name for `app_fill`. The levels are `ask` (the default: no grant, the owner
//! is asked each time), `today` (until local midnight), `always` (until revoked) and `deny` (refused
//! without asking, until revoked). Group chats and members never receive a standing grant, and no
//! credential value ever enters a grant or an audit record.
//!
//! A web request's grant covers the whole site (`site:<name>`, kept under [`SITE_OPERATION`]), whichever
//! of [`REQUEST_OPERATIONS`] it is. The grants of older versions, for one origin and one operation,
//! keep working beside it.
//!
//! Inputs and records are JSON values, as the phone and the engine send them: the file keeps what it
//! was given, and a wrong type is answered with the same sentence as before.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
};

use bk_base::{Error, Json, Map, Result, Value, js, json, json::truthy, random_bytes};
use chrono::{Local, NaiveTime, TimeZone};
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::{
    atomic::write_atomic,
    domain::pin_origin,
    managers::{Clock, system_clock},
};

pub const GRANT_LEVELS: [&str; 4] = ["ask", "today", "always", "deny"];
pub const ASK_ONLY_OPERATIONS: [&str; 1] = ["native_fill"];
pub const CREDENTIAL_OPERATIONS: [&str; 9] =
    ["page_fill", "page_fill_submit", "extension_fill", "native_fill", "https_form", "bearer_get", "https_header", "env_exec", "app_fill"];

/// The operations that send a request, which one choice for a site covers together.
pub const REQUEST_OPERATIONS: [&str; 3] = ["https_header", "bearer_get", "https_form"];
/// The operation that a choice for a site is kept under.
pub const SITE_OPERATION: &str = "https_header";

/// The key that a choice for a site is kept under.
pub fn site_destination(name: &str) -> String {
    format!("site:{name}")
}

/// Another tuple of the same bot and credential that also decides about a use.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Also {
    pub destination: String,
    pub operation: String,
    /// Only a "deny" there counts.
    pub deny_only: bool,
}

/// What a person reads for an operation.
pub fn operation_label(operation: &str) -> Option<&'static str> {
    Some(match operation {
        "page_fill" => "Fill browser form",
        "page_fill_submit" => "Fill and submit browser form",
        "extension_fill" => "Fill in Chrome/Edge extension",
        "native_fill" => "Fill native desktop password field",
        "https_form" => "Submit HTTPS form",
        "bearer_get" => "HTTPS GET with Bearer token",
        "https_header" => "HTTPS request with secret header",
        "env_exec" => "Run command with secret in environment",
        "app_fill" => "Fill native app field",
        _ => return None,
    })
}

const MAX_GRANTS: usize = 500;
const MAX_AUDIT: usize = 500;

/// A text with control characters and runs of white space made one space, cut to `max` units.
pub fn safe_text(text: &str, max: usize) -> String {
    let mut out = String::with_capacity(text.len());
    let mut space = false;
    for c in text.chars() {
        let blank = js::is_space(c) || ('\u{0}'..='\u{1f}').contains(&c) || ('\u{7f}'..='\u{9f}').contains(&c);
        if blank {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    js::head(js::trim(&out), max).to_owned()
}

/// `String(value ?? "")`.
pub(crate) fn string_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

fn safe_of(value: &Value, max: usize) -> String {
    safe_text(&string_of(value), max)
}

/// The local time of the end of the day `now` (milliseconds) is in: the next local midnight.
pub fn end_of_local_day(now: i64) -> i64 {
    let Some(local) = Local.timestamp_millis_opt(now).single() else { return now };
    let next = local.date_naive().succ_opt().unwrap_or_else(|| local.date_naive());
    // A midnight that doesn't exist (a clock change at midnight) is the first hour that does.
    (0..4)
        .filter_map(|hour| NaiveTime::from_hms_opt(hour, 0, 0))
        .find_map(|time| Local.from_local_datetime(&next.and_time(time)).earliest())
        .map_or(now, |end| end.timestamp_millis())
}

/// Where a credential may be used, as a key and as a label for a person.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Destination {
    pub key: String,
    pub label: String,
}

fn is_absolute(path: &str) -> bool {
    Path::new(path).is_absolute() || (cfg!(windows) && (path.starts_with('/') || path.starts_with('\\')))
}

fn operation_text(operation: &Value) -> Option<&str> {
    operation.as_str().filter(|operation| CREDENTIAL_OPERATIONS.contains(operation))
}

/// Canonicalizes the pinned destination of a credential operation. Web and HTTP operations pin to
/// the origin (scheme, ASCII host and port). `env_exec` pins to the verified absolute path of the
/// executable, its SHA-256 digest, and its arguments, variable and folder, so neither a changed
/// `PATH` nor a replaced binary can reuse a standing grant. `app_fill` pins to `app:<name>`.
pub fn normalize_destination(operation: &Value, destination: &Value, allow_local_http: bool) -> Result<Destination> {
    let Some(operation) = operation_text(operation) else { return Err(Error::new(format!("Unsupported credential operation: {}", string_of(operation)))) };
    let app_of = |with_pid: bool| -> String {
        match destination {
            Value::String(text) => js::trim(text).to_owned(),
            _ => {
                let named = destination.at("app");
                let text = if !named.is_null() {
                    js::string(named)
                } else if with_pid && truthy(destination.at("pid")) {
                    format!("PID {}", js::string(destination.at("pid")))
                } else {
                    String::new()
                };
                js::trim(&text).to_owned()
            }
        }
    };
    match operation {
        "env_exec" => {
            if !truthy(destination) || !(destination.is_object() || destination.is_array()) {
                return Err(Error::new("env_exec destination must be a verified executable identity ({ resolvedPath, exeSha256 })."));
            }
            let resolved_path = js::trim(&string_of(destination.at("resolvedPath"))).to_owned();
            let exe_sha256 = js::trim(&string_of(destination.at("exeSha256"))).to_lowercase();
            if resolved_path.is_empty() || !is_absolute(&resolved_path) {
                return Err(Error::new("env_exec requires a verified canonical absolute executable path."));
            }
            if exe_sha256.len() != 64 || !exe_sha256.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
                return Err(Error::new("env_exec requires a verified 64-hex SHA-256 executable digest."));
            }
            let args: Vec<String> = destination.at("args").as_array().map(|args| args.iter().map(js::string).collect()).unwrap_or_default();
            let env_var = if truthy(destination.at("envVar")) { js::trim(&js::string(destination.at("envVar"))).to_owned() } else { String::new() };
            let cwd = if truthy(destination.at("cwd")) { js::trim(&js::string(destination.at("cwd"))).to_owned() } else { String::new() };
            let identity = json::json!({ "resolvedPath": resolved_path, "exeSha256": exe_sha256, "args": args, "envVar": env_var, "cwd": cwd });
            let digest: String = Sha256::digest(js::stringify(&identity).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
            let digest = &digest[..16];
            let display_args = if args.is_empty() { String::new() } else { format!(" {}", args.join(" ")) };
            let env_part = if env_var.is_empty() { String::new() } else { format!(" [{env_var}]") };
            Ok(Destination {
                key: format!("exec:{resolved_path}@sha256:{}:{digest}", &exe_sha256[..16]),
                label: safe_text(&format!("{resolved_path}{display_args}{env_part} (sha256:{})", &exe_sha256[..12]), 160),
            })
        }
        "native_fill" => {
            let app = app_of(true);
            if app.is_empty() {
                return Err(Error::new("native_fill requires a verified native application target."));
            }
            let clean = safe_text(&app, 120);
            Ok(Destination { key: format!("native:{}", clean.to_lowercase()), label: clean })
        }
        "app_fill" => {
            let app = app_of(false);
            if app.is_empty() {
                return Err(Error::new("app_fill requires an application name or bundle ID."));
            }
            let clean = safe_text(&app, 120);
            Ok(Destination { key: format!("app:{}", clean.to_lowercase()), label: clean })
        }
        _ => {
            let url = match destination {
                Value::String(text) => text.clone(),
                _ => string_of(destination.at("url")),
            };
            let origin = pin_origin(&url, allow_local_http)
                .ok_or_else(|| Error::new("Destination must be a valid HTTPS origin (no credentials in URL, no non-HTTPS schemes)."))?;
            Ok(Destination { key: origin.clone(), label: origin })
        }
    }
}

fn unwrap_destination(destination: &Value) -> String {
    let raw = match destination.at("key") {
        Value::String(key) if destination.is_object() => key.clone(),
        _ => string_of(destination),
    };
    if raw == "[object Object]" { String::new() } else { raw }
}

fn tuple_key(bot_id: &str, credential_id: &str, destination: &str, operation: &str) -> String {
    js::stringify(&json::json!([bot_id, credential_id, destination, operation]))
}

/// The composite key of a grant tuple (`{ botId, credentialId, destination, operation }`).
pub fn grant_tuple_key(tuple: &Value) -> String {
    tuple_key(
        &string_of(tuple.at("botId")),
        &string_of(tuple.at("credentialId")),
        &unwrap_destination(tuple.at("destination")),
        &string_of(tuple.at("operation")),
    )
}

fn exec_destination() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"^exec:[^\n\r\u2028\u2029]+@sha256:[a-f0-9]{16}:[a-f0-9]{16}$").expect("a fixed pattern"))
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", random_bytes::<6>().iter().map(|byte| format!("{byte:02x}")).collect::<String>())
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

fn system(error: impl std::fmt::Display) -> Error {
    Error::system(error.to_string())
}

/// How the grants are kept.
pub struct GrantsOptions {
    /// The folder of `credential-grants.json`.
    pub dir: Option<PathBuf>,
    /// The file, when it isn't in `dir`. With neither, grants are kept in memory only.
    pub file: Option<PathBuf>,
    pub now: Clock,
    pub rate_window_ms: i64,
    pub max_uses_per_window: usize,
    pub max_failures_per_window: usize,
    /// Called after every change that was written.
    pub on_change: Box<dyn Fn() + Send + Sync>,
}

impl Default for GrantsOptions {
    fn default() -> Self {
        Self {
            dir: None,
            file: None,
            now: system_clock(),
            rate_window_ms: 60_000,
            max_uses_per_window: 20,
            max_failures_per_window: 8,
            on_change: Box::new(|| {}),
        }
    }
}

#[derive(Default)]
struct Bucket {
    uses: Vec<i64>,
    failures: Vec<i64>,
}

/// The file that a choice for a command is for, when it is for the variable `env_var`, whatever the file
/// held then. 0.18.3 kept both only in the words: "<script> with <program>, any arguments [<variable>]",
/// or "<program>, any arguments [<variable>]".
fn file_of<'a>(grant: &'a Value, env_var: &str) -> Option<&'a str> {
    if let (Some(file), Some(variable)) = (grant.text("file"), grant.text("envVar")) {
        return (variable == env_var).then_some(file);
    }
    let words = grant.text("destinationLabel")?.strip_suffix(&format!(", any arguments [{env_var}]"))?;
    match words.rsplit_once(" with ") {
        Some((script, program)) if !program.contains([' ', '/']) => Some(script),
        _ => Some(words),
    }
}

fn is_for(grant: &Value, file: &str, env_var: &str) -> bool {
    file_of(grant, env_var) == Some(file)
}

/// Whether two paths name one file. A disk that takes no account of capitals, or a second name for the
/// file, would otherwise get past a deny.
#[cfg(unix)]
fn same_file(one: &str, other: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    let of = |path: &str| fs::metadata(path).ok().map(|meta| (meta.dev(), meta.ino()));
    of(one).is_some_and(|one| of(other) == Some(one))
}

/// Windows gives a path back with the capitals the disk has.
#[cfg(not(unix))]
fn same_file(one: &str, other: &str) -> bool {
    fs::canonicalize(one).is_ok_and(|one| fs::canonicalize(other).is_ok_and(|other| one == other))
}

/// Whether a choice is this bot's, about a command with this credential.
fn is_command_of(grant: &Value, bot_id: &str, credential_id: &str) -> bool {
    grant.text("operation") == Some("env_exec") && grant.text("botId") == Some(bot_id) && grant.text("credentialId") == Some(credential_id)
}

/// Persistent standing grants, the audit log and the per-bot rate limiter.
pub struct CredentialGrants {
    file: Option<PathBuf>,
    now: Clock,
    rate_window_ms: i64,
    max_uses: usize,
    max_failures: usize,
    on_change: Box<dyn Fn() + Send + Sync>,
    grants: Vec<Value>,
    audit: Vec<Value>,
    buckets: HashMap<String, Bucket>,
}

impl CredentialGrants {
    pub fn new(options: GrantsOptions) -> Self {
        let file = options.file.or_else(|| options.dir.map(|dir| dir.join("credential-grants.json")));
        let mut grants = Self {
            file,
            now: options.now,
            rate_window_ms: options.rate_window_ms,
            max_uses: options.max_uses_per_window,
            max_failures: options.max_failures_per_window,
            on_change: options.on_change,
            grants: Vec::new(),
            audit: Vec::new(),
            buckets: HashMap::new(),
        };
        grants.load();
        grants
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    fn load(&mut self) {
        let Some(file) = self.file.as_deref().filter(|file| file.exists()) else { return };
        // A corrupt or unreadable file fails closed: no standing grants.
        let Some(parsed) = fs::read(file).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()) else { return };
        if parsed.at("grants").is_array() {
            self.grants = parsed
                .list("grants")
                .iter()
                .filter(|grant| {
                    let (operation, level) = (grant.text("operation").unwrap_or_default(), grant.text("level").unwrap_or_default());
                    let destination = grant.text("destination");
                    if grant.text("id").is_none() || grant.text("botId").is_none() || grant.text("credentialId").is_none() || destination.is_none() {
                        return false;
                    }
                    if !CREDENTIAL_OPERATIONS.contains(&operation) || !["today", "always", "deny"].contains(&level) {
                        return false;
                    }
                    // Grants of the older, unverified `env_exec` that weren't bound to a SHA-256 identity are dropped.
                    if operation == "env_exec" && !exec_destination().is_match(destination.unwrap_or_default()) {
                        return false;
                    }
                    // Ask-only operations never honor a persisted allow.
                    !(ASK_ONLY_OPERATIONS.contains(&operation) && level != "deny")
                })
                .take(MAX_GRANTS)
                .cloned()
                .collect();
        }
        if parsed.at("audit").is_array() {
            let kept: Vec<&Value> = parsed.list("audit").iter().filter(|entry| entry.text("id").is_some() && entry.text("outcome").is_some()).collect();
            self.audit = kept[kept.len().saturating_sub(MAX_AUDIT)..].iter().map(|entry| (*entry).clone()).collect();
        }
    }

    fn save(&self) -> Result<()> {
        if let Some(file) = &self.file {
            let body = json::json!({ "version": 1, "grants": self.grants, "audit": self.audit });
            if let Some(parent) = file.parent() {
                fs::create_dir_all(parent).map_err(system)?;
            }
            write_atomic(file, js::stringify_indented(&body, 2).as_bytes()).map_err(system)?;
        }
        (self.on_change)();
        Ok(())
    }

    /// Removes the "today" grants that ran out. Returns whether anything changed.
    pub fn prune_expired(&mut self) -> Result<bool> {
        let now = self.now() as f64;
        let before = self.grants.len();
        self.grants.retain(|grant| grant.text("level") != Some("today") || finite(grant.at("expiresAt")).is_some_and(|expires| expires > now));
        if self.grants.len() == before {
            return Ok(false);
        }
        self.save()?;
        Ok(true)
    }

    fn find_key(&mut self, key: &str) -> Result<Option<Value>> {
        self.prune_expired()?;
        let Some(found) = self.grants.iter().find(|grant| grant_tuple_key(grant) == key) else { return Ok(None) };
        if found.text("level") == Some("today") && finite(found.at("expiresAt")).is_none_or(|expires| expires <= self.now() as f64) {
            return Ok(None);
        }
        Ok(Some(found.clone()))
    }

    /// The standing grant for `(botId, credentialId, destination, operation)`: nothing when the
    /// level is the default "ask", or a "today" grant that ran out.
    pub fn lookup(&mut self, tuple: &Value) -> Result<Option<Value>> {
        self.find_key(&grant_tuple_key(tuple))
    }

    fn lookup_as(&mut self, tuple: &Value, operation: &str) -> Result<Option<Value>> {
        let key = tuple_key(&string_of(tuple.at("botId")), &string_of(tuple.at("credentialId")), &unwrap_destination(tuple.at("destination")), operation);
        self.find_key(&key)
    }

    /// Whether a standing `env_exec` allow exists for this path with another SHA-256 digest (the
    /// binary was replaced).
    pub fn has_prior_exec_grant_with_different_hash(&mut self, input: &Value) -> Result<bool> {
        self.prune_expired()?;
        let (resolved_path, exe_sha256) = (input.at("resolvedPath"), input.at("exeSha256"));
        if !truthy(resolved_path) || !truthy(exe_sha256) {
            return Ok(false);
        }
        let path_prefix = format!("exec:{}@sha256:", js::string(resolved_path));
        let current_prefix = format!("{path_prefix}{}:", js::head(&js::string(exe_sha256).to_lowercase(), 16));
        let (bot_id, credential_id) = (string_of(input.at("botId")), string_of(input.at("credentialId")));
        Ok(self.grants.iter().any(|grant| {
            let destination = grant.text("destination").unwrap_or_default();
            grant.text("operation") == Some("env_exec")
                && matches!(grant.text("level"), Some("always" | "today"))
                && grant.text("botId") == Some(bot_id.as_str())
                && grant.text("credentialId") == Some(credential_id.as_str())
                && destination.starts_with(&path_prefix)
                && !destination.starts_with(&current_prefix)
        }))
    }

    /// Whether a standing grant allows, denies, or leaves to ask for this request. An absent
    /// `isOwnerPrivateChat` counts as true.
    pub fn check(&mut self, request: &Value) -> Result<Value> {
        let owner_private = !request.has("isOwnerPrivateChat") || truthy(request.at("isOwnerPrivateChat"));
        let operation = string_of(request.at("operation"));
        let asking = || json::json!({ "allowed": false, "level": "ask", "grant": null });
        let denial = |grant: Value| json::json!({ "allowed": false, "level": "deny", "grant": grant });
        let standing = |grant: &Value| matches!(grant.text("level"), Some("always" | "today"));
        let accept = |grant: Value| {
            // Group chats, members and ask-only operations never receive a standing allow.
            if !owner_private || ASK_ONLY_OPERATIONS.contains(&operation.as_str()) {
                asking()
            } else {
                json::json!({ "allowed": true, "level": grant.at("level"), "grant": grant })
            }
        };

        let exact = self.lookup(request)?;
        if let Some(exact) = &exact {
            if exact.text("level") == Some("deny") {
                return Ok(denial(exact.clone()));
            }
            if standing(exact) {
                return Ok(accept(exact.clone()));
            }
        }

        // `page_fill` honors `extension_fill` grants (and `page_fill_submit`, which implies it), and
        // `extension_fill` honors `page_fill`. `page_fill_submit` is never allowed by a fill-only
        // grant, though a "deny" on either fill still denies it.
        match operation.as_str() {
            "page_fill" => {
                let legacy = self.lookup_as(request, "extension_fill")?;
                if let Some(legacy) = legacy {
                    if legacy.text("level") == Some("deny") {
                        return Ok(denial(legacy));
                    }
                    if standing(&legacy) {
                        return Ok(accept(legacy));
                    }
                }
                if let Some(submit) = self.lookup_as(request, "page_fill_submit")?.filter(standing) {
                    return Ok(accept(submit));
                }
            }
            "extension_fill" => {
                if let Some(unified) = self.lookup_as(request, "page_fill")? {
                    if unified.text("level") == Some("deny") {
                        return Ok(denial(unified));
                    }
                    if standing(&unified) {
                        return Ok(accept(unified));
                    }
                }
            }
            "page_fill_submit" => {
                for base in ["page_fill", "extension_fill"] {
                    if let Some(denied) = self.lookup_as(request, base)?.filter(|grant| grant.text("level") == Some("deny")) {
                        return Ok(denial(denied));
                    }
                }
            }
            _ => {}
        }
        Ok(asking())
    }

    /// [`Self::check`], with the other tuples that decide about the same use. A deny in any of them
    /// wins over an allow in any other.
    pub fn check_with(&mut self, request: &Value, also: &[Also]) -> Result<Value> {
        let exact = self.check(request)?;
        if exact.text("level") == Some("deny") {
            return Ok(exact);
        }
        let mut allowed = exact.yes("allowed").then(|| exact.clone());
        for other in also {
            let mut tuple = request.as_object().cloned().unwrap_or_default();
            tuple.insert("destination".into(), other.destination.as_str().into());
            tuple.insert("operation".into(), other.operation.as_str().into());
            let found = self.check(&Value::Object(tuple))?;
            if found.text("level") == Some("deny") {
                return Ok(found);
            }
            if allowed.is_none() && !other.deny_only && found.yes("allowed") {
                allowed = Some(found);
            }
        }
        Ok(allowed.unwrap_or(exact))
    }

    /// The saved deny of this bot and credential for running `file` with the value in `env_var`,
    /// whatever the file held when it was saved. The later choice counts: a deny is over once the same
    /// file was allowed after it, or `allowed` was, the choice that allows this very use. Until 0.18.3 a
    /// changed file was asked about again after a deny, so both can be there.
    pub fn denied_file(&mut self, bot_id: &str, credential_id: &str, file: &str, env_var: &str, allowed: &Value) -> Result<Option<Value>> {
        self.prune_expired()?;
        let runs_it =
            |grant: &&Value| is_command_of(grant, bot_id, credential_id) && file_of(grant, env_var).is_some_and(|held| held == file || same_file(held, file));
        let allows = |grant: &&Value| matches!(grant.text("level"), Some("always" | "today"));
        let saved = |grant: &Value| grant.at("updatedAt").as_f64().unwrap_or(0.0);
        let last_allowed = self.grants.iter().filter(allows).filter(runs_it).chain([allowed]).map(saved).fold(0.0, f64::max);
        Ok(self.grants.iter().filter(|grant| grant.text("level") == Some("deny") && saved(grant) >= last_allowed).find(runs_it).cloned())
    }

    /// Whether the file and variable of `input` (a choice about to be saved) have been allowed, and no
    /// allow is for what the file holds now.
    pub fn allowed_other_contents(&mut self, input: &Value) -> Result<bool> {
        self.prune_expired()?;
        let (Some(file), Some(env_var)) = (input.text("file"), input.text("envVar")) else { return Ok(false) };
        let (bot_id, credential_id) = (string_of(input.at("botId")), string_of(input.at("credentialId")));
        let allows = |grant: &&Value| {
            matches!(grant.text("level"), Some("always" | "today")) && is_command_of(grant, &bot_id, &credential_id) && is_for(grant, file, env_var)
        };
        // One that 0.18.3 saved says nothing of the contents, only where it is kept.
        let of_now = |grant: &Value| {
            grant.text("fileSha256").map_or_else(|| grant.text("destination") == input.text("destination"), |held| Some(held) == input.text("fileSha256"))
        };
        let mut allowed = self.grants.iter().filter(allows).peekable();
        Ok(allowed.peek().is_some() && !allowed.any(of_now))
    }

    /// Creates or changes a standing grant. The level "ask" removes the grant of that tuple.
    pub fn set_grant(&mut self, input: &Value) -> Result<Option<Value>> {
        if input.at("isOwnerPrivateChat") == &Value::Bool(false) {
            return Err(Error::new("Standing credential grants are only allowed in a private owner chat."));
        }
        let destination = unwrap_destination(input.at("destination"));
        let operation = input.at("operation");
        let (bot_id, credential_id) = (input.at("botId"), input.at("credentialId"));
        let Some(operation) = operation_text(operation).filter(|_| truthy(bot_id) && truthy(credential_id) && !destination.is_empty()) else {
            return Err(Error::new("A grant requires botId, credentialId, destination, and a valid operation."));
        };
        if operation == "env_exec" && !exec_destination().is_match(&destination) {
            return Err(Error::new("env_exec grants must be bound to a verified executable path and SHA-256 identity."));
        }
        let level = match input.at("level").as_str().filter(|level| GRANT_LEVELS.contains(level)) {
            Some(level) => level,
            // An absent level is JavaScript's `undefined`, which says so in the sentence.
            None => return Err(Error::new(format!("Invalid grant level: {}", input.get("level").map_or_else(|| "undefined".to_owned(), js::string)))),
        };
        if ASK_ONLY_OPERATIONS.contains(&operation) && (level == "today" || level == "always") {
            return Err(Error::new(format!("Standing grants (\"{level}\") are not permitted for {operation}; every {operation} requires owner approval.")));
        }
        self.prune_expired()?;
        let (bot_id, credential_id) = (js::string(bot_id), js::string(credential_id));
        let key = tuple_key(&bot_id, &credential_id, &destination, operation);

        if level == "ask" {
            if let Some(at) = self.grants.iter().position(|grant| grant_tuple_key(grant) == key) {
                self.grants.remove(at);
                self.save()?;
            }
            return Ok(None);
        }

        // A newer choice that differs only in what the file holds replaces the older one. One that 0.18.3
        // saved doesn't say how the file was run, so it stays.
        if let Some(way) = input.text("way") {
            self.grants.retain(|grant| grant_tuple_key(grant) == key || !(is_command_of(grant, &bot_id, &credential_id) && grant.text("way") == Some(way)));
        }
        let at = self.grants.iter().position(|grant| grant_tuple_key(grant) == key);

        let now = self.now();
        let expires =
            if level == "today" { finite(input.at("expiresAt")).map_or_else(|| json::number(end_of_local_day(now) as f64), json::number) } else { Value::Null };
        let before = at.map(|at| &self.grants[at]);
        let kept =
            |key: &str, otherwise: Value| before.map_or(otherwise.clone(), |grant| if grant.at(key).is_null() { otherwise } else { grant.at(key).clone() });
        let named = |key: &str, fallback: &str, max: usize| {
            let given = input.at(key);
            safe_text(&if truthy(given) { js::string(given) } else { fallback.to_owned() }, max)
        };
        let mut next = Map::new();
        next.insert("id".into(), before.map_or_else(|| new_id("cg").into(), |grant| grant.at("id").clone()));
        next.insert("botId".into(), bot_id.clone().into());
        next.insert("botName".into(), named("botName", &bot_id, 80).into());
        next.insert("credentialId".into(), credential_id.clone().into());
        next.insert("credentialName".into(), named("credentialName", &credential_id, 120).into());
        next.insert("source".into(), named("source", "vault", 40).into());
        next.insert("destination".into(), destination.clone().into());
        next.insert("destinationLabel".into(), named("destinationLabel", &destination, 160).into());
        next.insert("operation".into(), operation.into());
        next.insert("level".into(), level.into());
        next.insert("createdAt".into(), before.map_or_else(|| now.into(), |grant| grant.at("createdAt").clone()));
        next.insert("updatedAt".into(), now.into());
        next.insert("expiresAt".into(), expires);
        next.insert("lastUsedAt".into(), kept("lastUsedAt", Value::Null));
        next.insert("useCount".into(), kept("useCount", 0.into()));
        // A change of level from settings says nothing of the file: what was known of it stays.
        for field in ["file", "fileSha256", "envVar", "way"] {
            if let Some(text) = input.text(field).or_else(|| before.and_then(|grant| grant.text(field))) {
                next.insert(field.into(), text.into());
            }
        }
        let next = Value::Object(next);

        match at {
            Some(at) => self.grants[at] = next.clone(),
            None => {
                self.grants.insert(0, next.clone());
                self.grants.truncate(MAX_GRANTS);
            }
        }
        self.save()?;
        Ok(Some(next))
    }

    /// Records that a standing grant was used.
    pub fn touch_grant(&mut self, grant_id: &str) -> Result<()> {
        let now = self.now();
        let Some(found) = self.grants.iter_mut().find(|grant| grant.text("id") == Some(grant_id)) else { return Ok(()) };
        let count = found.at("useCount").as_f64().unwrap_or(0.0) + 1.0;
        let fields = found.as_object_mut().ok_or_else(|| Error::system("A grant isn't an object."))?;
        fields.insert("lastUsedAt".into(), now.into());
        fields.insert("useCount".into(), json::number(count));
        self.save()
    }

    /// Revokes one grant by id (or all of them without one). Returns whether any was removed.
    pub fn revoke(&mut self, grant_id: Option<&str>) -> Result<bool> {
        self.prune_expired()?;
        let Some(grant_id) = grant_id.filter(|id| !id.is_empty()) else {
            let count = self.grants.len();
            self.grants.clear();
            self.save()?;
            return Ok(count > 0);
        };
        let Some(at) = self.grants.iter().position(|grant| grant.text("id") == Some(grant_id)) else { return Ok(false) };
        self.grants.remove(at);
        self.save()?;
        Ok(true)
    }

    /// Revokes the grants of a credential that was removed. Returns how many.
    pub fn revoke_for_credential(&mut self, credential_id: &str) -> Result<usize> {
        let before = self.grants.len();
        self.grants.retain(|grant| grant.text("credentialId") != Some(credential_id));
        if self.grants.len() != before {
            self.save()?;
        }
        Ok(before - self.grants.len())
    }

    /// The active standing grants, filtered by `botId` and `credentialId`, with what a person reads
    /// for the operation.
    pub fn list_grants(&mut self, filter: &Value) -> Result<Vec<Value>> {
        self.prune_expired()?;
        let wanted = |given: &Value, have: &Value| !truthy(given) || given == have;
        Ok(self
            .grants
            .iter()
            .filter(|grant| wanted(filter.at("botId"), grant.at("botId")) && wanted(filter.at("credentialId"), grant.at("credentialId")))
            .map(|grant| {
                let mut out = grant.clone();
                let operation = grant.text("operation").unwrap_or_default();
                let site = grant.text("destination").is_some_and(|destination| destination.starts_with("site:"));
                if let Some(fields) = out.as_object_mut() {
                    fields.insert("operationLabel".into(), if site { "Any web request" } else { operation_label(operation).unwrap_or(operation) }.into());
                }
                out
            })
            .collect())
    }

    /// Appends an audit entry: who, what, where, when and the outcome, never a secret value. `scrub`
    /// removes an accidental echo of one from the reason.
    pub fn record_audit(&mut self, input: &Value, scrub: Option<&dyn Fn(&str) -> String>) -> Result<Value> {
        let or = |key: &str, fallback: &Value| if truthy(input.at(key)) { input.at(key).clone() } else { fallback.clone() };
        let (bot_id, credential_id) = (input.at("botId"), input.at("credentialId"));
        let operation = input.at("operation");
        let reason = if truthy(input.at("reason")) {
            let raw = js::string(input.at("reason"));
            safe_text(&scrub.map_or_else(|| raw.clone(), |scrub| scrub(&raw)), 200)
        } else {
            String::new()
        };
        let optional = |key: &str, max: usize| if truthy(input.at(key)) { safe_of(input.at(key), max) } else { String::new() };
        let mut entry = Map::new();
        entry.insert("id".into(), new_id("ca").into());
        entry.insert("at".into(), self.now().into());
        entry.insert("botId".into(), safe_of(bot_id, 80).into());
        entry.insert("botName".into(), safe_of(&or("botName", bot_id), 80).into());
        entry.insert("credentialId".into(), safe_of(credential_id, 200).into());
        entry.insert("credentialName".into(), safe_of(&or("credentialName", credential_id), 120).into());
        entry.insert("source".into(), safe_of(&or("source", &Value::from("vault")), 40).into());
        entry.insert("destination".into(), safe_of(input.at("destination"), 160).into());
        entry.insert("operation".into(), safe_of(operation, 40).into());
        entry.insert("operationLabel".into(), operation.as_str().and_then(operation_label).map_or_else(|| safe_of(operation, 40), str::to_owned).into());
        entry.insert("outcome".into(), safe_of(input.at("outcome"), 40).into());
        if truthy(input.at("grantLevel")) {
            entry.insert("grantLevel".into(), safe_of(input.at("grantLevel"), 20).into());
        }
        for (key, text) in [
            ("reason", reason),
            ("workflowRunId", optional("workflowRunId", 80)),
            ("workflowName", optional("workflowName", 120)),
            ("workflowNodeId", optional("workflowNodeId", 80)),
            ("workflowNodeLabel", optional("workflowNodeLabel", 120)),
        ] {
            if !text.is_empty() {
                entry.insert(key.into(), text.into());
            }
        }
        let entry = Value::Object(entry);
        self.audit.push(entry.clone());
        if self.audit.len() > MAX_AUDIT {
            self.audit.drain(..self.audit.len() - MAX_AUDIT);
        }
        self.save()?;
        Ok(entry)
    }

    /// Recent audit entries, newest first. The `limit` is 100 when absent, at least 1 and at most 500.
    pub fn list_audit(&self, options: &Value) -> Vec<Value> {
        let limit = js::to_number(options.at("limit"));
        let limit = if limit.is_nan() || limit == 0.0 { 100.0 } else { limit };
        let cap = limit.min(MAX_AUDIT as f64).max(1.0).trunc() as usize;
        let wanted = |key: &str, entry: &Value| !truthy(options.at(key)) || options.at(key) == entry.at(key);
        let kept: Vec<&Value> =
            self.audit.iter().filter(|entry| ["botId", "credentialId", "workflowRunId", "workflowNodeId"].iter().all(|key| wanted(key, entry))).collect();
        kept[kept.len().saturating_sub(cap)..].iter().rev().map(|entry| (*entry).clone()).collect()
    }

    fn bucket_for(&mut self, bot_id: &Value, now: i64) -> (&mut Bucket, i64) {
        let key = if truthy(bot_id) { js::string(bot_id) } else { "unknown".to_owned() };
        let cutoff = now - self.rate_window_ms;
        (self.buckets.entry(key).or_default(), cutoff)
    }

    /// The per-bot rate limit, checked before running or asking: `{ ok, allowed }`, with
    /// `retryAfterMs` and `reason` when a bot has to wait.
    pub fn check_rate_limit(&mut self, bot_id: &Value) -> Value {
        let now = self.now();
        let (window, max_failures, max_uses) = (self.rate_window_ms, self.max_failures, self.max_uses);
        let (bucket, cutoff) = self.bucket_for(bot_id, now);
        bucket.uses.retain(|at| *at > cutoff);
        bucket.failures.retain(|at| *at > cutoff);
        if bucket.failures.len() >= max_failures {
            let retry = 1000.max(window - (now - bucket.failures[0]));
            return json::json!({ "ok": false, "allowed": false, "retryAfterMs": retry, "reason": "Too many denied or failed credential attempts for this bot. Wait a minute before trying again." });
        }
        if bucket.uses.len() >= max_uses {
            let retry = 1000.max(window - (now - bucket.uses[0]));
            return json::json!({ "ok": false, "allowed": false, "retryAfterMs": retry, "reason": "Credential rate limit reached for this bot. Wait a minute before trying again." });
        }
        bucket.uses.push(now);
        json::json!({ "ok": true, "allowed": true })
    }

    /// Records a failed or denied attempt in the bot's bucket.
    pub fn record_rate_failure(&mut self, bot_id: &Value) {
        let now = self.now();
        let (bucket, cutoff) = self.bucket_for(bot_id, now);
        bucket.failures.retain(|at| *at > cutoff);
        bucket.failures.push(now);
    }
}
