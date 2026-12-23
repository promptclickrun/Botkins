//! Installing the Proton Pass command-line tool the app has pinned, and checking it again at each
//! start (`mobile/link-host/proton-install.mjs`). The download is checked by size and SHA-256 before
//! anything of it is kept, and only the pinned files in the pinned place count as installed.

use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use bk_base::{Value, json};
use flate2::read::DeflateDecoder;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

use super::pins::{Pin as Pinned, VERSION, pin_for};
use crate::tools::{Failure, this_platform};

pub const PROTON_DOWNLOADS: &str = "https://proton.me/download/pass-cli";
pub const PROTON_GUIDE: &str = "https://protonpass.github.io/pass-cli/get-started/installation/";
const MAX_FILE: u64 = 80 * 1024 * 1024;
const WINDOWS_FILES: [&str; 2] = ["pass-cli.exe", "libcrypto-3-x64.dll"];

fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unverified() -> Failure {
    Failure::new("Botkins couldn't verify the Proton Pass download.")
}

/// The files of the Windows archive: only regular files with the two exact expected names, never
/// arbitrary paths. With `hashes`, each file must match its hash.
pub fn unzip_pass_cli(zip: &[u8], hashes: Option<&[(String, String)]>) -> Result<Vec<(String, Vec<u8>)>, Failure> {
    unzip(zip, hashes).ok_or_else(unverified)
}

fn unzip(zip: &[u8], hashes: Option<&[(String, String)]>) -> Option<Vec<(String, Vec<u8>)>> {
    let u16_at = |at: usize| zip.get(at..at + 2).map(|bytes| u64::from(u16::from_le_bytes([bytes[0], bytes[1]])));
    let u32_at = |at: usize| zip.get(at..at + 4).map(|bytes| u64::from(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])));
    let floor = zip.len().saturating_sub(65_557);
    let mut end = zip.len().checked_sub(22)?;
    while end >= floor && (u32_at(end)? != 0x0605_4b50 || end as u64 + 22 + u16_at(end + 20)? != zip.len() as u64) {
        end = end.checked_sub(1)?;
    }
    if end < floor || u32_at(end + 4)? != 0 || u16_at(end + 8)? != 2 || u16_at(end + 10)? != 2 {
        return None;
    }
    let start = u32_at(end + 16)?;
    if start + u32_at(end + 12)? != end as u64 {
        return None;
    }
    let mut central = start;
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut ranges: Vec<(u64, u64)> = Vec::new();
    for _ in 0..WINDOWS_FILES.len() {
        let c = usize::try_from(central).ok()?;
        if central + 46 > end as u64 || u32_at(c)? != 0x0201_4b50 {
            return None;
        }
        let (flags, method) = (u16_at(c + 8)?, u16_at(c + 10)?);
        let (compressed, size) = (u32_at(c + 20)?, u32_at(c + 24)?);
        let length = u16_at(c + 28)?;
        let local = u32_at(c + 42)?;
        let kind = u32_at(c + 38)? >> 28;
        let name_bytes = zip.get(c + 46..c + 46 + usize::try_from(length).ok()?).unwrap_or(&[]);
        let name = String::from_utf8_lossy(name_bytes).into_owned();
        let l = usize::try_from(local).ok()?;
        let local_name = zip.get(l + 30..).map_or(&[][..], |rest| &rest[..rest.len().min(length as usize)]);
        if flags & 1 != 0
            || (kind != 0 && kind != 8)
            || u16_at(c + 34)? != 0
            || !WINDOWS_FILES.contains(&name.as_str())
            || files.iter().any(|(have, _)| *have == name)
            || !(1..=MAX_FILE).contains(&size)
            || local + 30 > start
            || u32_at(l)? != 0x0403_4b50
            || u16_at(l + 6)? != flags
            || u16_at(l + 8)? != method
            || u16_at(l + 26)? != length
            || String::from_utf8_lossy(local_name) != name
        {
            return None;
        }
        let data = local + 30 + length + u16_at(l + 28)?;
        let last = data + compressed;
        if last > start || ranges.iter().any(|(a, b)| local < *b && last > *a) {
            return None;
        }
        ranges.push((local, last));
        let raw = zip.get(usize::try_from(data).ok()?..usize::try_from(last).ok()?)?;
        let bytes = match method {
            0 => raw.to_vec(),
            8 => {
                let mut out = Vec::new();
                DeflateDecoder::new(raw).take(size + 1).read_to_end(&mut out).ok()?;
                out
            }
            _ => return None,
        };
        if bytes.len() as u64 != size {
            return None;
        }
        if let Some(hashes) = hashes
            && hashes.iter().find(|(file, _)| *file == name).map(|(_, hash)| hash.as_str()) != Some(digest(&bytes).as_str())
        {
            return None;
        }
        files.push((name, bytes));
        central += 46 + length + u16_at(c + 30)? + u16_at(c + 32)?;
    }
    (central == end as u64).then_some(files)
}

