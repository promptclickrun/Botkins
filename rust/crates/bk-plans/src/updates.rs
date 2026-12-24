//! Which copy of a provider's command-line tool is in use, what its newest version is, and how to
//! update that copy. Follows `desktop/desktop/providers/cli-updates.mjs`.
//!
//! This file holds the parts that decide things and ask nothing of the provider: finding out how a
//! binary was installed ([`detect_binary_copy`]), the channel a newest version is read from
//! ([`Channel`], [`fetch_latest_version`]) and the way to update ([`build_update_plan`]). What keeps
//! a job running is in [`crate::jobs`].
//!
//! Left out on purpose: the "managed" runtime of the JavaScript host (GitHub's SDK kept in the
//! data folder, with its stable/prerelease channels). The Rust host has no SDK to update.

use std::{future::Future, path::Path, pin::Pin, time::Duration};

use bk_base::{Json, Value, json};
use regex::Regex;

use crate::versions::parse_version;

/// How long a looked-up newest version is kept before it is looked up again.
pub const CLI_UPDATE_FRESH_MS: i64 = 12 * 60 * 60 * 1000;
/// How long a look-up of the newest version may take.
pub const FETCH_TIMEOUT: Duration = Duration::from_secs(8);
/// How long an installation may take.
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const DEFAULT_NPM_REGISTRY: &str = "https://registry.npmjs.org";

/// What a binary's folder says of how it was installed.
#[derive(Clone, Debug, PartialEq)]
pub struct Copy {
    pub binary_path: Option<String>,
    pub real_path: Option<String>,
    /// `bundled`, `homebrew`, `npm`, `native` or `unknown`.
    pub binary_source: &'static str,
    pub npm_prefix: Option<String>,
    pub npm_package: Option<String>,
    pub homebrew_formula: Option<String>,
    pub package_version: String,
}

impl Copy {
    fn of(binary: Option<&str>, real: Option<&str>, source: &'static str) -> Self {
        Self {
            binary_path: binary.map(str::to_owned),
            real_path: real.map(str::to_owned),
            binary_source: source,
            npm_prefix: None,
            npm_package: None,
            homebrew_formula: None,
            package_version: String::new(),
        }
    }

    /// The copy as the golden vectors and the JavaScript write it.
    pub fn to_json(&self) -> Value {
        json!({
            "binaryPath": self.binary_path,
            "realPath": self.real_path,
            "binarySource": self.binary_source,
            "npmPrefix": self.npm_prefix,
            "npmPackage": self.npm_package,
            "homebrewFormula": self.homebrew_formula,
            "packageVersion": self.package_version,
        })
    }
}

/// The files `detect_binary_copy` looks at, so a test can give it a made-up computer.
pub trait Files: Send + Sync {
    fn real_path(&self, file: &str) -> Option<String>;
    fn exists(&self, file: &str) -> bool;
    fn read(&self, file: &str) -> Option<String>;
}

/// The computer's own files.
pub struct Disk;

impl Files for Disk {
    fn real_path(&self, file: &str) -> Option<String> {
        bk_base::os::realpath(file).ok().map(|path| crate::cli::path_of(&path))
    }
    fn exists(&self, file: &str) -> bool {
        Path::new(file).exists()
    }
    fn read(&self, file: &str) -> Option<String> {
        std::fs::read_to_string(file).ok()
    }
}

fn parent_dir(file: &str) -> String {
    match file.rfind(['/', '\\']) {
        Some(0) => file[..1].to_owned(),
        Some(index) => file[..index].to_owned(),
        None => String::new(),
    }
}

fn join_like(base: &str, parts: &[&str]) -> String {
    let separator = if base.contains('\\') && !base.contains('/') { "\\" } else { "/" };
    let mut all = vec![base.trim_end_matches(['/', '\\']).to_owned()];
    for part in parts {
        all.extend(part.split(['/', '\\']).filter(|piece| !piece.is_empty()).map(str::to_owned));
    }
    all.join(separator)
}

/// The package a `package.json` names, and its version.
fn package_of(files: &dyn Files, file: &str, name: &mut String, version: &mut String) {
    let Some(text) = files.read(file) else { return };
    let Ok(package) = serde_json::from_str::<Value>(&text) else { return };
    if let Some(found) = package.text("name").map(bk_base::js::trim).filter(|found| !found.is_empty()) {
        *name = found.to_owned();
    }
    if let Some(found) = package.text("version") {
        *version = parse_version(found);
    }
}

