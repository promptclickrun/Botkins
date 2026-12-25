//! Which WebKit draws: the Mac's own, or one pinned build (Playwright's) in `<data>/tools/webkit/`,
//! downloaded the first time a bot needs it and checked against its SHA-256. On Linux the libraries the
//! computer lacks are fetched beside it with `apt-get download`, which needs no root.

use std::collections::BTreeSet;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

use bk_base::{Error, Json as _, Result, Value, refuse};
use sha2::{Digest, Sha256};
use tokio::process::Command;

/// Playwright's WebKit build this host drives.
pub const REVISION: &str = "2413";
const MIRRORS: [&str; 3] = [
    "https://cdn.playwright.dev/dbazure/download/playwright",
    "https://playwright.download.prss.microsoft.com/dbazure/download/playwright",
    "https://cdn.playwright.dev",
];
/// The archive of each system, `webkit-<key>.zip`, and its SHA-256.
const BUILDS: [(&str, &str); 15] = [
    ("ubuntu-22.04", "8f61cceba0569eae6ccf7f9df6de219c250fbbd736e458ccbc1613804d7153f1"),
    ("ubuntu-22.04-arm64", "7ecb09b2452a1d20dbb2c092d2f7158d6ca556a099062a63144ac0c5c93ca07d"),
    ("ubuntu-24.04", "16c5b6a01d0208bb79e554f0d18d43099c98530ad0598f3b594e71e759c801ea"),
    ("ubuntu-24.04-arm64", "006ca853dc029070ed610c2fb866f7fb765162b1ab4ca039a6dd90c89ae2c2a5"),
    ("ubuntu-26.04", "bc42f3981a751908be69651e9e650471298db79e4c739222f591ed04fc3fcd08"),
    ("ubuntu-26.04-arm64", "88a199d4d020b105b2fea3304d438970bbd15de3109a225cd31be856dcf2dc0d"),
    ("debian-12", "e0a35320d1aa151322f0dae2d8b950e0da40d3a73438bd58e5eda299fe677ebd"),
    ("debian-12-arm64", "272b73c2cb03717355afd0ae78f4c85b3c3fbbde06fbca03600fc28260a06916"),
    ("debian-13", "1a6392f1b0f3196f029d1bdb2459dedfc0604d632e33e014fd5d16676eb27346"),
    ("debian-13-arm64", "8eb4783a3d6d01c990806ea34e649df6db29de58b9bc785ea6acc77ab16127db"),
    ("mac-15", "2fc8ce6c7db5b61c428028486ff1976c68174913d6ab1df33e59fc7a995148b7"),
    ("mac-15-arm64", "2f8f07eee3a47d32d04631d8c1ee6eb45897634541bb374aedc33aff67bd770b"),
    ("mac-26", "ab42a5d279a4c283edee710c8d0211b6315ed24739e98ce62d14fc4387fc50b5"),
    ("mac-26-arm64", "33342756fbc4a5252ba0d0ca3a8d98fd6ede82f4abad7bdef6b3196b3832cecf"),
    ("win64", "f795a2955469a3f21cca805b4e9b891a88621a35a4f7a291527036dc39affa4f"),
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Engine {
    /// The Mac's own WebKit.
    System,
    /// The downloaded build in this folder.
    Downloaded(PathBuf),
}

fn folder(data: &Path) -> PathBuf {
    data.join("tools").join("webkit").join(REVISION)
}

/// The WebKit that is here now. A download that was needed once is used from then on.
pub fn installed(data: &Path) -> Option<Engine> {
    let dir = folder(data);
    if dir.join("ready").is_file() {
        return Some(Engine::Downloaded(dir));
    }
    cfg!(target_os = "macos").then_some(Engine::System)
}

/// The key of this computer's archive.
fn platform(os_release: &str, mac_major: u32) -> Option<String> {
    let arm = if cfg!(target_arch = "aarch64") {
        "-arm64"
    } else if cfg!(target_arch = "x86_64") {
        ""
    } else {
        return None;
    };
    if cfg!(target_os = "windows") {
        return arm.is_empty().then(|| "win64".to_owned());
    }
    if cfg!(target_os = "macos") {
        return Some(format!("mac-{}{arm}", if mac_major >= 26 { 26 } else { 15 }));
    }
    Some(format!("{}{arm}", distribution(os_release)))
}

/// The distribution whose build runs here, from `/etc/os-release`. Another one gets Ubuntu 24.04's.
fn distribution(os_release: &str) -> &'static str {
    let value =
        |key: &str| os_release.lines().find_map(|line| line.strip_prefix(key)?.strip_prefix('=')).map(|value| value.trim().trim_matches('"')).unwrap_or("");
    let version = value("VERSION_ID");
    let number: f32 = version.parse().unwrap_or(0.0);
    match value("ID") {
        "debian" if number >= 13.0 => "debian-13",
        "debian" => "debian-12",
        "ubuntu" if number >= 26.0 => "ubuntu-26.04",
        "ubuntu" if number > 0.0 && number < 24.0 => "ubuntu-22.04",
        _ => "ubuntu-24.04",
    }
}

