//! Where a marketplace and a plugin are read from, and how: a folder, a GitHub repository or an
//! address on the web. Fetching goes through the [`Fetch`] trait, so a test answers from memory.
//! It follows the middle part of `plugin-catalog.mjs` (`fetchBytes`, `githubTree`, `remoteSource`,
//! `normalizeGithubSource`, `readPluginSource`).

use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use async_trait::async_trait;
use bk_base::json::truthy;
use bk_base::{Error, Json, Result, Value, js};
use futures_util::StreamExt as _;
use regex::Regex;

use crate::plugin_files::{
    GithubRef, MAX_PLUGIN_BYTES, MAX_PLUGIN_FILES, extension_paths, github_api_commit_url, github_api_tree_url, github_raw_url, github_ref_from_url,
    is_github_repo, is_https_url, json_of, lstat, parse_plugin_files, read_local_file, read_local_files, real_path, resolve, safe_relative_path, source_repo,
};
use crate::reading::{FileEntry, Files};

/// How long an address is given to answer.
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);
/// What this program says it is to a server.
pub const USER_AGENT: &str = "Botkins-plugin-catalog/1.0";
/// The paths where a marketplace repository may keep its catalog, in the order tried.
pub const MARKETPLACE_PATHS: [&str; 5] =
    [".github/plugin/marketplace.json", ".plugin/marketplace.json", ".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json", "marketplace.json"];
/// What is said of an answer that is longer than it may be.
pub const TOO_LARGE: &str = "Remote plugin content exceeds the download limit.";

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

static SCHEME: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z][A-Za-z0-9+.-]*://"));
static REF_WORDS: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9._/-]+$"));
static COMMIT: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[a-f0-9]{40}$"));
static REPOSITORY_BY_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^/repos/[^/]+/[^/]+(/.*)$"));
static REPOSITORY_BY_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^/repositories/[0-9]+(/.*)$"));

/// What the server answered: no body is read for an answer that is not a success.
#[derive(Clone, Debug)]
pub struct Reply {
    pub status: u16,
    pub etag: Option<String>,
    /// The length the server announced, if it did.
    pub content_length: Option<f64>,
    /// Where a redirect points.
    pub location: Option<String>,
    pub body: Vec<u8>,
}

/// Reads an address. The one the program uses is [`HttpFetch`]; a test gives its own.
#[async_trait]
pub trait Fetch: Send + Sync {
    /// Asks for `url` (`accept_json`: a listing; else any bytes), with `If-None-Match` when `etag`
    /// is given. The body is not read when the status is not a success, and reading it stops with
    /// [`TOO_LARGE`] when it passes `limit`. A redirect is not followed: it is the answer. A server
    /// that does not answer in 30 seconds or cannot be reached is an error.
    async fn get(&self, url: &str, accept_json: bool, etag: Option<&str>, limit: u64) -> Result<Reply>;
}

/// The program's own way to read an address: HTTPS by `reqwest`, no redirects, 30 seconds.
pub struct HttpFetch {
    client: reqwest::Client,
}

impl HttpFetch {
    pub fn new() -> Result<Self> {
        let mut builder = reqwest::Client::builder();
        // Node reads no proxy unless it is told to (`NODE_USE_ENV_PROXY=1`); a trial uses that to keep a read from leaving this computer.
        if std::env::var("NODE_USE_ENV_PROXY").map_or(true, |value| value != "1") {
            builder = builder.no_proxy();
        }
        let client = builder
            .redirect(reqwest::redirect::Policy::none())
            .timeout(FETCH_TIMEOUT)
            .user_agent(USER_AGENT)
            .build()
            .map_err(|error| Error::system(error.to_string()))?;
        Ok(Self { client })
    }
}

