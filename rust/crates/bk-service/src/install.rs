//! Installing a new release of the host, safely. Follows `desktop/desktop/terminal/update-install.mjs`.
//!
//! Where a release comes from is fixed here: the project's own GitHub releases, and nowhere a chat,
//! a setting or an environment variable could name. What is installed is only ever a file whose
//! checksum is in `SHA256SUMS`, and `SHA256SUMS` only counts when it carries a good signature from
//! the Botkins release key (the key that came with the release already installed, which was itself
//! verified when it was installed). An unsigned release, or one signed by another key, is never
//! installed.
//!
//! A copy installed from a release sits in
//!
//! ```text
//! <install folder>/botkins-terminal-<version>-<system>-<arch>/     one folder for each version
//! <install folder>/current → the one in use
//! ```
//!
//! An update unpacks the new version beside the old one, points `current` at it in one step,
//! restarts the service and watches it for a while. If the new one doesn't stay up, `current` goes
//! back to the old version and that one is started again. Whatever step ends the process, `current`
//! names a version that is whole: the old one until the one rename, the new one after it. The old
//! version stays on disk; once the new one has stayed up, every version older than that one is taken
//! away ([`prune_versions`]), so updates don't fill the disk.

use std::{
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{Duration, Instant},
};

use bk_base::{Error, Json, Map, Result, Value, js, json, time};
use bk_care::preview::{Files, Newest, OPENS_BACK_TO, is_javascript, is_preview, on_preview, way_back, with_preview};
use regex::Regex;

use crate::{
    archive,
    fsx::{self, basename, dirname},
    release::{self, Fetch, Verify},
    rights::{Host, as_owner_of},
};

pub use crate::BoxFuture;
pub use bk_care::release::Release;

static STABLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$").expect("a fixed pattern"));
static FOLDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^botkins-terminal-([0-9]+\.[0-9]+\.[0-9]+(?:-preview\.[1-9][0-9]*)?)-(linux|macos)-(x64|arm64)$").expect("a fixed pattern"));

/// A version this updater knows: stable, or a preview build.
fn released(version: &str) -> bool {
    STABLE.is_match(version) || is_preview(version)
}

/// The name the service's request file has in `<data folder>/run`.
pub const REQUEST: &str = "update-requested";

/// How the last install ended, kept beside the versions: `<install folder>/last-update.json`.
///
/// It is in the install folder, not the data folder, on purpose. The data folder belongs to the user
/// the service runs as, and so to every tool a bot runs: a name there can be made a link to any file
/// on the computer. The root job writes nothing into it. The install folder is root's own (the job
/// refuses any other), so what the job writes here can't be redirected.
pub fn last_update_file(install_root: &Path) -> PathBuf {
    install_root.join("last-update.json")
}

static AT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$").expect("a fixed pattern"));
static AT_PARTS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?Z$").expect("a fixed pattern"));

/// Whether `Date.parse` of an ISO date and time with a `Z` is a time: a day is 1 to 31 in any month
/// (V8 does not look at the month's length), the hour may be 24 only at midnight.
fn is_time(at: &str) -> bool {
    let Some(parts) = AT_PARTS.captures(at) else { return false };
    let number = |at: usize| parts.get(at).map_or(0, |part| part.as_str().parse::<u32>().unwrap_or(99));
    let fraction_zero = parts.get(7).is_none_or(|part| part.as_str().bytes().all(|digit| digit == b'0'));
    let (month, day, hour, minute, second) = (number(2), number(3), number(4), number(5), number(6));
    (1..=12).contains(&month)
        && (1..=31).contains(&day)
        && hour <= 24
        && minute <= 59
        && second <= 59
        && (hour < 24 || (minute == 0 && second == 0 && fraction_zero))
}

/// A record as it may be shown: versions that are versions, a date that is a date, a message of a
/// sensible length. Anything else is no record.
pub fn clean_last_update(record: &Value) -> Option<Value> {
    if !record.is_object() {
        return None;
    }
    let at = record.text("at")?;
    if js::len(at) > 40 || !AT.is_match(at) || !is_time(at) {
        return None;
    }
    let version = |name: &str| record.text(name).filter(|text| js::len(text) <= 32 && released(text));
    let (from, to) = (version("from")?, version("to")?);
    let ok = record.flag("ok")?;
    let mut clean = Map::new();
    clean.insert("at".into(), json!(at));
    clean.insert("from".into(), json!(from));
    clean.insert("to".into(), json!(to));
    clean.insert("ok".into(), json!(ok));
    // `back` is for this computer alone: the new version was running, didn't stay up, and the old one was put back.
    if let Some(message) = record.text("message").filter(|message| !js::trim(message).is_empty()) {
        static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\x00-\x1f\x7f]+").expect("a fixed pattern"));
        let one_line = CONTROL.replace_all(message, " ");
        clean.insert("message".into(), json!(js::head(js::trim(&one_line), 300)));
    }
    if record.yes("back") && !ok {
        clean.insert("back".into(), json!(true));
    }
    Some(Value::Object(clean))
}

/// How the last install ended, or nothing when there is no record or it can't be read.
pub fn read_last_update(install_root: &Path) -> Option<Value> {
    let file = last_update_file(install_root);
    // A link in its place is not followed: the record is a plain file the install made.
    let text = fsx::read_plain(&file)?;
    clean_last_update(&serde_json::from_str(&text).ok()?)
}

