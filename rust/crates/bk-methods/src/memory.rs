//! Tiered personal continuity memory calls ("continuity-v1") and memory import calls ("memory-import-v1"),
//! validated to bounded shapes. Import never takes a path on this computer: only a staged upload's id.
//! It follows `continuityMemoryArgs` and `memoryImportArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, g, len, nullish, plain, refusal, s, text, whole, yes};
use crate::checks::re;
use crate::methods::{CONTINUITY_MEMORY_METHODS, MEMORY_IMPORT_METHODS};

static BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"[\r\n\x00]"));
static UUID: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"));
static IMPORT_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^imp_[A-Za-z0-9_-]{8,64}$"));
static BASE64: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9+/=_-]*$"));

const KINDS: [&str; 7] = ["world", "experience", "opinion", "rule", "reflection", "episode", "person"];
/// The most summary text an import takes.
const MAX_SUMMARY: usize = 256 * 1024;
/// A chunk of a ZIP upload, as base 64: 4 MiB of bytes and some slack.
const MAX_CHUNK: usize = (4 * 1024 * 1024_usize).div_ceil(3) * 4 + 4;

/// An id: text of up to 160 characters on one line, trimmed. A refusal says `Invalid {label}.`.
fn req_id(value: A, label: &str) -> Result<String> {
    let fine = text(value).filter(|value| !js::trim(value).is_empty() && len(js::trim(value)) <= 160 && !BREAK.is_match(value));
    fine.map(|value| js::trim(value).to_owned()).ok_or_else(|| refusal(&format!("Invalid {label}.")))
}

/// A text of up to `max` characters, with no NUL. Missing, null and empty are nothing.
fn opt_string(value: A, max: usize) -> Result<Option<Value>> {
    if nullish(value) || text(value) == Some("") {
        return Ok(None);
    }
    match text(value) {
        Some(words) if len(words) <= max && !words.contains('\0') => Ok(value.cloned()),
        _ => Err(refusal("Invalid text value.")),
    }
}

fn opt_kind(value: A) -> Result<Option<Value>> {
    if nullish(value) || text(value) == Some("") {
        return Ok(None);
    }
    match text(value) {
        Some(kind) if KINDS.contains(&kind) => Ok(value.cloned()),
        _ => Err(refusal("Invalid memory kind.")),
    }
}

/// A date filter, trimmed. An empty one after trimming is nothing.
fn opt_date(value: A) -> Result<Option<Value>> {
    if nullish(value) || text(value) == Some("") {
        return Ok(None);
    }
    match text(value) {
        Some(date) if len(date) <= 40 && !BREAK.is_match(date) => Ok(Some(js::trim(date)).filter(|date| !date.is_empty()).map(s)),
        _ => Err(refusal("Invalid date filter.")),
    }
}

fn opt_limit(value: A, max: f64) -> Result<Option<Value>> {
    if nullish(value) {
        return Ok(None);
    }
    if !whole(value, 1.0, max) {
        return Err(refusal(&format!("Limit must be an integer between 1 and {max}.")));
    }
    Ok(value.cloned())
}

fn put(out: &mut Map, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        out.insert(key.into(), value);
    }
}

/// A flag the person set to a real boolean, kept as it is.
fn flag(out: &mut Map, raw: A, key: &str) {
    if let Some(value) = g(raw, key).filter(|value| value.is_boolean()) {
        out.insert(key.into(), value.clone());
    }
}