#[async_trait]
impl Fetch for HttpFetch {
    async fn get(&self, url: &str, accept_json: bool, etag: Option<&str>, limit: u64) -> Result<Reply> {
        let failed =
            |error: reqwest::Error| if error.is_timeout() { Error::new("The operation was aborted due to timeout") } else { Error::new("fetch failed") };
        let mut request =
            self.client.get(url).header("Accept", if accept_json { "application/vnd.github+json, application/json" } else { "application/octet-stream" });
        if let Some(etag) = etag {
            request = request.header("If-None-Match", etag);
        }
        let response = request.send().await.map_err(failed)?;
        let status = response.status();
        let header = |name: &str| response.headers().get(name).and_then(|value| value.to_str().ok()).map(str::to_owned);
        let etag = header("etag");
        let content_length = header("content-length").and_then(|length| length.parse::<f64>().ok());
        let location = header("location");
        if !status.is_success() || content_length.is_some_and(|length| length > limit as f64) {
            return Ok(Reply { status: status.as_u16(), etag, content_length, location, body: Vec::new() });
        }
        let mut body = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(failed)?;
            if (body.len() + chunk.len()) as u64 > limit {
                return Err(Error::new(TOO_LARGE));
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Reply { status: status.as_u16(), etag, content_length, location, body })
    }
}

/// What a read of an address came to.
pub enum Fetched {
    /// The server said the copy with this etag is still current.
    NotModified {
        etag: Option<String>,
    },
    Bytes {
        bytes: Vec<u8>,
        etag: Option<String>,
    },
}

/// The status of an error made by a server's answer, if it was one.
pub fn http_status(error: &Error) -> Option<u16> {
    error.code().and_then(|code| code.parse().ok())
}

/// Where GitHub's API sends a request for a repository that was renamed or moved: the same path and
/// query under `/repositories/<id>`. Any other redirect is nothing, and is refused.
fn renamed_repo_url(url: &str, location: &str) -> Option<String> {
    let from = url::Url::parse(url).ok()?;
    let rest = REPOSITORY_BY_NAME.captures(from.path())?.get(1)?.as_str();
    if from.origin().ascii_serialization() != "https://api.github.com" || location.is_empty() {
        return None;
    }
    let to = from.join(location).ok()?;
    let found = REPOSITORY_BY_ID.captures(to.path())?.get(1)?.as_str();
    let same = to.origin() == from.origin()
        && to.username().is_empty()
        && to.password().is_none()
        && found == rest
        && to.query().unwrap_or_default() == from.query().unwrap_or_default();
    same.then(|| to.to_string())
}

/// Reads an address (HTTPS only), checks the answer and keeps to the limit.
pub async fn fetch_bytes(fetch: &dyn Fetch, url: &str, json: bool, etag: Option<&str>, limit: u64) -> Result<Fetched> {
    if !is_https_url(&Value::from(url)) {
        return Err(Error::new("Only HTTPS plugin sources are allowed."));
    }
    let request = async {
        let reply = fetch.get(url, json, etag, limit).await?;
        let moved = reply.location.as_deref().filter(|_| matches!(reply.status, 301 | 302 | 307 | 308));
        match moved.and_then(|location| renamed_repo_url(url, location)) {
            // Once only: a second redirect is not a success status, so it is refused below.
            Some(renamed) => fetch.get(&renamed, json, etag, limit).await,
            None => Ok(reply),
        }
    };
    // One wait for both requests.
    let reply = tokio::time::timeout(FETCH_TIMEOUT, request).await.map_err(|_| Error::new("The operation was aborted due to timeout"))??;
    if etag.is_some() && reply.status == 304 {
        return Ok(Fetched::NotModified { etag: reply.etag.filter(|etag| !etag.is_empty()).or_else(|| etag.map(str::to_owned)) });
    }
    if !(200..300).contains(&reply.status) {
        return Err(Error::coded(reply.status.to_string(), format!("Could not read {url} (HTTP {}).", reply.status)));
    }
    if reply.content_length.is_some_and(|length| length > limit as f64) || reply.body.len() as u64 > limit {
        return Err(Error::new(TOO_LARGE));
    }
    Ok(Fetched::Bytes { bytes: reply.body, etag: reply.etag.filter(|etag| !etag.is_empty()) })
}

/// The bytes at an address.
pub async fn fetch_plain(fetch: &dyn Fetch, url: &str, limit: u64) -> Result<Vec<u8>> {
    match fetch_bytes(fetch, url, false, None, limit).await? {
        Fetched::Bytes { bytes, .. } => Ok(bytes),
        Fetched::NotModified { .. } => Ok(Vec::new()),
    }
}

