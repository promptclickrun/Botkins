//! Image generation: the settings that say which provider makes pictures, the keys, one generation
//! from the request to the saved pictures, and the item each call leaves in its chat
//! (`run.images`, "image-gen-v1"). It follows `images/index.mjs` (`ImageMaker`).
//!
//! One call is one item, made where the bot called the tool: "working" with the provider's progress,
//! then "done" with the saved pictures, or "failed" with the kind of failure. The pictures are kept in
//! the bot's files folder (`files/<bot>/images`, 0600) and recorded as the chat's files.
//!
//! Keys stay in this process: the provider's key is read from the vault only to be sent to that
//! provider, and every provider message passes `clean_detail` first. A turn's Stop stops the request
//! (and, where the provider has a way, the work there); each request has a deadline, the turn has none.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::Workspace;
use bk_state::Chat;
use parking_lot::Mutex;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

use crate::{
    common::{ASPECT_PARTS, Kindly, MAX_IMAGE_BYTES, check_picture, clean_detail, sniff},
    error::{ImageError, Kind},
    net::Transport,
    providers::{Adapter, Codex, Ctx, Input, Progress, Req, adapters},
    seams::{Foundry, Nothing, Pictures},
    settings::{self, Facts, FoundryFacts, IMAGE_ASPECTS, KeyNeed, NOT_SET_UP, PROVIDERS, Settings, is_local_host, key_id, provider_of},
};

/// The capability the apps look for.
pub const IMAGE_GEN_CAPABILITY: &str = "image-gen-v1";
/// The calls this feature answers.
pub const IMAGE_METHODS: [&str; 5] = ["images.settings", "images.set", "images.setKey", "images.test", "images.retry"];
pub const MAX_IMAGES: usize = 4;
pub const MAX_PROMPT: usize = 4000;
pub const MAX_INPUTS: usize = 4;
/// At most this many generations run at once on this computer.
pub const MAX_RUNNING: usize = 4;
const MAX_INPUT_BYTES: u64 = 20 * 1024 * 1024;
const TEST_PROMPT: &str = "A small friendly robot waving hello, simple flat illustration on a plain background";
/// A test picture larger than this is said to be made, but not sent back to be shown.
const TEST_SHOWN_BYTES: usize = 3 * 1024 * 1024;
const SIGNED_IN_FRESH_MS: i64 = 30_000;
const PROGRESS_MS: i64 = 400;
const TOO_MANY: &str = "Too many pictures are being made at once on this computer. Try again in a moment.";

/// What a generation does when `MAX_RUNNING` are being made already.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Overflow {
    /// It fails at once with words that say so, as the JavaScript host does.
    #[default]
    Fail,
    /// It waits its turn, in order, and can be stopped while it waits.
    Wait,
}

/// The time in milliseconds.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Everything outside that the maker uses, so a test gives its own.
#[derive(Clone)]
pub struct Seams {
    pub transport: Arc<dyn Transport>,
    pub foundry: Option<Arc<dyn Foundry>>,
    pub pictures: Arc<dyn Pictures>,
    pub codex: Option<Arc<dyn Codex>>,
    pub clock: Clock,
    pub overflow: Overflow,
    /// How long one request may take (the network's own limit when none).
    pub timeout: Option<Duration>,
}

impl Seams {
    /// The host's seams, given the way to reach the network.
    pub fn new(transport: Arc<dyn Transport>) -> Self {
        Self { transport, foundry: None, pictures: Arc::new(Nothing), codex: None, clock: Arc::new(bk_base::now_ms), overflow: Overflow::Fail, timeout: None }
    }
}

/// Where an item is kept: in the run of a turn, or in a run of the workspace.
#[derive(Clone)]
pub struct Place {
    pub turn: Option<Arc<bk_core::Turn>>,
    pub run_id: String,
}

