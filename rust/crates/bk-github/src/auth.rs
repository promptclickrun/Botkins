//! The person's own sign-in to GitHub through the command-line tool `gh`: whether it is there and signed in, the device-code sign-in
//! (`gh auth login --web`), and the labels and people of a repository for the pickers
//! (desktop/desktop/workflow-github.mjs, `WorkflowGithubAuth`). Nothing here needs the relay or an open port.
//!
//! The sign-in runs `gh` as a child while the person types the one-time code into GitHub. It lives only as long as that takes: a start
//! timer (15 seconds to print the code) and an end timer (10 minutes), and both are gone when the child is.

use std::{path::PathBuf, sync::Arc, time::Duration};

use bk_base::{Error, Json, Result, Value, js, json, now_ms};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::{
    events::normalize_github_repos,
    gh::{GhCall, GhExec, SpawnedGh},
    mention::{GH_INSTALL_URL, parse_gh_auth_status, parse_gh_device_output},
    output::{OutputError, RepoCatalog},
    relay::Token,
};

const SIGN_IN_START_TIMEOUT: Duration = Duration::from_secs(15);
const SIGN_IN_MAX: Duration = Duration::from_secs(10 * 60);
const VIEWER_CACHE_MS: i64 = 5 * 60_000;
const ENTER_DELAY: Duration = Duration::from_millis(150);

/// Where a sign-in is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignIn {
    /// `idle`, `starting`, `waiting`, `done` or `failed`.
    pub status: &'static str,
    pub code: Option<String>,
    pub url: Option<String>,
    pub error: Option<String>,
    pub login: Option<String>,
}

impl SignIn {
    fn of(status: &'static str) -> Self {
        Self { status, code: None, url: None, error: None, login: None }
    }

    fn failed(error: impl Into<String>) -> Self {
        Self { error: Some(error.into()), ..Self::of("failed") }
    }

    /// As the apps are shown it.
    pub fn to_value(&self) -> Value {
        json!({"status": self.status, "code": self.code, "url": self.url, "error": self.error, "login": self.login})
    }
}

/// The running `gh auth login`.
struct Child {
    id: u64,
    kill: CancellationToken,
}

struct Inner {
    sign_in: SignIn,
    child: Option<Child>,
    next_id: u64,
    viewer: (Option<String>, i64),
}

/// Reads an environment variable.
pub type EnvReader = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// The person's `gh` sign-in.
pub struct GithubAuth {
    gh: Arc<dyn GhExec>,
    env: EnvReader,
    inner: Mutex<Inner>,
}

/// What `gh` said of a repository, kept by the pickers.
fn trimmed_text(value: &Value) -> String {
    match value {
        Value::String(text) => js::trim(text).to_owned(),
        other => js::trim(&crate::jsx::or_empty(other.at("name"))).to_owned(),
    }
}

impl GithubAuth {
    /// For `gh` of this computer, or a stand-in.
    pub fn new(gh: Arc<dyn GhExec>) -> Arc<Self> {
        Self::with_env(gh, Arc::new(|name| std::env::var(name).ok()))
    }

    /// With a way to read the environment of the program.
    pub fn with_env(gh: Arc<dyn GhExec>, env: EnvReader) -> Arc<Self> {
        Arc::new(Self { gh, env, inner: Mutex::new(Inner { sign_in: SignIn::of("idle"), child: None, next_id: 1, viewer: (None, 0) }) })
    }

    /// The `gh` that is used, if there is one.
    pub fn find_gh(&self) -> Option<PathBuf> {
        self.gh.find_gh()
    }

    /// The runner of `gh`, for what else needs it.
    pub fn exec(&self) -> &Arc<dyn GhExec> {
        &self.gh
    }

    /// Where the sign-in is now.
    pub fn sign_in_snapshot(&self) -> SignIn {
        self.inner.lock().sign_in.clone()
    }

    async fn run(&self, bin: &std::path::Path, args: &[&str], timeout: Duration) -> crate::gh::GhResult {
        let call = GhCall { bin: bin.to_path_buf(), args: args.iter().map(|arg| (*arg).to_owned()).collect(), stdin: None, env: self.gh.env(), timeout };
        self.gh.run(call).await
    }