/// The memory calls of one bot, cut to their shapes, or nothing when `method` is not one.
pub fn continuity_memory_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !CONTINUITY_MEMORY_METHODS.contains(&method) {
        return Ok(None);
    }
    let bot = Value::String(req_id(arg(args, 0), "botId")?);
    let raw = arg(args, 1).filter(|raw| plain(Some(raw)));
    let mut opts = Map::new();
    Ok(Some(match method {
        "botMemoryHistory" => {
            put(&mut opts, "query", opt_string(g(raw, "query"), 400)?);
            put(&mut opts, "kind", opt_kind(g(raw, "kind"))?);
            for key in ["includeForgotten", "includeDaily", "includeSuperseded"] {
                flag(&mut opts, raw, key);
            }
            put(&mut opts, "limit", opt_limit(g(raw, "limit"), 500.0)?);
            vec![bot, Value::Object(opts)]
        }
        "botMemorySearch" => {
            put(&mut opts, "query", opt_string(g(raw, "query"), 400)?);
            put(&mut opts, "kind", opt_kind(g(raw, "kind"))?);
            put(&mut opts, "since", opt_date(g(raw, "since"))?);
            put(&mut opts, "until", opt_date(g(raw, "until"))?);
            if let Some(daily) = g(raw, "includeDaily").filter(|daily| daily.is_boolean()) {
                opts.insert("includeDaily".into(), daily.clone());
            }
            put(&mut opts, "limit", opt_limit(g(raw, "limit"), 100.0)?);
            vec![bot, Value::Object(opts)]
        }
        "botMemoryExplain" => {
            if let Some(id) = g(raw, "id").filter(|id| !id.is_null() && id.as_str() != Some("")) {
                opts.insert("id".into(), Value::String(req_id(Some(id), "entryId")?));
            }
            put(&mut opts, "query", opt_string(g(raw, "query"), 400)?);
            put(&mut opts, "limit", opt_limit(g(raw, "limit"), 25.0)?);
            vec![bot, Value::Object(opts)]
        }
        "botMemoryForget" | "botMemoryUndoForget" => vec![bot, Value::String(req_id(arg(args, 1), "entryId")?)],
        "botMemoryErase" => {
            let given = arg(args, 1);
            if text(given).is_some() {
                return Ok(Some(vec![bot, Value::String(req_id(given, "entryId")?)]));
            }
            if !plain(given) {
                return Err(refusal("Specify an entry id or text to erase."));
            }
            let mut target = Map::new();
            if let Some(id) = g(given, "id").filter(|id| !id.is_null() && id.as_str() != Some("")) {
                target.insert("id".into(), Value::String(req_id(Some(id), "entryId")?));
            }
            put(&mut target, "text", opt_string(g(given, "text"), 600)?);
            if !target.contains_key("id") && !target.contains_key("text") {
                return Err(refusal("Specify an entry id or text to erase."));
            }
            if yes(g(given, "confirm")) {
                target.insert("confirm".into(), Value::Bool(true));
            }
            vec![bot, Value::Object(target)]
        }
        "setBotContinuityShare" => {
            let share = arg(args, 1);
            if nullish(share) || matches!(text(share), Some("" | "default")) {
                return Ok(Some(vec![bot, Value::Null]));
            }
            if !matches!(text(share), Some("on" | "off")) {
                return Err(refusal("Continuity sharing must be on, off, or default."));
            }
            vec![bot, share.cloned().unwrap_or(Value::Null)]
        }
        _ => return Ok(None),
    }))
}

/// The trimmed text of a value that is one, otherwise nothing.
fn trimmed_text<'a>(value: A<'a>) -> &'a str {
    text(value).map_or("", js::trim)
}

/// A trimmed id that is a UUID.
fn uuid_of(value: A, sentence: &str) -> Result<String> {
    let id = trimmed_text(value);
    if UUID.is_match(id) { Ok(id.to_owned()) } else { Err(refusal(sentence)) }
}

/// A line of one text: not empty once trimmed, within `max` characters, with no line break or NUL. Returns it trimmed.
fn one_line(value: A, max: usize) -> Option<String> {
    text(value).filter(|value| !js::trim(value).is_empty() && len(value) <= max && !BREAK.is_match(value)).map(|value| js::trim(value).to_owned())
}

