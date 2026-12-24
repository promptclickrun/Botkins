//! A chat's workspace files, read-only ("workspace-files-v1"): a file browser beside a chat. It
//! opens at the chat's working folder and may go up to the top of the disk, and into any folder the
//! system lets the app read. The calls are `files.places`, `files.list` and `files.find`, the
//! owner's alone. File contents are read through `artifacts.read`, as every preview is. Nothing
//! here writes, renames or deletes. Follows desktop/desktop/workspace-files.mjs.
//!
//! - A path is a whole path, checked as an artifact's is: no "..", no network share, at most 4,096
//!   characters.
//! - A folder is read once at a time and waited on for 5 seconds, as the folder browser does: a
//!   Mac can hold the first look into Documents until the person answers its question. A refusal
//!   is said in plain words and remembered for 30 seconds, so the system is not asked again and
//!   again.
//! - A list is one folder level and never reads a file's contents. The folder is read once with
//!   its entries' types and sorted by name; only the page asked for is looked at, one stat for
//!   each entry, all at once.
//! - Hidden entries are listed and marked. The ignored mark comes from one `git check-ignore` per
//!   page with a time limit, run with the settings that keep a repository's own config from
//!   running programs. No git, or no repository, marks nothing.
//! - A find reads `git ls-files` inside a repository, else walks, following links but never into a
//!   folder it has been in, bounded by depth, a count of files and a time, and on a Mac never into
//!   a folder the system guards unless it starts inside one.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{
    Error, Json, Map, Result, Value, js, json,
    json::{number, whole},
    refuse,
};
use bk_cards::artifact_files::absolute_file_path;
use bk_core::{Workspace, rules};
use bk_projects::git;
use indexmap::{IndexMap, IndexSet};
use parking_lot::Mutex;
use tokio::{io::AsyncWriteExt, process::Command, sync::watch};

use crate::paths::{
    DEFAULT_FIND_RESULTS, MAX_FIND_DEPTH, MAX_FIND_RESULTS, MAX_FIND_SCAN, MAX_LIST_ENTRIES, by_folder_then_name, first_after, folders_of, rank_found,
};

/// The capability the computer's app names.
pub const WORKSPACE_FILES: &str = "workspace-files-v1";
/// The calls, by their wire names. All three are the owner's.
pub const WORKSPACE_FILE_METHODS: [&str; 3] = ["files.places", "files.list", "files.find"];

const WAIT: Duration = Duration::from_millis(5000);
const GIT_TIME: Duration = Duration::from_millis(4000);
const FIND_TIME: Duration = Duration::from_millis(8000);
/// How long a refusal is remembered before the system is asked again.
const REFUSED: Duration = Duration::from_millis(30_000);
/// How long, and for how many folders, a sorted read is kept for the folder's later pages.
const SORTED: Duration = Duration::from_millis(60_000);
const SORTED_KEPT: usize = 4;
const GIT_OUTPUT: usize = 64 * 1024 * 1024;
const NOT_HERE: &str = "That folder doesn't exist any more.";
const CANT_SHOW: &str = "That folder can't be shown.";
/// Folders a find's walk never goes into: by name anywhere, and the system's own at the top of a Linux disk.
const SKIP_SYSTEM: [&str; 3] = ["/proc", "/sys", "/dev"];
/// On a Mac, the folders the system guards with a question (Files and Folders), by their place under the home folder.
const GUARDED_HOME: [&str; 7] = ["Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures"];

/// The kinds of thing a folder holds.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    File,
    Dir,
    Link,
    Other,
}

/// An entry of a folder as it was read.
#[derive(Clone, Debug)]
pub struct Dirent {
    pub name: String,
    pub kind: Kind,
}

/// What reading a folder said.
type Read = std::result::Result<Arc<Vec<Dirent>>, std::io::ErrorKind>;
type Reader = Arc<dyn Fn(&Path) -> std::io::Result<Vec<Dirent>> + Send + Sync>;

/// The knobs of a [`WorkspaceFiles`]. Tests make them small.
#[derive(Clone)]
pub struct Settings {
    /// The git program (a path that isn't there is "no git").
    pub git: String,
    pub home: PathBuf,
    /// Whether the computer is a Mac.
    pub darwin: bool,
    pub max_entries: usize,
    pub max_scan: usize,
    pub max_depth: usize,
    pub git_time: Duration,
    pub find_time: Duration,
    pub wait: Duration,
    /// Reads a folder's entries.
    pub read: Reader,
}

