//! Codex as an agent that runs a chat itself: the sign-ins the gateway can't use (an OpenAI API
//! key, Amazon Bedrock, Google Cloud, a provider of Codex's own configuration). Codex keeps the key
//! or the cloud sign-in and calls the service; Botkins never reads or handles either. A ChatGPT
//! plan stays on the gateway, unless Codex keeps its sign-in in the system's keychain.
// A failure carries its sentence, code and data: it is `bk_next`'s one error of every call.
#![allow(clippy::result_large_err)]

pub mod wire;

mod server;
mod session;

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime},
};

use async_trait::async_trait;
use bk_models::ReportedLimits;
use bk_next::{
    agents::{Agent, AgentSession, Desk},
    bridge::Bridge,
    failure::{Failure, Outcome},
};
use bk_plans::{
    files::{private_dir, write_atomic},
    provider::Provider,
    providers::codex::Codex as Plan,
    resolver::ProviderCli,
};
use bk_proto::session::Spec;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::{sync::watch, task::JoinSet, time::Instant};

use crate::{
    server::{Link, failed},
    session::hex_of,
    wire::text,
};

/// How long a thread stays loaded after its last turn, and how many idle ones may.
const KEEP_WARM: Duration = Duration::from_secs(30 * 60);
const MAX_WARM: usize = 6;
const LIST_WAIT: Duration = Duration::from_secs(15);
/// What a chat waits for Codex to say how it is signed in, when only the ChatGPT plan on the disk can answer it.
const PLAN_WAIT: Duration = Duration::from_secs(3);
/// How long the plan is then used without asking again.
const PLAN_KEPT: Duration = Duration::from_secs(5 * 60);

/// What a run of this agent is given.
pub struct Options {
    /// The person's Codex, as they chose it.
    pub cli: Arc<ProviderCli>,
    /// Codex's own folder, watched for a change of its sign-in.
    pub home: Option<PathBuf>,
    /// `<data>/codex`: which thread belongs to which chat.
    pub data_dir: Option<PathBuf>,
    /// Botkins' version, named to Codex.
    pub version: String,
}

/// How Codex is signed in, as far as this agent cares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SignIn {
    /// A ChatGPT plan: the gateway serves it.
    Plan,
    /// A ChatGPT plan that Codex keeps in the system's keychain, where only Codex reads it.
    Kept,
    /// Billed by use: `apiKey`, `amazonBedrock` or `gcp`.
    Metered(String),
    /// A provider of Codex's own configuration, which needs no sign-in.
    Own,
    Out,
}

impl SignIn {
    /// Whether Codex's own program answers for it.
    fn runs_here(&self) -> bool {
        matches!(self, Self::Kept | Self::Metered(_) | Self::Own)
    }
}

/// What a look at the sign-in finds: how Codex is signed in, None when it isn't installed, or why that can't be told.
type Looked = Outcome<Option<SignIn>>;

/// What the answer about the sign-in was true of.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Stamp {
    changes: u64,
    auth: Option<(SystemTime, u64)>,
    config: Option<(SystemTime, u64)>,
}

struct Warm {
    thread: String,
    signature: String,
    link: Weak<Link>,
    since: u64,
}

pub(crate) struct Shared {
    options: Options,
    changes: AtomicU64,
    link: tokio::sync::Mutex<Option<(Stamp, Arc<Link>)>>,
    known: Mutex<Option<(Stamp, SignIn)>>,
    asking: tokio::sync::Mutex<()>,
    /// The newest look at the sign-in, which whoever asks while it is under way waits for too.
    look: Mutex<Option<(Stamp, watch::Receiver<Option<Looked>>)>>,
    /// The looks that run, ended with the agent.
    looks: Mutex<JoinSet<()>>,
    /// Codex didn't say in time: until then the plan answers.
    passed_over: Mutex<Option<(Stamp, Instant)>>,
    pub(crate) store: Store,
    warm: Mutex<Vec<Warm>>,
    used: AtomicU64,
    bridge: Mutex<Weak<Bridge>>,
    /// Codex as the plans know it, for its list of models.
    lister: Plan,
    account_changed: Arc<dyn Fn() + Send + Sync>,
    heard: Arc<AtomicU64>,
}

