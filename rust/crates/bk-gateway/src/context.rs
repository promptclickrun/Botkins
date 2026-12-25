//! Each Botkins session's fitting state, kept across restarts. Follows `BotkinsContexts` in
//! `desktop/desktop/harness/botkins-context.mjs`.
//!
//! The engine keeps the whole conversation and none of what the gateway left out, so each session's
//! state is kept in a file of its own in Botkins' data folder (`<dir>/<bridge>.json`). A restart then
//! sends the conversation as it was last sent, and the cached prefix holds.
//!
//! An image left out or a result given back is written at once (they are rare, and losing one would send
//! the whole conversation differently); a new meter line within ten seconds; the time of the last
//! request at most every half minute; all of it by `flush`. A one-off session
//! (`settings.temporary`) is never written.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, MutexGuard},
    time::Duration,
};

use bk_base::{Json, Value, js, now_ms};
use indexmap::IndexMap;
use regex::Regex;
use serde_json::json;
use tokio::task::JoinHandle;

use crate::images::ImageCapState;

/// The most sessions whose state is held in memory; the least recently used goes first (its file stays).
const MAX_SESSIONS: usize = 256;
/// A session's file not written for this long is removed: the model's cache of that chat is long gone.
pub const KEPT_DAYS: f64 = 30.0;
/// How long the time of a session's last request waits to be written.
const TOUCH_MS: i64 = 30_000;
/// How long a new meter line waits to be written (one comes with every tool round).
const SOON_MS: i64 = 10_000;
/// The most meter lines a session keeps; the oldest goes first.
const MAX_METER_LINES: usize = 2000;
/// The most cleared results and left-out images a session's file holds; the oldest go first.
const MAX_KEPT: usize = 4000;

static FILE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$").expect("a fixed pattern"));

/// One session's state.
#[derive(Clone, Debug, Default)]
pub struct ContextState {
    /// The images it left out.
    pub images: ImageCapState,
    /// The tool results a release up to 0.18.4 cleared and this chat hasn't got back: call id → stub.
    pub cleared: IndexMap<String, String>,
    /// The model meter's lines: call id → line.
    pub meter: IndexMap<String, String>,
    /// `{ compaction, contextWindow, temporary }`, set when the session opens.
    pub settings: Option<Value>,
    /// How much of the conversation its last compaction kept and how large its last request was, in the
    /// session's own terms: every request from then on starts the same, also after a restart.
    pub kept: Option<Value>,
    /// When it last reached the model, in ms; 0 for never.
    pub last_at: i64,
}

impl ContextState {
    fn temporary(&self) -> bool {
        self.settings.as_ref().is_some_and(|settings| settings.yes("temporary"))
    }
}

/// A session's state, shared by the requests that use it.
pub type SharedState = Arc<Mutex<ContextState>>;

/// Lets go of a map's or set's oldest entries past `max`.
fn cap<T>(count: usize, max: usize, mut remove_first: impl FnMut() -> T) {
    for _ in 0..count.saturating_sub(max) {
        remove_first();
    }
}

fn pairs(value: &Value) -> IndexMap<String, String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|pair| {
            let pair = pair.as_array()?;
            Some((pair.first()?.as_str()?.to_owned(), pair.get(1)?.as_str()?.to_owned()))
        })
        .collect()
}

/// Writes a file whole or not at all (a temporary file, then a rename), readable by this user only.
/// It is not flushed to disk: this state is a hint that saves a cache, written many times an hour,
/// and a file lost to a power cut costs one request's cache.
fn write_whole(file: &Path, text: &str) -> std::io::Result<()> {
    use bk_base::os::OpenOptionsExt;
    use std::io::Write;
    let temp = PathBuf::from(format!("{}.{}.tmp", file.display(), std::process::id()));
    let written = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&temp)
        .and_then(|mut handle| handle.write_all(text.as_bytes()))
        .and_then(|()| bk_base::os::rename(&temp, file));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written
}

