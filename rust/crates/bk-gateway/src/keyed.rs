//! The providers that run on a key: OpenRouter, Azure Foundry, an OpenAI endpoint. Follows
//! `desktop/desktop/providers/keyed/config.mjs` and what the gateway uses of
//! `desktop/desktop/providers/keyed/index.mjs`.
//!
//! None of them has a program of its own. A chat on one of their models runs in a harness, which
//! sends its model requests to the gateway (`POST /key/<id>/…`), which adds the real key and
//! forwards them. So the key never reaches a harness, a log or the app's page. The settings that
//! are not secret (an endpoint, the models a person deployed) are kept in `<dir>/<id>.json`, checked
//! by [`normalise_config`].
//!
//!   openrouter  no settings; the address is fixed.
//!   foundry     name (optional), endpoint (the Azure resource, kept as `<origin>/openai/v1`), apiVersion, models.
//!   openai-api  name (optional), baseUrl, api ("responses" | "completions"), models.
//!
//! A model is `{ id, name?, api?, contextWindow?, maxOutput?, efforts? }`. `id` is what the endpoint
//! calls it (for Foundry, the deployment's name).

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use bk_base::{
    Error, Json, Map, Result, Value, js,
    json::{JsonMut, truthy},
    refuse,
};
use regex::Regex;
use serde_json::json;
use url::Url;

use crate::{
    HttpClient, HttpRequest, ModelEntry,
    http_client::{Redirects, collect_bytes},
};

/// The ids of the key providers, in the order they are listed.
pub const KEYED_IDS: [&str; 3] = ["openrouter", "foundry", "openai-api"];

/// What each takes.
pub struct KeyedSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub fields: &'static [&'static str],
    pub key_optional: bool,
    pub key_url: Option<&'static str>,
}

/// The three providers.
pub const KEYED: [KeyedSpec; 3] = [
    KeyedSpec {
        id: "openrouter",
        name: "OpenRouter",
        description: "Hundreds of models through one OpenRouter key.",
        fields: &[],
        key_optional: false,
        key_url: Some("https://openrouter.ai/keys"),
    },
    KeyedSpec {
        id: "foundry",
        name: "Azure Foundry",
        description: "The models you deployed in your Azure AI Foundry resource.",
        fields: &["name", "endpoint", "apiVersion", "models"],
        key_optional: false,
        key_url: Some("https://ai.azure.com"),
    },
    KeyedSpec {
        id: "openai-api",
        name: "OpenAI endpoint",
        description: "OpenAI's API, or any server that speaks it (Ollama, vLLM, LM Studio).",
        fields: &["name", "baseUrl", "api", "models"],
        key_optional: true,
        key_url: None,
    },
];

/// The provider with that id.
pub fn spec(id: &str) -> Option<&'static KeyedSpec> {
    KEYED.iter().find(|spec| spec.id == id)
}

/// What a request can be sent to, through the gateway.
pub const KEY_PATHS: [&str; 2] = ["chat/completions", "responses"];

/// OpenRouter's address.
pub const OPENROUTER_BASE: &str = "https://openrouter.ai/api/v1";

const MAX_MODELS: usize = 50;
const MAX_NAME: usize = 80;
const MAX_TOKENS: i64 = 100_000_000;
/// The thinking levels a model can be given.
pub const KEYED_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
const MODEL_KEYS: [&str; 6] = ["id", "name", "api", "contextWindow", "maxOutput", "efforts"];
const APIS: [&str; 2] = ["responses", "completions"];
/// Model-level API modes include "decisions" for System One / Decisions models.
const MODEL_APIS: [&str; 4] = ["responses", "completions", "decisions", "realtime"];
/// What OpenRouter takes as `reasoning.effort`.
const OPENROUTER_EFFORTS: [&str; 3] = ["low", "medium", "high"];

static MODEL_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_.:/@+-]{1,128}$").expect("a fixed pattern"));
static API_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_.-]{1,40}$").expect("a fixed pattern"));
static REALTIME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^gpt-realtime(?:-mini|-2(?:\.1)?(?:-mini)?)?(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$").expect("a fixed pattern"));
static LISTED_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_.:/@+~-]{1,128}$").expect("a fixed pattern"));
/// A server's model list is often every model it has, most of which can't hold a chat. These are
/// left out of the picker (a person can still name one by hand).
static NOT_CHAT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)(^|[/:_-])(text-embedding|embedding|embed|tts|whisper|dall-e|gpt-image|image|moderation|transcribe|realtime|audio|davinci|babbage|sora|computer-use|search-preview)($|[/:_.-])").expect("a fixed pattern")
});
/// A configured model that is a decision classifier, by its name.
static DECISION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)decision|systemone|system-one|(^|[/_-])jev([._-]|$)").expect("a fixed pattern"));

