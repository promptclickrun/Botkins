//! The Model Context Protocol door to the Inbox: tools that call the same API. Follows
//! `external-agents/mcp.mjs`. The messages are checked as the MCP schemas check them; what they
//! accept is narrower than JSON-RPC in general, so a request other servers would take can be refused.

use bk_base::{Json, Map, Value, json};

use crate::{
    api::{self, Calls},
    util::{js_number, safe_int},
};

/// The protocol versions this server speaks, newest first.
pub const VERSIONS: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];

/// What to answer: a status, and a body unless there is none.
#[derive(Clone, Debug, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Option<Value>,
}

fn rpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

/// The answer to a body that is not JSON.
pub fn parse_error() -> Value {
    rpc_error(&Value::Null, -32700, "Parse error.")
}

fn text(value: &Value) -> bool {
    value.is_string()
}

fn is_object(value: &Value) -> bool {
    value.is_object()
}

/// `RequestMetaSchema`: an object that may hold a progress token and a related task.
fn meta_ok(value: &Value) -> bool {
    let Some(map) = value.as_object() else { return false };
    let token = map.get("progressToken").is_none_or(|token| text(token) || safe_int(token));
    let related = map.get("io.modelcontextprotocol/related-task").is_none_or(|task| task.is_object() && task.get("taskId").is_some_and(text));
    token && related
}

/// `BaseRequestParams` (and a notification's): an object whose `_meta`, when there, is a meta object.
fn params_ok(params: &Value) -> bool {
    params.is_object() && params.get("_meta").is_none_or(meta_ok)
}

fn id_ok(id: &Value) -> bool {
    text(id) || safe_int(id)
}

/// `JSONRPCNotificationSchema`: `{ jsonrpc, method, params? }` and nothing else.
fn is_notification(body: &Value) -> bool {
    let Some(map) = body.as_object() else { return false };
    map.keys().all(|key| ["jsonrpc", "method", "params"].contains(&key.as_str()))
        && map.get("jsonrpc").and_then(Value::as_str) == Some("2.0")
        && map.get("method").is_some_and(text)
        && map.get("params").is_none_or(params_ok)
}

/// `JSONRPCRequestSchema`: `{ jsonrpc, id, method, params? }` and nothing else.
fn is_request(body: &Value) -> bool {
    let Some(map) = body.as_object() else { return false };
    map.keys().all(|key| ["jsonrpc", "id", "method", "params"].contains(&key.as_str()))
        && map.get("jsonrpc").and_then(Value::as_str) == Some("2.0")
        && map.get("id").is_some_and(id_ok)
        && map.get("method").is_some_and(text)
        && map.get("params").is_none_or(params_ok)
}

fn optional_flag(map: &Map, key: &str) -> bool {
    map.get(key).is_none_or(Value::is_boolean)
}

fn optional_object(map: &Map, key: &str) -> bool {
    map.get(key).is_none_or(is_object)
}

fn optional_text(map: &Map, key: &str) -> bool {
    map.get(key).is_none_or(text)
}

/// A map of name to object (`recordOf(JSONObjectSchema)`).
fn record_of_objects(value: &Value) -> bool {
    value.as_object().is_some_and(|map| map.values().all(is_object))
}

/// What a client says it can do. Unknown capabilities are fine; the known ones must be shaped as the schema says.
fn capabilities_ok(value: &Value) -> bool {
    let Some(map) = value.as_object() else { return false };
    let elicitation = |value: &Value| -> bool {
        // `{}` stands for form elicitation, as the schema reads it.
        let Some(items) = value.as_object() else { return false };
        let form_ok = items.get("form").is_none_or(|form| form.as_object().is_some_and(|form| optional_flag(form, "applyDefaults")));
        form_ok && optional_object(items, "url")
    };
    let sampling = |value: &Value| value.as_object().is_some_and(|items| optional_object(items, "context") && optional_object(items, "tools"));
    let roots = |value: &Value| value.as_object().is_some_and(|items| optional_flag(items, "listChanged"));
    let tasks = |value: &Value| {
        let Some(items) = value.as_object() else { return false };
        let requests = |value: &Value| {
            let Some(items) = value.as_object() else { return false };
            let one = |key: &str, inner: &str| {
                items.get(key).is_none_or(|value| value.as_object().is_some_and(|inner_map| inner_map.get(inner).is_none_or(is_object)))
            };
            one("sampling", "createMessage") && one("elicitation", "create")
        };
        optional_object(items, "list") && optional_object(items, "cancel") && items.get("requests").is_none_or(requests)
    };
    map.get("experimental").is_none_or(record_of_objects)
        && map.get("sampling").is_none_or(sampling)
        && map.get("elicitation").is_none_or(elicitation)
        && map.get("roots").is_none_or(roots)
        && map.get("tasks").is_none_or(tasks)
        && map.get("extensions").is_none_or(record_of_objects)
}

