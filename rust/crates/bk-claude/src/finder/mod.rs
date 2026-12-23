//! Finding the person's own Claude Code (providers/cli-resolver.mjs, with providers/cli-search.mjs,
//! `cliEnv` of providers/cli.mjs and the Claude settings of providers/claude/index.mjs).
//!
//! Botkins reuses what is installed and the program the person chose. A folder missing from PATH
//! is not a missing install: the login shell's PATH, the usual installer folders, version
//! managers and package managers' global folders are searched too. The copy that ships with the
//! SDK is a supplied path (`bundled`) and only a last choice. Nothing here reads a sign-in.

mod copy;
mod run;
mod search;

use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bk_base::js;
use futures_util::{
    FutureExt, StreamExt,
    future::{BoxFuture, Shared},
    stream,
};
use regex::Regex;
use serde_json::Value;

pub use self::{
    copy::{Source, is_access_shim},
    run::{Output, RunError, RunOptions, run},
    search::{Entry, LoginShell, Search, binary_names, find_binary, login_shell, probe_env, provider_search, safe_path, usual_folders},
};
use crate::{
    bridge::ToolBridge,
    command::Env,
    error::PlanError,
    launch,
    service::{Provider, RunConfig},
};

/// How long a scan stays good when nothing it found has changed.
const KEEP: Duration = Duration::from_secs(30);
/// How long each probe of a program may take.
const PROBE: Duration = Duration::from_millis(4500);
/// Variables a Claude Code session that started Botkins exports; a child given them would act as part of it.
const HOST_VARIABLES: [&str; 12] = [
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_DESKTOP_APP_VERSION",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
    "CLAUDE_AGENT_SDK_VERSION",
];
const NO_FOLDER: &str = "Enter the absolute path to the command on this computer.";

/// The system the finder looks on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Darwin,
    Linux,
    Windows,
}

impl Platform {
    /// The system this program runs on.
    pub fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::Darwin
        } else {
            Self::Linux
        }
    }
}

/// Where and how the search runs. `Context::host` is the real thing; tests give their own folders.
#[derive(Clone, Debug)]
pub struct Context {
    /// The environment of the service: its PATH and the variables of version and package managers.
    pub env: Env,
    pub home: String,
    pub platform: Platform,
    /// Replaces the system folders (`/usr/bin` and the like) in the usual folders, and drops those that depend on the system.
    pub system_dirs: Option<Vec<String>>,
    /// The PATH of the login shell, instead of asking the shell.
    pub login_path: Option<String>,
    /// The login shell's aliases, instead of asking the shell.
    pub aliases: Option<String>,
    /// Whether the login shell may be asked at all. A search with its own environment never asks.
    pub shell: bool,
    /// The npm package of the command, to find an install that has its package but no link.
    pub npm_package: Option<String>,
}

impl Context {
    /// This process's environment and home folder, on this system.
    pub fn host() -> Self {
        Self {
            env: std::env::vars().collect(),
            home: std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_default(),
            platform: Platform::current(),
            system_dirs: None,
            login_path: None,
            aliases: None,
            shell: true,
            npm_package: Some("@anthropic-ai/claude-code".to_owned()),
        }
    }
}

/// How a program was judged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Ready,
    Broken,
    Incompatible,
    Missing,
}

impl State {
    /// The word the apps show.
    pub fn name(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Broken => "broken",
            Self::Incompatible => "incompatible",
            Self::Missing => "missing",
        }
    }
}

/// One program that may be Claude Code, and what is known of it.
#[derive(Clone, Debug)]
pub struct Candidate {
    pub path: String,
    pub real_path: String,
    /// Where it came from, for the person ("npm", "Login PATH", "Selected path").
    pub source: String,
    /// Part of an app, or the copy that ships with the SDK.
    pub bundled: bool,
    pub version: String,
    pub state: State,
    pub message: Option<String>,
    /// The Node it needs to run, when it is a script for Node.
    pub node: Option<String>,
    /// The script behind a Windows npm shortcut.
    pub script: Option<PathBuf>,
}

