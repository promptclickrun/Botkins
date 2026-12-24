//! What the engine is told: its folders, its environment and its config
//! (`providers/botkins/default/config.mjs`).
//!
//! Everything the engine reads or writes is under Botkins' own data folder. It never sees the
//! person's own engine settings (`~/.config/opencode`, `~/.opencode`), a key or a token: its only
//! secret is this run's gateway secret, in a config only this user can read.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{Json, js};
use regex::Regex;
use serde_json::{Map, Value, json};

use crate::{
    failure::{Failure, Outcome},
    gateway::{Connection, ModelFacts, Wire},
    registry::{PROMPT_PLACEHOLDER, WARMING_PROMPT},
};

/// The agent every Botkins session runs as: Botkins' prompt, never the engine's own.
pub const AGENT: &str = "botkins";
/// Engine agents Botkins doesn't use. `title` and `summary` are hidden helpers whose prompts are the
/// engine's own: Botkins names chats itself.
pub const BUILT_IN_AGENTS: [&str; 5] = ["build", "general", "explore", "title", "summary"];

/// The prompt of the engine's compaction agent: the legacy harness's own, so compaction is told
/// what it is told there and never the engine's words.
pub const COMPACTION_SYSTEM: &str = "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";

/// The thinking levels the engine can name.
pub const EFFORTS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/// Keeps existing installs, absolute session paths, plans and context caches together, in place.
pub fn engine_data_dir(data_dir: &Path) -> PathBuf {
    let previous = data_dir.join("next");
    if previous.exists() { previous } else { data_dir.join("default") }
}

/// The engine's settings folders, all under the Botkins data folder.
#[derive(Clone, Debug)]
pub struct EngineDirs {
    /// `<engine data dir>`: the folder `sessions.json` and `bin` are in.
    pub base: PathBuf,
    pub root: PathBuf,
    pub home: PathBuf,
    pub config: PathBuf,
    pub data: PathBuf,
    pub state: PathBuf,
    pub cache: PathBuf,
    /// The folder the server starts in: empty, so it is no project.
    pub server: PathBuf,
    /// The generated config (agents and providers, with this run's gateway secret).
    pub file: PathBuf,
    /// The process that runs now, so a later run can end one that was left behind.
    pub pid_file: PathBuf,
}

impl EngineDirs {
    /// The folders of an engine data dir (see [`engine_data_dir`]).
    pub fn new(base: &Path) -> Self {
        let root = base.join("engine");
        let config = root.join("config");
        Self {
            base: base.to_owned(),
            home: root.join("home"),
            data: root.join("data"),
            state: root.join("state"),
            cache: root.join("cache"),
            server: root.join("server"),
            file: config.join("opencode").join("opencode.json"),
            pid_file: root.join("engine.pid"),
            config,
            root,
        }
    }

    /// Where the managed copy of the engine lives.
    pub fn bin(&self) -> PathBuf {
        self.base.join("bin")
    }

    /// Makes the folders, readable by this user only.
    pub fn ensure(&self) -> std::io::Result<()> {
        for folder in [&self.home, &self.config, &self.data, &self.state, &self.cache, &self.server] {
            std::fs::create_dir_all(folder)?;
            private(folder, 0o700)?;
        }
        std::fs::create_dir_all(self.config.join("opencode"))?;
        private(&self.root, 0o700)
    }
}

fn private(path: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
        Ok(())
    }
}

/// What the bot's shell gets from the app's environment: the legacy harness's allowlist plus the
/// person's XDG folders so git and gh find their settings. Nothing else.
static SHELL_ALLOWED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:path|home|userprofile|systemroot|windir|comspec|pathext|appdata|localappdata|temp|tmp|tmpdir|lang|lc_.*|shell|xdg_(?:config|data|state|cache)_home|xdg_runtime_dir)$")
        .unwrap_or_else(|_| Regex::new("a^").unwrap_or_else(|_| unreachable!("a fixed pattern")))
});

fn allowed(key: &str) -> bool {
    SHELL_ALLOWED.is_match(key)
}

