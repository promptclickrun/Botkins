//! Checking the messages an agent sends to draw and change cards (createSurface, updateComponents,
//! updateDataModel, deleteSurface, callRendererFunction, agentFunctionResponse). Follows `a2ui.mjs`
//! from `validateFunctionResponseBody` to `validateA2uiMessages`.

use std::collections::{HashMap, HashSet};

use bk_base::js;
use serde_json::{Value, json};

use crate::catalog::{Registry, build_catalog_registry};
use crate::component::{ComponentOptions, LegacyIds, component_id_error, validate_a2ui_component};
use crate::consts::{A2UI_BASIC_CATALOG_ID, A2UI_BOTKINS_CATALOG_ID, A2UI_LIMITS, A2UI_VERSION};
use crate::data::sanitize_json_value;
use crate::util::{A2uiError, Map, Prop, Result, bail, byte_size, keys};
use crate::validate::{validate_extensions, validate_function_call};

const ENVELOPE_KINDS: &[&str] = &["createSurface", "updateComponents", "updateDataModel", "deleteSurface", "callRendererFunction", "agentFunctionResponse"];

/// What a message check may use beyond the message.
#[derive(Clone, Copy, Debug, Default)]
pub struct MessageOptions<'a> {
    pub allow_unknown_components: bool,
    /// The catalog of the surface when the message doesn't say.
    pub surface_catalog_id: Option<&'a str>,
    /// A registry already built; built from the catalogs below when none is given.
    pub registry: Option<&'a Registry>,
    pub inline_catalogs: Option<&'a [Value]>,
    pub extra_catalogs: Option<&'a [Value]>,
    /// Ids a surface made before the id rules may keep.
    pub legacy_component_ids: Option<&'a LegacyIds>,
    /// The catalog of each surface the card has.
    pub surface_catalog_by_id: Option<&'a HashMap<String, String>>,
    /// Ids of surfaces made before the id rules, by surface id (used by [`validate_a2ui_messages`]).
    pub previous_component_ids: Option<&'a HashMap<String, LegacyIds>>,
}

impl<'a> MessageOptions<'a> {
    fn components(&self, surface_catalog_id: &'a str, registry: &'a Registry) -> ComponentOptions<'a> {
        ComponentOptions {
            allow_unknown_components: self.allow_unknown_components,
            surface_catalog_id: Some(surface_catalog_id),
            registry: Some(registry),
            inline_catalogs: self.inline_catalogs,
            extra_catalogs: self.extra_catalogs,
            legacy_component_ids: self.legacy_component_ids,
        }
    }
}

/// The body of a function response: a call id and exactly one of a value or an error.
pub fn validate_function_response_body(body: &Value, where_: &str) -> Result<Value> {
    let Value::Object(fields) = body else { bail!("{where_} must be an object.") };
    for key in keys(fields) {
        if !["functionCallId", "value", "error"].contains(&key.as_str()) {
            bail!("{where_} has unknown property \"{key}\".");
        }
    }
    let Some(call_id) = fields.get("functionCallId").and_then(Value::as_str).filter(|id| !js::trim(id).is_empty()) else {
        bail!("{where_} requires non-empty string \"functionCallId\".");
    };
    let has_value = fields.contains_key("value");
    let has_error = fields.contains_key("error");
    if has_value == has_error {
        bail!("{where_} must specify exactly one of \"value\" or \"error\".");
    }
    if has_error {
        let error = &fields["error"];
        let Some(error) = error.as_object().filter(|error| {
            error.get("code").and_then(Value::as_str).is_some_and(|code| !js::trim(code).is_empty()) && error.get("message").is_some_and(Value::is_string)
        }) else {
            bail!("{where_}.error requires string \"code\" and \"message\".");
        };
        for key in keys(error) {
            if key != "code" && key != "message" {
                bail!("{where_}.error has unknown property \"{key}\".");
            }
        }
        let code = error["code"].as_str().unwrap_or("");
        let message = error["message"].as_str().unwrap_or("");
        return Ok(json!({ "functionCallId": js::trim(call_id), "error": { "code": js::trim(code), "message": js::head(message, 1000) } }));
    }
    Ok(json!({ "functionCallId": js::trim(call_id), "value": sanitize_json_value(&fields["value"])? }))
}

