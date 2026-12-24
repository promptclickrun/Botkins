//! The words and shapes a card is drawn from: nutrition rows, `{{placeholders}}`, which actions ask
//! "are you sure?", and tables. Follows `a2ui.mjs` from `resolveNutritionFacts` to `stackA2uiTable`.

use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;
use serde_json::{Value, json};

use crate::consts::TONE_VALUES;
use crate::data::get_at;
use crate::dynamic::{Ctx, resolve_dynamic_string, resolve_dynamic_value};
use crate::util::{Map, Prop, entries, js_regex, keys};

/// One line of a nutrition label.
#[derive(Clone, Debug, PartialEq)]
pub struct NutritionRow {
    pub name: String,
    pub amount: String,
    pub daily_value: String,
    pub indent: i64,
    pub bold: bool,
}

impl NutritionRow {
    fn to_value(&self) -> Value {
        json!({ "name": self.name, "amount": self.amount, "dailyValue": self.daily_value, "indent": self.indent, "bold": self.bold })
    }
}

/// A NutritionFacts component as plain strings and rows.
#[derive(Clone, Debug, PartialEq)]
pub struct NutritionFacts {
    pub title: String,
    pub subtitle: String,
    pub servings: String,
    pub serving_size: String,
    pub calories: String,
    pub nutrients: Vec<NutritionRow>,
    pub vitamins: Vec<NutritionRow>,
    pub footnote: String,
}

impl NutritionFacts {
    pub fn to_value(&self) -> Value {
        json!({
            "title": self.title,
            "subtitle": self.subtitle,
            "servings": self.servings,
            "servingSize": self.serving_size,
            "calories": self.calories,
            "nutrients": self.nutrients.iter().map(NutritionRow::to_value).collect::<Vec<_>>(),
            "vitamins": self.vitamins.iter().map(NutritionRow::to_value).collect::<Vec<_>>(),
            "footnote": self.footnote,
        })
    }
}

fn nutrition_text(value: Option<&Value>, model: &Value, ctx: &Ctx) -> String {
    match value {
        Some(Value::Number(number)) => return js::number(number.as_f64().unwrap_or(f64::NAN)),
        None | Some(Value::Null) => return String::new(),
        Some(_) => {}
    }
    match resolve_dynamic_value(value, model, ctx) {
        Some(Value::Number(number)) => js::number(number.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(text)) => js::trim(&text).to_owned(),
        _ => String::new(),
    }
}

static PLAIN_NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]+(\.[0-9]+)?$").expect("fixed pattern"));

fn nutrition_rows(raw: Option<&Value>, model: &Value, ctx: &Ctx, allow_bold: bool) -> Vec<NutritionRow> {
    let rows = match raw {
        Some(Value::Object(_)) => resolve_dynamic_value(raw, model, ctx),
        other => other.cloned(),
    };
    let Some(Value::Array(rows)) = rows else { return Vec::new() };
    let mut out = Vec::new();
    for row in rows.iter().take(40) {
        if !row.is_object() {
            continue;
        }
        let name = nutrition_text(row.prop("name"), model, ctx);
        if name.is_empty() {
            continue;
        }
        let indent = crate::util::integer(row.prop("indent")).map_or(0, |indent| indent.clamp(0.0, 2.0) as i64);
        let mut daily_value = nutrition_text(row.prop("dailyValue"), model, ctx);
        if PLAIN_NUMBER.is_match(&daily_value) {
            daily_value.push('%');
        }
        let bold = allow_bold && row.prop("bold").and_then(Value::as_bool).unwrap_or(indent == 0);
        out.push(NutritionRow { name, amount: nutrition_text(row.prop("amount"), model, ctx), daily_value, indent, bold });
    }
    out
}

