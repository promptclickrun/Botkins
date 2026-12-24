//! Preview builds (Settings › Updates, off unless switched on), and the way back from one. Follows the
//! preview part of updates.mjs, and preview-backup.mjs.
//!
//! A preview is a release that GitHub does not call the latest yet: a published prerelease. Its files
//! and its version are the ones that everybody gets later: it is promoted by taking GitHub's mark away,
//! and whoever has it installed then has the latest release, with nothing to install. So a version does
//! not say by itself whether it is a preview. What says it is where `/releases/latest` leads: an
//! installed version above that one is on the preview lane, any other is stable. Up to 0.18.2 a preview
//! had a name of its own, `X.Y.Z-preview.N`, and those still sort below their release.
//!
//! With the switch off nothing here ever asks for one. With it on, the newest that has this computer's
//! files is offered when it is newer than the latest stable release. Signatures and checksums are
//! checked the same way.

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

use bk_base::{Error, Json, Value, json};
use parking_lot::Mutex;
use regex::Regex;

use crate::{
    files::write_atomic,
    release::{API_RELEASES, ASK_TIMEOUT, Cause, RELEASE_PAGE, REPO_PAGE, Release, ask, json_error, release_files},
    version::Version,
    web::{Web, WebRequest},
};

/// The oldest stable release that has been checked to open the data this build writes, so that going
/// back to it needs no warning. The release before it, 0.17.99, opens the data too, but it has no
/// guests, so a bot reads what a guest wrote as the owner's words there.
///
/// Checked with `rust/tests/parity/takeover.mjs --from-rust` and `guests-back.mjs`: this host fills a
/// workspace, that release opens it, and this host opens what it left.
pub const OPENS_BACK_TO: Option<&str> = Some("0.18.0");

/// The last release with the JavaScript host. What came after it has this one, so the data a person
/// brings from it is copied once (see [`crate::moved`]), and it is the one a person can go back to.
pub const LAST_JAVASCRIPT: &str = "0.18.2";
/// The first build with this host: a preview of that same release.
const FIRST_RUST: &str = "0.18.2-preview.1";

/// How many of the newest previews are asked about their files.
const LOOKED_AT: usize = 5;

/// Whether a version has a preview's own name, as they had up to 0.18.2. For what a preview is today,
/// see [`on_preview`].
pub fn is_preview(version: &str) -> bool {
    static PREVIEW: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-preview\.[1-9][0-9]*$").expect("a fixed pattern"));
    PREVIEW.is_match(version)
}

/// Whether a version is one that Botkins releases: `X.Y.Z`, or a preview's own name.
pub fn is_released(version: &str) -> bool {
    is_preview(version) || Version::parse(version).is_ok_and(|parsed| !parsed.is_prerelease() && parsed.to_string() == version)
}

/// Whether a version is on the preview lane, with `stable` as the latest stable release.
pub fn on_preview(version: &str, stable: &str) -> bool {
    is_preview(version) || matches!((Version::parse(version), Version::parse(stable)), (Ok(version), Ok(stable)) if version > stable)
}

/// Whether a release has the JavaScript host.
pub fn is_javascript(version: &str) -> bool {
    let first = Version::parse(FIRST_RUST).expect("a fixed version");
    is_released(version) && (version == LAST_JAVASCRIPT || Version::parse(version).is_ok_and(|version| version < first))
}

/// The release that `current` can go back to: the latest stable one while `current` is ahead of it,
/// else the last one with the JavaScript host while that one opens the data of today. No other
/// version is ever gone back to, whoever asks and whatever they name.
pub fn way_back(current: &str, stable: &str, opens_back_to: Option<&str>) -> Option<String> {
    let parsed = Version::parse(current).ok()?;
    if Version::parse(stable).is_ok_and(|stable| parsed > stable) {
        return Some(stable.to_owned());
    }
    let last = Version::parse(LAST_JAVASCRIPT).expect("a fixed version");
    let opens = opens_back_to.and_then(|oldest| Version::parse(oldest).ok()).is_some_and(|oldest| last >= oldest);
    (opens && parsed > last).then(|| LAST_JAVASCRIPT.to_owned())
}