/// The result of a search.
#[derive(Clone, Debug)]
pub struct Scan {
    pub selected: Option<Candidate>,
    /// Whether the person chose the path (by setting or by environment).
    pub explicit: bool,
    pub candidates: Vec<Candidate>,
    pub state: State,
    pub login_path: String,
    pub alias: bool,
}

/// What a finder needs from the host.
#[derive(Clone)]
pub struct FinderOptions {
    pub context: Context,
    /// The folder the choice is kept in (`cli-path.json`). Without one a choice can't be saved.
    pub data_dir: Option<PathBuf>,
    /// The path the host was told to use, ahead of the environment and the saved choice.
    pub override_path: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    /// The copy that ships with the SDK, when it is on disk.
    pub bundled: Option<String>,
    /// The version of Claude Code the SDK expects; an installed copy older than this is passed over for the bundled one.
    pub wanted: Option<String>,
}

impl FinderOptions {
    /// The defaults for this computer: no override, no bundled copy.
    pub fn host(data_dir: Option<PathBuf>) -> Self {
        Self { context: Context::host(), data_dir, override_path: Arc::new(|| None), bundled: None, wanted: None }
    }
}

/// What `begin` found: a scan that still holds, or one that is running.
enum Begun {
    Kept(Arc<Scan>),
    Running(Pending),
}

type Pending = Shared<BoxFuture<'static, Result<Arc<Scan>, String>>>;

struct Last {
    choice: Option<String>,
    scan: Arc<Scan>,
    stamp: String,
    until: Instant,
    /// Every copy was looked at, not only the chosen one.
    whole: bool,
}

/// A search under way: its number, the choice it was started for, and its answer.
type UnderWay = Option<(u64, Option<String>, Pending)>;

#[derive(Default)]
struct Memory {
    last: Option<Last>,
    /// The scan under way.
    pending: UnderWay,
    /// The look of `locate` that is under way. It never waits for the scan.
    locating: UnderWay,
    started: u64,
}

impl Memory {
    /// The search under way of one kind: `locate`'s (`first`), or a scan.
    fn under_way(&mut self, first: bool) -> &mut UnderWay {
        if first { &mut self.locating } else { &mut self.pending }
    }
}

impl Begun {
    async fn answer(self) -> Result<Arc<Scan>, String> {
        match self {
            Self::Kept(scan) => Ok(scan),
            Self::Running(work) => work.await,
        }
    }
}

struct Inner {
    options: FinderOptions,
    memory: Mutex<Memory>,
}

/// Finds Claude Code on this computer. Cheap to clone; clones share what was found.
#[derive(Clone)]
pub struct Finder {
    inner: Arc<Inner>,
}

static NEEDS_NODE: std::sync::LazyLock<Regex> =
    std::sync::LazyLock::new(|| Regex::new(r"^#![^\n]*(?-u:\b)env\s+(?:-S\s+)?node(?-u:\b)").expect("a fixed pattern"));

/// `dev:ino:size:mtimeMs:mode` of a file: a change to the program shows here without running it.
fn fingerprint(file: &str) -> String {
    let Ok(meta) = fs::metadata(file) else { return String::new() };
    let modified = meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |since| since.as_secs_f64() * 1000.0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{}:{}:{}:{}", meta.dev(), meta.ino(), meta.len(), modified, meta.mode())
    }
    #[cfg(not(unix))]
    {
        format!("{}:{}", meta.len(), modified)
    }
}

/// Whether the file starts with a line that runs it with `env node`.
fn needs_node(file: &str) -> std::io::Result<bool> {
    let mut head = [0u8; 512];
    let mut open = fs::File::open(file)?;
    let mut read = 0;
    while read < head.len() {
        match open.read(&mut head[read..])? {
            0 => break,
            more => read += more,
        }
    }
    Ok(NEEDS_NODE.is_match(&String::from_utf8_lossy(&head[..read])))
}

