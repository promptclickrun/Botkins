//! Pull requests of the repository a chat's project works in, read with the GitHub command line the
//! person already signed in to on this computer (desktop/link/prs.mjs and link/pr-url.mjs).
//! Nothing here talks to GitHub itself.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Json, Map, Value, js, json, time};
use bk_core::{BoxFuture, Workspace, rules};
use bk_credentials::tools::{self, Failure, ToolKind, ToolOptions};
use bk_state::Docs;
use indexmap::IndexMap;
use parking_lot::Mutex;
use tokio::sync::OnceCell;

use crate::rx::pattern;

const TIMEOUT: Duration = Duration::from_secs(15);
const CACHE_MS: i64 = 30_000;
const CACHE_MAX: usize = 50;
const FIELDS: &str = "number,title,url,state,isDraft,author,headRefName,baseRefName,updatedAt";
const PANEL_FIELDS: &str = "number,title,url,state,isDraft,author,headRefName,baseRefName,updatedAt,body,createdAt,statusCheckRollup,reviewDecision,files,additions,deletions,changedFiles,mergeable,mergeStateStatus,labels,reviewRequests,mergedAt,closedAt";
const TIMELINE_FIELDS: &str = "comments,reviews,commits";
const PANEL_BYTES: usize = 1024 * 1024;
const TIMELINE_MAX: usize = 150;
const FAILED_CHECKS: [&str; 7] = ["failure", "error", "timed out", "cancelled", "action required", "startup failure", "stale"];
const FINISHED_CHECKS: [&str; 3] = ["success", "neutral", "skipped"];
const MERGEABLE: [&str; 3] = ["mergeable", "conflicting", "unknown"];
const MERGE_STATES: [&str; 8] = ["behind", "blocked", "clean", "dirty", "draft", "has hooks", "unknown", "unstable"];
const REVIEW_STATES: [&str; 4] = ["approved", "changes requested", "commented", "dismissed"];

// Search qualifiers that would reach other repositories, people or organizations than the project's own.
pattern!(OTHER_REPOS, i, r#"-?\b(repo|org|user|owner):("[^"]*"|[^\s()]*)"#);
pattern!(SPACES, r"\s+");
pattern!(REPOSITORY_OF, r"^https?://[^/]+/([^/]+/[^/]+)/pull/\d+");
pattern!(NUMBER, r"^#?(\d{1,9})$");
pattern!(UNSET_TIME, r"^0001-01-01");
pattern!(HTTPS, r"^https://[^\s]+$");
pattern!(COLOR, i, r"^[0-9a-f]{6}$");
pattern!(PULL_REQUEST, i, r"^https://github\.com/([a-z0-9][a-z0-9-]{0,38})/([a-z0-9_.-]{1,100})/pull/([1-9]\d{0,8})(?:/(?:files|commits))?/?(?:#[^\s]*)?$");
pattern!(AUTH, i, r"auth login|not logged in|authentication|GH_TOKEN|HTTP 401");
pattern!(NOT_GITHUB, i, r"not a git repository|known GitHub host|git remotes|determine base repo|no GitHub remote");
pattern!(NOT_FOUND, i, r"HTTP 40[34]|could not resolve|not found|resource not accessible");

/// A GitHub pull request link, made canonical.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PullTarget {
    /// `owner/repo`.
    pub repository: String,
    pub number: u64,
    /// The overview page, without a tab or a fragment.
    pub url: String,
}

/// Accepts only github.com pull request permalinks and gives the canonical overview URL.
pub fn pull_request_url(value: &Value) -> Option<PullTarget> {
    let text = value.as_str().filter(|text| js::len(text) <= 2048)?;
    let found = PULL_REQUEST.captures(text)?;
    if &found[2] == "." || &found[2] == ".." {
        return None;
    }
    let repository = format!("{}/{}", &found[1], &found[2]);
    Some(PullTarget { number: found[3].parse().ok()?, url: format!("https://github.com/{repository}/pull/{}", &found[3]), repository })
}

/// How the GitHub command line is run: its arguments, the folder, and the most it may print.
pub type Runner = Arc<dyn Fn(Vec<String>, Option<PathBuf>, Option<usize>) -> BoxFuture<Result<String, Failure>> + Send + Sync>;

fn none(reason: &str) -> Value {
    json!({ "available": false, "reason": reason, "items": [] })
}

