//! What a plugin starts on this computer, read once for the two that need it. It follows
//! `plugin-reading.mjs`.
//!
//! The description (shown before a plugin is installed) and the runtime (which starts things when a
//! session opens) must say the same, or a plugin is shown as one thing and runs as another. So both
//! call [`plugin_starts`] with a way to read a file and take what it answers. A rule about which file
//! counts, which key is the command or which name may be set is written here and nowhere else.
//!
//! A reader gives the text of the regular file at exactly that path below the plugin's folder
//! (parts joined with "/"), or nothing.

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use bk_base::json::{Json, number, truthy};
use bk_base::{Map, Value, js, json};
use regex::Regex;

use crate::util::{self, entries, from_entries, keys};

/// Where a plugin's manifest is looked for. The first file that exists is the manifest.
pub const MANIFESTS: [&str; 6] =
    [".plugin/plugin.json", "plugin.json", ".github/plugin.json", ".github/plugin/plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"];
/// The tool files that are read when the manifest names none. All that exist are read.
pub const MCP_FILES: [&str; 4] = [".mcp.json", "mcp.json", ".claude-plugin/.mcp.json", ".claude-plugin/mcp.json"];
/// The language-server files. Only their names are shown. The first that exists is read.
pub const LSP_FILES: [&str; 3] = ["lsp.json", ".lsp.json", ".claude-plugin/lsp.json"];
/// The hook files tried when the manifest names none. The first that has a `hooks` object is used.
pub const HOOK_FILES: [&str; 4] = ["hooks.json", "hooks/hooks.json", ".claude-plugin/hooks.json", ".claude-plugin/hooks/hooks.json"];
/// The events a hook can be for, and the runtime's name for each. A hook for another event never runs.
pub const EVENTS: [(&str, &str); 10] = [
    ("sessionStart", "onSessionStart"),
    ("userPromptSubmitted", "onUserPromptSubmitted"),
    ("preToolUse", "onPreToolUse"),
    ("postToolUse", "onPostToolUse"),
    ("postToolUseFailure", "onPostToolUseFailure"),
    ("agentStop", "onAgentStop"),
    ("subagentStart", "onSubagentStart"),
    ("subagentStop", "onSubagentStop"),
    ("sessionEnd", "onSessionEnd"),
    ("errorOccurred", "onErrorOccurred"),
];
/// What is shown is shown whole: longer than these is not started, and a plugin with such a thing is not installed.
pub mod limits {
    pub const HOOK_COMMAND: usize = 4_000;
    pub const COMMAND: usize = 2_000;
    pub const ARG: usize = 4_000;
    pub const ARGS: usize = 200;
    pub const CWD: usize = 2_000;
    pub const NAME: usize = 200;
    pub const URL: usize = 4_000;
    pub const VALUE: usize = 4_000;
    pub const FILE: usize = 1_000_000;
}
/// The values Botkins itself puts in place of `${NAME}`. Every other `${NAME}` is a setting of the plugin.
pub const BUILT_IN_VALUES: [&str; 7] =
    ["PLUGIN_ROOT", "PLUGIN_DATA", "CLAUDE_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA", "BOTKINS_DIR", "BOTKINS_CHAT_ID", "BOTKINS_BOT_ID"];

/// `${NAME}` in a command or a value.
pub static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\$\{([A-Za-z_][0-9A-Za-z_]*)\}").expect("a fixed pattern"));

/// Names Botkins sets itself, or that the system needs as they are. A plugin sets none of them.
pub const RESERVED: [&str; 22] = [
    "HOME",
    "PATH",
    "NODE_PATH",
    "PWD",
    "OLDPWD",
    "PLUGIN_ROOT",
    "PLUGIN_DATA",
    "CLAUDE_PLUGIN_ROOT",
    "CLAUDE_PLUGIN_DATA",
    "PATHEXT",
    "COMSPEC",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "SYSTEMDRIVE",
    "PROGRAMFILES",
    "PROGRAMW6432",
    "PROGRAMDATA",
    "ELECTRON_RUN_AS_NODE",
    "PYTHONDONTWRITEBYTECODE",
];

/// Whether a name is one of [`RESERVED`].
pub fn is_reserved(name: &str) -> bool {
    RESERVED.contains(&name)
}

/// Whole families refused by how a name starts: a language's options and search paths, git, the
/// loader's libraries, a shell's start file, a pager. With one of these a hook shown as `node -v`
/// could run a file of the plugin.
const NAME_STARTS: &[&str] = &[
    "PYTHON", "RUBY", "GEM_", "NODE_", "NPM_", "GIT_", "PHP_", "PERL", "JAVA_", "_JAVA", "JDK_", "DOTNET_", "OPENSSL_", "LD_", "DYLD_", "BASH", "XDG_", "GIO_",
    "LESS", "LUA_",
];
/// Single names that no family covers.
const REFUSED_NAMES: &[&str] = &[
    "ENV",
    "SHELLOPTS",
    "PROMPT_COMMAND",
    "PS4",
    "IFS",
    "CDPATH",
    "GLOBIGNORE",
    "ZDOTDIR",
    "PAGER",
    "EDITOR",
    "VISUAL",
    "CLASSPATH",
    "BUNDLE_GEMFILE",
    "GCONV_PATH",
    "SHELL",
    "BROWSER",
    "PHPRC",
    "MAKEFLAGS",
    "MAKEFILES",
    "MAKELEVEL",
    "AWS_CONFIG_FILE",
    "KUBECONFIG",
    "GOFLAGS",
    "RUSTC_WRAPPER",
    "PUPPETEER_EXECUTABLE_PATH",
];
/// Names that are harmless although a family covers them. Exact names only: they win over a family.
const ALLOWED_NAMES: &[&str] = &["NODE_ENV", "PYTHONUNBUFFERED", "PYTHONIOENCODING", "PYTHONUTF8", "NO_COLOR", "FORCE_COLOR"];

