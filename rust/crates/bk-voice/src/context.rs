//! The voice context of each bot: a short brief of what the bot knows, made off the turn path by a
//! cheap model from the bot's profile and memory files, whenever a source changed, and kept in
//! `memory/<bot>/derived/voice-context.md` for the live calls.
//!
//! Follows the second half of `voice-context.mjs` (the source registry, the compiler prompt, the
//! per-workspace `VoiceContext` and the `voice-digest` upkeep pass). The file and the filtering are
//! in [`crate::digest`].

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Map, Result, Value, js, json::json, time};
use bk_core::{Ask, BoxFuture, Workspace, aside};
use bk_learning::text::{cheap_model, scrub};
use parking_lot::Mutex;
use tokio::{runtime::Handle, sync::watch, task::AbortHandle};
use tokio_util::sync::CancellationToken;

use crate::{
    digest::{
        Digest, Hashes, MAX_DIGEST_BYTES, SOURCE_MAX_BYTES, VOICE_CONTEXT_FORMAT_VERSION, assert_bot_id, filter_sensitive_source, format_voice_digest,
        hashes_equal, is_bot_id, read_bounded, read_digest_bytes, read_voice_digest, remove_digest, sanitize_and_validate_digest_body, sha256_hex,
        write_digest,
    },
    rules::locale_compare,
};

/// The capability the host tells the apps about when the digest can be read and rebuilt (owner only).
pub const BOT_VOICE_CONTEXT: &str = "bot-voice-context-v1";
/// How long a bot's sources must be quiet before the brief is made again.
pub const VOICE_CONTEXT_DEBOUNCE_MS: u64 = 5 * 60_000;
/// How long the model has to write the brief.
pub const COMPILE_TIMEOUT_MS: u64 = 90_000;
/// The profile files whose changes change the digest.
pub const VOICE_CONTEXT_PROFILE_FILES: [&str; 3] = ["IDENTITY.md", "USER.md", "PROACTIVE_PREFERENCES.md"];
/// What the model is told about its job, in the session of the upkeep pass.
pub const VOICE_COMPILER_INSTRUCTIONS: &str = "You compile concise, privacy-safe voice context briefs from provided workspace notes. Follow every privacy exclusion strictly. Output only the markdown brief body with no frontmatter and no code fences.";

const NO_SENSITIVE: &str = "No non-sensitive context is available to compile for voice.";
const BUILD_FAILED: &str = "Voice digest build failed.";

/// What the context needs to know of a bot.
#[derive(Clone, Debug, Default)]
pub struct BotView {
    pub id: String,
    pub name: Option<String>,
    pub role: Option<String>,
}

/// What the context needs of the host.
pub trait Home: Send + Sync {
    /// The data folder.
    fn dir(&self) -> PathBuf;
    /// The bot, when there is one.
    fn bot(&self, id: &str) -> Option<BotView>;
    /// Every bot.
    fn bot_ids(&self) -> Vec<String>;
    /// The brief a model wrote for this prompt.
    fn compile(&self, bot: BotView, prompt: String) -> BoxFuture<Result<String>>;
    /// Whether the person's switches allow automatic work on this bot's digest (`learningPolicy` and
    /// the upkeep switch of `voice-digest`).
    fn enabled(&self, _bot_id: &str) -> bool {
        true
    }
    /// Whether automatic rebuilds go through the upkeep runner, which then governs them.
    fn routed(&self) -> bool {
        false
    }
    /// Asks the upkeep runner for a `voice-digest` run of the bot after `delay_ms`, keyed by `window`.
    fn schedule_debounced(&self, _bot_id: &str, _delay_ms: u64, _window: &str) {}
    /// Whether the upkeep runner is working on this bot's digest now.
    fn building(&self, _bot_id: &str) -> bool {
        false
    }
}

/// The host's workspace as a [`Home`]: the models are the engine's, the cheap one of the bot's provider.
pub struct WorkspaceHome(pub Weak<Workspace>);

