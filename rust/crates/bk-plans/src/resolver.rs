//! Finding the command-line tool behind a provider and checking it is the right program. Follows
//! `desktop/desktop/providers/cli-resolver.mjs`.
//!
//! The person's own choice wins: the environment (`BOTKINS_<ID>_BINARY`), then the path saved in
//! `cli-path.json`. Without one, the copies found on the computer are tried in the order they were
//! found and the first that runs and speaks what Botkins needs is used. Nothing is installed here,
//! and a missing `PATH` entry is not a missing installation (`search` looks in the usual places).

use std::{
    io::Read,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time::now_ms};
use futures_util::{StreamExt, stream};
use parking_lot::Mutex;
use regex::Regex;
use tokio::sync::OnceCell;

use crate::{
    access::{AccessInput, Internals, Selected, Verify, cli_access, is_access_shim},
    cli::{Find, Machine, RunOptions, cli_env, dirname, find_binary, is_absolute, npm_shim, run, runnable, version_of},
    files::{private_dir, write_atomic},
    held::Held,
    rpc::Rpc,
    search::{Search, probe_env, provider_search},
    updates::{Disk, detect_binary_copy},
};

const PROBE_MS: u64 = 4500;
const SCAN_FRESH_MS: i64 = 30_000;

/// How a copy stands after it was tried.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Candidate {
    pub path: String,
    pub real_path: String,
    pub source: String,
    pub bundled: bool,
    pub version: String,
    /// `ready`, `broken` or `incompatible`.
    pub state: String,
    pub message: Option<String>,
    /// A Node beside the command, when it is a script that runs on one.
    pub node: Option<String>,
    /// The package script a Windows shortcut points at.
    pub script: Option<String>,
}

impl Candidate {
    /// What the settings screens are told: `{ path, version, source, state, message? }`.
    pub fn described(&self) -> Value {
        let mut out = Map::new();
        out.put("path", self.path.as_str());
        out.put("version", self.version.as_str());
        out.put("source", self.source.as_str());
        out.put("state", self.state.as_str());
        if let Some(message) = &self.message {
            out.put("message", message.as_str());
        }
        Value::Object(out)
    }

    fn selected(&self) -> Selected {
        Selected {
            state: self.state.clone(),
            path: self.path.clone(),
            real_path: self.real_path.clone(),
            version: self.version.clone(),
            node: self.node.clone(),
            external_node: None,
            script: self.script.clone(),
        }
    }
}

/// What a search for the command came to.
#[derive(Clone, Debug)]
pub struct Scan {
    pub command: String,
    pub selected: Option<Candidate>,
    /// The person chose a path.
    pub explicit: bool,
    pub candidates: Vec<Candidate>,
    /// `ready`, or the state of the first candidate, or `missing`.
    pub state: String,
    pub login_path: String,
    pub alias: bool,
}

struct Last {
    choice: Option<String>,
    result: Arc<Scan>,
    stamp: String,
    until: i64,
    /// Every copy was looked at, not only as many as it took to know which to run.
    whole: bool,
}

/// A look by `locate` that is under way. Callers with the same choice wait for this one.
struct Look {
    choice: Option<String>,
    answer: OnceCell<Result<Arc<Scan>>>,
}

/// Picks among the copies that are ready.
pub type Prefer = Arc<dyn Fn(&[Candidate]) -> Option<Candidate> + Send + Sync>;

/// What a resolver is made of.
pub struct CliOptions {
    pub command: String,
    pub id: String,
    pub data_dir: Option<PathBuf>,
    pub machine: Machine,
    /// A path given by the host itself, before the environment is read.
    pub override_path: Option<Arc<dyn Fn() -> Option<String> + Send + Sync>>,
    /// A copy that comes with the app.
    pub bundled: Option<Arc<dyn Fn() -> Option<String> + Send + Sync>>,
    pub prefer: Option<Prefer>,
    /// Variables the person's pasted tokens set for the tool.
    pub held: Held,
}

