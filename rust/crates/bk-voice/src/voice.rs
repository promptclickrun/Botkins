//! The one place that talks to speech providers, for the desktop app and for paired phones: what the
//! person chose, the keys, and the file they are kept in.
//!
//! Keys stay on this computer: a phone never receives a long-lived key, only a short-lived secret
//! for one live session. Settings and keys live in `<dir>/voice.json`, written whole through a temp
//! file and renamed, readable only by the person (0600). Each key is wrapped by the host's key
//! store. When the file can't be read, or a wrapped key can't be opened in this run, saving is
//! refused and the file is left exactly as it is.
//!
//! Follows link/voice.mjs (the `Voice` class: disk, settings, keys and the sign-in check). What it
//! asks of the providers is in [`crate::providers`] and [`crate::live`].

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, Map, Result, Value, js, json, json::number};
use bk_core::BoxFuture;
use bk_credentials::{keystore::KeyStore, secret::Secret};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{net::Http, rules::*};

/// What the app's own helpers offer to local speech: models on this computer, run one request at a time.
pub trait LocalHelper: Send + Sync {
    /// The models that are installed and installable, with their state: `{ id, name, kind, installed, voices?, … }`.
    fn models(&self) -> Vec<Value>;
    /// Writes a 16 kHz mono WAV out.
    fn transcribe(&self, wav: Vec<u8>, model: String, language: Option<String>) -> BoxFuture<Result<String>>;
    /// Reads text aloud as a WAV file.
    fn synthesize(&self, text: String, model: String, voice: Option<String>, speed: f64) -> BoxFuture<Result<Vec<u8>>>;
}

/// What a live voice session of the ChatGPT sign-in is started with (`codex.live`).
#[derive(Clone, Debug, Default)]
pub struct CodexLive {
    pub sdp: String,
    pub voice: Option<String>,
    pub instructions: String,
    /// `[{ name, description, parameters }]`.
    pub tools: Vec<Value>,
    pub chat_id: Option<String>,
    pub bot_id: Option<String>,
    pub bot_name: Option<String>,
    pub author: Option<Value>,
    /// The busy setting of the device that is spoken to, for words sent while a turn runs ("voice-call-v1").
    pub delivery: Option<String>,
    /// The person is driving ("voice-place-v1").
    pub drives: bool,
}

/// The answer to an offer: the session and its answer.
#[derive(Clone, Debug, PartialEq)]
pub struct CodexAnswer {
    pub id: String,
    pub sdp: String,
}

/// Live voice on the person's ChatGPT sign-in (`backend.voice.codex`).
pub trait CodexHelper: Send + Sync {
    /// The last answer of [`refresh`](CodexHelper::refresh).
    fn signed_in(&self) -> bool;
    /// Asks Codex again whether it is installed and signed in.
    fn refresh(&self) -> BoxFuture<bool>;
    /// The voices of Codex's live voice: `[{ id, name }]`.
    fn voices(&self) -> BoxFuture<Result<Vec<Value>>>;
    fn live(&self, request: CodexLive) -> BoxFuture<Result<CodexAnswer>>;
    /// A short session with a receive-only offer, to hear a voice.
    fn preview(&self, sdp: String, voice: Option<String>) -> BoxFuture<Result<CodexAnswer>>;
    /// Puts words into a session outside a tool call. False when the session is gone.
    fn say(&self, id: &str, text: &str) -> BoxFuture<bool>;
    fn end(&self, id: &str);
}

/// What previewing a local model gives.
#[derive(Clone, Debug, PartialEq)]
pub struct Sample {
    pub audio: Vec<u8>,
    pub format: &'static str,
    /// "live" (made now) or "sample" (shipped with the app).
    pub source: &'static str,
}

/// The app's local speech models: what Settings › Voice › Local models and a phone's
/// `link.voice.models.*` ask for.
pub trait LocalModels: Send + Sync {
    fn list(&self) -> Vec<Value>;
    fn plan(&self, id: &str) -> Result<Value>;
    fn install(&self, id: &str) -> Result<Value>;
    fn status(&self, job: &str) -> Value;
    fn cancel(&self, id: String) -> BoxFuture<Result<Value>>;
    fn remove(&self, id: String) -> BoxFuture<Result<Value>>;
    fn preview(&self, id: String, voice: Option<String>, text: Option<String>) -> BoxFuture<Result<Sample>>;
}