fn refused(reason: &str) -> Value {
    json!({ "available": false, "reason": reason })
}

/// A text that is there, cut to the limit (`text(value, limit)`).
fn text(value: &Value, limit: usize) -> Option<String> {
    value.as_str().filter(|text| !text.is_empty()).map(|text| js::head(text, limit).to_owned())
}

/// `a || b || c` over fields: the first that is truthy.
fn first<'a>(candidates: &[&'a Value]) -> &'a Value {
    candidates.iter().copied().find(|value| json::truthy(value)).or_else(|| candidates.last().copied()).unwrap_or(&Value::Null)
}

fn put_some(map: &mut Map, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        map.insert(key.to_owned(), value.into());
    }
}

/// One pull request as gh prints it, as the phone shows it.
fn to_pull_request(raw: &Value) -> Option<Map> {
    let number = js::to_number(raw.at("number"));
    if !number.is_finite() || number.fract() != 0.0 || number < 1.0 {
        return None;
    }
    let state = if raw.at("state").is_null() { String::new() } else { js::string(raw.at("state")).to_lowercase() };
    let url = if raw.at("url").is_null() { String::new() } else { js::string(raw.at("url")) };
    let repository = REPOSITORY_OF.captures(&url).map(|found| found[1].to_owned());
    let mut out = Map::new();
    out.insert("number".into(), json!(number as i64));
    out.insert("title".into(), json!(text(raw.at("title"), 300).unwrap_or_else(|| "Untitled".to_owned())));
    out.insert("url".into(), json!(text(raw.at("url"), 500).unwrap_or_default()));
    out.insert("state".into(), json!(if state == "merged" || state == "closed" { state.as_str() } else { "open" }));
    out.insert("draft".into(), json!(raw.at("isDraft") == &Value::Bool(true)));
    put_some(&mut out, "author", text(raw.at("author").at("login"), 100));
    put_some(&mut out, "head", text(raw.at("headRefName"), 200));
    put_some(&mut out, "base", text(raw.at("baseRefName"), 200));
    put_some(&mut out, "updatedAt", text(raw.at("updatedAt"), 40));
    put_some(&mut out, "repository", repository);
    Some(out)
}

/// gh's own words, sorted into a few reasons a person can act on. The words themselves are not passed on.
fn why(error: &Failure) -> &'static str {
    match error.kind() {
        Some(ToolKind::Missing) => "Install the GitHub CLI (gh) on your computer and sign in.",
        Some(ToolKind::Busy) => "Your computer is busy. Try again.",
        Some(ToolKind::Timeout) => "GitHub took too long to answer.",
        _ => {
            let said = error.detail();
            if AUTH.is_match(said) {
                "Sign in to the GitHub CLI on your computer (gh auth login)."
            } else if NOT_GITHUB.is_match(said) {
                "This project isn't a GitHub repository."
            } else if NOT_FOUND.is_match(said) {
                "Check the pull request URL and your GitHub access."
            } else {
                "GitHub couldn't be reached."
            }
        }
    }
}

const UNEXPECTED: &str = "GitHub sent back something unexpected.";

/// A failure that has no kind: what JavaScript throws by itself (a reply that does not parse).
fn odd() -> Failure {
    Failure::new("unexpected")
}

fn reason_of(error: &Failure) -> &'static str {
    if error.kind().is_some() { why(error) } else { UNEXPECTED }
}

fn parse(out: &str) -> Result<Value, Failure> {
    serde_json::from_str(out).map_err(|_| odd())
}

fn check_summary(checks: &[Map]) -> &'static str {
    let result = |check: &Map| check.get("result").and_then(Value::as_str).unwrap_or_default().to_owned();
    if checks.is_empty() {
        return "No checks";
    }
    if checks.iter().any(|check| FAILED_CHECKS.contains(&result(check).as_str())) {
        return "Failing";
    }
    if checks.iter().any(|check| !FINISHED_CHECKS.contains(&result(check).as_str())) {
        return "Pending";
    }
    if checks.iter().any(|check| result(check) == "success") { "Passing" } else { "Neutral" }
}

fn time_of(value: &Value) -> Option<String> {
    value.as_str().filter(|text| !text.is_empty() && !UNSET_TIME.is_match(text)).map(|text| js::head(text, 40).to_owned())
}

fn https(value: &Value) -> Option<String> {
    value.as_str().filter(|text| HTTPS.is_match(text) && js::len(text) <= 2048).map(str::to_owned)
}