fn program(dir: &Path) -> PathBuf {
    dir.join(if cfg!(windows) { "Playwright.exe" } else { "pw_run.sh" })
}

/// What starts the downloaded build.
pub(crate) fn launcher(dir: &Path) -> PathBuf {
    program(dir)
}

/// Downloads the build and readies it. The error says why in words for the bot.
pub async fn install(data: &Path) -> Result<Engine> {
    let dir = folder(data);
    if !program(&dir).is_file() {
        download(&dir).await?;
    }
    if cfg!(target_os = "linux") {
        libraries::complete(&dir).await?;
    }
    std::fs::write(dir.join("ready"), REVISION).map_err(io)?;
    Ok(Engine::Downloaded(dir))
}

async fn download(dir: &Path) -> Result<()> {
    let os_release = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
    let mac_major = if cfg!(target_os = "macos") {
        let out = Command::new("/usr/bin/sw_vers").arg("-productVersion").output().await.map_err(io)?;
        String::from_utf8_lossy(&out.stdout).trim().split('.').next().and_then(|major| major.parse().ok()).unwrap_or(0)
    } else {
        0
    };
    let Some(key) = platform(&os_release, mac_major) else { refuse!("There is no WebKit build for this kind of computer.") };
    let Some((_, sha256)) = BUILDS.iter().find(|(known, _)| *known == key) else { refuse!("There is no WebKit build for this system ({key}).") };
    let parent = dir.parent().unwrap_or(dir);
    std::fs::create_dir_all(parent).map_err(io)?;
    // What a download that was stopped left behind.
    for left in std::fs::read_dir(parent).map_err(io)?.flatten().filter(|entry| entry.file_name().to_string_lossy().starts_with(&format!("{REVISION}."))) {
        let _ = std::fs::remove_file(left.path());
        let _ = std::fs::remove_dir_all(left.path());
    }
    let name = bk_base::uuid();
    let archive = parent.join(format!("{REVISION}.{name}.zip"));
    let staging = parent.join(format!("{REVISION}.{name}.partial"));
    let result = async {
        fetch(&format!("builds/webkit/{REVISION}/webkit-{key}.zip"), &archive, sha256).await?;
        let (from, to) = (archive.clone(), staging.clone());
        tokio::task::spawn_blocking(move || unzip(&from, &to)).await.map_err(|error| Error::system(error.to_string()))??;
        if !program(&staging).is_file() {
            refuse!("The WebKit download has no program in it.");
        }
        let _ = std::fs::remove_dir_all(dir);
        std::fs::rename(&staging, dir).map_err(io)
    }
    .await;
    let _ = std::fs::remove_file(&archive);
    let _ = std::fs::remove_dir_all(&staging);
    result
}

/// Streams the archive to disk from the first mirror that answers, and checks it.
async fn fetch(path: &str, to: &Path, sha256: &str) -> Result<()> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(120))
        .build()
        .map_err(|error| Error::new(error.to_string()))?;
    let mut failed = String::new();
    for mirror in MIRRORS {
        let attempt = async {
            let mut response = client.get(format!("{mirror}/{path}")).send().await.map_err(|error| Error::new(error.to_string()))?;
            if !response.status().is_success() {
                refuse!("{}", response.status());
            }
            let mut file = std::fs::File::create(to).map_err(io)?;
            let mut hash = Sha256::new();
            while let Some(part) = response.chunk().await.map_err(|error| Error::new(error.to_string()))? {
                hash.update(&part);
                file.write_all(&part).map_err(io)?;
            }
            if crate::hex(&hash.finalize()) != sha256 {
                refuse!("it didn't match its checksum");
            }
            Ok::<(), Error>(())
        };
        match attempt.await {
            Ok(()) => return Ok(()),
            Err(error) => failed = error.to_string(),
        }
    }
    refuse!("Botkins couldn't download WebKit ({failed}).")
}

