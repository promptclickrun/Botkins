//! Standalone hooks ("hooks-v1"): a person's own lifecycle hooks, saved on this computer with no
//! plugin around them. It follows `hooks.mjs`.
//!
//! Each one is a shell command for one event of a chat (the plugin events of [`crate::reading`]),
//! optionally only for some tools or files, for some bots or all of them (bots added later
//! included). They run through the plugins' hook contract: the same input, the same reading of the
//! answer ([`parse_hook_output`]), and they are combined with a turn's plugin hooks so each hook runs
//! once ([`combine_hooks`]).
//!
//! What differs from a plugin's hook: the person wrote the command, so it runs with their `PATH` and
//! home folder in the chat's folder, but never with Botkins' own environment (keys, tokens, the
//! socket). Each run is kept in a short history with a redacted reason when it failed. Nothing here
//! runs a hook except a chat event or the person's Test.
//!
//! Files (in the host's folder, as the JavaScript host keeps them): `hooks.json` (2 spaces, a new line
//! at the end), `hook-runs.jsonl` (one run a line, at most 50 runs a hook), `.botkins-hook-data/<id>/`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use async_trait::async_trait;
use bk_base::json::{Json, number, truthy};
use bk_base::{Error, Map, Result, Value, js, json, now_ms};
use regex::Regex;

use crate::process::{HookOptions, HookRun, run_hook_process};
use crate::reading::EVENTS;
use crate::runtime::{MIN_SECRET_LENGTH, STOP_BLOCKS, SessionHooks, SharedStops, TURN_STOP_BLOCKS, merge_hook_output, new_stops, parse_hook_output};
use crate::shown::shown_text;
use crate::util::{self, sha256_hex};

/// Says that this computer keeps standalone hooks (the `hooks.*` calls).
pub const HOOKS_CAPABILITY: &str = "hooks-v1";
/// The Link calls, by their wire names.
pub const HOOK_METHODS: [&str; 7] = ["hooks.list", "hooks.create", "hooks.update", "hooks.setEnabled", "hooks.remove", "hooks.test", "hooks.runs"];
/// The events that are about one tool call: only these take tool and file conditions.
pub const TOOL_EVENTS: [&str; 3] = ["preToolUse", "postToolUse", "postToolUseFailure"];
/// Limits on a saved hook.
pub mod hook_limits {
    pub const NAME: usize = 80;
    pub const DESCRIPTION: usize = 300;
    pub const COMMAND: usize = crate::reading::limits::HOOK_COMMAND;
    pub const PATTERNS: usize = 20;
    pub const PATTERN: usize = 200;
    pub const BOTS: usize = 200;
    pub const HOOKS: usize = 200;
}
/// Runs kept for each hook.
pub const HOOK_RUNS_KEPT: usize = 50;
const ERROR_KEPT: usize = 1_000;
const DEFAULT_TIMEOUT: f64 = 10.0;
/// What a hook is passed from the host's environment: what a program needs to find tools and a home.
const PASSED: [&str; 19] = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "WINDIR",
];
/// Where Botkins is, so a hook's `botkins chat` reaches this app and not another one. Not a key: what the command line may do is the socket's own rule.
const WHERE: [&str; 2] = ["BOTKINS_SOCKET", "BOTKINS_DATA_DIR"];

/// Every event a hook can be for, in the order a turn meets them.
pub fn hook_events() -> Vec<&'static str> {
    EVENTS.iter().map(|(name, _)| *name).collect()
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

static HIDDEN: LazyLock<Regex> = LazyLock::new(|| re(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]"));
static LINE_ENDS: LazyLock<Regex> = LazyLock::new(|| re(r"[\n\r\x{2028}\x{2029}]"));
static PATCH_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)$"));

fn plain(value: &Value) -> Option<&Map> {
    value.as_object()
}

/// A text of one line: no NUL, no line break, something besides blanks, and at most `max` characters.
fn words(value: &Value, max: usize, what: &str) -> Result<String> {
    let Some(text) = value.as_str() else { return Err(Error::new(what)) };
    let trimmed = js::trim(text);
    if text.contains(['\0', '\r', '\n']) || trimmed.is_empty() || js::len(trimmed) > max {
        return Err(Error::new(what));
    }
    Ok(trimmed.to_owned())
}

/// The event as Botkins names it, from any of its spellings, or nothing.
pub fn hook_event(value: &Value) -> Option<&'static str> {
    let key = if value.is_null() { String::new() } else { js::trim(&js::string(value)).to_lowercase() };
    hook_events().into_iter().find(|event| event.to_lowercase() == key).or(match key.as_str() {
        "userpromptsubmit" => Some("userPromptSubmitted"),
        "stop" => Some("agentStop"),
        "posttoolusefailure" => Some("postToolUseFailure"),
        _ => None,
    })
}

fn patterns(list: &Value, what: &str) -> Result<Option<Vec<String>>> {
    if list.is_null() {
        return Ok(None);
    }
    let Some(items) = list.as_array().filter(|items| items.len() <= hook_limits::PATTERNS) else {
        return Err(Error::new(format!("Give up to {} {what}.", hook_limits::PATTERNS)));
    };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let text = words(item, hook_limits::PATTERN, &format!("Each of the {what} is one line of up to {} characters.", hook_limits::PATTERN))?;
        if !out.contains(&text) {
            out.push(text);
        }
    }
    Ok((!out.is_empty()).then_some(out))
}

