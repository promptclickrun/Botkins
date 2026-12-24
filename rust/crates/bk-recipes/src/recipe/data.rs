//! A recipe's data: its `dataSchema` (a small safe subset of JSON Schema), the data checked
//! against it, and the checks on what the data turns into when the card is drawn.

use std::{collections::HashMap, sync::LazyLock};

use bk_a2ui::{
    consts::A2UI_BANNER_SEGMENT_TONES,
    data::get_data_at_pointer,
    dynamic::{Ctx, resolve_dynamic_string, resolve_dynamic_value},
    url::{is_safe_public_https_url, redact_a2ui_url},
};
use bk_base::{Json, Map, Value, js};
use regex::Regex;

use super::{Check, LIMITS, Problem, components::each_action};
use crate::util::{entries, finite, forbidden, join, js_regex, json_bytes};

/// Markup a recipe may not carry in any text.
pub(crate) static DANGEROUS_MARKUP: LazyLock<Regex> = LazyLock::new(|| {
    js_regex(
        r"<\s*\/?\s*(?:script|style|iframe|object|embed|svg|link|meta|base)\b|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|\bon[a-zA-Z]{2,20}\s*=",
        true,
    )
});
static DATE: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^\d{4}-\d{2}-\d{2}$", false));
static DATE_TIME: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$", false));

const SAFE_SCHEMA_KEYS: [&str; 15] = [
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "enum",
    "minLength",
    "maxLength",
    "minimum",
    "maximum",
    "minItems",
    "maxItems",
    "format",
    "title",
    "description",
];
const SAFE_SCHEMA_TYPES: [&str; 6] = ["object", "array", "string", "number", "integer", "boolean"];
const SAFE_SCHEMA_FORMATS: [&str; 3] = ["uri", "date", "date-time"];
/// Keys of a card's components that carry permissions.
pub(crate) const PERMISSION_FLAG_KEYS: [&str; 7] = ["allowMembers", "workflow", "dispatch", "sendDataModel", "permissions", "skipPermission", "inlineCatalogs"];
/// Keys that hold an action or a function call.
pub(crate) const DATA_ACTION_KEYS: [&str; 11] = [
    "action",
    "actions",
    "approveAction",
    "rejectAction",
    "completeAction",
    "submitAction",
    "dismissAction",
    "pillAction",
    "replyAction",
    "sendAction",
    "functionCall",
];

pub(crate) fn dangerous(text: &str) -> bool {
    DANGEROUS_MARKUP.is_match(text)
}

fn problem(errors: &mut Vec<Problem>, path: impl Into<String>, message: impl Into<String>) {
    errors.push(Problem::new(path, message));
}

/// `a > b` as JavaScript compares two values: texts by unit, anything else as numbers.
pub(crate) fn greater(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::String(a), Value::String(b)) => crate::util::utf16_cmp(a, b).is_gt(),
        _ => js::to_number(a) > js::to_number(b),
    }
}

/// `a < b`.
pub(crate) fn less(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::String(a), Value::String(b)) => crate::util::utf16_cmp(a, b).is_lt(),
        _ => js::to_number(a) < js::to_number(b),
    }
}

/// Strict equality of two scalars; anything else is never equal.
pub(crate) fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::String(a), Value::String(b)) => a == b,
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::Null, Value::Null) => true,
        _ => false,
    }
}

pub(crate) fn is_integer(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.fract() == 0.0)
}

fn joined(values: &[Value]) -> String {
    values.iter().map(js::string).collect::<Vec<_>>().join(", ")
}

/// Checks a `dataSchema` against the safe subset: no `$ref`, patterns, combinators or unknown
/// keywords, and no nesting past twelve levels.
pub fn validate_recipe_data_schema(schema: Option<&Value>, base_path: &str) -> Check {
    let mut errors = Vec::new();
    match schema {
        Some(node) => walk_schema(node, base_path, 0, true, &mut errors),
        None => problem(&mut errors, base_path, "Schema node must be a JSON object."),
    }
    Check { errors }
}