    /// The signed-in GitHub login, kept for five minutes.
    pub async fn get_viewer_login(&self, force: bool) -> Option<String> {
        {
            let inner = self.inner.lock();
            if !force
                && let (Some(login), at) = &inner.viewer
                && now_ms() - at < VIEWER_CACHE_MS
            {
                return Some(login.clone());
            }
        }
        let bin = self.find_gh()?;
        let result = self.run(&bin, &["api", "user", "--jq", ".login"], Duration::from_secs(10)).await;
        let login = if result.ok() { js::trim(&result.stdout).strip_prefix('@').unwrap_or(js::trim(&result.stdout)).to_owned() } else { String::new() };
        let mut inner = self.inner.lock();
        if !login.is_empty() && login.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-') {
            inner.viewer = (Some(login.clone()), now_ms());
            return Some(login);
        }
        inner.viewer.0.clone()
    }

    /// Whether `gh` is there, who is signed in, and the repositories they can reach (when asked).
    pub async fn status(&self, include_repos: bool) -> Value {
        let sign_in = |this: &Self| this.sign_in_snapshot().to_value();
        let Some(bin) = self.find_gh() else {
            return json!({"installed": false, "authenticated": false, "login": null, "scopes": [], "repos": [], "installUrl": GH_INSTALL_URL, "signIn": sign_in(self)});
        };
        let result = self.run(&bin, &["auth", "status", "--hostname", "github.com"], Duration::from_secs(12)).await;
        let parsed = parse_gh_auth_status(&format!("{}\n{}", result.stdout, result.stderr));
        let mut login = parsed.login.clone();
        let authenticated = result.ok() || parsed.authenticated;
        if authenticated && login.is_none() {
            login = self.get_viewer_login(true).await;
        } else if let Some(login) = &login {
            self.inner.lock().viewer = (Some(login.clone()), now_ms());
        }
        {
            let mut inner = self.inner.lock();
            if authenticated && inner.sign_in.status == "waiting" && inner.child.is_none() {
                inner.sign_in = SignIn { login: login.clone(), ..SignIn::of("done") };
            }
        }
        let mut repos: Vec<Value> = Vec::new();
        let mut access: Vec<Value> = Vec::new();
        if authenticated && include_repos {
            let listed =
                self.run(&bin, &["repo", "list", "--limit", "100", "--json", "nameWithOwner,isPrivate,viewerPermission"], Duration::from_secs(12)).await;
            if listed.ok()
                && let Ok(list) = serde_json::from_str::<Value>(if listed.stdout.is_empty() { "[]" } else { &listed.stdout })
            {
                for repo in list.as_array().into_iter().flatten() {
                    let name = repo.at("nameWithOwner").as_str().map(|name| js::trim(name).to_owned()).unwrap_or_default();
                    if name.is_empty() {
                        continue;
                    }
                    repos.push(Value::String(name.clone()));
                    let permission = crate::jsx::or_empty(repo.at("viewerPermission")).to_uppercase();
                    let mut entry = serde_json::Map::new();
                    entry.insert("fullName".into(), name.into());
                    if !permission.is_empty() {
                        entry.insert("writable".into(), matches!(permission.as_str(), "ADMIN" | "MAINTAIN" | "WRITE").into());
                    }
                    if let Some(private) = repo.at("isPrivate").as_bool() {
                        entry.insert("isPrivate".into(), private.into());
                    }
                    access.push(Value::Object(entry));
                }
            }
        }
        json!({
            "installed": true,
            "authenticated": authenticated,
            "login": login,
            "scopes": parsed.scopes,
            "repos": repos,
            "repoAccess": access,
            "installUrl": GH_INSTALL_URL,
            "signIn": sign_in(self),
        })
    }

    fn kill_child(&self) {
        let child = self.inner.lock().child.take();
        if let Some(child) = child {
            child.kill.cancel();
        }
    }

    /// Starts `gh auth login --web` and gives the one-time code and GitHub's address as soon as `gh` prints them.
    pub async fn start_sign_in(self: &Arc<Self>) -> Result<Value> {
        let Some(bin) = self.find_gh() else {
            return Err(Error::new("GitHub CLI (gh) is not installed on this computer. Install it from https://cli.github.com/ first."));
        };
        {
            // A session that is waiting keeps its code: quick taps must not invalidate the one that is shown.
            let inner = self.inner.lock();
            if inner.child.is_some() && inner.sign_in.status == "waiting" && inner.sign_in.code.is_some() && inner.sign_in.url.is_some() {
                return Ok(inner.sign_in.to_value());
            }
        }
        self.kill_child();
        self.inner.lock().sign_in = SignIn::of("starting");
        let browser = if cfg!(windows) { "cmd /c rem" } else { "true" };
        let mut env = self.gh.env();
        for (name, value) in [("BROWSER", browser), ("GH_BROWSER", browser), ("GH_PROMPT_DISABLED", "0")] {
            env.retain(|(known, _)| known != name);
            env.push((name.to_owned(), value.to_owned()));
        }
        let args = ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--scopes", "repo,read:org"].map(str::to_owned).to_vec();
        let call = GhCall { bin, args, stdin: Some(String::new()), env, timeout: SIGN_IN_MAX };
        let spawned = match self.gh.spawn(call) {
            Ok(spawned) => spawned,
            Err(exit) => {
                let message = match exit {
                    crate::gh::GhExit::Missing(code) => format!("spawn gh {code}"),
                    _ => "Could not start GitHub CLI sign-in.".to_owned(),
                };
                self.inner.lock().sign_in = SignIn::failed(message.clone());
                return Err(Error::new(message));
            }
        };
        let (started_tx, started_rx) = oneshot::channel::<std::result::Result<Value, String>>();
        let id = {
            let mut inner = self.inner.lock();
            let id = inner.next_id;
            inner.next_id += 1;
            inner.child = Some(Child { id, kill: spawned.kill.clone() });
            id
        };
        tokio::spawn(self.clone().drive(id, spawned, started_tx));
        match started_rx.await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(message)) => Err(Error::new(message)),
            Err(_) => Err(Error::new("GitHub sign-in ended (code unknown).")),
        }
    }

    fn is_current(&self, id: u64) -> bool {
        self.inner.lock().child.as_ref().is_some_and(|child| child.id == id)
    }

    /// Reads what `gh auth login` prints until it ends.
    async fn drive(self: Arc<Self>, id: u64, mut process: SpawnedGh, started: oneshot::Sender<std::result::Result<Value, String>>) {
        let mut started = Some(started);
        let mut combined = String::new();
        let sent_enter = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let send_enter = {
            let (flag, stdin) = (sent_enter.clone(), process.stdin.clone());
            move || {
                if !flag.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    let _ = stdin.send("\n".to_owned());
                }
            }
        };
        let start_timer = tokio::time::sleep(SIGN_IN_START_TIMEOUT);
        let end_timer = tokio::time::sleep(SIGN_IN_MAX);
        tokio::pin!(start_timer, end_timer);
        let mut output_open = true;
        let exit_code = loop {
            tokio::select! {
                chunk = process.output.recv(), if output_open => match chunk {
                    Some(chunk) => self.on_chunk(&mut combined, &chunk, &mut started, &send_enter),
                    None => output_open = false,
                },
                code = &mut process.exit => {
                    // Whatever was printed before the end is still read.
                    while let Ok(chunk) = process.output.try_recv() {
                        self.on_chunk(&mut combined, &chunk, &mut started, &send_enter);
                    }
                    break code.ok().flatten();
                }
                () = &mut start_timer, if started.is_some() => {
                    if self.is_current(id) {
                        self.kill_child();
                        let message = "Timed out waiting for GitHub sign-in code. Try again.";
                        self.inner.lock().sign_in = SignIn::failed(message);
                        if let Some(started) = started.take() {
                            let _ = started.send(Err(message.to_owned()));
                        }
                    }
                    return;
                }
                () = &mut end_timer => {
                    if self.is_current(id) {
                        self.kill_child();
                        let mut inner = self.inner.lock();
                        if matches!(inner.sign_in.status, "waiting" | "starting") {
                            inner.sign_in = SignIn::failed("GitHub sign-in expired before it was completed.");
                        }
                    }
                    return;
                }
            }
        };
        // `gh` ended. Only the sign-in that is current changes what people see; one that was stopped (cancelled, replaced, timed out)
        // has already said how it ended.
        let current = self.is_current(id);
        if current {
            self.inner.lock().child = None;
        }
        if !current {
            if let Some(started) = started.take() {
                let snapshot = self.sign_in_snapshot();
                let _ = started.send(if snapshot.status == "idle" { Ok(snapshot.to_value()) } else { Err(ended_message(&combined, exit_code)) });
            }
            return;
        }
        if exit_code == Some(0) {
            self.inner.lock().viewer = (None, 0);
            let login = self.get_viewer_login(true).await;
            self.inner.lock().sign_in = SignIn { login, ..SignIn::of("done") };
            if let Some(started) = started.take() {
                let _ = started.send(Ok(self.sign_in_snapshot().to_value()));
            }
        } else if self.inner.lock().sign_in.status != "idle" {
            let message = ended_message(&combined, exit_code);
            self.inner.lock().sign_in = SignIn::failed(message.clone());
            if let Some(started) = started.take() {
                let _ = started.send(Err(message));
            }
        } else if let Some(started) = started.take() {
            let _ = started.send(Ok(self.sign_in_snapshot().to_value()));
        }
    }

    fn on_chunk(
        &self,
        combined: &mut String,
        chunk: &str,
        started: &mut Option<oneshot::Sender<std::result::Result<Value, String>>>,
        send_enter: &(impl Fn() + Clone + Send + 'static),
    ) {
        combined.push_str(chunk);
        if combined.to_ascii_lowercase().contains("press enter") {
            send_enter();
        }
        let (code, url) = parse_gh_device_output(combined);
        if let (Some(code), Some(url)) = (code, url) {
            let mut inner = self.inner.lock();
            if inner.sign_in.status != "waiting" {
                inner.sign_in = SignIn { code: Some(code), url: Some(url), ..SignIn::of("waiting") };
                // Past "Press Enter to open github.com in your browser...", so that `gh` polls GitHub at once.
                let nudge = send_enter.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(ENTER_DELAY).await;
                    nudge();
                });
                if let Some(started) = started.take() {
                    let _ = started.send(Ok(inner.sign_in.to_value()));
                }
            }
        }
    }

    /// A short-lived read token, only as proof of access when subscribing to the relay: `gh auth token`, else `GH_TOKEN` / `GITHUB_TOKEN`.
    /// Never kept and never written to a log.
    pub async fn get_auth_token(&self) -> Option<Token> {
        if let Some(bin) = self.find_gh() {
            let result = self.run(&bin, &["auth", "token"], Duration::from_secs(6)).await;
            if result.ok() {
                let token = js::trim(&result.stdout);
                if !token.is_empty() && !token.chars().any(js::is_space) {
                    return Token::new(token);
                }
            }
        }
        let from_env = ["GH_TOKEN", "GITHUB_TOKEN"].iter().filter_map(|name| (self.env)(name)).find(|value| !value.is_empty()).unwrap_or_default();
        let token = js::trim(&from_env);
        if token.is_empty() || token.chars().any(js::is_space) { None } else { Token::new(token) }
    }

    async fn list_repo_items(&self, repo: &str, what: &str) -> Vec<Value> {
        let Some(bin) = self.find_gh() else { return Vec::new() };
        if repo.is_empty() {
            return Vec::new();
        }
        let path = format!("repos/{repo}/{what}?per_page=100");
        let result = self.run(&bin, &["api", "--paginate", &path], Duration::from_secs(15)).await;
        if !result.ok() {
            return Vec::new();
        }
        let Ok(parsed) = serde_json::from_str::<Value>(if result.stdout.is_empty() { "[]" } else { &result.stdout }) else { return Vec::new() };
        parsed.as_array().cloned().unwrap_or_default()
    }

    /// The labels of a repository (500 at most), once each by name: `{ name, color, description }`.
    pub async fn list_repo_labels(&self, repo: &str) -> Vec<Value> {
        let mut seen: Vec<String> = Vec::new();
        let mut out = Vec::new();
        for label in self.list_repo_items(repo, "labels").await {
            let name = trimmed_text(&label);
            if name.is_empty() || seen.contains(&name.to_lowercase()) {
                continue;
            }
            seen.push(name.to_lowercase());
            let text = |key: &str| label.at(key).as_str().unwrap_or_default().to_owned();
            out.push(json!({"name": name, "color": text("color"), "description": text("description")}));
            if out.len() >= 500 {
                break;
            }
        }
        out
    }

    /// The people who may be assigned (500 at most), once each by login: `{ login, type }`.
    pub async fn list_repo_assignees(&self, repo: &str) -> Vec<Value> {
        let mut seen: Vec<String> = Vec::new();
        let mut out = Vec::new();
        for user in self.list_repo_items(repo, "assignees").await {
            let login = match &user {
                Value::String(text) => js::trim(text).to_owned(),
                other => js::trim(&crate::jsx::or_empty(other.at("login"))).to_owned(),
            };
            if login.is_empty() || seen.contains(&login.to_lowercase()) {
                continue;
            }
            seen.push(login.to_lowercase());
            let kind = user.at("type").as_str().unwrap_or("User").to_owned();
            out.push(json!({"login": login, "type": kind}));
            if out.len() >= 500 {
                break;
            }
        }
        out
    }

    /// Labels and people of up to ten repositories, for the pickers.
    pub async fn catalog(&self, options: &Value) -> Value {
        let raw: Value = if let Some(repos) = options.at("repos").as_array() {
            Value::Array(repos.clone())
        } else if let Some(repo) = options.at("repo").as_str().map(js::trim).filter(|repo| !repo.is_empty()) {
            json!([repo])
        } else {
            json!([])
        };
        let repos: Vec<String> = normalize_github_repos(&json!({"repos": raw})).into_iter().take(10).collect();
        let include_labels = options.at("includeLabels").as_bool() != Some(false);
        let include_assignees = options.at("includeAssignees").as_bool() != Some(false);
        if repos.is_empty() {
            return json!({"repos": [], "labels": [], "assignees": []});
        }
        let mut labels: Vec<Value> = Vec::new();
        let mut assignees: Vec<Value> = Vec::new();
        for repo in &repos {
            if include_labels {
                for item in self.list_repo_labels(repo).await {
                    let name = trimmed_text(&item);
                    if !name.is_empty()
                        && !labels.iter().any(|known| known.at("name").as_str().is_some_and(|known| known.to_lowercase() == name.to_lowercase()))
                    {
                        labels.push(json!({"name": name, "color": item.at("color").as_str().unwrap_or_default(), "description": item.at("description").as_str().unwrap_or_default()}));
                    }
                }
            }
            if include_assignees {
                for item in self.list_repo_assignees(repo).await {
                    let login = crate::jsx::or_empty(item.at("login"));
                    if !login.is_empty()
                        && !assignees.iter().any(|known| known.at("login").as_str().is_some_and(|known| known.to_lowercase() == login.to_lowercase()))
                    {
                        assignees.push(json!({"login": login, "type": item.at("type").as_str().unwrap_or("User")}));
                    }
                }
            }
        }
        labels.truncate(500);
        assignees.truncate(500);
        json!({"repos": repos, "labels": labels, "assignees": assignees})
    }

    /// Stops an unfinished sign-in and gives the status.
    pub async fn cancel_sign_in(&self) -> Value {
        self.inner.lock().sign_in = SignIn::of("idle");
        self.kill_child();
        self.status(false).await
    }

    /// The host stops: the sign-in ends with it.
    pub fn stop(&self) {
        self.kill_child();
    }
}