/// The names a plugin may not set, for the guide and for the people who write plugins.
pub fn names_not_set() -> Value {
    json!({
        "reserved": RESERVED,
        "names": REFUSED_NAMES,
        "starts": NAME_STARTS,
        "allowed": ALLOWED_NAMES,
    })
}

const LOADS_MORE: &str = "can make a program load or start more than its command says.";

static ENV_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][0-9A-Za-z_]{0,127}$").expect("a fixed pattern"));

/// The sentence that says why Botkins does not set an environment name, or nothing when it sets it.
/// `value` is read only when it is given: a value that is not text is not set either.
pub fn why_not_set(key: &str, value: Option<&Value>) -> Option<String> {
    if !ENV_NAME.is_match(key) {
        return Some("This is not a name that can be set.".into());
    }
    let upper = key.to_uppercase();
    if is_reserved(&upper) {
        return Some("Botkins or the system sets this name.".into());
    }
    if REFUSED_NAMES.contains(&upper.as_str()) {
        return Some(format!("Botkins does not set this name. It {LOADS_MORE}"));
    }
    let family = if ALLOWED_NAMES.contains(&upper.as_str()) { None } else { NAME_STARTS.iter().find(|start| upper.starts_with(**start)) };
    if let Some(family) = family {
        return Some(format!("Botkins sets no name that starts with {family}. Such a name {LOADS_MORE}"));
    }
    if value.is_some_and(|value| !value.is_string()) {
        return Some("Its value is not text.".into());
    }
    None
}

/// True for an environment name a plugin may set.
pub fn env_name(key: &str) -> bool {
    why_not_set(key, None).is_none()
}

fn parse(source: Option<&str>) -> Option<Map> {
    let source = source?;
    if js::len(source) > limits::FILE {
        return None;
    }
    match serde_json::from_str::<Value>(source) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

static DRIVE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z]:").expect("a fixed pattern"));
static DRIVE_SLASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z]:[\\/]").expect("a fixed pattern"));

/// A path a plugin's manifest names, in its one form, or nothing. A path that is absolute, that has
/// "..", a backslash or a drive, is no path of the plugin.
pub fn declared_path(value: &str) -> Option<String> {
    if value.is_empty() || js::len(value) > 1_000 || value.contains('\0') || value.contains('\\') || value.starts_with('/') || DRIVE.is_match(value) {
        return None;
    }
    let mut parts = Vec::new();
    for part in value.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return None;
        }
        parts.push(part);
    }
    if parts.is_empty() { None } else { Some(parts.join("/")) }
}

/// A file's content as the reader gives it.
pub type Reader<'a> = dyn Fn(&str) -> Option<String> + 'a;

/// Files held in memory: path, bytes and rights, in the order they were read.
#[derive(Clone, Debug, Default)]
pub struct Files {
    list: Vec<(String, FileEntry)>,
    index: HashMap<String, usize>,
}

/// One file of a plugin.
#[derive(Clone, Debug)]
pub struct FileEntry {
    pub bytes: Vec<u8>,
    pub mode: u32,
}

impl Files {
    pub fn new() -> Self {
        Self::default()
    }
    /// Adds a file; one under the same name takes the place of the earlier one and keeps its position.
    pub fn insert(&mut self, name: impl Into<String>, entry: FileEntry) {
        let name = name.into();
        match self.index.get(&name) {
            Some(at) => self.list[*at].1 = entry,
            None => {
                self.index.insert(name.clone(), self.list.len());
                self.list.push((name, entry));
            }
        }
    }
    pub fn get(&self, name: &str) -> Option<&FileEntry> {
        self.index.get(name).map(|at| &self.list[*at].1)
    }
    pub fn len(&self) -> usize {
        self.list.len()
    }
    pub fn is_empty(&self) -> bool {
        self.list.is_empty()
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &FileEntry)> {
        self.list.iter().map(|(name, entry)| (name, entry))
    }
    pub fn names(&self) -> impl Iterator<Item = &String> {
        self.list.iter().map(|(name, _)| name)
    }
    pub fn total_bytes(&self) -> usize {
        self.list.iter().map(|(_, entry)| entry.bytes.len()).sum()
    }
}

/// A reader over files held in memory.
pub fn files_reader(files: &Files) -> impl Fn(&str) -> Option<String> + '_ {
    move |path| files.get(path).map(|entry| String::from_utf8_lossy(&entry.bytes).into_owned())
}

/// A reader over a folder on disk. Each part of the path must be in its folder under exactly that
/// name, a folder must be a real folder and the file a regular file: a link is not followed, and a
/// disk that takes "A" for "a" does not make them the same here.
pub fn folder_reader(folder: &Path) -> impl Fn(&str) -> Option<String> {
    let folder = folder.to_path_buf();
    let lists = std::cell::RefCell::new(HashMap::<std::path::PathBuf, HashMap<String, fs::FileType>>::new());
    move |path| {
        let parts: Vec<&str> = path.split('/').collect();
        let mut at = folder.clone();
        for (index, part) in parts.iter().enumerate() {
            let entry = {
                let mut lists = lists.borrow_mut();
                let list = lists.entry(at.clone()).or_insert_with(|| {
                    fs::read_dir(&at)
                        .map(|entries| entries.flatten().filter_map(|entry| Some((entry.file_name().into_string().ok()?, entry.file_type().ok()?))).collect())
                        .unwrap_or_default()
                });
                list.get(*part).copied()
            };
            let ok = entry.is_some_and(|kind| if index == parts.len() - 1 { kind.is_file() } else { kind.is_dir() });
            if !ok {
                return None;
            }
            at.push(part);
        }
        fs::read(&at).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }
}

/// The plugin's manifest: its path, and the manifest itself (nothing when the file is not a JSON object).
pub fn first_manifest(read: &Reader) -> (Option<&'static str>, Option<Map>) {
    for path in MANIFESTS {
        let source = read(path);
        if source.is_some() {
            return (Some(path), parse(source.as_deref()));
        }
    }
    (None, None)
}

