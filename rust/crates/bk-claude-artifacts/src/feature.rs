//! The feature itself (`ClaudeArtifacts` of `claude-artifacts.mjs`): who may publish, the one line of work, the record of what was
//! published, the four calls of the settings and the `claude_artifact` tool.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, uuid};
use bk_core::{Answer, Asking, BoxFuture, Call, Feature, Registry, Tool, ToolSource, Turn, Workspace};
use bk_credentials::collate::locale_compare;
use bk_state::State;
use parking_lot::Mutex;
use regex::Regex;
use sha2::{Digest, Sha256};
use tokio::sync::{Semaphore, watch};
use tokio_util::sync::CancellationToken;

use crate::{
    account::{Account, Availability, probe},
    parse::{extract_anchors, parse_artifact_list, parse_artifact_read_html, parse_artifact_url, parse_publish_visibility_result},
    permission::resolve,
    prompt::{Params, build_artifact_env, build_cli_args, build_fixed_prompt, validate_artifact_url},
    runner::{Process, RunOutput, RunRequest, Runner},
    secrets::detect_outbound_secrets,
    text::{
        AVAILABILITY_CACHE_MS, DEFAULT_MODEL, DEFAULT_TIMEOUT_MS, MAX_CONCURRENCY, MAX_HTML_BYTES, MODELS, format_bytes, model_field, pattern, sanitize_icon,
        sanitize_meta,
    },
};

/// The state's key for the grants (`{ grants: { botId: { grantedAt } } }`).
const KEY: &str = "claudeArtifacts";
/// What the tool says when the turn it belongs to is over.
const NOT_ACTIVE: &str = "This turn is no longer active.";
/// The shortest saved secret that is looked for in a page.
const MIN_SECRET_UNITS: usize = 6;

/// What a published artifact is recorded as in the workspace's Artifacts.
#[derive(Clone, Debug)]
pub struct Recorded {
    pub bot_id: String,
    pub chat_id: String,
    /// Where in the chat it was made: the number of messages it had.
    pub message_index: usize,
    pub time: i64,
    pub title: String,
    pub url: String,
}

/// What the feature needs of the Artifacts and the Projects of the host. Each has an answer for a host without them.
pub trait Links: Send + Sync {
    /// Notes the local copy of a published page in the workspace's artifacts (`source: "claude"`). The id it has there.
    fn record(&self, _ws: &Arc<Workspace>, _path: &Path, _entry: &Recorded) -> Option<String> {
        None
    }

    /// Puts a recorded artifact in a project. A project at its limit refuses, and that is not an error here.
    fn add_to_project(&self, _ws: &Arc<Workspace>, _project: &str, _artifact: &str) -> Result<()> {
        Ok(())
    }

    /// Saves the model setting the way the preferences of the host save one.
    fn set_model(&self, ws: &Arc<Workspace>, model: &str) -> Result<()> {
        ws.write().settings_mut().put("claudeArtifactModel", model);
        Ok(())
    }
}

/// A host without Artifacts or Projects.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoLinks;

impl Links for NoLinks {}

/// The saved secrets a page is searched for.
pub type Secrets = Arc<dyn Fn(&Arc<Workspace>) -> Vec<String> + Send + Sync>;
/// What answers instead of asking Claude Code (tests).
pub type AvailabilityFn = Arc<dyn Fn(bool) -> BoxFuture<Availability> + Send + Sync>;

/// What the feature is built from.
#[derive(Clone)]
pub struct Options {
    pub account: Arc<dyn Account>,
    pub runner: Arc<dyn Runner>,
    pub links: Arc<dyn Links>,
    pub availability: Option<AvailabilityFn>,
    /// The saved secrets to look for. By default every feature's `secrets()`, while the vault is open.
    pub secrets: Option<Secrets>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub timeout_ms: u64,
    pub max_concurrency: usize,
}

impl Options {
    /// The real program, no neighbours, the default limits.
    pub fn new(account: Arc<dyn Account>) -> Self {
        Self {
            account,
            runner: Arc::new(Process),
            links: Arc::new(NoLinks),
            availability: None,
            secrets: None,
            now: Arc::new(now_ms),
            timeout_ms: DEFAULT_TIMEOUT_MS,
            max_concurrency: MAX_CONCURRENCY,
        }
    }
}

/// Publishes, updates, lists and reads Claude artifacts for every bot.
pub struct ClaudeArtifacts {
    options: Options,
    slots: Arc<Semaphore>,
    /// The chats whose person said yes once.
    chat_approved: Mutex<HashSet<String>>,
    /// What was found of Claude Code, with the generation it was found in.
    cached: Mutex<Cache>,
    /// One probe of the account at a time.
    probing: tokio::sync::Mutex<()>,
    /// Ends every run when the host stops.
    stopped: CancellationToken,
    /// How many runs are under way.
    running: watch::Sender<usize>,
    me: std::sync::Weak<Self>,
}

/// The answer kept of the account, and which generation of the account it belongs to. `invalidate` starts the next generation, so
/// that a probe begun before it cannot be kept after it.
#[derive(Default)]
struct Cache {
    generation: u64,
    entry: Option<(i64, Availability)>,
}

/// How many times the account is asked in one check: once, and once more when it changed while it was asked.
const PROBE_ATTEMPTS: usize = 2;