/// What the app gives voice (`backend.voice` and the adapter of the JavaScript `Voice`).
pub trait Adapter: Send + Sync {
    fn local(&self) -> Option<Arc<dyn LocalHelper>> {
        None
    }
    fn codex(&self) -> Option<Arc<dyn CodexHelper>> {
        None
    }
    fn local_models(&self) -> Option<Arc<dyn LocalModels>> {
        None
    }
    /// Refuses while nothing that is said here may reach a provider. It has no usual answer, so that an adapter around
    /// another one can't forget to ask it.
    fn permit(&self) -> Result<()>;
    /// The Gemini key changed, so what depends on a connection to Gemini may be asked again.
    fn gemini_connection_changed(&self) {}
}

/// An adapter with nothing in it.
pub struct NoHelpers;

impl Adapter for NoHelpers {
    fn permit(&self) -> Result<()> {
        Ok(())
    }
}

/// What `new` is given.
pub struct Options {
    /// The folder of `voice.json`.
    pub dir: PathBuf,
    /// Wraps a key at rest.
    pub keys: Option<Arc<dyn KeyStore>>,
    pub http: Arc<dyn Http>,
    pub adapter: Arc<dyn Adapter>,
    /// Called after the settings change.
    pub on_change: Arc<dyn Fn() + Send + Sync>,
    /// Where a short note goes (never a key or a token).
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    /// The longest a request and a list may take.
    pub timeouts: Option<(Duration, Duration)>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl Options {
    pub fn new(dir: impl Into<PathBuf>, http: Arc<dyn Http>) -> Self {
        Self {
            dir: dir.into(),
            keys: None,
            http,
            adapter: Arc::new(NoHelpers),
            on_change: Arc::new(|| {}),
            log: Arc::new(|_| {}),
            timeouts: None,
            now: Arc::new(bk_base::now_ms),
        }
    }
}

const LOCKED_SETTINGS: &str = "The saved voice settings can't be read.";
const LOCKED_KEYS: &str = "The saved voice keys can't be opened on this computer.";

/// What is saved. Its sections are JSON, so the order of their fields is the file's.
#[derive(Clone)]
pub(crate) struct Data {
    pub locked: Option<String>,
    /// By provider, in the order they were saved.
    pub keys: Vec<(String, Secret)>,
    /// A client tool of ElevenLabs by the hash of its description.
    pub tools: Map,
    pub stt: Value,
    pub tts: Value,
    pub live: Value,
    pub working: Value,
    pub providers: Value,
}

impl Data {
    fn fresh() -> Self {
        Self {
            locked: None,
            keys: Vec::new(),
            tools: Map::new(),
            stt: json!({"provider": "device"}),
            tts: json!({"provider": "device", "speed": 1, "auto": false}),
            live: json!({"provider": null}),
            working: json!({"level": "normal"}),
            providers: json!({"openai": {"baseUrl": OPENAI_BASE}, "azure": {"kind": "openai"}, "elevenlabs": {}, "custom": {}}),
        }
    }

    pub fn key(&self, provider: &str) -> Option<&Secret> {
        self.keys.iter().find(|(known, _)| known == provider).map(|(_, key)| key)
    }

    fn drop_key(&mut self, provider: &str) {
        self.keys.retain(|(known, _)| known != provider);
    }

