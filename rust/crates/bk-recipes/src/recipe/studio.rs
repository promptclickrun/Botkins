//! Card Studio's part of a recipe: named states that change literal display text, transitions an
//! event moves between, and conditions that hide parts of a card (`link/a2ui-recipe.mjs`, from
//! `validateStudio` to `resolveRecipeStudio`).

use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use bk_a2ui::{
    component::ComponentOptions, component::LegacyIds, component::validate_a2ui_component, consts::A2UI_BOTKINS_CATALOG_ID, data::get_data_at_pointer,
};
use bk_base::{Json, Map, Result, Value, js, json::truthy, refuse};
use regex::Regex;

use super::{
    Problem, ValidateOptions,
    components::{child_refs, each_action},
    data::{dangerous, same},
    format_recipe_errors, validate_recipe, validate_recipe_live_data,
};
use crate::util::{entries, forbidden, join, js_regex};

/// Literal display properties a state may change. The catalog checks the type and variant for the
/// particular component; a form's value binding is never patched.
const DISPLAY: [&str; 17] = [
    "text",
    "title",
    "subtitle",
    "label",
    "note",
    "summary",
    "delta",
    "valueLabel",
    "badge",
    "badgeTone",
    "tone",
    "eyebrow",
    "meta",
    "heroValue",
    "heroSubtitle",
    "expandedLabel",
    "emptyText",
];
static EVENT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-z][a-z0-9_.:-]{0,127}$", false));
static STATE_ID: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-zA-Z0-9_-]{1,64}$", false));

/// An event name as a component declares it; `None` is a name that is missing.
type Name = Option<Value>;

fn fail(errors: &mut Vec<Problem>, path: impl Into<String>, message: impl Into<String>) {
    errors.push(Problem::new(path, message));
}

/// An object whose keys are all in `allowed`; each other key is a fault.
fn record(value: &Value, path: &str, allowed: &[&str], errors: &mut Vec<Problem>) -> bool {
    let Some(fields) = value.as_object() else {
        fail(errors, path, "Expected an object.");
        return false;
    };
    for (key, _) in entries(fields) {
        if !allowed.contains(&key.as_str()) {
            fail(errors, join(path, key), "Unknown Studio property.");
        }
    }
    true
}

/// A list under `key`, held to `max` entries; a list that isn't one is a fault and counts as empty.
fn list<'a>(studio: &'a Value, key: &str, max: usize, errors: &mut Vec<Problem>) -> &'a [Value] {
    match studio.get(key) {
        None => &[],
        Some(Value::Array(items)) if items.len() <= max => items,
        Some(_) => {
            fail(errors, format!("/studio/{key}"), format!("Expected an array of at most {max} entries."));
            &[]
        }
    }
}

fn is_scalar_text(value: &Value) -> bool {
    value.is_string() || value.is_number()
}

/// A condition's pointer is safe when it is absolute, short, free of control characters and bad
/// escapes, and names no empty or prototype segment.
fn safe_pointer(path: &str) -> bool {
    if !path.starts_with('/') || js::len(path) > 512 || path.chars().any(|c| c < ' ') {
        return false;
    }
    let bad_escape = path.char_indices().any(|(at, c)| c == '~' && !matches!(path[at + 1..].chars().next(), Some('0' | '1')));
    !bad_escape && !path[1..].split('/').any(|segment| segment.is_empty() || forbidden(segment))
}

