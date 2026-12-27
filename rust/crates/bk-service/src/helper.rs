//! The root helper that updates the Linux desktop app's systemd service. Follows
//! `desktop/desktop/linux-service/botkins-update-helper.mjs`.
//!
//! The administrator installs it in `/usr/local/libexec`; it runs independently of the app's service.
//! It takes nothing from the user but a fixed configuration file that root owns (`/etc/botkins/update.json`):
//! it finds the latest release itself, from the project's own address, checks the signature on its
//! checksums with the key in `/etc/botkins/release.gpg`, and only then unpacks the archive next to the
//! version in use and switches to it with one rename.
//!
//! What an administrator installs today is still the JavaScript helper, which also takes previews and
//! goes back from one (`botkins-update@preview.service`, `botkins-update@back.service`). This one
//! knows stable releases only.
//!
//! A crash at any step leaves a version that starts: the new folder is made whole in a staging folder
//! of its own and moved into place, and `current` is changed by renaming a link over it. The old link
//! is kept as `previous` until the new service has stayed up for the health window.

use std::{
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{Duration, Instant},
};

use bk_base::{Error, Result, js};
use bk_trust::certificate_failure;
use regex::Regex;

use crate::{
    archive,
    fsx::{self, basename, dirname},
    install::BoxFuture,
    release::{Fetch, verify_release},
    tools::{Output, Runner},
};

/// The project's own address: nothing else is a release.
pub const REPO: &str = "https://github.com/promptclickrun/Botkins";
/// The fingerprint of the release key.
pub const FINGERPRINT: &str = "366DD24D230E9F6BAE3EDE0AEB0AB1B21A7BAA7E";
pub const CONFIG: &str = "/etc/botkins/update.json";
pub const KEYRING: &str = "/etc/botkins/release.gpg";

static STABLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$").expect("a fixed pattern"));
static VERSION_DIR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^botkins-desktop-([0-9]+\.[0-9]+\.[0-9]+)(?:-arm64)?$").expect("a fixed pattern"));
static SERVICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9@_.-]*\.service$").expect("a fixed pattern"));
static INVOCATION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-fA-F]{32}$").expect("a fixed pattern"));

/// Every folder from `path` up must be a real folder that is root's and that nobody else can write to.
pub fn root_directory(path: &Path, root_uid: u32) -> Result<()> {
    root_directory_to(path, root_uid, Path::new("/"))
}

/// [`root_directory`] with the look upwards ending at `top` (a test's own folder; the helper's is `/`).
pub fn root_directory_to(path: &Path, root_uid: u32, top: &Path) -> Result<()> {
    let top = top.to_string_lossy();
    let mut path = path.to_string_lossy().into_owned();
    loop {
        let stat = std::fs::symlink_metadata(&path).map_err(|error| Error::new(error.to_string()))?;
        if !stat.is_dir() || stat.uid() != root_uid || stat.mode() & 0o022 != 0 {
            return Err(Error::new("The updater needs a root-owned install directory and parents."));
        }
        if path == top || path == dirname(&path) {
            return Ok(());
        }
        path = dirname(&path);
    }
}

/// The folder a version unpacks to: `botkins-desktop-<version>` and `-arm64` on that architecture.
pub fn directory_name(version: &str, arch: &str) -> Result<String> {
    if !STABLE.is_match(version) || !["arm64", "x64"].contains(&arch) {
        return Err(Error::new("Unsupported release version or architecture."));
    }
    Ok(format!("botkins-desktop-{version}{}", if arch == "arm64" { "-arm64" } else { "" }))
}

/// Is `next` a later version than `current`? Both are stable versions: numbers of any size.
pub fn newer(next: &str, current: &str) -> bool {
    let part = |text: &str| -> Vec<String> { text.split('.').map(str::to_owned).collect() };
    let (a, b) = (part(next), part(current));
    for (at, x) in a.iter().enumerate() {
        let Some(y) = b.get(at) else { return true };
        if x != y {
            return (x.len(), x.as_str()) > (y.len(), y.as_str());
        }
    }
    false
}

/// Takes away every version directory but the ones in `keep` and the one `current` resolves to.
/// Only real directories named like a version go; nothing here fails, since an update that went well
/// is not undone by an old directory that wouldn't go.
pub fn prune_versions(install_root: &Path, current_link: &Path, keep: &[String]) -> Vec<String> {
    let mut removed = Vec::new();
    let Ok(in_use) = bk_base::os::realpath(current_link) else { return removed };
    let in_use = in_use.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let Ok(names) = std::fs::read_dir(install_root) else { return removed };
    for entry in names.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !VERSION_DIR.is_match(&name) || keep.contains(&name) || name == in_use {
            continue;
        }
        let folder = install_root.join(&name);
        if std::fs::symlink_metadata(&folder).is_ok_and(|meta| meta.is_dir()) && fsx::remove_all(&folder).is_ok() {
            removed.push(name);
        }
    }
    removed.sort();
    removed
}