impl CliOptions {
    pub fn new(command: &str, data_dir: Option<&Path>) -> Self {
        Self {
            command: command.to_owned(),
            id: command.to_owned(),
            data_dir: data_dir.map(Path::to_path_buf),
            machine: Machine::current(),
            override_path: None,
            bundled: None,
            prefer: None,
            held: Held::new(),
        }
    }
}

/// The file's identity as the scan cache compares it: a copy changed on disk is looked at again.
fn fingerprint(file: &str) -> String {
    use bk_base::os::MetadataExt as _;
    let Ok(info) = bk_base::os::stat(file) else { return String::new() };
    format!("{}:{}:{}:{}.{:09}:{}", info.dev(), info.ino(), info.size(), info.mtime(), info.mtime_nsec(), info.mode())
}

/// Whether the file is a script that starts with `env node`.
fn needs_node(file: &str) -> std::io::Result<bool> {
    let mut head = [0u8; 512];
    let count = std::fs::File::open(file)?.read(&mut head)?;
    let text = String::from_utf8_lossy(&head[..count]);
    Ok(Regex::new(r"^#![^\n]*(?-u:\b)env\s+(?:-S\s+)?node(?-u:\b)").expect("a fixed pattern").is_match(&text))
}

/// A path the person may choose: absolute, one line, not absurdly long.
pub fn validate_path(path: &str) -> Result<&str> {
    if !is_absolute(path) || js::len(path) > 4096 || path.chars().any(|c| c < ' ' || c == '\u{7f}') {
        return Err(Error::new("Enter the absolute path to the command on this computer."));
    }
    Ok(path)
}

/// Why a probe didn't come to an answer.
#[derive(Debug)]
pub struct ProbeError {
    pub code: String,
    pub message: String,
}

impl From<crate::cli::RunError> for ProbeError {
    fn from(error: crate::cli::RunError) -> Self {
        Self { code: error.code, message: error.message }
    }
}

impl From<crate::rpc::RpcError> for ProbeError {
    fn from(error: crate::rpc::RpcError) -> Self {
        Self { code: bk_base::js::string(&error.code), message: error.message }
    }
}

/// What a probe learned.
#[derive(Default)]
pub struct Probed {
    pub broken: bool,
    pub compatible: bool,
    pub version: String,
}

/// Asks the program whether it is the one Botkins needs, with the same command and transport the
/// adapter uses. No sign-in, account read, model request or tool grant is needed for that.
pub async fn probe(
    file: &str,
    env: &std::collections::BTreeMap<String, String>,
    command: &str,
    home: &str,
    platform: &str,
    node: Option<&str>,
) -> std::result::Result<Probed, ProbeError> {
    let invoke = |args: Vec<String>| {
        let (file, args) = match node {
            Some(node) => (node.to_owned(), std::iter::once(file.to_owned()).chain(args).collect()),
            None => (file.to_owned(), args),
        };
        let options = RunOptions {
            timeout: Duration::from_millis(PROBE_MS),
            env: Some(env.clone()),
            cwd: Some(home.to_owned()),
            input: None,
            platform: platform.to_owned(),
        };
        async move { run(&file, &args, &options).await }
    };
    if let Some(program) = crate::acp::by_command(command) {
        let args: Vec<String> = program.args.iter().map(|arg| (*arg).to_owned()).collect();
        let rpc = Rpc::spawn(file, &args, env, Some(home), true)?;
        let _ended = EndOnDrop(rpc.clone());
        let info = rpc
            .request(
                "initialize",
                Some(json!({ "protocolVersion": 1, "clientCapabilities": {}, "clientInfo": { "name": "botkins", "title": "Botkins", "version": "1.0.0" } })),
                Duration::from_millis(PROBE_MS),
            )
            .await;
        rpc.kill().await;
        let info = info?;
        let compatible = info.get("protocolVersion").and_then(Value::as_i64) == Some(1) && info.get("agentCapabilities").is_some_and(|held| !held.is_null());
        let version = version_of(info.pointer("/agentInfo/version").and_then(Value::as_str).unwrap_or(""));
        return Ok(Probed { broken: false, compatible, version });
    }
    if command == "codex" {
        let rpc = Rpc::spawn(file, &["app-server".to_owned()], env, Some(home), false)?;
        let _ended = EndOnDrop(rpc.clone());
        let info = rpc
            .request(
                "initialize",
                Some(json!({ "clientInfo": { "name": "botkins", "title": "Botkins", "version": "1.0.0" }, "capabilities": { "experimentalApi": true } })),
                Duration::from_millis(PROBE_MS),
            )
            .await;
        let outcome = async {
            let info = info?;
            let mut version = version_of(info.text("userAgent").unwrap_or(""));
            if version.is_empty() {
                version = version_of(&invoke(vec!["--version".into()]).await?.stdout);
            }
            Ok::<_, ProbeError>(Probed { broken: false, compatible: info.filled("userAgent").is_some() && !version.is_empty(), version })
        }
        .await;
        rpc.kill().await;
        return outcome;
    }
    let answer = invoke(vec!["--version".into()]).await?;
    if answer.code != Some(0) {
        return Ok(Probed { broken: true, ..Probed::default() });
    }
    let version = version_of(if answer.stdout.is_empty() { &answer.stderr } else { &answer.stdout });
    if version.is_empty() {
        return Ok(Probed::default());
    }
    let help = invoke(if command == "opencode" { vec!["serve".into(), "--help".into()] } else { vec!["--help".into()] }).await?;
    let text = format!("{}{}", help.stdout, help.stderr);
    let has = |pattern: &str| Regex::new(pattern).expect("a fixed pattern").is_match(&text);
    let compatible = match command {
        "claude" => has(r"--print(?-u:\b)") && has(r"--output-format(?-u:\b)"),
        "opencode" => has(r"--hostname(?-u:\b)") && has(r"--port(?-u:\b)"),
        _ => false,
    };
    Ok(Probed { broken: false, compatible: help.code == Some(0) && compatible, version })
}