/// Checks a recipe's `studio` against its (already validated) components.
pub(crate) fn validate_studio(studio: &Value, components: &[Value], errors: &mut Vec<Problem>, legacy: Option<&LegacyIds>) {
    if !record(studio, "/studio", &["states", "transitions", "conditions"], errors) {
        return;
    }
    let by_id: HashMap<&str, &Value> = components.iter().filter_map(|c| Some((c.text("id")?, c))).collect();
    let mut events: HashMap<&str, Vec<Name>> = HashMap::new();
    for (index, comp) in components.iter().enumerate() {
        let id = comp.text("id").unwrap_or_default();
        if forbidden(id) {
            fail(errors, format!("/components/{index}/id"), "Reserved component ID.");
        }
        let mut names: Vec<Name> = Vec::new();
        each_action(comp, &mut |action, field| {
            let Some(event) = action.get("event").filter(|event| truthy(event)) else { return };
            let name = event.get("name").cloned();
            let text = name.as_ref().map_or_else(|| "undefined".to_owned(), js::string);
            if !EVENT.is_match(&text) || name.as_ref().and_then(Value::as_str).is_some_and(forbidden) {
                fail(errors, format!("/components/{index}/{field}/event/name"), "Expected a lowercase event identifier.");
            }
            names.push(name);
        });
        events.insert(id, names);
    }

    let mut ids: HashSet<&str> = HashSet::new();
    for (index, state) in list(studio, "states", 32, errors).iter().enumerate() {
        let path = format!("/studio/states/{index}");
        if !record(state, &path, &["id", "label", "patch"], errors) {
            continue;
        }
        match state.get("id").and_then(Value::as_str) {
            Some(id) if STATE_ID.is_match(id) && !forbidden(id) && !ids.contains(id) => {
                ids.insert(id);
            }
            _ => fail(errors, format!("{path}/id"), "Expected a unique state identifier (1-64 letters, digits, underscores or hyphens)."),
        }
        match state.get("label").and_then(Value::as_str) {
            Some(label) if !js::trim(label).is_empty() && js::len(label) <= 120 && !dangerous(label) => {}
            _ => fail(errors, format!("{path}/label"), "Expected a plain state label (1-120 characters)."),
        }
        let Some(patch) = state.get("patch").and_then(Value::as_object) else {
            fail(errors, format!("{path}/patch"), "Expected a component patch map.");
            continue;
        };
        for (id, change) in entries(patch) {
            let at = join(&format!("{path}/patch"), id);
            let (Some(target), Some(change_fields)) = (by_id.get(id.as_str()), change.as_object()) else {
                fail(errors, at, "Expected an object patch for an existing component.");
                continue;
            };
            let kind = target.text("component").unwrap_or_default();
            for (key, value) in entries(change_fields) {
                let display = DISPLAY.contains(&key.as_str())
                    || (key == "value" && ["Metric", "Progress", "HeroArtifact"].contains(&kind))
                    || (key == "variant" && ["Text", "Button", "HeroArtifact"].contains(&kind));
                if !display || !is_scalar_text(value) {
                    fail(errors, join(&at, key), "Only literal display properties may change in a state.");
                } else if value.as_str().is_some_and(dangerous) {
                    fail(errors, join(&at, key), "Unsafe markup in state value.");
                }
            }
            let mut merged = target.as_object().cloned().unwrap_or_default();
            for (key, value) in entries(change_fields) {
                merged.insert(key.clone(), value.clone());
            }
            let options = ComponentOptions { surface_catalog_id: Some(A2UI_BOTKINS_CATALOG_ID), legacy_component_ids: legacy, ..Default::default() };
            if let Err(error) = validate_a2ui_component(&Value::Object(merged), index, &options) {
                fail(errors, at, error.message());
            }
        }
    }

    let mut pairs: HashSet<String> = HashSet::new();
    for (index, transition) in list(studio, "transitions", 150, errors).iter().enumerate() {
        let path = format!("/studio/transitions/{index}");
        if !record(transition, &path, &["source", "event", "to"], errors) {
            continue;
        }
        let source = transition.get("source");
        let event = transition.get("event");
        match source.and_then(Value::as_str).filter(|id| by_id.contains_key(id)) {
            None => fail(errors, format!("{path}/source"), "Unknown source component."),
            Some(id) => {
                let declared = events
                    .get(id)
                    .is_some_and(|names| names.iter().any(|name| name.as_ref() == event || matches!((name, event), (Some(a), Some(b)) if same(a, b))));
                if !declared {
                    fail(errors, format!("{path}/event"), "Source does not declare this event.");
                }
            }
        }
        if !transition.get("to").and_then(Value::as_str).is_some_and(|to| ids.contains(to)) {
            fail(errors, format!("{path}/to"), "Unknown target state.");
        }
        let pair = js::stringify(&Value::Array(vec![source.cloned().unwrap_or(Value::Null), event.cloned().unwrap_or(Value::Null)]));
        if !pairs.insert(pair) {
            fail(errors, path, "Duplicate source and event transition.");
        }
    }

    for (index, condition) in list(studio, "conditions", 150, errors).iter().enumerate() {
        let path = format!("/studio/conditions/{index}");
        if !record(condition, &path, &["component", "path", "op", "value"], errors) {
            continue;
        }
        if !condition.get("component").and_then(Value::as_str).is_some_and(|id| id != "root" && by_id.contains_key(id)) {
            fail(errors, format!("{path}/component"), "Expected an existing non-root component.");
        }
        if !condition.get("path").and_then(Value::as_str).is_some_and(safe_pointer) {
            fail(errors, format!("{path}/path"), "Expected a safe absolute JSON pointer.");
        }
        let op = condition.get("op").and_then(Value::as_str);
        if !matches!(op, Some("equals" | "present" | "truthy")) {
            fail(errors, format!("{path}/op"), "Unknown condition operator.");
        }
        let value = condition.get("value");
        if op == Some("equals") && value.is_none() {
            fail(errors, format!("{path}/value"), "Equality requires a scalar value.");
        }
        let safe = match value {
            None | Some(Value::Null | Value::Bool(_) | Value::Number(_)) => true,
            Some(Value::String(text)) => !dangerous(text),
            Some(_) => false,
        };
        if !safe {
            fail(errors, format!("{path}/value"), "Expected a safe scalar value.");
        }
    }
}