fn count(value: &Value) -> Option<Value> {
    let number = value.as_f64().filter(|number| number.fract() == 0.0 && *number >= 0.0)?;
    Some(json!(number as i64))
}

/// A word the way gh writes it, lower case with spaces: "CHANGES_REQUESTED" is "changes requested".
fn words(value: &Value) -> Option<String> {
    value.as_str().filter(|text| !text.is_empty()).map(|text| text.to_lowercase().replace('_', " "))
}

/// The text of a field that has to be one (`.toLowerCase()` of anything else throws in JavaScript).
fn spoken(value: &Value) -> Result<String, Failure> {
    value.as_str().map(|text| text.to_lowercase().replace('_', " ")).ok_or_else(odd)
}

fn panel_detail(raw: &Value, target: &PullTarget) -> Result<Value, Failure> {
    let pull = to_pull_request(raw).ok_or_else(odd)?;
    let url = pull.get("url").and_then(Value::as_str).unwrap_or_default();
    if url.to_lowercase() != target.url.to_lowercase() || pull.get("number").and_then(Value::as_u64) != Some(target.number) {
        return Err(odd());
    }
    // Check runs have a status and conclusion, legacy commit statuses have a context and state.
    let rolled = match raw.at("statusCheckRollup") {
        Value::Null => Vec::new(),
        Value::Array(list) => list.clone(),
        _ => return Err(odd()),
    };
    let mut checks = Vec::new();
    for check in &rolled {
        if check.is_null() {
            return Err(odd());
        }
        let link = https(check.at("detailsUrl")).or_else(|| https(check.at("targetUrl")));
        let mut one = Map::new();
        let name = first(&[check.at("name"), check.at("context")]);
        one.insert("name".into(), if json::truthy(name) { name.clone() } else { json!("Check") });
        let result = first(&[check.at("conclusion"), check.at("state"), check.at("status")]);
        one.insert("result".into(), json!(if json::truthy(result) { spoken(result)? } else { "unknown".to_owned() }));
        put_some(&mut one, "url", link);
        put_some(&mut one, "startedAt", time_of(check.at("startedAt")));
        put_some(&mut one, "completedAt", time_of(check.at("completedAt")));
        put_some(&mut one, "workflow", text(check.at("workflowName"), 200));
        checks.push(one);
    }
    let review = first(&[raw.at("reviewDecision")]);
    let review = if json::truthy(review) { spoken(review)? } else { "no review decision".to_owned() };
    let files = match raw.at("files") {
        Value::Null => Vec::new(),
        Value::Array(list) => list.clone(),
        _ => return Err(odd()),
    };
    let mut listed = Vec::new();
    for file in &files {
        if file.is_null() {
            return Err(odd());
        }
        let mut one = Map::new();
        for key in ["path", "additions", "deletions"] {
            if let Some(held) = file.as_object().and_then(|map| map.get(key)) {
                one.insert(key.to_owned(), held.clone());
            }
        }
        listed.push(Value::Object(one));
    }
    let summary = check_summary(&checks);
    let mut out = pull;
    out.insert("body".into(), if raw.at("body").is_null() { json!("") } else { raw.at("body").clone() });
    if let Some(created) = raw.as_object().and_then(|map| map.get("createdAt")) {
        out.insert("createdAt".into(), created.clone());
    }
    out.insert("checks".into(), Value::Array(checks.into_iter().map(Value::Object).collect()));
    out.insert("summary".into(), json!(summary));
    out.insert("review".into(), json!(review));
    out.insert("files".into(), Value::Array(listed));
    for (key, held) in panel_more(raw) {
        out.insert(key, held);
    }
    Ok(Value::Object(out))
}

