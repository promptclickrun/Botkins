//! A channel's GitHub repository ("channel-work-v1"): its managed worktrees stay current with `origin/<base>`, and
//! nothing a person or a bot wrote is ever thrown away (desktop/channel-repo.mjs).
//!
//!   project.repo = { repository: "owner/name", remoteId?, base, root, managed?, tip?, syncedAt?, state, pause?, branches }
//!
//! `root` is the checkout the worktrees come from: a folder the project already has, or one Botkins cloned (`managed`).
//! The managed worktrees are the project's jobs, one per active branch.
//!
//! A sync fetches `origin/<base>`, then takes each worktree there on its own: a branch with nothing of its own is
//! fast-forwarded, one with commits is rebased, and one that was pushed or holds merges gets a merge instead, since
//! rebasing it would need a force-push later. Then the remote is asked again. "Synced" is written only when the tip has
//! not moved meanwhile and is an ancestor of what the branch holds.
//!
//! It pauses, and says why and what to do, on: uncommitted work, a conflict (the rebase is undone first), no network, no
//! access, a missing base, a rewritten base, or a branch in a state it doesn't know. It never resets, stashes, cleans or
//! force-pushes. The branch as it was before a sync is kept at `refs/botkins/before-sync/<chat id>`.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Workspace, rules};
use bk_state::{Docs, State};
use parking_lot::Mutex;
use tokio::{sync::Notify, task::JoinSet};

use crate::{git, jobs::Jobs, others::Others, project_folders::repository_name, projects, rx::pattern};

const NETWORK: Duration = Duration::from_secs(120);
/// A first look at a repository answers the person while they wait.
const LOOK: Duration = Duration::from_secs(25);
const LOCAL: Duration = Duration::from_secs(10 * 60);
/// How often a channel's repository is looked at when nothing else asked.
const POLL_MS: i64 = 5 * 60_000;
/// How many times one sync follows a base that keeps moving before it leaves the rest for the next look.
const CHASE: usize = 3;
/// GitHub's own sign-in, through the GitHub CLI, and no other helper (as a job's push).
const GITHUB: [&str; 4] = ["-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential"];
/// The person's own git settings may not stash, move other branches or open an editor during a sync.
const QUIET: [&str; 8] = ["-c", "rebase.autoStash=false", "-c", "merge.autoStash=false", "-c", "rebase.updateRefs=false", "-c", "rebase.autoSquash=false"];
const NO_REPOSITORY: &str = "This channel has no repository.";

pattern!(CREDENTIALS, r"//[^@/\s]+@");
pattern!(HEAD_LINE, r"\trefs/heads/(.+)$");
pattern!(FULL_NAME, r"^[\w.-]+/[\w.-]+$");
pattern!(NODE_ID, r"^[\w=+/-]{4,80}$");
pattern!(SPACE_OR_NUL, r"[\s\x00]");
pattern!(MISSING_REF, i, r"couldn't find remote ref|could not find remote (?:ref|branch)");
pattern!(
    OFFLINE,
    i,
    r"could not resolve host|failed to connect|couldn't connect|connection (?:refused|reset|timed out)|network is unreachable|operation timed out|timed out|unable to look up|early EOF|SSL|TLS"
);
pattern!(
    NO_ACCESS,
    i,
    r"authentication failed|could not read (?:username|password)|permission denied|access denied|not found|returned error: 40[134]|does not appear to be a git repository|could not read from remote"
);

/// What git, or anything else under a sync, said when it failed.
struct Said {
    code: Option<i32>,
    text: String,
    killed: bool,
}

/// Why a sync stopped. `reason` is for code, `message` and `fix` are for the person.
struct Pause {
    reason: &'static str,
    message: String,
    fix: String,
    files: Option<Vec<String>>,
}

impl Pause {
    fn new(reason: &'static str, message: impl Into<String>, fix: impl Into<String>) -> Self {
        Self { reason, message: message.into(), fix: fix.into(), files: None }
    }

    fn with_files(mut self, files: Vec<String>) -> Self {
        self.files = Some(files);
        self
    }

    fn view(&self) -> Value {
        let mut out = json!({ "reason": self.reason, "message": self.message, "fix": self.fix, "at": now_ms() });
        if let Some(files) = &self.files {
            out.put("files", json!(files));
        }
        out
    }

    fn sentence(&self) -> Error {
        Error::new(format!("{} {}", self.message, self.fix))
    }
}

enum Stop {
    Pause(Pause),
    Failed(Said),
}

impl From<Said> for Stop {
    fn from(said: Said) -> Self {
        Self::Failed(said)
    }
}

impl From<Pause> for Stop {
    fn from(pause: Pause) -> Self {
        Self::Pause(pause)
    }
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        Self::Failed(Said { code: None, text: error.message().to_owned(), killed: false })
    }
}

impl Stop {
    fn pause(self) -> Pause {
        match self {
            Self::Pause(pause) => pause,
            Self::Failed(said) => Pause::new("failed", format!("The sync didn't finish: {}", last_line(&said)), "Choose Sync now to try again."),
        }
    }
}

/// What was said, without a password a URL may carry.
fn plain(said: &Said) -> String {
    let text = if said.text.is_empty() { "git failed" } else { &said.text };
    js::trim(&CREDENTIALS.replace_all(text, "//")).to_owned()
}

fn last_line(said: &Said) -> String {
    let plain = plain(said);
    js::head(plain.split('\n').next_back().unwrap_or_default(), 300).to_owned()
}

fn missing_base(repository: &str, base: &str) -> Pause {
    Pause::new("base", format!("{repository} has no branch named {base}."), "Choose the branch this channel should follow.")
}

/// What a failed talk with the remote means for the person.
fn remote_pause(said: &Said, repository: &str, base: &str) -> Pause {
    let text = plain(said);
    if MISSING_REF.is_match(&text) {
        return missing_base(repository, base);
    }
    if OFFLINE.is_match(&text) || said.killed {
        return Pause::new("offline", "Couldn't reach GitHub.", "Your work is safe here. Botkins tries again on its own, or choose Sync now.");
    }
    if NO_ACCESS.is_match(&text) {
        return Pause::new(
            "access",
            format!("This computer can no longer open {repository}."),
            "Sign in to GitHub on this computer with an account that can open it, then choose Sync now.",
        );
    }
    Pause::new("failed", format!("The fetch didn't finish: {}", last_line(said)), "Choose Sync now to try again.")
}

