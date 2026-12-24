//! Checking one component: its id, its catalog, and its fields. Reports every problem a built-in
//! component has at once, so a model fixes them in one retry. Follows `a2ui.mjs` from
//! `validateComponentIds` to `validateA2uiComponent`.

use std::collections::HashSet;
use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;
use serde_json::Value;

use crate::botkins::validate_botkins_fields;
use crate::catalog::{Registry, build_catalog_registry};
use crate::consts::{A2UI_BASIC_CATALOG_ID, A2UI_BASIC_COMPONENTS, A2UI_BOTKINS_CATALOG_ID, A2UI_BOTKINS_COMPONENTS, A2UI_LIMITS, A2UI_TEXT_VARIANTS};
use crate::data::sanitize_json_value;
use crate::tables::{component_fields, component_props, fields_hint};
use crate::util::{A2uiError, Map, Prop, Result, bail, entries, keys, object, truthy};
use crate::validate::{
    is_identifier, validate_accessibility, validate_action, validate_action_confirm, validate_checks, validate_child_list, validate_dynamic,
    validate_extensions,
};

/// Ids a surface already holds that the id rules would refuse; they stay usable.
pub type LegacyIds = HashSet<String>;

/// What a component check may use beyond the component.
#[derive(Clone, Copy, Debug, Default)]
pub struct ComponentOptions<'a> {
    /// Let a component this host doesn't know through (a renderer may know it).
    pub allow_unknown_components: bool,
    /// The catalog of the surface; the Basic one when none is given.
    pub surface_catalog_id: Option<&'a str>,
    /// A registry already built; built from the catalogs below when none is given.
    pub registry: Option<&'a Registry>,
    pub inline_catalogs: Option<&'a [Value]>,
    pub extra_catalogs: Option<&'a [Value]>,
    pub legacy_component_ids: Option<&'a LegacyIds>,
}

/// The id rules of v1.0 `common_types.json#/$defs/ComponentId`. Ids are exact keys, never trimmed or
/// folded: two different keys must not select the same action.
pub fn component_id_error(id: Option<&Value>, where_: &str, legacy: Option<&LegacyIds>) -> Option<String> {
    let text = id.and_then(Value::as_str).filter(|text| !js::trim(text).is_empty() && js::len(text) <= A2UI_LIMITS.max_component_id_length);
    let Some(text) = text else {
        return Some(format!("{where_} must be a non-empty string (max {} chars).", A2UI_LIMITS.max_component_id_length));
    };
    if !is_identifier(text) && !legacy.is_some_and(|legacy| legacy.contains(text)) {
        return Some(format!("{where_} must be a UAX #31 component ID (XID_Start or _, then XID_Continue). Use names like item_1, without spaces or hyphens."));
    }
    None
}

/// A reference from a component to another.
#[derive(Clone, Debug, PartialEq)]
pub struct ChildRef {
    /// The field it is in, for messages ("children", "tabs.child", "children.componentId").
    pub field: String,
    /// The id it names; any JSON value, as a card may hold one that isn't text.
    pub id: Value,
}

/// The catalog a component is in: its own `@catalogId` if it has one, else its surface's.
fn catalog_of<'a>(registry: Option<&'a Registry>, comp: &Value, surface_catalog_id: &str) -> Option<&'a crate::catalog::Catalog> {
    let key = match comp.prop("@catalogId") {
        Some(Value::String(id)) if !id.is_empty() => id.as_str(),
        Some(other) if truthy(Some(other)) => return None,
        _ => surface_catalog_id,
    };
    registry?.get(key)
}

/// The child slots a component in a custom catalog declares, or none.
fn declared_slots<'a>(registry: Option<&'a Registry>, comp: &Value, surface_catalog_id: &str) -> Option<&'a Map> {
    let catalog = catalog_of(registry, comp, surface_catalog_id)?;
    let def = comp.prop("component").and_then(Value::as_str).and_then(|name| catalog.component_def(name))?;
    def.prop("childSlots").and_then(Value::as_object)
}