/// A hook as it is saved, from what a person, a bot or the command line gave. The refusal is a sentence that says what to fix.
/// `before` is the saved hook an edit starts from.
pub fn normalize_hook(input: &Value, before: &Map) -> Result<Map> {
    let Some(input) = plain(input) else { return Err(Error::new("Check the hook.")) };
    let mut given = before.clone();
    for (key, value) in input {
        given.insert(key.clone(), value.clone());
    }
    let name = words(given.at("name"), hook_limits::NAME, &format!("Give the hook a name of up to {} characters.", hook_limits::NAME))?;
    let event = hook_event(given.at("event")).ok_or_else(|| Error::new(format!("Choose the hook's event: {}.", hook_events().join(", "))))?;
    let command = given.at("command");
    let Some(command) = command.as_str().filter(|command| !js::trim(command).is_empty() && !command.contains('\0') && js::len(command) <= hook_limits::COMMAND)
    else {
        return Err(Error::new(format!("Give the hook a command of up to {} characters.", hook_limits::COMMAND)));
    };
    // What a person reviews is what runs: no direction overrides, zero-width or other hidden characters.
    if HIDDEN.is_match(&command.replace(['\t', '\n'], "")) {
        return Err(Error::new("The hook's command has hidden characters. Remove them, then save it again."));
    }
    let mut conditions: Option<Map> = None;
    let given_conditions = given.at("conditions");
    if !given_conditions.is_null() {
        let Some(map) = plain(given_conditions).filter(|map| map.keys().all(|key| key == "tools" || key == "files")) else {
            return Err(Error::new("Conditions are tools and files."));
        };
        let tools = patterns(map.at("tools"), "tool names")?;
        let files = patterns(map.at("files"), "file patterns")?;
        if (tools.is_some() || files.is_some()) && !TOOL_EVENTS.contains(&event) {
            return Err(Error::new("Tool and file conditions only apply to tool events (preToolUse, postToolUse, postToolUseFailure)."));
        }
        if tools.is_some() || files.is_some() {
            let mut made = Map::new();
            if let Some(tools) = tools {
                made.insert("tools".into(), json!(tools));
            }
            if let Some(files) = files {
                made.insert("files".into(), json!(files));
            }
            conditions = Some(made);
        }
    }
    let mut bots = if given.at("bots").is_null() { json!("all") } else { given.at("bots").clone() };
    if bots != "all" {
        let valid = bots.as_array().is_some_and(|ids| {
            !ids.is_empty() && ids.len() <= hook_limits::BOTS && ids.iter().all(|id| id.as_str().is_some_and(|id| !id.is_empty() && js::len(id) <= 200))
        });
        if !valid {
            return Err(Error::new("Choose which bot runs the hook, or all bots."));
        }
        let mut unique: Vec<Value> = Vec::new();
        for id in bots.as_array().into_iter().flatten() {
            if !unique.contains(id) {
                unique.push(id.clone());
            }
        }
        bots = Value::Array(unique);
    }
    let seconds = if given.at("timeoutSec").is_null() { DEFAULT_TIMEOUT } else { js::to_number(given.at("timeoutSec")) };
    let timeout = (if seconds.is_finite() { seconds } else { DEFAULT_TIMEOUT }).clamp(0.25, 30.0);
    let description = match given.at("description") {
        Value::Null => None,
        Value::String(text) if text.is_empty() => None,
        other => Some(words(other, hook_limits::DESCRIPTION, &format!("Keep the description to one line of up to {} characters.", hook_limits::DESCRIPTION))?),
    };
    let mut hook = Map::new();
    hook.insert("name".into(), json!(name));
    if let Some(description) = description {
        hook.insert("description".into(), json!(description));
    }
    hook.insert("event".into(), json!(event));
    hook.insert("command".into(), json!(command));
    if let Some(conditions) = conditions {
        hook.insert("conditions".into(), Value::Object(conditions));
    }
    hook.insert("bots".into(), bots);
    hook.insert("timeoutSec".into(), number(timeout));
    Ok(hook)
}

/// What a person agreed to run: a rename or a change of bots is not a new revision; a new command, event, condition or time limit is.
pub fn hook_revision(hook: &Value) -> String {
    let conditions = if hook.at("conditions").is_null() { Value::Null } else { hook.at("conditions").clone() };
    sha256_hex(js::stringify(&json!([hook.at("event"), hook.at("command"), conditions, hook.at("timeoutSec")])))
}

const FILE_KEYS: [&str; 7] = ["path", "filePath", "file_path", "file", "filename", "target_file", "notebook_path"];

/// The files a tool call names: its path arguments and the files of a patch.
pub fn files_of(args: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |file: &str| {
        if !out.iter().any(|known| known == file) {
            out.push(file.to_owned());
        }
    };
    // Some harnesses hand a tool's arguments over as JSON text.
    let parsed;
    let args = match args {
        Value::String(text) => match util::parse_json(text) {
            Some(value) => {
                parsed = value;
                &parsed
            }
            None => return Vec::new(),
        },
        other => other,
    };
    let Some(map) = plain(args) else { return Vec::new() };
    for key in FILE_KEYS {
        if let Some(file) = map.at(key).as_str().filter(|file| !file.is_empty()) {
            add(file);
        }
    }
    for key in ["paths", "files"] {
        for item in map.at(key).as_array().into_iter().flatten() {
            if let Some(file) = item.as_str().filter(|file| !file.is_empty()) {
                add(file);
            }
        }
    }
    for key in ["patchText", "patch", "input"] {
        let Some(text) = map.at(key).as_str() else { continue };
        for line in LINE_ENDS.split(text) {
            if let Some(found) = PATCH_LINE.captures(line) {
                add(js::trim(&found[1]));
            }
        }
    }
    out
}

/// A glob as a regular expression: `*` stays in one folder, `**` crosses folders, `?` is one character. A letter is matched in either case.
fn glob_regex(glob: &str, anywhere: bool) -> Option<Regex> {
    let chars: Vec<char> = glob.chars().collect();
    let mut out = String::new();
    let mut at = 0;
    while at < chars.len() {
        let c = chars[at];
        if c == '*' && chars.get(at + 1) == Some(&'*') {
            at += 1;
            if chars.get(at + 1) == Some(&'/') {
                at += 1;
                out.push_str(r"(?:.*/)?");
            } else {
                out.push_str(".*");
            }
        } else if c == '*' {
            out.push_str("[^/]*");
        } else if c == '?' {
            out.push_str("[^/]");
        } else if matches!(c, 'k' | 'K') {
            // (JavaScript does not match the Kelvin sign with a "k", nor the long s with an "s".)
            out.push_str("(?-i:[kK])");
        } else if matches!(c, 's' | 'S') {
            out.push_str("(?-i:[sS])");
        } else if ".+^${}()|[]\\".contains(c) {
            out.push('\\');
            out.push(c);
        } else {
            out.push(c);
        }
        at += 1;
    }
    // (`.` is any character but a line break, as in JavaScript.)
    let out = out.replace(".*", r"[^\n\r\x{2028}\x{2029}]*");
    Regex::new(&format!("(?i)^{}{}$", if anywhere { "(?:[^\\n\\r\\x{2028}\\x{2029}]*/)?" } else { "" }, out)).ok()
}

fn file_match(pattern: &str, path: &str) -> bool {
    let file = path.replace('\\', "/");
    // A pattern without a folder matches the file's name in any folder, as .gitignore reads it.
    if !pattern.contains('/') {
        return glob_regex(pattern, false).is_some_and(|found| found.is_match(file.rsplit('/').next().unwrap_or_default()));
    }
    glob_regex(pattern.strip_prefix("./").unwrap_or(pattern), true).is_some_and(|found| found.is_match(&file))
}

fn tool_match(pattern: &str, name: &Value) -> bool {
    let name = if name.is_null() { String::new() } else { js::string(name) };
    glob_regex(pattern, false).is_some_and(|found| found.is_match(&name))
}

fn string_list(value: &Value) -> Vec<&str> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}

/// Whether a hook's conditions hold for one event's input. A hook with no conditions always runs.
pub fn matches(hook: &Value, input: &Value) -> bool {
    let conditions = hook.at("conditions");
    if !truthy(conditions) {
        return true;
    }
    if !TOOL_EVENTS.contains(&hook.at("event").as_str().unwrap_or_default()) {
        return false;
    }
    let tools = conditions.at("tools");
    if truthy(tools) && !string_list(tools).iter().any(|pattern| tool_match(pattern, input.at("toolName"))) {
        return false;
    }
    let patterns = conditions.at("files");
    if truthy(patterns) {
        let files = files_of(input.at("toolArgs"));
        if !files.iter().any(|file| string_list(patterns).iter().any(|pattern| file_match(pattern, file))) {
            return false;
        }
    }
    true
}