/// Realtime speech-only and transcription models cannot read an image.
pub fn is_realtime_vision(id: &str) -> bool {
    REALTIME.is_match(id)
}

fn blank(value: &Value) -> bool {
    value.is_null() || value.as_str() == Some("")
}

/// Ends the function with a refusal of a setting, coded `BAD_CONFIG`.
macro_rules! bad {
    ($($words:tt)+) => {
        return Err(Error::coded("BAD_CONFIG", format!($($words)+)))
    };
}

/// True for this computer and the private network: a name that never leaves it, or a private address.
pub fn is_local_host(hostname: &str) -> bool {
    let host = hostname.strip_prefix('[').unwrap_or(hostname);
    let host = host.strip_suffix(']').unwrap_or(host).to_lowercase();
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return true;
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|part| (1..=3).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())) {
        let (a, b): (u32, u32) = (parts[0].parse().unwrap_or(0), parts[1].parse().unwrap_or(0));
        return a == 127 || a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168) || (a == 169 && b == 254);
    }
    let hex = |byte: &u8| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte);
    // fc00::/7 and fe80::/10, by bytes: a name that was typed can hold any letter.
    host == "::1"
        || matches!(host.as_bytes(), [b'f', b'c' | b'd', a, b, b':', ..] if hex(a) && hex(b))
        || matches!(host.as_bytes(), [b'f', b'e', b'8'..=b'b', a, b':', ..] if hex(a))
}

/// True when an address names this computer or the private network (a server there needs no key).
pub fn is_local_address(address: &str) -> bool {
    Url::parse(address).ok().and_then(|url| url.host_str().map(is_local_host)).unwrap_or(false)
}

/// A web address, checked: https (http for the local network only where `local` is set), no login, query or fragment.
fn address(value: &Value, what: &str, local: bool) -> Result<Url> {
    let Some(text) = value.as_str() else { bad!("{what} has to be a web address.") };
    let text = js::trim(text);
    if text.is_empty() || js::len(text) > 300 {
        bad!("{what} has to be a web address of at most 300 characters.");
    }
    let Ok(url) = Url::parse(text) else { bad!("{what} isn't a web address.") };
    if url.scheme() != "https" && !(local && url.scheme() == "http" && url.host_str().is_some_and(is_local_host)) {
        bad!("{what} has to start with https://{}", if local { " (http:// works only for this computer or your own network)." } else { "." });
    }
    if !url.username().is_empty() || url.password().is_some() {
        bad!("{what} can't hold a user name or password. The key is kept apart.");
    }
    if url.query().is_some_and(|query| !query.is_empty()) || url.fragment().is_some_and(|fragment| !fragment.is_empty()) {
        bad!("{what} can't hold a query or a fragment.");
    }
    Ok(url)
}

/// `https://NAME.services.ai.azure.com`, with or without `/openai` or `/openai/v1`, as `<origin>/openai/v1`.
pub fn foundry_endpoint(value: &Value) -> Result<String> {
    let url = address(value, "The endpoint", false)?;
    let path = url.path().trim_end_matches('/');
    if !matches!(path, "" | "/openai" | "/openai/v1") {
        bad!("The endpoint is your Azure resource's address, like https://NAME.services.ai.azure.com.");
    }
    Ok(format!("{}/openai/v1", url.origin().ascii_serialization()))
}

fn has_control(text: &str) -> bool {
    text.chars().any(|char| char <= '\u{1f}' || char == '\u{7f}')
}

