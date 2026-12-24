//! A bot asks an A2A peer: the Inbox requests that wait for a configured peer connection are claimed,
//! sent to the peer, and what the peer answers is put back as progress, replies and the final answer.
//! Follows `external-agents/a2a-client.mjs`. The journal (`a2a-outbound.db`) keeps protocol ids only;
//! events, grants, files and wakes stay in the Inbox service.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Map, Value, json, now_ms};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    a2a::callable,
    a2a_peer::{PeerError, PeerProfile, PeerTransport},
    api::{self, Calls, Scoped},
    contract::is_ref,
    fault::{Done, Fault},
    service::Listening,
    util::{hex, restrict_file},
};

/// How long to wait before a failed job or the queue is looked at again.
const RETRY: Duration = Duration::from_secs(2);
/// How often a claimed request's lease is renewed.
const RENEWAL: Duration = Duration::from_secs(300);
/// The most bytes of artifact chunks kept while they arrive.
const MAX_CHUNKS: usize = 36 * 1024 * 1024;

fn digest(value: &Value) -> String {
    hex(&Sha256::digest(value.to_string().as_bytes()))
}

fn ended(state: &str) -> bool {
    ["completed", "declined", "failed", "cancelled"].contains(&state)
}

/// What stopped a piece of work.
enum Trouble {
    /// It was cancelled.
    Aborted,
    Fault(Fault),
    /// The peer or its content is unusable.
    Protocol,
    Syntax,
    Transient(String),
}

impl From<Fault> for Trouble {
    fn from(fault: Fault) -> Self {
        Self::Fault(fault)
    }
}

impl From<PeerError> for Trouble {
    fn from(error: PeerError) -> Self {
        match error {
            PeerError::Protocol(_) => Self::Protocol,
            PeerError::Syntax => Self::Syntax,
            PeerError::Transient(message) => Self::Transient(message),
            PeerError::Aborted => Self::Aborted,
        }
    }
}

impl From<rusqlite::Error> for Trouble {
    fn from(error: rusqlite::Error) -> Self {
        Self::Fault(error.into())
    }
}

type Step<T> = Result<T, Trouble>;

fn invalid<T>() -> Step<T> {
    Err(Trouble::Protocol)
}

/// One request a peer is asked about.
#[derive(Clone, Debug)]
struct Job {
    request_id: String,
    thread_id: String,
    claim: String,
    task: Option<String>,
    context: Option<String>,
    status: String,
}

impl Job {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            request_id: row.get("requestId")?,
            thread_id: row.get("threadId")?,
            claim: row.get("claim")?,
            task: row.get("task")?,
            context: row.get("context")?,
            status: row.get("status")?,
        })
    }
}

/// The journal of the connections of one data folder.
pub struct Journal {
    db: Mutex<Connection>,
}

impl Journal {
    fn open(dir: &Path) -> Done<Self> {
        let file = dir.join("a2a-outbound.db");
        let db = Connection::open(&file)?;
        restrict_file(&file);
        db.execute_batch(
            "PRAGMA synchronous = FULL;
             CREATE TABLE IF NOT EXISTS jobs (
               requestId TEXT PRIMARY KEY, peer TEXT NOT NULL, threadId TEXT NOT NULL, claim TEXT NOT NULL,
               task TEXT, context TEXT, status TEXT NOT NULL DEFAULT 'new'
             ) STRICT;
             CREATE INDEX IF NOT EXISTS peer_jobs ON jobs(peer, status);
             CREATE INDEX IF NOT EXISTS peer_task ON jobs(peer, task);
             CREATE INDEX IF NOT EXISTS peer_context ON jobs(peer, context);
             CREATE TABLE IF NOT EXISTS delivered (key TEXT PRIMARY KEY, lease TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0) STRICT;",
        )?;
        Ok(Self { db: Mutex::new(db) })
    }

    fn save(&self, job: &mut Job, status: &str) -> Step<()> {
        status.clone_into(&mut job.status);
        self.db
            .lock()
            .execute("UPDATE jobs SET task = ?, context = ?, status = ? WHERE requestId = ?", params![job.task, job.context, status, job.request_id])?;
        Ok(())
    }