/// The next hook's input: what an earlier hook changed (prompt, arguments, result, reply) passed along.
pub fn carried(input: &Value, out: Option<&Value>) -> Value {
    let Some(out) = out.filter(|out| truthy(out)) else { return input.clone() };
    let mut next = input.as_object().cloned().unwrap_or_default();
    let with = |next: &mut Map, key: &str, value: Value| {
        next.insert(key.to_owned(), value);
    };
    if let Some(prompt) = out.at("modifiedPrompt").as_str() {
        with(&mut next, "prompt", json!(prompt));
    }
    if plain(out.at("modifiedArgs")).is_some() {
        with(&mut next, "toolArgs", out.at("modifiedArgs").clone());
        if next.contains_key("arguments") {
            with(&mut next, "arguments", out.at("modifiedArgs").clone());
        }
    }
    let result = out.at("modifiedResult");
    let mut base = plain(next.at("toolResult")).cloned().unwrap_or_default();
    if let Some(text) = result.as_str() {
        base.insert("textResultForLlm".into(), json!(text));
        with(&mut next, "toolResult", Value::Object(base));
    } else if let Some(fields) = plain(result) {
        for (key, value) in fields {
            base.insert(key.clone(), value.clone());
        }
        with(&mut next, "toolResult", Value::Object(base));
    }
    if let Some(response) = out.at("modifiedResponse").as_str() {
        with(&mut next, "response", json!(response));
    }
    Value::Object(next)
}

// ---- Combining hooks --------------------------------------------------------------------------

/// The handlers of a turn's hooks, by the runtime's name for the event.
#[async_trait]
pub trait HookHandlers: Send + Sync {
    /// The runtime's names of the events there are handlers for.
    fn names(&self) -> Vec<String>;
    /// Runs the handlers for an event, and answers what they decided together. Nothing when they said nothing, or when there is none.
    async fn call(&self, name: &str, input: &Value) -> Option<Value>;
}

#[async_trait]
impl HookHandlers for SessionHooks {
    fn names(&self) -> Vec<String> {
        SessionHooks::names(self).into_iter().map(str::to_owned).collect()
    }
    async fn call(&self, name: &str, input: &Value) -> Option<Value> {
        SessionHooks::call(self, name, input).await
    }
}

struct Combined {
    first: Arc<dyn HookHandlers>,
    second: Arc<dyn HookHandlers>,
}

