//! The importer: what it keeps while an import is under way (uploads, review sessions, operations), when it lets go of it, and how
//! it stops. Follows the class `MemoryImporter` of `memory-import.mjs` except for the work itself, which is in `parse`, `extract`,
//! `scan` and `confirm`.
//!
//! Nothing is remembered here. Everything that can be kept is a staged archive in the data folder or a record in memory, and both go
//! when their time is up, when the import is cancelled, and when the host stops. One timer is armed for the soonest time something
//! expires; with nothing kept there is none.

use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
};

use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::Workspace;
use bk_memory::{Remembers, guard::is_bot_id};
use bk_upkeep::runner::Upkeep;
use parking_lot::Mutex;
use tokio::task::JoinHandle;
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::{
    limits::{MAX_CONCURRENT_UPLOADS, SESSION_TTL_MS, ZipLimits},
    sources::{NoSources, Sources},
    staging::{Staging, is_uuid},
    text::{decode_base64_chunk, safe_upload_name, text_of},
};

/// A staged archive.
pub(crate) struct Upload {
    pub id: String,
    pub bot_id: String,
    pub name: String,
    pub path: PathBuf,
    pub size: u64,
    pub done: bool,
    pub updated_at: i64,
}

/// What the person is asked to review.
pub(crate) struct Session {
    pub id: String,
    pub bot_id: String,
    pub upload_id: Option<String>,
    pub candidates: Vec<Value>,
    pub updated_at: i64,
}

/// A parse that is under way and can be cancelled.
pub(crate) struct ActiveOp {
    pub id: String,
    pub bot_id: String,
    /// Which run of the parse it is: a second parse with the same operation id is not this one.
    pub run: u64,
    pub cancel: CancellationToken,
    pub upload_id: Option<String>,
}

/// What a caller who asks later is told of an operation.
pub(crate) struct OpState {
    pub id: String,
    pub bot_id: String,
    pub status: &'static str,
    pub result: Option<Value>,
    pub error: Option<String>,
    pub updated_at: i64,
}

#[derive(Default)]
pub(crate) struct Inner {
    pub uploads: Vec<Upload>,
    pub sessions: Vec<Session>,
    pub active: Vec<ActiveOp>,
    pub ops: Vec<OpState>,
    pub controllers: Vec<(u64, CancellationToken)>,
    pub counter: u64,
    /// When the armed timer goes off, and the timer.
    pub timer: Option<(i64, JoinHandle<()>)>,
}

/// What the importer can be set differently for, in a test or on a host with more to offer.
#[derive(Clone)]
pub struct Options {
    /// The time in milliseconds. The clock of the host when nothing is given.
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    /// How long a review, an upload and an answer are kept.
    pub ttl_ms: i64,
    pub zip: ZipLimits,
    /// The tools that read mail and calendar.
    pub sources: Arc<dyn Sources>,
    /// Called on the thread that reads an archive, before it reads. A test holds the reading there.
    pub before_reading: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl Default for Options {
    fn default() -> Self {
        Self { now: None, ttl_ms: SESSION_TTL_MS, zip: ZipLimits::default(), sources: Arc::new(NoSources), before_reading: None }
    }
}

/// Importing what another assistant knows of the person.
pub struct Importer {
    pub(crate) ws: Weak<Workspace>,
    pub(crate) memory: Arc<Remembers>,
    /// Where the runs of its questions are recorded and their cost counted.
    pub(crate) upkeep: Arc<Upkeep>,
    pub(crate) me: Weak<Importer>,
    pub(crate) staging: Staging,
    now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    pub(crate) ttl_ms: i64,
    pub(crate) zip: ZipLimits,
    pub(crate) sources: Arc<dyn Sources>,
    pub(crate) before_reading: Option<Arc<dyn Fn() + Send + Sync>>,
    pub(crate) inner: Mutex<Inner>,
    /// One chunk of an upload is written at a time, in the order the chunks came.
    upload_gate: Mutex<()>,
    /// A review is confirmed whole or not at all, and the host waits for one that has begun.
    pub(crate) confirm_gate: Mutex<()>,
    closed: AtomicBool,
    /// The parses that are under way.
    pub(crate) running: TaskTracker,
}

impl Importer {
    /// An importer for this workspace. Staged archives that an earlier run left behind are removed.
    pub fn new(ws: &Arc<Workspace>, memory: Arc<Remembers>, upkeep: Arc<Upkeep>, options: Options) -> Arc<Self> {
        let staging = Staging::new(ws.dir());
        staging.sweep(true, 0, &HashSet::new());
        let Options { now, ttl_ms, zip, sources, before_reading } = options;
        Arc::new_cyclic(|me| Self {
            ws: Arc::downgrade(ws),
            memory,
            upkeep,
            me: me.clone(),
            staging,
            now,
            ttl_ms,
            zip,
            sources,
            before_reading,
            inner: Mutex::new(Inner::default()),
            upload_gate: Mutex::new(()),
            confirm_gate: Mutex::new(()),
            closed: AtomicBool::new(false),
            running: TaskTracker::new(),
        })
    }

