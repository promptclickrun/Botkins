//! What goes on the wire in every MCP revision: names, versions, the per-request envelope of the
//! 2026-07-28 revision and the headers that mirror it.
//!
//! Follows `@modelcontextprotocol/core` as `desktop/` installs it (2.6).

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bk_base::{Json, Map, Value, json};

/// The revision that sends its caller's identity and abilities with every request.
pub const MODERN: &str = "2026-07-28";
/// The revisions that start with `initialize`, newest first.
pub const LEGACY: [&str; 5] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
/// What a server without a version header is taken to speak.
pub const DEFAULT_NEGOTIATED: &str = "2025-03-26";
pub const PROTOCOL_KEY: &str = "io.modelcontextprotocol/protocolVersion";
pub const INFO_KEY: &str = "io.modelcontextprotocol/clientInfo";
pub const CAPABILITIES_KEY: &str = "io.modelcontextprotocol/clientCapabilities";
/// The extension that lets a call answer with a task.
pub const TASKS_EXTENSION: &str = "io.modelcontextprotocol/tasks";
/// The extension for interactive views.
pub const UI_EXTENSION: &str = "io.modelcontextprotocol/ui";
/// What a view's page is served as.
pub const VIEW_MIME: &str = "text/html;profile=mcp-app";
/// A header disagreed with the body (server answer).
pub const HEADER_MISMATCH: i64 = -32020;

/// The capabilities a view-showing client declares.
pub fn view_capabilities() -> Value {
    json!({ "extensions": { UI_EXTENSION: { "mimeTypes": [VIEW_MIME] } } })
}

/// The envelope of one request in the modern revision.
pub fn envelope(name: &str, version: &str, capabilities: &Value) -> Map {
    let mut meta = Map::new();
    meta.insert(PROTOCOL_KEY.into(), json!(MODERN));
    meta.insert(INFO_KEY.into(), json!({ "name": name, "version": version }));
    meta.insert(CAPABILITIES_KEY.into(), capabilities.clone());
    meta
}

/// The parameter whose value a request names itself by, in the `mcp-name` header.
fn name_field(method: &str) -> Option<&'static str> {
    match method {
        "tools/call" | "prompts/get" => Some("name"),
        "resources/read" => Some("uri"),
        "tasks/get" | "tasks/update" | "tasks/cancel" => Some("taskId"),
        _ => None,
    }
}

/// The headers a modern request carries beside its body: `(name, value)` pairs.
pub fn body_headers(message: &Value) -> Vec<(String, String)> {
    let Some(method) = message.text("method") else { return Vec::new() };
    if !message.has("id") {
        return Vec::new();
    }
    let Some(version) = message.at("params").at("_meta").text(PROTOCOL_KEY) else { return Vec::new() };
    let mut out = vec![("mcp-protocol-version".to_owned(), version.to_owned()), ("mcp-method".to_owned(), method.to_owned())];
    if let Some(value) = name_field(method).and_then(|field| message.at("params").text(field)) {
        out.push(("mcp-name".to_owned(), encode_value(value)));
    }
    out
}

fn needs_base64(text: &str) -> bool {
    text.is_empty()
        || (text.starts_with("=?base64?") && text.ends_with("?="))
        || text != text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        || text.chars().any(|c| !(c == '\t' || (' '..='~').contains(&c)))
}

/// A header value: as it is when plain ASCII, else `=?base64?<utf-8 in base64>?=`.
pub fn encode_value(text: &str) -> String {
    if needs_base64(text) { format!("=?base64?{}?=", STANDARD.encode(text.as_bytes())) } else { text.to_owned() }
}

/// A property of a tool's input that is mirrored into a header (`x-mcp-header`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Declaration {
    pub path: Vec<String>,
    pub header: String,
}

const NOT_REACHABLE: [&str; 17] = [
    "items",
    "prefixItems",
    "contains",
    "additionalProperties",
    "unevaluatedProperties",
    "unevaluatedItems",
    "propertyNames",
    "patternProperties",
    "dependentSchemas",
    "oneOf",
    "anyOf",
    "allOf",
    "not",
    "if",
    "then",
    "else",
    "$defs",
];

fn is_token(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c.is_ascii_alphanumeric() || "!#$%&'*+-.^_`|~".contains(c))
}

fn path_name(path: &[String]) -> String {
    if path.is_empty() { "<root>".to_owned() } else { path.join(".") }
}