#[async_trait]
impl HookHandlers for Combined {
    fn names(&self) -> Vec<String> {
        let mut names = self.first.names();
        for name in self.second.names() {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        names
    }

    async fn call(&self, name: &str, input: &Value) -> Option<Value> {
        let in_first = self.first.names().iter().any(|known| known == name);
        let in_second = self.second.names().iter().any(|known| known == name);
        match (in_first, in_second) {
            (true, true) => {
                let a = self.first.call(name, input).await;
                // A denied call is denied: the standalone hooks don't run for a call that won't happen.
                if a.as_ref().is_some_and(|a| a.at("permissionDecision") == "deny") {
                    return a;
                }
                let next = carried(input, a.as_ref());
                let b = self.second.call(name, &next).await;
                let first = merge_hook_output(&Map::new(), a.as_ref().and_then(Value::as_object));
                let merged = merge_hook_output(&first, b.as_ref().and_then(Value::as_object));
                (!merged.is_empty()).then_some(Value::Object(merged))
            }
            (true, false) => self.first.call(name, input).await,
            (false, true) => self.second.call(name, input).await,
            (false, false) => None,
        }
    }
}

/// One turn's hooks from two sources (a plugin session's and the standalone ones), each run once per event: the plugins' first, then
/// the standalone ones, with what the first changed passed on.
pub fn combine_hooks(first: Option<Arc<dyn HookHandlers>>, second: Option<Arc<dyn HookHandlers>>) -> Option<Arc<dyn HookHandlers>> {
    let empty = |hooks: &Option<Arc<dyn HookHandlers>>| hooks.as_ref().is_none_or(|hooks| hooks.names().is_empty());
    if empty(&first) {
        return if second.is_some() { second } else { first };
    }
    if empty(&second) {
        return first;
    }
    Some(Arc::new(Combined { first: first?, second: second? }))
}

struct Authorized {
    hooks: Arc<dyn HookHandlers>,
    authorized: Arc<dyn Fn() -> bool + Send + Sync>,
}

#[async_trait]
impl HookHandlers for Authorized {
    fn names(&self) -> Vec<String> {
        self.hooks.names()
    }
    async fn call(&self, name: &str, input: &Value) -> Option<Value> {
        if (self.authorized)() { self.hooks.call(name, input).await } else { None }
    }
}

/// A plugin session's hooks that stop answering once `authorized()` is false (a plugin switched off, removed, taken from the bot or
/// updated while the turn ran). Applied before [`combine_hooks`], so this gates the plugins' handlers and never the person's standalone hooks.
pub fn authorized_hooks(hooks: Arc<dyn HookHandlers>, authorized: Arc<dyn Fn() -> bool + Send + Sync>) -> Arc<dyn HookHandlers> {
    Arc::new(Authorized { hooks, authorized })
}

// ---- The store --------------------------------------------------------------------------------

/// What the hooks need of the app around them.
pub trait HooksHost: Send + Sync {
    /// The folder of hooks.json, the history and the hooks' own data folders.
    fn dir(&self) -> PathBuf;
    /// Something changed (the list or a history): open pages read it again.
    fn notify(&self) {}
    /// The values of the saved secrets that must not be written down. `None` when they cannot be read.
    fn active_secrets(&self) -> Option<Vec<String>> {
        Some(Vec::new())
    }
    /// A line for a chat's turn, when Botkins stops a hook.
    fn plugin_note(&self, _chat_id: &str, _line: &str) {}
    /// The count of blocks that the plugins of this chat share with the hooks.
    fn stops_for(&self, _chat_id: &str) -> Option<SharedStops> {
        None
    }
    /// A variable of the host's environment.
    fn env_var(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
}

/// Starts a hook command and says how it ended.
#[async_trait]
pub trait ProcessRunner: Send + Sync {
    async fn run(&self, command: &str, input: &Value, options: &HookOptions<'_>) -> HookRun;
}

/// The runner that starts the command through the shell.
pub struct ShellProcess;

#[async_trait]
impl ProcessRunner for ShellProcess {
    async fn run(&self, command: &str, input: &Value, options: &HookOptions<'_>) -> HookRun {
        run_hook_process(command, input, options).await
    }
}

#[derive(Default)]
struct State {
    records: Vec<Map>,
    /// A hook's id and its kept runs, in the order the ids first came.
    history: Vec<(String, Vec<Value>)>,
    chains: HashMap<String, Vec<String>>,
    generation: u64,
    revision: u64,
    appended: usize,
    dirty: bool,
}

struct Shared {
    host: Arc<dyn HooksHost>,
    runner: Arc<dyn ProcessRunner>,
    file: PathBuf,
    runs_file: PathBuf,
    state: Mutex<State>,
}

/// The standalone hooks of one computer.
#[derive(Clone)]
pub struct Hooks {
    shared: Arc<Shared>,
}

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn cut_end(text: &str, max: usize, mut cut: bool) -> String {
    let mut out = text.to_owned();
    if js::len(&out) > max {
        out = js::tail(&out, max).to_owned();
        cut = true;
    }
    if cut {
        out = match out.find('\n') {
            Some(at) => out[at + 1..].to_owned(),
            None => String::new(),
        };
    }
    out
}

fn summary(event: &str, parsed: Option<&Map>) -> Option<String> {
    let parsed = parsed?;
    let mut said: Vec<&str> = Vec::new();
    if parsed.at("permissionDecision") == "deny" {
        said.push("denied the call");
    }
    if parsed.at("permissionDecision") == "ask" {
        said.push("asked the person");
    }
    if truthy(parsed.at("modifiedArgs")) {
        said.push("changed the arguments");
    }
    if truthy(parsed.at("modifiedPrompt")) {
        said.push("changed the message");
    }
    if truthy(parsed.at("modifiedResult")) {
        said.push("changed the result");
    }
    if parsed.at("decision") == "block" {
        said.push(if event == "agentStop" { "kept the turn going" } else { "blocked the message" });
    }
    if truthy(parsed.at("additionalContext")) {
        said.push("added context");
    }
    if truthy(parsed.at("modifiedResponse")) {
        said.push("changed the reply");
    }
    (!said.is_empty()).then(|| said.join(", "))
}

/// What each event's Test sends, shaped as a real event of that kind.
fn sample_input(event: &str, folder: &str) -> Value {
    let base = json!({ "sessionId": "hook-test", "timestamp": bk_base::time::iso(now_ms()), "workingDirectory": folder, "chatId": "hook-test", "botId": "hook-test", "botkinsTest": true });
    let tool = json!({ "toolCallId": "test-call", "toolName": "edit", "toolArgs": { "path": "example.ts", "oldString": "a", "newString": "b" } });
    let agent = json!({ "agentId": "test-agent", "agentType": "botkins-subagent" });
    let extra = match event {
        "sessionStart" => json!({ "source": "new", "initialPrompt": "Hello" }),
        "userPromptSubmitted" => json!({ "prompt": "Hello" }),
        "preToolUse" => tool,
        "postToolUse" => merged(&tool, json!({ "toolResult": { "textResultForLlm": "Edited example.ts", "resultType": "success" } })),
        "postToolUseFailure" => merged(&tool, json!({ "error": "The file was not found." })),
        "agentStop" => json!({ "stopReason": "end_turn", "stopHookActive": false }),
        "subagentStart" => merged(&agent, json!({ "agentDisplayName": "Test" })),
        "subagentStop" => merged(&agent, json!({ "stopReason": "end_turn", "stopHookActive": false, "response": "Done." })),
        "sessionEnd" => json!({ "reason": "complete" }),
        _ => json!({ "error": "The model request failed.", "errorContext": "model_call", "recoverable": true }),
    };
    merged(&base, extra)
}

fn merged(base: &Value, extra: Value) -> Value {
    let mut out = base.as_object().cloned().unwrap_or_default();
    for (key, value) in extra.as_object().into_iter().flatten() {
        out.insert(key.clone(), value.clone());
    }
    Value::Object(out)
}

/// `id.replace(/[^\w-]/g, "_")`: each UTF-16 unit that is no ASCII letter, digit, underscore or dash becomes an underscore.
fn data_name(id: &str) -> String {
    id.chars().flat_map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { vec![c] } else { vec!['_'; c.len_utf16()] }).collect()
}

fn io_failure(what: &str, path: &Path, error: &std::io::Error) -> Error {
    Error::system(format!("{what} {}: {error}", path.display()))
}

/// What one run of a hook is told about where it is.
#[derive(Clone, Debug, Default)]
pub struct RunContext {
    pub chat_id: String,
    pub bot_id: String,
    /// `event` (a chat event) or `test`.
    pub trigger: String,
    /// The chat's working folder, when the event names one.
    pub folder: Option<String>,
    /// The hooks whose own messages started this turn: they don't run in it.
    pub chain: Vec<String>,
}

fn run_context(chat_id: &str, bot_id: &str) -> RunContext {
    RunContext { chat_id: chat_id.to_owned(), bot_id: bot_id.to_owned(), trigger: "event".into(), folder: None, chain: Vec::new() }
}

impl Hooks {
    /// Opens the hooks kept in the host's folder: `hooks.json` and the history.
    pub fn open(host: Arc<dyn HooksHost>, runner: Arc<dyn ProcessRunner>) -> Result<Hooks> {
        let dir = host.dir();
        let file = dir.join("hooks.json");
        let runs_file = dir.join("hook-runs.jsonl");
        let mut state = State::default();
        let saved = fs::read_to_string(&file).ok().and_then(|text| util::parse_json(&text)).or_else(|| (!file.exists()).then(|| json!([])));
        if let Some(Value::Array(rows)) = saved {
            state.records =
                rows.into_iter().filter_map(|row| row.as_object().cloned()).filter(|row| row.at("id").is_string() && row.at("command").is_string()).collect();
        }
        let hooks = Hooks { shared: Arc::new(Shared { host, runner, file, runs_file, state: Mutex::new(state) }) };
        hooks.load_runs()?;
        Ok(hooks)
    }

    fn load_runs(&self) -> Result<()> {
        let Ok(text) = fs::read_to_string(&self.shared.runs_file) else { return Ok(()) };
        let mut lines = 0;
        {
            let mut state = lock(&self.shared.state);
            for line in text.split('\n').filter(|line| !line.is_empty()) {
                lines += 1;
                if let Some(run) = util::parse_json(line).filter(|run| plain(run).is_some() && run.at("hookId").is_string()) {
                    Self::keep(&mut state, run);
                }
            }
        }
        let size = lock(&self.shared.state).history.len();
        if lines > HOOK_RUNS_KEPT * size.max(1) * 2 {
            self.flush()?;
        }
        Ok(())
    }

    fn keep(state: &mut State, run: Value) {
        let id = run.at("hookId").as_str().unwrap_or_default().to_owned();
        let at = match state.history.iter().position(|(known, _)| *known == id) {
            Some(at) => at,
            None => {
                state.history.push((id, Vec::new()));
                state.history.len() - 1
            }
        };
        let list = &mut state.history[at].1;
        list.push(run);
        if list.len() > HOOK_RUNS_KEPT {
            list.drain(..list.len() - HOOK_RUNS_KEPT);
        }
    }

    /// Writes the history again with only the kept runs of hooks that still exist.
    fn flush(&self) -> Result<()> {
        let text = {
            let mut state = lock(&self.shared.state);
            let ids: HashSet<String> = state.records.iter().map(|row| row.at("id").as_str().unwrap_or_default().to_owned()).collect();
            state.history.retain(|(id, _)| ids.contains(id));
            let lines: Vec<String> = state.history.iter().flat_map(|(_, list)| list.iter().map(js::stringify)).collect();
            if lines.is_empty() { String::new() } else { lines.join("\n") + "\n" }
        };
        self.write(&self.shared.runs_file, &text)
    }