fn model_list(raw: &Value) -> Result<Vec<Value>> {
    if blank(raw) {
        return Ok(Vec::new());
    }
    let Some(items) = raw.as_array() else { bad!("The models have to be a list.") };
    if items.len() > MAX_MODELS {
        bad!("Botkins takes at most {MAX_MODELS} models here.");
    }
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for entry in items {
        let Some(fields) = entry.as_object() else { bad!("Each model needs an id.") };
        for (key, value) in fields {
            if !MODEL_KEYS.contains(&key.as_str()) && !blank(value) {
                bad!("A model doesn't take \"{key}\".");
            }
        }
        let id = entry.text("id").map(js::trim).unwrap_or_default();
        if !MODEL_ID.is_match(id) {
            bad!("A model's id is its name at the endpoint: letters, digits and . _ : / @ + - (at most 128).");
        }
        if seen.contains(&id) {
            bad!("The model {id} is listed twice.");
        }
        seen.push(id);
        let mut model = Map::new();
        model.insert("id".into(), id.into());
        if !blank(entry.at("name")) {
            let name = entry.text("name").map(js::trim).unwrap_or_default();
            if name.is_empty() || js::len(name) > MAX_NAME || has_control(name) {
                bad!("A model's name is one line of at most {MAX_NAME} characters.");
            }
            model.insert("name".into(), name.into());
        }
        if !blank(entry.at("api")) {
            let Some(api) = entry.text("api").filter(|api| MODEL_APIS.contains(api)) else {
                bad!("A model's api is \"responses\", \"completions\", \"realtime\" or \"decisions\".")
            };
            model.insert("api".into(), api.into());
        }
        for key in ["contextWindow", "maxOutput"] {
            if !blank(entry.at(key)) {
                let Some(tokens) = entry.whole(key).filter(|tokens| (1..=MAX_TOKENS).contains(tokens)) else {
                    bad!("A model's {key} is a whole number of tokens.")
                };
                model.insert(key.into(), tokens.into());
            }
        }
        if !blank(entry.at("efforts")) {
            let Some(items) = entry.at("efforts").as_array() else { bad!("A model's efforts have to be a list of thinking levels.") };
            let mut efforts: Vec<String> = Vec::new();
            for item in items {
                let level = item.as_str().map(|level| js::trim(level).to_lowercase()).unwrap_or_default();
                if !KEYED_EFFORTS.contains(&level.as_str()) {
                    bad!("A model's thinking levels are {}.", KEYED_EFFORTS.join(", "));
                }
                if !efforts.contains(&level) {
                    efforts.push(level);
                }
            }
            if !efforts.is_empty() {
                model.insert("efforts".into(), efforts.into());
            }
        }
        out.push(Value::Object(model));
    }
    Ok(out)
}

/// A provider's settings, checked and made plain. Refuses with a sentence for the first thing
/// wrong. A setting the provider doesn't have is refused by name; a blank one is the same as none.
pub fn normalise_config(id: &str, raw: &Value) -> Result<Value> {
    let Some(spec) = spec(id) else { bad!("Unknown model provider.") };
    let empty = json!({});
    let given = if blank(raw) { &empty } else { raw };
    let Some(fields) = given.as_object() else { bad!("The settings have to be an object.") };
    for (key, value) in fields {
        if !spec.fields.contains(&key.as_str()) && !blank(value) {
            bad!("{} doesn't take \"{key}\".", spec.name);
        }
    }
    let mut config = Map::new();
    if spec.fields.contains(&"name") && !blank(given.at("name")) {
        let name = given.text("name").map(js::trim).unwrap_or_default();
        if name.is_empty() || js::len(name) > MAX_NAME || has_control(name) {
            bad!("The name is one line of at most {MAX_NAME} characters.");
        }
        config.insert("name".into(), name.into());
    }
    if spec.fields.contains(&"endpoint") && !blank(given.at("endpoint")) {
        config.insert("endpoint".into(), foundry_endpoint(given.at("endpoint"))?.into());
    }
    if spec.fields.contains(&"baseUrl") && !blank(given.at("baseUrl")) {
        let url = address(given.at("baseUrl"), "The address", true)?;
        config.insert("baseUrl".into(), format!("{}{}", url.origin().ascii_serialization(), url.path().trim_end_matches('/')).into());
    }
    if spec.fields.contains(&"api") {
        if !blank(given.at("api")) && !given.text("api").is_some_and(|api| APIS.contains(&api)) {
            bad!("The api is \"responses\" or \"completions\".");
        }
        config.insert("api".into(), if blank(given.at("api")) { "responses".into() } else { given.at("api").clone() });
    }
    if spec.fields.contains(&"apiVersion") && !blank(given.at("apiVersion")) {
        let Some(version) = given.text("apiVersion").map(js::trim).filter(|version| API_VERSION.is_match(version)) else {
            bad!("The api version is like 2024-10-21 or preview.")
        };
        config.insert("apiVersion".into(), version.into());
    }
    if spec.fields.contains(&"models") {
        config.insert("models".into(), model_list(given.at("models"))?.into());
    }
    Ok(Value::Object(config))
}