fn visit(
    node: &Value,
    path: &mut Vec<String>,
    reachable: bool,
    seen: &mut Vec<(String, String)>,
    found: &mut Vec<Declaration>,
    number_fault: &mut Option<String>,
) -> Option<String> {
    let schema = node.as_object()?;
    if let Some(raw) = schema.get("x-mcp-header") {
        if !reachable || path.is_empty() {
            return Some(format!("{}: x-mcp-header is only permitted on properties statically reachable via a chain of 'properties' keys", path_name(path)));
        }
        let Some(name) = raw.as_str().filter(|name| !name.is_empty()) else {
            return Some(format!("{}: x-mcp-header MUST be a non-empty string", path_name(path)));
        };
        if !is_token(name) {
            return Some(format!(
                "{}: x-mcp-header '{name}' is not a valid RFC 9110 token (no spaces, control characters or HTTP delimiters)",
                path_name(path)
            ));
        }
        let kind = schema.get("type").and_then(Value::as_str);
        if !matches!(kind, Some("string" | "integer" | "boolean")) {
            let fault = format!(
                "{}: x-mcp-header is only permitted on primitive-typed properties (string, integer, boolean); got {}",
                path_name(path),
                kind.unwrap_or("<none>")
            );
            if kind != Some("number") {
                return Some(fault);
            }
            number_fault.get_or_insert(fault);
        }
        let lower = name.to_lowercase();
        if let Some((_, prior)) = seen.iter().find(|(seen, _)| *seen == lower) {
            return Some(format!("x-mcp-header '{name}' is not case-insensitively unique (also declared as '{prior}')"));
        }
        seen.push((lower, name.to_owned()));
        found.push(Declaration { path: path.clone(), header: name.to_owned() });
    }
    if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
        for (key, child) in properties {
            path.push(key.clone());
            let fault = visit(child, path, reachable, seen, found, number_fault);
            path.pop();
            if fault.is_some() {
                return fault;
            }
        }
    }
    for keyword in NOT_REACHABLE.iter().chain(["definitions"].iter()) {
        let Some(sub) = schema.get(*keyword) else { continue };
        let branches: Vec<&Value> = match sub {
            Value::Array(items) => items.iter().collect(),
            Value::Object(map) if matches!(*keyword, "patternProperties" | "dependentSchemas" | "$defs" | "definitions") => map.values().collect(),
            other => vec![other],
        };
        for branch in branches {
            path.push(format!("<{keyword}>"));
            let fault = visit(branch, path, false, seen, found, number_fault);
            path.pop();
            if fault.is_some() {
                return fault;
            }
        }
    }
    None
}

/// What a tool's input schema declares for headers: the declarations, or why the definition is invalid.
pub fn scan_declarations(schema: &Value) -> Result<Vec<Declaration>, String> {
    let mut found = Vec::new();
    let mut number_fault = None;
    let fault = visit(schema, &mut Vec::new(), true, &mut Vec::new(), &mut found, &mut number_fault);
    match (fault, number_fault) {
        (_, Some(fault)) | (Some(fault), None) => Err(fault),
        (None, None) => Ok(found),
    }
}

/// The `Mcp-Param-*` headers of one call.
pub fn param_headers(declarations: &[Declaration], arguments: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for declaration in declarations {
        let mut node = arguments;
        for key in &declaration.path {
            node = node.at(key);
        }
        let text = match node {
            Value::String(text) => text.clone(),
            Value::Bool(flag) => flag.to_string(),
            Value::Number(number) if number.is_i64() || number.is_u64() => {
                if number.as_i64().is_some_and(|n| n.unsigned_abs() > (1 << 53) - 1) || number.as_u64().is_some_and(|n| n > (1 << 53) - 1) {
                    continue;
                }
                number.to_string()
            }
            Value::Number(number) => match number.as_f64() {
                Some(value) if value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 => format!("{}", value as i64),
                Some(value) if value.is_finite() => bk_base::js::number(value),
                _ => continue,
            },
            _ => continue,
        };
        out.push((format!("Mcp-Param-{}", declaration.header), encode_value(&text)));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_wrapped_only_when_it_is_not_plain() {
        assert_eq!(encode_value("search"), "search");
        assert_eq!(encode_value(""), "=?base64??=");
        assert_eq!(encode_value(" a"), "=?base64?IGE=?=");
        assert_eq!(encode_value("é"), "=?base64?w6k=?=");
        assert_eq!(encode_value("=?base64?x?="), "=?base64?PT9iYXNlNjQ/eD89?=");
    }

    #[test]
    fn a_modern_request_names_itself_in_headers() {
        let message = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","_meta":{PROTOCOL_KEY: MODERN}}});
        assert_eq!(
            body_headers(&message),
            vec![
                ("mcp-protocol-version".to_owned(), MODERN.to_owned()),
                ("mcp-method".to_owned(), "tools/call".to_owned()),
                ("mcp-name".to_owned(), "echo".to_owned())
            ]
        );
        assert!(body_headers(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo"}})).is_empty());
    }

    #[test]
    fn declared_headers_are_scanned_and_built() {
        let schema = json!({"type":"object","properties":{"region":{"type":"string","x-mcp-header":"Region"},"deep":{"type":"object","properties":{"n":{"type":"integer","x-mcp-header":"N"}}}}});
        let found = scan_declarations(&schema).expect("valid");
        assert_eq!(found.len(), 2);
        let headers = param_headers(&found, &json!({"region":"eu","deep":{"n":3}}));
        assert_eq!(headers, vec![("Mcp-Param-Region".to_owned(), "eu".to_owned()), ("Mcp-Param-N".to_owned(), "3".to_owned())]);
        assert!(scan_declarations(&json!({"properties":{"a":{"type":"number","x-mcp-header":"A"}}})).is_err());
        assert!(scan_declarations(&json!({"properties":{"a":{"items":{"x-mcp-header":"A"}}}})).is_err());
    }
}