/// Which thread each chat has: `{ [sessionId]: { ref, turns, through } }`, the file and the shape the
/// JavaScript host used, so its conversations go on.
pub(crate) struct Store {
    file: Option<PathBuf>,
    records: Mutex<Map<String, Value>>,
}

impl Store {
    fn new(file: Option<PathBuf>) -> Self {
        // A damaged file only costs the link to older conversations; they start afresh.
        let records = file.as_ref().and_then(|file| std::fs::read(file).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
        Self { file, records: Mutex::new(records) }
    }

    pub(crate) fn get(&self, id: &str) -> Option<Value> {
        self.records.lock().get(id).cloned()
    }

    pub(crate) fn set(&self, id: &str, record: Value) {
        let mut records = self.records.lock();
        records.insert(id.to_owned(), record);
        self.save(&records);
    }

    pub(crate) fn update(&self, id: &str, change: impl FnOnce(&mut Value)) {
        let mut records = self.records.lock();
        if let Some(record) = records.get_mut(id) {
            change(record);
            self.save(&records);
        }
    }

    pub(crate) fn delete(&self, id: &str) {
        let mut records = self.records.lock();
        if records.shift_remove(id).is_some() {
            self.save(&records);
        }
    }

    fn save(&self, records: &Map<String, Value>) {
        let Some(file) = &self.file else { return };
        let write = || -> std::io::Result<()> {
            if let Some(folder) = file.parent() {
                std::fs::create_dir_all(folder)?;
            }
            let part = file.with_extension("json.tmp");
            let mut open = std::fs::OpenOptions::new();
            open.write(true).create(true).truncate(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
            std::io::Write::write_all(&mut open.open(&part)?, &serde_json::to_vec(records)?)?;
            std::fs::rename(&part, file)
        };
        if let Err(error) = write() {
            tracing::warn!("could not keep which Codex conversation a chat has: {error}");
        }
    }
}

fn stamp_of(file: &Path) -> Option<(SystemTime, u64)> {
    std::fs::metadata(file).ok().and_then(|found| Some((found.modified().ok()?, found.len())))
}

/// What Codex's configuration names when something else than the sign-in in `auth.json` may answer.
const ELSEWHERE: [&str; 5] = ["model_provider", "profile", "preferred_auth_method", "forced_login_method", "cli_auth_credentials_store"];

/// Whether Codex's files speak of the ChatGPT sign-in alone. In doubt it says no, and Codex is waited for.
fn only_plan(home: &Path) -> bool {
    let auth = std::fs::read(home.join("auth.json")).ok().and_then(|raw| serde_json::from_slice::<Value>(&raw).ok()).unwrap_or_default();
    let plan = text(&auth, "auth_mode").map_or(auth["OPENAI_API_KEY"].is_null(), |mode| mode == "chatgpt");
    // What a company sets for a whole computer is in a folder of the system.
    let system = if cfg!(windows) { std::env::var_os("ProgramData").map(|data| Path::new(&data).join("OpenAI/Codex")) } else { Some("/etc/codex".into()) };
    let folders = [Some(home.to_owned()), system];
    let mut files = folders.iter().flatten().flat_map(|folder| ["config.toml", "managed_config.toml"].map(|name| folder.join(name)));
    plan && files.all(|file| match std::fs::read_to_string(file) {
        Ok(config) => !config.lines().any(|line| !line.trim_start().starts_with('#') && ELSEWHERE.iter().any(|key| line.contains(key))),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    })
}

/// The provider a choice of model is of. A choice from before may name its connection only.
fn owner(model: &Map<String, Value>) -> &str {
    let named = |key: &str| model.get(key).and_then(Value::as_str).map(str::trim).filter(|named| !named.is_empty());
    let found = named("provider").or_else(|| named("source")).unwrap_or_default();
    match found.strip_prefix("botkins-").unwrap_or(found) {
        "chatgpt" => "codex",
        other => other,
    }
}

impl Shared {
    fn stamp(&self) -> Stamp {
        let home = self.options.home.as_ref();
        Stamp {
            changes: self.changes.load(Ordering::SeqCst) + self.heard.load(Ordering::SeqCst),
            // Only when the files changed, never what is in them.
            auth: home.and_then(|home| stamp_of(&home.join("auth.json"))),
            config: home.and_then(|home| stamp_of(&home.join("config.toml"))),
        }
    }

    /// The running app server. One from before a change of the sign-in is let go once nothing uses it.
    pub(crate) async fn link(&self) -> Outcome<Arc<Link>> {
        let stamp = {
            // What Codex itself says of its account re-reads the sign-in, but needs no new program.
            let mut stamp = self.stamp();
            stamp.changes = self.changes.load(Ordering::SeqCst);
            stamp
        };
        let mut held = self.link.lock().await;
        if let Some((at, link)) = held.as_ref() {
            if !link.rpc.is_closed() && *at == stamp {
                return Ok(link.clone());
            }
            let old = link.clone();
            tokio::spawn(async move {
                while old.busy() && !old.rpc.is_closed() {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                old.rpc.close().await;
            });
            *held = None;
        }
        let link = Link::start(&self.options.cli, self.options.home.as_deref(), &self.options.version, Arc::downgrade(&self.account_changed)).await?;
        *held = Some((stamp, link.clone()));
        Ok(link)
    }

    /// How Codex is signed in: kept until the sign-in changes.
    ///
    /// Where the ChatGPT plan on the disk is all there is, it can answer a chat without Codex, so a program that hangs isn't waited for long.
    /// The look goes on, and what it finds counts from the next chat on.
    async fn sign_in(self: &Arc<Self>) -> Looked {
        let stamp = self.stamp();
        if let Some(sign_in) = self.known(stamp) {
            return Ok(Some(sign_in));
        }
        let plan = self.plan_answers(stamp);
        if plan && self.passed_over.lock().is_some_and(|(at, until)| at == stamp && Instant::now() < until) {
            return Ok(Some(SignIn::Plan));
        }
        let mut look = self.look(stamp);
        let answer = async move {
            let told = look.wait_for(Option::is_some).await.ok().and_then(|told| told.clone());
            told.unwrap_or_else(|| Err(Failure::new("Botkins stopped asking Codex.")))
        };
        if !plan {
            return answer.await;
        }
        tokio::time::timeout(PLAN_WAIT, answer).await.unwrap_or_else(|_| {
            tracing::warn!("Codex didn't say in time how it is signed in: the ChatGPT plan answers for now.");
            *self.passed_over.lock() = Some((stamp, Instant::now() + PLAN_KEPT));
            Ok(Some(SignIn::Plan))
        })
    }

    fn known(&self, stamp: Stamp) -> Option<SignIn> {
        self.known.lock().as_ref().filter(|(at, _)| *at == stamp).map(|(_, sign_in)| sign_in.clone())
    }

    /// Joins the look under way for these files, or starts one. It runs on its own, so that one who gives up
    /// neither ends it nor leaves its program behind.
    fn look(self: &Arc<Self>, stamp: Stamp) -> watch::Receiver<Option<Looked>> {
        let mut newest = self.look.lock();
        // Unchanged and not closed: nothing told yet.
        if let Some((at, answer)) = newest.as_ref()
            && *at == stamp
            && answer.has_changed().is_ok_and(|told| !told)
        {
            return answer.clone();
        }
        let (tell, answer) = watch::channel(None);
        let shared = self.clone();
        let mut looks = self.looks.lock();
        while looks.try_join_next().is_some() {}
        looks.spawn(async move {
            let _ = tell.send(Some(shared.ask_codex().await));
        });
        *newest = Some((stamp, answer.clone()));
        answer
    }

    /// Asks Codex, one look at a time. Only a good answer is kept.
    async fn ask_codex(&self) -> Looked {
        let _one = self.asking.lock().await;
        let stamp = self.stamp();
        if let Some(sign_in) = self.known(stamp) {
            return Ok(Some(sign_in));
        }
        if self.options.cli.locate().await.map_err(|error| Failure::new(error.message()))?.is_none() {
            return Ok(None);
        }
        let link = self.link().await?;
        let read = link.request("account/read", json!({"refreshToken": false}), Duration::from_secs(20)).await.map_err(failed)?;
        let sign_in = match text(&read["account"], "type") {
            Some("chatgpt") if self.plan_on_disk() => SignIn::Plan,
            Some("chatgpt") => SignIn::Kept,
            Some(kind) => SignIn::Metered(kind.to_owned()),
            None if read["requiresOpenaiAuth"] == true => SignIn::Out,
            // A provider of its own in the configuration beside a ChatGPT plan: the plan has answered these chats so far.
            None if self.plan_on_disk() => SignIn::Plan,
            None => SignIn::Own,
        };
        self.keep_answer(&sign_in, stamp);
        // Nothing here will talk to Codex for this sign-in, so its program isn't left running.
        if matches!(sign_in, SignIn::Plan | SignIn::Out) {
            let mut held = self.link.lock().await;
            if held.as_ref().is_some_and(|(_, held)| !held.busy())
                && let Some((_, link)) = held.take()
            {
                link.rpc.close().await;
            }
        }
        let before = self.known.lock().replace((stamp, sign_in.clone()));
        if before.is_some_and(|(_, before)| before != sign_in) {
            self.lister.stop().await;
        }
        Ok(Some(sign_in))
    }

    /// Whether the ChatGPT route has what it needs, as the gateway looks for it.
    fn plan_on_disk(&self) -> bool {
        self.options.home.as_ref().is_some_and(|home| bk_gateway::chatgpt::sign_in(home).is_ok())
    }

    /// Whether the plan may answer before Codex said how it is signed in. An old ChatGPT sign-in can lie beside an API key, Amazon Bedrock
    /// or Google Cloud, and what is paid for there must not go to the plan because Codex is slow.
    fn plan_answers(&self, stamp: Stamp) -> bool {
        // What Codex said last: since this start, else what was kept of it.
        let since_start = self.known.lock().as_ref().map(|(_, last)| last.runs_here());
        !since_start.unwrap_or_else(|| self.was_elsewhere(stamp)) && self.files_say_plan()
    }

    /// Whether Codex's files speak of the ChatGPT plan alone. Codex can still be signed in another way that only it can read.
    fn files_say_plan(&self) -> bool {
        self.plan_on_disk() && self.options.home.as_deref().is_some_and(only_plan)
    }

    /// Where it is kept across restarts that Codex, last asked, was signed in otherwise than its files say.
    fn elsewhere_file(&self) -> Option<PathBuf> {
        self.options.data_dir.as_ref().map(|folder| folder.join("last-sign-in"))
    }

    /// What the file says for this folder of Codex and this sign-in file. A new sign-in or another folder makes another line, so an old
    /// answer counts for neither. Nothing of the sign-in is in it: the line names a hash of the folder's path and of the file's time and length.
    fn elsewhere_line(&self, stamp: Stamp) -> Option<String> {
        let mut of = Sha256::new();
        of.update(self.options.home.as_ref()?.as_os_str().as_encoded_bytes());
        let (changed, length) = stamp.auth?;
        of.update(changed.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_nanos().to_le_bytes());
        of.update(length.to_le_bytes());
        Some(format!("1 elsewhere {}", hex_of(of.finalize().as_slice())))
    }

    /// Whether Codex said so before this start. A file that is missing, damaged or from another version says nothing.
    fn was_elsewhere(&self, stamp: Stamp) -> bool {
        let kept = self.elsewhere_file().and_then(|file| std::fs::read_to_string(file).ok());
        kept.is_some() && kept == self.elsewhere_line(stamp)
    }

    /// Keeps it for the next start, only where the files can't tell. After any other answer nothing is kept.
    fn keep_answer(&self, sign_in: &SignIn, stamp: Stamp) {
        let Some(file) = self.elsewhere_file() else { return };
        let line = if sign_in.runs_here() && self.files_say_plan() { self.elsewhere_line(stamp) } else { None };
        let kept = match (&line, file.parent()) {
            (Some(_), _) if self.was_elsewhere(stamp) => Ok(()),
            (Some(line), Some(folder)) => private_dir(folder).map_err(bk_base::Error::from).and_then(|()| write_atomic(&file, line.as_bytes())),
            _ => match std::fs::remove_file(&file) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
                _ => Ok(()),
            },
        };
        if let Err(error) = kept {
            tracing::warn!("could not keep how Codex was signed in: {error}");
        }
    }

    /// The window Codex said a model has: the only place it is said for a model outside its catalog.
    pub(crate) fn note_window(&self, model: &str, window: u64) {
        let file = self.options.data_dir.as_ref().map(|folder| folder.join("model-limits.json"));
        ReportedLimits::new(file).note(model, &json!({"contextWindow": window}));
    }

    /// A chat takes its thread up again. One loaded with other settings is unloaded first.
    pub(crate) async fn take_up(&self, thread: &str, signature: &str) {
        let found = {
            let mut warm = self.warm.lock();
            warm.iter().position(|entry| entry.thread == thread).map(|at| warm.remove(at))
        };
        if let Some(entry) = found
            && entry.signature != signature
            && let Some(link) = entry.link.upgrade()
        {
            link.unload(thread).await;
        }
    }

    /// Keeps an idle thread loaded for a while, so the next message starts at once.
    pub(crate) fn keep(self: &Arc<Self>, thread: &str, signature: &str, link: &Arc<Link>) {
        let since = self.used.fetch_add(1, Ordering::SeqCst);
        let over = {
            let mut warm = self.warm.lock();
            warm.retain(|entry| entry.thread != thread);
            warm.push(Warm { thread: thread.to_owned(), signature: signature.to_owned(), link: Arc::downgrade(link), since });
            (warm.len() > MAX_WARM).then(|| warm.remove(0))
        };
        if let Some(old) = over {
            unload(old);
        }
        let shared = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep(KEEP_WARM).await;
            let Some(shared) = shared.upgrade() else { return };
            let found = {
                let mut warm = shared.warm.lock();
                warm.iter().position(|entry| entry.since == since).map(|at| warm.remove(at))
            };
            if let Some(old) = found {
                unload(old);
            }
        });
    }
}