/// Unpacks a checked archive, with its links and file modes.
fn unzip(archive: &Path, to: &Path) -> Result<()> {
    let zip_error = |error: zip::result::ZipError| Error::system(error.to_string());
    let mut zip = zip::ZipArchive::new(std::fs::File::open(archive).map_err(io)?).map_err(zip_error)?;
    for index in 0..zip.len() {
        let mut entry = zip.by_index(index).map_err(zip_error)?;
        let Some(name) = entry.enclosed_name() else { refuse!("The WebKit download has a file outside its folder.") };
        let path = to.join(name);
        if entry.is_dir() {
            std::fs::create_dir_all(&path).map_err(io)?;
            continue;
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(io)?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = entry.unix_mode().unwrap_or(0o644);
            if mode & 0o170_000 == 0o120_000 {
                let mut target = String::new();
                std::io::Read::read_to_string(&mut entry, &mut target).map_err(io)?;
                std::os::unix::fs::symlink(target, &path).map_err(io)?;
                continue;
            }
            std::io::copy(&mut entry, &mut std::fs::File::create(&path).map_err(io)?).map_err(io)?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode & 0o777)).map_err(io)?;
        }
        #[cfg(not(unix))]
        std::io::copy(&mut entry, &mut std::fs::File::create(&path).map_err(io)?).map_err(io)?;
    }
    Ok(())
}

fn io(error: std::io::Error) -> Error {
    Error::system(error.to_string())
}

mod libraries {
    use super::*;

    /// Packages whose name doesn't follow from the library's, and that the distributions' lists leave out.
    const MORE: [(&str, &str); 11] = [
        ("libLLVM-15.so.1", "libllvm15"),
        ("libxml2.so.2", "libxml2"),
        ("libglapi.so.0", "libglapi-mesa"),
        ("libSvtAv1Enc.so.1", "libsvtav1enc1d1"),
        ("libabsl_synchronization.so.20210324", "libabsl20210324"),
        ("libabsl_synchronization.so.20220623", "libabsl20220623t64"),
        ("libabsl_synchronization.so.20220623", "libabsl20220623"),
        ("libabsl_synchronization.so.20240722", "libabsl20240722"),
        ("libgstcodecparsers-1.0.so.0", "libgstreamer-plugins-bad1.0-0"),
        ("libgstsdp-1.0.so.0", "libgstreamer-plugins-base1.0-0"),
        ("libxslt.so.1", "libxslt1.1"),
    ];

    // WebKit opens OpenGL ES and Mesa's EGL driver while it runs, so `ldd` never asks for them. A
    // computer with a screen has both; a server often hasn't, and WebKit then ends at its first page.
    const DRIVER: [&str; 5] = ["libegl-mesa0", "libgl1-mesa-dri", "libgbm1", "mesa-libgallium", "libglapi-mesa"];

    fn has_driver() -> bool {
        ["/usr/share/glvnd/egl_vendor.d", "/etc/glvnd/egl_vendor.d"]
            .iter()
            .any(|folder| std::fs::read_dir(folder).is_ok_and(|mut found| found.next().is_some()))
    }

    fn has_gles() -> bool {
        ["/usr/lib/x86_64-linux-gnu", "/usr/lib/aarch64-linux-gnu", "/usr/lib64", "/usr/lib"]
            .iter()
            .any(|folder| Path::new(folder).join("libGLESv2.so.2").exists())
    }

    /// The name Debian gives the package of `libfoo.so.2`: `libfoo2`, or with `t64` on newer releases.
    fn named(soname: &str) -> Vec<String> {
        let Some((stem, version)) = soname.split_once(".so.") else { return Vec::new() };
        let stem = stem.to_lowercase().replace('_', "-");
        let join = if stem.ends_with(|last: char| last.is_ascii_digit()) { "-" } else { "" };
        let name = format!("{stem}{join}{}", version.split('.').next().unwrap_or(version));
        vec![format!("{name}t64"), name]
    }

