//! Finding the latest release of Botkins, which follows `latestRelease` of updates.mjs.
//!
//! GitHub's API names a release and every file in it in one answer, but it answers an address that
//! is not signed in only 60 times an hour, so a computer can be refused through no fault of its
//! own. The release page has no such limit: `/releases/latest` leads to the latest stable release,
//! and what that release holds is in its own `SHA256SUMS`. That is the way taken first, and the
//! API the second. An explicitly authenticated caller asks the API first.
//!
//! Each way either answers or says why not. An answer is never made out of a failure: a list that
//! did not come is not an empty list, and a file that could not be asked about is not a file that
//! isn't there. Only GitHub saying 404 means "not there".

use std::time::Duration;

use bk_base::{Json, Value, js};
use regex::Regex;

use crate::{
    version::Version,
    web::{Web, WebRequest, WebResponse},
};

pub const RELEASE_PAGE: &str = "https://github.com/promptclickrun/Botkins/releases/latest";
/// The project's own page, which every address here starts with.
pub(crate) const REPO_PAGE: &str = "https://github.com/promptclickrun/Botkins";
/// The project's releases in GitHub's API.
pub(crate) const API_RELEASES: &str = "https://api.github.com/repos/promptclickrun/Botkins/releases";
const API: &str = "https://api.github.com/repos/promptclickrun/Botkins/releases/latest";
pub(crate) const ASK_TIMEOUT: Duration = Duration::from_secs(20);

/// The latest stable release: its version and the names of the files it holds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Release {
    pub version: String,
    pub assets: Vec<String>,
}

/// A way that did not answer: the reason as a clause that fits after "GitHub did not say which
/// release is the latest:".
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cause {
    pub clause: String,
}

impl Cause {
    pub(crate) fn new(clause: impl Into<String>) -> Self {
        Self { clause: clause.into() }
    }

    /// The sentence a person is told.
    pub fn message(&self) -> String {
        format!("GitHub did not say which release is the latest: {}. Try again later.", self.clause)
    }
}

pub(crate) async fn ask(web: &dyn Web, mut request: WebRequest) -> Result<WebResponse, Cause> {
    request.timeout = ASK_TIMEOUT;
    web.send(request).await.map_err(|code| Cause::new(format!("it could not be reached ({code})")))
}

