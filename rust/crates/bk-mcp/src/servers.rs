//! What a stored MCP server is: the checks on one that is typed in or read from a JSON file.
//!
//! Follows `desktop/desktop/integrations.mjs` (`serverField`, `pairs`, `oauthField`, `parseServers`).
//! A server is a JSON object in `state.mcpServers`. Its secrets (header and environment values, a
//! client secret) are never kept in it: `seal` stores each in the vault and gives back the reference
//! that is kept instead.

use std::{path::Path, sync::LazyLock};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, refuse};
use bk_tools::background::normalize_background_sync;
use regex::Regex;
use url::Url;

/// How many servers can be added.
pub const MAX_SERVERS: usize = 50;
/// How a server's tools may be shown to a bot.
pub const MCP_EXPOSURES: [&str; 3] = ["direct", "deferred", "codemode"];

static SERVER_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$").expect("a fixed pattern"));
/// An environment variable's name.
static ENV_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").expect("a fixed pattern"));
/// A header's name (an HTTP token).
static HEADER_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$").expect("a fixed pattern"));
/// What a working folder's path may not have: control characters and the marks that turn text around.
/// U+200C and U+200D are right in Persian and several Indian languages, so they stay allowed.
static NOT_IN_A_PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("[\u{0}-\u{1f}\u{7f}-\u{9f}\u{61c}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}]").expect("a fixed pattern"));

/// Stores a new secret. Its arguments are the value, its name and its kind ("header", "environment"
/// or "sign-in"); it gives back what the workspace keeps.
pub type Seal<'a> = &'a mut dyn FnMut(&str, &str, &str) -> Result<String>;

/// Gives the way to store one server's secrets: its arguments are the server's id and name, then what `Seal` takes.
pub type SealFor<'a> = &'a mut dyn FnMut(&str, &str, &str, &str, &str) -> Result<String>;

/// `Object.entries`: names that are array indexes come first, by number, then the others as they
/// were written.
pub fn entries(map: &Map) -> Vec<(&String, &Value)> {
    let index = |key: &str| -> Option<u32> {
        let number: u32 = key.parse().ok()?;
        (number != u32::MAX && number.to_string() == key).then_some(number)
    };
    let mut numbered: Vec<(u32, &String, &Value)> = map.iter().filter_map(|(key, value)| index(key).map(|at| (at, key, value))).collect();
    numbered.sort_by_key(|(at, ..)| *at);
    numbered.into_iter().map(|(_, key, value)| (key, value)).chain(map.iter().filter(|(key, _)| index(key).is_none())).collect()
}

fn exposure_field(data: &Value, existing: Option<&Value>) -> Result<Option<String>> {
    let kept = || existing.and_then(|existing| existing.get("exposure")).and_then(Value::as_str).map(str::to_owned);
    let Some(value) = data.get("exposure") else { return Ok(kept()) };
    match value {
        Value::Null => Ok(None),
        Value::String(text) if text.is_empty() => Ok(None),
        Value::String(text) => {
            let clean = js::trim(text).to_lowercase();
            if MCP_EXPOSURES.contains(&clean.as_str()) { Ok(Some(clean)) } else { refuse!("Choose direct, deferred, or codemode for exposure.") }
        }
        _ => refuse!("Choose direct, deferred, or codemode for exposure."),
    }
}

/// `text(value, max, name)` of the module: a non-empty text of up to `max` characters, trimmed.
fn text(value: &Value, max: usize, name: &str) -> Result<String> {
    match value.as_str() {
        Some(text) if !js::trim(text).is_empty() && js::len(text) <= max => Ok(js::trim(text).to_owned()),
        _ => refuse!("Enter a {name} of up to {max} characters."),
    }
}

