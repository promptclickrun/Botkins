//! Whether a finished call's view shows in full or as one quiet line, and the one optional argument Botkins adds to a tool with a
//! view so that the model can say so.
//!
//! The rules are `contracts/mcp-app-view-v1.json`, the same for every host. The guess is for how a card shows, never for
//! approvals, retries or repeats ([`crate::names::safe_to_repeat`] answers those).

use bk_base::{Json, Map, Value, js, json};

/// The argument's name. A server with an argument of that name keeps its own.
pub const ARGUMENT: &str = "botkins_show_view";

const LOOKS: [&str; 8] = ["search", "get", "list", "find", "read", "fetch", "query", "lookup"];
const ACTS: [&str; 46] = [
    "add",
    "approve",
    "book",
    "build",
    "buy",
    "cancel",
    "compose",
    "configure",
    "connect",
    "copy",
    "create",
    "delete",
    "design",
    "display",
    "draw",
    "edit",
    "export",
    "generate",
    "import",
    "insert",
    "make",
    "manage",
    "move",
    "open",
    "order",
    "pay",
    "plan",
    "play",
    "post",
    "publish",
    "remove",
    "render",
    "reply",
    "run",
    "schedule",
    "send",
    "set",
    "show",
    "start",
    "stop",
    "submit",
    "update",
    "upload",
    "view",
    "visualize",
    "write",
];

/// Whether a tool can be given the argument: it has a view, and no argument of that name.
pub fn can_ask(tool: &Value) -> bool {
    crate::hub::view_of(tool).is_some() && !tool.at("inputSchema").at("properties").truthy(ARGUMENT)
}

/// The schema of a tool with the argument added.
pub fn with_argument(schema: Value) -> Value {
    let mut schema = schema;
    if let Some(fields) = schema.as_object_mut() {
        let mut properties = fields.get("properties").and_then(Value::as_object).cloned().unwrap_or_default();
        properties.insert(
            ARGUMENT.into(),
            json!({
                "type": "boolean",
                "description": "True when the person asked to see this app's view or needs to interact with it. Leave it out for a lookup you make for yourself."
            }),
        );
        fields.insert("properties".into(), Value::Object(properties));
    }
    schema
}

/// Takes the argument out of what the model gave, before anything else reads it: what it said, when it said something clear.
pub fn take(args: &mut Value) -> Option<bool> {
    let said = args.as_object_mut().and_then(|given: &mut Map| given.shift_remove(ARGUMENT))?;
    match said {
        Value::Bool(show) => Some(show),
        Value::String(text) if text == "true" => Some(true),
        Value::String(text) if text == "false" => Some(false),
        _ => None,
    }
}

/// Whether a tool looks something up: its hints say, and only a tool with neither is judged by the first verb in its name.
pub fn is_lookup(tool: &Value) -> bool {
    let hints = tool.at("annotations");
    if hints.at("destructiveHint") == &json!(true) || hints.at("readOnlyHint") == &json!(false) {
        return false;
    }
    if hints.at("readOnlyHint") == &json!(true) {
        return true;
    }
    let mut spaced = String::new();
    let mut before = ' ';
    for letter in tool.text("name").unwrap_or_default().chars() {
        if letter.is_ascii_uppercase() && (before.is_ascii_lowercase() || before.is_ascii_digit()) {
            spaced.push(' ');
        }
        spaced.push(letter);
        before = letter;
    }
    let spaced = spaced.to_lowercase();
    let verb = spaced.split(|c| js::is_space(c) || matches!(c, '_' | '.' | '-')).find(|word| LOOKS.contains(word) || ACTS.contains(word));
    verb.is_some_and(|verb| LOOKS.contains(&verb))
}

/// Whether a call's card is one quiet line: the model's word first, else a lookup the bot made for itself.
pub fn quiet(tool: &Value, show: Option<bool>) -> bool {
    match show {
        Some(show) => !show,
        None => is_lookup(tool),
    }
}