/// Where a component names other components.
pub fn child_refs_of_component(comp: &Value, registry: Option<&Registry>, surface_catalog_id: &str) -> Vec<ChildRef> {
    let mut refs = Vec::new();
    let mut add = |field: &str, id: &Value| refs.push(ChildRef { field: field.to_owned(), id: id.clone() });
    // Only declared slots are references in custom catalogs. A field named content
    // can just as easily be prose, and a field named children can be a single ID.
    if let Some(slots) = declared_slots(registry, comp, surface_catalog_id) {
        for (field, kind) in entries(slots) {
            let value = comp.prop(field);
            match (kind.as_str(), value) {
                (Some("single"), Some(Value::String(_))) => add(field, value.unwrap_or(&Value::Null)),
                (Some("list"), Some(Value::Array(ids))) => ids.iter().for_each(|id| add(field, id)),
                (Some("list"), Some(Value::Object(fields))) if fields.get("componentId").is_some_and(Value::is_string) => {
                    add(&format!("{field}.componentId"), &fields["componentId"]);
                }
                _ => {}
            }
        }
        return refs;
    }
    if let Some(child) = comp.prop("child").filter(|child| child.is_string()) {
        add("child", child);
    }
    match comp.prop("children") {
        Some(Value::Array(ids)) => ids.iter().for_each(|id| add("children", id)),
        Some(Value::Object(fields)) if fields.get("componentId").is_some_and(Value::is_string) => add("children.componentId", &fields["componentId"]),
        _ => {}
    }
    if let Some(Value::Array(tabs)) = comp.prop("tabs") {
        for tab in tabs {
            if let Some(child) = tab.prop("child").filter(|child| child.is_string()) {
                add("tabs.child", child);
            }
        }
    }
    if comp.prop("component").and_then(Value::as_str) == Some("CardDeck")
        && let Some(Value::Array(steps)) = comp.prop("steps")
    {
        for step in steps {
            if let Some(child) = step.prop("child").filter(|child| child.is_string()) {
                add("steps.child", child);
            }
        }
    }
    for field in ["trigger", "content"] {
        if let Some(target) = comp.prop(field).filter(|target| target.is_string()) {
            add(field, target);
        }
    }
    refs
}

/// Checks a component's id and every id it refers to (future catalogs share the v1.0 id rules even
/// before this host can draw them).
pub fn validate_component_ids(comp: &Value, index: usize, options: &ComponentOptions<'_>) -> Result<()> {
    let where_ = format!("components[{index}]");
    if let Some(error) = component_id_error(comp.prop("id"), &format!("{where_}.id"), options.legacy_component_ids) {
        bail!("{error}");
    }
    let surface = options.surface_catalog_id.unwrap_or(A2UI_BASIC_CATALOG_ID);
    for reference in child_refs_of_component(comp, options.registry, surface) {
        if let Some(error) = component_id_error(Some(&reference.id), &format!("{where_}.{}", reference.field), options.legacy_component_ids) {
            bail!("{error}");
        }
    }
    Ok(())
}

const JUSTIFY_VALUES: &[&str] = &["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly", "stretch"];
const ALIGN_VALUES: &[&str] = &["start", "center", "end", "stretch"];
const CHECKABLE: &[&str] = &["Button", "TextField", "CheckBox", "ChoicePicker", "Slider", "DateTimeInput"];

fn member(value: Option<&Value>, list: &[&str]) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| list.contains(&text))
}

fn non_blank(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| !js::trim(text).is_empty())
}

/// A field that, when it is there, must be one of these words.
fn word(comp: &Map, key: &str, list: &[&str], type_: &str, where_: &str) -> Result<()> {
    if let Some(value) = comp.get(key)
        && !member(Some(value), list)
    {
        bail!("{where_} ({type_}) invalid {key} \"{}\".", js::string(value));
    }
    Ok(())
}

fn dynamic(comp: &Map, key: &str, kind: &str, where_: &str) -> Result<()> {
    match comp.get(key) {
        Some(value) => validate_dynamic(value, kind, &format!("{where_}.{key}")),
        None => Ok(()),
    }
}