/// For an already validated recipe, where an event from a visible source leads: the state's id.
pub fn recipe_studio_transition(recipe: &Value, source: &str, event: &str) -> Option<String> {
    recipe
        .get("studio")?
        .get("transitions")?
        .as_array()?
        .iter()
        .find(|t| t.text("source") == Some(source) && t.text("event") == Some(event))?
        .text("to")
        .map(str::to_owned)
}

/// The components a view shows: the base card, or a state's patches, with whatever the conditions
/// hide taken out (and whatever that leaves without its required child with it).
pub(crate) fn resolve_validated_studio(recipe: &Value, data: &Value, state_id: Option<&Value>) -> Result<Vec<Value>> {
    let studio = recipe.get("studio");
    let all: Vec<Value> = recipe.list("components").to_vec();
    let wanted = state_id.filter(|id| !matches!(id, Value::Null) && id.as_str() != Some(""));
    let state = match wanted {
        None => None,
        Some(id) => match studio.map(|studio| studio.list("states")).unwrap_or_default().iter().find(|s| s.get("id") == Some(id)) {
            Some(state) => Some(state),
            None => refuse!("Unknown Studio state."),
        },
    };
    let conditions = studio.map(|studio| studio.list("conditions")).unwrap_or_default();
    if state.is_none() && conditions.is_empty() {
        return Ok(all);
    }
    let mut view = View {
        comps: all,
        at: HashMap::new(),
        hidden: HashSet::new(),
        done: HashSet::new(),
        patch: state.and_then(|s| s.get("patch")).and_then(Value::as_object),
    };
    for (index, comp) in view.comps.iter().enumerate() {
        if let Some(id) = comp.text("id") {
            view.at.insert(id.to_owned(), index);
        }
    }
    for condition in conditions {
        let value = get_data_at_pointer(data, condition.get("path").unwrap_or(&Value::Null), "");
        let shown = match condition.text("op") {
            Some("equals") => matches!((value, condition.get("value")), (Some(a), Some(b)) if same(a, b)),
            Some("present") => value.is_some_and(|v| !v.is_null()),
            _ => value.is_some_and(truthy),
        };
        if !shown && let Some(id) = condition.text("component") {
            view.hidden.insert(id.to_owned());
        }
    }
    if !view.visible("root") {
        return Ok(vec![serde_json::json!({ "id": "root", "component": "Column", "children": [] })]);
    }
    let mut reachable: Vec<String> = vec!["root".into()];
    let mut seen: HashSet<String> = reachable.iter().cloned().collect();
    let mut next = 0;
    while next < reachable.len() {
        if let Some(&index) = view.at.get(&reachable[next]) {
            for reference in child_refs(&view.comps[index]) {
                if seen.insert(reference.clone()) {
                    reachable.push(reference);
                }
            }
        }
        next += 1;
    }
    Ok(view.comps.into_iter().filter(|comp| comp.text("id").is_some_and(|id| seen.contains(id))).collect())
}

