//! Script commands: a slash command that runs a script on this computer, with no model. It follows the
//! parts of `script-commands.mjs` that do not need the workspace: the names, the checks of what a
//! person saves, the revision a yes is for, the words of the saved skill, the reply that a script's end
//! becomes, and the environment a script is handed.
//!
//! What stays with the caller: finding the commands Botkins keeps (`integrations.scriptCommands`), what
//! already invokes one (`whatRuns`), running the script in a chat (`runScriptCommand`), and the tools
//! and cards that let a bot propose one (`scriptCommandTools`, `askToSchedule`).

use std::sync::OnceLock;

use bk_base::json::truthy;
use bk_base::{Error, Json, Result, Value, js, json, refuse};
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::shown::shown_text;
use crate::skill_format::{WS, clean_command_options, clean_hint};
use crate::util::hex;

/// The script's file in the command's folder.
pub const SCRIPT_FILE: &str = "run";
/// The header value that makes a skill a script command.
pub const SCRIPT_KIND: &str = "script";
/// What the host says it can do when it keeps script commands.
pub const SCRIPT_COMMANDS_CAPABILITY: &str = "script-commands-v1";
/// The most characters of a script's output a reply keeps (`routine-script.mjs`).
pub const SCRIPT_OUTPUT: usize = 12000;
/// The most characters a script may have (`routine-script.mjs`).
pub const SCRIPT_LENGTH: usize = 20000;

/// Names that a script command can't take: Botkins' own commands, and the ones that model providers have.
pub const RESERVED_COMMANDS: &[&str] = &[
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

/// Whether the name is one a script command can't take.
pub fn is_reserved(name: &str) -> bool {
    RESERVED_COMMANDS.contains(&name)
}

/// `SCRIPT_NAME`: lowercase letters, numbers and dashes, up to 64.
pub fn is_script_name(name: &str) -> bool {
    static NAME: OnceLock<Regex> = OnceLock::new();
    NAME.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,63}$").expect("a fixed pattern")).is_match(name)
}

/// The SHA-256 of a script, as hex.
pub fn hash_script(script: &str) -> String {
    hex(&Sha256::digest(script.as_bytes()))
}

/// The checks of a script command's text, shared by every way of saving one. Gives the cleaned fields
/// `{ name, description, script, hint?, options? }`.
pub fn clean_script_command(fields: &Value) -> Result<Value> {
    let name = if fields.at("name").is_null() { String::new() } else { js::string(fields.at("name")) };
    let id = js::trim(&name);
    let id = id.strip_prefix('/').unwrap_or(id).to_lowercase();
    if !is_script_name(&id) {
        refuse!("Name the command with lowercase letters, numbers and dashes.");
    }
    if is_reserved(&id) {
        return Err(Error::new(format!("/{id} is a command that Botkins or a model provider already has. Choose another name.")));
    }
    let about = fields.at("description").as_str().map(js::one_line).unwrap_or_default();
    if about.is_empty() || js::len(&about) > 600 {
        refuse!("Enter a description of up to 600 characters.");
    }
    let Some(script) = fields.at("script").as_str().filter(|script| !js::trim(script).is_empty()) else { refuse!("Enter the script.") };
    if js::len(script) > SCRIPT_LENGTH {
        refuse!("A script can have up to 20,000 characters.");
    }
    if script.contains('\0') {
        refuse!("A script can't have a null character.");
    }
    let options = fields.at("options");
    if !options.is_null() && !options.is_array() {
        refuse!("Give the subcommands as a list.");
    }
    let hint = clean_hint(fields.at("hint"));
    let subcommands = clean_command_options(if options.is_null() { &Value::Null } else { options }, 1);
    let mut out = json!({ "name": id, "description": about, "script": script });
    if !hint.is_empty() {
        out["hint"] = Value::from(hint);
    }
    if !subcommands.is_empty() {
        out["options"] = Value::Array(subcommands);
    }
    Ok(out)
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

/// The names (lower case) that a menu's choices take: commands and skills, with their aliases, each once, in the order met. A tool
/// takes none: it is called as `tool:<name>`.
pub fn command_names(choices: &Value) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for choice in choices.as_array().into_iter().flatten() {
        if choice.at("kind").as_str() == Some("Tool") || choice.at("source").as_str() == Some("Script") {
            continue;
        }
        let aliases: Vec<Value> = match choice.at("aliases") {
            Value::Array(list) => list.clone(),
            Value::String(text) => text.chars().map(|c| Value::from(c.to_string())).collect(),
            _ => Vec::new(),
        };
        for word in [choice.at("name"), choice.at("command")].into_iter().chain(aliases.iter()) {
            if let Some(word) = word.as_str() {
                let name = word.strip_prefix('/').unwrap_or(word).to_lowercase();
                if !names.contains(&name) {
                    names.push(name);
                }
            }
        }
    }
    names
}