fn required<'a>(comp: &'a Map, key: &str, type_: &str, where_: &str) -> Result<&'a Value> {
    match comp.get(key) {
        Some(value) => Ok(value),
        None => bail!("{where_} ({type_}) requires \"{key}\"."),
    }
}

fn finite(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64)
}

/// Checks the values of one Basic catalog component (its property names are checked already).
fn validate_basic_fields(comp: &Map, where_: &str) -> Result<()> {
    let type_ = comp.get("component").and_then(Value::as_str).unwrap_or("");
    if CHECKABLE.contains(&type_) {
        validate_checks(comp.get("@checks"), where_)?;
    }
    match type_ {
        "Text" => {
            let text = required(comp, "text", "Text", where_)?;
            validate_dynamic(text, "string", &format!("{where_}.text"))?;
            if let Some(variant) = comp.get("variant")
                && !member(Some(variant), A2UI_TEXT_VARIANTS)
            {
                bail!("{where_} (Text) invalid variant \"{}\".", js::string(variant));
            }
        }
        "Image" => {
            let url = required(comp, "url", "Image", where_)?;
            validate_dynamic(url, "string", &format!("{where_}.url"))?;
            dynamic(comp, "description", "string", where_)?;
            word(comp, "fit", &["contain", "cover", "fill", "none", "scaleDown"], "Image", where_)?;
            word(comp, "variant", &["icon", "avatar", "smallFeature", "mediumFeature", "largeFeature", "header"], "Image", where_)?;
        }
        "Icon" => {
            let name = required(comp, "name", "Icon", where_)?;
            match name {
                Value::String(text) => {
                    if js::trim(text).is_empty() {
                        bail!("{where_} (Icon) name cannot be empty.");
                    }
                }
                Value::Object(fields) if fields.get("path").is_some_and(Value::is_string) && fields.len() == 1 => {}
                other => validate_dynamic(other, "string", &format!("{where_}.name"))?,
            }
        }
        "Video" => {
            let url = required(comp, "url", "Video", where_)?;
            validate_dynamic(url, "string", &format!("{where_}.url"))?;
            dynamic(comp, "posterUrl", "string", where_)?;
        }
        "AudioPlayer" => {
            let url = required(comp, "url", "AudioPlayer", where_)?;
            validate_dynamic(url, "string", &format!("{where_}.url"))?;
            dynamic(comp, "description", "string", where_)?;
        }
        "Row" | "Column" => {
            let children = required(comp, "children", type_, where_)?;
            validate_child_list(children, &format!("{where_}.children"))?;
            word(comp, "justify", JUSTIFY_VALUES, type_, where_)?;
            word(comp, "align", ALIGN_VALUES, type_, where_)?;
        }
        "List" => {
            let children = required(comp, "children", "List", where_)?;
            validate_child_list(children, &format!("{where_}.children"))?;
            word(comp, "direction", &["vertical", "horizontal"], "List", where_)?;
            word(comp, "align", ALIGN_VALUES, "List", where_)?;
        }
        "Card" => {
            if !non_blank(comp.get("child")) {
                bail!("{where_} (Card) requires \"child\" component ID.");
            }
        }
        "Tabs" => {
            let Some(tabs) = comp.get("tabs").and_then(Value::as_array).filter(|tabs| !tabs.is_empty() && tabs.len() <= 20) else {
                bail!("{where_} (Tabs) requires a non-empty \"tabs\" array (max 20).");
            };
            for (at, tab) in tabs.iter().enumerate() {
                let Some(fields) = tab.as_object().filter(|tab| tab.contains_key("title") && non_blank(tab.get("child"))) else {
                    bail!("{where_}.tabs[{at}] requires \"title\" and \"child\".");
                };
                if keys(fields).iter().any(|key| *key != "title" && *key != "child") {
                    bail!("{where_}.tabs[{at}] has unknown property.");
                }
                validate_dynamic(&fields["title"], "string", &format!("{where_}.tabs[{at}].title"))?;
            }
        }
        "Modal" => {
            if !non_blank(comp.get("trigger")) {
                bail!("{where_} (Modal) requires \"trigger\" component ID.");
            }
            if !non_blank(comp.get("content")) {
                bail!("{where_} (Modal) requires \"content\" component ID.");
            }
        }
        "Divider" => word(comp, "axis", &["horizontal", "vertical"], "Divider", where_)?,
        "Button" => {
            if comp.get("child").is_some_and(|child| !non_blank(Some(child))) {
                bail!("{where_} (Button) child must be a non-empty component ID.");
            }
            dynamic(comp, "labelTemplate", "string", where_)?;
            if !non_blank(comp.get("child")) && !comp.contains_key("labelTemplate") {
                bail!("{where_} (Button) requires \"child\" component ID or \"labelTemplate\".");
            }
            if let Some(confirm) = comp.get("confirm") {
                validate_action_confirm(confirm, where_)?;
            }
            word(comp, "variant", &["default", "primary", "borderless"], "Button", where_)?;
            let action = required(comp, "action", "Button", where_)?;
            validate_action(action, where_)?;
        }
        "TextField" => {
            let label = required(comp, "label", "TextField", where_)?;
            validate_dynamic(label, "string", &format!("{where_}.label"))?;
            let value = required(comp, "value", "TextField", where_)?;
            validate_dynamic(value, "string", &format!("{where_}.value"))?;
            dynamic(comp, "placeholder", "string", where_)?;
            word(comp, "variant", &["longText", "number", "shortText", "obscured"], "TextField", where_)?;
        }
        "CheckBox" => {
            let label = required(comp, "label", "CheckBox", where_)?;
            validate_dynamic(label, "string", &format!("{where_}.label"))?;
            let value = required(comp, "value", "CheckBox", where_)?;
            validate_dynamic(value, "boolean", &format!("{where_}.value"))?;
        }
        "ChoicePicker" => {
            dynamic(comp, "label", "string", where_)?;
            word(comp, "variant", &["multipleSelection", "mutuallyExclusive"], "ChoicePicker", where_)?;
            let Some(options) = comp.get("options").and_then(Value::as_array).filter(|options| !options.is_empty() && options.len() <= 60) else {
                bail!("{where_} (ChoicePicker) requires a non-empty \"options\" array (max 60).");
            };
            for (at, option) in options.iter().enumerate() {
                let Some(fields) = option.as_object().filter(|option| option.contains_key("label") && option.get("value").is_some_and(Value::is_string)) else {
                    bail!("{where_}.options[{at}] requires \"label\" and string \"value\".");
                };
                if keys(fields).iter().any(|key| *key != "label" && *key != "value") {
                    bail!("{where_}.options[{at}] has unknown property.");
                }
                validate_dynamic(&fields["label"], "string", &format!("{where_}.options[{at}].label"))?;
            }
            let value = required(comp, "value", "ChoicePicker", where_)?;
            validate_dynamic(value, "stringList", &format!("{where_}.value"))?;
            word(comp, "displayStyle", &["checkbox", "chips"], "ChoicePicker", where_)?;
            if comp.get("filterable").is_some_and(|filterable| !filterable.is_boolean()) {
                bail!("{where_} (ChoicePicker) filterable must be a boolean.");
            }
        }
        "Slider" => {
            dynamic(comp, "label", "string", where_)?;
            if comp.get("min").is_some_and(|min| !min.is_number()) {
                bail!("{where_} (Slider) min must be a finite number.");
            }
            let Some(max) = finite(comp.get("max")) else { bail!("{where_} (Slider) requires finite number \"max\".") };
            if let Some(min) = finite(comp.get("min"))
                && max <= min
            {
                bail!("{where_} (Slider) max must be greater than min.");
            }
            let value = required(comp, "value", "Slider", where_)?;
            validate_dynamic(value, "number", &format!("{where_}.value"))?;
            if let Some(steps) = comp.get("steps")
                && !crate::util::integer(Some(steps)).is_some_and(|steps| steps >= 1.0)
            {
                bail!("{where_} (Slider) steps must be a positive integer.");
            }
        }
        "DateTimeInput" => {
            let value = required(comp, "value", "DateTimeInput", where_)?;
            validate_dynamic(value, "string", &format!("{where_}.value"))?;
            dynamic(comp, "label", "string", where_)?;
            for key in ["enableDate", "enableTime"] {
                if comp.get(key).is_some_and(|flag| !flag.is_boolean()) {
                    bail!("{where_} (DateTimeInput) {key} must be a boolean.");
                }
            }
            dynamic(comp, "min", "string", where_)?;
            dynamic(comp, "max", "string", where_)?;
        }
        _ => {}
    }
    Ok(())
}