/// Counts a run while it is under way.
struct Running<'a>(&'a watch::Sender<usize>);

impl<'a> Running<'a> {
    fn begin(count: &'a watch::Sender<usize>) -> Self {
        count.send_modify(|running| *running += 1);
        Self(count)
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.send_modify(|running| *running = running.saturating_sub(1));
    }
}

/// A failure of the file system, in words.
fn io_error(error: std::io::Error) -> Error {
    Error::system(error.to_string())
}

fn text_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.at(key).as_str()
}

/// `args.x` as a string, or none when it isn't one.
fn string_arg(args: &Value, key: &str) -> Option<String> {
    text_of(args, key).map(str::to_owned)
}

/// The last part of a path, with no folder (`path.basename`).
fn basename(path: &str) -> &str {
    let separator = |at: char| at == '/' || (cfg!(windows) && at == '\\');
    let trimmed = path.trim_end_matches(separator);
    trimmed.rsplit(separator).next().unwrap_or(trimmed)
}

/// Without the last dot and what follows it (`.replace(/\.[^.]+$/, "")`).
fn without_extension(name: &str) -> String {
    match name.rfind('.') {
        Some(at) if at + 1 < name.len() => name[..at].to_owned(),
        _ => name.to_owned(),
    }
}

/// The `<title>` of a page.
fn title_of(html: &str) -> Option<String> {
    static TITLE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| pattern(r"(?i-u:<title)[^>]*>([^<]+)(?i-u:</title>)"));
    TITLE.captures(html).map(|found| found[1].to_owned())
}

/// Writes a file only the person can read, in a thread that may wait for the disk.
async fn write_private(path: PathBuf, bytes: Vec<u8>) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(&path).and_then(|mut file| file.write_all(&bytes)).map_err(io_error)
    })
    .await
    .unwrap_or_else(|_| Err(Error::system("a write ended without an answer")))
}

/// Makes a folder only the person can enter.
async fn private_folder(path: PathBuf) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path).map_err(io_error)
    })
    .await
    .unwrap_or_else(|_| Err(Error::system("a folder was not made")))
}

/// Where the staged pages of runs are made.
fn stage_root(ws: &Workspace) -> PathBuf {
    ws.dir().join("scratch").join("claude-artifacts")
}

impl ClaudeArtifacts {
    /// The grants as they are kept: the entries that are valid, the key gone when none are.
    fn normalise(&self, state: &mut State) {
        let held = state.remove_key(KEY).unwrap_or(Value::Null);
        let mut grants = Map::new();
        if let Some(entries) = held.at("grants").as_object() {
            for (bot, entry) in entries {
                if bot.is_empty() || !entry.is_object() {
                    continue;
                }
                let at = entry
                    .at("grantedAt")
                    .as_f64()
                    .filter(|at| at.is_finite())
                    .map_or_else(|| Value::from((self.options.now)()), |_| entry.at("grantedAt").clone());
                grants.insert(bot.clone(), json!({ "grantedAt": at }));
            }
        }
        if !grants.is_empty() {
            *state.key_mut(KEY) = json!({ "grants": Value::Object(grants) });
        }
    }

    /// Whether the person gave this bot a standing grant.
    pub fn has_standing_grant(&self, ws: &Workspace, bot: &str) -> bool {
        !bot.is_empty() && ws.read().key(KEY).at("grants").as_object().is_some_and(|grants| grants.contains_key(bot))
    }

    /// The model for artifact runs.
    pub fn model(&self, ws: &Workspace) -> String {
        model_field(ws.read().settings().at("claudeArtifactModel")).unwrap_or_else(|_| DEFAULT_MODEL.to_owned())
    }

    /// Chooses the model. Anything but haiku, sonnet or opus is refused.
    pub fn set_model(&self, ws: &Arc<Workspace>, model: &Value) -> Result<String> {
        let validated = model_field(model)?;
        self.options.links.set_model(ws, &validated)?;
        Ok(validated)
    }

    /// Gives a bot a standing grant, or takes it away. An unknown bot is refused.
    pub async fn set_grant(&self, ws: &Arc<Workspace>, bot: &str, allowed: bool) -> Result<Value> {
        {
            let mut state = ws.write();
            let Some(known) = state.bot(bot).map(|known| known.id.clone()) else { return Err(Error::new("Unknown bot")) };
            let grants = &mut state.key_mut(KEY).object_mut("grants");
            if allowed {
                grants.put(&known, json!({ "grantedAt": (self.options.now)() }));
            } else {
                grants.remove(&known);
            }
            self.prune(&mut state);
        }
        self.status(ws, false).await
    }

    /// Takes a bot's standing grant away.
    pub async fn revoke_grant(&self, ws: &Arc<Workspace>, bot: &str) -> Result<Value> {
        if self.has_standing_grant(ws, bot) {
            let mut state = ws.write();
            state.key_mut(KEY).object_mut("grants").remove(bot);
            self.prune(&mut state);
        }
        self.status(ws, false).await
    }

    /// Leaves no empty key in the state: nothing is saved of a feature that holds nothing.
    fn prune(&self, state: &mut State) {
        let empty = state.key(KEY).at("grants").as_object().is_none_or(Map::is_empty);
        if empty {
            state.remove_key(KEY);
        }
    }

