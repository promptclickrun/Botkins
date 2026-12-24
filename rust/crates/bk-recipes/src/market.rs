//! Market recipes: the signed catalog, the checks a download passes, the preview card and the review
//! bundle for publishing (`link/recipe-market.mjs`, shared byte for byte with the phone's host).
//!
//! A recipe from a market is somebody else's. The catalog is signed, every download is held to the
//! length and digest the catalog gives, and the recipe passes the same size limits and refusals as
//! one the person writes, before anything is drawn.

use std::{collections::HashSet, sync::LazyLock};

use base64::Engine as _;
use bk_a2ui::{
    component::{ComponentOptions, LegacyIds, validate_component_ids},
    consts::{A2UI_BASIC_COMPONENTS, A2UI_BOTKINS_CATALOG_ID, A2UI_BOTKINS_CATALOG_VERSION, A2UI_BOTKINS_COMPONENTS},
    summary::summarize_a2ui_surface,
    surface::{ApplyMeta, ApplyOptions, apply_a2ui_messages},
};
use bk_base::{Error, Json, Map, Result, Value, js, refuse};
use regex::Regex;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{
    jsfmt::js_parse,
    library::hex,
    recipe::{
        A2UI_RECIPE_FORMAT, A2UI_RECIPE_PROTOCOL_VERSION, A2UI_RECIPE_SCHEMA_VERSION, LIMITS, Problem, ValidateOptions, parse_recipe_id, resolve_recipe_studio,
        validate_recipe,
    },
    util::{entries, forbidden, join, js_regex, json_bytes},
};

pub const RECIPE_MARKET: &str = "https://recipes.botkins.app";
pub const RECIPE_MARKET_CATALOG_PATH: &str = "/v1/recipes/catalog.json";
pub const RECIPE_MARKET_KEY_ID: &str = "botkins-recipes-ed25519-v1";
/// The pinned release signing key (SPKI DER, base64) for `/v1/recipes/catalog.json`.
pub const RECIPE_MARKET_PUBLIC_KEY: &str = "MCowBQYDK2VwAyEAKCc26OZQAl2XSkLKngh8b1S0VjjezeGGd/1fpU4Aj/w=";
/// The calls of the market.
pub const RECIPE_MARKET_METHODS: [&str; 4] = ["market.recipeList", "market.recipePreview", "market.recipeInstall", "market.recipeUninstall"];
/// The newest catalog of cards this host draws.
pub const CURRENT_A2UI_CATALOG_VERSION: i64 = A2UI_BOTKINS_CATALOG_VERSION as i64;
/// The most bytes of a catalog.
pub const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;

static SEMVER: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$", false));
static TAG: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-z0-9][a-z0-9-]{0,31}$", false));
static AUTHOR_ID: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-z0-9][a-z0-9-]{0,31}$", false));
static SHA256: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[0-9a-f]{64}$", false));
static LICENSE: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[A-Za-z0-9.+-]{1,64}$", false));
static DATE: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^\d{4}-\d{2}-\d{2}$", false));
static DATETIME: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$", false));
static DANGEROUS: LazyLock<Regex> =
    LazyLock::new(|| js_regex(r"<\s*(?:script|iframe|object|embed|svg|style|link|meta)\b|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html", true));
static PRIVATE_V4: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^(127\.|10\.|192\.168\.|169\.254\.|0\.)", false));
static PRIVATE_172: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^172\.(1[6-9]|2\d|3[01])\.", false));

const TOP_KEYS: [&str; 14] = [
    "format",
    "schemaVersion",
    "protocolVersion",
    "id",
    "version",
    "author",
    "title",
    "description",
    "tags",
    "minCatalogVersion",
    "dataSchema",
    "sampleData",
    "components",
    "studio",
];
const PERMISSION_FLAG_KEYS: [&str; 4] = ["allowMembers", "sendDataModel", "allowedCallers", "inlineCatalogs"];
const DATA_ACTION_KEYS: [&str; 6] = ["action", "actions", "onAction", "functionCall", "@call", "event"];
const FORBIDDEN_COMPONENTS: [&str; 3] = ["Image", "Video", "AudioPlayer"];
const FORBIDDEN_EVENT_NAMES: [&str; 5] = ["dispatch", "exec", "shell", "eval", "system"];
const SAFE_SCHEMA_TYPES: [&str; 6] = ["object", "array", "string", "number", "integer", "boolean"];
const SAFE_SCHEMA_FORMATS: [&str; 3] = ["uri", "date", "date-time"];
const SAFE_SCHEMA_KEYS: [&str; 15] = [
    "type",
    "title",
    "description",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "enum",
    "format",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minimum",
    "maximum",
];

fn problem(errors: &mut Vec<Problem>, path: impl Into<String>, message: impl Into<String>) {
    errors.push(Problem::new(path, message));
}

fn dangerous(text: &str) -> bool {
    DANGEROUS.is_match(text)
}

/// Deterministic JSON with sorted keys.
pub fn canonical_recipe_json(value: &Value) -> String {
    js::stringify(&sorted(value))
}

fn sorted(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|a, b| crate::util::utf16_cmp(a, b));
            Value::Object(keys.into_iter().map(|key| (key.clone(), sorted(&fields[key]))).collect())
        }
        other => other.clone(),
    }
}

/// A catalog's canonical JSON without its signature: what the signature is over.
pub fn canonical_catalog_payload(catalog: &Value) -> Result<String> {
    let Some(fields) = catalog.as_object() else { refuse!("Invalid recipe catalog.") };
    let mut unsigned = fields.clone();
    unsigned.shift_remove("signature");
    Ok(canonical_recipe_json(&Value::Object(unsigned)))
}

/// Whether a link is public HTTPS without credentials or a private or local host.
pub fn is_safe_public_https_url(value: &Value) -> bool {
    let Some(text) = value.as_str().filter(|text| !js::trim(text).is_empty()) else { return false };
    let Ok(parsed) = url::Url::parse(text) else { return false };
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    let host = parsed.host_str().unwrap_or_default().to_lowercase();
    if host.is_empty() || host == "localhost" || host.ends_with(".local") || host.ends_with(".internal") {
        return false;
    }
    if PRIVATE_V4.is_match(&host) || PRIVATE_172.is_match(&host) {
        return false;
    }
    !(host == "::1" || host == "[::1]" || host.starts_with("fc") || host.starts_with("fd") || host.starts_with("fe80"))
}

/// Reads a recipe's text with `JSON.parse`, then looks for repeated and forbidden keys.
pub fn parse_market_recipe_json(text: &str) -> std::result::Result<Value, Vec<Problem>> {
    if text.len() > LIMITS.max_recipe_bytes {
        return Err(vec![Problem::new("/", format!("Recipe exceeds {} byte limit.", LIMITS.max_recipe_bytes))]);
    }
    let parsed = js_parse(text).map_err(|message| vec![Problem::new("/", format!("Invalid JSON: {message}"))])?;
    let found = duplicate_keys(text);
    if found.is_empty() { Ok(parsed) } else { Err(found) }
}