/// Where a release is downloaded by hand: the latest release's page, or its own when it isn't the
/// latest. `stable` is the latest stable release, when that is known.
pub fn release_url(version: Option<&str>, stable: Option<&str>) -> String {
    match version.filter(|version| is_preview(version) || stable.is_some_and(|stable| stable != *version)) {
        Some(version) => format!("{REPO_PAGE}/releases/tag/v{version}"),
        None => RELEASE_PAGE.to_owned(),
    }
}

/// What to say before going back from `from` to `to`, or nothing when `to` is known to open the data.
pub fn go_back_warning(from: &str, to: &str, opens_back_to: Option<&str>, backup: Option<&str>) -> Option<String> {
    if let Some(oldest) = opens_back_to.filter(|oldest| !oldest.is_empty())
        && let (Ok(to), Ok(oldest)) = (Version::parse(to), Version::parse(oldest))
        && to >= oldest
    {
        return None;
    }
    let copy = backup.map(|backup| format!(" That copy is in {backup}.")).unwrap_or_default();
    Some(format!(
        "Botkins can't promise that {to} opens everything {from} saved. Your data stays as it is now: the copy made before the preview is not restored.{copy}"
    ))
}

/// What a preview must hold to be a build for this copy: any one list of file names, all there.
pub type Files = Arc<dyn Fn(&str) -> Vec<Vec<String>> + Send + Sync>;

/// What the search for a preview came to.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Newest {
    /// The newest preview that has this computer's files.
    Found(Release),
    /// There are newer previews and none has them: the newest one's version.
    Missing(String),
    /// There is no newer preview.
    #[default]
    Nothing,
}

type Listed = Vec<(String, Option<Vec<String>>)>;

/// The versions GitHub's release feed names. The feed has no rate limit, and names no files, nor which
/// of them is a preview: that is what [`preview_release`]'s `after` says.
async fn from_feed(web: &dyn Web) -> Result<Listed, Cause> {
    static HREF: LazyLock<Regex> = LazyLock::new(|| Regex::new("href=\"([^\"]+)\"").expect("a fixed pattern"));
    let response = ask(web, WebRequest::new("GET", format!("{REPO_PAGE}/releases.atom"), ASK_TIMEOUT)).await?;
    let text = if response.ok() { String::from_utf8_lossy(&response.body).into_owned() } else { String::new() };
    // A sign-in page of a network answers too, and is not the feed.
    if !text.contains("<feed") {
        return Err(Cause::new(format!("its release feed did not come (HTTP {})", response.status)));
    }
    let tag = format!("{REPO_PAGE}/releases/tag/v");
    Ok(HREF.captures_iter(&text).filter_map(|found| found[1].strip_prefix(tag.as_str()).map(|version| (version.to_owned(), None))).collect())
}

/// The previews GitHub's API names, with each one's files.
async fn from_api(web: &dyn Web, token: Option<&str>) -> Result<Listed, Cause> {
    let mut request = WebRequest::new("GET", format!("{API_RELEASES}?per_page=30"), ASK_TIMEOUT);
    request.headers.push(("Accept".into(), "application/vnd.github+json".into()));
    if let Some(token) = token {
        request.headers.push(("Authorization".into(), format!("Bearer {token}")));
    }
    let response = ask(web, request).await?;
    if !response.ok() {
        return Err(Cause::new(format!("its API answered HTTP {}", response.status)));
    }
    let text = String::from_utf8_lossy(&response.body).into_owned();
    let data: Value = serde_json::from_str(&text).map_err(|error| Cause::new(json_error(&text, &error)))?;
    let Some(releases) = data.as_array() else { return Err(Cause::new("its API did not answer with a list")) };
    Ok(releases
        .iter()
        .filter(|release| !bk_base::json::truthy(release.at("draft")) && bk_base::json::truthy(release.at("prerelease")))
        .map(|release| {
            let tag = release.text("tag_name").unwrap_or_default();
            let assets = release.list("assets").iter().filter_map(|asset| asset.text("name").map(str::to_owned)).collect();
            (tag.strip_prefix('v').unwrap_or(tag).to_owned(), Some(assets))
        })
        .collect())
}