/// Checks a component of a catalog a card brought: its required properties and its child slots.
fn validate_custom_catalog_component(comp: &Map, def: &Value, where_: &str) -> Result<()> {
    let type_ = js::string(comp.get("component").unwrap_or(&Value::Null));
    if let Some(Value::Array(required)) = def.prop("required") {
        for key in required {
            let name = js::string(key);
            if !comp.contains_key(&name) {
                bail!("{where_} ({type_}) requires property \"{name}\".");
            }
        }
    }
    if let Some(Value::Object(slots)) = def.prop("childSlots") {
        for (name, kind) in entries(slots) {
            let Some(value) = comp.get(name) else { continue };
            match kind.as_str() {
                Some("single") => {
                    if !non_blank(Some(value)) {
                        bail!("{where_}.{name} must be a non-empty component ID.");
                    }
                }
                Some("list") => validate_child_list(value, &format!("{where_}.{name}"))?,
                _ => {}
            }
        }
    }
    if let Some(action) = comp.get("action") {
        validate_action(action, where_)?;
    }
    Ok(())
}

/// The top-level field a component check failed on, read from its message, or "" when unclear.
fn failed_field(message: &str, where_: &str, type_: &str) -> String {
    static LEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[@0-9A-Za-z_]+").expect("fixed pattern"));
    static REQUIRES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"^requires [^"]*?"([@0-9A-Za-z_]+)""#).expect("fixed pattern"));
    static WORD_AFTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:requires|invalid) ([0-9A-Za-z_]+)(?-u:\b)").expect("fixed pattern"));
    static WORD_BEFORE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9A-Za-z_]+) (?:must|allows|cannot)(?-u:\b)").expect("fixed pattern"));
    if let Some(rest) = message.strip_prefix(&format!("{where_}.")) {
        return LEADING.find(rest).map(|found| found.as_str().to_owned()).unwrap_or_default();
    }
    let head = format!("{where_} ({type_}) ");
    let Some(rest) = message.strip_prefix(&head) else { return String::new() };
    [&*REQUIRES, &*WORD_AFTER, &*WORD_BEFORE].iter().find_map(|pattern| pattern.captures(rest).map(|found| found[1].to_owned())).unwrap_or_default()
}

