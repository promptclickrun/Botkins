//! Jobs: prompts sent from a project's page, one chat each ("project-jobs-v1"), desktop/jobs.mjs.
//!
//! A job is a chat in a project started with one prompt for one bot. Each job works in its own git
//! worktree, made from the person's current checkout (the branch and commit it is on), so jobs that
//! run side by side never touch each other's files, or the checkout. The setup a new worktree needs
//! comes from the repository, in `.botkins/worktrees.json`:
//!
//! ```json
//! { "setup": ["npm ci", "cp \"$BOTKINS_CHECKOUT/.env\" .env"], "branch": "botkins/{topic}" }
//! ```
//!
//! The commands are the repository's, so they run only after the person has seen them and said yes,
//! once for each version of the list ([`Jobs::approve_setup`]; the project keeps the yes as a hash).
//!
//! "Bring in" commits what is left in the job's worktree, checks that the checkout is on the branch
//! the job started from and has no uncommitted changes, checks for conflicts without touching
//! anything (`git merge-tree`), merges the job's branch into the checkout and removes the worktree.
//! The branch stays. Git runs with the repository's hooks, filters and programs off (see `git.rs`).
//!
//! The state is never held while git runs: a job is read as a copy, and each change to it is its
//! own short write.

mod checked;

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Event, Workspace, rules};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::{
    channel_repo::ChannelRepos,
    git::{Numstat, exec, git_code, job_git, job_line, parse_merge_tree, parse_numstat, words},
    identity::project_prompt_identity,
    others::{GhRan, Others},
    projects,
    rx::pattern,
};

pub const PROJECT_JOBS: &str = "project-jobs-v1";
pub const JOB_CALLS: [&str; 8] =
    ["projectJobSetup", "approveJobSetup", "startProjectJob", "projectJobStatus", "bringInJob", "catchUpJob", "removeJobWorktree", "startJobTurn"];
pub const CONFIG_FILE: &str = ".botkins/worktrees.json";
pub const DEFAULT_BRANCH: &str = "botkins/{topic}";
const MAX_BOTS: usize = 6;
const MAX_SETUP: usize = 20;
const SETUP_LIMIT: Duration = Duration::from_secs(10 * 60);
/// The files a setup made that are kept, to leave them out of the job's changes.
const MAX_SETUP_FILES: usize = 500;
/// What a setup that was running when Botkins stopped says.
pub const SETUP_INTERRUPTED: &str = "The setup was interrupted when Botkins stopped. Start anyway, or remove the job.";

pattern!(BAD_BRANCH, r"\s|\.\.|[~^:?*\[\\]|^/|/$|\.lock$|@\{");
pattern!(
    GITHUB_REPO,
    r"^(?:https://(?:[^@/]+@)?github\.com/|ssh://git@github\.com(?::\d+)?/|git@github\.com:)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$"
);
pattern!(PR_URL, r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/\d+");
pattern!(PR_NUMBER, r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/(\d+)");
pattern!(DIGITS, r"^\d+$");
pattern!(
    BRANCH_RULE,
    i,
    r"policy prohibits|rule violation|ruleset|branch protection|protected branch|approving review|review is required|required review|code ?owner|pull_request rule"
);
pattern!(CONFLICT_WORDS, i, r"merge conflict|cannot be cleanly");
pattern!(NO_CHECKS, i, r"no (?:required )?checks reported");
pattern!(CHECKS_FAILED, i, r"\bfail(?:ed|ing|ure)?\b");
pattern!(CHECKS_ERROR, i, r"GraphQL|HTTP \d|not logged in|could not resolve|no pull requests? found");
pattern!(HEX_SHA, i, r"^[0-9a-f]{7,40}$");

// ── what the files and the answers of git and gh say ────────────────────────────────────────────

/// A prompt as the topic of a branch name: its first words, lower case, joined with dashes.
pub fn topic_of(prompt: &str) -> String {
    let plain: String = prompt.to_lowercase().nfkd().filter(|c| !is_mark(*c)).collect();
    let mut topic = String::new();
    for word in plain.split(|c: char| !c.is_ascii_alphanumeric()).filter(|word| !word.is_empty()) {
        if topic.len() + 1 + word.len() > 32 {
            break;
        }
        if topic.is_empty() {
            topic.push_str(word);
        } else {
            topic.push('-');
            topic.push_str(word);
        }
    }
    if topic.is_empty() { "job".to_owned() } else { topic }
}

/// Whether a character is a combining mark (`\p{M}`).
fn is_mark(c: char) -> bool {
    static MARK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"^\p{M}$").unwrap_or_else(|error| panic!("{error}")));
    !c.is_ascii() && MARK.is_match(c.encode_utf8(&mut [0; 4]))
}

/// The job's branch: the pattern with its topic in it.
pub fn branch_for(prompt: &str, pattern: &str) -> String {
    pattern.replacen("{topic}", &topic_of(prompt), 1)
}

/// `.botkins/worktrees.json` as the app uses it.
#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub setup: Vec<String>,
    pub branch: String,
    pub file: bool,
    /// Names this version of the list: the first 16 digits of its SHA-256, or nothing.
    pub hash: String,
    pub error: Option<String>,
}

impl Config {
    fn plain(file: bool, error: Option<String>) -> Self {
        Self { setup: Vec::new(), branch: DEFAULT_BRANCH.to_owned(), file, hash: String::new(), error }
    }
}

/// A missing file is no setup and the default branch name; a file that can't be read is an error
/// the page shows.
pub fn parse_config(text: Option<&str>) -> Config {
    let Some(text) = text else { return Config::plain(false, None) };
    let Ok(data) = serde_json::from_str::<Value>(text) else { return Config::plain(true, Some(format!("{CONFIG_FILE} is not valid JSON."))) };
    let setup = [data.at("setup"), data.at("setup-worktree-unix"), data.at("setup-worktree")]
        .into_iter()
        .find(|held| !held.is_null())
        .cloned()
        .unwrap_or_else(|| json!([]));
    let list: Vec<Value> = match &setup {
        Value::String(_) => vec![setup.clone()],
        Value::Array(list) => list.clone(),
        _ => Vec::new(),
    };
    let broken = !setup.is_array() && !setup.is_string()
        || list.len() > MAX_SETUP
        || list.iter().any(|entry| entry.as_str().is_none_or(|entry| js::trim(entry).is_empty() || js::len(entry) > 1000 || entry.contains('\0')));
    if broken {
        return Config::plain(true, Some(format!("\"setup\" in {CONFIG_FILE} is a list of up to {MAX_SETUP} commands.")));
    }
    let branch = Some(data.at("branch")).filter(|held| !held.is_null()).cloned().unwrap_or_else(|| DEFAULT_BRANCH.into());
    let fine =
        branch.as_str().is_some_and(|branch| branch.contains("{topic}") && js::len(branch) <= 100 && !BAD_BRANCH.is_match(&branch.replacen("{topic}", "x", 1)));
    if !fine {
        return Config::plain(true, Some(format!("\"branch\" in {CONFIG_FILE} is a branch name with {{topic}} in it.")));
    }
    let commands: Vec<String> = list.iter().filter_map(Value::as_str).map(|entry| js::trim(entry).to_owned()).collect();
    let hash = if commands.is_empty() {
        String::new()
    } else {
        let digest = Sha256::digest(js::stringify(&Value::from(commands.clone())).as_bytes());
        digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>()[..16].to_owned()
    };
    Config { setup: commands, branch: branch.as_str().unwrap_or(DEFAULT_BRANCH).to_owned(), file: true, hash, error: None }
}

/// The config of a repository's root.
pub fn read_config(root: &Path) -> Config {
    let text = std::fs::read_to_string(root.join(CONFIG_FILE)).ok();
    parse_config(text.as_deref())
}

/// The GitHub repository ("owner/name") a remote URL points at, or nothing when it is not on
/// github.com. Takes the https, ssh and scp-like forms.
pub fn github_repo_of(url: &str) -> Option<String> {
    let found = GITHUB_REPO.captures(js::trim(url))?;
    let (owner, name) = (&found[1], &found[2]);
    [owner, name].iter().all(|part| *part != "." && *part != "..").then(|| format!("{owner}/{name}"))
}

/// The first GitHub pull request link in a text.
pub fn pull_request_url_of(text: &str) -> Option<String> {
    PR_URL.find(text).map(|found| found.as_str().to_owned())
}

/// A pull request number from a GitHub URL or a plain number.
pub fn pull_request_number_of(reference: &str) -> Option<String> {
    let text = js::trim(reference);
    if let Some(found) = PR_NUMBER.captures(text) {
        return Some(found[1].to_owned());
    }
    DIGITS.is_match(text).then(|| text.to_owned())
}

fn commit_oid_of(value: &Value) -> Option<String> {
    if !bk_base::json::truthy(value) {
        return None;
    }
    let text = value.as_str().or_else(|| value.is_object().then(|| value.text("oid")).flatten())?;
    Some(js::trim(text).to_owned()).filter(|text| !text.is_empty())
}

/// Picks the `gh pr merge` strategy flag matching the repository's normal merge method.
pub fn merge_method_flag(info: &Value) -> &'static str {
    if !info.is_object() {
        return "--merge";
    }
    let preferred =
        js::trim(&js::string(&if info.at("viewerDefaultMergeMethod").is_null() { Value::from("") } else { info.at("viewerDefaultMergeMethod").clone() }))
            .to_uppercase();
    let allowed = |key: &str| info.at(key) != &Value::Bool(false);
    let (squash, merge, rebase) = (info.at("squashMergeAllowed"), info.at("mergeCommitAllowed"), info.at("rebaseMergeAllowed"));
    let (squash_on, merge_on, rebase_on) = (bk_base::json::truthy(squash), bk_base::json::truthy(merge), bk_base::json::truthy(rebase));
    if preferred == "SQUASH" && allowed("squashMergeAllowed") {
        return "--squash";
    }
    if preferred == "MERGE" && allowed("mergeCommitAllowed") {
        return "--merge";
    }
    if preferred == "REBASE" && allowed("rebaseMergeAllowed") {
        return "--rebase";
    }
    if squash == &Value::Bool(true) && !merge_on && !rebase_on {
        return "--squash";
    }
    if rebase == &Value::Bool(true) && !merge_on && !squash_on {
        return "--rebase";
    }
    if merge == &Value::Bool(true) {
        return "--merge";
    }
    if squash == &Value::Bool(true) {
        return "--squash";
    }
    if rebase == &Value::Bool(true) {
        return "--rebase";
    }
    "--merge"
}

fn merge_method_name(flag: &str) -> &'static str {
    match flag {
        "--squash" => "squash",
        "--rebase" => "rebase",
        _ => "merge",
    }
}

fn encode_branch_ref(branch: &str) -> String {
    branch.split('/').map(js::encode_component).collect::<Vec<_>>().join("/")
}

/// Whether a `gh pr merge` error looks like a branch protection or ruleset refusal (not a merge conflict).
pub fn is_branch_rule_refusal(detail: &str) -> bool {
    !CONFLICT_WORDS.is_match(detail) && BRANCH_RULE.is_match(detail)
}