/// A listing at an address, as JSON.
pub async fn fetch_json(fetch: &dyn Fetch, url: &str) -> Result<Value> {
    match fetch_bytes(fetch, url, true, None, MAX_PLUGIN_BYTES).await? {
        Fetched::Bytes { bytes, .. } => json_of(&bytes, url),
        Fetched::NotModified { .. } => json_of(&[], url),
    }
}

/// What a conditional read of a listing came to: `(value, etag)`, or nothing as the value when it has not changed.
pub async fn fetch_json_conditional(fetch: &dyn Fetch, url: &str, etag: Option<&str>) -> Result<(Option<Value>, Option<String>)> {
    match fetch_bytes(fetch, url, true, etag, MAX_PLUGIN_BYTES).await? {
        Fetched::NotModified { etag } => Ok((None, etag)),
        Fetched::Bytes { bytes, etag } => Ok((Some(json_of(&bytes, url)?), etag)),
    }
}

/// Where a marketplace's catalog is read from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Origin {
    Github { repo: String, git_ref: String, path: Option<String>, url: Option<String> },
    Url { url: String },
    Local { root: PathBuf, path: String },
}

/// Where a plugin is read from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Source {
    Github { repo: String, git_ref: String, path: String },
    Url { url: String },
    Local { path: PathBuf },
}

fn valid_ref(git_ref: &str) -> bool {
    REF_WORDS.is_match(git_ref) && !git_ref.contains("..")
}

/// What a marketplace's `source` text names: an address, `owner/repo` with a `#ref`, or a folder of this computer.
pub fn marketplace_source(source: &Value) -> Result<Origin> {
    let source = {
        let text = source.as_str().filter(|text| !js::trim(text).is_empty() && !text.contains('\0') && js::len(text) <= 300);
        match text {
            Some(text) => text.to_owned(),
            None => return Err(Error::new("Marketplace source must be a non-empty string of at most 300 characters.")),
        }
    };
    if SCHEME.is_match(&source) && !is_https_url(&Value::from(source.as_str())) {
        return Err(Error::new("Marketplace sources must use HTTPS."));
    }
    if is_https_url(&Value::from(source.as_str())) {
        return Ok(match github_ref_from_url(&source)? {
            Some(GithubRef { repo, git_ref, path }) if !path.is_empty() => Origin::Github { repo, git_ref, path: Some(path), url: Some(source) },
            Some(GithubRef { repo, git_ref, .. }) => Origin::Github { repo, git_ref, path: None, url: None },
            None => Origin::Url { url: source },
        });
    }
    let mut pieces = source.split('#');
    let (repo, git_ref) = (pieces.next().unwrap_or_default(), pieces.next());
    if is_github_repo(&Value::from(repo)) {
        let selected = git_ref.filter(|git_ref| !git_ref.is_empty()).unwrap_or("HEAD");
        if !valid_ref(selected) {
            return Err(Error::new("Marketplace GitHub ref is invalid."));
        }
        return Ok(Origin::Github { repo: repo.to_owned(), git_ref: selected.to_owned(), path: None, url: None });
    }
    if !Path::new(&source).has_root() {
        return Err(Error::new("Marketplace folders must use an absolute path."));
    }
    let input = PathBuf::from(resolve(&source));
    let info = lstat(&input)?;
    if info.file_type().is_symlink() || !info.is_dir() {
        return Err(Error::new("Marketplace folder must be a real directory."));
    }
    let real = real_path(&input)?;
    let mut found = None;
    for candidate in MARKETPLACE_PATHS {
        match read_local_file(&real, candidate) {
            Ok((name, _)) => {
                found = Some(name);
                break;
            }
            Err(error) => {
                let lower = error.message().to_lowercase();
                if !(lower.contains("enoent") || lower.contains("not found") || lower.contains("doesn't exist")) {
                    return Err(error);
                }
            }
        }
    }
    match found {
        Some(path) => Ok(Origin::Local { root: real, path }),
        None => Err(Error::new("Marketplace folder has no marketplace.json.")),
    }
}

