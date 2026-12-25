//! The leases: one admission transaction per launch, shared by every process that launches (`compute/host.mjs`).
//!
//! The database lives beside the workspace, never in a checkout or the home folder. Each job is a
//! row of JSON that the JavaScript host wrote or can read: the names of its fields are the format.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio_util::sync::CancellationToken;

use crate::{
    launch::Helper,
    runner::{Command, Job, classify},
    system::{self, Identity, Sample, same_process},
    verify::Verification,
};

/// One row of the `calls` table: rowid, token hash, signature hash, tool, background.
type CallRow = (i64, Option<String>, Option<String>, Option<String>, i64);

/// A job is quiet this long before its owner is looked for.
const STALE: i64 = 30_000;
const HEAVY: [&str; 3] = ["test", "build", "install"];

/// `key`: what is kept of a name or an id, so the ledger never holds a path, a chat or a bot as written.
pub fn key(value: &str) -> Option<String> {
    if value.is_empty() {
        return None;
    }
    let digest = Sha256::digest(value.as_bytes());
    Some(digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>()[..20].to_owned())
}

fn key_value(value: Option<&str>) -> Value {
    value.and_then(key).map_or(Value::Null, Value::String)
}

fn terminal(job: &Map) -> bool {
    matches!(job.text("state"), Some("finished" | "cleanup uncertain"))
}

fn active(job: &Map) -> bool {
    !terminal(job) && job.text("state") != Some("queued")
}

/// How many workers the computer can spare for heavy work now.
pub fn capacity(sample: &Sample) -> usize {
    let spare = (sample.cores - 1.0).max(1.0);
    let demand = sample.runnable.or(sample.load1).unwrap_or(0.0);
    let factor = [1.0, demand / sample.cores, 1.0 + sample.pressure.unwrap_or(0.0) / 35.0, sample.lag.unwrap_or(0.0) / 60.0]
        .into_iter()
        .fold(f64::NAN, |a, b| if a.is_nan() || b > a { b } else { a });
    (spare / factor).floor().max(1.0) as usize
}

/// The next job to run: first-in first-out, except that another owner than the last one goes first,
/// and a person's interactive work before the rest. Age beats all of it after `STALE`, even under a
/// continuous stream of interactive work.
pub fn select<'a>(rows: &'a [Map], now: i64, last: Option<&str>) -> Option<&'a Map> {
    let mut queue: Vec<&Map> = rows
        .iter()
        .filter(|job| job.text("state") == Some("queued") && !job.truthy("cancel") && HEAVY.contains(&job.text("kind").unwrap_or_default()))
        .collect();
    let created = |job: &Map| job.whole("created").unwrap_or(0);
    let score = |job: &Map| -> i64 {
        if now - created(job) >= STALE { 0 } else { 1 + if last.is_some() && job.text("owner") == last { 2 } else { 0 } + i64::from(!job.yes("interactive")) }
    };
    queue.sort_by(|a, b| score(a).cmp(&score(b)).then(created(a).cmp(&created(b))));
    queue.first().copied()
}

/// What a lease is asked for, with the ids of the chat it is for as the engine knows them.
#[derive(Clone, Debug, Default)]
pub struct Request {
    /// "test", "build" or "install" are heavy and wait their turn; anything else gets a lease at once.
    pub kind: String,
    /// The concurrency the command itself asked for.
    pub requested: Option<u64>,
    pub project: Option<String>,
    pub bot: Option<String>,
    pub chat: Option<String>,
    pub run: Option<String>,
    pub tool: Option<String>,
    pub cwd: Option<String>,
    /// The ids the engine's shell was handed, already hashed (`BOTKINS_EXEC_OWNER`).
    pub refs: Option<Map>,
    pub token: Option<String>,
    /// What `note` kept of the call this command is: `{ tool, background }`.
    pub claim: Option<Claimed>,
    pub interactive: bool,
    pub background: bool,
    /// Takes every core, when nothing else is running: a shell that no hook can limit.
    pub exclusive: bool,
}

/// A call that the engine announced before its shell ran.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Claimed {
    pub tool: String,
    pub background: bool,
}