fn unload(entry: Warm) {
    if let Some(link) = entry.link.upgrade() {
        tokio::spawn(async move { link.unload(&entry.thread).await });
    }
}

/// Codex's own program as an agent of the harness.
pub struct CodexAgent(Arc<Shared>);

impl CodexAgent {
    pub fn new(options: Options) -> Self {
        let store = Store::new(options.data_dir.as_ref().map(|folder| folder.join("sessions.json")));
        let heard = Arc::new(AtomicU64::new(0));
        let lister = Plan::new(options.cli.clone(), options.home.clone(), options.data_dir.clone(), &options.version);
        let counted = heard.clone();
        Self(Arc::new(Shared {
            options,
            changes: AtomicU64::new(0),
            link: tokio::sync::Mutex::new(None),
            known: Mutex::new(None),
            asking: tokio::sync::Mutex::new(()),
            look: Mutex::new(None),
            looks: Mutex::default(),
            passed_over: Mutex::new(None),
            store,
            warm: Mutex::default(),
            used: AtomicU64::new(0),
            bridge: Mutex::new(Weak::new()),
            lister,
            account_changed: Arc::new(move || {
                counted.fetch_add(1, Ordering::SeqCst);
            }),
            heard,
        }))
    }
}

#[async_trait]
impl Agent for CodexAgent {
    fn id(&self) -> &str {
        "codex"
    }