/// The API a configured model is spoken to in: its own, else the provider's, else Chat Completions.
pub fn model_api<'a>(config: &'a Value, model: Option<&'a Value>) -> &'a str {
    model.and_then(|model| model.text("api")).or_else(|| config.text("api")).unwrap_or("completions")
}

/// The one sentence on what is still missing, or none.
pub fn needs(id: &str, config: &Value, has_key: bool) -> Option<&'static str> {
    match id {
        "openrouter" => (!has_key).then_some("Paste your OpenRouter key (it starts with sk-or-)."),
        "foundry" => {
            if !has_key {
                Some("Paste your Azure resource's key.")
            } else if !truthy(config.at("endpoint")) {
                Some("Add your Azure resource's endpoint, like https://NAME.services.ai.azure.com.")
            } else if config.list("models").is_empty() {
                Some("Add at least one deployment: the name you gave a model in your Azure resource.")
            } else {
                None
            }
        }
        _ => {
            if !truthy(config.at("baseUrl")) {
                Some("Add the server's address, like https://api.openai.com/v1 or http://localhost:11434/v1.")
            } else if !has_key && !is_local_address(config.text("baseUrl").unwrap_or_default()) {
                Some("Paste an API key. Only a server on this computer or your own network works without one.")
            } else {
                None
            }
        }
    }
}

/// Where the gateway sends a key provider's requests, with its key in the headers.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct KeyedConnection {
    pub base_url: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    /// The values to keep out of any error text.
    pub secrets: Vec<String>,
}

/// Where a provider's requests go, from its settings and key; none when something is missing.
pub fn connection(id: &str, config: &Value, key: Option<&str>) -> Option<KeyedConnection> {
    let key = key.filter(|key| !key.is_empty());
    if needs(id, config, key.is_some()).is_some() {
        return None;
    }
    let secrets = key.map(|key| vec![key.to_owned()]).unwrap_or_default();
    Some(match id {
        "openrouter" => KeyedConnection {
            base_url: OPENROUTER_BASE.into(),
            query: Vec::new(),
            headers: vec![
                ("authorization".into(), format!("Bearer {}", key?)),
                ("http-referer".into(), "https://botkins.app".into()),
                ("x-title".into(), "Botkins".into()),
            ],
            secrets,
        },
        "foundry" => KeyedConnection {
            base_url: config.text("endpoint")?.to_owned(),
            query: config.filled("apiVersion").map(|version| vec![("api-version".into(), version.to_owned())]).unwrap_or_default(),
            headers: vec![("api-key".into(), key?.to_owned())],
            secrets,
        },
        _ => KeyedConnection {
            base_url: config.text("baseUrl")?.to_owned(),
            query: Vec::new(),
            headers: key.map(|key| vec![("authorization".into(), format!("Bearer {key}"))]).unwrap_or_default(),
            secrets,
        },
    })
}

/// The workspace replaces the settings by rename. The harness can be running before
/// that first configure, or long after an endpoint has been replaced or removed.
pub struct KeyedSettings {
    dir: Option<PathBuf>,
    saved: Mutex<HashMap<String, SavedConfig>>,
}

struct SavedConfig {
    file: Option<FileVersion>,
    value: Value,
}

#[derive(PartialEq)]
struct FileVersion {
    inode: u64,
    modified: std::time::SystemTime,
    len: u64,
}

fn version(file: &Path) -> Option<FileVersion> {
    use bk_base::os::MetadataExt;
    let meta = bk_base::os::stat(file).ok()?;
    Some(FileVersion { inode: meta.ino(), modified: meta.modified().ok()?, len: meta.len() })
}

impl KeyedSettings {
    /// Without a folder the settings are kept in memory only.
    pub fn new(dir: Option<&Path>) -> Self {
        Self { dir: dir.map(Path::to_owned), saved: Mutex::new(HashMap::new()) }
    }

    fn file(&self, id: &str) -> Option<PathBuf> {
        self.dir.as_ref().map(|dir| dir.join(format!("{id}.json")))
    }