/// How a sign-in that did not finish is told: the last two lines `gh` printed, or its exit code.
fn ended_message(combined: &str, exit_code: Option<i32>) -> String {
    let lines: Vec<&str> = combined.split('\n').map(|line| js::trim(line.strip_suffix('\r').unwrap_or(line))).filter(|line| !line.is_empty()).collect();
    let detail = lines[lines.len().saturating_sub(2)..].join(" ");
    if !detail.is_empty() {
        return detail;
    }
    format!("GitHub sign-in ended (code {}).", exit_code.map_or_else(|| "unknown".to_owned(), |code| code.to_string()))
}

impl RepoCatalog for GithubAuth {
    fn list_repo_labels(&self, repo: &str) -> BoxFuture<std::result::Result<Vec<String>, OutputError>> {
        // `gh` is read through the same runner, so a stand-in answers here too.
        let (gh, env, repo) = (self.gh.clone(), self.env.clone(), repo.to_owned());
        Box::pin(async move {
            let auth = GithubAuth::with_env(gh, env);
            Ok(auth.list_repo_labels(&repo).await.iter().map(trimmed_text).collect())
        })
    }

    fn list_repo_assignees(&self, repo: &str) -> BoxFuture<std::result::Result<Vec<String>, OutputError>> {
        let (gh, env, repo) = (self.gh.clone(), self.env.clone(), repo.to_owned());
        Box::pin(async move {
            let auth = GithubAuth::with_env(gh, env);
            Ok(auth.list_repo_assignees(&repo).await.iter().map(|item| crate::jsx::or_empty(item.at("login"))).collect())
        })
    }
}