/// Repeated object keys and keys that reach a prototype, found by reading the text itself.
fn duplicate_keys(text: &str) -> Vec<Problem> {
    struct Scan<'a> {
        src: &'a [u16],
        at: usize,
        errors: Vec<Problem>,
    }
    impl Scan<'_> {
        fn peek(&self) -> Option<u16> {
            self.src.get(self.at).copied()
        }
        fn skip(&mut self) {
            while matches!(self.peek(), Some(0x20 | 0x09 | 0x0a | 0x0d)) {
                self.at += 1;
            }
        }
        fn string(&mut self) -> Option<String> {
            if self.peek() != Some(0x22) {
                return None;
            }
            let start = self.at;
            self.at += 1;
            while let Some(unit) = self.peek() {
                if unit == 0x5c {
                    self.at += 2;
                    continue;
                }
                if unit == 0x22 {
                    self.at += 1;
                    return serde_json::from_str::<String>(&String::from_utf16_lossy(&self.src[start..self.at])).ok();
                }
                self.at += 1;
            }
            None
        }
        fn value(&mut self, path: &str, depth: usize) {
            if depth > 40 {
                self.errors.push(Problem::new(path, "JSON exceeds depth limit."));
                self.at = self.src.len();
                return;
            }
            self.skip();
            let Some(unit) = self.peek() else { return };
            match unit {
                0x7b => {
                    self.at += 1;
                    let mut seen: HashSet<String> = HashSet::new();
                    self.skip();
                    if self.peek() == Some(0x7d) {
                        self.at += 1;
                        return;
                    }
                    while self.at < self.src.len() {
                        self.skip();
                        let Some(key) = self.string() else { return };
                        let next = join(path, &key);
                        if forbidden(&key) {
                            self.errors.push(Problem::new(next.clone(), format!("Forbidden key \"{key}\".")));
                        }
                        if seen.contains(&key) {
                            self.errors.push(Problem::new(next.clone(), format!("Duplicate JSON key \"{key}\".")));
                        }
                        seen.insert(key);
                        self.skip();
                        if self.peek() != Some(0x3a) {
                            return;
                        }
                        self.at += 1;
                        self.value(&next, depth + 1);
                        self.skip();
                        match self.peek() {
                            Some(0x2c) => self.at += 1,
                            Some(0x7d) => {
                                self.at += 1;
                                return;
                            }
                            _ => return,
                        }
                    }
                }
                0x5b => {
                    self.at += 1;
                    let mut index = 0;
                    self.skip();
                    if self.peek() == Some(0x5d) {
                        self.at += 1;
                        return;
                    }
                    while self.at < self.src.len() {
                        self.value(&join(path, index), depth + 1);
                        index += 1;
                        self.skip();
                        match self.peek() {
                            Some(0x2c) => self.at += 1,
                            Some(0x5d) => {
                                self.at += 1;
                                return;
                            }
                            _ => return,
                        }
                    }
                }
                0x22 => {
                    self.string();
                }
                _ => {
                    while self.peek().is_some_and(|unit| !matches!(unit, 0x2c | 0x7d | 0x5d | 0x20 | 0x09 | 0x0a | 0x0d)) {
                        self.at += 1;
                    }
                }
            }
        }
    }
    let src: Vec<u16> = text.encode_utf16().collect();
    let mut scan = Scan { src: &src, at: 0, errors: Vec::new() };
    scan.value("", 0);
    scan.errors
}

/// Checks a `dataSchema` against the safe subset (this module's own, looser copy of the check).
pub fn validate_market_data_schema(schema: &Value, base_path: &str) -> Vec<Problem> {
    fn walk(node: &Value, path: &str, depth: usize, is_root: bool, errors: &mut Vec<Problem>) {
        if depth > LIMITS.max_data_depth {
            problem(errors, path, format!("dataSchema nesting depth exceeds {}.", LIMITS.max_data_depth));
            return;
        }
        let Some(fields) = node.as_object() else {
            problem(errors, path, "Schema node must be an object.");
            return;
        };
        for (key, _) in entries(fields) {
            if forbidden(key) || !SAFE_SCHEMA_KEYS.contains(&key.as_str()) {
                problem(errors, join(path, key), format!("Unsupported dataSchema keyword \"{key}\"."));
            }
        }
        let kind = fields.get("type").and_then(Value::as_str).filter(|kind| SAFE_SCHEMA_TYPES.contains(kind));
        let Some(kind) = kind else {
            problem(errors, join(path, "type"), format!("dataSchema.type must be one of: {}.", SAFE_SCHEMA_TYPES.join(", ")));
            return;
        };
        if is_root && kind != "object" {
            problem(errors, join(path, "type"), "Root dataSchema.type must be \"object\".");
        }
        if let Some(format) = fields.get("format")
            && (kind != "string" || !format.as_str().is_some_and(|format| SAFE_SCHEMA_FORMATS.contains(&format)))
        {
            problem(errors, join(path, "format"), format!("Unsupported format \"{}\".", js::string(format)));
        }
        if let Some(options) = fields.get("enum")
            && !options.as_array().is_some_and(|list| !list.is_empty() && list.len() <= 64)
        {
            problem(errors, join(path, "enum"), "enum must be a non-empty array (max 64).");
        }
        if kind == "object"
            && let Some(properties) = fields.get("properties")
        {
            match properties.as_object() {
                None => problem(errors, join(path, "properties"), "properties must be an object."),
                Some(properties) => {
                    for (name, schema) in entries(properties) {
                        let at = join(&join(path, "properties"), name);
                        if forbidden(name) {
                            problem(errors, at, format!("Forbidden property \"{name}\"."));
                        } else {
                            walk(schema, &at, depth + 1, false, errors);
                        }
                    }
                }
            }
        }
        if kind == "array" {
            match fields.get("items") {
                None => problem(errors, join(path, "items"), "Array schema requires \"items\"."),
                Some(items) => walk(items, &join(path, "items"), depth + 1, false, errors),
            }
        }
    }
    let mut errors = Vec::new();
    walk(schema, base_path, 0, true, &mut errors);
    errors
}

/// Checks a data object against a `dataSchema` (this module's own copy of the check).
pub fn validate_market_data(schema: &Value, data: &Value, base_path: &str) -> Vec<Problem> {
    let here = if base_path.is_empty() { "/" } else { base_path };
    let mut errors = Vec::new();
    if !data.is_object() {
        return vec![Problem::new(here, "Data must be a JSON object.")];
    }
    if json_bytes(data) > LIMITS.max_data_model_bytes {
        problem(&mut errors, here, format!("Data exceeds {} bytes.", LIMITS.max_data_model_bytes));
    }
    if crate::recipe::container_depth(data, 0) > LIMITS.max_data_depth {
        problem(&mut errors, here, format!("Data nesting depth exceeds {}.", LIMITS.max_data_depth));
    }
    walk_data(schema, data, base_path, &mut errors);
    errors
}