/// Where the update has got to, for a test that ends the process there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Unpacked,
    Placed,
    Switched,
    Restarted,
    Healthy,
}

/// Everything an update is told.
pub struct Update<'a> {
    pub archive: &'a Path,
    pub install_root: &'a Path,
    pub current_link: &'a Path,
    pub service: &'a str,
    pub version: &'a str,
    pub arch: &'a str,
    pub runner: &'a dyn Runner,
    pub systemctl: &'a str,
    /// True for the real thing: the sandbox is made root's, and the install folder is checked.
    pub verify_ownership: bool,
    pub root_uid: u32,
    pub health_window: Duration,
    pub pause: &'a (dyn Fn(Duration) -> BoxFuture<'static, ()> + Send + Sync),
    /// Called after each step: false ends the update there (the process died), with nothing undone.
    pub after: Option<&'a (dyn Fn(Step) -> bool + Send + Sync)>,
}

fn made(runner_said: &Output, file: &str, args: &[&str]) -> Result<()> {
    if runner_said.code != 0 {
        return Err(Error::new(format!("Command failed: {file} {}", args.join(" "))));
    }
    Ok(())
}

async fn call(runner: &dyn Runner, file: &str, args: &[&str]) -> Result<Output> {
    let args_owned: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    let said = runner.run(file, &args_owned, None).await;
    made(&said, file, args)?;
    Ok(said)
}

/// A folder of its own, under `parent`, that nobody else can enter.
fn make_temp(parent: &Path, prefix: &str) -> Result<PathBuf> {
    for _ in 0..16 {
        let name = format!("{prefix}{}", fsx::hex(&bk_base::random_bytes::<4>()));
        let path = parent.join(name);
        match std::fs::DirBuilder::new().mode(0o700).create(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(Error::new(error.to_string())),
        }
    }
    Err(Error::new("No folder to unpack into could be made."))
}

fn symlink(target: &Path, at: &Path) -> Result<()> {
    std::os::unix::fs::symlink(target, at).map_err(|error| Error::new(error.to_string()))
}

fn rename(from: &Path, to: &Path) -> Result<()> {
    std::fs::rename(from, to).map_err(|error| Error::new(error.to_string()))
}

fn replace_link(next: &Path, current: &Path, keep_in: &Path) -> Result<()> {
    fsx::replace_link(next, current, keep_in).map_err(|error| Error::new(error.to_string()))
}