/// A NutritionFacts component as plain strings and rows, for renderers and the text fallback.
/// A number in `dailyValue` gets a "%", and `bold` is true for top-level nutrients unless said otherwise.
pub fn resolve_nutrition_facts(comp: &Value, model: &Value, ctx: &Ctx) -> NutritionFacts {
    let title = nutrition_text(comp.prop("title"), model, ctx);
    NutritionFacts {
        title: if title.is_empty() { "Nutrition Facts".to_owned() } else { title },
        subtitle: nutrition_text(comp.prop("subtitle"), model, ctx),
        servings: nutrition_text(comp.prop("servings"), model, ctx),
        serving_size: nutrition_text(comp.prop("servingSize"), model, ctx),
        calories: nutrition_text(comp.prop("calories"), model, ctx),
        nutrients: nutrition_rows(comp.prop("nutrients"), model, ctx, true),
        vitamins: nutrition_rows(comp.prop("vitamins"), model, ctx, false),
        footnote: nutrition_text(comp.prop("footnote"), model, ctx),
    }
}

static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| js_regex(r"\{\{\s*([^{}]+?)\s*\}\}"));

/// What a list item says in a sentence: its own text, or for an object its label, title, name or
/// value (the first that is set). An empty or falsy result is left out.
fn spoken(item: &Value) -> Option<String> {
    match item {
        Value::Null => None,
        Value::Object(_) | Value::Array(_) => {
            let said = ["label", "title", "name", "value"].iter().find_map(|key| item.prop(key).filter(|value| !value.is_null()))?;
            bk_base::json::truthy(said).then(|| js::string(said))
        }
        other => Some(js::string(other)),
    }
}

/// Fills `{{path}}` placeholders from the card's data as it is now ("Confirm {{selected}}", "Order
/// {{selection.title}}"). A path may be a JSON Pointer with a leading slash, dotted, or relative to the list item.
pub fn interpolate_a2ui_template(template: Option<&Value>, model: &Value, ctx: &Ctx) -> String {
    let raw = match template {
        Some(Value::String(text)) => text.clone(),
        other => resolve_dynamic_string(other, model, ctx),
    };
    if raw.is_empty() || !raw.contains("{{") {
        return raw;
    }
    PLACEHOLDER
        .replace_all(&raw, |found: &regex::Captures| {
            let trimmed = js::trim(&found[1]);
            if trimmed.is_empty() {
                return String::new();
            }
            let dotted = trimmed.replace('.', "/");
            let pointer = if trimmed.starts_with('/') { trimmed.to_owned() } else { format!("/{dotted}") };
            let mut value = get_at(model, &pointer, ctx.scope());
            if value.is_none() && !ctx.scope().is_empty() && !trimmed.starts_with('/') {
                value = get_at(model, &dotted, ctx.scope());
            }
            match value {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(text)) => text.clone(),
                Some(found @ (Value::Number(_) | Value::Bool(_))) => js::string(found),
                Some(Value::Array(items)) => items.iter().filter_map(spoken).filter(|text| !text.is_empty()).collect::<Vec<_>>().join(", "),
                Some(object @ Value::Object(_)) => ["label", "title", "name", "value"]
                    .iter()
                    .find_map(|key| object.prop(key).filter(|value| !value.is_null() && !value.is_object() && !value.is_array()))
                    .map(js::string)
                    .unwrap_or_default(),
            }
        })
        .into_owned()
}

static DESTRUCTIVE: LazyLock<Regex> = LazyLock::new(|| {
    js_regex(
        r"(?:^|[\s_.:/-])(delete|remove|destroy|drop|purge|wipe|revoke|unlock|disarm|unarm|merge|force[-_ ]?push|terminate|erase|cancel[-_ ]?subscription|flag[-_ ]?cancel)(?:$|[\s_.:/-])|(?:delete|remove|destroy|purge|wipe|revoke|unlock|disarm|merge|terminate|erase)[a-z0-9]",
    )
});

/// What an action says about itself: its descriptor, and the words and tone it is shown with.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ActionInfo {
    pub action: Value,
    pub label: Value,
    pub title: Value,
    pub id: Value,
    pub tone: Value,
    pub confirm: Value,
}

impl ActionInfo {
    /// Reads the fields of a component or of an action row (`action`, `label`, `title`, `id`, `tone`, `confirm`).
    pub fn of(value: &Value) -> Self {
        let read = |key: &str| value.prop(key).cloned().unwrap_or(Value::Null);
        Self { action: read("action"), label: read("label"), title: read("title"), id: read("id"), tone: read("tone"), confirm: read("confirm") }
    }
}