/// The engine's environment: only the allowlisted keys of `base` come through, so no key, token or
/// engine setting reaches it. HOME and the XDG folders point at Botkins' own engine folders, and the
/// engine's project config, Claude Code files, sharing, updates and free models are switched off.
pub fn engine_env(base: &BTreeMap<String, String>, dirs: &EngineDirs, password: &str) -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = base.iter().filter(|(key, _)| allowed(key)).map(|(key, value)| (key.clone(), value.clone())).collect();
    let folder = |path: &Path| path.to_string_lossy().into_owned();
    env.extend([
        ("HOME".to_owned(), folder(&dirs.home)),
        ("USERPROFILE".to_owned(), folder(&dirs.home)),
        ("XDG_CONFIG_HOME".to_owned(), folder(&dirs.config)),
        ("XDG_DATA_HOME".to_owned(), folder(&dirs.data)),
        ("XDG_STATE_HOME".to_owned(), folder(&dirs.state)),
        ("XDG_CACHE_HOME".to_owned(), folder(&dirs.cache)),
        ("OPENCODE_SERVER_PASSWORD".to_owned(), password.to_owned()),
    ]);
    for switch in ["PROJECT_CONFIG", "CLAUDE_CODE", "AUTOUPDATE", "FREE_MODELS", "SHARE", "LSP_DOWNLOAD"] {
        env.insert(format!("OPENCODE_DISABLE_{switch}"), "1".into());
    }
    env
}

/// The environment of the bot's shell commands: the person's own, as on the legacy harness, so git,
/// gh and other tools read the person's home folder and settings. Only the engine server runs in
/// Botkins' own folders. `shell_home` overrides it for a member (`{ HOME, USERPROFILE, XDG_* }`).
pub fn shell_env(base: &BTreeMap<String, String>, bot_id: Option<&str>, shell_home: &Value) -> Map<String, Value> {
    let mut env = Map::new();
    let merged = base
        .iter()
        .map(|(key, value)| (key.clone(), Value::String(value.clone())))
        .chain(shell_home.as_object().into_iter().flatten().map(|(key, value)| (key.clone(), value.clone())));
    for (key, value) in merged {
        if value.is_string() && allowed(&key) {
            env.insert(key, value);
        }
    }
    if let Some(bot) = bot_id.filter(|bot| !bot.is_empty()) {
        env.insert("BOTKINS_BOT_ID".into(), Value::String(bot.to_owned()));
        if let Some(socket) = base.get("BOTKINS_SOCKET").filter(|socket| !socket.is_empty()) {
            env.insert("BOTKINS_SOCKET".into(), Value::String(socket.clone()));
        }
    }
    env
}

/// A connection's address in the engine's config: the gateway's `/botkins/c/<name>` route. It names
/// no session: the gateway finds the session from the engine's session header.
pub fn connection_url(base_url: &str, name: &str) -> String {
    let origin = url::Url::parse(base_url).map(|url| url.origin().ascii_serialization()).unwrap_or_else(|_| base_url.trim_end_matches('/').to_owned());
    format!("{origin}/botkins/c/{name}")
}

fn engine_model(model: &ModelFacts) -> Value {
    let input: Vec<&str> = if model.input.is_empty() { vec!["text"] } else { model.input.iter().map(String::as_str).collect() };
    let mut capabilities = json!({"tools": true, "input": input, "output": ["text"]});
    if model.reasoning {
        capabilities["reasoning"] = json!({"supported": true, "effort": EFFORTS});
    }
    json!({
        "name": model.name.clone().unwrap_or_else(|| model.id.clone()),
        "capabilities": capabilities,
        "limit": {"context": model.context_window.unwrap_or(128_000), "output": model.max_tokens.unwrap_or(16_384)},
        // The gateway's plan or key pays.
        "cost": {"input": 0, "output": 0}
    })
}

