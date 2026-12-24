//! What a recipe's components may hold: static actions only, no remote media, no host calls.

use std::{collections::HashSet, sync::LazyLock};

use bk_a2ui::{
    consts::{A2UI_BASIC_CATALOG_ID, A2UI_BOTKINS_CATALOG_ID},
    url::is_safe_public_https_url,
};
use bk_base::{Json, Value, js};
use regex::Regex;

use super::{
    Problem,
    data::{DATA_ACTION_KEYS, PERMISSION_FLAG_KEYS, dangerous},
};
use crate::util::{entries, forbidden, join, js_regex};

const ACTION_FIELDS: [&str; 6] = ["action", "approveAction", "rejectAction", "completeAction", "submitAction", "dismissAction"];
const FORBIDDEN_MEDIA_COMPONENTS: [&str; 3] = ["Image", "Video", "AudioPlayer"];
/// Pure display, formatting and validation functions recipe expressions may call.
const ALLOWED_PURE_CALLS: [&str; 13] =
    ["formatString", "formatNumber", "formatCurrency", "formatDate", "pluralize", "and", "or", "not", "required", "length", "numeric", "email", "@index"];
/// Explicit user-activated action calls.
const ALLOWED_ACTION_CALLS: [&str; 1] = ["openUrl"];
static FORBIDDEN_EVENT_NAME: LazyLock<Regex> =
    LazyLock::new(|| js_regex(r"^(?:dispatch|dismiss|resume|trigger)(?:[:_.-][^\n\r\u{2028}\u{2029}]*)?$|workflow", true));

/// Every static action slot of a component, with where it is (`eachRecipeAction`). Validation, URL
/// resolution and transition lookup all go by the same slots.
pub(crate) fn each_action(comp: &Value, visit: &mut dyn FnMut(&Value, &str)) {
    fn slot(owner: Option<&Value>, field: &str, prefix: &str, visit: &mut dyn FnMut(&Value, &str)) {
        if let Some(action) = owner.and_then(|owner| owner.get(field)) {
            visit(action, &format!("{prefix}{field}"));
        }
    }
    fn rows<'a>(list: Option<&'a Value>, each: &mut dyn FnMut(usize, &'a Value)) {
        if let Some(Value::Array(items)) = list {
            for (index, item) in items.iter().enumerate() {
                each(index, item);
            }
        }
    }
    for key in ACTION_FIELDS {
        slot(Some(comp), key, "", visit);
    }
    rows(comp.get("actions"), &mut |index, entry| slot(Some(entry), "action", &format!("actions/{index}/"), visit));
    match comp.text("component") {
        Some("Checklist") => rows(comp.get("items"), &mut |index, item| {
            slot(Some(item), "action", &format!("items/{index}/"), visit);
            slot(Some(item), "pillAction", &format!("items/{index}/"), visit);
        }),
        Some("TriageList") => rows(comp.get("items"), &mut |index, item| {
            slot(Some(item), "replyAction", &format!("items/{index}/"), visit);
            slot(item.get("reply"), "sendAction", &format!("items/{index}/reply/"), visit);
            rows(item.get("actions"), &mut |at, entry| slot(Some(entry), "action", &format!("items/{index}/actions/{at}/"), visit));
        }),
        Some("ControlGrid") => {
            for key in ["tiles", "scenes"] {
                rows(comp.get(key), &mut |index, item| slot(Some(item), "action", &format!("{key}/{index}/"), visit));
            }
        }
        _ => {}
    }
}

/// The ids a component points at (`collectRecipeChildRefs`).
pub(crate) fn child_refs(comp: &Value) -> Vec<String> {
    let mut refs = Vec::new();
    if let Some(child) = comp.text("child") {
        refs.push(child.to_owned());
    }
    match comp.get("children") {
        Some(Value::Array(children)) => refs.extend(children.iter().filter_map(Value::as_str).map(str::to_owned)),
        Some(children @ Value::Object(_)) => {
            if let Some(id) = children.text("componentId") {
                refs.push(id.to_owned());
            }
        }
        _ => {}
    }
    for tab in comp.list("tabs") {
        if let Some(child) = tab.text("child") {
            refs.push(child.to_owned());
        }
    }
    if comp.text("component") == Some("CardDeck") {
        for step in comp.list("steps") {
            if let Some(child) = step.text("child") {
                refs.push(child.to_owned());
            }
        }
    }
    for key in ["trigger", "content"] {
        if let Some(id) = comp.text(key) {
            refs.push(id.to_owned());
        }
    }
    refs
}