/// A place in a catalog's own folder or repository, or an address next to a catalog on the web.
pub fn next_to_url(url: &str, path: &str) -> Result<String> {
    let mut base = url::Url::parse(url).map_err(|_| Error::new("Invalid URL"))?;
    let directory = base.path()[..base.path().rfind('/').map_or(0, |at| at + 1)].to_owned();
    base.set_path(&format!("{directory}{path}"));
    Ok(base.to_string())
}

/// What a plugin's `source` in a catalog names, in the catalog it is listed in.
pub fn normalize_source(source: &Value, catalog: &Origin) -> Result<Source> {
    // Codex writes a folder of the catalog's own repository as `{ source: "local", path }`.
    if source.text("source") == Some("local") {
        return normalize_source(source.at("path"), catalog);
    }
    if source.is_object() || source.is_array() {
        let Some(repo) = source_repo(source) else { return Err(Error::new("Plugin GitHub source must name a public owner/repo.")) };
        let git_ref = [source.at("sha"), source.at("ref")].into_iter().find(|candidate| truthy(candidate)).cloned().unwrap_or_else(|| Value::from("HEAD"));
        let Some(git_ref) = git_ref.as_str().filter(|git_ref| valid_ref(git_ref)) else { return Err(Error::new("Plugin GitHub ref is invalid.")) };
        let path = if truthy(source.at("path")) { safe_relative_path(source.at("path"), "plugin source")? } else { String::new() };
        return Ok(Source::Github { repo, git_ref: git_ref.to_owned(), path });
    }
    let Some(text) = source.as_str() else { return Err(Error::new("Plugin source must be a path, URL, or GitHub source.")) };
    if SCHEME.is_match(text) && !is_https_url(source) {
        return Err(Error::new("Plugin sources must use HTTPS."));
    }
    if is_https_url(source) {
        return Ok(match github_ref_from_url(text)? {
            Some(github) => {
                let path = if github.path.is_empty() { String::new() } else { safe_relative_path(&Value::from(github.path.as_str()), "plugin source")? };
                Source::Github { repo: github.repo, git_ref: github.git_ref, path }
            }
            None => Source::Url { url: text.to_owned() },
        });
    }
    // Marketplace entries normally use a path in the catalog repository. A shorthand GitHub ref is
    // unambiguous only when it includes #ref; treating every owner/repo-shaped path as a
    // repository would misread common paths such as `plugins/memory`.
    if text.contains('#') {
        let mut pieces = text.split('#');
        let (repo, git_ref) = (pieces.next().unwrap_or_default(), pieces.next().unwrap_or_default());
        if is_github_repo(&Value::from(repo)) {
            return Ok(Source::Github {
                repo: repo.to_owned(),
                git_ref: if git_ref.is_empty() { "HEAD".to_owned() } else { git_ref.to_owned() },
                path: String::new(),
            });
        }
    }
    let path = safe_relative_path(source, "plugin source")?;
    Ok(match catalog {
        Origin::Github { repo, git_ref, .. } => Source::Github { repo: repo.clone(), git_ref: git_ref.clone(), path },
        Origin::Local { root, .. } => Source::Local { path: PathBuf::from(resolve(&format!("{}/{path}", root.display()))) },
        Origin::Url { url } => Source::Url { url: next_to_url(url, &path)? },
    })
}

/// The files read from a source, with what is needed to read more of the same repository.
pub struct Loaded {
    pub root: Option<PathBuf>,
    pub files: Files,
    /// For a repository: where it was read, with the ref pinned to a commit.
    pub source: Option<GithubRef>,
    /// The repository's list of all its files.
    pub tree: Option<Value>,
}

/// A ref pinned to the commit it names: the same ref when it already is one.
pub async fn github_pinned(fetch: &dyn Fetch, repo: &str, git_ref: &str) -> Result<String> {
    if COMMIT.is_match(git_ref) {
        return Ok(git_ref.to_owned());
    }
    let commit = fetch_json(fetch, &github_api_commit_url(repo, git_ref)).await?;
    match commit.text("sha").filter(|sha| COMMIT.is_match(sha)) {
        Some(sha) => Ok(sha.to_owned()),
        None => Err(Error::new("GitHub did not return a commit for this ref.")),
    }
}

struct Extra {
    path: String,
    trailing: bool,
}

