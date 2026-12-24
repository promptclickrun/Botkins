//! The small checks every component field is built from: data bindings, function calls, dynamic
//! values, child lists, accessibility, checks and actions. Follows `a2ui.mjs` from `validateExtensions`
//! to `validateAction`. Each says what is wrong in the words a model reads, and stops at the first.

use bk_base::js;
use serde_json::Value;

use crate::consts::{A2UI_LIMITS, FORBIDDEN_KEYS, TONE_VALUES};
use crate::util::{Result, bail, entries, keys};

/// `^[\p{XID_Start}_][\p{XID_Continue}]*$`: a name as UAX #31 writes it.
pub fn is_identifier(text: &str) -> bool {
    let mut chars = text.chars();
    chars.next().is_some_and(|first| first == '_' || unicode_ident::is_xid_start(first)) && chars.all(unicode_ident::is_xid_continue)
}

pub(crate) fn forbidden(key: &str) -> bool {
    FORBIDDEN_KEYS.contains(&key)
}

/// Checks the `extensions` object of a catalog or component: identifier keys only.
pub fn validate_extensions(extensions: Option<&Value>, where_: &str) -> Result<()> {
    let Some(extensions) = extensions else { return Ok(()) };
    let Value::Object(fields) = extensions else { bail!("{where_} extensions must be an object.") };
    for key in keys(fields) {
        if !is_identifier(key) || forbidden(key) {
            bail!("{where_} extension key \"{key}\" must be a valid identifier.");
        }
    }
    Ok(())
}

/// `{"@path": "..."}` and nothing else.
pub fn validate_data_binding(value: &Value, where_: &str) -> Result<()> {
    if let Value::Object(fields) = value
        && fields.get("@path").and_then(Value::as_str).is_some_and(|path| !path.is_empty())
        && fields.len() == 1
    {
        return Ok(());
    }
    bail!("{where_} must be a valid {{\"@path\": \"...\"}} binding.")
}

/// Whether a value is an object that has the key.
fn has(value: &Value, key: &str) -> bool {
    value.as_object().is_some_and(|fields| fields.contains_key(key))
}

/// `{"@call": ..., "catalogId"?, "args"?}`, with the calls and bindings in its arguments checked too.
pub fn validate_function_call(value: &Value, where_: &str, depth: usize) -> Result<()> {
    if depth > 8 {
        bail!("{where_} function nesting exceeds limit.");
    }
    let Some(call) = value.as_object().filter(|call| call.get("@call").and_then(Value::as_str).is_some_and(|name| !js::trim(name).is_empty())) else {
        bail!("{where_} must have a non-empty \"@call\" function name.");
    };
    for key in keys(call) {
        if !matches!(key.as_str(), "@call" | "catalogId" | "args") {
            bail!("{where_} has unknown function property \"{key}\".");
        }
    }
    if call.get("catalogId").is_some_and(|id| !id.is_string()) {
        bail!("{where_}.catalogId must be a string.");
    }
    if let Some(args) = call.get("args") {
        let Value::Object(args) = args else { bail!("{where_}.args must be an object.") };
        for (name, arg) in entries(args) {
            if forbidden(name) {
                bail!("Forbidden arg name \"{name}\".");
            }
            if has(arg, "@call") {
                validate_function_call(arg, &format!("{where_}.args.{name}"), depth + 1)?;
            } else if has(arg, "@path") {
                validate_data_binding(arg, &format!("{where_}.args.{name}"))?;
            } else if let Value::Array(items) = arg {
                for (at, item) in items.iter().enumerate() {
                    if has(item, "@call") {
                        validate_function_call(item, &format!("{where_}.args.{name}[{at}]"), depth + 1)?;
                    } else if has(item, "@path") {
                        validate_data_binding(item, &format!("{where_}.args.{name}[{at}]"))?;
                    }
                }
            }
        }
    }
    if call.get("@call").and_then(Value::as_str) == Some("openSpace") {
        let args = match call.get("args") {
            Some(Value::Object(args)) => args,
            _ => bail!("{where_}.args must be an object with a non-empty \"space\" string."),
        };
        for key in keys(args) {
            if key != "space" && key != "panel" {
                bail!("{where_}.args has unknown openSpace argument \"{key}\".");
            }
        }
        let Some(space) = args.get("space") else { bail!("{where_}.args.space is required for openSpace.") };
        validate_dynamic(space, "string", &format!("{where_}.args.space"))?;
        if space.as_str().is_some_and(|space| js::trim(space).is_empty()) {
            bail!("{where_}.args.space must be a non-empty string.");
        }
        if let Some(panel) = args.get("panel") {
            validate_dynamic(panel, "string", &format!("{where_}.args.panel"))?;
        }
    }
    Ok(())
}

