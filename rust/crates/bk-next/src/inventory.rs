//! The `/` menu of a session: the commands the window carries out, the skills, the tools of Botkins
//! and of the chat's servers (`buildInventory` of `providers/commands.mjs`).

use std::cmp::Ordering;

use bk_proto::session::ToolCard;
use serde_json::{Map, Value, json};

/// A server of the chat and what is known of it.
#[derive(Clone, Debug)]
pub struct ServerView {
    pub name: String,
    /// "connected", "needs-auth", "failed", "unavailable", "not started" ...
    pub status: String,
    /// `{ name, description, exposure? }`.
    pub tools: Vec<Value>,
}

/// `[command, aliases, description, hint]`: what the window carries out, or answers itself.
const COMMANDS: [(&str, &[&str], &str, Option<&str>); 19] = [
    ("btw", &["ask"], "Ask a side question about this chat without adding it to the conversation.", Some("<question>")),
    ("help", &[], "Show the commands and tools available in this chat.", None),
    ("model", &[], "Choose the model and thinking level for this chat.", Some("[model] [thinking level]")),
    ("permissions", &[], "Choose how tool requests are approved in this chat.", Some("[manual|read|assisted|allow-all|default]")),
    ("allow-all", &[], "Approve every tool request in this chat.", None),
    ("reset-allowed-tools", &[], "Forget the approvals remembered in this chat and ask again.", None),
    ("compact", &[], "Summarize the conversation so far to free up room.", None),
    ("reload-tools", &[], "Reconnect this chat's tools: Botkins' own and the bot's MCP servers.", None),
    ("pair", &[], "Open a single-use device pairing code card.", Some("[minutes]")),
    ("config", &["settings"], "Open Botkins settings and global defaults.", None),
    ("theme", &[], "Customize appearance, chat bubbles and tool folding.", None),
    ("new", &["clear"], "Start a fresh conversation with this bot.", None),
    ("agent", &["agents"], "Choose a bot for a new conversation.", None),
    ("resume", &[], "Browse your saved conversations.", None),
    ("login", &["user"], "Open the model providers and sign-in screen.", None),
    ("version", &[], "Show the version of this chat's model provider.", None),
    ("search", &[], "Search the messages in this conversation.", Some("<text>")),
    ("copy", &[], "Copy the most recent assistant reply.", None),
    ("cost", &[], "Show what this turn and this chat cost at API prices, the last turns, or the workspace.", Some("[turns|day|week|month]")),
];

/// Commands that work only between turns: the window carries out the others while a reply is written.
const BETWEEN_TURNS: [&str; 9] = ["model", "permissions", "allow-all", "reset-allowed-tools", "compact", "reload-tools", "help", "version", "search"];

/// Where a character sorts at the first level of the ICU root collation (`localeCompare`): marks
/// before digits before letters, and a letter's case matters only when nothing else differs.
fn primary(c: char) -> (u8, u32) {
    const MARKS: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if c.is_whitespace() {
        return (0, c as u32);
    }
    if let Some(at) = MARKS.find(c) {
        return (1, at as u32);
    }
    if c.is_ascii_digit() {
        return (2, c as u32);
    }
    let lower = c.to_lowercase().next().unwrap_or(c);
    (3, lower as u32)
}

/// `a.localeCompare(b)` for the names and commands of a menu.
pub fn locale_compare(left: &str, right: &str) -> Ordering {
    let by_primary = left.chars().map(primary).cmp(right.chars().map(primary));
    if by_primary != Ordering::Equal {
        return by_primary;
    }
    // Lower case before upper case at the first letter that differs.
    for (a, b) in left.chars().zip(right.chars()) {
        if a != b {
            return if a.is_lowercase() { Ordering::Less } else { Ordering::Greater };
        }
    }
    Ordering::Equal
}

fn first_line(text: &str) -> String {
    let line = text.split('\n').next().unwrap_or_default();
    bk_base::js::head(line, 300).to_owned()
}

fn text(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// The menu: `{ choices, servers, plugins }`. `native` is the skills (or commands) the backend answers
/// itself, as `{ name, description, hint?, kind?, options?, source? }`.
pub fn build_inventory(name: &str, tools: &[ToolCard], servers: &[ServerView], native: &[Value], compact: bool) -> Value {
    let mut choices: Vec<Map<String, Value>> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    let object = |value: Value| -> Map<String, Value> { value.as_object().cloned().unwrap_or_default() };
    for item in native {
        let item_name = text(item, "name");
        if item_name.is_empty() || names.contains(&item_name) {
            continue;
        }
        names.push(item_name.clone());
        let mut choice = object(json!({
            "name": item_name,
            "command": item_name,
            "aliases": [],
            "kind": if item.get("kind").and_then(Value::as_str) == Some("Skill") { "Skill" } else { "Command" },
        }));
        let hint = text(item, "hint");
        if !hint.is_empty() {
            choice.insert("hint".into(), json!(hint));
        }
        if item.get("options").and_then(Value::as_array).is_some_and(|options| !options.is_empty()) {
            choice.insert("options".into(), item["options"].clone());
        }
        let source = text(item, "source");
        choice.insert("source".into(), json!(if source.is_empty() { name } else { source.as_str() }));
        choice.insert("description".into(), json!(first_line(&text(item, "description"))));
        choice.insert("duringTurn".into(), json!(false));
        choice.insert("native".into(), json!(true));
        choices.push(choice);
    }
    for (command, aliases, description, hint) in COMMANDS {
        if names.iter().any(|known| known == command) || (command == "compact" && !compact) {
            continue;
        }
        names.push(command.to_owned());
        let aliases: Vec<&str> = aliases.iter().copied().filter(|alias| !names.iter().any(|known| known == alias)).collect();
        let mut choice = object(json!({"name": command, "command": command, "aliases": aliases}));
        if let Some(hint) = hint {
            choice.insert("hint".into(), json!(hint));
        }
        choice.insert("kind".into(), json!("Command"));
        choice.insert("source".into(), json!("Botkins"));
        choice.insert("description".into(), json!(description));
        choice.insert("duringTurn".into(), json!(!BETWEEN_TURNS.contains(&command)));
        choices.push(choice);
    }
    let tool_choice = |tool_name: &str, description: &str, source: &str, exposure: Option<&Value>| {
        let mut choice = object(
            json!({"name": tool_name, "kind": "Tool", "command": format!("tool:{tool_name}"), "source": source, "description": first_line(description)}),
        );
        if let Some(exposure) = exposure.filter(|exposure| bk_base::json::truthy(exposure)) {
            choice.insert("exposure".into(), exposure.clone());
        }
        choice
    };
    for tool in tools {
        choices.push(tool_choice(&tool.name, &tool.description, "Botkins", None));
    }
    for server in servers {
        for tool in &server.tools {
            choices.push(tool_choice(&text(tool, "name"), &text(tool, "description"), &server.name, tool.get("exposure")));
        }
    }
    let today = |choice: &Map<String, Value>| u8::from(choice.get("name").and_then(Value::as_str).is_some_and(|name| name.starts_with("today")));
    let field = |choice: &Map<String, Value>, key: &str| choice.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
    choices.sort_by(|a, b| {
        today(b)
            .cmp(&today(a))
            .then_with(|| locale_compare(&field(a, "kind"), &field(b, "kind")))
            .then_with(|| locale_compare(&field(a, "command"), &field(b, "command")))
    });
    json!({
        "choices": choices,
        "servers": servers.iter().map(|server| json!({"name": server.name, "status": server.status})).collect::<Vec<_>>(),
        "plugins": [],
    })
}