// "pr-panel-v2": mergeability, labels, reviewers and totals. Each field is left out when gh has none.
fn panel_more(raw: &Value) -> Map {
    let mut more = Map::new();
    for key in ["additions", "deletions", "changedFiles"] {
        if let Some(held) = count(raw.at(key)) {
            more.insert(key.to_owned(), held);
        }
    }
    if let Some(mergeable) = words(raw.at("mergeable")).filter(|word| MERGEABLE.contains(&word.as_str())) {
        more.insert("mergeable".into(), json!(mergeable));
    }
    if let Some(state) = words(raw.at("mergeStateStatus")).filter(|word| MERGE_STATES.contains(&word.as_str())) {
        more.insert("mergeState".into(), json!(state));
    }
    if let Some(labels) = raw.at("labels").as_array() {
        let mut shown = Vec::new();
        for label in labels {
            let Some(name) = text(label.at("name"), 100) else { continue };
            let color = label.at("color").as_str().filter(|color| COLOR.is_match(color)).map(str::to_lowercase);
            let mut one = Map::new();
            one.insert("name".into(), json!(name));
            put_some(&mut one, "color", color);
            shown.push(Value::Object(one));
        }
        shown.truncate(30);
        more.insert("labels".into(), Value::Array(shown));
    }
    // A person is asked by login; a team has a name (or only a slug).
    if let Some(requests) = raw.at("reviewRequests").as_array() {
        let mut who: Vec<Value> =
            requests.iter().filter_map(|request| text(first(&[request.at("login"), request.at("name"), request.at("slug")]), 100)).map(Value::from).collect();
        who.truncate(30);
        more.insert("reviewers".into(), Value::Array(who));
    }
    for key in ["mergedAt", "closedAt"] {
        if let Some(when) = time_of(raw.at(key)) {
            more.insert(key.to_owned(), json!(when));
        }
    }
    more
}

fn author_of(who: &Value) -> Option<String> {
    text(first(&[who.at("login"), who.at("name")]), 100)
}

/// Comments, reviews and commits, oldest first, the newest 150 at most.
fn panel_timeline(raw: &Value) -> Map {
    let mut events: Vec<Map> = Vec::new();
    for comment in raw.at("comments").as_array().into_iter().flatten() {
        let mut one = Map::new();
        one.insert("kind".into(), json!("comment"));
        put_some(&mut one, "author", author_of(comment.at("author")));
        one.insert("at".into(), json!(time_of(comment.at("createdAt")).unwrap_or_default()));
        one.insert("body".into(), json!(text(comment.at("body"), 4000).unwrap_or_default()));
        put_some(&mut one, "url", https(comment.at("url")));
        events.push(one);
    }
    // A review still being written (PENDING) is its writer's own.
    for review in raw.at("reviews").as_array().into_iter().flatten() {
        let Some(state) = words(review.at("state")).filter(|state| REVIEW_STATES.contains(&state.as_str())) else { continue };
        let mut one = Map::new();
        one.insert("kind".into(), json!("review"));
        put_some(&mut one, "author", author_of(review.at("author")));
        one.insert("at".into(), json!(time_of(review.at("submittedAt")).unwrap_or_default()));
        one.insert("body".into(), json!(text(review.at("body"), 4000).unwrap_or_default()));
        one.insert("state".into(), json!(state));
        events.push(one);
    }
    for commit in raw.at("commits").as_array().into_iter().flatten() {
        let Some(sha) = text(commit.at("oid"), 40) else { continue };
        let by = commit.at("authors").as_array().and_then(|authors| authors.first()).and_then(author_of);
        let mut one = Map::new();
        one.insert("kind".into(), json!("commit"));
        put_some(&mut one, "author", by);
        one.insert("at".into(), json!(time_of(commit.at("committedDate")).or_else(|| time_of(commit.at("authoredDate"))).unwrap_or_default()));
        one.insert("title".into(), json!(text(commit.at("messageHeadline"), 300).unwrap_or_default()));
        one.insert("sha".into(), json!(sha));
        events.push(one);
    }
    let when = |event: &Map| event.get("at").and_then(Value::as_str).and_then(time::parse).unwrap_or(0);
    events.sort_by_key(when);
    let mut out = Map::new();
    if events.len() <= TIMELINE_MAX {
        out.insert("timeline".into(), Value::Array(events.into_iter().map(Value::Object).collect()));
        return out;
    }
    let total = events.len();
    let newest = events.split_off(total - TIMELINE_MAX);
    out.insert("timeline".into(), Value::Array(newest.into_iter().map(Value::Object).collect()));
    out.insert("timelineNote".into(), json!(format!("Showing the newest {TIMELINE_MAX} of {total} events.")));
    out
}

struct Cached {
    at: i64,
    value: Value,
}

/// Looks pull requests up through the GitHub command line, with a short cache.
pub struct PullRequests {
    dirs: Vec<PathBuf>,
    run: Option<Runner>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    cache: Mutex<IndexMap<String, Cached>>,
    running: Mutex<HashMap<String, Arc<OnceCell<Value>>>>,
}

