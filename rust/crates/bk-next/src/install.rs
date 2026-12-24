//! Finds, checks and installs the engine program (`providers/botkins/default/install.mjs`).
//!
//! 1. The Botkins-managed copy in the data folder (installed here before).
//! 2. A copy on the search path or in a usual folder, only when it is exactly the pinned version.
//! 3. The pinned release, downloaded into the data folder and checked against its SHA-256.
//!
//! Any other version is never used: the gateway's clean-up of the engine's own prompt text is
//! verified against the pinned one only.

use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use flate2::read::GzDecoder;
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use tokio::{
    fs,
    io::AsyncWriteExt,
    process::Command,
    time::{Instant, timeout, timeout_at},
};

use crate::failure::{Failure, Outcome};

/// The only engine version the harness runs (`ENGINE.version` and `ENGINE.minimum`).
pub const VERSION: &str = "2.3.2";
const RELEASE_BASE: &str = "https://github.com/anomalyco/opencode/releases/download/v";
const VERSION_TIMEOUT: Duration = Duration::from_secs(15);
/// The whole download may take this long (the release is about 100 MB).
pub const DOWNLOAD_LIMIT: Duration = Duration::from_secs(10 * 60);
/// A download that sends nothing for this long has stalled, and is stopped.
pub const IDLE_LIMIT: Duration = Duration::from_secs(60);

/// Codes of an engine that can't run, as the JavaScript's `EngineError` has them.
pub mod code {
    pub const OLD: &str = "BOTKINS_ENGINE_OLD";
    pub const MISSING: &str = "BOTKINS_ENGINE_MISSING";
    pub const UNSUPPORTED: &str = "BOTKINS_ENGINE_UNSUPPORTED";
    pub const DOWNLOAD: &str = "BOTKINS_ENGINE_DOWNLOAD";
    pub const CHECKSUM: &str = "BOTKINS_ENGINE_CHECKSUM";
}

fn engine_error(code: &str, message: &str) -> Failure {
    Failure::coded(code, message)
}

fn download_error(message: &str) -> Failure {
    engine_error(code::DOWNLOAD, message)
}

#[derive(Clone, Copy, Debug)]
struct Release {
    asset: &'static str,
    sha256: &'static str,
    archive: Archive,
}

#[derive(Clone, Copy, Debug)]
enum Archive {
    Zip,
    TarGz,
}

/// A program that was found, and the version it says it is ("" when it didn't say).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub file: PathBuf,
    pub version: String,
    /// Whether it is the pinned version.
    pub ok: bool,
}

/// Reads a program's version.
#[async_trait]
pub trait VersionProbe: Send + Sync {
    /// `None` when it can't be run or says no version.
    async fn version(&self, binary: &Path) -> Option<String>;
}

/// Runs `<program> --version`.
pub struct ProcessVersionProbe;

#[async_trait]
impl VersionProbe for ProcessVersionProbe {
    async fn version(&self, binary: &Path) -> Option<String> {
        // Even --version opens a log. Without HOME, OpenCode falls back to the login
        // account's real home and can fail before reporting a usable installed version.
        let home = tempfile::tempdir().ok()?;
        let mut command = Command::new(binary);
        command
            .arg("--version")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .env("TMPDIR", home.path())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        bk_base::os::complete_environment(command.as_std_mut());
        let output = timeout(VERSION_TIMEOUT, command.output()).await.ok()?.ok()?;
        if !output.status.success() {
            return None;
        }
        parse_version(&String::from_utf8_lossy(&output.stdout)).or_else(|| parse_version(&String::from_utf8_lossy(&output.stderr)))
    }
}

/// How a download ended badly.
#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// No answer, or one that isn't a release.
    NoAnswer,
    /// Too long in all, or nothing came for a while.
    Stalled,
    /// The disk didn't take it.
    Disk,
}

/// Fetches one file, and answers the SHA-256 of what it saved.
#[async_trait]
pub trait Downloader: Send + Sync {
    async fn download(&self, url: &str, destination: &Path, overall: Duration, idle: Duration) -> Result<String, Refused>;
}

/// Downloads over HTTP.
pub struct HttpDownloader {
    client: reqwest::Client,
}

impl HttpDownloader {
    pub fn new() -> Outcome<Self> {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::limited(5))
            .user_agent("botkins-harness")
            .build()
            .map_err(|_| download_error("Botkins couldn't install its harness engine."))?;
        Ok(Self { client })
    }
}