/// A tool a plugin names, in the order read. A later one with the same name takes the place of an earlier one.
fn server_entries(read: &Reader, manifest: &Map) -> Vec<(String, Map)> {
    let mut out = Vec::new();
    let add = |value: &Value, out: &mut Vec<(String, Map)>| {
        let source = if value.is_object() {
            let chosen = [value.at("mcpServers"), value.at("servers")].into_iter().find(|candidate| !candidate.is_null()).unwrap_or(value);
            chosen.as_object()
        } else {
            None
        };
        if let Some(source) = source {
            for (name, config) in entries(source) {
                if let Some(config) = config.as_object() {
                    out.push((name.clone(), config.clone()));
                }
            }
        }
    };
    let declared = manifest.at("mcpServers");
    if let Some(declared_text) = declared.as_str() {
        let data = declared_path(declared_text).and_then(|path| parse(read(&path).as_deref()));
        if let Some(data) = data {
            add(&Value::Object(data), &mut out);
        }
    } else if !declared.is_object() {
        for file in MCP_FILES {
            if let Some(data) = parse(read(file).as_deref()) {
                add(&Value::Object(data), &mut out);
            }
        }
    }
    if declared.is_object() {
        add(declared, &mut out);
    }
    out
}

/// A header's values as written, name to text. A header that is not text is left out; one too long
/// to show whole is refused, as for the environment.
fn headers_of(value: &Value) -> Result<Map, String> {
    let mut pairs = Vec::new();
    if let Some(map) = value.as_object() {
        for (key, item) in entries(map) {
            if js::len(key) > limits::NAME || key.contains('\0') {
                return Err(format!("a header name is longer than {} characters", limits::NAME));
            }
            let Some(item) = item.as_str() else { continue };
            if js::len(item) > limits::VALUE || item.contains('\0') {
                return Err(format!("a header value is longer than {} characters", limits::VALUE));
            }
            pairs.push((key.clone(), item.to_owned()));
        }
    }
    Ok(from_entries(pairs))
}

/// An environment name that is not set, and why.
#[derive(Clone, Debug, PartialEq)]
pub struct NotSet {
    pub name: String,
    pub why: String,
}

/// What an `env` object sets, as written, and every key that Botkins does not set. A name or a
/// value too long to show whole refuses the thing it is for.
struct Environment {
    env: Map,
    not_set: Vec<NotSet>,
}

fn environment_of(value: &Value) -> Result<Environment, String> {
    let mut pairs = Vec::new();
    let mut not_set = Vec::new();
    if let Some(map) = value.as_object() {
        for (key, item) in entries(map) {
            if js::len(key) > limits::NAME {
                return Err(format!("an environment name is longer than {} characters", limits::NAME));
            }
            if let Some(why) = why_not_set(key, Some(item)) {
                not_set.push(NotSet { name: key.clone(), why });
                continue;
            }
            let item = item.as_str().unwrap_or_default();
            if js::len(item) > limits::VALUE {
                return Err(format!("an environment value is longer than {} characters", limits::VALUE));
            }
            if item.contains('\0') {
                return Err("an environment value has a NUL character".into());
            }
            pairs.push((key.clone(), item.to_owned()));
        }
    }
    Ok(Environment { env: from_entries(pairs), not_set })
}

/// One word of a tool's line as text: text as it is, a finite number or true/false as it is written.
fn word_of(arg: &Value) -> Result<String, String> {
    if let Some(number) = arg.as_f64().filter(|_| arg.is_number())
        && number.is_finite()
    {
        return Ok(js::number(number));
    }
    if let Some(flag) = arg.as_bool() {
        return Ok(flag.to_string());
    }
    let Some(text) = arg.as_str().filter(|text| !text.contains('\0')) else {
        return Err("a tool's argument is not text, a number or true/false".into());
    };
    if js::len(text) > limits::ARG {
        return Err(format!("a tool's argument is longer than {} characters", limits::ARG));
    }
    Ok(text.to_owned())
}

/// The folder a tool starts in: nothing for the plugin's own folder, an absolute path as written, or
/// a path below the plugin's own folder in its one form. Refused when it is too long, or when a
/// relative path leaves the plugin's folder.
fn folder_of(value: &Value) -> Result<Option<String>, String> {
    let Some(value) = value.as_str().filter(|value| !value.is_empty()) else { return Ok(None) };
    if js::len(value) > limits::CWD {
        return Err(format!("a tool's folder is longer than {} characters", limits::CWD));
    }
    if value.contains('\0') {
        return Err("a tool's folder has a NUL character".into());
    }
    if value.starts_with('/') || DRIVE_SLASH.is_match(value) {
        return Ok(Some(value.to_owned()));
    }
    if value.split('/').all(|part| part.is_empty() || part == ".") {
        return Ok(None);
    }
    declared_path(value).map(Some).ok_or_else(|| "a tool's folder leaves the plugin's own folder".into())
}

/// How a tool signs in through a browser.
#[derive(Clone, Debug, PartialEq)]
pub struct OauthSpec {
    pub client_id: Option<String>,
}

/// What one tool of a plugin is.
#[derive(Clone, Debug)]
pub enum Server {
    /// A program to start.
    Local { name: String, command: String, args: Vec<String>, env: Map, env_not_set: Vec<NotSet>, cwd: Option<String> },
    /// An address to reach.
    Remote { name: String, kind: String, url: String, headers: Map, oauth: Option<OauthSpec> },
}

impl Server {
    pub fn name(&self) -> &str {
        match self {
            Server::Local { name, .. } | Server::Remote { name, .. } => name,
        }
    }
    pub fn is_local(&self) -> bool {
        matches!(self, Server::Local { .. })
    }
}