fn scan_untyped(value: &Value, path: &str, errors: &mut Vec<Problem>) {
    match value {
        Value::String(text) => {
            if dangerous(text) {
                problem(errors, path, "HTML, script, or unsafe URI markup is not allowed.");
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                scan_untyped(item, &join(path, index), errors);
            }
        }
        Value::Object(fields) => {
            for (key, child) in entries(fields) {
                let at = join(path, key);
                if forbidden(key) || PERMISSION_FLAG_KEYS.contains(&key.as_str()) {
                    problem(errors, at, format!("Forbidden property \"{key}\"."));
                } else if DATA_ACTION_KEYS.contains(&key.as_str()) && (child.is_object() || child.is_array()) {
                    problem(errors, at, format!("Data-supplied action \"{key}\" is forbidden."));
                } else {
                    scan_untyped(child, &at, errors);
                }
            }
        }
        _ => {}
    }
}

fn walk_data(schema: &Value, value: &Value, path: &str, errors: &mut Vec<Problem>) {
    use crate::recipe::{greater, less, same};
    let Some(rules) = schema.as_object() else { return };
    let here = if path.is_empty() { "/" } else { path };
    match rules.get("type").and_then(Value::as_str) {
        Some("object") => {
            let Some(fields) = value.as_object() else {
                problem(errors, here, "Expected object.");
                return;
            };
            let props = rules.get("properties").and_then(Value::as_object);
            if let Some(Value::Array(required)) = rules.get("required") {
                for name in required {
                    let key = js::string(name);
                    if !fields.contains_key(&key) {
                        problem(errors, join(path, &key), format!("Missing required property \"{key}\"."));
                    }
                }
            }
            for (key, child) in entries(fields) {
                let at = join(path, key);
                if forbidden(key) || PERMISSION_FLAG_KEYS.contains(&key.as_str()) {
                    problem(errors, at, format!("Forbidden property \"{key}\"."));
                    continue;
                }
                if DATA_ACTION_KEYS.contains(&key.as_str()) && (child.is_object() || child.is_array()) {
                    problem(errors, at, format!("Data-supplied action \"{key}\" is forbidden."));
                    continue;
                }
                if let Some(schema) = props.and_then(|props| props.get(key)) {
                    walk_data(schema, child, &at, errors);
                } else if rules.get("additionalProperties") == Some(&Value::Bool(false)) {
                    problem(errors, at, format!("Unexpected property \"{key}\"."));
                } else {
                    scan_untyped(child, &at, errors);
                }
            }
        }
        Some("array") => {
            let Some(items) = value.as_array() else {
                problem(errors, here, "Expected array.");
                return;
            };
            if let Some(min) = rules.get("minItems")
                && less(&json!(items.len()), min)
            {
                problem(errors, path, format!("Array requires at least {} item(s).", js::string(min)));
            }
            if let Some(max) = rules.get("maxItems")
                && greater(&json!(items.len()), max)
            {
                problem(errors, path, format!("Array exceeds maxItems ({}).", js::string(max)));
            }
            for (index, item) in items.iter().enumerate() {
                walk_data(rules.get("items").unwrap_or(&Value::Null), item, &join(path, index), errors);
            }
        }
        Some("string") => {
            let Some(text) = value.as_str() else {
                problem(errors, path, "Expected string.");
                return;
            };
            let length = json!(js::len(text));
            if let Some(min) = rules.get("minLength")
                && less(&length, min)
            {
                problem(errors, path, format!("String shorter than minLength ({}).", js::string(min)));
            }
            if let Some(max) = rules.get("maxLength")
                && greater(&length, max)
            {
                problem(errors, path, format!("String longer than maxLength ({}).", js::string(max)));
            }
            if let Some(options) = rules.get("enum")
                && !options.as_array().is_some_and(|list| list.iter().any(|option| same(option, value)))
            {
                problem(errors, path, format!("Value \"{text}\" is not in enum."));
            }
            if dangerous(text) {
                problem(errors, path, "HTML, script, or unsafe URI markup is not allowed.");
            }
            match rules.get("format").and_then(Value::as_str) {
                Some("uri") if !is_safe_public_https_url(value) => problem(errors, path, "URI must be a safe public HTTPS URL."),
                Some("date") if !DATE.is_match(text) => problem(errors, path, "Invalid YYYY-MM-DD date."),
                Some("date-time") if !DATETIME.is_match(text) => problem(errors, path, "Invalid ISO 8601 date-time."),
                _ => {}
            }
        }
        Some(kind @ ("number" | "integer")) => {
            if !value.is_number() {
                problem(errors, path, format!("Expected {kind}."));
                return;
            }
            if kind == "integer" && !crate::recipe::is_integer(value) {
                problem(errors, path, "Expected integer.");
            }
            if let Some(min) = rules.get("minimum")
                && less(value, min)
            {
                problem(errors, path, format!("Value below minimum ({}).", js::string(min)));
            }
            if let Some(max) = rules.get("maximum")
                && greater(value, max)
            {
                problem(errors, path, format!("Value above maximum ({}).", js::string(max)));
            }
        }
        Some("boolean") if !value.is_boolean() => problem(errors, path, "Expected boolean."),
        _ => {}
    }
}

/// How a recipe's catalog version fits this host and the app that shows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Compatibility {
    pub compatible: bool,
    pub required_version: i64,
    pub host_catalog_version: i64,
    pub client_catalog_version: i64,
    pub host_supported: bool,
    pub client_supported: bool,
    pub reason: String,
}

impl Compatibility {
    pub fn to_value(&self) -> Value {
        json!({
            "compatible": self.compatible, "requiredVersion": self.required_version, "hostCatalogVersion": self.host_catalog_version,
            "clientCatalogVersion": self.client_catalog_version, "hostSupported": self.host_supported, "clientSupported": self.client_supported, "reason": self.reason,
        })
    }
}