/// The engine's providers for these connections, by name; a connection whose API the engine can't
/// speak, or that lists no model, is left out by name in the second part.
pub fn engine_providers(gateway_url: &str, secret: &str, connections: &[Connection]) -> (Map<String, Value>, Vec<String>) {
    let mut providers = Map::new();
    let mut unsupported = Vec::new();
    for connection in connections {
        if connection.name.is_empty() {
            continue;
        }
        let package = match connection.wire {
            Some(Wire::Responses) => "@opencode/ai/providers/openai-compatible-responses",
            Some(Wire::ChatCompletions) => "@opencode/ai/providers/openai-compatible",
            Some(Wire::AnthropicMessages) => "@opencode/ai/providers/anthropic-compatible",
            None => "",
        };
        if package.is_empty() || connection.models.is_empty() {
            unsupported.push(connection.name.clone());
            continue;
        }
        // The Anthropic package adds /messages to a base that ends in /v1, as Anthropic's own does.
        let mut base = connection_url(gateway_url, &connection.name);
        if connection.wire == Some(Wire::AnthropicMessages) {
            base.push_str("/v1");
        }
        let models: Map<String, Value> = connection.models.iter().map(|model| (model.id.clone(), engine_model(model))).collect();
        providers.insert(
            connection.name.clone(),
            json!({
                "name": connection.display.clone().unwrap_or_else(|| connection.name.clone()),
                "package": package,
                "settings": {"baseURL": base, "apiKey": secret},
                "models": models
            }),
        );
    }
    (providers, unsupported)
}

/// The model the engine runs, as it names one: `{ providerID, id, variant? }`.
pub fn engine_model_ref(model: &Map<String, Value>) -> Outcome<Value> {
    let (source, id) = (model.filled("source"), model.filled("model"));
    let (Some(source), Some(id)) = (source, id) else {
        return Err(Failure::new("No model selected for this session."));
    };
    let effort = model.text("reasoningEffort").filter(|effort| !effort.is_empty()).map(|effort| if effort == "off" { "none" } else { effort });
    let mut chosen = json!({"providerID": source, "id": id});
    if let Some(effort) = effort.filter(|effort| EFFORTS.contains(effort)) {
        chosen["variant"] = json!(effort);
    }
    Ok(chosen)
}

/// What the engine keeps verbatim when it compacts a model's window, in tokens
/// (`compactionSettingsForWindow(...).keepRecentTokens` of `micro-compaction.mjs`). A percentage
/// that isn't a finite number is the default (50 to compact, 20 to keep).
pub fn keep_recent_tokens(window: f64, trigger_percent: f64, keep_percent: f64) -> u64 {
    let trigger = if trigger_percent.is_finite() { trigger_percent.clamp(25.0, 95.0) } else { 50.0 };
    let keep = if keep_percent.is_finite() { 5.0_f64.max((trigger - 10.0).min(keep_percent)) } else { 20.0 };
    if !window.is_finite() || window <= 0.0 {
        return 20_000;
    }
    let desired_trigger = 16_384.0_f64.max((window * trigger / 100.0).floor());
    4_000.0_f64.max((desired_trigger - 4_000.0).min((window * keep / 100.0).floor())) as u64
}

/// Botkins' compaction setting as the engine's: compact when the window is `triggerPercent` full
/// (the engine keeps the rest free, as `buffer`), on by default. With the window known
/// (`contextWindow`), the recent conversation kept verbatim is `keepPercent` of it, in tokens.
pub fn engine_compaction(compaction: &Value) -> Value {
    let number = |key: &str| js::to_number(compaction.at(key));
    let (trigger, window) = (number("triggerPercent"), number("contextWindow"));
    let mut out = Map::new();
    out.insert("auto".into(), Value::Bool(true));
    let percent = |key: &str| compaction.at(key).as_f64().unwrap_or(f64::NAN);
    let keep = (window.is_finite() && window > 0.0).then(|| keep_recent_tokens(window, percent("triggerPercent"), percent("keepPercent")));
    if trigger.is_finite() && trigger > 0.0 {
        let free = js::round(100.0 - trigger).clamp(1.0, 99.0);
        out.insert("buffer".into(), Value::String(format!("{}%", js::number(free))));
    }
    if let Some(tokens) = keep {
        out.insert("keep".into(), json!({"tokens": tokens}));
    }
    Value::Object(out)
}

