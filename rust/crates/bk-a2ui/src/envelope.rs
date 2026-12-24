//! What a renderer sends back to the agent (actions, function calls and responses, errors), and the
//! payloads a phone or computer sends over Link (`chat.a2uiAction`, `chat.a2uiFunction`,
//! `chat.a2uiPatchData`). Follows `a2ui.mjs` from `buildRendererActionEnvelope` and
//! `validateA2uiActionPayload` to the end.

use bk_base::js;
use bk_base::json::number;
use bk_base::time;
use serde_json::{Value, json};

use crate::consts::{A2UI_LIMITS, A2UI_VERSION, BUILTIN_ACTION_NAMES, PLAN_DOCUMENT_BYTES};
use crate::data::{sanitize_json_value, split_pointer};
use crate::message::validate_function_response_body;
use crate::util::{Map, Prop, Result, bail, byte_size, keys};
use crate::validate::{forbidden, validate_extensions, validate_function_call};

/// The fields of an action a renderer reports; a field left out is left out of the message.
#[derive(Clone, Debug, Default)]
pub struct ActionEnvelope {
    pub name: Option<Value>,
    pub surface_id: Option<Value>,
    pub source_component_id: Option<Value>,
    /// A time; now when it is missing or empty.
    pub timestamp: Option<Value>,
    pub context: Option<Value>,
    pub user_message: Option<Value>,
    pub metadata: Option<Value>,
}

fn put(map: &mut Map, key: &str, value: Option<&Value>) {
    if let Some(value) = value {
        map.insert(key.to_owned(), value.clone());
    }
}

/// A `renderer_to_agent.json` action message.
pub fn build_renderer_action_envelope(envelope: &ActionEnvelope) -> Value {
    let mut action = Map::new();
    put(&mut action, "name", envelope.name.as_ref());
    if let Some(message) = envelope.user_message.as_ref().filter(|message| bk_base::json::truthy(message)) {
        action.insert("userMessage".into(), message.clone());
    }
    put(&mut action, "surfaceId", envelope.surface_id.as_ref());
    put(&mut action, "sourceComponentId", envelope.source_component_id.as_ref());
    let timestamp = match envelope.timestamp.as_ref().filter(|stamp| bk_base::json::truthy(stamp)) {
        Some(stamp) => stamp.clone(),
        None => Value::String(time::iso(time::now_ms())),
    };
    action.insert("timestamp".into(), timestamp);
    let context = match &envelope.context {
        None => json!({}),
        Some(context) if context.is_object() => context.clone(),
        Some(_) => json!({}),
    };
    action.insert("context".into(), context);
    if let Some(metadata) = envelope.metadata.as_ref().filter(|metadata| bk_base::json::truthy(metadata)) {
        action.insert("metadata".into(), metadata.clone());
    }
    json!({ "version": A2UI_VERSION, "action": Value::Object(action) })
}

/// A `renderer_to_agent.json` callAgentFunction message.
pub fn build_call_agent_function_envelope(surface_id: Option<&Value>, function_call_id: Option<&Value>, call_function: Option<&Value>) -> Value {
    let mut body = Map::new();
    put(&mut body, "surfaceId", surface_id);
    put(&mut body, "functionCallId", function_call_id);
    put(&mut body, "callFunction", call_function);
    json!({ "version": A2UI_VERSION, "callAgentFunction": Value::Object(body) })
}

/// A `renderer_to_agent.json` rendererFunctionResponse message: an error when `error` is truthy
/// (its code and message as text, with defaults), otherwise the value (null when there is none).
pub fn build_renderer_function_response_envelope(function_call_id: Option<&Value>, value: Option<&Value>, error: Option<&Value>) -> Value {
    let mut body = Map::new();
    put(&mut body, "functionCallId", function_call_id);
    match error.filter(|error| bk_base::json::truthy(error)) {
        Some(error) => {
            let said = |key: &str, otherwise: &str| match error.prop(key) {
                Some(found) if bk_base::json::truthy(found) => js::string(found),
                _ => otherwise.to_owned(),
            };
            body.insert("error".into(), json!({ "code": said("code", "EXECUTION_FAILED"), "message": said("message", "Function failed") }));
        }
        None => {
            body.insert("value".into(), value.cloned().unwrap_or(Value::Null));
        }
    }
    json!({ "version": A2UI_VERSION, "rendererFunctionResponse": Value::Object(body) })
}

fn text_of(value: &Value, key: &str) -> String {
    value.prop(key).and_then(Value::as_str).map(|text| js::trim(text).to_owned()).unwrap_or_default()
}

fn non_blank(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| !js::trim(text).is_empty())
}