fn args(groups: &[&[&str]]) -> Vec<String> {
    groups.iter().flat_map(|group| group.iter()).map(|arg| (*arg).to_owned()).collect()
}

/// Runs git with the repository's own programs off, else what it said.
async fn run_git(cwd: &Path, list: &[&str], timeout: Duration) -> std::result::Result<String, Said> {
    let mut all = vec!["-C".to_owned(), cwd.to_string_lossy().into_owned()];
    all.extend(git::safe());
    all.extend(git::filter_overrides(cwd).await);
    all.extend(list.iter().map(|arg| (*arg).to_owned()));
    let env = [("LC_ALL", "C"), ("GIT_EDITOR", "true"), ("GIT_SEQUENCE_EDITOR", "true")].map(|(name, value)| (name.to_owned(), value.to_owned()));
    let ran = git::exec("git", &all, None, &env, timeout, 32 * 1024 * 1024).await;
    if ran.ok() {
        return Ok(ran.stdout);
    }
    let text = if !ran.stderr.is_empty() { ran.stderr } else { ran.spawn_error.unwrap_or_else(|| format!("Command failed: git {}", all.join(" "))) };
    Err(Said { code: ran.code, text, killed: ran.timed_out })
}

/// A local git call.
async fn local(cwd: &Path, list: &[&str]) -> std::result::Result<String, Said> {
    run_git(cwd, list, LOCAL).await
}

/// The answer, trimmed, or nothing when git says no.
async fn ask(cwd: &Path, list: &[&str]) -> Option<String> {
    local(cwd, list).await.ok().map(|out| js::trim(&out).to_owned())
}

async fn line(cwd: &Path, list: &[&str]) -> std::result::Result<String, Said> {
    Ok(js::trim(&local(cwd, list).await?).to_owned())
}

/// Whether `older` is an ancestor of `newer`. Exit 1 is "no": anything else means git could not tell, which is never a yes.
async fn is_ancestor(cwd: &Path, older: &str, newer: &str) -> std::result::Result<bool, Said> {
    match local(cwd, &["merge-base", "--is-ancestor", older, newer]).await {
        Ok(_) => Ok(true),
        Err(said) if said.code == Some(1) => Ok(false),
        Err(said) => Err(said),
    }
}

fn nul_list(text: &str) -> Vec<String> {
    text.split('\0').filter(|part| !part.is_empty()).map(str::to_owned).collect()
}

/// What a worktree holds that isn't committed, but what its setup made. An error when git can't tell: that is never "clean".
async fn dirty(path: &Path, setup_files: &[&str]) -> std::result::Result<Vec<String>, Said> {
    let out = local(path, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]).await?;
    let mut parts = out.split('\0');
    let mut files = Vec::new();
    while let Some(part) = parts.next() {
        if js::len(part) < 4 {
            continue;
        }
        let file = js::slice(part, 3, js::len(part));
        if !(part.starts_with("??") && setup_files.contains(&file)) {
            files.push(file.to_owned());
        }
        if part.starts_with(['R', 'C']) {
            parts.next();
        }
    }
    Ok(files)
}

/// Files the base brings that are in the folder without git knowing them, ignored ones too: git would write over those.
async fn in_the_way(path: &Path, from: &str, tip: &str) -> std::result::Result<Vec<String>, Said> {
    let fork = ask(path, &["merge-base", from, tip]).await.filter(|fork| !fork.is_empty()).unwrap_or_else(|| from.to_owned());
    let added = nul_list(&local(path, &["diff", "--no-ext-diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", &fork, tip]).await?);
    let here: Vec<String> = added.into_iter().filter(|file| path.join(file).exists()).collect();
    if here.is_empty() {
        return Ok(here);
    }
    let known: HashSet<String> = nul_list(&local(path, &["ls-files", "-z"]).await?).into_iter().collect();
    Ok(here.into_iter().filter(|file| !known.contains(file)).collect())
}

// ── what the state holds ─────────────────────────────────────────────────────────────────────

fn repo_of<'a>(state: &'a State, project: &str) -> Option<&'a Value> {
    state.doc(Docs::Projects, project)?.as_object()?.get("repo").filter(|repo| repo.is_object())
}

fn repo_mut<'a>(state: &'a mut State, project: &str) -> Option<&'a mut Value> {
    state.doc_mut(Docs::Projects, project)?.get_mut("repo").filter(|repo| repo.is_object())
}

fn entry_of<'a>(state: &'a State, project: &str, chat: &str) -> Option<&'a Value> {
    repo_of(state, project)?.at("branches").as_object()?.get(chat)
}

fn set_entry(state: &mut State, project: &str, chat: &str, entry: Value) {
    let Some(repo) = repo_mut(state, project) else { return };
    if !repo.at("branches").is_object() {
        repo.put("branches", json!({}));
    }
    if let Some(Value::Object(branches)) = repo.get_mut("branches") {
        branches.insert(chat.to_owned(), entry);
    }
}

fn job_of<'a>(state: &'a State, chat: &str) -> Option<&'a Value> {
    state.chat(chat).map(|chat| chat.extra.at("job")).filter(|job| job.is_object())
}

fn change_job(ws: &Workspace, chat: &str, change: impl FnOnce(&mut Value)) {
    if let Some(job) = ws.write().chat_mut(chat).and_then(|chat| chat.extra.get_mut("job")) {
        change(job);
    }
}

/// Whether two names lead to one folder. Git names a checkout by its real path, which differs from the folder's own
/// through a symlink (macOS's temporary folders, a linked home folder).
fn same_folder(one: &str, other: &str) -> bool {
    let real = |path: &str| bk_base::os::realpath(path).unwrap_or_else(|_| PathBuf::from(path));
    !one.is_empty() && !other.is_empty() && (one == other || real(one) == real(other))
}

/// The project's open worktrees that came from the channel's checkout, by their chats' ids.
fn managed(state: &State, project: &str) -> Vec<String> {
    let Some(root) = repo_of(state, project).and_then(|repo| repo.filled("root")) else { return Vec::new() };
    projects::chats_of(state, project)
        .filter(|chat| {
            let job = chat.extra.at("job");
            job.text("where") == Some("worktree")
                && job.text("state") == Some("open")
                && job.truthy("path")
                && job.text("root").is_some_and(|from| same_folder(from, root))
        })
        .map(|chat| chat.id.clone())
        .collect()
}