fn walk_schema(node: &Value, path: &str, depth: usize, is_root: bool, errors: &mut Vec<Problem>) {
    if depth > LIMITS.max_data_depth {
        problem(errors, path, format!("dataSchema nesting depth exceeds limit ({}).", LIMITS.max_data_depth));
        return;
    }
    let Some(fields) = node.as_object() else {
        problem(errors, path, "Schema node must be a JSON object.");
        return;
    };
    for (key, _) in entries(fields) {
        if forbidden(key) {
            problem(errors, join(path, key), format!("Forbidden property \"{key}\"."));
            continue;
        }
        if !SAFE_SCHEMA_KEYS.contains(&key.as_str()) {
            problem(errors, join(path, key), format!("Unsupported or unsafe dataSchema keyword \"{key}\"."));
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
    if fields.get("title").is_some_and(|title| !title.is_string()) {
        problem(errors, join(path, "title"), "title must be a string.");
    }
    if fields.get("description").is_some_and(|text| !text.is_string()) {
        problem(errors, join(path, "description"), "description must be a string.");
    }
    if let Some(values) = fields.get("enum") {
        match values.as_array().filter(|list| !list.is_empty() && list.len() <= 64) {
            None => problem(errors, join(path, "enum"), "enum must be a non-empty array (max 64 items)."),
            Some(list) => {
                for (index, value) in list.iter().enumerate() {
                    if !(value.is_string() || value.is_number() || value.is_boolean()) {
                        problem(errors, join(&join(path, "enum"), index), "enum values must be scalar primitives.");
                    }
                }
            }
        }
    }
    if let Some(format) = fields.get("format") {
        let allowed = kind == "string" && format.as_str().is_some_and(|format| SAFE_SCHEMA_FORMATS.contains(&format));
        if !allowed {
            problem(errors, join(path, "format"), format!("format is only supported on string schemas with values: {}.", SAFE_SCHEMA_FORMATS.join(", ")));
        }
    }
    for key in ["minLength", "maxLength", "minItems", "maxItems"] {
        if fields.get(key).is_some_and(|value| !is_integer(value) || value.as_f64().is_some_and(|number| number < 0.0)) {
            problem(errors, join(path, key), format!("{key} must be a non-negative integer."));
        }
    }
    if let (Some(low), Some(high)) = (fields.get("minLength"), fields.get("maxLength"))
        && greater(low, high)
    {
        problem(errors, join(path, "minLength"), "minLength cannot exceed maxLength.");
    }
    if let (Some(low), Some(high)) = (fields.get("minItems"), fields.get("maxItems"))
        && greater(low, high)
    {
        problem(errors, join(path, "minItems"), "minItems cannot exceed maxItems.");
    }
    for key in ["minimum", "maximum"] {
        if fields.get(key).is_some_and(|value| !finite(value)) {
            problem(errors, join(path, key), format!("{key} must be a finite number."));
        }
    }
    if let (Some(low), Some(high)) = (fields.get("minimum"), fields.get("maximum"))
        && greater(low, high)
    {
        problem(errors, join(path, "minimum"), "minimum cannot exceed maximum.");
    }
    match kind {
        "object" => {
            if fields.get("additionalProperties").is_some_and(|value| !value.is_boolean()) {
                problem(errors, join(path, "additionalProperties"), "additionalProperties must be a boolean.");
            }
            if let Some(properties) = fields.get("properties") {
                match properties.as_object() {
                    None => problem(errors, join(path, "properties"), "properties must be an object."),
                    Some(properties) => {
                        for (name, schema) in entries(properties) {
                            let at = join(&join(path, "properties"), name);
                            if forbidden(name) {
                                problem(errors, at, format!("Forbidden property name \"{name}\"."));
                                continue;
                            }
                            walk_schema(schema, &at, depth + 1, false, errors);
                        }
                    }
                }
            }
            if let Some(required) = fields.get("required") {
                let fine = required.as_array().is_some_and(|list| list.iter().all(|name| name.as_str().is_some_and(|name| !name.is_empty())));
                if !fine {
                    problem(errors, join(path, "required"), "required must be an array of non-empty strings.");
                }
            }
        }
        "array" => match fields.get("items") {
            None => problem(errors, join(path, "items"), "Array schema requires \"items\"."),
            Some(items) => walk_schema(items, &join(path, "items"), depth + 1, false, errors),
        },
        _ => {}
    }
}

/// How deep objects and arrays nest, counting the outermost as one.
pub(crate) fn container_depth(value: &Value, current: usize) -> usize {
    if !value.is_object() && !value.is_array() {
        return current;
    }
    if current > LIMITS.max_data_depth + 2 {
        return current;
    }
    let children: Vec<&Value> = match value {
        Value::Array(items) => items.iter().collect(),
        Value::Object(fields) => entries(fields).into_iter().map(|(_, value)| value).collect(),
        _ => Vec::new(),
    };
    children.into_iter().fold(current + 1, |most, child| most.max(container_depth(child, current + 1)))
}

/// The plain-JSON check of a data object (`checkJsonObject`): bounded size and depth, no
/// prototype keys. The first fault.
pub(crate) fn check_json_object(input: &Value, base_path: &str) -> Option<Problem> {
    let mut remaining = LIMITS.max_recipe_bytes as i64;
    fn walk(value: &Value, path: &str, depth: usize, remaining: &mut i64) -> Option<Problem> {
        *remaining -= 1;
        if *remaining < 0 || depth > 40 {
            return Some(Problem::new(path, "JSON exceeds size or depth limits."));
        }
        match value {
            Value::Null | Value::Bool(_) | Value::Number(_) => None,
            Value::String(text) => {
                *remaining -= js::len(text) as i64;
                (*remaining < 0).then(|| Problem::new(path, "JSON exceeds recipe bytes limit."))
            }
            Value::Array(items) => {
                for (index, item) in items.iter().enumerate() {
                    let child = join(path, index);
                    *remaining -= index.to_string().len() as i64;
                    if let Some(found) = walk(item, &child, depth + 1, remaining) {
                        return Some(found);
                    }
                }
                None
            }
            Value::Object(fields) => {
                for (key, child_value) in entries(fields) {
                    let child = join(path, key);
                    if forbidden(key) {
                        return Some(Problem::new(child, "Forbidden or non-JSON property."));
                    }
                    *remaining -= js::len(key) as i64;
                    if let Some(found) = walk(child_value, &child, depth + 1, remaining) {
                        return Some(found);
                    }
                }
                None
            }
        }
    }
    walk(input, base_path, 0, &mut remaining)
}

/// Checks a data object (`sampleData`, or a live `dataModel`) against a recipe's schema: size and
/// depth, no data-supplied actions, and the schema's own rules. Never fills in `sampleData`.
pub fn validate_recipe_data(schema: &Value, data: Option<&Value>, base_path: &str) -> Check {
    let Some(data) = data else { return Check { errors: vec![Problem::new(base_path, "Expected a JSON value.")] } };
    if let Some(found) = check_json_object(data, base_path) {
        return Check { errors: vec![found] };
    }
    let mut errors = Vec::new();
    if !data.is_object() {
        return Check { errors: vec![Problem::new(if base_path.is_empty() { "/" } else { base_path }, "Data model must be a JSON object.")] };
    }
    let at_root = if base_path.is_empty() { "/" } else { base_path };
    let bytes = json_bytes(data);
    if bytes > LIMITS.max_data_model_bytes {
        problem(&mut errors, at_root, format!("Data model exceeds {} bytes ({bytes} bytes).", LIMITS.max_data_model_bytes));
    }
    let depth = container_depth(data, 0);
    if depth > LIMITS.max_data_depth {
        problem(&mut errors, at_root, format!("Data model nesting depth ({depth}) exceeds limit ({}).", LIMITS.max_data_depth));
    }
    walk_data(schema, data, base_path, &mut errors);
    Check { errors }
}

fn walk_data(schema: &Value, value: &Value, path: &str, errors: &mut Vec<Problem>) {
    let Some(rules) = schema.as_object() else { return };
    let here = if path.is_empty() { "/" } else { path };
    match rules.get("type").and_then(Value::as_str) {
        Some("object") => {
            let Some(fields) = value.as_object() else {
                problem(errors, here, "Expected object.");
                return;
            };
            let no_properties = Map::new();
            let properties = rules.get("properties").and_then(Value::as_object).unwrap_or(&no_properties);
            for required in rules.get("required").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
                let name = js::string(required);
                if !fields.contains_key(&name) {
                    problem(errors, join(path, &name), format!("Missing required property \"{name}\"."));
                }
            }
            for (key, child) in entries(fields) {
                let at = join(path, key);
                if forbidden(key) {
                    problem(errors, at, format!("Forbidden property \"{key}\"."));
                    continue;
                }
                if PERMISSION_FLAG_KEYS.contains(&key.as_str()) {
                    problem(errors, at, format!("Forbidden permission flag \"{key}\" in data."));
                    continue;
                }
                if DATA_ACTION_KEYS.contains(&key.as_str()) && (child.is_object() || child.is_array()) {
                    problem(errors, at, format!("Data-supplied action descriptor \"{key}\" is forbidden."));
                    continue;
                }
                if let Some(property) = properties.get(key) {
                    walk_data(property, child, &at, errors);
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
            if let Some(least) = rules.get("minItems")
                && less(&Value::from(items.len()), least)
            {
                problem(errors, here, format!("Array must have at least {} item(s).", js::string(least)));
            }
            if let Some(most) = rules.get("maxItems")
                && greater(&Value::from(items.len()), most)
            {
                problem(errors, here, format!("Array exceeds maxItems ({}).", js::string(most)));
            }
            let item_schema = rules.get("items").unwrap_or(&Value::Null);
            for (index, item) in items.iter().enumerate() {
                walk_data(item_schema, item, &join(path, index), errors);
            }
        }
        Some("string") => {
            let Some(text) = value.as_str() else {
                problem(errors, here, "Expected string.");
                return;
            };
            let length = Value::from(js::len(text));
            if let Some(least) = rules.get("minLength")
                && less(&length, least)
            {
                problem(errors, here, format!("String length must be at least {}.", js::string(least)));
            }
            if let Some(most) = rules.get("maxLength")
                && greater(&length, most)
            {
                problem(errors, here, format!("String length exceeds maxLength ({}).", js::string(most)));
            }
            let format = rules.get("format").and_then(Value::as_str);
            if let Some(allowed) = rules.get("enum").and_then(Value::as_array)
                && !allowed.iter().any(|item| same(item, value))
            {
                let message = if format == Some("uri") {
                    "URI is not an allowed value.".to_owned()
                } else {
                    format!("Value \"{text}\" must be one of: {}.", joined(allowed))
                };
                problem(errors, here, message);
            }
            if dangerous(text) {
                problem(errors, here, "HTML, script, or unsafe URI markup is not allowed.");
            }
            match format {
                Some("uri") => {
                    if !is_safe_public_https_url(value) {
                        problem(errors, here, "URI must be a public HTTPS URL without credentials or private/local hosts.");
                    }
                }
                Some("date") if !DATE.is_match(text) => problem(errors, here, "String must match YYYY-MM-DD date format."),
                Some("date-time") if !DATE_TIME.is_match(text) => problem(errors, here, "String must match ISO 8601 date-time format."),
                _ => {}
            }
        }
        Some(kind @ ("number" | "integer")) => {
            let Some(number) = value.as_f64() else {
                problem(errors, here, format!("Expected {kind}."));
                return;
            };
            if kind == "integer" && number.fract() != 0.0 {
                problem(errors, here, "Expected integer.");
            }
            if let Some(least) = rules.get("minimum")
                && less(value, least)
            {
                problem(errors, here, format!("Number must be >= {}.", js::string(least)));
            }
            if let Some(most) = rules.get("maximum")
                && greater(value, most)
            {
                problem(errors, here, format!("Number must be <= {}.", js::string(most)));
            }
            if let Some(allowed) = rules.get("enum").and_then(Value::as_array)
                && !allowed.iter().any(|item| same(item, value))
            {
                problem(errors, here, format!("Value {} must be one of: {}.", js::string(value), joined(allowed)));
            }
        }
        Some("boolean") => {
            if !value.is_boolean() {
                problem(errors, here, "Expected boolean.");
                return;
            }
            if let Some(allowed) = rules.get("enum").and_then(Value::as_array)
                && !allowed.iter().any(|item| same(item, value))
            {
                problem(errors, here, format!("Value {} is not in enum.", js::string(value)));
            }
        }
        _ => {}
    }
}

/// Data the schema doesn't describe: still no markup, no permission flags, no actions.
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
                if forbidden(key) {
                    problem(errors, at, format!("Forbidden property \"{key}\"."));
                    continue;
                }
                if PERMISSION_FLAG_KEYS.contains(&key.as_str()) {
                    problem(errors, at, format!("Forbidden permission flag \"{key}\" in data."));
                    continue;
                }
                if DATA_ACTION_KEYS.contains(&key.as_str()) && (child.is_object() || child.is_array()) {
                    problem(errors, at, format!("Data-supplied action descriptor \"{key}\" is forbidden."));
                    continue;
                }
                scan_untyped(child, &at, errors);
            }
        }
        _ => {}
    }
}