fn secret_name() -> &'static Regex {
    static SECRET: OnceLock<Regex> = OnceLock::new();
    SECRET.get_or_init(|| {
        Regex::new(
            r"(?i-u)(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|COOKIE|BEARER|AUTH(ORIZATION)?|PRIVATE_?KEY|API_?KEY|ACCESS_?KEY|SECRET_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|SESSION_?KEY|KEYCHAIN)S?($|_)|^NPM_CONFIG__AUTH$|_KEY$",
        )
        .expect("a fixed pattern")
    })
}

/// What a script is handed from Botkins' own environment: nothing that looks like a secret, and of the
/// `BOTKINS_` values only the three that say where Botkins is (a script may run `botkins`). A path to
/// the person's ssh agent is not a key, so it stays.
pub fn scrubbed_environment(env: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    const KEEP_BOTKINS: [&str; 3] = ["BOTKINS_SOCKET", "BOTKINS_DATA_DIR", "BOTKINS_BOT_SHELL"];
    env.into_iter()
        .filter(
            |(name, _)| {
                if name.starts_with("BOTKINS_") { KEEP_BOTKINS.contains(&name.as_str()) } else { name == "SSH_AUTH_SOCK" || !secret_name().is_match(name) }
            },
        )
        .collect()
}

/// The value of `command:` in a SKILL.md header, lower case; "" when there is none.
pub fn command_kind(source: &str) -> String {
    static HEADER: OnceLock<Regex> = OnceLock::new();
    let header = HEADER.get_or_init(|| Regex::new(r"(?s)^---\r?\n(.*?)\r?\n---").expect("a fixed pattern"));
    let Some(found) = header.captures(source) else { return String::new() };
    let text = found.get(1).map_or("", |group| group.as_str());
    // `^command:[ \t]*(.*)$` with the `i` and `m` flags: a line starts after any of JavaScript's line terminators.
    for line in text.split(['\n', '\r', '\u{2028}', '\u{2029}']) {
        let Some(head) = line.get(..8) else { continue };
        if !head.eq_ignore_ascii_case("command:") {
            continue;
        }
        let value = js::trim(line[8..].trim_start_matches([' ', '\t']));
        let chars: Vec<char> = value.chars().collect();
        let value = if chars.len() >= 2 && matches!(chars[0], '"' | '\'') && chars[chars.len() - 1] == chars[0] {
            chars[1..chars.len() - 1].iter().collect::<String>()
        } else {
            value.to_owned()
        };
        return value.to_lowercase();
    }
    String::new()
}

/// The SKILL.md of a script command. Its words say what it is, for a person who opens the folder.
pub fn script_skill_file(fields: &Value) -> String {
    let mut out = format!("---\nname: {}\ndescription: {}", js::string(fields.at("name")), js::stringify(fields.at("description")));
    if truthy(fields.at("hint")) {
        out.push_str(&format!("\nargument-hint: {}", js::stringify(fields.at("hint"))));
    }
    if fields.at("options").as_array().is_some_and(|options| !options.is_empty()) {
        out.push_str(&format!("\noptions: {}", js::stringify(fields.at("options"))));
    }
    let name = js::string(fields.at("name"));
    out.push_str(&format!("\ncommand: {SCRIPT_KIND}\ndisable-model-invocation: true\n---\n\n"));
    out.push_str(&format!("A script command. Typing /{name} in a chat runs the file `{SCRIPT_FILE}` in this folder on this computer, with no model.\n"));
    out.push_str("The words typed after the name are in $BOTKINS_ARGS and on standard input. Change it in Botkins: Settings, Skills.\n");
    out
}

/// A script as a person is shown it: each line safe to read, a tab as four spaces, never cut.
pub fn shown_script(script: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut rest = script;
    loop {
        match rest.find('\n') {
            Some(at) => {
                let line = &rest[..at];
                lines.push(shown_text(&line.strip_suffix('\r').unwrap_or(line).replace('\t', "    ")));
                rest = &rest[at + 1..];
            }
            None => {
                lines.push(shown_text(&rest.replace('\t', "    ")));
                break;
            }
        }
    }
    lines.join("\n")
}

/// A typed `/name words`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Typed {
    /// The command's name, lower case.
    pub name: String,
    /// The words after the name, trimmed.
    pub args: String,
}

