//! What a request for private input means, checked before anyone is asked
//! (`desktop/desktop/secure-input.mjs`: `describe`, `validateEnvExec`, `validateHttpsHeader`,
//! `secureAnswer` and the small cleaners around them).
//!
//! A plan holds descriptions only: where a value goes, and what each field is called. It is what
//! the card shows and what the bot is told of. The values themselves are never part of it.

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Json, JsonMut, Map, Result, Value, js, json, refuse};
use regex::Regex;
use url::Url;

use crate::{
    coverage::Script,
    text::{has_control, label},
    trusted::{Options as TrustOptions, resolve_trusted_executable},
};

pub const MAX_SECURE_FIELDS: usize = 12;
pub const SECURE_FIELD_KINDS: [&str; 10] = ["password", "code", "secret", "text", "card-number", "card-expiry", "card-cvv", "card-holder", "id-number", "date"];
pub const SECURE_PRESETS: [&str; 2] = ["payment-card", "id-card"];
pub const CREDENTIAL_FIELD_SOURCES: [&str; 26] = [
    "value",
    "username",
    "totp",
    "number",
    "cvv",
    "pin",
    "cardholderName",
    "expiryMonth",
    "expiryYear",
    "expiryYearShort",
    "expiry",
    "billingZip",
    "billingAddress",
    "brand",
    "cardType",
    "last4",
    "documentNumber",
    "idType",
    "holderName",
    "issuer",
    "state",
    "country",
    "issueDate",
    "expiryDate",
    "dateOfBirth",
    "address",
];
/// Every operation `request_secure_input` can describe, with the words the card says of it.
pub const OPERATIONS: [(&str, &str); 8] = [
    ("https_form", "POST these fields as a form to"),
    ("bearer_get", "Send this value as an Authorization bearer token in a GET request to"),
    ("https_header", "Send this value in an HTTPS request header to"),
    ("page_fill", "Fill the named inputs on the open browser page at"),
    ("page_fill_submit", "Fill and submit the named inputs on the open browser page at"),
    ("extension_fill", "Fill the named inputs on the open browser page at"),
    ("native_fill", "Fill the secure field in the native desktop app"),
    ("git_read", "Check read access to this Git repository using its HTTPS refs endpoint and a bearer token at"),
];
/// What `request_secure_input` offers a model.
pub const REQUEST_SECURE_SCHEMA_OPS: [&str; 6] = ["page_fill", "native_fill", "https_form", "bearer_get", "https_header", "git_read"];
/// What `use_credential` offers a model.
pub const USE_CREDENTIAL_SCHEMA_OPS: [&str; 6] = ["page_fill", "native_fill", "https_form", "bearer_get", "https_header", "env_exec"];
/// What `use_credential` accepts.
pub const CREDENTIAL_OPS: [&str; 9] =
    ["page_fill", "page_fill_submit", "extension_fill", "native_fill", "https_form", "bearer_get", "https_header", "env_exec", "app_fill"];
const HTTP_METHODS: [&str; 5] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/// Environment variables a secret may never be put in: they change what a program loads or runs.
pub const BLOCKED_ENV_VARS: [&str; 44] = [
    "PATH",
    "IFS",
    "SHELL",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "ENV",
    "BASH_ENV",
    "ZDOTDIR",
    "CDPATH",
    "GLOBIGNORE",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "NODE_PATH",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PYTHONHOME",
    "PYTHONUSERBASE",
    "RUBYOPT",
    "RUBYLIB",
    "PERL5OPT",
    "PERL5LIB",
    "PERLLIB",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
    "CLASSPATH",
    "GIT_SSH_COMMAND",
    "GIT_EXEC_PATH",
    "GIT_TEMPLATE_DIR",
    "GIT_CONFIG_PARAMETERS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "LD_DEBUG",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
    "DYLD_FALLBACK_LIBRARY_PATH",
];
const FORBIDDEN_HTTP_HEADERS: [&str; 9] =
    ["host", "content-length", "transfer-encoding", "connection", "upgrade", "cookie", "origin", "referer", "proxy-authorization"];