fn validate_path(path: &str) -> Result<String, String> {
    if Path::new(path).is_absolute() && js::len(path) <= 4096 && !path.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}') {
        Ok(path.to_owned())
    } else {
        Err(NO_FOLDER.to_owned())
    }
}

/// True when version `have` is older than `need` ("2.1.325" against "2.1.327"). An unknown version counts as older.
pub fn older(have: &str, need: &str) -> bool {
    let parts = |version: &str| version.split('.').map(leading_number).collect::<Vec<_>>();
    if have.is_empty() {
        return true;
    }
    let (a, b) = (parts(have), parts(need));
    for index in 0..3 {
        let (x, y) = (a.get(index).copied().unwrap_or(0), b.get(index).copied().unwrap_or(0));
        if x != y {
            return x < y;
        }
    }
    false
}

/// `parseInt(text, 10) || 0`.
fn leading_number(text: &str) -> u64 {
    let text = js::trim_start(text);
    let digits: String = text.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().unwrap_or(0)
}

fn failed(entry: &Found, message: &str) -> Candidate {
    Candidate {
        path: entry.path.clone(),
        real_path: entry.real_path.clone(),
        source: entry.source.clone(),
        bundled: entry.bundled,
        version: String::new(),
        state: State::Broken,
        message: Some(message.to_owned()),
        node: None,
        script: None,
    }
}

/// A program found by the search, before it is probed.
#[derive(Clone, Debug)]
struct Found {
    path: String,
    real_path: String,
    source: String,
    bundled: bool,
}

/// What `--version` and `--help` said.
enum Probed {
    Broken,
    Answer { version: String, compatible: bool },
}

impl Inner {
    fn windows(&self) -> bool {
        self.options.context.platform == Platform::Windows
    }