/// A map of names to strings. A `null` keeps the value already stored under that name, which is
/// refused when `moved` says the server's destination changed. New values go through `seal`.
fn pairs(value: &Value, existing: Option<&Map>, name: &str, seal: Seal, moved: bool) -> Result<Map> {
    if value.is_null() {
        return Ok(Map::new());
    }
    let Some(given) = value.as_object() else { refuse!("Invalid {name}") };
    let mut out = Map::new();
    for (key, item) in entries(given) {
        let key = js::trim(key);
        // The word that was given is not repeated: it may be a value put where a name goes.
        if key.is_empty() || js::len(key) > 200 || key.contains(['\0', '\n', '\r', '=']) {
            refuse!("Invalid {name} name.");
        }
        let known = existing.is_some_and(|existing| existing.contains_key(key));
        // A name that is new must be a name: an environment variable's, or a header's. So "API_KEY=sk-…" and
        // "Authorization: Bearer …" are never saved as a key, where they would be shown.
        if !item.is_null() && !known && !(if name == "header" { &HEADER_NAME } else { &ENV_NAME }).is_match(key) {
            if name == "header" {
                refuse!("A header is given by its name only, such as Authorization. Its value goes in the value.");
            }
            refuse!("An environment value is given by its name only, such as API_KEY. Its value goes in the value.");
        }
        if item.is_null() {
            if !known {
                continue;
            }
            // A saved key goes only where the person sent it. Otherwise an edit could point it somewhere else unseen.
            if moved {
                refuse!("Enter the value for {key} again. You changed where this server sends it.");
            }
            out.insert(key.to_owned(), existing.and_then(|existing| existing.get(key)).cloned().unwrap_or(Value::Null));
            continue;
        }
        let Some(item) = item.as_str().filter(|item| js::len(item) <= 8000 && !item.contains('\0')) else { refuse!("Invalid value for {key}") };
        out.insert(key.to_owned(), Value::from(seal(item, key, name)?));
    }
    if out.len() > 100 {
        refuse!("Too many {name} entries.");
    }
    Ok(out)
}

/// A remote server's sign-in settings. Not given keeps what is stored, `null` or `false` turns sign-in
/// off. A client ID and secret are only needed for a server that doesn't let apps register themselves.
fn oauth_field(data: &Value, existing: Option<&Value>, seal: Seal, moved: bool) -> Result<Option<Map>> {
    let Some(value) = data.get("oauth") else {
        let Some(existing) = existing else { return Ok(None) };
        if moved && existing.truthy("clientSecret") {
            refuse!("Enter the client secret again. You changed where this server sends it.");
        }
        return Ok(Some(existing.as_object().cloned().unwrap_or_default()));
    };
    if value.is_null() || value.as_bool() == Some(false) {
        return Ok(None);
    }
    let Some(value) = value.as_object() else { refuse!("Invalid sign-in settings") };
    let short = |value: &Value, max: usize, name: &str| -> Result<Option<String>> {
        match value {
            Value::Null => Ok(None),
            Value::String(text) if text.is_empty() => Ok(None),
            Value::String(text) if js::len(text) <= max && !text.contains(['\0', '\n', '\r']) => {
                Ok(Some(js::trim(text).to_owned()).filter(|text| !text.is_empty()))
            }
            _ => refuse!("Invalid {name}"),
        }
    };
    let client_id = short(value.at("clientId"), 300, "client ID")?;
    let scope = short(value.at("scope"), 1000, "scopes")?;
    let mut client_secret: Option<String> = None;
    // Where the kept secret was first used. A newly entered secret starts without one.
    let mut bound_to: Option<Value> = None;
    let given = value.get("clientSecret");
    if given == Some(&Value::Null) {
        if let Some(kept) = existing.filter(|existing| existing.truthy("clientSecret")) {
            let before = kept.text("clientId").unwrap_or_default();
            if moved || before != client_id.as_deref().unwrap_or_default() {
                refuse!("Enter the client secret again. You changed the server or the client it belongs to.");
            }
            client_secret = kept.text("clientSecret").map(str::to_owned);
            bound_to = Some(kept.at("boundTo").clone()).filter(|bound| bound.is_string() && bound.as_str() != Some(""));
        }
    } else if let Some(secret) = given.filter(|secret| !secret.is_null() && secret.as_str() != Some("")) {
        let Some(secret) = secret.as_str().filter(|secret| js::len(secret) <= 4000 && !secret.contains('\0')) else { refuse!("Invalid client secret") };
        if client_id.is_none() {
            refuse!("A client secret needs its client ID.");
        }
        client_secret = Some(seal(secret, "client secret", "sign-in")?);
    }
    let mut out = Map::new();
    out.set("clientId", client_id);
    out.set("scope", scope);
    out.set("clientSecret", client_secret);
    out.set("boundTo", bound_to);
    Ok(Some(out))
}