/// The calls that import memory from another assistant, cut to their shapes, or nothing when `method` is not one.
pub fn memory_import_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !MEMORY_IMPORT_METHODS.contains(&method) {
        return Ok(None);
    }
    let bot = Value::String(req_id(arg(args, 0), "botId")?);
    Ok(Some(match method {
        "botMemoryImportConnectors" => vec![bot],
        "botMemoryImportUploadChunk" => {
            let raw = arg(args, 1);
            if !plain(raw) {
                return Err(refusal("Invalid upload chunk."));
            }
            let upload = uuid_of(g(raw, "uploadId"), "Upload id must be a UUID.")?;
            let Some(name) = one_line(g(raw, "name"), 160) else { return Err(refusal("Invalid archive filename.")) };
            if !whole(g(raw, "offset"), 0.0, 100.0 * 1024.0 * 1024.0) {
                return Err(refusal("Invalid upload offset."));
            }
            if !text(g(raw, "data")).is_some_and(|data| len(data) <= MAX_CHUNK && BASE64.is_match(data)) {
                return Err(refusal("Invalid upload chunk data."));
            }
            let mut chunk = Map::new();
            chunk.insert("uploadId".into(), s(&upload));
            chunk.insert("name".into(), s(&name));
            chunk.insert("offset".into(), g(raw, "offset").cloned().unwrap_or(Value::Null));
            chunk.insert("data".into(), g(raw, "data").cloned().unwrap_or(Value::Null));
            chunk.insert("last".into(), Value::Bool(yes(g(raw, "last"))));
            vec![bot, Value::Object(chunk)]
        }
        "botMemoryImportParse" => {
            let raw = arg(args, 1);
            if !plain(raw) {
                return Err(refusal("Give an import source to parse."));
            }
            let operation = g(raw, "operationId").map(|id| uuid_of(Some(id), "Invalid operation id.")).transpose()?;
            let background = yes(g(raw, "background"));
            let mode = text(g(raw, "mode")).map_or_else(String::new, |mode| js::trim(mode).to_lowercase());
            let mut out = Map::new();
            match mode.as_str() {
                "summary" => {
                    let words = text(g(raw, "text")).filter(|words| !js::trim(words).is_empty() && len(words) <= MAX_SUMMARY && !words.contains('\0'));
                    let Some(words) = words else { return Err(refusal("Paste a summary up to 256 KiB.")) };
                    out.insert("mode".into(), s("summary"));
                    out.insert("text".into(), s(words));
                    if let Some(filename) = one_line(g(raw, "filename"), 160) {
                        out.insert("filename".into(), s(&filename));
                    }
                }
                "zip" => {
                    // A path on this computer is never taken over the link: only an upload staged for it.
                    let upload = uuid_of(g(raw, "uploadId"), "Upload a ZIP archive first.")?;
                    let provider = text(g(raw, "provider"))
                        .map(|provider| js::trim(provider).to_lowercase())
                        .filter(|provider| ["auto", "chatgpt", "claude", "gemini"].contains(&provider.as_str()))
                        .unwrap_or_else(|| "auto".to_owned());
                    out.insert("mode".into(), s("zip"));
                    out.insert("uploadId".into(), s(&upload));
                    out.insert("provider".into(), s(&provider));
                }
                "connectors" => {
                    let days = match g(raw, "days") {
                        None => Value::from(30),
                        Some(days) if whole(Some(days), 1.0, 30.0) => days.clone(),
                        Some(_) => return Err(refusal("Connector scan window must be 1 to 30 days.")),
                    };
                    out.insert("mode".into(), s("connectors"));
                    out.insert("days".into(), days);
                }
                _ => return Err(refusal("Choose summary, zip, or connectors import mode.")),
            }
            if let Some(operation) = &operation {
                out.insert("operationId".into(), s(operation));
            }
            if background {
                out.insert("background".into(), Value::Bool(true));
            }
            vec![bot, Value::Object(out)]
        }
        "botMemoryImportStatus" => vec![bot, s(&uuid_of(arg(args, 1), "Invalid operation id.")?)],
        "botMemoryImportConfirm" => {
            let import = trimmed_text(arg(args, 1));
            if !IMPORT_ID.is_match(import) {
                return Err(refusal("Invalid import session id."));
            }
            let Some(items) = arg(args, 2).and_then(Value::as_array).filter(|items| items.len() <= 200) else {
                return Err(refusal("Give up to 200 candidate ids to keep."));
            };
            let mut accepted = Vec::new();
            for item in items {
                let Some(id) = one_line(Some(item), 64) else { return Err(refusal("Invalid candidate id.")) };
                accepted.push(Value::String(id));
            }
            vec![bot, s(import), Value::Array(accepted)]
        }
        "botMemoryImportCancel" => {
            let target = trimmed_text(arg(args, 1));
            if !IMPORT_ID.is_match(target) && !UUID.is_match(target) {
                return Err(refusal("Invalid import or upload id."));
            }
            vec![bot, s(target)]
        }
        _ => return Ok(None),
    }))
}