/// Writes the record. As root, only into a folder that is root's own and that nobody else can
/// write to, with every folder above it the same; the temporary name is removed first and then
/// made new without following a link, so nothing that was put there beforehand decides where the
/// bytes go. `top` is where the look upwards ends (`/`; the tests end it at a folder of their own).
/// Answers whether it was written.
pub fn write_last_update(host: &Host, install_root: &Path, record: &Value, top: &Path) -> bool {
    let Some(clean) = clean_last_update(record) else { return false };
    let file = last_update_file(install_root);
    let temp = install_root.join("last-update.json.tmp");
    let attempt = || -> std::io::Result<bool> {
        if !std::fs::symlink_metadata(install_root)?.is_dir() {
            return Ok(false);
        }
        // The folder and every folder above it: where somebody else can write to one of those, they
        // can put another folder under this one's name between the look and the write.
        if host.identity.is_root() && not_root_owned_as(install_root, top, host.root_uid).is_some() {
            return Ok(false);
        }
        fsx::remove_all(&temp)?;
        let mut data = serde_json::to_vec(&clean)?;
        data.push(b'\n');
        let mut handle = std::fs::OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(0o644).open(&temp)?;
        std::io::Write::write_all(&mut handle, &data)?;
        handle.sync_all()?;
        drop(handle);
        // rename replaces the name itself, whatever it was: a link there is replaced, never written through.
        std::fs::rename(&temp, &file)?;
        Ok(true)
    };
    attempt().unwrap_or(false)
}

/// Takes the service's request for an update up: removes `<data folder>/run/<name>`, with the data
/// folder owner's rights, whatever was put under that name. Left there, the watch would start the
/// job again. A request that can't be removed is not a reason to skip the install, and systemd's
/// own limit stops a watch that keeps firing. Answers whether nothing is left under that name.
pub fn take_request(host: &Host, root: &Path, name: &str) -> bool {
    as_owner_of(host.identity.as_ref(), root, || Ok(fsx::remove_all(&root.join("run").join(name)).is_ok())).unwrap_or(false)
}

/// What the service's request asks for: true for "back" (from a preview to stable), else an update.
/// Read with the data folder owner's rights.
pub fn asked_back(host: &Host, root: &Path, name: &str) -> bool {
    as_owner_of(host.identity.as_ref(), root, || Ok(fsx::read_plain(&root.join("run").join(name)))).ok().flatten().is_some_and(|text| js::trim(&text) == "back")
}

/// `"linux"` or `"macos"`, as a release names the system, from Node's `process.platform`.
pub fn system_name(platform: &str) -> &'static str {
    if platform == "darwin" { "macos" } else { "linux" }
}

/// Node's name for this system: `linux` or `darwin`.
pub fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS }
}

/// Node's name for this processor: `x64` or `arm64`.
pub fn current_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// The folder a version is installed in, which is also the one folder inside its tarball.
pub fn folder_name(version: &str, platform: &str, arch: &str) -> Result<String> {
    if !released(version) || !["x64", "arm64"].contains(&arch) || !["linux", "darwin"].contains(&platform) {
        return Err(Error::new(format!("There is no Botkins terminal host release for this system ({platform}/{arch}).")));
    }
    Ok(format!("botkins-terminal-{version}-{}-{arch}", system_name(platform)))
}

/// The tarball of a version.
pub fn asset_name(version: &str, platform: &str, arch: &str) -> Result<String> {
    Ok(format!("{}.tar.gz", folder_name(version, platform, arch)?))
}

/// Where this copy is installed, when it came from a release.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Layout {
    pub install_root: PathBuf,
    pub current: PathBuf,
    pub folder: PathBuf,
    pub version: String,
}

impl Layout {
    /// `{ installRoot, current, folder, version }`.
    pub fn to_value(&self) -> Value {
        json!({"installRoot": self.install_root, "current": self.current, "folder": self.folder, "version": self.version})
    }
}

/// Where this copy is installed, when it came from a release: `entry` is its program,
/// `<folder>/bin/botkins`. Nothing for a checkout.
pub fn install_layout(entry: &Path) -> Option<Layout> {
    let folder = bk_base::os::realpath(entry).ok()?.parent()?.parent()?.to_path_buf();
    let install_root = folder.parent()?.to_path_buf();
    let current = install_root.join("current");
    let version = FOLDER.captures(&folder.file_name()?.to_string_lossy())?[1].to_owned();
    if !std::fs::symlink_metadata(&current).ok()?.file_type().is_symlink() || bk_base::os::realpath(&current).ok()? != folder {
        return None;
    }
    Some(Layout { install_root, current, folder, version })
}

/// A folder that is not root's own, or that somebody other than root can write to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Unsafe {
    pub path: String,
    /// The owner, or -1 when the folder could not be looked at.
    pub uid: i64,
    pub mode: u32,
}

/// The first folder, from `path` up to `top`, that is not root's own or that somebody other than
/// root can write to, or nothing when every one of them is root's alone.
///
/// Root installs a version by unpacking it under the install folder and pointing `current` at it.
/// Whoever can write to that folder, or to a folder above it, can put their own files where root is
/// about to run them. So the installer, the updater and `botkins doctor` all ask this, and a computer
/// where the answer is not nothing is told so before anything is installed.
pub fn not_root_owned(path: &Path, top: &Path) -> Option<Unsafe> {
    not_root_owned_as(path, top, 0)
}