/// The chats that write in a worktree: its thread, and any later stage or helper that works there.
fn users(state: &State, chat: &str) -> Vec<String> {
    let path = job_of(state, chat).and_then(|job| job.text("path"));
    state
        .chats()
        .iter()
        .filter(|other| other.id == chat || path.is_some() && other.extra.at("worktree").text("path") == path)
        .map(|other| other.id.clone())
        .collect()
}

fn followed(state: &State) -> Vec<String> {
    state.docs(Docs::Projects).iter().filter(|project| project.at("repo").is_object()).filter_map(|project| project.text("id")).map(str::to_owned).collect()
}

/// The syncs of one project follow each other.
struct Running {
    turn: Arc<tokio::sync::Mutex<()>>,
    waiting: usize,
}

/// A sync that was asked for and isn't over: the channel shows "syncing" while there is one.
struct Syncing {
    repos: Arc<ChannelRepos>,
    ws: Arc<Workspace>,
    project: String,
}

impl Drop for Syncing {
    fn drop(&mut self) {
        {
            let mut running = self.repos.running.lock();
            if let Some(held) = running.get_mut(&self.project) {
                held.waiting -= 1;
                if held.waiting == 0 {
                    running.remove(&self.project);
                }
            }
        }
        self.ws.mark("channelSync");
    }
}

/// The repositories the channels follow, and everything that keeps them in step.
pub struct ChannelRepos {
    others: Others,
    jobs: Arc<Jobs>,
    /// One fetch at a time for each checkout.
    fetching: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    running: Mutex<HashMap<String, Running>>,
    /// When each followed channel was last looked at, for the timer.
    looked: Mutex<HashMap<String, i64>>,
    /// Whether the timer runs. It does only while a channel follows a repository.
    ticking: Mutex<bool>,
    wake: Notify,
}

impl ChannelRepos {
    pub fn new(others: Others, jobs: Arc<Jobs>) -> Arc<Self> {
        Arc::new(Self {
            others,
            jobs,
            fetching: Mutex::default(),
            running: Mutex::default(),
            looked: Mutex::default(),
            ticking: Mutex::new(false),
            wake: Notify::new(),
        })
    }

    fn identifies(&self, url: &str, repository: &str) -> bool {
        self.others.hosting.identify(url).is_some_and(|found| found.to_lowercase() == repository.to_lowercase())
    }

    pub(crate) fn is_running(&self, project: &str) -> bool {
        self.running.lock().contains_key(project)
    }

    /// What the apps show of a project's repository, or nothing. A sync under way is never kept, so a restart can't leave
    /// one spinning.
    pub fn view(&self, state: &State, project: &str) -> Value {
        let Some(Value::Object(repo)) = repo_of(state, project) else { return Value::Null };
        let mut out = repo.clone();
        for key in ["root", "remoteId", "branches"] {
            out.shift_remove(key);
        }
        let shown = if self.is_running(project) {
            Value::from("syncing")
        } else {
            repo.get("state").filter(|state| !state.is_null()).cloned().unwrap_or_else(|| "waiting".into())
        };
        out.insert("state".into(), shown);
        let branches: Vec<Value> = managed(state, project)
            .iter()
            .filter_map(|id| state.chat(id))
            .map(|chat| {
                let mut branch = Map::new();
                branch.insert("chatId".into(), chat.id.as_str().into());
                if let Some(title) = &chat.title {
                    branch.insert("title".into(), title.as_str().into());
                }
                branch.insert("botId".into(), chat.bot_id.as_str().into());
                branch.insert("branch".into(), chat.extra.at("job").at("branch").clone());
                branch.insert("state".into(), "waiting".into());
                if let Some(Value::Object(entry)) = repo.get("branches").and_then(|branches| branches.get(&chat.id)) {
                    for (key, value) in entry {
                        branch.insert(key.clone(), value.clone());
                    }
                }
                Value::Object(branch)
            })
            .collect();
        out.insert("branches".into(), Value::Array(branches));
        Value::Object(out)
    }

    /// The projects as a window sees them: earlier versions are read on their own (`channelWork.history`), and a
    /// repository is shown as it is now.
    pub(crate) fn show(&self, state: &State, projects: &mut Value) {
        let Value::Array(projects) = projects else { return };
        for project in projects {
            let id = project.text("id").unwrap_or_default().to_owned();
            let Value::Object(project) = project else { continue };
            project.shift_remove("channelHistory");
            if project.get("repo").is_some_and(Value::is_object) {
                project.insert("repo".into(), self.view(state, &id));
            }
        }
    }

    // ── attaching ───────────────────────────────────────────────────────────────────────────

    /// The repositories this computer's GitHub sign-in can open, latest first, for a picker.
    pub async fn available(&self, ws: &Workspace) -> Value {
        let list = args(&[&["api", "user/repos?per_page=100&sort=pushed", "--jq", ".[].full_name"]]);
        let said = self.jobs.gh(list, Some(ws.dir())).await;
        let names: Vec<&str> = if said.code == 0 { said.stdout.split('\n').filter(|name| FULL_NAME.is_match(name)).collect() } else { Vec::new() };
        json!(names)
    }

    /// The remote's branches.
    async fn branches(&self, ws: &Workspace, repository: &str) -> Result<Vec<String>> {
        let url = self.others.hosting.url_of(repository);
        let mut list: Vec<&str> = GITHUB.to_vec();
        list.extend(["ls-remote", "--heads", "--", &url]);
        match run_git(ws.dir(), &list, LOOK).await {
            Ok(out) => Ok(out.split('\n').filter_map(|line| HEAD_LINE.captures(line)).map(|found| found[1].to_owned()).collect()),
            Err(said) => Err(Error::new(remote_pause(&said, repository, "main").message)),
        }
    }