impl Place {
    /// Changes the list of items in the run.
    pub fn change<T>(&self, ws: &Workspace, change: impl FnOnce(&mut Vec<Value>) -> T) -> Option<T> {
        let mut state = ws.write();
        let change = |run: &mut bk_state::Run| change(run.extra.list_mut("images"));
        match &self.turn {
            Some(turn) => turn.change_run(&mut state, change),
            None => state.run_mut(&self.run_id).map(change),
        }
    }

    fn job(&self, ws: &Workspace, id: &str, change: impl FnOnce(&mut Map)) {
        self.change(ws, |jobs| {
            if let Some(job) = jobs.iter_mut().find(|job| job.text("id") == Some(id)).and_then(Value::as_object_mut) {
                change(job);
            }
        });
    }
}

/// What to make, as `produce` takes it.
pub struct Making {
    pub prompt: String,
    pub aspect: String,
    pub count: usize,
    pub model: String,
    pub inputs: Vec<Input>,
    pub cancel: CancellationToken,
    pub progress: Progress,
}

/// A picture made, checked to be one.
pub struct Made {
    pub bytes: Vec<u8>,
    pub kind: Kindly,
}

/// The pictures a provider made.
pub struct Produced {
    pub pictures: Vec<Made>,
    pub provider: &'static str,
    pub model: String,
}

/// The maker of pictures.
pub struct ImageMaker {
    seams: Seams,
    adapters: HashMap<String, Adapter>,
    saved: Mutex<Option<Settings>>,
    running: Mutex<HashSet<String>>,
    slots: Arc<Semaphore>,
    signed: Mutex<Option<(i64, bool)>>,
}

/// A generation being run for its item.
pub struct Job {
    pub place: Place,
    pub id: String,
    pub prompt: String,
    pub aspect: String,
    pub count: usize,
    pub model: String,
    pub bot: String,
    pub chat: String,
}

impl ImageMaker {
    pub fn new(seams: Seams) -> Self {
        Self {
            adapters: adapters().into_iter().map(|(id, adapter)| (id.to_owned(), adapter)).collect(),
            seams,
            saved: Mutex::new(None),
            running: Mutex::new(HashSet::new()),
            slots: Arc::new(Semaphore::new(MAX_RUNNING)),
            signed: Mutex::new(None),
        }
    }

    /// Makes a provider's pictures by `adapter` instead (a test's).
    pub fn with_adapter(mut self, id: &str, adapter: Adapter) -> Self {
        self.adapters.insert(id.to_owned(), adapter);
        self
    }

    fn now(&self) -> i64 {
        (self.seams.clock)()
    }

    /// A generation that was under way when the host last stopped can't finish now: it is marked
    /// interrupted, so no chat shows a grid that never ends. Says whether any was.
    pub fn settle_leftovers(&self, state: &mut bk_state::State) -> bool {
        settle(state)
    }

    // ── Settings and keys ────────────────────────────────────────────────────────────────────

    fn file(ws: &Workspace) -> PathBuf {
        ws.dir().join("images.json")
    }

    /// The choices: what the file holds, or the defaults for a file that isn't there or is damaged.
    pub fn settings(&self, ws: &Workspace) -> Settings {
        let mut saved = self.saved.lock();
        saved
            .get_or_insert_with(|| {
                let parsed = std::fs::read_to_string(Self::file(ws)).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
                settings::normalise(&parsed.unwrap_or(Value::Null))
            })
            .clone()
    }

    fn write(&self, ws: &Workspace, settings: Settings) -> Result<()> {
        use std::io::Write;
        let text = js::stringify_indented(&settings.to_value(), 2);
        let path = Self::file(ws);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options
            .open(&path)
            .and_then(|mut file| file.write_all(text.as_bytes()))
            .map_err(|error| Error::new(format!("The image settings couldn't be saved: {error}")))?;
        *self.saved.lock() = Some(settings);
        Ok(())
    }

    fn key(&self, ws: &Workspace, id: &str) -> Option<String> {
        key_id(id).and_then(|vault_id| ws.vault().get(vault_id)).filter(|key| !key.is_empty())
    }