/// [`not_root_owned`] with another user standing for root, for a test that can't be root.
pub fn not_root_owned_as(path: &Path, top: &Path, root_uid: u32) -> Option<Unsafe> {
    let mut path = path.to_string_lossy().into_owned();
    let top = top.to_string_lossy();
    loop {
        let Ok(stat) = std::fs::symlink_metadata(&path) else { return Some(Unsafe { path, uid: -1, mode: 0 }) };
        if !stat.is_dir() || stat.uid() != root_uid || stat.mode() & 0o022 != 0 {
            return Some(Unsafe { path, uid: i64::from(stat.uid()), mode: stat.mode() & 0o7777 });
        }
        if path == top || path == dirname(&path) {
            return None;
        }
        path = dirname(&path);
    }
}

/// What to say of a folder [`not_root_owned`] found, with the commands that put it right. One or
/// two sentences: a phone shows them as they are.
pub fn not_root_owned_words(found: &Unsafe, install_root: &str) -> String {
    static PLAIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_./-]+$").expect("a fixed pattern"));
    let quoted = if PLAIN.is_match(&found.path) { found.path.clone() } else { format!("'{}'", found.path.replace('\'', "'\\''")) };
    // A folder that could not be looked at: nothing is known of whose it is, so no command is offered that might not help.
    if found.uid == -1 {
        return format!("The folder {} is not there or can't be read, so Botkins can't be updated in {install_root}.", found.path);
    }
    let why =
        if found.uid != 0 { "does not belong to root".to_owned() } else { format!("can be changed by users other than root (its mode is {:o})", found.mode) };
    format!(
        "The folder {} {why}, so Botkins can't be updated in {install_root}. On the computer: `sudo chown root {quoted} && sudo chmod go-w {quoted}`.",
        found.path
    )
}

/// The refusal of an install folder root can't trust.
pub const INSTALL_FOLDER: &str = "INSTALL_FOLDER";

/// As root, the install folder and everything above it must be root's and not writable by anyone else.
fn root_owned(host: &Host, path: &Path) -> Result<()> {
    match not_root_owned_as(path, Path::new("/"), host.root_uid) {
        Some(found) => Err(Error::coded(INSTALL_FOLDER, not_root_owned_words(&found, &path.to_string_lossy()))),
        None => Ok(()),
    }
}

/// Takes away every installed version in `install_root` but the ones named in `keep` (folder
/// names). Only real folders named like a version are touched: `current`, a symlink, anything else
/// in the folder and whatever `current` points at all stay. A folder that can't be removed is left
/// and named in `failed`; this never fails, since an update that went well is not undone by old
/// files that wouldn't go. Answers `(removed, failed)`.
pub fn prune_versions(install_root: &Path, keep: &[String]) -> (Vec<String>, Vec<String>) {
    let (mut removed, mut failed) = (Vec::new(), Vec::new());
    // Without a `current` to read, nothing can be told apart from the version in use: nothing goes.
    let Ok(in_use) = bk_base::os::realpath(install_root.join("current")) else { return (removed, failed) };
    let in_use = in_use.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let Ok(names) = std::fs::read_dir(install_root) else { return (removed, failed) };
    for name in names.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()) {
        if !FOLDER.is_match(&name) || keep.contains(&name) || name == in_use {
            continue;
        }
        let path = install_root.join(&name);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => match std::fs::remove_dir_all(&path) {
                Ok(()) => removed.push(name),
                Err(_) => failed.push(name),
            },
            Ok(_) => {}
            Err(_) => failed.push(name),
        }
    }
    (removed, failed)
}

/// The tools and files the release must hold to be a release: the program, and the file that
/// names its own version.
#[derive(Clone, Debug)]
pub struct Shape {
    /// Plain files the release must hold, below its folder.
    pub files: Vec<String>,
    /// The JSON file whose `version` must be the release's.
    pub version_file: String,
}

impl Default for Shape {
    fn default() -> Self {
        Self { files: vec!["bin/botkins".into(), "package.json".into()], version_file: "package.json".into() }
    }
}

/// What the service manager lets an update do: ask for a restart, see how the service stands, and
/// keep and put back the service's own files.
pub trait Managed: Send + Sync {
    /// Whether the service's files are kept and put back with the versions.
    fn keeps_files(&self) -> bool {
        true
    }
    /// What the service's files hold now.
    fn snapshot(&self) -> Result<Option<crate::manager::Snapshot>>;
    /// Puts them back as a snapshot has them. `written` is what the refresh said it wrote (nothing: it never said).
    fn restore<'a>(&'a self, saved: &'a Option<crate::manager::Snapshot>, written: Option<&'a [String]>) -> BoxFuture<'a, Result<bool>>;
    fn restart(&self) -> BoxFuture<'_, Result<()>>;
    /// Has the service run the version that is in place now, after that version's refresh said it wrote `written`.
    fn restart_after<'a>(&'a self, _written: Option<&'a [String]>) -> BoxFuture<'a, Result<()>> {
        self.restart()
    }
    /// Whether the service runs, and its process.
    fn status(&self) -> BoxFuture<'_, Result<ServiceStatus>>;
}

