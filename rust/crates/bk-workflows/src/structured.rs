//! The structured output of a step: finding the JSON object in a reply, and checking it against the
//! fields the step declares.
//!
//! Follows `extractJsonObject`, `validateStructuredFields` and `scrubWorkflowValue` of
//! desktop/desktop/workflows.mjs.

use std::sync::LazyLock;

use bk_base::{Json, Map, Value, js};
use regex::Regex;

use crate::{jsre::SPACE, util::has_own};

/// The first fenced block of a reply (```json or a bare fence).
static FENCED: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?i)```(?:json)?[{SPACE}]*([\s\S]*?)```")).expect("a fixed pattern"));

fn object_of(text: &str) -> Option<Value> {
    serde_json::from_str::<Value>(text).ok().filter(Value::is_object)
}

/// The JSON object a reply holds: the whole text, a fenced block, or what lies between the first `{` and the last `}`.
pub fn extract_json_object(text: &Value) -> Option<Value> {
    let text = text.as_str().filter(|text| !js::trim(text).is_empty())?;
    let candidate = match FENCED.captures(text).and_then(|found| found.get(1)) {
        Some(inner) => js::trim(inner.as_str()),
        None => js::trim(text),
    };
    if let Some(found) = object_of(candidate) {
        return Some(found);
    }
    let first = candidate.find('{')?;
    let last = candidate.rfind('}')?;
    if last <= first {
        return None;
    }
    object_of(&candidate[first..=last])
}

/// What a check of structured fields found.
#[derive(Clone, Debug)]
pub enum Checked {
    Fields(Map),
    Problem(String),
}

fn empty(value: Option<&Value>) -> bool {
    value.is_none_or(|value| value.is_null() || value.as_str() == Some(""))
}

/// Checks an object against the declared output fields and gives the cleaned values, or what is wrong with it.
pub fn validate_structured_fields(object: Option<&Value>, output_fields: &[Value]) -> Checked {
    let Some(object) = object.filter(|object| object.is_object() || object.is_array()) else { return Checked::Problem("Expected a JSON object.".into()) };
    let mut cleaned = Map::new();
    let mut problems: Vec<String> = Vec::new();
    for field in output_fields {
        let name = field.at("name");
        let key = js::string(name);
        let found = if has_own(object, &key) { object.get(&key).or(None) } else { None };
        if empty(found) && field.at("required").as_bool() != Some(false) {
            problems.push(format!("missing \"{key}\""));
            continue;
        }
        let Some(mut value) = found.filter(|value| !value.is_null()).cloned() else {
            cleaned.insert(key, Value::String(String::new()));
            continue;
        };
        match field.text("type") {
            Some("number") => {
                let number = js::to_number(&value);
                if number.is_nan() {
                    problems.push(format!("\"{key}\" must be a number"));
                    continue;
                }
                value = bk_base::json::number(number);
            }
            Some("boolean") => match &value {
                Value::String(text) => match text.to_lowercase().as_str() {
                    "true" => value = Value::Bool(true),
                    "false" => value = Value::Bool(false),
                    _ => {
                        problems.push(format!("\"{key}\" must be a boolean"));
                        continue;
                    }
                },
                other => value = Value::Bool(bk_base::json::truthy(other)),
            },
            _ => {
                if !value.is_string() {
                    value = Value::String(js::stringify(&value));
                }
            }
        }
        if let Some(choices) = field.at("choices").as_array().filter(|choices| !choices.is_empty()) {
            let wanted = js::string(&value).to_lowercase();
            match choices.iter().find(|choice| js::string(choice).to_lowercase() == wanted) {
                Some(choice) => value = choice.clone(),
                None => {
                    problems.push(format!("\"{key}\" must be one of: {}", join(choices, ", ")));
                    continue;
                }
            }
        }
        cleaned.insert(key, value);
    }
    if problems.is_empty() { Checked::Fields(cleaned) } else { Checked::Problem(problems.join("; ")) }
}

/// `array.join(separator)`: null and missing items are empty.
pub fn join(items: &[Value], separator: &str) -> String {
    items.iter().map(|item| if item.is_null() { String::new() } else { js::string(item) }).collect::<Vec<_>>().join(separator)
}

/// Makes every text of a value go through `scrub`.
pub fn scrub_value(value: &Value, scrub: &dyn Fn(&str) -> String) -> Value {
    match value {
        Value::String(text) => Value::String(scrub(text)),
        Value::Array(items) => Value::Array(items.iter().map(|item| scrub_value(item, scrub)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), scrub_value(item, scrub))).collect()),
        other => other.clone(),
    }
}

/// The declared output fields of a step: those that have a valid name.
pub fn declared_fields(config: &Value) -> Vec<Value> {
    config
        .at("outputFields")
        .as_array()
        .map(|fields| fields.iter().filter(|field| field.is_object() && crate::fields::is_valid_field_name(field.at("name"))).cloned().collect())
        .unwrap_or_default()
}

/// The key a step's reply is kept under, unless it declares fields.
pub fn output_key(config: &Value, fallback: &str) -> String {
    if crate::fields::is_valid_field_name(config.at("outputKey")) { config.text("outputKey").unwrap_or(fallback).to_owned() } else { fallback.to_owned() }
}