/// A value of the type a missing field takes, per the fields table, used only to keep checking.
fn stand_in(type_: &str, field: &str) -> Value {
    static CHOICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9A-Za-z_-]+)\|").expect("fixed pattern"));
    static NUMBERISH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(number|integer|0-100)").expect("fixed pattern"));
    let fields = component_fields(type_).unwrap_or("");
    let pattern = format!(r"(?:^|, |\(or |with ){}\??(?:: ([^,]+))?", regex::escape(field));
    let spec = Regex::new(&pattern)
        .ok()
        .and_then(|pattern| pattern.captures(fields))
        .and_then(|found| found.get(1))
        .map(|spec| js::trim(spec.as_str()).to_owned())
        .unwrap_or_default();
    if spec.starts_with('[') {
        return Value::Array(Vec::new());
    }
    if spec.starts_with("{event") || spec.starts_with("Action") {
        return serde_json::json!({ "event": { "name": "placeholder" } });
    }
    if spec.starts_with('{') {
        return Value::Object(Map::new());
    }
    if NUMBERISH.is_match(&spec) {
        return Value::from(1);
    }
    if spec.starts_with("boolean") {
        return Value::Bool(false);
    }
    match CHOICE.captures(&spec) {
        Some(choice) => Value::String(choice[1].to_owned()),
        None => Value::String("placeholder".to_owned()),
    }
}