impl PullRequests {
    /// `run` stands in for the GitHub command line (a host's own way to run it); `search` is where to look for gh.
    pub fn new(run: Option<Runner>, search: Option<Vec<PathBuf>>) -> Self {
        Self { dirs: tools::search_dirs(search), run, now: Arc::new(bk_base::now_ms), cache: Mutex::new(IndexMap::new()), running: Mutex::new(HashMap::new()) }
    }

    /// The same with another clock.
    pub fn with_clock(mut self, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        self.now = now;
        self
    }

    /// The folder of the chat's project (or the given one), or a reason there is none.
    fn folder_of(&self, ws: &Workspace, place: &Value) -> Result<PathBuf, &'static str> {
        let state = ws.read();
        let chat = place.at("chatId").as_str().and_then(|id| state.chat(id));
        let project_id = chat.and_then(|chat| chat.project_id.as_deref()).or_else(|| place.at("projectId").as_str());
        let project = project_id.and_then(|id| state.doc(Docs::Projects, id));
        let Some(project) = project.filter(|project| project.text("folder").is_some_and(|folder| !folder.is_empty())) else {
            return Err("This chat isn't in a project folder.");
        };
        let found = match chat {
            Some(chat) => rules::folder_in(Some(project), chat),
            None => Some(PathBuf::from(project.text("folder").unwrap_or_default())).filter(|folder| folder.is_dir()),
        };
        found.ok_or("The project's folder can't be found on this computer.")
    }

    /// `place` is `{ chatId?, projectId? }`. A number as the query looks that pull request up as well.
    pub async fn lookup(&self, ws: &Workspace, place: &Value, query: &Value) -> Value {
        let query = match query.as_str() {
            Some(text) => {
                let cleaned = OTHER_REPOS.replace_all(text, " ");
                let spaced = SPACES.replace_all(&cleaned, " ");
                js::head(js::trim(&spaced), 200).to_owned()
            }
            None => String::new(),
        };
        let folder = match self.folder_of(ws, place) {
            Ok(folder) => folder,
            Err(reason) => return none(reason),
        };
        let key = format!("{}\0{query}", folder.to_string_lossy());
        self.cached(key, self.fetch(&folder, &query)).await
    }

    /// Detail and patch reads share the same short cache and in-flight table as list reads.
    pub async fn panel(&self, input: &Value, diff: bool) -> Value {
        let Some(target) = pull_request_url(input.at("url")) else { return refused("Choose a GitHub pull request URL.") };
        let path = input.at("path");
        if diff && !path.as_str().is_some_and(|path| !path.is_empty() && js::len(path) <= 4096) {
            return refused("Choose a changed file.");
        }
        let key = js::stringify(&json!([target.url, if diff { path.clone() } else { Value::Null }]));
        self.cached(key, async {
            match if diff { self.diff(&target, path.as_str().unwrap_or_default()).await } else { self.pull(&target).await } {
                Ok(value) => value,
                Err(error) if error.kind() == Some(ToolKind::Output) => {
                    refused(if diff { "Diff too large to show here." } else { "Pull request too large to show here." })
                }
                Err(error) => refused(reason_of(&error)),
            }
        })
        .await
    }

    async fn diff(&self, target: &PullTarget, path: &str) -> Result<Value, Failure> {
        let endpoint = format!("repos/{}/pulls/{}/files?per_page=100", target.repository, target.number);
        let out =
            self.run(["api", "--hostname", "github.com", "--paginate", "--slurp", &endpoint].map(str::to_owned).to_vec(), None, Some(PANEL_BYTES)).await?;
        let pages = parse(&out)?;
        let mut files = Vec::new();
        for page in pages.as_array().ok_or_else(odd)? {
            match page {
                Value::Array(list) => files.extend(list.iter()),
                other => files.push(other),
            }
        }
        let mut found = None;
        for item in files {
            if item.is_null() {
                return Err(odd());
            }
            if item.text("filename") == Some(path) {
                found = Some(item);
                break;
            }
        }
        let Some(file) = found else { return Ok(refused("This file is no longer in the pull request.")) };
        let Some(patch) = file.at("patch").as_str() else { return Ok(refused("GitHub has no text diff for this file.")) };
        if patch.len() > 128 * 1024 || patch.split('\n').count() > 3000 {
            return Ok(refused("Diff too large to show here."));
        }
        Ok(json!({ "available": true, "text": patch }))
    }

    async fn pull(&self, target: &PullTarget) -> Result<Value, Failure> {
        // The timeline is read beside the rest under its own limit, so a long discussion never stops the pull request from opening.
        let view = |fields: &'static str| {
            let list = ["pr", "view", &target.number.to_string(), "--repo", &format!("github.com/{}", target.repository), "--json", fields]
                .map(str::to_owned)
                .to_vec();
            self.run(list, None, Some(PANEL_BYTES))
        };
        let (core, events) = tokio::join!(view(PANEL_FIELDS), view(TIMELINE_FIELDS));
        let mut pull = panel_detail(&parse(&core?)?, target)?;
        let more = events.and_then(|out| parse(&out)).map(|raw| panel_timeline(&raw));
        match (more, pull.as_object_mut()) {
            (Ok(more), Some(map)) => map.extend(more),
            (Err(error), Some(map)) => {
                let note = if error.kind() == Some(ToolKind::Output) { "The timeline is too long to show here." } else { "The timeline couldn't be read." };
                map.insert("timelineNote".into(), json!(note));
            }
            _ => {}
        }
        Ok(json!({ "available": true, "pull": pull }))
    }

    async fn cached(&self, key: String, fetch: impl Future<Output = Value>) -> Value {
        let now = (self.now)();
        if let Some(held) = self.cache.lock().get(&key).filter(|held| now - held.at < CACHE_MS) {
            return held.value.clone();
        }
        // Two phones, or one phone typing fast, share a lookup that is already running.
        let cell = self.running.lock().entry(key.clone()).or_default().clone();
        let value = cell
            .get_or_init(|| async {
                let value = fetch.await;
                // A failed lookup is remembered too, so a phone that keeps asking doesn't keep starting gh.
                let mut cache = self.cache.lock();
                if cache.len() >= CACHE_MAX {
                    cache.shift_remove_index(0);
                }
                cache.insert(key.clone(), Cached { at: (self.now)(), value: value.clone() });
                self.running.lock().remove(&key);
                value
            })
            .await;
        value.clone()
    }

    async fn run(&self, list: Vec<String>, folder: Option<PathBuf>, cap: Option<usize>) -> Result<String, Failure> {
        if let Some(run) = &self.run {
            return run(list, folder, cap).await;
        }
        let platform = tools::this_platform();
        let gh = tools::find_tool("gh", &self.dirs, platform);
        let mut extra = tools::inherit(&["GH_", "GITHUB_"]);
        for (name, value) in [("GH_PROMPT_DISABLED", "1"), ("NO_COLOR", "1"), ("GH_NO_UPDATE_NOTIFIER", "1")] {
            extra.retain(|(held, _)| held != name);
            extra.push((name.to_owned(), value.to_owned()));
        }
        let mut env = tools::tool_env(&self.dirs, &extra);
        // gh keeps its sign-in in the person's home folder, which HOME covers, or under XDG_CONFIG_HOME.
        for name in ["XDG_CONFIG_HOME", "SSH_AUTH_SOCK"] {
            if let Some(value) = std::env::var(name).ok().filter(|value| !value.is_empty()) {
                env.retain(|(held, _)| held != name);
                env.push((name.to_owned(), value));
            }
        }
        let options = ToolOptions { env, cwd: folder, timeout: TIMEOUT, cap: cap.unwrap_or(tools::TOOL_OUTPUT), keep_error: true };
        tools::run_tool("GitHub", gh.as_deref().map(Path::new), &list, &options).await
    }

    async fn fetch(&self, folder: &Path, query: &str) -> Value {
        let run = |list: Vec<String>| self.run(list, Some(folder.to_path_buf()), None);
        let args = |list: &[&str]| list.iter().map(|word| (*word).to_owned()).collect::<Vec<_>>();
        let number = NUMBER.captures(query).map(|found| found[1].to_owned());
        let outcome: Result<Vec<Value>, Failure> = async {
            let mut items: Vec<Map> = Vec::new();
            if let Some(number) = &number {
                // A number is also looked up directly, so a pull request older than the list still shows.
                let one =
                    run(args(&["pr", "view", number, "--json", FIELDS])).await.ok().and_then(|out| parse(&out).ok()).and_then(|raw| to_pull_request(&raw));
                items.extend(one);
            }
            let mut list = args(&["pr", "list", "--state", "all", "--limit", "30", "--json", FIELDS]);
            // The "=" form keeps a search such as "-label:bug" from being read as an option.
            if !query.is_empty() && number.is_none() {
                list.push(format!("--search={query}"));
            }
            let raw = parse(&run(list).await?)?;
            for entry in raw.as_array().into_iter().flatten() {
                if let Some(pr) = to_pull_request(entry)
                    && !items.iter().any(|other| other.get("number") == pr.get("number"))
                {
                    items.push(pr);
                }
            }
            Ok(items.into_iter().map(Value::Object).collect())
        }
        .await;
        match outcome {
            Ok(items) => json!({ "available": true, "items": items }),
            Err(error) => none(reason_of(&error)),
        }
    }
}

