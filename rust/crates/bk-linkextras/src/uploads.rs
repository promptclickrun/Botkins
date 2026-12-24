//! Files a phone sends to the computer, to attach to a message. Follows `uploads.mjs`.
//!
//! They are kept per phone: `<dir>/uploads/<deviceId>/<id>-<name>`. A small file is one call. A
//! larger one goes in parts with the same id. Files are private to the phone that sent them: a
//! message may attach only a file from its own phone's folder ([`Uploads::own_file`]).
//!
//! A phone may name a file with its own `uploadId` (an RFC 4122 UUID). Such a file is written to
//! `<dest>.partial` and committed with a hard link, then the partial is removed, so a phone that
//! sends the same file again (its answer was lost) gets the same record back instead of a second
//! copy: 409 when the bytes differ, 507 when the computer doesn't have enough free space.
//!
//! Uploads are bounded in size (a file, a call, the free space left), in number (files open at
//! once, receipts kept) and in time (an idle upload goes after ten minutes, a finished file that no
//! chat names after a week). A write that fails leaves no half file behind.

use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, LazyLock},
    time::{Duration, SystemTime},
};

use bk_base::{Error, Json, Result, Value, js, now_ms};
use bk_core::{BoxFuture, Workspace};
use bk_methods::access::failure;
use bk_state::Docs;
use indexmap::{IndexMap, IndexSet};
use parking_lot::Mutex;
use regex::Regex;
use sha2::{Digest, Sha256};
use tokio::task::JoinHandle;
use unicode_normalization::UnicodeNormalization;

use crate::{
    Route,
    util::{object, random_id, safe_integer},
};

/// The most one call carries.
pub const MAX_CALL: usize = 4 * 1024 * 1024;
const MB: u64 = 1024 * 1024;
const NAME_MAX: usize = 120;
const PARTIAL: &str = ".partial";

static UPLOAD_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").expect("a fixed pattern"));
// Kinds a browser or viewer would run or render as a page. They are kept as plain bytes instead.
static ACTIVE_TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)^(text/html|image/svg\+xml|application/xhtml\+xml|(text|application)/(x-)?(javascript|ecmascript))(?-u:\b)").expect("a fixed pattern")
});
static ACTIVE_EXTENSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)\.(html?|xhtml|xht|svgz?|m?js|cjs)$").expect("a fixed pattern"));
static RESERVED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.[^\n\r\u{2028}\u{2029}]*)?$").expect("a fixed pattern"));
static DEVICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_-]{1,60}$").expect("a fixed pattern"));

/// The code of a refusal the phone tells apart by its status: 409 (a different file had this
/// upload id, or a part doesn't fit) and 507 (no room).
pub fn failure_with_status(message: &str, status: u16) -> Error {
    Error::coded(format!("failure:{status}"), message)
}

/// The status of a refusal made by [`failure_with_status`].
pub fn status_of(error: &Error) -> Option<u16> {
    error.code()?.strip_prefix("failure:")?.parse().ok()
}

fn conflict() -> Error {
    failure_with_status("That part doesn't match the upload. Send the file again.", 409)
}

fn no_room() -> Error {
    failure_with_status("Not enough free space on your computer. Free up space and try again.", 507)
}

/// A name as a file name on any system: no folders, no control characters, nothing hidden, not too long.
pub fn safe_name(value: &str) -> String {
    let normal: String = value.nfc().collect();
    let slashed = normal.replace('\\', "/");
    let last = slashed.rsplit('/').next().unwrap_or_default();
    let cleaned: String = last
        .chars()
        .filter(|c| !matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'))
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { c })
        .collect();
    let trimmed = js::trim(&cleaned).trim_start_matches('.');
    let mut name = trimmed.trim_end_matches(['.', ' ']).to_owned();
    if RESERVED.is_match(&name) {
        name.insert(0, '_');
    }
    if js::len(&name) > NAME_MAX {
        let dot = name.rfind('.').map(|byte| js::len(&name[..byte]));
        let extension =
            dot.filter(|dot| *dot > 0 && js::len(&name) - dot <= 20).map(|dot| js::slice(&name, dot, js::len(&name)).to_owned()).unwrap_or_default();
        // Cut by UTF-16 units, then by whole characters (`Array.from` drops a split pair).
        name = format!("{}{extension}", js::head(&name, NAME_MAX - js::len(&extension)));
    }
    if name.is_empty() { "file".into() } else { name }
}

/// A name that opens as plain bytes: a page, picture or script that could run is given ".bin".
pub fn inert_name(name: &str, kind: Option<&str>) -> String {
    let safe = safe_name(name);
    if !ACTIVE_EXTENSION.is_match(&safe) && !kind.is_some_and(|kind| ACTIVE_TYPE.is_match(js::trim(kind))) {
        return safe;
    }
    safe_name(&format!("{}.bin", js::head(&safe, NAME_MAX - 4)))
}