/// `gh pr list --state merged --json url,mergeCommit,headRefOid,mergedAt` as newest-first entries.
pub fn parse_merged_prs(stdout: &str) -> Vec<Value> {
    let Ok(Value::Array(list)) = serde_json::from_str::<Value>(stdout) else { return Vec::new() };
    let merged = |item: &Value| item.text("mergedAt").filter(|at| !at.is_empty()).and_then(bk_base::time::parse).map_or(f64::NAN, |at| at as f64);
    // A stable sort by the time merged, newest first; an entry with no time stays where it is.
    let mut ordered: Vec<&Value> = Vec::with_capacity(list.len());
    for item in list.iter() {
        let mut place = ordered.len();
        while place > 0 {
            let (a, b) = (merged(item), merged(ordered[place - 1]));
            if !a.is_nan() && !b.is_nan() && a > b {
                place -= 1;
            } else {
                break;
            }
        }
        ordered.insert(place, item);
    }
    let mut out = Vec::new();
    for item in ordered {
        let url = pull_request_url_of(&if item.at("url").is_null() { String::new() } else { js::string(item.at("url")) });
        let merge_commit = commit_oid_of(item.at("mergeCommit"));
        let head = item.text("headRefOid").map(js::trim).filter(|head| !head.is_empty());
        if url.is_none() && merge_commit.is_none() {
            continue;
        }
        let mut entry = Map::new();
        if let Some(url) = url {
            entry.insert("url".into(), url.into());
        }
        if let Some(commit) = merge_commit {
            entry.insert("mergeCommit".into(), commit.into());
        }
        if let Some(head) = head {
            entry.insert("headRefOid".into(), head.into());
        }
        out.push(Value::Object(entry));
    }
    out
}

/// `gh pr view --json state,url,mergeCommit,headRefOid,headRefName,isCrossRepository` output.
pub fn parse_pr_view(stdout: &str) -> Option<Value> {
    let data: Value = serde_json::from_str(stdout).ok()?;
    if !data.is_object() {
        return None;
    }
    let state = data.text("state").map(|state| js::trim(state).to_uppercase()).unwrap_or_default();
    let url = data.text("url").and_then(pull_request_url_of);
    let merge_commit = commit_oid_of(data.at("mergeCommit"));
    let named = |key: &str| data.text(key).map(js::trim).filter(|text| !text.is_empty()).map(str::to_owned);
    let mut out = Map::new();
    if !state.is_empty() {
        out.insert("state".into(), state.into());
    }
    if let Some(url) = url {
        out.insert("url".into(), url.into());
    }
    if let Some(commit) = merge_commit {
        out.insert("mergeCommit".into(), commit.into());
    }
    if let Some(head) = named("headRefOid") {
        out.insert("headRefOid".into(), head.into());
    }
    if let Some(name) = named("headRefName") {
        out.insert("headRefName".into(), name.into());
    }
    if data.at("isCrossRepository") == &Value::Bool(true) {
        out.insert("isCrossRepository".into(), true.into());
    }
    Some(Value::Object(out))
}

fn check_bucket(check: &Value) -> &'static str {
    let text = |key: &str| js::trim(&if check.at(key).is_null() { String::new() } else { js::string(check.at(key)) }).to_lowercase();
    match text("bucket").as_str() {
        "fail" | "cancel" => return "fail",
        "pending" => return "pending",
        "pass" | "skipping" => return "pass",
        _ => {}
    }
    match text("state").to_uppercase().as_str() {
        "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => "fail",
        "PENDING" | "QUEUED" | "IN_PROGRESS" | "WAITING" | "REQUESTED" | "EXPECTED" => "pending",
        _ => "pass",
    }
}

fn clean(value: &Value) -> String {
    if bk_base::json::truthy(value) { js::trim(&js::string(value)).to_owned() } else { String::new() }
}