/// Checks `minCatalogVersion` against the host's catalog version and the viewing app's.
pub fn check_recipe_compatibility(min_catalog_version: &Value, host: Option<&Value>, client: Option<&Value>) -> Compatibility {
    let whole = |value: Option<&Value>| value.filter(|v| crate::recipe::is_integer(v)).and_then(Value::as_f64).filter(|n| *n >= 1.0).map(|n| n as i64);
    let required = whole(Some(min_catalog_version)).unwrap_or(1);
    let host_version = whole(host).unwrap_or(CURRENT_A2UI_CATALOG_VERSION);
    let client_version = whole(client).unwrap_or(CURRENT_A2UI_CATALOG_VERSION);
    let (host_supported, client_supported) = (host_version >= required, client_version >= required);
    let reason = if !host_supported && !client_supported {
        format!("Update required: this recipe requires A2UI catalog v{required} (host is v{host_version}, app is v{client_version}).")
    } else if !host_supported {
        format!("Update required: this host supports A2UI catalog v{host_version}, but this recipe requires v{required}.")
    } else if !client_supported {
        format!("Update required: this app supports A2UI catalog v{client_version}, but this recipe requires v{required}.")
    } else {
        String::new()
    };
    Compatibility {
        compatible: host_supported && client_supported,
        required_version: required,
        host_catalog_version: host_version,
        client_catalog_version: client_version,
        host_supported,
        client_supported,
        reason,
    }
}

fn scan_component_safety(value: &Value, path: &str, errors: &mut Vec<Problem>) {
    match value {
        Value::String(text) => {
            if dangerous(text) {
                problem(errors, path, "HTML, script, or unsafe URI markup is not allowed in recipe components.");
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                scan_component_safety(item, &join(path, index), errors);
            }
        }
        Value::Object(fields) => {
            for (key, child) in entries(fields) {
                let at = join(path, key);
                if forbidden(key) || PERMISSION_FLAG_KEYS.contains(&key.as_str()) {
                    problem(errors, at, format!("Forbidden property \"{key}\" in recipe components."));
                    continue;
                }
                if key == "event"
                    && let Some(name) = child.as_object().and_then(|event| event.get("name")).and_then(Value::as_str)
                    && FORBIDDEN_EVENT_NAMES.contains(&name.to_lowercase().as_str())
                {
                    problem(errors, join(&at, "name"), format!("Forbidden event name \"{name}\"."));
                }
                scan_component_safety(child, &at, errors);
            }
        }
        _ => {}
    }
}

/// What a market recipe check found.
#[derive(Clone, Debug, Default)]
pub struct MarketCheck {
    pub errors: Vec<Problem>,
    pub recipe: Option<Value>,
    /// The recipe's catalog is one this host draws.
    pub compatible: bool,
}

impl MarketCheck {
    pub fn valid(&self) -> bool {
        self.errors.is_empty() && self.recipe.is_some()
    }

    /// `{ valid, errors, recipe?, compatible? }`.
    pub fn to_value(&self) -> Value {
        let mut out = json!({ "valid": self.errors.is_empty(), "errors": self.errors.iter().map(Problem::to_value).collect::<Vec<_>>() });
        if let (Some(recipe), Some(fields)) = (&self.recipe, out.as_object_mut()) {
            fields.insert("recipe".into(), recipe.clone());
            fields.insert("compatible".into(), Value::Bool(self.compatible));
        }
        out
    }

    fn refused(errors: Vec<Problem>) -> Self {
        Self { errors, recipe: None, compatible: false }
    }
}

/// What a market recipe check may be told.
#[derive(Clone, Copy, Debug, Default)]
pub struct MarketOptions {
    /// The newest catalog this host draws; this build's when none.
    pub current_catalog_version: Option<i64>,
    /// The recipe is one this computer stored itself: ids from before the id rules stay.
    pub stored: bool,
}

fn legacy_ids(recipe: &Value, stored: bool) -> Option<LegacyIds> {
    stored.then(|| recipe.list("components").iter().filter_map(|comp| comp.text("id").map(str::to_owned)).collect())
}