    pub(crate) fn now(&self) -> i64 {
        self.now.as_ref().map_or_else(bk_base::now_ms, |now| now())
    }

    pub(crate) fn workspace(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    /// Refuses while the host is on its way down, or after the importer was closed.
    pub(crate) fn open_for_work(&self) -> Result<Arc<Workspace>> {
        let ws = self.workspace()?;
        ws.open_for_work()?;
        if self.closed.load(Ordering::SeqCst) {
            return Err(Error::new("Botkins is closing"));
        }
        Ok(ws)
    }

    /// A bot of this workspace, by an id the way a call gives it.
    pub(crate) fn known_bot(&self, ws: &Workspace, bot_id: Option<&str>) -> Result<String> {
        let Some(id) = bot_id.filter(|id| is_bot_id(id)) else { return Err(Error::new("Invalid bot id.")) };
        if ws.read().bot(id).is_none() {
            return Err(Error::new("Unknown bot"));
        }
        Ok(id.to_owned())
    }

    // ── Keeping and letting go ──

    /// Removes the archive of an upload and forgets it.
    pub(crate) fn delete_staged(&self, inner: &mut Inner, upload_id: &str) {
        if upload_id.is_empty() {
            return;
        }
        let record = inner.uploads.iter().position(|upload| upload.id == upload_id).map(|at| inner.uploads.remove(at));
        let path = match record {
            Some(upload) => Some(upload.path),
            None if is_uuid(upload_id) => Some(self.staging.path_for(upload_id)),
            None => None,
        };
        if let Some(path) = path {
            self.staging.delete(&path);
        }
    }

    /// Forgets a review, and with it the archive it was made from.
    pub(crate) fn cleanup_session(&self, inner: &mut Inner, import_id: &str) {
        let Some(at) = inner.sessions.iter().position(|session| session.id == import_id) else { return };
        let session = inner.sessions.remove(at);
        if let Some(upload_id) = session.upload_id {
            inner.sessions.retain(|other| other.upload_id.as_deref() != Some(upload_id.as_str()));
            self.delete_staged(inner, &upload_id);
        }
    }

    /// Lets go of what is older than the time it is kept for.
    pub fn sweep_expired(&self) {
        let cutoff = self.now() - self.ttl_ms;
        let mut inner = self.inner.lock();
        let old: Vec<String> = inner.sessions.iter().filter(|session| session.updated_at < cutoff).map(|session| session.id.clone()).collect();
        for id in old {
            self.cleanup_session(&mut inner, &id);
        }
        let old: Vec<String> = inner.uploads.iter().filter(|upload| upload.updated_at < cutoff).map(|upload| upload.id.clone()).collect();
        for id in old {
            self.delete_staged(&mut inner, &id);
        }
        inner.ops.retain(|op| op.status == "running" || op.updated_at >= cutoff);
        let tracked: HashSet<PathBuf> = inner.uploads.iter().map(|upload| upload.path.clone()).collect();
        self.staging.sweep(false, cutoff, &tracked);
        drop(inner);
        self.arm();
    }

    /// Arms one timer for the soonest time something expires, and none when nothing is kept.
    pub(crate) fn arm(&self) {
        let mut inner = self.inner.lock();
        let soonest = inner
            .sessions
            .iter()
            .map(|session| session.updated_at)
            .chain(inner.uploads.iter().map(|upload| upload.updated_at))
            .chain(inner.ops.iter().filter(|op| op.status != "running").map(|op| op.updated_at))
            .min()
            .map(|at| at + self.ttl_ms + 1);
        if self.closed.load(Ordering::SeqCst) || soonest.is_none() {
            if let Some((_, timer)) = inner.timer.take() {
                timer.abort();
            }
            return;
        }
        let Some(due) = soonest else { return };
        if inner.timer.as_ref().is_some_and(|(armed, _)| *armed == due) {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        if let Some((_, timer)) = inner.timer.take() {
            timer.abort();
        }
        let me = self.me.clone();
        let wait = u64::try_from((due - self.now()).max(0)).unwrap_or(0);
        let timer = runtime.spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
            if let Some(me) = me.upgrade() {
                me.inner.lock().timer = None;
                me.sweep_expired();
            }
        });
        inner.timer = Some((due, timer));
    }