#[async_trait]
impl Downloader for HttpDownloader {
    async fn download(&self, url: &str, destination: &Path, overall: Duration, idle: Duration) -> Result<String, Refused> {
        let deadline = Instant::now() + overall;
        let response = timeout_at(deadline, timeout(idle, self.client.get(url).send()))
            .await
            .map_err(|_| Refused::Stalled)?
            .map_err(|_| Refused::Stalled)?
            .map_err(|_| Refused::NoAnswer)?;
        if !response.status().is_success() {
            return Err(Refused::NoAnswer);
        }
        let mut stream = response.bytes_stream();
        let mut file = fs::File::create(destination).await.map_err(|_| Refused::Disk)?;
        let mut hasher = Sha256::new();
        loop {
            let next = timeout_at(deadline, timeout(idle, stream.next())).await.map_err(|_| Refused::Stalled)?.map_err(|_| Refused::Stalled)?;
            let Some(chunk) = next else { break };
            let chunk = chunk.map_err(|_| Refused::NoAnswer)?;
            hasher.update(&chunk);
            file.write_all(&chunk).await.map_err(|_| Refused::Disk)?;
        }
        file.flush().await.map_err(|_| Refused::Disk)?;
        Ok(hex::encode(hasher.finalize()))
    }
}

/// What the install is told when it starts a download, so a turn can say so.
pub type OnInstall = Arc<dyn Fn() + Send + Sync>;

/// In the name of a folder in which an engine is put together.
const PART: &str = ".part-";

/// Such a folder, which is gone when the install ends, however it ends. A whole engine was moved out of it.
struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Where the engine program comes from.
pub struct EngineInstall {
    dir: PathBuf,
    probe: Arc<dyn VersionProbe>,
    downloader: Arc<dyn Downloader>,
    download: bool,
    platform: &'static str,
    arch: &'static str,
    base: String,
    on_install: OnInstall,
    overall: Duration,
    idle: Duration,
    /// One install at a time: a second caller waits for the first and finds its result.
    installing: tokio::sync::Mutex<()>,
}

impl EngineInstall {
    /// `dir` is the folder the managed copy lives in (`<engine data>/bin`).
    pub fn new(dir: PathBuf) -> Outcome<Self> {
        Ok(Self {
            dir,
            probe: Arc::new(ProcessVersionProbe),
            downloader: Arc::new(HttpDownloader::new()?),
            download: true,
            platform: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            base: RELEASE_BASE.to_owned(),
            on_install: Arc::new(|| {}),
            overall: DOWNLOAD_LIMIT,
            idle: IDLE_LIMIT,
            installing: tokio::sync::Mutex::new(()),
        })
    }

    /// False to never download.
    pub fn downloading(mut self, download: bool) -> Self {
        self.download = download;
        self
    }

    /// Called when a download starts.
    pub fn on_install(mut self, on_install: OnInstall) -> Self {
        self.on_install = on_install;
        self
    }

    /// Other backends and limits, for tests.
    pub fn with_backends(mut self, probe: Arc<dyn VersionProbe>, downloader: Arc<dyn Downloader>, base: &str, overall: Duration, idle: Duration) -> Self {
        self.probe = probe;
        self.downloader = downloader;
        self.base = base.to_owned();
        self.overall = overall;
        self.idle = idle;
        self
    }

    /// Where the managed copy of the pinned version is.
    pub fn managed(&self) -> PathBuf {
        self.dir.join(VERSION).join(binary_name())
    }

    async fn usable(&self, file: &Path) -> Found {
        // The exact release only: a prerelease (2.3.2-beta.1) or a custom build (2.3.2+fork) is not
        // the verified release, and its prompt text may not match the gateway's check.
        let version = self.probe.version(file).await.unwrap_or_default();
        Found { file: file.to_path_buf(), ok: version == VERSION, version }
    }