    async fn probe(&self, file: &str, env: &Env) -> Result<Probed, RunError> {
        let context = &self.options.context;
        let options = RunOptions { timeout: PROBE, env, cwd: Some(Path::new(&context.home)), windows: self.windows() };
        let answer = run(file, &["--version"], &options).await?;
        if answer.code != Some(0) {
            return Ok(Probed::Broken);
        }
        let version = launch::version_of(if answer.stdout.is_empty() { &answer.stderr } else { &answer.stdout });
        if version.is_empty() {
            return Ok(Probed::Answer { version, compatible: false });
        }
        let help = run(file, &["--help"], &options).await?;
        let text = format!("{}{}", help.stdout, help.stderr);
        static PRINT: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"--print(?-u:\b)").expect("a fixed pattern"));
        static FORMAT: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"--output-format(?-u:\b)").expect("a fixed pattern"));
        let compatible = PRINT.is_match(&text) && FORMAT.is_match(&text);
        Ok(Probed::Answer { version, compatible: help.code == Some(0) && compatible })
    }

    /// Runs the program's own `--version` and `--help` to find out whether it is the right one. No sign-in, account, model request or tool is needed.
    async fn inspect(&self, entry: &Found, search: &Search) -> Candidate {
        let context = &self.options.context;
        let windows = self.windows();
        if !launch::runnable(Path::new(&entry.path), windows) {
            return failed(entry, "The command is missing or not executable. Check the path and permissions.");
        }
        let shim = if windows { launch::npm_shim(&entry.path, true) } else { None };
        let mut dirs: Vec<String> = vec![Path::new(&entry.path).parent().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default()];
        dirs.extend(search.folders.iter().cloned());
        let wants_node = if shim.is_some() {
            true
        } else {
            match needs_node(&entry.path) {
                Ok(wants) => wants,
                Err(_) => return failed(entry, "The command could not start. Check its runtime and permissions."),
            }
        };
        let node = if wants_node {
            match find_binary("node", &dirs, context.platform) {
                Some(node) => Some(node),
                None => return failed(entry, "This command needs Node.js. Install Node.js or choose a standalone copy."),
            }
        } else {
            None
        };
        if shim.as_ref().is_some_and(|script| !script.exists()) {
            return failed(entry, "This Windows shortcut points to a missing package. Repair the package and rescan.");
        }
        let mut path: Vec<String> = node.iter().filter_map(|node| Path::new(node).parent().map(|dir| dir.to_string_lossy().into_owned())).collect();
        path.extend(search.folders.iter().cloned());
        let clean = probe_env(&context.env, &context.home, &path.join(search.delimiter));
        match self.probe(&entry.path, &clean).await {
            Err(RunError::TimedOut) => failed(entry, "The command did not answer in time."),
            Err(RunError::Start(_)) => failed(entry, "The command could not start. Check its runtime and permissions."),
            Ok(Probed::Broken) => failed(entry, "The command failed to start. Check its runtime and rescan."),
            Ok(Probed::Answer { version, compatible }) => Candidate {
                path: entry.path.clone(),
                real_path: entry.real_path.clone(),
                source: entry.source.clone(),
                bundled: entry.bundled,
                version,
                state: if compatible { State::Ready } else { State::Incompatible },
                message: (!compatible).then(|| "This copy does not support the claude features Botkins needs.".to_owned()),
                node: if compatible { node } else { None },
                script: if compatible { shim } else { None },
            },
        }
    }

    /// Whether this copy is the SDK's own or at least as new as the one the SDK expects.
    fn current(&self, item: &Candidate) -> bool {
        let options = &self.options;
        options.bundled.as_deref() == Some(item.path.as_str())
            || options.wanted.as_deref().is_some_and(|wanted| !wanted.is_empty() && !older(&item.version, wanted))
    }

    fn prefer<'a>(&self, ready: &'a [Candidate]) -> Option<&'a Candidate> {
        let sdk = self.options.bundled.as_deref();
        ready.iter().find(|item| !item.bundled && self.current(item)).or_else(|| ready.iter().find(|item| sdk == Some(item.path.as_str())))
    }

    fn choice(&self) -> Result<Option<String>, String> {
        if let Some(configured) = (self.options.override_path)().filter(|path| !path.is_empty()).or_else(|| setting("CLAUDE_BINARY", &self.options.context.env))
        {
            return validate_path(&configured).map(Some);
        }
        let Some(file) = self.options.data_dir.as_ref().map(|dir| dir.join("cli-path.json")).filter(|file| file.exists()) else { return Ok(None) };
        let text = fs::read_to_string(&file).map_err(|error| error.to_string())?;
        let value: Value = serde_json::from_str(&text).map_err(|error| error.to_string())?;
        match value.get("path") {
            Some(Value::Null) => Ok(None),
            Some(Value::String(path)) => validate_path(path).map(Some),
            _ => Err(NO_FOLDER.to_owned()),
        }
    }

    /// The copies there are and the one Botkins uses. With `first` and a chosen copy, only that one is
    /// checked: a turn waits for this, and a stale copy elsewhere can take seconds to not answer.
    /// Without a choice every copy is checked either way, so that the preferred one wins.
    async fn discover(&self, choice: Option<&str>, fresh: bool, first: bool) -> Result<Scan, String> {
        let context = &self.options.context;
        let windows = self.windows();
        let search = provider_search("claude", context, fresh).await;
        let bundled = self.options.bundled.as_deref();
        let sdk_path =
            bundled.filter(|file| Path::new(file).exists()).and_then(|file| bk_base::os::realpath(file).ok()).map(|file| file.to_string_lossy().into_owned());
        let mut entries: Vec<Entry> = Vec::new();
        if let Some(choice) = choice {
            entries.push(Entry { path: choice.to_owned(), source: "Selected path", bundled: false });
        }
        entries.extend(search.files.iter().cloned());
        if let Some(bundled) = bundled {
            entries.push(Entry { path: bundled.to_owned(), source: "Bundled with Botkins", bundled: true });
        }
        let mut unique: Vec<Found> = Vec::new();
        let mut at: HashMap<String, usize> = HashMap::new();
        for entry in entries {
            if is_access_shim(&entry.path, "claude", windows) {
                if Some(entry.path.as_str()) == choice {
                    return Err("Choose the original command, not the shortcut Botkins added.".to_owned());
                }
                continue;
            }
            let found = copy::detect(&entry.path);
            let sdk = Some(entry.path.as_str()) == bundled || Some(found.real_path.as_str()) == sdk_path.as_deref();
            let owned = entry.bundled || found.source == Source::Bundled || sdk;
            let source = if owned {
                if sdk { "Bundled with Botkins" } else { "App bundle" }
            } else {
                match found.source {
                    Source::Npm => "npm",
                    Source::Homebrew => "Homebrew",
                    _ => entry.source,
                }
            };
            let real_path = found.real_path.clone();
            let identity_of_file = if launch::runnable(Path::new(&real_path), windows) { file_id(&real_path) } else { None };
            let key = match &found.npm_package {
                Some(package) => format!("{}/{package}", found.npm_prefix.as_deref().unwrap_or("")),
                None => identity_of_file.unwrap_or(real_path.clone()),
            };
            let identity = if windows { key.to_lowercase() } else { key };
            let fresh_entry = Found { path: entry.path.clone(), real_path, source: source.to_owned(), bundled: owned };
            match at.get(&identity).copied() {
                None => {
                    at.insert(identity, unique.len());
                    unique.push(fresh_entry);
                }
                Some(index) => {
                    let previous = &unique[index];
                    if Some(previous.path.as_str()) != choice
                        && !launch::runnable(Path::new(&previous.path), windows)
                        && launch::runnable(Path::new(&entry.path), windows)
                    {
                        unique[index] = fresh_entry;
                    } else if owned {
                        unique[index].bundled = true;
                        unique[index].source = source.to_owned();
                    }
                }
            }
        }
        let mut candidates: Vec<Candidate> = Vec::new();
        if let Some(choice) = choice.filter(|_| first) {
            if let Some(entry) = unique.iter().find(|entry| entry.path == choice) {
                candidates.push(self.inspect(entry, &search).await);
            }
        } else {
            // Search roots are bounded. Keep the usual alternatives list short, but don't let a batch of
            // broken installs hide the first usable command farther down the search path.
            let mut next = 0;
            while next < unique.len() {
                let batch = &unique[next..unique.len().min(next + 12)];
                let work: Vec<_> = batch.iter().map(|entry| self.inspect(entry, &search)).collect();
                let done: Vec<Candidate> = stream::iter(work).buffered(3).collect().await;
                next += batch.len();
                candidates.extend(done);
                if candidates.iter().any(|item| item.state == State::Ready) {
                    break;
                }
            }
            if let Some(fallback) = unique[next.min(unique.len())..].iter().find(|item| Some(item.path.as_str()) == bundled) {
                candidates.push(self.inspect(fallback, &search).await);
            }
        }
        let ready: Vec<Candidate> = candidates.iter().filter(|item| item.state == State::Ready).cloned().collect();
        let selected = match choice {
            Some(choice) => ready.iter().find(|item| item.path == choice),
            None => self.prefer(&ready).or_else(|| ready.first()),
        }
        .cloned();
        let state = if selected.is_some() { State::Ready } else { candidates.first().map_or(State::Missing, |item| item.state) };
        Ok(Scan { selected, explicit: choice.is_some(), candidates, state, login_path: search.login_path, alias: search.alias })
    }

    fn stamp(scan: &Scan) -> String {
        scan.selected.as_ref().map_or_else(String::new, |selected| {
            let script = selected.script.as_ref().map(|script| script.to_string_lossy().into_owned());
            [Some(selected.path.clone()), selected.node.clone(), script]
                .iter()
                .map(|file| file.as_deref().map_or_else(String::new, fingerprint))
                .collect::<Vec<_>>()
                .join("|")
        })
    }
}

