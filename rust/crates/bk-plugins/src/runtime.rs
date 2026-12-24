//! The host side of plugins-v1. It follows `plugin-runtime.mjs`.
//!
//! A plugin folder is untrusted input. Its skills, agents and commands are projected into a folder of
//! their own (with a small safe manifest, and their headers written again), while its tools and
//! hooks are read by Botkins, so the model runtime never discovers and runs the same file hook a
//! second time.
//!
//! What a plugin starts is not read here: [`plugin_starts`] reads the plugin's files, and the
//! description a person agreed to comes from the same call. This file gives each thing its values
//! and starts it. A program or a hook that is not in that answer is never started from here.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use async_trait::async_trait;
use bk_base::json::{Json, truthy};
use bk_base::{Error, Map, Result, Value, js, json};
use regex::Regex;

use crate::launcher::{self, encode_spec};
use crate::process::{HookOptions, MAX_HOOK_OUTPUT, run_hook_process};
use crate::reading::{BUILT_IN_VALUES, EVENTS, PLACEHOLDER, Server, Starts, folder_reader, handed_on, is_reserved, plugin_starts};
use crate::shown::shown_text;
use crate::skill_format::{NOT_DOT, WS, clean_hint, header_command_options};
use crate::util::{self, cmp_utf16, entries, from_entries, sha256_hex, system_join};

/// The most that a hook's answer may add as text (context, a replacement for a response).
pub const MAX_CONTEXT: usize = 12_000;
/// The most that a hook may make of a prompt or of an expanded command.
pub const MAX_PROMPT: usize = 100_000;
/// A secret shorter than this would match a word of a command by accident, so it is not looked for there.
pub const MIN_SECRET_LENGTH: usize = 4;
/// How many times in a row one plugin's hook may stop a turn from ending. A hook for the end of a
/// turn (`agentStop`) can answer "block", and the runtime then starts one more turn of the model, and
/// asks the hook again at the end of that one. Each turn is paid for by the person. A hook that
/// checks the bot's work ("run the tests before you stop") needs to send it back a few times. One that
/// sent it back three times and is still not content will not be content the fourth time. After this
/// many, a block from that plugin is not passed on, and the turn's activity says so.
pub const STOP_BLOCKS: u32 = 3;
/// How many times in a row all plugins together may stop one turn from ending. Two plugins that each use
/// their three are six; more than that is a turn that does not end, at the person's cost. It is counted for
/// the whole turn: only the app's start of the next turn resets it, not the runtime's word `stopHookActive`.
pub const TURN_STOP_BLOCKS: u32 = 6;