    /// The settings kept, as `normalise_config` makes them; a missing or damaged file is no settings.
    pub fn config(&self, id: &str) -> Value {
        let path = self.file(id);
        let file = path.as_deref().and_then(version);
        if let Some(saved) = self.saved.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(id)
            && saved.file == file
        {
            return saved.value.clone();
        }
        let read = path.and_then(|p| fs::read_to_string(p).ok()).and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let Some(value) = read.and_then(|raw| normalise_config(id, &raw).ok()) else {
            return normalise_config(id, &json!({})).unwrap_or_else(|_| json!({}));
        };
        if file.is_some() {
            self.saved.lock().unwrap_or_else(|p| p.into_inner()).insert(id.to_owned(), SavedConfig { file, value: value.clone() });
        }
        value
    }

    /// Replaces the settings (the whole of them). Refuses with a sentence when a value isn't acceptable.
    pub fn configure(&self, id: &str, raw: &Value) -> Result<Value> {
        use bk_base::os::OpenOptionsExt;
        use std::io::Write;
        let config = normalise_config(id, raw)?;
        if let Some(file) = self.file(id).filter(|_| spec(id).is_some_and(|spec| !spec.fields.is_empty())) {
            let temp = file.with_extension("json.tmp");
            if let Some(dir) = file.parent() {
                fs::create_dir_all(dir)?;
            }
            fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&temp)?.write_all(js::stringify(&config).as_bytes())?;
            bk_base::os::rename(&temp, file)?;
            self.saved.lock().unwrap_or_else(|p| p.into_inner()).remove(id);
        } else {
            self.saved.lock().unwrap_or_else(|p| p.into_inner()).insert(id.to_owned(), SavedConfig { file: None, value: config.clone() });
        }
        Ok(config)
    }
}

/// A model of a key provider's list, as a picker shows it.
#[derive(Clone, Debug, PartialEq)]
pub struct KeyedModel {
    pub id: String,
    pub name: String,
    /// `responses` or `completions`.
    pub api: String,
    pub efforts: Vec<String>,
    pub context_window: Option<u64>,
    pub max_output: Option<u64>,
    pub vision: Option<bool>,
}

impl KeyedModel {
    /// As the connection list carries it.
    pub fn entry(&self) -> ModelEntry {
        ModelEntry {
            id: self.id.clone(),
            name: self.name.clone(),
            context_window: self.context_window,
            max_prompt: None,
            max_output: self.max_output,
            efforts: self.efforts.clone(),
            default_effort: None,
            vision: self.vision.unwrap_or(true),
            tools: true,
            recommended: false,
        }
    }
}

/// The thinking levels a server's model list declares for a model, or none when it says nothing.
/// Only an explicit declaration counts: a list of levels (`supported_reasoning_efforts`, as some
/// gateways send, or `supportedReasoningEfforts`), or OpenRouter's `supported_parameters` naming
/// `reasoning` or `reasoning_effort`. A plain OpenAI `/models` entry has no such field, and a model
/// with no declaration offers no levels rather than guessed ones.
pub fn declared_efforts(item: &Value) -> Vec<String> {
    if !item.is_object() {
        return Vec::new();
    }
    let listed = [item.at("supported_reasoning_efforts"), item.at("supportedReasoningEfforts"), item.at("capabilities").at("supported_reasoning_efforts")]
        .into_iter()
        .find(|value| !value.is_null())
        .unwrap_or(&Value::Null);
    if let Some(listed) = listed.as_array() {
        return KEYED_EFFORTS
            .iter()
            .filter(|level| listed.iter().any(|given| given.as_str().is_some_and(|given| given.to_lowercase() == **level)))
            .map(|level| (*level).to_owned())
            .collect();
    }
    if let Some(params) = item.at("supported_parameters").as_array()
        && params.iter().any(|param| matches!(param.as_str(), Some("reasoning" | "reasoning_effort")))
    {
        return OPENROUTER_EFFORTS.iter().map(|level| (*level).to_owned()).collect();
    }
    Vec::new()
}

/// An entry whose only output is decisions.
fn decision_only(item: &Value) -> bool {
    let out =
        if item.at("architecture").at("output_modalities").is_null() { item.at("output_modalities") } else { item.at("architecture").at("output_modalities") };
    out.as_array().is_some_and(|out| !out.is_empty() && out.iter().all(|modality| modality.as_str() == Some("decisions")))
}