    async fn runs(&self, model: &Map<String, Value>) -> bool {
        if owner(model) != "codex" {
            return false;
        }
        match self.0.sign_in().await {
            Ok(sign_in) => sign_in.is_some_and(|sign_in| sign_in.runs_here()),
            // It can't be read: a plan that is there still works; anything else is answered here, so
            // the turn says what is wrong rather than asking for a ChatGPT sign-in.
            Err(error) => {
                tracing::warn!("Codex's sign-in couldn't be read: {}", error.message);
                !self.0.plan_on_disk()
            }
        }
    }

    async fn models(&self) -> Option<Vec<Value>> {
        // Every provider's list waits for this one, so a Codex that is stuck isn't waited for long.
        let listed = tokio::time::timeout(LIST_WAIT, async {
            if !matches!(self.0.sign_in().await, Ok(Some(sign_in)) if sign_in.runs_here()) {
                return None;
            }
            self.0.lister.models().await.map_err(|error| tracing::warn!("Codex's models couldn't be read: {error}")).ok()
        })
        .await
        .ok()??;
        let named = |mut model: Value| {
            model["providerName"] = json!("ChatGPT");
            model["source"] = json!("chatgpt");
            model
        };
        Some(listed.into_iter().map(named).collect())
    }

    async fn open(&self, spec: Spec, desk: Desk) -> Outcome<Arc<dyn AgentSession>> {
        let sign_in = match self.0.sign_in().await {
            Ok(Some(sign_in)) => sign_in,
            Ok(None) => return Err(Failure::new("The Codex CLI isn't installed. Install it from https://developers.openai.com/codex/cli and try again.")),
            Err(error) => return Err(Failure::new(format!("Botkins couldn't read how Codex is signed in: {}", error.message))),
        };
        *self.0.bridge.lock() = Arc::downgrade(&desk.bridge);
        let session: Arc<dyn AgentSession> = session::Session::new(self.0.clone(), desk, spec, &sign_in);
        Ok(session)
    }

