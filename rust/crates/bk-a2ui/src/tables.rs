//! The fields of every built-in component, as text for models (`A2UI_COMPONENT_FIELDS`) and as the
//! property names each component accepts (`A2UI_COMPONENT_PROPS`), and the Botkins catalog itself.
//!
//! These are long lists of plain data, so they live in `data/`, written by `tests/generate.mjs` from the
//! JavaScript and read back here. A test (`tests/golden.rs`) checks the files equal what the JavaScript
//! holds, order included.

use std::sync::LazyLock;

use serde_json::Value;

use crate::util::{Map, Prop};

const TABLES: &str = include_str!("../data/tables.json");
const BOTKINS_CATALOG: &str = include_str!("../data/botkins-catalog.json");

struct Tables {
    fields: Map,
    props: Vec<(String, Vec<String>)>,
}

static LOADED: LazyLock<Tables> = LazyLock::new(|| {
    let all: Value = serde_json::from_str(TABLES).unwrap_or(Value::Null);
    let fields = all.prop("fields").and_then(Value::as_object).cloned().unwrap_or_default();
    let props = all
        .prop("props")
        .and_then(Value::as_object)
        .map(|props| {
            props
                .iter()
                .map(|(name, list)| {
                    (name.clone(), list.as_array().map(|names| names.iter().filter_map(|name| name.as_str().map(str::to_owned)).collect()).unwrap_or_default())
                })
                .collect()
        })
        .unwrap_or_default();
    Tables { fields, props }
});

static CATALOG: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(BOTKINS_CATALOG).unwrap_or(Value::Null));

/// The fields of a built-in component as a model writes them ("text, variant?: h1|h2|…"), or none for
/// a name that is not one.
pub fn component_fields(component: &str) -> Option<&'static str> {
    LOADED.fields.get(component).and_then(Value::as_str)
}

/// Every built-in component and its fields, in the order the table lists them.
pub fn component_fields_table() -> Vec<(&'static str, &'static str)> {
    LOADED.fields.iter().filter_map(|(name, fields)| fields.as_str().map(|fields| (name.as_str(), fields))).collect()
}

/// The property names a built-in component accepts, in the order the table lists them.
pub fn component_props(component: &str) -> Option<&'static [String]> {
    LOADED.props.iter().find(|(name, _)| name == component).map(|(_, names)| names.as_slice())
}

/// "ScheduleStrip fields: items: [...], title?, ..." for one built-in component, or "" for others.
pub fn fields_hint(component: &str) -> String {
    match component_fields(component) {
        Some(fields) if !fields.is_empty() => format!("{component} fields: {fields}."),
        _ => String::new(),
    }
}

/// The Botkins catalog document (`a2ui-botkins-catalog.json`).
pub fn botkins_catalog() -> &'static Value {
    &CATALOG
}