fn kind_phrase(kind: &str) -> String {
    match kind {
        "string" => "a string".to_owned(),
        "number" => "a number".to_owned(),
        "boolean" => "true or false".to_owned(),
        "stringList" => "an array of strings".to_owned(),
        "array" => "an array".to_owned(),
        "any" => "a JSON value".to_owned(),
        other => format!("a {other}"),
    }
}

fn describe_json_type(value: Option<&Value>) -> &'static str {
    match value {
        Some(Value::Null) => "null",
        Some(Value::Array(_)) => "an array",
        Some(Value::String(_)) => "a string",
        Some(Value::Number(_)) => "a number",
        Some(Value::Bool(_)) => "a boolean",
        Some(Value::Object(_)) | None => "an object",
    }
}

/// A value of a kind ("string", "number", "boolean", "stringList", "array", "any") or a binding or call
/// that gives one.
pub fn validate_dynamic(value: &Value, kind: &str, where_: &str) -> Result<()> {
    validate_dynamic_opt(Some(value), kind, where_)
}

/// [`validate_dynamic`] for a field that may be absent, which JavaScript describes as "an object".
pub fn validate_dynamic_opt(value: Option<&Value>, kind: &str, where_: &str) -> Result<()> {
    if let Some(Value::Object(fields)) = value {
        let value = value.unwrap_or(&Value::Null);
        if fields.contains_key("@path") {
            return validate_data_binding(value, where_);
        }
        if fields.contains_key("@call") {
            return validate_function_call(value, where_, 0);
        }
        if kind == "any" {
            for key in keys(fields) {
                if key.starts_with('@') && key.chars().nth(1) != Some('@') {
                    bail!("{where_} cannot use reserved @-prefixed key \"{key}\".");
                }
            }
            return Ok(());
        }
        bail!("{where_} must be {}, or a binding like {{\"@path\": \"/items\"}}, not an object.", kind_phrase(kind));
    }
    match (kind, value) {
        ("string", Some(Value::String(text))) => {
            if js::len(text) > A2UI_LIMITS.max_string_length {
                bail!("{where_} string exceeds maximum length.");
            }
            return Ok(());
        }
        ("number", Some(Value::Number(_))) | ("boolean", Some(Value::Bool(_))) | ("array", Some(Value::Array(_))) => return Ok(()),
        ("stringList", Some(Value::Array(items))) if items.iter().all(Value::is_string) => return Ok(()),
        ("any", Some(Value::String(_) | Value::Number(_) | Value::Bool(_) | Value::Array(_))) => return Ok(()),
        _ => {}
    }
    bail!("{where_} must be {}, or a binding like {{\"@path\": \"/items\"}}, not {}.", kind_phrase(kind), describe_json_type(value))
}