    /// Forgets the yes of one chat, or (without a chat) every yes and every grant.
    pub fn clear_grants(&self, ws: &Workspace, chat: Option<&str>) {
        self.approvals_cleared(&mut ws.write(), chat);
    }

    /// Forgets what was found of Claude Code (the provider changed), and what is still being found of the account it was.
    pub fn invalidate(&self) {
        let mut cache = self.cached.lock();
        cache.generation = cache.generation.wrapping_add(1);
        cache.entry = None;
    }

    /// What is known of Claude Code and its sign-in, asking when it is not known or `refresh`.
    pub async fn check_availability(&self, refresh: bool) -> Availability {
        if let Some(answer) = &self.options.availability {
            let mut refresh = refresh;
            for _ in 0..PROBE_ATTEMPTS {
                let generation = self.generation();
                let value = answer(refresh).await;
                if self.keep(generation, &value) {
                    return value;
                }
                refresh = true;
            }
            return Self::changed();
        }
        if !refresh && let Some(value) = self.fresh() {
            return value;
        }
        // One probe at a time: whoever waits for it finds its answer.
        let _alone = self.probing.lock().await;
        if !refresh && let Some(value) = self.fresh() {
            return value;
        }
        for _ in 0..PROBE_ATTEMPTS {
            let generation = self.generation();
            let value = probe(&*self.options.account).await;
            if self.keep(generation, &value) {
                return value;
            }
        }
        Self::changed()
    }

    fn generation(&self) -> u64 {
        self.cached.lock().generation
    }

    /// Keeps an answer, unless the account changed since `generation` began. An answer that is not kept is never given out either.
    fn keep(&self, generation: u64, value: &Availability) -> bool {
        let mut cache = self.cached.lock();
        if cache.generation != generation {
            return false;
        }
        cache.entry = Some(((self.options.now)(), value.clone()));
        true
    }

    /// What is said when the account changed again while it was asked again: nothing is offered, and nothing is kept.
    fn changed() -> Availability {
        Availability::no(true, "Claude Code changed while it was being checked. Try again.")
    }

    fn fresh(&self) -> Option<Availability> {
        self.cached.lock().entry.as_ref().filter(|(time, _)| (self.options.now)() - time < AVAILABILITY_CACHE_MS).map(|(_, value)| value.clone())
    }

    /// Whether artifacts can be used, from what is at hand, without asking. Used when a turn's tools are listed.
    pub fn is_available_sync(&self) -> bool {
        if let Some((_, value)) = self.cached.lock().entry.as_ref() {
            return value.available;
        }
        self.options.account.known_status().is_some_and(|status| crate::text::is_subscription_status(&status, self.options.account.metered()))
    }

    /// Refreshes what is known at the start of the host. An older answer is given at once and refreshed behind it.
    pub async fn prime_availability(&self) -> Availability {
        let kept = self.cached.lock().entry.clone();
        if let Some((time, value)) = kept {
            if (self.options.now)() - time >= AVAILABILITY_CACHE_MS
                && let Some(me) = self.me.upgrade()
            {
                tokio::spawn(async move {
                    me.check_availability(false).await;
                });
            }
            return value;
        }
        self.check_availability(false).await
    }

    /// The status the settings of both apps show.
    pub async fn status(&self, ws: &Arc<Workspace>, refresh: bool) -> Result<Value> {
        let available = self.check_availability(refresh).await;
        let mut grants: Vec<(String, String, Value)> = {
            let state = ws.read();
            let held = state.key(KEY).at("grants").as_object().cloned().unwrap_or_default();
            held.iter()
                .filter_map(|(id, entry)| {
                    state.bot(id).map(|bot| (id.clone(), if bot.name.is_empty() { id.clone() } else { bot.name.clone() }, entry.at("grantedAt").clone()))
                })
                .collect()
        };
        grants.sort_by(|a, b| locale_compare(&a.1, &b.1));
        let mut out = Map::new();
        out.put("available", available.available);
        out.put("installed", available.installed);
        out.put("signedIn", available.signed_in);
        out.put("subscription", available.subscription);
        for (key, value) in [("version", &available.version), ("account", &available.account), ("plan", &available.plan), ("reason", &available.reason)] {
            if let Some(value) = value.as_deref().filter(|value| !value.is_empty()) {
                out.put(key, value);
            }
        }
        out.put("model", self.model(ws));
        out.put("models", json!(MODELS));
        out.put("grants", Value::Array(grants.into_iter().map(|(id, name, at)| json!({ "botId": id, "botName": name, "grantedAt": at })).collect()));
        Ok(Value::Object(out))
    }

    /// The saved secrets a page is searched for: only while the vault is open, and not the short ones.
    fn vault_secrets(&self, ws: &Arc<Workspace>) -> Vec<String> {
        let found = match &self.options.secrets {
            Some(secrets) => secrets(ws),
            None if ws.vault().is_locked() => Vec::new(),
            None => ws.every_feature().iter().flat_map(|feature| feature.secrets()).collect(),
        };
        found.into_iter().filter(|secret| js::len(secret) >= MIN_SECRET_UNITS).collect()
    }