fn format_failed_checks(failed: &[&Value]) -> String {
    failed
        .iter()
        .take(12)
        .map(|check| {
            let name = Some(clean(check.at("name"))).filter(|name| !name.is_empty()).unwrap_or_else(|| "Check".into());
            let state = [check.at("state"), check.at("bucket")].iter().map(|held| clean(held)).find(|held| !held.is_empty()).unwrap_or_else(|| "failed".into());
            let (desc, link) = (clean(check.at("description")), clean(check.at("link")));
            format!(
                "- {name} ({state}){}{}",
                if desc.is_empty() { String::new() } else { format!(": {desc}") },
                if link.is_empty() { String::new() } else { format!(" ({link})") }
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Classifies `gh pr checks --required --json ...` output into
/// `{ state: "passed" | "pending" | "failed" | "error", checks, ... }`. A repository or branch with
/// no required checks reports "no required checks reported" with exit 1: that counts as passed.
pub fn parse_pull_request_checks(res: &GhRan) -> Value {
    let (stdout, stderr) = (js::trim(&res.stdout), js::trim(&res.stderr));
    let combined = [stderr, stdout].iter().filter(|part| !part.is_empty()).copied().collect::<Vec<_>>().join("\n");
    let combined = js::trim(&combined).to_owned();
    if stdout.starts_with('[')
        && let Ok(Value::Array(checks)) = serde_json::from_str::<Value>(stdout)
    {
        if checks.is_empty() {
            return json!({ "state": "passed", "checks": [], "required": false });
        }
        let failed: Vec<&Value> = checks.iter().filter(|check| check_bucket(check) == "fail").collect();
        if !failed.is_empty() {
            return json!({ "state": "failed", "checks": checks, "failed": failed, "summary": format_failed_checks(&failed) });
        }
        let pending: Vec<&Value> = checks.iter().filter(|check| check_bucket(check) == "pending").collect();
        if !pending.is_empty() || res.code == 8 {
            let names: Vec<String> = pending.iter().map(|check| clean(check.at("name"))).filter(|name| !name.is_empty()).collect();
            return json!({ "state": "pending", "checks": checks, "pending": pending, "pendingNames": names });
        }
        return json!({ "state": "passed", "checks": checks, "required": true });
    }
    if NO_CHECKS.is_match(&combined) {
        return json!({ "state": "passed", "checks": [], "required": false });
    }
    if res.code == 0 {
        return json!({ "state": "passed", "checks": [], "required": true });
    }
    if res.code == 8 {
        return json!({ "state": "pending", "checks": [] });
    }
    if res.code == 1 && CHECKS_FAILED.is_match(&combined) && !CHECKS_ERROR.is_match(&combined) {
        return json!({ "state": "failed", "checks": [], "summary": combined });
    }
    json!({ "state": "error", "checks": [], "message": if combined.is_empty() { "Couldn't read pull request checks.".to_owned() } else { combined } })
}

/// A job's title: the prompt's first line, cut at 80 characters.
pub fn title_of(prompt: &str) -> String {
    let line = js::trim(prompt).split('\n').next().unwrap_or_default();
    if js::len(line) > 80 { format!("{}…", js::head(line, 79)) } else { line.to_owned() }
}

/// What a job's bot is asked when the checkout moved on and their changes clash.
pub fn catch_up_prompt(job: &Value, conflicts: &[String]) -> String {
    let (base, branch) = (js::string(job.at("base")), js::string(job.at("branch")));
    let clash = if conflicts.is_empty() { String::new() } else { format!(", and it clashes with your changes in {}", conflicts.join(", ")) };
    format!(
        "The branch {base} moved on since this job started{clash}. In your worktree, merge {base} into {branch}, resolve any conflicts, check that it still works, and commit the result."
    )
}

fn exists(path: Option<&str>) -> bool {
    path.is_some_and(|path| !path.is_empty() && Path::new(path).exists())
}

/// A text as the lines git printed: split at a line end, empty lines out.
fn count_lines(text: &str) -> usize {
    text.split('\n').filter(|line| !line.is_empty()).count()
}

fn number(text: Option<String>) -> i64 {
    let found = text.map_or(0.0, |text| js::parse_number(&text));
    if found.is_nan() { 0 } else { found as i64 }
}

// ── the files of a worktree ─────────────────────────────────────────────────────────────────────

/// The files in a worktree that git doesn't track yet (ignored ones left out).
async fn untracked(path: &Path) -> Vec<String> {
    let out = job_git(path, &words(["ls-files", "--others", "--exclude-standard", "-z"]), true, false).await.ok().flatten().unwrap_or_default();
    out.split('\0').filter(|part| !part.is_empty()).map(str::to_owned).collect()
}

/// Every path `git status` names in a worktree, untracked files one by one.
async fn changed_paths(path: &Path) -> Vec<String> {
    let out = job_git(path, &words(["status", "--porcelain=v1", "-z", "--untracked-files=all"]), true, false).await.ok().flatten().unwrap_or_default();
    let parts: Vec<&str> = out.split('\0').collect();
    let mut paths = Vec::new();
    let mut at = 0;
    while at < parts.len() {
        let entry = parts[at];
        if js::len(entry) >= 4 {
            paths.push(js::slice(entry, 3, js::len(entry)).to_owned());
            // A rename or a copy names where it came from in the next entry.
            if entry.starts_with(['R', 'C']) {
                at += 1;
            }
        }
        at += 1;
    }
    paths
}

fn setup_only(job: &Value, path: &str) -> bool {
    job.list("setupFiles").iter().any(|held| held.as_str() == Some(path))
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|arg| (*arg).to_owned()).collect()
}

/// `git merge-tree` as the files that clash: none when they merge cleanly, nothing when git is too old.
async fn conflicts_of(root: &Path, base: &str, tip: &str) -> Option<Vec<String>> {
    let ran = git_code(root, &args(&["merge-tree", "--write-tree", "--name-only", "--no-messages", base, tip])).await;
    parse_merge_tree(ran.code, &ran.stdout)
}

/// Where a channel that follows a repository works when no folder is named: the checkout, when it is one of the
/// project's folders.
fn repo_folder(project: &Value) -> Option<Value> {
    let root = Path::new(project.at("repo").text("root")?);
    // As paths, not as text: git names the checkout with `/` on Windows, and the folder is kept with `\`.
    project.texts("folders").into_iter().find(|folder| Path::new(folder) == root).map(Value::from)
}

/// Commits what a job left uncommitted in its worktree, but what its setup made. Hooks don't run.
/// Nothing is committed when nothing else is left.
async fn commit_leftovers(job: &Value, message: &str) -> Result<()> {
    let Some(path) = job.text("path").map(PathBuf::from) else { return Ok(()) };
    if !changed_paths(&path).await.iter().any(|changed| !setup_only(job, changed)) {
        return Ok(());
    }
    job_git(&path, &words(["add", "-A"]), false, false).await?;
    let setup: Vec<&str> = job.list("setupFiles").iter().filter_map(Value::as_str).filter(|file| path.join(file).exists()).collect();
    for chunk in setup.chunks(100) {
        let mut reset = args(&["reset", "-q", "--"]);
        reset.extend(chunk.iter().map(|file| (*file).to_owned()));
        job_git(&path, &reset, true, false).await?;
    }
    if git_code(&path, &words(["diff", "--cached", "--quiet"])).await.code == 0 {
        return Ok(());
    }
    job_git(&path, &args(&["commit", "--no-verify", "-m", message]), false, false).await?;
    Ok(())
}

// ── the jobs of a workspace ─────────────────────────────────────────────────────────────────────

/// What a repository's default branch, merge method and branch clean-up are on GitHub.
#[derive(Clone, Debug)]
pub struct MergeInfo {
    pub default_branch: Option<String>,
    pub merge_flag: &'static str,
    pub delete_branch_on_merge: bool,
}

/// Where a project's jobs would start.
#[derive(Clone, Debug, Default)]
pub struct SetupInfo {
    pub repo: bool,
    pub folder: Option<String>,
    pub root: Option<String>,
    pub base: Option<String>,
    pub sha: Option<String>,
    pub changed: usize,
    pub setup: Vec<String>,
    pub branch: String,
    pub file: bool,
    pub hash: String,
    pub error: Option<String>,
    pub approved: bool,
}

impl SetupInfo {
    /// The JSON the page reads.
    pub fn to_value(&self) -> Value {
        if !self.repo {
            return match &self.folder {
                Some(folder) => json!({ "repo": false, "folder": folder }),
                None => json!({ "repo": false }),
            };
        }
        let mut out = Map::new();
        out.insert("repo".into(), true.into());
        out.insert("folder".into(), self.folder.clone().into());
        out.insert("root".into(), self.root.clone().into());
        out.insert("base".into(), self.base.clone().into());
        out.insert("sha".into(), self.sha.clone().into());
        out.insert("short".into(), self.sha.as_ref().map(|sha| js::head(sha, 7).to_owned()).into());
        out.insert("changed".into(), self.changed.into());
        out.insert("setup".into(), Value::from(self.setup.clone()));
        out.insert("branch".into(), self.branch.as_str().into());
        out.insert("file".into(), self.file.into());
        out.insert("hash".into(), self.hash.as_str().into());
        if let Some(error) = &self.error {
            out.insert("error".into(), error.as_str().into());
        }
        out.insert("approved".into(), self.approved.into());
        Value::Object(out)
    }
}

/// The jobs of a workspace.
pub struct Jobs {
    me: Weak<Jobs>,
    ws: Weak<Workspace>,
    others: Others,
    /// Jobs whose setup, bring-in or removal is under way: no turn starts and nothing else changes
    /// them meanwhile.
    busy: Mutex<HashSet<String>>,
    /// Milliseconds between `gh pr checks` polls while required checks are pending. Tests lower it.
    pub check_poll_ms: AtomicI64,
    /// How long to wait for pending required checks before blocking the task (2 hours).
    pub check_max_wait_ms: AtomicI64,
    /// The repositories the channels follow: a job starts from their latest base and ships onto it.
    channels: OnceLock<Weak<ChannelRepos>>,
}

/// A job held busy. It is let go when this is dropped.
pub struct Hold {
    jobs: Arc<Jobs>,
    chat: String,
}

impl Drop for Hold {
    fn drop(&mut self) {
        self.jobs.busy.lock().remove(&self.chat);
    }
}

impl Jobs {
    /// The jobs of a workspace. A setup can't still be running after a restart: it was cut off.
    pub fn new(ws: &Arc<Workspace>, others: Others) -> Arc<Self> {
        {
            let mut state = ws.write();
            let running: Vec<String> =
                state.chats().iter().filter(|chat| chat.extra.at("job").text("setup") == Some("running")).map(|chat| chat.id.clone()).collect();
            for id in running {
                if let Some(Value::Object(job)) = state.chat_mut(&id).and_then(|chat| chat.extra.get_mut("job")) {
                    job.insert("setup".into(), "failed".into());
                    job.insert("setupError".into(), SETUP_INTERRUPTED.into());
                }
            }
        }
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            ws: Arc::downgrade(ws),
            others,
            busy: Mutex::new(HashSet::new()),
            check_poll_ms: AtomicI64::new(15_000),
            check_max_wait_ms: AtomicI64::new(2 * 60 * 60_000),
            channels: OnceLock::new(),
        })
    }

    fn ws(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    fn me(&self) -> Result<Arc<Jobs>> {
        self.me.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    /// Whether a job of this chat sets up, brings in or removes its worktree now.
    /// Puts in who keeps the channels' repositories in step. Once.
    pub fn follows(&self, repos: &Arc<ChannelRepos>) {
        let _ = self.channels.set(Arc::downgrade(repos));
    }

    fn channels(&self) -> Option<Arc<ChannelRepos>> {
        self.channels.get().and_then(Weak::upgrade)
    }

    pub fn is_busy(&self, chat: &str) -> bool {
        self.busy.lock().contains(chat)
    }

    /// The job of a chat, as a copy.
    pub fn job(&self, chat_id: &str) -> Result<Value> {
        let ws = self.ws()?;
        let state = ws.read();
        let chat = rules::chat(&state, chat_id)?;
        let job = chat.extra.at("job");
        if !bk_base::json::truthy(job) {
            return Err(Error::new("This chat is not a job."));
        }
        Ok(job.clone())
    }

    /// Changes a job, when it is still there.
    fn edit<T>(&self, chat_id: &str, change: impl FnOnce(&mut Value) -> T) -> Option<T> {
        let ws = self.ws.upgrade()?;
        let mut state = ws.write();
        let job = state.chat_mut(chat_id)?.extra.get_mut("job")?;
        Some(change(job))
    }

    fn idle(&self, chat: &str) -> Result<()> {
        if self.ws()?.active.has(chat) {
            return Err(Error::new("Wait for the job to finish first."));
        }
        if self.is_busy(chat) {
            return Err(Error::new("This job is setting up or changing its worktree. Wait for that to finish."));
        }
        Ok(())
    }

    /// Holds a job busy, so no turn starts and no other job action runs until the hold is dropped.
    fn hold(&self, chat: &str) -> Result<Hold> {
        self.idle(chat)?;
        if !self.busy.lock().insert(chat.to_owned()) {
            return Err(Error::new("This job is already changing its worktree."));
        }
        Ok(Hold { jobs: self.me()?, chat: chat.to_owned() })
    }

    /// Holds these chats, which all write in one worktree, while something else works there. Nothing when one of
    /// them is in a turn or already held, unless the caller holds the job itself (`held`).
    pub(crate) fn claim(&self, chats: &[String], active: impl Fn(&str) -> bool, held: bool) -> Option<Vec<Hold>> {
        let me = self.me().ok()?;
        let mut busy = self.busy.lock();
        if !held && chats.iter().any(|chat| active(chat) || busy.contains(chat)) {
            return None;
        }
        Some(chats.iter().filter(|chat| busy.insert((*chat).clone())).map(|chat| Hold { jobs: me.clone(), chat: chat.clone() }).collect())
    }

    // ── setup ──

    /// Where a project's jobs would start: its repository, the checkout's branch and commit, and the setup to run.
    pub async fn setup_of(&self, project_id: &str, folder: Option<&Value>) -> Result<SetupInfo> {
        let ws = self.ws()?;
        let path = {
            let state = ws.read();
            let project = projects::get(&state, project_id)?;
            if !bk_base::json::truthy(project.at("folder")) {
                return Ok(SetupInfo::default());
            }
            let own = repo_folder(project);
            let folder = folder.filter(|folder| !folder.is_null()).or(own.as_ref());
            projects::folder_of(&state, project_id, folder.unwrap_or(&Value::Null))?
        };
        let root = job_line(&path, &words(["rev-parse", "--show-toplevel"])).await.filter(|root| !root.is_empty());
        let Some(root) = root else { return Ok(SetupInfo { folder: Some(path.to_string_lossy().into_owned()), ..SetupInfo::default() }) };
        let root_path = PathBuf::from(&root);
        let base = job_line(&root_path, &words(["symbolic-ref", "--short", "-q", "HEAD"])).await.filter(|base| !base.is_empty());
        let sha = job_line(&root_path, &words(["rev-parse", "-q", "--verify", "HEAD"])).await.filter(|sha| !sha.is_empty());
        let changed = count_lines(
            &job_git(&root_path, &words(["status", "--porcelain=v1", "--untracked-files=no"]), true, false).await.ok().flatten().unwrap_or_default(),
        );
        let config = read_config(&root_path);
        let approved = config.setup.is_empty() || {
            let state = ws.read();
            projects::get(&state, project_id).ok().is_some_and(|project| project.at("jobSetup").text(&root) == Some(config.hash.as_str()))
        };
        Ok(SetupInfo {
            repo: true,
            folder: Some(path.to_string_lossy().into_owned()),
            root: Some(root),
            base,
            sha,
            changed,
            setup: config.setup,
            branch: config.branch,
            file: config.file,
            hash: config.hash,
            error: config.error,
            approved,
        })
    }

    /// The person saw the setup commands and said yes: kept for this version of the list (`hash`).
    pub async fn approve_setup(&self, project_id: &str, folder: Option<&Value>, hash: &Value) -> Result<String> {
        {
            let ws = self.ws()?;
            projects::get(&ws.read(), project_id)?;
        }
        let info = self.setup_of(project_id, folder).await?;
        if !info.repo {
            return Err(Error::new("This project's folder is not a git repository."));
        }
        if info.hash.is_empty() || hash.as_str() != Some(info.hash.as_str()) {
            return Err(Error::new("The setup commands changed. Look at them again."));
        }
        let root = info.root.clone().unwrap_or_default();
        let ws = self.ws()?;
        let mut state = ws.write();
        let project = state.doc_mut(bk_state::Docs::Projects, project_id).ok_or_else(|| Error::new("Unknown project"))?;
        project.object_mut("jobSetup").insert(root.clone(), info.hash.as_str().into());
        Ok(root)
    }

    // ── starting ──

    /// Starts one job for each bot: a chat in the project, a worktree (unless `where` is
    /// "checkout"), the setup, then the prompt. Gives the chats' ids. `options`:
    /// `{ botIds, prompt, where?, folder?, mode?, carry?, topic?, handoffFrom?, turn? }`.
    pub async fn start(&self, project_id: &str, options: &Value, author: Option<&Value>) -> Result<Vec<String>> {
        self.start_jobs(project_id, options, author, false).await
    }

    /// A pipeline must commit its stage on the board before work can
    /// begin. This is host policy and is never taken from job options.
    pub(crate) async fn start_jobs(&self, project_id: &str, options: &Value, author: Option<&Value>, prepared: bool) -> Result<Vec<String>> {
        let ws = self.ws()?;
        let prompt = rules::text_field(options.at("prompt"), 32_000, "prompt")?;
        let identity = project_prompt_identity(options, &ws.read())?;
        let own_folder = if options.at("folder").is_null() { repo_folder(projects::get(&ws.read(), project_id)?) } else { None };
        let mut bot_ids: Vec<Value> = Vec::new();
        for id in options.list("botIds") {
            if !bot_ids.contains(id) {
                bot_ids.push(id.clone());
            }
        }
        if bot_ids.is_empty() || bot_ids.len() > MAX_BOTS || bot_ids.iter().any(|id| !id.is_string()) {
            return Err(Error::new(format!("Choose 1 to {MAX_BOTS} bots.")));
        }
        let at_checkout = options.text("where") == Some("checkout");
        let project_has_folder = {
            let state = ws.read();
            let project = projects::get(&state, project_id)?;
            // Every bot is checked before any job starts: a refusal halfway would leave some jobs started.
            for id in &bot_ids {
                let bot = rules::bot(&state, id.as_str().unwrap_or_default())?;
                if let Some(refusal) = rules::project_refusal(&state, bot, Some(project)) {
                    return Err(Error::new(refusal));
                }
            }
            bk_base::json::truthy(project.at("folder"))
        };
        let folder_option = Some(options.at("folder")).filter(|folder| !folder.is_null()).or(own_folder.as_ref());
        let mut info = SetupInfo::default();
        let folder: Option<String>;
        if !at_checkout {
            if !project_has_folder {
                return Err(Error::new("A job in its own worktree needs a project folder that is a git repository. Choose “Your checkout”."));
            }
            info = self.setup_of(project_id, folder_option).await?;
            if !info.repo {
                return Err(Error::new("This project's folder is not a git repository. Choose “Your checkout”."));
            }
            if info.sha.is_none() {
                return Err(Error::new("This repository has no commits yet. Make a first commit, then start a job."));
            }
            if let Some(error) = &info.error {
                return Err(Error::new(error.clone()));
            }
            if !info.approved {
                return Err(Error::new("Look at this project's setup commands and allow them first."));
            }
            folder = info.folder.clone();
            // A channel that follows a repository starts its work from the base as it is on GitHub now.
            if let (Some(channels), Some(root)) = (self.channels(), info.root.clone())
                && let Some((base, sha)) = channels.before_start(&ws, project_id, &root).await?
            {
                info.base = Some(base);
                info.sha = Some(sha);
            }
        } else {
            let state = ws.read();
            folder = if project_has_folder {
                Some(projects::folder_of(&state, project_id, folder_option.unwrap_or(&Value::Null))?.to_string_lossy().into_owned())
            } else {
                None
            };
            if bot_ids.len() > 1 {
                return Err(Error::new("Jobs in your checkout go one at a time. Choose one bot, or give each its own worktree."));
            }
            let busy = projects::chats_of(&state, project_id).any(|chat| {
                let job = chat.extra.at("job");
                job.text("where") == Some("checkout")
                    && job.text("state") == Some("open")
                    && job.text("folder").map(str::to_owned) == folder
                    && ws.active.has(&chat.id)
            });
            if busy {
                return Err(Error::new("A job is working in your checkout. Give this one its own worktree, or wait for it."));
            }
        }
        // Changes not yet committed in the checkout go with each job when asked ("Bring uncommitted changes").
        let carry = if !at_checkout && options.at("carry") == &Value::Bool(true) && info.changed > 0 {
            job_line(Path::new(info.root.as_deref().unwrap_or_default()), &words(["stash", "create"])).await.filter(|sha| !sha.is_empty())
        } else {
            None
        };
        let mut ids = Vec::new();
        for bot_id in &bot_ids {
            let now = bk_base::now_ms();
            let mut job = Map::new();
            job.insert("prompt".into(), prompt.as_str().into());
            job.insert("where".into(), if at_checkout { "checkout" } else { "worktree" }.into());
            job.insert("state".into(), "open".into());
            job.insert("createdAt".into(), now.into());
            if let Some(folder) = &folder {
                job.insert("folder".into(), folder.as_str().into());
            }
            if let Some(topic) = options.text("topic").map(js::trim).filter(|topic| !topic.is_empty()) {
                job.insert("topic".into(), js::head(topic, 200).into());
            }
            for (key, value) in &identity {
                job.insert(key.clone(), value.clone());
            }
            if bk_base::json::truthy(options.at("handoffFrom")) {
                job.insert("handoffFrom".into(), options.at("handoffFrom").clone());
            }
            let chat_id = {
                let mut state = ws.write();
                let busy = |chat: &str| self.is_busy(chat);
                let (id, access) = projects::start_chat(
                    &mut state,
                    &busy,
                    &self.others,
                    &Value::Array(vec![bot_id.clone()]),
                    &Value::from(project_id),
                    options.has("mode").then(|| options.at("mode")),
                    options.has("folder").then(|| options.at("folder")),
                    now,
                )?;
                if let Some(chat) = state.chat_mut(&id) {
                    chat.title = Some(title_of(&prompt));
                    chat.extra.insert("job".into(), Value::Object(job));
                }
                if access {
                    drop(state);
                    (self.others.recheck_access)();
                }
                id
            };
            if !at_checkout && let Err(error) = self.make_worktree(&chat_id, &info, carry.as_deref()).await {
                self.edit(&chat_id, |job| {
                    job.put("setup", "failed");
                    job.put("setupError", format!("The worktree couldn't be made: {error}"));
                });
            }
            ids.push(chat_id.clone());
            let failed = self.job(&chat_id).ok().is_some_and(|job| job.text("setup") == Some("failed"));
            if !failed && !prepared {
                let jobs = self.me()?;
                let (author, turn) = (author.cloned(), Some(options.at("turn")).filter(|turn| !turn.is_null()).cloned());
                tokio::spawn(async move { jobs.begin(&chat_id, author.as_ref(), turn.as_ref()).await });
            }
        }
        Ok(ids)
    }

    async fn make_worktree(&self, chat_id: &str, info: &SetupInfo, carry: Option<&str>) -> Result<()> {
        let ws = self.ws()?;
        let job = self.job(chat_id)?;
        let root = PathBuf::from(info.root.as_deref().unwrap_or_default());
        let sha = info.sha.clone().unwrap_or_default();
        // A thread with a title (a task's) names its branch after it, not after the first words of a long prompt.
        let topic = job.text("topic").unwrap_or_else(|| job.text("prompt").unwrap_or_default());
        let mut branch = branch_for(topic, &info.branch);
        let short = chat_id.replace('-', "");
        if job_git(&root, &args(&["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")]), true, false).await?.is_some() {
            branch.push('-');
            branch.push_str(js::head(&short, 6));
        }
        if job_git(&root, &args(&["check-ref-format", "--branch", &branch]), true, false).await?.is_none() {
            branch = format!("botkins/job-{}", js::head(&short, 8));
        }
        let path = ws.dir().join("worktrees").join(chat_id);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| Error::new(error.to_string()))?;
        }
        job_git(&root, &args(&["worktree", "add", "-b", &branch, &path.to_string_lossy(), &sha]), false, true).await?;
        // The commands that run are the ones the person allowed (their hash was checked in `start`), kept with the job: a list changed since doesn't run.
        self.edit(chat_id, |job| {
            job.put("root", info.root.clone());
            job.put("base", info.base.clone().unwrap_or_else(|| sha.clone()));
            job.put("baseSha", sha.as_str());
            job.put("branch", branch.as_str());
            job.put("path", path.to_string_lossy().into_owned());
            job.put("setup", if info.setup.is_empty() { "none" } else { "waiting" });
            if !info.setup.is_empty() {
                job.put("commands", Value::from(info.setup.clone()));
            }
        });
        if let Some(carry) = carry
            && job_git(&path, &args(&["stash", "apply", carry]), true, false).await?.is_none()
        {
            self.edit(chat_id, |job| job.put("carryFailed", true));
        }
        Ok(())
    }

    /// Runs the setup in the job's worktree, then sends its prompt. A setup that fails stops there:
    /// the page offers "Start anyway".
    pub async fn begin(&self, chat_id: &str, author: Option<&Value>, turn: Option<&Value>) {
        if self.prepare_prompt(chat_id, || true).await {
            self.send(chat_id, author, turn);
        }
    }

    /// Wait for approved setup without starting a model or holding the
    /// workspace lock. A task can be stopped between any two commands.
    pub async fn prepare_prompt(&self, chat_id: &str, current: impl Fn() -> bool + Send + Sync) -> bool {
        let Ok(job) = self.job(chat_id) else { return false };
        if job.text("state") != Some("open") || !current() {
            return false;
        }
        if job.text("where") == Some("worktree") && job.text("setup") == Some("waiting") {
            self.edit(chat_id, |job| job.put("setup", "running"));
            let ran = {
                self.busy.lock().insert(chat_id.to_owned());
                let _hold = self.me().ok().map(|jobs| Hold { jobs, chat: chat_id.to_owned() });
                self.run_setup(chat_id, &current).await
            };
            if !ran {
                return false;
            }
        }
        // The job may have been removed, or its chat deleted, while the setup ran: then nothing is
        // sent, and never into the person's checkout, which is where a job without its worktree would work.
        let Ok(job) = self.job(chat_id) else { return false };
        job.text("state") == Some("open") && (job.text("where") != Some("worktree") || exists(job.text("path"))) && current()
    }

    /// Runs a job's setup commands in its worktree. False when one failed (the page offers "Start anyway").
    async fn run_setup(&self, chat_id: &str, current: &(impl Fn() -> bool + Sync)) -> bool {
        let Ok(job) = self.job(chat_id) else { return false };
        let (path, root) = (PathBuf::from(job.text("path").unwrap_or_default()), job.text("root").unwrap_or_default().to_owned());
        let commands: Vec<String> = job.list("commands").iter().filter_map(Value::as_str).map(str::to_owned).collect();
        for command in commands {
            if !current() {
                self.edit(chat_id, |job| {
                    job.put("setup", "failed");
                    job.put("setupError", "The task changed during setup.");
                });
                return false;
            }
            if let Some(said) = self.run_command(&job, chat_id, &command, &path, &root).await {
                let said = js::trim(&said).split('\n').rev().take(3).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
                let line = format!("“{command}” failed{}", if said.is_empty() { ".".to_owned() } else { format!(": {said}") });
                self.edit(chat_id, |job| {
                    job.put("setup", "failed");
                    job.put("setupError", js::head(&line, 600));
                });
                return false;
            }
            // Removed meanwhile: the rest of the setup doesn't run.
            if self.job(chat_id).ok().is_none_or(|job| job.text("state") != Some("open")) {
                return false;
            }
        }
        // What the setup made that git would see (a copied .env that isn't ignored, say) is the
        // setup's, not the job's: it is left out of the job's changes and of what Bring in commits.
        let files: Vec<String> = untracked(&path).await.into_iter().take(MAX_SETUP_FILES).collect();
        self.edit(chat_id, |job| {
            job.put("setup", "done");
            job.put("setupFiles", Value::from(files));
        });
        true
    }

    /// One setup command. What it said when it failed, or nothing when it worked.
    async fn run_command(&self, job: &Value, chat_id: &str, command: &str, path: &Path, root: &str) -> Option<String> {
        let shell = if cfg!(windows) {
            ("cmd.exe", vec!["/d".to_owned(), "/s".to_owned(), "/c".to_owned(), command.to_owned()])
        } else {
            ("/bin/sh", vec!["-c".to_owned(), command.to_owned()])
        };
        let worktree = job.text("path").unwrap_or_default();
        let env: Vec<(String, String)> =
            vec![("BOTKINS_CHECKOUT".into(), root.into()), ("ROOT_WORKTREE_PATH".into(), root.into()), ("BOTKINS_WORKTREE".into(), worktree.into())];
        let mut context = Map::new();
        context.insert("command".into(), command.into());
        context.insert("cwd".into(), path.to_string_lossy().into_owned().into());
        context.insert("tool".into(), "setup".into());
        context.insert("chat".into(), chat_id.into());
        context.insert("timeoutMs".into(), (SETUP_LIMIT.as_millis() as u64).into());
        if let Some(chat) = self.ws().ok().and_then(|ws| ws.read().chat(chat_id).map(|chat| (chat.project_id.clone(), chat.bot_id.clone()))) {
            context.insert("project".into(), chat.0.into());
            context.insert("bot".into(), chat.1.into());
        }
        if let Some(supervised) = self.others.supervisor.run(command, path, &env, &context) {
            return match supervised.await {
                Ok(ran) if ran.code == 0 => None,
                Ok(ran) => Some(if !ran.stderr.is_empty() {
                    ran.stderr
                } else if !ran.stdout.is_empty() {
                    ran.stdout
                } else {
                    "Setup failed.".into()
                }),
                Err(error) => Some(error.to_string()),
            };
        }
        let ran = exec(shell.0, &shell.1, Some(path), &env, SETUP_LIMIT, 8 * 1024 * 1024).await;
        if ran.ok() {
            return None;
        }
        Some(if !ran.stderr.is_empty() {
            ran.stderr
        } else if !ran.stdout.is_empty() {
            ran.stdout
        } else {
            ran.spawn_error.unwrap_or_else(|| format!("Command failed: {} {}", shell.0, shell.1.join(" ")))
        })
    }

    /// Sends the job's prompt. `context` is a task pipeline's turn (taskId, pipelineStageId, title)
    /// when a stage started it.
    pub fn send(&self, chat_id: &str, author: Option<&Value>, context: Option<&Value>) {
        let Ok(ws) = self.ws() else { return };
        let sent = (|| -> Result<()> {
            let job = self.job(chat_id)?;
            let identity = project_prompt_identity(&job, &ws.read())?;
            let mut options = Map::new();
            options.insert("delivery".into(), "queue".into());
            if let Some(Value::Object(context)) = context {
                for (key, value) in context {
                    options.insert(key.clone(), value.clone());
                }
            }
            if let Some(author) = author.filter(|author| bk_base::json::truthy(author)) {
                options.insert("author".into(), author.clone());
            }
            for (key, value) in identity {
                options.insert(key, value);
            }
            if bk_base::json::truthy(job.at("handoffFrom")) {
                options.insert("handoffFrom".into(), job.at("handoffFrom").clone());
            }
            ws.engine().submit(&ws, chat_id, job.text("prompt").unwrap_or_default(), options).map(|_| ())
        })();
        if let Err(error) = sent {
            tracing::error!("Job turn: {error}");
        }
    }

    /// "Start anyway": sends the prompt of a job whose setup failed or was not run.
    pub fn start_turn(&self, chat_id: &str, author: Option<&Value>) -> Result<()> {
        let job = self.job(chat_id)?;
        self.idle(chat_id)?;
        if !matches!(job.text("setup"), Some("failed" | "waiting")) {
            return Err(Error::new("This job has started already."));
        }
        if job.text("where") == Some("worktree") && !exists(job.text("path")) {
            return Err(Error::new("This job has no worktree."));
        }
        self.edit(chat_id, |job| job.put("setup", "skipped"));
        self.send(chat_id, author, None);
        Ok(())
    }

    // ── what a job changed ──

    /// What the job changed, how far the checkout's branch moved since, what clashes, and whether it
    /// can be brought in now.
    pub async fn status(&self, chat_id: &str) -> Result<Value> {
        let ws = self.ws()?;
        let job = self.job(chat_id)?;
        let working = ws.active.has(chat_id);
        let (where_, state) = (job.at("where").clone(), job.at("state").clone());
        if job.text("where") != Some("worktree") || !bk_base::json::truthy(job.at("root")) {
            let reason = if job.text("where") == Some("checkout") { "Its changes are in your checkout already." } else { "This job has no worktree." };
            return Ok(json!({ "where": where_, "state": state, "working": working, "canBringIn": false, "reason": reason }));
        }
        let root = PathBuf::from(job.text("root").unwrap_or_default());
        let path = job.text("path").map(PathBuf::from);
        let present = exists(job.text("path"));
        let mut tip = js::string(job.at("branch"));
        let mut uncommitted = 0;
        if let (true, Some(path)) = (present, &path) {
            // A commit of the worktree as it is, uncommitted changes included, made without touching it.
            if let Some(snapshot) = job_line(path, &words(["stash", "create"])).await.filter(|snapshot| !snapshot.is_empty()) {
                tip = snapshot;
            }
            uncommitted = changed_paths(path).await.iter().filter(|changed| !setup_only(&job, changed)).count();
        }
        let base_name = js::string(job.at("base"));
        let known = job_git(&root, &args(&["rev-parse", "-q", "--verify", &base_name]), true, false).await?.is_some();
        let base = if known { base_name.clone() } else { js::string(job.at("baseSha")) };
        let fork = job_line(&root, &args(&["merge-base", &base, &tip])).await.filter(|fork| !fork.is_empty()).unwrap_or_else(|| js::string(job.at("baseSha")));
        let branch = js::string(job.at("branch"));
        let behind = number(job_git(&root, &args(&["rev-list", "--count", &format!("{fork}..{base}")]), true, false).await?);
        let ahead = number(job_git(&root, &args(&["rev-list", "--count", &format!("{fork}..{branch}")]), true, false).await?);
        let diff = job_git(&root, &args(&["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", &fork, &tip]), true, false).await?.unwrap_or_default();
        let mut files: Vec<(Numstat, bool)> = parse_numstat(&diff, true).into_iter().map(|file| (file, false)).collect();
        let fresh: Vec<String> = match (&path, present) {
            (Some(path), true) => untracked(path).await.into_iter().filter(|file| !setup_only(&job, file)).collect(),
            _ => Vec::new(),
        };
        for file in fresh.into_iter().take(200) {
            if !files.iter().any(|(held, _)| held.path == file) {
                files.push((Numstat { path: file, added: 0, removed: 0 }, true));
            }
        }
        let open = job.text("state") == Some("open");
        let conflicts = if open { conflicts_of(&root, &base, &tip).await } else { Some(Vec::new()) };
        let checkout = job_line(&root, &words(["symbolic-ref", "--short", "-q", "HEAD"])).await.filter(|name| !name.is_empty());
        let checkout_changed =
            count_lines(&job_git(&root, &words(["status", "--porcelain=v1", "--untracked-files=no"]), true, false).await?.unwrap_or_default());
        let reason = match job.text("state") {
            Some("brought-in") => "Brought in.".to_owned(),
            Some("removed") => "Its worktree was removed.".to_owned(),
            _ if working => "The bot is still working.".to_owned(),
            _ if !present => "Its worktree is gone.".to_owned(),
            _ if files.is_empty() => "Nothing changed yet.".to_owned(),
            _ => match &conflicts {
                None => "This computer's git is too old to check for conflicts (2.38 or newer is needed).".to_owned(),
                Some(conflicts) if !conflicts.is_empty() => {
                    format!("It clashes with {base_name} in {} {}", conflicts.len(), if conflicts.len() == 1 { "file." } else { "files." })
                }
                _ if checkout.as_deref() != Some(base_name.as_str()) => {
                    format!("Your checkout is on {}. Switch it to {base_name} first.", checkout.as_deref().unwrap_or("no branch"))
                }
                _ if checkout_changed > 0 => "Your checkout has changes that aren't committed. Commit or stash them first.".to_owned(),
                _ => String::new(),
            },
        };
        let shown: Vec<Value> = files
            .iter()
            .take(300)
            .map(|(file, new)| {
                let mut out = Map::new();
                out.insert("path".into(), file.path.as_str().into());
                out.insert("added".into(), file.added.into());
                out.insert("removed".into(), file.removed.into());
                if *new {
                    out.insert("new".into(), true.into());
                }
                Value::Object(out)
            })
            .collect();
        let mut out = Map::new();
        out.insert("where".into(), where_);
        out.insert("state".into(), state);
        out.insert("working".into(), working.into());
        out.insert("branch".into(), job.at("branch").clone());
        out.insert("base".into(), job.at("base").clone());
        out.insert("baseSha".into(), js::head(&js::string(job.at("baseSha")), 7).into());
        out.insert("exists".into(), present.into());
        out.insert("ahead".into(), ahead.into());
        out.insert("behind".into(), behind.into());
        out.insert("uncommitted".into(), uncommitted.into());
        out.insert("files".into(), Value::Array(shown));
        out.insert("added".into(), files.iter().map(|(file, _)| file.added).sum::<i64>().into());
        out.insert("removed".into(), files.iter().map(|(file, _)| file.removed).sum::<i64>().into());
        out.insert("conflicts".into(), Value::from(conflicts.clone().unwrap_or_default()));
        if conflicts.is_none() {
            out.insert("conflictsUnknown".into(), true.into());
        }
        out.insert("checkout".into(), checkout.into());
        out.insert("checkoutChanged".into(), checkout_changed.into());
        out.insert("canBringIn".into(), (open && reason.is_empty()).into());
        out.insert("reason".into(), reason.into());
        if bk_base::json::truthy(job.at("mergedSha")) {
            out.insert("mergedSha".into(), job.at("mergedSha").clone());
        }
        Ok(Value::Object(out))
    }

    // ── bringing in ──

    /// "Bring in": commits what is left in the worktree, merges the job's branch into the checkout,
    /// and removes the worktree.
    pub async fn bring_in(&self, chat_id: &str, message: Option<&Value>) -> Result<Value> {
        self.job(chat_id)?;
        let _hold = self.hold(chat_id)?;
        let ws = self.ws()?;
        let job = self.job(chat_id)?;
        if job.truthy("mergeAttempt") && job.text("state") == Some("open") {
            return Err(Error::new(checked::UNCONFIRMED));
        }
        if job.text("where") != Some("worktree") {
            return Err(Error::new("This job worked in your checkout: its changes are there already."));
        }
        if job.text("state") != Some("open") {
            return Err(Error::new(if job.text("state") == Some("brought-in") {
                "This job was brought in already."
            } else {
                "This job's worktree was removed."
            }));
        }
        if !exists(job.text("path")) {
            return Err(Error::new("This job's worktree is gone."));
        }
        let prompt = js::string(job.at("prompt"));
        let words_ = match message.filter(|message| !message.is_null() && message.as_str() != Some("")) {
            Some(message) => rules::text_field(message, 2000, "commit message")?,
            None => format!("Botkins: {}", title_of(&prompt)),
        };
        commit_leftovers(&job, &words_).await?;
        if let Some(channels) = self.channels() {
            channels.before_ship(&ws, chat_id).await?;
        }
        let job = self.job(chat_id)?;
        let root = PathBuf::from(job.text("root").unwrap_or_default());
        let base = js::string(job.at("base"));
        let branch = js::string(job.at("branch"));
        let checkout = job_line(&root, &words(["symbolic-ref", "--short", "-q", "HEAD"])).await.filter(|name| !name.is_empty());
        if checkout.as_deref() != Some(base.as_str()) {
            return Err(Error::new(format!("Your checkout is on {}. Switch it to {base}, then bring the job in.", checkout.as_deref().unwrap_or("no branch"))));
        }
        if !js::trim(&job_git(&root, &words(["status", "--porcelain=v1", "--untracked-files=no"]), false, false).await?.unwrap_or_default()).is_empty() {
            return Err(Error::new("Your checkout has changes that aren't committed. Commit or stash them, then bring the job in."));
        }
        let Some(conflicts) = conflicts_of(&root, &base, &branch).await else {
            return Err(Error::new("This computer's git is too old to check for conflicts first (2.38 or newer is needed)."));
        };
        if !conflicts.is_empty() {
            return Ok(json!({ "ok": false, "conflicts": conflicts }));
        }
        let merged = git_code(&root, &args(&["merge", "--no-ff", "--no-edit", "-m", &format!("Bring in {branch}: {}", title_of(&prompt)), &branch])).await;
        if merged.code != 0 {
            job_git(&root, &words(["merge", "--abort"]), true, false).await?;
            let said = if merged.stderr.is_empty() { &merged.stdout } else { &merged.stderr };
            return Err(Error::new(format!("The merge didn't finish: {}", js::trim(said).split('\n').next_back().unwrap_or_default())));
        }
        let commit = js::trim(&job_git(&root, &words(["rev-parse", "--short", "HEAD"]), false, false).await?.unwrap_or_default()).to_owned();
        self.edit(chat_id, |job| job.put("mergedSha", commit.as_str()));
        self.drop_worktree(chat_id).await;
        self.edit(chat_id, |job| {
            job.put("state", "brought-in");
            job.put("broughtAt", bk_base::now_ms());
        });
        // A task pipeline's Ship gate waits on this.
        ws.tell(Event::Told { name: "job.broughtIn", about: json!({ "chatId": chat_id }) });
        Ok(json!({ "ok": true, "commit": commit }))
    }

    // ── GitHub ──

    /// Runs the GitHub command line: the answer, never an error.
    pub(crate) async fn gh(&self, list: Vec<String>, cwd: Option<&Path>) -> GhRan {
        if let Some(gh) = &self.others.gh {
            return gh.run(list, cwd.map(Path::to_path_buf)).await;
        }
        let dirs = bk_credentials::tools::search_dirs(None);
        let program = bk_credentials::tools::find_tool("gh", &dirs, bk_credentials::tools::this_platform())
            .map_or_else(|| "gh".to_owned(), |found| found.to_string_lossy().into_owned());
        let env = bk_credentials::tools::tool_env(&dirs, &[("GH_PROMPT_DISABLED".to_owned(), "1".to_owned()), ("NO_COLOR".to_owned(), "1".to_owned())]);
        let ran = exec(&program, &list, cwd, &env, Duration::from_secs(120), 4 * 1024 * 1024).await;
        GhRan {
            code: ran.code.map_or(-1, i64::from),
            stdout: ran.stdout,
            stderr: if ran.stderr.is_empty() { ran.spawn_error.unwrap_or_default() } else { ran.stderr },
        }
    }

    /// Where a job's branch can go as a pull request: its repository ("owner/name") when the
    /// checkout's `origin` is on github.com and the GitHub command line is signed in there.
    pub async fn pull_request_target(&self, chat_id: &str) -> Result<Option<String>> {
        let job = self.job(chat_id)?;
        if job.text("where") != Some("worktree") || !bk_base::json::truthy(job.at("root")) {
            return Ok(None);
        }
        let root = PathBuf::from(job.text("root").unwrap_or_default());
        let Some(url) = job_line(&root, &words(["remote", "get-url", "origin"])).await else { return Ok(None) };
        let Some(repo) = github_repo_of(&url) else { return Ok(None) };
        let auth = self.gh(words(["auth", "status", "--hostname", "github.com"]), Some(&root)).await;
        Ok((auth.code == 0).then_some(repo))
    }

    /// The repository's default branch, normal merge method, and delete-branch-on-merge flag from GitHub.
    pub async fn repo_merge_info(&self, repo: &str, cwd: &Path) -> MergeInfo {
        let plain = MergeInfo { default_branch: None, merge_flag: "--merge", delete_branch_on_merge: false };
        let res = self
            .gh(
                args(&[
                    "repo",
                    "view",
                    repo,
                    "--json",
                    "defaultBranchRef,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,viewerDefaultMergeMethod,deleteBranchOnMerge",
                ]),
                Some(cwd),
            )
            .await;
        if res.code != 0 {
            return plain;
        }
        let raw = js::trim(&res.stdout);
        match serde_json::from_str::<Value>(raw) {
            Ok(parsed) if parsed.is_object() => MergeInfo {
                default_branch: parsed.at("defaultBranchRef").text("name").filter(|name| !name.is_empty()).map(str::to_owned),
                merge_flag: merge_method_flag(&parsed),
                delete_branch_on_merge: parsed.at("deleteBranchOnMerge") == &Value::Bool(true),
            },
            Ok(_) => plain,
            Err(_) if !raw.is_empty() && !raw.contains('\n') => MergeInfo { default_branch: Some(raw.to_owned()), ..plain },
            Err(_) => plain,
        }
    }

    /// The repository's default branch name on `origin`, from git, GitHub, or the job's base.
    async fn default_branch_of(&self, job: &Value, target: Option<&str>, cwd: &Path) -> Option<String> {
        let root = PathBuf::from(job.text("root").unwrap_or_default());
        if let Some(sym) = job_line(&root, &words(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"])).await
            && let Some(name) = sym.strip_prefix("origin/")
        {
            return Some(name.to_owned());
        }
        if let Some(repo) = target
            && let Some(name) = self.repo_merge_info(repo, cwd).await.default_branch
        {
            return Some(name);
        }
        if let Some(base) = job.text("base").filter(|base| !base.is_empty() && !HEX_SHA.is_match(base)) {
            return Some(base.to_owned());
        }
        for name in ["main", "master"] {
            if job_line(&root, &args(&["rev-parse", "-q", "--verify", &format!("refs/remotes/origin/{name}")])).await.is_some_and(|found| !found.is_empty()) {
                return Some(name.to_owned());
            }
        }
        None
    }

    /// Whether a job's branch is already merged: its pull request is merged on GitHub, or its head
    /// commit is already an ancestor of `origin/<default>`. Never touches the local checkout.
    /// `target`: `None` looks the repository up; `Some(None)` says there is none.
    pub async fn branch_merged(&self, chat_id: &str, target: Option<Option<String>>, pr_url: Option<&str>) -> Value {
        let Some(job) = self.job(chat_id).ok().filter(|job| job.text("where") == Some("worktree")) else { return json!({ "merged": false }) };
        if job.truthy("mergeAttempt") && job.text("state") != Some("brought-in") {
            return self.reconcile(&job, target.as_ref().and_then(|s| s.as_deref()), pr_url).await;
        }
        if job.text("state") == Some("brought-in") {
            let mut out = Map::new();
            out.insert("merged".into(), true.into());
            out.insert("via".into(), "brought_in".into());
            if bk_base::json::truthy(job.at("mergedSha")) {
                out.insert("mergeCommit".into(), job.at("mergedSha").clone());
            }
            if bk_base::json::truthy(job.at("prUrl")) {
                out.insert("url".into(), job.at("prUrl").clone());
            }
            return Value::Object(out);
        }
        let (Some(root), Some(branch)) = (job.text("root").filter(|root| !root.is_empty()), job.text("branch").filter(|branch| !branch.is_empty())) else {
            return json!({ "merged": false });
        };
        let root = PathBuf::from(root);
        let has_worktree = exists(job.text("path"));
        let worktree = job.text("path").map(PathBuf::from).filter(|_| has_worktree);
        if let Some(worktree) = &worktree
            && changed_paths(worktree).await.iter().any(|changed| !setup_only(&job, changed))
        {
            return json!({ "merged": false });
        }
        let cwd = worktree.clone().unwrap_or_else(|| root.clone());
        let mut head = job_line(&root, &args(&["rev-parse", "-q", "--verify", &format!("refs/heads/{branch}")])).await.filter(|head| !head.is_empty());
        if head.is_none()
            && let Some(worktree) = &worktree
        {
            head = job_line(worktree, &words(["rev-parse", "-q", "--verify", "HEAD"])).await.filter(|head| !head.is_empty());
        }
        let covers = |head_ref: Option<String>| {
            let (head, root) = (head.clone(), root.clone());
            async move {
                let Some(head) = head else { return true };
                let Some(head_ref) = head_ref else { return false };
                if head == head_ref {
                    return true;
                }
                git_code(&root, &args(&["merge-base", "--is-ancestor", &head, &head_ref])).await.code == 0
            }
        };
        let resolved = match target {
            Some(target) => target,
            None => self.pull_request_target(chat_id).await.ok().flatten(),
        };
        let known_url = pr_url.filter(|url| !url.is_empty()).map(str::to_owned).or_else(|| job.text("prUrl").filter(|url| !url.is_empty()).map(str::to_owned));
        let merged_via = |url: Option<String>, commit: Option<String>, via: &str| {
            let mut out = Map::new();
            out.insert("merged".into(), true.into());
            out.insert("via".into(), via.into());
            if let Some(url) = url {
                out.insert("url".into(), url.into());
            }
            if let Some(commit) = commit {
                out.insert("mergeCommit".into(), commit.into());
            }
            Value::Object(out)
        };
        if let Some(repo) = &resolved {
            let listed = self
                .gh(
                    args(&[
                        "pr",
                        "list",
                        "--repo",
                        repo,
                        "--head",
                        branch,
                        "--state",
                        "merged",
                        "--limit",
                        "10",
                        "--json",
                        "url,mergeCommit,headRefOid,mergedAt",
                    ]),
                    Some(&cwd),
                )
                .await;
            if listed.code == 0 {
                for merged in parse_merged_prs(&listed.stdout) {
                    if covers(merged.text("headRefOid").map(str::to_owned)).await {
                        return merged_via(merged.text("url").map(str::to_owned), merged.text("mergeCommit").map(str::to_owned), "pr");
                    }
                }
            }
            if let Some(url) = &known_url {
                let viewed = self.gh(args(&["pr", "view", url, "--repo", repo, "--json", "state,url,mergeCommit,headRefOid"]), Some(&cwd)).await;
                let info = if viewed.code == 0 { parse_pr_view(&viewed.stdout) } else { None };
                if let Some(info) = info.filter(|info| info.text("state") == Some("MERGED"))
                    && covers(info.text("headRefOid").map(str::to_owned)).await
                {
                    return merged_via(info.text("url").map(str::to_owned), info.text("mergeCommit").map(str::to_owned), "pr");
                }
            }
        }
        let Some(head) = head.filter(|head| job.text("baseSha") != Some(head.as_str())) else { return json!({ "merged": false }) };
        let Some(origin_url) = job_line(&root, &words(["remote", "get-url", "origin"])).await.filter(|url| !url.is_empty()) else {
            return json!({ "merged": false });
        };
        let Some(default_branch) = self.default_branch_of(&job, resolved.as_deref(), &cwd).await else { return json!({ "merged": false }) };
        let remote_ref = format!("refs/remotes/origin/{default_branch}");
        let is_ancestor = || async {
            if job_line(&root, &args(&["rev-parse", "-q", "--verify", &remote_ref])).await.is_none_or(|found| found.is_empty()) {
                return false;
            }
            git_code(&root, &args(&["merge-base", "--is-ancestor", &head, &remote_ref])).await.code == 0
        };
        let mut ancestor = is_ancestor().await;
        if !ancestor && (github_repo_of(&origin_url).is_none() || self.others.gh.is_none()) {
            let fetch = if github_repo_of(&origin_url).is_some() {
                args(&[
                    "-c",
                    "credential.https://github.com.helper=",
                    "-c",
                    "credential.https://github.com.helper=!gh auth git-credential",
                    "fetch",
                    "--no-tags",
                    "origin",
                    &default_branch,
                ])
            } else {
                args(&["fetch", "--no-tags", "origin", &default_branch])
            };
            git_code(&root, &fetch).await;
            ancestor = is_ancestor().await;
        }
        if !ancestor {
            return json!({ "merged": false });
        }
        let merges =
            job_line(&root, &args(&["rev-list", "--merges", "--ancestry-path", "--first-parent", &format!("{head}..{remote_ref}")])).await.unwrap_or_default();
        let commit = if merges.is_empty() {
            head
        } else {
            merges.split('\n').map(|line| line.trim_end_matches('\r')).rfind(|line| !line.is_empty()).map_or(head.clone(), str::to_owned)
        };
        merged_via(known_url, Some(commit), "ancestor")
    }

    /// Records a remote merge on the job and cleans up its worktree without touching the local checkout.
    async fn mark_merged_held(&self, chat_id: &str, url: Option<&str>, repo: Option<&str>, merge_commit: Option<&str>) {
        self.edit(chat_id, |job| {
            if let Some(url) = url.filter(|url| !url.is_empty())
                && !job.truthy("prUrl")
            {
                job.put("prUrl", url);
            }
            if let Some(repo) = repo.filter(|repo| !repo.is_empty())
                && !job.truthy("prRepo")
            {
                job.put("prRepo", repo);
            }
            if let Some(commit) = merge_commit.filter(|commit| !commit.is_empty()) {
                job.put("mergedSha", commit);
            }
        });
        let Ok(job) = self.job(chat_id) else { return };
        if job.text("where") == Some("worktree") && job.text("state") == Some("open") {
            self.drop_worktree(chat_id).await;
            self.edit(chat_id, |job| {
                job.put("state", "brought-in");
                job.put("broughtAt", bk_base::now_ms());
            });
        }
    }

    /// A pull request of the job was merged on GitHub.
    pub async fn mark_merged(&self, chat_id: &str, url: Option<&str>, repo: Option<&str>, merge_commit: Option<&str>) -> Result<()> {
        let ws = self.ws()?;
        if self.job(chat_id).is_err() {
            return Ok(());
        }
        if ws.active.has(chat_id) || self.is_busy(chat_id) {
            self.edit(chat_id, |job| {
                if let Some(url) = url.filter(|url| !url.is_empty())
                    && !job.truthy("prUrl")
                {
                    job.put("prUrl", url);
                }
                if let Some(repo) = repo.filter(|repo| !repo.is_empty())
                    && !job.truthy("prRepo")
                {
                    job.put("prRepo", repo);
                }
                if let Some(commit) = merge_commit.filter(|commit| !commit.is_empty()) {
                    job.put("mergedSha", commit);
                }
            });
            return Ok(());
        }
        let _hold = self.hold(chat_id)?;
        self.mark_merged_held(chat_id, url, repo, merge_commit).await;
        Ok(())
    }

    /// Ship as a pull request: commits what is left in the worktree, pushes the job's branch to
    /// `origin`, and opens a pull request on GitHub (or finds the one already open for the branch),
    /// assigned to the repository's owner. The checkout is never touched and the worktree stays.
    /// Gives `{ ok: true, url }`, or `{ ok: true, empty: true }` when the branch has nothing to ship.
    pub async fn open_pull_request(&self, chat_id: &str, title: Option<&str>, body: Option<&str>, pr_url: Option<&str>) -> Result<Value> {
        self.job(chat_id)?;
        let _hold = self.hold(chat_id)?;
        let ws = self.ws()?;
        let job = self.job(chat_id)?;
        if job.truthy("mergeAttempt") {
            return Err(Error::new(checked::UNCONFIRMED));
        }
        if job.text("where") != Some("worktree") || job.text("state") != Some("open") {
            return Err(Error::new("Only an open job in its own worktree can open a pull request."));
        }
        let path = PathBuf::from(job.text("path").unwrap_or_default());
        if !exists(job.text("path")) {
            return Err(Error::new("This job's worktree is gone."));
        }
        let Some(repo) = self.pull_request_target(chat_id).await? else {
            return Err(Error::new("This repository has no GitHub remote, or the GitHub CLI isn't signed in."));
        };
        let wanted = title.filter(|title| !title.is_empty()).map_or_else(|| title_of(&js::string(job.at("prompt"))), str::to_owned);
        let name = rules::text_field(&Value::from(wanted), 200, "title")?;
        commit_leftovers(&job, &format!("Botkins: {name}")).await?;
        if let Some(channels) = self.channels() {
            channels.before_ship(&ws, chat_id).await?;
        }
        let job = self.job(chat_id)?;
        let known = job.text("prUrl").filter(|url| !url.is_empty()).or(pr_url.filter(|url| !url.is_empty())).map(str::to_owned);
        let branch = js::string(job.at("branch"));
        let base_sha = js::string(job.at("baseSha"));
        let ahead = number(job_git(&path, &args(&["rev-list", "--count", &format!("{base_sha}..{branch}")]), true, false).await?);
        if ahead == 0 && known.is_none() {
            return Ok(json!({ "ok": true, "empty": true }));
        }
        if ahead > 0 {
            // The push runs in the worktree, with the repository's hooks off and the GitHub CLI as the only credential helper.
            let refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
            let pushed = git_code(
                &path,
                &args(&[
                    "-c",
                    "credential.https://github.com.helper=",
                    "-c",
                    "credential.https://github.com.helper=!gh auth git-credential",
                    "push",
                    "origin",
                    &refspec,
                ]),
            )
            .await;
            if pushed.code != 0 {
                let said = if pushed.stderr.is_empty() { &pushed.stdout } else { &pushed.stderr };
                return Err(Error::new(format!("The branch couldn't be pushed: {}", js::trim(said).split('\n').next_back().unwrap_or("git failed"))));
            }
            self.edit(chat_id, |job| job.put("pushedAt", bk_base::now_ms()));
            if let Some(channels) = self.channels() {
                channels.shipped(&ws, chat_id);
            }
        }
        let found = self
            .gh(args(&["pr", "list", "--repo", &repo, "--head", &branch, "--state", "open", "--json", "url", "--jq", ".[0].url // \"\""]), Some(&path))
            .await;
        let mut url = if found.code == 0 { pull_request_url_of(&found.stdout) } else { None };
        if url.is_none()
            && let Some(known) = &known
        {
            let viewed = self.gh(args(&["pr", "view", known, "--repo", &repo, "--json", "state,url"]), Some(&path)).await;
            let info = if viewed.code == 0 { parse_pr_view(&viewed.stdout) } else { None };
            if let Some(info) = info.filter(|info| info.text("state") == Some("OPEN")) {
                url = info.text("url").filter(|url| !url.is_empty()).map(str::to_owned).or_else(|| pull_request_url_of(known));
            }
        }
        if url.is_none() {
            let info = self.repo_merge_info(&repo, &path).await;
            let base = info.default_branch.or_else(|| job.text("base").map(str::to_owned)).unwrap_or_default();
            let owner = repo.split('/').next().unwrap_or_default().to_owned();
            let said = body.filter(|body| !body.is_empty()).unwrap_or("Opened by Botkins.");
            let create = args(&["pr", "create", "--repo", &repo, "--head", &branch, "--base", &base, "--title", &name, "--body", js::head(said, 60_000)]);
            let mut with_owner = create.clone();
            with_owner.extend(args(&["--assignee", &owner]));
            let mut made = self.gh(with_owner, Some(&path)).await;
            // An organization can't be assigned: the pull request is opened without an assignee then.
            if made.code != 0 {
                made = self.gh(create, Some(&path)).await;
            }
            url = pull_request_url_of(&made.stdout);
            if made.code != 0 || url.is_none() {
                let said = [made.stderr.as_str(), made.stdout.as_str()].into_iter().find(|text| !text.is_empty()).unwrap_or("no link came back");
                return Err(Error::new(format!("The pull request couldn't be opened: {}", js::trim(said).split('\n').next_back().unwrap_or_default())));
            }
        }
        let url = url.unwrap_or_default();
        self.edit(chat_id, |job| {
            job.put("prUrl", url.as_str());
            job.put("prRepo", repo.as_str());
        });
        ws.tell(Event::Told { name: "job.pullRequest", about: json!({ "chatId": chat_id, "url": url }) });
        Ok(json!({ "ok": true, "url": url }))
    }

    /// The state of the required checks of a pull request (`gh pr checks --required`).
    pub async fn pull_request_checks(&self, chat_id: &str, url: &str, repo: &str) -> Value {
        let job = self.job(chat_id).ok();
        let cwd = job
            .as_ref()
            .and_then(|job| if exists(job.text("path")) { job.text("path") } else { job.text("root") })
            .map(PathBuf::from)
            .or_else(|| std::env::current_dir().ok());
        let res =
            self.gh(args(&["pr", "checks", url, "--repo", repo, "--required", "--json", "name,state,bucket,description,link,workflow"]), cwd.as_deref()).await;
        parse_pull_request_checks(&res)
    }

    /// Best-effort clean-up of the remote head branch after a bypass merge, when the repository does
    /// not delete branches on merge by itself.
    async fn delete_remote_head_branch(&self, repo: &str, branch: &str, cwd: &Path, default_branch: Option<&str>, delete_on_merge: bool, cross: bool) {
        if delete_on_merge || cross {
            return;
        }
        let name = js::trim(branch);
        if name.is_empty() || default_branch == Some(name) {
            return;
        }
        self.gh(args(&["api", "-X", "DELETE", &format!("repos/{repo}/git/refs/heads/{}", encode_branch_ref(name))]), Some(cwd)).await;
    }

    async fn pause(&self) {
        let wait = self.check_poll_ms.load(Ordering::Relaxed).clamp(0, 1000) as u64;
        tokio::time::sleep(Duration::from_millis(wait)).await;
    }

    /// Merges an open pull request on GitHub using the repository's normal merge method (no local
    /// checkout merge). When `bypass_rules` is set and branch rules refuse the merge after required
    /// checks passed, tries the REST merge first and falls back once to `gh pr merge --admin`.
    /// Records the merge commit on the job and drops the worktree once merged.
    pub async fn merge_pull_request(&self, chat_id: &str, url: Option<&str>, repo: Option<&str>, bypass_rules: bool) -> Result<Value> {
        self.job(chat_id)?;
        let _hold = self.hold(chat_id)?;
        let job = self.job(chat_id)?;
        if job.truthy("mergeAttempt") {
            return Err(Error::new(checked::UNCONFIRMED));
        }
        let cwd = PathBuf::from(if exists(job.text("path")) { job.text("path") } else { job.text("root") }.unwrap_or_default());
        let repo = match repo.filter(|repo| !repo.is_empty()) {
            Some(repo) => Some(repo.to_owned()),
            None => self.pull_request_target(chat_id).await?,
        };
        let Some(repo) = repo else { return Ok(json!({ "ok": false, "reason": "This repository has no GitHub remote, or the GitHub CLI isn't signed in." })) };
        let Some(pr_ref) = url.filter(|url| !url.is_empty()).or(job.text("prUrl").filter(|url| !url.is_empty())).map(str::to_owned) else {
            return Ok(json!({ "ok": false, "reason": "No pull request URL to merge." }));
        };
        let info = self.repo_merge_info(&repo, &cwd).await;
        let view = || async {
            let viewed =
                self.gh(args(&["pr", "view", &pr_ref, "--repo", &repo, "--json", "state,url,mergeCommit,headRefName,isCrossRepository"]), Some(&cwd)).await;
            if viewed.code == 0 { parse_pr_view(&viewed.stdout) } else { None }
        };
        let done = |url: &str, commit: Option<&str>, extra: &[(&str, Value)]| {
            let mut out = Map::new();
            out.insert("ok".into(), true.into());
            for (key, value) in extra {
                out.insert((*key).into(), value.clone());
            }
            out.insert("url".into(), url.into());
            if let Some(commit) = commit.filter(|commit| !commit.is_empty()) {
                out.insert("mergeCommit".into(), commit.into());
            }
            Value::Object(out)
        };
        let state_of = |pr: &Option<Value>| pr.as_ref().and_then(|pr| pr.text("state")).map(str::to_owned);
        let merged = self.gh(args(&["pr", "merge", &pr_ref, "--repo", &repo, info.merge_flag]), Some(&cwd)).await;
        let mut pr = view().await;
        if merged.code == 0 && state_of(&pr).as_deref() == Some("OPEN") {
            self.pause().await;
            pr = view().await;
        }
        let pr_url_now = |pr: &Option<Value>| pr.as_ref().and_then(|pr| pr.text("url")).filter(|url| !url.is_empty()).unwrap_or(&pr_ref).to_owned();
        let pr_commit = |pr: &Option<Value>| pr.as_ref().and_then(|pr| pr.text("mergeCommit")).filter(|commit| !commit.is_empty()).map(str::to_owned);
        if merged.code != 0 {
            if state_of(&pr).as_deref() == Some("MERGED") {
                let (final_url, commit) = (pr_url_now(&pr), pr_commit(&pr));
                self.mark_merged_held(chat_id, Some(&final_url), Some(&repo), commit.as_deref()).await;
                return Ok(done(&final_url, commit.as_deref(), &[("alreadyMerged", true.into())]));
            }
            let first_error = Some(js::trim(if merged.stderr.is_empty() { &merged.stdout } else { &merged.stderr }).to_owned())
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| "Pull request merge was refused.".into());
            if bypass_rules && is_branch_rule_refusal(&first_error) {
                let number = pull_request_number_of(&pr_url_now(&pr));
                let cleanup = |prinfo: &Option<Value>, current: &Option<Value>| {
                    let head = prinfo
                        .as_ref()
                        .and_then(|pr| pr.text("headRefName"))
                        .or(current.as_ref().and_then(|pr| pr.text("headRefName")))
                        .filter(|name| !name.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| js::string(job.at("branch")));
                    let cross =
                        prinfo.as_ref().is_some_and(|pr| pr.truthy("isCrossRepository")) || current.as_ref().is_some_and(|pr| pr.truthy("isCrossRepository"));
                    (head, cross)
                };
                let mut rest_error: Option<String> = None;
                let mut after = pr.clone();
                if let Some(number) = number {
                    let method = merge_method_name(info.merge_flag);
                    let retried = self
                        .gh(args(&["api", "-X", "PUT", &format!("repos/{repo}/pulls/{number}/merge"), "-f", &format!("merge_method={method}")]), Some(&cwd))
                        .await;
                    if retried.code == 0 {
                        let api: Option<Value> = serde_json::from_str(&retried.stdout).ok();
                        if api.as_ref().map(|api| api.at("merged")) != Some(&Value::Bool(false)) {
                            let final_url = pr_url_now(&pr);
                            let mut commit = api.as_ref().and_then(|api| api.text("sha")).map(js::trim).filter(|sha| !sha.is_empty()).map(str::to_owned);
                            if commit.is_none() {
                                let seen = view().await;
                                commit = pr_commit(&seen);
                                if seen.is_some() {
                                    after = seen;
                                }
                            }
                            let (head, cross) = cleanup(&after, &pr);
                            self.delete_remote_head_branch(&repo, &head, &cwd, info.default_branch.as_deref(), info.delete_branch_on_merge, cross).await;
                            self.mark_merged_held(chat_id, Some(&final_url), Some(&repo), commit.as_deref()).await;
                            return Ok(done(&final_url, commit.as_deref(), &[("bypassed", true.into()), ("via", "rest".into())]));
                        }
                    }
                    after = view().await.or(after);
                    if state_of(&after).as_deref() == Some("MERGED") {
                        let (head, cross) = cleanup(&after, &pr);
                        self.delete_remote_head_branch(&repo, &head, &cwd, info.default_branch.as_deref(), info.delete_branch_on_merge, cross).await;
                        let (final_url, commit) = (pr_url_now(&after), pr_commit(&after));
                        self.mark_merged_held(chat_id, Some(&final_url), Some(&repo), commit.as_deref()).await;
                        return Ok(done(&final_url, commit.as_deref(), &[("alreadyMerged", true.into())]));
                    }
                    rest_error = Some(
                        Some(js::trim(if retried.stderr.is_empty() { &retried.stdout } else { &retried.stderr }).to_owned())
                            .filter(|text| !text.is_empty())
                            .unwrap_or_else(|| "Ruleset bypass merge was refused.".into()),
                    );
                }
                // Classic branch protection fallback: when REST merge fails and the PR is still open, try `gh pr merge --admin` once.
                if state_of(&after).is_none_or(|state| state == "OPEN") {
                    let admin = self.gh(args(&["pr", "merge", &pr_ref, "--repo", &repo, info.merge_flag, "--admin"]), Some(&cwd)).await;
                    let mut admin_pr = view().await;
                    if admin.code == 0 && state_of(&admin_pr).as_deref() == Some("OPEN") {
                        self.pause().await;
                        admin_pr = view().await;
                    }
                    let admin_state = state_of(&admin_pr);
                    if (admin.code == 0 && admin_state.as_deref().is_none_or(|state| state == "MERGED")) || admin_state.as_deref() == Some("MERGED") {
                        let final_url = admin_pr
                            .as_ref()
                            .and_then(|pr| pr.text("url"))
                            .or(after.as_ref().and_then(|pr| pr.text("url")))
                            .filter(|url| !url.is_empty())
                            .unwrap_or(&pr_ref)
                            .to_owned();
                        let commit = pr_commit(&admin_pr);
                        let seen = if admin_pr.is_some() { admin_pr.clone() } else { after.clone() };
                        let (head, cross) = cleanup(&seen, &pr);
                        self.delete_remote_head_branch(&repo, &head, &cwd, info.default_branch.as_deref(), info.delete_branch_on_merge, cross).await;
                        self.mark_merged_held(chat_id, Some(&final_url), Some(&repo), commit.as_deref()).await;
                        return Ok(done(&final_url, commit.as_deref(), &[("bypassed", true.into()), ("via", "admin".into())]));
                    }
                    let admin_error = Some(js::trim(if admin.stderr.is_empty() { &admin.stdout } else { &admin.stderr }).to_owned())
                        .filter(|text| !text.is_empty())
                        .unwrap_or_else(|| {
                            admin_state
                                .map_or_else(|| "Admin merge fallback was refused.".into(), |state| format!("Pull request did not merge (state: {state})."))
                        });
                    let mut lines = vec![first_error.clone()];
                    if let Some(rest) = &rest_error {
                        lines.push(format!("Ruleset bypass retry also failed: {rest}"));
                    }
                    lines.push(format!("Admin merge fallback also failed: {admin_error}"));
                    return Ok(json!({ "ok": false, "reason": lines.join("\n") }));
                }
                if let Some(rest) = rest_error {
                    return Ok(json!({ "ok": false, "reason": format!("{first_error}\nRuleset bypass retry also failed: {rest}") }));
                }
            }
            return Ok(json!({ "ok": false, "reason": first_error }));
        }
        if let Some(state) = state_of(&pr).filter(|state| state != "MERGED") {
            return Ok(json!({ "ok": false, "reason": format!("Pull request did not merge (state: {state}).") }));
        }
        let (final_url, commit) = (pr_url_now(&pr), pr_commit(&pr));
        self.mark_merged_held(chat_id, Some(&final_url), Some(&repo), commit.as_deref()).await;
        Ok(done(&final_url, commit.as_deref(), &[]))
    }

    // ── catching up, removing ──

    /// "Catch up": asks the job's bot to merge the checkout's branch into its own, in its worktree.
    pub async fn catch_up(&self, chat_id: &str, author: Option<&Value>) -> Result<()> {
        let ws = self.ws()?;
        let job = self.job(chat_id)?;
        self.idle(chat_id)?;
        if job.text("where") != Some("worktree") || job.text("state") != Some("open") {
            return Err(Error::new("Only an open job in its own worktree can catch up."));
        }
        let root = PathBuf::from(job.text("root").unwrap_or_default());
        let conflicts = conflicts_of(&root, &js::string(job.at("base")), &js::string(job.at("branch"))).await.unwrap_or_default();
        let identity = project_prompt_identity(&job, &ws.read())?;
        let mut options = Map::new();
        options.insert("delivery".into(), "queue".into());
        if let Some(author) = author.filter(|author| bk_base::json::truthy(author)) {
            options.insert("author".into(), author.clone());
        }
        if let Some(origin) = identity.get("agentOrigin").filter(|origin| bk_base::json::truthy(origin)) {
            options.insert("agentOrigin".into(), origin.clone());
        }
        if let Err(error) = ws.engine().submit(&ws, chat_id, &catch_up_prompt(&job, &conflicts), options) {
            tracing::error!("Job turn: {error}");
        }
        Ok(())
    }

    /// Removes a job's worktree and keeps its branch.
    pub async fn remove_worktree(&self, chat_id: &str) -> Result<()> {
        let job = self.job(chat_id)?;
        if job.text("where") != Some("worktree") || job.text("state") != Some("open") {
            return Err(Error::new("This job has no worktree to remove."));
        }
        let _hold = self.hold(chat_id)?;
        // What wasn't committed goes on the job's branch first: the branch stays, so nothing is lost.
        let job = self.job(chat_id)?;
        if exists(job.text("path")) {
            let _ = commit_leftovers(&job, &format!("Botkins: unfinished work of {}", title_of(&js::string(job.at("prompt"))))).await;
        }
        self.drop_worktree(chat_id).await;
        self.edit(chat_id, |job| job.put("state", "removed"));
        Ok(())
    }

    async fn drop_worktree(&self, chat_id: &str) {
        let Some(job) = self.edit(chat_id, |job| {
            let copy = job.clone();
            crate::util::delete(job, "setupFiles");
            copy
        }) else {
            return;
        };
        remove_worktree_files(&job).await;
    }

    /// A deleted chat's worktree goes with it. What wasn't committed goes on the branch first, and
    /// the branch stays. The job is `chat.extra.job` of the chat that goes.
    pub fn forget(&self, job: &Value) {
        if job.text("where") != Some("worktree") || job.text("state") != Some("open") || !job.truthy("path") {
            return;
        }
        let mut job = job.clone();
        job.put("state", "removed");
        tokio::spawn(async move {
            if exists(job.text("path")) {
                let _ = commit_leftovers(&job, &format!("Botkins: unfinished work of {}", title_of(&js::string(job.at("prompt"))))).await;
            }
            remove_worktree_files(&job).await;
        });
    }
}

/// `git worktree remove` and the folder itself, then a prune: the branch stays.
async fn remove_worktree_files(job: &Value) {
    let Some(path) = job.text("path").filter(|path| !path.is_empty()) else { return };
    let root = PathBuf::from(job.text("root").unwrap_or_default());
    let _ = job_git(&root, &args(&["worktree", "remove", "--force", path]), true, false).await;
    if Path::new(path).exists() {
        let _ = std::fs::remove_dir_all(path);
    }
    let _ = job_git(&root, &words(["worktree", "prune"]), true, false).await;
}