    /// Stops everything under way and leaves nothing behind: no file, no review, no answer.
    pub async fn close(self: &Arc<Self>) {
        self.closed.store(true, Ordering::SeqCst);
        let controllers: Vec<CancellationToken> = self.inner.lock().controllers.iter().map(|(_, cancel)| cancel.clone()).collect();
        for cancel in controllers {
            cancel.cancel();
        }
        self.running.close();
        self.running.wait().await;
        let me = self.clone();
        // A chunk that is being written and a review that is being confirmed end whole; then the rest goes.
        let _ = tokio::task::spawn_blocking(move || {
            let _writing = me.upload_gate.lock();
            let _confirming = me.confirm_gate.lock();
            let mut inner = me.inner.lock();
            if let Some((_, timer)) = inner.timer.take() {
                timer.abort();
            }
            inner.controllers.clear();
            inner.active.clear();
            inner.ops.clear();
            inner.sessions.clear();
            inner.uploads.clear();
            me.staging.sweep(true, 0, &HashSet::new());
        })
        .await;
    }

    // ── The chunked upload of an archive (a gate of 100 MiB for a phone that sends 25 at most) ──

    /// Appends one chunk to a staged archive. The first chunk starts it; the last says that it is whole.
    pub fn upload_chunk(&self, bot_id: Option<&str>, chunk: &Value) -> Result<Value> {
        let _writing = self.upload_gate.lock();
        let ws = self.open_for_work()?;
        let bot_id = self.known_bot(&ws, bot_id)?;
        if !chunk.is_object() {
            return Err(Error::new("Invalid upload chunk."));
        }
        let upload_id = js::trim(&text_of(chunk.at("uploadId"))).to_owned();
        if !is_uuid(&upload_id) {
            return Err(Error::new("Upload id must be a UUID."));
        }
        let name = safe_upload_name(chunk.at("name"));
        if !name.to_lowercase().ends_with(".zip") {
            return Err(Error::new("Choose a .zip export archive."));
        }
        let offset = js::to_number(chunk.at("offset"));
        if !offset.is_finite() || offset.fract() != 0.0 || offset < 0.0 {
            return Err(Error::new("Invalid chunk offset."));
        }
        let offset = offset as u64;
        let bytes = decode_base64_chunk(chunk.at("data")).map_err(Error::new)?;
        let last = chunk.at("last") == &Value::Bool(true);

        self.sweep_expired();
        let now = self.now();
        let path;
        let first;
        {
            let mut inner = self.inner.lock();
            match inner.uploads.iter().position(|upload| upload.id == upload_id) {
                None => {
                    if offset != 0 {
                        return Err(Error::new("Upload must start at offset 0."));
                    }
                    if inner.uploads.len() >= MAX_CONCURRENT_UPLOADS {
                        let oldest = inner.uploads.iter().min_by_key(|upload| upload.updated_at).map(|upload| upload.id.clone());
                        if let Some(oldest) = oldest {
                            self.delete_staged(&mut inner, &oldest);
                        }
                    }
                    self.staging.ensure_folders()?;
                    let file = self.staging.path_for(&upload_id);
                    self.staging.clear_for_new(&file)?;
                    inner.uploads.push(Upload {
                        id: upload_id.clone(),
                        bot_id: bot_id.clone(),
                        name: name.clone(),
                        path: file.clone(),
                        size: 0,
                        done: false,
                        updated_at: now,
                    });
                    path = file;
                    first = true;
                }
                Some(at) => {
                    let upload = &inner.uploads[at];
                    if upload.bot_id != bot_id {
                        return Err(Error::new("Upload belongs to another bot."));
                    }
                    if upload.done {
                        return Err(Error::new("Upload is already complete."));
                    }
                    if offset != upload.size {
                        self.delete_staged(&mut inner, &upload_id);
                        return Err(Error::new("Upload chunk arrived out of order. Try again."));
                    }
                    path = upload.path.clone();
                    first = upload.size == 0;
                }
            }
            let size = inner.uploads.iter().find(|upload| upload.id == upload_id).map_or(0, |upload| upload.size);
            let max = self.zip.max_zip_bytes;
            if size + bytes.len() as u64 > max {
                self.delete_staged(&mut inner, &upload_id);
                return Err(Error::new(format!("ZIP archive exceeds the {} MiB limit.", js::round(max as f64 / (1024.0 * 1024.0)) as u64)));
            }
        }

        let written = self.staging.append(&path, &bytes, first);
        let mut inner = self.inner.lock();
        if let Err(error) = written {
            self.delete_staged(&mut inner, &upload_id);
            return Err(error);
        }
        let Some(upload) = inner.uploads.iter_mut().find(|upload| upload.id == upload_id) else {
            // Cancelled or swept while the chunk was being written: the file it made goes too.
            self.staging.delete(&path);
            return Err(Error::new("Staged upload path is invalid."));
        };
        upload.size += bytes.len() as u64;
        upload.updated_at = now;
        upload.done = last;
        let answer = json!({"uploadId": upload_id.clone(), "name": upload.name.clone(), "size": upload.size, "done": upload.done});
        if last && upload.size == 0 {
            self.delete_staged(&mut inner, &upload_id);
            return Err(Error::new("ZIP archive is empty."));
        }
        drop(inner);
        self.arm();
        Ok(answer)
    }