/// Checks one component against the recipe rules: catalogs, media, actions and every expression.
pub(crate) fn validate_component_safety(comp: &Value, comp_path: &str, errors: &mut Vec<Problem>) {
    if let Some(catalog) = comp.get("@catalogId")
        && catalog.as_str() != Some(A2UI_BASIC_CATALOG_ID)
        && catalog.as_str() != Some(A2UI_BOTKINS_CATALOG_ID)
    {
        errors.push(Problem::new(
            join(comp_path, "@catalogId"),
            format!("Recipes may only reference Basic or Botkins catalogs (got \"{}\").", js::string(catalog)),
        ));
    }
    if let Some(kind) = comp.text("component").filter(|kind| FORBIDDEN_MEDIA_COMPONENTS.contains(kind)) {
        errors.push(Problem::new(
            join(comp_path, "component"),
            format!("Component \"{kind}\" is forbidden in v1 recipes (no automatic third-party image, poster, or audio fetches)."),
        ));
    }
    let mut action_paths = HashSet::new();
    let mut found = Vec::new();
    each_action(comp, &mut |action, field| found.push((action.clone(), format!("{comp_path}/{field}"))));
    for (action, path) in found {
        action_paths.insert(path.clone());
        validate_action(&action, &path, errors);
    }
    scan_expressions(comp, comp_path, false, &action_paths, errors);
}

fn scan_expressions(value: &Value, path: &str, in_action_call: bool, action_paths: &HashSet<String>, errors: &mut Vec<Problem>) {
    match value {
        Value::String(text) => {
            if dangerous(text) {
                errors.push(Problem::new(path, "HTML, script, CSS, or unsafe URI markup is forbidden in recipes."));
            }
            return;
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                scan_expressions(item, &join(path, index), false, action_paths, errors);
            }
            return;
        }
        Value::Object(_) => {}
        _ => return,
    }
    if let Some(function) = value.get("@call") {
        let Some(name) = function.as_str() else {
            errors.push(Problem::new(join(path, "@call"), "@call function name must be a static string."));
            return;
        };
        let allowed = if in_action_call { ALLOWED_ACTION_CALLS.contains(&name) } else { ALLOWED_PURE_CALLS.contains(&name) };
        if !allowed {
            errors.push(Problem::new(join(path, "@call"), format!("Function \"{name}\" is not permitted in v1 recipes.")));
        }
        if value.get("args").is_some_and(|args| !args.is_object()) {
            errors.push(Problem::new(join(path, "args"), "@call args must be an object."));
        }
    }
    let Some(fields) = value.as_object() else { return };
    for (key, child) in entries(fields) {
        let at = join(path, key);
        if forbidden(key) {
            errors.push(Problem::new(at, format!("Forbidden property \"{key}\".")));
            continue;
        }
        if PERMISSION_FLAG_KEYS.contains(&key.as_str()) {
            errors.push(Problem::new(at, format!("Permission flag \"{key}\" is forbidden in recipes.")));
            continue;
        }
        if matches!(key.as_str(), "callRendererFunction" | "callAgentFunction" | "rendererFunctionResponse" | "agentFunctionResponse") {
            errors.push(Problem::new(at, format!("RPC payload \"{key}\" is forbidden in recipes.")));
            continue;
        }
        if key == "actions" && !child.is_array() {
            errors.push(Problem::new(&at, "Declare static action entries instead of binding an actions array."));
        }
        if DATA_ACTION_KEYS.contains(&key.as_str()) && key != "actions" && key != "functionCall" && !action_paths.contains(&at) && child.is_object() {
            errors.push(Problem::new(&at, "Unexpected nested action descriptor."));
        }
        scan_expressions(child, &at, key == "functionCall" && action_paths.contains(path), action_paths, errors);
    }
}