/// `dev:ino` of a file, which names it whatever links lead to it.
fn file_id(file: &str) -> Option<String> {
    use bk_base::os::MetadataExt as _;
    let meta = bk_base::os::stat(file).ok()?;
    (meta.ino() != 0).then(|| format!("{}:{}", meta.dev(), meta.ino()))
}

/// `BOTKINS_<name>`, else the old brand's `COMMANDER_<name>`; an empty value counts as not set.
fn setting(name: &str, env: &Env) -> Option<String> {
    ["BOTKINS_", "COMMANDER_"].iter().find_map(|prefix| env.get(&format!("{prefix}{name}")).filter(|value| !value.is_empty()).cloned())
}

impl Finder {
    /// A finder for the options.
    pub fn new(options: FinderOptions) -> Self {
        Self { inner: Arc::new(Inner { options, memory: Mutex::new(Memory::default()) }) }
    }

    /// The path chosen by the host, the environment (`BOTKINS_CLAUDE_BINARY`) or the saved choice; none when nothing was chosen.
    pub fn choice(&self) -> Result<Option<String>, String> {
        self.inner.choice()
    }

    /// Looks for Claude Code. A scan that is not `fresh` reuses the last one for 30 seconds while its files are unchanged,
    /// and shares one in progress.
    pub async fn scan(&self, fresh: bool) -> Result<Arc<Scan>, String> {
        let choice = self.inner.choice()?;
        self.begin(fresh, false, choice)?.answer().await
    }