/// Why the app can't install Proton Pass on a system, or nothing when it can.
pub fn unsupported_proton(platform: &str, arch: &str, glibc: bool) -> Option<String> {
    if platform == "linux" && !glibc {
        return Some("Proton Pass setup isn't supported on Alpine or other Linux systems without glibc.".into());
    }
    if platform == "win32" && arch == "arm64" {
        return Some("Proton Pass setup isn't supported on Windows on Arm.".into());
    }
    if pin_for(&format!("{platform}-{arch}")).is_none() {
        return Some("Proton Pass setup isn't supported on this computer.".into());
    }
    None
}

/// A download in progress.
pub struct Download {
    /// Whether the server said the file is there.
    pub ok: bool,
    pub body: Option<Pin<Box<dyn AsyncRead + Send>>>,
}

/// Fetches a file. It must not follow a redirect: the address is the one the app pinned.
pub trait Fetch: Send + Sync {
    fn get<'a>(&'a self, url: &'a str) -> Pin<Box<dyn Future<Output = std::io::Result<Download>> + Send + 'a>>;
}

/// What an install is about, as the phone is shown it before it agrees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub version: String,
    pub url: String,
    pub sha256: String,
    pub destination: PathBuf,
    pub size_bytes: u64,
}

impl Plan {
    pub fn to_json(&self) -> Value {
        json!({ "version": self.version, "url": self.url, "sha256": self.sha256, "destination": self.destination.to_string_lossy(), "sizeBytes": self.size_bytes })
    }
}

/// How an installer is made.
pub struct InstallerOptions {
    pub dir: PathBuf,
    /// "darwin", "linux" or "win32"; this system's by default.
    pub platform: Option<String>,
    /// The CPU as Node names it ("x64", "arm64"); this one's by default.
    pub arch: Option<String>,
    pub glibc: Option<bool>,
    /// A pin other than the app's own (a test's).
    pub pin: Option<Pinned>,
    pub fetcher: Arc<dyn Fetch>,
}

/// The managed copy of the Proton Pass tool.
pub struct ProtonInstaller {
    dir: PathBuf,
    destination: PathBuf,
    pin: Option<Pinned>,
    unsupported: Option<String>,
    fetcher: Arc<dyn Fetch>,
    verified: Mutex<HashMap<PathBuf, String>>,
    tampered: Mutex<bool>,
    verifying: tokio::sync::Mutex<()>,
}

fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

impl ProtonInstaller {
    pub fn new(options: InstallerOptions) -> Self {
        let this = this_platform();
        let platform = options.platform.unwrap_or_else(|| this.to_owned());
        let mut arch = options.arch.unwrap_or_else(|| node_arch().to_owned());
        if platform == "win32"
            && this == "win32"
            && ["PROCESSOR_ARCHITEW6432", "PROCESSOR_ARCHITECTURE"].iter().any(|name| std::env::var(name).is_ok_and(|cpu| cpu.eq_ignore_ascii_case("arm64")))
        {
            arch = "arm64".into();
        }
        let glibc = options.glibc.unwrap_or(platform != this || platform != "linux" || cfg!(target_env = "gnu"));
        let unsupported = unsupported_proton(&platform, &arch, glibc);
        let pin = options.pin.or_else(|| pin_for(&format!("{platform}-{arch}")));
        let destination = options.dir.join(VERSION);
        Self {
            dir: options.dir,
            destination,
            pin,
            unsupported,
            fetcher: options.fetcher,
            verified: Mutex::default(),
            tampered: Mutex::new(false),
            verifying: tokio::sync::Mutex::new(()),
        }
    }