impl Home for WorkspaceHome {
    fn dir(&self) -> PathBuf {
        self.0.upgrade().map(|ws| ws.dir().to_path_buf()).unwrap_or_default()
    }

    fn bot(&self, id: &str) -> Option<BotView> {
        let ws = self.0.upgrade()?;
        let state = ws.read();
        state.bot(id).map(|bot| BotView { id: bot.id.clone(), name: Some(bot.name.clone()), role: bot.role.clone() })
    }

    fn bot_ids(&self) -> Vec<String> {
        self.0.upgrade().map(|ws| ws.read().bots().iter().map(|bot| bot.id.clone()).collect()).unwrap_or_default()
    }

    fn compile(&self, bot: BotView, prompt: String) -> BoxFuture<Result<String>> {
        let weak = self.0.clone();
        Box::pin(async move {
            let Some(ws) = weak.upgrade() else { return Err(Error::new("No model provider is configured to build the voice digest.")) };
            let choice = {
                let state = ws.read();
                state.bot(&bot.id).and_then(|found| found.model.clone()).map(Value::Object).unwrap_or_else(|| state.settings().at("model").clone())
            };
            let mut model = choice.clone();
            if let Ok(models) = ws.engine().models(&ws, Map::new()).await {
                model = cheap_model(&choice, &models);
            }
            if model.filled("provider").is_none() {
                return Err(Error::new("No model provider is configured to build the voice digest."));
            }
            let ask = Ask {
                purpose: "voice-digest",
                model,
                instructions: VOICE_COMPILER_INSTRUCTIONS.to_owned(),
                prompt,
                cancel: CancellationToken::new(),
                ..Ask::default()
            };
            let reply = tokio::time::timeout(Duration::from_millis(COMPILE_TIMEOUT_MS), ws.engine().ask(&ws, ask))
                .await
                .map_err(|_| Error::new("Voice digest build timed out."))??;
            if js::trim(&reply.text).is_empty() {
                return Err(Error::new("Model returned an empty voice digest."));
            }
            Ok(reply.text)
        })
    }
}

// ── Sources ──

/// Reads one source of a bot, or nothing when it isn't there or can't be read safely.
pub type Read = Arc<dyn Fn(&dyn Home, &str) -> Option<String> + Send + Sync>;

/// A file the brief is made from.
#[derive(Clone)]
pub struct Source {
    /// What the hash of the source is kept under.
    pub key: String,
    /// What the compiler is told the source is.
    pub label: String,
    pub read: Read,
}

fn text_of(bytes: Option<Vec<u8>>) -> Option<String> {
    let text = String::from_utf8_lossy(&bytes?).into_owned();
    if js::trim(&text).is_empty() { None } else { Some(text) }
}

/// A profile file of a bot (`files/<bot>/<file>`), when the bot exists and the path is its own.
fn profile_source(home: &dyn Home, bot_id: &str, file: &str) -> Option<String> {
    home.bot(bot_id)?;
    text_of(read_bounded(&home.dir(), &["files", bot_id], file, u64::MAX).ok()?)
}

fn memory_source(home: &dyn Home, segments: &[&str], file: &str) -> Option<String> {
    text_of(read_bounded(&home.dir(), segments, file, SOURCE_MAX_BYTES).ok()?)
}

fn source(key: &str, label: &str, read: impl Fn(&dyn Home, &str) -> Option<String> + Send + Sync + 'static) -> Source {
    Source { key: key.to_owned(), label: label.to_owned(), read: Arc::new(read) }
}