    fn has_key(&self, ws: &Workspace, id: &str) -> bool {
        key_id(id).is_some_and(|vault_id| ws.vault().get(vault_id).is_some())
    }

    fn foundry_facts(&self) -> FoundryFacts {
        match &self.seams.foundry {
            Some(foundry) => FoundryFacts { endpoint: foundry.endpoint(), has_key: foundry.has_key() },
            None => FoundryFacts::default(),
        }
    }

    /// Whether Codex is signed in to a ChatGPT plan. Kept for 30 s.
    pub async fn signed_in(&self, refresh: bool) -> bool {
        let Some(codex) = &self.seams.codex else { return false };
        let now = self.now();
        if !refresh
            && let Some((time, value)) = *self.signed.lock()
            && now - time < SIGNED_IN_FRESH_MS
        {
            return value;
        }
        let value = codex.signed_in().await;
        *self.signed.lock() = Some((now, value));
        value
    }

    /// What settings shows: the choice, the shape, and each provider with what it still needs. Never a key.
    pub async fn status(&self, ws: &Workspace, refresh: bool) -> Value {
        let settings = self.settings(ws);
        let signed_in = self.signed_in(refresh).await;
        let mut providers = Vec::new();
        for spec in &PROVIDERS {
            let facts = Facts { has_key: self.has_key(ws, spec.id), foundry: self.foundry_facts(), signed_in };
            let needs = settings::needs_for(&settings, spec.id, &facts);
            let mut item = Map::new();
            item.insert("id".into(), json!(spec.id));
            item.insert("name".into(), json!(spec.name));
            item.insert(
                "key".into(),
                match spec.key {
                    KeyNeed::Own => json!("own"),
                    KeyNeed::Optional => json!("optional"),
                    KeyNeed::Reuse => json!("reuse"),
                    KeyNeed::No => json!(false),
                },
            );
            if let Some(reuses) = spec.reuses {
                item.insert("reuses".into(), json!(reuses));
            }
            if key_id(spec.id).is_some() {
                item.insert("hasKey".into(), json!(facts.has_key));
            }
            if let Some(default) = spec.server {
                item.insert("server".into(), json!(settings.server_of(spec.id).unwrap_or("")));
                item.insert("serverDefault".into(), json!(default));
            }
            item.insert("model".into(), json!(settings::model_for(&settings, spec.id)));
            item.insert("models".into(), json!(spec.models));
            item.insert("fixedModel".into(), json!(spec.fixed_model));
            item.insert("modelRequired".into(), json!(spec.model == settings::Model::Required));
            item.insert("edits".into(), json!(spec.edits));
            if let Some(url) = spec.key_url {
                item.insert("keyUrl".into(), json!(url));
            }
            item.insert("ready".into(), json!(needs.is_none()));
            if let Some(needs) = needs {
                item.insert("needs".into(), json!(needs));
            }
            providers.push(Value::Object(item));
        }
        let chosen = providers.iter().find(|item| Some(item.text("id")) == settings.provider.as_deref().map(Some));
        let mut out = Map::new();
        out.insert("provider".into(), json!(settings.provider));
        out.insert("aspect".into(), json!(settings.aspect));
        out.insert("foundryRoute".into(), json!(settings.foundry_route));
        out.insert("aspects".into(), json!(IMAGE_ASPECTS));
        out.insert("ready".into(), json!(chosen.is_some_and(|item| item.yes("ready"))));
        match chosen {
            None => out.insert("needs".into(), json!("Choose which provider makes pictures.")),
            Some(item) => item.text("needs").and_then(|needs| out.insert("needs".into(), json!(needs))),
        };
        out.insert("providers".into(), Value::Array(providers));
        Value::Object(out)
    }