/// A list of component ids, or a `{componentId, path}` template.
pub fn validate_child_list(value: &Value, where_: &str) -> Result<()> {
    match value {
        Value::Array(ids) => {
            if ids.len() > A2UI_LIMITS.max_components {
                bail!("{where_} exceeds component limit.");
            }
            for id in ids {
                if id.as_str().is_none_or(|id| js::trim(id).is_empty()) {
                    bail!("{where_} entries must be non-empty component IDs.");
                }
            }
            Ok(())
        }
        Value::Object(fields) => {
            let named = |key: &str| fields.get(key).and_then(Value::as_str).is_some_and(|text| !js::trim(text).is_empty());
            if fields.len() != 2 || !named("componentId") || !named("path") {
                bail!("{where_} template must specify only \"componentId\" and \"path\" strings.");
            }
            Ok(())
        }
        _ => bail!("{where_} must be an array of component IDs or a {{componentId, path}} template."),
    }
}

/// `@accessibility`: label, description, live, hidden.
pub fn validate_accessibility(a11y: Option<&Value>, where_: &str) -> Result<()> {
    let Some(a11y) = a11y else { return Ok(()) };
    let Value::Object(fields) = a11y else { bail!("{where_}.@accessibility must be an object.") };
    for key in keys(fields) {
        if !matches!(key.as_str(), "label" | "description" | "live" | "hidden") {
            bail!("{where_}.@accessibility has unknown property \"{key}\".");
        }
    }
    if let Some(label) = fields.get("label") {
        validate_dynamic(label, "string", &format!("{where_}.@accessibility.label"))?;
    }
    if let Some(description) = fields.get("description") {
        validate_dynamic(description, "string", &format!("{where_}.@accessibility.description"))?;
    }
    if let Some(live) = fields.get("live")
        && !live.as_str().is_some_and(|live| matches!(live, "off" | "polite" | "assertive"))
    {
        bail!("{where_}.@accessibility.live must be \"off\", \"polite\", or \"assertive\".");
    }
    if let Some(hidden) = fields.get("hidden") {
        validate_dynamic(hidden, "boolean", &format!("{where_}.@accessibility.hidden"))?;
    }
    Ok(())
}

/// `@checks`: up to 20 `{condition, message?}` rules.
pub fn validate_checks(checks: Option<&Value>, where_: &str) -> Result<()> {
    let Some(checks) = checks else { return Ok(()) };
    let Some(rules) = checks.as_array().filter(|rules| rules.len() <= 20) else { bail!("{where_}.@checks must be an array (max 20).") };
    for (at, rule) in rules.iter().enumerate() {
        let Some(fields) = rule.as_object().filter(|fields| fields.get("condition").is_some_and(bk_base::json::truthy)) else {
            bail!("{where_}.@checks[{at}] needs a condition.");
        };
        if keys(fields).iter().any(|key| *key != "condition" && *key != "message") {
            bail!("{where_}.@checks[{at}] has unknown property.");
        }
        let condition = &fields["condition"];
        if has(condition, "@path") {
            validate_data_binding(condition, &format!("{where_}.@checks[{at}].condition"))?;
        } else if has(condition, "@call") {
            validate_function_call(condition, &format!("{where_}.@checks[{at}].condition"), 0)?;
        } else {
            bail!("{where_}.@checks[{at}].condition must be a DataBinding or FunctionCall.");
        }
        if fields.get("message").is_some_and(|message| !message.is_string()) {
            bail!("{where_}.@checks[{at}].message must be a string.");
        }
    }
    Ok(())
}