    fn jobs(&self, peer: &str, filter: &str) -> Step<Vec<Job>> {
        let db = self.db.lock();
        let mut statement = db.prepare(&format!("SELECT * FROM jobs WHERE peer = ? AND {filter}"))?;
        let rows = statement.query_map([peer], Job::read)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

/// One connection: a bot, the credential it acts through and the peer it asks.
struct Link {
    api: Scoped,
    config: PeerProfile,
    peer: String,
    journal: Arc<Journal>,
    remote: PeerTransport,
    active: Mutex<HashMap<String, Arc<Controller>>>,
    delayed: Mutex<HashSet<String>>,
    queue: Notify,
    retrying: AtomicBool,
    signal: CancellationToken,
}

struct Controller {
    stop: CancellationToken,
    canceling: bool,
}

impl Link {
    fn bot_name(&self) -> Done<String> {
        callable(&self.api)?
            .into_iter()
            .find(|bot| bot.id == self.config.bot_id)
            .map(|bot| bot.name)
            .ok_or_else(|| Fault::inbox("FORBIDDEN", "A2A access withdrawn."))
    }

    fn get(&self, request_id: &str) -> Done<Value> {
        self.api.get(&self.config.bot_id, request_id)
    }

    fn wake(&self) {
        if !self.signal.is_cancelled() {
            self.queue.notify_one();
        }
    }

    fn later(self: &Arc<Self>) {
        if self.retrying.swap(true, Ordering::SeqCst) {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            tokio::select! {
                () = this.signal.cancelled() => {}
                () = tokio::time::sleep(RETRY) => {
                    this.retrying.store(false, Ordering::SeqCst);
                    this.wake();
                }
            }
        });
    }

    fn defer(self: &Arc<Self>, id: &str) {
        if self.signal.is_cancelled() || !self.delayed.lock().insert(id.to_owned()) {
            return;
        }
        let (this, id) = (self.clone(), id.to_owned());
        tokio::spawn(async move {
            tokio::select! {
                () = this.signal.cancelled() => {}
                () = tokio::time::sleep(RETRY) => {
                    this.delayed.lock().remove(&id);
                    this.wake();
                }
            }
        });
    }

    /// The request as a message for the peer: its text and attachments.
    fn message(&self, job: &Job) -> Step<Value> {
        let bot = &self.config.bot_id;
        let mut cursor = Value::Null;
        loop {
            let mut options = Map::new();
            options.insert("threadId".into(), json!(job.thread_id));
            if !cursor.is_null() {
                options.insert("cursor".into(), cursor.clone());
            }
            let page = self.api.read(bot, &Value::Object(options))?;
            cursor = page.at("cursor").clone();
            if let Some(event) =
                page.list("events").iter().find(|event| event.text("type") == Some("request") && event.text("requestId") == Some(job.request_id.as_str()))
            {
                let message = event.at("message");
                let mut parts = vec![json!({"kind": "text", "text": message.at("text")})];
                for meta in message.list("attachments") {
                    let fetched =
                        api::invoke(&self.api, "attachment", &json!({"botId": bot, "eventId": event.at("eventId"), "attachmentId": meta.at("attachmentId")}))?;
                    parts.push(
                        json!({"kind": "file", "file": {"name": fetched.at("name"), "mimeType": fetched.at("mediaType"), "bytes": fetched.at("base64")}}),
                    );
                }
                let mut out = Map::new();
                out.insert("kind".into(), json!("message"));
                out.insert("role".into(), json!("user"));
                out.insert("messageId".into(), message.at("messageId").clone());
                out.insert("parts".into(), Value::Array(parts));
                if let Some(context) = &job.context {
                    out.insert("contextId".into(), json!(context));
                }
                if let Some(task) = &job.task {
                    out.insert("taskId".into(), json!(task));
                }
                return Ok(Value::Object(out));
            }
            if !page.yes("hasMore") {
                return Err(Fault::inbox("NOT_FOUND", "Request removed.").into());
            }
        }
    }
}

/// The state of one piece of work: a job with its lease.
struct Work {
    conn: Arc<Link>,
    job: Job,
    stop: CancellationToken,
    lease: Arc<Mutex<Option<String>>>,
    chunks: Vec<(String, Vec<Value>)>,
}

impl Work {
    fn alive(&self) -> Step<()> {
        if self.stop.is_cancelled() { Err(Trouble::Aborted) } else { Ok(()) }
    }