/// The name of an action: its event's name or its function's.
pub fn extract_action_name(action: &Value) -> String {
    if !action.is_object() {
        return String::new();
    }
    if let Some(name) = action.prop("event").and_then(|event| event.prop("name")).and_then(Value::as_str) {
        return name.to_owned();
    }
    action.prop("functionCall").and_then(|call| call.prop("@call")).and_then(Value::as_str).unwrap_or("").to_owned()
}

/// Whether an action is destructive or security-sensitive (delete, unlock, merge …), has a negative
/// tone, or carries a `confirm` policy of its own.
pub fn is_destructive_a2ui_action(info: &ActionInfo) -> bool {
    if info.confirm.is_object() {
        return true;
    }
    if matches!(info.tone.as_str(), Some("negative" | "danger")) {
        return true;
    }
    [
        extract_action_name(&info.action),
        info.label.as_str().unwrap_or("").to_owned(),
        info.title.as_str().unwrap_or("").to_owned(),
        info.id.as_str().unwrap_or("").to_owned(),
    ]
    .iter()
    .any(|text| !text.is_empty() && DESTRUCTIVE.is_match(&text.to_ascii_lowercase()))
}

/// The two-step confirmation of an action.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfirmConfig {
    pub prompt: String,
    pub confirm_label: String,
    pub cancel_label: String,
    pub tone: String,
}

impl ConfirmConfig {
    pub fn to_value(&self) -> Value {
        json!({ "prompt": self.prompt, "confirmLabel": self.confirm_label, "cancelLabel": self.cancel_label, "tone": self.tone })
    }
}

/// `${value}` for a value that is only used when it has something in it.
fn said(value: &Value) -> String {
    if bk_base::json::truthy(value) { js::string(value) } else { String::new() }
}

fn trimmed_text(value: &Value) -> String {
    value.as_str().map(|text| js::trim(text).to_owned()).unwrap_or_default()
}

/// The confirmation an action asks for: none for a safe action, a normalised config when one is
/// set or required (delete, unlock, merge, negative tone and the like).
pub fn resolve_action_confirm_config(info: &ActionInfo, model: &Value, ctx: &Ctx) -> Option<ConfirmConfig> {
    let ActionInfo { action, label, title, id, tone, confirm } = info;
    if confirm.is_object() {
        let say = |key: &str| {
            js::trim(&interpolate_a2ui_template(Some(&Value::String(resolve_dynamic_string(confirm.prop(key), model, ctx))), model, ctx)).to_owned()
        };
        let prompt = say("prompt");
        let confirm_label = if confirm.prop("confirmLabel").is_some() { say("confirmLabel") } else { String::new() };
        let cancel_label = if confirm.prop("cancelLabel").is_some() { say("cancelLabel") } else { String::new() };
        let resolved_label = trimmed_text(label);
        let subject = if !resolved_label.is_empty() {
            resolved_label.clone()
        } else if bk_base::json::truthy(title) {
            said(title)
        } else {
            "action".to_owned()
        };
        return Some(ConfirmConfig {
            prompt: if prompt.is_empty() { format!("Confirm {subject}?") } else { prompt },
            confirm_label: if !confirm_label.is_empty() {
                confirm_label
            } else if !resolved_label.is_empty() {
                resolved_label
            } else {
                "Confirm".to_owned()
            },
            cancel_label: if cancel_label.is_empty() { "Cancel".to_owned() } else { cancel_label },
            tone: match confirm.prop("tone").and_then(Value::as_str) {
                Some(tone) if TONE_VALUES.contains(&tone) => tone.to_owned(),
                _ if tone.as_str() == Some("negative") => "negative".to_owned(),
                _ => "warning".to_owned(),
            },
        });
    }
    if !is_destructive_a2ui_action(&ActionInfo {
        action: action.clone(),
        label: label.clone(),
        title: title.clone(),
        id: id.clone(),
        tone: tone.clone(),
        confirm: Value::Null,
    }) {
        return None;
    }
    let resolved_label = trimmed_text(label);
    let resolved_title = trimmed_text(title);
    let action_name = extract_action_name(action);
    let subject =
        [resolved_label.as_str(), resolved_title.as_str(), action_name.as_str()].into_iter().find(|text| !text.is_empty()).unwrap_or("this action").to_owned();
    Some(ConfirmConfig {
        prompt: format!("Confirm {subject}?"),
        confirm_label: if resolved_label.is_empty() { "Confirm".to_owned() } else { resolved_label },
        cancel_label: "Cancel".to_owned(),
        tone: "negative".to_owned(),
    })
}