/// Ends the program when its probe is given up on half way, as a copy checked ahead of its turn is
/// once an earlier one works.
struct EndOnDrop(Arc<Rpc>);

impl Drop for EndOnDrop {
    fn drop(&mut self) {
        self.0.kill_now();
    }
}

/// Finds and checks the command-line tool of one provider.
pub struct ProviderCli {
    options: CliOptions,
    preference: Option<PathBuf>,
    last: Mutex<Option<Last>>,
    locating: Mutex<Option<Arc<Look>>>,
    gate: tokio::sync::Mutex<()>,
    changing: AtomicBool,
}

/// `BOTKINS_<NAME>`, then the name the app had before.
fn setting(env: &std::collections::BTreeMap<String, String>, name: &str) -> Option<String> {
    ["BOTKINS_", "COMMANDER_"].into_iter().find_map(|prefix| env.get(&format!("{prefix}{name}")).filter(|value| !value.is_empty()).cloned())
}

impl ProviderCli {
    pub fn new(options: CliOptions) -> Arc<Self> {
        let preference = options.data_dir.as_ref().map(|dir| dir.join("cli-path.json"));
        let (last, locating, gate) = Default::default();
        Arc::new(Self { options, preference, last, locating, gate, changing: AtomicBool::new(false) })
    }

    pub fn command(&self) -> &str {
        &self.options.command
    }

    pub fn machine(&self) -> &Machine {
        &self.options.machine
    }

    /// A command change is under way.
    pub fn changing(&self) -> bool {
        self.changing.load(Ordering::SeqCst)
    }

    fn set_changing(&self, on: bool) {
        self.changing.store(on, Ordering::SeqCst);
    }

    /// The program named for this host (`BOTKINS_<ID>_BINARY`), if one is.
    pub(crate) fn override_path(&self) -> Option<String> {
        self.options
            .override_path
            .as_ref()
            .and_then(|given| given())
            .filter(|path| !path.is_empty())
            .or_else(|| setting(&self.options.machine.env, &format!("{}_BINARY", self.options.id.to_uppercase().replace('-', "_"))))
    }