fn github_extension_matches(path: &str, candidate: &Extra, prefix: &str) -> bool {
    let mut names = vec![candidate.path.clone()];
    // The current awesome-copilot tree uses .agent.md while older manifests declare the same file as
    // .md. Accept that published spelling without inventing or renaming any bytes.
    if candidate.path.starts_with("agents/") && candidate.path.ends_with(".md") {
        names.push(format!("{}.agent.md", &candidate.path[..candidate.path.len() - 3]));
    }
    names.iter().any(|name| {
        path == name
            || (candidate.trailing && path.starts_with(&format!("{name}/")))
            || (!prefix.is_empty()
                && (path == format!("{}/{name}", &prefix[..prefix.len() - 1]) || (candidate.trailing && path.starts_with(&format!("{prefix}{name}/")))))
    })
}

/// `Number.parseInt(text, 8)`, as a whole number or 0.
fn octal(text: &str) -> u32 {
    let digits: String = js::trim_start(text).chars().take_while(|c| ('0'..='7').contains(c)).collect();
    u32::from_str_radix(&digits, 8).unwrap_or(0)
}

/// The files of a plugin in a repository: its folder of the list of files of the commit, and each file read.
pub async fn github_tree(
    fetch: &dyn Fetch,
    repo: &str,
    git_ref: &str,
    path: &str,
    extra_paths: &[String],
    tree_override: Option<&Value>,
    include_base: bool,
) -> Result<Loaded> {
    let pinned = github_pinned(fetch, repo, git_ref).await?;
    let tree = match tree_override {
        Some(tree) => tree.clone(),
        None => fetch_json(fetch, &github_api_tree_url(repo, &pinned)).await?,
    };
    if !tree.at("tree").is_array() || truthy(tree.at("truncated")) {
        return Err(Error::new("The GitHub plugin tree is unavailable or too large."));
    }
    let prefix = if path.is_empty() { String::new() } else { format!("{}/", safe_relative_path(&Value::from(path), "plugin source")?) };
    let mut extras = Vec::new();
    for raw in extra_paths {
        let trailing = raw.ends_with('/');
        let cleaned = safe_relative_path(&Value::from(raw.strip_prefix("./").unwrap_or(raw)), "plugin extension path")?;
        extras.push(Extra { path: cleaned.strip_suffix('/').unwrap_or(&cleaned).to_owned(), trailing });
    }
    struct Row {
        path: String,
        mode: u32,
        url: String,
    }
    let mut rows: Vec<Row> = Vec::new();
    for item in tree.list("tree") {
        let kind = item.text("type");
        if !matches!(kind, Some("blob" | "commit" | "tree" | "symlink")) {
            continue;
        }
        let item_path = if truthy(item.at("path")) { js::string(item.at("path")) } else { String::new() };
        if item_path.is_empty() {
            continue;
        }
        let relative: String = if include_base && (prefix.is_empty() || item_path.starts_with(&prefix)) {
            if prefix.is_empty() { item_path.clone() } else { js::slice(&item_path, js::len(&prefix), js::len(&item_path)).to_owned() }
        } else {
            let Some(_) = extras.iter().find(|candidate| github_extension_matches(&item_path, candidate, &prefix)) else { continue };
            if !prefix.is_empty() && item_path.starts_with(&format!("{}/", &prefix[..prefix.len() - 1])) {
                js::slice(&item_path, js::len(&prefix), js::len(&item_path)).to_owned()
            } else {
                item_path.clone()
            }
        };
        if kind == Some("symlink") || item.at("mode").as_str() == Some("120000") {
            return Err(Error::new(format!("Plugin source contains a symlink: {item_path}")));
        }
        if kind != Some("blob") {
            continue;
        }
        if relative.is_empty() || relative.contains("..") {
            return Err(Error::new("GitHub plugin tree contains an unsafe path."));
        }
        let mode = if truthy(item.at("mode")) { octal(&js::string(item.at("mode"))) } else { octal("100644") };
        rows.push(Row { path: relative, mode, url: github_raw_url(repo, &pinned, &item_path) });
    }
    if rows.is_empty() {
        return Err(Error::new("The GitHub plugin source folder is empty."));
    }
    if rows.len() > MAX_PLUGIN_FILES {
        return Err(Error::new(format!("Plugin has more than {MAX_PLUGIN_FILES} files.")));
    }
    let mut files = Files::new();
    let mut total: u64 = 0;
    // Fetch in small batches, which avoids opening hundreds of sockets at once.
    for batch in rows.chunks(8) {
        let fetched = futures_util::future::try_join_all(batch.iter().map(|row| fetch_plain(fetch, &row.url, MAX_PLUGIN_BYTES))).await?;
        for (row, bytes) in batch.iter().zip(fetched) {
            total += bytes.len() as u64;
            if total > MAX_PLUGIN_BYTES {
                return Err(Error::new(format!("Plugin is larger than {MAX_PLUGIN_BYTES} bytes.")));
            }
            files.insert(row.path.clone(), FileEntry { bytes, mode: row.mode & 0o777 });
        }
    }
    Ok(Loaded { root: None, files, source: Some(GithubRef { repo: repo.to_owned(), git_ref: pinned, path: path.to_owned() }), tree: Some(tree) })
}