/// Checks a canonical `.recipe.json` (text or object) the way the market does. A recipe for a newer
/// catalog than this host draws still gets its structure and security checks, and is not
/// compatible rather than refused.
pub fn validate_marketplace_recipe(input: &Value, options: &MarketOptions) -> MarketCheck {
    let parsed;
    let doc = match input {
        Value::String(text) => match parse_market_recipe_json(text) {
            Ok(value) => {
                parsed = value;
                &parsed
            }
            Err(errors) => return MarketCheck::refused(errors),
        },
        Value::Object(_) => input,
        _ => return MarketCheck::refused(vec![Problem::new("/", "Recipe must be a JSON object or JSON string.")]),
    };
    let Some(fields) = doc.as_object() else { return MarketCheck::refused(vec![Problem::new("/", "Recipe root must be a JSON object.")]) };
    let mut errors: Vec<Problem> = Vec::new();
    // Even an update-required Studio recipe must have verifiable action targets and patches.
    if fields.contains_key("studio") {
        let checked = validate_recipe(doc, &ValidateOptions { allowed_publishers: None, stored: options.stored });
        if !checked.errors.is_empty() || checked.recipe.is_none() {
            return MarketCheck::refused(checked.errors);
        }
    } else if !input.is_string() && json_bytes(doc) > LIMITS.max_recipe_bytes {
        return MarketCheck::refused(vec![Problem::new("/", format!("Recipe exceeds {} byte limit.", LIMITS.max_recipe_bytes))]);
    }
    for (key, _) in entries(fields) {
        if !TOP_KEYS.contains(&key.as_str()) {
            problem(&mut errors, join("", key), format!("Unknown top-level recipe field \"{key}\"."));
        }
    }
    if doc.text("format") != Some(A2UI_RECIPE_FORMAT) {
        problem(&mut errors, "/format", format!("format must be \"{A2UI_RECIPE_FORMAT}\"."));
    }
    if doc.get("schemaVersion").and_then(Value::as_f64) != Some(A2UI_RECIPE_SCHEMA_VERSION as f64) {
        problem(&mut errors, "/schemaVersion", format!("schemaVersion must be {A2UI_RECIPE_SCHEMA_VERSION}."));
    }
    if doc.text("protocolVersion") != Some(A2UI_RECIPE_PROTOCOL_VERSION) {
        problem(&mut errors, "/protocolVersion", format!("protocolVersion must be \"{A2UI_RECIPE_PROTOCOL_VERSION}\"."));
    }
    if parse_recipe_id(doc.get("id").unwrap_or(&Value::Null)).is_none() {
        problem(&mut errors, "/id", "id must be \"publisher/slug\" in lowercase kebab-case.");
    }
    if !doc.text("version").is_some_and(|version| SEMVER.is_match(version)) {
        problem(&mut errors, "/version", "version must be valid SemVer (e.g. 1.0.0).");
    }
    let author_ok = doc.get("author").and_then(Value::as_object).is_some_and(|author| {
        author.get("id").and_then(Value::as_str).is_some_and(|id| AUTHOR_ID.is_match(id))
            && author.get("name").and_then(Value::as_str).is_some_and(|name| !js::trim(name).is_empty() && js::len(name) <= 80)
    });
    if !author_ok {
        problem(&mut errors, "/author", "author must have valid id and non-empty name.");
    }
    if !doc.text("title").is_some_and(|title| !js::trim(title).is_empty() && js::len(title) <= LIMITS.max_title_length) {
        problem(&mut errors, "/title", format!("title must be 1-{} characters.", LIMITS.max_title_length));
    }
    if !doc.text("description").is_some_and(|text| !js::trim(text).is_empty() && js::len(text) <= LIMITS.max_description_length) {
        problem(&mut errors, "/description", format!("description must be 1-{} characters.", LIMITS.max_description_length));
    }
    if !doc
        .get("tags")
        .and_then(Value::as_array)
        .is_some_and(|tags| tags.len() <= LIMITS.max_tags && tags.iter().all(|tag| tag.as_str().is_some_and(|tag| TAG.is_match(tag))))
    {
        problem(&mut errors, "/tags", format!("tags must be an array of up to {} lowercase kebab tags.", LIMITS.max_tags));
    }
    let min = doc.get("minCatalogVersion").filter(|min| crate::recipe::is_integer(min)).and_then(Value::as_f64);
    if !min.is_some_and(|min| min >= 1.0) {
        problem(&mut errors, "/minCatalogVersion", "minCatalogVersion must be a positive integer.");
    }
    let schema = doc.get("dataSchema").unwrap_or(&Value::Null);
    let schema_errors = validate_market_data_schema(schema, "/dataSchema");
    let schema_valid = schema_errors.is_empty();
    errors.extend(schema_errors);
    if schema_valid {
        errors.extend(validate_market_data(schema, doc.get("sampleData").unwrap_or(&Value::Null), "/sampleData"));
    }
    let current = options.current_catalog_version.unwrap_or(CURRENT_A2UI_CATALOG_VERSION);
    let supported = min.is_some_and(|min| min <= current as f64);
    let components = doc.get("components").and_then(Value::as_array).filter(|list| !list.is_empty() && list.len() <= LIMITS.max_components);
    match components {
        None => problem(&mut errors, "/components", format!("components must contain 1-{} entries.", LIMITS.max_components)),
        Some(list) => {
            let mut ids: HashSet<&str> = HashSet::new();
            let mut has_root = false;
            for (index, comp) in list.iter().enumerate() {
                let at = join("/components", index);
                let id = comp.text("id").filter(|id| !js::trim(id).is_empty());
                let kind = comp.text("component").filter(|kind| !js::trim(kind).is_empty());
                let (Some(id), Some(kind)) = (id, kind) else {
                    problem(&mut errors, at, "Each component must have non-empty string id and component.");
                    continue;
                };
                if ids.contains(id) {
                    problem(&mut errors, join(&at, "id"), format!("Duplicate component id \"{id}\"."));
                }
                if !supported
                    && !options.stored
                    && let Err(error) = validate_component_ids(comp, index, &ComponentOptions::default())
                {
                    problem(&mut errors, at.clone(), error.message());
                }
                ids.insert(id);
                has_root |= id == "root";
                if FORBIDDEN_COMPONENTS.contains(&kind) {
                    problem(&mut errors, join(&at, "component"), format!("Component \"{kind}\" is not allowed in recipes."));
                }
                if supported && !A2UI_BASIC_COMPONENTS.contains(&kind) && !A2UI_BOTKINS_COMPONENTS.contains(&kind) {
                    problem(&mut errors, join(&at, "component"), format!("Unknown component \"{kind}\" for catalog v{current}."));
                }
                scan_component_safety(comp, &at, &mut errors);
            }
            if !has_root {
                problem(&mut errors, "/components", "Recipe components must include a \"root\" component.");
            }
        }
    }
    if !errors.is_empty() {
        return MarketCheck::refused(errors);
    }
    if supported && let Some(refusal) = expansion_refusal(doc, options.stored) {
        return MarketCheck::refused(vec![refusal]);
    }
    MarketCheck { errors: Vec::new(), recipe: Some(doc.clone()), compatible: supported }
}

/// A compatible recipe must also expand into a surface within the size limit.
fn expansion_refusal(doc: &Value, stored: bool) -> Option<Problem> {
    let surface = format!("recipe:{}", doc.text("id").unwrap_or_default());
    let messages = json!([
        { "version": "1.0", "createSurface": { "surfaceId": surface, "catalogId": A2UI_BOTKINS_CATALOG_ID } },
        { "version": "1.0", "updateComponents": { "surfaceId": surface, "components": doc.get("components") } },
        { "version": "1.0", "updateDataModel": { "surfaceId": surface, "value": doc.get("sampleData") } },
    ]);
    if json_bytes(&messages) > LIMITS.max_expanded_surface_bytes {
        return Some(Problem::new("/", format!("Expanded surface exceeds {} byte limit.", LIMITS.max_expanded_surface_bytes)));
    }
    let options = ApplyOptions { legacy_component_ids: legacy_ids(doc, stored), ..ApplyOptions::default() };
    match apply_a2ui_messages(&[], &messages, &ApplyMeta::default(), &options) {
        Ok(applied) if applied.surfaces.iter().any(|(id, _)| *id == surface) => None,
        Ok(_) => Some(Problem::new("/components", "Recipe failed to expand into an A2UI surface.")),
        Err(error) => Some(Problem::new("/components", format!("Recipe surface validation failed: {}", error.message()))),
    }
}

/// What a preview may be told.
#[derive(Clone, Debug, Default)]
pub struct PreviewOptions {
    pub surface_id: Option<String>,
    pub stored: bool,
    pub host_catalog_version: Option<Value>,
    pub client_catalog_version: Option<Value>,
}

/// A recipe drawn with a copy of its sample data.
#[derive(Clone, Debug)]
pub struct Preview {
    /// The card, or nothing when this host or the app can't draw its catalog.
    pub surface: Option<Value>,
    pub update_required: bool,
    pub compatibility: Compatibility,
    pub fallback_text: String,
}