    /// Takes the last answer if it still holds, joins a search of the same kind, or starts one. No lock is held past
    /// this call. `first` is `locate`'s look: with a chosen copy it lists only that one, which a scan must not be given.
    fn begin(&self, fresh: bool, first: bool, choice: Option<String>) -> Result<Begun, String> {
        let mut memory = self.inner.memory.lock().map_err(|_| "The finder stopped.".to_owned())?;
        if !fresh {
            if let Some(last) =
                memory.last.as_ref().filter(|last| first || last.whole).filter(|last| {
                    last.choice == choice && last.scan.selected.is_some() && last.until > Instant::now() && Inner::stamp(&last.scan) == last.stamp
                })
            {
                return Ok(Begun::Kept(last.scan.clone()));
            }
            if let Some((_, _, pending)) = memory.under_way(first).as_ref().filter(|(_, wanted, _)| *wanted == choice) {
                return Ok(Begun::Running(pending.clone()));
            }
        }
        memory.started += 1;
        let id = memory.started;
        let (inner, wanted) = (self.inner.clone(), choice.clone());
        let whole = !(first && choice.is_some());
        let work: BoxFuture<'static, Result<Arc<Scan>, String>> = async move {
            let answer = inner.discover(wanted.as_deref(), fresh, first).await.map(Arc::new);
            // The answer is kept by the work itself, so it is kept even when every caller has left.
            if let Ok(mut memory) = inner.memory.lock()
                && memory.under_way(first).as_ref().is_some_and(|(current, _, _)| *current == id)
            {
                if let Ok(scan) = &answer {
                    memory.last = Some(Last { choice: wanted.clone(), scan: scan.clone(), stamp: Inner::stamp(scan), until: Instant::now() + KEEP, whole });
                }
                *memory.under_way(first) = None;
            }
            answer
        }
        .boxed();
        let shared = work.shared();
        *memory.under_way(first) = Some((id, choice, shared.clone()));
        Ok(Begun::Running(shared))
    }

    /// The path of Claude Code to run, or none when there is none. A copy that is there but unusable is an error with the reason.
    /// It never waits for a scan under way, and with a chosen copy it starts no other.
    pub async fn locate(&self) -> Result<Option<String>, String> {
        let choice = self.inner.choice()?;
        let scan = self.begin(false, true, choice)?.answer().await?;
        if scan.selected.is_none() && scan.state != State::Missing {
            return Err(scan.candidates.first().and_then(|item| item.message.clone()).unwrap_or_else(|| NO_FOLDER.to_owned()));
        }
        Ok(scan.selected.as_ref().map(|item| item.path.clone()))
    }

    /// Whether the selected copy is the one that ships with the SDK, or at least as new as it. Needs a `locate` first.
    pub fn is_current(&self) -> bool {
        let memory = self.inner.memory.lock();
        memory.ok().and_then(|memory| memory.last.as_ref().and_then(|last| last.scan.selected.clone())).is_some_and(|selected| self.inner.current(&selected))
    }

    /// The last scan's selected copy.
    pub fn selected(&self) -> Option<Candidate> {
        self.inner.memory.lock().ok().and_then(|memory| memory.last.as_ref().and_then(|last| last.scan.selected.clone()))
    }

    /// Saves the person's choice of program (`None` goes back to looking for one). `before_save` runs once the choice is known to work
    /// and before it is written: it is where a running provider is stopped.
    pub async fn select(&self, path: Option<&str>, before_save: impl std::future::Future<Output = Result<(), String>>) -> Result<Arc<Scan>, String> {
        let inner = &self.inner;
        if (inner.options.override_path)().is_some_and(|path| !path.is_empty()) || setting("CLAUDE_BINARY", &inner.options.context.env).is_some() {
            return Err("This computer sets the command path in its environment. Clear that override before choosing a different copy.".to_owned());
        }
        let Some(dir) = inner.options.data_dir.as_ref() else { return Err("This provider has no settings folder.".to_owned()) };
        if let Some(path) = path {
            validate_path(path)?;
        }
        let scan = Arc::new(inner.discover(path, true, false).await?);
        if path.is_some() && scan.selected.is_none() {
            return Err(scan.candidates.first().and_then(|item| item.message.clone()).unwrap_or_else(|| "The command could not be used.".to_owned()));
        }
        before_save.await?;
        crate::scratch::make_dir(dir, true).map_err(|error| error.to_string())?;
        write_atomic(&dir.join("cli-path.json"), serde_json::json!({ "path": path }).to_string().as_bytes()).map_err(|error| error.to_string())?;
        if let Ok(mut memory) = inner.memory.lock() {
            // What is still under way was for the choice before this one: its answer is not kept.
            memory.pending = None;
            memory.locating = None;
            let (choice, stamp) = (path.map(str::to_owned), Inner::stamp(&scan));
            memory.last = Some(Last { choice, scan: scan.clone(), stamp, until: Instant::now() + KEEP, whole: true });
        }
        Ok(scan)
    }

    /// The environment a program of this host runs in: the service's own, with the full search path
    /// (service PATH, login PATH, usual folders; absolute ones only), minus what would confuse a child, plus `extra`.
    pub async fn environment(&self, extra: &Env) -> Env {
        let context = &self.inner.options.context;
        let windows = self.inner.windows();
        let delimiter = if windows { ";" } else { ":" };
        let own = context.env.get("PATH").or_else(|| context.env.get("Path")).cloned().unwrap_or_default();
        let login = if context.shell && context.login_path.is_none() { login_shell(false).await.path } else { context.login_path.clone().unwrap_or_default() };
        let home = context
            .env
            .get("HOME")
            .filter(|home| !home.is_empty())
            .or_else(|| context.env.get("USERPROFILE").filter(|home| !home.is_empty()))
            .cloned()
            .unwrap_or_else(|| context.home.clone());
        let mut seen = std::collections::HashSet::new();
        let path = [own, login]
            .into_iter()
            .chain(usual_folders(&home, &context.env, context.platform, context.system_dirs.as_deref()))
            .flat_map(|part| part.split(delimiter).map(str::to_owned).collect::<Vec<_>>())
            .filter(|dir| Path::new(dir).is_absolute() && seen.insert(dir.clone()))
            .collect::<Vec<_>>()
            .join(delimiter);
        let mut env: Env = context.env.clone();
        env.insert("PATH".to_owned(), path);
        env.extend(extra.iter().map(|(key, value)| (key.clone(), value.clone())));
        if windows {
            env.remove("Path");
        }
        // An Electron app started by the child would otherwise run as plain Node and exit.
        env.remove("ELECTRON_RUN_AS_NODE");
        // Never leak the host keystore configuration to spawned harness or tool child processes.
        env.remove("BOTKINS_KEY_FILE");
        env.remove("BOTKINS_KEY_SOURCE");
        if let Some(selected) = self.selected() {
            if selected.bundled {
                env.insert("DISABLE_AUTOUPDATER".to_owned(), "1".to_owned());
                env.insert("OPENCODE_DISABLE_AUTOUPDATE".to_owned(), "1".to_owned());
            }
            if let Some(dir) = selected.node.as_deref().and_then(|node| Path::new(node).parent()) {
                let path = env.get("PATH").cloned().unwrap_or_default();
                env.insert("PATH".to_owned(), format!("{}{delimiter}{path}", dir.to_string_lossy()));
            }
        }
        env
    }

    /// The environment Claude Code runs in for Botkins (`env()` of the Claude provider): Botkins supplies a bot's MCP servers
    /// itself, so the connectors of the person's account and a running editor are left alone, and the variables of a Claude Code
    /// session that started Botkins are removed.
    pub async fn claude_environment(&self) -> Env {
        let extra: Env = [
            ("CLAUDE_CODE_ENTRYPOINT", "botkins"),
            ("ENABLE_CLAUDEAI_MCP_SERVERS", "false"),
            ("MCP_TOOL_TIMEOUT", "900000"),
            ("CLAUDE_CODE_AUTO_CONNECT_IDE", "0"),
            ("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", "1"),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect();
        let mut env = self.environment(&extra).await;
        for name in HOST_VARIABLES {
            env.remove(name);
        }
        env
    }
}