    /// The path the person chose, or none.
    pub fn choice(&self) -> Result<Option<String>> {
        if let Some(configured) = self.override_path() {
            return Ok(Some(validate_path(&configured)?.to_owned()));
        }
        let Some(file) = self.preference.as_ref().filter(|file| file.exists()) else { return Ok(None) };
        let saved = std::fs::read_to_string(file)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .ok_or_else(|| Error::new("Enter the absolute path to the command on this computer."))?;
        match saved.at("path") {
            Value::Null => Ok(None),
            Value::String(path) => Ok(Some(validate_path(path)?.to_owned())),
            _ => Err(Error::new("Enter the absolute path to the command on this computer.")),
        }
    }

    /// Tries one copy.
    async fn inspect(&self, mut entry: Candidate, search: &Search) -> Candidate {
        let machine = &self.options.machine;
        let command = &self.options.command;
        let platform = machine.platform.as_str();
        let app_codex = command == "codex" && entry.bundled;
        let unsupported = "This app's Codex helper can't run as a standalone command. Choose a separate Codex CLI or update the app.";
        let fail = |entry: &mut Candidate, message: &str| {
            entry.version = String::new();
            entry.state = "broken".to_owned();
            entry.message = Some(message.to_owned());
        };
        let path = entry.path.clone();
        if !runnable(&path, platform) {
            let mut entry = entry;
            fail(&mut entry, "The command is missing or not executable. Check the path and permissions.");
            return entry;
        }
        let shim = if platform == "win32" { npm_shim(&path) } else { None };
        let dirs: Vec<String> = std::iter::once(dirname(&path)).chain(search.folders.iter().cloned()).collect();
        let wants_node = shim.is_some() || needs_node(&path).unwrap_or(false);
        let node = if wants_node { find_binary("node", machine, &Find { override_path: None, folders: Some(&dirs) }).await } else { None };
        if wants_node && node.is_none() {
            fail(&mut entry, "This command needs Node.js. Install Node.js or choose a standalone copy.");
            return entry;
        }
        if let Some(shim) = &shim
            && !Path::new(shim).exists()
        {
            fail(&mut entry, "This Windows shortcut points to a missing package. Repair the package and rescan.");
            return entry;
        }
        let path_env = node.iter().map(|node| dirname(node)).chain(search.folders.iter().cloned()).collect::<Vec<_>>().join(&search.delimiter.to_string());
        let clean = probe_env(&machine.env, &machine.home, &path_env);
        let result = probe(&path, &clean, command, &machine.home, platform, None).await;
        let probed = match result {
            Ok(probed) => probed,
            Err(error) => {
                if app_codex {
                    entry.version = String::new();
                    entry.state = "incompatible".to_owned();
                    entry.message = Some(unsupported.to_owned());
                } else if error.code == "BOTKINS_PROVIDER_EXIT" || error.code == "-32601" {
                    entry.version = String::new();
                    entry.state = "incompatible".to_owned();
                    entry.message = Some("This copy did not start the provider protocol.".to_owned());
                } else {
                    fail(
                        &mut entry,
                        if error.code == "ETIMEDOUT" {
                            "The command did not answer in time."
                        } else {
                            "The command could not start. Check its runtime and permissions."
                        },
                    );
                }
                return entry;
            }
        };
        if probed.broken {
            fail(&mut entry, "The command failed to start. Check its runtime and rescan.");
            return entry;
        }
        entry.version = probed.version;
        if !probed.compatible {
            entry.state = "incompatible".to_owned();
            entry.message = Some(if app_codex { unsupported.to_owned() } else { format!("This copy does not support the {command} features Botkins needs.") });
            return entry;
        }
        if app_codex {
            // A desktop helper can speak app-server but lack the independent sign-in command.
            let options = RunOptions {
                timeout: Duration::from_millis(PROBE_MS),
                env: Some(clean.clone()),
                cwd: Some(machine.home.clone()),
                input: None,
                platform: platform.to_owned(),
            };
            let login = run(&path, &["login".to_owned(), "--help".to_owned()], &options).await;
            let fine = login.is_ok_and(|login| {
                login.code == Some(0) && Regex::new(r"--device-auth(?-u:\b)").expect("a fixed pattern").is_match(&format!("{}{}", login.stdout, login.stderr))
            });
            if !fine {
                entry.state = "incompatible".to_owned();
                entry.message = Some(unsupported.to_owned());
                return entry;
            }
        }
        entry.state = "ready".to_owned();
        entry.node = node;
        entry.script = shim;
        entry
    }