    /// The packages that may hold a missing library on this distribution. A name that isn't there is
    /// passed over when it is fetched.
    pub(super) fn packages(distribution: &str, missing: &BTreeSet<String>) -> BTreeSet<String> {
        let table: Value = serde_json::from_str(include_str!("linux_libs.json")).unwrap_or(Value::Null);
        let key = format!("{}-x64", distribution.replace('-', ""));
        let mut out = BTreeSet::new();
        for soname in missing {
            if let Some(package) = table.at(&key).text(soname) {
                out.insert(package.to_owned());
                continue;
            }
            let known: Vec<String> = MORE.iter().filter(|(library, _)| library == soname).map(|(_, package)| (*package).to_owned()).collect();
            out.extend(if known.is_empty() { named(soname) } else { known });
        }
        out
    }

    /// The libraries the build asks for that the loader can't find.
    async fn missing(browser: &Path) -> Result<BTreeSet<String>> {
        let search = std::env::join_paths([browser.join("lib"), browser.join("sys/lib")]).map_err(|error| Error::system(error.to_string()))?;
        let mut files = vec![browser.join("bin/MiniBrowser"), browser.join("bin/WPEWebProcess"), browser.join("bin/WPENetworkProcess")];
        for folder in ["lib", "sys/lib", "sys/lib/dri", "sys/lib/gbm"] {
            files.extend(std::fs::read_dir(browser.join(folder)).into_iter().flatten().flatten().map(|entry| entry.path()));
        }
        let mut out = BTreeSet::new();
        for file in files {
            let Ok(found) = Command::new("ldd").arg(&file).env("LD_LIBRARY_PATH", &search).output().await else {
                refuse!("This computer has no `ldd`, so Botkins can't ready WebKit on it.");
            };
            out.extend(
                String::from_utf8_lossy(&found.stdout)
                    .lines()
                    .filter(|line| line.contains("not found"))
                    .filter_map(|line| line.split_whitespace().next())
                    .map(str::to_owned),
            );
        }
        Ok(out)
    }