    /// Why this computer can't have the tool installed by the app.
    pub fn unsupported(&self) -> Option<&str> {
        self.unsupported.as_deref()
    }

    /// Whether the installed copy failed its check: the person is told to install it again.
    pub fn tampered(&self) -> bool {
        *self.tampered.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// What an install would do. Runs nothing.
    pub fn plan(&self) -> Result<Plan, Failure> {
        if let Some(reason) = &self.unsupported {
            return Err(Failure::new(reason.as_str()));
        }
        let Some(pin) = &self.pin else { return Err(Failure::new("Proton Pass setup isn't supported on this computer.")) };
        Ok(Plan {
            version: VERSION.into(),
            url: format!("{PROTON_DOWNLOADS}/{VERSION}/{}", pin.asset),
            sha256: pin.sha256.clone(),
            destination: self.destination.clone(),
            size_bytes: pin.size_bytes,
        })
    }

    /// The installed program, when every pinned file is there, whole, and nothing else is.
    pub async fn installed(&self) -> Option<PathBuf> {
        let _one_at_a_time = self.verifying.lock().await;
        let (destination, pin) = (self.destination.clone(), self.pin.clone()?);
        if self.unsupported.is_some() {
            return None;
        }
        let mut verified = std::mem::take(&mut *self.verified.lock().unwrap_or_else(std::sync::PoisonError::into_inner));
        let (found, verified, tampered) = tokio::task::spawn_blocking(move || {
            let outcome = verify(&destination, &pin, &mut verified);
            if outcome.0.is_none() {
                verified.clear();
            }
            (outcome.0, verified, outcome.1)
        })
        .await
        .unwrap_or((None, HashMap::new(), true));
        *self.verified.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = verified;
        *self.tampered.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = tampered;
        found
    }

    /// Downloads and installs the pinned copy. `sha256` is the hash the person agreed to.
    pub async fn install(&self, sha256: &str, cancel: &CancellationToken) -> Result<(), Failure> {
        let plan = self.plan()?;
        if sha256 != plan.sha256 {
            return Err(Failure::new("Review the install plan before installing Proton Pass."));
        }
        let aborted = || Failure::plain("This was stopped.");
        if cancel.is_cancelled() {
            return Err(aborted());
        }
        fs::create_dir_all(&self.dir).map_err(|error| Failure::plain(error.to_string()))?;
        let stage = make_stage(&self.dir).map_err(|error| Failure::plain(error.to_string()))?;
        // Five minutes, or the person stops it. The stage is removed in every case, also when the
        // work is dropped half way, as the JavaScript's `finally` does.
        let result = tokio::select! {
            result = self.stage_and_place(&plan, &stage, cancel) => result,
            () = cancel.cancelled() => Err(aborted()),
            () = tokio::time::sleep(Duration::from_secs(5 * 60)) => Err(aborted()),
        };
        clear(&stage).await;
        result
    }

    async fn stage_and_place(&self, plan: &Plan, stage: &Path, cancel: &CancellationToken) -> Result<(), Failure> {
        let Some(pin) = &self.pin else { return Err(unverified()) };
        let exe = stage.join("pass-cli");
        let download = if pin.files.is_some() { stage.join("download.zip") } else { exe.clone() };
        let response = self.fetcher.get(&plan.url).await.map_err(|error| Failure::plain(error.to_string()))?;
        let Some(mut body) = response.body.filter(|_| response.ok) else { return Err(Failure::new("Botkins couldn't download Proton Pass.")) };
        let mut out = tokio::fs::OpenOptions::new();
        out.write(true).create_new(true);
        #[cfg(unix)]
        out.mode(0o600);
        let mut out = out.open(&download).await.map_err(|error| Failure::plain(error.to_string()))?;
        let mut length = 0u64;
        let mut sha = Sha256::new();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let count = body.read(&mut chunk).await.map_err(|error| Failure::plain(error.to_string()))?;
            if count == 0 {
                break;
            }
            length += count as u64;
            if length > plan.size_bytes {
                return Err(unverified());
            }
            sha.update(&chunk[..count]);
            out.write_all(&chunk[..count]).await.map_err(|error| Failure::plain(error.to_string()))?;
        }
        out.flush().await.map_err(|error| Failure::plain(error.to_string()))?;
        drop(out);
        let hash: String = sha.finalize().iter().map(|byte| format!("{byte:02x}")).collect();
        if length != plan.size_bytes || hash != plan.sha256 {
            return Err(unverified());
        }
        if let Some(files) = &pin.files {
            let zip = fs::read(&download).map_err(|error| Failure::plain(error.to_string()))?;
            for (name, bytes) in unzip_pass_cli(&zip, Some(files))? {
                write_new(&stage.join(name), &bytes, 0o700).map_err(|error| Failure::plain(error.to_string()))?;
            }
            fs::remove_file(&download).map_err(|error| Failure::plain(error.to_string()))?;
        } else {
            set_mode(&exe, 0o700).map_err(|error| Failure::plain(error.to_string()))?;
        }
        if cancel.is_cancelled() {
            return Err(Failure::plain("This was stopped."));
        }
        if self.installed().await.is_none() {
            let _ = fs::remove_dir_all(&self.destination);
            fs::rename(stage, &self.destination).map_err(|error| Failure::plain(error.to_string()))?;
        }
        Ok(())
    }
}