/// The names an object has of its own in JavaScript: a field can't be called any of them.
const OBJECT_NAMES: [&str; 12] = [
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "__proto__",
];
const LOCAL_HOSTS: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];

static HEADER_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9-]{1,64}$").expect("a fixed pattern"));
static ENV_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$").expect("a fixed pattern"));

fn blocked_env(upper: &str) -> bool {
    BLOCKED_ENV_VARS.contains(&upper) || upper.starts_with("LD_") || upper.starts_with("DYLD_")
}

/// The words the card says of an operation.
pub fn operation_words(operation: &str) -> Option<&'static str> {
    OPERATIONS.iter().find(|(name, _)| *name == operation).map(|(_, words)| *words)
}

/// `FIELD_KEY_RE`: a letter or `_`, then up to 127 of letters, digits, `_`, `-`, and `.` before one of those.
pub fn is_field_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-';
    if bytes.is_empty() || bytes.len() > 128 || !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    bytes.iter().enumerate().skip(1).all(|(at, &byte)| plain(byte) || (byte == b'.' && bytes.get(at + 1).is_some_and(|&next| plain(next))))
}

/// `new URL(value)` with what a plan needs of it, or nothing when it is no address.
pub fn parse_address(value: &Value) -> Option<Url> {
    Url::parse(&js::string(value)).ok()
}

fn has_login_query_or_fragment(address: &Url) -> bool {
    !address.username().is_empty()
        || address.password().is_some_and(|password| !password.is_empty())
        || address.query().is_some_and(|query| !query.is_empty())
        || address.fragment().is_some_and(|fragment| !fragment.is_empty())
}

/// The host name as JavaScript's `URL.hostname` writes it (an IPv6 address in brackets).
pub fn host_name(address: &Url) -> String {
    address.host_str().unwrap_or_default().to_owned()
}

fn check_address(address: &Url, allow_local_http: bool) -> Result<()> {
    let local_http = allow_local_http && address.scheme() == "http" && LOCAL_HOSTS.contains(&host_name(address).as_str());
    if (address.scheme() != "https" && !local_http) || has_login_query_or_fragment(address) || address.as_str().len() > 2048 {
        refuse!("Use an HTTPS address without credentials, a query or a fragment.");
    }
    Ok(())
}

/// What `submit` asks of a form: nothing, a plain submit (`{}`), or how to find its button.
pub fn clean_submit(submit: &Value) -> Result<Option<Map>> {
    match submit {
        Value::Null | Value::Bool(false) => return Ok(None),
        Value::Bool(true) => return Ok(Some(Map::new())),
        Value::Object(_) => {}
        _ => refuse!("Invalid submit configuration."),
    }
    let mut out = Map::new();
    for (key, limit) in [("ref", 64), ("selector", 200), ("buttonText", 100)] {
        if submit.has(key) {
            out.put(key, label(submit.at(key), limit)?);
        }
    }
    if submit.yes("pressEnter") {
        out.put("pressEnter", true);
    }
    Ok(Some(out))
}

/// Where a fill goes: a browser and a tab, or a window's element.
pub fn parse_target(target: &Value, operation: &str) -> Result<Option<Map>> {
    let whole_from_one = |key: &str| target.whole(key).filter(|number| *number >= 1);
    if operation == "native_fill" {
        if !target.is_object() {
            refuse!("native_fill requires target: {{ pid, element_token, window_id?, app?, window_title? }}.");
        }
        let Some(pid) = whole_from_one("pid") else { refuse!("target.pid must be a positive integer for native_fill.") };
        let mut out = Map::new();
        out.put("pid", pid);
        out.put("element_token", label(target.at("element_token"), 120)?);
        if target.has("window_id") {
            out.put("window_id", label(&Value::from(js::string(target.at("window_id"))), 120)?);
        }
        if target.has("app") {
            out.put("app", label(target.at("app"), 120)?);
        }
        if target.has("window_title") {
            out.put("window_title", label(target.at("window_title"), 160)?);
        }
        return Ok(Some(out));
    }
    if target.is_null() {
        return Ok(None);
    }
    if !["page_fill", "page_fill_submit", "extension_fill"].contains(&operation) {
        refuse!("target is only supported for page_fill and native_fill.");
    }
    if !target.is_object() {
        refuse!("target must be an object with browser and/or tabId.");
    }
    let mut out = Map::new();
    if target.has("browser") {
        out.put("browser", label(target.at("browser"), 120)?);
    }
    if target.has("tabId") {
        let Some(tab) = whole_from_one("tabId") else { refuse!("target.tabId must be a positive integer.") };
        out.put("tabId", tab);
    }
    Ok((!out.is_empty()).then_some(out))
}