fn make_dir(dir: &Path) -> std::io::Result<()> {
    use bk_base::os::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

#[derive(Default)]
struct Inner {
    by_bridge: IndexMap<String, SharedState>,
    dir: Option<PathBuf>,
    /// Sessions with something waiting to be written, each with the time it is due.
    touched: HashMap<String, i64>,
    timer: Option<(JoinHandle<()>, i64)>,
    /// Whether a failed write was said already: once for a folder, not with every request.
    complained: bool,
}

/// Each Botkins session's fitting state, by its bridge name.
#[derive(Clone)]
pub struct BotkinsContexts {
    inner: Arc<Mutex<Inner>>,
    max: usize,
}

impl Default for BotkinsContexts {
    fn default() -> Self {
        Self::new(MAX_SESSIONS, None)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl BotkinsContexts {
    /// A registry that holds at most `max` sessions in memory and, with `dir`, keeps each in a file there.
    pub fn new(max: usize, dir: Option<&Path>) -> Self {
        let contexts = Self { inner: Arc::new(Mutex::new(Inner::default())), max };
        if let Some(dir) = dir {
            contexts.keep_in(dir);
        }
        contexts
    }

    /// Keeps the sessions' state in `dir` from now on (the app's data folder; set once, at start).
    pub fn keep_in(&self, dir: &Path) {
        {
            let mut inner = lock(&self.inner);
            inner.dir = Some(dir.to_owned());
            inner.complained = false;
        }
        // Not writable: `write` says so, once, when something is to be kept.
        let _ = make_dir(dir);
        self.sweep(KEPT_DAYS, now_ms());
    }

    fn file(inner: &Inner, bridge: &str) -> Option<PathBuf> {
        inner.dir.as_ref().filter(|_| FILE_NAME.is_match(bridge)).map(|dir| dir.join(format!("{bridge}.json")))
    }

    /// A session's state as its file holds it: none for no file, a damaged one or an older shape.
    fn read(inner: &Inner, bridge: &str) -> Option<ContextState> {
        let file = Self::file(inner, bridge)?;
        // A damaged file only costs one request's cache.
        let kept: Value = serde_json::from_str(&fs::read_to_string(file).ok()?).ok()?;
        if kept.at("v").as_i64() != Some(1) {
            return None;
        }
        let mut state = ContextState::default();
        for key in kept.texts("images") {
            state.images.evicted.insert(key.to_owned());
        }
        state.cleared = pairs(kept.at("cleared"));
        state.meter = pairs(kept.at("meter"));
        state.kept = Some(kept.at("kept").clone()).filter(Value::is_object);
        if let Some(at) = kept.number("lastAt").filter(|at| at.is_finite() && *at > 0.0) {
            state.last_at = at as i64;
        }
        Some(state)
    }

    /// The bridge's state, read from its file or made on first use. None without a bridge.
    pub fn state(&self, bridge: &str) -> Option<SharedState> {
        if bridge.is_empty() {
            return None;
        }
        let mut inner = lock(&self.inner);
        let state = match inner.by_bridge.shift_remove(bridge) {
            Some(state) => state,
            None => Arc::new(Mutex::new(Self::read(&inner, bridge).unwrap_or_default())),
        };
        inner.by_bridge.insert(bridge.to_owned(), state.clone());
        while inner.by_bridge.len() > self.max {
            let Some(oldest) = inner.by_bridge.keys().next().cloned() else { break };
            // Let go from memory only: what waits to be written is written first.
            if inner.touched.remove(&oldest).is_some() {
                Self::write(&mut inner, &oldest);
            }
            inner.by_bridge.shift_remove(&oldest);
        }
        Some(state)
    }

    /// Sets a session's settings: `{ compaction, contextWindow, temporary }`.
    pub fn set(&self, bridge: &str, settings: Value) {
        if let Some(state) = self.state(bridge) {
            lock(&state).settings = Some(settings);
        }
    }

    /// The state held in memory, if any.
    pub fn get(&self, bridge: &str) -> Option<SharedState> {
        lock(&self.inner).by_bridge.get(bridge).cloned()
    }

    /// Forgets a session, and removes its file: a deleted chat, or a one-off session that ended.
    pub fn delete(&self, bridge: &str) {
        let mut inner = lock(&self.inner);
        inner.by_bridge.shift_remove(bridge);
        inner.touched.remove(bridge);
        if let Some(file) = Self::file(&inner, bridge) {
            let _ = fs::remove_file(file);
        }
    }

    /// Says a session's state was used for a request. `changed`: what is sent changed (written
    /// now); otherwise only the time of its last request did (written within half a minute).
    pub fn keep(&self, bridge: &str, changed: bool) {
        let mut inner = lock(&self.inner);
        let Some(state) = inner.by_bridge.get(bridge).cloned() else { return };
        if lock(&state).temporary() || Self::file(&inner, bridge).is_none() {
            return;
        }
        if changed {
            inner.touched.remove(bridge);
            Self::write(&mut inner, bridge);
            return;
        }
        drop(inner);
        self.later(bridge, TOUCH_MS);
    }

    /// Has a session's state written within `ms`, with whatever else is due by then.
    pub fn later(&self, bridge: &str, ms: i64) {
        let due = now_ms() + ms;
        let mut inner = lock(&self.inner);
        let entry = inner.touched.entry(bridge.to_owned()).or_insert(i64::MAX);
        *entry = (*entry).min(due);
        if inner.timer.as_ref().is_some_and(|(_, at)| *at <= due) {
            return;
        }
        if let Some((timer, _)) = inner.timer.take() {
            timer.abort();
        }
        inner.timer = self.timer(due, ms);
    }

    /// A timer that has what is due written. It needs a running runtime; without one `flush` is
    /// the caller's.
    fn timer(&self, due: i64, ms: i64) -> Option<(JoinHandle<()>, i64)> {
        let runtime = tokio::runtime::Handle::try_current().ok()?;
        let this = self.clone();
        let handle = runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)).await;
            this.flush(now_ms());
        });
        Some((handle, due))
    }

    /// Writes what waits to be written: everything (the app is stopping), or what is due by `now`.
    pub fn flush(&self, now: i64) {
        let mut inner = lock(&self.inner);
        if let Some((timer, _)) = inner.timer.take() {
            timer.abort();
        }
        let mut next = i64::MAX;
        let waiting: Vec<(String, i64)> = inner.touched.iter().map(|(bridge, due)| (bridge.clone(), *due)).collect();
        for (bridge, due) in waiting {
            if due > now {
                next = next.min(due);
                continue;
            }
            inner.touched.remove(&bridge);
            Self::write(&mut inner, &bridge);
        }
        if next != i64::MAX {
            inner.timer = self.timer(next, (next - now_ms()).max(0));
        }
    }

    /// Writes everything that waits, as the app stops.
    pub fn flush_all(&self) {
        self.flush(i64::MAX);
    }

    fn write(inner: &mut Inner, bridge: &str) {
        let Some(state) = inner.by_bridge.get(bridge).cloned() else { return };
        let Some(file) = Self::file(inner, bridge) else { return };
        let mut state = lock(&state);
        if state.temporary() {
            return;
        }
        // The file holds what memory holds: past the limit the oldest go from both.
        cap(state.cleared.len(), MAX_KEPT, || state.cleared.shift_remove_index(0));
        cap(state.images.evicted.len(), MAX_KEPT, || state.images.evicted.shift_remove_index(0));
        let mut record = json!({
            "v": 1,
            "lastAt": state.last_at,
            "images": state.images.evicted.iter().collect::<Vec<_>>(),
            "cleared": state.cleared.iter().map(|(id, stub)| json!([id, stub])).collect::<Vec<_>>(),
            "meter": state.meter.iter().map(|(id, line)| json!([id, line])).collect::<Vec<_>>(),
        });
        if let Some(kept) = &state.kept {
            record["kept"] = kept.clone();
        }
        let text = js::stringify(&record);
        drop(state);
        let dir = inner.dir.clone();
        let written = match write_whole(&file, &text) {
            // The folder went (a cleaned-up data folder): made again, once.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                dir.as_deref().map_or(Err(error), |dir| make_dir(dir).and_then(|()| write_whole(&file, &text)))
            }
            other => other,
        };
        match written {
            Ok(()) => inner.complained = false,
            Err(error) => {
                // Not kept this time: the state in memory still serves this run.
                if !inner.complained {
                    tracing::error!(
                        "Botkins context: couldn't keep a chat's request state ({error}). After a restart its chats start their next request anew."
                    );
                }
                inner.complained = true;
            }
        }
    }

    /// Removes the files no session wrote for `days`. Returns how many.
    pub fn sweep(&self, days: f64, now: i64) -> usize {
        let Some(dir) = lock(&self.inner).dir.clone() else { return 0 };
        let Ok(entries) = fs::read_dir(&dir) else { return 0 };
        let mut removed = 0;
        for entry in entries.flatten() {
            let modified = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|since| since.as_secs_f64() * 1000.0);
            if modified.is_none_or(|at| (now as f64) - at < days * 86_400_000.0) {
                continue;
            }
            if fs::remove_file(entry.path()).is_ok() {
                removed += 1;
            }
        }
        removed
    }

    /// The model meter's line for a tool result: the one it was first sent with, or `make()` kept as
    /// that line (none is made when `make` gives none). A line, once sent, goes with its result on
    /// every later request.
    pub fn meter_line(&self, bridge: &str, id: &str, make: Option<&dyn Fn() -> Option<String>>) -> Option<String> {
        let state = self.state(bridge)?;
        if id.is_empty() {
            return None;
        }
        let mut held = lock(&state);
        let kept = held.meter.get(id).cloned();
        if kept.as_ref().is_some_and(|kept| !kept.is_empty()) || make.is_none() {
            return kept;
        }
        let line = make?().filter(|line| !line.is_empty())?;
        cap(held.meter.len() + 1, MAX_METER_LINES, || held.meter.shift_remove_index(0));
        held.meter.insert(id.to_owned(), line.clone());
        let temporary = held.temporary();
        drop(held);
        if !temporary && Self::file(&lock(&self.inner), bridge).is_some() {
            self.later(bridge, SOON_MS);
        }
        Some(line)
    }
}