    fn mutate(&self, kind: &str, fields: Value, key: Option<&str>) -> Step<Value> {
        self.alive()?;
        self.conn.bot_name()?;
        let mut input = Map::new();
        input.insert("type".into(), json!(kind));
        input.insert("version".into(), json!(1));
        input.insert("requestId".into(), json!(self.job.request_id));
        input.insert("idempotencyKey".into(), json!(key.map_or_else(bk_base::uuid, str::to_owned)));
        if kind != "claim"
            && let Some(lease) = self.lease.lock().clone()
        {
            input.insert("leaseId".into(), json!(lease));
        }
        if let Value::Object(fields) = fields {
            input.extend(fields);
        }
        Ok(self.conn.api.mutate(&self.conn.config.bot_id, &Value::Object(input))?)
    }

    fn check_message(&self, message: &Value) -> Step<()> {
        let bad = message.text("role") != Some("agent")
            || !message.text("messageId").is_some_and(|id| is_ref(id, 256))
            || !message.at("parts").is_array()
            || message.get("taskId").is_some_and(|task| bk_base::json::truthy(task) && task.as_str() != self.job.task.as_deref())
            || message.get("contextId").is_some_and(|context| bk_base::json::truthy(context) && context.as_str() != self.job.context.as_deref());
        if bad { invalid() } else { Ok(()) }
    }