/// A body of base64 (either alphabet, with or without padding) as bytes, as `Buffer.from` reads it.
pub fn base64_bytes(data: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() / 4 * 3 + 3);
    let (mut bits, mut have) = (0u32, 0u32);
    for byte in data.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => break,
        };
        bits = (bits << 6) | u32::from(value);
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
            bits &= (1 << have) - 1;
        }
    }
    out
}

fn decode(data: Option<&Value>) -> Result<Vec<u8>> {
    let Some(data) = data.and_then(Value::as_str) else { return Err(failure("That file can't be sent.")) };
    let well_formed = {
        let body = data.trim_end_matches('=');
        data.len() - body.len() <= 2 && body.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'_' | b'-'))
    };
    if js::len(data) > MAX_CALL.div_ceil(3) * 4 || !well_formed {
        return Err(failure("Send up to 4 MB at a time."));
    }
    let bytes = base64_bytes(data);
    if bytes.len() > MAX_CALL {
        return Err(failure("Send up to 4 MB at a time."));
    }
    Ok(bytes)
}

/// `inertName(input.name, input.type)`: a name that isn't text is read as JavaScript's `String` does.
fn name_for(input: &Value) -> String {
    let name = match input.get("name") {
        None | Some(Value::Null) => String::new(),
        Some(other) => js::string(other),
    };
    inert_name(&name, input.at("type").as_str())
}

fn clean_device(id: &str) -> Result<&str> {
    if DEVICE.is_match(id) { Ok(id) } else { Err(failure("This phone isn't paired.")) }
}