/// Validates each component, adding every failure to `problems`; returns the components that passed.
fn validate_component_list(list: &[Value], options: &ComponentOptions<'_>, problems: &mut Vec<A2uiError>) -> Vec<Value> {
    let mut out = Vec::new();
    // Report malformed definitions before references to them, even for parent-first lists.
    let mut invalid: HashSet<usize> = HashSet::new();
    for (index, comp) in list.iter().enumerate() {
        if !comp.is_object() {
            continue;
        }
        if let Some(error) = component_id_error(comp.prop("id"), &format!("components[{index}].id"), options.legacy_component_ids) {
            invalid.insert(index);
            problems.push(A2uiError::new(error));
        }
    }
    for (index, comp) in list.iter().enumerate() {
        if invalid.contains(&index) {
            continue;
        }
        match validate_a2ui_component(comp, index, options) {
            Ok(checked) => out.push(checked),
            Err(error) => problems.push(error),
        }
    }
    out
}

fn surface_id_ok(value: Option<&Value>, limit: bool) -> bool {
    value.and_then(Value::as_str).is_some_and(|id| !js::trim(id).is_empty() && (!limit || js::len(id) <= A2UI_LIMITS.max_surface_id_length))
}

fn throw(problems: Vec<A2uiError>) -> Result<()> {
    if problems.is_empty() { Ok(()) } else { Err(A2uiError::from_problems(problems)) }
}

fn tag(text: &str) -> String {
    format!("\"{text}\"")
}

/// Checks one message an agent sends to the renderer and gives it as it is kept.
pub fn validate_a2ui_message(raw: &Value, options: &MessageOptions<'_>) -> Result<Value> {
    let Value::Object(message) = raw else { bail!("Each A2UI message must be a JSON object.") };
    if message.get("version").and_then(Value::as_str) != Some(A2UI_VERSION) {
        let seen = match message.get("version") {
            None | Some(Value::Null) => String::new(),
            Some(version) => js::string(version),
        };
        bail!("Unsupported A2UI version \"{seen}\". Expected \"1.0\".");
    }
    let kinds: Vec<&String> = keys(message).into_iter().filter(|key| *key != "version").collect();
    if kinds.len() != 1 || !ENVELOPE_KINDS.contains(&kinds[0].as_str()) {
        bail!(
            "A2UI message must contain \"version\": \"1.0\" and exactly one of: {}. Example: {{\"version\": \"1.0\", \"createSurface\": {{\"surfaceId\": \"plan\", ...}}}}.",
            ENVELOPE_KINDS.join(", ")
        );
    }
    let kind = kinds[0].as_str();
    let Value::Object(body) = &message[kind] else { bail!("A2UI {kind} payload must be an object.") };

    let built;
    let registry = match options.registry {
        Some(registry) => registry,
        None => {
            built = build_catalog_registry(options.inline_catalogs.or(options.extra_catalogs).unwrap_or(&[]))?;
            &built
        }
    };

    match kind {
        "createSurface" => create_surface(body, options, registry),
        "updateComponents" => update_components(body, options, registry),
        "updateDataModel" => update_data_model(body),
        "deleteSurface" => {
            if keys(body).iter().any(|key| *key != "surfaceId") || body.get("surfaceId").and_then(Value::as_str).is_none_or(|id| js::trim(id).is_empty()) {
                bail!("deleteSurface requires only a non-empty string \"surfaceId\".");
            }
            Ok(json!({ "version": A2UI_VERSION, "deleteSurface": { "surfaceId": js::trim(body["surfaceId"].as_str().unwrap_or("")) } }))
        }
        "callRendererFunction" => {
            for key in keys(body) {
                if !["surfaceId", "functionCallId", "callFunction"].contains(&key.as_str()) {
                    bail!("callRendererFunction has unknown property \"{key}\".");
                }
            }
            if body.get("surfaceId").is_some_and(|id| id.as_str().is_none_or(|id| js::trim(id).is_empty())) {
                bail!("callRendererFunction.surfaceId must be a non-empty string when provided.");
            }
            if body.get("functionCallId").and_then(Value::as_str).is_none_or(|id| js::trim(id).is_empty()) {
                bail!("callRendererFunction requires functionCallId.");
            }
            let call = body.get("callFunction").unwrap_or(&Value::Null);
            validate_function_call(call, "callRendererFunction.callFunction", 0)?;
            if !call.prop("catalogId").is_some_and(bk_base::json::truthy) {
                bail!("callRendererFunction.callFunction requires catalogId.");
            }
            Ok(json!({ "version": A2UI_VERSION, "callRendererFunction": sanitize_json_value(&Value::Object(body.clone()))? }))
        }
        _ => Ok(json!({ "version": A2UI_VERSION, "agentFunctionResponse": validate_function_response_body(&message[kind], "agentFunctionResponse")? })),
    }
}