/// How the service stands.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ServiceStatus {
    pub active: bool,
    pub pid: Option<u64>,
}

/// Asks the version that is in place to write the service's files as it would install them, with
/// what was chosen when the service was installed (`botkins service refresh`). The program that
/// runs is the new version's own, from the folder its verified tarball was unpacked into: this
/// updater is the old version's, and can't know what the new one's files say. Answers the files it
/// wrote, so that undoing the update takes away the ones it added and no others; nothing when it
/// didn't say.
pub trait Refresh: Send + Sync {
    fn refresh<'a>(&'a self, folder: &'a Path) -> BoxFuture<'a, Result<Option<Vec<String>>>>;
}

/// The steps of an update in which a process may end. A test names one and the update stops there
/// as if the process was gone: nothing after it runs, and nothing is cleaned up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Unpacked,
    Placed,
    Switched,
    Refreshed,
    Restarted,
    Watched,
    Pruned,
}

/// The refusal that stands for a process that ended at a [`Step`].
pub const DIED: &str = "DIED";

/// What [`switch_to`] is given.
pub struct Switch<'a> {
    pub archive: &'a Path,
    pub install_root: &'a Path,
    pub version: &'a str,
    pub platform: &'a str,
    pub arch: &'a str,
    pub manager: Option<&'a dyn Managed>,
    /// How long the new version has to stay up, as one process.
    pub health: Duration,
    pub poll: Duration,
    /// As root, the install folder and everything above it must be root's.
    pub check_owner: bool,
    pub host: &'a Host,
    pub refresh: &'a dyn Refresh,
    pub shape: &'a Shape,
    /// To an older release than the installed one.
    pub back: bool,
    /// Called after each step; `false` ends the update there, as a process that was killed would.
    pub after: Option<&'a (dyn Fn(Step) -> bool + Send + Sync)>,
}

/// The code of the refusal of an update that put the old version back.
pub const PUT_BACK: &str = "PUT_BACK";

/// The code of an update that failed and couldn't put the old version back: the new one is still in use.
pub const NOT_PUT_BACK: &str = "NOT_PUT_BACK";

/// Whether an error says that the new version ran here and the old one had to come back: that, and
/// not a download that failed, is what speaks against the release itself.
pub fn is_put_back(error: &Error) -> bool {
    error.code() == Some(PUT_BACK)
}

/// What an install that went well says, and what it replaced.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Switched {
    pub version: String,
    pub folder: PathBuf,
    pub previous: String,
    /// What a person should know about an install that went well.
    pub note: Option<String>,
}

/// Compares two versions as `semver.gt` does.
pub fn is_newer(version: &str, than: &str) -> Result<bool> {
    bk_care::version::greater(version, than).map_err(Error::new)
}

fn keep_going(options: &Switch<'_>, step: Step) -> Result<()> {
    if options.after.is_some_and(|after| !after(step)) {
        return Err(Error::coded(DIED, format!("The process ended after {step:?}.")));
    }
    Ok(())
}

fn last_line(text: &str) -> String {
    let line = js::trim(text).split('\n').next_back().unwrap_or("");
    js::head(line.strip_prefix("botkins: ").unwrap_or(line), 160).to_owned()
}