    /// Whether a turn needs every copy looked at: only when a `prefer` rule picks among them all.
    fn prefers_among_all(&self, choice: Option<&str>) -> bool {
        choice.is_none() && self.options.prefer.is_some()
    }

    /// The copies there are, tried in the order they were found, and the one Botkins uses. With `first`,
    /// only as many are checked as it takes to know that one: a turn waits for this, and a stale copy
    /// elsewhere can take seconds to not answer.
    async fn discover(&self, choice: Option<&str>, fresh: bool, first: bool) -> Result<Scan> {
        let machine = &self.options.machine;
        let command = &self.options.command;
        let platform = machine.platform.as_str();
        let search = provider_search(command, machine, None, None, fresh).await;
        let bundled = self.options.bundled.as_ref().and_then(|given| given());
        let sdk_path =
            bundled.as_ref().filter(|path| Path::new(path).exists()).and_then(|path| bk_base::os::realpath(path).ok()).map(|path| crate::cli::path_of(&path));
        let mut entries: Vec<(String, String, bool)> = Vec::new();
        if let Some(choice) = choice {
            entries.push((choice.to_owned(), "Selected path".to_owned(), false));
        }
        entries.extend(search.files.iter().map(|found| (found.path.clone(), found.source.clone(), found.bundled)));
        if let Some(bundled) = &bundled {
            entries.push((bundled.clone(), "Bundled with Botkins".to_owned(), true));
        }
        // Copies that are the same file are one copy.
        let mut unique: Vec<(String, Candidate)> = Vec::new();
        for (path, found_source, found_bundled) in entries {
            if is_access_shim(&path, command, platform) {
                if Some(path.as_str()) == choice {
                    return Err(Error::new("Choose the original command, not the shortcut Botkins added."));
                }
                continue;
            }
            let copy = detect_binary_copy(Some(&path), false, "", &Disk);
            let real_path = copy.real_path.clone().unwrap_or_else(|| path.clone());
            let sdk = bundled.as_deref() == Some(path.as_str()) || sdk_path.as_deref() == Some(real_path.as_str());
            let owned = found_bundled || copy.binary_source == "bundled" || sdk;
            let source = if owned {
                if sdk { "Bundled with Botkins" } else { "App bundle" }
            } else if copy.binary_source == "npm" {
                "npm"
            } else if copy.binary_source == "homebrew" {
                "Homebrew"
            } else {
                found_source.as_str()
            };
            let info = if runnable(&real_path, platform) { bk_base::os::stat(&real_path).ok() } else { None };
            let file_id = info.map(|info| {
                use bk_base::os::MetadataExt as _;
                format!("{}:{}", info.dev(), info.ino())
            });
            let key = match (&copy.npm_package, &copy.npm_prefix) {
                (Some(package), Some(prefix)) => format!("{prefix}/{package}"),
                _ => file_id.unwrap_or_else(|| real_path.clone()),
            };
            let identity = if platform == "win32" { key.to_lowercase() } else { key };
            let fresh_entry = Candidate { path: path.clone(), real_path, source: source.to_owned(), bundled: owned, ..Candidate::default() };
            match unique.iter_mut().find(|(known, _)| *known == identity) {
                None => unique.push((identity, fresh_entry)),
                Some((_, previous)) => {
                    if Some(previous.path.as_str()) != choice && !runnable(&previous.path, platform) && runnable(&path, platform) {
                        *previous = fresh_entry;
                    } else if owned {
                        previous.bundled = true;
                        previous.source = source.to_owned();
                    }
                }
            }
        }
        let found: Vec<Candidate> = unique.into_iter().map(|(_, entry)| entry).collect();
        let mut candidates: Vec<Candidate> = Vec::new();
        if first && !self.prefers_among_all(choice) {
            // Three at a time, and answered in order, so the copy is the one a whole scan would choose.
            let wanted = found.into_iter().filter(|item| choice.is_none_or(|choice| item.path == choice));
            let checks: Vec<_> = wanted.map(|item| self.inspect(item, &search)).collect();
            let mut checks = stream::iter(checks).buffered(3);
            while let Some(candidate) = checks.next().await {
                let ready = candidate.state == "ready";
                candidates.push(candidate);
                if ready {
                    break;
                }
            }
        } else {
            // Search roots are bounded. A batch of broken installs must not hide the first usable
            // command farther down the search path.
            let mut next = 0;
            while next < found.len() {
                let batch: Vec<Candidate> = found[next..(next + 12).min(found.len())].to_vec();
                next += batch.len();
                let tried = self.inspect_all(batch, &search).await;
                candidates.extend(tried);
                if candidates.iter().any(|item| item.state == "ready") {
                    break;
                }
            }
            if let Some(fallback) = found.get(next..).and_then(|rest| rest.iter().find(|item| Some(item.path.as_str()) == bundled.as_deref())) {
                candidates.push(self.inspect(fallback.clone(), &search).await);
            }
        }
        let ready: Vec<Candidate> = candidates.iter().filter(|item| item.state == "ready").cloned().collect();
        let selected = match choice {
            Some(choice) => ready.iter().find(|item| item.path == choice).cloned(),
            None => self.options.prefer.as_ref().and_then(|prefer| prefer(&ready)).or_else(|| ready.first().cloned()),
        };
        let state = if selected.is_some() { "ready".to_owned() } else { candidates.first().map_or_else(|| "missing".to_owned(), |first| first.state.clone()) };
        Ok(Scan {
            command: command.clone(),
            selected,
            explicit: choice.is_some(),
            candidates,
            state,
            login_path: search.login_path.clone(),
            alias: search.alias,
        })
    }