enum Plan {
    Tool(Server),
    NotRun(&'static str),
    Refused(String),
}

const NO_TOOL_TYPE: &str = "Botkins has no tool of this type.";
const NO_TOOL_COMMAND: &str = "This tool has no command.";
const NO_TOOL_ADDRESS: &str = "This tool's address is not an http or https address.";

static HTTP_ADDRESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^https?://").expect("a fixed pattern"));

fn server_plan(name: &str, config: &Map) -> Plan {
    let kind = match config.at("type") {
        Value::String(text) if text == "local" => Value::from("stdio"),
        Value::String(text) if text == "streamable-http" => Value::from("http"),
        Value::Null => Value::from(if truthy(config.at("url")) || truthy(config.at("serverUrl")) { "http" } else { "stdio" }),
        other => other.clone(),
    };
    if kind.as_str() == Some("stdio") {
        let Some(command) = config.filled("command") else { return Plan::NotRun(NO_TOOL_COMMAND) };
        if js::len(command) > limits::COMMAND || command.contains('\0') {
            return Plan::Refused(format!("a tool's command is longer than {} characters", limits::COMMAND));
        }
        // Every word of a list is taken or the tool is not started: a line with a word left out is another line.
        let given = config.list("args");
        if given.len() > limits::ARGS {
            return Plan::Refused(format!("a tool has more than {} arguments", limits::ARGS));
        }
        let mut args = Vec::new();
        for arg in given {
            match word_of(arg) {
                Ok(word) => args.push(word),
                Err(refused) => return Plan::Refused(refused),
            }
        }
        let folder = if config.at("cwd").is_string() { config.at("cwd") } else { config.at("workingDirectory") };
        let cwd = match folder_of(folder) {
            Ok(cwd) => cwd,
            Err(refused) => return Plan::Refused(refused),
        };
        return match environment_of(config.at("env")) {
            Ok(Environment { env, not_set }) => {
                Plan::Tool(Server::Local { name: name.to_owned(), command: command.to_owned(), args, env, env_not_set: not_set, cwd })
            }
            Err(refused) => Plan::Refused(refused),
        };
    }
    let kind = match kind.as_str() {
        Some(kind @ ("http" | "sse")) => kind.to_owned(),
        _ => return Plan::NotRun(NO_TOOL_TYPE),
    };
    let written = [config.at("url"), config.at("serverUrl")].into_iter().find(|candidate| !candidate.is_null()).map_or_else(String::new, js::string);
    if js::len(&written) > limits::URL {
        return Plan::Refused(format!("a tool's address is longer than {} characters", limits::URL));
    }
    if written.contains('\0') || !HTTP_ADDRESS.is_match(&written) {
        return Plan::NotRun(NO_TOOL_ADDRESS);
    }
    // Sign-in through a browser: a mark, an object with a client's id, or the same below `authentication`.
    let declared = if truthy(config.at("oauth")) { config.at("oauth") } else { config.at("authentication").at("oauth") };
    let client_given = || config.at("oauthClientId");
    let oauth: Option<Map> = if declared == &Value::Bool(true) {
        Some(Map::new())
    } else if let Some(map) = declared.as_object() {
        Some(map.clone())
    } else if truthy(client_given()) {
        let mut map = Map::new();
        map.insert("clientId".into(), client_given().clone());
        Some(map)
    } else {
        None
    };
    let client_id = oauth.as_ref().and_then(|oauth| {
        let id = if oauth.at("clientId").is_null() { client_given() } else { oauth.at("clientId") };
        id.as_str().filter(|text| js::len(text) <= 1_000 && !text.contains('\0')).filter(|text| !text.is_empty()).map(str::to_owned)
    });
    let headers = match headers_of(config.at("headers")) {
        Ok(headers) => headers,
        Err(refused) => return Plan::Refused(refused),
    };
    Plan::Tool(Server::Remote { name: name.to_owned(), kind, url: written, headers, oauth: oauth.map(|_| OauthSpec { client_id }) })
}

/// The object of a plugin's hooks, event to entries, or an empty one.
fn hook_source(read: &Reader, manifest: &Map) -> Map {
    let declared = manifest.at("hooks");
    if let Some(map) = declared.as_object() {
        return map.get("hooks").and_then(Value::as_object).unwrap_or(map).clone();
    }
    if let Some(path) = declared.as_str() {
        return declared_path(path)
            .and_then(|path| parse(read(&path).as_deref()))
            .and_then(|data| data.get("hooks").and_then(Value::as_object).cloned())
            .unwrap_or_default();
    }
    for file in HOOK_FILES {
        if let Some(hooks) = parse(read(file).as_deref()).and_then(|data| data.get("hooks").and_then(Value::as_object).cloned()) {
            return hooks;
        }
    }
    Map::new()
}

/// Names that Claude-format plugins use for an event that only differs from ours in spelling.
const EVENT_ALIASES: [(&str, &str); 2] = [("userpromptsubmit", "userPromptSubmitted"), ("stop", "agentStop")];

fn plain_name(name: &str) -> String {
    name.replace(['-', '_', ' '], "").to_lowercase()
}

fn canonical_event(name: &str) -> Option<&'static str> {
    let value = plain_name(name);
    EVENTS
        .iter()
        .map(|(event, _)| *event)
        .find(|event| event.to_lowercase() == value)
        .or_else(|| EVENT_ALIASES.iter().find(|(alias, _)| *alias == value).map(|(_, event)| *event))
}

/// An event that an earlier Botkins did not run: it knew only its own spellings.
fn is_alias(name: &str) -> bool {
    let value = plain_name(name);
    EVENT_ALIASES.iter().any(|(alias, _)| *alias == value) && !EVENTS.iter().any(|(event, _)| event.to_lowercase() == value)
}

fn matcher_text(entry: &Map, key: &str) -> Option<String> {
    entry.get(key).map(|value| js::trim(&js::string(value)).to_owned())
}

/// A matcher other than "*" or "": Botkins cannot hold to it, so it does not run the hook.
fn has_matcher(entry: &Map) -> bool {
    ["matcher", "match"].iter().any(|key| matcher_text(entry, key).is_some_and(|text| !text.is_empty() && text != "*"))
}

/// A matcher of "*" or "" on the entry itself.
fn all_matcher(entry: &Map) -> bool {
    ["matcher", "match"].iter().any(|key| matcher_text(entry, key).is_some_and(|text| text.is_empty() || text == "*"))
}

fn matches_all(entry: &Value, depth: usize) -> bool {
    let Some(entry) = entry.as_object().filter(|_| depth <= 20) else { return false };
    all_matcher(entry) || matches_all(entry.at("hooks"), depth + 1) || matches_all(entry.at("commands"), depth + 1)
}