/// The files of a source.
pub async fn remote_source(fetch: &dyn Fetch, source: &Source, extra_paths: &[String], tree_override: Option<&Value>, include_base: bool) -> Result<Loaded> {
    match source {
        Source::Local { path } => {
            // The stored root is canonical. Recheck it on every preview and install, since a folder or
            // any ancestor may have been replaced by a link since selection.
            if real_path(path)? != *path {
                return Err(Error::new("Plugin source contains a symlink."));
            }
            let local = read_local_files(path, false)?;
            Ok(Loaded { root: Some(local.root), files: local.files, source: None, tree: None })
        }
        Source::Github { repo, git_ref, path } => github_tree(fetch, repo, git_ref, path, extra_paths, tree_override, include_base).await,
        Source::Url { url } => {
            // A generic HTTPS source is useful for a manifest-only URL, but it cannot safely provide a
            // directory listing. Support a manifest at the URL and fail with a useful message if it
            // does not include all component files.
            let bytes = fetch_plain(fetch, url, MAX_PLUGIN_BYTES).await?;
            let without_query = url.split('?').next().unwrap_or_default().split('#').next().unwrap_or_default();
            let name = if without_query.ends_with('/') { "plugin.json" } else { without_query.rsplit('/').next().unwrap_or_default() };
            let mut files = Files::new();
            files.insert(if name.is_empty() { "plugin.json" } else { name }, FileEntry { bytes, mode: 0o644 });
            Ok(Loaded { root: None, files, source: None, tree: None })
        }
    }
}

/// A plugin read from its source and checked.
pub struct Read {
    pub loaded: Loaded,
    pub parsed: Value,
}

/// Reads a plugin from its source. A repository's plugin may name more files (its manifest's
/// `extensions`); those are read too, from the same commit, and the plugin is checked again.
pub async fn read_plugin_source(fetch: &dyn Fetch, source: &Source) -> Result<Read> {
    let mut loaded = remote_source(fetch, source, &[], None, true).await?;
    let root = loaded.root.as_ref().map(|root| root.to_string_lossy().into_owned());
    let mut parsed = parse_plugin_files(&loaded.files, root.as_deref())?;
    if matches!(source, Source::Github { .. }) && loaded.source.is_some() {
        let (requested, _) = extension_paths(parsed.at("manifest"));
        if !requested.is_empty() {
            let pinned = loaded.source.clone().unwrap_or(GithubRef { repo: String::new(), git_ref: String::new(), path: String::new() });
            let extra = github_tree(fetch, &pinned.repo, &pinned.git_ref, &pinned.path, &requested, loaded.tree.as_ref(), false).await?;
            for (name, entry) in extra.files.iter() {
                loaded.files.insert(name.clone(), entry.clone());
            }
            if loaded.files.len() > MAX_PLUGIN_FILES {
                return Err(Error::new(format!("Plugin has more than {MAX_PLUGIN_FILES} files.")));
            }
            if loaded.files.total_bytes() as u64 > MAX_PLUGIN_BYTES {
                return Err(Error::new(format!("Plugin is larger than {MAX_PLUGIN_BYTES} bytes.")));
            }
            parsed = parse_plugin_files(&loaded.files, root.as_deref())?;
        }
    }
    Ok(Read { loaded, parsed })
}