/// A private copy of the components being worked on.
struct View<'a> {
    comps: Vec<Value>,
    at: HashMap<String, usize>,
    hidden: HashSet<String>,
    done: HashSet<String>,
    patch: Option<&'a Map>,
}

impl View<'_> {
    /// Whether the component stays. Required edges are resolved bottom up, so a hidden parent can
    /// leave behind nodes a visible parent shares.
    fn visible(&mut self, id: &str) -> bool {
        if self.hidden.contains(id) {
            return false;
        }
        if self.done.contains(id) {
            return true;
        }
        self.done.insert(id.to_owned());
        let Some(&index) = self.at.get(id) else { return true };
        if let Some(change) = self.patch.and_then(|patch| patch.get(id)).and_then(Value::as_object)
            && let Some(fields) = self.comps[index].as_object_mut()
        {
            for (key, value) in entries(change) {
                fields.insert(key.clone(), value.clone());
            }
        }
        let child = self.comps[index].get("child").filter(|child| truthy(child)).map(js::string);
        if let Some(child) = child
            && !self.visible(&child)
        {
            let keeps =
                matches!(self.comps[index].text("component"), Some("TaskCard" | "ApprovalCard")) || self.comps[index].get("children").is_some_and(truthy);
            if keeps {
                if let Some(fields) = self.comps[index].as_object_mut() {
                    fields.shift_remove("child");
                }
            } else {
                self.hidden.insert(id.to_owned());
            }
        }
        let needs = |comp: &Value, key: &str| comp.get(key).filter(|v| truthy(v)).map(js::string);
        let trigger = needs(&self.comps[index], "trigger");
        let content = needs(&self.comps[index], "content");
        if trigger.is_some_and(|trigger| !self.visible(&trigger)) || content.is_some_and(|content| !self.visible(&content)) {
            self.hidden.insert(id.to_owned());
        }
        match self.comps[index].get("children").cloned() {
            Some(Value::Array(children)) => {
                let kept: Vec<Value> = children.into_iter().filter(|child| child.as_str().is_none_or(|child| self.visible(child))).collect();
                self.set(index, "children", Value::Array(kept));
            }
            Some(template) if truthy(&template) && !template.text("componentId").is_some_and(|child| self.visible(child)) => {
                self.set(index, "children", Value::Array(Vec::new()));
            }
            _ => {}
        }
        if let Some(Value::Array(tabs)) = self.comps[index].get("tabs").cloned() {
            let kept: Vec<Value> = tabs.into_iter().filter(|tab| tab.text("child").is_none_or(|child| self.visible(child))).collect();
            if kept.is_empty() {
                self.hidden.insert(id.to_owned());
            }
            self.set(index, "tabs", Value::Array(kept));
        }
        if self.comps[index].text("component") == Some("CardDeck")
            && let Some(Value::Array(steps)) = self.comps[index].get("steps").cloned()
        {
            let kept: Vec<Value> = steps.into_iter().filter(|step| step.text("child").is_none_or(|child| self.visible(child))).collect();
            let last = kept.len().saturating_sub(1);
            if kept.is_empty() {
                self.hidden.insert(id.to_owned());
            } else if self.comps[index].get("activeIndex").and_then(Value::as_f64).is_some_and(|active| active > last as f64) {
                self.set(index, "activeIndex", Value::from(last));
            }
            self.set(index, "steps", Value::Array(kept));
        }
        !self.hidden.contains(id)
    }

    fn set(&mut self, index: usize, key: &str, value: Value) {
        if let Some(fields) = self.comps[index].as_object_mut() {
            fields.insert(key.to_owned(), value);
        }
    }
}

/// One view of a recipe, from the original envelope (text or object). No `state_id` is the base
/// view.
pub fn resolve_recipe_studio(recipe: &Value, data: &Value, state_id: Option<&Value>, options: &ValidateOptions) -> Result<Vec<Value>> {
    let checked = validate_recipe(recipe, options);
    let Some(clean) = checked.recipe.as_ref().filter(|_| checked.valid()) else { refuse!("Invalid recipe: {}", format_recipe_errors(&checked.errors)) };
    let live = validate_recipe_live_data(clean, data);
    if !live.valid() {
        refuse!("Invalid data: {}", format_recipe_errors(&live.errors));
    }
    resolve_validated_studio(clean, data, state_id)
}