impl Request {
    /// A request for a command, kinded as `classify` finds.
    pub fn for_command(command: &Command) -> Self {
        let Job { kind, requested } = classify(command);
        Self { kind: kind.to_owned(), requested, ..Self::default() }
    }

    fn reference(&self, name: &str, own: Option<&String>) -> Value {
        if let Some(given) = self
            .refs
            .as_ref()
            .and_then(|refs| refs.text(name))
            .filter(|given| given.len() == 20 && given.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        {
            return json!(given);
        }
        key_value(own.map(String::as_str))
    }
}

/// How the computer is measured, and the helper programs that supervise a command.
#[derive(Clone)]
pub struct Options {
    pub sample: Arc<dyn Fn() -> Sample + Send + Sync>,
    pub mode: String,
    pub helper: Helper,
}

impl Default for Options {
    fn default() -> Self {
        Self { sample: Arc::new(system::load), mode: "Process supervision".into(), helper: Helper::default() }
    }
}

/// A change to a job: a field given a value, or taken away (the JavaScript's `undefined`).
pub type Patch = Vec<(&'static str, Option<Value>)>;

/// The set of leases of one data folder.
pub struct Compute {
    dir: PathBuf,
    mode: String,
    sample: Arc<dyn Fn() -> Sample + Send + Sync>,
    pub(crate) helper: Helper,
    db: Mutex<Option<Connection>>,
    users: AtomicUsize,
    closing: AtomicBool,
    identity: tokio::sync::OnceCell<Option<Identity>>,
    /// Syntax checks of captured text, shared while they are the same.
    pub verification: Verification,
}

/// A place in line, granted: its worker count, and what ends it.
pub struct Lease {
    host: Arc<Compute>,
    pub id: String,
    pub workers: u64,
    pub background: bool,
}

impl Lease {
    /// Changes the job, unless it has ended.
    pub fn update(&self, patch: Patch) -> Option<Map> {
        self.host.update(&self.id, patch)
    }

    /// Ends the job, as one whose processes are known to be gone, or not.
    pub fn finish(&self, uncertain: bool) {
        self.update(vec![
            ("state", Some(json!(if uncertain { "cleanup uncertain" } else { "finished" }))),
            ("ended", Some(json!(now_ms()))),
            ("reason", Some(Value::Null)),
            ("descendantsSeen", Some(json!([]))),
        ]);
    }

    /// Whether the run or the session of the job was stopped, in any process.
    pub fn cancelled(&self) -> bool {
        self.host.read(&self.id).is_some_and(|job| job.truthy("cancel"))
    }
}

impl Compute {
    /// Opens the leases of a data folder, making them if they are not there.
    pub fn open(dir: impl Into<PathBuf>, options: Options) -> Result<Arc<Self>> {
        let dir = dir.into();
        let root = dir.join("compute");
        make_private(&root)?;
        let db = Connection::open(root.join("leases.sqlite")).map_err(system_error)?;
        db.execute_batch(
            "PRAGMA busy_timeout=250; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
             CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, terminal INTEGER, data TEXT);
             CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE IF NOT EXISTS stopped (key TEXT PRIMARY KEY, created INTEGER);
             CREATE TABLE IF NOT EXISTS calls (token TEXT, tool TEXT, signature TEXT, background INTEGER, created INTEGER);",
        )
        .map_err(system_error)?;
        Ok(Arc::new_cyclic(|me| Self {
            dir,
            mode: options.mode,
            sample: options.sample,
            helper: options.helper,
            db: Mutex::new(Some(db)),
            users: AtomicUsize::new(0),
            closing: AtomicBool::new(false),
            identity: tokio::sync::OnceCell::new(),
            verification: Verification::new(crate::supervise::syntax_check(me.clone())),
        }))
    }

    /// The data folder.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The environment of a provider's program that picks its own shell, with the developer tools going
    /// through the queue.
    pub fn provider_environment(&self, env: &crate::runner::Env) -> crate::runner::Env {
        crate::launch::provider_environment(&self.helper, &self.dir, env)
    }

    /// The shell the engine is given as `$SHELL`: a launcher named as `shell` is, which supervises
    /// every command the engine runs through it. `path` is where a shell is looked for when `shell` is empty.
    pub fn shell_launcher(&self, shell: Option<&str>, path: &str) -> Result<std::path::PathBuf> {
        crate::launch::shell_launcher(&self.helper, &self.dir, shell, path)
    }

    /// Holds the database through cleanup, even if the workspace has already closed.
    pub fn retain(&self) {
        self.users.fetch_add(1, Ordering::SeqCst);
    }

    pub fn release(&self) {
        if self.users.fetch_sub(1, Ordering::SeqCst) == 1 && self.closing.load(Ordering::SeqCst) {
            self.close();
        }
    }

    /// Closes the database once nothing holds it.
    pub fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
        if self.users.load(Ordering::SeqCst) == 0 {
            self.db.lock().take();
        }
    }