/// The newest preview newer than `after` that has this computer's files. `after` is the latest stable
/// release or a newer installed version, so what is newer than it is published and not the latest: a
/// preview, also where the answer doesn't say which releases are.
pub async fn preview_release(web: &dyn Web, token: Option<&str>, after: &str, files: &Files) -> Result<Newest, Cause> {
    let token = token.filter(|token| !token.is_empty());
    let mut list = if token.is_some() { from_api(web, token).await } else { from_feed(web).await };
    if list.is_err() {
        list = if token.is_some() { from_feed(web).await } else { from_api(web, token).await };
    }
    let after = Version::parse(after).map_err(Cause::new)?;
    let mut newer: Vec<(Version, String, Option<Vec<String>>)> = list?
        .into_iter()
        .filter(|(version, _)| is_released(version))
        .filter_map(|(version, assets)| Some((Version::parse(&version).ok()?, version, assets)))
        .filter(|(parsed, _, _)| *parsed > after)
        .collect();
    newer.sort_by(|a, b| b.0.cmp(&a.0));
    let mut missing = None;
    for (_, version, assets) in newer.into_iter().take(LOOKED_AT) {
        let sets = files(&version);
        let held = match assets {
            Some(assets) => assets,
            None => {
                let asked: Vec<String> = sets.iter().flatten().filter(|name| *name != "SHA256SUMS").cloned().collect();
                release_files(web, &version, &asked, true).await?
            }
        };
        // Every published preview carries its checksum list: a bare tag or a broken release doesn't.
        if !held.iter().any(|name| name == "SHA256SUMS") {
            continue;
        }
        if sets.iter().any(|names| names.iter().all(|name| held.contains(name))) {
            return Ok(Newest::Found(Release { version, assets: held }));
        }
        missing.get_or_insert(version);
    }
    Ok(missing.map_or(Newest::Nothing, Newest::Missing))
}

/// What to offer with preview builds on: the latest stable release, or a newer preview that has this
/// computer's files. The note is said quietly, and stable is what stays on offer.
/// `find(after)` looks for the newest preview newer than `after`.
pub async fn with_preview<F, E>(stable: Release, current: &str, find: impl FnOnce(String) -> F) -> (Release, Option<String>)
where
    F: Future<Output = Result<Newest, E>>,
{
    let failed = "Couldn't check for preview builds, so only stable releases are shown.";
    let Ok(ahead) = crate::version::greater(&stable.version, current) else { return (stable, Some(failed.to_owned())) };
    match find(if ahead { stable.version.clone() } else { current.to_owned() }).await {
        Ok(Newest::Found(release)) => (release, None),
        Ok(Newest::Missing(version)) => {
            let rest = if on_preview(current, &stable.version) { "." } else { ", so it stays on stable." };
            (stable, Some(format!("Preview {version} has no build for this computer yet{rest}")))
        }
        Ok(Newest::Nothing) => (stable, None),
        Err(_) => (stable, Some(failed.to_owned())),
    }
}

// ── the copy made before the first preview ──────────────────────────────────────────────────────

/// The folder in the data folder that holds the copies.
pub const BACKUP_FOLDER: &str = "before-preview";
/// What names the last copy, in that folder.
const RECORD: &str = "latest.json";
/// What the record said before each copy this process made, for [`discard_before_preview`].
static BEFORE: LazyLock<Mutex<HashMap<PathBuf, Option<Vec<u8>>>>> = LazyLock::new(Mutex::default);

/// How many copies are kept: the newest, and the one before it. The data of one person can take more
/// than a gigabyte, and every move to a preview or from the JavaScript host makes a copy.
const KEPT: usize = 2;

pub(crate) fn is_database(path: &Path) -> bool {
    path.extension().is_some_and(|kind| kind == "db" || kind == "sqlite")
}

/// What a copy of the data holds: the databases and settings files of the folder, the phone link's
/// settings and pairings, which are in a folder of their own, and `files` beside them.
pub(crate) fn sources(data_dir: &Path, files: &[PathBuf]) -> std::io::Result<Vec<PathBuf>> {
    let mut sources: Vec<PathBuf> = std::fs::read_dir(data_dir)?
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .map(|entry| entry.path())
        .filter(|path| is_database(path) || path.extension().is_some_and(|kind| kind == "json"))
        .collect();
    sources.sort();
    sources.push(data_dir.join("link").join("link.json"));
    sources.extend(files.iter().cloned());
    sources.retain(|source| source.exists());
    Ok(sources)
}

/// The name of a copy: the version it was made from, and when.
pub(crate) fn copy_name(from: &str, at: &str) -> String {
    format!("{from}-{}", at.replace([':', '.'], "-"))
}