/// The text of an error that JSON's reading raised, as `response.json()` words it (V8's wording
/// for the common kinds; a rarer kind is told as an unexpected token).
pub(crate) fn json_error(text: &str, error: &serde_json::Error) -> String {
    if error.is_eof() || text.trim_matches(|c: char| js::is_space(c)).is_empty() {
        return "Unexpected end of JSON input".into();
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let line = error.line().max(1);
    let before: usize = lines.iter().take(line - 1).map(|line| line.chars().count() + 1).sum();
    let column = lines.get(line - 1).map_or(0, |held| held.char_indices().take_while(|(at, _)| *at < error.column().saturating_sub(1)).count());
    let at = before + column;
    let chars: Vec<char> = text.chars().collect();
    if error.to_string().starts_with("trailing characters") {
        return format!("Unexpected non-whitespace character after JSON at position {at} (line {line} column {})", column + 1);
    }
    let Some(token) = chars.get(at) else { return "Unexpected end of JSON input".into() };
    if chars.len() < 21 {
        return format!("Unexpected token '{token}', \"{text}\" is not valid JSON");
    }
    let (from, to) = (at.saturating_sub(10), (at + 10).min(chars.len()));
    let shown: String = chars[from..to].iter().collect();
    format!("Unexpected token '{token}', {}\"{shown}\"{} is not valid JSON", if from > 0 { "..." } else { "" }, if to < chars.len() { "..." } else { "" })
}

async fn from_api(web: &dyn Web, token: Option<&str>) -> Result<Release, Cause> {
    let mut request = WebRequest::new("GET", API, ASK_TIMEOUT);
    request.headers.push(("Accept".into(), "application/vnd.github+json".into()));
    if let Some(token) = token {
        request.headers.push(("Authorization".into(), format!("Bearer {token}")));
    }
    let response = ask(web, request).await?;
    match response.status {
        403 | 429 => return Err(Cause::new("its API is not answering this address for now (it limits how often one address may ask)")),
        401 => return Err(Cause::new("its API did not accept the sign-in from GitHub CLI")),
        404 => return Err(Cause::new("its API names no published release of Botkins")),
        status if !response.ok() => return Err(Cause::new(format!("its API answered HTTP {status}"))),
        _ => {}
    }
    let text = String::from_utf8_lossy(&response.body).into_owned();
    let data: Value = serde_json::from_str(&text).map_err(|error| Cause::new(json_error(&text, &error)))?;
    if data.is_null() {
        return Err(Cause::new("Cannot read properties of null (reading 'tag_name')"));
    }
    let version = data.at("tag_name").as_str().and_then(Version::valid);
    let stable = version.as_deref().and_then(|version| Version::parse(version).ok()).is_some_and(|version| !version.is_prerelease());
    let Some(version) = version.filter(|_| stable && !bk_base::json::truthy(data.at("draft")) && !bk_base::json::truthy(data.at("prerelease"))) else {
        return Err(Cause::new("the latest release has no stable desktop version"));
    };
    let assets = data.list("assets").iter().filter_map(|asset| asset.at("name").as_str().map(str::to_owned)).collect();
    Ok(Release { version, assets })
}

/// The address a release's files are downloaded from.
fn download_base(version: &str) -> String {
    format!("{REPO_PAGE}/releases/download/v{version}/")
}

/// What a release holds, without the API: the files its `SHA256SUMS` lists, and of `others` the
/// ones that are there. `list_optional`: a release with no list is still asked about its files.
pub(crate) async fn release_files(web: &dyn Web, version: &str, others: &[String], list_optional: bool) -> Result<Vec<String>, Cause> {
    let base = download_base(version);
    let sums = ask(web, WebRequest::new("GET", format!("{base}SHA256SUMS"), ASK_TIMEOUT)).await?;
    if !(sums.ok() || list_optional && sums.status == 404) {
        return Err(Cause::new(format!("the list of what Botkins {version} holds did not come (HTTP {})", sums.status)));
    }
    let line = Regex::new(r"^[a-f0-9]{64} [ *]([^\n\r\u{2028}\u{2029}]+)$").expect("a fixed pattern");
    let mut held: Vec<String> = if sums.ok() {
        String::from_utf8_lossy(&sums.body)
            .split('\n')
            .filter_map(|raw| line.captures(raw.strip_suffix('\r').unwrap_or(raw)).map(|found| found[1].to_owned()))
            .collect()
    } else {
        Vec::new()
    };
    let mut asked: Vec<&String> = Vec::new();
    for name in others {
        if !held.contains(name) && !asked.contains(&name) {
            asked.push(name);
        }
    }
    // A file that is there answers with a redirect to where it is kept; one that is not, with 404.
    // Any other answer says nothing about the file, so it is not taken for one.
    let mut there = Vec::new();
    for name in asked {
        let mut request = WebRequest::new("HEAD", format!("{base}{name}"), ASK_TIMEOUT);
        request.follow = false;
        let response = ask(web, request).await?;
        match response.status {
            404 => {}
            200..=399 => there.push(name.clone()),
            status => return Err(Cause::new(format!("it did not say whether Botkins {version} has {name} (HTTP {status})"))),
        }
    }
    if sums.ok() {
        held.push("SHA256SUMS".into());
    }
    held.extend(there);
    Ok(held)
}

/// The same without the API: the version from where `/releases/latest` leads, and the files from
/// the release's `SHA256SUMS`. The files the Mac app's own updater takes are not in that list, so
/// the Mac app has each asked for by name.
async fn from_page(web: &dyn Web, mac: bool) -> Result<Release, Cause> {
    let mut request = WebRequest::new("GET", RELEASE_PAGE, ASK_TIMEOUT);
    request.follow = false;
    let page = ask(web, request).await?;
    // Only the project's own address counts: a page somebody put in the way leads elsewhere.
    let tags = RELEASE_PAGE.trim_end_matches("latest").to_owned() + "tag/";
    let location = page.header("location").unwrap_or("");
    let tag = location.strip_prefix(tags.as_str()).unwrap_or("");
    let tag_shape = Regex::new(r"^v[0-9A-Za-z.+-]+$").expect("a fixed pattern");
    let version = if tag_shape.is_match(tag) { Version::valid(tag) } else { None };
    let Some(version) = version.filter(|version| tag == format!("v{version}") && !Version::parse(version).is_ok_and(|parsed| parsed.is_prerelease())) else {
        return Err(Cause::new(format!("its release page did not lead to a stable release of Botkins (HTTP {})", page.status)));
    };
    named_release(web, &version, mac).await
}

/// A release whose version is known, with the files it holds. `mac` is as in [`latest_release`].
pub async fn named_release(web: &dyn Web, version: &str, mac: bool) -> Result<Release, Cause> {
    let mut others = vec!["SHA256SUMS.asc".to_owned()];
    if mac {
        others.push("latest-mac.yml".into());
        others.extend(["arm64", "x64", "universal"].map(|arch| format!("Botkins-{version}-{arch}-mac.zip")));
    }
    let assets = release_files(web, version, &others, mac).await?;
    Ok(Release { version: version.to_owned(), assets })
}

/// The latest stable release. `token` is an optional GitHub sign-in for an authenticated caller,
/// and `mac` is true for the Mac app, which installs from files that only it needs to hear of.
pub async fn latest_release(web: &dyn Web, token: Option<&str>, mac: bool) -> Result<Release, Cause> {
    let token = token.filter(|token| !token.is_empty());
    let mut clauses: Vec<String> = Vec::new();
    for api_first in if token.is_some() { [true, false] } else { [false, true] } {
        let tried = if api_first { from_api(web, token).await } else { from_page(web, mac).await };
        match tried {
            Ok(release) => return Ok(release),
            Err(cause) => {
                if !clauses.contains(&cause.clause) {
                    clauses.push(cause.clause);
                }
            }
        }
    }
    Err(Cause::new(clauses.join("; ")))
}