    /// Changes the choices. A server whose address changed loses the key saved for it.
    pub async fn set(&self, ws: &Workspace, patch: &Value) -> Result<Value> {
        let applied = settings::apply(&self.settings(ws).to_value(), patch)?;
        for id in applied.key_dropped {
            if let Some(vault_id) = key_id(id) {
                ws.vault().remove(vault_id);
            }
        }
        self.write(ws, applied.settings)?;
        ws.mark("images");
        Ok(self.status(ws, false).await)
    }

    /// Saves (or with nothing, removes) a provider's own key. The key is never returned.
    pub async fn set_key(&self, ws: &Workspace, id: &str, key: &Value) -> Result<Value> {
        let Some(vault_id) = key_id(id) else {
            return Err(Error::new(format!("{} takes no key here.", provider_of(id).map_or("That provider", |spec| spec.name))));
        };
        if key.is_null() || key.as_str() == Some("") {
            ws.vault().remove(vault_id);
        } else {
            let secret = js::trim(&js::string(key)).to_owned();
            if secret.is_empty() || js::len(&secret) > 8000 || secret.chars().any(js::is_space) {
                return Err(Error::new("That isn't a key: it is one word with no spaces."));
            }
            let name = provider_of(id).map_or("", |spec| spec.name);
            let mut about = Map::new();
            about.insert("label".into(), json!(format!("{name} (image generation)")));
            about.insert("kind".into(), json!("api-key"));
            about.insert("owner".into(), json!(format!("images:{id}")));
            ws.vault().put(vault_id, &secret, about)?;
        }
        ws.mark("images");
        Ok(self.status(ws, false).await)
    }

    // ── Making pictures ──────────────────────────────────────────────────────────────────────

    /// Runs the chosen provider: each picture checked to be one under the cap. Fails with plain words.
    pub async fn produce(&self, ws: &Workspace, making: Making) -> std::result::Result<Produced, ImageError> {
        ws.require_ai_sharing().map_err(|off| ImageError::say(Kind::Setup, off.message()))?;
        let settings = self.settings(ws);
        let Some(id) = settings.provider.clone() else { return Err(ImageError::say(Kind::Setup, NOT_SET_UP)) };
        let Some(spec) = provider_of(&id) else { return Err(ImageError::say(Kind::Setup, NOT_SET_UP)) };
        let signed_in = if id == "chatgpt" { self.signed_in(false).await } else { false };
        let facts = Facts { has_key: self.has_key(ws, &id), foundry: self.foundry_facts(), signed_in };
        if let Some(needs) = settings::needs_for(&settings, &id, &facts) {
            return Err(ImageError::say(Kind::Setup, format!("Image making isn't ready: {needs} (Settings › Advanced › Image generation)")));
        }
        if !making.inputs.is_empty() && !spec.edits {
            return Err(ImageError::say(Kind::Setup, format!("{} can't change pictures here. Choose another image provider to change a picture.", spec.name)));
        }
        let base = settings::server_for(&settings, &id);
        let local = !base.is_empty() && url::Url::parse(&base).ok().and_then(|url| url.host_str().map(is_local_host)).unwrap_or(false);
        let model = if spec.fixed_model {
            String::new()
        } else if making.model.is_empty() {
            settings::model_for(&settings, &id)
        } else {
            making.model.clone()
        };
        let req = Req { prompt: making.prompt, aspect: making.aspect, count: making.count, model: model.clone(), inputs: making.inputs };
        let mut ctx = Ctx::new(self.seams.transport.clone());
        ctx.key = if id == "foundry" { self.seams.foundry.as_ref().and_then(|foundry| foundry.key()) } else { self.key(ws, &id) };
        ctx.base = base;
        ctx.local = local;
        if let Some(foundry) = &self.seams.foundry {
            ctx.endpoint = foundry.endpoint();
            ctx.api_version = foundry.api_version();
        }
        ctx.route = settings.foundry_route.clone();
        ctx.cancel = making.cancel;
        ctx.timeout = self.seams.timeout;
        ctx.progress = making.progress;
        ctx.codex = self.seams.codex.clone();
        let Some(adapter) = self.adapters.get(&id) else { return Err(ImageError::say(Kind::Setup, NOT_SET_UP)) };
        let pictures = adapter(req, ctx).await?;
        let mut out = Vec::new();
        for picture in pictures.into_iter().take(making.count) {
            let kind = check_picture(&picture.bytes, MAX_IMAGE_BYTES)?;
            out.push(Made { bytes: picture.bytes, kind });
        }
        if out.is_empty() {
            return Err(ImageError::new(Kind::Invalid));
        }
        Ok(Produced { pictures: out, provider: spec.name, model })
    }