    async fn delete(&self, id: &str) {
        if let Some(bridge) = self.0.bridge.lock().upgrade() {
            bridge.forget(&format!("codex:{id}"));
        }
        let Some(record) = self.0.store.get(id) else { return };
        self.0.store.delete(id);
        // A program that isn't running isn't started for this.
        let link = self.0.link.lock().await.as_ref().map(|(_, link)| link.clone()).filter(|link| !link.rpc.is_closed());
        if let (Some(link), Some(thread)) = (link, text(&record, "ref")) {
            link.unload(thread).await;
            let params = json!({"threadId": thread});
            if link.request("thread/delete", params.clone(), Duration::from_secs(20)).await.is_err() {
                let _ = link.request("thread/archive", params, Duration::from_secs(20)).await;
            }
        }
    }

    /// Codex forks through a turn, so the copy runs through the one before where it stops.
    async fn fork(&self, id: &str, to_event: Option<&str>) -> Outcome<Option<String>> {
        let Some(record) = self.0.store.get(id) else { return Ok(None) };
        let Some(thread) = text(&record, "ref") else { return Ok(None) };
        let mut turns = record["turns"].as_array().cloned().unwrap_or_default();
        let mut body = json!({"threadId": thread, "excludeTurns": true});
        if let Some(event) = to_event.filter(|event| !event.is_empty()) {
            let Some(at) = turns.iter().position(|turn| turn == event).filter(|at| *at > 0) else { return Ok(None) };
            body["lastTurnId"] = turns[at - 1].clone();
            turns.truncate(at);
        }
        let link = self.0.link().await?;
        let answer = link.request("thread/fork", body, Duration::from_secs(60)).await.map_err(failed)?;
        let copy = text(&answer["thread"], "id").ok_or_else(|| Failure::new("Codex didn't copy the conversation."))?.to_owned();
        // Loaded without Botkins' tools or the bot's instructions: let go, so its first turn loads it with them.
        link.unload(&copy).await;
        let new = bk_base::uuid();
        self.0.store.set(&new, json!({"ref": copy, "turns": turns}));
        Ok(Some(new))
    }

    fn changed(&self) {
        self.0.changes.fetch_add(1, Ordering::SeqCst);
    }

    async fn stop(&self) {
        // A look under way ends first, and with it the program it was starting.
        let mut looks = std::mem::take(&mut *self.0.looks.lock());
        looks.shutdown().await;
        let link = self.0.link.lock().await.take();
        self.0.warm.lock().clear();
        self.0.lister.stop().await;
        if let Some((_, link)) = link {
            link.rpc.close().await;
        }
    }
}