/// Puts a verified tarball in place and makes it the one in use.
///
/// Between the switch and the restart, the service's files are brought up to date with the new
/// version, so the service starts under them. What they held is kept first, and is put back with the
/// old version when the new one doesn't stay up. When the files can't be brought up to date they are
/// put back as they were and the update goes on: the new version under the earlier files is what
/// every update before this did, and `botkins doctor` says that they differ. When they can't be put
/// back either, nobody knows what the service would start under, so the update is undone as a whole.
pub async fn switch_to(options: &Switch<'_>) -> Result<Switched> {
    let top = folder_name(options.version, options.platform, options.arch)?;
    let install_root = options.install_root;
    let target = install_root.join(&top);
    let current = install_root.join("current");
    if fsx::resolve(install_root) != install_root {
        return Err(Error::new("The install folder isn't a whole path."));
    }
    if options.check_owner {
        root_owned(options.host, install_root)?;
    }
    let linked = std::fs::read_link(&current).map_err(|error| Error::new(format!("The version in use can't be read ({error}).")))?;
    let prior = fsx::normalize(&install_root.join(linked));
    let prior_name = prior.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let prior_version = FOLDER.captures(&prior_name).map(|found| found[1].to_owned());
    let prior_is_folder = std::fs::symlink_metadata(&prior).is_ok_and(|meta| meta.is_dir());
    let Some(prior_version) = prior_version.filter(|_| prior.parent() == Some(install_root) && prior_is_folder) else {
        return Err(Error::new("The version in use isn't one this updater installed."));
    };
    if options.back {
        if is_preview(options.version) || !is_newer(&prior_version, options.version)? {
            return Err(Error::new("Going back needs a release that is older than the installed one."));
        }
    } else if !is_newer(options.version, &prior_version)? {
        return Err(Error::new(format!("Botkins {} is not newer than the installed {prior_version}.", options.version)));
    }
    // The version wanted may be the one kept from before: whoever went back and comes again has it.
    // What was just verified takes its place, so it doesn't matter what became of it since.
    if target.exists() && (target == prior || !std::fs::symlink_metadata(&target).is_ok_and(|meta| meta.is_dir())) {
        return Err(Error::new(format!("Botkins {} can't be unpacked in {}: something else is there.", options.version, target.display())));
    }
    // Everything in the tarball is inside its one folder, and nothing climbs out of it.
    archive::check(options.archive, &top)?;
    let temp = make_temp(install_root)?;
    let mut run = Run { placed: false, switched: false, saved: None, written: None, problem: None, note: None };
    let outcome = proceed(options, &top, &target, &current, &prior, &temp, &mut run).await;
    let result = match outcome {
        Ok(()) => Ok(Switched {
            version: options.version.to_owned(),
            folder: target.clone(),
            previous: prior_version.clone(),
            note: run.problem.as_ref().map(|problem| format!("{problem} On the computer, `botkins doctor` says what to do.")).or(run.note),
        }),
        // A process that ended leaves what it left: nothing after the step runs.
        Err(error) if error.code() == Some(DIED) => return Err(error),
        Err(error) => {
            if run.switched {
                // A switch back that fails leaves the new version in use, and then nothing of it may be taken away.
                if let Err(failure) = fsx::replace_link(&temp.join("previous"), &current, &prior) {
                    let _ = fsx::remove_all(&temp);
                    let said =
                        format!("{} Botkins {prior_version} could not be put back, so Botkins {} is still in use. {failure}", error.message(), options.version);
                    return Err(Error::coded(NOT_PUT_BACK, said));
                }
                // The old version runs under the files it had. When they can't be put back, that is said: it then runs under the newer ones.
                if let (Some(manager), true) = (options.manager, run.saved.is_some())
                    && let Err(failure) = manager.restore(&run.saved, run.written.as_deref()).await
                {
                    run.problem = Some(format!(
                        "The service's files could not be put back as Botkins {prior_version} had them ({}). On the computer, `botkins doctor` says what to do.",
                        js::head(failure.message(), 160)
                    ));
                }
                if let Some(manager) = options.manager {
                    let _ = manager.restart().await;
                }
            }
            if run.placed {
                let _ = fsx::remove_all(&target);
            }
            let kept = temp.join(KEPT);
            if std::fs::symlink_metadata(&kept).is_ok() {
                let _ = std::fs::rename(&kept, &target);
            }
            Err(if run.switched {
                let said = format!(
                    "{}{} Botkins {prior_version} was put back.",
                    error.message(),
                    run.problem.as_ref().map(|problem| format!(" {problem}")).unwrap_or_default()
                );
                Error::coded(PUT_BACK, said)
            } else {
                error
            })
        }
    };
    let _ = fsx::remove_all(&temp);
    result
}

/// The name, in the update's own folder, of the copy of the version wanted that was there from before.
const KEPT: &str = "kept";

struct Run {
    placed: bool,
    switched: bool,
    /// What the service's files held before the new version wrote its own.
    saved: Option<crate::manager::Snapshot>,
    /// The files the new version said it wrote. Nothing until it has said: a refresh that ended
    /// badly may have added files all the same, and those go too when the files are put back.
    written: Option<Vec<String>>,
    problem: Option<String>,
    /// What there is to know of an install that went well.
    note: Option<String>,
}