/// `path.isAbsolute` of this computer's system.
pub fn is_absolute(path: &str) -> bool {
    if cfg!(windows) {
        let mut chars = path.chars();
        let drive = chars.next().is_some_and(|c| c.is_ascii_alphabetic()) && chars.next() == Some(':') && matches!(chars.next(), Some('/' | '\\'));
        drive || path.starts_with(['/', '\\'])
    } else {
        path.starts_with('/')
    }
}

/// `path.resolve(base, relative)` without looking at the disk.
pub fn resolve(base: &str, relative: &str) -> String {
    if cfg!(windows) {
        // Windows' own rules: its separator, and the drive or share of the base.
        let joined = Path::new(base).join(relative);
        return std::path::absolute(&joined).unwrap_or(joined).to_string_lossy().into_owned();
    }
    let joined = if is_absolute(relative) { relative.to_owned() } else { format!("{}/{}", base.trim_end_matches('/'), relative) };
    let mut parts: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    format!("/{}", parts.join("/"))
}

/// Checks one server as typed in the form or read from a JSON file, and gives what the workspace
/// keeps. `existing` supplies kept secrets, and `seal` stores new ones.
pub fn server_field(data: &Value, existing: Option<&Value>, seal: Seal) -> Result<Map> {
    if !data.is_object() {
        refuse!("Invalid MCP server");
    }
    let name = data.text("name").map(js::trim).unwrap_or_default();
    if !SERVER_NAME.is_match(name) {
        refuse!("Name the server with letters, numbers, dashes or underscores (up to 48), starting with a letter or number.");
    }
    let kind: Value = match data.at("type") {
        Value::String(kind) if kind == "local" => Value::from("stdio"),
        Value::Null => Value::from(if data.truthy("url") { "http" } else { "stdio" }),
        other => other.clone(),
    };
    let exposure = exposure_field(data, existing)?;
    let background_sync = match data.get("backgroundSync") {
        None => existing.and_then(|existing| existing.text("backgroundSync")).map(str::to_owned),
        Some(setting) => normalize_background_sync(setting)?.map(str::to_owned),
    };
    let record_types = match data.get("recordTypes") {
        None => existing.and_then(|existing| existing.get("recordTypes")).cloned(),
        Some(types) => bk_team::proactive_rules::normalize_record_types(Some(types))?.map(Value::from),
    };
    let mut out = Map::new();
    out.put("name", name);
    out.put("type", kind.clone());
    out.put("enabled", !data.no("enabled"));
    out.set("exposure", exposure);
    out.set("backgroundSync", background_sync);
    out.set("recordTypes", record_types);
    if matches!(kind.as_str(), Some("http" | "sse")) {
        let given = if data.at("url").is_null() { String::new() } else { js::string(data.at("url")) };
        let Ok(url) = Url::parse(js::trim(&given)) else { refuse!("Enter the server's full web address, starting with https://") };
        if !matches!(url.scheme(), "http" | "https") {
            refuse!("MCP servers need an http:// or https:// address.");
        }
        let moved = existing.is_some_and(|existing| existing.text("url") != Some(url.as_str()));
        let oauth = oauth_field(data, existing.map(|existing| existing.at("oauth")).filter(|oauth| bk_base::json::truthy(oauth)), seal, moved)?;
        out.put("url", url.as_str());
        let headers = pairs(data.at("headers"), existing.and_then(|existing| existing.object("headers")), "header", seal, moved)?;
        out.put("headers", Value::Object(headers));
        if let Some(oauth) = oauth {
            out.put("oauth", Value::Object(oauth));
        }
        return Ok(out);
    }
    if kind.as_str() != Some("stdio") {
        refuse!("Choose a local command or a web address for this server.");
    }
    let command = text(data.at("command"), 2000, "command")?;
    let args = match data.at("args") {
        Value::Null => Vec::new(),
        Value::Array(list) => list.clone(),
        _ => refuse!("Invalid arguments for {name}"),
    };
    if args.len() > 200 || args.iter().any(|arg| !arg.as_str().is_some_and(|arg| js::len(arg) <= 8000 && !arg.contains('\0'))) {
        refuse!("Invalid arguments for {name}");
    }
    let cwd = if data.at("cwd").is_null() { data.at("workingDirectory") } else { data.at("cwd") };
    if !cwd.is_null() && cwd.as_str() != Some("") && !cwd.as_str().is_some_and(is_absolute) {
        refuse!("The working folder needs a full path.");
    }
    // (A path is shown to a person before the program starts: it must be one that can be shown as it is.)
    if cwd.as_str().is_some_and(|cwd| NOT_IN_A_PATH.is_match(cwd)) {
        refuse!("The working folder's path has characters that can't be shown. Choose another folder.");
    }
    let moved = existing.is_some_and(|existing| {
        existing.text("command") != Some(command.as_str())
            || js::stringify(&Value::Array(existing.list("args").to_vec())) != js::stringify(&Value::Array(args.clone()))
    });
    out.put("command", command);
    out.put("args", Value::Array(args));
    let env = pairs(data.at("env"), existing.and_then(|existing| existing.object("env")), "environment", seal, moved)?;
    out.put("env", Value::Object(env));
    if let Some(cwd) = cwd.as_str().filter(|cwd| !cwd.is_empty()) {
        out.put("cwd", cwd);
    }
    Ok(out)
}