fn create_surface(body: &Map, options: &MessageOptions<'_>, registry: &Registry) -> Result<Value> {
    let mut problems: Vec<A2uiError> = Vec::new();
    if body.contains_key("theme") {
        problems.push(A2uiError::new("A2UI v1.0 createSurface must not include \"theme\". Remove it: Botkins styles every surface with the app theme."));
    }
    for key in keys(body) {
        if key != "theme" && !["surfaceId", "catalogId", "sendDataModel", "components", "dataModel", "metadata"].contains(&key.as_str()) {
            problems.push(A2uiError::new(format!(
                "A2UI createSurface has unknown property \"{key}\". Allowed: surfaceId, catalogId, components, dataModel, sendDataModel, metadata."
            )));
        }
    }
    if !surface_id_ok(body.get("surfaceId"), true) {
        problems.push(A2uiError::new(format!("createSurface.surfaceId must be a non-empty string (max {} chars).", A2UI_LIMITS.max_surface_id_length)));
    }
    let catalog_ok = body.get("catalogId").is_none_or(Value::is_string);
    if !catalog_ok {
        problems.push(A2uiError::new(format!("createSurface.catalogId must be a string, for example \"{A2UI_BOTKINS_CATALOG_ID}\".")));
    }
    if body.get("sendDataModel").is_some_and(|flag| !flag.is_boolean()) {
        problems.push(A2uiError::new("createSurface.sendDataModel must be true or false."));
    }
    if let Some(metadata) = body.get("metadata") {
        let checked = (|| -> Result<()> {
            let Value::Object(fields) = metadata else { bail!("createSurface.metadata must be an object.") };
            for key in keys(fields) {
                if key != "extensions" {
                    bail!("createSurface.metadata has unknown property \"{key}\".");
                }
            }
            validate_extensions(fields.get("extensions"), "createSurface.metadata")
        })();
        if let Err(error) = checked {
            problems.push(error);
        }
    }
    // A catalogId of the wrong type still lets the components be checked, against the Basic catalog.
    let surface_catalog_id = body.get("catalogId").and_then(Value::as_str).filter(|id| catalog_ok && !id.is_empty()).unwrap_or(A2UI_BASIC_CATALOG_ID);
    let component_options = options.components(surface_catalog_id, registry);
    let mut components: Option<Vec<Value>> = None;
    if let Some(list) = body.get("components") {
        match list.as_array() {
            Some(list) if !list.is_empty() && list.len() <= A2UI_LIMITS.max_components => {
                components = Some(validate_component_list(list, &component_options, &mut problems))
            }
            Some(list) if !list.is_empty() => {
                problems.push(A2uiError::new(format!("createSurface.components exceeds maximum of {}.", A2UI_LIMITS.max_components)))
            }
            _ => problems.push(A2uiError::new("createSurface.components must be a non-empty array when provided.")),
        }
    }
    throw(problems)?;
    let mut data_model = None;
    if let Some(model) = body.get("dataModel") {
        if !model.is_object() {
            bail!("createSurface.dataModel must be a JSON object.");
        }
        let clean = sanitize_json_value(model)?;
        if byte_size(&clean) > A2UI_LIMITS.max_data_model_bytes {
            bail!("createSurface.dataModel exceeds {} bytes.", A2UI_LIMITS.max_data_model_bytes);
        }
        data_model = Some(clean);
    }
    let mut kept = Map::new();
    kept.insert("surfaceId".into(), Value::String(js::trim(body["surfaceId"].as_str().unwrap_or("")).to_owned()));
    if let Some(catalog) = body.get("catalogId") {
        kept.insert("catalogId".into(), catalog.clone());
    }
    if let Some(send) = body.get("sendDataModel") {
        kept.insert("sendDataModel".into(), send.clone());
    }
    if let Some(components) = components {
        kept.insert("components".into(), Value::Array(components));
    }
    if let Some(model) = data_model {
        kept.insert("dataModel".into(), model);
    }
    if let Some(metadata) = body.get("metadata").filter(|metadata| bk_base::json::truthy(metadata)) {
        kept.insert("metadata".into(), sanitize_json_value(metadata)?);
    }
    Ok(json!({ "version": A2UI_VERSION, "createSurface": Value::Object(kept) }))
}