fn read_folder(path: &Path) -> std::io::Result<Vec<Dirent>> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        let kind = match entry.file_type() {
            Ok(kind) if kind.is_symlink() => Kind::Link,
            Ok(kind) if kind.is_dir() => Kind::Dir,
            Ok(kind) if kind.is_file() => Kind::File,
            _ => Kind::Other,
        };
        out.push(Dirent { name: entry.file_name().to_string_lossy().into_owned(), kind });
    }
    // The system's own order is not one; Node gives a folder's names in byte order, and what a walk
    // finds first (a folder reached by two links) follows it.
    out.sort_by(|a, b| a.name.as_bytes().cmp(b.name.as_bytes()));
    Ok(out)
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map_or_else(|| PathBuf::from("/"), PathBuf::from)
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            git: "git".into(),
            home: home_dir(),
            darwin: cfg!(target_os = "macos"),
            max_entries: MAX_LIST_ENTRIES,
            max_scan: MAX_FIND_SCAN,
            max_depth: MAX_FIND_DEPTH,
            git_time: GIT_TIME,
            find_time: FIND_TIME,
            wait: WAIT,
            read: Arc::new(read_folder),
        }
    }
}

/// What a look at one file said.
#[derive(Clone, Copy, Debug)]
struct Stat {
    size: u64,
    /// Milliseconds, as a JavaScript host reads a modified time.
    mtime: f64,
    dir: bool,
}

fn stat_of(path: &Path) -> Option<Stat> {
    let info = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    let mtime = {
        use std::os::unix::fs::MetadataExt;
        info.mtime() as f64 * 1e3 + info.mtime_nsec() as f64 / 1e6
    };
    #[cfg(not(unix))]
    let mtime = info.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |since| since.as_secs_f64() * 1e3);
    Some(Stat { size: info.len(), mtime, dir: info.is_dir() })
}

async fn stat(path: PathBuf) -> Option<Stat> {
    tokio::task::spawn_blocking(move || stat_of(&path)).await.ok().flatten()
}

async fn is_dir(path: &Path) -> bool {
    stat(path.to_path_buf()).await.is_some_and(|stat| stat.dir)
}