/// Checks a live data model against an already validated recipe: its schema, and what its
/// components make of it (nested lists, links). Never substitutes `sampleData`.
pub fn validate_recipe_live_data(recipe: &Value, data_model: &Value) -> Check {
    let check = validate_recipe_data(recipe.at("dataSchema"), Some(data_model), "");
    if !check.valid() {
        return check;
    }
    validate_recipe_post_resolution(recipe.list("components"), data_model, "")
}

/// `resolvePointerWithScope`.
fn with_scope(pointer: &str, scope: &str) -> String {
    if pointer.starts_with('/') {
        return pointer.to_owned();
    }
    format!("{}/{pointer}", scope.strip_suffix('/').unwrap_or(scope))
}

struct Resolved<'a> {
    by_id: HashMap<&'a str, &'a Value>,
    model: &'a Value,
    base: &'a str,
    errors: Vec<Problem>,
    visits: usize,
}

/// Walks the components from `root` against a concrete data model, checking what each value
/// resolves to (nested list items, banner stats and segments, resolved links).
pub fn validate_recipe_post_resolution(components: &[Value], data_model: &Value, base_data_path: &str) -> Check {
    let mut state = Resolved { by_id: HashMap::new(), model: data_model, base: base_data_path, errors: Vec::new(), visits: 0 };
    for component in components {
        if let Some(id) = component.text("id") {
            state.by_id.insert(id, component);
        }
    }
    state.visit("root", &Ctx::root(), 0);
    Check { errors: state.errors }
}