    /// Tries up to three copies at a time, keeping their order.
    async fn inspect_all(&self, batch: Vec<Candidate>, search: &Search) -> Vec<Candidate> {
        let mut done: Vec<Option<Candidate>> = vec![None; batch.len()];
        for group in batch.chunks(3).enumerate() {
            let (round, group) = group;
            let tried = crate::join::all(group.iter().map(|entry| self.inspect(entry.clone(), search)).collect()).await;
            for (offset, candidate) in tried.into_iter().enumerate() {
                done[round * 3 + offset] = Some(candidate);
            }
        }
        done.into_iter().flatten().collect()
    }

    /// Looks for the command. With `fresh` false, a look made in the last 30 seconds is used
    /// while the files it found are unchanged.
    pub async fn scan(&self, fresh: bool) -> Result<Arc<Scan>> {
        let choice = self.choice()?;
        if !fresh {
            let _turn = self.gate.lock().await;
            if let Some(kept) = self.kept(&choice, true) {
                return Ok(kept);
            }
            let result = Arc::new(self.discover(choice.as_deref(), false, false).await?);
            self.remember(choice, result.clone(), true);
            return Ok(result);
        }
        let result = Arc::new(self.discover(choice.as_deref(), true, false).await?);
        self.remember(choice, result.clone(), true);
        Ok(result)
    }

    /// The last answer, while it is recent and the copy it names is unchanged. With `whole`, only one
    /// that lists every copy.
    fn kept(&self, choice: &Option<String>, whole: bool) -> Option<Arc<Scan>> {
        let last = self.last.lock();
        let last = last.as_ref().filter(|last| last.whole || !whole)?;
        (last.choice == *choice && last.result.selected.is_some() && last.until > now_ms() && stamp(&last.result) == last.stamp).then(|| last.result.clone())
    }

    fn remember(&self, choice: Option<String>, result: Arc<Scan>, whole: bool) {
        let stamp = stamp(&result);
        *self.last.lock() = Some(Last { choice, result, stamp, until: now_ms() + SCAN_FRESH_MS, whole });
    }

    /// The copy the last look chose, without looking again. The list that look made may be a short one,
    /// so it is not given out.
    pub fn selected(&self) -> Option<Candidate> {
        self.last.lock().as_ref().and_then(|last| last.result.selected.clone())
    }