/// The sources every bot has: identity, the person, memory, proactive preferences, and (once they
/// exist on disk) the alignment synthesis and the people index.
pub fn default_sources() -> Vec<Source> {
    vec![
        source("IDENTITY.md", "Bot identity (IDENTITY.md)", |home, bot| profile_source(home, bot, "IDENTITY.md")),
        source("USER.md", "About the person (USER.md)", |home, bot| profile_source(home, bot, "USER.md")),
        source("MEMORY.md", "Bot memory (MEMORY.md)", |home, bot| memory_source(home, &["memory", bot], "MEMORY.md")),
        source("PROACTIVE_PREFERENCES.md", "Proactive preferences and hard silences (PROACTIVE_PREFERENCES.md)", |home, bot| {
            profile_source(home, bot, "PROACTIVE_PREFERENCES.md")
        }),
        source("alignment/SYNTHESIS.md", "Alignment synthesis (alignment/SYNTHESIS.md)", |home, bot| {
            memory_source(home, &["memory", bot, "alignment"], "SYNTHESIS.md")
        }),
        source("people/INDEX.md", "People index (people/INDEX.md)", |home, bot| {
            memory_source(home, &["memory", "@owner", "people"], "INDEX.md").or_else(|| memory_source(home, &["memory", bot, "people"], "INDEX.md"))
        }),
    ]
}

/// A source's text after the sensitive parts are taken out.
#[derive(Clone, Debug)]
pub struct Filtered {
    pub key: String,
    pub label: String,
    pub filtered: String,
}

/// The sources a bot has now.
#[derive(Clone, Debug, Default)]
pub struct Collected {
    pub hashes: Hashes,
    pub filtered: Vec<Filtered>,
}

/// The prompt the model writes the brief from.
pub fn build_compiler_prompt(bot: &BotView, sources: &[Filtered]) -> String {
    let name = js::head(bot.name.as_deref().unwrap_or("the bot"), 80);
    let role = js::head(js::trim(bot.role.as_deref().unwrap_or("")), 200);
    let sections = sources.iter().map(|source| format!("### {}\n{}", source.label, source.filtered)).collect::<Vec<_>>().join("\n\n");
    let intro = format!(
        "Compile a compact spoken-context brief for live voice calls for the bot \"{name}\"{}.",
        if role.is_empty() { String::new() } else { format!(" ({role})") }
    );
    [
        intro.as_str(),
        "",
        "Requirements:",
        "- Target about 45 to 55 short lines total (strictly under 4,800 characters).",
        "- Plain markdown only. Start directly with the first heading. Output NO YAML frontmatter, NO code fences, and NO preamble.",
        "- Cover these sections (omit any section that has no facts in the sources):",
        "  ## Who I am",
        "  ## Who the person is",
        "  ## Active projects",
        "  ## Preferences",
        "  ## Standing rules and hard silences",
        "  ## Recurring commitments",
        "- Preserve every explicit standing rule, 'never tell me about' topic, and hard silence from the sources concisely.",
        "- STRICT PRIVACY EXCLUSIONS — omit completely:",
        "  1. Credentials, passwords, API keys, tokens, PINs, door/alarm codes, SSNs, passport/license IDs, payment card numbers.",
        "  2. Health, medical diagnoses, medications, dosages, allergies, therapy, or doctors.",
        "  3. Personal finances: salaries, incomes, net worth, debts, balances, bank/brokerage/retirement account numbers or dollar amounts.",
        "  4. Sexual orientation, religion, political views/parties, ethnicity, or immigration status.",
        "  5. Legal matters, lawsuits, attorneys, divorce, or custody.",
        "  6. Details about children beyond name and relation (omit schools, grades, ages, birthdays, schedules).",
        "  7. Precise street addresses or GPS coordinates (city/region/time zone is fine).",
        "  8. Any entry marked sensitive.",
        "",
        "Sources:",
        sections.as_str(),
    ]
    .join("\n")
}

// ── The manager ──

/// How a pass ended.
#[derive(Clone, Debug)]
pub enum Outcome {
    /// A new digest was written.
    Built(Digest),
    /// The bot has no sources, and its digest is gone.
    Empty,
    /// Nothing was done: `unchanged`, `superseded` or `closed`.
    Skipped { reason: &'static str, digest: Option<Digest> },
    /// The brief could not be made; the digest on disk is as it was.
    Failed(String),
}

impl Outcome {
    /// `built`, `empty`, `skipped` or `failed`.
    pub fn status(&self) -> &'static str {
        match self {
            Self::Built(_) => "built",
            Self::Empty => "empty",
            Self::Skipped { .. } => "skipped",
            Self::Failed(_) => "failed",
        }
    }
}