/// The name and the words of a typed `/name words`, or `None` when the text isn't one.
pub fn match_script_command(prompt: &str) -> Option<Typed> {
    static TYPED: OnceLock<Regex> = OnceLock::new();
    let typed = TYPED.get_or_init(|| Regex::new(&format!(r"(?s)^/([a-zA-Z0-9][a-zA-Z0-9-]{{0,63}})(?:[{WS}]+(.*))?$")).expect("a fixed pattern"));
    let found = typed.captures(js::trim(prompt))?;
    Some(Typed { name: found[1].to_lowercase(), args: js::trim(found.get(2).map_or("", |group| group.as_str())).to_owned() })
}

/// The script command that a text invokes (`/name words`), if Botkins keeps one of that name. A name
/// that is reserved is a provider's command, not this. `names` are the commands Botkins keeps.
pub fn script_invocation(names: &[&str], text: &str) -> Option<Typed> {
    let typed = match_script_command(text)?;
    if is_reserved(&typed.name) || !names.contains(&typed.name.as_str()) {
        return None;
    }
    Some(typed)
}

/// What a person is told of an invocation before it may be scheduled: the command, its words, and its
/// whole script (`None` when it can't be read now).
pub fn invocation_lines(typed: &Typed, script: Option<&str>) -> Vec<String> {
    let mut lines = vec![
        format!("This runs the script command /{} on this computer, with your account's access, and no model. No model reads it or runs it.", typed.name),
        format!(
            "The words it gets (in $BOTKINS_ARGS and on standard input): {}",
            if typed.args.is_empty() { "none".to_owned() } else { js::quoted(&shown_text(&typed.args)) }
        ),
    ];
    match script {
        None => lines.push("Its script can't be read now.".to_owned()),
        Some(script) => lines.extend(["".to_owned(), "Its script:".to_owned(), shown_script(script)]),
    }
    lines
}

/// What a script command adds to the "/" menu: one choice, as the menu's own choices are.
pub fn script_choice(fields: &Value) -> Value {
    let described = if fields.at("description").is_null() { String::new() } else { js::string(fields.at("description")) };
    let first = described.split('\n').next().unwrap_or("");
    let first = js::head(first, 300);
    let mut out = json!({
        "name": fields.at("name"),
        "command": fields.at("name"),
        "aliases": [],
        "kind": "Command",
        "hint": if truthy(fields.at("hint")) { fields.at("hint").clone() } else { Value::from("[arguments]") },
    });
    if fields.at("options").as_array().is_some_and(|options| !options.is_empty()) {
        out["options"] = fields.at("options").clone();
    }
    out["source"] = Value::from("Script");
    out["description"] = Value::from(if first.is_empty() { "Runs a script on this computer." } else { first });
    out["duringTurn"] = Value::from(false);
    out
}

/// `util.stripVTControlCharacters`.
pub fn strip_vt_control_characters(text: &str) -> String {
    static ANSI: OnceLock<Regex> = OnceLock::new();
    if !text.contains('\u{1b}') && !text.contains('\u{9b}') {
        return text.to_owned();
    }
    let ansi = ANSI.get_or_init(|| {
        Regex::new(
            r"[\x{1b}\x{9b}][\[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z0-9/#&.:=?%@~_]+)*|[a-zA-Z0-9]+(?:;[-a-zA-Z0-9/#&.:=?%@~_]*)*)?(?:\x{7}|\x{1b}\x{5c}|\x{9c}))|(?:(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PR-TZcf-nq-uy=><~]))",
        )
        .expect("a fixed pattern")
    });
    ansi.replace_all(text, "").into_owned()
}

/// The reply that a script's end becomes: its output, then one line when it did not end well. `result`
/// is `{ output, error, stopped, exitCode, signal }`.
pub fn script_reply(name: &str, result: &Value) -> String {
    let stripped = strip_vt_control_characters(&if result.at("output").is_null() { String::new() } else { js::string(result.at("output")) });
    let output = js::trim_end(&stripped);
    let mut lines: Vec<String> = Vec::new();
    if !output.is_empty() {
        let note = if js::len(output) >= SCRIPT_OUTPUT { "(The last 12,000 characters.)\n" } else { "" };
        lines.push(format!("{note}{output}"));
    }
    if truthy(result.at("error")) {
        lines.push(format!("/{name} could not start: {}", js::string(result.at("error"))));
    } else if truthy(result.at("stopped")) {
        lines.push("Stopped.".to_owned());
    } else if result.at("exitCode").is_null() && result.get("exitCode").is_some() {
        lines.push(if truthy(result.at("signal")) {
            format!("/{name} was ended ({}).", js::string(result.at("signal")))
        } else {
            format!("/{name} was ended.")
        });
    } else if result.get("exitCode").and_then(|code| code.as_f64()) != Some(0.0) {
        lines.push(format!("Exit code {}.", result.get("exitCode").map_or_else(|| "undefined".to_owned(), js::string)));
    }
    if lines.is_empty() {
        lines.push("(no output)".to_owned());
    }
    lines.join("\n\n")
}