fn make_temp(install_root: &Path) -> Result<PathBuf> {
    for _ in 0..8 {
        let path = install_root.join(format!(".update-{}", fsx::hex(&bk_base::random_bytes::<3>())));
        match std::fs::create_dir(&path) {
            Ok(()) => {
                // Only this process comes in: what is unpacked here is not for anybody else to change.
                std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
                return Ok(path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    Err(Error::system("could not make a folder to unpack into"))
}

async fn proceed(options: &Switch<'_>, top: &str, target: &Path, current: &Path, prior: &Path, temp: &Path, run: &mut Run) -> Result<()> {
    let archive_file = options.archive.to_path_buf();
    let (into, name) = (temp.to_path_buf(), top.to_owned());
    tokio::task::spawn_blocking(move || archive::extract(&archive_file, &into, &name)).await.map_err(|error| Error::system(error.to_string()))??;
    let stage = temp.join(top);
    for file in &options.shape.files {
        let meta = std::fs::symlink_metadata(stage.join(file)).map_err(|_| Error::new(format!("The release is missing {file}.")))?;
        if !meta.is_file() {
            return Err(Error::new(format!("The release is missing {file}.")));
        }
    }
    let own = std::fs::read_to_string(stage.join(&options.shape.version_file)).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
    if own.as_ref().and_then(|own| own.text("version")) != Some(options.version) {
        return Err(Error::new(format!("The release's own version isn't {}.", options.version)));
    }
    keep_going(options, Step::Unpacked)?;
    std::os::unix::fs::symlink(prior, temp.join("previous"))?;
    std::os::unix::fs::symlink(target, temp.join("next"))?;
    // The kept copy steps aside for the one just verified, and comes back if that one fails.
    if std::fs::symlink_metadata(target).is_ok() {
        std::fs::rename(target, temp.join(KEPT))?;
    }
    std::fs::rename(&stage, target)?;
    run.placed = true;
    keep_going(options, Step::Placed)?;
    // One rename: `current` is the old version or the new one, never neither.
    fsx::replace_link(&temp.join("next"), current, prior)?;
    run.switched = true;
    keep_going(options, Step::Switched)?;
    let to_javascript = options.back && is_javascript(options.version);
    let Some(manager) = options.manager else {
        // Whoever started it here may still be running it, so it isn't taken away.
        if to_javascript {
            run.note = Some(format!(
                "Before you update from Botkins {} again, delete {}: that version's updater doesn't replace a version that is already there.",
                options.version,
                prior.display()
            ));
        }
        return Ok(());
    };
    if manager.keeps_files() {
        match async {
            run.saved = manager.snapshot()?;
            run.written = options.refresh.refresh(target).await?;
            Ok::<(), Error>(())
        }
        .await
        {
            Ok(()) => {}
            Err(error) => {
                let failed = format!("The service's files could not be brought up to date with Botkins {} ({}).", options.version, last_line(error.message()));
                // Half-written is worse than old: whatever was changed goes back, and the update goes
                // on under the earlier files. When they don't go back, the update doesn't go on: this
                // fails, and what follows puts the old version back and tries the files again.
                if manager.restore(&run.saved, run.written.as_deref()).await.is_err() {
                    return Err(Error::new(failed));
                }
                run.saved = None;
                run.problem = Some(failed);
            }
        }
    }
    keep_going(options, Step::Refreshed)?;
    manager.restart_after(run.written.as_deref()).await?;
    keep_going(options, Step::Restarted)?;
    // The new version has to stay up, as one process, for the whole watch.
    let until = Instant::now() + options.health;
    let mut first: Option<Option<u64>> = None;
    loop {
        let status = manager.status().await?;
        if !status.active {
            return Err(Error::new("The new version didn't stay running."));
        }
        if first.is_some_and(|first| first != status.pid) {
            return Err(Error::new("The new version restarted while it was being watched."));
        }
        first = Some(status.pid);
        if Instant::now() >= until {
            break;
        }
        tokio::time::sleep(options.poll).await;
    }
    keep_going(options, Step::Watched)?;
    // The new version is up and has stayed up: only it and the one before it are kept. This comes
    // after the restart and the watch, so it never holds the service back from starting.
    let mut keep = vec![top.to_owned()];
    // Not the one that was left for a release of the JavaScript host: that one's updater refuses a version
    // that is there already, so it could never come to this one again.
    if !to_javascript {
        keep.push(basename(&prior.to_string_lossy()));
    }
    let root = options.install_root.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || prune_versions(&root, &keep)).await;
    keep_going(options, Step::Pruned)?;
    Ok(())
}

/// Why a copy that wasn't installed from a release doesn't update itself, and what to do instead.
pub fn unmanaged(image: Option<&str>) -> String {
    // A container is replaced by a new image, never updated from inside.
    match image.filter(|image| !image.is_empty()) {
        Some(image) => format!(
            "This Botkins runs from the Docker image {image}, so it is updated by pulling the new image, not from inside the container. On the computer that runs it: `docker compose pull && docker compose up -d` (or `docker pull {image}:latest` and start the container again). The data volume stays."
        ),
        None => {
            "This copy of Botkins wasn't installed from a release, so it doesn't update itself. Update it the way it was installed (a checkout: `git pull`)."
                .to_owned()
        }
    }
}

/// The code of the refusal for a copy that doesn't update itself.
pub const UNMANAGED: &str = "UNMANAGED";
/// The code of the refusal for a release with no build for this system.
pub const NO_BUILD: &str = "NO_BUILD";

/// The code of the refusal of going back where there is nothing to go back to.
pub const NO_WAY_BACK: &str = "NO_WAY_BACK";

/// Finds the latest release (`latestRelease` of `updates.mjs`; the host gives the one it has).
pub trait Latest: Send + Sync {
    fn latest(&self) -> BoxFuture<'_, Result<Release>>;
    /// The release of that version, with its files.
    fn named(&self, version: String) -> BoxFuture<'_, Result<Release>> {
        Box::pin(async move { Err(Error::new(format!("Botkins {version} was not found."))) })
    }
    /// The newest preview newer than `after` that holds what `files` names (`previewRelease`).
    fn previews(&self, _after: String, _files: Files) -> BoxFuture<'_, Result<Newest>> {
        Box::pin(async { Ok(Newest::Nothing) })
    }
}

/// What a preview must hold to be a build of the terminal host for this system.
pub fn preview_files(platform: &str, arch: &str) -> Files {
    let (platform, arch) = (platform.to_owned(), arch.to_owned());
    std::sync::Arc::new(move |version| match asset_name(version, &platform, &arch) {
        Ok(name) => vec![vec![name, "SHA256SUMS".into(), "SHA256SUMS.asc".into()]],
        Err(_) => Vec::new(),
    })
}

/// Saves a copy of the data before the first preview goes on: (from, to) → the folder it is in.
pub type SaveData<'a> = &'a (dyn Fn(&str, &str) -> Result<PathBuf> + Send + Sync);

/// Removes such a copy again, when its preview never ran.
pub type DiscardData<'a> = &'a (dyn Fn(&Path) -> Result<()> + Send + Sync);

/// Called before going back to a release of the JavaScript host, and with `false` when that didn't go:
/// it reads the same choice to install by itself, and would soon install what was left again.
pub type Stay<'a> = &'a (dyn Fn(bool) + Send + Sync);

/// The preview builds switch, for an update.
pub struct Previews<'a> {
    pub on: bool,
    pub save: SaveData<'a>,
    pub discard: DiscardData<'a>,
}