    /// The copies on the search path and in the usual folders, the pinned version first.
    async fn external(&self) -> Option<Found> {
        let mut seen = HashSet::new();
        let mut first: Option<Found> = None;
        let mut folders: Vec<PathBuf> = std::env::split_paths(&bk_rt::env::search_path().await).collect();
        if let Some(home) = bk_rt::env::home_dir() {
            folders.extend(bk_rt::env::usual_folders(&home));
        }
        for folder in folders {
            let file = folder.join(binary_name());
            if !seen.insert(file.clone()) || !bk_rt::env::runnable(&file) {
                continue;
            }
            let found = self.usable(&file).await;
            if found.ok {
                return Some(found);
            }
            if first.is_none() && !found.version.is_empty() {
                first = Some(found);
            }
        }
        first
    }

    /// Checks for an already-installed verified program without downloading.
    pub async fn find_installed(&self) -> Option<Found> {
        if self.managed().exists() {
            let found = self.usable(&self.managed()).await;
            if found.ok {
                return Some(found);
            }
        }
        self.external().await.filter(|found| found.ok)
    }

    /// Whether this platform has a release asset and downloads are on.
    pub fn can_download(&self) -> bool {
        self.download && release_for(self.platform, self.arch).is_some()
    }

    /// Whether the verified engine is already installed here or can be downloaded.
    pub async fn available(&self) -> bool {
        self.can_download() || self.find_installed().await.is_some()
    }

    /// The program to run. Fails with an engine code when none can run.
    pub async fn locate(&self) -> Outcome<Found> {
        if let Some(found) = self.find_installed_cheap().await? {
            return Ok(found);
        }
        let on_path = self.external().await;
        if !self.download {
            return Err(match on_path {
                Some(found) if !found.version.is_empty() => {
                    engine_error(code::OLD, &format!("The Botkins harness engine on this computer is version {}. It needs version {VERSION}.", found.version))
                }
                _ => engine_error(code::MISSING, "The Botkins harness engine isn't installed yet."),
            });
        }
        let _one = self.installing.lock().await;
        // A caller that waited finds what the first one installed.
        if let Some(found) = self.find_installed_cheap().await? {
            return Ok(found);
        }
        self.install().await
    }

    async fn find_installed_cheap(&self) -> Outcome<Option<Found>> {
        Ok(self.find_installed().await)
    }

    /// Downloads the pinned release into the data folder, checks its SHA-256 and unpacks it.
    async fn install(&self) -> Outcome<Found> {
        let release = release_for(self.platform, self.arch).ok_or_else(|| {
            engine_error(
                code::UNSUPPORTED,
                &format!("The Botkins harness engine has no release for this computer ({} {}).", node_platform(self.platform), node_arch(self.arch)),
            )
        })?;
        let folder = self.dir.join(VERSION);
        self.clear_parts().await;
        let staging = Staging(self.dir.join(format!("{VERSION}{PART}{}", std::process::id())));
        make_private_dir(&staging.0).map_err(|_| download_error("Botkins couldn't install its harness engine."))?;
        let result = self.fetch_into(&release, &staging.0, &folder).await;
        result.map_err(|error| if error.code.is_some() { error } else { download_error("Botkins couldn't install its harness engine.") })?;
        let found = self.usable(&self.managed()).await;
        if !found.ok {
            return Err(download_error("The Botkins harness engine didn't start after it was installed."));
        }
        Ok(found)
    }

    /// Removes what an install that was cut off left behind. One harness has this folder, and it installs one at a time.
    async fn clear_parts(&self) {
        let Ok(mut entries) = fs::read_dir(&self.dir).await else { return };
        while let Ok(Some(entry)) = entries.next_entry().await {
            if entry.file_name().to_string_lossy().contains(PART) {
                let _ = fs::remove_dir_all(entry.path()).await;
            }
        }
    }