    /// Attaches a repository. It follows main; when there is none, nothing is attached and the answer is
    /// `{ needsBase: true, branches }`, for the owner to choose one. A folder the project already has is used as it is,
    /// and only fetched into. Otherwise Botkins clones one of its own. `wait` answers once the first sync is over.
    pub async fn attach(self: &Arc<Self>, ws: &Arc<Workspace>, project: &str, input: &Value, wait: bool) -> Result<Value> {
        let name = repository_name(input.at("repository"))?;
        let base = input.as_object().and_then(|input| input.get("base"));
        let follow = match base {
            None => "main".to_owned(),
            Some(base) => base
                .as_str()
                .filter(|base| !base.is_empty() && js::len(base) <= 250 && !SPACE_OR_NUL.is_match(base) && !base.starts_with('-'))
                .ok_or_else(|| Error::new("Choose a branch to follow."))?
                .to_owned(),
        };
        if self.is_running(project) {
            return Err(Error::new("This channel is syncing. Try again in a moment."));
        }
        let heads = self.branches(ws, &name).await?;
        if !heads.contains(&follow) {
            return Ok(json!({ "needsBase": true, "branches": heads.iter().take(200).collect::<Vec<_>>() }));
        }
        if let Some(Value::Object(held)) = ws.write().doc_mut(Docs::Projects, project) {
            held.insert("repo".into(), json!({ "repository": name, "base": follow, "root": null, "attachedAt": now_ms(), "branches": {} }));
        }
        self.looked.lock().insert(project.to_owned(), now_ms());
        self.arm(ws);
        if wait {
            return self.sync(ws, project, None, false).await;
        }
        self.sync_later(ws, project, None, false);
        Ok(self.view(&ws.read(), project))
    }

    /// Stops following. The folder, the worktrees and every branch stay.
    pub fn detach(&self, ws: &Workspace, project: &str) -> Result<Value> {
        if self.is_running(project) {
            return Err(Error::new("This channel is syncing. Try again in a moment."));
        }
        if let Some(Value::Object(held)) = ws.write().doc_mut(Docs::Projects, project) {
            held.shift_remove("repo");
        }
        self.looked.lock().remove(project);
        self.wake.notify_one();
        Ok(Value::Null)
    }

    /// Finds or makes the checkout of a repository that was just attached. What was cloned before is used again.
    async fn connect(&self, ws: &Arc<Workspace>, project: &str) -> std::result::Result<(), Stop> {
        let (name, folders) = {
            let state = ws.read();
            let held = projects::get(&state, project)?;
            let name = held.at("repo").text("repository").unwrap_or_default().to_owned();
            (name, held.texts("folders").into_iter().map(str::to_owned).collect::<Vec<_>>())
        };
        let mut root = None;
        for folder in &folders {
            let Some(top) = ask(Path::new(folder), &["rev-parse", "--show-toplevel"]).await.filter(|top| !top.is_empty()) else { continue };
            if ask(Path::new(&top), &["remote", "get-url", "origin"]).await.is_some_and(|url| self.identifies(&url, &name)) {
                root = Some(top);
                break;
            }
        }
        let mut cloned = false;
        let root = match root {
            Some(root) => root,
            None => {
                let parent = ws.dir().join("repos").join(project);
                std::fs::create_dir_all(&parent).map_err(|error| Error::new(error.to_string()))?;
                let kept = parent.join(name.split('/').nth(1).unwrap_or_default());
                // A clone this channel made earlier is used again.
                let again = kept.exists() && ask(&kept, &["remote", "get-url", "origin"]).await.is_some_and(|url| self.identifies(&url, &name));
                let folder = if again { kept } else { self.others.hosting.checkout(name.clone(), parent).await? };
                let root = folder.to_string_lossy().into_owned();
                let mut state = ws.write();
                if !projects::get(&state, project)?.texts("folders").contains(&root.as_str()) {
                    let busy = |chat: &str| ws.active.has(chat);
                    projects::edit_folder(&mut state, &busy, &self.others, project, &Value::from("add"), &Value::from(root.as_str()))?;
                }
                cloned = true;
                root
            }
        };
        if let Some(repo) = repo_mut(&mut ws.write(), project) {
            repo.put("root", root.as_str());
            if cloned {
                repo.put("managed", true);
            }
        }
        let said = self.jobs.gh(args(&[&["api", &format!("repos/{name}"), "--jq", ".node_id"]]), Some(Path::new(&root))).await;
        let id = js::trim(&said.stdout);
        if said.code == 0
            && NODE_ID.is_match(id)
            && let Some(repo) = repo_mut(&mut ws.write(), project)
        {
            repo.put("remoteId", id);
        }
        Ok(())
    }

    // ── syncing ─────────────────────────────────────────────────────────────────────────────

    /// Fetches `origin/<base>` and returns its tip. One fetch at a time for each checkout.
    async fn refresh(&self, ws: &Workspace, project: &str, accept: bool) -> std::result::Result<String, Stop> {
        let root = repo_of(&ws.read(), project).and_then(|repo| repo.text("root")).unwrap_or_default().to_owned();
        let turn = self.fetching.lock().entry(root).or_default().clone();
        let _one = turn.lock().await;
        self.fetch_tip(ws, project, accept).await
    }