/// How the binary was installed, from where it is: an npm prefix and package, a Homebrew formula,
/// a native binary, or a copy bundled with an app. `bundled` says the caller knows it is one.
pub fn detect_binary_copy(binary: Option<&str>, bundled: bool, declared_package: &str, files: &dyn Files) -> Copy {
    if bundled {
        let binary = binary.filter(|binary| !binary.is_empty());
        return Copy::of(binary, binary, "bundled");
    }
    let Some(binary) = binary.filter(|binary| !binary.is_empty()) else {
        return Copy::of(None, None, "unknown");
    };
    let real = files.real_path(binary).unwrap_or_else(|| binary.to_owned());
    let in_app = Regex::new(r"(?i)(?:\.app[/\\]Contents|[/\\]resources|[/\\]node_modules[/\\]@anthropic-ai[/\\]claude-agent-sdk[^/\\]*|[/\\]WindowsApps)[/\\]")
        .expect("a fixed pattern");
    if [binary, real.as_str()].iter().any(|file| in_app.is_match(file)) {
        return Copy::of(Some(binary), Some(&real), "bundled");
    }
    // Homebrew's Cellar comes before node_modules: some formulas bundle their own.
    if let Some(found) = Regex::new(r"[/\\]Cellar[/\\]([^/\\]+)[/\\]").expect("a fixed pattern").captures(&real) {
        let mut copy = Copy::of(Some(binary), Some(&real), "homebrew");
        copy.homebrew_formula = Some(found[1].to_owned());
        return copy;
    }
    // <prefix>/lib/node_modules/<pkg>/… or <prefix>/node_modules/<pkg>/…
    let global = Regex::new(r"^(.*)[/\\]lib[/\\]node_modules[/\\]((?:@[^/\\]+[/\\])?[^/\\]+)(?:[/\\]|$)").expect("a fixed pattern");
    let local = Regex::new(r"^(.*)[/\\]node_modules[/\\]((?:@[^/\\]+[/\\])?[^/\\]+)(?:[/\\]|$)").expect("a fixed pattern");
    if let Some(found) = global.captures(&real).or_else(|| local.captures(&real)) {
        let mut copy = Copy::of(Some(binary), Some(&real), "npm");
        let prefix = &found[1];
        copy.npm_prefix = Some(if prefix.is_empty() { "/".to_owned() } else { prefix.to_owned() });
        let mut package = found[2].replace('\\', "/");
        let whole = found.get(0).map_or(0, |whole| whole.end());
        let base = real[..whole].trim_end_matches(['/', '\\']).to_owned();
        let manifest = join_like(&base, &["package.json"]);
        let mut version = String::new();
        if files.exists(&manifest) {
            package_of(files, &manifest, &mut package, &mut version);
        }
        copy.npm_package = Some(package);
        copy.package_version = version;
        return copy;
    }
    // Windows npm shims (<prefix>\codex.cmd) sit beside <prefix>\node_modules\<pkg>\package.json.
    let folder = parent_dir(&real);
    if !folder.is_empty() && Regex::new(r"(?i)\.(?:cmd|ps1|bat)$").expect("a fixed pattern").is_match(&real) {
        let mut named = String::new();
        if files.exists(&real)
            && let Some(text) = files.read(&real)
            && let Some(found) = Regex::new(r#"(?i)node_modules[/\\]((?:@[^/\\\s"']+[/\\])?[^/\\\s"']+)[/\\]"#).expect("a fixed pattern").captures(&text)
        {
            named = found[1].replace('\\', "/");
        }
        let candidate = if named.is_empty() { bk_base::js::trim(declared_package).to_owned() } else { named };
        if !candidate.is_empty() {
            let manifest = join_like(&folder, &["node_modules", &candidate, "package.json"]);
            if files.exists(&manifest) {
                let mut copy = Copy::of(Some(binary), Some(&real), "npm");
                let mut package = candidate;
                let mut version = String::new();
                package_of(files, &manifest, &mut package, &mut version);
                copy.npm_prefix = Some(folder);
                copy.npm_package = Some(package);
                copy.package_version = version;
                return copy;
            }
        }
    }
    Copy::of(Some(binary), Some(&real), "native")
}

/// Where a tool's newest version is announced.
#[derive(Clone, Debug, PartialEq)]
pub enum Channel {
    /// An npm package's `latest` tag.
    Npm { package: String, registry: Option<String> },
    /// A GitHub project's latest release.
    GithubRelease { repo: String },
    /// A page with the version as its text.
    Text { url: String },
}

impl Channel {
    /// A channel from the form providers declare it in, or none when it names nothing usable.
    pub fn from_json(value: &Value) -> Option<Self> {
        match value.text("kind")? {
            "npm" => Some(Self::Npm { package: value.filled("package")?.to_owned(), registry: value.filled("registry").map(str::to_owned) }),
            "github-release" => Some(Self::GithubRelease { repo: value.filled("repo")?.to_owned() }),
            "text" => Some(Self::Text { url: value.filled("url")?.to_owned() }),
            _ => None,
        }
    }

    /// The key a looked-up version is kept under, in `provider-cli-updates.json`.
    pub fn key(&self) -> String {
        match self {
            Self::Npm { package, registry } => format!("npm:{}:{}", registry.as_deref().unwrap_or(DEFAULT_NPM_REGISTRY), package),
            Self::GithubRelease { repo } => format!("github:{repo}"),
            Self::Text { url } => format!("text:{url}"),
        }
    }
}

/// What a web request answered.
pub struct Fetched {
    pub ok: bool,
    /// The `Location` header of a redirect that was not followed.
    pub location: Option<String>,
    pub body: String,
}

/// A request for [`Fetch`].
pub struct Ask<'a> {
    pub url: &'a str,
    pub accept: Option<&'a str>,
    pub user_agent: Option<&'a str>,
    /// Answer a redirect as it is instead of following it.
    pub manual: bool,
}