/// An action: exactly one of `event` or `functionCall`.
pub fn validate_action(action: &Value, where_: &str) -> Result<()> {
    let Value::Object(fields) = action else { bail!("{where_}.action must be an object.") };
    let names = keys(fields);
    if names.len() != 1 || (names[0] != "event" && names[0] != "functionCall") {
        bail!("{where_}.action must contain exactly one of \"event\" or \"functionCall\".");
    }
    if let Some(event) = fields.get("event") {
        let Some(event) = event.as_object().filter(|event| event.get("name").and_then(Value::as_str).is_some_and(|name| !js::trim(name).is_empty())) else {
            bail!("{where_}.action.event requires a non-empty string \"name\".");
        };
        for key in keys(event) {
            if !matches!(key.as_str(), "name" | "userMessage" | "context") {
                bail!("{where_}.action.event has unknown property \"{key}\".");
            }
        }
        if let Some(message) = event.get("userMessage") {
            validate_dynamic(message, "string", &format!("{where_}.action.event.userMessage"))?;
        }
        if let Some(context) = event.get("context") {
            let Value::Object(context) = context else { bail!("{where_}.action.event.context must be an object.") };
            for (key, value) in entries(context) {
                if forbidden(key) {
                    bail!("Forbidden context key \"{key}\".");
                }
                validate_dynamic(value, "any", &format!("{where_}.action.event.context.{key}"))?;
            }
        }
        Ok(())
    } else {
        validate_function_call(&fields["functionCall"], &format!("{where_}.action.functionCall"), 0)
    }
}

/// A button, option or deck's `confirm`: prompt (required), labels and tone.
pub fn validate_action_confirm(confirm: &Value, where_: &str) -> Result<()> {
    let Value::Object(fields) = confirm else { bail!("{where_}.confirm must be an object.") };
    for key in keys(fields) {
        if !matches!(key.as_str(), "prompt" | "confirmLabel" | "cancelLabel" | "tone") {
            bail!("{where_}.confirm has unknown property \"{key}\".");
        }
    }
    let Some(prompt) = fields.get("prompt") else { bail!("{where_}.confirm requires \"prompt\".") };
    validate_dynamic(prompt, "string", &format!("{where_}.confirm.prompt"))?;
    if let Some(label) = fields.get("confirmLabel") {
        validate_dynamic(label, "string", &format!("{where_}.confirm.confirmLabel"))?;
    }
    if let Some(label) = fields.get("cancelLabel") {
        validate_dynamic(label, "string", &format!("{where_}.confirm.cancelLabel"))?;
    }
    if let Some(tone) = fields.get("tone")
        && !tone.as_str().is_some_and(|tone| TONE_VALUES.contains(&tone))
    {
        bail!("{where_}.confirm invalid tone \"{}\".", js::string(tone));
    }
    Ok(())
}

/// The rows of a NutritionFacts list: up to 40 `{name, amount?, dailyValue?, indent?, bold?}`.
pub fn validate_nutrition_rows(rows: &Value, where_: &str) -> Result<()> {
    if has(rows, "@path") || has(rows, "@call") {
        return validate_dynamic(rows, "any", where_);
    }
    let Value::Array(rows) = rows else { bail!("{where_} must be an array of rows or {{\"@path\": \"...\"}}.") };
    if rows.len() > 40 {
        bail!("{where_} allows at most 40 rows.");
    }
    for (at, row) in rows.iter().enumerate() {
        let here = format!("{where_}[{at}]");
        let Value::Object(fields) = row else { bail!("{here} must be an object.") };
        for key in keys(fields) {
            if !matches!(key.as_str(), "name" | "amount" | "dailyValue" | "indent" | "bold") {
                bail!("{here} has unknown property \"{key}\".");
            }
        }
        let Some(name) = fields.get("name") else { bail!("{here} requires \"name\".") };
        validate_dynamic(name, "string", &format!("{here}.name"))?;
        for key in ["amount", "dailyValue"] {
            match fields.get(key) {
                None | Some(Value::Number(_)) => continue,
                Some(value) => validate_dynamic(value, "string", &format!("{here}.{key}"))?,
            }
        }
        if let Some(indent) = fields.get("indent")
            && !crate::util::integer(Some(indent)).is_some_and(|indent| (0.0..=2.0).contains(&indent))
        {
            bail!("{here}.indent must be 0, 1 or 2.");
        }
        if fields.get("bold").is_some_and(|bold| !bold.is_boolean()) {
            bail!("{here}.bold must be a boolean.");
        }
    }
    Ok(())
}