    /// Fetches what is missing into the build's own `sys/lib`, a few rounds: a library can want another.
    pub(super) async fn complete(dir: &Path) -> Result<()> {
        let browser = dir.join("minibrowser-wpe");
        let distribution = distribution(&std::fs::read_to_string("/etc/os-release").unwrap_or_default());
        let mut tried = BTreeSet::new();
        let mut own_lists = false;
        let fetch_driver = !has_driver();
        let driver = if fetch_driver { &DRIVER[..] } else { &[] };
        let opened: Vec<String> = driver.iter().copied().chain((!has_gles()).then_some("libgles2")).map(str::to_owned).collect();
        if !opened.is_empty() {
            fetch_packages(&browser, &opened, &mut own_lists).await?;
        }
        let mut lacking = missing(&browser).await?;
        while !lacking.is_empty() {
            let wanted: Vec<String> = packages(distribution, &lacking).into_iter().filter(|package| tried.insert(package.clone())).collect();
            if wanted.is_empty() {
                break;
            }
            fetch_packages(&browser, &wanted, &mut own_lists).await?;
            lacking = missing(&browser).await?;
        }
        let _ = std::fs::remove_dir_all(browser.join("apt"));
        if !lacking.is_empty() {
            let names: Vec<String> = lacking.into_iter().collect();
            refuse!("WebKit can't run on this computer. It needs these libraries: {}.", names.join(", "));
        }
        if fetch_driver && browser.join("sys/lib/libEGL_mesa.so.0").exists() {
            // Tells WebKit to use the fetched driver (`draw/process.rs`).
            std::fs::write(browser.join("sys/egl.json"), r#"{"file_format_version":"1.0.0","ICD":{"library_path":"libEGL_mesa.so.0"}}"#).map_err(io)?;
        }
        Ok(())
    }

    /// `apt-get`, with the computer's package lists or with ones of our own in `lists`.
    fn apt(lists: Option<&Path>) -> Command {
        let mut command = Command::new("apt-get");
        if let Some(dir) = lists {
            for (option, folder) in [("Dir::State::Lists", "lists"), ("Dir::Cache", "cache")] {
                command.arg("-o").arg(format!("{option}={}", dir.join(folder).display()));
            }
        }
        command.kill_on_drop(true);
        command
    }

    async fn download_one(into: &Path, package: &str, lists: Option<&Path>) -> bool {
        apt(lists).args(["download", "-q", package]).current_dir(into).output().await.is_ok_and(|done| done.status.success())
    }

    /// Lists of our own, fetched without root: the computer's are often older than its mirror.
    async fn refresh(dir: &Path) -> bool {
        let made = std::fs::create_dir_all(dir.join("lists/partial")).and_then(|()| std::fs::create_dir_all(dir.join("cache/archives/partial")));
        made.is_ok() && apt(Some(dir)).args(["update", "-q"]).output().await.is_ok_and(|done| done.status.success())
    }

    /// `apt-get download` and `dpkg-deb -x`, then the libraries are copied beside the build's own.
    async fn fetch_packages(browser: &Path, packages: &[String], own_lists: &mut bool) -> Result<()> {
        let debs = browser.join("debs");
        let lists = browser.join("apt");
        let _ = std::fs::remove_dir_all(&debs);
        std::fs::create_dir_all(debs.join("root")).map_err(io)?;
        let mut failed = Vec::new();
        for package in packages {
            if !download_one(&debs, package, own_lists.then_some(lists.as_path())).await {
                failed.push(package);
            }
        }
        if !failed.is_empty() && !*own_lists && refresh(&lists).await {
            *own_lists = true;
            for package in failed {
                download_one(&debs, package, Some(&lists)).await;
            }
        }
        for entry in std::fs::read_dir(&debs).map_err(io)?.flatten() {
            if entry.path().extension().is_some_and(|end| end == "deb") {
                let _ = Command::new("dpkg-deb").arg("-x").arg(entry.path()).arg(debs.join("root")).output().await;
            }
        }
        for base in ["usr/lib", "lib"] {
            let Ok(triplets) = std::fs::read_dir(debs.join("root").join(base)) else { continue };
            for triplet in triplets.flatten().filter(|entry| entry.file_name().to_string_lossy().contains("linux")) {
                // The driver's own folders are moved whole, so its hard links stay links.
                for folder in ["dri", "gbm"] {
                    let _ = std::fs::rename(triplet.path().join(folder), browser.join("sys/lib").join(folder));
                }
                for library in std::fs::read_dir(triplet.path()).map_err(io)?.flatten() {
                    let name = library.file_name();
                    if !name.to_string_lossy().contains(".so") {
                        continue;
                    }
                    let to = browser.join("sys/lib").join(&name);
                    if to.exists() {
                        continue;
                    }
                    #[cfg(unix)]
                    if let Ok(target) = std::fs::read_link(library.path()) {
                        let _ = std::os::unix::fs::symlink(target, &to);
                        continue;
                    }
                    if library.path().is_file() {
                        std::fs::copy(library.path(), &to).map_err(io)?;
                    }
                }
            }
        }
        let _ = std::fs::remove_dir_all(&debs);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_distribution_gets_its_build() {
        for (release, build) in [
            ("ID=ubuntu\nVERSION_ID=\"26.04\"\n", "ubuntu-26.04"),
            ("ID=ubuntu\nVERSION_ID=\"22.04\"\n", "ubuntu-22.04"),
            ("PRETTY_NAME=x\nID=debian\nVERSION_ID=\"12\"\n", "debian-12"),
            ("ID=fedora\nVERSION_ID=44\n", "ubuntu-24.04"),
            ("", "ubuntu-24.04"),
        ] {
            assert_eq!(distribution(release), build, "{release}");
        }
    }

    #[test]
    fn missing_libraries_name_their_packages() {
        let missing: BTreeSet<String> =
            ["libxslt.so.1", "libgstvideo-1.0.so.0", "libgav1.so.0", "libabsl_synchronization.so.20210324"].map(str::to_owned).into();
        let wanted = ["libabsl20210324", "libgav1-0", "libgav1-0t64", "libgstreamer-plugins-base1.0-0", "libxslt1.1"];
        assert_eq!(libraries::packages("ubuntu-22.04", &missing), wanted.map(str::to_owned).into());
    }

    #[test]
    fn every_system_with_a_build_has_its_checksum() {
        assert!(BUILDS.iter().all(|(_, sha256)| sha256.len() == 64 && sha256.bytes().all(|byte| byte.is_ascii_hexdigit())));
    }
}