    /// The page from `{ html }` or `{ path }` (relative to the chat's folder, or absolute).
    async fn resolve_html(&self, args: &Value, folder: &Path) -> Result<(String, usize)> {
        if let Some(html) = text_of(args, "html").filter(|html| !js::trim(html).is_empty()) {
            let bytes = html.len();
            if bytes as u64 > MAX_HTML_BYTES {
                return Err(Error::new(format!(
                    "HTML is too large ({}). Keep artifacts under {}.",
                    format_bytes(bytes as f64),
                    format_bytes(MAX_HTML_BYTES as f64)
                )));
            }
            return Ok((html.to_owned(), bytes));
        }
        if let Some(path) = text_of(args, "path").filter(|path| !js::trim(path).is_empty()) {
            let target = resolve(&folder.to_string_lossy(), path);
            let Ok(meta) = tokio::fs::metadata(&target).await else { return Err(Error::new(format!("File not found: {path}"))) };
            if !meta.is_file() {
                return Err(Error::new(format!("Path is not a file: {path}")));
            }
            if meta.len() > MAX_HTML_BYTES {
                return Err(Error::new(format!(
                    "File is too large ({}). Keep artifacts under {}.",
                    format_bytes(meta.len() as f64),
                    format_bytes(MAX_HTML_BYTES as f64)
                )));
            }
            let content = String::from_utf8_lossy(&tokio::fs::read(&target).await.map_err(io_error)?).into_owned();
            if js::trim(&content).is_empty() {
                return Err(Error::new("The HTML file is empty."));
            }
            let bytes = content.len();
            return Ok((content, bytes));
        }
        Err(Error::new("Provide either html or path."))
    }

    /// Where the bot keeps what it makes for this chat.
    fn folder(&self, ws: &Arc<Workspace>, turn: &Turn) -> PathBuf {
        let state = ws.read();
        match state.chat(&turn.chat_id) {
            Some(chat) => ws.artifacts().folder(ws, &state, chat, &turn.speaking()),
            None => ws.dir().join("files").join(turn.speaking()),
        }
    }

    /// Whether the turn is unattended: a routine, a task, a panel refresh.
    fn is_unattended(turn: &Turn, state: &State) -> bool {
        turn.run(state, |run| {
            run.extra.at("scheduleId") != &Value::Null && run.extra.has("scheduleId")
                || run.panel_id.as_deref().is_some_and(|id| !id.is_empty())
                || run.task_id.as_deref().is_some_and(|id| !id.is_empty())
                || run.extra.text("trigger") == Some("scheduled")
        })
        .unwrap_or(false)
    }

    /// The approval policy before an upload: approvals set to Approve all or a standing grant, attended or not, or the person's yes once for this chat, or the person's yes now.
    async fn ensure_approved(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, what: &Pending<'_>, cancel: &CancellationToken) -> Result<()> {
        let (bot_name, unattended) = {
            let state = ws.read();
            (state.bot(&turn.speaking()).map(|bot| bot.name.clone()).unwrap_or_default(), Self::is_unattended(turn, &state))
        };
        if self.has_standing_grant(ws, &turn.speaking()) || bk_core::approval_mode::mode_approves(ws, turn) {
            return Ok(());
        }
        if unattended {
            return Err(Error::new(format!(
                "Publishing Claude artifacts from a routine or background run needs a standing grant for {bot_name}. Enable it in Settings › Tools and context › Claude artifacts (or click Always allow on an approval card in chat)."
            )));
        }
        if self.chat_approved.lock().contains(&turn.chat_id) {
            return Ok(());
        }
        let verb = if what.action == "update" { "Update" } else { "Publish" };
        let size = format_bytes(what.bytes as f64);
        let visibility = if what.action == "update" { "Private on claude.ai (verified before upload)" } else { "Private on claude.ai" };
        let mut lines = vec![
            format!("Title: {}", what.title),
            format!("Size: {size}"),
            if what.action == "update" {
                "Visibility: Private on claude.ai (target visibility is verified before upload; shared or unconfirmed artifacts are refused)".to_owned()
            } else {
                "Visibility: Private on claude.ai (only you can open it unless you share it from claude.ai)".to_owned()
            },
        ];
        if let Some(url) = what.url {
            lines.push(format!("Target: {url}"));
        }
        lines.push("Content leaves this computer to your claude.ai account.".to_owned());
        let mut view = Map::new();
        view.put("kind", "permission");
        view.put("artifactGrant", true);
        view.put("title", format!("{verb} Claude artifact “{}”", what.title));
        view.put("label", format!("{size} · {visibility}"));
        view.put("detail", lines.join("\n"));
        view.put("remember", format!("Claude artifacts for {bot_name}"));
        view.put("rememberScope", "bot");
        view.put("botName", bot_name.as_str());
        let reply = ws
            .asks
            .approval(
                ws,
                Asking { chat: turn.chat_id.clone(), bot: turn.speaking(), turn: Some(turn.clone()), view, cancel: cancel.clone(), ..Asking::default() },
            )
            .await;
        if turn.state().stopped || ws.is_closing() {
            return Err(Error::new(NOT_ACTIVE));
        }
        match reply.text("action") {
            Some("remember") => {
                ws.write().key_mut(KEY).object_mut("grants").put(&turn.speaking(), json!({ "grantedAt": (self.options.now)() }));
                self.chat_approved.lock().insert(turn.chat_id.clone());
                Ok(())
            }
            Some("approve") => {
                self.chat_approved.lock().insert(turn.chat_id.clone());
                Ok(())
            }
            _ => Err(Error::new("The person declined publishing this Claude artifact.")),
        }
    }