    /// The path of the command to run, or none when it isn't installed. A command that is there
    /// but doesn't work is an error saying why. It never waits for a whole scan, not even one under way.
    pub async fn locate(&self) -> Result<Option<String>> {
        let choice = self.choice()?;
        let result = match self.kept(&choice, false) {
            Some(kept) => kept,
            None => self.look(choice).await?,
        };
        if result.selected.is_none() && result.state != "missing" {
            return Err(Error::new(result.candidates.first().and_then(|first| first.message.clone()).unwrap_or_default()));
        }
        Ok(result.selected.as_ref().map(|selected| selected.path.clone()))
    }

    /// Looks for the copy to run, or joins the look under way for the same choice. The answer is kept
    /// unless a copy was saved, or a look for another choice began, while it ran.
    async fn look(&self, choice: Option<String>) -> Result<Arc<Scan>> {
        let look = {
            let mut locating = self.locating.lock();
            match locating.as_ref().filter(|look| look.choice == choice) {
                Some(look) => look.clone(),
                None => locating.insert(Arc::new(Look { choice: choice.clone(), answer: OnceCell::new() })).clone(),
            }
        };
        let answer = look.answer.get_or_init(|| async { self.discover(choice.as_deref(), false, true).await.map(Arc::new) }).await.clone();
        let mut locating = self.locating.lock();
        if locating.as_ref().is_some_and(|current| Arc::ptr_eq(current, &look)) {
            if let Ok(result) = &answer {
                let whole = self.prefers_among_all(choice.as_deref());
                self.remember(choice, result.clone(), whole);
            }
            *locating = None;
        }
        answer
    }

    /// Refuses when the command is installed already (nothing is installed twice) or can't be told apart.
    pub async fn require_missing(&self, name: &str) -> Result<()> {
        let result = self.scan(true).await?;
        if self.changing() {
            return Err(Error::new("Wait for the command change to finish."));
        }
        if let Some(selected) = &result.selected {
            return Err(Error::new(format!("{name} is already installed. Using {}.", selected.path)));
        }
        if result.state != "missing" {
            return Err(Error::new(result.candidates.first().and_then(|first| first.message.clone()).unwrap_or_default()));
        }
        Ok(())
    }

    /// Saves the person's choice of path (or none, to look again). `before_save` is asked first, and may refuse.
    pub async fn select<F: std::future::Future<Output = Result<()>>>(&self, path: Option<&str>, before_save: impl FnOnce() -> F) -> Result<Arc<Scan>> {
        if self.override_path().is_some() {
            return Err(Error::new("This computer sets the command path in its environment. Clear that override before choosing a different copy."));
        }
        let Some(preference) = &self.preference else { return Err(Error::new("This provider has no settings folder.")) };
        if let Some(path) = path {
            validate_path(path)?;
        }
        let result = Arc::new(self.discover(path, true, false).await?);
        if path.is_some() && result.selected.is_none() {
            return Err(Error::new(result.candidates.first().and_then(|first| first.message.clone()).unwrap_or_default()));
        }
        before_save().await?;
        if let Some(dir) = preference.parent() {
            private_dir(dir).map_err(|error| Error::new(error.to_string()))?;
        }
        write_atomic(preference, json!({ "path": path }).to_string().as_bytes())?;
        // A look still under way was for the choice before this one: its answer is not kept.
        *self.locating.lock() = None;
        self.remember(path.map(str::to_owned), result.clone(), true);
        Ok(result)
    }

    /// The environment the tool runs in.
    pub async fn environment(&self, extra: &[(&str, Option<&str>)]) -> std::collections::BTreeMap<String, String> {
        let mut env = cli_env(&self.options.machine, extra).await;
        for (name, value) in self.options.held.all() {
            env.entry(name).or_insert(value);
        }
        if let Some(selected) = self.selected() {
            if selected.bundled {
                env.insert("DISABLE_AUTOUPDATER".into(), "1".into());
                env.insert("OPENCODE_DISABLE_AUTOUPDATE".into(), "1".into());
            }
            if let Some(node) = &selected.node {
                let path = env.get("PATH").cloned().unwrap_or_default();
                env.insert("PATH".into(), format!("{}{}{}", dirname(node), self.options.machine.delimiter(), path));
            }
        }
        env
    }