pub type Pending<'a> = Pin<Box<dyn Future<Output = Option<Fetched>> + Send + 'a>>;

/// How version look-ups reach the web. A failure to reach it is none, never an error: a check made
/// offline stays quiet.
pub trait Fetch: Send + Sync {
    fn get<'a>(&'a self, ask: Ask<'a>) -> Pending<'a>;
}

/// The web, through reqwest.
pub struct Web {
    follow: reqwest::Client,
    manual: reqwest::Client,
}

impl Web {
    pub fn new() -> Self {
        let build = |policy| reqwest::Client::builder().redirect(policy).timeout(FETCH_TIMEOUT).build().unwrap_or_default();
        Self { follow: build(reqwest::redirect::Policy::default()), manual: build(reqwest::redirect::Policy::none()) }
    }
}

impl Default for Web {
    fn default() -> Self {
        Self::new()
    }
}

impl Fetch for Web {
    fn get<'a>(&'a self, ask: Ask<'a>) -> Pending<'a> {
        Box::pin(async move {
            let client = if ask.manual { &self.manual } else { &self.follow };
            let mut request = client.get(ask.url);
            if let Some(accept) = ask.accept {
                request = request.header("accept", accept);
            }
            if let Some(agent) = ask.user_agent {
                request = request.header("user-agent", agent);
            }
            let answer = request.send().await.ok()?;
            let ok = answer.status().is_success();
            let location = answer.headers().get("location").and_then(|value| value.to_str().ok()).map(str::to_owned);
            let body = answer.text().await.unwrap_or_default();
            Some(Fetched { ok, location, body })
        })
    }
}

/// JavaScript's `a ?? b ?? c`: the first value that is there, as text ("" when it is not text).
fn first_present<'a>(values: impl IntoIterator<Item = &'a Value>) -> &'a str {
    values.into_iter().find(|value| !value.is_null()).and_then(Value::as_str).unwrap_or("")
}