    fn write(&self, file: &Path, text: &str) -> Result<()> {
        let dir = self.shared.host.dir();
        fs::create_dir_all(&dir).map_err(|error| io_failure("Could not create", &dir, &error))?;
        let temp = PathBuf::from(format!("{}.tmp-{}-{}", file.display(), std::process::id(), &bk_base::uuid()[..8]));
        write_private(&temp, text.as_bytes(), true).map_err(|error| io_failure("Could not write", &temp, &error))?;
        fs::rename(&temp, file).map_err(|error| io_failure("Could not write", file, &error))
    }

    fn save(&self) -> Result<()> {
        let text = {
            let state = lock(&self.shared.state);
            js::stringify_indented(&Value::Array(state.records.iter().cloned().map(Value::Object).collect()), 2) + "\n"
        };
        self.write(&self.shared.file, &text)?;
        {
            let mut state = lock(&self.shared.state);
            state.generation += 1;
            state.revision += 1;
        }
        self.shared.host.notify();
        Ok(())
    }

    /// Changes with every save and every run, so an open Hooks page reads its list and history again.
    pub fn revision(&self) -> u64 {
        lock(&self.shared.state).revision
    }

    /// Changes with every save.
    pub fn generation(&self) -> u64 {
        lock(&self.shared.state).generation
    }

    fn find_in(state: &State, id: &str) -> Result<Map> {
        state.records.iter().find(|row| row.at("id") == id).cloned().ok_or_else(|| Error::new("That hook can't be found."))
    }

    /// The saved hook with this id.
    pub fn find(&self, id: &str) -> Result<Map> {
        Self::find_in(&lock(&self.shared.state), id)
    }

    fn view_in(state: &State, row: &Map) -> Value {
        let runs = state.history.iter().find(|(id, _)| row.at("id") == id.as_str()).map(|(_, list)| list.as_slice()).unwrap_or_default();
        let mut view = row.clone();
        view.insert("runCount".into(), json!(runs.len()));
        if let Some(last) = runs.last() {
            view.insert("lastRun".into(), last.clone());
        }
        Value::Object(view)
    }

    /// Every hook with its run count and last run.
    pub fn list(&self) -> Vec<Value> {
        let state = lock(&self.shared.state);
        state.records.iter().map(|row| Self::view_in(&state, row)).collect()
    }

    /// One hook with its run count and last run.
    pub fn get(&self, id: &str) -> Result<Value> {
        let state = lock(&self.shared.state);
        Ok(Self::view_in(&state, &Self::find_in(&state, id)?))
    }

    /// Adds a hook. `source` says where it came from (a Marketplace listing), `by` who made it.
    pub fn create(&self, input: &Value, by: Option<&str>, source: Option<&Value>) -> Result<Value> {
        if lock(&self.shared.state).records.len() >= hook_limits::HOOKS {
            return Err(Error::new(format!("This computer has {} hooks. Remove one first.", hook_limits::HOOKS)));
        }
        let hook = normalize_hook(input, &Map::new())?;
        let now = now_ms();
        let mut row = Map::new();
        row.insert("id".into(), json!(format!("hook_{}", &bk_base::uuid().replace('-', "")[..16])));
        for (key, value) in &hook {
            row.insert(key.clone(), value.clone());
        }
        row.insert("enabled".into(), json!(input.at("enabled") != &Value::Bool(false)));
        row.insert("revision".into(), json!(hook_revision(&Value::Object(hook.clone()))));
        row.insert("created".into(), json!(now));
        row.insert("updated".into(), json!(now));
        if let Some(by) = by.filter(|by| !by.is_empty()) {
            row.insert("by".into(), json!(by));
        }
        if let Some(source) = source.filter(|source| plain(source).is_some()) {
            row.insert("source".into(), source.clone());
        }
        lock(&self.shared.state).records.push(row.clone());
        self.save()?;
        let state = lock(&self.shared.state);
        Ok(Self::view_in(&state, &row))
    }

    /// Changes a hook. The fields the patch leaves out stay. A `source` in the patch is ignored: a client cannot say where a hook came from.
    pub fn update(&self, id: &str, patch: &Value) -> Result<Value> {
        self.update_in(id, patch, None)
    }

    /// Changes a hook and says where it came from now, in the same save. For the marketplace, which has the reviewed listing; the patch's own
    /// `source` is still ignored.
    pub fn update_with_source(&self, id: &str, patch: &Value, source: &Value) -> Result<Value> {
        self.update_in(id, patch, Some(source))
    }

    fn update_in(&self, id: &str, patch: &Value, source: Option<&Value>) -> Result<Value> {
        let row = self.find(id)?;
        let empty = Map::new();
        let patch = plain(patch).unwrap_or(&empty);
        let mut rest = Map::new();
        for (key, value) in patch {
            if !["id", "revision", "created", "source", "by", "enabled"].contains(&key.as_str()) {
                rest.insert(key.clone(), value.clone());
            }
        }
        let mut before = Map::new();
        for key in ["name", "description", "event", "command", "conditions", "bots", "timeoutSec"] {
            if let Some(value) = row.get(key) {
                before.insert(key.to_owned(), value.clone());
            }
        }
        let hook = normalize_hook(&Value::Object(rest.clone()), &before)?;
        let mut row = row;
        if rest.at("description").is_null() && rest.contains_key("description") || rest.at("description") == "" {
            row.shift_remove("description");
        }
        if rest.contains_key("conditions") && rest.at("conditions").is_null() {
            row.shift_remove("conditions");
        }
        for (key, value) in &hook {
            row.insert(key.clone(), value.clone());
        }
        row.insert("revision".into(), json!(hook_revision(&Value::Object(hook.clone()))));
        row.insert("updated".into(), json!(now_ms()));
        if !hook.contains_key("conditions") {
            row.shift_remove("conditions");
        }
        if !hook.contains_key("description") {
            row.shift_remove("description");
        }
        if let Some(enabled) = patch.at("enabled").as_bool() {
            row.insert("enabled".into(), json!(enabled));
        }
        if let Some(source) = source.filter(|source| plain(source).is_some()) {
            row.insert("source".into(), source.clone());
        }
        self.replace(id, row.clone());
        self.save()?;
        let state = lock(&self.shared.state);
        Ok(Self::view_in(&state, &row))
    }

    fn replace(&self, id: &str, row: Map) {
        let mut state = lock(&self.shared.state);
        if let Some(found) = state.records.iter_mut().find(|known| known.at("id") == id) {
            *found = row;
        }
    }

    /// Switches a hook on or off.
    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<Value> {
        let mut row = self.find(id)?;
        row.insert("enabled".into(), json!(enabled));
        row.insert("updated".into(), json!(now_ms()));
        self.replace(id, row.clone());
        self.save()?;
        let state = lock(&self.shared.state);
        Ok(Self::view_in(&state, &row))
    }