    /// "Make a test image": the result or the failure, shown in settings. Nothing is saved.
    pub async fn test(&self, ws: &Workspace) -> Value {
        let started = self.now();
        let making = Making {
            prompt: TEST_PROMPT.into(),
            aspect: "1:1".into(),
            count: 1,
            model: String::new(),
            inputs: Vec::new(),
            cancel: CancellationToken::new(),
            progress: Arc::new(|_, _| {}),
        };
        match self.produce(ws, making).await {
            Ok(made) => {
                let picture = &made.pictures[0];
                let mut image = Map::new();
                image.insert("mime".into(), json!(picture.kind.mime));
                if let (Some(width), Some(height)) = (picture.kind.width, picture.kind.height) {
                    image.insert("width".into(), json!(width));
                    image.insert("height".into(), json!(height));
                }
                image.insert("size".into(), json!(picture.bytes.len()));
                if picture.bytes.len() <= TEST_SHOWN_BYTES {
                    use base64::Engine;
                    image.insert("base64".into(), json!(base64::engine::general_purpose::STANDARD.encode(&picture.bytes)));
                }
                let mut out = Map::new();
                out.insert("ok".into(), json!(true));
                out.insert("provider".into(), json!(made.provider));
                if !made.model.is_empty() {
                    out.insert("model".into(), json!(made.model));
                }
                out.insert("ms".into(), json!(self.now() - started));
                out.insert("image".into(), Value::Object(image));
                Value::Object(out)
            }
            Err(failure) => {
                let mut shown = Map::new();
                shown.insert("kind".into(), json!(failure.kind.name()));
                shown.insert("message".into(), json!(failure.message));
                if let Some(detail) = failure.detail.as_ref().filter(|detail| !detail.is_empty()) {
                    shown.insert("detail".into(), json!(detail));
                }
                json!({"ok": false, "failure": shown})
            }
        }
    }

    /// Where a bot's pictures are saved.
    fn folder(ws: &Workspace, bot: &str) -> std::io::Result<PathBuf> {
        let dir = ws.dir().join("files").join(bot).join("images");
        std::fs::create_dir_all(&dir)?;
        #[cfg(unix)]
        std::os::unix::fs::PermissionsExt::set_mode(&mut std::fs::metadata(&dir)?.permissions(), 0o700);
        Ok(dir)
    }

    /// Saves the pictures and records them as the chat's files: `[{ path, width, height, mime, size }]`.
    fn keep(&self, ws: &Workspace, job: &Job, pictures: &[Made]) -> std::result::Result<Vec<Value>, ImageError> {
        use std::io::Write;
        let failed = |error: std::io::Error| ImageError::with(Kind::Provider, Kind::Provider.words(), clean_detail(&error.to_string(), &[]));
        let dir = Self::folder(ws, &job.bot).map_err(failed)?;
        let stamp: String = bk_base::time::iso(self.now()).chars().take(19).filter(|c| !matches!(c, '-' | ':' | 'T')).collect();
        let mut kept = Vec::new();
        for (index, picture) in pictures.iter().enumerate() {
            let number = if pictures.len() > 1 { format!("-{}", index + 1) } else { String::new() };
            let path = dir.join(format!("{stamp}-{}{number}.{}", js::head(&job.id, 8), picture.kind.ext));
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            options.open(&path).and_then(|mut file| file.write_all(&picture.bytes)).map_err(failed)?;
            self.seams.pictures.record(&path, &job.bot, &job.chat);
            let mut item = Map::new();
            item.insert("path".into(), json!(path.to_string_lossy()));
            if let (Some(width), Some(height)) = (picture.kind.width, picture.kind.height) {
                item.insert("width".into(), json!(width));
                item.insert("height".into(), json!(height));
            }
            item.insert("mime".into(), json!(picture.kind.mime));
            item.insert("size".into(), json!(picture.bytes.len()));
            kept.push(Value::Object(item));
        }
        Ok(kept)
    }