/// Checks any message a renderer sends the agent against `renderer_to_agent.json`.
pub fn validate_renderer_to_agent_message(raw: &Value) -> Result<Value> {
    let Value::Object(message) = raw else { bail!("Renderer-to-agent message must be an object.") };
    if message.get("version").and_then(Value::as_str) != Some(A2UI_VERSION) {
        let seen = match message.get("version") {
            None | Some(Value::Null) => String::new(),
            Some(version) => js::string(version),
        };
        bail!("Unsupported version \"{seen}\". Expected \"1.0\".");
    }
    let kinds: Vec<&String> = keys(message).into_iter().filter(|key| *key != "version").collect();
    if kinds.len() != 1 {
        bail!("Renderer-to-agent message must have \"version\" and exactly one payload field.");
    }
    let kind = kinds[0].as_str();
    let Value::Object(body) = &message[kind] else { bail!("Renderer-to-agent \"{kind}\" payload must be an object.") };

    match kind {
        "action" => {
            for key in keys(body) {
                if !["name", "userMessage", "surfaceId", "sourceComponentId", "timestamp", "context", "metadata"].contains(&key.as_str()) {
                    bail!("action has unknown property \"{key}\".");
                }
            }
            for required in ["name", "surfaceId", "sourceComponentId", "timestamp"] {
                if !non_blank(body.get(required)) {
                    bail!("action.{required} must be a non-empty string.");
                }
            }
            if !body.get("context").is_some_and(Value::is_object) {
                bail!("action.context must be an object.");
            }
            if body.get("userMessage").is_some_and(|message| !message.is_string()) {
                bail!("action.userMessage must be a string.");
            }
            if let Some(metadata) = body.get("metadata") {
                let Value::Object(metadata) = metadata else { bail!("action.metadata must be an object.") };
                for key in keys(metadata) {
                    if key != "extensions" {
                        bail!("action.metadata has unknown property \"{key}\".");
                    }
                }
                validate_extensions(metadata.get("extensions"), "action.metadata")?;
            }
            sanitize_json_value(raw)
        }
        "callAgentFunction" => {
            for key in keys(body) {
                if !["surfaceId", "functionCallId", "callFunction"].contains(&key.as_str()) {
                    bail!("callAgentFunction has unknown property \"{key}\".");
                }
            }
            if !non_blank(body.get("surfaceId")) {
                bail!("callAgentFunction requires surfaceId.");
            }
            if !non_blank(body.get("functionCallId")) {
                bail!("callAgentFunction requires functionCallId.");
            }
            validate_function_call(body.get("callFunction").unwrap_or(&Value::Null), "callAgentFunction.callFunction", 0)?;
            sanitize_json_value(raw)
        }
        "rendererFunctionResponse" => {
            Ok(json!({ "version": A2UI_VERSION, "rendererFunctionResponse": validate_function_response_body(&message[kind], "rendererFunctionResponse")? }))
        }
        "error" => {
            if !non_blank(body.get("code")) || !body.get("message").is_some_and(Value::is_string) {
                bail!("error requires string \"code\" and \"message\".");
            }
            let code = body["code"].as_str().unwrap_or("");
            if ["VALIDATION_FAILED", "UNALLOWED_PARENT", "UNALLOWED_CHILD"].contains(&code) {
                for key in keys(body) {
                    if !["code", "surfaceId", "path", "message"].contains(&key.as_str()) {
                        bail!("Validation error has unknown property \"{key}\".");
                    }
                }
                if !body.get("surfaceId").is_some_and(Value::is_string) || !body.get("path").is_some_and(Value::is_string) {
                    bail!("Validation error requires surfaceId and path.");
                }
                return sanitize_json_value(raw);
            }
            let has_surface = non_blank(body.get("surfaceId"));
            let has_call = non_blank(body.get("functionCallId"));
            if has_surface == has_call {
                bail!("Generic error must specify exactly one of surfaceId or functionCallId.");
            }
            sanitize_json_value(raw)
        }
        _ => bail!("Unsupported renderer-to-agent message kind \"{kind}\"."),
    }
}