    /// Removes a hook, its history and its data folder.
    pub fn remove(&self, id: &str) -> Result<Value> {
        let row = self.find(id)?;
        {
            let mut state = lock(&self.shared.state);
            state.records.retain(|known| known.at("id") != row.at("id"));
            state.history.retain(|(known, _)| known != id);
        }
        self.save()?;
        self.flush()?;
        let data = self.shared.host.dir().join(".botkins-hook-data").join(data_name(id));
        if let Err(error) = fs::remove_dir_all(&data)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(io_failure("Could not remove", &data, &error));
        }
        Ok(json!({ "removed": id }))
    }

    /// A hook's own folder for its state, kept across runs and edits and removed with the hook.
    pub fn data_dir(&self, id: &str) -> Result<PathBuf> {
        let dir = self.shared.host.dir().join(".botkins-hook-data").join(data_name(id));
        make_private_dir(&dir).map_err(|error| io_failure("Could not create", &dir, &error))?;
        Ok(dir)
    }

    fn scoped(row: &Map, bot_id: &str) -> bool {
        row.at("bots") == "all" || row.at("bots").as_array().is_some_and(|bots| bots.iter().any(|bot| bot == bot_id))
    }

    /// The hooks that run for this bot now, in the order they were added.
    pub fn for_bot(&self, bot_id: &str) -> Vec<Map> {
        lock(&self.shared.state).records.iter().filter(|row| row.at("enabled") != &Value::Bool(false) && Self::scoped(row, bot_id)).cloned().collect()
    }

    /// A hook's recent runs, newest first.
    pub fn runs(&self, id: &str, limit: &Value) -> Result<Value> {
        self.find(id)?;
        let state = lock(&self.shared.state);
        let list = state.history.iter().find(|(known, _)| known == id).map(|(_, list)| list.as_slice()).unwrap_or_default();
        let wanted = js::to_number(limit);
        let wanted = if wanted.is_nan() || wanted == 0.0 { HOOK_RUNS_KEPT as f64 } else { wanted };
        let count = wanted.trunc().clamp(1.0, HOOK_RUNS_KEPT as f64) as usize;
        let start = list.len().saturating_sub(count);
        Ok(json!({ "runs": list[start..].iter().rev().cloned().collect::<Vec<_>>() }))
    }

    /// The saved secrets that are long enough to look for, longest first. `None` when they cannot be read.
    fn secrets(&self) -> Option<Vec<String>> {
        let list = self.shared.host.active_secrets()?;
        let mut seen = HashSet::new();
        let mut unique: Vec<String> = list.into_iter().filter(|value| js::len(value) >= MIN_SECRET_LENGTH).filter(|value| seen.insert(value.clone())).collect();
        unique.sort_by_key(|value| std::cmp::Reverse(js::len(value)));
        Some(unique)
    }

    fn redact(text: &str, secrets: Option<&[String]>) -> String {
        if text.is_empty() {
            return String::new();
        }
        let Some(secrets) = secrets else { return "[withheld: secrets could not be checked]".to_owned() };
        let mut out = text.to_owned();
        for secret in secrets {
            out = out.split(secret.as_str()).collect::<Vec<_>>().join("[redacted]");
        }
        out
    }

    fn record(&self, run: Value) {
        // A run of skipped attempts in a row (a loop held back) is one record that counts them, not one line each.
        let mut state = lock(&self.shared.state);
        let id = run.at("hookId").as_str().unwrap_or_default().to_owned();
        if run.at("outcome") == "skipped"
            && let Some(last) = state.history.iter_mut().find(|(known, _)| *known == id).and_then(|(_, list)| list.last_mut())
            && last.at("outcome") == "skipped"
            && last.at("note") == run.at("note")
            && last.at("chatId") == run.at("chatId")
        {
            let repeats = last.at("repeats").as_i64().unwrap_or(1) + 1;
            last["repeats"] = json!(repeats);
            last["started"] = run.at("started").clone();
            state.revision += 1;
            state.dirty = true;
            return;
        }
        // A run that ends after its hook was removed leaves no history behind.
        if !state.records.iter().any(|row| row.at("id") == id.as_str()) {
            return;
        }
        Self::keep(&mut state, run.clone());
        let line = js::stringify(&run) + "\n";
        let mut flush = false;
        if append_private(&self.shared.runs_file, line.as_bytes()).is_ok() {
            // The file is written again with only the kept runs once it holds twice as many lines: it stays bounded.
            state.appended += 1;
            if state.dirty || state.appended >= HOOK_RUNS_KEPT * state.records.len().max(1) {
                state.appended = 0;
                state.dirty = false;
                flush = true;
            }
        }
        drop(state);
        if flush {
            // (A history that cannot be written again is tried again at the next run.)
            let _ = self.flush();
        }
        lock(&self.shared.state).revision += 1;
        self.shared.host.notify();
    }

    /// The hooks whose run holds this token now (with the ones that led to that run), or nothing.
    pub fn chain_of(&self, token: &str) -> Option<Vec<String>> {
        lock(&self.shared.state).chains.get(token).cloned()
    }

    /// The environment a person's hook gets: what a program needs to find tools and a home, and Botkins' words for the event. Never Botkins' own keys.
    fn environment(&self, values: Vec<(&str, String)>) -> Vec<(String, String)> {
        let mut env: Vec<(String, String)> = Vec::new();
        let mut put = |key: &str, value: String| match env.iter_mut().find(|(name, _)| name == key) {
            Some(found) => found.1 = value,
            None => env.push((key.to_owned(), value)),
        };
        for name in PASSED.iter().chain(WHERE.iter()) {
            if let Some(value) = self.shared.host.env_var(name) {
                put(name, value);
            }
        }
        put("PYTHONDONTWRITEBYTECODE", "1".to_owned());
        for (key, value) in values {
            put(key, value);
        }
        env
    }