    /// Whether the command, started the way a terminal would, comes up with this version.
    pub async fn verify(&self, file: &str, env: &std::collections::BTreeMap<String, String>, version: &str, node: Option<&str>) -> Result<bool> {
        let machine = &self.options.machine;
        match probe(file, env, &self.options.command, &machine.home, &machine.platform, node).await {
            Ok(answer) => Ok(answer.compatible && answer.version == version),
            Err(error) if node.is_some() && ["EACCES", "ENOENT", "ENOEXEC", "ETIMEDOUT"].contains(&error.code.as_str()) => Ok(false),
            Err(error) => Err(Error::new(error.message)),
        }
    }
}

fn stamp(scan: &Scan) -> String {
    match &scan.selected {
        Some(selected) => [Some(&selected.path), selected.node.as_ref(), selected.script.as_ref()]
            .iter()
            .map(|file| file.map_or_else(String::new, |file| fingerprint(file)))
            .collect::<Vec<_>>()
            .join("|"),
        None => String::new(),
    }
}

/// The owner's way to look at, choose or expose a provider's command. A client names a provider and
/// an action, never a command or a link destination. Returns `{ …scan, candidates, selected, access }`.
pub async fn provider_cli_setup<F, G>(
    resolver: &Arc<ProviderCli>,
    busy: impl Fn() -> bool + Send + Sync + Clone,
    stop: impl FnOnce() -> F,
    changed: impl FnOnce() -> G,
    request: &Value,
    internals: &Internals,
) -> Result<Value>
where
    F: std::future::Future<Output = ()>,
    G: std::future::Future<Output = ()>,
{
    let action = request.text("action");
    if !matches!(action, Some("scan" | "select" | "enable" | "disable")) {
        return Err(Error::new("Choose a provider command and an action."));
    }
    let changing = action != Some("scan");
    let idle = || if busy() { Err(Error::new("Finish the active provider work before changing its command.")) } else { Ok(()) };
    if changing && resolver.changing() {
        return Err(Error::new("A command change is already in progress."));
    }
    if changing {
        resolver.set_changing(true);
    }
    let outcome = async {
        if changing {
            idle()?;
        }
        let result = if action == Some("select") {
            let path = request.at("path");
            let path = match path {
                Value::Null => None,
                Value::String(path) => Some(path.as_str()),
                _ => return Err(Error::new("Enter the absolute path to the command on this computer.")),
            };
            resolver
                .select(path, || async {
                    idle()?;
                    stop().await;
                    Ok(())
                })
                .await?
        } else {
            resolver.scan(true).await?
        };
        if action == Some("select") {
            changed().await;
        }
        let machine = resolver.machine();
        let version = result.selected.as_ref().map(|selected| selected.version.clone()).unwrap_or_default();
        let verifier = resolver.clone();
        let verify: Verify = Arc::new(move |file, env, node| {
            let verifier = verifier.clone();
            let version = version.clone();
            Box::pin(async move { verifier.verify(&file, &env, &version, node.as_deref()).await.unwrap_or(false) })
        });
        let input = AccessInput {
            command: resolver.command().to_owned(),
            selected: result.selected.as_ref().map(Candidate::selected),
            home: machine.home.clone(),
            platform: machine.platform.clone(),
            env: machine.env.clone(),
            login_path: result.login_path.clone(),
            alias: result.alias,
            verify,
        };
        let scanning = json!({ "action": "scan" });
        let access: Value = cli_access(&input, if action == Some("select") { &scanning } else { request }, internals).await?;
        let mut out = Map::new();
        out.put("command", result.command.as_str());
        out.put("selected", result.selected.as_ref().map(Candidate::described));
        out.put("explicit", result.explicit);
        out.put("candidates", result.candidates.iter().map(Candidate::described).collect::<Vec<_>>());
        out.put("state", result.state.as_str());
        out.put("access", access);
        Ok(Value::Object(out))
    }
    .await;
    if changing {
        resolver.set_changing(false);
    }
    outcome
}