/// Checks a request for private input and describes it. `args` is what the model gave
/// (`title`, `operation`, `url`, `fields`, `preset`, `submit`, `header`, `prefix`, `method`, `body`).
pub fn describe(args: &Value, allow_local_http: bool) -> Result<Value> {
    let operation = args.text("operation").filter(|name| operation_words(name).is_some());
    let Some(operation) = operation else { refuse!("Choose a supported secure operation.") };
    let preset = args.at("preset");
    if args.has("preset") && !preset.as_str().is_some_and(|preset| SECURE_PRESETS.contains(&preset)) {
        refuse!("Choose a supported secure input preset (payment-card or id-card).");
    }
    let mut address = None;
    if operation == "native_fill" {
        if args.has("url") && args.at("url") != "" {
            let Some(parsed) = parse_address(args.at("url")) else { refuse!("Provide a valid HTTPS destination or omit url for native_fill.") };
            check_address(&parsed, allow_local_http)?;
            address = Some(parsed);
        }
    } else {
        let Some(parsed) = args.has("url").then(|| parse_address(args.at("url"))).flatten() else { refuse!("Provide the full HTTPS destination.") };
        check_address(&parsed, allow_local_http)?;
        address = Some(parsed);
    }
    let fields = args.list("fields");
    let single = ["bearer_get", "git_read", "https_header", "native_fill"].contains(&operation);
    if !args.at("fields").is_array() || fields.is_empty() || fields.len() > MAX_SECURE_FIELDS || (single && fields.len() != 1) {
        refuse!("Request one token or field for this operation, or one to twelve fields for a form.");
    }
    let mut keys: HashSet<&str> = HashSet::new();
    let mut clean = Vec::new();
    for field in fields {
        let key = field.text("key").filter(|key| {
            is_field_key(key)
                && *key != "prototype"
                && !OBJECT_NAMES.contains(key)
                && !keys.contains(key)
                && field.text("kind").is_some_and(|kind| SECURE_FIELD_KINDS.contains(&kind))
        });
        let Some(key) = key else { refuse!("Use distinct field keys and supported field types.") };
        if field.has("credentialField") && !field.text("credentialField").is_some_and(|source| CREDENTIAL_FIELD_SOURCES.contains(&source)) {
            refuse!("Use a supported credentialField name.");
        }
        keys.insert(key);
        let mut cleaned = Map::new();
        cleaned.put("key", key);
        cleaned.put("label", label(field.at("label"), 100)?);
        cleaned.put("kind", field.at("kind").clone());
        if field.truthy("hint") {
            cleaned.put("hint", label(field.at("hint"), 200)?);
        }
        if field.yes("optional") {
            cleaned.put("optional", true);
        }
        if field.truthy("credentialField") {
            cleaned.put("credentialField", field.at("credentialField").clone());
        }
        for (name, limit) in [("name", 128), ("id", 128), ("ref", 64), ("selector", 200)] {
            if field.text(name).is_some_and(|text| !js::trim(text).is_empty()) {
                cleaned.put(name, label(field.at(name), limit)?);
            }
        }
        clean.push(Value::Object(cleaned));
    }
    let mut plan = Map::new();
    plan.put("title", label(args.at("title"), 150)?);
    plan.put("operation", operation);
    if json::truthy(preset) {
        plan.put("preset", preset.clone());
    }
    if let Some(address) = &address {
        plan.put("url", address.as_str());
        plan.put("origin", address.origin().ascii_serialization());
    }
    plan.put("fields", clean);
    if address.as_ref().is_some_and(|address| address.scheme() == "http") {
        plan.put("allowLocalHttp", true);
    }
    match operation {
        "page_fill_submit" => {
            let submit = if args.at("submit").is_null() { &Value::Bool(true) } else { args.at("submit") };
            plan.put("submit", clean_submit(submit)?.map_or(Value::Null, Value::Object));
        }
        "page_fill" | "extension_fill" => {
            if let Some(cleaned) = clean_submit(args.at("submit"))? {
                plan.put("submit", cleaned);
            }
        }
        "https_header" => {
            let http = validate_https_header(args)?;
            plan.put("http", http.to_value());
        }
        _ => {}
    }
    Ok(Value::Object(plan))
}