fn make_stage(dir: &Path) -> std::io::Result<PathBuf> {
    let stage = dir.join(format!(".install-{}", &bk_base::uuid()[..8]));
    let mut builder = fs::DirBuilder::new();
    bk_base::os::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&stage)?;
    Ok(stage)
}

/// Removes the folder of an install that ended, and all of it: a write that was under way when the work was dropped ends on
/// a thread of its own, and can still put a file in the folder while it is removed.
async fn clear(stage: &Path) {
    for _ in 0..200 {
        let _ = fs::remove_dir_all(stage);
        if !stage.exists() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn write_new(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
    #[cfg(not(unix))]
    let _ = mode;
    options.open(path)?.write_all(bytes)
}

fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
        Ok(())
    }
}

/// The program's path and whether the copy failed its check.
fn verify(destination: &Path, pin: &Pinned, verified: &mut HashMap<PathBuf, String>) -> (Option<PathBuf>, bool) {
    let start = if pin.files.is_some() { "pass-cli.exe" } else { "pass-cli" };
    let folder = match fs::symlink_metadata(destination) {
        Ok(folder) => folder,
        Err(error) => return (None, error.kind() != std::io::ErrorKind::NotFound),
    };
    let result = (|| {
        if !folder.is_dir() {
            return None;
        }
        let expected: Vec<(String, String)> = pin.files.clone().unwrap_or_else(|| vec![(start.to_owned(), pin.sha256.clone())]);
        let actual: Vec<String> = fs::read_dir(destination).ok()?.filter_map(|entry| entry.ok()?.file_name().into_string().ok()).collect();
        if actual.len() != expected.len() || expected.iter().any(|(name, _)| !actual.contains(name)) {
            return None;
        }
        for (name, hash) in &expected {
            let file = destination.join(name);
            let stat = fs::symlink_metadata(&file).ok()?;
            if !stat.is_file() || stat.len() > MAX_FILE {
                return None;
            }
            #[cfg(unix)]
            if name == start && pin.files.is_none() && std::os::unix::fs::PermissionsExt::mode(&stat.permissions()) & 0o100 == 0 {
                return None;
            }
            let stamp = stamp_of(&stat);
            if verified.get(&file) != Some(&stamp) {
                let mut sha = Sha256::new();
                let mut reader = fs::File::open(&file).ok()?;
                let mut buffer = vec![0u8; 64 * 1024];
                loop {
                    let count = reader.read(&mut buffer).ok()?;
                    if count == 0 {
                        break;
                    }
                    sha.update(&buffer[..count]);
                }
                let found: String = sha.finalize().iter().map(|byte| format!("{byte:02x}")).collect();
                if found != *hash {
                    return None;
                }
                verified.insert(file, stamp);
            }
        }
        Some(destination.join(start))
    })();
    match result {
        Some(path) => (Some(path), false),
        None => (None, true),
    }
}

fn stamp_of(stat: &fs::Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{}:{}:{}:{}:{}:{}", stat.dev(), stat.ino(), stat.ctime(), stat.ctime_nsec(), stat.mtime(), stat.mtime_nsec(), stat.size())
    }
    #[cfg(not(unix))]
    {
        format!("{:?}:{}", stat.modified().ok(), stat.len())
    }
}