/// An action from a phone or computer over Link, checked and normalised.
pub fn validate_a2ui_action_payload(payload: &Value) -> Result<Value> {
    if !payload.is_object() {
        bail!("A2UI action payload must be an object.");
    }
    let surface_id = text_of(payload, "surfaceId");
    let source_component_id = text_of(payload, "sourceComponentId");
    let name = text_of(payload, "name");
    if surface_id.is_empty() || js::len(&surface_id) > A2UI_LIMITS.max_surface_id_length {
        bail!("Invalid surfaceId.");
    }
    if source_component_id.is_empty() || js::len(&source_component_id) > A2UI_LIMITS.max_component_id_length {
        bail!("Invalid sourceComponentId.");
    }
    if name.is_empty() || js::len(&name) > 128 {
        bail!("Invalid action name.");
    }
    let action_id = match payload.prop("actionId").and_then(Value::as_str).map(js::trim).filter(|id| !id.is_empty()) {
        Some(id) => js::head(id, 128).to_owned(),
        None => format!("{surface_id}:{source_component_id}:{name}"),
    };
    let user_message = payload.prop("userMessage").and_then(Value::as_str).map(|message| js::head(js::trim(message), 1000).to_owned());
    let timestamp = match payload.prop("timestamp").and_then(Value::as_str).map(js::trim).filter(|stamp| !stamp.is_empty()) {
        Some(stamp) => js::head(stamp, 64).to_owned(),
        None => time::iso(time::now_ms()),
    };
    let context = match payload.prop("context") {
        Some(context) => sanitize_json_value(context)?,
        None => json!({}),
    };
    if !context.is_object() {
        bail!("Action context must be a JSON object.");
    }
    if byte_size(&context) > A2UI_LIMITS.max_action_context_bytes {
        bail!("Action context exceeds {} bytes.", A2UI_LIMITS.max_action_context_bytes);
    }
    let mut data_model: Option<Value> = None;
    if name == "plan_save" && surface_id.starts_with("plan_") && source_component_id == "save" {
        // Documents travel only on the dedicated owner action, never in a surface's shared model.
        let markdown = payload.prop("dataModel").and_then(|model| model.prop("markdown")).and_then(Value::as_str);
        match markdown {
            Some(markdown) if !js::trim(markdown).is_empty() && markdown.len() <= PLAN_DOCUMENT_BYTES => data_model = Some(json!({ "markdown": markdown })),
            _ => bail!("The plan must contain text and fit in 128 KB."),
        }
    } else if let Some(model) = payload.prop("dataModel") {
        if !model.is_object() {
            bail!("Action dataModel must be a JSON object.");
        }
        let clean = sanitize_json_value(model)?;
        if byte_size(&clean) > A2UI_LIMITS.max_data_model_bytes {
            bail!("Action dataModel exceeds {} bytes.", A2UI_LIMITS.max_data_model_bytes);
        }
        data_model = Some(clean);
    }
    let mut out = Map::new();
    out.insert("version".into(), Value::String(A2UI_VERSION.into()));
    out.insert("surfaceId".into(), Value::String(surface_id));
    out.insert("sourceComponentId".into(), Value::String(source_component_id));
    out.insert("name".into(), Value::String(name.clone()));
    out.insert("actionId".into(), Value::String(action_id));
    if let Some(message) = user_message.filter(|message| !message.is_empty()) {
        out.insert("userMessage".into(), Value::String(message));
    }
    out.insert("timestamp".into(), Value::String(timestamp));
    out.insert("context".into(), context);
    if let Some(model) = data_model {
        out.insert("dataModel".into(), model);
    }
    out.insert("isBuiltin".into(), Value::Bool(BUILTIN_ACTION_NAMES.contains(&name.to_lowercase().as_str())));
    Ok(Value::Object(out))
}