/// The one compaction setting the engine gets for all its live sessions (each one's
/// [`engine_compaction`], newest last). The engine has a single keep, so it is kept only when every
/// session's is the same: otherwise a chat would compact with another chat's budget. None with no
/// session.
pub fn shared_compaction(list: &[Value]) -> Option<Value> {
    let latest = list.last()?;
    let tokens = latest.pointer("/keep/tokens");
    if tokens.is_some() && list.iter().all(|each| each.pointer("/keep/tokens") == tokens) {
        return Some(latest.clone());
    }
    let mut rest = latest.clone();
    if let Some(fields) = rest.as_object_mut() {
        fields.shift_remove("keep");
    }
    Some(rest)
}

/// The engine's config: Botkins' connections, normal and planning agents, and compaction.
pub fn engine_config(providers: &Map<String, Value>, compaction: Option<&Value>, cache_warming: bool) -> Value {
    let mut agents = Map::new();
    for id in BUILT_IN_AGENTS {
        agents.insert(id.into(), json!({"disabled": true}));
    }
    agents.insert("compaction".into(), json!({"system": COMPACTION_SYSTEM}));
    // Both agents get the session's Botkins prompt from the gateway.
    agents.insert("plan".into(), json!({"mode": "primary", "hidden": true, "system": PROMPT_PLACEHOLDER}));
    agents.insert(AGENT.into(), json!({"mode": "primary", "hidden": true, "system": PROMPT_PLACEHOLDER}));
    let mut config = json!({
        "$schema": "https://opencode.ai/config.json",
        "share": "disabled",
        "update": "disable",
        // The engine owns scheduling, cancellation, cache-miss detection and the transient
        // generate request. Keep-alives never extend the hour.
        "warming": if cache_warming { json!({"interval": "5 minutes", "duration": "1 hour", "prompt": WARMING_PROMPT}) } else { json!(false) },
        "default_agent": AGENT,
        "providers": providers,
        "agents": agents
    });
    if let Some(compaction) = compaction {
        config["compaction"] = compaction.clone();
    }
    config
}