    /// Runs one hook for one event and keeps the run. Answers what the hook said (as the plugins' answers are read), or nothing.
    pub async fn run_one(&self, row: &Map, event: &str, input: &Value, context: &RunContext) -> Result<Option<Map>> {
        let started = now_ms();
        let hook_id = row.at("id").as_str().unwrap_or_default().to_owned();
        let mut base = Map::new();
        base.insert("id".into(), json!(bk_base::uuid()));
        base.insert("hookId".into(), json!(hook_id));
        base.insert("revision".into(), row.at("revision").clone());
        base.insert("event".into(), json!(event));
        base.insert("trigger".into(), json!(context.trigger));
        base.insert("started".into(), json!(started));
        if !context.chat_id.is_empty() {
            base.insert("chatId".into(), json!(context.chat_id));
        }
        if !context.bot_id.is_empty() {
            base.insert("botId".into(), json!(context.bot_id));
        }
        if let Some(tool) = input.at("toolName").as_str() {
            base.insert("toolName".into(), json!(js::head(tool, 200)));
        }
        let with = |fields: Value| {
            let mut run = base.clone();
            for (key, value) in fields.as_object().into_iter().flatten() {
                run.insert(key.clone(), value.clone());
            }
            Value::Object(run)
        };
        // A guard before a tool call that Botkins held back (not the hook's own failure) denies the call:
        // a skipped "block edits to .env" must not let the edit through.
        let held = |note: &str| -> Option<Map> {
            (event == "preToolUse").then(|| {
                let mut denied = Map::new();
                denied.insert("permissionDecision".into(), json!("deny"));
                denied.insert(
                    "permissionDecisionReason".into(),
                    json!(format!("The hook {} couldn't run: {note}", js::head(&shown_text(row.at("name").as_str().unwrap_or_default()), 80))),
                );
                denied
            })
        };
        // No volume limit: a hook runs for every event. It only doesn't run for a turn that its own run started (it sent the message with its
        // BOTKINS_HOOK_CHAIN): that would be a loop, by cause.
        if context.chain.contains(&hook_id) {
            let note = "This turn was started by this hook's own message, so it didn't run again.";
            self.record(with(json!({ "outcome": "skipped", "ms": 0, "note": note })));
            return Ok(held(note));
        }
        let token = bk_base::uuid();
        {
            let mut chain = context.chain.clone();
            chain.push(hook_id.clone());
            lock(&self.shared.state).chains.insert(token.clone(), chain);
        }
        let secrets = self.secrets();
        let data = self.data_dir(&hook_id)?;
        let cwd = context
            .folder
            .as_deref()
            .filter(|folder| !folder.is_empty() && fs::metadata(folder).is_ok_and(|info| info.is_dir()))
            .map_or_else(|| data.clone(), PathBuf::from);
        let redactor = secrets.as_ref().filter(|secrets| !secrets.is_empty()).map(|secrets| {
            let secrets = secrets.clone();
            move |text: &str| Hooks::redact(text, Some(&secrets))
        });
        let overlap = secrets.as_ref().and_then(|secrets| secrets.first()).map_or(0, |secret| js::len(secret));
        let options = HookOptions {
            cwd,
            env: self.environment(vec![
                ("HOOK_DATA", data.to_string_lossy().into_owned()),
                ("BOTKINS_HOOK_ID", hook_id.clone()),
                ("BOTKINS_HOOK_EVENT", event.to_owned()),
                ("BOTKINS_CHAT_ID", context.chat_id.clone()),
                ("BOTKINS_BOT_ID", context.bot_id.clone()),
                ("BOTKINS_HOOK_CHAIN", token.clone()),
            ]),
            timeout_ms: js::round(js::to_number(row.at("timeoutSec")) * 1000.0),
            redact: redactor.as_ref().map(|redactor| redactor as &(dyn Fn(&str) -> String + Sync)),
            redact_overlap: overlap,
        };
        let result = self.shared.runner.run(row.at("command").as_str().unwrap_or_default(), input, &options).await;
        lock(&self.shared.state).chains.remove(&token);
        let parsed = match &secrets {
            Some(secrets) => parse_hook_output(Some(result.output.as_deref().unwrap_or("")), event, secrets),
            None => None,
        };
        let printed = result.output.as_deref().is_some_and(|output| !js::trim(output).is_empty());
        let outcome = if result.timed_out {
            "timedOut"
        } else if result.error.as_deref().is_some_and(|error| !error.is_empty()) {
            "error"
        } else if result.output.is_none() {
            "failed"
        } else {
            "ok"
        };
        let ms = result.ms;
        let error = if outcome == "ok" {
            None
        } else {
            let said =
                result.error.as_deref().filter(|error| !error.is_empty()).or(Some(result.stderr.as_str()).filter(|stderr| !stderr.is_empty())).map_or_else(
                    || {
                        if outcome == "timedOut" {
                            String::new()
                        } else {
                            format!("The command ended with code {}.", result.code.map_or_else(|| "null".to_owned(), |code| code.to_string()))
                        }
                    },
                    str::to_owned,
                );
            let cut = result.error.as_deref().is_none_or(str::is_empty) && !result.stderr.is_empty() && result.stderr_cut;
            Some(cut_end(&Self::redact(js::trim(&said), secrets.as_deref()), ERROR_KEPT, cut)).filter(|text| !text.is_empty())
        };
        // Without the secrets to check, the answer is not read; a guard before a tool call then denies.
        if outcome == "ok" && secrets.is_none() {
            self.record(with(json!({ "outcome": "skipped", "ms": ms, "note": "Botkins couldn't check the answer for secrets, so it was not used." })));
            return Ok(held("its answer couldn't be checked for secrets."));
        }
        let said = summary(event, parsed.as_ref());
        let mut fields = Map::new();
        fields.insert("outcome".into(), json!(outcome));
        fields.insert("ms".into(), json!(ms));
        if let Some(code) = result.code {
            fields.insert("code".into(), json!(code));
        }
        if let Some(error) = error {
            fields.insert("error".into(), json!(error));
        }
        if outcome == "timedOut" {
            fields.insert("note".into(), json!(format!("Stopped after {} seconds.", js::string(row.at("timeoutSec")))));
        }
        if outcome == "ok" && printed && parsed.is_none() {
            fields.insert("note".into(), json!("The hook printed no JSON object, so its output was ignored."));
        }
        if let Some(said) = said {
            fields.insert("result".into(), json!(said));
        }
        self.record(with(Value::Object(fields)));
        Ok(if outcome == "ok" { parsed } else { None })
    }

    /// One turn's standalone hooks for a bot in a chat, as plugin hook handlers, or nothing when none run. Each call checks the saved hook
    /// again: one switched off, removed, taken from this bot or changed since the session opened doesn't run.
    pub fn session(&self, bot_id: &str, chat_id: &str, hook_chain: &[String]) -> Option<HooksSession> {
        let held: Vec<Held> = self
            .for_bot(bot_id)
            .iter()
            .map(|row| Held {
                id: row.at("id").as_str().unwrap_or_default().to_owned(),
                revision: row.at("revision").clone(),
                event: row.at("event").as_str().unwrap_or_default().to_owned(),
            })
            .collect();
        if held.is_empty() {
            return None;
        }
        let stops = self.shared.host.stops_for(chat_id).unwrap_or_else(new_stops);
        let mut handlers: Vec<(&'static str, &'static str, Vec<Held>)> = Vec::new();
        for (event, runtime_name) in EVENTS {
            let mine: Vec<Held> = held.iter().filter(|hook| hook.event == event).cloned().collect();
            if !mine.is_empty() {
                handlers.push((event, runtime_name, mine));
            }
        }
        let ids = held.iter().map(|hook| json!({ "id": hook.id, "revision": hook.revision })).collect();
        Some(HooksSession { hooks: self.clone(), bot_id: bot_id.to_owned(), chat_id: chat_id.to_owned(), chain: hook_chain.to_vec(), stops, handlers, ids })
    }

