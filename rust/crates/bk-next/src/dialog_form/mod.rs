//! The form that an extension's HTML is projected onto (`providers/shared/dialog-form.mjs`): Botkins' existing,
//! inert form control, never the HTML itself. A form that is not plainly one, or has anything that runs, is refused.
//!
//! The HTML is read the way a browser reads a fragment (see [`tree`]), so a label, a select or a heading is
//! where the page would put it.

mod entities;
mod tokenizer;
mod tree;

use bk_base::{Map, Value, js, json};
use tree::{Dom, Id, Kind, parse_fragment};

const UNSAFE: [&str; 5] = ["script", "iframe", "object", "embed", "template"];
/// The names `Object.prototype` has of its own: a field with one of them would be a field of every object.
const OBJECT_NAMES: [&str; 12] = [
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "__proto__",
    "toLocaleString",
];
const MAX_HTML: usize = 64_000;
const MAX_FIELDS: usize = 32;
const MAX_VALUE: usize = 32_000;

fn is_control(dom: &Dom, id: Id) -> bool {
    matches!(dom.name(id), Some("input" | "textarea" | "select"))
}

fn field_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|first| first.is_ascii_alphabetic())
        && name.chars().count() <= 64
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// What a node says: a text its value, anything else the text of its children joined with spaces.
fn text(dom: &Dom, id: Id) -> String {
    match &dom.nodes[id].kind {
        Kind::Text(value) => value.clone(),
        _ => js::trim(&dom.nodes[id].children.iter().map(|child| text(dom, *child)).collect::<Vec<_>>().join(" ")).to_owned(),
    }
}

/// What a group of choices (radio buttons or checkboxes) is made of.
struct Group {
    kind: String,
    labels: Vec<String>,
    values: Vec<String>,
    initial: Vec<String>,
}

fn choice_field(title: &str, values: &[String], labels: &[String], initial: &[String], multiple: bool) -> Value {
    if multiple {
        return json!({"type": "array", "title": title, "items": {"type": "string", "enum": values}, "default": initial});
    }
    let one_of: Vec<Value> = values
        .iter()
        .enumerate()
        .map(|(at, value)| json!({"const": value, "title": labels.get(at).filter(|label| !label.is_empty()).unwrap_or(value)}))
        .collect();
    let mut field = json!({"type": "string", "title": title, "oneOf": one_of});
    if let Some(first) = initial.first() {
        field["default"] = json!(first);
    }
    field
}

/// Projects an extension's form onto Botkins' inert form control: `{ message, requestedSchema }`, or `None`
/// when it is not a form that can be shown as one.
pub fn dialog_form(html: &Value) -> Option<Value> {
    let html = html.as_str().filter(|html| js::len(html) <= MAX_HTML)?;
    let dom = parse_fragment(html);
    let all = dom.descendants(0);
    if all.iter().any(|id| dom.name(*id).is_some_and(|name| UNSAFE.contains(&name))) {
        return None;
    }
    let labels: Vec<Id> = all.iter().copied().filter(|id| dom.name(*id) == Some("label")).collect();
    let mut properties: Vec<(String, Value)> = Vec::new();
    let mut required: Vec<String> = Vec::new();
    let mut choices: Vec<(String, Group)> = Vec::new();
    for node in all.iter().copied().filter(|id| is_control(&dom, *id)) {
        let name = dom.attr(node, "name");
        let kind = dom.attr(node, "type").map_or_else(|| "text".to_owned(), str::to_lowercase);
        if matches!(kind.as_str(), "button" | "submit" | "reset") {
            continue;
        }
        let name = name.filter(|name| field_name(name) && !OBJECT_NAMES.contains(name))?.to_owned();
        if dom.attr(node, "disabled").is_some() || dom.attr(node, "readonly").is_some() {
            return None;
        }
        let id = dom.attr(node, "id").filter(|id| !id.is_empty());
        let label = labels.iter().find(|label| (id.is_some() && dom.attr(**label, "for") == id) || dom.descendants(**label).contains(&node));
        let title = match label {
            Some(label) => js::trim(
                &dom.nodes[*label].children.iter().filter(|child| !is_control(&dom, **child)).map(|child| text(&dom, *child)).collect::<Vec<_>>().join(" "),
            )
            .to_owned(),
            None => name.clone(),
        };
        if dom.attr(node, "required").is_some() && !required.contains(&name) {
            required.push(name.clone());
        }
        let tag = dom.name(node).unwrap_or_default();
        let defined = |properties: &[(String, Value)]| properties.iter().any(|(held, _)| *held == name);
        if tag == "input" && matches!(kind.as_str(), "radio" | "checkbox") {
            let at = match choices.iter().position(|(held, _)| *held == name) {
                Some(at) => at,
                None => {
                    choices.push((name.clone(), Group { kind: kind.clone(), labels: Vec::new(), values: Vec::new(), initial: Vec::new() }));
                    choices.len() - 1
                }
            };
            let group = &mut choices[at].1;
            if group.kind != kind || defined(&properties) {
                return None;
            }
            let value = dom.attr(node, "value").unwrap_or("on").to_owned();
            if group.values.contains(&value) {
                return None;
            }
            group.labels.push(if title.is_empty() { value.clone() } else { title });
            if dom.attr(node, "checked").is_some() {
                group.initial.push(value.clone());
            }
            group.values.push(value);
            continue;
        }
        if defined(&properties) || choices.iter().any(|(held, _)| *held == name) {
            return None;
        }
        let titled = if title.is_empty() { name.clone() } else { title };
        let field = if tag == "select" {
            let options: Vec<Id> =
                dom.descendants(node).into_iter().filter(|child| dom.name(*child) == Some("option") && dom.attr(*child, "disabled").is_none()).collect();
            let values: Vec<String> = options.iter().map(|option| dom.attr(*option, "value").map_or_else(|| text(&dom, *option), str::to_owned)).collect();
            let distinct: std::collections::HashSet<&String> = values.iter().collect();
            if values.is_empty() || distinct.len() != values.len() {
                return None;
            }
            let selected: Vec<String> =
                options.iter().zip(&values).filter(|(option, _)| dom.attr(**option, "selected").is_some()).map(|(_, value)| value.clone()).collect();
            let shown: Vec<String> = options.iter().map(|option| text(&dom, *option)).collect();
            choice_field(&titled, &values, &shown, &selected, dom.attr(node, "multiple").is_some())
        } else if tag == "textarea" || (tag == "input" && kind == "text") {
            let default = if tag == "textarea" { text(&dom, node) } else { dom.attr(node, "value").unwrap_or_default().to_owned() };
            json!({"type": "string", "title": titled, "default": default})
        } else {
            return None;
        };
        properties.push((name, field));
    }
    for (name, group) in &choices {
        properties.push((name.clone(), choice_field(name, &group.values, &group.labels, &group.initial, group.kind == "checkbox")));
    }
    if properties.is_empty() || properties.len() > MAX_FIELDS {
        return None;
    }
    let heading = all.iter().copied().find(|id| {
        dom.name(*id).is_some_and(|name| name == "legend" || (name.len() == 2 && name.starts_with('h') && matches!(name.as_bytes()[1], b'1'..=b'6')))
    });
    let message = heading
        .map(|heading| js::head(&text(&dom, heading), 1024).to_owned())
        .filter(|message| !message.is_empty())
        .unwrap_or_else(|| "Answer this form".to_owned());
    let properties: Map = properties.into_iter().collect();
    Some(json!({"message": message, "requestedSchema": {"type": "object", "properties": properties, "required": required}}))
}