    /// Keeps a local copy of what was published, records it in the workspace and puts a card on the turn.
    async fn record_published(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, done: &Published<'_>) -> Result<(Option<String>, Value)> {
        let base = ws.dir().join("claude-artifacts");
        private_folder(base.clone()).await?;
        let named = if done.title.is_empty() { "claude-artifact" } else { done.title };
        let slug =
            Some(without_extension(&bk_methods::names::safe_name(named))).filter(|slug| !slug.is_empty()).unwrap_or_else(|| "claude-artifact".to_owned());
        let hash: String = Sha256::digest(done.url.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>().chars().take(10).collect();
        let local = base.join(format!("{slug}-{hash}.html"));
        write_private(local.clone(), done.html.as_bytes().to_vec()).await?;

        let time = (self.options.now)();
        let (message_index, project) = {
            let state = ws.read();
            let chat = state.chat(&turn.chat_id);
            (chat.map_or(0, |chat| chat.messages.len()), chat.and_then(|chat| chat.project_id.clone()))
        };
        let recorded = self.options.links.record(
            ws,
            &local,
            &Recorded { bot_id: turn.speaking(), chat_id: turn.chat_id.clone(), message_index, time, title: done.title.to_owned(), url: done.url.to_owned() },
        );
        // A project may be at its artifact limit: the chat keeps it recorded anyway.
        if let (Some(id), Some(project)) = (&recorded, project.as_deref().filter(|project| !project.is_empty())) {
            let _ = self.options.links.add_to_project(ws, project, id);
        }
        // The card makes a clickable chip in chat on desktop and phone. Unknown or shared is never called private.
        let mut card = Map::new();
        card.put("id", uuid());
        card.put("title", done.title);
        card.put("url", done.url);
        card.put("size", done.bytes as u64);
        card.put("action", done.action);
        card.put("time", time);
        if done.visibility == "private" {
            card.put("private", true);
        }
        let card = Value::Object(card);
        {
            let mut state = ws.write();
            let shown = card.clone();
            turn.change_run(&mut state, |run| {
                if let Value::Array(cards) = run.extra.entry(KEY).or_insert_with(|| Value::Array(Vec::new())) {
                    cards.push(shown);
                }
            });
        }
        Ok((recorded, card))
    }

    /// One run of Claude Code in a private folder of its own, after waiting its turn in the line of work.
    #[allow(clippy::too_many_arguments)]
    async fn execute_sub_run(&self, ws: &Arc<Workspace>, run: SubRun<'_>, cancel: &CancellationToken) -> Result<RunOutput> {
        let available = self.check_availability(false).await;
        if !available.available {
            return Err(Error::new(
                available.reason.filter(|reason| !reason.is_empty()).unwrap_or_else(|| "Claude artifacts aren't available on this computer.".to_owned()),
            ));
        }
        let env = build_artifact_env(&self.options.account.environment().await);
        let binary = match available.binary.filter(|binary| !binary.is_empty()) {
            Some(binary) => binary,
            None => self.options.account.locate().await?.filter(|binary| !binary.is_empty()).unwrap_or_else(|| "claude".to_owned()),
        };
        let write = run.action == "publish" || run.action == "update";
        let args = build_cli_args(&self.model(ws), write);
        let (title, icon, url) =
            (Value::String(run.title.to_owned()), Value::String(run.icon.to_owned()), run.url.map_or(Value::Null, |url| Value::String(url.to_owned())));
        let prompt = build_fixed_prompt(run.action, &Params { title: &title, icon: &icon, url: &url, limit: run.limit })?;

        // Waits for one of the places in the line, unless the turn or the host ends first.
        let _place = tokio::select! {
            place = self.slots.clone().acquire_owned() => place.map_err(|_| Error::new(NOT_ACTIVE))?,
            () = cancel.cancelled() => return Err(Error::new(NOT_ACTIVE)),
            () = self.stopped.cancelled() => return Err(Error::new(NOT_ACTIVE)),
            () = ws.closing().cancelled() => return Err(Error::new(NOT_ACTIVE)),
        };
        let _counted = Running::begin(&self.running);
        // The stage lives in the workspace's own scratch folder, private to the person, and is removed however the run ends (the guard
        // removes it when this function returns, errors, or its future is dropped).
        let scratch = stage_root(ws);
        private_folder(scratch.clone()).await?;
        let stage = tokio::task::spawn_blocking(move || tempfile::Builder::new().prefix("botkins-claude-artifact-").tempdir_in(scratch).map_err(io_error))
            .await
            .unwrap_or_else(|_| Err(Error::system("a folder was not made")))?;
        if write {
            write_private(stage.path().join("artifact.html"), run.html.unwrap_or_default().as_bytes().to_vec()).await?;
        }
        let ended = CancellationToken::new();
        let request = RunRequest {
            binary,
            args,
            env,
            cwd: stage.path().to_path_buf(),
            prompt,
            timeout_ms: self.options.timeout_ms,
            operation: Some(run.action.to_owned()),
            require_private_update: run.action == "update",
            expected_url: run.url.map(str::to_owned),
            cancel: ended.clone(),
        };
        let work = self.options.runner.run(request);
        tokio::pin!(work);
        // A stop, a host that closes or this feature stopping ends the program with its children, and the run reports it.
        let result = tokio::select! {
            result = &mut work => result,
            () = async { tokio::select! { () = cancel.cancelled() => {}, () = self.stopped.cancelled() => {}, () = ws.closing().cancelled() => {} } } => {
                ended.cancel();
                work.await
            }
        };
        drop(stage);
        result
    }

    /// Answers one use of the `claude_artifact` tool.
    pub async fn call(&self, ws: &Arc<Workspace>, args: &Value, turn: &Arc<Turn>, cancel: &CancellationToken) -> Result<Value> {
        if agent_origin_of(ws, turn) {
            return Err(Error::new("External agent requests cannot use Claude artifacts."));
        }
        if !turn_live(ws, turn) || ws.is_closing() {
            return Err(Error::new(NOT_ACTIVE));
        }
        let action = args.at("action").as_str().map_or_else(|| "publish".to_owned(), |action| js::trim(action).to_lowercase());
        if !["publish", "update", "list", "read"].contains(&action.as_str()) {
            return Err(Error::new("Choose action: publish, update, list, or read."));
        }

        if action == "list" {
            let run = SubRun { action: "list", html: None, title: "", icon: "", url: None, limit: args.at("limit") };
            let res = self.execute_sub_run(ws, run, cancel).await?;
            let results: Vec<&str> = res.tool_results.iter().map(String::as_str).collect();
            let items = parse_artifact_list(&results, res.final_result.as_ref().and_then(|result| result.at("result").as_str()));
            return Ok(json!({ "action": "list", "count": items.len(), "artifacts": items }));
        }

        if action == "read" {
            let url = validate_artifact_url(args.at("url"))?;
            let res =
                self.execute_sub_run(ws, SubRun { action: "read", html: None, title: "", icon: "", url: Some(&url), limit: &Value::Null }, cancel).await?;
            let results: Vec<&str> = res.tool_results.iter().map(String::as_str).collect();
            let Some(html) = parse_artifact_read_html(&results, res.final_result.as_ref().and_then(|result| result.at("result").as_str())) else {
                return Err(Error::new("Couldn't read that Claude artifact. Make sure it exists and your Claude login has access to it."));
            };
            let out_dir = self.folder(ws, turn).join("claude-artifacts");
            private_folder(out_dir.clone()).await?;
            let last = url.rsplit('/').next().unwrap_or_default();
            let id_part = if last.is_empty() { uuid().chars().take(8).collect() } else { last.to_owned() };
            let out_path = out_dir.join(format!("{}.html", bk_methods::names::safe_name(&id_part)));
            write_private(out_path.clone(), html.as_bytes().to_vec()).await?;
            let found = title_of(&html).filter(|title| !title.is_empty()).unwrap_or_else(|| id_part.clone());
            let title = sanitize_meta(&Value::String(found), 120);
            let mut out = Map::new();
            out.put("action", "read");
            out.put("url", url.as_str());
            out.put("title", title);
            out.put("path", out_path.to_string_lossy().into_owned());
            out.put("bytes", html.len() as u64);
            if args.truthy("anchors") {
                out.put("anchors", json!(extract_anchors(&Value::String(html.clone()))));
            }
            return Ok(Value::Object(out));
        }

        // publish or update
        let target = if action == "update" { Some(validate_artifact_url(args.at("url"))?) } else { None };
        let (html, bytes) = self.resolve_html(args, &self.folder(ws, turn)).await?;
        let page_title = title_of(&html);
        let raw_arg_title = string_arg(args, "title").unwrap_or_default();
        let filename = string_arg(args, "path").map(|path| without_extension(basename(&path))).unwrap_or_default();
        let raw_title = [raw_arg_title.as_str(), page_title.as_deref().unwrap_or(""), filename.as_str()]
            .into_iter()
            .find(|text| !text.is_empty())
            .unwrap_or("Untitled artifact")
            .to_owned();
        let title =
            Some(sanitize_meta(&Value::String(raw_title.clone()), 120)).filter(|title| !title.is_empty()).unwrap_or_else(|| "Untitled artifact".to_owned());
        let raw_icon = string_arg(args, "icon").unwrap_or_default();
        let icon = if action == "publish" { sanitize_icon(&Value::String(raw_icon.clone())) } else { String::new() };

        // Refuse before any approval, program or record if a secret is in the page or in what is told with it.
        let mut fields: Vec<(&str, &str)> = vec![("html", &html), ("title", &raw_title), ("sanitizedTitle", &title)];
        if !filename.is_empty() {
            fields.push(("filename", &filename));
        }
        if action == "publish" && !raw_icon.is_empty() {
            fields.push(("icon", &raw_icon));
            fields.push(("sanitizedIcon", &icon));
        }
        let vault = self.vault_secrets(ws);
        let vault: Vec<&str> = vault.iter().map(String::as_str).collect();
        let found = detect_outbound_secrets(&fields, &vault);
        if found.has_secret {
            let verb = if action == "update" { "update" } else { "publish" };
            let place =
                if found.fields.iter().any(|field| field == "html") && found.fields.len() == 1 { "the HTML" } else { "the artifact content or metadata" };
            return Err(Error::new(format!(
                "Refused to {verb}: {place} appears to contain a secret ({}). Remove secrets before publishing to claude.ai.",
                found.reasons.join(", ")
            )));
        }

        self.ensure_approved(ws, turn, &Pending { action: &action, title: &title, bytes, url: target.as_deref() }, cancel).await?;

        let res = self
            .execute_sub_run(ws, SubRun { action: &action, html: Some(&html), title: &title, icon: &icon, url: target.as_deref(), limit: &Value::Null }, cancel)
            .await?;
        let verb = if action == "update" { "update" } else { "publish" };
        if let Some(refusal) = &res.visibility_refusal {
            return Err(Error::new(refusal.clone()));
        }
        if !res.preflight_authorized {
            return Err(Error::new(format!("Refused to {verb}: pre-upload authorization did not occur before writing to claude.ai.")));
        }
        let tool_results = Value::Array(res.tool_results.iter().cloned().map(Value::String).collect());
        let published = parse_artifact_url(&tool_results)
            .or_else(|| res.final_result.as_ref().and_then(parse_artifact_url))
            .or_else(|| parse_artifact_url(&Value::Array(res.events.clone())));
        let Some(published) = published else {
            static HINT: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| pattern(r"(?i-u:not enabled|unavailable|denied|unauthorized|sign in)"));
            let joined = res.tool_results.join(" ");
            let hint = if !joined.is_empty() {
                joined
            } else if let Some(result) = res.final_result.as_ref().map(|event| event.at("result")).filter(|result| bk_base::json::truthy(result)) {
                js::string(result)
            } else {
                res.stderr.clone()
            };
            return Err(Error::new(if HINT.is_match(&hint) {
                "Artifacts aren't enabled for this Claude login."
            } else {
                "Artifacts aren't enabled for this Claude login (no claude.ai artifact URL was returned)."
            }));
        };
        if let Some(target) = target.as_deref().filter(|_| action == "update")
            && published != target
        {
            return Err(Error::new("Refused to update: returned artifact URL did not match the requested artifact."));
        }

        // Visibility is what was verified before the upload, never what was hoped.
        let results: Vec<&str> = res.tool_results.iter().map(String::as_str).collect();
        let reported = parse_publish_visibility_result(&results, res.final_result.as_ref().and_then(|result| result.at("result").as_str()));
        let before = res.update_visibility.as_deref();
        let visibility = if before == Some("shared") || reported == "shared" {
            "shared"
        } else if before == Some("private") {
            "private"
        } else {
            "unknown"
        };
        let (recorded, _card) =
            self.record_published(ws, turn, &Published { url: &published, title: &title, html: &html, bytes, action: &action, visibility }).await?;
        let note = match (visibility, action == "update") {
            ("private", true) => "Verified private on claude.ai. The person can share it from the page header on claude.ai.",
            ("private", false) => "Private on claude.ai by default. The person can share it from the page header on claude.ai.",
            ("shared", _) => "Shared on claude.ai. Sharing is managed in the page header on claude.ai.",
            _ => "Visibility on claude.ai could not be confirmed. Check sharing in the page header on claude.ai.",
        };
        let mut out = Map::new();
        out.put("action", action.as_str());
        out.put("url", published.as_str());
        out.put("title", title.as_str());
        out.put("bytes", bytes as u64);
        out.put("visibility", visibility);
        out.put("note", note);
        if let Some(id) = recorded {
            out.put("artifactId", id);
        }
        if args.truthy("anchors") {
            out.put("anchors", json!(extract_anchors(&Value::String(html))));
        }
        Ok(Value::Object(out))
    }