/// What [`apply_update`] is given.
pub struct Apply<'a> {
    /// This copy's own program, `<folder>/bin/botkins`.
    pub entry: &'a Path,
    pub manager: Option<&'a dyn Managed>,
    /// What is happening, line by line.
    pub say: &'a (dyn Fn(&str) + Send + Sync),
    /// How an install ended, a failed or undone one included. Not called when there was nothing newer to install.
    pub report: &'a (dyn Fn(&Value) + Send + Sync),
    pub image: Option<String>,
    pub platform: &'a str,
    pub arch: &'a str,
    pub latest: &'a dyn Latest,
    pub fetch: &'a dyn Fetch,
    pub verifier: &'a dyn Verify,
    /// Where releases come from ([`release::RELEASES`]; a test names a listener of its own).
    pub base: &'a str,
    pub health: Duration,
    pub poll: Duration,
    pub check_owner: bool,
    pub host: &'a Host,
    pub refresh: &'a dyn Refresh,
    pub shape: &'a Shape,
    /// The work folder's parent: where the download goes (the system's temporary folder).
    pub scratch: &'a Path,
    /// The key the release's own signature is checked with, relative to the release folder.
    pub key_file: &'a str,
    /// Left out, only stable releases are taken.
    pub preview: Option<Previews<'a>>,
    /// To the earlier release that [`way_back`] names, which nobody else does.
    pub back: bool,
    pub stay: Stay<'a>,
    pub after: Option<&'a (dyn Fn(Step) -> bool + Send + Sync)>,
}

/// What an update came to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Applied {
    Current { current: String },
    Installed { current: String, previous: String, note: Option<String> },
}

impl Applied {
    /// `{ status: "current" | "installed", current, latest?, previous?, note? }`.
    pub fn to_value(&self) -> Value {
        match self {
            Applied::Current { current } => json!({"status": "current", "current": current}),
            Applied::Installed { current, previous, note } => {
                let mut out = Map::new();
                out.insert("status".into(), json!("installed"));
                out.insert("current".into(), json!(current));
                out.insert("latest".into(), json!(current));
                out.insert("previous".into(), json!(previous));
                if let Some(note) = note {
                    out.insert("note".into(), json!(note));
                }
                Value::Object(out)
            }
        }
    }
}

/// The whole update: the latest release, downloaded, verified, installed and watched.
///
/// An update can also end without anything hearing of it: a panic in a task ends the work with no
/// error. That is listened for while the update runs, and is recorded as what it is: an install that
/// did not end well. The record names no version it tried to install: a death like this says nothing
/// against the release, so a host that installs by itself tries it again.
pub async fn apply_update(options: &Apply<'_>) -> Result<Applied> {
    let layout = install_layout(options.entry);
    let mut to: Option<String> = None;
    let record = |from: &str, to: &str, ok: bool, message: Option<&str>, back: bool| {
        let mut record = Map::new();
        record.insert("at".into(), json!(time::iso(bk_base::now_ms())));
        record.insert("from".into(), json!(from));
        record.insert("to".into(), json!(to));
        record.insert("ok".into(), json!(ok));
        if let Some(message) = message {
            record.insert("message".into(), json!(message));
        }
        if back {
            record.insert("back".into(), json!(true));
        }
        Value::Object(record)
    };
    // The install runs as a task of its own, so that a panic in it is heard here.
    let work = install(options, layout.as_ref(), &mut to);
    let outcome = {
        use futures_catch::CatchUnwind;
        CatchUnwind::new(work).await
    };
    match outcome {
        Ok(Ok(Applied::Installed { current, previous, note })) => {
            (options.report)(&record(&previous, &current, true, note.as_deref(), false));
            Ok(Applied::Installed { current, previous, note })
        }
        Ok(Ok(current)) => Ok(current),
        Ok(Err(error)) => {
            // A copy that doesn't update itself has no install to report. Anything else is an install that didn't end well.
            if let Some(layout) = &layout {
                (options.report)(&record(&layout.version, to.as_deref().unwrap_or(&layout.version), false, Some(error.message()), is_put_back(&error)));
            }
            Err(error)
        }
        Err(panic) => {
            let why = js::head(js::trim(&panic).split('\n').next().unwrap_or(""), 140).to_owned();
            let message = format!(
                "The update{} stopped before it was done ({why}). Ask for it again.",
                to.as_ref().map(|to| format!(" to Botkins {to}")).unwrap_or_default()
            );
            if let Some(layout) = &layout {
                (options.report)(&record(&layout.version, &layout.version, false, Some(&message), false));
            }
            Err(Error::new(message))
        }
    }
}

mod futures_catch {
    //! A future whose panic is caught and handed back as text.
    use std::{
        future::Future,
        panic::{AssertUnwindSafe, catch_unwind},
        pin::Pin,
        task::{Context, Poll},
    };

    pub struct CatchUnwind<F>(Pin<Box<F>>);

    impl<F> CatchUnwind<F> {
        pub fn new(future: F) -> Self {
            Self(Box::pin(future))
        }
    }