impl Finder {
    /// What the service asks for with each request (`harness/index.mjs`): the program found now, the environment for it, and the
    /// folders under `data_dir` it runs and keeps its files in. A copy that is there but cannot work fails the request with the
    /// reason; none at all gives no file, which the turn answers as "Claude Code isn't installed".
    pub fn provider(&self, data_dir: &Path, bridge: Arc<dyn ToolBridge>, report: Option<Arc<dyn Fn(Value) + Send + Sync>>) -> Provider {
        let finder = self.clone();
        let (cwd, tmp) = (data_dir.join("harness").join("claude"), data_dir.join("harness").join("claude-tmp"));
        Arc::new(move || {
            let (finder, cwd, tmp, bridge, report) = (finder.clone(), cwd.clone(), tmp.clone(), bridge.clone(), report.clone());
            async move {
                let file = finder.locate().await.map_err(PlanError::api)?;
                let env = finder.claude_environment().await;
                Ok(RunConfig { file, env, cwd, tmp: Some(tmp), bridge, report })
            }
            .boxed()
        })
    }
}

/// Writes `bytes` to `file` in one step: a temporary file beside it, flushed, then renamed over it.
/// On Windows a rename can fail for a moment while a scanner holds the target, so it is tried again briefly.
fn write_atomic(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let temp = file.with_file_name(format!(
        "{}.{}.{}.tmp",
        file.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default(),
        std::process::id(),
        bk_base::uuid()
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut open = options.open(&temp)?;
        open.write_all(bytes)?;
        open.sync_all()?;
        drop(open);
        let mut delays = [5u64, 10, 20, 40, 80].into_iter();
        loop {
            match fs::rename(&temp, file) {
                Err(error) if bk_base::os::held(&error) => match delays.next() {
                    Some(delay) => std::thread::sleep(Duration::from_millis(delay)),
                    None => return Err(error),
                },
                other => return other,
            }
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}