fn sha256_of(path: &Path) -> std::io::Result<String> {
    let mut hash = Sha256::new();
    let mut file = File::open(path)?;
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    Ok(hex(&hash.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// How much room is left for a file in a folder.
pub type Available = Arc<dyn Fn(&Path) -> std::io::Result<u64> + Send + Sync>;

#[cfg(unix)]
fn available_bytes(folder: &Path) -> std::io::Result<u64> {
    let stat = rustix::fs::statvfs(folder)?;
    Ok(stat.f_bavail.saturating_mul(stat.f_bsize))
}

#[cfg(windows)]
fn available_bytes(folder: &Path) -> std::io::Result<u64> {
    Ok(bk_base::os::disk_space(folder)?.0)
}

/// Which of some paths a chat or a task still names. With it, a file older than the age goes only
/// when no chat names it, and nothing goes when the check fails.
pub trait References: Send + Sync {
    fn named(&self, paths: Vec<String>) -> BoxFuture<Result<HashSet<String>>>;
}

/// What the workspace names: the attachments of its tasks and of every message it has kept.
pub struct WorkspaceReferences {
    ws: Arc<Workspace>,
}

impl WorkspaceReferences {
    pub fn new(ws: &Arc<Workspace>) -> Self {
        Self { ws: ws.clone() }
    }
}

/// How many messages are read at once; others have the connection between slices.
pub const REFERENCE_SLICE: usize = 64;

/// What is still looked for, and what was found.
struct Wanted {
    /// By a path as it appears inside a message's JSON, so a match there is a match on the path itself.
    left: IndexMap<String, String>,
    found: HashSet<String>,
}

impl Wanted {
    fn new(paths: Vec<String>) -> Self {
        let left = paths.into_iter().map(|path| (js::stringify(&Value::String(path.clone())).trim_matches('"').to_owned(), path)).collect();
        Self { left, found: HashSet::new() }
    }

    fn look(&mut self, text: &str) {
        let found = &mut self.found;
        self.left.retain(|needle, path| {
            let hit = text.contains(needle.as_str());
            if hit {
                found.insert(path.clone());
            }
            !hit
        });
    }
}

impl References for WorkspaceReferences {
    /// Reads the tasks' attachments, then the saved messages 64 rows at a time (after what is waiting to
    /// be saved was), so a large history never holds up the app. A failed read fails the whole check.
    fn named(&self, paths: Vec<String>) -> BoxFuture<Result<HashSet<String>>> {
        let ws = self.ws.clone();
        Box::pin(async move {
            let attached: Vec<String> = ws
                .read()
                .docs(Docs::Tasks)
                .iter()
                .filter(|task| !task.list("attachments").is_empty())
                .map(|task| js::stringify(task.at("attachments")))
                .collect();
            let mut wanted = Wanted::new(paths);
            for slice in attached.chunks(REFERENCE_SLICE) {
                if wanted.left.is_empty() {
                    break;
                }
                slice.iter().for_each(|text| wanted.look(text));
                tokio::task::yield_now().await;
            }
            if wanted.left.is_empty() {
                return Ok(wanted.found);
            }
            ws.store().flush().await?;
            // All messages may be read for it, and who tidies up can have the connection for a minute.
            let looked = tokio::task::spawn_blocking(move || -> Result<HashSet<String>> {
                let mut after = 0i64;
                while !wanted.left.is_empty() {
                    let rows = ws
                        .store()
                        .query_long("SELECT rowid AS id, data FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?", &[after.into(), REFERENCE_SLICE.into()])?;
                    rows.iter().filter_map(|row| row.get(1).and_then(Value::as_str)).for_each(|data| wanted.look(data));
                    let Some(last) = rows.last().filter(|_| rows.len() >= REFERENCE_SLICE) else { break };
                    after = last.first().and_then(Value::as_i64).unwrap_or(after);
                }
                Ok(wanted.found)
            });
            looked.await.map_err(|_| Error::system("the messages could not be looked through"))?
        })
    }
}

/// What bounds the uploads.
#[derive(Clone, Debug)]
pub struct Limits {
    /// The most one file may weigh when it is sent through the relay or a legacy transfer.
    pub file: u64,
    /// Free space that is never filled.
    pub reserve: u64,
    /// The unfinished files a phone may have at once.
    pub open: usize,
    /// How long a finished file is kept without a chat that names it.
    pub age_ms: i64,
    /// How long an unfinished file waits for its next part.
    pub idle_ms: i64,
    /// The same for a direct transfer, which may outlive a network change.
    pub direct_idle_ms: i64,
}

impl Default for Limits {
    fn default() -> Self {
        Self { file: 25 * MB, reserve: 256 * MB, open: 8, age_ms: 7 * 24 * 60 * 60_000, idle_ms: 10 * 60_000, direct_idle_ms: 24 * 60 * 60_000 }
    }
}

/// What an [`Uploads`] is made with.
pub struct UploadsOptions {
    /// The data folder; files go in `uploads` under it.
    pub dir: PathBuf,
    pub limits: Limits,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    pub referenced: Option<Arc<dyn References>>,
    pub available: Available,
}

impl UploadsOptions {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            limits: Limits::default(),
            now: Arc::new(now_ms),
            log: Arc::new(|_| {}),
            referenced: None,
            available: Arc::new(available_bytes),
        }
    }
}

#[derive(Clone, Debug)]
struct Entry {
    path: PathBuf,
    partial: Option<PathBuf>,
    upload_id: Option<String>,
    name: String,
    size: u64,
    total_bytes: Option<i64>,
    fresh: bool,
    used: i64,
}

impl Entry {
    fn file(&self) -> &Path {
        self.partial.as_deref().unwrap_or(&self.path)
    }
}

struct Receipt {
    result: Value,
    digest: String,
    offset: i64,
    last: Option<Value>,
    total_bytes: Option<i64>,
    used: i64,
}

#[derive(Default)]
struct Held {
    /// `<device>/<id>`
    open: IndexMap<String, Entry>,
    /// The last acknowledged continuation per transfer, the final part included.
    receipts: IndexMap<String, Receipt>,
    /// Phones that were removed.
    gone: IndexSet<String>,
    /// Files attached to a message while a collection runs: they are kept.
    claimed: HashSet<String>,
    collecting: bool,
}

/// The files phones sent.
pub struct Uploads {
    root: PathBuf,
    limits: Limits,
    options: UploadsOptions,
    held: Mutex<Held>,
    /// Calls are handled one at a time.
    gate: tokio::sync::Mutex<()>,
    timer: Mutex<Option<JoinHandle<()>>>,
}

fn is_exists(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::AlreadyExists
}

/// A call's `last`: whether it ends the file, given whether it starts one.
fn ends(last: Option<&Value>, starts: bool) -> bool {
    last == Some(&Value::Bool(true)) || (starts && last != Some(&Value::Bool(false)))
}

impl Uploads {
    /// Opens the folder's bookkeeping, cleans up what was left, and keeps cleaning every ten minutes.
    pub fn open(options: UploadsOptions) -> Arc<Self> {
        let me = Arc::new(Self {
            root: options.dir.join("uploads"),
            limits: options.limits.clone(),
            held: Mutex::new(Held::default()),
            gate: tokio::sync::Mutex::new(()),
            timer: Mutex::new(None),
            options,
        });
        me.sweep();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let weak = Arc::downgrade(&me);
            *me.timer.lock() = Some(runtime.spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(10 * 60)).await;
                    let Some(me) = weak.upgrade() else { break };
                    me.sweep();
                }
            }));
        }
        me
    }

    /// Stops the cleaning.
    pub fn dispose(&self) {
        if let Some(timer) = self.timer.lock().take() {
            timer.abort();
        }
    }

    fn now(&self) -> i64 {
        (self.options.now)()
    }

    fn log(&self, line: &str) {
        (self.options.log)(line);
    }

    /// A phone's folder.
    pub fn folder(&self, device: &str) -> Result<PathBuf> {
        Ok(self.root.join(clean_device(device)?))
    }

    fn idle_of(&self, total_bytes: Option<i64>) -> i64 {
        if total_bytes.is_some_and(|total| total != 0) { self.limits.direct_idle_ms } else { self.limits.idle_ms }
    }

    /// A paused direct transfer may outlive a network change. Its retry receipt is kept as long.
    pub fn expire(&self) {
        let now = self.now();
        let gone: Vec<PathBuf> = {
            let mut held = self.held.lock();
            held.receipts.retain(|_, receipt| now - receipt.used <= self.idle_of(receipt.total_bytes));
            let old: Vec<String> =
                held.open.iter().filter(|(_, entry)| now - entry.used > self.idle_of(entry.total_bytes)).map(|(key, _)| key.clone()).collect();
            old.iter().filter_map(|key| held.open.shift_remove(key)).map(|entry| entry.file().to_path_buf()).collect()
        };
        for path in gone {
            let _ = fs::remove_file(path);
        }
    }

    /// Removes abandoned uploads and staged ".partial" files left past their ten minutes, and finished
    /// files older than a week that no chat names. Done when the host starts and every ten minutes.
    pub fn sweep(self: &Arc<Self>) {
        self.expire();
        let Ok(devices) = fs::read_dir(&self.root) else { return };
        let staged: HashSet<PathBuf> = self.held.lock().open.values().filter_map(|entry| entry.partial.clone()).collect();
        let mut old: Vec<(String, String)> = Vec::new();
        for device in devices.flatten() {
            let folder = device.path();
            let _ = self.sweep_folder(&folder, &staged, &mut old);
        }
        if old.is_empty() {
            return;
        }
        let Some(referenced) = self.options.referenced.clone() else { return };
        {
            let mut held = self.held.lock();
            if held.collecting {
                return;
            }
            held.collecting = true;
        }
        let me = self.clone();
        let work = async move {
            match me.collect(&referenced, old).await {
                Ok(_) => {}
                Err(error) => me.log(&format!("uploads: kept old files, their chats couldn't be checked ({})", error.message())),
            }
            me.held.lock().collecting = false;
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn(work);
            }
            Err(_) => self.held.lock().collecting = false,
        }
    }

    fn sweep_folder(&self, folder: &Path, staged: &HashSet<PathBuf>, old: &mut Vec<(String, String)>) -> std::io::Result<()> {
        let now = self.now();
        for file in fs::read_dir(folder)? {
            let path = file?.path();
            let age = now - modified_ms(&fs::metadata(&path)?);
            let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
            if name.ends_with(PARTIAL) {
                if age > self.limits.idle_ms && !staged.contains(&path) {
                    let _ = fs::remove_file(&path);
                }
            } else if age > self.limits.age_ms {
                // A message names a file by its real path (own_file), but an older one may hold the path
                // as joined here (a folder behind a link, like /var on macOS); either one keeps the file.
                if self.options.referenced.is_some() {
                    old.push((bk_base::os::realpath(&path)?.to_string_lossy().into_owned(), path.to_string_lossy().into_owned()));
                } else if path.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
        }
        if fs::read_dir(folder)?.next().is_none() {
            fs::remove_dir(folder)?;
        }
        Ok(())
    }

    /// Removes the old files in `entries` (real path, joined path) that no chat names. When the check
    /// fails, nothing is removed. Answers how many went.
    pub async fn collect(&self, referenced: &Arc<dyn References>, entries: Vec<(String, String)>) -> Result<usize> {
        self.held.lock().claimed.clear();
        let mut every: IndexSet<String> = IndexSet::new();
        for (real, joined) in &entries {
            every.insert(real.clone());
            every.insert(joined.clone());
        }
        let named = referenced.named(every.into_iter().collect()).await?;
        let busy: HashSet<String> = self
            .held
            .lock()
            .open
            .values()
            .flat_map(|entry| [Some(entry.path.clone()), entry.partial.clone()])
            .flatten()
            .map(|path| path.to_string_lossy().into_owned())
            .collect();
        let mut removed = 0;
        for (path, joined) in &entries {
            let claimed = self.held.lock().claimed.contains(path);
            if named.contains(path) || named.contains(joined) || claimed || busy.contains(path) || busy.contains(joined) {
                continue;
            }
            // Still old: a file sent again since the check began is kept.
            let Ok(info) = fs::metadata(path) else { continue };
            if self.now() - modified_ms(&info) <= self.limits.age_ms {
                continue;
            }
            let gone = if info.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) };
            if gone.is_ok() {
                removed += 1;
            }
        }
        let folders: IndexSet<PathBuf> = entries.iter().filter_map(|(real, _)| Path::new(real).parent().map(Path::to_path_buf)).collect();
        for folder in folders {
            if fs::read_dir(&folder).is_ok_and(|mut read| read.next().is_none()) {
                let _ = fs::remove_dir(&folder);
            }
        }
        Ok(removed)
    }

    /// The files in a phone's folder: `{ path, size, mtimeMs }`.
    pub fn files(&self, device: &str) -> Vec<Value> {
        let Ok(folder) = self.folder(device) else { return Vec::new() };
        let Ok(read) = fs::read_dir(&folder) else { return Vec::new() };
        read.flatten()
            .filter_map(|file| {
                let info = fs::metadata(file.path()).ok().filter(fs::Metadata::is_file)?;
                Some(object([("path", file.path().to_string_lossy().into_owned().into()), ("size", info.len().into()), ("mtimeMs", modified_ms(&info).into())]))
            })
            .collect()
    }

    /// Receives one call: a whole small file, or one part of a larger one. Calls are handled one at a
    /// time, in the order they arrive.
    pub async fn put(self: &Arc<Self>, device: &str, input: &Value, via: Route) -> Result<Value> {
        let _turn = self.gate.lock().await;
        let (me, device, input) = (self.clone(), device.to_owned(), input.clone());
        tokio::task::spawn_blocking(move || me.write(&device, &input, via)).await.unwrap_or_else(|_| Err(Error::system("an upload ended without an answer")))
    }

    fn write(&self, device_id: &str, input: &Value, via: Route) -> Result<Value> {
        let device = clean_device(device_id)?;
        if !input.is_object() && !input.is_array() {
            return Err(failure("That file can't be sent."));
        }
        self.expire();
        if let Some(cancel) = input.get("cancelUploadId") {
            let valid = cancel.as_str().filter(|id| UPLOAD_ID.is_match(id));
            let Some(cancel) = valid.filter(|_| !input.has("data")) else { return Err(failure("Invalid upload cancellation.")) };
            let cancel = cancel.to_lowercase();
            let found = {
                let held = self.held.lock();
                held.open
                    .iter()
                    .find(|(key, entry)| key.starts_with(&format!("{device}/")) && entry.total_bytes.is_some() && entry.upload_id.as_deref() == Some(&cancel))
                    .map(|(key, entry)| (key.clone(), entry.clone()))
            };
            if let Some((key, entry)) = found {
                self.drop_entry(&key, &entry);
            }
            return Ok(Value::Null);
        }
        let total_bytes = input.get("totalBytes");
        let id = input.get("id").filter(|id| !id.is_null());
        let key = format!("{device}/{}", id.map_or_else(|| input.get("id").map_or("undefined".to_owned(), |_| "null".to_owned()), js::string));
        let (entry_for_id, prior_total) = {
            let held = self.held.lock();
            (held.open.get(&key).cloned(), held.receipts.get(&key).and_then(|receipt| receipt.total_bytes))
        };
        let expected = entry_for_id.as_ref().and_then(|entry| entry.total_bytes).or(prior_total);
        if total_bytes.is_some() || expected.is_some() {
            if !matches!(via, Route::Http | Route::Peer) {
                return Err(failure("Files over 25 MB need a direct connection."));
            }
            let total = total_bytes.and_then(safe_integer);
            let mismatch = match total {
                None => true,
                Some(total) if u64::try_from(total).is_ok_and(|total| total <= self.limits.file) || total < 0 => true,
                Some(_) if id.is_none() => !input.truthy("uploadId"),
                Some(total) => Some(total) != expected || !input.has("offset"),
            };
            if mismatch {
                return Err(conflict());
            }
        }
        let bytes = decode(input.get("data"))?;
        if let Some(offset) = input.get("offset") {
            return self.write_part(device, &key, input, &bytes, offset, entry_for_id);
        }
        if id.is_none() && !input.at("uploadId").is_null() {
            return self.write_staged(device, input, &bytes, None);
        }
        if id.is_some() && entry_for_id.as_ref().is_some_and(|entry| entry.upload_id.is_some()) {
            return self.write_staged(device, input, &bytes, entry_for_id);
        }
        let last = input.get("last");
        let (mut entry, entry_id) = match id {
            None => {
                // An empty part may end a file, but nothing starts with one.
                if bytes.is_empty() {
                    return Err(failure("That file is empty."));
                }
                // A phone sends a few files at a time; unfinished ones are counted, so they can't pile up.
                if last == Some(&Value::Bool(false)) && self.unfinished(device) >= self.limits.open {
                    return Err(failure("Too many files are being sent at once."));
                }
                let entry_id = random_id::<9>();
                let name = name_for(input);
                let entry = Entry {
                    path: self.folder(device)?.join(format!("{entry_id}-{name}")),
                    partial: None,
                    upload_id: None,
                    name,
                    size: 0,
                    total_bytes: None,
                    fresh: true,
                    used: self.now(),
                };
                (entry, entry_id)
            }
            Some(id) => {
                let entry_id = id.as_str().unwrap_or_default().to_owned();
                // A number or other id is read as "" there, which no upload has.
                let Some(entry) = entry_for_id.filter(|_| id.is_string()).or_else(|| self.held.lock().open.get(&format!("{device}/{entry_id}")).cloned())
                else {
                    return Err(failure("That upload isn't open any more. Send the file again."));
                };
                (entry, entry_id)
            }
        };
        let key = format!("{device}/{entry_id}");
        if entry.size + bytes.len() as u64 > self.limits.file {
            self.drop_entry(&key, &entry);
            return Err(failure(&format!("Files up to {} MB can be sent.", js::number(js::round(self.limits.file as f64 / MB as f64)))));
        }
        let written =
            self.make_folder(device).and_then(|()| self.check_space(device, bytes.len() as u64)).and_then(|()| append(&entry.path, &bytes, entry.fresh));
        if let Err(error) = written {
            // A write that failed leaves no half file behind.
            self.drop_entry(&key, &entry);
            return Err(write_failure(error));
        }
        if self.held.lock().gone.contains(device) {
            // The phone was removed while this part was being written: nothing of it stays.
            self.forget(device);
            return Err(failure("This phone isn't paired."));
        }
        entry.size += bytes.len() as u64;
        entry.fresh = false;
        entry.used = self.now();
        // A call with no id and no "last: false" is the whole file. A part that has an id ends it with "last: true".
        let finished = ends(last, id.is_none());
        let record = object([
            ("id", entry_id.into()),
            ("name", entry.name.clone().into()),
            ("path", entry.path.to_string_lossy().into_owned().into()),
            ("size", entry.size.into()),
        ]);
        let mut held = self.held.lock();
        if finished {
            held.open.shift_remove(&key);
        } else {
            held.open.insert(key, entry);
        }
        Ok(record)
    }

    fn unfinished(&self, device: &str) -> usize {
        let prefix = format!("{device}/");
        self.held.lock().open.keys().filter(|key| key.starts_with(&prefix)).count()
    }

    fn make_folder(&self, device: &str) -> std::result::Result<(), Failed> {
        let folder = self.folder(device)?;
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        Ok(builder.create(folder)?)
    }

    /// A part of a staged file that continues one at an offset.
    fn write_part(&self, device: &str, key: &str, input: &Value, bytes: &[u8], offset: &Value, entry: Option<Entry>) -> Result<Value> {
        let offset_number = safe_integer(offset).filter(|offset| *offset > 0);
        let last = input.get("last");
        if input.at("id").as_str().is_none() || offset_number.is_none() || (bytes.is_empty() && !last.is_some_and(bk_base::json::truthy)) {
            return Err(failure("Invalid file offset."));
        }
        let offset = offset_number.unwrap_or(0);
        let digest = hex(&Sha256::digest(bytes));
        {
            let held = self.held.lock();
            if let Some(prior) = held.receipts.get(key)
                && prior.offset == offset
                && prior.digest == digest
                && prior.last.as_ref() == last
                && (last.is_some_and(bk_base::json::truthy) || entry.as_ref().map(|entry| entry.size) == prior.result.whole("size").map(|size| size as u64))
            {
                return Ok(prior.result.clone());
            }
        }
        if entry.as_ref().is_none_or(|entry| entry.upload_id.is_none() || u64::try_from(offset).ok() != Some(entry.size)) {
            return Err(conflict());
        }
        let result = self.write_staged(device, input, bytes, entry)?;
        let mut held = self.held.lock();
        held.receipts.shift_remove(key);
        held.receipts.insert(
            key.to_owned(),
            Receipt {
                result: result.clone(),
                digest,
                offset,
                last: last.cloned(),
                total_bytes: input.get("totalBytes").and_then(safe_integer),
                used: self.now(),
            },
        );
        if held.receipts.len() > 256 {
            held.receipts.shift_remove_index(0);
        }
        Ok(result)
    }

    /// A file the phone named with its own uploadId. It is written to `<dest>.partial` and, with its
    /// last part, committed by a link. The same uploadId sent again returns the file already kept when
    /// the bytes match, and is refused with 409 when they don't.
    fn write_staged(&self, device: &str, input: &Value, bytes: &[u8], existing: Option<Entry>) -> Result<Value> {
        let starts = input.get("id").is_none_or(Value::is_null);
        let (mut entry, id) = if starts {
            let upload_id = input.at("uploadId").as_str().map(str::to_lowercase).unwrap_or_default();
            if !UPLOAD_ID.is_match(&upload_id) {
                return Err(failure("That file can't be sent."));
            }
            if bytes.is_empty() {
                return Err(failure("That file is empty."));
            }
            // A first part sent again (its answer was lost) starts that file over.
            let again: Vec<(String, Entry)> = {
                let prefix = format!("{device}/");
                self.held
                    .lock()
                    .open
                    .iter()
                    .filter(|(key, open)| key.starts_with(&prefix) && open.upload_id.as_deref() == Some(&upload_id))
                    .map(|(key, open)| (key.clone(), open.clone()))
                    .collect()
            };
            for (key, open) in again {
                if open.total_bytes != input.get("totalBytes").and_then(safe_integer) || (open.total_bytes.is_none() && input.has("totalBytes")) {
                    return Err(failure_with_status("That file size changed. Send the file again.", 409));
                }
                self.drop_entry(&key, &open);
            }
            if input.get("last") == Some(&Value::Bool(false)) && self.unfinished(device) >= self.limits.open {
                return Err(failure("Too many files are being sent at once."));
            }
            let id = random_id::<9>();
            let name = name_for(input);
            let path = self.folder(device)?.join(format!("{upload_id}-{name}"));
            let partial = PathBuf::from(format!("{}{PARTIAL}", path.to_string_lossy()));
            let entry = Entry {
                path,
                partial: Some(partial),
                upload_id: Some(upload_id),
                name,
                size: 0,
                total_bytes: input.get("totalBytes").and_then(safe_integer),
                fresh: true,
                used: self.now(),
            };
            (entry, id)
        } else {
            let id = js::string(input.at("id"));
            let Some(entry) = existing else { return Err(failure("That upload isn't open any more. Send the file again.")) };
            (entry, id)
        };
        let key = format!("{device}/{id}");
        let finished = ends(input.get("last"), starts);
        let size = entry.size + bytes.len() as u64;
        match entry.total_bytes {
            Some(total) => {
                let total = u64::try_from(total).unwrap_or(0);
                if size > total || finished != (size == total) {
                    return Err(failure_with_status("That part doesn't match the file size. Send the file again.", 409));
                }
            }
            None if size > self.limits.file => {
                self.drop_entry(&key, &entry);
                return Err(failure(&format!("Files up to {} MB can be sent.", js::number(js::round(self.limits.file as f64 / MB as f64)))));
            }
            None => {}
        }
        let partial = entry.partial.clone().unwrap_or_default();
        let written = self
            .make_folder(device)
            .and_then(|()| self.contained(device, &partial, true).map(|_| ()))
            .and_then(|()| self.check_space(device, entry.total_bytes.map_or(size, |total| u64::try_from(total).unwrap_or(0)).saturating_sub(entry.size)))
            .and_then(|()| append(&partial, bytes, entry.fresh));
        if let Err(error) = written {
            self.drop_entry(&key, &entry);
            return Err(write_failure(error));
        }
        if self.held.lock().gone.contains(device) {
            self.forget(device);
            return Err(failure("This phone isn't paired."));
        }
        entry.size += bytes.len() as u64;
        entry.fresh = false;
        entry.used = self.now();
        let upload_id = entry.upload_id.clone().unwrap_or_default();
        if !finished {
            let record = object([
                ("id", id.into()),
                ("uploadId", upload_id.into()),
                ("name", entry.name.clone().into()),
                ("path", entry.path.to_string_lossy().into_owned().into()),
                ("size", entry.size.into()),
                ("acceptsOffset", true.into()),
            ]);
            self.held.lock().open.insert(key, entry);
            return Ok(record);
        }
        self.held.lock().open.shift_remove(&key);
        self.link(device, &id, &entry)
    }

    /// Commits a staged file: a link from the partial to its name, then the partial goes.
    fn link(&self, device: &str, id: &str, entry: &Entry) -> Result<Value> {
        let record = |size: u64| {
            object([
                ("id", id.into()),
                ("uploadId", entry.upload_id.clone().unwrap_or_default().into()),
                ("name", entry.name.clone().into()),
                ("path", entry.path.to_string_lossy().into_owned().into()),
                ("size", size.into()),
            ])
        };
        let partial = entry.partial.clone().unwrap_or_default();
        let linked = self.contained(device, &entry.path, true).map(|_| ()).and_then(|()| fs::hard_link(&partial, &entry.path).map_err(Failed::Io));
        match linked {
            Ok(()) => {}
            Err(Failed::Io(error)) if is_exists(&error) => {
                // Sent before: the same bytes are the same file, different bytes are a different file.
                let outcome = (|| {
                    let existing = self.contained(device, &entry.path, false)?;
                    let (mine, theirs) = (sha256_of(&partial)?, sha256_of(&entry.path)?);
                    if mine != theirs {
                        return Err(Failed::Refused(failure_with_status("A different file was already sent with this upload id.", 409)));
                    }
                    Ok(existing.map_or(0, |info| info.len()))
                })();
                let _ = fs::remove_file(&partial);
                return outcome.map(record).map_err(write_failure);
            }
            Err(other) => {
                let _ = fs::remove_file(&partial);
                return Err(write_failure(other));
            }
        }
        let _ = fs::remove_file(&partial);
        let done = self.contained(device, &entry.path, false).map_err(write_failure)?;
        Ok(record(done.map_or(0, |info| info.len())))
    }

    /// Checks that `path` stays inside this phone's folder and isn't a link. `absent` allows a path
    /// that doesn't exist yet. Answers what is there, or nothing.
    fn contained(&self, device: &str, path: &Path, absent: bool) -> std::result::Result<Option<fs::Metadata>, Failed> {
        let sorry = || Failed::Refused(failure("That file couldn't be saved on your computer."));
        let folder = self.folder(device).map_err(|_| sorry())?;
        let own = fs::symlink_metadata(&folder).map_err(|_| sorry())?;
        if !own.is_dir() || own.file_type().is_symlink() {
            return Err(sorry());
        }
        let real = bk_base::os::realpath(&folder).map_err(|_| sorry())?;
        let root = bk_base::os::realpath(&self.root).map_err(|_| sorry())?;
        if !real.starts_with(&root) || real == root {
            return Err(sorry());
        }
        let full = absolute(path);
        let inside =
            full.strip_prefix(&folder).ok().filter(|rest| rest.components().count() == 1 && matches!(rest.components().next(), Some(Component::Normal(_))));
        if inside.is_none() {
            return Err(sorry());
        }
        match fs::symlink_metadata(path) {
            Ok(info) if info.is_file() && !info.file_type().is_symlink() => Ok(Some(info)),
            Ok(_) => Err(sorry()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && absent => Ok(None),
            Err(_) => Err(sorry()),
        }
    }

    /// Checks the receiving volume before every append. A finished file is never evicted for space.
    fn check_space(&self, device: &str, remaining: u64) -> std::result::Result<(), Failed> {
        let folder = self.folder(device).map_err(Failed::Refused)?;
        let free = match (self.options.available)(&folder) {
            Ok(free) => free,
            Err(error) => {
                self.log(&format!("uploads: couldn't check free space: {error}"));
                return Err(Failed::Refused(failure_with_status("Couldn't check free space on your computer.", 507)));
            }
        };
        if i128::from(remaining) > i128::from(free) - i128::from(self.limits.reserve) {
            return Err(Failed::Refused(no_room()));
        }
        Ok(())
    }

    /// Stops a file that went over its limit and removes what was received.
    fn drop_entry(&self, key: &str, entry: &Entry) {
        {
            let mut held = self.held.lock();
            held.open.shift_remove(key);
            held.receipts.shift_remove(key);
        }
        let _ = fs::remove_file(entry.file());
    }

    /// A phone was removed: its files go with it.
    pub fn forget(&self, device: &str) {
        let prefix = format!("{device}/");
        {
            let mut held = self.held.lock();
            // Remembered, so a part still being written when the phone was removed is thrown away too.
            held.gone.insert(device.to_owned());
            held.receipts.retain(|key, _| !key.starts_with(&prefix));
            if held.gone.len() > 256 {
                held.gone.shift_remove_index(0);
            }
            held.open.retain(|key, _| !key.starts_with(&prefix));
        }
        if let Ok(folder) = self.folder(device) {
            let _ = fs::remove_dir_all(folder);
        }
    }

    /// The real path of `path` when it is a file inside this phone's own folder, else nothing. A link
    /// or a ".." that leads out of the folder doesn't count.
    pub fn own_file(&self, device: &str, path: &str) -> Option<String> {
        let path = Path::new(path);
        if !path.is_absolute() {
            return None;
        }
        let root = bk_base::os::realpath(self.folder(device).ok()?).ok()?;
        let real = bk_base::os::realpath(absolute(path)).ok()?;
        if !real.starts_with(&root) || real == root || real.to_string_lossy().ends_with(PARTIAL) || !fs::metadata(&real).ok()?.is_file() {
            return None;
        }
        let real = real.to_string_lossy().into_owned();
        // Attached now, so a collection already under way keeps it.
        self.held.lock().claimed.insert(real.clone());
        Some(real)
    }
}