    // ── Asking what became of an operation, and stopping it ──

    /// What a parse that was given an operation id has come to: it is read again after a dropped connection.
    pub fn status(&self, bot_id: Option<&str>, operation_id: &Value) -> Result<Value> {
        let ws = self.workspace()?;
        let bot_id = self.known_bot(&ws, bot_id)?;
        let id = js::trim(&text_of(operation_id)).to_owned();
        if !is_uuid(&id) {
            return Err(Error::new("Invalid operation id."));
        }
        self.sweep_expired();
        let inner = self.inner.lock();
        let Some(state) = inner.ops.iter().find(|op| op.id == id && op.bot_id == bot_id) else {
            return Ok(json!({"status": "missing", "operationId": id}));
        };
        let mut answer = json!({"status": state.status, "operationId": id});
        if let Some(result) = state.result.as_ref().filter(|result| bk_base::json::truthy(result)) {
            answer.as_object_mut().map(|map| map.insert("result".into(), result.clone()));
        }
        if let Some(error) = state.error.as_ref().filter(|error| !error.is_empty()) {
            answer.as_object_mut().map(|map| map.insert("error".into(), error.as_str().into()));
        }
        Ok(answer)
    }

    /// Stops a parse, forgets a review, or removes a staged archive, by the id of the operation, of the review or of the upload.
    pub fn cancel(&self, bot_id: Option<&str>, target: &Value) -> Result<Value> {
        let ws = self.workspace()?;
        let bot_id = self.known_bot(&ws, bot_id)?;
        let id = js::trim(&text_of(target)).to_owned();
        let ok = || Ok(json!({"ok": true}));
        if id.is_empty() {
            return ok();
        }
        let now = self.now();
        let mut inner = self.inner.lock();

        if let Some(at) = inner.active.iter().position(|op| op.id == id && op.bot_id == bot_id) {
            let op = inner.active.remove(at);
            set_state(&mut inner, &id, &bot_id, "cancelled", None, now);
            op.cancel.cancel();
            if let Some(upload_id) = op.upload_id {
                self.delete_staged(&mut inner, &upload_id);
            }
            drop(inner);
            self.arm();
            return ok();
        }
        if let Some(existing) = inner.ops.iter().find(|op| op.id == id && op.bot_id == bot_id) {
            let import_id = existing.result.as_ref().and_then(|result| result.text("importId")).map(str::to_owned);
            if let Some(import_id) = import_id {
                self.cleanup_session(&mut inner, &import_id);
            }
            set_state(&mut inner, &id, &bot_id, "cancelled", None, now);
            drop(inner);
            self.arm();
            return ok();
        }
        if is_import_id(&id) {
            inner.ops.retain(|op| op.result.as_ref().and_then(|result| result.text("importId")) != Some(id.as_str()));
            if inner.sessions.iter().any(|session| session.id == id && session.bot_id == bot_id) {
                self.cleanup_session(&mut inner, &id);
            }
            drop(inner);
            self.arm();
            return ok();
        }
        if is_uuid(&id) {
            let stopped: Vec<(String, CancellationToken)> = inner
                .active
                .iter()
                .filter(|op| op.bot_id == bot_id && op.upload_id.as_deref() == Some(id.as_str()))
                .map(|op| (op.id.clone(), op.cancel.clone()))
                .collect();
            inner.active.retain(|op| !(op.bot_id == bot_id && op.upload_id.as_deref() == Some(id.as_str())));
            for (op_id, cancel) in stopped {
                set_state(&mut inner, &op_id, &bot_id, "cancelled", None, now);
                cancel.cancel();
            }
            if inner.uploads.iter().any(|upload| upload.id == id && upload.bot_id == bot_id) {
                inner.sessions.retain(|session| session.upload_id.as_deref() != Some(id.as_str()));
                self.delete_staged(&mut inner, &id);
            }
            drop(inner);
            self.arm();
        }
        ok()
    }
}

/// Whether a text is the id of a review: `imp_` and 8 to 64 letters, digits, `_` and `-`.
pub fn is_import_id(text: &str) -> bool {
    text.strip_prefix("imp_")
        .is_some_and(|rest| (8..=64).contains(&rest.len()) && rest.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'))
}

/// Sets what is told of an operation, where it was or as a new one.
pub(crate) fn set_state(inner: &mut Inner, id: &str, bot_id: &str, status: &'static str, outcome: Option<(Option<Value>, Option<String>)>, now: i64) {
    let (result, error) = outcome.unwrap_or((None, None));
    let state = OpState { id: id.to_owned(), bot_id: bot_id.to_owned(), status, result, error, updated_at: now };
    match inner.ops.iter().position(|op| op.id == id) {
        Some(at) => inner.ops[at] = state,
        None => inner.ops.push(state),
    }
}