    /// Whether the tool is offered to this turn: the owner's turns, on a computer that can publish.
    fn offers(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
        self.asks_the_account(ws, turn) && self.is_available_sync()
    }

    /// Whether this turn may be offered artifacts, should the account have them.
    fn asks_the_account(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
        if agent_origin_of(ws, turn) {
            return false;
        }
        let state = ws.read();
        let Some(chat) = state.chat(&turn.chat_id) else { return false };
        let Some(panel) = turn.run(&state, |run| run.panel_id.as_deref().is_some_and(|id| !id.is_empty())) else { return false };
        !(panel || chat.extra.truthy("helper") || ws.people(&state).access(chat, &turn.sender).member)
    }

    /// The tool as the catalog of tools lists it, whatever the turn (the catalog is not a turn).
    pub fn catalog_tool(self: &Arc<Self>) -> Tool {
        let me = self.clone();
        Tool::new(
            "claude_artifact",
            "Use for a design, mockup, prototype, one-pager or dashboard the person wants as a shareable link; for a quick look in the app use side_pane_show/render_card. Publishes, updates, lists, or reads private Claude artifacts on claude.ai using the person's Claude subscription. Actions: publish {title, html | path, icon?}, update {url, html | path, title?}, list {limit?}, read {url}. Pass anchors: true to include HTML #id anchors. Artifacts are private by default (sharing is done in the claude.ai header); never include secrets.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["publish", "update", "list", "read"], "description": "Operation to perform (default: publish)." },
                    "title": { "type": "string", "description": "Title for publish (or optional updated title for update)." },
                    "html": { "type": "string", "description": "Self-contained HTML document to publish or update." },
                    "path": { "type": "string", "description": "Local path to an HTML file to publish or update (alternative to html)." },
                    "icon": { "type": "string", "description": "Optional short generic word for the browser-tab icon on first publish (e.g. chart, map, layout)." },
                    "url": { "type": "string", "description": "Existing https://claude.ai/artifact/... URL for update or read." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Maximum artifacts to return for list (default 25)." },
                    "anchors": { "type": "boolean", "description": "When true, also return HTML #id anchors found in the document." },
                },
                "additionalProperties": false,
            }),
            move |used| {
                let me = me.clone();
                async move {
                    let value = me.call(&used.ws, &used.args, &used.turn, &used.cancel).await?;
                    Ok(Answer::Text(value.to_string()))
                }
            },
        )
        .family("claudeArtifacts")
    }
}