static SECRET_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)").expect("a fixed pattern"));
static SETTING_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").expect("a fixed pattern"));
static UNSAFE_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^A-Za-z0-9._-]+").expect("a fixed pattern"));
static DRIVE_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z]:[\\/]").expect("a fixed pattern"));
static PROMPT_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$").expect("a fixed pattern"));
static TOOL_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_./*:@ -]{1,200}$").expect("a fixed pattern"));
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("[{WS}]+")).expect("a fixed pattern"));
static AGENT_SUFFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)(?:\.agent)?\.md$").expect("a fixed pattern"));
static COMMAND_SUFFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)(?:\.prompt)?\.md$").expect("a fixed pattern"));
static SKILL_FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^skill\.md$").expect("a fixed pattern"));
static MARKDOWN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)\.md$").expect("a fixed pattern"));
static BLOCK_MARK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[>|][+-]?$").expect("a fixed pattern"));
static HEADER_BLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)").expect("a fixed pattern"));
static LINE_BREAK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n").expect("a fixed pattern"));
static CONTINUATION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[ \t]|-[ \t]|[ \t]*$)").expect("a fixed pattern"));
static COMMENT_TAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"[ \t]+#[^{NOT_DOT}]*$")).expect("a fixed pattern"));

// ---- Names and ids ----------------------------------------------------------------------------

/// `text(value, max)`: a text that is short enough and has no NUL character.
fn text(value: &str, max: usize) -> Option<&str> {
    (js::len(value) <= max && !value.contains('\0')).then_some(value)
}

/// A name that is safe to use as a folder name or a part of a key. `fallback` stands for one that has nothing left.
pub fn safe_id(value: &str, fallback: &str) -> String {
    let dashed = UNSAFE_ID.replace_all(value, "-");
    let trimmed = dashed.trim_matches('-');
    let id = js::head(trimmed, 80);
    if id.is_empty() || id == "." || id == ".." { fallback.to_owned() } else { id.to_owned() }
}

/// `String(value ?? "")` of a plugin's field.
fn id_or_empty(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js::string(value),
    }
}

/// `String(plugin.id)`: a plugin with no id is "undefined".
fn id_text(plugin: &Value) -> String {
    plugin.get("id").map_or_else(|| "undefined".to_owned(), js::string)
}

/// The stable key for one plugin's tool in the model runtime.
pub fn plugin_server_name(id: &str, name: &str) -> String {
    let hash = &sha256_hex(format!("{id}\0{name}"))[..10];
    format!("plugin_{}__{}_{hash}", safe_id(id, "plugin"), safe_id(name, "server"))
}

/// The tools of a plugin that sign in through a browser, for the manager. No values are read.
pub fn plugin_oauth_servers(plugin: &Value) -> Vec<Value> {
    let Some(folder) = plugin.at("folder").as_str().filter(|folder| !folder.is_empty()) else { return Vec::new() };
    let id = id_or_empty(plugin.get("id"));
    let starts = plugin_starts(&folder_reader(Path::new(folder)));
    starts
        .servers
        .iter()
        .filter_map(|server| match server {
            Server::Remote { name, url, oauth: Some(oauth), kind: _, headers: _ } => {
                let mut value = json!({ "name": plugin_server_name(&id, name), "url": url });
                if let Some(client) = oauth.client_id.as_ref().filter(|client| !client.is_empty()) {
                    value["clientId"] = json!(client);
                }
                value["manifestName"] = json!(name);
                Some(value)
            }
            _ => None,
        })
        .collect()
}

// ---- Settings and secrets ---------------------------------------------------------------------

/// The one rule for "this setting is secret": the catalog says so, or its name sounds like one. The runtime and the manager both ask here.
pub fn secret_field(field: &Value) -> bool {
    field.at("secret") == &Value::Bool(true) || field.at("sensitive") == &Value::Bool(true) || SECRET_NAME.is_match(&field_key_text(field))
}

/// `String(field?.key ?? "")`.
fn field_key_text(field: &Value) -> String {
    match field.get("key") {
        None | Some(Value::Null) => String::new(),
        Some(key) => js::string(key),
    }
}

/// One entry of a plugin's settings, as a field and its key.
struct Field {
    key: String,
    body: Value,
}

fn config_entries(plugin: &Value, manifest: Option<&Map>) -> Vec<Field> {
    let mut out: Vec<Field> = Vec::new();
    match plugin.at("config") {
        Value::Array(items) => {
            for item in items {
                let Some(object) = item.as_object() else { continue };
                let key = object
                    .get("key")
                    .filter(|key| !key.is_null())
                    .or_else(|| object.get("name"))
                    .and_then(Value::as_str)
                    .and_then(|key| text(key, 200))
                    .map(js::trim);
                if let Some(key) = key.filter(|key| !key.is_empty()) {
                    out.push(Field { key: key.to_owned(), body: item.clone() });
                }
            }
        }
        Value::Object(config) => {
            for (key, item) in entries(config) {
                out.push(Field { key: key.clone(), body: if item.is_object() { item.clone() } else { json!({}) } });
            }
        }
        _ => {}
    }
    let declared =
        manifest.map(|manifest| manifest.at("userConfig")).filter(|value| !value.is_null()).or_else(|| manifest.map(|manifest| manifest.at("settings")));
    if let Some(Value::Object(declared)) = declared {
        for (key, item) in entries(declared) {
            if !out.iter().any(|field| &field.key == key) {
                out.push(Field { key: key.clone(), body: if item.is_object() { item.clone() } else { json!({}) } });
            }
        }
    }
    // (The key of an entry is its own: it is put over a `key` that the entry has.)
    for field in &mut out {
        field.body.fields_put_key(&field.key);
    }
    out
}

trait PutKey {
    fn fields_put_key(&mut self, key: &str);
}

impl PutKey for Value {
    fn fields_put_key(&mut self, key: &str) {
        if let Value::Object(map) = self {
            map.insert("key".to_owned(), Value::String(key.to_owned()));
        }
    }
}

/// What a plugin's settings give: the values a hook or a tool may use, and the secrets to take out of what comes back.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Approved {
    /// Each approved setting and its value, in the order of the settings.
    pub settings: Vec<(String, String)>,
    /// Every saved value, longest first. All are taken out of hook output.
    pub secrets: Vec<String>,
    /// The values of settings that are secret, longest first. A tool with one of them in a word of its line is not started.
    pub secret_values: Vec<String>,
}

fn longest_first(list: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut unique: Vec<String> = list.into_iter().filter(|item| seen.insert(item.clone())).collect();
    unique.sort_by_key(|item| std::cmp::Reverse(js::len(item)));
    unique
}

/// The settings of a plugin that its person approved, with their saved values.
pub fn approved_settings(plugin: &Value, manifest: Option<&Map>) -> Approved {
    let empty = Map::new();
    let values = plugin.at("values").as_object().unwrap_or(&empty);
    let mut settings: Vec<(String, String)> = Vec::new();
    let mut secrets = Vec::new();
    let mut secret_values = Vec::new();
    for (_, value) in entries(values) {
        if let Some(value) = value.as_str().filter(|value| js::len(value) <= 8_000 && !value.contains('\0') && !value.is_empty()) {
            secrets.push(value.to_owned());
        }
    }
    for field in config_entries(plugin, manifest) {
        let key = &field.key;
        if !SETTING_KEY.is_match(key) || is_reserved(key) {
            continue;
        }
        let body = &field.body;
        if ["set", "approved", "enabled", "configured"].iter().any(|flag| body.at(flag) == &Value::Bool(false)) {
            continue;
        }
        let secret = secret_field(body);
        let mut value = values.get(key).and_then(Value::as_str);
        if value.is_none() && !secret {
            value = body.at("value").as_str();
        }
        if value.is_none() && !secret {
            value = body.at("default").as_str();
        }
        let Some(value) = value.filter(|value| js::len(value) <= 8_000 && !value.contains('\0')) else { continue };
        // (A text assigned to `__proto__` of an object is no setting.)
        if key != "__proto__" {
            match settings.iter_mut().find(|(name, _)| name == key) {
                Some(found) => found.1 = value.to_owned(),
                None => settings.push((key.clone(), value.to_owned())),
            }
        }
        // Supplied values can be saved credentials even when a catalog omitted sensitive metadata. They are all redacted from hook
        // output; only approved fields are made available to a hook. A tool is held back only for a value of a secret field: a plain
        // default such as 8080 or true is no reason. (A secret shorter than 4 characters would match a word by accident.)
        if secret && js::len(value) >= MIN_SECRET_LENGTH {
            secret_values.push(value.to_owned());
        }
    }
    Approved { settings, secrets: longest_first(secrets), secret_values: longest_first(secret_values) }
}

/// The text with each secret in it replaced.
pub fn redact_text(value: &str, secrets: &[String]) -> String {
    let mut result = value.to_owned();
    for secret in secrets.iter().filter(|secret| !secret.is_empty()) {
        result = result.split(secret.as_str()).collect::<Vec<_>>().join("[redacted]");
    }
    result
}

/// The value with each secret taken out of every text in it: six levels deep, a hundred members in each.
pub fn redact_value(value: &Value, secrets: &[String], depth: usize) -> Value {
    match value {
        Value::String(text) => Value::String(redact_text(text, secrets)),
        Value::Array(items) if depth <= 6 => Value::Array(items.iter().take(100).map(|item| redact_value(item, secrets, depth + 1)).collect()),
        Value::Object(map) if depth <= 6 => Value::Object(from_entries(
            entries(map).into_iter().take(100).map(|(key, item)| (js::head(key, 200).to_owned(), redact_value(item, secrets, depth + 1))),
        )),
        other => other.clone(),
    }
}

// ---- What a hook answers ----------------------------------------------------------------------

/// What a hook's answer is read as, for the event it was run for. Nothing when it is no object on the last line.
pub fn parse_hook_output(raw: Option<&str>, event: &str, secrets: &[String]) -> Option<Map> {
    let raw = raw.filter(|raw| js::len(raw) <= MAX_HOOK_OUTPUT)?;
    let line = LINE_BREAK.split(js::trim(raw)).filter(|line| !line.is_empty()).last()?;
    let parsed: Value = util::parse_json(line)?;
    let parsed_map = parsed.as_object()?;
    let mut safe = Map::new();
    let add_string = |safe: &mut Map, key: &str, max: usize| {
        if let Some(text) = parsed_map.get(key).and_then(Value::as_str) {
            safe.insert(key.to_owned(), Value::String(redact_text(js::head(text, max), secrets)));
        }
    };
    add_string(&mut safe, "additionalContext", MAX_CONTEXT);
    let blocked = parsed.at("decision") == "block";
    match event {
        "userPromptSubmitted" => {
            add_string(&mut safe, "modifiedPrompt", MAX_PROMPT);
            add_string(&mut safe, "reason", 2_000);
            if blocked {
                safe.insert("decision".to_owned(), json!("block"));
            }
        }
        "preToolUse" => {
            // An installed plugin may deny or ask, but never silently grant a permission Botkins did not grant.
            if let Some(decision) = parsed.at("permissionDecision").as_str().filter(|decision| *decision == "deny" || *decision == "ask") {
                safe.insert("permissionDecision".to_owned(), json!(decision));
            }
            add_string(&mut safe, "permissionDecisionReason", 2_000);
            if let Some(args) = parsed_map.get("modifiedArgs") {
                safe.insert("modifiedArgs".to_owned(), redact_value(args, secrets, 0));
            }
        }
        "postToolUse" => {
            if let Some(result) = parsed_map.get("modifiedResult") {
                safe.insert("modifiedResult".to_owned(), redact_value(result, secrets, 0));
            }
        }
        "errorOccurred" => {
            if let Some(handling) = parsed.at("errorHandling").as_str().filter(|handling| ["retry", "skip", "abort"].contains(handling)) {
                safe.insert("errorHandling".to_owned(), json!(handling));
            }
            if let Some(count) = parsed.at("retryCount").as_f64().filter(|count| count.is_finite()) {
                safe.insert("retryCount".to_owned(), json!(count.floor().clamp(0.0, 2.0) as i64));
            }
            add_string(&mut safe, "userNotification", 2_000);
        }
        "agentStop" => {
            if blocked {
                safe.insert("decision".to_owned(), json!("block"));
            }
            add_string(&mut safe, "reason", 2_000);
        }
        "subagentStop" => add_string(&mut safe, "modifiedResponse", MAX_CONTEXT),
        "sessionEnd" => {
            add_string(&mut safe, "sessionSummary", MAX_CONTEXT);
            if let Some(actions) = parsed.at("cleanupActions").as_array() {
                let kept: Vec<Value> =
                    actions.iter().take(20).filter_map(Value::as_str).map(|item| Value::String(redact_text(js::head(item, 500), secrets))).collect();
                safe.insert("cleanupActions".to_owned(), Value::Array(kept));
            }
        }
        _ => {}
    }
    Some(safe)
}

/// Puts one hook's answer over the answers before it: contexts are joined, a denial stays, a block stays.
pub fn merge_hook_output(current: &Map, output: Option<&Map>) -> Map {
    let Some(output) = output else { return current.clone() };
    let mut next = current.clone();
    if let Some(context) = output.get("additionalContext").and_then(Value::as_str).filter(|context| !context.is_empty()) {
        let before = next.at("additionalContext").as_str().filter(|before| !before.is_empty());
        let joined = before.into_iter().chain([context]).collect::<Vec<_>>().join("\n\n");
        next.insert("additionalContext".to_owned(), Value::String(js::head(&joined, MAX_CONTEXT).to_owned()));
    }
    for key in [
        "modifiedPrompt",
        "modifiedArgs",
        "modifiedResult",
        "permissionDecisionReason",
        "errorHandling",
        "retryCount",
        "userNotification",
        "sessionSummary",
        "cleanupActions",
    ] {
        if let Some(value) = output.get(key) {
            next.insert(key.to_owned(), value.clone());
        }
    }
    let decision = output.at("permissionDecision").as_str();
    if decision == Some("deny") || (decision == Some("ask") && next.at("permissionDecision") != "deny") {
        next.insert("permissionDecision".to_owned(), output.at("permissionDecision").clone());
    }
    if output.at("decision") == "block" {
        next.insert("decision".to_owned(), json!("block"));
    }
    if truthy(output.at("reason")) {
        next.insert("reason".to_owned(), output.at("reason").clone());
    }
    if truthy(output.at("modifiedResponse")) {
        next.insert("modifiedResponse".to_owned(), output.at("modifiedResponse").clone());
    }
    next
}

// ---- Running hooks ----------------------------------------------------------------------------

/// Starts a hook command. It answers its standard output when the command ended with code 0, else nothing.
#[async_trait]
pub trait HookRunner: Send + Sync {
    /// Runs `command` in `cwd` with exactly `env`, `input` as JSON on its standard input, and the limit.
    async fn run(&self, command: &str, input: &Value, cwd: &Path, env: &[(String, String)], timeout_ms: f64) -> Option<String>;
}

/// The runner that starts the command through the shell. See [`run_hook_process`].
pub struct ShellRunner;

#[async_trait]
impl HookRunner for ShellRunner {
    async fn run(&self, command: &str, input: &Value, cwd: &Path, env: &[(String, String)], timeout_ms: f64) -> Option<String> {
        let options = HookOptions { cwd: cwd.to_path_buf(), env: env.to_vec(), timeout_ms, redact: None, redact_overlap: 0 };
        run_hook_process(command, input, &options).await.output
    }
}

/// What one plugin has done to stop a turn from ending.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PluginStop {
    pub blocks: u32,
    pub told: bool,
}

/// The count of blocks of one chat's turn. The caller keeps it, so a session that is opened again in the middle of a turn goes on with it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stops {
    pub plugins: HashMap<String, PluginStop>,
    pub total: u32,
    pub told_total: bool,
}

/// A count of blocks that can be shared between sessions of one chat.
pub type SharedStops = Arc<Mutex<Stops>>;

/// A new count, for a chat that has none.
pub fn new_stops() -> SharedStops {
    Arc::new(Mutex::new(Stops::default()))
}

/// One line for the turn's activity, when Botkins itself stops something of a plugin.
pub type Note = Arc<dyn Fn(&str) + Send + Sync>;
/// Whether a plugin's installed copy is still what was installed (and allowed): `false` ends its hooks.
pub type Intact = Arc<dyn Fn(&str) -> bool + Send + Sync>;

struct HookSpec {
    command: String,
    env: Vec<(String, String)>,
    timeout_ms: f64,
}

struct PluginHooksInner {
    plugin_id: String,
    folder: PathBuf,
    event: &'static str,
    hooks: Vec<HookSpec>,
    secrets: Vec<String>,
    chat_id: String,
    bot_id: String,
    stops: SharedStops,
    note: Option<Note>,
    intact: Option<Intact>,
    runner: Arc<dyn HookRunner>,
}

/// One plugin's hooks for one event.
#[derive(Clone)]
pub struct PluginHooks {
    inner: Arc<PluginHooksInner>,
}

fn set_field(map: &mut Map, key: &str, value: Value) {
    map.insert(key.to_owned(), value);
}

impl PluginHooks {
    /// Runs the hooks in the order of the plan, each with the event (as the earlier ones changed it) on its input, and answers
    /// what they decided together. Nothing when none of them said anything.
    pub async fn call(&self, input: &Value) -> Option<Value> {
        let this = &*self.inner;
        let mut combined = Map::new();
        let mut current = input.as_object().cloned().unwrap_or_default();
        if !this.chat_id.is_empty() && !current.contains_key("chatId") {
            current.insert("chatId".to_owned(), json!(this.chat_id));
        }
        if !this.bot_id.is_empty() && !current.contains_key("botId") {
            current.insert("botId".to_owned(), json!(this.bot_id));
        }
        for hook in &this.hooks {
            // The installed copy is looked at again before each hook: a hook starts minutes after the session opened.
            if this.intact.as_ref().is_some_and(|intact| !intact(&this.plugin_id)) {
                break;
            }
            let output = this.runner.run(&hook.command, &Value::Object(current.clone()), &this.folder, &hook.env, hook.timeout_ms).await;
            let parsed = parse_hook_output(output.as_deref(), this.event, &this.secrets);
            combined = merge_hook_output(&combined, parsed.as_ref());
            if let Some(parsed) = &parsed {
                if truthy(parsed.at("modifiedPrompt")) {
                    set_field(&mut current, "prompt", parsed.at("modifiedPrompt").clone());
                }
                if truthy(parsed.at("modifiedArgs")) {
                    set_field(&mut current, "toolArgs", parsed.at("modifiedArgs").clone());
                    set_field(&mut current, "arguments", parsed.at("modifiedArgs").clone());
                }
            }
        }
        if this.event == "agentStop" {
            self.count_blocks(&mut combined, input.at("stopHookActive") == &Value::Bool(false));
        }
        (!combined.is_empty()).then(|| Value::Object(combined))
    }

    fn count_blocks(&self, combined: &mut Map, first_end: bool) {
        let this = &*self.inner;
        let mut said: Vec<String> = Vec::new();
        {
            let mut stops = this.stops.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let total = stops.total;
            let own = stops.plugins.entry(this.plugin_id.clone()).or_default();
            // The runtime says whether this end of a turn follows a block (`stopHookActive`). A first end starts a new count for this
            // plugin. Without that word the count of the plugin goes on until the app starts the next turn.
            if first_end {
                *own = PluginStop::default();
            }
            if combined.at("decision") == "block" {
                // The plugin's own limit is asked first: it names the plugin. The turn's limit stops a plugin that is still within its own.
                if own.blocks >= STOP_BLOCKS {
                    combined.shift_remove("decision");
                    combined.shift_remove("reason");
                    if !own.told {
                        said.push(format!(
                            "The plugin {} kept this turn going {STOP_BLOCKS} times. Botkins did not let it do that again.",
                            js::head(&shown_text(&this.plugin_id), 80)
                        ));
                    }
                    own.told = true;
                } else if total >= TURN_STOP_BLOCKS {
                    combined.shift_remove("decision");
                    combined.shift_remove("reason");
                    if !stops.told_total {
                        said.push(format!("Plugins kept this turn going {TURN_STOP_BLOCKS} times. Botkins did not let them do that again."));
                    }
                    stops.told_total = true;
                } else {
                    own.blocks += 1;
                    stops.total += 1;
                }
            }
        }
        if let Some(note) = &this.note {
            for line in said {
                note(&line);
            }
        }
    }
}

/// The hooks of all the plugins of a session, by the runtime's name for the event.
#[derive(Clone, Default)]
pub struct SessionHooks {
    handlers: Vec<(&'static str, Vec<PluginHooks>)>,
}

impl SessionHooks {
    /// The runtime's names of the events that a plugin has a hook for, in the order they first came.
    pub fn names(&self) -> Vec<&'static str> {
        self.handlers.iter().map(|(name, _)| *name).collect()
    }

    /// Runs the hooks of every plugin for an event, in the order of the plugins, and answers what they decided together.
    pub async fn call(&self, name: &str, input: &Value) -> Option<Value> {
        let (_, list) = self.handlers.iter().find(|(known, _)| *known == name)?;
        let mut merged = Map::new();
        for hooks in list {
            let answer = hooks.call(input).await;
            merged = merge_hook_output(&merged, answer.as_ref().and_then(Value::as_object));
        }
        (!merged.is_empty()).then(|| Value::Object(merged))
    }
}

// ---- The files of a session -------------------------------------------------------------------

/// Which kind of header a file has.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Agent,
    Skill,
    Command,
}

impl Kind {
    fn allowed(self) -> &'static [&'static str] {
        // `argument-hint` and `options` are only words for the "/" menu (see `skill_format`).
        match self {
            Kind::Agent => &["name", "description", "model", "tools", "disable-model-invocation", "user-invocable", "infer"],
            Kind::Skill => &["name", "description", "argument-hint", "options", "disable-model-invocation", "user-invocable"],
            Kind::Command => &["name", "description", "argument-hint", "disable-model-invocation"],
        }
    }

    /// The kind by its word (`agent`, `skill`, `command`).
    pub fn parse(word: &str) -> Option<Kind> {
        match word {
            "agent" => Some(Kind::Agent),
            "skill" => Some(Kind::Skill),
            "command" => Some(Kind::Command),
            _ => None,
        }
    }
}

/// The keys that hold a thing back, each with the value that holds it back most.
const HOLDING_BACK: [(&str, bool); 3] = [("disable-model-invocation", true), ("user-invocable", false), ("infer", false)];
const HEADER_ORDER: [&str; 9] = ["name", "description", "model", "tools", "argument-hint", "options", "disable-model-invocation", "user-invocable", "infer"];

/// A file as Botkins hands it on: its new header, what was read of the old one, and the text below.
#[derive(Clone, Debug, PartialEq)]
pub struct Plain {
    pub text: String,
    pub fields: Map,
    pub body: String,
}

fn header_scalar(value: &str) -> String {
    let word = js::trim(value);
    if word.len() >= 2 && word.starts_with('"') && word.ends_with('"') {
        if let Ok(Value::String(text)) = serde_json::from_str::<Value>(word) {
            return text;
        }
        if let Ok(other) = serde_json::from_str::<Value>(word) {
            return js::string(&other);
        }
    }
    if word.len() >= 2 && word.starts_with('\'') && word.ends_with('\'') {
        return word[1..word.len() - 1].replace("''", "'");
    }
    COMMENT_TAIL.replace(word, "").into_owned()
}

/// The header of an agent, a skill or a command file (its front matter) as Botkins hands it on.
///
/// The runtime reads that header by itself, and a header can carry more than anybody was shown: `mcp-servers` and `hooks` start
/// things, and `allowed-tools` can let a skill use the shell with no question. So the header is written again from a short list of
/// keys for each kind, and nothing else gets through. The text below the header stays as it is. The new header is the first thing in
/// the file whatever the old one looked like. A header that this code reads in another way than the runtime does can therefore not get
/// through: the runtime sees the new one. A key that only holds a thing back is kept when it says `true` or `false`. Dropping it would
/// let the thing do more, so a value that cannot be read falls to the side that holds back.
pub fn plain_file(source: &str, kind: Kind) -> Plain {
    let allowed = kind.allowed();
    let whole = source.strip_prefix('\u{feff}').unwrap_or(source);
    // A header after blank space is still a header (the runtime may read it as one), so it is replaced too, not left as text below the new one.
    let bare = js::trim_start(whole);
    let found = HEADER_BLOCK.captures(bare);
    let lines: Vec<String> = found.as_ref().map(|found| LINE_BREAK.split(&found[1]).map(str::to_owned).collect()).unwrap_or_default();
    let body = found.as_ref().map_or(whole, |found| &bare[found[0].len()..]).to_owned();
    let key_line = Regex::new(&format!(r"^({})[ \t]*:[ \t]*([^{NOT_DOT}]*)$", allowed.join("|"))).expect("a fixed pattern");
    let mut fields = Map::new();
    let mut index = 0;
    while index < lines.len() {
        let Some(line) = key_line.captures(&lines[index]) else {
            index += 1;
            continue;
        };
        let (key, rest) = (line[1].to_owned(), line[2].to_owned());
        if fields.contains_key(&key) {
            index += 1;
            continue;
        }
        let mut more: Vec<String> = Vec::new();
        while index + 1 < lines.len() && CONTINUATION.is_match(&lines[index + 1]) {
            index += 1;
            more.push(js::trim(&lines[index]).to_owned());
        }
        let below: Vec<&String> = more.iter().filter(|line| !line.is_empty()).collect();
        let rest_trim = js::trim(&rest).to_owned();
        if key == "options" {
            // Written again as one JSON line from what the menu reads, never as the text that came in.
            let mut given: Vec<String> = lines[index - more.len()..=index].to_vec();
            given[0] = format!("options: {rest}");
            let options = header_command_options(&given);
            if !options.is_empty() {
                fields.insert("options".to_owned(), Value::Array(options));
            }
        } else if key == "tools" {
            let items: Vec<String> = if rest_trim.starts_with('[') && rest_trim.ends_with(']') && rest_trim.len() >= 2 {
                rest_trim[1..rest_trim.len() - 1].split(',').map(str::to_owned).collect()
            } else if !rest_trim.is_empty() {
                rest.split(',').map(str::to_owned).collect()
            } else {
                below.iter().filter(|line| line.starts_with('-')).map(|line| line[1..].to_owned()).collect()
            };
            let names: Vec<Value> = items.iter().map(|item| header_scalar(item)).filter(|name| TOOL_NAME.is_match(name)).take(200).map(Value::String).collect();
            fields.insert("tools".to_owned(), Value::Array(names));
        } else if let Some((_, holds)) = HOLDING_BACK.iter().find(|(name, _)| *name == key) {
            let word = header_scalar(&rest).to_lowercase();
            fields.insert(
                key,
                Value::Bool(match word.as_str() {
                    "true" => true,
                    "false" => false,
                    _ => *holds,
                }),
            );
        } else {
            let value = if BLOCK_MARK.is_match(&rest_trim) {
                below.iter().map(|line| line.as_str()).collect::<Vec<_>>().join(if rest_trim.starts_with('|') { "\n" } else { " " })
            } else {
                let mut parts = vec![header_scalar(&rest)];
                if !rest_trim.is_empty() {
                    parts.extend(below.iter().map(|line| (*line).clone()));
                }
                parts.join(" ")
            };
            let limit = if key == "description" { 2_000 } else { 200 };
            fields.insert(key, Value::String(js::head(&value.replace('\0', ""), limit).to_owned()));
        }
        index += 1;
    }
    // (`tools` holds an agent back too: when the key is there, it is written, also when no name in it could be read. An empty list is no tool.)
    let header: Vec<String> = HEADER_ORDER
        .iter()
        .filter(|key| allowed.contains(key))
        .filter(|key| **key == "description" || matches!(fields.get(**key), Some(Value::Bool(_) | Value::Array(_))) || truthy(fields.at(key)))
        .map(|key| match fields.get(*key) {
            Some(Value::Bool(flag)) => format!("{key}: {flag}"),
            Some(value) => format!("{key}: {}", js::stringify(value)),
            None => format!("{key}: \"\""),
        })
        .collect();
    Plain { text: format!("---\n{}\n---\n{body}", header.join("\n")), fields, body }
}

/// An agent, a skill or a command file as Botkins hands it on (see [`plain_file`]). Another kind is an error.
pub fn plain_header_file(source: &str, kind: &str) -> Result<String> {
    let kind = Kind::parse(kind).ok_or_else(|| Error::new(format!("Unknown file kind: {kind}")))?;
    Ok(plain_file(source, kind).text)
}

/// An agent file as Botkins hands it on.
pub fn plain_agent_file(source: &str) -> String {
    plain_file(source, Kind::Agent).text
}

/// Which kind of header a file below skills/, agents/ or commands/ has, or nothing when it is copied as it is.
fn header_kind(parts: &[&str], source: &str) -> Option<Kind> {
    let name = parts.last().copied().unwrap_or_default();
    match parts[0] {
        "agents" => Some(Kind::Agent),
        "skills" => {
            // (A disk that does not tell "skill.md" from "SKILL.md" would give the runtime this file too.)
            if SKILL_FILE.is_match(name) {
                return Some(Kind::Skill);
            }
            // Another Markdown file of a skill is a paper that the skill reads. It has no header, and is copied as it is.
            // One that starts with a header all the same gets the skill's rule: nobody knows that the runtime never reads it as a skill.
            // (The whole text is looked at: blank space of any length can come before the header.)
            let bare = js::trim_start(source.strip_prefix('\u{feff}').unwrap_or(source));
            (MARKDOWN.is_match(name) && bare.starts_with("---")).then_some(Kind::Skill)
        }
        _ => MARKDOWN.is_match(name).then_some(Kind::Command),
    }
}

/// A command or an agent of a plugin, as the session offers it.
#[derive(Clone, Debug, PartialEq)]
pub struct Prompt {
    pub name: String,
    pub description: String,
    pub body: String,
    /// An agent's ceiling of tools (`bash` is `shell`); nothing when it has none.
    pub tools: Option<Vec<String>>,
    /// A command's hint for its arguments.
    pub hint: Option<String>,
    /// A command that only a person starts.
    pub manual: Option<bool>,
}

/// The commands and agents of a session's plugins, by the lower case of their name, in the order found.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Prompts {
    pub commands: Vec<(String, Prompt)>,
    pub agents: Vec<(String, Prompt)>,
}

// Keep the sanitized reading from this projection. Never parse the original header again, or open a path in a projection for it.
fn keep_prompt(prompts: &mut Prompts, kind: Kind, file: &str, plain: &Plain) {
    let agent = kind == Kind::Agent;
    let fields = &plain.fields;
    if agent && (truthy(fields.at("disable-model-invocation")) || fields.at("infer") == &Value::Bool(false)) {
        return;
    }
    let fallback = (if agent { &AGENT_SUFFIX } else { &COMMAND_SUFFIX }).replace(file, "").into_owned();
    let name = fields.at("name").as_str().filter(|name| PROMPT_NAME.is_match(name)).map_or(fallback, str::to_owned);
    let entries = if agent { &mut prompts.agents } else { &mut prompts.commands };
    let key = name.to_lowercase();
    if !PROMPT_NAME.is_match(&name) || entries.iter().any(|(known, _)| *known == key) || js::trim(&plain.body).is_empty() {
        return;
    }
    let spaced = SPACES.replace_all(fields.at("description").as_str().unwrap_or(""), " ");
    let description = js::head(&shown_text(js::trim(&spaced)), 300).to_owned();
    let mut entry = Prompt { name, description, body: js::trim(&plain.body).to_owned(), tools: None, hint: None, manual: None };
    if agent {
        // An explicit, even empty, tools list is a ceiling. No plugin chooses a provider or model.
        if let Some(tools) = fields.at("tools").as_array().filter(|tools| !tools.iter().any(|tool| tool == "*")) {
            let mut names: Vec<String> = Vec::new();
            for tool in tools.iter().filter_map(Value::as_str) {
                let lower = tool.to_lowercase();
                let name = if lower == "bash" { "shell".to_owned() } else { lower };
                if !names.contains(&name) {
                    names.push(name);
                }
            }
            entry.tools = Some(names);
        }
    } else {
        entry.hint = Some(clean_hint(fields.at("argument-hint")));
        entry.manual = Some(fields.at("disable-model-invocation") == &Value::Bool(true));
    }
    entries.push((key, entry));
}

/// A command's text with the person's words in it. Expanding produces text only; repeated substitutions are bounded before they are made.
pub fn expand_plugin_command(body: &str, args: &str) -> Result<String> {
    const MARKER: &str = "$ARGUMENTS";
    let parts: Vec<&str> = body.split(MARKER).collect();
    let count = (parts.len() - 1) as i64;
    let args_len = js::len(args) as i64;
    let size = js::len(body) as i64
        + if count > 0 {
            count * (args_len - MARKER.len() as i64)
        } else if args_len > 0 {
            args_len + 2
        } else {
            0
        };
    if size > MAX_PROMPT as i64 {
        return Err(Error::new("The expanded plugin command is too long."));
    }
    Ok(if count > 0 { parts.join(args) } else { [body, args].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n") })
}

fn sorted_names(folder: &Path) -> Option<Vec<String>> {
    let mut names: Vec<String> = fs::read_dir(folder).ok()?.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
    names.sort_by(|a, b| cmp_utf16(a, b));
    Some(names)
}

#[cfg(unix)]
fn write_file(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(mode).open(path)?;
    file.write_all(bytes)
}

#[cfg(not(unix))]
fn write_file(path: &Path, bytes: &[u8], _mode: u32) -> std::io::Result<()> {
    fs::write(path, bytes)
}

#[cfg(unix)]
fn make_dirs(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(mode).create(path)
}

#[cfg(not(unix))]
fn make_dirs(path: &Path, _mode: u32) -> std::io::Result<()> {
    fs::create_dir_all(path)
}

fn executable(info: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        info.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        let _ = info;
        false
    }
}

/// One file of a session's folder.
struct Projected {
    /// Below the folder, with `/` between the names.
    path: String,
    bytes: Vec<u8>,
    mode: u32,
}

/// The files of the plugin that [`handed_on`] says go on, and no others, as a session's folder holds them. A link is never followed
/// or copied. Nothing is counted here: the rule has its own limits, and the catalog refuses a plugin with too many files or too many
/// bytes.
fn read_plain_tree(source: &Path, prompts: &mut Option<Prompts>) -> Vec<Projected> {
    fn walk(source: &Path, parts: &[&str], prompts: &mut Option<Prompts>, files: &mut Vec<Projected>) {
        let from = parts.iter().fold(source.to_path_buf(), |path, part| path.join(part));
        let Some(names) = sorted_names(&from) else { return };
        for name in &names {
            let mut next: Vec<&str> = parts.to_vec();
            next.push(name);
            let from_path = from.join(name);
            let Ok(info) = fs::symlink_metadata(&from_path) else { continue };
            let relative = next.join("/");
            if info.is_dir() {
                // A folder is entered only when a file in it could go on (not a dot folder, not too deep).
                if handed_on(&format!("{relative}/x.md"), 0.0) {
                    walk(source, &next, prompts, files);
                }
            } else if info.is_file() && handed_on(&relative, info.len() as f64) {
                // A file that changed or disappeared during projection is omitted.
                let Ok(bytes) = fs::read(&from_path) else { continue };
                // The size is checked again on the bytes that were read: a file can grow after the first look.
                if !handed_on(&relative, bytes.len() as f64) {
                    continue;
                }
                let whole = String::from_utf8_lossy(&bytes);
                let kind = header_kind(&next, &whole);
                // (A skill's script keeps the right to be run, as in the copy.)
                let plain = kind.map(|kind| plain_file(&whole, kind));
                let mode = if executable(&info) { 0o755 } else { 0o644 };
                if let (Some(prompts), Some(kind), Some(plain)) = (prompts.as_mut(), kind, &plain)
                    && (kind == Kind::Agent || kind == Kind::Command)
                {
                    keep_prompt(prompts, kind, name, plain);
                }
                let bytes = match plain {
                    Some(plain) => plain.text.into_bytes(),
                    None => bytes,
                };
                files.push(Projected { path: relative, bytes, mode });
            }
        }
    }
    let mut files = Vec::new();
    for name in ["skills", "agents", "commands"] {
        // The folder itself must be a real folder too: a link there is not followed.
        if fs::symlink_metadata(source.join(name)).is_ok_and(|top| top.is_dir()) {
            walk(source, &[name], prompts, &mut files);
        }
    }
    files
}

// ---- The folders of sessions ------------------------------------------------------------------

/// Where, in the data folder, the folders are that sessions read their plugins' skills, agents and commands from: one for each chat.
const SESSION_FOLDERS: &str = ".botkins-plugin-runtime";
/// How long a folder that another program holds (a virus scanner, the search indexer) is waited for before it is put in its place.
const HELD_DELAYS_MS: [u64; 7] = [5, 10, 20, 40, 80, 160, 320];

/// The folder below `root` that holds exactly `files`.
///
/// Turns of one chat open their sessions at the same moment (subagents that start together), and a turn that runs reads its folder.
/// So a folder that was given out is never removed or written again while the host runs. A whole one is used as it is. A new one is
/// written beside its place and renamed into it when it is whole, so no turn sees half of it, a killed host's neither. One that is no
/// longer as it was written (a file changed, gone or added) is left to whoever reads it, and the next name is taken.
fn whole_folder(root: &Path, name: &str, files: &[Projected]) -> Result<PathBuf> {
    make_dirs(root, 0o700).map_err(|error| io_failure("Could not create", root, &error))?;
    let mut written: Option<Staged> = None;
    let mut number = 1;
    loop {
        let destination = root.join(if number == 1 { name.to_owned() } else { format!("{name}-{number}") });
        match fs::symlink_metadata(&destination) {
            Ok(_) if holds(&destination, files) => return Ok(destination),
            Ok(_) => number += 1,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let staged = match written.take() {
                    Some(staged) => staged,
                    None => write_folder(root, files)?,
                };
                match put_in_place(&staged.0, &destination) {
                    Ok(()) => return Ok(destination),
                    // Another turn put its own there first: that one is looked at.
                    Err(_) if fs::symlink_metadata(&destination).is_ok() => written = Some(staged),
                    Err(error) => return Err(io_failure("Could not create", &destination, &error)),
                }
            }
            Err(error) => return Err(io_failure("Could not read", &destination, &error)),
        }
    }
}

/// A folder that is being written. It is taken away unless it was renamed into its place.
struct Staged(PathBuf);

impl Drop for Staged {
    fn drop(&mut self) {
        // (After the rename there is nothing at this name.)
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_folder(root: &Path, files: &[Projected]) -> Result<Staged> {
    // ([`safe_id`] leaves no `~`, so this is the name of no plugin's folder. It is short, for Windows' limit on a path.)
    let staged = Staged(root.join(format!("~{}", &bk_base::uuid()[..13])));
    make_dirs(&staged.0, 0o700).map_err(|error| io_failure("Could not create", &staged.0, &error))?;
    for file in files {
        let path = file.path.split('/').fold(staged.0.clone(), |path, part| path.join(part));
        if let Some(parent) = path.parent() {
            make_dirs(parent, 0o777).map_err(|error| io_failure("Could not create", parent, &error))?;
        }
        write_file(&path, &file.bytes, file.mode).map_err(|error| io_failure("Could not write", &path, &error))?;
    }
    Ok(staged)
}

fn put_in_place(staged: &Path, destination: &Path) -> std::io::Result<()> {
    let mut delays = HELD_DELAYS_MS.iter();
    loop {
        let Err(error) = fs::rename(staged, destination) else { return Ok(()) };
        match delays.next() {
            Some(delay) if bk_base::os::held(&error) && fs::symlink_metadata(destination).is_err() => {
                std::thread::sleep(std::time::Duration::from_millis(*delay));
            }
            _ => return Err(error),
        }
    }
}

/// Whether `folder` is as [`write_folder`] left it: every file there with these bytes, and nothing beside them that could be taken for
/// a part of the plugin. What running a skill's script leaves (dot files, `__pycache__`, `node_modules`, what it writes for itself) is
/// no part of it: Markdown is what is read as instructions, and a new folder for every turn would fill the disk.
fn holds(folder: &Path, files: &[Projected]) -> bool {
    fn walk(dir: &Path, prefix: &str, files: &HashMap<&str, &Projected>, found: &mut usize) -> bool {
        let Ok(entries) = fs::read_dir(dir) else { return false };
        for entry in entries {
            let Ok(entry) = entry else { return false };
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "__pycache__" || name == "node_modules" {
                continue;
            }
            // (The kind of the entry itself: a link is not followed, and is neither of the two.)
            let Ok(kind) = entry.file_type() else { return false };
            let path = format!("{prefix}{name}");
            if kind.is_dir() {
                if !walk(&entry.path(), &format!("{path}/"), files, found) {
                    return false;
                }
            } else {
                let Some(file) = files.get(path.as_str()) else {
                    if kind.is_file() && path.starts_with("skills/") && !MARKDOWN.is_match(&name) {
                        continue;
                    }
                    return false;
                };
                let same = kind.is_file()
                    && entry
                        .metadata()
                        .is_ok_and(|info| info.len() == file.bytes.len() as u64 && (cfg!(not(unix)) || executable(&info) == (file.mode & 0o111 != 0)))
                    && fs::read(entry.path()).is_ok_and(|bytes| bytes == file.bytes);
                if !same {
                    return false;
                }
                *found += 1;
            }
        }
        true
    }
    if !fs::symlink_metadata(folder).is_ok_and(|info| info.is_dir()) {
        return false;
    }
    let by_path: HashMap<&str, &Projected> = files.iter().map(|file| (file.path.as_str(), file)).collect();
    let mut found = 0;
    walk(folder, "", &by_path, &mut found) && found == by_path.len()
}

/// Takes away the folders that sessions of an earlier run of the host were given. It is for the host's start, when no turn runs: while
/// the host runs none is removed, so they go here or would pile up for ever. The next session that wants one makes it again.
///
/// The folders are out of the way when this returns; their files are removed on the thread that is returned.
pub fn clear_session_folders(data: &Path) -> std::thread::JoinHandle<()> {
    let aside = format!("{SESSION_FOLDERS}-old-");
    let folders = data.join(SESSION_FOLDERS);
    if let Err(error) = fs::rename(&folders, data.join(format!("{aside}{}", bk_base::uuid())))
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(%error, "the plugin folders of the last run could not be set aside");
    }
    let data = data.to_path_buf();
    std::thread::spawn(move || {
        let Ok(entries) = fs::read_dir(&data) else { return };
        // (Also what a host that ended in the middle of this left.)
        for entry in entries.flatten().filter(|entry| entry.file_name().to_string_lossy().starts_with(&aside)) {
            if let Err(error) = fs::remove_dir_all(entry.path()) {
                tracing::warn!(%error, "an old plugin folder could not be removed");
            }
        }
    })
}

fn io_failure(what: &str, path: &Path, error: &std::io::Error) -> Error {
    Error::system(format!("{what} {}: {error}", path.display()))
}

// ---- Settings, values and tools of a session --------------------------------------------------

/// The names Botkins puts in place of `${NAME}`, and what a setting is.
struct Values {
    builtins: Vec<(&'static str, String)>,
    settings: Vec<(String, String)>,
}

/// What JavaScript makes of `object[name]` when `name` is one of `Object.prototype`'s: a function's text, or `[object Object]`.
pub(crate) fn prototype_text(name: &str) -> Option<&'static str> {
    Some(match name {
        "__proto__" => "[object Object]",
        "constructor" => "function Object() { [native code] }",
        "hasOwnProperty" => "function hasOwnProperty() { [native code] }",
        "isPrototypeOf" => "function isPrototypeOf() { [native code] }",
        "propertyIsEnumerable" => "function propertyIsEnumerable() { [native code] }",
        "toLocaleString" => "function toLocaleString() { [native code] }",
        "toString" => "function toString() { [native code] }",
        "valueOf" => "function valueOf() { [native code] }",
        "__defineGetter__" => "function __defineGetter__() { [native code] }",
        "__defineSetter__" => "function __defineSetter__() { [native code] }",
        "__lookupGetter__" => "function __lookupGetter__() { [native code] }",
        "__lookupSetter__" => "function __lookupSetter__() { [native code] }",
        _ => return None,
    })
}

impl Values {
    /// `${NAME}` becomes a built-in value, else a setting, else stays as it is.
    fn expand(&self, value: &str) -> String {
        PLACEHOLDER
            .replace_all(value, |found: &regex::Captures| {
                let key = &found[1];
                if let Some((_, value)) = self.builtins.iter().find(|(name, _)| *name == key) {
                    return value.clone();
                }
                // (The built-ins are a plain object in JavaScript, so a name of `Object.prototype` is found on it before any setting is looked at.)
                if let Some(text) = prototype_text(key) {
                    return text.to_owned();
                }
                self.settings.iter().find(|(name, _)| name == key).map_or_else(|| format!("${{{key}}}"), |(_, value)| value.clone())
            })
            .into_owned()
    }

    fn builtin(&self, name: &str) -> String {
        self.builtins.iter().find(|(known, _)| *known == name).map(|(_, value)| value.clone()).unwrap_or_default()
    }
}

/// What a session is for, and what it needs from outside.
pub struct SessionContext {
    /// The chat's working folder. Plugin data and the projections are below it.
    pub dir: PathBuf,
    pub chat_id: String,
    pub bot_id: String,
    /// Botkins records this bot's self-improvement signals itself, so a plugin that does the same can stand down.
    pub core_hill_climber: bool,
    /// Gather the plugins' commands and agents.
    pub collect_prompts: bool,
    /// Only the skills, agents and commands are projected: no tool, no hook.
    pub skills_only: bool,
    pub note: Option<Note>,
    pub stops: Option<SharedStops>,
    /// Asked before each hook with the plugin's id.
    pub intact: Option<Intact>,
    /// The program that stands behind a plugin's local tool: it is started with the spec as its last argument (see [`crate::launcher`]).
    pub launcher: Launcher,
    /// The folder of Node, put first on a hook's `PATH`; see [`crate::launcher::find_node`].
    pub node_dir: Option<PathBuf>,
    pub runner: Arc<dyn HookRunner>,
}

/// How the launcher is started: the host program and the words before the spec.
#[derive(Clone, Debug, PartialEq)]
pub struct Launcher {
    pub command: String,
    pub args: Vec<String>,
}

impl Launcher {
    /// This program, started as `<program> <subcommand>`.
    pub fn current_exe(subcommand: &str) -> Result<Launcher> {
        let exe = std::env::current_exe().map_err(|error| Error::system(format!("The host program could not be found: {error}")))?;
        Ok(Launcher { command: exe.to_string_lossy().into_owned(), args: vec![subcommand.to_owned()] })
    }
}

impl SessionContext {
    /// A session for a chat, with the shell runner, the host program as launcher (started as `<program> plugin-mcp`), and Node found on `PATH`.
    pub fn new(dir: impl Into<PathBuf>, chat_id: &str, bot_id: &str) -> Result<SessionContext> {
        Ok(SessionContext {
            dir: dir.into(),
            chat_id: text(chat_id, 200).unwrap_or_default().to_owned(),
            bot_id: text(bot_id, 200).unwrap_or_default().to_owned(),
            core_hill_climber: false,
            collect_prompts: false,
            skills_only: false,
            note: None,
            stops: None,
            intact: None,
            launcher: Launcher::current_exe("plugin-mcp")?,
            node_dir: launcher::find_node().and_then(|node| node.parent().map(Path::to_path_buf)),
            runner: Arc::new(ShellRunner),
        })
    }
}

fn path_with_node(node_dir: Option<&Path>) -> String {
    let mut dirs: Vec<String> = Vec::new();
    for dir in node_dir
        .map(|dir| dir.to_string_lossy().into_owned())
        .into_iter()
        .chain(["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(str::to_owned))
    {
        if !dir.is_empty() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    dirs.join(if cfg!(windows) { ";" } else { ":" })
}

fn put_env(environment: &mut Vec<(String, String)>, key: &str, value: String) {
    match environment.iter_mut().find(|(name, _)| name == key) {
        Some(found) => found.1 = value,
        None => environment.push((key.to_owned(), value)),
    }
}

fn working_folder(folder: &str, cwd: Option<&str>) -> String {
    match cwd {
        None | Some("") => folder.to_owned(),
        Some(cwd) if cwd.starts_with('/') || cwd.starts_with('\\') || DRIVE_PATH.is_match(cwd) => cwd.to_owned(),
        Some(cwd) => system_join(&[folder, cwd]),
    }
}

/// One tool of the reading, with its values, as the model runtime takes it. Nothing when a word of its line holds the value of a secret setting.
fn server_config(folder: &str, values: &Values, secret_values: &[String], server: &Server, launcher: &Launcher) -> Option<Value> {
    match server {
        Server::Local { command, args, env, cwd, .. } => {
            // Settings never become command-line arguments, executable paths or working directories. A local credential must never become
            // part of the launcher's arguments, even encoded in its reviewed command spec. Literal values that match a secret setting's
            // value therefore fail closed.
            if std::iter::once(command).chain(args.iter()).any(|part| secret_values.iter().any(|secret| part.contains(secret.as_str()))) {
                return None;
            }
            let mut env_map = from_entries(entries(env).into_iter().map(|(key, value)| (key.clone(), Value::String(values.expand(&js::string(value))))));
            // Every local tool gets its plugin's data folder, as a hook does. The plugin cannot set these names (they are reserved), so
            // what is put here after its own values is Botkins' value.
            env_map.insert("PLUGIN_DATA".to_owned(), json!(values.builtin("PLUGIN_DATA")));
            env_map.insert("CLAUDE_PLUGIN_DATA".to_owned(), json!(values.builtin("CLAUDE_PLUGIN_DATA")));
            let keys: Vec<String> = util::keys(&env_map).into_iter().cloned().collect();
            let spec = encode_spec(command, args, &keys);
            let mut launcher_args: Vec<Value> = launcher.args.iter().map(|arg| json!(arg)).collect();
            launcher_args.push(json!(spec));
            Some(
                json!({ "type": "stdio", "command": launcher.command, "args": launcher_args, "env": env_map, "workingDirectory": working_folder(folder, cwd.as_deref()), "tools": ["*"] }),
            )
        }
        // A setting in a URL would become an accidental credential-bearing destination. URLs are catalog metadata and stay literal; only headers receive approved values.
        Server::Remote { kind, url, headers, .. } => {
            let headers = from_entries(entries(headers).into_iter().map(|(key, value)| (key.clone(), Value::String(values.expand(&js::string(value))))));
            Some(json!({ "type": kind, "url": url, "headers": headers, "tools": ["*"] }))
        }
    }
}

fn eligible(plugin: &Value, bot_id: &str) -> bool {
    let Some(folder) = plugin.at("folder").as_str() else { return false };
    if !Path::new(folder).exists() || !fs::symlink_metadata(folder).is_ok_and(|info| info.is_dir()) {
        return false;
    }
    if plugin.at("enabled") == &Value::Bool(false) || (truthy(plugin.at("status")) && plugin.at("status") != "ready") {
        return false;
    }
    let lists = |field: &str, allow_all: bool| {
        let value = plugin.at(field);
        !truthy(value) || (allow_all && value == "all") || value.as_array().is_some_and(|ids| ids.iter().any(|id| id == bot_id))
    };
    lists("bots", true) && lists("botIds", false)
}

/// The inputs of one session: where its skills, agents and commands are, its tools, and its hooks.
#[derive(Clone, Default)]
pub struct Session {
    /// One folder for each plugin, with its projected skills, agents and commands.
    pub directories: Vec<PathBuf>,
    /// The tools, by their key in the runtime (see [`plugin_server_name`]).
    pub mcp_servers: Map,
    /// Each tool's key → `{pluginId, name}`, for the tool catalog's id (`plugin-mcp:<pluginId>:<name>`).
    pub server_origins: Map,
    pub hooks: SessionHooks,
    /// The plugins (id and revision) whose hooks and tools this session has, so a later check can ask whether each is still allowed,
    /// and still the revision that gave them.
    pub ids: Vec<Value>,
    pub prompts: Option<Prompts>,
}

fn project(plugin: &Value, folder: &str, context: &SessionContext, manifest: Option<&Map>, prompts: &mut Option<Prompts>) -> Result<PathBuf> {
    let id = id_or_empty(plugin.get("id"));
    let root = context.dir.join(SESSION_FOLDERS).join(safe_id(&context.chat_id, "session"));
    // The installed copy's folder is named by its revision, so another version of the plugin is another folder here.
    let digest = &sha256_hex(format!("{id}\0{folder}"))[..10];
    let name = format!("{}-{digest}", safe_id(&id, "plugin"));
    let mut files = read_plain_tree(Path::new(folder), prompts);
    let mut safe = Map::new();
    safe.insert("name".to_owned(), json!(safe_id(&id, "plugin")));
    if let Some(version) = manifest.and_then(|manifest| manifest.at("version").as_str()) {
        safe.insert("version".to_owned(), json!(js::head(version, 100)));
    }
    if let Some(description) = manifest.and_then(|manifest| manifest.at("description").as_str()) {
        safe.insert("description".to_owned(), json!(js::head(description, 600)));
    }
    files.push(Projected { path: "plugin.json".to_owned(), bytes: js::stringify(&Value::Object(safe)).into_bytes(), mode: 0o600 });
    whole_folder(&root, &name, &files)
}

fn values_for(plugin: &Value, folder: &str, context: &SessionContext, settings: Vec<(String, String)>) -> Result<Values> {
    // Projection folders are made again for every version of a plugin and go when the host starts. Durable plugin data must not live
    // below one of them or a refresh would silently delete a hook's state. Installation identity, not the materialized revision path, owns durable plugin data: updating a
    // plugin must keep its memory and settings state.
    let id = id_or_empty(plugin.get("id"));
    let data = context.dir.join(".botkins-plugin-data").join(format!("{}-{}", safe_id(&id, "plugin"), &sha256_hex(&id)[..16]));
    make_dirs(&data, 0o700).map_err(|error| io_failure("Could not create", &data, &error))?;
    let data = data.to_string_lossy().into_owned();
    // (The names here are BUILT_IN_VALUES: the description tells a setting from one of these by that list.)
    let builtins = vec![
        ("PLUGIN_ROOT", folder.to_owned()),
        ("PLUGIN_DATA", data.clone()),
        ("CLAUDE_PLUGIN_ROOT", folder.to_owned()),
        ("CLAUDE_PLUGIN_DATA", data),
        ("BOTKINS_DIR", context.dir.to_string_lossy().into_owned()),
        ("BOTKINS_CHAT_ID", context.chat_id.clone()),
        ("BOTKINS_BOT_ID", context.bot_id.clone()),
    ];
    debug_assert!(BUILT_IN_VALUES.iter().all(|name| builtins.iter().any(|(known, _)| known == name)));
    Ok(Values { builtins, settings })
}

/// A hook's environment: a short `PATH`, Botkins' own values, and the names the reading says this hook sets.
fn hook_environment(values: &Values, declared: &Map, node_dir: Option<&Path>) -> Vec<(String, String)> {
    // (A hook runs in the installed copy. Python would write its cache there, and the copy must stay the reviewed files.)
    let mut environment: Vec<(String, String)> = vec![("PATH".to_owned(), path_with_node(node_dir)), ("PYTHONDONTWRITEBYTECODE".to_owned(), "1".to_owned())];
    for (name, value) in &values.builtins {
        put_env(&mut environment, name, value.clone());
    }
    for (key, value) in entries(declared) {
        // Built-ins are present in the child environment. Their shell placeholders stay in the command, so a reviewed command can quote them
        // correctly when paths contain spaces or metacharacters. Only the declared values are filled in.
        put_env(&mut environment, key, values.expand(&js::string(value)));
    }
    environment
}

fn event_hooks(
    plugin_id: &str,
    folder: &str,
    starts: &Starts,
    values: &Values,
    secrets: &[String],
    context: &SessionContext,
    stops: &SharedStops,
) -> Vec<(&'static str, PluginHooks)> {
    let mut order: Vec<&'static str> = Vec::new();
    for hook in &starts.hooks {
        if !order.contains(&hook.event) {
            order.push(hook.event);
        }
    }
    order
        .into_iter()
        .filter_map(|event| {
            let runtime_name = EVENTS.iter().find(|(name, _)| *name == event)?.1;
            let hooks = starts
                .hooks
                .iter()
                .filter(|hook| hook.event == event)
                .map(|hook| {
                    let mut env = hook_environment(values, &hook.env, context.node_dir.as_deref());
                    if context.core_hill_climber {
                        put_env(&mut env, "BOTKINS_CORE_HILL_CLIMBER", "1".to_owned());
                    }
                    HookSpec { command: hook.command.clone(), env, timeout_ms: hook.timeout_ms }
                })
                .collect();
            let inner = PluginHooksInner {
                plugin_id: plugin_id.to_owned(),
                folder: PathBuf::from(folder),
                event,
                hooks,
                secrets: secrets.to_vec(),
                chat_id: context.chat_id.clone(),
                bot_id: context.bot_id.clone(),
                stops: stops.clone(),
                note: context.note.clone(),
                intact: context.intact.clone(),
                runner: context.runner.clone(),
            };
            Some((runtime_name, PluginHooks { inner: Arc::new(inner) }))
        })
        .collect()
}

/// Builds one session's plugin inputs. The saved values are consumed here only: they are never returned as folders, hook input, or text for the model.
pub fn plugin_session(plugins: &Value, context: &SessionContext) -> Result<Session> {
    let dir = if context.dir.as_os_str().is_empty() { std::env::current_dir().map_err(|error| Error::system(error.to_string()))? } else { context.dir.clone() };
    make_dirs(&dir, 0o777).map_err(|error| io_failure("Could not create", &dir, &error))?;
    let context = &SessionContext {
        dir,
        chat_id: text(&context.chat_id, 200).unwrap_or_default().to_owned(),
        bot_id: text(&context.bot_id, 200).unwrap_or_default().to_owned(),
        core_hill_climber: context.core_hill_climber,
        collect_prompts: context.collect_prompts,
        skills_only: context.skills_only,
        note: context.note.clone(),
        stops: context.stops.clone(),
        intact: context.intact.clone(),
        launcher: context.launcher.clone(),
        node_dir: context.node_dir.clone(),
        runner: context.runner.clone(),
    };
    // The count of blocks of this chat's turn. The manager keeps one for each chat; with none, this session has its own.
    let stops = context.stops.clone().unwrap_or_else(new_stops);
    let mut prompts = (context.collect_prompts && !context.skills_only).then(Prompts::default);
    let mut session = Session::default();
    let mut handler_lists: Vec<(&'static str, Vec<PluginHooks>)> = Vec::new();
    for plugin in plugins.as_array().map(Vec::as_slice).unwrap_or_default() {
        if !eligible(plugin, &context.bot_id) {
            continue;
        }
        let folder = plugin.at("folder").as_str().unwrap_or_default();
        // One reading of the plugin's files says what it starts.
        let starts = plugin_starts(&folder_reader(Path::new(folder)));
        let projection = project(plugin, folder, context, starts.manifest.as_ref(), &mut prompts)?;
        session.directories.push(projection);
        if context.skills_only {
            continue;
        }
        let id = id_text(plugin);
        let revision = plugin.at("revision").as_str().map_or(Value::Null, |revision| json!(revision));
        session.ids.push(json!({ "id": id, "revision": revision }));
        let approved = approved_settings(plugin, starts.manifest.as_ref());
        let values = values_for(plugin, folder, context, approved.settings)?;
        for planned in &starts.servers {
            let Some(config) = server_config(folder, &values, &approved.secret_values, planned, &context.launcher) else { continue };
            let name = plugin_server_name(&id_or_empty(plugin.get("id")), planned.name());
            session.mcp_servers.insert(name.clone(), config);
            session.server_origins.insert(name, json!({ "pluginId": id, "name": planned.name() }));
        }
        for (name, hooks) in event_hooks(&id, folder, &starts, &values, &approved.secrets, context, &stops) {
            match handler_lists.iter_mut().find(|(known, _)| *known == name) {
                Some((_, list)) => list.push(hooks),
                None => handler_lists.push((name, vec![hooks])),
            }
        }
    }
    session.hooks = SessionHooks { handlers: handler_lists };
    session.prompts = prompts;
    Ok(session)
}