/// How a request with a secret in one header is sent.
#[derive(Clone, Debug, PartialEq)]
pub struct HttpsHeader {
    pub header: String,
    pub prefix: String,
    pub method: String,
    pub body: Option<String>,
    pub extra_headers: Vec<(String, String)>,
}

impl HttpsHeader {
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.put("header", self.header.as_str());
        out.put("prefix", self.prefix.as_str());
        out.put("method", self.method.as_str());
        if let Some(body) = &self.body {
            out.put("body", body.as_str());
        }
        let extra: Map = self.extra_headers.iter().map(|(key, value)| (key.clone(), Value::from(value.as_str()))).collect();
        out.put("extraHeaders", extra);
        Value::Object(out)
    }
}

/// An object's own entries in the order JavaScript lists them: whole-number names first, as numbers.
pub fn js_entries(fields: &Map) -> Vec<(&String, &Value)> {
    let index = |key: &str| key.parse::<u32>().ok().filter(|number| *number != u32::MAX && number.to_string() == key);
    let mut numbered: Vec<_> = fields.iter().filter_map(|(key, value)| index(key).map(|at| (at, key, value))).collect();
    numbered.sort_by_key(|(at, ..)| *at);
    numbered.into_iter().map(|(_, key, value)| (key, value)).chain(fields.iter().filter(|(key, _)| index(key).is_none())).collect()
}

/// Checks how a request with a secret in a header is made. `input` holds `header`, `prefix`, `method`,
/// `body` and `extraHeaders`, each of them optional.
pub fn validate_https_header(input: &Value) -> Result<HttpsHeader> {
    let given = |key: &str| input.has(key).then(|| input.at(key));
    let header = match given("header") {
        None => "Authorization",
        Some(value) => value.as_str().map_or("", js::trim),
    };
    if !HEADER_NAME.is_match(header) || FORBIDDEN_HTTP_HEADERS.contains(&header.to_ascii_lowercase().as_str()) {
        refuse!("Choose a valid HTTP header name for secret injection.");
    }
    let prefix = match given("prefix") {
        None => "",
        Some(value) => value.as_str().unwrap_or(""),
    };
    if js::len(prefix) > 64 || prefix.contains(['\r', '\n', '\0']) || has_control(prefix) {
        refuse!("Invalid header value prefix.");
    }
    let method = match given("method") {
        Some(value) if json::truthy(value) => js::string(value),
        _ => "GET".to_owned(),
    };
    let method = js::trim(&method).to_uppercase();
    if !HTTP_METHODS.contains(&method.as_str()) {
        refuse!("HTTP method must be GET, POST, PUT, PATCH, or DELETE.");
    }
    let mut body = None;
    let mut content_type = false;
    if let Some(sent) = given("body").filter(|body| !body.is_null()) {
        if method == "GET" {
            refuse!("GET requests cannot include a request body.");
        }
        match sent {
            Value::String(text) => {
                if js::len(text) > 65_536 {
                    refuse!("Request body is too large.");
                }
                body = Some(text.clone());
            }
            Value::Object(_) => {
                let text = js::stringify(sent);
                if js::len(&text) > 65_536 {
                    refuse!("Request body is too large.");
                }
                body = Some(text);
                content_type = true;
            }
            _ => refuse!("Request body must be a string or JSON object."),
        }
    }
    let mut extra: Vec<(String, String)> = Vec::new();
    if let Some(Value::Object(fields)) = given("extraHeaders") {
        for (key, value) in js_entries(fields) {
            if !HEADER_NAME.is_match(key) {
                refuse!("Invalid extra header name.");
            }
            let lower = key.to_ascii_lowercase();
            if FORBIDDEN_HTTP_HEADERS.contains(&lower.as_str()) || lower == header.to_ascii_lowercase() {
                continue;
            }
            match value.as_str() {
                Some(text) if js::len(text) <= 1024 && !text.contains(['\r', '\n', '\0']) && !has_control(text) => extra.push((key.clone(), text.to_owned())),
                _ => refuse!("Invalid extra header value."),
            }
        }
    }
    if content_type && !extra.iter().any(|(key, _)| key.eq_ignore_ascii_case("content-type")) {
        extra.push(("Content-Type".to_owned(), "application/json".to_owned()));
    }
    Ok(HttpsHeader { header: header.to_owned(), prefix: prefix.to_owned(), method, body, extra_headers: extra })
}