impl Resolved<'_> {
    fn pointer_of(&self, expr: &Value, ctx: &Ctx) -> String {
        match expr.as_object().and_then(|fields| fields.get("@path")).and_then(Value::as_str) {
            Some(pointer) => with_scope(pointer, ctx.scope()),
            None => String::new(),
        }
    }

    fn check_resolved_string(&mut self, expr: Option<&Value>, fallback: String, ctx: &Ctx) {
        let Some(expr) = expr else { return };
        let resolved = resolve_dynamic_string(Some(expr), self.model, ctx);
        if dangerous(&resolved) {
            let pointer = self.pointer_of(expr, ctx);
            let path = if pointer.is_empty() { fallback } else { format!("{}{pointer}", self.base) };
            self.errors.push(Problem::new(path, "Resolved string contains disallowed HTML, script, or unsafe URI markup."));
        }
    }

    fn check_action(&mut self, action: &Value, path: &str, ctx: &Ctx) {
        let Some(call) = action.get("functionCall").filter(|call| call.is_object() && call.text("@call") == Some("openUrl")) else { return };
        let expr = call.get("args").and_then(|args| args.get("url"));
        let resolved = resolve_dynamic_string(expr, self.model, ctx);
        let pointer = expr.map(|expr| self.pointer_of(expr, ctx)).unwrap_or_default();
        let at = if pointer.is_empty() { format!("{path}/functionCall/args/url") } else { format!("{}{pointer}", self.base) };
        let resolved = Value::String(resolved);
        if !is_safe_public_https_url(&resolved) {
            self.errors.push(Problem::new(
                at,
                format!("Resolved openUrl value \"{}\" must be a public HTTPS URL without credentials or private/local hosts.", redact_a2ui_url(&resolved)),
            ));
        }
    }

    fn visit(&mut self, id: &str, ctx: &Ctx, depth: usize) {
        self.visits += 1;
        if self.visits > 15000 {
            if self.visits == 15001 {
                self.errors.push(Problem::new("/components", "Too many expanded component references."));
            }
            return;
        }
        if depth > 24 {
            self.errors.push(Problem::new("/components", "Component nesting depth exceeds 24."));
            return;
        }
        let Some(&comp) = self.by_id.get(id) else { return };
        let comp_path = format!("/components/{id}");

        for key in [
            "text",
            "title",
            "subtitle",
            "label",
            "expandedLabel",
            "eyebrow",
            "meta",
            "value",
            "delta",
            "note",
            "heroValue",
            "heroSubtitle",
            "summary",
            "badge",
        ] {
            if let Some(expr) = comp.get(key) {
                self.check_resolved_string(Some(expr), join(&comp_path, key), ctx);
            }
        }
        let mut actions = Vec::new();
        each_action(comp, &mut |action, path| actions.push((action.clone(), format!("{comp_path}/{path}"))));
        for (action, path) in actions {
            self.check_action(&action, &path, ctx);
        }
        let kind = comp.text("component");
        if kind == Some("Banner") {
            self.banner(comp, &comp_path, ctx);
        }
        if kind == Some("QuestionCard")
            && let Some(questions) = comp.get("questions")
        {
            self.questions(questions, &comp_path, ctx);
        }
        for list in ["items", "options", "days", "steps", "tiles", "rows", "questions"] {
            let Some(binding) = comp.get(list) else { continue };
            if !binding.as_object().is_some_and(|fields| fields.contains_key("@path") || fields.contains_key("@call")) {
                continue;
            }
            let pointer = binding.text("@path").map(|pointer| with_scope(pointer, ctx.scope())).unwrap_or_default();
            let list_path = if pointer.is_empty() { join(&comp_path, list) } else { format!("{}{pointer}", self.base) };
            let Some(Value::Array(rows)) = resolve_dynamic_value(Some(binding), self.model, ctx) else { continue };
            for (index, item) in rows.iter().enumerate() {
                let item_path = join(&list_path, index);
                let Some(fields) = item.as_object() else { continue };
                for (key, value) in entries(fields) {
                    if DATA_ACTION_KEYS.contains(&key.as_str()) && (value.is_object() || value.is_array()) {
                        self.errors
                            .push(Problem::new(join(&item_path, key), format!("Data-supplied action descriptor \"{key}\" in nested list item is forbidden.")));
                    }
                    if value.as_str().is_some_and(dangerous) {
                        self.errors
                            .push(Problem::new(join(&item_path, key), "Nested list item string contains disallowed HTML, script, or unsafe URI markup."));
                    }
                    if matches!(key.as_str(), "url" | "href" | "link")
                        && let Some(text) = value.as_str().filter(|text| !js::trim(text).is_empty())
                        && !is_safe_public_https_url(value)
                    {
                        self.errors.push(Problem::new(
                            join(&item_path, key),
                            format!(
                                "Nested list item URL \"{}\" must be a public HTTPS URL without credentials or private/local hosts.",
                                redact_a2ui_url(&Value::String(text.into()))
                            ),
                        ));
                    }
                }
            }
        }

        if let Some(child) = comp.text("child") {
            self.visit(child, ctx, depth + 1);
        }
        match comp.get("children") {
            Some(Value::Array(children)) => {
                for child in children {
                    if let Some(child) = child.as_str() {
                        self.visit(child, ctx, depth + 1);
                    }
                }
            }
            Some(children @ Value::Object(_)) => {
                if let (Some(path), Some(template)) = (children.text("path"), children.text("componentId"))
                    && let Some(Value::Array(rows)) = get_data_at_pointer(self.model, &Value::String(path.into()), ctx.scope())
                {
                    let count = rows.len();
                    let base = with_scope(path, ctx.scope());
                    let base = base.strip_suffix('/').unwrap_or(&base).to_owned();
                    for index in 0..count {
                        self.visit(template, &Ctx::item(format!("{base}/{index}"), index), depth + 1);
                    }
                }
            }
            _ => {}
        }
        for tab in comp.list("tabs") {
            if let Some(child) = tab.text("child") {
                self.visit(child, ctx, depth + 1);
            }
        }
        if kind == Some("CardDeck") {
            for step in comp.list("steps") {
                if let Some(child) = step.text("child") {
                    self.visit(child, ctx, depth + 1);
                }
            }
        }
        for key in ["trigger", "content"] {
            if let Some(child) = comp.text(key) {
                self.visit(child, ctx, depth + 1);
            }
        }
    }

    fn banner(&mut self, comp: &Value, comp_path: &str, ctx: &Ctx) {
        if let Some(stats) = comp.get("stats") {
            let pointer = self.pointer_of(stats, ctx);
            let path = if pointer.is_empty() { join(comp_path, "stats") } else { format!("{}{pointer}", self.base) };
            match resolve_dynamic_value(Some(stats), self.model, ctx) {
                Some(Value::Array(rows)) => {
                    if rows.len() > 3 {
                        self.errors.push(Problem::new(&path, format!("Resolved Banner.stats exceeds maximum of 3 items ({}).", rows.len())));
                    }
                    for (index, row) in rows.iter().enumerate() {
                        let at = join(&path, index);
                        if !row.is_object() {
                            self.errors.push(Problem::new(at, "Banner stat item must be an object."));
                            continue;
                        }
                        self.check_resolved_string(row.get("value"), join(&at, "value"), ctx);
                        self.check_resolved_string(row.get("label"), join(&at, "label"), ctx);
                    }
                }
                _ => self.errors.push(Problem::new(path, "Resolved Banner.stats must be an array.")),
            }
        }
        if let Some(segments) = comp.get("segments") {
            let pointer = self.pointer_of(segments, ctx);
            let path = if pointer.is_empty() { join(comp_path, "segments") } else { format!("{}{pointer}", self.base) };
            match resolve_dynamic_value(Some(segments), self.model, ctx) {
                Some(Value::Array(rows)) => {
                    if rows.len() > 32 {
                        self.errors.push(Problem::new(&path, "Resolved Banner.segments exceeds maximum of 32 items."));
                    }
                    for (index, row) in rows.iter().enumerate() {
                        let at = join(&path, index);
                        if !row.is_object() {
                            self.errors.push(Problem::new(at, "Banner segment must be an object."));
                            continue;
                        }
                        for key in ["startPct", "widthPct"] {
                            let fine = row.get(key).and_then(Value::as_f64).is_some_and(|number| (0.0..=100.0).contains(&number));
                            if !fine {
                                self.errors.push(Problem::new(join(&at, key), format!("Banner segment {key} must be between 0 and 100.")));
                            }
                        }
                        if !row.text("tone").is_some_and(|tone| A2UI_BANNER_SEGMENT_TONES.contains(&tone)) {
                            let shown = row.get("tone").map_or_else(|| "undefined".to_owned(), js::string);
                            self.errors.push(Problem::new(join(&at, "tone"), format!("Invalid Banner segment tone \"{shown}\".")));
                        }
                        if row.get("label").is_some() {
                            self.check_resolved_string(row.get("label"), join(&at, "label"), ctx);
                        }
                    }
                }
                _ => self.errors.push(Problem::new(path, "Resolved Banner.segments must be an array.")),
            }
        }
    }

    fn questions(&mut self, questions: &Value, comp_path: &str, ctx: &Ctx) {
        let pointer = self.pointer_of(questions, ctx);
        let path = if pointer.is_empty() { join(comp_path, "questions") } else { format!("{}{pointer}", self.base) };
        let Some(rows) = resolve_dynamic_value(Some(questions), self.model, ctx).and_then(|value| value.as_array().filter(|rows| !rows.is_empty()).cloned())
        else {
            self.errors.push(Problem::new(path, "Resolved QuestionCard.questions must be a non-empty array."));
            return;
        };
        if rows.len() > 12 {
            self.errors.push(Problem::new(&path, format!("Resolved QuestionCard.questions exceeds maximum of 12 items ({}).", rows.len())));
        }
        for (index, question) in rows.iter().enumerate() {
            let at = join(&path, index);
            if !question.is_object() {
                self.errors.push(Problem::new(at, "QuestionCard question must be an object."));
                continue;
            }
            if question.text("id").is_none_or(|id| js::trim(id).is_empty()) {
                self.errors.push(Problem::new(join(&at, "id"), "QuestionCard question requires a non-empty id."));
            }
            self.check_resolved_string(question.get("prompt"), join(&at, "prompt"), ctx);
            for key in ["description", "customPlaceholder"] {
                if question.get(key).is_some() {
                    self.check_resolved_string(question.get(key), join(&at, key), ctx);
                }
            }
            let options = question.get("options").and_then(Value::as_array).filter(|options| (1..=9).contains(&options.len()));
            let Some(options) = options else {
                self.errors.push(Problem::new(join(&at, "options"), "QuestionCard question options must contain 1 to 9 items."));
                continue;
            };
            for (option_index, option) in options.iter().enumerate() {
                let option_path = join(&join(&at, "options"), option_index);
                if !option.is_object() {
                    self.errors.push(Problem::new(option_path, "QuestionCard option must be an object."));
                    continue;
                }
                if option.text("id").is_none_or(|id| js::trim(id).is_empty()) {
                    self.errors.push(Problem::new(join(&option_path, "id"), "QuestionCard option requires a non-empty id."));
                }
                self.check_resolved_string(option.get("label"), join(&option_path, "label"), ctx);
                for key in ["description", "badge"] {
                    if option.get(key).is_some() {
                        self.check_resolved_string(option.get(key), join(&option_path, key), ctx);
                    }
                }
            }
        }
    }
}