/// A `chat.a2uiFunction` payload: a `callAgentFunction` from the renderer, or its response to a call.
pub fn validate_a2ui_function_rpc_payload(payload: &Value) -> Result<Value> {
    if !payload.is_object() {
        bail!("A2UI function payload must be an object.");
    }
    match payload.prop("kind").and_then(Value::as_str) {
        Some("callAgentFunction") => {
            let surface_id = text_of(payload, "surfaceId");
            let function_call_id = text_of(payload, "functionCallId");
            if surface_id.is_empty() || js::len(&surface_id) > A2UI_LIMITS.max_surface_id_length {
                bail!("Invalid surfaceId.");
            }
            if function_call_id.is_empty() || js::len(&function_call_id) > 128 {
                bail!("Invalid functionCallId.");
            }
            let call = payload.prop("callFunction").unwrap_or(&Value::Null);
            validate_function_call(call, "callAgentFunction.callFunction", 0)?;
            let timeout = match payload.prop("timeoutMs").and_then(Value::as_f64) {
                Some(timeout) => number(timeout.floor().min(A2UI_LIMITS.max_function_timeout_ms as f64).max(50.0)),
                None => Value::from(A2UI_LIMITS.default_function_timeout_ms),
            };
            let mut data_model = None;
            if let Some(model) = payload.prop("dataModel") {
                if !model.is_object() {
                    bail!("dataModel must be a JSON object.");
                }
                let clean = sanitize_json_value(model)?;
                if byte_size(&clean) > A2UI_LIMITS.max_data_model_bytes {
                    bail!("dataModel exceeds {} bytes.", A2UI_LIMITS.max_data_model_bytes);
                }
                data_model = Some(clean);
            }
            let mut out = Map::new();
            out.insert("kind".into(), Value::String("callAgentFunction".into()));
            out.insert("version".into(), Value::String(A2UI_VERSION.into()));
            out.insert("surfaceId".into(), Value::String(surface_id));
            out.insert("functionCallId".into(), Value::String(function_call_id));
            out.insert("callFunction".into(), sanitize_json_value(call)?);
            out.insert("timeoutMs".into(), timeout);
            if let Some(model) = data_model {
                out.insert("dataModel".into(), model);
            }
            Ok(Value::Object(out))
        }
        Some("rendererFunctionResponse") => {
            let surface_id = text_of(payload, "surfaceId");
            let body = payload.prop("response").filter(|response| !response.is_null()).unwrap_or(payload);
            let response = validate_function_response_body(body, "rendererFunctionResponse")?;
            let mut out = Map::new();
            out.insert("kind".into(), Value::String("rendererFunctionResponse".into()));
            out.insert("version".into(), Value::String(A2UI_VERSION.into()));
            if !surface_id.is_empty() {
                out.insert("surfaceId".into(), Value::String(surface_id));
            }
            out.insert("response".into(), response);
            Ok(Value::Object(out))
        }
        _ => bail!("A2UI function RPC kind must be \"callAgentFunction\" or \"rendererFunctionResponse\"."),
    }
}

const MAX_DATA_PATCHES: usize = 50;

fn validate_single_data_patch(raw: &Value, label: &str) -> Result<Value> {
    if !raw.is_object() {
        bail!("{label} must be an object.");
    }
    let path = text_of(raw, "path");
    if path.is_empty() || !path.starts_with('/') || js::len(&path) > 512 {
        bail!("{label}.path must be a non-empty JSON Pointer starting with \"/\".");
    }
    let tokens = split_pointer(&path);
    if tokens.is_empty() {
        bail!("{label}.path must target a data model property.");
    }
    for token in &tokens {
        if forbidden(token) {
            bail!("Forbidden path segment \"{token}\".");
        }
    }
    let Some(value) = raw.prop("value") else { bail!("{label}.value is required (use null to delete).") };
    Ok(json!({ "path": path, "value": sanitize_json_value(value)? }))
}

/// A zero-LLM `chat.a2uiPatchData` payload: `{surfaceId, path, value}` or `{surfaceId, patches: [...]}`.
pub fn validate_a2ui_patch_data_payload(payload: &Value) -> Result<Value> {
    if !payload.is_object() {
        bail!("A2UI data patch payload must be an object.");
    }
    let surface_id = text_of(payload, "surfaceId");
    if surface_id.is_empty() || js::len(&surface_id) > A2UI_LIMITS.max_surface_id_length {
        bail!("Invalid surfaceId.");
    }
    let patches: Vec<Value> = match payload.prop("patches") {
        Some(list) => {
            let Some(list) = list.as_array().filter(|list| !list.is_empty() && list.len() <= MAX_DATA_PATCHES) else {
                bail!("patches must be a non-empty array of up to {MAX_DATA_PATCHES} entries.");
            };
            list.iter().enumerate().map(|(at, entry)| validate_single_data_patch(entry, &format!("patches[{at}]"))).collect::<Result<_>>()?
        }
        None => vec![validate_single_data_patch(payload, "patch")?],
    };
    let patches = Value::Array(patches);
    if byte_size(&patches) > A2UI_LIMITS.max_data_model_bytes {
        bail!("A2UI data patch exceeds {} bytes.", A2UI_LIMITS.max_data_model_bytes);
    }
    let mut out = Map::new();
    out.insert("version".into(), Value::String(A2UI_VERSION.into()));
    out.insert("surfaceId".into(), Value::String(surface_id));
    if let [only] = patches.as_array().map_or(&[][..], Vec::as_slice) {
        out.insert("path".into(), only["path"].clone());
        out.insert("value".into(), only["value"].clone());
    }
    out.insert("patches".into(), patches);
    // The JavaScript puts `patches` before the single patch's path and value.
    let mut ordered = Map::new();
    for key in ["version", "surfaceId", "patches", "path", "value"] {
        if let Some(value) = out.remove(key) {
            ordered.insert(key.into(), value);
        }
    }
    Ok(Value::Object(ordered))
}
