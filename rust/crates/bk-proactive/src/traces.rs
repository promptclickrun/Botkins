//! A readable trace of every check: why it woke, what it read, what it considered, what stopped it and how it ended.
//!
//! Follows `proactive-traces.mjs`: append-only JSONL in `memory/<botId>/traces.jsonl`, capped at 1 MiB and kept 30
//! days. A trace holds the wake reason, sources (tool and evidence id, a URL only when it was fetched in that run),
//! previews for the owner, filters, controlled reason codes and the outcome. No raw tool results, action prompts,
//! rules or provider responses. The file is read and written the safe way: a regular file with one link, never
//! through a symbolic link, replaced whole by a rename.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use bk_base::{Json, Map, Result, Value, js, json, os::MetadataExt as _, refuse};
use bk_memory::guard::{is_precise_location_text, is_sensitive_text, scrub_text};
use parking_lot::Mutex;
use regex::Regex;

use crate::model_json::safe_stop_reason;
use crate::util::{date_parse, unique};

/// Says that this computer keeps traces.
pub const PROACTIVE_TRACES_CAPABILITY: &str = "proactive-traces-v1";
/// The file of one bot's traces.
pub const TRACES_FILE: &str = "traces.jsonl";
/// The most the file holds.
pub const TRACE_MAX_BYTES: usize = 1024 * 1024;
/// How long a trace is kept.
pub const TRACE_RETENTION_DAYS: i64 = 30;
const TRACE_RETENTION_MS: i64 = TRACE_RETENTION_DAYS * 86_400_000;
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const WAKE_REASONS: [&str; 11] = ["signal", "signals", "context", "review", "sweep", "check", "brief", "scheduled", "manual", "retry", "geofence"];
const OUTCOMES: [&str; 6] = ["alerted", "held", "silenced", "silent", "deferred", "failed"];
const CANDIDATE_STATUSES: [&str; 6] = ["selected", "held", "silenced", "deduped", "outranked", "rejected"];
const VERIFICATION_STATUSES: [&str; 6] = ["verified", "secondary_lead", "gentle_check", "secondary_only", "unverified", "failed"];
const FILTER_NAMES: [&str; 17] = [
    "verification",
    "declined",
    "dedupe",
    "hard_silence",
    "rate_limit",
    "quiet_hours",
    "active_hours",
    "busy",
    "closing",
    "inactive",
    "no_changes",
    "private_feed",
    "freshness",
    "permissions",
    "invalid",
    "ranking",
    "run",
];
const FILTER_STAGES: [&str; 3] = ["term", "model", "error"];
const REPAIRS: [&str; 2] = ["record_path", "quote_mismatch"];
const VERIFICATION_DETAILS: [&str; 28] = [
    "provider_setup",
    "provider_timeout",
    "provider_lost",
    "provider_limit",
    "provider_access",
    "provider_filtered",
    "provider_failed",
    "cancelled",
    "record_path",
    "quote_mismatch",
    "invalid_verdict",
    "repair_changed",
    "no_primary",
    "missing_read",
    "source_role",
    "source_restricted",
    "unsupported_claim",
    "uncited_claim",
    "other_record",
    "personal_only",
    "missing_anchor",
    "claim_coverage",
    "upkeep_disabled",
    "packet_too_large",
    "no_model",
    "empty_reply",
    "invalid_json",
    "primary_available",
];
/// The reasons a trace may give, all of them host words.
pub const TRACE_REASON_CODES: [&str; 16] = [
    "no_action_due",
    "unsupported_evidence",
    "secondary_only",
    "unverified",
    "failed",
    "pending_unrechecked",
    "missing_primary_evidence",
    "verifier_unavailable",
    "mismatched_primary_evidence",
    "not_gentle_question",
    "unverified_lead",
    "no_primary_source",
    "rule_match",
    "model_match",
    "silence_check_failed",
    "run_failed",
];
const FETCH_TOOL_NAMES: [&str; 9] = ["web_fetch", "fetch_url", "fetch_page", "http_get", "http_fetch", "get_url", "read_url", "open_url", "fetch"];

fn matches(pattern: &'static LazyLock<Regex>, text: &str) -> bool {
    pattern.is_match(text)
}

static BOT_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,80}$").expect("a fixed pattern"));
static OPAQUE_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9:._-]{1,120}$").expect("a fixed pattern"));
static TOOL_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9:._/-]{1,120}$").expect("a fixed pattern"));
static FETCH_SUFFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|__|_)(?:web_fetch|fetch_url|fetch_page|http_get|http_fetch|get_url|read_url)$").expect("a fixed pattern"));
static LINK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?-u:\b)[a-zA-Z][a-zA-Z0-9+.\-]*://[^ \t\n\r\x0B\x0C\u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]+")
        .expect("a fixed pattern")
});