/// Runs `check` on a built-in component and reports every problem in it at once: each unknown
/// property, and each bad or missing field. After a field fails, it gets a valid stand-in of its type
/// and the component is checked again, so the next problem shows. Stand-ins only steer the search; a
/// component with any problem is never returned.
fn check_builtin_component(comp: &Map, allowed: &[String], where_: &str, check: &dyn Fn(&Map) -> Result<()>) -> Result<()> {
    let type_ = comp.get("component").map(js::string).unwrap_or_default();
    let unknown: Vec<&String> = keys(comp).into_iter().filter(|key| !allowed.contains(key)).collect();
    let mut problems: Vec<String> = Vec::new();
    if !unknown.is_empty() {
        let names = unknown.iter().map(|key| format!("\"{key}\"")).collect::<Vec<_>>().join(", ");
        let hint = if unknown.iter().any(|key| *key == "type") { " Name the component with \"component\", not \"type\"." } else { "" };
        problems.push(format!(
            "{where_} ({type_}) has unknown {} {names}.{hint} {}",
            if unknown.len() == 1 { "property" } else { "properties" },
            fields_hint(&type_)
        ));
    }
    let mut probe: Map = if unknown.is_empty() {
        comp.clone()
    } else {
        entries(comp).into_iter().filter(|(key, _)| allowed.contains(key)).map(|(key, value)| (key.clone(), value.clone())).collect()
    };
    let mut set_aside: Vec<String> = Vec::new();
    for _ in 0..16 {
        let Err(error) = check(&probe) else { break };
        let message = error.message().to_owned();
        // A stand-in that cannot satisfy the check (a pair of fields, a non-empty list) fails the same way again.
        if problems.iter().any(|problem| *problem == message || problem.starts_with(&format!("{message} "))) {
            break;
        }
        // The field list goes with the first problem of this component only, so it is said once.
        problems.push(if problems.is_empty() { format!("{message} {}", fields_hint(&type_)) } else { message.clone() });
        let field = failed_field(&message, where_, &type_);
        if field.is_empty() || set_aside.contains(&field) || field == "id" || field == "component" {
            break;
        }
        set_aside.push(field.clone());
        probe = match object(probe.into_iter().chain([(field.clone(), stand_in(&type_, &field))])) {
            Value::Object(fields) => fields,
            _ => Map::new(),
        };
    }
    if problems.is_empty() {
        return Ok(());
    }
    Err(A2uiError::from_problems(problems.into_iter().map(A2uiError::new)))
}