    fn deliver(&self, kind: &str, identity: &Value, parts: Option<&Value>, scope: Option<Value>) -> Step<()> {
        let parts = match parts {
            None => Vec::new(),
            Some(Value::Array(list)) => list.clone(),
            Some(_) => return invalid(),
        };
        let scope = scope.unwrap_or_else(|| json!(self.job.request_id));
        let key = digest(&json!([scope, kind, identity]));
        let previous: Option<(String, i64)> = self
            .conn
            .journal
            .db
            .lock()
            .query_row("SELECT lease, done FROM delivered WHERE key = ?", [&key], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?;
        if previous.as_ref().is_some_and(|(_, done)| *done != 0) {
            return Ok(());
        }
        let bot = &self.conn.config.bot_id;
        let (mut text, mut attachments) = (Vec::new(), Vec::<Value>::new());
        for part in &parts {
            let file = part.at("file");
            if part.text("kind") == Some("text") && part.at("text").is_string() {
                text.push(part.text("text").unwrap_or_default().to_owned());
            } else if part.text("kind") == Some("file")
                && file.at("bytes").is_string()
                && !file.get("uri").is_some_and(bk_base::json::truthy)
                && attachments.len() < 8
            {
                let uploaded = api::invoke(&self.conn.api, "upload", &json!({"botId": bot, "base64": file.at("bytes")}))?;
                let mut entry = Map::new();
                for (key, value) in [("name", file.at("name")), ("mediaType", file.at("mimeType"))] {
                    if !value.is_null() {
                        entry.insert(key.into(), value.clone());
                    }
                }
                entry.insert("sha256".into(), uploaded.at("sha256").clone());
                entry.insert("sizeBytes".into(), uploaded.at("sizeBytes").clone());
                attachments.push(Value::Object(entry));
            } else {
                return invalid();
            }
        }
        let mut fields = Map::new();
        if !text.is_empty() || !attachments.is_empty() || kind == "reply" {
            fields.insert("text".into(), json!(format!("@{} {}", self.conn.bot_name()?, text.join("\n"))));
        }
        if !attachments.is_empty() {
            fields.insert("attachments".into(), Value::Array(attachments));
        }
        let current = self.lease.lock().clone().unwrap_or_default();
        if previous.is_none() {
            self.conn.journal.db.lock().execute("INSERT INTO delivered(key, lease) VALUES (?, ?)", params![key, current])?;
        }
        // Recover a lost receipt with the original lease before trying a reclaimed one.
        let mut first = fields.clone();
        first.insert("leaseId".into(), json!(previous.as_ref().map_or(&current, |(lease, _)| lease)));
        match self.mutate(kind, Value::Object(first), Some(&key)) {
            Ok(_) => {}
            Err(Trouble::Fault(fault)) if fault.code() == Some("STALE_LEASE") && previous.as_ref().is_some_and(|(lease, _)| *lease != current) => {
                self.conn.journal.db.lock().execute("UPDATE delivered SET lease = ? WHERE key = ?", params![current, key])?;
                self.mutate(kind, Value::Object(fields), Some(&key))?;
            }
            Err(other) => return Err(other),
        }
        self.conn.journal.db.lock().execute("UPDATE delivered SET done = 1 WHERE key = ?", [&key])?;
        Ok(())
    }

    fn update(&self, message: &Value) -> Step<()> {
        self.check_message(message)?;
        let reply = message.at("metadata").text("botkins.type") == Some("reply") || message.list("parts").iter().any(|part| part.text("kind") == Some("file"));
        self.deliver(if reply { "reply" } else { "progress" }, message.at("messageId"), Some(message.at("parts")), None)
    }

    fn artifact(&mut self, item: &Value, append: bool, last: Option<&Value>) -> Step<()> {
        let id = match item.text("artifactId") {
            Some(id) if is_ref(id, 256) && item.at("parts").is_array() => id.to_owned(),
            _ => return invalid(),
        };
        let mut parts = if append {
            match self.chunks.iter().position(|(name, _)| *name == id) {
                Some(at) => self.chunks.remove(at).1,
                None => return invalid(),
            }
        } else {
            Vec::new()
        };
        parts.extend(item.list("parts").iter().cloned());
        if last.is_some_and(|flag| flag.as_bool() == Some(false)) {
            self.chunks.retain(|(name, _)| *name != id);
            self.chunks.push((id, parts));
            let size = serde_json::to_string(&self.chunks).map_or(0, |text| bk_base::js::len(&text));
            if size > MAX_CHUNKS {
                return invalid();
            }
            return Ok(());
        }
        self.chunks.retain(|(name, _)| *name != id);
        let scope = json!([self.conn.peer, self.job.task]);
        self.deliver("reply", &json!(["artifact", id]), Some(&Value::Array(parts)), Some(scope))
    }

    fn save(&mut self, status: &str) -> Step<()> {
        self.conn.journal.save(&mut self.job, status)
    }

    /// The whole work of one job; true when the queue should be looked at again soon.
    async fn run(&mut self) -> Step<()> {
        let conn = self.conn.clone();
        let request_id = self.job.request_id.clone();
        conn.bot_name()?;
        let local = conn.get(&request_id)?;
        if ended(local.text("state").unwrap_or_default()) {
            if local.text("state") == Some("cancelled")
                && let Some(task) = self.job.task.clone()
            {
                let mut events = conn.remote.rpc("tasks/cancel", &json!({"id": task}), &self.stop).await?;
                while let Some(item) = events.next(&self.stop).await? {
                    if item.text("id") != Some(task.as_str())
                        || item.at("contextId").as_str() != self.job.context.as_deref()
                        || item.at("status").text("state") != Some("canceled")
                    {
                        return invalid();
                    }
                }
            }
            return self.save("done");
        }
        let expires = local.number("leaseExpiresAt").filter(|at| *at != 0.0).map(|at| at as i64);
        if expires.is_some_and(|at| at <= now_ms()) {
            self.job.claim = bk_base::uuid();
            conn.journal.db.lock().execute("UPDATE jobs SET claim = ? WHERE requestId = ?", params![self.job.claim, request_id])?;
        }
        let claimed = self.mutate("claim", json!({}), Some(&self.job.claim.clone()))?;
        *self.lease.lock() = claimed.text("leaseId").map(str::to_owned);
        if self.job.status == "sending" && !conn.config.idempotent_send {
            let text = format!("@{} Delivery was interrupted before the peer returned a task ID. Check with the peer before retrying.", conn.bot_name()?);
            self.mutate("fail", json!({"text": text}), None)?;
            return self.save("done");
        }
        if expires.is_some_and(|at| at - now_ms() < 600_000) {
            self.mutate("renew", json!({}), None)?;
        }
        let streaming = conn.remote.discover(&self.stop).await?;
        self.alive()?;
        conn.bot_name()?;
        if ended(conn.get(&request_id)?.text("state").unwrap_or_default()) {
            conn.wake();
            return Ok(());
        }
        let resume = self.job.status == "working" || self.job.status == "finishing";
        let method = if resume {
            "tasks/get"
        } else if streaming {
            "message/stream"
        } else {
            "message/send"
        };
        let params = if resume {
            json!({"id": self.job.task})
        } else {
            let mut params = Map::new();
            params.insert("message".into(), conn.message(&self.job)?);
            params.insert("configuration".into(), json!({"blocking": false, "acceptedOutputModes": ["text/plain"]}));
            if let Some(skill) = &conn.config.skill {
                params.insert("metadata".into(), json!({"botId": skill}));
            }
            Value::Object(params)
        };
        if !resume {
            self.save("sending")?;
        }
        let mut events = conn.remote.rpc(method, &params, &self.stop).await?;
        while let Some(item) = events.next(&self.stop).await? {
            self.alive()?;
            conn.bot_name()?;
            let state = conn.get(&request_id)?.text("state").unwrap_or_default().to_owned();
            if ended(&state) {
                conn.wake();
                return Ok(());
            }
            if self.item(&item, &local, &state).await? {
                return Ok(());
            }
        }
        conn.defer(&request_id);
        Ok(())
    }

    /// One event of the peer; true when the job is finished.
    async fn item(&mut self, item: &Value, local: &Value, state: &str) -> Step<bool> {
        let conn = self.conn.clone();
        let kind = item.text("kind").unwrap_or_default();
        let direct = kind == "message";
        let task = if kind == "task" { item.at("id") } else { item.at("taskId") };
        let context = item.at("contextId");
        let known = |value: &Value| value.as_str().is_some_and(|id| is_ref(id, 256));
        if direct && !bk_base::json::truthy(task) && bk_base::json::truthy(context) {
            let other_thread: bool = conn
                .journal
                .db
                .lock()
                .query_row(
                    "SELECT 1 FROM jobs WHERE peer = ? AND context = ? AND threadId != ?",
                    params![conn.peer, context.as_str().unwrap_or_default(), self.job.thread_id],
                    |_| Ok(true),
                )
                .optional()?
                .unwrap_or(false);
            if !known(context) || self.job.context.as_deref().is_some_and(|mine| context.as_str() != Some(mine)) || other_thread {
                return invalid();
            }
            self.job.context = context.as_str().map(str::to_owned);
        }
        if !direct || bk_base::json::truthy(task) {
            if !known(task)
                || !known(context)
                || self.job.task.as_deref().is_some_and(|mine| task.as_str() != Some(mine))
                || self.job.context.as_deref().is_some_and(|mine| context.as_str() != Some(mine))
            {
                return invalid();
            }
            if self.job.task.is_none() {
                let taken: bool = conn
                    .journal
                    .db
                    .lock()
                    .query_row(
                        "SELECT 1 FROM jobs WHERE peer = ? AND (task = ? OR (context = ? AND threadId != ?))",
                        params![conn.peer, task.as_str().unwrap_or_default(), context.as_str().unwrap_or_default(), self.job.thread_id],
                        |_| Ok(true),
                    )
                    .optional()?
                    .unwrap_or(false);
                if taken {
                    return invalid();
                }
            }
            self.job.task = task.as_str().map(str::to_owned);
            self.job.context = context.as_str().map(str::to_owned);
            self.save("working")?;
        }
        let status = if direct { json!({"state": "completed", "message": item}) } else { item.at("status").clone() };
        let message = status.get("message").filter(|message| bk_base::json::truthy(message)).cloned();
        if let Some(message) = &message {
            self.check_message(message)?;
        }
        let end = status.text("state").unwrap_or_default();
        let lease = self.lease.lock().clone().unwrap_or_default();
        if end == "rejected" && state == "claimed" {
            self.deliver("decline", &json!("end"), message.as_ref().and_then(|message| message.get("parts")), None)?;
            self.save("done")?;
            return Ok(true);
        }
        if end == "canceled" || end == "rejected" {
            conn.api.end_remote(&conn.config.bot_id, &self.job.request_id, &lease, end)?;
            self.save("done")?;
            return Ok(true);
        }
        if state == "claimed" {
            self.mutate("acknowledge", json!({}), None)?;
        }
        if kind == "artifact-update" {
            self.artifact(item.at("artifact"), bk_base::json::truthy(item.at("append")), item.get("lastChunk"))?;
            return Ok(false);
        }
        if !["task", "status-update", "message"].contains(&kind) {
            return invalid();
        }
        let history_ok = item.get("history").is_none_or(|history| !bk_base::json::truthy(history) || history.is_array());
        let artifacts_ok = item.get("artifacts").is_none_or(|list| !bk_base::json::truthy(list) || list.is_array());
        if !history_ok || !artifacts_ok {
            return invalid();
        }
        let history = item.list("history");
        let mine = local.text("requestMessageId");
        let start = history.iter().rposition(|entry| entry.text("role") == Some("user") && entry.text("messageId") == mine).map_or(0, |at| at + 1);
        let current = message.as_ref().and_then(|message| message.text("messageId"));
        for entry in &history[start..] {
            if entry.text("role") == Some("agent") && entry.text("messageId") != current {
                self.update(entry)?;
            }
        }
        for value in item.list("artifacts") {
            self.artifact(value, false, None)?;
        }
        if end == "submitted" || end == "working" {
            if let Some(message) = &message {
                self.update(message)?;
            }
            return Ok(false);
        }
        if !["completed", "input-required", "failed", "auth-required"].contains(&end) || !self.chunks.is_empty() {
            return invalid();
        }
        let input = end == "input-required";
        let mut parts = match message.as_ref().and_then(|message| message.get("parts")) {
            None => Vec::new(),
            Some(Value::Array(list)) => list.clone(),
            Some(_) if input => return Err(Trouble::Transient("TypeError".into())),
            Some(_) => return invalid(),
        };
        if input {
            parts.insert(0, json!({"kind": "text", "text": format!("Input required. Reply on Inbox thread {}.", self.job.thread_id)}));
            self.save("finishing")?;
        }
        self.deliver(if input || end == "completed" { "complete" } else { "fail" }, &json!("end"), Some(&Value::Array(parts)), None)?;
        self.save(if input { "input" } else { "done" })?;
        Ok(true)
    }
}

fn into_fault(trouble: Trouble) -> Fault {
    match trouble {
        Trouble::Fault(fault) => fault,
        Trouble::Aborted => Fault::Internal("aborted".into()),
        Trouble::Protocol => Fault::Internal("protocol".into()),
        Trouble::Syntax => Fault::Internal("syntax".into()),
        Trouble::Transient(message) => Fault::Internal(message),
    }
}

async fn work(conn: Arc<Link>, job: Job, controller: Arc<Controller>) -> Done<()> {
    let stop = controller.stop.clone();
    let lease = Arc::new(Mutex::new(None::<String>));
    let mut state = Work { conn: conn.clone(), job, stop: stop.clone(), lease: lease.clone(), chunks: Vec::new() };
    let request_id = state.job.request_id.clone();
    let renewal = tokio::spawn({
        let (api, bot, request_id, stop) = (conn.api.clone(), conn.config.bot_id.clone(), request_id.clone(), stop.clone());
        async move {
            loop {
                tokio::select! {
                    () = stop.cancelled() => return,
                    () = tokio::time::sleep(RENEWAL) => {}
                }
                let mut input = Map::new();
                for (key, value) in
                    [("type", json!("renew")), ("version", json!(1)), ("requestId", json!(request_id)), ("idempotencyKey", json!(bk_base::uuid()))]
                {
                    input.insert(key.into(), value);
                }
                if let Some(lease) = lease.lock().clone() {
                    input.insert("leaseId".into(), json!(lease));
                }
                if api.mutate(&bot, &Value::Object(input)).is_err() {
                    stop.cancel();
                    return;
                }
            }
        }
    });
    let outcome = state.run().await;
    renewal.abort();
    match outcome {
        Ok(()) => Ok(()),
        Err(_) if stop.is_cancelled() => Ok(()),
        Err(Trouble::Fault(fault)) if fault.is_inbox(&["NOT_FOUND"]) => state.save("done").map_err(into_fault),
        Err(Trouble::Fault(fault)) if !matches!(fault.code(), Some("INVALID_INPUT" | "FORBIDDEN")) => {
            tracing::error!(code = fault.code().unwrap_or("UNAVAILABLE"), "A2A delivery deferred");
            conn.defer(&request_id);
            Ok(())
        }
        Err(Trouble::Transient(_) | Trouble::Aborted) => {
            tracing::error!(code = "UNAVAILABLE", "A2A delivery deferred");
            conn.defer(&request_id);
            Ok(())
        }
        Err(_) => {
            tracing::error!("A2A: unsupported peer response or content.");
            let leased = state.lease.lock().is_some();
            if leased && !ended(conn.get(&request_id)?.text("state").unwrap_or_default()) {
                let text = format!("@{} Incompatible A2A response.", conn.bot_name()?);
                state.mutate("fail", json!({"text": text}), None).map_err(into_fault)?;
            }
            state.save("done").map_err(into_fault)
        }
    }
}

impl Link {
    /// Looks at the queue: ends what was cancelled, takes up what is new, and starts the work.
    fn pump(self: &Arc<Self>) {
        if self.signal.is_cancelled() {
            return;
        }
        if let Err(fault) = self.pump_once() {
            for controller in self.active.lock().values() {
                controller.stop.cancel();
            }
            if fault.code() != Some("FORBIDDEN") {
                tracing::error!(code = fault.code().unwrap_or("INTERNAL"), "A2A queue");
                self.later();
            }
        }
    }