/// Whether this id may name a bot's folder.
pub fn is_bot_id(id: &str) -> bool {
    matches(&BOT_ID, id)
}

/// A 26-character Crockford base32 ULID for `trc_<ULID>`: the time, then ten random bytes.
pub fn make_ulid(now: i64) -> String {
    let mut time = now.max(0) as u64;
    let mut prefix = [b'0'; 10];
    for slot in prefix.iter_mut().rev() {
        *slot = CROCKFORD[(time % 32) as usize];
        time /= 32;
    }
    let (mut bits, mut value, mut suffix) = (0u32, 0u32, String::new());
    for byte in bk_base::random_bytes::<10>() {
        value = (value << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 && suffix.len() < 16 {
            bits -= 5;
            suffix.push(CROCKFORD[((value >> bits) & 31) as usize] as char);
        }
        value &= (1 << bits) - 1;
    }
    while suffix.len() < 16 {
        suffix.push('0');
    }
    format!("{}{suffix}", String::from_utf8_lossy(&prefix))
}

fn clean_str(value: &Value, max: usize) -> String {
    value.as_str().map_or_else(String::new, |text| js::head(&js::one_line(text), max).to_owned())
}

fn clean_matching(value: &Value, pattern: &'static LazyLock<Regex>) -> String {
    value.as_str().map(js::trim).filter(|text| matches(pattern, text)).unwrap_or_default().to_owned()
}

fn clean_opaque_id(value: &Value) -> String {
    clean_matching(value, &OPAQUE_ID)
}

fn clean_reason_code(value: &Value) -> String {
    let lower = value.as_str().map(|text| js::trim(text).to_lowercase()).unwrap_or_default();
    if TRACE_REASON_CODES.contains(&lower.as_str()) { lower } else { String::new() }
}

/// A fetched URL (http or https only), stripped of credentials, query string and fragment, 500 characters at most;
/// empty when it is none.
pub fn safe_fetched_url(value: &Value) -> String {
    let Some(text) = value.as_str().map(js::trim).filter(|text| !text.is_empty()) else { return String::new() };
    let Ok(mut parsed) = url::Url::parse(text) else { return String::new() };
    if !matches!(parsed.scheme(), "http" | "https") {
        return String::new();
    }
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);
    let out = parsed.to_string();
    if js::len(&out) <= 500 { out } else { String::new() }
}

fn is_explicit_fetch_tool(name: &str) -> bool {
    if js::trim(name).is_empty() {
        return false;
    }
    let lower = js::trim(name).to_lowercase();
    let base = lower.find("__").map_or(lower.as_str(), |at| &lower[at + 2..]);
    FETCH_TOOL_NAMES.contains(&base) || FETCH_SUFFIX.is_match(&lower)
}

/// The URL a tool fetched, when fetch provenance is established: the result says it fetched one, or a positively
/// identified fetch tool succeeded with a URL argument. A URL-valued argument of any other tool is left out.
pub fn extract_fetched_url(tool: &str, args: &Value, result: &Value) -> String {
    if result.is_object()
        && (result.flag("isError") == Some(true) || result.flag("ok") == Some(false) || result.text("error").is_some_and(|text| !text.is_empty()))
    {
        return String::new();
    }
    if result.is_object() {
        let direct = safe_fetched_url(result.at("fetchedUrl"));
        if !direct.is_empty() {
            return direct;
        }
        if result.flag("fetched") == Some(true) || result.at("status").is_number() {
            for key in ["finalUrl", "responseUrl", "url"] {
                let clean = safe_fetched_url(result.at(key));
                if !clean.is_empty() {
                    return clean;
                }
            }
        }
    }
    if !is_explicit_fetch_tool(tool) || !args.is_object() {
        return String::new();
    }
    for key in ["url", "uri"] {
        let clean = safe_fetched_url(args.at(key));
        if !clean.is_empty() {
            return clean;
        }
    }
    String::new()
}

/// Where the traces of bots are kept: the workspace folder, and which bots there are.
pub struct Store<'a> {
    pub dir: &'a Path,
    /// Whether a bot is known; a trace is never made for one that is not.
    pub known: &'a dyn Fn(&str) -> bool,
}

/// Held by who reads a bot's file to write it again. The state is free meanwhile, so another check of the bot may end at the same
/// moment, and neither trace may be lost.
fn writing(store: &Store, bot: &str) -> Arc<Mutex<()>> {
    static FILES: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = LazyLock::new(Mutex::default);
    FILES.lock().entry(store.dir.join(bot)).or_default().clone()
}