    impl<F: Future> Future for CatchUnwind<F> {
        type Output = Result<F::Output, String>;
        fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
            match catch_unwind(AssertUnwindSafe(|| self.0.as_mut().poll(cx))) {
                Ok(Poll::Pending) => Poll::Pending,
                Ok(Poll::Ready(value)) => Poll::Ready(Ok(value)),
                Err(panic) => Poll::Ready(Err(panic
                    .downcast_ref::<&str>()
                    .map(|text| (*text).to_owned())
                    .or_else(|| panic.downcast_ref::<String>().cloned())
                    .unwrap_or_else(|| "a panic".to_owned()))),
            }
        }
    }
}

async fn install(options: &Apply<'_>, layout: Option<&Layout>, found: &mut Option<String>) -> Result<Applied> {
    let Some(layout) = layout else { return Err(Error::coded(UNMANAGED, unmanaged(options.image.as_deref()))) };
    // Said before anything is downloaded: an install folder root can't trust is one nothing will be installed into.
    if options.check_owner {
        root_owned(options.host, &layout.install_root)?;
    }
    let mut release = options.latest.latest().await?;
    let stable = release.version.clone();
    if options.back {
        let Some(to) = way_back(&layout.version, &stable, OPENS_BACK_TO) else {
            return Err(Error::coded(NO_WAY_BACK, format!("There is no earlier release to go back to from Botkins {}.", layout.version)));
        };
        if to != stable {
            release = options.latest.named(to).await?;
        }
    } else if options.preview.as_ref().is_some_and(|preview| preview.on) {
        let files = preview_files(options.platform, options.arch);
        let (offered, note) = with_preview(release, &layout.version, |after| options.latest.previews(after, files)).await;
        release = offered;
        if let Some(note) = note {
            (options.say)(&note);
        }
    }
    let Release { version, assets } = release;
    if !options.back && !is_newer(&version, &layout.version)? {
        return Ok(Applied::Current { current: layout.version.clone() });
    }
    *found = Some(version.clone());
    let name = asset_name(&version, options.platform, options.arch)?;
    for file in [name.as_str(), "SHA256SUMS", "SHA256SUMS.asc"] {
        if !assets.iter().any(|asset| asset == file) {
            return Err(Error::coded(
                NO_BUILD,
                format!("Botkins {version} has no signed terminal host build for this system yet ({file} is not in the release)."),
            ));
        }
    }
    let dir = tempfile_dir(options.scratch)?;
    let result = async {
        (options.say)(&format!("Downloading Botkins {version}."));
        release::download(options.fetch, &version, &name, &dir, options.base).await?;
        (options.say)("Checking its signature and checksum.");
        release::verify(&dir, &name, &layout.folder.join(options.key_file), options.verifier).await?;
        // Before the first preview: no copy of the data, no preview.
        let (mut saved, mut copied) = (None, None);
        if on_preview(&version, &stable) && !on_preview(&layout.version, &stable) {
            let copy =
                options.preview.as_ref().map_or_else(|| Err(Error::new("nothing here can save one.")), |preview| (preview.save)(&layout.version, &version));
            let folder = copy.map_err(|error| {
                Error::new(format!("Botkins couldn't save a copy of your data first, so the preview wasn't installed: {}", error.message()))
            })?;
            let said = format!("A copy of your data from before the preview is in {}.", folder.display());
            (options.say)(&said);
            (saved, copied) = (Some(said), Some(folder));
        }
        (options.say)(&format!(
            "Installing it beside Botkins {}{}",
            layout.version,
            if options.manager.is_some() { " and restarting the service." } else { "." }
        ));
        let stays = options.back && is_javascript(&version);
        if stays {
            (options.stay)(true);
        }
        let done = switch_to(&Switch {
            archive: &dir.join(&name),
            install_root: &layout.install_root,
            version: &version,
            platform: options.platform,
            arch: options.arch,
            manager: options.manager,
            health: options.health,
            poll: options.poll,
            check_owner: options.check_owner,
            host: options.host,
            refresh: options.refresh,
            shape: options.shape,
            back: options.back,
            after: options.after,
        })
        .await
        .inspect_err(|error| {
            // A new version that couldn't be switched away from is still in use: what was made ready for it stays.
            let in_use = error.code() == Some(NOT_PUT_BACK);
            if stays && !in_use {
                (options.stay)(false);
            }
            // Once the preview has run on the data, the copy stays. Otherwise each new try would leave another.
            if let (Some(copy), Some(preview), false) = (&copied, &options.preview, in_use || is_put_back(error))
                && let Err(problem) = (preview.discard)(copy)
            {
                (options.say)(&format!("The copy of your data in {} was not removed: {}", copy.display(), problem.message()));
            }
        })?;
        let note: Vec<String> = [done.note, saved].into_iter().flatten().filter(|note| !note.is_empty()).collect();
        Ok(Applied::Installed { current: version.clone(), previous: done.previous, note: (!note.is_empty()).then(|| note.join(" ")) })
    }
    .await;
    let _ = fsx::remove_all(&dir);
    result
}

/// A folder of its own for a download: new, and nobody else's.
fn tempfile_dir(scratch: &Path) -> Result<PathBuf> {
    for _ in 0..8 {
        let path = scratch.join(format!("botkins-update-{}", fsx::hex(&bk_base::random_bytes::<4>())));
        match std::fs::create_dir(&path) {
            Ok(()) => {
                std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
                return Ok(path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    Err(Error::system("could not make a folder to download into"))
}