/// What the person answered, checked against the form's schema: the data to give back, or `None` when
/// it doesn't fit (a required field is empty, a choice isn't one of the choices, a value is too long).
pub fn form_data(schema: &Value, content: &Value) -> Option<Value> {
    let required: Vec<&str> = schema.get("required").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
    let mut data = Map::new();
    for (name, field) in schema.get("properties").and_then(Value::as_object).into_iter().flatten() {
        let value = match content {
            Value::Object(held) => held.get(name),
            _ => None,
        };
        let must = required.contains(&name.as_str());
        let empty_string = value.and_then(Value::as_str) == Some("");
        if value.is_none_or(Value::is_null) || (empty_string && field.get("oneOf").is_none()) {
            if must {
                return None;
            }
            if empty_string {
                data.insert(name.clone(), json!(""));
            }
            continue;
        }
        let value = value?;
        if field.get("type").and_then(Value::as_str) == Some("array") {
            let list = value.as_array()?;
            let allowed = field.pointer("/items/enum").and_then(Value::as_array)?;
            let mut seen: Vec<&Value> = Vec::new();
            for entry in list {
                if seen.contains(&entry) || !allowed.contains(entry) {
                    return None;
                }
                seen.push(entry);
            }
            if must && list.is_empty() {
                return None;
            }
        } else {
            let text = value.as_str()?;
            if js::len(text) > MAX_VALUE || (must && text.is_empty()) {
                return None;
            }
            if let Some(options) = field.get("oneOf").and_then(Value::as_array)
                && !options.iter().any(|option| option.get("const") == Some(value))
            {
                return None;
            }
        }
        data.insert(name.clone(), value.clone());
    }
    Some(Value::Object(data))
}

/// The tree the HTML is read as, for tests that compare it with the parse5's: an element is
/// `[name, [[attribute, value]...], children...]`, a text is its string, a comment is `null`.
pub fn tree_of(html: &str) -> Value {
    fn node(dom: &Dom, id: Id) -> Value {
        match &dom.nodes[id].kind {
            Kind::Text(text) => json!(text),
            Kind::Comment => Value::Null,
            Kind::Root => Value::Null,
            Kind::Element { name, attrs } => {
                let mut list = vec![json!(name), json!(attrs.iter().map(|(key, value)| json!([key, value])).collect::<Vec<_>>())];
                list.extend(dom.nodes[id].children.iter().map(|child| node(dom, *child)));
                Value::Array(list)
            }
        }
    }
    let dom = parse_fragment(html);
    Value::Array(dom.nodes[0].children.iter().map(|child| node(&dom, *child)).collect())
}