impl Store<'_> {
    fn path(&self, bot: &str, create: bool) -> Result<PathBuf> {
        if !(self.known)(bot) || !is_bot_id(bot) {
            refuse!("Unknown bot");
        }
        let base = bk_base::os::realpath(self.dir)?.join("memory");
        let folder = base.join(bot);
        for dir in [&base, &folder] {
            if create {
                fs::create_dir_all(dir)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
                }
            }
            if bk_base::os::realpath(dir)? != *dir {
                refuse!("The bot memory folder must be inside its own workspace.");
            }
        }
        Ok(folder.join(TRACES_FILE))
    }

    /// The file's place, or nothing when the bot has no memory folder yet (JavaScript reads that as an empty file).
    fn path_if_there(&self, bot: &str) -> Result<Option<PathBuf>> {
        if !(self.known)(bot) || !is_bot_id(bot) {
            refuse!("Unknown bot");
        }
        let missing = |error: &std::io::Error| error.kind() == std::io::ErrorKind::NotFound;
        let base = match bk_base::os::realpath(self.dir) {
            Ok(dir) => dir.join("memory"),
            Err(error) if missing(&error) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        for dir in [base.clone(), base.join(bot)] {
            match bk_base::os::realpath(&dir) {
                Ok(real) if real == dir => {}
                Ok(_) => refuse!("The bot memory folder must be inside its own workspace."),
                Err(error) if missing(&error) => return Ok(None),
                Err(error) => return Err(error.into()),
            }
        }
        self.path(bot, false).map(Some)
    }

    /// Takes the traces of a bot away.
    pub(crate) fn clear(&self, bot: &str) -> Result<()> {
        let Some(path) = self.path_if_there(bot)? else { return Ok(()) };
        match bk_base::os::lstat(&path) {
            Ok(meta) if meta.is_file() && meta.nlink() == 1 => Ok(fs::remove_file(path)?),
            Ok(_) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    /// The raw JSONL text, read safely (a regular file with one link, never through a symbolic link, at most twice the cap).
    pub fn read_raw(&self, bot: &str) -> Result<String> {
        let Some(path) = self.path_if_there(bot)? else { return Ok(String::new()) };
        let meta = match bk_base::os::lstat(&path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
            Err(error) => return Err(error.into()),
        };
        if !meta.is_file() {
            refuse!("Use a regular trace file.");
        }
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let mut file = match options.open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
            Err(error) => return Err(error.into()),
        };
        let stat = bk_base::os::fstat(&file)?;
        if !stat.is_file() || stat.nlink() != 1 || stat.len() > (TRACE_MAX_BYTES * 2) as u64 {
            refuse!("Trace file is invalid or exceeds the size limit.");
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    /// Writes the raw JSONL text safely and whole (a file of its own, mode 0600, then a rename).
    pub fn write_raw(&self, bot: &str, text: &str) -> Result<()> {
        if text.len() > TRACE_MAX_BYTES {
            refuse!("Trace file exceeds 1 MiB.");
        }
        if text.is_empty() {
            return self.clear(bot);
        }
        let path = self.path(bot, true)?;
        match bk_base::os::lstat(&path) {
            Ok(meta) if !meta.is_file() || meta.nlink() != 1 => refuse!("Use a regular trace file."),
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let temporary = path.with_extension(format!("jsonl.{}.tmp", bk_base::uuid()));
        let written = (|| -> std::io::Result<()> {
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&temporary)?;
            file.write_all(text.as_bytes())?;
            file.flush()?;
            fs::rename(&temporary, &path)
        })();
        let _ = fs::remove_file(&temporary);
        Ok(written?)
    }
}

fn sanitize_source(entry: &Value) -> Option<Value> {
    if !entry.is_object() {
        return None;
    }
    let tool = clean_matching(entry.at("tool"), &TOOL_NAME);
    let evidence_id = clean_opaque_id(entry.at("evidenceId"));
    if tool.is_empty() || evidence_id.is_empty() {
        return None;
    }
    let url = safe_fetched_url(entry.at("url"));
    let mut out = json!({"tool": tool, "evidenceId": evidence_id});
    if !url.is_empty() {
        bk_base::JsonMut::put(&mut out, "url", url);
    }
    Some(out)
}

/// The detail of a verification that may be kept: one code of the host's list, and for a reply that could not be
/// read, how long it was and why it stopped.
fn verification_details(entry: &Value) -> Map {
    let mut out = Map::new();
    let Some(code) = entry.text("detailCode").filter(|code| !code.is_empty() && VERIFICATION_DETAILS.contains(code)) else { return out };
    out.insert("detailCode".into(), code.into());
    let length = entry.at("replyLength");
    if ["invalid_json", "empty_reply", "invalid_verdict"].contains(&code)
        && let Some(length) = length.as_i64().filter(|length| *length >= 0 && *length <= 9_007_199_254_740_991)
    {
        out.insert("replyLength".into(), length.into());
        out.insert("stopReason".into(), safe_stop_reason(entry.text("stopReason")).into());
    }
    out
}

/// A text of the person's as the trace may show it: one line, secrets and links taken out, nothing sensitive.
pub fn trace_preview(value: &str, max: usize) -> String {
    if value.is_empty() {
        return String::new();
    }
    let one = value.split(js::is_space).collect::<Vec<_>>().join(" ");
    let scrubbed = scrub_text(&one, false, &[]);
    let text = LINK.replace_all(&scrubbed, "[link]").into_owned();
    if is_sensitive_text(&text) || is_precise_location_text(&text) {
        return String::new();
    }
    js::trim_end(js::head(&text, max)).to_owned()
}

fn sanitize_candidate(entry: &Value, valid: &HashSet<String>, preview: bool) -> Option<Value> {
    if !entry.is_object() {
        return None;
    }
    let id = clean_opaque_id(entry.at("id"));
    if id.is_empty() {
        return None;
    }
    let status = entry.text("status").filter(|status| CANDIDATE_STATUSES.contains(status)).unwrap_or("rejected");
    let filter = entry.text("filter").filter(|filter| FILTER_NAMES.contains(filter));
    let reason = clean_reason_code(entry.at("reason"));
    let title = if preview { trace_preview(entry.text("title").unwrap_or_default(), 120) } else { String::new() };
    let body = if preview { trace_preview(entry.text("body").unwrap_or_default(), 240) } else { String::new() };
    let refs: Vec<Value> =
        unique(entry.list("refs").iter().map(clean_opaque_id).filter(|id| !id.is_empty() && valid.contains(id)).map(Value::from)).into_iter().take(8).collect();
    let mut verification = Map::new();
    if entry.at("verification").is_object() {
        let given = entry.at("verification");
        if let Some(status) = given.text("status").filter(|status| VERIFICATION_STATUSES.contains(status)) {
            verification.insert("status".into(), status.into());
        }
        let evidence = clean_opaque_id(given.at("evidenceId"));
        if !evidence.is_empty() && valid.contains(&evidence) {
            verification.insert("evidenceId".into(), evidence.into());
        }
        for key in ["pending", "rechecked"] {
            if let Some(flag) = given.flag(key) {
                verification.insert(key.into(), flag.into());
            }
        }
    }
    let mut out = Map::new();
    out.insert("id".into(), id.into());
    out.insert("status".into(), status.into());
    if !title.is_empty() {
        out.insert("title".into(), title.into());
    }
    if !body.is_empty() {
        out.insert("body".into(), body.into());
    }
    if !refs.is_empty() {
        out.insert("refs".into(), Value::Array(refs));
    }
    if !verification.is_empty() {
        out.insert("verification".into(), Value::Object(verification));
    }
    if entry.text("refIssue") == Some("uncited_evidence_id") {
        out.insert("refIssue".into(), "uncited_evidence_id".into());
    }
    if entry.flag("auditDropped") == Some(true) {
        out.insert("auditDropped".into(), true.into());
    }
    if let Some(repair) = entry.text("repair").filter(|repair| REPAIRS.contains(repair)) {
        out.insert("repair".into(), repair.into());
    }
    out.extend(verification_details(entry));
    if let Some(filter) = filter {
        out.insert("filter".into(), filter.into());
    }
    if !reason.is_empty() {
        out.insert("reason".into(), reason.into());
    }
    Some(Value::Object(out))
}

fn sanitize_filter(entry: &Value) -> Option<Value> {
    if !entry.is_object() {
        return None;
    }
    let name = entry.text("name").filter(|name| FILTER_NAMES.contains(name))?;
    let result = match entry.text("result") {
        Some("hold" | "held") => "hold",
        Some("drop" | "filtered" | "silenced") => "drop",
        Some("defer" | "deferred") => "defer",
        _ => "pass",
    };
    let mut out = Map::new();
    out.insert("name".into(), name.into());
    out.insert("result".into(), result.into());
    if let Some(count) = bk_base::json::whole(entry.at("count")).filter(|count| *count >= 0 && entry.at("count").is_number()) {
        out.insert("count".into(), count.into());
    }
    if let Some(stage) = entry.text("stage").filter(|stage| FILTER_STAGES.contains(stage)) {
        out.insert("stage".into(), stage.into());
    }
    out.extend(verification_details(entry));
    let reason = clean_reason_code(entry.at("reason"));
    if !reason.is_empty() {
        out.insert("reason".into(), reason.into());
    }
    Some(Value::Object(out))
}

fn summary(wake_reason: &str, outcome: &str, sources: usize, candidates: usize, filters: &[Value]) -> String {
    let mut parts = vec![format!("Proactive check ({wake_reason}): {outcome}")];
    if sources > 0 {
        parts.push(format!("{sources}{}", if sources == 1 { " source read" } else { " sources read" }));
    }
    if candidates > 0 {
        parts.push(format!("{candidates}{}", if candidates == 1 { " candidate" } else { " candidates" }));
    }
    let tripped: Vec<&str> = filters.iter().filter(|filter| filter.text("result") != Some("pass")).filter_map(|filter| filter.text("name")).collect();
    if !tripped.is_empty() {
        parts.push(format!("filtered by {}", tripped.join(", ")));
    }
    clean_str(&Value::from(parts.join("; ")), 600)
}

/// An owner trace from display fields and what the host recorded. Gives the record as it is kept.
pub fn build_trace_record(bot: &str, input: &Value, now: i64) -> Value {
    let at = input.at("at").as_f64().filter(|at| at.is_finite()).map_or(now, |at| at as i64);
    let iso = bk_base::time::iso(at);
    let wake_reason = input.text("wakeReason").filter(|reason| WAKE_REASONS.contains(reason)).unwrap_or("check");
    let outcome = input.text("outcome").filter(|outcome| OUTCOMES.contains(outcome)).unwrap_or("silent");
    let run_id = clean_opaque_id(input.at("runId"));
    let person = match input.at("person") {
        Value::String(own) if own == "owner" => "owner".to_owned(),
        Value::Null => "owner".to_owned(),
        other if !bk_base::json::truthy(other) => "owner".to_owned(),
        other => Some(clean_opaque_id(other)).filter(|id| !id.is_empty()).unwrap_or_else(|| "owner".to_owned()),
    };
    let sources: Vec<Value> = input.list("sources").iter().filter_map(sanitize_source).take(64).collect();
    let valid: HashSet<String> = sources.iter().filter_map(|source| source.text("evidenceId").map(str::to_owned)).collect();
    let candidates: Vec<Value> = input.list("candidates").iter().filter_map(|entry| sanitize_candidate(entry, &valid, person == "owner")).take(12).collect();
    let filters: Vec<Value> = input.list("filters").iter().filter_map(sanitize_filter).take(24).collect();
    let mut fetched = safe_fetched_url(input.at("fetchedUrl"));
    if fetched.is_empty() {
        fetched = sources.iter().find_map(|source| source.text("url")).unwrap_or_default().to_owned();
    }
    let delivery = input.at("delivery").is_object().then(|| {
        let to = match input.at("delivery").text("to") {
            Some("feed") => "feed",
            Some("chat") => "chat",
            _ => "",
        };
        let (chat, item) = (clean_opaque_id(input.at("delivery").at("chatId")), clean_opaque_id(input.at("delivery").at("itemId")));
        let mut out = Map::new();
        for (key, value) in [("to", to.to_owned()), ("chatId", chat), ("itemId", item)] {
            if !value.is_empty() {
                out.insert(key.into(), value.into());
            }
        }
        out
    });
    let own = clean_opaque_id(input.at("id"));
    let id = if own.is_empty() { format!("trc_{}", make_ulid(at)) } else { own };
    let mut source = json!({"type": "tool"});
    if !fetched.is_empty() {
        bk_base::JsonMut::put(&mut source, "url", fetched);
    }
    let mut out = Map::new();
    let text = summary(wake_reason, outcome, sources.len(), candidates.len(), &filters);
    for (key, value) in [
        ("v", json!(1)),
        ("id", json!(id)),
        ("kind", json!("trace")),
        ("text", json!(text)),
        ("confidence", json!(1)),
        ("sensitivity", json!("normal")),
        ("source", source),
        ("by", json!("bot")),
        ("bots", json!([bot])),
        ("createdAt", json!(iso)),
        ("observedAt", json!(iso)),
        ("updatedAt", json!(iso)),
        ("runId", json!(run_id)),
        ("person", json!(person)),
        ("wakeReason", json!(wake_reason)),
    ] {
        out.insert(key.into(), value);
    }
    if let Some(sweep) = input.flag("sweep") {
        out.insert("sweep".into(), sweep.into());
    }
    out.insert("sources".into(), Value::Array(sources));
    out.insert("candidates".into(), Value::Array(candidates));
    out.insert("filters".into(), Value::Array(filters));
    out.insert("outcome".into(), outcome.into());
    if let Some(delivery) = delivery.filter(|delivery| !delivery.is_empty()) {
        out.insert("delivery".into(), Value::Object(delivery));
    }
    Value::Object(out)
}

fn entry_time(entry: &Value) -> i64 {
    let text = [entry.at("observedAt"), entry.at("createdAt")].into_iter().find_map(|value| value.as_str().filter(|text| !text.is_empty())).unwrap_or_default();
    date_parse(text).unwrap_or(0)
}

fn sanitize_stored(entry: &Value, bot: &str) -> Option<Value> {
    if !entry.is_object() || entry.text("kind") != Some("trace") || entry.text("id").is_none() {
        return None;
    }
    let at = entry_time(entry);
    if at == 0 {
        return None;
    }
    let target = if is_bot_id(bot) { Some(bot) } else { entry.list("bots").first().and_then(Value::as_str).filter(|first| is_bot_id(first)) }?;
    let source = entry.at("source").at("url");
    let mut input = Map::new();
    for (key, value) in [
        ("id", entry.at("id")),
        ("at", &json!(at)),
        ("runId", entry.at("runId")),
        ("person", entry.at("person")),
        ("wakeReason", entry.at("wakeReason")),
        ("sweep", entry.at("sweep")),
        ("sources", entry.at("sources")),
        ("candidates", entry.at("candidates")),
        ("filters", entry.at("filters")),
        ("outcome", entry.at("outcome")),
        ("fetchedUrl", source),
        ("delivery", entry.at("delivery")),
    ] {
        if !value.is_null() {
            input.insert(key.into(), value.clone());
        }
    }
    Some(build_trace_record(target, &Value::Object(input), at))
}

fn parse_jsonl(raw: &str) -> Vec<Value> {
    raw.split('\n')
        .filter_map(|line| serde_json::from_str::<Value>(js::trim(line)).ok())
        .filter(|parsed| parsed.is_object() && parsed.text("kind") == Some("trace") && parsed.text("id").is_some())
        .collect()
}

fn serialize_capped(entries: &[Value], now: i64) -> String {
    let cutoff = now - TRACE_RETENTION_MS;
    let lines: Vec<String> = entries.iter().filter(|entry| entry_time(entry) >= cutoff).map(js::stringify).collect();
    let mut total: usize = lines.iter().map(|line| line.len() + 1).sum();
    let mut start = 0;
    while start < lines.len() && total > TRACE_MAX_BYTES {
        total -= lines[start].len() + 1;
        start += 1;
    }
    if start == lines.len() { String::new() } else { format!("{}\n", lines[start..].join("\n")) }
}

/// Maps an old id to the one on the new computer.
pub type Remap<'a> = dyn Fn(&str) -> Option<String> + 'a;

/// What a copy of the traces moved to another computer may keep: the retention, only the owner's, cleaned. Chat and
/// run ids can be mapped to the new ones. Previews stay only when `local`.
pub fn sanitize_traces_raw(bot: &str, raw: &str, now: i64, chat_map: Option<&Remap<'_>>, run_map: Option<&Remap<'_>>, local: bool) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let cutoff = now - TRACE_RETENTION_MS;
    let mut retained: Vec<Value> = Vec::new();
    for entry in parse_jsonl(raw) {
        if entry_time(&entry) < cutoff || entry.text("person").unwrap_or("owner") != "owner" {
            continue;
        }
        let mut candidate = entry.clone();
        let chat = entry.at("delivery").text("chatId").and_then(|id| chat_map.and_then(|map| map(id)));
        let run = entry.text("runId").and_then(|id| run_map.and_then(|map| map(id)));
        if chat.is_some() || run.is_some() {
            if let Some(run) = run {
                bk_base::JsonMut::put(&mut candidate, "runId", run);
            }
            if let Some(chat) = chat {
                let mut delivery = entry.at("delivery").clone();
                bk_base::JsonMut::put(&mut delivery, "chatId", chat);
                bk_base::JsonMut::put(&mut candidate, "delivery", delivery);
            }
        }
        if let Some(mut clean) = sanitize_stored(&candidate, bot) {
            if !local && let Some(candidates) = clean.as_object_mut().and_then(|fields| fields.get_mut("candidates")).and_then(Value::as_array_mut) {
                for each in candidates {
                    if let Some(fields) = each.as_object_mut() {
                        fields.shift_remove("title");
                        fields.shift_remove("body");
                    }
                }
            }
            retained.push(clean);
        }
    }
    serialize_capped(&retained, now)
}

/// Drops what is older than 30 days, is not the owner's or no longer fits, rewrites the file when that changed
/// anything, and gives what is kept.
pub fn prune_traces(store: &Store, bot: &str, now: i64) -> Result<String> {
    let file = writing(store, bot);
    let _alone = file.lock();
    let raw = store.read_raw(bot)?;
    if raw.is_empty() {
        return Ok(String::new());
    }
    let pruned = sanitize_traces_raw(bot, &raw, now, None, None, true);
    if pruned != raw {
        store.write_raw(bot, &pruned)?;
    }
    Ok(pruned)
}

/// Prunes every bot of the workspace, those of the state and those with a folder. Gives how many files changed.
pub fn prune_all_traces(store: &Store, bots: &[String], now: i64) -> usize {
    let mut ids: Vec<String> = bots.iter().filter(|id| is_bot_id(id)).cloned().collect();
    if let Ok(base) = bk_base::os::realpath(store.dir).map(|dir| dir.join("memory"))
        && let Ok(folders) = fs::read_dir(base)
    {
        for folder in folders.flatten() {
            let name = folder.file_name().to_string_lossy().into_owned();
            if folder.file_type().is_ok_and(|kind| kind.is_dir()) && is_bot_id(&name) && !ids.contains(&name) {
                ids.push(name);
            }
        }
    }
    let mut count = 0;
    for bot in ids {
        // Best effort for each bot.
        let Ok(before) = store.read_raw(&bot) else { continue };
        if before.is_empty() {
            continue;
        }
        if prune_traces(store, &bot, now).is_ok_and(|after| after != before) {
            count += 1;
        }
    }
    count
}

/// The retained traces as text for an export (expired ones are pruned first).
pub fn read_retained_traces_raw(store: &Store, bot: &str, now: i64) -> Result<String> {
    Ok(sanitize_traces_raw(bot, &prune_traces(store, bot, now)?, now, None, None, false))
}

/// Keeps one trace of a check (30 days, 1 MiB). A run that has its trace already keeps the first. Gives the record. The whole
/// file is read, cleaned and written for it, so never with the state held.
pub fn append_trace(store: &Store, bot: &str, input: &Value, now: i64) -> Result<Value> {
    debug_assert!(!bk_state::Store::is_held(), "a file of up to a megabyte is read and written while everybody waits for the state");
    let record = build_trace_record(bot, input, now);
    let file = writing(store, bot);
    let _alone = file.lock();
    let mut existing = store.read_raw(bot).map(|raw| parse_jsonl(&sanitize_traces_raw(bot, &raw, now, None, None, true))).unwrap_or_default();
    let run_id = record.text("runId").unwrap_or_default();
    if !run_id.is_empty()
        && let Some(held) = existing.iter().find(|entry| entry.text("runId") == Some(run_id))
    {
        return Ok(held.clone());
    }
    // Keep a continuous quiet period as one trace even when the host restarted in the middle of it.
    if input.flag("firstSkip") == Some(true)
        && let Some(previous) = existing.last()
        && previous.text("runId").is_none_or(str::is_empty)
        && previous.text("outcome") == Some("deferred")
        && previous.at("filters").as_array().and_then(|filters| filters.first()).and_then(|filter| filter.text("name"))
            == record.at("filters").as_array().and_then(|filters| filters.first()).and_then(|filter| filter.text("name"))
    {
        return Ok(previous.clone());
    }
    existing.push(record.clone());
    store.write_raw(bot, &serialize_capped(&existing, now))?;
    Ok(record)
}

/// Every retained trace of a person (the owner's by default), newest first. Expired ones are pruned on the way.
pub fn read_traces(store: &Store, bot: &str, now: i64, person: Option<&str>, prune: bool) -> Result<Vec<Value>> {
    let cutoff = now - TRACE_RETENTION_MS;
    let raw = if prune { prune_traces(store, bot, now)? } else { store.read_raw(bot)? };
    let mut entries: Vec<Value> = parse_jsonl(&raw)
        .iter()
        .filter_map(|entry| sanitize_stored(entry, bot))
        .filter(|entry| entry_time(entry) >= cutoff && person.is_none_or(|person| person.is_empty() || entry.text("person").unwrap_or("owner") == person))
        .collect();
    entries.sort_by_key(|entry| std::cmp::Reverse(entry_time(entry)));
    Ok(entries)
}

fn parse_instant(value: &Value, end_of_day: bool) -> Option<i64> {
    if let Some(number) = value.as_f64().filter(|_| value.is_number()) {
        return number.is_finite().then_some(number as i64);
    }
    let text = js::trim(value.as_str()?);
    if text.is_empty() {
        return None;
    }
    static DAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").expect("a fixed pattern"));
    if DAY.is_match(text) {
        return date_parse(&format!("{text}{}", if end_of_day { "T23:59:59.999Z" } else { "T00:00:00.000Z" }));
    }
    date_parse(text)
}

/// Where a trace was shown to the person, for a search: the first line of the card it became. The wiring gives
/// this from the board and the chats; it is never kept in the file.
pub trait Cards: Send + Sync {
    fn text(&self, _bot: &str, _entry: &Value) -> String {
        String::new()
    }
}

/// No cards.
pub struct NoCards;
impl Cards for NoCards {}

fn matches_query(entry: &Value, needle: &str, card: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let mut hay: Vec<String> = vec![card.to_owned()];
    let mut add = |value: &Value| {
        if let Some(text) = value.as_str().filter(|text| !text.is_empty()) {
            hay.push(text.to_owned());
        }
    };
    for key in ["id", "runId", "wakeReason", "outcome", "text"] {
        add(entry.at(key));
    }
    add(entry.at("delivery").at("chatId"));
    add(entry.at("delivery").at("itemId"));
    for source in entry.list("sources") {
        for key in ["tool", "evidenceId", "url"] {
            add(source.at(key));
        }
    }
    for candidate in entry.list("candidates") {
        for key in ["id", "title", "body", "status", "filter", "reason", "detailCode"] {
            add(candidate.at(key));
        }
        add(candidate.at("verification").at("status"));
        add(candidate.at("verification").at("evidenceId"));
    }
    for filter in entry.list("filters") {
        for key in ["name", "result", "reason", "detailCode"] {
            add(filter.at(key));
        }
    }
    let hay = hay.into_iter().filter(|text| !text.is_empty()).collect::<Vec<_>>().join(" ").to_lowercase();
    needle.to_lowercase().split(js::is_space).filter(|term| !term.is_empty()).all(|term| hay.contains(term))
}

/// A bot's owner traces by run, card, chat, time window, outcome or words in them.
pub fn query_traces(store: &Store, cards: &dyn Cards, bot: &str, query: &Value, now: i64) -> Result<Vec<Value>> {
    let entries = read_traces(store, bot, now, Some("owner"), true)?;
    let either = |first: &str, second: &str| if bk_base::json::truthy(query.at(first)) { query.at(first).clone() } else { query.at(second).clone() };
    let run_id = clean_str(query.at("runId"), 120);
    let item_id = clean_str(&either("itemId", "cardId"), 120);
    let chat_id = clean_str(query.at("chatId"), 120);
    let outcome = clean_str(query.at("outcome"), 40);
    let needle = clean_str(&either("query", "topic"), 200);
    let date = clean_str(query.at("date"), 40);
    let (since, until) = if date.is_empty() {
        (parse_instant(query.at("since"), false), parse_instant(query.at("until"), true))
    } else {
        (parse_instant(&json!(date), false), parse_instant(&json!(date), true))
    };
    let limit = query.at("limit").as_i64().filter(|_| query.at("limit").is_number()).unwrap_or(10).clamp(1, 50) as usize;
    let mut found = Vec::new();
    for entry in entries {
        if !run_id.is_empty() && entry.text("runId") != Some(&run_id) && entry.text("id") != Some(&run_id) {
            continue;
        }
        if !item_id.is_empty() && entry.at("delivery").text("itemId") != Some(&item_id) {
            continue;
        }
        if !chat_id.is_empty() && entry.at("delivery").text("chatId") != Some(&chat_id) {
            continue;
        }
        if !outcome.is_empty() && entry.text("outcome") != Some(&outcome) {
            continue;
        }
        let at = entry_time(&entry);
        if since.is_some_and(|since| at < since) || until.is_some_and(|until| at > until) {
            continue;
        }
        if !needle.is_empty() && !matches_query(&entry, &needle, &cards.text(bot, &entry)) {
            continue;
        }
        found.push(entry);
        if found.len() == limit {
            break;
        }
    }
    Ok(found)
}

/// One owner trace by run id (or its own id).
pub fn find_trace(store: &Store, bot: &str, run_id: &Value, now: i64) -> Result<Option<Value>> {
    let clean = clean_str(run_id, 120);
    if clean.is_empty() {
        return Ok(None);
    }
    Ok(read_traces(store, bot, now, Some("owner"), true)?.into_iter().find(|entry| entry.text("runId") == Some(&clean) || entry.text("id") == Some(&clean)))
}