fn icons_ok(value: &Value) -> bool {
    value.as_array().is_some_and(|icons| {
        icons.iter().all(|icon| {
            icon.as_object().is_some_and(|map| {
                map.get("src").is_some_and(text)
                    && optional_text(map, "mimeType")
                    && map.get("sizes").is_none_or(|sizes| sizes.as_array().is_some_and(|list| list.iter().all(text)))
                    && map.get("theme").is_none_or(|theme| matches!(theme.as_str(), Some("light" | "dark")))
            })
        })
    })
}

/// `InitializeRequestSchema`, for a body already known to be a request.
fn initialize_ok(body: &Value) -> bool {
    let Some(params) = body.get("params").filter(|params| params_ok(params)) else { return false };
    let info = params.get("clientInfo").and_then(Value::as_object);
    params.get("protocolVersion").is_some_and(text)
        && params.get("capabilities").is_some_and(capabilities_ok)
        && info.is_some_and(|info| {
            info.get("name").is_some_and(text)
                && optional_text(info, "title")
                && info.get("icons").is_none_or(icons_ok)
                && info.get("version").is_some_and(text)
                && optional_text(info, "websiteUrl")
                && optional_text(info, "description")
        })
}

/// `CallToolRequestSchema`, for a body already known to be a request.
fn call_ok(body: &Value) -> bool {
    let Some(params) = body.get("params").filter(|params| params_ok(params)) else { return false };
    let task = params.get("task").is_none_or(|task| task.as_object().is_some_and(|map| map.get("ttl").is_none_or(Value::is_number)));
    params.get("name").is_some_and(text) && task && params.get("arguments").is_none_or(is_object)
}

/// Answers one MCP message. `version` is the `mcp-protocol-version` header, when there is one.
pub fn handle(api: &dyn Calls, body: &Value, version: Option<&str>) -> Reply {
    let answer = |status: u16, body: Value| Reply { status, body: Some(body) };
    if let Some(version) = version.filter(|version| !version.is_empty())
        && !VERSIONS.contains(&version)
    {
        return answer(400, rpc_error(&Value::Null, -32600, "Unsupported MCP version."));
    }
    if is_notification(body) {
        return Reply { status: 202, body: None };
    }
    if !is_request(body) {
        return answer(400, rpc_error(&Value::Null, -32600, "Invalid request."));
    }
    let id = js_number(body.at("id"));
    let params = body.at("params");
    let result = |value: Value| answer(200, json!({"jsonrpc": "2.0", "id": id, "result": value}));
    match body.text("method").unwrap_or_default() {
        "initialize" => {
            if !initialize_ok(body) {
                return answer(200, rpc_error(&id, -32602, "Invalid initialization."));
            }
            let asked = params.text("protocolVersion").unwrap_or_default();
            let chosen = if VERSIONS.contains(&asked) { asked } else { VERSIONS[0] };
            result(json!({"protocolVersion": chosen, "capabilities": {"tools": {}}, "serverInfo": {"name": "botkins-inbox", "version": "1.0.0"}}))
        }
        "ping" => result(json!({})),
        "tools/list" => result(json!({"tools": api::tools()})),
        "tools/call" => {
            let name = params.text("name").unwrap_or_default();
            let known = api::tools().iter().any(|tool| tool.text("name") == Some(name));
            if !call_ok(body) || !known {
                return answer(200, rpc_error(&id, -32602, "Invalid Inbox tool call."));
            }
            let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let (value, is_error) = match api::invoke(api, &name["inbox_".len()..], &arguments) {
                Ok(value) => (value, false),
                Err(error) => (api::failure_body(&error), true),
            };
            result(json!({"isError": is_error, "content": [{"type": "text", "text": value.to_string()}]}))
        }
        _ => answer(200, rpc_error(&id, -32601, "Method not found.")),
    }
}