/// Draws a recipe from its own sample data in a card of its own. For a catalog this host or the app
/// doesn't know, a text account and `update_required`.
pub fn expand_recipe_to_preview_surface(recipe: &Value, options: &PreviewOptions) -> Result<Preview> {
    let compatibility =
        check_recipe_compatibility(recipe.at("minCatalogVersion"), options.host_catalog_version.as_ref(), options.client_catalog_version.as_ref());
    let surface_id = match options.surface_id.as_deref() {
        Some(id) if !id.is_empty() => id.to_owned(),
        _ => format!("preview:{}:{}", recipe.text("id").unwrap_or("undefined"), recipe.text("version").unwrap_or("undefined")),
    };
    let sample = recipe.get("sampleData").filter(|data| !data.is_null()).cloned().unwrap_or_else(|| Value::Object(Map::new()));
    if !compatibility.compatible {
        let lines: Vec<String> = [
            format!(
                "{} ({} v{})",
                recipe.text("title").unwrap_or("undefined"),
                recipe.text("id").unwrap_or("undefined"),
                recipe.text("version").unwrap_or("undefined")
            ),
            recipe.get("description").map(js::string).unwrap_or_default(),
            compatibility.reason.clone(),
        ]
        .into_iter()
        .filter(|line| !line.is_empty())
        .collect();
        return Ok(Preview { surface: None, update_required: true, compatibility, fallback_text: lines.join("\n") });
    }
    let components = if recipe.get("studio").is_none() {
        recipe.get("components").cloned().unwrap_or(Value::Null)
    } else {
        Value::Array(resolve_recipe_studio(recipe, &sample, None, &ValidateOptions { allowed_publishers: None, stored: options.stored })?)
    };
    let messages = json!([
        { "version": "1.0", "createSurface": { "surfaceId": surface_id, "catalogId": A2UI_BOTKINS_CATALOG_ID } },
        { "version": "1.0", "updateComponents": { "surfaceId": surface_id, "components": components } },
        { "version": "1.0", "updateDataModel": { "surfaceId": surface_id, "value": sample } },
    ]);
    let apply_options = ApplyOptions { legacy_component_ids: legacy_ids(recipe, options.stored), ..ApplyOptions::default() };
    let applied = match apply_a2ui_messages(&[], &messages, &ApplyMeta::default(), &apply_options) {
        Ok(applied) => applied,
        Err(error) => refuse!("{}", error.message()),
    };
    let surface = applied.surfaces.into_iter().find(|(id, _)| *id == surface_id).map(|(_, surface)| surface);
    let lines = match &surface {
        Some(surface) => summarize_a2ui_surface(surface, None).lines,
        None => vec![recipe.get("title").map(js::string).unwrap_or_default(), recipe.get("description").map(js::string).unwrap_or_default()],
    };
    Ok(Preview { surface, update_required: false, compatibility, fallback_text: lines.join("\n") })
}

fn unverified(message: &str) -> Error {
    Error::new(message.to_owned())
}

fn check(ok: bool, message: &str) -> Result<()> {
    if ok { Ok(()) } else { Err(unverified(message)) }
}

fn normalize_origin(origin: Option<&str>) -> Result<String> {
    let target = origin.filter(|origin| !origin.is_empty()).unwrap_or(RECIPE_MARKET);
    let Ok(parsed) = url::Url::parse(target) else { refuse!("Invalid URL") };
    check(parsed.scheme() == "https" || matches!(parsed.host_str(), Some("127.0.0.1" | "localhost")), "Invalid recipe marketplace origin.")?;
    Ok(parsed.origin().ascii_serialization())
}

/// A recipe asset as the catalog describes it.
#[derive(Clone, Debug, PartialEq)]
pub struct AssetDescriptor {
    pub url: String,
    pub sha256: String,
    pub bytes: u64,
    pub content_type: String,
}

impl AssetDescriptor {
    pub fn to_value(&self) -> Value {
        json!({ "url": self.url, "sha256": self.sha256, "bytes": self.bytes, "contentType": self.content_type })
    }
}

/// Checks an immutable `/assets/<sha256>/<slug>.recipe.json` descriptor.
pub fn validate_recipe_asset_descriptor(asset: &Value, slug: &str) -> Result<AssetDescriptor> {
    check(asset.is_object(), "Recipe asset descriptor is missing.")?;
    let sha = asset.text("sha256").filter(|sha| SHA256.is_match(sha));
    let Some(sha) = sha else { refuse!("Recipe asset digest is invalid.") };
    let bytes = asset.get("bytes").and_then(Value::as_f64).filter(|n| n.fract() == 0.0 && *n > 0.0 && *n <= LIMITS.max_recipe_bytes as f64);
    let Some(bytes) = bytes else { refuse!("Recipe asset size is out of bounds.") };
    let expected = format!("/assets/{sha}/{slug}.recipe.json");
    check(asset.text("url") == Some(expected.as_str()), "Recipe asset path does not match its content digest.")?;
    Ok(AssetDescriptor {
        url: expected,
        sha256: sha.to_owned(),
        bytes: bytes as u64,
        content_type: asset.text("contentType").unwrap_or("application/json").to_owned(),
    })
}

/// A recipe the catalog lists.
#[derive(Clone, Debug, PartialEq)]
pub struct CatalogEntry {
    pub id: String,
    pub publisher: String,
    pub slug: String,
    pub version: String,
    pub title: String,
    pub description: String,
    pub author: Value,
    pub license: String,
    pub tags: Vec<Value>,
    pub min_catalog_version: i64,
    pub published_at: String,
    pub revoked: bool,
    pub asset: AssetDescriptor,
}

impl CatalogEntry {
    pub fn to_value(&self) -> Value {
        json!({
            "id": self.id, "publisher": self.publisher, "slug": self.slug, "version": self.version, "title": self.title, "description": self.description,
            "author": self.author, "license": self.license, "tags": self.tags, "minCatalogVersion": self.min_catalog_version, "publishedAt": self.published_at,
            "revoked": self.revoked, "asset": self.asset.to_value(),
        })
    }
}

/// Checks one catalog entry.
pub fn validate_catalog_recipe_entry(raw: &Value) -> Result<CatalogEntry> {
    check(raw.is_object(), "Invalid recipe catalog entry.")?;
    let Some(id) = parse_recipe_id(raw.get("id").unwrap_or(&Value::Null)) else { refuse!("Recipe catalog entry has an invalid id.") };
    let version = raw.text("version").filter(|version| SEMVER.is_match(version));
    let Some(version) = version else { refuse!("Recipe catalog entry has an invalid version.") };
    let title = raw.text("title").filter(|title| !js::trim(title).is_empty() && js::len(title) <= LIMITS.max_title_length);
    let Some(title) = title else { refuse!("Recipe catalog entry has an invalid title.") };
    let description = raw.text("description").filter(|text| !js::trim(text).is_empty() && js::len(text) <= LIMITS.max_description_length);
    let Some(description) = description else { refuse!("Recipe catalog entry has an invalid description.") };
    let author = raw.get("author").and_then(Value::as_object).filter(|author| {
        author.get("id").and_then(Value::as_str).is_some_and(|id| AUTHOR_ID.is_match(id))
            && author.get("name").and_then(Value::as_str).is_some_and(|name| !js::trim(name).is_empty() && js::len(name) <= 80)
    });
    let Some(author) = author else { refuse!("Recipe catalog entry has an invalid author.") };
    let tags = raw
        .get("tags")
        .and_then(Value::as_array)
        .filter(|tags| tags.len() <= LIMITS.max_tags && tags.iter().all(|tag| tag.as_str().is_some_and(|tag| TAG.is_match(tag))));
    let Some(tags) = tags else { refuse!("Recipe catalog entry has invalid tags.") };
    let min = raw.get("minCatalogVersion").filter(|min| crate::recipe::is_integer(min)).and_then(Value::as_f64).filter(|min| *min >= 1.0);
    let Some(min) = min else { refuse!("Recipe catalog entry has an invalid minCatalogVersion.") };
    let license = raw.text("license").filter(|license| LICENSE.is_match(license)).unwrap_or("MIT");
    let asset = validate_recipe_asset_descriptor(raw.get("asset").unwrap_or(&Value::Null), &id.slug)?;
    Ok(CatalogEntry {
        id: raw.text("id").unwrap_or_default().to_owned(),
        publisher: id.publisher,
        slug: id.slug,
        version: version.to_owned(),
        title: js::trim(title).to_owned(),
        description: js::trim(description).to_owned(),
        author: json!({ "id": author.get("id"), "name": js::trim(author.get("name").and_then(Value::as_str).unwrap_or_default()) }),
        license: license.to_owned(),
        tags: tags.clone(),
        min_catalog_version: min as i64,
        published_at: raw.text("publishedAt").unwrap_or_default().to_owned(),
        revoked: raw.get("revoked") == Some(&Value::Bool(true)),
        asset,
    })
}