/// The newest version a channel announces, as a plain version, or none when it can't be read.
pub async fn fetch_latest_version(channel: &Channel, web: &dyn Fetch) -> Option<String> {
    match channel {
        Channel::Npm { package, registry } => {
            let base = registry.as_deref().unwrap_or(DEFAULT_NPM_REGISTRY).trim_end_matches('/');
            let package = bk_base::js::trim(package);
            let encoded = match package.strip_prefix('@') {
                Some(rest) => format!("@{}", bk_base::js::encode_component(rest)),
                None => bk_base::js::encode_component(package),
            };
            let url = format!("{base}/-/package/{encoded}/dist-tags");
            let answer = web.get(Ask { url: &url, accept: Some("application/json"), user_agent: None, manual: false }).await?;
            if !answer.ok {
                return None;
            }
            let data: Value = serde_json::from_str(&answer.body).ok()?;
            let tag = first_present([data.at("latest"), data.at("dist-tags").at("latest"), data.at("version")]);
            Some(parse_version(tag))
        }
        Channel::GithubRelease { repo } => {
            let repo = bk_base::js::trim(repo).trim_matches('/');
            // GitHub's redirect first, so the unauthenticated API quota isn't spent.
            let url = format!("https://github.com/{repo}/releases/latest");
            if let Some(answer) = web.get(Ask { url: &url, accept: None, user_agent: None, manual: true }).await
                && let Some(location) = answer.location
                && let Some(tag) = Regex::new(r"/releases/tag/([^/?#]+)").expect("a fixed pattern").captures(&location)
            {
                let parsed = parse_version(&bk_base::js::decode_component(&tag[1]).unwrap_or_default());
                if !parsed.is_empty() {
                    return Some(parsed);
                }
            }
            let url = format!("https://api.github.com/repos/{repo}/releases/latest");
            let answer = web.get(Ask { url: &url, accept: Some("application/vnd.github+json"), user_agent: Some("Botkins"), manual: false }).await?;
            if !answer.ok {
                return None;
            }
            let data: Value = serde_json::from_str(&answer.body).ok()?;
            let name = first_present([data.at("tag_name"), data.at("name")]);
            Some(parse_version(name))
        }
        Channel::Text { url } => {
            let answer = web.get(Ask { url: bk_base::js::trim(url), accept: None, user_agent: None, manual: false }).await?;
            answer.ok.then(|| parse_version(&answer.body))
        }
    }
}

/// The npm package an `npm install -g <package>` command installs, without its version.
pub fn npm_package_from_command(command: &str) -> String {
    let Some(found) = Regex::new(r"^\s*npm\s+(?:i|install)\s+(?:-g|--global)\s+([^\s;|&]+)\s*$").expect("a fixed pattern").captures(bk_base::js::trim(command))
    else {
        return String::new();
    };
    let spec = found[1].trim_matches(['\'', '"']);
    match spec.rfind('@') {
        Some(at) if at > 0 => spec[..at].to_owned(),
        _ => spec.to_owned(),
    }
}

/// What a provider says of how its tool is installed and updated.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Install {
    /// The command that installs it, shown to the person.
    pub command: Option<String>,
    /// A page about installing it.
    pub url: Option<String>,
    pub npm_package: Option<String>,
    /// Arguments with which the tool updates itself.
    pub self_update_args: Vec<String>,
    pub channel: Option<Channel>,
}

/// How to update the copy in use.
#[derive(Clone, Debug, PartialEq)]
pub enum UpdatePlan {
    Npm { prefix: String, package: String },
    Homebrew { formula: String },
    SelfUpdate { file: String, args: Vec<String> },
    Cannot { reason: String },
}

impl UpdatePlan {
    pub fn can_update(&self) -> bool {
        !matches!(self, Self::Cannot { .. })
    }

    /// What the person is told will run.
    pub fn command(&self) -> Option<String> {
        match self {
            Self::Npm { prefix, package } => Some(format!("npm install -g --prefix {prefix} {package}@latest")),
            Self::Homebrew { formula } => Some(format!("brew upgrade {formula}")),
            Self::SelfUpdate { file, args } => Some(std::iter::once(file.as_str()).chain(args.iter().map(String::as_str)).collect::<Vec<_>>().join(" ")),
            Self::Cannot { .. } => None,
        }
    }

    pub fn reason(&self) -> Option<&str> {
        match self {
            Self::Cannot { reason } => Some(reason),
            _ => None,
        }
    }