fn stringify_table_cell(cell: &Value) -> String {
    match cell {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Number(_) | Value::Bool(_) => js::string(cell),
        Value::Object(fields) => {
            for key in ["label", "text", "value", "title", "name"] {
                if let Some(found) = fields.get(key).filter(|found| !found.is_null() && !found.is_object() && !found.is_array()) {
                    return js::string(found);
                }
            }
            js::stringify(cell)
        }
        Value::Array(items) => items.iter().map(stringify_table_cell).filter(|text| !text.is_empty()).collect::<Vec<_>>().join(", "),
    }
}

/// A table with its columns, rows and layout hints.
#[derive(Clone, Debug, PartialEq)]
pub struct NormalizedTable {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
    /// The longest text in each column, in UTF-16 units.
    pub max_lens: Vec<usize>,
    /// Whether a short first (key) column sits beside wide value columns.
    pub compact_first: bool,
    pub weights: Vec<f64>,
}

impl NormalizedTable {
    pub fn to_value(&self) -> Value {
        json!({
            "columns": self.columns,
            "rows": self.rows,
            "maxLens": self.max_lens,
            "compactFirst": self.compact_first,
            "weights": self.weights.iter().map(|weight| bk_base::json::number(*weight)).collect::<Vec<_>>(),
        })
    }
}

struct ColumnSpec {
    label: String,
    key: String,
}

fn first_present<'a>(fields: &'a Map, names: &[&str]) -> Option<&'a Value> {
    names.iter().find_map(|name| fields.get(*name).filter(|value| !value.is_null()))
}

fn row_cell(row: &Map, spec: &ColumnSpec) -> Value {
    if let Some(found) = row.get(&spec.key).or_else(|| row.get(&spec.label)) {
        return found.clone();
    }
    let (key_lower, label_lower) = (spec.key.to_lowercase(), spec.label.to_lowercase());
    for name in keys(row) {
        let lower = name.to_lowercase();
        if lower == key_lower || lower == label_lower {
            return row[name].clone();
        }
    }
    Value::String(String::new())
}