    async fn fetch_into(&self, release: &Release, staging: &Path, folder: &Path) -> Outcome<()> {
        let archive = staging.join(release.asset);
        (self.on_install)();
        // A download that takes too long in all, or sends nothing for a while, is stopped: a turn never waits forever.
        let url = format!("{}{VERSION}/{}", self.base, release.asset);
        let sha = self.downloader.download(&url, &archive, self.overall, self.idle).await.map_err(|refused| match refused {
            Refused::Stalled => download_error("The Botkins harness engine download stalled. Check the internet connection and try again."),
            Refused::NoAnswer => download_error("Botkins couldn't download its harness engine. Check the internet connection and try again."),
            Refused::Disk => download_error("Botkins couldn't install its harness engine."),
        })?;
        if sha != release.sha256 {
            return Err(engine_error(code::CHECKSUM, "The Botkins harness engine download didn't match its checksum, so it wasn't installed."));
        }
        let (packed, into, kind) = (archive.clone(), staging.to_path_buf(), release.archive);
        tokio::task::spawn_blocking(move || extract_archive(&packed, &into, kind))
            .await
            .map_err(|_| download_error("Botkins couldn't unpack its harness engine."))?
            .map_err(|_| download_error("Botkins couldn't unpack its harness engine."))?;
        let _ = fs::remove_file(&archive).await;
        let file = find_binary(staging).ok_or_else(|| download_error("The Botkins harness engine download had no program in it."))?;
        make_executable(&file).map_err(|_| download_error("Botkins couldn't install its harness engine."))?;
        let target = staging.join(binary_name());
        if file != target {
            fs::rename(&file, &target).await.map_err(|_| download_error("Botkins couldn't install its harness engine."))?;
        }
        let _ = fs::remove_dir_all(folder).await;
        fs::rename(staging, folder).await.map_err(|_| download_error("Botkins couldn't install its harness engine."))?;
        Ok(())
    }
}

/// The version a program prints ("opencode v2.3.2"): the first word that is one.
pub fn parse_version(output: &str) -> Option<String> {
    output.split_whitespace().find_map(|word| {
        let version = word.strip_prefix('v').unwrap_or(word);
        let release = version.split(['-', '+']).next().unwrap_or_default();
        let numbers: Vec<&str> = release.split('.').collect();
        (numbers.len() == 3 && numbers.iter().all(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))).then(|| version.to_owned())
    })
}

/// -1, 0 or 1 as version `a` is older, the same or newer than `b`.
pub fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let parts = |version: &str| -> Vec<i64> { version.split('-').next().unwrap_or_default().split('.').map(|part| part.parse().unwrap_or(0)).collect() };
    let (x, y) = (parts(a), parts(b));
    (0..x.len().max(y.len()))
        .map(|at| x.get(at).copied().unwrap_or(0).cmp(&y.get(at).copied().unwrap_or(0)))
        .find(|order| order.is_ne())
        .unwrap_or(std::cmp::Ordering::Equal)
}