/// What a market fetch brought back.
#[derive(Clone, Debug, Default)]
pub struct Fetched {
    pub status: u16,
    /// Where the answer came from, when the fetcher says.
    pub url: Option<String>,
    pub content_length: Option<String>,
    /// At most one byte more than the limit asked for.
    pub body: Vec<u8>,
}

/// The market could not be reached (or answered with a redirect, which is refused).
#[derive(Clone, Copy, Debug)]
pub struct Unreachable;

/// A future that may borrow what it is called on.
pub type Fut<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// How the market's own server is fetched: a GET that never follows a redirect.
pub trait MarketFetch: Send + Sync {
    /// Fetches the URL, reading at most `limit + 1` bytes of the body.
    fn get<'a>(&'a self, url: &'a str, limit: usize) -> Fut<'a, std::result::Result<Fetched, Unreachable>>;
}

/// The fetcher of a real host: HTTPS, no redirects.
pub struct HttpMarketFetch {
    client: reqwest::Client,
}

impl HttpMarketFetch {
    pub fn new() -> Result<Self> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(15))
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .map_err(|_| Error::system("the market's client could not be made"))?;
        Ok(Self { client })
    }
}

impl MarketFetch for HttpMarketFetch {
    fn get<'a>(&'a self, url: &'a str, limit: usize) -> Fut<'a, std::result::Result<Fetched, Unreachable>> {
        Box::pin(async move {
            let mut response = self.client.get(url).send().await.map_err(|_| Unreachable)?;
            if response.status().is_redirection() {
                return Err(Unreachable);
            }
            let status = response.status().as_u16();
            let content_length = response.headers().get("content-length").and_then(|value| value.to_str().ok()).map(str::to_owned);
            let final_url = response.url().to_string();
            let mut body: Vec<u8> = Vec::new();
            if response.status().is_success() {
                while let Some(chunk) = response.chunk().await.map_err(|_| Unreachable)? {
                    body.extend_from_slice(&chunk);
                    if body.len() > limit {
                        break;
                    }
                }
            }
            Ok(Fetched { status, url: Some(final_url), content_length, body })
        })
    }
}

async fn fetch_fixed_origin_bytes(fetch: &dyn MarketFetch, origin: &str, path: &str, limit: usize) -> Result<Vec<u8>> {
    let expected = format!("{origin}{path}");
    let Ok(response) = fetch.get(&expected, limit).await else { refuse!("Couldn't reach the recipe marketplace. Check your connection and try again.") };
    if !(200..300).contains(&response.status) {
        refuse!("The recipe marketplace is unavailable ({}).", response.status);
    }
    check(response.url.as_deref().is_none_or(|url| url.is_empty() || url == expected), "Unexpected redirect from recipe marketplace.")
        .map_err(|_| unverified("Unexpected redirect from recipe marketplace."))?;
    let declared = match response.content_length.as_deref() {
        None | Some("") => 0.0,
        Some(text) => js::parse_number(text),
    };
    check(declared.is_finite() && declared <= limit as f64, "Recipe marketplace response exceeds size limit.")?;
    check(response.body.len() <= limit, "Recipe marketplace payload exceeds size limit.")?;
    Ok(response.body)
}

/// Decodes base64 (either alphabet) the lenient way Node's `Buffer.from` does: characters outside
/// the alphabet are skipped and padding is optional.
fn lenient_base64(text: &str) -> Vec<u8> {
    let cleaned: String = text
        .chars()
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            c if c.is_ascii_alphanumeric() || c == '+' || c == '/' => Some(c),
            _ => None,
        })
        .collect();
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
    );
    engine.decode(cleaned.trim_end_matches('=')).unwrap_or_default()
}

/// Verifies an Ed25519 signature (base64url) over bytes with a pinned public key (SPKI DER, base64).
pub fn verify_ed25519_signature(payload: &[u8], signature_b64u: &str, spki_public_key_base64: &str) -> bool {
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    const SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
    if signature_b64u.is_empty() || spki_public_key_base64.is_empty() {
        return false;
    }
    let der = lenient_base64(spki_public_key_base64);
    let Some(key) = der.strip_prefix(&SPKI_PREFIX).and_then(|key| <[u8; 32]>::try_from(key).ok()) else { return false };
    let Ok(key) = VerifyingKey::from_bytes(&key) else { return false };
    let Ok(sig) = <[u8; 64]>::try_from(lenient_base64(signature_b64u).as_slice()) else { return false };
    key.verify(payload, &Signature::from_bytes(&sig)).is_ok()
}

/// A catalog whose signature was checked.
#[derive(Clone, Debug)]
pub struct Catalog {
    pub origin: String,
    pub key_id: String,
    pub revision: String,
    pub published_at: String,
    pub recipes: Vec<CatalogEntry>,
}