/// Unpacks a verified archive next to the version in use, makes it the one in use and restarts the
/// service. Undoes all of it when the new service doesn't stay up for the health window.
pub async fn perform_update(update: &Update<'_>) -> Result<()> {
    let install_root = update.install_root;
    if !install_root.is_absolute()
        || fsx::resolve(install_root) != install_root
        || update.current_link != install_root.join("current")
        || !SERVICE.is_match(update.service)
    {
        return Err(Error::new("Invalid Botkins systemd install configuration."));
    }
    if update.verify_ownership {
        root_directory(install_root, update.root_uid)?;
    }
    let top = directory_name(update.version, update.arch)?;
    let target = install_root.join(&top);
    let linked = std::fs::read_link(update.current_link).map_err(|error| Error::new(error.to_string()))?;
    let prior = fsx::normalize(&install_root.join(linked));
    let prior_name = basename(&prior.to_string_lossy());
    let old_version = VERSION_DIR.captures(&prior_name).map(|found| found[1].to_owned());
    let prior_is_folder = std::fs::symlink_metadata(&prior).is_ok_and(|meta| meta.is_dir());
    let Some(old_version) = old_version.filter(|version| prior.parent() == Some(install_root) && STABLE.is_match(version) && prior_is_folder) else {
        return Err(Error::new("Invalid current Botkins version directory."));
    };
    if !newer(update.version, &old_version) {
        return Err(Error::new("The release must be newer than the installed version."));
    }
    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(Error::new("The requested version directory already exists."));
    }
    archive::check(update.archive, &top)
        .map_err(|error| if error.message() == archive::OUTSIDE { Error::new("Unexpected paths in the signed release.") } else { error })?;
    let temp = make_temp(install_root, ".update-")?;
    let stage = temp.join(&top);
    let (mut installed, mut switched) = (false, false);
    let outcome = async {
        archive::extract(update.archive, &temp, &top)?;
        let sandbox = stage.join("chrome-sandbox");
        let plain = |path: &Path| std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file());
        if !std::fs::symlink_metadata(&stage).is_ok_and(|meta| meta.is_dir()) || !plain(&sandbox) || !plain(&stage.join("botkins-desktop")) {
            return Err(Error::new("Missing packaged Linux executable or sandbox."));
        }
        if update.verify_ownership {
            std::os::unix::fs::chown(&sandbox, Some(0), Some(0)).map_err(|error| Error::new(error.to_string()))?;
        }
        std::fs::set_permissions(&sandbox, std::fs::Permissions::from_mode(if update.verify_ownership { 0o4755 } else { 0o755 }))
            .map_err(|error| Error::new(error.to_string()))?;
        symlink(&prior, &temp.join("previous"))?;
        symlink(&target, &temp.join("next"))?;
        step(update, Step::Unpacked)?;
        rename(&stage, &target)?;
        installed = true;
        step(update, Step::Placed)?;
        replace_link(&temp.join("next"), update.current_link, &prior)?;
        switched = true;
        step(update, Step::Switched)?;
        call(update.runner, update.systemctl, &["restart", update.service]).await?;
        step(update, Step::Restarted)?;
        let until = Instant::now() + update.health_window;
        let mut initial: Option<String> = None;
        loop {
            call(update.runner, update.systemctl, &["is-active", "--quiet", update.service]).await?;
            let shown = call(update.runner, update.systemctl, &["show", "-p", "InvocationID", "--value", update.service]).await?;
            let invocation = js::trim(&shown.stdout).to_owned();
            if update.verify_ownership && !INVOCATION.is_match(&invocation) {
                return Err(Error::new("The new service has no running invocation."));
            }
            if initial.as_ref().is_some_and(|first| *first != invocation) {
                return Err(Error::new("The new Botkins service restarted during its health check."));
            }
            initial = Some(invocation);
            if Instant::now() >= until {
                break;
            }
            (update.pause)(Duration::from_secs(1)).await;
        }
        // Up and healthy: keep only this version and the one before it. After the restart and the
        // health window, so the service is never held back by it.
        prune_versions(install_root, update.current_link, &[top.clone(), prior_name.clone()]);
        step(update, Step::Healthy)
    }
    .await;
    if let Err(error) = &outcome {
        if error.code() == Some(crate::install::DIED) {
            // The process is gone: nothing here runs after it.
            return outcome;
        }
        if switched {
            // When this fails the new version is still in use, so it ends here: nothing of it is taken away.
            replace_link(&temp.join("previous"), update.current_link, &prior)?;
            let _ = update.runner.run(update.systemctl, &["reset-failed".to_owned(), update.service.to_owned()], None).await;
            call(update.runner, update.systemctl, &["restart", update.service]).await?;
        }
        if installed {
            fsx::remove_all(&target).map_err(|error| Error::new(error.to_string()))?;
        }
    }
    let _ = fsx::remove_all(&temp);
    outcome
}

fn step(update: &Update<'_>, step: Step) -> Result<()> {
    if update.after.is_some_and(|after| !after(step)) {
        return Err(Error::coded(crate::install::DIED, format!("The process ended after {step:?}.")));
    }
    Ok(())
}

/// The version a release page redirects to, when it is the project's own tag address.
pub fn version_of_location(location: &str) -> Option<String> {
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$").expect("a fixed pattern"));
    let tag = location.strip_prefix(&format!("{REPO}/releases/tag/"))?;
    TAG.captures(tag).map(|found| found[1].to_owned())
}

/// Where `/releases/latest` leads: the answer's `Location` header, or nothing. Not followed.
pub trait Page: Send + Sync {
    fn location<'a>(&'a self, url: &'a str) -> BoxFuture<'a, std::result::Result<String, String>>;
}

/// The network.
pub struct HttpPage {
    client: reqwest::Client,
}

impl Default for HttpPage {
    fn default() -> Self {
        let client = bk_trust::client()
            .user_agent("Botkins-systemd-updater")
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_default();
        Self { client }
    }
}