    async fn fetch_tip(&self, ws: &Workspace, project: &str, accept: bool) -> std::result::Result<String, Stop> {
        let (root, base, repository) = {
            let state = ws.read();
            let repo = repo_of(&state, project).ok_or_else(|| Error::new(NO_REPOSITORY))?;
            let text = |key: &str| repo.text(key).unwrap_or_default().to_owned();
            (PathBuf::from(text("root")), text("base"), text("repository"))
        };
        if root.as_os_str().is_empty() || !root.exists() {
            return Err(Pause::new(
                "missing",
                "This channel's checkout is gone from this computer.",
                "Attach the repository again. Your pushed work is on GitHub.",
            )
            .into());
        }
        if !ask(&root, &["remote", "get-url", "origin"]).await.is_some_and(|url| self.identifies(&url, &repository)) {
            return Err(Pause::new(
                "moved",
                format!("The checkout's origin is no longer {repository}."),
                "Point origin back at it, or attach the repository it names now.",
            )
            .into());
        }
        let tracking = format!("refs/remotes/origin/{base}");
        let refspec = format!("+refs/heads/{base}:{tracking}");
        let mut list: Vec<&str> = GITHUB.to_vec();
        list.extend(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "origin", &refspec]);
        if let Err(said) = run_git(&root, &list, NETWORK).await {
            return Err(remote_pause(&said, &repository, &base).into());
        }
        let tip = line(&root, &["rev-parse", "--verify", &format!("{tracking}^{{commit}}")]).await?;
        let held = {
            let mut state = ws.write();
            let repo = repo_mut(&mut state, project).ok_or_else(|| Error::new(NO_REPOSITORY))?;
            repo.put("checkedAt", now_ms());
            repo.filled("tip").map(str::to_owned)
        };
        if let Some(held) = held
            && held != tip
            && !accept
            && !is_ancestor(&root, &held, &tip).await.unwrap_or(false)
        {
            return Err(Pause::new(
                "rewritten",
                format!("The history of origin/{base} was rewritten."),
                "Check that this was meant to happen. Then choose Accept new history, and your commits move onto it.",
            )
            .into());
        }
        if let Some(repo) = repo_mut(&mut ws.write(), project) {
            repo.put("tip", tip.as_str());
        }
        Ok(tip)
    }

    /// Syncs a channel: all its worktrees, or the ones given. Gives the channel as it is afterwards.
    ///
    /// The sync counts as running from the moment this is called, so a view made before it is first polled says so.
    pub fn sync(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        project: &str,
        chats: Option<Vec<String>>,
        accept: bool,
    ) -> impl Future<Output = Result<Value>> + Send + 'static {
        let held = repo_of(&ws.read(), project).is_some().then(|| {
            let mut running = self.running.lock();
            let entry = running.entry(project.to_owned()).or_insert_with(|| Running { turn: Arc::default(), waiting: 0 });
            entry.waiting += 1;
            (entry.turn.clone(), Syncing { repos: self.clone(), ws: ws.clone(), project: project.to_owned() })
        });
        if held.is_some() {
            self.looked.lock().insert(project.to_owned(), now_ms());
            ws.mark("channelSync");
        }
        let (me, ws, project) = (self.clone(), ws.clone(), project.to_owned());
        async move {
            let Some((turn, syncing)) = held else { return Err(Error::new(NO_REPOSITORY)) };
            {
                let _one = turn.lock().await;
                if repo_of(&ws.read(), &project).is_some() {
                    me.sync_now(&ws, &project, chats, accept).await;
                }
            }
            // The answer is read once this sync no longer counts as running.
            drop(syncing);
            Ok(me.view(&ws.read(), &project))
        }
    }

    /// Syncs without anyone waiting. What went wrong is on the channel.
    pub fn sync_later(self: &Arc<Self>, ws: &Arc<Workspace>, project: &str, chats: Option<Vec<String>>, accept: bool) {
        let sync = self.sync(ws, project, chats, accept);
        tokio::spawn(async move {
            if let Err(error) = sync.await {
                tracing::warn!("Channel sync: {}", error.message());
            }
        });
    }

    async fn sync_now(self: &Arc<Self>, ws: &Arc<Workspace>, project: &str, chats: Option<Vec<String>>, accept: bool) {
        {
            let mut state = ws.write();
            let open = managed(&state, project);
            if let Some(repo) = repo_mut(&mut state, project) {
                if repo.at("branches").is_null() {
                    repo.put("branches", json!({}));
                }
                if let Some(Value::Object(branches)) = repo.get_mut("branches") {
                    branches.retain(|id, _| open.contains(id));
                }
            }
        }
        if let Err(stop) = self.follow(ws, project, chats, accept).await {
            let pause = stop.pause();
            if let Some(repo) = repo_mut(&mut ws.write(), project) {
                repo.put("state", "paused");
                repo.put("pause", pause.view());
                // Without a confirmed tip nothing may still claim to be synced.
                if let Some(Value::Object(branches)) = repo.get_mut("branches") {
                    for entry in branches.values_mut() {
                        if entry.text("state") == Some("synced") {
                            entry.put("state", "waiting");
                        }
                    }
                }
            }
        }
    }

    async fn follow(self: &Arc<Self>, ws: &Arc<Workspace>, project: &str, chats: Option<Vec<String>>, accept: bool) -> std::result::Result<(), Stop> {
        if repo_of(&ws.read(), project).is_some_and(|repo| repo.filled("root").is_none()) {
            self.connect(ws, project).await?;
        }
        let mut tip = self.refresh(ws, project, accept).await?;
        let mut todo = managed(&ws.read(), project);
        if let Some(chats) = &chats {
            todo.retain(|id| chats.contains(id));
        }
        for round in 0.. {
            // Worktrees don't touch each other, so they go side by side. Each one is serialized by its hold.
            let mut branches = JoinSet::new();
            for chat in &todo {
                let (me, ws, project, chat, tip) = (self.clone(), ws.clone(), project.to_owned(), chat.clone(), tip.clone());
                branches.spawn(async move {
                    let entry = me.sync_branch(&ws, &project, &chat, &tip, false).await;
                    set_entry(&mut ws.write(), &project, &chat, entry);
                });
            }
            while branches.join_next().await.is_some() {}
            if repo_of(&ws.read(), project).is_some_and(|repo| repo.truthy("managed")) {
                self.forward_checkout(ws, project, &tip).await?;
            }
            // Synced is said of a tip that is still the tip.
            let now = self.refresh(ws, project, false).await?;
            if now == tip {
                break;
            }
            tip = now;
            if round + 1 < CHASE {
                continue;
            }
            let mut state = ws.write();
            let base = repo_of(&state, project).and_then(|repo| repo.text("base")).unwrap_or_default().to_owned();
            for chat in &todo {
                if entry_of(&state, project, chat).is_some_and(|entry| entry.text("state") == Some("synced")) {
                    let note = format!("origin/{base} is moving. Botkins looks again shortly.");
                    set_entry(&mut state, project, chat, json!({ "state": "waiting", "note": note }));
                }
            }
            break;
        }
        let mut state = ws.write();
        if let Some(Value::Object(repo)) = repo_mut(&mut state, project) {
            repo.shift_remove("pause");
        }
        // A branch this sync left out may be behind the tip it found.
        let open = managed(&state, project);
        for chat in &open {
            let behind = entry_of(&state, project, chat).is_none_or(|entry| entry.text("state") == Some("synced") && entry.text("tip") != Some(tip.as_str()));
            if behind {
                set_entry(&mut state, project, chat, json!({ "state": "waiting" }));
            }
        }
        let states: Vec<String> = open.iter().filter_map(|chat| entry_of(&state, project, chat)?.text("state").map(str::to_owned)).collect();
        let overall = ["paused", "waiting"].into_iter().find(|wanted| states.iter().any(|held| held == wanted)).unwrap_or("synced");
        if let Some(repo) = repo_mut(&mut state, project) {
            repo.put("state", overall);
            if overall == "synced" {
                repo.put("syncedAt", now_ms());
            }
        }
        Ok(())
    }

    /// One worktree, with every chat that writes there held off meanwhile. Gives its entry.
    async fn sync_branch(&self, ws: &Arc<Workspace>, project: &str, chat: &str, tip: &str, held: bool) -> Value {
        let users = users(&ws.read(), chat);
        let Some(_holds) = self.jobs.claim(&users, |other| ws.active.has(other), held) else {
            return json!({ "state": "waiting", "note": "Syncs when its bot finishes." });
        };
        match self.bring(ws, project, chat, tip).await {
            Ok((head, recheck)) => {
                let mut entry = json!({ "state": "synced", "tip": tip, "head": head, "at": now_ms() });
                if recheck || entry_of(&ws.read(), project, chat).is_some_and(|entry| entry.truthy("recheck")) {
                    entry.put("recheck", true);
                }
                entry
            }
            Err(stop) => json!({ "state": "paused", "pause": stop.pause().view() }),
        }
    }

    /// Takes a job's branch onto `tip`. Gives the branch's head and whether its work has to be checked again, with the
    /// branch checked, or stops with it as it was.
    async fn bring(&self, ws: &Arc<Workspace>, project: &str, chat: &str, tip: &str) -> std::result::Result<(String, bool), Stop> {
        let (job, base) = {
            let state = ws.read();
            let job = job_of(&state, chat).cloned().ok_or_else(|| Error::new("This chat has no job."))?;
            (job, repo_of(&state, project).and_then(|repo| repo.text("base")).unwrap_or_default().to_owned())
        };
        let onto = format!("origin/{base}");
        let branch = job.text("branch").unwrap_or_default().to_owned();
        let path = PathBuf::from(job.text("path").unwrap_or_default());
        let base_sha = job.filled("baseSha").map(str::to_owned);
        if !path.exists() {
            return Err(Pause::new("missing", format!("The worktree of {branch} is gone."), "The branch is still there. Start a new thread from it.").into());
        }
        self.finish_interrupted(ws, chat).await?;
        let on = ask(&path, &["symbolic-ref", "--short", "-q", "HEAD"]).await;
        if on.as_deref() != Some(branch.as_str()) {
            let there = on.unwrap_or_else(|| "no branch".into());
            return Err(Pause::new(
                "branch",
                format!("This worktree is on {there}, not {branch}."),
                format!("Switch it back to {branch}, then choose Sync now."),
            )
            .into());
        }
        for name in ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"] {
            let marker = line(&path, &["rev-parse", "--path-format=absolute", "--git-path", name]).await?;
            if Path::new(&marker).exists() {
                return Err(Pause::new("unfinished", format!("A merge or rebase is half done in {branch}."), "Finish or undo it, then choose Sync now.").into());
            }
        }
        let before = line(&path, &["rev-parse", "HEAD"]).await?;
        if is_ancestor(&path, tip, &before).await? {
            return Ok((before, false));
        }

        let setup: Vec<&str> = job.texts("setupFiles");
        let unsaved = dirty(&path, &setup).await?;
        if !unsaved.is_empty() {
            let pause = Pause::new("dirty", format!("{branch} has work that isn't committed."), "Commit it, or ask its bot to. Nothing was changed.");
            return Err(pause.with_files(unsaved.into_iter().take(20).collect()).into());
        }
        let blocked = in_the_way(&path, &before, tip).await?;
        if !blocked.is_empty() {
            let pause =
                Pause::new("dirty", format!("{onto} adds files that already exist in {branch}'s worktree."), "Move or commit them first. Nothing was changed.");
            return Err(pause.with_files(blocked.into_iter().take(20).collect()).into());
        }

        local(&path, &["update-ref", &format!("refs/botkins/before-sync/{chat}"), &before]).await?;
        let own = !is_ancestor(&path, &before, tip).await?;
        let rewritten = match &base_sha {
            Some(sha) => !is_ancestor(&path, sha, tip).await.unwrap_or(true),
            None => false,
        };
        let merges = own && line(&path, &["rev-list", "--merges", "--count", &format!("{tip}..{before}")]).await?.parse::<u64>().unwrap_or(0) > 0;
        let shared = own
            && (job.truthy("pushedAt")
                || ask(&path, &["rev-parse", "--verify", "-q", &format!("refs/remotes/origin/{branch}")]).await.is_some_and(|found| !found.is_empty()));
        let message = format!("Merge {onto} into {branch}");
        let how: Vec<&str> = if !own {
            vec!["merge", "--ff-only", tip]
        } else if shared || merges {
            vec!["merge", "--no-ff", "--no-edit", "-m", &message, tip]
        } else if rewritten {
            vec!["rebase", "--onto", tip, base_sha.as_deref().unwrap_or_default()]
        } else {
            vec!["rebase", tip]
        };
        change_job(ws, chat, |job| job.put("syncing", json!({ "before": before, "how": how[0] })));
        // Kept before git runs: a sync cut off by a restart is found and undone.
        ws.store().settle().await;
        let mut list: Vec<&str> = QUIET.to_vec();
        list.extend(&how);
        if let Err(said) = local(&path, &list).await {
            let files = nul_list(&ask(&path, &["diff", "--name-only", "--diff-filter=U", "-z"]).await.unwrap_or_default());
            self.finish_interrupted(ws, chat).await?;
            if !files.is_empty() {
                let pause = Pause::new(
                    "conflict",
                    format!("{branch} and {onto} changed the same lines."),
                    "Ask the Lead to resolve it, or resolve it yourself. Your branch is as it was.",
                );
                return Err(pause.with_files(files.into_iter().take(50).collect()).into());
            }
            return Err(said.into());
        }
        change_job(ws, chat, |job| {
            if let Value::Object(job) = job {
                job.shift_remove("syncing");
            }
        });
        let head = line(&path, &["rev-parse", "HEAD"]).await?;
        if !is_ancestor(&path, tip, &head).await? || ask(&path, &["symbolic-ref", "--short", "-q", "HEAD"]).await.as_deref() != Some(branch.as_str()) {
            return Err(unconfirmed(chat).into());
        }
        // The job's own work is what comes after this commit.
        change_job(ws, chat, |job| job.put("baseSha", tip));
        // Work that was checked against the old base has to be checked again.
        Ok((head, own))
    }

    /// Undoes a rebase or merge that a sync began and could not finish, also after a restart, and checks the branch is back.
    async fn finish_interrupted(&self, ws: &Arc<Workspace>, chat: &str) -> std::result::Result<(), Stop> {
        let Some(job) = job_of(&ws.read(), chat).cloned().filter(|job| job.truthy("syncing")) else { return Ok(()) };
        let path = PathBuf::from(job.text("path").unwrap_or_default());
        let branch = job.text("branch").unwrap_or_default();
        let before = job.at("syncing").text("before").unwrap_or_default();
        let how = job.at("syncing").text("how").unwrap_or_default();
        ask(&path, &[how, "--abort"]).await;
        let head = ask(&path, &["rev-parse", "HEAD"]).await;
        let on = ask(&path, &["symbolic-ref", "--short", "-q", "HEAD"]).await;
        change_job(ws, chat, |job| {
            if let Value::Object(job) = job {
                job.shift_remove("syncing");
            }
        });
        if on.as_deref() != Some(branch) {
            return Err(Pause::new(
                "unfinished",
                format!("A sync of {branch} was cut off and couldn't be undone."),
                format!("The branch as it was is kept at refs/botkins/before-sync/{chat}."),
            )
            .into());
        }
        // The rebase had finished before the restart. The normal checks go on from there.
        if head.as_deref() != Some(before) {
            let from = job.filled("baseSha").unwrap_or(before);
            let follows = match &head {
                Some(head) => is_ancestor(&path, from, head).await.unwrap_or(false),
                None => false,
            };
            if !follows {
                return Err(unconfirmed(chat).into());
            }
        }
        Ok(())
    }

    /// The checkout Botkins cloned follows its base while nobody has work in it. A person's own checkout is never touched.
    async fn forward_checkout(&self, ws: &Arc<Workspace>, project: &str, tip: &str) -> std::result::Result<(), Stop> {
        let (root, base, using) = {
            let state = ws.read();
            let repo = repo_of(&state, project).ok_or_else(|| Error::new(NO_REPOSITORY))?;
            let root = PathBuf::from(repo.text("root").unwrap_or_default());
            let using = projects::chats_of(&state, project).any(|chat| ws.active.has(&chat.id) && rules::folder_for(&state, chat).as_ref() == Some(&root));
            (root, repo.text("base").unwrap_or_default().to_owned(), using)
        };
        if using || ask(&root, &["symbolic-ref", "--short", "-q", "HEAD"]).await.as_deref() != Some(base.as_str()) {
            return Ok(());
        }
        let head = line(&root, &["rev-parse", "HEAD"]).await?;
        if head == tip || !is_ancestor(&root, &head, tip).await? {
            return Ok(());
        }
        if !dirty(&root, &[]).await?.is_empty() || !in_the_way(&root, &head, tip).await?.is_empty() {
            return Ok(());
        }
        let mut list: Vec<&str> = QUIET.to_vec();
        list.extend(["merge", "--ff-only", tip]);
        local(&root, &list).await?;
        Ok(())
    }

    // ── before work starts and before it ships ──────────────────────────────────────────────

    /// Where a new worktree starts: the base and its commit as they are on GitHub now. Nothing when the channel follows
    /// no repository at `root`.
    pub async fn before_start(self: &Arc<Self>, ws: &Arc<Workspace>, project: &str, root: &str) -> Result<Option<(String, String)>> {
        let followed = repo_of(&ws.read(), project).and_then(|repo| repo.text("root")).map(str::to_owned);
        if !followed.is_some_and(|followed| same_folder(&followed, root)) {
            return Ok(None);
        }
        let seen = self.sync(ws, project, Some(Vec::new()), false).await?;
        if seen.truthy("pause") {
            let pause = seen.at("pause");
            return Err(Error::new(format!("{} {}", pause.text("message").unwrap_or_default(), pause.text("fix").unwrap_or_default())));
        }
        // The base moved on: the branches already open follow, without this one waiting for them.
        if seen.list("branches").iter().any(|branch| branch.text("state") == Some("waiting")) {
            self.sync_later(ws, project, None, false);
        }
        let state = ws.read();
        let Some(repo) = repo_of(&state, project) else { return Ok(None) };
        let text = |key: &str| repo.text(key).unwrap_or_default().to_owned();
        Ok(Some((text("base"), text("tip"))))
    }

    /// The channel's project when this chat's worktree is one of the ones it keeps in step.
    fn project_keeping(state: &State, chat: &str) -> Option<String> {
        let project = state.chat(chat)?.project_id.clone()?;
        managed(state, &project).iter().any(|id| id == chat).then_some(project)
    }

    /// Takes a branch onto the latest base before it is pushed or brought in. The caller holds the job.
    pub async fn before_ship(&self, ws: &Arc<Workspace>, chat: &str) -> Result<()> {
        let Some(project) = Self::project_keeping(&ws.read(), chat) else { return Ok(()) };
        for round in 0.. {
            let tip = self.ship_tip(ws, &project).await?;
            let entry = self.sync_branch(ws, &project, chat, &tip, true).await;
            set_entry(&mut ws.write(), &project, chat, entry.clone());
            if entry.truthy("pause") {
                let pause = entry.at("pause");
                return Err(Error::new(format!("{} {}", pause.text("message").unwrap_or_default(), pause.text("fix").unwrap_or_default())));
            }
            if self.ship_tip(ws, &project).await? == tip {
                break;
            }
            if round + 1 >= CHASE {
                let base = repo_of(&ws.read(), &project).and_then(|repo| repo.text("base")).unwrap_or_default().to_owned();
                return Err(Error::new(format!("origin/{base} keeps moving. Try again in a moment.")));
            }
        }
        Ok(())
    }

    /// The tip to ship onto. A pause is put on the channel and refuses.
    async fn ship_tip(&self, ws: &Arc<Workspace>, project: &str) -> Result<String> {
        match self.refresh(ws, project, false).await {
            Ok(tip) => Ok(tip),
            Err(Stop::Pause(pause)) => {
                if let Some(repo) = repo_mut(&mut ws.write(), project) {
                    repo.put("state", "paused");
                    repo.put("pause", pause.view());
                }
                Err(pause.sentence())
            }
            Err(Stop::Failed(said)) => Err(Error::new(plain(&said))),
        }
    }

    /// The branch was pushed: its checks run again there.
    pub fn shipped(&self, ws: &Workspace, chat: &str) {
        let mut state = ws.write();
        let Some(project) = state.chat(chat).and_then(|chat| chat.project_id.clone()) else { return };
        if let Some(Value::Object(entry)) = repo_mut(&mut state, &project).and_then(|repo| repo.get_mut("branches")).and_then(|branches| branches.get_mut(chat))
        {
            entry.shift_remove("recheck");
        }
    }

    /// Hands a conflict to the channel's Lead: a chat of its own in the branch's worktree, asked to merge the base and
    /// resolve it. Gives the chat's id. When its turn ends the branch is synced again, and only that can say Synced.
    pub fn ask_lead(&self, ws: &Arc<Workspace>, project: &str, chat: &str, lead: &str) -> Result<String> {
        let (prompt, target, recheck) = {
            let mut state = ws.write();
            let known = managed(&state, project).iter().any(|id| id == chat);
            let pause = entry_of(&state, project, chat).map(|entry| entry.at("pause").clone()).unwrap_or_default();
            if !known || pause.text("reason") != Some("conflict") {
                return Err(Error::new("This branch has no conflict to resolve."));
            }
            if users(&state, chat).iter().any(|user| ws.active.has(user) || self.jobs.is_busy(user)) {
                return Err(Error::new("A bot is working in this branch already."));
            }
            let base = repo_of(&state, project).and_then(|repo| repo.text("base")).unwrap_or_default().to_owned();
            let held = state.chat(chat).ok_or_else(|| Error::new("Unknown chat"))?;
            let (bot, job) = (held.bot_id.clone(), held.extra.at("job").clone());
            let branch = job.text("branch").unwrap_or_default();
            let onto = format!("origin/{base}");
            let files = pause.texts("files").join(", ");
            let prompt = format!(
                "The branch {branch} conflicts with {onto} in {files}. You are in its worktree. Merge {onto} into it, resolve the conflicts so both sides' intent is kept, check that it still works, and commit the merge. Don't rebase, reset, stash or push."
            );
            let mut target = chat.to_owned();
            let mut recheck = false;
            if bot != lead {
                let busy = |other: &str| self.jobs.is_busy(other);
                let (made, changed) = projects::start_chat(&mut state, &busy, &self.others, &json!([lead]), &Value::from(project), None, None, now_ms())?;
                if let Some(helper) = state.chat_mut(&made) {
                    helper.title = Some(js::head(&format!("Resolve {branch}"), 80).to_owned());
                    helper.extra.put("worktree", json!({ "path": job.at("path"), "threadChatId": chat }));
                }
                target = made;
                recheck = changed;
            }
            (prompt, target, recheck)
        };
        if recheck {
            (self.others.recheck_access)();
        }
        let mut options = Map::new();
        options.insert("delivery".into(), "queue".into());
        options.insert("keepTitle".into(), true.into());
        if let Err(error) = ws.engine().submit(ws, &target, &prompt, options) {
            tracing::warn!("Conflict turn: {}", error.message());
        }
        Ok(target)
    }

    // ── what makes a sync due ───────────────────────────────────────────────────────────────

    /// A push to a repository that some channel follows.
    pub fn pushed(self: &Arc<Self>, ws: &Arc<Workspace>, repository: &str, reference: Option<&str>) {
        let due: Vec<String> = {
            let state = ws.read();
            followed(&state)
                .into_iter()
                .filter(|project| {
                    repo_of(&state, project).is_some_and(|repo| {
                        repo.text("repository").is_some_and(|held| held.to_lowercase() == repository.to_lowercase())
                            && reference
                                .is_none_or(|reference| reference.is_empty() || reference == format!("refs/heads/{}", repo.text("base").unwrap_or_default()))
                    })
                })
                .collect()
        };
        for project in due {
            self.sync_later(ws, &project, None, false);
        }
    }

    /// A turn ended: when it worked in a branch a channel keeps in step, that branch is looked at again.
    pub fn turn_ended(self: &Arc<Self>, ws: &Arc<Workspace>, chat: &str) {
        let found = {
            let state = ws.read();
            let Some(held) = state.chat(chat) else { return };
            let owner = if held.extra.truthy("job") { Some(held.id.clone()) } else { held.extra.at("worktree").text("threadChatId").map(str::to_owned) };
            owner.and_then(|owner| Some((Self::project_keeping(&state, &owner)?, owner)))
        };
        if let Some((project, owner)) = found
            && !ws.is_closing()
        {
            self.sync_later(ws, &project, Some(vec![owner]), false);
        }
    }

    /// Runs the timer while a channel follows a repository, and stops it when none does.
    pub fn arm(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let mut ticking = self.ticking.lock();
        if *ticking {
            self.wake.notify_one();
            return;
        }
        if followed(&ws.read()).is_empty() {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        *ticking = true;
        let (me, ws) = (self.clone(), ws.clone());
        runtime.spawn(async move { me.tick(ws).await });
    }

    /// Sleeps until the channel that was looked at longest ago is due, and looks at the ones that are.
    async fn tick(self: Arc<Self>, ws: Arc<Workspace>) {
        loop {
            let due = {
                let mut ticking = self.ticking.lock();
                let projects = followed(&ws.read());
                let now = now_ms();
                let mut looked = self.looked.lock();
                looked.retain(|id, _| projects.contains(id));
                let due = projects.iter().map(|id| *looked.entry(id.clone()).or_insert(now) + POLL_MS).min();
                if due.is_none() || ws.is_closing() {
                    *ticking = false;
                    return;
                }
                due.unwrap_or(now)
            };
            let wait = Duration::from_millis(u64::try_from(due - now_ms()).unwrap_or_default());
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = self.wake.notified() => continue,
                () = ws.closing().cancelled() => continue,
            }
            let now = now_ms();
            let late: Vec<String> = self.looked.lock().iter().filter(|(_, at)| **at + POLL_MS <= now).map(|(id, _)| id.clone()).collect();
            for project in late {
                self.sync_later(&ws, &project, None, false);
            }
        }
    }
}

fn unconfirmed(chat: &str) -> Pause {
    Pause::new("failed", "The result of the sync couldn't be confirmed.", format!("The branch as it was is kept at refs/botkins/before-sync/{chat}."))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The words for a failed talk with the remote are the JavaScript's (`tests/channels.mjs` writes them).
    #[test]
    fn a_failed_talk_with_the_remote_is_put_as_the_javascript_puts_it() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("../tests/golden/channel-pauses.json")).expect("golden vectors");
        for case in cases {
            let said = Said { code: Some(128), text: case.text("stderr").unwrap_or_default().to_owned(), killed: case.truthy("killed") };
            let mut pause = remote_pause(&said, "acme/site", "main").view();
            pause.drop_field("at");
            assert_eq!(&pause, case.at("pause"), "{case}");
        }
    }
}