/// A change for the upkeep runner to stage: the digest file it would write.
#[derive(Clone, Debug)]
pub struct Staged {
    pub summary: String,
    /// `memory/<bot>/derived/voice-context.md`.
    pub path: String,
    pub created: bool,
    /// The hash of the file it replaces, when there is one.
    pub base_hash: Option<String>,
    pub content: String,
}

/// What the upkeep runner gives a pass for asking a model.
pub trait Asker: Send + Sync {
    // The caller borrows the active upkeep pass, including its cost and cancellation.
    fn ask(&self, instructions: &'static str, prompt: String, timeout: Duration) -> std::pin::Pin<Box<dyn Future<Output = Result<String>> + Send + '_>>;
}

#[derive(Default)]
struct JobState {
    timer: Option<(u64, AbortHandle)>,
    running: Option<watch::Receiver<Option<Outcome>>>,
    dirty: bool,
    last_error: String,
}

#[derive(Default)]
struct Job {
    state: Mutex<JobState>,
}

/// What a context is made with.
pub struct Options {
    pub home: Arc<dyn Home>,
    pub sources: Vec<Source>,
    pub debounce_ms: u64,
    /// The clock, in milliseconds.
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl Options {
    /// The default sources, the default debounce and the real clock.
    pub fn new(home: Arc<dyn Home>) -> Self {
        Self { home, sources: default_sources(), debounce_ms: VOICE_CONTEXT_DEBOUNCE_MS, now: Arc::new(bk_base::now_ms) }
    }
}

/// The voice contexts of a workspace's bots.
pub struct VoiceContext {
    home: Arc<dyn Home>,
    sources: Mutex<Vec<Source>>,
    debounce_ms: u64,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    closed: Mutex<bool>,
    runtime: Handle,
    ticket: AtomicU64,
    me: Weak<VoiceContext>,
}

impl VoiceContext {
    /// A context. Made inside the runtime: its timers run there.
    pub fn new(options: Options) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            home: options.home,
            sources: Mutex::new(options.sources),
            debounce_ms: options.debounce_ms,
            now: options.now,
            jobs: Mutex::new(HashMap::new()),
            closed: Mutex::new(false),
            runtime: Handle::current(),
            ticket: AtomicU64::new(0),
            me: me.clone(),
        })
    }

    fn is_closed(&self) -> bool {
        *self.closed.lock()
    }

    fn job(&self, bot_id: &str) -> Arc<Job> {
        self.jobs.lock().entry(bot_id.to_owned()).or_default().clone()
    }

    /// Adds a source, or replaces the one with its key.
    pub fn register_source(&self, source: Source) -> Result<()> {
        if source.key.is_empty() {
            return Err(Error::new("A voice context source requires a key and a read(ws, botId) function."));
        }
        let mut sources = self.sources.lock();
        match sources.iter().position(|have| have.key == source.key) {
            Some(at) => sources[at] = source,
            None => sources.push(source),
        }
        Ok(())
    }

    /// The sources a bot has now, their hashes, and their text without what must not be said.
    pub fn collect_sources(&self, bot_id: &str) -> Result<Collected> {
        assert_bot_id(bot_id)?;
        // Every line of files that can be long is held against the words that must not go into a voice.
        aside(|| self.read_sources(bot_id))
    }

    fn read_sources(&self, bot_id: &str) -> Result<Collected> {
        let sources = self.sources.lock().clone();
        let mut collected = Collected::default();
        for source in sources {
            let Some(raw) = (source.read)(self.home.as_ref(), bot_id).filter(|raw| !js::trim(raw).is_empty()) else { continue };
            let hash = sha256_hex(raw.as_bytes());
            match collected.hashes.iter_mut().find(|(key, _)| *key == source.key) {
                Some(slot) => slot.1 = hash,
                None => collected.hashes.push((source.key.clone(), hash)),
            }
            let filtered = filter_sensitive_source(&raw);
            if !filtered.is_empty() {
                collected.filtered.push(Filtered {
                    key: source.key.clone(),
                    label: if source.label.is_empty() { source.key.clone() } else { source.label.clone() },
                    filtered,
                });
            }
        }
        Ok(collected)
    }

    /// The valid digest on disk, or nothing when it is missing, damaged or too big.
    pub fn read(&self, bot_id: &str) -> Option<Digest> {
        read_voice_digest(&self.home.dir(), bot_id)
    }

    /// Whether the digest on disk is missing, invalid, of another format, behind its sources, or
    /// should go because the sources are empty or all sensitive.
    pub fn is_stale(&self, bot_id: &str) -> Result<bool> {
        let existing = self.read(bot_id);
        self.is_stale_with(bot_id, &existing)
    }

    /// [`Self::is_stale`] for a digest the caller has already read.
    pub fn is_stale_with(&self, bot_id: &str, existing: &Option<Digest>) -> Result<bool> {
        let collected = self.collect_sources(bot_id)?;
        if collected.hashes.is_empty() || collected.filtered.is_empty() {
            return Ok(existing.is_some());
        }
        Ok(match existing {
            None => true,
            Some(digest) => digest.format_version != VOICE_CONTEXT_FORMAT_VERSION || !hashes_equal(&digest.source_hashes, &collected.hashes),
        })
    }

    fn may_work_on(&self, bot_id: &str) -> bool {
        self.home.enabled(bot_id) && !self.is_closed() && is_bot_id(bot_id) && self.home.bot(bot_id).is_some()
    }

    /// Schedules a rebuild of a bot whose digest is missing or behind. Never waits for a model.
    pub fn check_drift_and_schedule(&self, bot_id: &str) -> bool {
        let existing = self.read(bot_id);
        self.check_drift_and_schedule_with(bot_id, &existing)
    }

    /// [`Self::check_drift_and_schedule`] for a digest the caller has already read.
    pub fn check_drift_and_schedule_with(&self, bot_id: &str, existing: &Option<Digest>) -> bool {
        if !self.may_work_on(bot_id) || !self.is_stale_with(bot_id, existing).unwrap_or(false) {
            return false;
        }
        self.schedule(bot_id, None);
        true
    }

    /// At start: every bot whose digest is missing or behind is scheduled.
    pub fn check_all_drift(&self) {
        if self.is_closed() {
            return;
        }
        for bot_id in self.home.bot_ids() {
            self.check_drift_and_schedule(&bot_id);
        }
    }

    /// Schedules a rebuild after `delay_ms` (the debounce by default); more edits and a run in
    /// progress are folded into it.
    pub fn schedule(&self, bot_id: &str, delay_ms: Option<u64>) {
        if !self.may_work_on(bot_id) {
            return;
        }
        let delay_ms = delay_ms.unwrap_or(self.debounce_ms);
        // With an upkeep runner, the switches, the battery guard, locks, staging and undo govern the run.
        if self.home.routed() {
            let hashes = self.collect_sources(bot_id).map(|collected| collected.hashes).unwrap_or_default();
            let mut entries: Vec<&(String, String)> = hashes.iter().collect();
            entries.sort_by(|a, b| locale_compare(&a.0, &b.0));
            let pairs: Vec<Value> = entries.iter().map(|(key, hash)| json!([key, hash])).collect();
            let signature = sha256_hex(js::stringify(&Value::Array(pairs)).as_bytes());
            let generated = self.read(bot_id).map_or_else(|| "none".to_owned(), |digest| digest.generated_at);
            self.home.schedule_debounced(bot_id, delay_ms, &format!("voice:{}:{generated}", &signature[..16]));
            return;
        }
        let job = self.job(bot_id);
        let mut state = job.state.lock();
        if state.running.is_some() {
            state.dirty = true;
            return;
        }
        if let Some((_, timer)) = state.timer.take() {
            timer.abort();
        }
        let ticket = self.ticket.fetch_add(1, Ordering::Relaxed);
        let (me, bot_id, waiting) = (self.me.clone(), bot_id.to_owned(), job.clone());
        let timer = self.runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let Some(context) = me.upgrade() else { return };
            {
                let mut state = waiting.state.lock();
                if state.timer.as_ref().map(|(held, _)| *held) != Some(ticket) {
                    return;
                }
                state.timer = None;
            }
            let _ = context.run_pass(&bot_id, false).await;
        });
        state.timer = Some((ticket, timer.abort_handle()));
    }

    /// Makes the digest of a bot again when its sources changed (or always, with `force`). Waits for a
    /// run already going, and asks for another when a source changed meanwhile.
    pub async fn run_pass(&self, bot_id: &str, force: bool) -> Result<Outcome> {
        if self.is_closed() {
            return Ok(Outcome::Skipped { reason: "closed", digest: None });
        }
        assert_bot_id(bot_id)?;
        let Some(bot) = self.home.bot(bot_id) else { return Ok(Outcome::Failed("Unknown bot".to_owned())) };
        let job = self.job(bot_id);
        let finish = loop {
            let waiting = {
                let mut state = job.state.lock();
                if let Some((_, timer)) = state.timer.take() {
                    timer.abort();
                }
                match state.running.clone() {
                    None => {
                        let (tell, hear) = watch::channel(None);
                        state.running = Some(hear);
                        break tell;
                    }
                    Some(running) => {
                        if !force {
                            state.dirty = true;
                        }
                        running
                    }
                }
            };
            let outcome = wait_for(waiting).await;
            if !force {
                return Ok(outcome);
            }
            if self.is_closed() {
                return Ok(Outcome::Skipped { reason: "closed", digest: None });
            }
        };
        let done = self.compile(&bot, &job, force).await;
        let outcome = match &done {
            Ok(outcome) => outcome.clone(),
            Err(error) => Outcome::Failed(error.message().to_owned()),
        };
        let again = {
            let mut state = job.state.lock();
            state.running = None;
            let again = state.dirty && !self.is_closed();
            if again {
                state.dirty = false;
            }
            again
        };
        let _ = finish.send(Some(outcome));
        if again && self.is_stale(bot_id).unwrap_or(false) {
            self.schedule(bot_id, None);
        }
        done
    }

    async fn compile(&self, bot: &BotView, job: &Arc<Job>, force: bool) -> Result<Outcome> {
        let (dir, bot_id) = (self.home.dir(), bot.id.as_str());
        let existing = self.read(bot_id);
        let collected = self.collect_sources(bot_id)?;
        if collected.hashes.is_empty() {
            remove_digest(&dir, bot_id);
            job.state.lock().last_error.clear();
            return Ok(Outcome::Empty);
        }
        if collected.filtered.is_empty() {
            remove_digest(&dir, bot_id);
            job.state.lock().last_error = NO_SENSITIVE.to_owned();
            return Ok(Outcome::Failed(NO_SENSITIVE.to_owned()));
        }
        if !force
            && let Some(digest) = &existing
            && digest.format_version == VOICE_CONTEXT_FORMAT_VERSION
            && hashes_equal(&digest.source_hashes, &collected.hashes)
        {
            job.state.lock().last_error.clear();
            return Ok(Outcome::Skipped { reason: "unchanged", digest: existing });
        }
        let prompt = build_compiler_prompt(bot, &collected.filtered);
        let built = async {
            let before = read_digest_bytes(&dir, bot_id)?;
            let created = before.is_none();
            let base = before.as_deref().map(sha256_hex);
            let raw = self.home.compile(bot.clone(), prompt).await?;
            if !force {
                let latest = self.collect_sources(bot_id)?;
                let latest_bytes = read_digest_bytes(&dir, bot_id)?;
                if !hashes_equal(&latest.hashes, &collected.hashes) {
                    job.state.lock().dirty = true;
                    return Ok(Outcome::Skipped { reason: "superseded", digest: None });
                }
                let moved = if created { latest_bytes.is_some() } else { latest_bytes.as_deref().map(sha256_hex) != base };
                if moved {
                    return Ok(Outcome::Skipped { reason: "superseded", digest: None });
                }
            }
            let body = sanitize_and_validate_digest_body(&raw)?;
            let generated_at = time::iso((self.now)());
            let formatted = format_voice_digest(VOICE_CONTEXT_FORMAT_VERSION, &generated_at, &collected.hashes, &body)?;
            write_digest(&dir, bot_id, &formatted.full)?;
            job.state.lock().last_error.clear();
            Ok::<Outcome, Error>(Outcome::Built(Digest {
                format_version: VOICE_CONTEXT_FORMAT_VERSION,
                generated_at,
                source_hashes: collected.hashes.clone(),
                body: formatted.body,
                bytes: formatted.bytes,
            }))
        }
        .await;
        // The digest that was there stays as it is; the reason is kept without secrets.
        Ok(built.unwrap_or_else(|error| {
            let message = scrub(error.message());
            let message = if message.is_empty() { BUILD_FAILED.to_owned() } else { message };
            job.state.lock().last_error = message.clone();
            Outcome::Failed(message)
        }))
    }

    /// What the owner sees of a bot's digest ("What your bot knows in voice").
    pub fn view(&self, bot_id: &str) -> Result<Value> {
        assert_bot_id(bot_id)?;
        if self.home.bot(bot_id).is_none() {
            return Err(Error::new("Unknown bot"));
        }
        let digest = self.read(bot_id);
        let collected = self.collect_sources(bot_id)?;
        let job = self.jobs.lock().get(bot_id).cloned();
        let (running, last_error) = job.map_or((false, String::new()), |job| {
            let state = job.state.lock();
            (state.running.is_some(), state.last_error.clone())
        });
        let stale = if collected.hashes.is_empty() || collected.filtered.is_empty() {
            digest.is_some()
        } else {
            digest
                .as_ref()
                .is_none_or(|digest| digest.format_version != VOICE_CONTEXT_FORMAT_VERSION || !hashes_equal(&digest.source_hashes, &collected.hashes))
        };
        let source_keys: Vec<Value> = collected.hashes.iter().map(|(key, _)| json!(key)).collect();
        Ok(json!({
            "body": digest.as_ref().map_or("", |digest| digest.body.as_str()),
            "generatedAt": digest.as_ref().map(|digest| digest.generated_at.clone()),
            "formatVersion": digest.as_ref().map(|digest| digest.format_version),
            "bytes": digest.as_ref().map_or(0, |digest| digest.bytes),
            "maxBytes": MAX_DIGEST_BYTES,
            "stale": stale,
            "building": running || self.home.building(bot_id),
            "sourceKeys": source_keys,
            "lastError": if last_error.is_empty() { Value::Null } else { json!(last_error) },
        }))
    }

    /// The owner's immediate rebuild: the view, with whether a new digest was built.
    pub async fn rebuild(&self, bot_id: &str) -> Result<Value> {
        assert_bot_id(bot_id)?;
        if self.home.bot(bot_id).is_none() {
            return Err(Error::new("Unknown bot"));
        }
        let outcome = self.run_pass(bot_id, true).await?;
        let mut view = self.view(bot_id)?;
        if let Some(fields) = view.as_object_mut() {
            fields.insert("rebuilt".to_owned(), json!(outcome.status() == "built"));
        }
        Ok(view)
    }

    /// Stops what waits for a bot and takes its digest away (the bot is gone).
    pub fn remove_bot(&self, bot_id: &str) {
        if let Some(job) = self.jobs.lock().remove(bot_id)
            && let Some((_, timer)) = job.state.lock().timer.take()
        {
            timer.abort();
        }
        remove_digest(&self.home.dir(), bot_id);
    }

    /// What memory calls when a source of a bot changed.
    pub fn schedule_voice_context(&self, bot_id: &str) {
        self.schedule(bot_id, None);
    }

    /// What memory calls when a bot is gone.
    pub fn remove_voice_context(&self, bot_id: &str) {
        self.remove_bot(bot_id);
    }

    /// Stops every timer. Nothing is scheduled afterwards.
    pub fn close(&self) {
        *self.closed.lock() = true;
        let jobs: Vec<Arc<Job>> = self.jobs.lock().drain().map(|(_, job)| job).collect();
        for job in jobs {
            let mut state = job.state.lock();
            if let Some((_, timer)) = state.timer.take() {
                timer.abort();
            }
            state.dirty = false;
        }
    }

    // ── The upkeep pass ──

    /// Whether the `voice-digest` pass has work for a bot.
    pub fn pass_due(&self, bot_id: &str) -> bool {
        !bot_id.is_empty() && !self.is_closed() && self.is_stale(bot_id).unwrap_or(false)
    }

    /// The `voice-digest` pass: the file to stage for a bot, or nothing when there is nothing to do.
    /// `stopped` says whether the runner asked it to stop.
    pub async fn pass_run(&self, bot_id: &str, asker: &dyn Asker, stopped: &(dyn Fn() -> bool + Sync)) -> Result<Option<Staged>> {
        if bot_id.is_empty() || self.is_closed() {
            return Ok(None);
        }
        assert_bot_id(bot_id)?;
        let Some(bot) = self.home.bot(bot_id) else { return Ok(None) };
        let job = self.job(bot_id);
        let dir = self.home.dir();
        let existing = self.read(bot_id);
        let collected = self.collect_sources(bot_id)?;
        if collected.hashes.is_empty() {
            remove_digest(&dir, bot_id);
            job.state.lock().last_error.clear();
            return Ok(None);
        }
        if collected.filtered.is_empty() {
            remove_digest(&dir, bot_id);
            job.state.lock().last_error = NO_SENSITIVE.to_owned();
            return Ok(None);
        }
        if existing
            .as_ref()
            .is_some_and(|digest| digest.format_version == VOICE_CONTEXT_FORMAT_VERSION && hashes_equal(&digest.source_hashes, &collected.hashes))
        {
            job.state.lock().last_error.clear();
            return Ok(None);
        }
        if stopped() {
            return Ok(None);
        }
        let prompt = build_compiler_prompt(&bot, &collected.filtered);
        let staged = async {
            let before = read_digest_bytes(&dir, bot_id)?;
            let created = before.is_none();
            let base = before.as_deref().map(sha256_hex);
            let raw = asker.ask(VOICE_COMPILER_INSTRUCTIONS, prompt, Duration::from_millis(COMPILE_TIMEOUT_MS)).await?;
            if stopped() {
                return Ok(None);
            }
            // An older automatic compile never overwrites newer sources or an owner's rebuild.
            let latest = self.collect_sources(bot_id)?;
            if !hashes_equal(&latest.hashes, &collected.hashes) {
                if self.is_stale(bot_id).unwrap_or(false) {
                    self.schedule(bot_id, None);
                }
                return Ok(None);
            }
            let latest_bytes = read_digest_bytes(&dir, bot_id)?;
            let moved = if created { latest_bytes.is_some() } else { latest_bytes.as_deref().map(sha256_hex) != base };
            if moved {
                return Ok(None);
            }
            let body = sanitize_and_validate_digest_body(&raw)?;
            let formatted = format_voice_digest(VOICE_CONTEXT_FORMAT_VERSION, &time::iso((self.now)()), &collected.hashes, &body)?;
            job.state.lock().last_error.clear();
            Ok::<Option<Staged>, Error>(Some(Staged {
                summary: format!("Updated voice context digest ({} B)", formatted.bytes),
                path: format!("memory/{bot_id}/derived/voice-context.md"),
                created,
                base_hash: base,
                content: formatted.full,
            }))
        }
        .await;
        if let Err(error) = &staged
            && !stopped()
        {
            let message = scrub(error.message());
            job.state.lock().last_error = if message.is_empty() { BUILD_FAILED.to_owned() } else { message };
        }
        staged
    }
}

async fn wait_for(mut running: watch::Receiver<Option<Outcome>>) -> Outcome {
    match running.wait_for(Option::is_some).await {
        Ok(done) => done.clone().unwrap_or_else(|| Outcome::Failed(BUILD_FAILED.to_owned())),
        Err(_) => Outcome::Failed(BUILD_FAILED.to_owned()),
    }
}