impl Page for HttpPage {
    fn location<'a>(&'a self, url: &'a str) -> BoxFuture<'a, std::result::Result<String, String>> {
        Box::pin(async move {
            let answer = self.client.get(url).send().await.map_err(|error| certificate_failure(&error).map_or_else(|| error.to_string(), str::to_owned))?;
            Ok(answer.headers().get("location").and_then(|value| value.to_str().ok()).unwrap_or("").to_owned())
        })
    }
}

/// What the administrator wrote in `/etc/botkins/update.json`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub install_root: PathBuf,
    pub current_link: PathBuf,
    pub service: String,
}

/// The fixed places the helper reads, and the user it counts as root.
pub struct Places<'a> {
    pub config: &'a Path,
    pub keyring: &'a Path,
    pub root_uid: u32,
    pub repo: &'a str,
    pub download_dir: &'a Path,
    /// Where the look at the folders above the files ends: `/`.
    pub top: &'a Path,
}

impl Places<'static> {
    pub fn real() -> Self {
        Self { config: Path::new(CONFIG), keyring: Path::new(KEYRING), root_uid: 0, repo: REPO, download_dir: Path::new("/tmp"), top: Path::new("/") }
    }
}

/// Reads the configuration, but only from files that root owns and nobody else can write.
pub fn read_config(places: &Places<'_>) -> Result<Config> {
    root_directory_to(places.config.parent().unwrap_or(Path::new("/")), places.root_uid, places.top)?;
    for file in [places.config, places.keyring] {
        let stat = std::fs::symlink_metadata(file).map_err(|error| Error::new(error.to_string()))?;
        if !stat.is_file() || stat.uid() != places.root_uid || stat.mode() & 0o022 != 0 {
            return Err(Error::new("Unsafe Botkins updater configuration."));
        }
    }
    let text = std::fs::read_to_string(places.config).map_err(|error| Error::new(error.to_string()))?;
    let value: serde_json::Value = serde_json::from_str(&text).map_err(|error| Error::new(error.to_string()))?;
    let get = |name: &str| value.get(name).and_then(serde_json::Value::as_str).unwrap_or("").to_owned();
    Ok(Config { install_root: PathBuf::from(get("installRoot")), current_link: PathBuf::from(get("currentLink")), service: get("service") })
}

/// What the helper does when it runs: finds the latest release, downloads it, checks it and installs it.
#[allow(clippy::too_many_arguments)]
pub async fn run_helper(
    places: &Places<'_>,
    arch: &str,
    page: &dyn Page,
    fetch: &dyn Fetch,
    runner: &dyn Runner,
    verify_ownership: bool,
    health_window: Duration,
    pause: &(dyn Fn(Duration) -> BoxFuture<'static, ()> + Send + Sync),
) -> Result<()> {
    let config = read_config(places)?;
    // The release page, not GitHub's API: the API answers an address that is not signed in only 60
    // times an hour, counted for everyone behind that address, so a server can be refused through
    // no fault of its own. /releases/latest leads to the latest release that is neither a draft
    // nor a pre-release. What is installed is decided below, by the signature on its checksums.
    let location = page.location(&format!("{}/releases/latest", places.repo)).await.map_err(Error::new)?;
    // Only the project's own address counts as an answer.
    let tag = location.strip_prefix(&format!("{}/releases/tag/", places.repo)).and_then(|tag| version_of_location(&format!("{REPO}/releases/tag/{tag}")));
    let Some(version) = tag else { return Err(Error::new("Cannot read the latest public Botkins release. Try again later.")) };
    let name = format!("{}.tar.gz", directory_name(&version, arch)?);
    let dir = make_temp(places.download_dir, "botkins-download-")?;
    let outcome = async {
        for file in [name.as_str(), "SHA256SUMS", "SHA256SUMS.asc"] {
            let url = format!("{}/releases/download/v{version}/{file}", places.repo);
            let status = fetch.get(&url, &dir.join(file)).await.map_err(|_| Error::new(format!("Failed to download {file}")))?;
            if status == 404 {
                return Err(Error::new(format!("Missing public release asset {file}")));
            }
            if !(200..300).contains(&status) {
                return Err(Error::new(format!("Failed to download {file}")));
            }
        }
        verify_release(runner, &dir, &name, places.keyring, FINGERPRINT).await?;
        perform_update(&Update {
            archive: &dir.join(&name),
            install_root: &config.install_root,
            current_link: &config.current_link,
            service: &config.service,
            version: &version,
            arch,
            runner,
            systemctl: "systemctl",
            verify_ownership,
            root_uid: places.root_uid,
            health_window,
            pause,
            after: None,
        })
        .await
    }
    .await;
    let _ = fsx::remove_all(&dir);
    outcome
}
