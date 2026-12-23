//! Preview builds (Settings › Updates, off unless switched on). Follows the preview part of
//! updates.mjs, and preview-backup.mjs.
//!
//! A preview is a GitHub prerelease versioned `X.Y.Z-preview.N`. It is never the latest release, so
//! with the switch off nothing here ever sees one. With it on, the newest preview that has this
//! computer's files is offered when it is newer than the latest stable release. Signatures and
//! checksums are checked the same way.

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

/// How many of the newest previews are asked about their files.
const LOOKED_AT: usize = 5;

/// Whether a version is a preview build's.
pub fn is_preview(version: &str) -> bool {
    static PREVIEW: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-preview\.[1-9][0-9]*$").expect("a fixed pattern"));
    PREVIEW.is_match(version)
}

/// Where a release is downloaded by hand: the latest release's page, or the preview's own.
pub fn release_url(version: Option<&str>) -> String {
    match version.filter(|version| is_preview(version)) {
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

/// The preview versions GitHub's release feed names. The feed has no rate limit, and names no files.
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

/// The same from GitHub's API, which names each release's files too.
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

/// The newest preview newer than `after` that has this computer's files.
pub async fn preview_release(web: &dyn Web, token: Option<&str>, after: &str, files: &Files) -> Result<Newest, Cause> {
    let token = token.filter(|token| !token.is_empty());
    let mut list = if token.is_some() { from_api(web, token).await } else { from_feed(web).await };
    if list.is_err() {
        list = if token.is_some() { from_feed(web).await } else { from_api(web, token).await };
    }
    let after = Version::parse(after).map_err(Cause::new)?;
    let mut newer: Vec<(Version, String, Option<Vec<String>>)> = list?
        .into_iter()
        .filter(|(version, _)| is_preview(version))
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
            let rest = if is_preview(current) { "." } else { ", so it stays on stable." };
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

fn copy(source: &Path, to: &Path) -> bk_base::Result<()> {
    let database = source.extension().is_some_and(|kind| kind == "db" || kind == "sqlite");
    if database {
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

fn private_folder(path: &Path) -> std::io::Result<()> {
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
    let path = root.join(format!("{from}-{}", at.replace([':', '.'], "-")));
    private_folder(&root)?;
    private_folder(&path)?;
    let saved = (|| -> bk_base::Result<()> {
        let mut sources: Vec<PathBuf> = std::fs::read_dir(data_dir)?
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|kind| kind == "db" || kind == "sqlite" || kind == "json"))
            .collect();
        sources.sort();
        // The phone link's settings and pairings are in a folder of their own.
        sources.push(data_dir.join("link").join("link.json"));
        sources.extend(files.iter().cloned());
        for source in sources {
            if source.exists()
                && let Some(name) = source.file_name()
            {
                copy(&source, &path.join(name))?;
            }
        }
        let record = root.join(RECORD);
        BEFORE.lock().insert(path.clone(), std::fs::read(&record).ok());
        write_atomic(&record, json!({"path": path, "from": from, "to": to, "at": at}).to_string().as_bytes())
    })();
    if let Err(error) = saved {
        let _ = std::fs::remove_dir_all(&path);
        return Err(error);
    }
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

/// Where the last copy is, or nothing when none was made or it has been removed.
pub fn preview_backup_path(data_dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(data_dir.join(BACKUP_FOLDER).join(RECORD)).ok()?;
    let record: Value = serde_json::from_str(&text).ok()?;
    record.text("path").filter(|path| Path::new(path).exists()).map(str::to_owned)
}