/// An entry whose server says it can chat, and whose retirement date has not passed.
fn chats(item: &Value, now: i64) -> bool {
    if !item.is_object() {
        return false;
    }
    if item.at("capabilities").is_object() && item.at("capabilities").no("chat_completion") {
        return false;
    }
    let retired = item.at("deprecation").text("inference").and_then(bk_base::time::parse);
    retired.is_none_or(|retired| retired >= now)
}

fn tokens(value: &Value) -> Option<u64> {
    value.whole("").or_else(|| bk_base::json::whole(value)).filter(|tokens| *tokens > 0).map(|tokens| tokens as u64)
}

/// The id, efforts and vision of each model a server lists that a bot can chat with.
pub struct Listed {
    pub id: String,
    pub efforts: Vec<String>,
    pub vision: Option<bool>,
}

/// What a model list holds: the entries of `data`, or the list itself.
fn raw_list(body: &Value) -> Vec<Value> {
    body.at("data").as_array().or_else(|| body.as_array()).cloned().unwrap_or_default()
}

/// The ids a server lists that speak the live screen-and-commands protocol.
fn realtime_ids(raw: &[Value], now: i64) -> Vec<String> {
    raw.iter()
        .filter(|entry| {
            if let Some(id) = entry.as_str() {
                return is_realtime_vision(id);
            }
            let Some(id) = entry.text("id").filter(|id| LISTED_ID.is_match(id)) else { return false };
            if decision_only(entry) || entry.at("deprecation").text("inference").and_then(bk_base::time::parse).is_some_and(|retired| retired < now) {
                return false;
            }
            let inputs = if entry.at("input_modalities").is_null() { entry.at("architecture").at("input_modalities") } else { entry.at("input_modalities") };
            let caps = entry.at("capabilities");
            let sees = inputs.as_array().is_some_and(|inputs| inputs.iter().any(|input| input.as_str() == Some("image")));
            if caps.no("vision")
                || caps.no("tools")
                || caps.no("function_calling")
                || caps.no("realtime")
                || (inputs.is_array() && !sees)
                || caps.filled("protocol").is_some_and(|protocol| protocol != "openai-realtime")
            {
                return false;
            }
            // Compatible endpoints can advertise their own deployment ids. A name or a streaming
            // text flag alone cannot confer image or tool support.
            is_realtime_vision(id) || (caps.yes("realtime") && (caps.yes("vision") || sees) && (caps.yes("function_calling") || caps.yes("tools")))
        })
        .map(|entry| entry.as_str().or_else(|| entry.text("id")).unwrap_or_default().to_owned())
        .take(32)
        .collect()
}

/// The models of a server's list that a bot can chat with, as { id, efforts, vision }.
pub fn listed_models(raw: &[Value], realtime: &[String], now: i64) -> Vec<Listed> {
    let mut out: Vec<Listed> = Vec::new();
    for item in raw {
        let wanted = item.is_string()
            || (chats(item, now)
                && !decision_only(item)
                && (!item.text("id").is_some_and(|id| realtime.iter().any(|each| each == id)) || item.at("capabilities").yes("chat_completion")));
        if !wanted {
            continue;
        }
        let Some(id) = item.as_str().or_else(|| item.text("id")).filter(|id| !id.is_empty() && js::len(id) <= 200 && !NOT_CHAT.is_match(id)) else { continue };
        if out.iter().any(|each| each.id == id) {
            continue;
        }
        let inputs = if item.at("input_modalities").is_null() { item.at("architecture").at("input_modalities") } else { item.at("input_modalities") };
        let vision = match inputs.as_array() {
            Some(inputs) => Some(inputs.iter().any(|input| input.as_str() == Some("image"))),
            None => item.at("capabilities").flag("vision"),
        };
        out.push(Listed { id: id.to_owned(), efforts: declared_efforts(item), vision });
    }
    out.truncate(500);
    out
}

/// How long a model list is waited for.
const LIST_WAIT: Duration = Duration::from_secs(7);
/// OpenRouter's list is large and changes slowly.
const OPENROUTER_FRESH: Duration = Duration::from_secs(10 * 60);

/// A key provider's model lists: what the person configured, and what the server says.
pub struct KeyedModels {
    pub settings: KeyedSettings,
    openrouter: Mutex<Option<(Instant, Vec<KeyedModel>)>>,
    realtime: Mutex<Vec<String>>,
}

impl KeyedModels {
    /// The model lists of the key providers, over their settings.
    pub fn new(settings: KeyedSettings) -> Self {
        Self { settings, openrouter: Mutex::new(None), realtime: Mutex::new(Vec::new()) }
    }