fn node_platform(os: &str) -> &str {
    match os {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn node_arch(arch: &str) -> &str {
    match arch {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

fn release_for(os: &str, arch: &str) -> Option<Release> {
    Some(match (os, arch) {
        ("macos", "aarch64") => {
            Release { asset: "opencode-darwin-arm64.zip", sha256: "31ab5a06a29edc7e49b895f35c2b64ebfe7c7f0437b0f2581b006efcd79fee1a", archive: Archive::Zip }
        }
        ("macos", "x86_64") => {
            Release { asset: "opencode-darwin-x64.zip", sha256: "1875a6d1106702f04c9468831563c061bd00337f891a1b4a6cd151155e6aaf5c", archive: Archive::Zip }
        }
        ("linux", "aarch64") => Release {
            asset: "opencode-linux-arm64.tar.gz",
            sha256: "9d10185acdb72336e086e699ca363a6065f410fd3c1caed0dc8046e95ac06ccb",
            archive: Archive::TarGz,
        },
        ("linux", "x86_64") => {
            Release { asset: "opencode-linux-x64.tar.gz", sha256: "563b5d663637226b6e3bb4bb6803281bc39b0d2cd88db06d674b6420aab009b0", archive: Archive::TarGz }
        }
        ("windows", "aarch64") => {
            Release { asset: "opencode-windows-arm64.zip", sha256: "13dabbf6874c8abfc7ff44bee0e64c3758e918a0e27f56f74173c353d56a842d", archive: Archive::Zip }
        }
        ("windows", "x86_64") => {
            Release { asset: "opencode-windows-x64.zip", sha256: "8ad59f1992a0594d8bd72b5ed3be1f5bfffcd9d1756853eec7e5d3141c25be1f", archive: Archive::Zip }
        }
        _ => return None,
    })
}

fn extract_archive(archive_path: &Path, destination: &Path, archive: Archive) -> std::io::Result<()> {
    // Read from the file as it is unpacked: the archive is large, and the host's memory is not for it.
    let packed = std::io::BufReader::new(std::fs::File::open(archive_path)?);
    let unsafe_path = || std::io::Error::new(std::io::ErrorKind::InvalidData, "an unsafe path");
    match archive {
        Archive::Zip => {
            let mut archive = zip::ZipArchive::new(packed).map_err(std::io::Error::other)?;
            for index in 0..archive.len() {
                let mut entry = archive.by_index(index).map_err(std::io::Error::other)?;
                let relative = entry.enclosed_name().ok_or_else(unsafe_path)?;
                safe_relative(&relative).then_some(()).ok_or_else(unsafe_path)?;
                let output = destination.join(relative);
                if entry.is_dir() {
                    std::fs::create_dir_all(&output)?;
                    continue;
                }
                if let Some(parent) = output.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let mut file = std::fs::File::create(&output)?;
                std::io::copy(&mut entry, &mut file)?;
            }
        }
        Archive::TarGz => {
            let mut archive = tar::Archive::new(GzDecoder::new(packed));
            for entry in archive.entries()? {
                let mut entry = entry?;
                let relative = entry.path()?.into_owned();
                safe_relative(&relative).then_some(()).ok_or_else(unsafe_path)?;
                entry.unpack_in(destination)?;
            }
        }
    }
    Ok(())
}

fn safe_relative(path: &Path) -> bool {
    !(path.is_absolute() || path.components().any(|component| matches!(component, Component::ParentDir | Component::Prefix(_))))
}

/// The program in an unpacked release, at most two folders down.
fn find_binary(root: &Path) -> Option<PathBuf> {
    fn look(directory: &Path, depth: usize) -> Option<PathBuf> {
        for entry in std::fs::read_dir(directory).ok()?.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            if path.is_file() && (name == "opencode" || name == "opencode.exe") {
                return Some(path);
            }
            if path.is_dir()
                && depth < 2
                && let Some(found) = look(&path, depth + 1)
            {
                return Some(found);
            }
        }
        None
    }
    look(root, 0)
}

fn binary_name() -> &'static str {
    if cfg!(windows) { "opencode.exe" } else { "opencode" }
}

#[cfg(unix)]
fn make_private_dir(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(path)
}

#[cfg(not(unix))]
fn make_private_dir(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(path)
}

#[cfg(unix)]
fn make_executable(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, io::Write, sync::Mutex};

    use tempfile::TempDir;

    use super::*;

    struct FakeProbe(HashMap<PathBuf, String>);

    #[cfg(unix)]
    #[tokio::test]
    async fn a_version_probe_has_a_writable_disposable_home() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new().unwrap();
        let binary = dir.path().join("probe");
        std::fs::write(
            &binary,
            r#"#!/bin/sh
[ "$1" = --version ] && [ -d "$HOME" ] && [ "$USERPROFILE" = "$HOME" ] && [ "$TMPDIR" = "$HOME" ] || exit 3
echo test > "$HOME/log" || exit 4
printf %s "$HOME" > "$0.home"
echo 2.3.2
"#,
        )
        .unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(ProcessVersionProbe.version(&binary).await.as_deref(), Some("2.3.2"));
        let home = std::fs::read_to_string(binary.with_extension("home")).unwrap();
        assert!(!home.is_empty() && !Path::new(&home).exists());
    }

    #[async_trait]
    impl VersionProbe for FakeProbe {
        async fn version(&self, binary: &Path) -> Option<String> {
            self.0.get(binary).cloned()
        }
    }

    /// Saves a tar.gz that holds a program, and says the checksum it is expected to have.
    struct Archive {
        sha: String,
        stall: bool,
        asked: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl Downloader for Archive {
        async fn download(&self, url: &str, destination: &Path, _overall: Duration, _idle: Duration) -> Result<String, Refused> {
            self.asked.lock().map_err(|_| Refused::Disk)?.push(url.to_owned());
            if self.stall {
                return Err(Refused::Stalled);
            }
            let mut tarball = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
            let body = b"#!/bin/sh\necho 2.3.2\n";
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            tarball.append_data(&mut header, "pkg/opencode", &body[..]).map_err(|_| Refused::Disk)?;
            let bytes = tarball.into_inner().and_then(|encoder| encoder.finish()).map_err(|_| Refused::Disk)?;
            std::fs::File::create(destination).and_then(|mut file| file.write_all(&bytes)).map_err(|_| Refused::Disk)?;
            Ok(self.sha.clone())
        }
    }

    fn install(dir: &Path, probe: HashMap<PathBuf, String>, downloader: Archive, download: bool) -> EngineInstall {
        let mut install = EngineInstall::new(dir.to_path_buf()).unwrap().downloading(download).with_backends(
            Arc::new(FakeProbe(probe)),
            Arc::new(downloader),
            "http://engine.test/v",
            Duration::from_secs(5),
            Duration::from_secs(1),
        );
        // These tests are about the managed folder, not the computer's own copies.
        install.platform = "linux";
        install.arch = "x86_64";
        install
    }

    fn release_sha() -> String {
        release_for("linux", "x86_64").map(|release| release.sha256.to_owned()).unwrap_or_default()
    }

    #[test]
    fn a_version_is_read_however_the_program_says_it() {
        for (said, version) in [
            ("opencode v2.3.2\n", Some("2.3.2")),
            ("2.3.2", Some("2.3.2")),
            ("opencode 2.3.2-beta.1", Some("2.3.2-beta.1")),
            ("1.0", None),
            ("no version here", None),
        ] {
            assert_eq!(parse_version(said).as_deref(), version, "{said}");
        }
    }

    #[test]
    fn versions_compare_by_number() {
        use std::cmp::Ordering::*;
        assert_eq!(compare_versions("2.3.2", "2.3.10"), Less);
        assert_eq!(compare_versions("2.3.2-beta.1", "2.3.2"), Equal);
        assert_eq!(compare_versions("3", "2.9.9"), Greater);
    }

    #[tokio::test]
    async fn the_managed_copy_is_used_when_it_is_the_pinned_version() {
        let temporary = TempDir::new().unwrap();
        let managed = temporary.path().join(VERSION).join(binary_name());
        std::fs::create_dir_all(managed.parent().unwrap()).unwrap();
        std::fs::write(&managed, b"x").unwrap();
        let archive = Archive { sha: String::new(), stall: false, asked: Mutex::default() };
        let found = install(temporary.path(), HashMap::from([(managed.clone(), VERSION.to_owned())]), archive, false).locate().await.unwrap();
        assert_eq!((found.file, found.ok), (managed, true));
    }

    #[tokio::test]
    async fn a_missing_engine_is_said_the_botkins_way_without_a_download() {
        let temporary = TempDir::new().unwrap();
        let archive = Archive { sha: String::new(), stall: false, asked: Mutex::default() };
        let error = install(temporary.path(), HashMap::new(), archive, false).locate().await.unwrap_err();
        assert_eq!(error.message, "The Botkins harness engine isn't installed yet.");
        assert_eq!(error.code.as_deref(), Some(code::MISSING));
    }

    #[tokio::test]
    async fn the_pinned_release_is_downloaded_checked_and_unpacked() {
        let temporary = TempDir::new().unwrap();
        let archive = Archive { sha: release_sha(), stall: false, asked: Mutex::default() };
        let told = Arc::new(Mutex::new(0));
        let target = temporary.path().join(VERSION).join(binary_name());
        let probe = HashMap::from([(target.clone(), VERSION.to_owned())]);
        let counted = told.clone();
        let engine = install(temporary.path(), probe, archive, true).on_install(Arc::new(move || {
            if let Ok(mut count) = counted.lock() {
                *count += 1;
            }
        }));
        let found = engine.locate().await.unwrap();
        assert_eq!(found.file, target);
        assert!(target.is_file());
        assert_eq!(*told.lock().unwrap(), 1);
        assert!(!temporary.path().join(format!("{VERSION}.part-{}", std::process::id())).exists());
    }

    #[tokio::test]
    async fn a_download_that_does_not_match_its_checksum_is_not_installed() {
        let temporary = TempDir::new().unwrap();
        let archive = Archive { sha: "00".repeat(32), stall: false, asked: Mutex::default() };
        let error = install(temporary.path(), HashMap::new(), archive, true).locate().await.unwrap_err();
        assert_eq!(error.code.as_deref(), Some(code::CHECKSUM));
        assert!(!temporary.path().join(VERSION).exists());
    }

    #[tokio::test]
    async fn a_stalled_download_says_so() {
        let temporary = TempDir::new().unwrap();
        let archive = Archive { sha: String::new(), stall: true, asked: Mutex::default() };
        let error = install(temporary.path(), HashMap::new(), archive, true).locate().await.unwrap_err();
        assert_eq!(error.message, "The Botkins harness engine download stalled. Check the internet connection and try again.");
    }
}