/// Checks one component against the active catalog, its own `@catalogId`, the Botkins catalog and any
/// catalogs the card brought. Returns it as it is kept: the plain JSON of the card.
pub fn validate_a2ui_component(raw: &Value, index: usize, options: &ComponentOptions<'_>) -> Result<Value> {
    let built;
    let registry = match options.registry {
        Some(registry) => registry,
        None => {
            built = build_catalog_registry(options.inline_catalogs.or(options.extra_catalogs).unwrap_or(&[]))?;
            &built
        }
    };
    let surface_catalog_id = options.surface_catalog_id.unwrap_or(A2UI_BASIC_CATALOG_ID);
    let where_ = format!("components[{index}]");
    if !raw.is_object() {
        bail!("{where_} must be an object.");
    }
    let comp = sanitize_json_value(raw)?;
    let with_registry = ComponentOptions { registry: Some(registry), surface_catalog_id: Some(surface_catalog_id), ..*options };
    validate_component_ids(&comp, index, &with_registry)?;
    let Value::Object(fields) = &comp else { bail!("{where_} must be an object.") };
    if !non_blank(fields.get("component")) {
        let hint = match fields.get("type").and_then(Value::as_str).filter(|kind| !js::trim(kind).is_empty()) {
            Some(kind) => format!(
                " Rename \"type\" to \"component\": {{\"id\": \"{}\", \"component\": \"{kind}\", ...}}.",
                js::string(fields.get("id").unwrap_or(&Value::Null))
            ),
            None => " Example: {\"id\": \"root\", \"component\": \"Column\", \"children\": [\"title\"]}.".to_owned(),
        };
        bail!("{where_}.component must be a non-empty string naming the component.{hint}");
    }
    let type_ = fields["component"].as_str().unwrap_or("");
    if type_ == "Surface" {
        bail!("{where_}.component cannot be \"Surface\" (the Surface container is implicit in v1.0).");
    }
    if fields.get("@catalogId").is_some_and(|id| !non_blank(Some(id))) {
        bail!("{where_}.@catalogId must be a non-empty string.");
    }
    if let Some(metadata) = fields.get("@metadata") {
        let Value::Object(metadata) = metadata else { bail!("{where_}.@metadata must be an object.") };
        for key in keys(metadata) {
            if key != "extensions" {
                bail!("{where_}.@metadata has unknown property \"{key}\".");
            }
        }
        validate_extensions(metadata.get("extensions"), &format!("{where_}.@metadata"))?;
    }
    validate_accessibility(fields.get("@accessibility"), &where_)?;
    if let Some(weight) = fields.get("weight")
        && !weight.as_f64().is_some_and(|weight| weight >= 0.0)
    {
        bail!("{where_}.weight must be a nonnegative number.");
    }

    let effective = fields.get("@catalogId").and_then(Value::as_str).filter(|id| !id.is_empty()).unwrap_or(surface_catalog_id);
    let effective = if effective.is_empty() { A2UI_BASIC_CATALOG_ID } else { effective };
    let catalog = registry.get(effective);

    // Built-in Botkins catalog validation (either directly via surface catalogId or via @catalogId).
    if effective == A2UI_BOTKINS_CATALOG_ID && A2UI_BOTKINS_COMPONENTS.contains(&type_) {
        let allowed = component_props(type_).unwrap_or(&[]);
        check_builtin_component(fields, allowed, &where_, &|probe| validate_botkins_fields(probe, &where_))?;
        return Ok(comp);
    }
    // Built-in Basic catalog validation (also allowed as fallback components inside a Botkins-catalog surface).
    if (effective == A2UI_BASIC_CATALOG_ID || effective == A2UI_BOTKINS_CATALOG_ID) && A2UI_BASIC_COMPONENTS.contains(&type_) {
        let allowed = component_props(type_).unwrap_or(&[]);
        check_builtin_component(fields, allowed, &where_, &|probe| validate_basic_fields(probe, &where_))?;
        return Ok(comp);
    }
    // Inline / registered custom catalog validation
    if let Some(def) = catalog.and_then(|catalog| catalog.component_def(type_)) {
        validate_custom_catalog_component(fields, def, &where_)?;
        return Ok(comp);
    }
    // Unknown catalog or unknown component
    if !options.allow_unknown_components {
        if A2UI_BOTKINS_COMPONENTS.contains(&type_) {
            bail!(
                "{where_} uses Botkins component \"{type_}\" on a surface without the Botkins catalog. Set \"catalogId\": \"{A2UI_BOTKINS_CATALOG_ID}\" on createSurface (or \"@catalogId\" on this component). {}",
                fields_hint(type_)
            );
        }
        bail!(
            "{where_} uses unsupported component \"{type_}\" in catalog \"{effective}\". Supported Basic Catalog components: {}; Botkins Catalog ({A2UI_BOTKINS_CATALOG_ID}) components: {}.",
            A2UI_BASIC_COMPONENTS.join(", "),
            A2UI_BOTKINS_COMPONENTS.join(", ")
        );
    }
    Ok(comp)
}