    fn put_key(&mut self, provider: &str, key: Secret) {
        match self.keys.iter_mut().find(|(known, _)| known == provider) {
            Some(entry) => entry.1 = key,
            None => self.keys.push((provider.to_owned(), key)),
        }
    }
}

/// A live voice session this crate set up.
#[derive(Clone, Debug)]
pub struct Session {
    pub provider: String,
    pub at: i64,
    pub preview: bool,
    pub chat_id: Option<String>,
    pub device_id: Option<String>,
    pub member_id: Option<String>,
}

/// A preview that was made: when, the audio and its format.
pub(crate) type Made = (i64, Vec<u8>, &'static str);

pub(crate) struct Inner {
    pub data: Data,
    pub cache: HashMap<String, (i64, Value)>,
    pub preview_cache: Vec<(String, Made)>,
    /// In the order they were set up.
    pub sessions: Vec<(String, Session)>,
    pub previews: HashSet<String>,
    pub codex_shown: bool,
    pub codex_at: Option<i64>,
    pub codex_asking: bool,
    pub salt: Option<String>,
}

pub struct Voice {
    pub(crate) file: PathBuf,
    pub(crate) keystore: Option<Arc<dyn KeyStore>>,
    pub(crate) http: Arc<dyn Http>,
    pub(crate) adapter: Arc<dyn Adapter>,
    pub(crate) on_change: Arc<dyn Fn() + Send + Sync>,
    pub(crate) log: Arc<dyn Fn(&str) + Send + Sync>,
    pub(crate) now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub(crate) request_wait: Duration,
    pub(crate) list_wait: Duration,
    pub(crate) closed: CancellationToken,
    pub(crate) inner: Mutex<Inner>,
}

impl Voice {
    pub fn new(options: Options) -> Arc<Self> {
        let Options { dir, keys, http, adapter, on_change, log, timeouts, now } = options;
        let file = dir.join("voice.json");
        let data = load(&file, keys.as_deref());
        let (request_wait, list_wait) = timeouts.unwrap_or((Duration::from_millis(REQUEST_MS), Duration::from_millis(LIST_MS)));
        Arc::new(Self {
            file,
            keystore: keys,
            http,
            adapter,
            on_change,
            log,
            now,
            request_wait,
            list_wait,
            closed: CancellationToken::new(),
            inner: Mutex::new(Inner {
                data,
                cache: HashMap::new(),
                preview_cache: Vec::new(),
                sessions: Vec::new(),
                previews: HashSet::new(),
                codex_shown: false,
                codex_at: None,
                codex_asking: false,
                salt: None,
            }),
        })
    }

    /// The app's local speech models, when it has any.
    pub fn models_helper(&self) -> Option<Arc<dyn LocalModels>> {
        self.adapter.local_models()
    }

    /// Stops every request that is waiting.
    pub fn close(&self) {
        self.closed.cancel();
    }

    /// A short note for the log (never a key or a token).
    pub(crate) fn note(&self, text: &str) {
        (self.log)(text);
    }

    pub(crate) fn data(&self) -> Data {
        self.inner.lock().data.clone()
    }

    // ── Disk ────────────────────────────────────────────────────────────────────────────────────

    /// Writes the file. Refuses when it is locked, so a file that couldn't be read is never overwritten.
    fn persist(&self, data: &Data) -> Result<()> {
        if let Some(locked) = &data.locked {
            return Err(Error::new(locked.clone()));
        }
        let mut keys = Map::new();
        for (provider, key) in &data.keys {
            let stored = match &self.keystore {
                Some(store) => store.wrap(key.expose()).map_err(|_| Error::new("The computer's keychain didn't answer, so nothing was saved."))?,
                None => key.expose().to_owned(),
            };
            keys.insert(provider.clone(), Value::String(stored));
        }
        let mut body = Map::new();
        body.insert("version".to_owned(), json!(1));
        if self.keystore.is_some() {
            body.insert("wrapped".to_owned(), json!(true));
        }
        body.insert("settings".to_owned(), json!({"stt": data.stt, "tts": data.tts, "live": data.live, "working": data.working, "providers": data.providers}));
        body.insert("tools".to_owned(), Value::Object(data.tools.clone()));
        body.insert("keys".to_owned(), Value::Object(keys));
        write_private(&self.file, &pretty(&Value::Object(body))).map_err(|error| Error::system(error.to_string()))
    }

    /// Saves `next` and makes it current; a write that fails leaves things as they were. `notify` is
    /// false for bookkeeping a person never sees.
    pub(crate) fn commit(&self, next: Data, notify: bool) -> Result<()> {
        {
            let mut inner = self.inner.lock();
            self.persist(&next)?;
            inner.data = next;
            if notify {
                inner.cache.clear();
                inner.preview_cache.clear();
            }
        }
        if notify {
            (self.on_change)();
        }
        Ok(())
    }

    // ── Settings ────────────────────────────────────────────────────────────────────────────────

    /// What the person has chosen, with the helpers the app offers. No key in it.
    pub fn settings(self: &Arc<Self>) -> Value {
        let data = self.data();
        let models = self.local_models();
        let codex = self.adapter.codex();
        let signed_in = self.codex_signed_in();
        // What was sent, so a later answer that differs sends the settings again.
        self.inner.lock().codex_shown = signed_in;
        self.check_codex();
        let has = |provider: &str| data.key(provider).is_some();
        let with = |section: &Value, provider: &str| {
            let mut out = section.as_object().cloned().unwrap_or_default();
            out.insert("hasKey".to_owned(), Value::Bool(has(provider)));
            Value::Object(out)
        };
        json!({
            "stt": data.stt,
            "tts": data.tts,
            "live": data.live,
            "working": data.working,
            "providers": {
                "openai": with(data.providers.at("openai"), "openai"),
                "azure": with(data.providers.at("azure"), "azure"),
                "elevenlabs": with(data.providers.at("elevenlabs"), "elevenlabs"),
                "gemini": {"hasKey": has("gemini")},
                "custom": with(data.providers.at("custom"), "custom"),
                "local": {"available": self.adapter.local().is_some(), "models": models},
                "codex": {"available": codex.is_some(), "signedIn": signed_in},
            },
        })
    }

    /// Whether the app's last answer says Codex is installed and signed in with ChatGPT.
    pub fn codex_signed_in(&self) -> bool {
        self.adapter.codex().is_some_and(|codex| codex.signed_in())
    }

    /// Asks the app again, which asks Codex itself. The app's answer is kept from its last ask, and
    /// nothing else asks on a phone's behalf or on a host with no window.
    pub(crate) async fn refresh_codex(&self) -> bool {
        if let Some(codex) = self.adapter.codex() {
            codex.refresh().await;
        }
        self.codex_signed_in()
    }

    /// `settings` has to answer at once, so it asks again in the background, at most once in 15
    /// seconds, and the settings are sent again when the answer is not what was sent.
    fn check_codex(self: &Arc<Self>) {
        if self.adapter.codex().is_none() {
            return;
        }
        let now = (self.now)();
        {
            let mut inner = self.inner.lock();
            if inner.codex_asking || inner.codex_at.is_some_and(|at| now - at < CODEX_CHECK_MS) {
                return;
            }
            let Ok(_) = tokio::runtime::Handle::try_current() else { return };
            inner.codex_asking = true;
            inner.codex_at = Some(now);
        }
        let voice = self.clone();
        tokio::spawn(async move {
            let signed_in = voice.refresh_codex().await;
            let shown = {
                let mut inner = voice.inner.lock();
                inner.codex_asking = false;
                inner.codex_shown
            };
            if signed_in != shown {
                (voice.on_change)();
            }
        });
    }

    /// Saves a partial VoiceSettings. A section is merged into what there is; null or "" clears an
    /// optional value. Choosing another provider drops the old model (and voice), which wouldn't
    /// fit. `hasKey`, `local` and `codex` are read only and ignored, so `settings` can be sent back
    /// whole.
    pub fn set(&self, patch: &Value) -> Result<()> {
        if !patch.is_object() {
            return Err(Error::new("Those voice settings can't be saved."));
        }
        let mut next = self.data();
        merge(&mut next, patch, false)?;
        self.commit(next, true)
    }

    /// Saves a key (a string) or removes it (null). Nothing here ever reads one back out.
    pub fn set_key(&self, provider: &Value, key: &Value) -> Result<()> {
        let Some(name) = provider.as_str().filter(|name| KEY_PROVIDERS.contains(name)) else { return Err(Error::new("That provider doesn't take a key.")) };
        if !key.is_null() && !key.as_str().is_some_and(|key| is_key(js::trim(key))) {
            return Err(Error::new("That key isn't valid."));
        }
        let mut next = self.data();
        match key.as_str() {
            None => next.drop_key(name),
            Some(key) => next.put_key(name, Secret::new(js::trim(key))),
        }
        self.commit(next, true)?;
        if name == "gemini" {
            self.adapter.gemini_connection_changed();
        }
        Ok(())
    }

    pub fn has_key(&self, provider: &str) -> bool {
        self.inner.lock().data.key(provider).is_some()
    }

    /// The saved settings couldn't be opened (a keychain that didn't answer): nothing is saved until
    /// they can. A sentence, or nothing.
    pub fn locked(&self) -> Option<String> {
        self.inner.lock().data.locked.clone()
    }

    pub(crate) fn key_of(&self, provider: &str) -> Result<Secret> {
        self.inner.lock().data.key(provider).cloned().ok_or_else(|| Error::new(key_please(provider)))
    }

    /// Every key, and `more`: what an answer must be rid of.
    pub(crate) fn secrets(&self, more: &[&str]) -> Vec<String> {
        let mut out: Vec<String> = self.inner.lock().data.keys.iter().map(|(_, key)| key.expose().to_owned()).collect();
        out.extend(more.iter().map(|secret| (*secret).to_owned()));
        out
    }
}

/// `/^[\x21-\x7e]{4,4096}$/`.
fn is_key(key: &str) -> bool {
    (4..=4096).contains(&key.len()) && key.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
}

/// `JSON.stringify(value, null, 1)`.
pub(crate) fn pretty(value: &Value) -> String {
    js::stringify_indented(value, 1)
}

/// Writes a file through a temp file, for the person alone.
pub(crate) fn write_private(file: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    #[cfg(unix)]
    use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
    if let Some(dir) = file.parent() {
        let mut dirs = std::fs::DirBuilder::new();
        dirs.recursive(true);
        #[cfg(unix)]
        dirs.mode(0o700);
        dirs.create(dir)?;
    }
    let temp = file.with_file_name(format!("{}.tmp", file.file_name().and_then(|name| name.to_str()).unwrap_or("voice.json")));
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create(true).truncate(true);
    #[cfg(unix)]
    open.mode(0o600);
    let mut out = open.open(&temp)?;
    out.write_all(text.as_bytes())?;
    drop(out);
    std::fs::rename(&temp, file)
}

fn load(file: &Path, keys: Option<&dyn KeyStore>) -> Data {
    let mut data = Data::fresh();
    let saved = match std::fs::read_to_string(file) {
        Ok(text) => serde_json::from_str::<Value>(&text).ok(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return data,
        Err(_) => None,
    };
    let Some(saved) = saved else {
        data.locked = Some(LOCKED_SETTINGS.to_owned());
        return data;
    };
    if saved.whole("version") != Some(1) || !saved.at("settings").is_object() {
        data.locked = Some(LOCKED_SETTINGS.to_owned());
        return data;
    }
    // A part that fails its checks is dropped; the rest stays.
    let _ = merge(&mut data, saved.at("settings"), true);
    if let Some(tools) = saved.object("tools") {
        for (hash, id) in tools {
            if id.as_str().is_some_and(is_word_id) && hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
                data.tools.insert(hash.clone(), id.clone());
            }
        }
    }
    if let Some(saved_keys) = saved.object("keys") {
        for (provider, stored) in saved_keys {
            let Some(stored) = stored.as_str().filter(|_| KEY_PROVIDERS.contains(&provider.as_str())) else { continue };
            let opened = if saved.truthy("wrapped") { keys.and_then(|store| store.unwrap(stored)) } else { Some(Secret::new(stored)) };
            match opened {
                Some(key) => data.put_key(provider, key),
                None => data.locked = Some(LOCKED_KEYS.to_owned()),
            }
        }
    }
    data
}

/// Changes `data` by a partial settings object, section by section. Nothing of `patch` is kept as
/// it came: each part goes through the checks a change would, so a hand-edited file can't make a
/// bad address. A load keeps what it can; a change stops at the first part that fails.
pub(crate) fn merge(data: &mut Data, patch: &Value, loading: bool) -> Result<()> {
    let attempt = |result: Result<()>| if loading { Ok(()) } else { result };
    attempt(choose(data, patch, "stt", &STT_PROVIDERS, "speech to text"))?;
    attempt(choose(data, patch, "tts", &TTS_PROVIDERS, "text to speech"))?;
    attempt(choose(data, patch, "live", &LIVE_PROVIDERS, "live voice"))?;
    attempt((|| {
        let Some(given) = patch.get("working") else { return Ok(()) };
        if !given.is_object() {
            return Err(Error::new("Those working sound settings can't be saved."));
        }
        let level = match given.get("level") {
            None => data.working.at("level").clone(),
            Some(Value::Null) => json!("normal"),
            Some(level) => level.clone(),
        };
        if !level.as_str().is_some_and(|level| WORKING_LEVELS.contains(&level)) {
            return Err(Error::new("The working sound is Off, Subtle or Normal."));
        }
        data.working = json!({"level": level});
        Ok(())
    })())?;
    let Some(given) = patch.get("providers") else { return Ok(()) };
    let Some(given) = given.as_object() else { return Err(Error::new("Those provider settings can't be saved.")) };
    for (name, section) in given {
        if !["openai", "azure", "elevenlabs", "gemini", "custom", "local", "codex"].contains(&name.as_str()) {
            continue;
        }
        if !section.is_object() {
            return Err(Error::new(format!("Those {} settings can't be saved.", label(name).unwrap_or(name))));
        }
    }
    // A key was given for one address. When that address is set, changed or taken away, the key is
    // dropped, so it is never sent somewhere the person did not give it for; they enter it again
    // for the new address. A first address drops the key too: a key saved before any address was
    // given for none, and a caller that only sets an address (a bot's shell on the computer can)
    // must not get it sent there. The order for a provider is the address, then the key.
    fn moved(data: &mut Data, loading: bool, provider: &str, before: Option<&Value>, after: Option<&Value>) {
        if !loading && before != after {
            data.drop_key(provider);
        }
    }
    attempt((|| {
        let Some(openai) = given.get("openai") else { return Ok(()) };
        let held = data.providers.at("openai").at("baseUrl").clone();
        let before = if held.is_null() { json!(OPENAI_BASE) } else { held.clone() };
        let base = address(openai.get("baseUrl"), Some(&held).filter(|held| !held.is_null()), "OpenAI address", false)?.unwrap_or_else(|| json!(OPENAI_BASE));
        data.providers.put_section("openai", json!({"baseUrl": base}));
        moved(data, loading, "openai", Some(&before), Some(&base));
        Ok(())
    })())?;
    attempt((|| {
        let Some(azure) = given.get("azure") else { return Ok(()) };
        let before = data.providers.at("azure").clone();
        let kind = azure.get("kind").unwrap_or_else(|| before.at("kind")).clone();
        if !matches!(kind.as_str(), Some("openai" | "speech")) {
            return Err(Error::new("Azure is either OpenAI audio or Speech."));
        }
        let mut next = Map::new();
        next.insert("kind".to_owned(), kind);
        if let Some(endpoint) = address(azure.get("endpoint"), before.get("endpoint"), "Azure endpoint", false)? {
            next.insert("endpoint".to_owned(), endpoint);
        }
        type Check = fn(&str) -> bool;
        let fields: [(&str, &str, Check, usize); 4] = [
            ("region", "region", is_region, 40),
            ("sttDeployment", "speech to text deployment", is_slug, 64),
            ("ttsDeployment", "text to speech deployment", is_slug, 64),
            ("apiVersion", "API version", is_api_version, 40),
        ];
        for (key, label, pattern, limit) in fields {
            if let Some(value) = text_field(azure.get(key), before.get(key), limit, label, pattern)? {
                next.insert(key.to_owned(), value);
            }
        }
        let place = |map: &Value| map.get("endpoint").or_else(|| map.get("region")).cloned();
        let after = Value::Object(next);
        let (was, now) = (place(&before), place(&after));
        data.providers.put_section("azure", after);
        moved(data, loading, "azure", was.as_ref(), now.as_ref());
        Ok(())
    })())?;
    attempt((|| {
        let Some(eleven) = given.get("elevenlabs") else { return Ok(()) };
        let agent = text_field(eleven.get("agentId"), data.providers.at("elevenlabs").get("agentId"), 100, "agent id", is_agent_id)?;
        data.providers.put_section("elevenlabs", agent.map_or_else(|| json!({}), |agent| json!({"agentId": agent})));
        Ok(())
    })())?;
    attempt((|| {
        let Some(custom) = given.get("custom") else { return Ok(()) };
        let before = data.providers.at("custom").get("baseUrl").cloned();
        let base = address(custom.get("baseUrl"), before.as_ref(), "server address", true)?;
        data.providers.put_section("custom", base.as_ref().map_or_else(|| json!({}), |base| json!({"baseUrl": base})));
        moved(data, loading, "custom", before.as_ref(), base.as_ref());
        Ok(())
    })())?;
    Ok(())
}

trait Sections {
    fn put_section(&mut self, key: &str, value: Value);
}

impl Sections for Value {
    fn put_section(&mut self, key: &str, value: Value) {
        if let Some(map) = self.as_object_mut() {
            map.insert(key.to_owned(), value);
        }
    }
}

/// Merges one of the sections `stt`, `tts` and `live`.
fn choose(data: &mut Data, patch: &Value, section: &str, providers: &[&str], label: &str) -> Result<()> {
    let Some(given) = patch.get(section) else { return Ok(()) };
    if !given.is_object() {
        return Err(Error::new(format!("Those {label} settings can't be saved.")));
    }
    let before = match section {
        "stt" => data.stt.clone(),
        "tts" => data.tts.clone(),
        _ => data.live.clone(),
    };
    let provider = given.get("provider").unwrap_or_else(|| before.at("provider")).clone();
    let known = if section == "live" {
        provider.is_null() || provider.as_str().is_some_and(|name| providers.contains(&name))
    } else {
        provider.as_str().is_some_and(|name| providers.contains(&name))
    };
    if !known {
        return Err(Error::new(format!("That {label} choice isn't supported.")));
    }
    let changed = provider != *before.at("provider");
    let mut next = Map::new();
    next.insert("provider".to_owned(), provider.clone());
    // Another provider's model and voice wouldn't fit, unless the patch names one.
    let keep = |key: &str| if changed && !given.has(key) { None } else { before.get(key) };
    let model = if provider.as_str() == Some("azure") {
        text_field(given.get("model"), keep("model"), 64, "model", is_slug)?
    } else {
        text_field(given.get("model"), keep("model"), 200, "model", is_name)?
    };
    if let Some(model) = model {
        next.insert("model".to_owned(), model);
    }
    if section == "stt" {
        if let Some(language) = text_field(given.get("language"), before.get("language"), 20, "language", is_language)? {
            next.insert("language".to_owned(), language);
        }
    } else if let Some(voice) = text_field(given.get("voice"), keep("voice"), 200, "voice", is_name)? {
        next.insert("voice".to_owned(), voice);
    }
    if section == "tts" {
        let speed = match given.get("speed") {
            None => before.at("speed").clone(),
            Some(Value::Null) => json!(1),
            Some(speed) => speed.clone(),
        };
        let Some(speed) = speed.as_f64().filter(|speed| speed.is_finite() && (0.5..=2.0).contains(speed)) else {
            return Err(Error::new("Speed is between 0.5 and 2."));
        };
        next.insert("speed".to_owned(), number(js::round(speed * 100.0) / 100.0));
        let auto = given.get("auto").unwrap_or_else(|| before.at("auto"));
        if !auto.is_boolean() {
            return Err(Error::new("Reading replies aloud is on or off."));
        }
        next.insert("auto".to_owned(), auto.clone());
    }
    let next = Value::Object(next);
    match section {
        "stt" => data.stt = next,
        "tts" => data.tts = next,
        _ => data.live = next,
    }
    Ok(())
}
