//! Script commands as a control call checks them (`script-commands.mjs` and `script-yes.mjs`): the
//! cleaned fields of a command, the revision that a yes is for, and the yes that a routine or a task
//! needs when its text starts one.

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::{api::coded, terminal::Scripting};

/// The most characters a script may have.
const SCRIPT_LENGTH: usize = 20000;
const OPTION_DEPTH: usize = 3;
const OPTION_LIMIT: usize = 30;
const HINT_LENGTH: usize = 120;
const OPTION_DESCRIPTION: usize = 200;

/// The code of the refusal that asks for a yes to a script command.
pub const NEEDS_SCRIPT_YES: &str = "NEEDS_SCRIPT_YES";
/// The last line of the refusal: for a caller that is a program.
pub const SCRIPT_YES_HINT: &str = "Show this to the person and ask. A call to the socket carries { \"agreed\": true } as its last argument once they agreed; on the command line, --yes agrees.";

/// Names that a script command can't take: Botkins' own commands, and the ones that model providers have.
const RESERVED_COMMANDS: &[&str] = &[
    "btw",
    "ask",
    "help",
    "model",
    "models",
    "permissions",
    "allow-all",
    "reset-allowed-tools",
    "reload-tools",
    "pair",
    "compact",
    "goal",
    "config",
    "settings",
    "theme",
    "new",
    "clear",
    "agent",
    "agents",
    "resume",
    "login",
    "user",
    "version",
    "search",
    "copy",
    "tasks",
    "instructions",
    "lsp",
    "init",
    "review",
    "plan",
    "diff",
    "context",
    "usage",
    "mcp",
    "skills",
    "plugin",
    "plugins",
    "exit",
    "quit",
    "fleet",
    "delegate",
    "share",
    "session",
    "sessions",
    "rename",
    "rewind",
    "undo",
    "cwd",
    "add-dir",
    "env",
    "feedback",
    "experimental",
    "ide",
    "yolo",
    "tool",
    "tools",
    "memory",
    "status",
    "cost",
    "logout",
    "terminal-setup",
    "keybindings",
    "list-dirs",
    "streamer-mode",
];

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

static NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,63}$"));
static OPTION_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9][0-9A-Za-z_.:@+-]{0,39}$"));
// Control characters and the marks that turn text around.
static UNSAFE: LazyLock<Regex> = LazyLock::new(|| re(r"[\x{0}-\x{1f}\x{7f}-\x{9f}\x{61c}\x{200b}-\x{200f}\x{202a}-\x{202e}\x{2066}-\x{2069}\x{feff}]"));

fn clean_text(value: &Value, length: usize) -> String {
    match value.as_str() {
        Some(text) => js::head(&js::one_line(&UNSAFE.replace_all(text, " ")), length).to_owned(),
        None => String::new(),
    }
}

/// Subcommands as the menu takes them: at most 30 on each level, 3 levels, each name once. A name with a
/// space or a mark the menu can't type is dropped with what is under it. A plain string is an option with only a name.
fn clean_command_options(list: &Value, depth: usize) -> Vec<Value> {
    let Some(items) = list.as_array().filter(|_| depth <= OPTION_DEPTH) else { return Vec::new() };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        if out.len() >= OPTION_LIMIT {
            break;
        }
        let raw: Option<Map> = match item {
            Value::String(name) => Some(Map::from_iter([("name".to_owned(), Value::from(name.as_str()))])),
            Value::Object(map) => Some(map.clone()),
            _ => None,
        };
        let Some(raw) = raw else { continue };
        let name = clean_text(raw.at("name"), 40);
        if !OPTION_NAME.is_match(&name) || !seen.insert(name.to_lowercase()) {
            continue;
        }
        let hint = clean_text(if raw.at("hint").is_null() { raw.at("argument-hint") } else { raw.at("hint") }, HINT_LENGTH);
        let options = clean_command_options(raw.at("options"), depth + 1);
        let mut entry = json!({ "name": name, "description": clean_text(raw.at("description"), OPTION_DESCRIPTION) });
        if !hint.is_empty() {
            entry["hint"] = Value::from(hint);
        }
        if !options.is_empty() {
            entry["options"] = Value::Array(options);
        }
        out.push(entry);
    }
    out
}