/// A command to run with a secret in its environment, checked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecSpec {
    pub resolved_path: String,
    pub exe_sha256: String,
    pub args: Vec<String>,
    pub env_var: String,
    pub cwd: Option<String>,
    pub timeout_ms: u64,
    /// The script, when the program is an interpreter that was given one.
    pub script: Option<Script>,
}

impl ExecSpec {
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.put("command", self.resolved_path.as_str());
        out.put("resolvedPath", self.resolved_path.as_str());
        out.put("exeSha256", self.exe_sha256.as_str());
        out.put("args", self.args.iter().map(|arg| Value::from(arg.as_str())).collect::<Vec<_>>());
        out.put("envVar", self.env_var.as_str());
        out.set("cwd", self.cwd.as_deref());
        out.put("timeoutMs", self.timeout_ms);
        if let Some(script) = &self.script {
            out.put("script", json::json!({"path": script.path, "sha256": script.sha256, "before": script.before}));
        }
        Value::Object(out)
    }

    /// The spec a plan holds, read again.
    pub fn from_value(value: &Value) -> Option<Self> {
        Some(Self {
            resolved_path: value.text("resolvedPath")?.to_owned(),
            exe_sha256: value.text("exeSha256")?.to_owned(),
            args: value.texts("args").into_iter().map(str::to_owned).collect(),
            env_var: value.text("envVar")?.to_owned(),
            cwd: value.text("cwd").map(str::to_owned),
            timeout_ms: u64::try_from(value.whole("timeoutMs")?).ok()?,
            script: value.at("script").is_object().then(|| {
                let script = value.at("script");
                Script {
                    path: script.text("path").unwrap_or_default().to_owned(),
                    sha256: script.text("sha256").unwrap_or_default().to_owned(),
                    before: script.whole("before").and_then(|before| usize::try_from(before).ok()).unwrap_or(0),
                }
            }),
        })
    }
}