/// Columns and rows of a Botkins `Table` from canonical arrays (`string[]` and `string[][]`) or from
/// objects (`{key, label}[]` and `{[key]: value}[]`), with layout hints so a short key column stays
/// readable beside wide value columns.
pub fn normalize_a2ui_table(columns_raw: &Value, rows_raw: &Value) -> NormalizedTable {
    let raw_columns = columns_raw.as_array().map_or(&[][..], Vec::as_slice);
    let raw_rows = rows_raw.as_array().map_or(&[][..], Vec::as_slice);
    let mut specs: Vec<ColumnSpec> = raw_columns
        .iter()
        .enumerate()
        .map(|(at, column)| match column {
            Value::Object(fields) => {
                let label_source = first_present(fields, &["label", "title", "header", "name", "key", "id", "field"]);
                let key_source = first_present(fields, &["key", "field", "id", "name"]).or(label_source);
                let label = label_source.map_or_else(|| format!("Column {}", at + 1), js::string);
                let key = key_source.map_or_else(|| label.clone(), js::string);
                ColumnSpec { label, key }
            }
            other => {
                let label = stringify_table_cell(other);
                ColumnSpec { key: label.clone(), label }
            }
        })
        .collect();
    if specs.is_empty()
        && let Some(Value::Object(first)) = raw_rows.iter().find(|row| row.is_object())
    {
        specs = keys(first).into_iter().map(|key| ColumnSpec { label: key.clone(), key: key.clone() }).collect();
    }
    let columns: Vec<String> = specs.iter().map(|spec| spec.label.clone()).collect();
    let column_count = columns.len();
    let rows: Vec<Vec<String>> = raw_rows
        .iter()
        .map(|row| match row {
            Value::Array(cells) => {
                let mut cells: Vec<String> = cells.iter().map(stringify_table_cell).collect();
                while column_count > 0 && cells.len() < column_count {
                    cells.push(String::new());
                }
                cells
            }
            Value::Object(fields) => {
                if specs.is_empty() {
                    entries(fields).into_iter().map(|(_, value)| stringify_table_cell(value)).collect()
                } else {
                    specs.iter().map(|spec| stringify_table_cell(&row_cell(fields, spec))).collect()
                }
            }
            other => {
                let mut single = vec![stringify_table_cell(other)];
                while single.len() < column_count {
                    single.push(String::new());
                }
                single
            }
        })
        .collect();
    let effective = if column_count > 0 { column_count } else { rows.iter().map(Vec::len).max().unwrap_or(0) };
    let max_lens: Vec<usize> = (0..effective)
        .map(|at| {
            let mut longest = columns.get(at).map_or(0, |column| js::len(column));
            for row in &rows {
                longest = longest.max(row.get(at).map_or(0, |cell| js::len(cell)));
            }
            longest
        })
        .collect();
    let max_other = if effective > 1 { max_lens[1..].iter().copied().max().unwrap_or(0) } else { 0 };
    let compact_first = effective >= 2 && max_lens[0] > 0 && max_lens[0] <= 24 && max_other >= 32.max(max_lens[0] * 2);
    let clamped: Vec<f64> = max_lens.iter().map(|len| (if *len == 0 { 6 } else { *len }).clamp(6, 48) as f64).collect();
    let smallest = clamped.iter().copied().reduce(f64::min).unwrap_or(6.0);
    let weights = clamped.iter().map(|len| js::parse_number(&js::fixed((len / smallest).clamp(1.0, 3.5), 2))).collect();
    NormalizedTable { columns, rows, max_lens, compact_first, weights }
}

static COMPARISON_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(criteri(on|a)|features?|attributes?|aspects?|factors?|compare|comparison|vs\.?)$").expect("fixed pattern"));

/// A label and its value in a stacked table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StackedItem {
    pub label: String,
    pub value: String,
}

/// One group of a stacked table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StackedGroup {
    pub title: String,
    pub items: Vec<StackedItem>,
}

impl StackedGroup {
    pub fn to_value(&self) -> Value {
        json!({ "title": self.title, "items": self.items.iter().map(|item| json!({ "label": item.label, "value": item.value })).collect::<Vec<_>>() })
    }
}

/// Restacks a table as label and value groups for a narrow screen. A comparison (a blank or
/// "Criterion"/"Feature" first header) gives one group per option column; any other table one group per row,
/// titled by its first cell. None when the table fits as it is (fewer than three columns, or no rows).
pub fn stack_a2ui_table(columns: &[String], rows: &[Vec<String>]) -> Option<Vec<StackedGroup>> {
    if columns.len() < 3 || rows.is_empty() {
        return None;
    }
    let first = js::trim(&columns[0]);
    let cell = |row: &Vec<String>, at: usize| row.get(at).cloned().unwrap_or_default();
    if COMPARISON_HEADER.is_match(&first.to_ascii_lowercase()) || first.is_empty() {
        return Some(
            columns[1..]
                .iter()
                .enumerate()
                .map(|(at, option)| StackedGroup {
                    title: if option.is_empty() { format!("Option {}", at + 1) } else { option.clone() },
                    items: rows.iter().map(|row| StackedItem { label: cell(row, 0), value: cell(row, at + 1) }).collect(),
                })
                .collect(),
        );
    }
    Some(
        rows.iter()
            .enumerate()
            .map(|(at, row)| StackedGroup {
                title: if cell(row, 0).is_empty() { format!("Row {}", at + 1) } else { cell(row, 0) },
                items: columns[1..].iter().enumerate().map(|(column, label)| StackedItem { label: label.clone(), value: cell(row, column + 1) }).collect(),
            })
            .collect(),
    )
}