/// What an upload is about, for the approval card.
struct Pending<'a> {
    action: &'a str,
    title: &'a str,
    bytes: usize,
    url: Option<&'a str>,
}

/// What was published, for the record.
struct Published<'a> {
    url: &'a str,
    title: &'a str,
    html: &'a str,
    bytes: usize,
    action: &'a str,
    visibility: &'a str,
}

/// One run of Claude Code to be made.
struct SubRun<'a> {
    action: &'a str,
    html: Option<&'a str>,
    title: &'a str,
    icon: &'a str,
    url: Option<&'a str>,
    limit: &'a Value,
}

/// Whether an outside agent made this turn or its run (`agentOriginOf`).
fn agent_origin_of(ws: &Workspace, turn: &Turn) -> bool {
    turn.sender.agent().is_some() || turn.run(&ws.read(), |run| bk_core::people::agent_origin(&run.extra).is_some()).unwrap_or(false)
}

/// Whether the turn is the one the chat is running, or a helper still working for it (`turnLive`).
fn turn_live(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    let live = {
        let state = turn.state();
        !state.stopped && !state.ended
    };
    if !live {
        return false;
    }
    if ws.active.get(&turn.chat_id).is_some_and(|held| Arc::ptr_eq(&held, turn)) {
        return true;
    }
    turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id))
}