fn update_components(body: &Map, options: &MessageOptions<'_>, registry: &Registry) -> Result<Value> {
    let mut problems: Vec<A2uiError> = Vec::new();
    for key in keys(body) {
        if key != "surfaceId" && key != "components" {
            problems.push(A2uiError::new(format!("A2UI updateComponents has unknown property \"{key}\". Allowed: surfaceId, components.")));
        }
    }
    let id_ok = surface_id_ok(body.get("surfaceId"), true);
    if !id_ok {
        problems.push(A2uiError::new("updateComponents.surfaceId must be a non-empty string."));
    }
    let mut components = Vec::new();
    match body.get("components").and_then(Value::as_array).filter(|list| !list.is_empty()) {
        None => problems.push(A2uiError::new("updateComponents.components must be a non-empty array.")),
        Some(list) if list.len() > A2UI_LIMITS.max_components => {
            problems.push(A2uiError::new(format!("updateComponents.components exceeds maximum of {}.", A2UI_LIMITS.max_components)))
        }
        Some(list) => {
            let known = body
                .get("surfaceId")
                .and_then(Value::as_str)
                .filter(|_| id_ok)
                .and_then(|id| options.surface_catalog_by_id?.get(js::trim(id)))
                .filter(|catalog| !catalog.is_empty());
            let surface_catalog_id = known.map(String::as_str).or(options.surface_catalog_id.filter(|id| !id.is_empty())).unwrap_or(A2UI_BASIC_CATALOG_ID);
            components = validate_component_list(list, &options.components(surface_catalog_id, registry), &mut problems);
        }
    }
    throw(problems)?;
    Ok(json!({ "version": A2UI_VERSION, "updateComponents": { "surfaceId": js::trim(body["surfaceId"].as_str().unwrap_or("")), "components": components } }))
}