#[cfg(test)]
fn query_cleaned(text: &str) -> String {
    let cleaned = OTHER_REPOS.replace_all(text, " ");
    js::head(js::trim(&SPACES.replace_all(&cleaned, " ")), 200).to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_github_pull_request_links_are_accepted() {
        let target = pull_request_url(&json!("https://github.com/Owner/repo/pull/12/files#diff-1")).unwrap();
        assert_eq!(target, PullTarget { repository: "Owner/repo".into(), number: 12, url: "https://github.com/Owner/repo/pull/12".into() });
        for bad in [
            "http://github.com/a/b/pull/1",
            "https://github.com/a/b/pull/0",
            "https://github.com/a/../pull/1",
            "https://github.com/a/b/issues/1",
            "https://evil.com/a/b/pull/1",
        ] {
            assert!(pull_request_url(&json!(bad)).is_none(), "{bad}");
        }
        assert!(pull_request_url(&json!(7)).is_none());
    }

    #[test]
    fn other_repositories_are_cut_out_of_a_search() {
        assert_eq!(query_cleaned("fix repo:other/x   -org:acme bug \"user:x\""), "fix bug \"");
        assert_eq!(query_cleaned("is:open owner:\"a b\" label:bug"), "is:open label:bug");
    }

    #[test]
    fn a_pull_request_as_the_phone_shows_it() {
        let raw = json!({ "number": 5, "title": "", "url": "https://github.com/a/b/pull/5", "state": "MERGED", "isDraft": true, "author": { "login": "me" }, "headRefName": "x" });
        let pull = to_pull_request(&raw).unwrap();
        assert_eq!(
            Value::Object(pull),
            json!({ "number": 5, "title": "Untitled", "url": "https://github.com/a/b/pull/5", "state": "merged", "draft": true, "author": "me", "head": "x", "repository": "a/b" })
        );
        assert!(to_pull_request(&json!({ "number": 0 })).is_none());
        assert!(to_pull_request(&json!({ "number": 1.5 })).is_none());
    }

    #[test]
    fn failures_are_told_in_a_few_reasons() {
        assert_eq!(why(&Failure::tool("GitHub", ToolKind::Missing, String::new())), "Install the GitHub CLI (gh) on your computer and sign in.");
        assert_eq!(
            why(&Failure::tool("GitHub", ToolKind::Exit, "To get started with GitHub CLI, please run: gh auth login".into())),
            "Sign in to the GitHub CLI on your computer (gh auth login)."
        );
        assert_eq!(why(&Failure::tool("GitHub", ToolKind::Exit, "none of the git remotes".into())), "This project isn't a GitHub repository.");
        assert_eq!(why(&Failure::tool("GitHub", ToolKind::Exit, "HTTP 404".into())), "Check the pull request URL and your GitHub access.");
        assert_eq!(why(&Failure::tool("GitHub", ToolKind::Exit, "boom".into())), "GitHub couldn't be reached.");
    }

    fn fake(replies: Vec<(&'static str, Result<String, Failure>)>) -> (Runner, Arc<Mutex<Vec<Vec<String>>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let run: Runner = Arc::new(move |list, _, _| {
            log.lock().push(list.clone());
            let joined = list.join(" ");
            let reply = replies
                .iter()
                .find(|(needle, _)| joined.contains(needle))
                .map(|(_, reply)| reply.clone())
                .unwrap_or_else(|| Err(Failure::tool("GitHub", ToolKind::Exit, String::new())));
            Box::pin(async move { reply })
        });
        (run, seen)
    }

    #[tokio::test]
    async fn the_panel_reads_detail_and_timeline_and_caches_the_answer() {
        let core = json!({
            "number": 3, "title": "T", "url": "https://github.com/a/b/pull/3", "state": "OPEN", "isDraft": false, "body": "b", "createdAt": "2024-01-01T00:00:00Z",
            "statusCheckRollup": [{ "name": "ci", "conclusion": "SUCCESS" }, { "context": "lint", "state": "PENDING" }],
            "reviewDecision": "CHANGES_REQUESTED", "files": [{ "path": "x", "additions": 1, "deletions": 2, "extra": 1 }], "additions": 1, "mergeable": "MERGEABLE",
            "labels": [{ "name": "bug", "color": "FF0000" }], "reviewRequests": [{ "login": "z" }, { "slug": "team" }]
        });
        let events = json!({ "comments": [{ "author": { "login": "c" }, "createdAt": "2024-01-03T00:00:00Z", "body": "hi" }], "commits": [{ "oid": "abc", "committedDate": "2024-01-02T00:00:00Z", "messageHeadline": "m", "authors": [{ "login": "d" }] }] });
        let (run, seen) = fake(vec![("comments,reviews,commits", Ok(events.to_string())), ("--json number", Ok(core.to_string()))]);
        let prs = PullRequests::new(Some(run), Some(Vec::new()));
        let input = json!({ "url": "https://github.com/a/b/pull/3" });
        let answer = prs.panel(&input, false).await;
        let pull = answer.at("pull");
        assert_eq!(answer.at("available"), &json!(true));
        assert_eq!(pull.at("summary"), &json!("Pending"));
        assert_eq!(pull.at("review"), &json!("changes requested"));
        assert_eq!(pull.at("checks")[1].at("result"), &json!("pending"));
        assert_eq!(pull.at("files"), &json!([{ "path": "x", "additions": 1, "deletions": 2 }]));
        assert_eq!(pull.at("labels"), &json!([{ "name": "bug", "color": "ff0000" }]));
        assert_eq!(pull.at("reviewers"), &json!(["z", "team"]));
        assert_eq!(pull.at("mergeable"), &json!("mergeable"));
        assert_eq!(pull.at("timeline")[0].at("kind"), &json!("commit"));
        assert_eq!(pull.at("timeline")[1].at("author"), &json!("c"));
        let calls = seen.lock().len();
        assert_eq!(prs.panel(&input, false).await, answer);
        assert_eq!(seen.lock().len(), calls, "the second answer comes from the cache");
    }

    #[tokio::test]
    async fn a_timeline_that_fails_does_not_stop_the_pull_request() {
        let core = json!({ "number": 3, "title": "T", "url": "https://github.com/a/b/pull/3", "state": "OPEN" });
        let (run, _) =
            fake(vec![("comments,reviews,commits", Err(Failure::tool("GitHub", ToolKind::Output, String::new()))), ("--json number", Ok(core.to_string()))]);
        let prs = PullRequests::new(Some(run), Some(Vec::new()));
        let answer = prs.panel(&json!({ "url": "https://github.com/a/b/pull/3" }), false).await;
        assert_eq!(answer.at("pull").at("timelineNote"), &json!("The timeline is too long to show here."));
        assert_eq!(answer.at("pull").at("summary"), &json!("No checks"));
    }

    #[tokio::test]
    async fn a_file_diff_is_read_from_the_pages() {
        let pages = json!([[{ "filename": "a.rs", "patch": "@@ x" }, { "filename": "b.rs" }]]);
        let (run, _) = fake(vec![("--slurp", Ok(pages.to_string()))]);
        let prs = PullRequests::new(Some(run), Some(Vec::new()));
        let url = "https://github.com/a/b/pull/3";
        assert_eq!(prs.panel(&json!({ "url": url, "path": "a.rs" }), true).await, json!({ "available": true, "text": "@@ x" }));
        assert_eq!(prs.panel(&json!({ "url": url, "path": "b.rs" }), true).await.at("reason"), &json!("GitHub has no text diff for this file."));
        assert_eq!(prs.panel(&json!({ "url": url, "path": "c.rs" }), true).await.at("reason"), &json!("This file is no longer in the pull request."));
        assert_eq!(prs.panel(&json!({ "url": url }), true).await.at("reason"), &json!("Choose a changed file."));
        assert_eq!(prs.panel(&json!({ "url": "nope" }), false).await.at("reason"), &json!("Choose a GitHub pull request URL."));
    }
}