/// Fetches `/v1/recipes/catalog.json` from the market's origin (no redirect), checks its Ed25519
/// signature against the pinned key and every entry.
pub async fn fetch_signed_recipe_catalog(fetch: &dyn MarketFetch, origin: Option<&str>, public_key: &str, max_bytes: usize) -> Result<Catalog> {
    let base = normalize_origin(origin)?;
    let raw = fetch_fixed_origin_bytes(fetch, &base, RECIPE_MARKET_CATALOG_PATH, max_bytes).await?;
    let Ok(catalog) = js_parse(&String::from_utf8_lossy(&raw)) else { refuse!("The recipe catalog JSON could not be parsed.") };
    check(
        catalog.is_object() && catalog.get("schemaVersion").and_then(Value::as_f64) == Some(1.0) && catalog.get("recipes").is_some_and(Value::is_array),
        "Invalid recipe catalog structure.",
    )?;
    let signature = catalog.text("signature").filter(|signature| !signature.is_empty());
    let Some(signature) = signature else { refuse!("The recipe catalog is missing a release signature.") };
    let payload = canonical_catalog_payload(&catalog)?;
    check(verify_ed25519_signature(payload.as_bytes(), signature, public_key), "The recipe catalog signature could not be verified.")?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut recipes = Vec::new();
    for item in catalog.list("recipes") {
        let entry = validate_catalog_recipe_entry(item)?;
        let key = format!("{}@{}", entry.id, entry.version);
        if !seen.insert(key.clone()) {
            refuse!("Duplicate catalog recipe entry \"{key}\".");
        }
        recipes.push(entry);
    }
    Ok(Catalog {
        origin: base,
        key_id: catalog.text("keyId").unwrap_or(RECIPE_MARKET_KEY_ID).to_owned(),
        revision: catalog.text("revision").unwrap_or_default().to_owned(),
        published_at: catalog.text("publishedAt").unwrap_or_default().to_owned(),
        recipes,
    })
}

/// A download whose length, digest and content were checked.
#[derive(Clone, Debug)]
pub struct VerifiedAsset {
    pub entry: CatalogEntry,
    pub recipe: Value,
    pub raw_bytes: Vec<u8>,
    pub raw_text: String,
    pub sha256: String,
    pub bytes: usize,
    pub compatible: bool,
}

/// The SHA-256 of bytes, as hex.
pub fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

/// Fetches an immutable `/assets/<sha256>/<slug>.recipe.json` (no redirect), holds it to the exact
/// length and digest the catalog gave and runs the market's recipe checks on it.
pub async fn fetch_verified_recipe_asset(fetch: &dyn MarketFetch, entry: &Value, origin: Option<&str>, current_catalog_version: i64) -> Result<VerifiedAsset> {
    let valid = validate_catalog_recipe_entry(entry)?;
    check(!valid.revoked, "This recipe version has been revoked in the Marketplace.")?;
    let base = normalize_origin(origin)?;
    let raw = fetch_fixed_origin_bytes(fetch, &base, &valid.asset.url, valid.asset.bytes as usize).await?;
    check(raw.len() as u64 == valid.asset.bytes, "Downloaded recipe length does not match catalog metadata.")?;
    let digest = sha256_hex(&raw);
    check(digest == valid.asset.sha256, "Downloaded recipe digest does not match catalog metadata.")?;
    let text = String::from_utf8_lossy(&raw).into_owned();
    let checked =
        validate_marketplace_recipe(&Value::String(text.clone()), &MarketOptions { current_catalog_version: Some(current_catalog_version), stored: false });
    let Some(recipe) = checked.recipe.clone().filter(|_| checked.errors.is_empty()) else {
        match checked.errors.first() {
            Some(first) => refuse!("Downloaded recipe failed validation ({}: {})", first.path, first.message),
            None => refuse!("Downloaded recipe failed validation."),
        }
    };
    check(recipe.text("id") == Some(valid.id.as_str()), "Downloaded recipe id does not match catalog entry.")?;
    check(recipe.text("version") == Some(valid.version.as_str()), "Downloaded recipe version does not match catalog entry.")?;
    check(
        recipe.get("minCatalogVersion").and_then(Value::as_f64) == Some(valid.min_catalog_version as f64),
        "Downloaded recipe minCatalogVersion does not match catalog entry.",
    )?;
    Ok(VerifiedAsset { entry: valid, recipe, bytes: raw.len(), raw_bytes: raw, raw_text: text, sha256: digest, compatible: checked.compatible })
}

fn component_text(components: &Value) -> Vec<String> {
    fn walk(node: &Value, texts: &mut Vec<String>) {
        match node {
            Value::String(text) => {
                let trimmed = js::trim(text);
                if !trimmed.is_empty() {
                    texts.push(trimmed.to_owned());
                }
            }
            Value::Array(items) => items.iter().for_each(|item| walk(item, texts)),
            Value::Object(fields) => {
                for (key, child) in entries(fields) {
                    if !matches!(key.as_str(), "path" | "id" | "component" | "variant" | "tone" | "icon") {
                        walk(child, texts);
                    }
                }
            }
            _ => {}
        }
    }
    let mut texts = Vec::new();
    walk(components, &mut texts);
    let mut seen = HashSet::new();
    texts.retain(|text| seen.insert(text.clone()));
    texts.truncate(80);
    texts
}

/// Builds the review bundle of a recipe about to be published: the exact public bytes, the file it
/// would be filed as and its digest. Nothing is uploaded here.
pub fn build_recipe_publish_review_bundle(recipe: &Value, license: &str, destination: &str, current_catalog_version: i64) -> Result<Value> {
    if !LICENSE.is_match(license) {
        refuse!("Choose a valid SPDX license identifier (for example MIT or Apache-2.0).");
    }
    let checked = validate_marketplace_recipe(recipe, &MarketOptions { current_catalog_version: Some(current_catalog_version), stored: false });
    let Some(clean) = checked.recipe.filter(|_| checked.errors.is_empty()) else {
        let details = checked.errors.iter().map(|error| format!("{}: {}", error.path, error.message)).collect::<Vec<_>>().join("; ");
        refuse!("Recipe cannot be published because validation failed: {details}");
    };
    let public_json = canonical_recipe_json(&clean);
    let id = parse_recipe_id(clean.get("id").unwrap_or(&Value::Null));
    let (publisher, slug) = id.map(|id| (id.publisher, id.slug)).unwrap_or_default();
    let version = clean.text("version").unwrap_or_default();
    let states = clean.get("studio").and_then(|studio| studio.get("states")).cloned().unwrap_or(Value::Null);
    Ok(json!({
        "id": clean.get("id"), "version": version, "title": clean.get("title"), "description": clean.get("description"), "author": clean.get("author"),
        "tags": clean.get("tags"), "minCatalogVersion": clean.get("minCatalogVersion"), "license": license, "destination": destination,
        "targetPath": format!("recipes/{publisher}/{slug}/{version}.recipe.json"), "sha256": sha256_hex(public_json.as_bytes()), "bytes": public_json.len(),
        "publicJson": public_json, "componentText": component_text(&json!([clean.get("components"), states])), "sampleData": clean.get("sampleData"),
    }))
}

/// Signs a catalog with a private key: what the market does, kept for tests.
pub fn sign_recipe_catalog(unsigned: &Value, key: &ed25519_dalek::SigningKey) -> Result<Value> {
    use ed25519_dalek::Signer;
    let payload = canonical_catalog_payload(unsigned)?;
    let signature = key.sign(payload.as_bytes()).to_bytes();
    let mut out = unsigned.as_object().cloned().unwrap_or_default();
    out.insert("signature".into(), Value::String(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(signature)));
    Ok(Value::Object(out))
}