    /// `{ canUpdate, kind?, … }` as the JavaScript writes it.
    pub fn to_json(&self) -> Value {
        match self {
            Self::Npm { prefix, package } => json!({ "canUpdate": true, "kind": "npm", "prefix": prefix, "package": package, "command": self.command() }),
            Self::Homebrew { formula } => json!({ "canUpdate": true, "kind": "homebrew", "formula": formula, "command": self.command() }),
            Self::SelfUpdate { file, args } => json!({ "canUpdate": true, "kind": "self", "file": file, "args": args, "command": self.command() }),
            Self::Cannot { reason } => json!({ "canUpdate": false, "reason": reason }),
        }
    }
}

/// How to update the copy actually in use, from how it was installed and what its provider says.
pub fn build_update_plan(copy: &Copy, install: Option<&Install>) -> UpdatePlan {
    let declared = install
        .map(|install| {
            install
                .npm_package
                .clone()
                .filter(|package| !package.is_empty())
                .or_else(|| install.command.as_deref().map(npm_package_from_command).filter(|package| !package.is_empty()))
                .or_else(|| match &install.channel {
                    Some(Channel::Npm { package, .. }) => Some(package.clone()),
                    _ => None,
                })
                .unwrap_or_default()
        })
        .unwrap_or_default();
    let cannot = |reason: &str| UpdatePlan::Cannot { reason: reason.to_owned() };
    if copy.binary_source == "bundled" {
        return cannot(if copy.binary_path.as_ref().is_some_and(|file| !file.is_empty()) {
            "Update the app that includes this command."
        } else {
            "Bundled with Botkins. Update Botkins to update this runtime."
        });
    }
    if copy.binary_source == "npm"
        && let Some(prefix) = copy.npm_prefix.as_ref().filter(|prefix| !prefix.is_empty())
        && let Some(package) =
            copy.npm_package.clone().filter(|package| !package.is_empty()).or_else(|| Some(declared.clone()).filter(|package| !package.is_empty()))
    {
        let valid = Regex::new(r"(?i)^(?:@[a-z0-9][A-Za-z0-9_.-]*/)?[a-z0-9][A-Za-z0-9_.-]*$").expect("a fixed pattern").is_match(&package);
        if !valid || (!declared.is_empty() && package != declared) {
            return cannot("This copy uses a different package. Update it with its original installer.");
        }
        return UpdatePlan::Npm { prefix: prefix.clone(), package };
    }
    if copy.binary_source == "homebrew"
        && let Some(formula) = copy.homebrew_formula.as_ref().filter(|formula| !formula.is_empty())
        && Regex::new(r"(?i)^[a-z0-9][a-z0-9_.@+-]*$").expect("a fixed pattern").is_match(formula)
    {
        return UpdatePlan::Homebrew { formula: formula.clone() };
    }
    if copy.binary_source == "native"
        && let Some(file) = copy.binary_path.as_ref().filter(|file| !file.is_empty())
        && let Some(install) = install
        && !install.self_update_args.is_empty()
    {
        return UpdatePlan::SelfUpdate { file: file.clone(), args: install.self_update_args.clone() };
    }
    // Running the install command here could put a second copy in another prefix.
    cannot("Update this copy with its original installer.")
}

/// A failed update, in a sentence a person can act on.
pub fn plain_update_error(provider: &str, target: &str, error: &str) -> String {
    let raw = bk_base::js::trim(error);
    let has = |pattern: &str| Regex::new(pattern).expect("a fixed pattern").is_match(raw);
    if has(r"(?i)EACCES|EPERM|permission denied") {
        let at = if target.is_empty() { String::new() } else { format!(" at {target}") };
        return format!("Couldn't update {provider}{at}: permission denied. Update it in a terminal with the right permissions, or install a user copy.");
    }
    if has("ENOENT") && has(r"(?i)(?-u:\b)npm(?-u:\b)") {
        return format!("Couldn't update {provider}: npm isn't installed on this computer.");
    }
    if has("ENOENT") && has(r"(?i)(?-u:\b)brew(?-u:\b)") {
        return format!("Couldn't update {provider}: Homebrew isn't installed on this computer.");
    }
    if has(r"(?i)ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network|fetch failed") {
        return format!("Couldn't update {provider}: this computer couldn't reach the update server.");
    }
    if raw.is_empty() { format!("Couldn't update {provider}.") } else { format!("Couldn't update {provider}: {}", bk_base::js::head(raw, 300)) }
}