/// The checks of a script command's text, shared by every way of saving one. Gives the cleaned fields
/// `{ name, description, script, hint?, options? }`.
pub fn clean_script_command(fields: &Value) -> Result<Value> {
    let name = if fields.at("name").is_null() { String::new() } else { js::string(fields.at("name")) };
    let id = js::trim(&name);
    let id = id.strip_prefix('/').unwrap_or(id).to_lowercase();
    if !NAME.is_match(&id) {
        return Err(Error::new("Name the command with lowercase letters, numbers and dashes."));
    }
    if RESERVED_COMMANDS.contains(&id.as_str()) {
        return Err(Error::new(format!("/{id} is a command that Botkins or a model provider already has. Choose another name.")));
    }
    let about = fields.at("description").as_str().map(js::one_line).unwrap_or_default();
    if about.is_empty() || js::len(&about) > 600 {
        return Err(Error::new("Enter a description of up to 600 characters."));
    }
    let Some(script) = fields.at("script").as_str().filter(|script| !js::trim(script).is_empty()) else { return Err(Error::new("Enter the script.")) };
    if js::len(script) > SCRIPT_LENGTH {
        return Err(Error::new("A script can have up to 20,000 characters."));
    }
    if script.contains('\0') {
        return Err(Error::new("A script can't have a null character."));
    }
    let options = fields.at("options");
    if !options.is_null() && !options.is_array() {
        return Err(Error::new("Give the subcommands as a list."));
    }
    let hint = clean_text(fields.at("hint"), HINT_LENGTH);
    let subcommands = clean_command_options(options, 1);
    let mut out = json!({ "name": id, "description": about, "script": script });
    if !hint.is_empty() {
        out["hint"] = Value::from(hint);
    }
    if !subcommands.is_empty() {
        out["options"] = Value::Array(subcommands);
    }
    Ok(out)
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// The revision that a yes is for: a hash of the command's cleaned name, description and script (and,
/// when there are any, the words of its menu). The command line prints it with the script, and nothing
/// is saved unless the caller names this exact one.
pub fn script_revision(fields: &Value) -> Result<String> {
    let cleaned = clean_script_command(fields)?;
    // `original` (the command that this one replaces, when it replaces one) is part of what the yes is for.
    let original = fields.at("original").as_str().map(js::trim).filter(|text| !text.is_empty());
    let hint = cleaned.get("hint");
    let options = cleaned.get("options");
    let mut parts = vec![
        Value::from("script-command-v1"),
        cleaned.at("name").clone(),
        cleaned.at("description").clone(),
        cleaned.at("script").clone(),
        original.map_or(Value::Null, Value::from),
    ];
    if hint.is_some() || options.is_some() {
        parts.push(hint.cloned().unwrap_or_else(|| Value::from("")));
        parts.push(options.cloned().unwrap_or_else(|| json!([])));
    }
    Ok(hex(&Sha256::digest(js::stringify(&Value::Array(parts)).as_bytes())))
}

/// Refuses when `text` invokes a script command and the call has no `{ agreed: true }` mark. `what` says
/// what the call does ("This routine", "This task").
pub fn needs_script_yes(scripts: &dyn Scripting, text: &Value, mark: &Value, what: &str) -> Result<()> {
    let Some(invocation) = scripts.invocation(text.as_str().unwrap_or("")) else { return Ok(()) };
    if mark.is_object() && mark.get("agreed") == Some(&json!(true)) {
        return Ok(());
    }
    let mut lines = vec![format!("{what} runs a script command.")];
    lines.extend(scripts.invocation_lines(&invocation));
    lines.push(String::new());
    lines.push(SCRIPT_YES_HINT.to_owned());
    Err(coded(NEEDS_SCRIPT_YES, lines.join("\n")))
}