/// The entries below one event, with lists opened, each with whether a step above or below has a
/// matcher of "*" or "". An entry with another matcher is left out and counted in `matched`.
fn flatten(value: &Value, matched: &mut usize, depth: usize, all: bool) -> Vec<(Value, bool)> {
    if depth > 20 {
        return Vec::new();
    }
    if let Some(items) = value.as_array() {
        return items.iter().flat_map(|item| flatten(item, matched, depth + 1, all)).collect();
    }
    if let Some(map) = value.as_object() {
        if has_matcher(map) {
            *matched += 1;
            return Vec::new();
        }
        let here = all || all_matcher(map);
        if map.at("hooks").is_array() {
            return flatten(map.at("hooks"), matched, depth + 1, here);
        }
        if map.at("commands").is_array() {
            return flatten(map.at("commands"), matched, depth + 1, here);
        }
    }
    if truthy(value) { vec![(value.clone(), all || matches_all(value, 0))] } else { Vec::new() }
}

const COMMAND_KEYS: [&str; 9] = ["command", "bash", "cmd", "shell", "powershell", "windows", "darwin", "macos", "linux"];

/// The one command of a hook entry: the entry itself when it is text, else the first of these keys
/// that has text. `Err(())` when a step down has a matcher: the hook never runs.
fn command_for(entry: &Value, depth: usize) -> Result<Option<String>, ()> {
    if let Some(text) = entry.as_str() {
        return Ok(Some(text.to_owned()));
    }
    let Some(map) = entry.as_object().filter(|_| depth <= 20) else {
        // An array is an object to JavaScript, with no key of these.
        return Ok(None);
    };
    if has_matcher(map) {
        return Err(());
    }
    if truthy(map.at("hooks")) {
        return command_for(map.at("hooks"), depth + 1);
    }
    if truthy(map.at("commands")) {
        return command_for(map.at("commands"), depth + 1);
    }
    Ok(COMMAND_KEYS.iter().filter_map(|key| map.at(key).as_str()).find(|text| !js::trim(text).is_empty()).map(str::to_owned))
}

const WHY_MATCHER: &str = "Botkins runs no hook with a matcher.";
const WHY_EVENT: &str = "Botkins has no event with this name.";
const WHY_COMMAND: &str = "This hook has no command.";
const WHY_SPELLING: &str = "Another spelling of this event comes later in the file, and only that one runs.";

/// The plan keeps this many rows of what is not run, and counts the rest.
pub const PLAN_NOT_RUN_ROWS: usize = 2_000;
/// The description shows this many rows of what is not run, and says how many there are.
pub const SHOWN_NOT_RUN_ROWS: usize = 40;

/// A reason as one sentence: a capital letter first, a full stop last.
fn sentence(reason: &str) -> String {
    let mut chars = reason.chars();
    let first: String = chars.next().map(|c| c.to_uppercase().collect()).unwrap_or_default();
    format!("{first}{}.", chars.as_str())
}

fn short_name(name: &str) -> String {
    js::head(name, limits::NAME).to_owned()
}

/// A thing a plugin has that is not run or cannot be shown whole.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    /// `hook` or `tool`.
    pub what: &'static str,
    pub name: String,
    pub why: String,
}

/// One hook that runs.
#[derive(Clone, Debug)]
pub struct Hook {
    pub event: &'static str,
    pub command: String,
    pub env: Map,
    pub env_not_set: Vec<NotSet>,
    pub timeout_ms: f64,
    /// A hook that an earlier Botkins did not run: a matcher of "*" or "", or the event spelled UserPromptSubmit or Stop.
    pub newly_run: bool,
}

/// Everything a plugin starts, from its files.
#[derive(Clone, Debug, Default)]
pub struct Starts {
    pub manifest_path: Option<&'static str>,
    /// The manifest that counts; nothing when it cannot be read.
    pub manifest: Option<Map>,
    pub servers: Vec<Server>,
    /// In the order they run.
    pub hooks: Vec<Hook>,
    /// What the plugin has and Botkins does not run (first 2,000 rows).
    pub not_run: Vec<Row>,
    pub not_run_count: usize,
    /// What cannot be shown whole.
    pub refused: Vec<Row>,
}

fn row_value(row: &Row) -> Value {
    json!({ "what": row.what, "name": row.name, "why": row.why })
}

fn not_set_values(list: &[NotSet]) -> Value {
    Value::Array(list.iter().map(|item| json!({ "name": item.name, "why": item.why })).collect())
}

impl Starts {
    /// The reading as JavaScript's `pluginStarts` answers it.
    pub fn to_value(&self) -> Value {
        let servers: Vec<Value> = self
            .servers
            .iter()
            .map(|server| match server {
                Server::Local { name, command, args, env, env_not_set, cwd } => {
                    json!({ "name": name, "kind": "local", "command": command, "args": args, "env": env, "envNotSet": not_set_values(env_not_set), "cwd": cwd })
                }
                Server::Remote { name, kind, url, headers, oauth } => {
                    let oauth = oauth.as_ref().map_or(Value::Null, |spec| spec.client_id.as_ref().map_or_else(|| json!({}), |id| json!({ "clientId": id })));
                    json!({ "name": name, "kind": "remote", "type": kind, "url": url, "headers": headers, "oauth": oauth })
                }
            })
            .collect();
        let hooks: Vec<Value> = self
            .hooks
            .iter()
            .map(|hook| {
                let mut value = json!({ "event": hook.event, "command": hook.command, "env": hook.env, "envNotSet": not_set_values(&hook.env_not_set), "timeoutMs": number(hook.timeout_ms) });
                if hook.newly_run {
                    value["newlyRun"] = Value::Bool(true);
                }
                value
            })
            .collect();
        json!({
            "manifestPath": self.manifest_path,
            "manifest": self.manifest,
            "servers": servers,
            "hooks": hooks,
            "notRun": self.not_run.iter().map(row_value).collect::<Vec<_>>(),
            "notRunCount": self.not_run_count,
            "refused": self.refused.iter().map(row_value).collect::<Vec<_>>(),
        })
    }
}