/// Names the copy in `path` as the last one.
pub(crate) fn name_copy(path: &Path, from: &str, to: &str, at: &str) -> bk_base::Result<()> {
    write_atomic(&path.with_file_name(RECORD), json!({"path": path, "from": from, "to": to, "at": at}).to_string().as_bytes())
}

/// Takes away the copies that are older than the newest [`KEPT`]. Only a folder that is named as a
/// copy is looked at, and one that won't go is left: it is never a reason to fail.
pub(crate) fn prune_copies(root: &Path) {
    static COPY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:[0-9]+\.[0-9]+\.[0-9]+(?:-preview\.[0-9]+)?|earlier)-([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z)$")
            .expect("a fixed pattern")
    });
    let Ok(entries) = std::fs::read_dir(root) else { return };
    let mut copies: Vec<(String, PathBuf)> = entries
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| Some((COPY.captures(&entry.file_name().to_string_lossy())?[1].to_owned(), entry.path())))
        .collect();
    copies.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, old) in copies.into_iter().skip(KEPT) {
        if let Err(error) = std::fs::remove_dir_all(&old) {
            tracing::warn!("an old copy of the data in {} was not removed: {error}", old.display());
        }
    }
}

pub(crate) fn copy(source: &Path, to: &Path) -> bk_base::Result<()> {
    if is_database(source) {
        // One consistent snapshot, with what is still in the write-ahead log.
        let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let said = |error: rusqlite::Error| Error::new(error.to_string());
        let db = rusqlite::Connection::open_with_flags(source, flags).map_err(said)?;
        db.busy_timeout(std::time::Duration::from_secs(10)).map_err(said)?;
        db.execute("VACUUM INTO ?1", [to.to_string_lossy()]).map_err(said)?;
    } else {
        std::fs::copy(source, to)?;
    }
    bk_base::os::chmod(to, 0o600)?;
    Ok(())
}

pub(crate) fn private_folder(path: &Path) -> std::io::Result<()> {
    if path.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(path)?;
    bk_base::os::chmod(path, 0o700)
}

/// Saves the databases and settings files of `data_dir`, and `files` beside it (the terminal host's
/// config.json), and records where. Fails, leaving nothing behind, when any of it can't be saved.
/// It is only ever written: going back to stable opens the data as it is now, and nothing restores
/// this copy. Answers the folder.
pub fn save_before_preview(data_dir: &Path, files: &[PathBuf], from: &str, to: &str) -> bk_base::Result<PathBuf> {
    let at = bk_base::time::iso(bk_base::now_ms());
    let root = data_dir.join(BACKUP_FOLDER);
    let path = root.join(copy_name(from, &at));
    private_folder(&root)?;
    private_folder(&path)?;
    let saved = (|| -> bk_base::Result<()> {
        for source in sources(data_dir, files)? {
            if let Some(name) = source.file_name() {
                copy(&source, &path.join(name))?;
            }
        }
        let record = root.join(RECORD);
        BEFORE.lock().insert(path.clone(), std::fs::read(&record).ok());
        name_copy(&path, from, to, &at)
    })();
    if let Err(error) = saved {
        let _ = std::fs::remove_dir_all(&path);
        return Err(error);
    }
    prune_copies(&root);
    Ok(path)
}

/// Removes a copy whose preview never ran, and names the copy before it again. Without this, an
/// install that keeps failing (it is tried again by itself) would leave a whole copy each time.
/// Only a copy this process made is removed.
pub fn discard_before_preview(path: &Path) -> bk_base::Result<()> {
    let Some(earlier) = BEFORE.lock().remove(path) else { return Ok(()) };
    let record = path.with_file_name(RECORD);
    let gone = |removed: std::io::Result<()>| match removed {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(Error::from(error)),
        _ => Ok(()),
    };
    gone(std::fs::remove_dir_all(path))?;
    match earlier {
        Some(earlier) => write_atomic(&record, &earlier),
        None => gone(std::fs::remove_file(&record)),
    }
}

/// What names the last copy that was made: `{ path, from, to, at }`.
pub(crate) fn last_copy(data_dir: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(data_dir.join(BACKUP_FOLDER).join(RECORD)).ok()?).ok()
}

/// Where the last copy is, or nothing when none was made or it has been removed.
pub fn preview_backup_path(data_dir: &Path) -> Option<String> {
    let record = last_copy(data_dir)?;
    record.text("path").filter(|path| Path::new(path).exists()).map(str::to_owned)
}