/// A server of an MCP JSON document, with the id its secrets were stored under.
pub struct Parsed {
    pub id: String,
    pub server: Map,
}

/// The servers in an MCP JSON document: its "mcpServers" (or VS Code's "servers") object. `base` is the
/// folder a relative working folder is read from. `seal_for(id, name)` gives the way to store that
/// server's secrets.
pub fn parse_servers(json: &Value, base: Option<&Path>, seal_for: SealFor) -> Result<Vec<Parsed>> {
    let data = match json {
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(data) => data,
            Err(_) => refuse!("That isn't valid JSON."),
        },
        other => other.clone(),
    };
    let mut servers = &data;
    for key in ["mcpServers", "servers"] {
        let found = data.at(key);
        if bk_base::json::truthy(found) {
            servers = found;
            break;
        }
    }
    let servers = match servers {
        Value::Object(map) if !map.is_empty() => map,
        _ => refuse!(r#"Use JSON with an "mcpServers" object, such as {{ "mcpServers": {{ "name": {{ "command": "npx", "args": ["…"] }} }} }}."#),
    };
    let mut out = Vec::new();
    for (name, cfg) in entries(servers) {
        if !cfg.is_object() {
            refuse!("Invalid MCP server entry: {name}");
        }
        let cwd = if bk_base::json::truthy(cfg.at("workingDirectory")) { cfg.at("workingDirectory") } else { cfg.at("cwd") };
        let clean = clean_name(name);
        // Each server gets its id here, so its secrets are stored under it from the start.
        let id = bk_base::uuid();
        let mut given = cfg.clone();
        given.put("name", clean.as_str());
        given.drop_field("oauth");
        if let (Some(cwd), Some(base)) = (cwd.as_str().filter(|cwd| !cwd.is_empty()), base) {
            given.put("cwd", resolve(&base.to_string_lossy(), cwd));
        }
        let mut seal = |value: &str, key: &str, kind: &str| seal_for(&id, &clean, value, key, kind);
        let server = server_field(&given, None, &mut seal)?;
        out.push(Parsed { id, server });
    }
    Ok(out)
}

/// `name.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+/, "").slice(0, 48)`.
fn clean_name(name: &str) -> String {
    static OTHER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^A-Za-z0-9_-]+").expect("a fixed pattern"));
    let replaced = OTHER.replace_all(js::trim(name), "-");
    js::head(replaced.trim_start_matches('-'), 48).to_owned()
}

/// A refusal for a name that is no server's.
pub fn missing() -> Error {
    Error::new("This MCP server no longer exists.")
}