/// Writes the config where the engine reads it, readable by this user only (0600): it holds this
/// run's gateway secret. Written whole to a temporary file first, so the engine never reads half
/// a file.
pub fn write_engine_config(dirs: &EngineDirs, text: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    if let Some(parent) = dirs.file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary = PathBuf::from(format!("{}.tmp-{}", dirs.file.display(), std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temporary)?;
    private(&temporary, 0o600)?;
    file.write_all(text.as_bytes())?;
    drop(file);
    std::fs::rename(&temporary, &dirs.file)
}

/// Removes the generated config (the engine stopped): no secret stays on disk.
pub fn remove_engine_config(dirs: &EngineDirs) {
    let _ = std::fs::remove_file(&dirs.file);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection(name: &str, wire: Option<Wire>) -> Connection {
        Connection {
            name: name.into(),
            display: None,
            wire,
            path: String::new(),
            models: vec![ModelFacts {
                id: "m".into(),
                name: Some("M".into()),
                input: vec![],
                reasoning: true,
                max_tokens: None,
                context_window: Some(200_000),
            }],
        }
    }

    #[test]
    fn providers_are_connections_at_the_gateway_and_the_unsupported_are_named() {
        let (providers, unsupported) = engine_providers(
            "http://127.0.0.1:9/",
            "secret",
            &[connection("chatgpt", Some(Wire::Responses)), connection("claude", Some(Wire::AnthropicMessages)), connection("odd", None)],
        );
        assert_eq!(providers.keys().collect::<Vec<_>>(), ["chatgpt", "claude"]);
        assert_eq!(unsupported, ["odd"]);
        assert_eq!(providers["chatgpt"]["settings"], json!({"baseURL": "http://127.0.0.1:9/botkins/c/chatgpt", "apiKey": "secret"}));
        assert_eq!(providers["claude"]["settings"]["baseURL"], "http://127.0.0.1:9/botkins/c/claude/v1");
        assert_eq!(
            providers["chatgpt"]["models"]["m"],
            json!({"name": "M", "capabilities": {"tools": true, "input": ["text"], "output": ["text"], "reasoning": {"supported": true, "effort": EFFORTS}}, "limit": {"context": 200000, "output": 16384}, "cost": {"input": 0, "output": 0}})
        );
    }

    #[test]
    fn the_config_has_the_javascript_hosts_shape_and_order() {
        let config = engine_config(&Map::new(), None, false);
        assert_eq!(config.as_object().unwrap().keys().collect::<Vec<_>>(), ["$schema", "share", "update", "warming", "default_agent", "providers", "agents"]);
        assert_eq!(config["warming"], false);
        assert_eq!(
            config["agents"].as_object().unwrap().keys().collect::<Vec<_>>(),
            ["build", "general", "explore", "title", "summary", "compaction", "plan", "botkins"]
        );
        let warm = engine_config(&Map::new(), Some(&json!({"auto": true})), true);
        assert_eq!(warm["warming"]["interval"], "5 minutes");
        assert_eq!(warm["compaction"], json!({"auto": true}));
    }

    #[test]
    fn compaction_follows_the_percentages_and_the_window() {
        assert_eq!(engine_compaction(&json!({"triggerPercent": 60})), json!({"auto": true, "buffer": "40%"}));
        assert_eq!(engine_compaction(&json!({})), json!({"auto": true}));
        assert_eq!(
            engine_compaction(&json!({"triggerPercent": 50, "keepPercent": 20, "contextWindow": 200000})),
            json!({"auto": true, "buffer": "50%", "keep": {"tokens": 40000}})
        );
        let same = engine_compaction(&json!({"contextWindow": 100000}));
        let other = engine_compaction(&json!({"contextWindow": 400000}));
        assert_eq!(shared_compaction(&[same.clone(), same.clone()]), Some(same.clone()));
        assert_eq!(shared_compaction(&[same, other]), Some(json!({"auto": true})));
        assert_eq!(shared_compaction(&[]), None);
    }

    #[test]
    fn a_model_is_named_by_its_connection_and_level() {
        let model = |value: Value| value.as_object().cloned().unwrap();
        assert_eq!(
            engine_model_ref(&model(json!({"model": "gpt-6", "source": "chatgpt", "reasoningEffort": "off"}))).unwrap(),
            json!({"providerID": "chatgpt", "id": "gpt-6", "variant": "none"})
        );
        assert_eq!(
            engine_model_ref(&model(json!({"model": "gpt-6", "source": "chatgpt", "reasoningEffort": "ultra"}))).unwrap(),
            json!({"providerID": "chatgpt", "id": "gpt-6"})
        );
        assert_eq!(engine_model_ref(&model(json!({"model": "gpt-6"}))).unwrap_err().message, "No model selected for this session.");
    }

    #[test]
    fn the_engine_environment_holds_nothing_of_the_person() {
        let dirs = EngineDirs::new(Path::new("/data"));
        let base = BTreeMap::from([
            ("HOME".to_owned(), "/home/person".to_owned()),
            ("PATH".to_owned(), "/bin".to_owned()),
            ("OPENAI_API_KEY".to_owned(), "sk-x".to_owned()),
        ]);
        let env = engine_env(&base, &dirs, "word");
        let own = Path::new("/data").join("engine").join("home").display().to_string();
        assert_eq!((env["HOME"].as_str(), env["PATH"].as_str(), env["OPENCODE_DISABLE_SHARE"].as_str()), (own.as_str(), "/bin", "1"));
        assert_eq!(env["USERPROFILE"], own);
        assert!(!env.contains_key("OPENAI_API_KEY") && !env.values().any(|value| value.contains("person")));
        let shell = shell_env(&base, Some("bot"), &json!({"HOME": "/member"}));
        assert_eq!((shell["HOME"].as_str(), shell["BOTKINS_BOT_ID"].as_str()), (Some("/member"), Some("bot")));
        assert!(!shell.contains_key("OPENAI_API_KEY"));
    }

    #[test]
    fn engine_data_stays_where_the_javascript_host_put_it() {
        let folder = tempfile::tempdir().unwrap();
        assert_eq!(engine_data_dir(folder.path()), folder.path().join("default"));
        std::fs::create_dir(folder.path().join("next")).unwrap();
        assert_eq!(engine_data_dir(folder.path()), folder.path().join("next"));
        let dirs = EngineDirs::new(&folder.path().join("default"));
        assert_eq!(dirs.file, folder.path().join("default/engine/config/opencode/opencode.json"));
        assert_eq!(dirs.bin(), folder.path().join("default/bin"));
    }
}