    fn pump_once(self: &Arc<Self>) -> Done<()> {
        let bot = self.config.bot_id.clone();
        self.bot_name()?;
        let running: Vec<(String, Arc<Controller>)> = self.active.lock().iter().map(|(id, controller)| (id.clone(), controller.clone())).collect();
        for (id, controller) in running {
            match self.get(&id) {
                Ok(local) => {
                    if local.text("state") == Some("cancelled") && !controller.canceling {
                        controller.stop.cancel();
                    }
                }
                Err(fault) if fault.is_inbox(&["NOT_FOUND"]) => controller.stop.cancel(),
                Err(fault) => return Err(fault),
            }
        }
        let trouble = |trouble: Trouble| into_fault(trouble);
        for mut job in self.journal.jobs(&self.peer, "status = 'finishing'").map_err(trouble)? {
            if self.active.lock().contains_key(&job.request_id) {
                continue;
            }
            match self.get(&job.request_id) {
                Ok(local) => {
                    if local.text("state") == Some("completed") {
                        self.journal.save(&mut job, "input").map_err(trouble)?;
                    }
                }
                Err(fault) if fault.is_inbox(&["NOT_FOUND"]) => self.journal.save(&mut job, "done").map_err(trouble)?,
                Err(fault) => return Err(fault),
            }
        }
        for request in self.api.available(&bot, &json!({"limit": 100}))? {
            let (request_id, thread_id) = (request.text("requestId").unwrap_or_default().to_owned(), request.text("threadId").unwrap_or_default().to_owned());
            let prior = {
                let db = self.journal.db.lock();
                db.query_row("SELECT * FROM jobs WHERE peer = ? AND threadId = ? ORDER BY rowid DESC LIMIT 1", params![self.peer, thread_id], Job::read)
                    .optional()?
            };
            let resumed = prior.as_ref().filter(|prior| prior.status == "input");
            let changed = self.journal.db.lock().execute(
                "INSERT OR IGNORE INTO jobs(requestId, peer, threadId, claim, task, context) VALUES (?, ?, ?, ?, ?, ?)",
                params![
                    request_id,
                    self.peer,
                    thread_id,
                    bk_base::uuid(),
                    resumed.and_then(|prior| prior.task.clone()),
                    prior.as_ref().and_then(|prior| prior.context.clone())
                ],
            )?;
            if let (true, Some(prior)) = (changed > 0, resumed) {
                self.journal.save(&mut prior.clone(), "done").map_err(trouble)?;
            }
        }
        for job in self.journal.jobs(&self.peer, "status IN ('new', 'sending', 'working', 'finishing')").map_err(trouble)? {
            if self.active.lock().contains_key(&job.request_id) {
                continue;
            }
            let canceling = match self.get(&job.request_id) {
                Ok(local) => local.text("state") == Some("cancelled"),
                Err(fault) if fault.is_inbox(&["NOT_FOUND"]) => {
                    self.journal.save(&mut job.clone(), "done").map_err(trouble)?;
                    continue;
                }
                Err(fault) => return Err(fault),
            };
            if self.delayed.lock().contains(&job.request_id) && !canceling {
                continue;
            }
            let controller = Arc::new(Controller { stop: self.signal.child_token(), canceling });
            self.active.lock().insert(job.request_id.clone(), controller.clone());
            let (this, request_id) = (self.clone(), job.request_id.clone());
            tokio::spawn(async move {
                if let Err(fault) = work(this.clone(), job, controller.clone()).await {
                    tracing::error!(code = fault.code().unwrap_or("INTERNAL"), "A2A work");
                    this.defer(&request_id);
                }
                this.active.lock().remove(&request_id);
                if controller.stop.is_cancelled() && !this.signal.is_cancelled() {
                    this.wake();
                }
            });
        }
        Ok(())
    }
}

/// Connects one peer. The error is the code to tell the person.
fn connect(journal: Arc<Journal>, api: Scoped, config: PeerProfile, signal: CancellationToken) -> Result<(), String> {
    let peer = digest(&json!([api.principal_id(), config.bot_id, config.endpoint, config.skill]));
    let remote = PeerTransport::new(&config.endpoint, config.bearer.clone(), config.skill.clone()).map_err(|_| "INVALID_CONFIGURATION".to_owned())?;
    let link = Arc::new(Link {
        api,
        config,
        peer,
        journal,
        remote,
        active: Mutex::new(HashMap::new()),
        delayed: Mutex::new(HashSet::new()),
        queue: Notify::new(),
        retrying: AtomicBool::new(false),
        signal,
    });
    let code = |fault: Fault| fault.code().unwrap_or("INVALID_CONFIGURATION").to_owned();
    link.bot_name().map_err(code)?;
    let wake = link.clone();
    let listening: Listening = link.api.subscribe(&link.config.bot_id, move || wake.wake()).map_err(code)?;
    let wake = link.clone();
    let access = link.api.on_access_change(move || wake.wake());
    link.wake();
    tokio::spawn(async move {
        let _held = (listening, access);
        loop {
            tokio::select! {
                () = link.signal.cancelled() => break,
                () = link.queue.notified() => link.pump(),
            }
        }
        for controller in link.active.lock().values() {
            controller.stop.cancel();
        }
    });
    Ok(())
}

/// Starts the connections of the configured peers. `authenticate` gives the API of a token's principal.
pub fn start_peers(dir: &Path, peers: &[PeerProfile], authenticate: impl Fn(&str) -> Done<Scoped>, signal: &CancellationToken) -> Done<()> {
    if peers.is_empty() {
        return Ok(());
    }
    let journal = Arc::new(Journal::open(dir)?);
    let mut seen = HashSet::new();
    for config in peers {
        let started = (|| -> Result<(), String> {
            let api = authenticate(&config.token).map_err(|fault| fault.code().unwrap_or("INVALID_CONFIGURATION").to_owned())?;
            if !seen.insert(json!([api.principal_id(), config.bot_id]).to_string()) {
                return Err("INVALID_CONFIGURATION".into());
            }
            connect(journal.clone(), api, config.clone(), signal.clone())
        })();
        if let Err(code) = started {
            tracing::error!(code = code.as_str(), "A2A peer unavailable");
        }
    }
    Ok(())
}