/// Everything a plugin starts, from its files. The runtime starts what is in `servers` and `hooks`
/// and nothing more of a plugin.
pub fn plugin_starts(read: &Reader) -> Starts {
    let (manifest_path, manifest) = first_manifest(read);
    let mut refused: Vec<Row> = Vec::new();
    let mut not_run: Vec<Row> = Vec::new();
    let mut not_run_count = 0;
    let add_not_run = |row: Row, not_run: &mut Vec<Row>, count: &mut usize| {
        *count += 1;
        if not_run.len() < PLAN_NOT_RUN_ROWS {
            not_run.push(row);
        }
    };
    let Some(manifest) = manifest else {
        return Starts { manifest_path, manifest: None, servers: Vec::new(), hooks: Vec::new(), not_run, not_run_count, refused };
    };
    // JavaScript's Map: a name set again keeps its place, a name deleted and set again goes last.
    let mut by_name: Vec<Server> = Vec::new();
    for (name, config) in server_entries(read, &manifest) {
        let plan = server_plan(&name, &config);
        match plan {
            Plan::NotRun(why) => {
                // What was started under this name before stays as it is: only this tool is not run.
                add_not_run(Row { what: "tool", name: short_name(&name), why: why.to_owned() }, &mut not_run, &mut not_run_count);
            }
            Plan::Refused(_) | Plan::Tool(_) if js::len(&name) > limits::NAME || name.contains('\0') || matches!(plan, Plan::Refused(_)) => {
                // Nothing runs under a name whose last word cannot be shown.
                by_name.retain(|server| server.name() != name);
                let why = match &plan {
                    Plan::Refused(why) => sentence(why),
                    _ => sentence(&format!("a tool's name is longer than {} characters", limits::NAME)),
                };
                refused.push(Row { what: "tool", name: short_name(&name), why });
            }
            Plan::Tool(server) => match by_name.iter().position(|held| held.name() == name) {
                Some(at) => by_name[at] = server,
                None => by_name.push(server),
            },
            Plan::Refused(_) => {}
        }
    }
    let mut by_event: Vec<(&'static str, String, Vec<Hook>)> = Vec::new();
    for (raw_event, raw_entries) in entries(&hook_source(read, &manifest)) {
        let event = canonical_event(raw_event);
        let name = short_name(raw_event);
        let mut matched = 0;
        let mut hooks = Vec::new();
        let mut found = false;
        let mut no_command = false;
        for (entry, all) in flatten(raw_entries, &mut matched, 0, false) {
            let command = match command_for(&entry, 0) {
                Ok(command) => command,
                Err(()) => {
                    matched += 1;
                    continue;
                }
            };
            let Some(command) = command.filter(|command| !js::trim(command).is_empty()) else {
                no_command = true;
                continue;
            };
            found = true;
            let Some(event) = event else { continue };
            if js::len(&command) > limits::HOOK_COMMAND || command.contains('\0') {
                refused.push(Row {
                    what: "hook",
                    name: name.clone(),
                    why: sentence(&format!("a hook's command is longer than {} characters", limits::HOOK_COMMAND)),
                });
                continue;
            }
            let own = entry.as_object();
            let env = match environment_of(own.map_or(&Value::Null, |own| own.at("env"))) {
                Ok(env) => env,
                Err(why) => {
                    refused.push(Row { what: "hook", name: name.clone(), why: sentence(&why) });
                    continue;
                }
            };
            let given = own.map_or(&Value::Null, |own| own.at("timeoutSec"));
            let seconds = if truthy(given) { js::to_number(given) } else { 10.0 };
            let seconds = if seconds.is_finite() { seconds } else { 10.0 };
            let timeout_ms = (seconds * 1_000.0).clamp(250.0, 30_000.0);
            let newly_run = all || is_alias(raw_event);
            hooks.push(Hook { event, command, env: env.env, env_not_set: env.not_set, timeout_ms, newly_run });
        }
        // One line for an event, not one for each of its entries.
        if event.is_none() && (found || matched > 0) {
            add_not_run(Row { what: "hook", name: name.clone(), why: WHY_EVENT.into() }, &mut not_run, &mut not_run_count);
        } else if event.is_some() && matched > 0 {
            add_not_run(Row { what: "hook", name: name.clone(), why: WHY_MATCHER.into() }, &mut not_run, &mut not_run_count);
        }
        if event.is_some() && no_command {
            add_not_run(Row { what: "hook", name: name.clone(), why: WHY_COMMAND.into() }, &mut not_run, &mut not_run_count);
        }
        // The same event under two spellings: the later one is the one that runs, and the earlier is said not to.
        if let (Some(event), false) = (event, hooks.is_empty()) {
            match by_event.iter().position(|(held, ..)| *held == event) {
                Some(at) => {
                    add_not_run(Row { what: "hook", name: by_event[at].1.clone(), why: WHY_SPELLING.into() }, &mut not_run, &mut not_run_count);
                    by_event[at] = (event, name, hooks);
                }
                None => by_event.push((event, name, hooks)),
            }
        }
    }
    Starts {
        manifest_path,
        manifest: Some(manifest),
        servers: by_name,
        hooks: by_event.into_iter().flat_map(|(_, _, hooks)| hooks).collect(),
        not_run,
        not_run_count,
        refused,
    }
}

/// The names of a plugin's language servers, sorted. Nothing is started from them.
pub fn lsp_names(read: &Reader) -> Vec<String> {
    for file in LSP_FILES {
        let Some(source) = read(file) else { continue };
        let data = parse(Some(&source));
        let servers = match &data {
            Some(data) if data.contains_key("lspServers") => data.at("lspServers").as_object(),
            Some(data) => Some(data),
            None => None,
        };
        let mut names: Vec<String> =
            servers.map(|servers| keys(servers).into_iter().filter(|name| js::len(name) <= limits::NAME).cloned().collect()).unwrap_or_default();
        names.sort_by(|a, b| util::cmp_utf16(a, b));
        names.truncate(100);
        return names;
    }
    Vec::new()
}

fn settings_in(value: &str) -> Vec<String> {
    PLACEHOLDER.captures_iter(value).map(|found| found[1].to_owned()).filter(|key| !BUILT_IN_VALUES.contains(&key.as_str())).collect()
}

/// The words of a local tool's line, as the plan and the description have it: the command, then each argument.
pub fn line_of(server: &Server) -> Vec<&str> {
    match server {
        Server::Local { command, args, .. } => std::iter::once(command.as_str()).chain(args.iter().map(String::as_str)).collect(),
        Server::Remote { .. } => Vec::new(),
    }
}

fn shown_env(env: &Map) -> Value {
    Value::Array(entries(env).into_iter().map(|(name, value)| json!({ "name": name, "value": value })).collect())
}

/// What a plugin starts, as a person is shown it.
#[derive(Clone, Debug)]
pub struct Described {
    pub mcp_servers: Vec<Value>,
    pub hooks: Vec<Value>,
    /// Setting to where its value goes, in the order first met.
    pub sent_to: Vec<(String, Vec<Value>)>,
    pub newly_run: bool,
    /// `{ count, items }`, only when something is not run.
    pub not_run: Option<Value>,
}

impl Described {
    /// As JavaScript's `describeStarts` answers it (with `sentTo` as an object).
    pub fn to_value(&self) -> Value {
        let mut value = json!({
            "mcpServers": self.mcp_servers,
            "hooks": self.hooks,
            "sentTo": Value::Object(self.sent_to.iter().map(|(key, places)| (key.clone(), Value::Array(places.clone()))).collect()),
            "newlyRun": self.newly_run,
        });
        if let Some(not_run) = &self.not_run {
            value["notRun"] = not_run.clone();
        }
        value
    }
    pub fn sent_for(&self, key: &str) -> Option<&Vec<Value>> {
        self.sent_to.iter().find(|(name, _)| name == key).map(|(_, places)| places)
    }
}

/// The same, as a person is shown it (`contents.mcpServers` and `contents.hooks` of plugins-v1): a
/// command's words, its folder, and each environment name with its value as the plugin wrote it
/// (it can hold `${SETTING}`; a secret is never there). A tool on the web is shown with its type,
/// its address, each header with its written value, and its sign-in client's id.
pub fn describe_starts(starts: &Starts) -> Described {
    let mut sent_to: Vec<(String, Vec<Value>)> = Vec::new();
    let goes = |value: &str, place: Value, sent_to: &mut Vec<(String, Vec<Value>)>| {
        for key in settings_in(value) {
            match sent_to.iter_mut().find(|(name, _)| *name == key) {
                Some((_, places)) => places.push(place.clone()),
                None => sent_to.push((key, vec![place.clone()])),
            }
        }
    };
    let mut mcp_servers = Vec::new();
    for server in &starts.servers {
        match server {
            Server::Local { name, command, args, env, env_not_set, cwd } => {
                for (key, value) in entries(env) {
                    goes(value.as_str().unwrap_or_default(), json!({ "tool": name, "env": key }), &mut sent_to);
                }
                let mut value = json!({ "name": name, "kind": "local", "command": command, "args": args, "env": shown_env(env) });
                if !env_not_set.is_empty() {
                    value["envNotSet"] = not_set_values(env_not_set);
                }
                if let Some(cwd) = cwd.as_ref().filter(|cwd| !cwd.is_empty()) {
                    value["cwd"] = Value::from(cwd.as_str());
                }
                mcp_servers.push(value);
            }
            Server::Remote { name, kind, url, headers, oauth } => {
                for (key, value) in entries(headers) {
                    goes(value.as_str().unwrap_or_default(), json!({ "tool": name, "header": key, "url": url }), &mut sent_to);
                }
                let mut value = json!({ "name": name, "kind": "remote", "type": kind, "url": url, "headers": shown_env(headers) });
                if let Some(oauth) = oauth {
                    value["oauth"] = Value::Bool(true);
                    if let Some(id) = &oauth.client_id {
                        value["oauthClientId"] = Value::from(id.as_str());
                    }
                }
                mcp_servers.push(value);
            }
        }
    }
    let mut hooks = Vec::new();
    for hook in &starts.hooks {
        for (key, value) in entries(&hook.env) {
            goes(value.as_str().unwrap_or_default(), json!({ "hook": hook.event, "env": key }), &mut sent_to);
        }
        let mut value = json!({ "event": hook.event, "command": hook.command, "env": shown_env(&hook.env) });
        if !hook.env_not_set.is_empty() {
            value["envNotSet"] = not_set_values(&hook.env_not_set);
        }
        value["timeoutSec"] = number(hook.timeout_ms / 1_000.0);
        hooks.push(value);
    }
    let count = starts.not_run_count.max(starts.not_run.len()) + starts.refused.len();
    let items: Vec<Value> = starts.not_run.iter().chain(&starts.refused).take(SHOWN_NOT_RUN_ROWS).map(row_value).collect();
    Described {
        mcp_servers,
        hooks,
        sent_to,
        newly_run: starts.hooks.iter().any(|hook| hook.newly_run),
        not_run: (count > 0).then(|| json!({ "count": count, "items": items })),
    }
}

/// Sentences a description's warnings are made of.
pub mod warnings {
    pub const HOOKS: &str = "Runs a command on your computer through plugin hooks.";
    pub const LOCAL: &str = "Runs a local MCP server on your computer.";
    pub const FILES: &str = "A command runs with the plugin's own files. Botkins shows each command it starts, and cannot show all that those files make it do. Install a plugin only from a source you trust.";
    pub const REMOTE: &str = "Connects to a remote MCP server.";
    pub const ENV_NOT_SET: &str = "Botkins does not set some environment names that this plugin asks for. Its tools or hooks may not work.";
    pub const NOT_RUN: &str = "Botkins does not run some hooks or tools of this plugin.";
    pub const ALL: [&str; 6] = [HOOKS, LOCAL, FILES, REMOTE, ENV_NOT_SET, NOT_RUN];
}

/// Whether a description's `notRun` (a list of rows, or `{ count, items }`) says something is not run.
pub fn something_not_run(not_run: &Value) -> bool {
    match not_run {
        Value::Array(rows) => !rows.is_empty(),
        Value::Object(_) => js::to_number(not_run.at("count")) > 0.0 || not_run.at("items").as_array().is_some_and(|items| !items.is_empty()),
        _ => false,
    }
}

/// A description's warnings, with the sentences about what the plugin starts made again from its
/// lists. `others` are kept unless they are one of those sentences.
pub fn start_warnings(mcp_servers: &[Value], hooks: &[Value], others: &[String], not_run: &Value) -> Vec<String> {
    let local = mcp_servers.iter().any(|server| server.text("kind") == Some("local"));
    let mut out: Vec<String> = others.iter().filter(|line| !warnings::ALL.contains(&line.as_str())).cloned().collect();
    if !hooks.is_empty() {
        out.push(warnings::HOOKS.into());
    }
    if local {
        out.push(warnings::LOCAL.into());
    }
    if !hooks.is_empty() || local {
        out.push(warnings::FILES.into());
    }
    if mcp_servers.iter().any(|server| server.text("kind") == Some("remote")) {
        out.push(warnings::REMOTE.into());
    }
    if mcp_servers.iter().chain(hooks).any(|item| !item.list("envNotSet").is_empty()) {
        out.push(warnings::ENV_NOT_SET.into());
    }
    if something_not_run(not_run) {
        out.push(warnings::NOT_RUN.into());
    }
    out
}

/// What of a plugin runs on this computer: each hook's command, and each tool that is a local
/// program, with every word of its line, its folder and each environment value as written. A plugin
/// with any of these is shown to the person before it is installed, updated or turned on.
pub fn plugin_runs(contents: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for hook in contents.list("hooks") {
        let mut value = json!({ "what": "hook", "when": hook.at("event"), "command": hook.at("command"), "env": if hook.at("env").is_array() { hook.at("env").clone() } else { json!([]) } });
        if !hook.list("envNotSet").is_empty() {
            value["envNotSet"] = hook.at("envNotSet").clone();
        }
        if !hook.at("timeoutSec").is_null() {
            value["timeoutSec"] = hook.at("timeoutSec").clone();
        }
        out.push(value);
    }
    for server in contents.list("mcpServers").iter().filter(|server| server.text("kind") == Some("local")) {
        let mut value = json!({
            "what": "tool", "name": server.at("name"), "command": server.at("command"),
            "args": if server.at("args").is_array() { server.at("args").clone() } else { json!([]) },
            "env": if server.at("env").is_array() { server.at("env").clone() } else { json!([]) },
        });
        if !server.list("envNotSet").is_empty() {
            value["envNotSet"] = server.at("envNotSet").clone();
        }
        if truthy(server.at("cwd")) {
            value["cwd"] = server.at("cwd").clone();
        }
        out.push(value);
    }
    out
}

/// The mark of a description that this reading made: every command that Botkins starts is in it,
/// whole. An older app cannot make it.
pub const STARTS: i64 = 1;

const CONFIG_NAMES: &[&str] = &[
    ".npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    ".pnpmfile.cjs",
    "package.json",
    "package-lock.json",
    "bunfig.toml",
    "deno.json",
    "makefile",
    "gnumakefile",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
    "pipfile",
    ".python-version",
    ".tool-versions",
    ".nvmrc",
    ".node-version",
    "gemfile",
    ".ruby-version",
    "go.mod",
    "cargo.toml",
    ".env",
    ".envrc",
    ".gitconfig",
    ".gitattributes",
    "tsconfig.json",
    ".babelrc",
    "composer.json",
    "php.ini",
    "uv.toml",
    ".pnp.cjs",
    "pyvenv.cfg",
    "conftest.py",
    "pytest.ini",
    "mise.toml",
    "deno.jsonc",
];
/// Folders that hold a program's dependencies or settings. Each is listed as one row, whatever is below it.
const CONFIG_FOLDERS: [&str; 7] = ["node_modules", ".venv", "venv", "vendor", ".bundle", ".mvn", ".cargo"];

/// True for a file that a tool reads by itself when a command runs in this folder (npm reads
/// `.npmrc`, make reads `Makefile`, python reads `pyproject.toml`, node reads `node_modules`).
/// `path` has "/" between its parts.
pub fn config_file(path: &str) -> bool {
    let lower = path.to_lowercase();
    let parts: Vec<&str> = lower.split('/').collect();
    let last = parts.last().copied().unwrap_or_default();
    CONFIG_NAMES.contains(&last) || parts.iter().any(|part| CONFIG_FOLDERS.contains(part))
}

/// The path up to and including the top-most folder of dependencies or settings that a file is
/// below (`a/node_modules/`), or nothing. The file's own name is not a folder.
pub fn dependency_folder(path: &str) -> Option<String> {
    let parts: Vec<&str> = path.split('/').collect();
    let folders = &parts[..parts.len() - 1];
    let at = folders.iter().position(|part| CONFIG_FOLDERS.contains(&part.to_lowercase().as_str()))?;
    Some(format!("{}/", parts[..=at].join("/")))
}

/// Which of a plugin's files go on to the runtime, in the folder that Botkins writes for a session:
/// only below `skills/`, `agents/` and `commands/`; no part of the path starts with "." or is
/// `node_modules`; at most ten parts; at most 1,000,000 bytes; below `agents/`, only Markdown.
pub fn handed_on(path: &str, bytes: f64) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() < 2 || parts.len() > 10 || !["skills", "agents", "commands"].contains(&parts[0]) {
        return false;
    }
    if parts.iter().any(|part| part.is_empty() || part.starts_with('.') || *part == "node_modules") {
        return false;
    }
    if bytes.is_nan() || bytes > 1_000_000.0 {
        return false;
    }
    parts[0] != "agents" || parts.last().is_some_and(|last| last.to_lowercase().ends_with(".md"))
}