    fn with<T>(&self, work: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T> {
        let guard = self.db.lock();
        let db = guard.as_ref().ok_or_else(|| Error::system("The leases are closed."))?;
        work(db).map_err(system_error)
    }

    fn atomic<T>(&self, work: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let guard = self.db.lock();
        let db = guard.as_ref().ok_or_else(|| Error::system("The leases are closed."))?;
        db.execute_batch("BEGIN IMMEDIATE").map_err(system_error)?;
        match work(db) {
            Ok(done) => {
                db.execute_batch("COMMIT").map_err(system_error)?;
                Ok(done)
            }
            Err(error) => {
                let _ = db.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    fn get(&self, name: &str) -> Option<String> {
        self.with(|db| db.query_row("SELECT value FROM settings WHERE name=?", [name], |row| row.get(0)).optional()).ok().flatten()
    }

    fn set(db: &Connection, name: &str, value: &str) -> rusqlite::Result<()> {
        db.execute("INSERT OR REPLACE INTO settings VALUES(?,?)", params![name, value]).map(drop)
    }

    /// Says that a turn is being worked on: heavy work leaves it room. Never interrupts the turn.
    pub fn pressure(&self, busy: bool) {
        let _ = self.with(|db| Self::set(db, "busy", &if busy { now_ms() } else { 0 }.to_string()));
    }

    /// The computer's load now, as the leases are sized by it.
    pub fn metrics(&self) -> Sample {
        let mut sample = (self.sample)();
        let busy = self.get("busy").map_or(f64::NAN, |value| js::parse_number(&value));
        if (now_ms() as f64) - busy < 3000.0 {
            sample.lag = Some(150.0);
        }
        sample
    }

    fn write(db: &Connection, row: &Map) -> rusqlite::Result<()> {
        let done = terminal(row);
        db.execute(
            "INSERT OR REPLACE INTO jobs VALUES(?,?,?)",
            params![row.text("id").unwrap_or_default(), i64::from(done), js::stringify(&Value::Object(row.clone()))],
        )?;
        if done {
            db.execute_batch("DELETE FROM jobs WHERE rowid IN (SELECT rowid FROM jobs WHERE terminal=1 ORDER BY rowid DESC LIMIT -1 OFFSET 64)")?;
        }
        Ok(())
    }

    fn read_in(db: &Connection, id: &str) -> rusqlite::Result<Option<Map>> {
        let data: Option<String> = db.query_row("SELECT data FROM jobs WHERE id=?", [id], |row| row.get(0)).optional()?;
        Ok(data.and_then(|data| serde_json::from_str::<Value>(&data).ok()).and_then(|value| if let Value::Object(map) = value { Some(map) } else { None }))
    }

    fn live_in(db: &Connection) -> rusqlite::Result<Vec<Map>> {
        let mut statement = db.prepare("SELECT data FROM jobs WHERE terminal=0 ORDER BY rowid")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        Ok(rows
            .flatten()
            .filter_map(|data| serde_json::from_str::<Value>(&data).ok())
            .filter_map(|value| if let Value::Object(map) = value { Some(map) } else { None })
            .collect())
    }

    /// One job, ended or not.
    pub fn read(&self, id: &str) -> Option<Map> {
        self.with(|db| Self::read_in(db, id)).ok().flatten()
    }

    /// The jobs that have not ended, oldest first.
    pub fn live(&self) -> Vec<Map> {
        self.with(Self::live_in).unwrap_or_default()
    }

    /// Changes a job that is not over, and says it is alive. The job as it is, or nothing.
    pub fn update(&self, id: &str, patch: Patch) -> Option<Map> {
        self.atomic(|db| {
            let Some(mut job) = Self::read_in(db, id).map_err(system_error)? else { return Ok(None) };
            if terminal(&job) {
                return Ok(Some(job));
            }
            for (name, value) in patch {
                match value {
                    Some(value) => job.put(name, value),
                    None => job.drop_field(name),
                }
            }
            job.put("heartbeat", now_ms());
            Self::write(db, &job).map_err(system_error)?;
            Ok(Some(job))
        })
        .ok()
        .flatten()
    }

    /// The jobs and the computer's load, as Settings shows them: without what only the ledger needs.
    pub fn view(&self) -> Value {
        let metrics = self.metrics();
        let now = now_ms();
        let jobs: Vec<Value> = self
            .with(|db| {
                let mut statement = db.prepare("SELECT data FROM jobs ORDER BY terminal, rowid DESC LIMIT 128")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
                Ok(rows.flatten().collect::<Vec<_>>())
            })
            .unwrap_or_default()
            .into_iter()
            .filter_map(|data| serde_json::from_str::<Map>(&data).ok())
            .map(|mut row| {
                for name in ["supervisor", "heartbeat", "cancel", "owner", "token", "orphan", "descendantsSeen"] {
                    row.shift_remove(name);
                }
                let ended = row.whole("ended").unwrap_or(now);
                row.put("elapsed", ended - row.whole("created").unwrap_or(0));
                Value::Object(row)
            })
            .collect();
        json!({"metrics": metrics.to_value(), "capacity": capacity(&metrics), "isolation": self.mode, "jobs": jobs})
    }

    /// How many rows a table of the ledger has ("jobs", "calls" or "stopped"): for the tests of what is kept.
    #[doc(hidden)]
    pub fn rows(&self, table: &str) -> usize {
        let sql = match table {
            "jobs" => "SELECT COUNT(*) FROM jobs",
            "calls" => "SELECT COUNT(*) FROM calls",
            _ => "SELECT COUNT(*) FROM stopped",
        };
        self.with(|db| db.query_row(sql, [], |row| row.get::<_, i64>(0))).map_or(0, |count| count as usize)
    }

    /// Stops what a run started here.
    pub fn cancel_run(&self, run: &str) {
        if let Some(run) = key(run) {
            self.cancel("run", &run);
        }
    }

    /// Stops what a session of the engine started.
    pub fn cancel_session(&self, token: &str) {
        if let Some(token) = key(token) {
            self.cancel("token", &token);
        }
    }

    /// Cancels by execution context, never by process number. A service already handed off as
    /// background work stays with the provider until it is stopped on purpose.
    fn cancel(&self, field: &str, value: &str) {
        let done = self.atomic(|db| {
            for job in Self::live_in(db).map_err(system_error)? {
                if job.text(field) == Some(value) && job.text("state") != Some("detached") {
                    let mut stopped = job;
                    stopped.put("cancel", true);
                    Self::write(db, &stopped).map_err(system_error)?;
                }
            }
            db.execute("INSERT OR REPLACE INTO stopped VALUES(?,?)", params![value, now_ms()]).map_err(system_error)?;
            db.execute_batch("DELETE FROM stopped WHERE rowid IN (SELECT rowid FROM stopped ORDER BY rowid DESC LIMIT -1 OFFSET 128)").map_err(system_error)?;
            Ok(())
        });
        if done.is_err() {
            tracing::warn!("Compute cancellation could not be recorded. Check computer resources.");
        }
    }

    /// Whether a tool of a run is a command under a lease: the watchdog leaves it to run quietly.
    pub fn owns(&self, run: &str, tool: &str) -> bool {
        let (Some(run), Some(tool)) = (key(run), key(tool)) else { return false };
        self.live().iter().any(|job| job.text("run") == Some(&run) && job.text("tool") == Some(&tool))
    }

    /// The job of the command that a call of a chat started, while it isn't over. The newest, when a provider numbers its
    /// calls anew in each turn.
    fn job_of(&self, chat: &str, tool: &str) -> Option<Map> {
        let (chat, tool) = (key(chat)?, key(tool)?);
        self.live().into_iter().rev().find(|job| job.text("tool") == Some(&tool) && job.text("chat") == Some(&chat))
    }

    /// Whether whoever supervises a job is there.
    async fn is_supervised(job: &Map) -> bool {
        let Some(supervisor) = job.get("supervisor").and_then(Identity::from_value) else { return false };
        same_process(Some(&supervisor), system::identity(Some(supervisor.pid)).await.as_ref())
    }

    /// Whether the command that a call started still runs, also when the engine that started it is gone.
    pub async fn runs(&self, chat: &str, tool: &str) -> bool {
        let Some(job) = self.job_of(chat, tool) else { return false };
        if Self::is_supervised(&job).await {
            return true;
        }
        self.recover().await;
        self.job_of(chat, tool).is_some()
    }

    /// Ends the command that a call started, because a person asked for that: also one that was handed off as background work.
    /// True once it is gone. Without its supervisor its guard is asked, which is known by its birth as well as by its number,
    /// and which ends its own group and nothing else.
    pub async fn stop_tool(&self, chat: &str, tool: &str) -> bool {
        let Some(job) = self.job_of(chat, tool) else { return false };
        let id = job.text("id").unwrap_or_default().to_owned();
        self.update(&id, vec![("cancel", Some(json!(true)))]);
        if !Self::is_supervised(&job).await {
            let guard = job.get("root").and_then(Identity::from_value);
            let there = match &guard {
                Some(guard) => system::identity(Some(guard.pid)).await,
                None => None,
            };
            if let Some(guard) = guard.filter(|guard| same_process(Some(guard), there.as_ref())) {
                crate::platform::ask_to_end(guard.pid);
            }
        }
        // The supervisor looks once a second.
        for _ in 0..50 {
            if !self.runs(chat, tool).await {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    /// Announces a call of the engine's shell, for its command to be told from the others of the session.
    /// One-shot, and opaque: the ledger keeps hashes, even of parallel calls within one session.
    pub fn note(&self, token: &str, tool: &str, command: Option<&str>, background: bool) {
        let signature = key(&format!("{token}{}", command.unwrap_or("undefined")));
        let done = self.with(|db| {
            db.execute("INSERT INTO calls VALUES(?,?,?,?,?)", params![key(token), key(tool), signature, i64::from(background), now_ms()])?;
            db.execute_batch("DELETE FROM calls WHERE rowid IN (SELECT rowid FROM calls ORDER BY rowid DESC LIMIT -1 OFFSET 256)")
        });
        if done.is_err() {
            tracing::warn!("Computer resource attribution is unavailable.");
        }
    }

    /// Takes the call that a command is, when its session announced it: the first that matches.
    /// Hashes are compared in constant time.
    pub fn claim(&self, token: &str, command: &str) -> Option<Claimed> {
        let (wanted, signature) = (key(token)?, key(&format!("{token}{command}"))?);
        self.atomic(|db| {
            let mut statement = db.prepare("SELECT rowid,token,signature,tool,background FROM calls ORDER BY rowid").map_err(system_error)?;
            let rows: Vec<CallRow> =
                statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))).map_err(system_error)?.flatten().collect();
            let same = |found: &Option<String>, wanted: &str| found.as_deref().is_some_and(|found| found.as_bytes().ct_eq(wanted.as_bytes()).into());
            // Every row is compared: how long it takes says nothing about which one is the call.
            let hit = rows.into_iter().fold(None, |hit, row| {
                let matches = same(&row.1, &wanted) & same(&row.2, &signature);
                if hit.is_none() && matches { Some(row) } else { hit }
            });
            let Some((rowid, _, _, tool, background)) = hit else { return Ok(None) };
            db.execute("DELETE FROM calls WHERE rowid=?", [rowid]).map_err(system_error)?;
            Ok(Some(Claimed { tool: tool.unwrap_or_default(), background: background != 0 }))
        })
        .ok()
        .flatten()
    }

    /// Looks at the jobs whose supervisor is gone: one that left nothing running ends, one that
    /// left processes keeps being charged for them, and one whose owner can't be found waits for it.
    pub async fn recover(&self) {
        let jobs = self.live();
        if jobs.is_empty() {
            return;
        }
        let rows = system::processes(None).await.ok();
        for row in jobs {
            let id = row.get("supervisor").and_then(Identity::from_value);
            let current = match (&id, cfg!(target_os = "linux")) {
                (Some(id), true) => system::identity(Some(id.pid)).await,
                (Some(id), false) => rows.as_ref().and_then(|rows| rows.iter().find(|proc| proc.pid == id.pid)).map(Identity::of),
                (None, _) => None,
            };
            if !row.truthy("orphan") && same_process(id.as_ref(), current.as_ref()) {
                continue;
            }
            if (id.is_none() || rows.is_none()) && now_ms() - row.whole("heartbeat").unwrap_or(0) < STALE {
                continue;
            }
            let id_text = row.text("id").unwrap_or_default().to_owned();
            let scope = if row.truthy("scope") { system::scope_usage(&id_text, true) } else { None };
            let root = row.get("root").and_then(Identity::from_value);
            let seen: Vec<Identity> = row.list("descendantsSeen").iter().filter_map(Identity::from_value).collect();
            let alive = scope.as_ref().is_some_and(|scope| scope.populated)
                || rows.as_ref().is_some_and(|rows| {
                    rows.iter().any(|proc| {
                        let found = Identity::of(proc);
                        same_process(root.as_ref(), Some(&found)) || seen.iter().any(|seen| same_process(Some(seen), Some(&found)))
                    })
                });
            let _ = self.atomic(|db| {
                let Some(mut job) = Self::read_in(db, &id_text).map_err(system_error)? else { return Ok(()) };
                if terminal(&job) || job.whole("heartbeat") != row.whole("heartbeat") {
                    return Ok(());
                }
                // Lost ownership never authorizes a signal. Observed survivors stay charged and are swept
                // again on the next admission or owner read.
                if alive {
                    job.put("state", if job.yes("background") { "detached" } else { "draining" });
                    job.put("reason", "Waiting for surviving processes");
                } else {
                    let queued = job.text("state") == Some("queued");
                    job.put("state", if queued || scope.is_some() { "finished" } else { "cleanup uncertain" });
                    job.put("ended", now_ms());
                    job.put("reason", Value::Null);
                    job.put("descendantsSeen", json!([]));
                }
                Self::write(db, &job).map_err(system_error)
            });
        }
    }

    /// Waits for a lease. Heavy work waits in line for the computer's spare capacity; everything else is
    /// granted at once. A stop of the run or the session, or `cancel`, ends the wait with "Execution cancelled".
    pub async fn acquire(self: &Arc<Self>, input: &Request, cancel: Option<&CancellationToken>) -> Result<Lease> {
        check_cancel(cancel)?;
        let id = bk_base::uuid();
        let heavy = HEAVY.contains(&input.kind.as_str());
        let supervisor = self.identity.get_or_init(|| system::identity(None)).await.clone();
        let owner =
            [input.reference("bot", input.bot.as_ref()), input.reference("project", input.project.as_ref()), input.reference("chat", input.chat.as_ref())]
                .into_iter()
                .find(|each| !each.is_null())
                .unwrap_or_else(|| json!(key("host")));
        let now = now_ms();
        let mut job = Map::new();
        job.put("id", id.clone());
        job.put("kind", if heavy { input.kind.as_str() } else { "unknown" });
        job.put("host", key_value(self.dir.to_str()));
        job.put("project", input.reference("project", input.project.as_ref()));
        job.put("bot", input.reference("bot", input.bot.as_ref()));
        job.put("chat", input.reference("chat", input.chat.as_ref()));
        job.put("run", input.reference("run", input.run.as_ref()));
        job.put("tool", input.claim.as_ref().map_or_else(|| key_value(input.tool.as_deref()), |claim| json!(claim.tool)));
        job.put("worktree", key_value(input.cwd.as_deref()));
        job.put("owner", owner.clone());
        job.put("interactive", input.interactive);
        job.put("background", input.background || input.claim.as_ref().is_some_and(|claim| claim.background));
        job.put("token", key_value(input.token.as_deref()));
        job.put("supervisor", supervisor.as_ref().map_or(Value::Null, Identity::to_value));
        job.put("created", now);
        job.put("heartbeat", now);
        job.put("state", "queued");
        job.put("workers", 0);
        for name in ["cpuMs", "memory", "progress", "descendants"] {
            job.put(name, 0);
        }
        job.put("reason", "Waiting for compute capacity");
        let background = job.yes("background");
        let (run, token) = (job.at("run").clone(), job.at("token").clone());
        self.with(|db| Self::write(db, &job))?;
        let lease = |workers: u64| Lease { host: self.clone(), id: id.clone(), workers, background };
        let granted = async {
            let mut retry: u64 = 0;
            loop {
                check_cancel(cancel)?;
                if retry != 0 && retry.is_multiple_of(16) {
                    self.recover().await;
                }
                let metrics = heavy.then(|| self.metrics());
                let available = metrics.as_ref().map_or(0, capacity) as u64;
                let grant = self.atomic(|db| {
                    let current = Self::read_in(db, &id).map_err(system_error)?;
                    let stopped: Option<i64> = db
                        .query_row("SELECT 1 FROM stopped WHERE key IN (?,?) AND created>?", params![run.as_str(), token.as_str(), now_ms() - 60_000], |row| {
                            row.get(0)
                        })
                        .optional()
                        .map_err(system_error)?;
                    let Some(mut current) = current.filter(|current| !current.truthy("cancel") && stopped.is_none() && !terminal(current)) else {
                        return Err(Error::new("Execution cancelled"));
                    };
                    let mut workers = 0;
                    if let Some(metrics) = metrics.as_ref().filter(|_| heavy) {
                        let rows = Self::live_in(db).map_err(system_error)?;
                        let used: u64 = rows.iter().filter(|each| active(each)).map(|each| each.whole("workers").unwrap_or(0).max(0) as u64).sum();
                        let last = Self::setting_in(db, "last");
                        if available <= used || select(&rows, now_ms(), last.as_deref()).and_then(|first| first.text("id")) != Some(id.as_str()) {
                            return Ok(None);
                        }
                        // Leave room for a second owner. Older leases are never resized. A native shell
                        // without an argv hook can fan out to the whole host.
                        if input.exclusive && used != 0 {
                            return Ok(None);
                        }
                        workers = if input.exclusive {
                            metrics.cores as u64
                        } else {
                            (available - used).min(available.div_ceil(2)).min(input.requested.unwrap_or(u64::MAX))
                        };
                        Self::set(db, "last", current.text("owner").unwrap_or_default()).map_err(system_error)?;
                    }
                    current.put("workers", workers);
                    current.put("reason", Value::Null);
                    current.put("state", "running");
                    current.put("started", now_ms());
                    Self::write(db, &current).map_err(system_error)?;
                    Ok(Some(workers))
                })?;
                if let Some(workers) = grant {
                    return Ok(lease(workers));
                }
                retry += 1;
                let wait = Duration::from_millis((40 * retry).min(500));
                match cancel {
                    Some(cancel) => tokio::select! {
                        () = tokio::time::sleep(wait) => {}
                        () = cancel.cancelled() => return Err(aborted()),
                    },
                    None => tokio::time::sleep(wait).await,
                }
            }
        }
        .await;
        if granted.is_err() {
            lease(0).finish(false);
        }
        granted
    }

    fn setting_in(db: &Connection, name: &str) -> Option<String> {
        db.query_row("SELECT value FROM settings WHERE name=?", [name], |row| row.get(0)).optional().ok().flatten()
    }
}

/// The error of a wait that was cancelled.
pub fn aborted() -> Error {
    Error::coded("AbortError", "This operation was aborted")
}

pub(crate) fn check_cancel(cancel: Option<&CancellationToken>) -> Result<()> {
    if cancel.is_some_and(CancellationToken::is_cancelled) { Err(aborted()) } else { Ok(()) }
}

pub(crate) fn system_error(error: impl std::fmt::Display) -> Error {
    Error::system(error.to_string())
}

fn make_private(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(dir)?;
    Ok(())
}