async fn real(path: &Path) -> Option<PathBuf> {
    tokio::fs::canonicalize(path).await.map(bk_base::os::without_verbatim).ok()
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// The last part of a folder's path, with this system's separators; the path itself at the top of a disk.
fn name_of(path: &Path) -> String {
    path.file_name().map_or_else(|| text(path), |name| name.to_string_lossy().into_owned())
}

fn within(path: &str, folder: &str) -> bool {
    path == folder
        || path.starts_with(&if folder.ends_with(std::path::MAIN_SEPARATOR) { folder.to_owned() } else { format!("{folder}{}", std::path::MAIN_SEPARATOR) })
}

/// A whole path as the computer takes one, or a refusal in words.
fn whole_path(raw: &Value) -> Result<PathBuf> {
    match raw.as_str().filter(|path| !path.starts_with('~')).and_then(absolute_file_path) {
        Some(path) => Ok(path),
        None => refuse!("{CANT_SHOW}"),
    }
}

/// Where a chat's folder browser starts and its quick places.
pub struct Places {
    /// The working folder, when the chat has one.
    pub start: Option<PathBuf>,
    /// `(path, kind, name)`.
    pub places: Vec<(PathBuf, &'static str, Option<&'static str>)>,
}

/// Where a chat's browser starts and its quick places: the working folder first, then the
/// project's other folders, then the home folder. Refuses for a chat that isn't here. They are
/// checked on disk by [`WorkspaceFiles::places`] (one that is gone drops out).
pub fn chat_places(ws: &Workspace, chat_id: &Value, home: &Path) -> Result<Places> {
    let state = ws.read();
    let Some(chat) = chat_id.as_str().and_then(|id| state.chat(id)) else { refuse!("Unknown chat") };
    // The folder a turn of this chat works in, as far as it is the chat's.
    let working =
        chat.extra.truthy("subagent").then(|| chat.extra.filled("folder").map(PathBuf::from)).flatten().or_else(|| rules::folder_for(&state, chat)).or_else(
            || {
                (!rules::is_group(chat) && chat.bot_ids.as_ref().is_none_or(Vec::is_empty) && !chat.bot_id.is_empty())
                    .then(|| ws.dir().join("files").join(&chat.bot_id))
            },
        );
    let mut places: Vec<(PathBuf, &'static str, Option<&'static str>)> = Vec::new();
    if let Some(working) = &working {
        places.push((working.clone(), "working", None));
    }
    if let Some(project) = rules::project_of(&state, chat) {
        places.extend(project.list("folders").iter().map(|folder| (PathBuf::from(js::string(folder)), "project", None)));
    }
    places.push((home.to_path_buf(), "home", Some("Home")));
    #[cfg(windows)]
    places.extend(
        ["C:", "D:", "E:", "F:", "G:", "H:", "I:", "J:", "K:", "L:", "M:", "N:", "O:", "P:", "Q:", "R:", "S:", "T:", "U:", "V:", "W:", "X:", "Y:", "Z:"]
            .map(|disk| (PathBuf::from(format!("{disk}\\")), "disk", Some(disk))),
    );
    Ok(Places { start: working, places })
}

/// A row of a folder's listing.
#[derive(Clone)]
struct Row {
    name: String,
    full: PathBuf,
    folder: bool,
    link: bool,
    info: Option<Stat>,
    broken: bool,
}

struct Sorted {
    mtime: f64,
    at: Instant,
    rows: Arc<Vec<Row>>,
}

/// What git said when it ran: its exit code and what it printed.
struct Git {
    code: i32,
    stdout: String,
}

/// The browser of a computer's files.
pub struct WorkspaceFiles {
    set: Settings,
    /// Reads of a folder still waiting, by path: a second look waits on the same one.
    pending: Arc<Mutex<HashMap<PathBuf, watch::Receiver<Option<Read>>>>>,
    /// Folders the system refused lately.
    refused: Mutex<HashMap<PathBuf, (Instant, String)>>,
    /// The last few folders read, sorted, for their later pages.
    sorted: Mutex<IndexMap<PathBuf, Sorted>>,
}

impl WorkspaceFiles {
    pub fn new(set: Settings) -> Arc<Self> {
        Arc::new(Self { set, pending: Arc::default(), refused: Mutex::default(), sorted: Mutex::default() })
    }

    /// git in a folder, with the safe settings and a time limit: none when it couldn't run or took
    /// too long.
    async fn run(&self, cwd: &Path, args: &[&str], input: Option<String>, limit: Duration) -> Option<Git> {
        let mut command = Command::new(&self.set.git);
        command.arg("-C").arg(cwd).args(git::safe()).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        // `git check-ignore` refuses the literal-pathspec setting the other git reads use; it takes the
        // names on its standard input as plain paths anyway, and no other paths are passed to git.
        for (name, value) in git::ENV.iter().filter(|(name, _)| *name != "GIT_LITERAL_PATHSPECS") {
            command.env(name, value);
        }
        let mut child = command.spawn().ok()?;
        let mut stdin = child.stdin.take()?;
        let mut stdout = child.stdout.take()?;
        let work = async {
            let feed = async move {
                if let Some(input) = input {
                    let _ = stdin.write_all(input.as_bytes()).await;
                }
                drop(stdin);
            };
            let read = async {
                use tokio::io::AsyncReadExt;
                let mut bytes = Vec::new();
                let _ = (&mut stdout).take(GIT_OUTPUT as u64 + 1).read_to_end(&mut bytes).await;
                bytes
            };
            let (_, bytes) = tokio::join!(feed, read);
            let status = child.wait().await.ok()?;
            let code = status.code()?;
            (bytes.len() <= GIT_OUTPUT).then(|| Git { code, stdout: String::from_utf8_lossy(&bytes).into_owned() })
        };
        tokio::time::timeout(limit, work).await.ok().flatten()
    }

    /// `files.places(chatId)`: `{ start, places: [{ path, name, kind }] }` with what exists, each
    /// once; `start` falls back to home.
    pub async fn places(&self, ws: &Workspace, chat_id: &Value) -> Result<Value> {
        let (start, places) = self.places_of(ws, chat_id).await?;
        Ok(json!({"start": start, "places": places}))
    }

    async fn places_of(&self, ws: &Workspace, chat_id: &Value) -> Result<(String, Vec<Value>)> {
        let Places { start, places } = chat_places(ws, chat_id, &self.set.home)?;
        let mut out: Vec<(PathBuf, Value)> = Vec::new();
        for (place, kind, name) in places {
            let Some(path) = real(&place).await else { continue };
            if out.iter().any(|(seen, _)| *seen == path) || !is_dir(&path).await {
                continue;
            }
            let shown = name.map_or_else(|| name_of(&path), str::to_owned);
            out.push((path.clone(), json!({"path": text(&path), "name": shown, "kind": kind})));
        }
        let begin = match start {
            Some(start) => real(&start).await,
            None => None,
        };
        let begin = match begin {
            Some(begin) => begin,
            None => match out.iter().find(|(_, place)| place.text("kind") == Some("home")) {
                Some((path, _)) => path.clone(),
                None => real(&self.set.home).await.unwrap_or_else(|| self.set.home.clone()),
            },
        };
        Ok((text(&begin), out.into_iter().map(|(_, place)| place).collect()))
    }

    /// A folder's entries, waited on as the folder browser waits, with a refusal in plain words.
    async fn read_folder(&self, path: &Path) -> Result<Arc<Vec<Dirent>>> {
        let name = name_of(path);
        if let Some((at, message)) = self.refused.lock().get(path)
            && at.elapsed() < REFUSED
        {
            return Err(Error::new(message.clone()));
        }
        let mut waiting = {
            let mut pending = self.pending.lock();
            match pending.get(path) {
                Some(reading) => reading.clone(),
                None => {
                    let (tx, rx) = watch::channel(None);
                    pending.insert(path.to_path_buf(), rx.clone());
                    let (read, folder, pending) = (self.set.read.clone(), path.to_path_buf(), self.pending.clone());
                    // The read goes on after a caller stopped waiting, so a second look waits on the same one.
                    tokio::spawn(async move {
                        let at = folder.clone();
                        let reading = tokio::task::spawn_blocking(move || read(&folder).map(Arc::new).map_err(|error| error.kind())).await;
                        let _ = tx.send(Some(reading.unwrap_or(Err(std::io::ErrorKind::Other))));
                        pending.lock().remove(&at);
                    });
                    rx
                }
            }
        };
        let said = tokio::time::timeout(self.set.wait, waiting.wait_for(Option::is_some)).await;
        let Ok(Ok(said)) = said else { refuse!("The computer is still asking whether Botkins may open “{name}”. Answer on the computer, then try again.") };
        match said.clone().unwrap_or(Err(std::io::ErrorKind::Other)) {
            Ok(entries) => Ok(entries),
            Err(std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => refuse!("{NOT_HERE}"),
            Err(std::io::ErrorKind::PermissionDenied) => {
                let how = if self.set.darwin {
                    " To allow it, turn Botkins on under System Settings › Privacy & Security › Files and Folders (or Full Disk Access)."
                } else {
                    ""
                };
                let message = format!("Botkins can't open “{name}”: the computer doesn't allow it.{how}");
                self.refused.lock().insert(path.to_path_buf(), (Instant::now(), message.clone()));
                Err(Error::new(message))
            }
            Err(_) => refuse!("That folder can't be read."),
        }
    }
}

/// What `files.list` asks for, checked.
struct Page {
    chat: Value,
    path: Option<Value>,
    after: Option<(bool, String)>,
    offset: usize,
    limit: Option<usize>,
    prefetch: bool,
}

impl Page {
    fn of(query: &Value) -> Self {
        let count = |key: &str| whole(query.at(key));
        let after = Some(query.at("after"))
            .filter(|after| bk_base::json::truthy(after))
            .map(|after| (after.text("kind") == Some("folder"), js::string(after.at("name"))));
        Self {
            chat: query.at("chatId").clone(),
            path: Some(query.at("path")).filter(|path| !path.is_null() && path.as_str() != Some("")).cloned(),
            after,
            offset: count("offset").filter(|offset| *offset > 0).map_or(0, |offset| offset as usize),
            limit: count("limit").filter(|limit| *limit > 0).map(|limit| limit as usize),
            prefetch: bk_base::json::truthy(query.at("prefetch")),
        }
    }
}

impl WorkspaceFiles {
    /// `files.list({ chatId, path?, after?, offset?, limit?, prefetch? })`: `{ path, name, parent,
    /// repo, entries, omitted }`. Without a path, the chat's start. One folder level and never a
    /// file's contents: the folder is read once with its entries' types, sorted by name, and only
    /// the page's entries are looked at (one stat each, all at once, while git marks the ignored
    /// ones). `limit` is at most 2,000 (the most without it). A page starts after the entry `after`
    /// (`{ kind, name }`, the last one shown), so an entry removed or renamed above it hides
    /// nothing; `offset` (skip that many) stays for apps from before `after`. `omitted` counts the
    /// entries after the page. `prefetch` is a read ahead of a click: a folder a Mac guards with a
    /// question is refused unread, so no question shows without a click.
    pub async fn list(&self, ws: &Workspace, query: &Value) -> Result<Value> {
        let ask = Page::of(query);
        // A whole path needs no look at the chat's places: only that the chat is here.
        let path = match &ask.path {
            None => PathBuf::from(self.places_of(ws, &ask.chat).await?.0),
            Some(raw) => {
                chat_places(ws, &ask.chat, &self.set.home)?;
                whole_path(raw)?
            }
        };
        // Checked on the path and on where it leads (a link to ~/Documents): realpath reads only the links on the way.
        // A chat's own places (its start, its project's folders) were opened already, as a find's walk from
        // inside one goes on in it: Botkins' data folder under ~/Library and a project in ~/Documents read ahead.
        if ask.prefetch {
            let leads = real(&path).await.unwrap_or_else(|| path.clone());
            let (start, places) = self.places_of(ws, &ask.chat).await?;
            let own: Vec<String> =
                std::iter::once(start).chain(places.iter().map(|place| js::string(place.at("path")))).filter(|place| !place.is_empty()).collect();
            let unasked = |folder: &Path| {
                self.guarded(&text(folder), "/") && !own.iter().any(|place| within(&text(folder), place) && !self.guarded(&text(folder), place))
            };
            if unasked(&path) || unasked(&leads) {
                refuse!("That folder is read when it is opened.");
            }
        }
        let size = ask.limit.map_or(self.set.max_entries, |limit| limit.min(self.set.max_entries));
        let Some(folder) = stat(path.clone()).await.filter(|folder| folder.dir) else { refuse!("{NOT_HERE}") };
        let paging = ask.after.is_some() || ask.offset > 0;
        let rows = self.sorted_rows(&path, folder.mtime, paging).await?;
        let from = match &ask.after {
            Some(after) => {
                let keyed: Vec<(bool, &str)> = rows.iter().map(|row| (row.folder, row.name.as_str())).collect();
                first_after(&keyed, (after.0, after.1.as_str()))
            }
            None => ask.offset,
        };
        let kept: Vec<Row> = rows.iter().skip(from).take(size).cloned().collect();
        let stats = {
            let mut jobs = tokio::task::JoinSet::new();
            for (at, row) in kept.iter().enumerate() {
                if row.link {
                    continue;
                }
                let full = row.full.clone();
                jobs.spawn(async move { (at, stat(full).await) });
            }
            let mut found: HashMap<usize, Option<Stat>> = HashMap::new();
            while let Some(Ok((at, info))) = jobs.join_next().await {
                found.insert(at, info);
            }
            found
        };
        let (repo, ignored) = self.ignored(&path, &kept).await;
        let entries: Vec<Value> = kept
            .iter()
            .enumerate()
            .map(|(at, row)| {
                let info = if row.link { row.info } else { stats.get(&at).copied().flatten() };
                let mut entry = Map::new();
                entry.insert("name".into(), row.name.as_str().into());
                entry.insert("path".into(), text(&row.full).into());
                entry.insert("kind".into(), (if row.folder { "folder" } else { "file" }).into());
                entry.insert("size".into(), if !row.folder && !row.broken { info.map_or(Value::Null, |info| info.size.into()) } else { Value::Null });
                entry.insert("mtime".into(), info.map_or(0.into(), |info| number(info.mtime.floor())));
                if row.name.starts_with('.') {
                    entry.insert("hidden".into(), true.into());
                }
                if ignored.contains(&row.name) {
                    entry.insert("ignored".into(), true.into());
                }
                if row.link {
                    entry.insert("link".into(), true.into());
                }
                Value::Object(entry)
            })
            .collect();
        let shown = text(&path);
        Ok(json!({
            "path": shown,
            "name": name_of(&path),
            "parent": path.parent().map_or(Value::Null, |parent| text(parent).into()),
            "repo": repo,
            "entries": entries,
            "omitted": rows.len().saturating_sub(from + kept.len()),
        }))
    }

    /// A folder's entries in the list's order. A link is looked at (all at once) to say whether it
    /// leads to a folder. A later page of the same folder, unchanged since (its own mtime) and
    /// asked within a minute, reuses the last read rather than reading and sorting it again.
    async fn sorted_rows(&self, path: &Path, mtime: f64, reuse: bool) -> Result<Arc<Vec<Row>>> {
        if reuse && let Some(held) = self.sorted.lock().get(path).filter(|held| held.mtime == mtime && held.at.elapsed() < SORTED) {
            return Ok(held.rows.clone());
        }
        let dirents = self.read_folder(path).await?;
        let mut rows: Vec<Row> = dirents
            .iter()
            .filter(|dirent| dirent.kind != Kind::Other)
            .map(|dirent| Row {
                name: dirent.name.clone(),
                full: path.join(&dirent.name),
                folder: dirent.kind == Kind::Dir,
                link: dirent.kind == Kind::Link,
                info: None,
                broken: false,
            })
            .collect();
        // A link is listed as what it leads to; one that leads nowhere is a plain file.
        let mut jobs = tokio::task::JoinSet::new();
        for (at, row) in rows.iter().enumerate().filter(|(_, row)| row.link) {
            let full = row.full.clone();
            jobs.spawn(async move { (at, stat(full).await) });
        }
        while let Some(Ok((at, info))) = jobs.join_next().await {
            rows[at].info = info;
            rows[at].broken = info.is_none();
            rows[at].folder = info.is_some_and(|info| info.dir);
        }
        rows.sort_by(|a, b| by_folder_then_name((a.folder, &a.name), (b.folder, &b.name)));
        let rows = Arc::new(rows);
        let mut sorted = self.sorted.lock();
        sorted.shift_remove(path);
        sorted.insert(path.to_path_buf(), Sorted { mtime, at: Instant::now(), rows: rows.clone() });
        if sorted.len() > SORTED_KEPT {
            sorted.shift_remove_index(0);
        }
        Ok(rows)
    }

    /// Which of a folder's entries its git repository ignores: whether it is one, and the names.
    /// Not inside `.git` itself.
    async fn ignored(&self, folder: &Path, rows: &[Row]) -> (bool, IndexSet<String>) {
        let none = (false, IndexSet::new());
        if text(folder).split(['/', '\\']).any(|part| part == ".git") {
            return none;
        }
        // A link to a folder is a file to git: with a "/" on it, git stops with "beyond a symbolic link" (exit 128) and nothing in the folder would be marked.
        let names: Vec<String> =
            rows.iter().filter(|row| row.name != ".git").map(|row| format!("{}{}", row.name, if row.folder && !row.link { "/" } else { "" })).collect();
        let input = format!("{}{}", names.join("\0"), if names.is_empty() { "" } else { "\0" });
        // Exit 0 is "these are", 1 is "none of them"; 128 is "not a repository", which marks nothing.
        match self.run(folder, &["check-ignore", "-z", "--stdin"], Some(input), self.set.git_time).await {
            Some(out) if out.code == 0 || out.code == 1 => {
                (true, out.stdout.split('\0').filter(|name| !name.is_empty()).map(|name| name.strip_suffix('/').unwrap_or(name).to_owned()).collect())
            }
            _ => none,
        }
    }

    /// Whether a walk from `from` may go into `folder`: never a folder a Mac guards, unless the walk started inside it.
    fn guarded(&self, folder: &str, from: &str) -> bool {
        if !self.set.darwin {
            return false;
        }
        let home = text(&self.set.home);
        GUARDED_HOME
            .iter()
            .map(|name| format!("{home}/{name}"))
            .chain(["/Volumes".to_owned(), "/System/Volumes".to_owned()])
            .any(|place| within(folder, &place) && !within(from, &place))
    }

    /// `files.find({ chatId, path?, query, limit? })`: `{ path, query, items, more, partial }`.
    /// Under the folder shown.
    pub async fn find(&self, ws: &Workspace, query: &Value) -> Result<Value> {
        let Some(words) = query.at("query").as_str().filter(|words| !js::trim(words).is_empty()) else { refuse!("Type something to find.") };
        let cap = match whole(query.at("limit")) {
            Some(limit) => limit.clamp(1, MAX_FIND_RESULTS as i64) as usize,
            None => DEFAULT_FIND_RESULTS,
        };
        let (start, _) = self.places_of(ws, query.at("chatId")).await?;
        let from = match Some(query.at("path")).filter(|path| !path.is_null() && path.as_str() != Some("")) {
            None => PathBuf::from(start),
            Some(raw) => whole_path(raw)?,
        };
        if !is_dir(&from).await {
            refuse!("{NOT_HERE}");
        }
        let started = Instant::now();
        let mut partial = false;
        let mut files: Vec<String> = Vec::new();
        let mut folders: Vec<String> = Vec::new();
        let in_git = text(&from).split(['/', '\\']).any(|part| part == ".git");
        let listed = if self.set.find_time.is_zero() || in_git {
            None
        } else {
            self.run(&from, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"], None, self.set.find_time).await
        };
        match listed.filter(|listed| listed.code == 0) {
            Some(listed) => {
                let all: IndexSet<&str> = listed.stdout.split('\0').filter(|path| !path.is_empty()).collect();
                files = all.into_iter().map(str::to_owned).collect();
                if files.len() > self.set.max_scan {
                    files.truncate(self.set.max_scan);
                    partial = true;
                }
                folders = folders_of(&files);
            }
            None => partial = self.walk(&from, started, &mut files, &mut folders).await,
        }
        let candidates: Vec<(String, bool)> = files.into_iter().map(|path| (path, false)).chain(folders.into_iter().map(|path| (path, true))).collect();
        let (items, more) = rank_found(words, &candidates, cap);
        let items: Vec<Value> = items
            .into_iter()
            .map(|item| {
                let mut full = from.clone();
                full.extend(item.path.split('/'));
                json!({"name": item.name, "path": text(&full), "kind": if item.folder { "folder" } else { "file" }})
            })
            .collect();
        Ok(json!({"path": text(&from), "query": words, "items": items, "more": more, "partial": partial}))
    }

    /// Not a repository (or no git): a walk, a level at a time, that never goes into a folder twice.
    /// Gives whether it stopped before the end.
    async fn walk(&self, from: &Path, started: Instant, files: &mut Vec<String>, folders: &mut Vec<String>) -> bool {
        let mut seen: IndexSet<PathBuf> = IndexSet::new();
        seen.insert(real(from).await.unwrap_or_else(|| from.to_path_buf()));
        let mut level: Vec<String> = vec![String::new()];
        let mut depth = 0;
        while !level.is_empty() {
            if depth >= self.set.max_depth {
                return true;
            }
            let mut next: Vec<String> = Vec::new();
            for rel in &level {
                if started.elapsed() >= self.set.find_time {
                    return true;
                }
                let mut here = from.to_path_buf();
                if !rel.is_empty() {
                    here.extend(rel.split('/'));
                }
                let Ok(dirents) = self.read_folder(&here).await else { continue };
                for dirent in dirents.iter() {
                    let path = if rel.is_empty() { dirent.name.clone() } else { format!("{rel}/{}", dirent.name) };
                    let full = here.join(&dirent.name);
                    let folder = match dirent.kind {
                        Kind::Dir => true,
                        Kind::Link => is_dir(&full).await,
                        _ => false,
                    };
                    if folder {
                        if dirent.name.starts_with('.') || dirent.name == "node_modules" || SKIP_SYSTEM.contains(&text(&full).as_str()) {
                            continue;
                        }
                        let Some(leads) = real(&full).await else { continue };
                        let origin = text(from);
                        if seen.contains(&leads) || self.guarded(&text(&full), &origin) || self.guarded(&text(&leads), &origin) {
                            continue;
                        }
                        seen.insert(leads);
                        folders.push(path.clone());
                        next.push(path);
                    } else if matches!(dirent.kind, Kind::File | Kind::Link) {
                        if files.len() >= self.set.max_scan {
                            return true;
                        }
                        files.push(path);
                    }
                }
            }
            level = next;
            depth += 1;
        }
        false
    }
}