    /// Takes one of the places to make a picture, or says why not.
    async fn slot(&self, cancel: &CancellationToken) -> std::result::Result<tokio::sync::OwnedSemaphorePermit, ImageError> {
        match self.seams.overflow {
            Overflow::Fail => self.slots.clone().try_acquire_owned().map_err(|_| ImageError::say(Kind::Provider, TOO_MANY)),
            Overflow::Wait => tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(ImageError::new(Kind::Stopped)),
                got = self.slots.clone().acquire_owned() => got.map_err(|_| ImageError::new(Kind::Stopped)),
            },
        }
    }

    /// Runs one generation for its item: the item goes from "working" to "done" or "failed" in place.
    /// Gives the saved pictures, or the failure.
    pub async fn run(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        job: &Job,
        inputs: Vec<Input>,
        cancel: CancellationToken,
    ) -> std::result::Result<Vec<Value>, ImageError> {
        self.running.lock().insert(job.id.clone());
        let held = self.slot(&cancel).await;
        let outcome = match &held {
            Ok(_) => self.make(ws, job, inputs, cancel.clone()).await,
            Err(failure) => Err(failure.clone()),
        };
        drop(held);
        self.running.lock().remove(&job.id);
        let finished = self.now();
        match outcome {
            Ok((images, provider, model)) => {
                let kept = images.clone();
                job.place.job(ws, &job.id, |item| {
                    item.insert("status".into(), json!("done"));
                    item.insert("images".into(), Value::Array(images));
                    item.insert("provider".into(), json!(provider));
                    if !model.is_empty() {
                        item.insert("model".into(), json!(model));
                    }
                    item.insert("finished".into(), json!(finished));
                    for gone in ["progress", "percent", "failure", "again"] {
                        item.shift_remove(gone);
                    }
                });
                Ok(kept)
            }
            Err(failure) => {
                let failure = if cancel.is_cancelled() { ImageError::new(Kind::Stopped) } else { failure };
                job.place.job(ws, &job.id, |item| {
                    let mut shown = Map::new();
                    shown.insert("kind".into(), json!(failure.kind.name()));
                    if let Some(detail) = failure.detail.as_ref().filter(|detail| !detail.is_empty()) {
                        shown.insert("detail".into(), json!(detail));
                    }
                    item.insert("status".into(), json!("failed"));
                    item.insert("failure".into(), Value::Object(shown));
                    item.insert("finished".into(), json!(finished));
                    for gone in ["again", "progress", "percent"] {
                        item.shift_remove(gone);
                    }
                });
                Err(failure)
            }
        }
    }

    async fn make(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        job: &Job,
        inputs: Vec<Input>,
        cancel: CancellationToken,
    ) -> std::result::Result<(Vec<Value>, &'static str, String), ImageError> {
        // The words and share are kept as they come, but written to the item at most every 400 ms.
        struct Shown {
            words: Option<String>,
            percent: Option<f64>,
            last: i64,
            over: bool,
        }
        let shown = Arc::new(Mutex::new(Shown { words: None, percent: None, last: 0, over: false }));
        let progress: Progress = {
            let (shown, maker, ws, place, id) = (shown.clone(), self.clone(), ws.clone(), job.place.clone(), job.id.clone());
            Arc::new(move |text: &str, percent: Option<f64>| {
                let words = Some(js::head(&clean_detail(text, &[]), 80).to_owned()).filter(|words| !words.is_empty());
                let share = percent.filter(|share| share.is_finite()).map(|share| share.clamp(0.0, 1.0));
                let mut now = shown.lock();
                if now.over || (now.words == words && now.percent == share) {
                    return;
                }
                (now.words, now.percent) = (words.clone(), share);
                let at = maker.now();
                if at - now.last >= PROGRESS_MS {
                    now.last = at;
                    drop(now);
                    place.job(&ws, &id, |item| {
                        match &words {
                            Some(words) => item.insert("progress".into(), json!(words)),
                            None => item.shift_remove("progress"),
                        };
                        match share {
                            Some(share) => item.insert("percent".into(), json!(share)),
                            None => item.shift_remove("percent"),
                        };
                    });
                }
            })
        };
        let making = Making { prompt: job.prompt.clone(), aspect: job.aspect.clone(), count: job.count, model: job.model.clone(), inputs, cancel, progress };
        let produced = self.produce(ws, making).await;
        shown.lock().over = true;
        let produced = produced?;
        let images = self.keep(ws, job, &produced.pictures)?;
        Ok((images, produced.provider, produced.model))
    }

    /// Whether a generation of this id is being made.
    pub fn is_running(&self, id: &str) -> bool {
        self.running.lock().contains(id)
    }

    /// The pictures a bot gave to change, read and checked: each an absolute path in one of the bot's
    /// own folders for this chat, or a file recorded for this chat. A path anywhere else is refused,
    /// so a bot can't send the computer's other files to a provider.
    pub fn inputs(&self, paths: &[String], chat: &Chat, bot: &str) -> Result<Vec<Input>> {
        let real = |path: &Path| bk_base::os::realpath(path).unwrap_or_else(|_| path.to_path_buf());
        let roots: Vec<PathBuf> = self.seams.pictures.roots(chat, bot).iter().map(|root| real(root)).collect();
        let mut out = Vec::new();
        for (index, given) in paths.iter().enumerate() {
            if !Path::new(given).is_absolute() {
                return Err(Error::new("Give each picture's absolute path."));
            }
            let elsewhere = || Error::new(format!("Only pictures from this chat or your own folders can be sent to the image provider: {given}"));
            if reaches_out(given, &roots) {
                return Err(elsewhere());
            }
            let path = bk_base::os::realpath(given).map_err(|_| Error::new(format!("There is no picture at {given}.")))?;
            let inside = roots.iter().any(|root| path.starts_with(root));
            if !inside && !self.seams.pictures.recorded_in(&chat.id, &path) {
                return Err(elsewhere());
            }
            let big = || Error::new(format!("A picture to change is a file of at most 20 MB: {given}"));
            let info = std::fs::metadata(&path).map_err(|_| big())?;
            if !info.is_file() || info.len() > MAX_INPUT_BYTES {
                return Err(big());
            }
            let bytes = std::fs::read(&path).map_err(|_| big())?;
            let kind = sniff(&bytes).ok_or_else(|| Error::new(format!("That isn't a PNG, JPEG, WebP or GIF picture: {given}")))?;
            out.push(Input { bytes, mime: kind.mime.into(), name: format!("input-{}.{}", index + 1, kind.ext) });
        }
        Ok(out)
    }

    /// "Try again" on an item: makes the same pictures again in place. Refused for a refusal (it
    /// needs another prompt), for one still being made, and for one that is made.
    pub fn retry(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        chat_id: &str,
        run_id: &str,
        id: &str,
        member: Option<&str>,
        in_chat: &dyn Fn(&str, &str) -> bool,
    ) -> Result<Value> {
        const GONE: &str = "That picture isn't in this chat any more.";
        let (job, run_status, run_bot, chat) = {
            let state = ws.read();
            let run = state.runs().iter().find(|run| run.id == run_id && run.chat_id == chat_id);
            let job = run.and_then(|run| run.extra.list("images").iter().find(|job| job.text("id") == Some(id)).cloned());
            let (Some(run), Some(job)) = (run, job) else { return Err(Error::new(GONE)) };
            (job, run.status.clone(), run.bot_id.clone(), state.chat(chat_id).cloned())
        };
        if member.is_some_and(|member| !in_chat(chat_id, member)) {
            return Err(Error::new(GONE));
        }
        let cut_off = job.text("status") == Some("working") && run_status != "Working";
        if job.text("status") == Some("working") && !cut_off {
            return Err(Error::new("That picture is still being made."));
        }
        if self.is_running(id) {
            return Err(Error::new("That picture is being made again already."));
        }
        if job.text("status") == Some("done") {
            return Err(Error::new("That picture was made."));
        }
        if job.at("failure").text("kind") == Some("refused") {
            return Err(Error::new("The provider refused that prompt. Ask the bot for a different picture."));
        }
        let bot = job.text("botId").map(str::to_owned).or(run_bot).or_else(|| chat.as_ref().map(|chat| chat.bot_id.clone()));
        let (Some(chat), Some(bot)) = (chat, bot) else { return Err(Error::new(GONE)) };
        let paths: Vec<String> = job.list("inputs").iter().filter_map(|path| path.as_str().map(str::to_owned)).collect();
        let inputs = if paths.is_empty() { Vec::new() } else { self.inputs(&paths, &chat, &bot)? };
        let place = Place { turn: None, run_id: run_id.to_owned() };
        place.job(ws, id, |item| {
            item.insert("status".into(), json!("working"));
            item.insert("again".into(), json!(true));
            item.shift_remove("failure");
            item.shift_remove("finished");
        });
        let running = Job {
            place,
            id: id.to_owned(),
            prompt: job.text("prompt").unwrap_or("").to_owned(),
            aspect: aspect_name(&job),
            count: job.whole("count").map_or(1, |count| count.max(1) as usize),
            model: job.text("model").unwrap_or("").to_owned(),
            bot,
            chat: chat_id.to_owned(),
        };
        // The person doesn't wait on the call: the item says how it went.
        let (maker, ws) = (self.clone(), ws.clone());
        tokio::spawn(async move {
            let _ = maker.run(&ws, &running, inputs, ws.closing().child_token()).await;
        });
        Ok(json!({"ok": true}))
    }
}