fn update_data_model(body: &Map) -> Result<Value> {
    let mut problems: Vec<A2uiError> = Vec::new();
    let unknown: Vec<&String> = keys(body).into_iter().filter(|key| !["surfaceId", "path", "value"].contains(&key.as_str())).collect();
    if !unknown.is_empty() {
        let patch_like = unknown.iter().any(|key| matches!(key.as_str(), "op" | "ops" | "patch"));
        let hint = if patch_like {
            " updateDataModel is not JSON Patch: drop \"op\" and send {\"surfaceId\", \"path\": \"/pointer\", \"value\"} to set one value (path \"/\" or no path replaces the whole data model; value null deletes)."
        } else {
            " Allowed: surfaceId, path, value."
        };
        let names = unknown.iter().map(|key| tag(key)).collect::<Vec<_>>().join(", ");
        problems
            .push(A2uiError::new(format!("A2UI updateDataModel has unknown {} {names}.{hint}", if unknown.len() == 1 { "property" } else { "properties" })));
    }
    if !surface_id_ok(body.get("surfaceId"), true) {
        problems.push(A2uiError::new("updateDataModel.surfaceId must be a non-empty string."));
    }
    if body.get("path").is_some_and(|path| !path.is_string()) {
        problems.push(A2uiError::new("updateDataModel.path must be a JSON Pointer string such as \"/events\"."));
    }
    if !body.contains_key("value") {
        problems.push(A2uiError::new("updateDataModel requires \"value\" (set null to delete)."));
    }
    throw(problems)?;
    let value = sanitize_json_value(&body["value"])?;
    if byte_size(&value) > A2UI_LIMITS.max_data_model_bytes {
        bail!("updateDataModel.value exceeds {} bytes.", A2UI_LIMITS.max_data_model_bytes);
    }
    let mut kept = Map::new();
    kept.insert("surfaceId".into(), Value::String(js::trim(body["surfaceId"].as_str().unwrap_or("")).to_owned()));
    if let Some(path) = body.get("path") {
        kept.insert("path".into(), path.clone());
    }
    kept.insert("value".into(), value);
    Ok(json!({ "version": A2UI_VERSION, "updateDataModel": Value::Object(kept) }))
}

/// Checks a list of messages and the size of the payload. Every problem of every message is gathered,
/// each tagged with its message when there is more than one.
pub fn validate_a2ui_messages(messages: &Value, options: &MessageOptions<'_>) -> Result<Vec<Value>> {
    let Some(list) = messages.as_array().filter(|list| !list.is_empty()) else { bail!("Provide a non-empty array of A2UI v1.0 messages.") };
    if list.len() > A2UI_LIMITS.max_messages_per_call {
        bail!("At most {} A2UI messages may be sent in one call.", A2UI_LIMITS.max_messages_per_call);
    }
    if byte_size(messages) > A2UI_LIMITS.max_payload_bytes {
        bail!("A2UI payload exceeds maximum size of {} bytes.", A2UI_LIMITS.max_payload_bytes);
    }
    let built;
    let registry = match options.registry {
        Some(registry) => registry,
        None => {
            built = build_catalog_registry(options.inline_catalogs.or(options.extra_catalogs).unwrap_or(&[]))?;
            &built
        }
    };
    let mut surface_catalogs: HashMap<String, String> = options.surface_catalog_by_id.cloned().unwrap_or_default();
    let mut previous: HashMap<String, LegacyIds> = options.previous_component_ids.cloned().unwrap_or_default();
    let mut out = Vec::new();
    let mut problems: Vec<A2uiError> = Vec::new();
    for (index, message) in list.iter().enumerate() {
        if let Some(created) = message.prop("createSurface").filter(|created| created.is_object())
            && let Some(id) = created.prop("surfaceId").and_then(Value::as_str).filter(|id| !js::trim(id).is_empty())
        {
            let catalog = match created.prop("catalogId") {
                Some(catalog) if bk_base::json::truthy(catalog) => js::string(catalog),
                _ => A2UI_BASIC_CATALOG_ID.to_owned(),
            };
            surface_catalogs.insert(js::trim(id).to_owned(), catalog);
            previous.remove(js::trim(id));
        }
        // Only updates to a still-live pre-migration surface may reuse its original keys.
        let legacy = message
            .prop("updateComponents")
            .and_then(|update| update.prop("surfaceId"))
            .and_then(Value::as_str)
            .and_then(|id| previous.get(js::trim(id)))
            .or(options.legacy_component_ids);
        let each = MessageOptions { registry: Some(registry), surface_catalog_by_id: Some(&surface_catalogs), legacy_component_ids: legacy, ..*options };
        match validate_a2ui_message(message, &each) {
            Ok(checked) => out.push(checked),
            Err(error) => {
                let prefix = if list.len() > 1 { format!("messages[{index}] ") } else { String::new() };
                problems.extend(error.problems().into_iter().map(|problem| A2uiError::new(format!("{prefix}{problem}"))));
            }
        }
    }
    throw(problems)?;
    Ok(out)
}