    /// Forgets what was listed (the key or the settings changed).
    pub fn refresh(&self) {
        *self.openrouter.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        self.realtime.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clear();
    }

    /// The models of a provider for live computer use (`computerModels()`): the ones set up as
    /// live models and the ones the server listed as such. They are never in a chat's list.
    pub fn computer_models(&self, id: &str) -> Vec<Value> {
        if !matches!(id, "openai-api" | "foundry") {
            return Vec::new();
        }
        let config = self.settings.config(id);
        let configured: Vec<&Value> = config
            .list("models")
            .iter()
            .filter(|model| {
                model.text("api") == Some("realtime") || (model.text("api") != Some("decisions") && is_realtime_vision(model.text("id").unwrap_or_default()))
            })
            .collect();
        let listed = if id == "openai-api" { self.realtime.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone() } else { Vec::new() };
        let mut ids: Vec<&str> = Vec::new();
        for model in configured.iter().filter_map(|model| model.text("id")).chain(listed.iter().map(String::as_str)) {
            if !ids.contains(&model) {
                ids.push(model);
            }
        }
        let provider = config.filled("name").or(spec(id).map(|spec| spec.name)).unwrap_or_default();
        ids.into_iter()
            .map(|model| {
                let name = configured.iter().find(|each| each.text("id") == Some(model)).and_then(|each| each.filled("name")).unwrap_or(model);
                json!({"id": model, "name": name, "efforts": [], "vision": true, "tools": true, "available": true,
                    "provider": id, "providerName": provider, "computerDuplex": true, "description": "Two-way live screen and commands"})
            })
            .collect()
    }