    /// The plugins' limit on a hook that keeps a turn going ([`STOP_BLOCKS`]), shared with them for the turn.
    fn limit_stop(&self, row: &Map, stops: &SharedStops, input: &Value, parsed: Map, chat_id: &str, counted: bool) -> Map {
        let key = format!("hook:{}", row.at("id").as_str().unwrap_or_default());
        let name = js::head(&shown_text(row.at("name").as_str().unwrap_or_default()), 80).to_owned();
        let mut said: Option<String> = None;
        let answer = {
            let mut stops = stops.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let total = stops.total;
            let own = stops.plugins.entry(key).or_default();
            if input.at("stopHookActive") == &Value::Bool(false) {
                *own = Default::default();
            }
            let mut rest = parsed.clone();
            rest.shift_remove("decision");
            rest.shift_remove("reason");
            if own.blocks >= STOP_BLOCKS {
                if !own.told {
                    said = Some(format!("The hook {name} kept this turn going {STOP_BLOCKS} times. Botkins did not let it do that again."));
                }
                own.told = true;
                rest
            } else if total >= TURN_STOP_BLOCKS {
                if !stops.told_total {
                    said = Some(format!("Hooks kept this turn going {TURN_STOP_BLOCKS} times. Botkins did not let them do that again."));
                }
                stops.told_total = true;
                rest
            } else {
                own.blocks += 1;
                // One end of a turn that hooks keep going is one continuation, however many of them said so.
                if !counted {
                    stops.total += 1;
                }
                parsed
            }
        };
        if let Some(line) = said {
            self.shared.host.plugin_note(chat_id, &line);
        }
        answer
    }

    /// The person's Test: the hook's command with a sample event of its kind, in its own data folder. Nothing goes to a chat.
    pub async fn test(&self, id: &str, sample: Option<&Value>) -> Result<Value> {
        let row = self.find(id)?;
        let event = row.at("event").as_str().unwrap_or_default().to_owned();
        let data = self.data_dir(id)?;
        let mut input = sample_input(&event, &data.to_string_lossy());
        if let Some(sample) = sample.and_then(plain) {
            for (key, value) in sample {
                input[key.as_str()] = value.clone();
            }
        }
        input["botkinsTest"] = json!(true);
        let mut context = run_context("", "");
        context.trigger = "test".into();
        let parsed = self.run_one(&row, &event, &input, &context).await?;
        let run = lock(&self.shared.state).history.iter().find(|(known, _)| known == id).and_then(|(_, list)| list.last().cloned());
        let run = run.unwrap_or(Value::Null);
        let mut out = Map::new();
        out.insert("outcome".into(), if run.at("outcome").is_null() { json!("failed") } else { run.at("outcome").clone() });
        out.insert("ms".into(), if run.at("ms").is_null() { json!(0) } else { run.at("ms").clone() });
        if let Some(parsed) = parsed {
            out.insert("result".into(), Value::Object(parsed));
        }
        for key in ["error", "note"] {
            if truthy(run.at(key)) {
                out.insert(key.into(), run.at(key).clone());
            }
        }
        if !run.at("code").is_null() {
            out.insert("code".into(), run.at("code").clone());
        }
        Ok(Value::Object(out))
    }

    /// The Link and window calls (`hooks.*`) over these hooks, by their wire names.
    pub async fn call(&self, method: &str, args: &[Value]) -> Result<Value> {
        let arg = |at: usize| args.get(at).unwrap_or(&Value::Null);
        let id = || arg(0).as_str().unwrap_or_default();
        match method {
            "hooks.list" => Ok(json!({ "hooks": self.list(), "events": hook_events() })),
            "hooks.create" => self.create(arg(0), Some("owner"), None),
            "hooks.update" => self.update(id(), arg(1)),
            "hooks.setEnabled" => self.set_enabled(id(), arg(1) == &Value::Bool(true)),
            "hooks.remove" => self.remove(id()),
            "hooks.test" => self.test(id(), None).await,
            "hooks.runs" => self.runs(id(), arg(1)),
            other => Err(Error::new(format!("Unknown call: {other}"))),
        }
    }
}

#[derive(Clone)]
struct Held {
    id: String,
    revision: Value,
    event: String,
}

/// One turn's standalone hooks for a bot in a chat.
pub struct HooksSession {
    hooks: Hooks,
    bot_id: String,
    chat_id: String,
    chain: Vec<String>,
    stops: SharedStops,
    handlers: Vec<(&'static str, &'static str, Vec<Held>)>,
    /// The hooks (id and revision) this session has, so a later check can ask whether each is still allowed.
    pub ids: Vec<Value>,
}

#[async_trait]
impl HookHandlers for HooksSession {
    fn names(&self) -> Vec<String> {
        self.handlers.iter().map(|(_, name, _)| (*name).to_owned()).collect()
    }

    async fn call(&self, name: &str, input: &Value) -> Option<Value> {
        let (event, _, mine) = self.handlers.iter().find(|(_, known, _)| *known == name)?;
        let mut combined = Map::new();
        let mut current = input.as_object().cloned().unwrap_or_default();
        if !self.chat_id.is_empty() && !current.contains_key("chatId") {
            current.insert("chatId".into(), json!(self.chat_id));
        }
        if !self.bot_id.is_empty() && !current.contains_key("botId") {
            current.insert("botId".into(), json!(self.bot_id));
        }
        let mut current = Value::Object(current);
        for held in mine {
            let Ok(row) = self.hooks.find(&held.id) else { continue };
            if row.at("enabled") == &Value::Bool(false)
                || row.at("revision") != &held.revision
                || !Hooks::scoped(&row, &self.bot_id)
                || !matches(&Value::Object(row.clone()), &current)
            {
                continue;
            }
            let mut context = run_context(&self.chat_id, &self.bot_id);
            context.folder = current.at("workingDirectory").as_str().map(str::to_owned);
            context.chain = self.chain.clone();
            // (A hook that cannot be run at all, such as one whose folder cannot be made, says nothing.)
            let mut parsed = self.hooks.run_one(&row, event, &current, &context).await.unwrap_or(None);
            if *event == "agentStop"
                && parsed.as_ref().is_some_and(|parsed| parsed.at("decision") == "block")
                && let Some(blocked) = parsed.take()
            {
                parsed = Some(self.hooks.limit_stop(&row, &self.stops, input, blocked, &self.chat_id, combined.at("decision") == "block"));
            }
            combined = merge_hook_output(&combined, parsed.as_ref());
            let denied = parsed.as_ref().is_some_and(|parsed| parsed.at("permissionDecision") == "deny");
            if denied {
                break;
            }
            current = carried(&current, parsed.map(Value::Object).as_ref());
        }
        (!combined.is_empty()).then_some(Value::Object(combined))
    }
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8], create_new: bool) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut options = fs::OpenOptions::new();
    options.write(true).mode(0o600);
    if create_new {
        options.create(true).truncate(true)
    } else {
        options.create(true).append(true)
    };
    options.open(path)?.write_all(bytes)
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8], _create_new: bool) -> std::io::Result<()> {
    fs::write(path, bytes)
}

fn append_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new().create(true).append(true).mode(0o600).open(path)?.write_all(bytes)
    }
    #[cfg(not(unix))]
    {
        fs::OpenOptions::new().create(true).append(true).open(path)?.write_all(bytes)
    }
}

fn make_private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().recursive(true).mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(path)
    }
}