/// The tools of the feature.
pub struct ArtifactTools(Arc<ClaudeArtifacts>);

impl ToolSource for ArtifactTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        if turn.state().more.yes("catalog") || self.0.offers(ws, turn) { vec![self.0.catalog_tool()] } else { Vec::new() }
    }

    /// An owner's turn finds out what the account has, or renews an old answer behind itself
    /// (`primeAvailability` in `openSession`).
    fn ready(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Option<BoxFuture<()>> {
        if !self.0.asks_the_account(ws, turn) {
            return None;
        }
        let me = self.0.clone();
        Some(Box::pin(async move {
            me.prime_availability().await;
        }))
    }
}

impl Feature for ClaudeArtifacts {
    fn approvals_cleared(&self, state: &mut State, chat: Option<&str>) {
        if let Some(id) = chat.filter(|chat| !chat.is_empty()) {
            self.chat_approved.lock().remove(id);
        } else {
            self.chat_approved.lock().clear();
            state.remove_key(KEY);
        }
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, _state: &mut State, chats: &[String]) {
        let mut approved = self.chat_approved.lock();
        for chat in chats {
            approved.remove(chat);
        }
    }

    fn migrate(&self, state: &mut State) {
        self.normalise(state);
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.stopped.cancel();
        self.chat_approved.lock().clear();
        let mut running = self.running.subscribe();
        Box::pin(async move {
            // The programs end with their groups; the host waits a few seconds for that.
            let _ = tokio::time::timeout(Duration::from_secs(8), running.wait_for(|count| *count == 0)).await;
        })
    }
}

impl ClaudeArtifacts {
    /// How many runs are under way.
    pub fn running(&self) -> usize {
        *self.running.borrow()
    }
}

/// Puts the feature in the host: its four calls, its tool, and the clean-up when the host stops.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, options: Options) -> Arc<ClaudeArtifacts> {
    let (running, _) = watch::channel(0);
    let feature = Arc::new_cyclic(|me| ClaudeArtifacts {
        slots: Arc::new(Semaphore::new(options.max_concurrency.max(1))),
        options,
        chat_approved: Mutex::new(HashSet::new()),
        cached: Mutex::new(Cache::default()),
        probing: tokio::sync::Mutex::new(()),
        stopped: CancellationToken::new(),
        running,
        me: me.clone(),
    });
    {
        let mut state = ws.write();
        feature.normalise(&mut state);
    }
    // No run is under way when the host starts: a stage left by one that was cut short (a crash) is not wanted by anyone.
    let _ = std::fs::remove_dir_all(stage_root(ws));
    ws.add_feature(feature.clone());
    registry.tools(Arc::new(ArtifactTools(feature.clone())));

    let me = feature.clone();
    registry.call("claudeArtifacts.status", move |call: Call| {
        let me = me.clone();
        async move { me.status(&call.ws, call.args.at(0) == &Value::Bool(true)).await }
    });
    let me = feature.clone();
    registry.call("claudeArtifacts.setModel", move |call: Call| {
        let me = me.clone();
        async move {
            me.set_model(&call.ws, call.args.at(0))?;
            me.status(&call.ws, false).await
        }
    });
    let me = feature.clone();
    registry.call("claudeArtifacts.setBotApproval", move |call: Call| {
        let me = me.clone();
        async move { me.set_grant(&call.ws, &call.args.string(0), call.args.at(1) == &Value::Bool(true)).await }
    });
    let me = feature.clone();
    registry.call("claudeArtifacts.revokeBotApproval", move |call: Call| {
        let me = me.clone();
        async move { me.revoke_grant(&call.ws, &call.args.string(0)).await }
    });
    feature
}