    /// The models of a provider that a bot can chat with, or the sentence of what went wrong.
    pub async fn models(&self, id: &str, http: &dyn HttpClient, key: Option<&str>) -> Result<Vec<KeyedModel>> {
        if id == "openrouter" {
            return self.openrouter_models(http).await;
        }
        let config = self.settings.config(id);
        let configured = configured_chat_models(&config);
        if id == "foundry" {
            return Ok(configured);
        }
        // The server's own list (ids only), with the configured models over it.
        let found = match self.server_models(&config, http, key, id).await {
            Ok(found) => found,
            Err(error) if configured.is_empty() && self.realtime.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).is_empty() => return Err(error),
            Err(_) => Vec::new(),
        };
        let mut configured = configured;
        // A configured model's own levels win; one configured without levels takes what the server declares.
        for model in &mut configured {
            if model.efforts.is_empty()
                && let Some(declared) = found.iter().find(|item| item.id == model.id)
            {
                model.efforts = declared.efforts.clone();
            }
        }
        let known: Vec<&str> = config.list("models").iter().filter_map(|model| model.text("id")).collect();
        let extra = found.into_iter().filter(|item| !known.contains(&item.id.as_str()) && !DECISION.is_match(&item.id)).map(|item| {
            let mut model = json!({"id": item.id});
            if !item.efforts.is_empty() {
                model.put("efforts", item.efforts.clone());
            }
            let mut out = entry(&model, &config);
            out.vision = item.vision;
            out
        });
        configured.extend(extra);
        Ok(configured)
    }

    async fn json(&self, url: &str, http: &dyn HttpClient, headers: Vec<(String, String)>, name: &str) -> Result<Value> {
        let mut request = HttpRequest::get(url);
        request.redirects = Redirects::Refuse;
        request.headers.insert("accept".into(), "application/json".into());
        request.headers.extend(headers);
        let cancel = tokio_util::sync::CancellationToken::new();
        let answer = tokio::time::timeout(LIST_WAIT, http.send(request, cancel.clone()))
            .await
            .map_err(|_| Error::new(format!("{name} didn't answer in time.")))?
            .map_err(|error| Error::new(error.to_string()))?;
        if !(200..300).contains(&answer.status) {
            refuse!("{name} answered {} to the model list.", answer.status);
        }
        let bytes = collect_bytes(answer.body, &cancel, 8 * 1024 * 1024).await.map_err(|error| Error::new(error.to_string()))?;
        serde_json::from_slice(&bytes).map_err(Error::from)
    }

    /// `GET <baseUrl>/models`: the models a server lists that a bot can chat with.
    async fn server_models(&self, config: &Value, http: &dyn HttpClient, key: Option<&str>, id: &str) -> Result<Vec<Listed>> {
        let Some(base) = config.filled("baseUrl") else { return Ok(Vec::new()) };
        let name = config.filled("name").or(spec(id).map(|spec| spec.name)).unwrap_or_default();
        let headers = key.filter(|key| !key.is_empty()).map(|key| vec![("authorization".to_owned(), format!("Bearer {key}"))]).unwrap_or_default();
        let body = self.json(&format!("{base}/models"), http, headers, name).await.map_err(|error| {
            let host = Url::parse(base)
                .ok()
                .and_then(|url| url.host_str().map(|host| url.port().map_or(host.to_owned(), |port| format!("{host}:{port}"))))
                .unwrap_or_default();
            Error::new(format!("Couldn't read the model list from {host}: {}", error.message()))
        })?;
        let now = bk_base::now_ms();
        let raw = raw_list(&body);
        if id == "openai-api" {
            *self.realtime.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = realtime_ids(&raw, now);
        }
        let realtime = self.realtime.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        Ok(listed_models(&raw, &realtime, now))
    }

    /// OpenRouter's public list, keeping the models that can call tools (a bot's work is tool calls).
    async fn openrouter_models(&self, http: &dyn HttpClient) -> Result<Vec<KeyedModel>> {
        let held = self.openrouter.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        if let Some((at, models)) = &held
            && at.elapsed() < OPENROUTER_FRESH
        {
            return Ok(models.clone());
        }
        let body = match self.json(&format!("{OPENROUTER_BASE}/models"), http, Vec::new(), "OpenRouter").await {
            Ok(body) => body,
            // An earlier list is better than none.
            Err(error) => return held.map(|(_, models)| models).ok_or(error),
        };
        let models: Vec<KeyedModel> = body
            .list("data")
            .iter()
            .filter(|model| {
                model.filled("id").is_some()
                    && model.at("supported_parameters").as_array().is_some_and(|params| params.iter().any(|param| param.as_str() == Some("tools")))
                    && !decision_only(model)
            })
            .map(|model| {
                let id = model.text("id").unwrap_or_default();
                let reasoning = model.list("supported_parameters").iter().any(|param| param.as_str() == Some("reasoning"));
                let input = model.at("architecture").at("input_modalities");
                KeyedModel {
                    id: id.to_owned(),
                    name: model.text("name").map(js::trim).filter(|name| !name.is_empty()).unwrap_or(id).to_owned(),
                    api: "completions".into(),
                    efforts: if reasoning { OPENROUTER_EFFORTS.iter().map(|level| (*level).to_owned()).collect() } else { Vec::new() },
                    context_window: tokens(model.at("context_length")),
                    max_output: tokens(model.at("top_provider").at("max_completion_tokens")),
                    vision: input.as_array().map(|input| input.iter().any(|each| each.as_str() == Some("image"))),
                }
            })
            .collect();
        *self.openrouter.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((Instant::now(), models.clone()));
        Ok(models)
    }
}

/// Only the configured chat models, without querying the server.
pub fn configured_chat_models(config: &Value) -> Vec<KeyedModel> {
    // Decision models and live-only models never hold a chat: they belong in their own pickers.
    config
        .list("models")
        .iter()
        .filter(|model| {
            let id = model.text("id").unwrap_or_default();
            !matches!(model.text("api"), Some("decisions" | "realtime")) && !DECISION.is_match(id) && !is_realtime_vision(id)
        })
        .map(|model| entry(model, config))
        .collect()
}

/// One configured model as a picker has it.
fn entry(model: &Value, config: &Value) -> KeyedModel {
    let id = model.text("id").unwrap_or_default();
    KeyedModel {
        id: id.to_owned(),
        name: model.text("name").unwrap_or(id).to_owned(),
        api: model_api(config, Some(model)).to_owned(),
        efforts: model.texts("efforts").into_iter().map(str::to_owned).collect(),
        context_window: tokens(model.at("contextWindow")),
        max_output: tokens(model.at("maxOutput")),
        vision: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_read_by_its_bytes() {
        for local in ["fd12:3456::1", "[fc00::1]", "fe80::1", "febf::1"] {
            assert!(is_local_host(local), "{local}");
        }
        for not in ["f\u{e9}12:3456::1", "fe8\u{2019}::1", "\u{1f331}.example", "fdgg:1::1", "fec0::1", "fd12"] {
            assert!(!is_local_host(not), "{not}");
        }
    }
}