/// What can go wrong with a part: a refusal in words, or the system's own error.
pub(crate) enum Failed {
    Refused(Error),
    Io(std::io::Error),
}

impl From<Error> for Failed {
    fn from(error: Error) -> Self {
        Self::Refused(error)
    }
}

impl From<std::io::Error> for Failed {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<Failed> for Error {
    fn from(failed: Failed) -> Self {
        write_failure(failed)
    }
}

/// What a person is told when a part couldn't be written.
fn write_failure(failed: impl Into<Failed>) -> Error {
    match failed.into() {
        Failed::Refused(error) => error,
        Failed::Io(error) if is_no_space(&error) => no_room(),
        Failed::Io(_) => failure("That file couldn't be saved on your computer."),
    }
}

fn is_no_space(error: &std::io::Error) -> bool {
    matches!(error.kind(), std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded) || matches!(error.raw_os_error(), Some(28 | 122 | 69))
}

/// Appends bytes to a file: a new one is created and must not be there already, and a link is never followed.
fn append(path: &Path, bytes: &[u8], fresh: bool) -> std::result::Result<(), Failed> {
    let mut options = OpenOptions::new();
    if fresh {
        options.write(true).create_new(true);
    } else {
        options.append(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    Ok(())
}

fn modified_ms(info: &fs::Metadata) -> i64 {
    info.modified()
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map_or(0, |since| i64::try_from(since.as_millis()).unwrap_or(i64::MAX))
}

/// `path.resolve(path)` for a path that may have `.` and `..` steps, without asking the disk.
fn absolute(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}