/// Whether a path names another computer or a device on which the bot has no folder. Windows goes there, and signs in,
/// only to say what is there, so such a path is refused without a look.
fn reaches_out(given: &str, roots: &[PathBuf]) -> bool {
    if !cfg!(windows) {
        return false;
    }
    let path = bk_base::os::without_verbatim(PathBuf::from(given.replace('/', "\\")));
    let top = |path: &Path| path.components().next().map(|top| top.as_os_str().to_ascii_lowercase());
    path.as_os_str().to_string_lossy().starts_with(r"\\") && !roots.iter().any(|root| top(root) == top(&path))
}

/// Marks every item still "working" as interrupted.
pub fn settle(state: &mut bk_state::State) -> bool {
    let mut changed = false;
    let runs: Vec<String> =
        state.runs().iter().filter(|run| run.extra.list("images").iter().any(|job| job.text("status") == Some("working"))).map(|run| run.id.clone()).collect();
    for id in runs {
        let Some(run) = state.run_mut(&id) else { continue };
        for job in run.extra.list_mut("images").iter_mut().filter_map(Value::as_object_mut) {
            if job.text("status") == Some("working") {
                job.insert("status".into(), json!("failed"));
                job.insert("failure".into(), json!({"kind": "interrupted"}));
                for gone in ["again", "progress", "percent"] {
                    job.shift_remove(gone);
                }
                changed = true;
            }
        }
    }
    changed
}

/// The aspect name of a job's two numbers.
pub fn aspect_name(job: &Value) -> String {
    let (width, height) = (job.whole("width"), job.whole("height"));
    ASPECT_PARTS.iter().find(|(_, (w, h))| Some(i64::from(*w)) == width && Some(i64::from(*h)) == height).map_or("1:1", |(name, _)| *name).to_owned()
}