/// Checks a command, its arguments and the variable the secret goes in. `input` holds `command`,
/// `args`, `envVar`, `cwd`, `timeoutMs`, and `resolvedPath`, `exeSha256` and `script` of an approval to hold it to.
pub fn validate_env_exec(input: &Value, trusted_dirs: Option<&[String]>) -> Result<ExecSpec> {
    let command = input.text("command").map_or("", js::trim);
    if command.is_empty() || js::len(command) > 512 || command.contains('\0') || command.chars().any(js::is_space) || has_control(command) {
        refuse!("Provide a single absolute path to a trusted executable without spaces or shell operators.");
    }
    let mut options = TrustOptions::host();
    options.trusted_dirs = trusted_dirs;
    let resolved = resolve_trusted_executable(command, &options)?;
    if json::truthy(input.at("resolvedPath")) && input.text("resolvedPath") != Some(resolved.resolved_path.as_str()) {
        refuse!("Executable canonical path does not match the approved executable.");
    }
    if json::truthy(input.at("exeSha256")) && js::string(input.at("exeSha256")).to_lowercase() != resolved.exe_sha256.to_lowercase() {
        refuse!("Executable identity changed since approval; re-approval required.");
    }
    let named = |path: &str| {
        let lower = path.rsplit('/').next().unwrap_or("").to_lowercase();
        lower.strip_suffix(".exe").map_or(lower.clone(), str::to_owned)
    };
    let (asked, real) = (named(command), named(&resolved.resolved_path));
    let args_given = if input.has("args") { input.at("args") } else { &Value::Array(Vec::new()) };
    let Some(list) = args_given.as_array().filter(|list| list.len() <= 64) else { refuse!("env_exec args must be an array of up to 64 strings.") };
    let mut args = Vec::new();
    for arg in list {
        match arg.as_str() {
            Some(text) if js::len(text) <= 4096 && !text.contains('\0') => args.push(text.to_owned()),
            _ => refuse!("Each env_exec argument must be a string without null bytes."),
        }
    }
    if asked == "git" || real == "git" {
        for arg in &args {
            if arg == "-c"
                || arg == "--config-env"
                || arg.starts_with("--config-env=")
                || arg.starts_with("--upload-pack")
                || arg.starts_with("--receive-pack")
                || arg.starts_with("--exec-path")
            {
                refuse!("Refused to pass arbitrary-execution git flag \"{arg}\" in env_exec.");
            }
        }
    }
    let env_name = input.text("envVar").map_or("", js::trim);
    if !ENV_NAME.is_match(env_name) {
        refuse!("Provide a valid environment variable name (letters, digits, underscores).");
    }
    if blocked_env(&env_name.to_uppercase()) {
        refuse!("Environment variable \"{env_name}\" cannot be used for secret injection.");
    }
    let cwd = input.text("cwd").map(js::trim).filter(|cwd| !cwd.is_empty());
    if let Some(cwd) = cwd
        && (cwd.contains(['\0', '\r', '\n']) || js::len(cwd) > 1024)
    {
        refuse!("Invalid working directory.");
    }
    let timeout_ms = if input.has("timeoutMs") {
        let asked = js::to_number(input.at("timeoutMs"));
        let asked = if asked.is_nan() || asked == 0.0 { 30_000.0 } else { asked };
        asked.clamp(1000.0, 120_000.0) as u64
    } else {
        30_000
    };
    let script = match crate::coverage::held(input)? {
        Some(script) => Some(script),
        None => crate::coverage::script_of([command, &resolved.resolved_path], &args, cwd),
    };
    Ok(ExecSpec {
        script,
        resolved_path: resolved.resolved_path,
        exe_sha256: resolved.exe_sha256,
        args,
        env_var: env_name.to_owned(),
        cwd: cwd.map(str::to_owned),
        timeout_ms,
    })
}

/// The answer to a private card, checked against its fields: `{ action: "cancel" }`, or the values
/// by field key in the card's order, each one text of 1 to 32,000 units without a NUL (an optional
/// field may be left out or empty).
pub fn secure_answer(view: &Value, answer: &Value) -> Result<Value> {
    if answer.text("action") == Some("cancel") {
        return Ok(json::json!({"action": "cancel"}));
    }
    let fields = view.list("fields");
    let content = answer.at("content");
    let known = |key: &str| fields.iter().any(|field| field.text("key") == Some(key));
    let values = match content {
        Value::Object(values) if answer.text("action") == Some("accept") && values.keys().all(|key| known(key)) => values,
        _ => refuse!("Check the secure fields and try again."),
    };
    let mut out = Map::new();
    for field in fields {
        let key = field.text("key").unwrap_or_default();
        let value = values.get(key);
        if field.truthy("optional") && value.is_none_or(|value| value == "") {
            continue;
        }
        match value.and_then(Value::as_str) {
            Some(text) if !text.is_empty() && js::len(text) <= 32_000 && !text.contains('\0') => out.put(key, text),
            _ => refuse!("Fill in the required secure fields."),
        }
    }
    Ok(json::json!({"action": "accept", "content": Value::Object(out)}))
}

/// What a card says of the values it asks for: each field's label and where it goes.
pub fn field_lines(plan: &Value) -> Vec<String> {
    plan.list("fields").iter().map(|field| format!("{} → {}", field.text("label").unwrap_or_default(), field.text("key").unwrap_or_default())).collect()
}