fn validate_action(action: &Value, path: &str, errors: &mut Vec<Problem>) {
    let Some(fields) = action.as_object() else {
        errors.push(Problem::new(path, "Action must be a static object."));
        return;
    };
    if fields.contains_key("@path") || fields.contains_key("@call") {
        errors.push(Problem::new(path, "Data-supplied action descriptors are forbidden in recipes."));
        return;
    }
    for (key, _) in entries(fields) {
        if key != "event" && key != "functionCall" {
            errors.push(Problem::new(join(path, key), format!("Unknown action property \"{key}\".")));
        }
    }
    let (call, event) = (fields.get("functionCall"), fields.get("event"));
    if call.is_some() && event.is_some() {
        errors.push(Problem::new(path, "Action must declare either event or functionCall, not both."));
        return;
    }
    if let Some(call) = call {
        let at = join(path, "functionCall");
        let Some(call_fields) = call.as_object() else {
            errors.push(Problem::new(at, "action.functionCall must be an object."));
            return;
        };
        let function = call_fields.get("@call");
        let name = function.and_then(Value::as_str).filter(|name| ALLOWED_ACTION_CALLS.contains(name));
        if name.is_none() {
            let got = function.map_or_else(|| "undefined".to_owned(), js::string);
            errors.push(Problem::new(
                join(&at, "@call"),
                format!("Only explicit user-activated \"openUrl\" function calls are allowed in v1 recipes (got \"{got}\")."),
            ));
        }
        if function.and_then(Value::as_str) == Some("openUrl") {
            let args = call_fields.get("args");
            let url = args.and_then(|args| args.get("url"));
            let one_url = args.and_then(Value::as_object).is_some_and(|args| args.len() == 1)
                && url.is_some_and(|url| url.is_string() || url.as_object().is_some_and(|fields| fields.contains_key("@path") || fields.contains_key("@call")));
            let keys_fine = entries(call_fields).iter().all(|(key, _)| ["@call", "catalogId", "args"].contains(&key.as_str()));
            if !keys_fine || !one_url {
                errors.push(Problem::new(path, "openUrl requires a single URL argument."));
            }
            if let Some(url) = url.filter(|url| url.is_string())
                && !is_safe_public_https_url(url)
            {
                errors.push(Problem::new(
                    join(&join(&at, "args"), "url"),
                    "openUrl target must be a public HTTPS URL without credentials or private/local hosts.",
                ));
            }
        }
        return;
    }
    let Some(event) = event else {
        errors.push(Problem::new(path, "Action must declare a static event or openUrl functionCall."));
        return;
    };
    let at = join(path, "event");
    let Some(event_fields) = event.as_object() else {
        errors.push(Problem::new(at, "action.event must be an object."));
        return;
    };
    if entries(event_fields).iter().any(|(key, _)| !["name", "context", "userMessage"].contains(&key.as_str())) {
        errors.push(Problem::new(&at, "Unknown event property."));
    }
    let Some(name) = event_fields.get("name").and_then(Value::as_str).filter(|name| !js::trim(name).is_empty()) else {
        errors.push(Problem::new(join(&at, "name"), "action.event.name must be a static non-empty string."));
        return;
    };
    if FORBIDDEN_EVENT_NAME.is_match(js::trim(name)) {
        errors.push(Problem::new(join(&at, "name"), format!("Workflow or dispatch action \"{name}\" is forbidden in recipes.")));
    }
    if event_fields.get("userMessage").is_some_and(|message| !message.is_string()) {
        errors.push(Problem::new(join(&at, "userMessage"), "action.event.userMessage must be a static string."));
    }
    if let Some(context) = event_fields.get("context") {
        match context.as_object() {
            None => errors.push(Problem::new(join(&at, "context"), "action.event.context must be an object.")),
            Some(context) => {
                for (key, value) in entries(context) {
                    if DATA_ACTION_KEYS.contains(&key.as_str()) && (value.is_object() || value.is_array()) {
                        errors.push(Problem::new(
                            join(&join(&at, "context"), key),
                            format!("Nested action descriptor \"{key}\" is forbidden in action.event.context."),
                        ));
                    }
                }
            }
        }
    }
}
