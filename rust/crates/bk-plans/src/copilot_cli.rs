//! Which Copilot runtime Botkins starts. Follows `providers/copilot/cli-runtime.mjs`,
//! `providers/runtime-versions.mjs` and the reading half of `providers/copilot/sdk-store.mjs`: the person's own
//! `copilot`, or a copy the app downloaded before, when it is at least the one that ships with Botkins, else the
//! shipped one, which is always there. GitHub's runtime is a program of its own, so it needs no Node.

use std::{
    cmp::Ordering,
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

use bk_base::{Json, Value};
use regex::Regex;
use semver::Version;

use crate::cli::{Find, Machine, RunOptions, cli_env, find_binary, is_absolute, path_of, run, runnable};

/// Why the runtime in use isn't the one that was chosen, as Settings says it.
pub const NOT_VERIFIED: &str = "Botkins couldn't start or verify the selected Copilot runtime.";
pub const SAVED_MISSING: &str = "The saved Copilot runtime is missing or incompatible.";

/// How long `copilot --version` is waited for.
const PROBE_LIMIT: Duration = Duration::from_secs(5);

/// Where a runtime comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    /// A copy the app downloaded into Botkins' data folder.
    Managed,
    /// The person's own `copilot`.
    System,
    /// The one that ships with Botkins.
    Bundled,
}

impl Source {
    pub fn name(self) -> &'static str {
        match self {
            Self::Managed => "managed",
            Self::System => "system",
            Self::Bundled => "bundled",
        }
    }
}

/// One runtime that could be started.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub source: Source,
    pub path: String,
    /// The Copilot version; empty when the app doesn't say which one it ships.
    pub version: String,
}

/// The runtimes to try, in order.
#[derive(Clone, Debug, Default)]
pub struct Selection {
    pub candidates: Vec<Candidate>,
    /// Whether previews are asked for (the channel saved by the app).
    pub prerelease: bool,
    /// Why the first isn't the copy that was saved, when it isn't.
    pub note: Option<&'static str>,
}

/// The runtime GitHub ships inside the app (`@microsoft/copilot-sdk-<platform>-<arch>`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Shipped {
    program: PathBuf,
    /// The Copilot version it is.
    pub version: String,
    /// The version of the SDK package it came in.
    pub sdk: String,
}

impl Shipped {
    /// The runtime that ships with this app, in a package or in a checkout.
    pub fn find() -> Option<Self> {
        let manifest = bk_core::assets::find("node_modules/@microsoft/copilot-sdk/package.json")?;
        Self::in_modules(manifest.parent()?.parent()?)
    }

    /// The runtime in a `node_modules/@microsoft` folder.
    pub fn in_modules(modules: &Path) -> Option<Self> {
        static CLI_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?-u:\b)COPILOT_CLI_VERSION\s*=\s*["']([^"']+)"#).expect("a fixed pattern"));
        let sdk = modules.join("copilot-sdk");
        let manifest = read_json(&sdk.join("package.json"))?;
        let program = targets()
            .iter()
            .map(|target| modules.join(format!("copilot-sdk-{target}")).join("prebuilds").join(target).join(program_name("copilot-runtime")))
            .find(|program| program.is_file())?;
        let text = std::fs::read_to_string(sdk.join("dist/cliVersion.js")).unwrap_or_default();
        let version = CLI_VERSION.captures(&text).map(|found| found[1].to_owned()).filter(|version| valid_runtime(version, true)).unwrap_or_default();
        Some(Self { program, version, sdk: manifest.text("version")?.to_owned() })
    }

    /// The program to start: where it is when it can be run there, else a copy in Botkins' own Copilot
    /// folder. The SDK's shared cache, which other programs use, is never written to.
    pub fn program(&self, folder: Option<&Path>) -> Option<String> {
        let own = path_of(&self.program);
        if runnable(&own, bk_core::platform()) {
            return Some(own);
        }
        match self.copy(folder?) {
            Ok(copy) => Some(path_of(&copy)),
            Err(error) => {
                tracing::warn!("The Copilot runtime that ships with Botkins can't be run: {error}");
                None
            }
        }
    }

    /// A copy whose program may be run, made once for each version.
    fn copy(&self, folder: &Path) -> std::io::Result<PathBuf> {
        let missing = || std::io::Error::from(std::io::ErrorKind::NotFound);
        // `<package>/prebuilds/<target>/<program>`.
        let package = self.program.ancestors().nth(3).ok_or_else(missing)?;
        let inside = self.program.strip_prefix(package).map_err(|_| missing())?;
        let target = inside.components().nth(1).ok_or_else(missing)?.as_os_str().to_string_lossy().into_owned();
        let runtimes = folder.join("runtime");
        let kept = runtimes.join(format!("{}-{target}", self.sdk));
        let program = kept.join(inside);
        if runnable(&path_of(&program), bk_core::platform()) {
            return Ok(program);
        }
        crate::files::private_dir(&runtimes)?;
        let stage = runtimes.join(format!(".copy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&stage);
        let copied = copy_folder(package, &stage).and_then(|()| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(stage.join(inside), std::fs::Permissions::from_mode(0o755))?;
            }
            let _ = std::fs::remove_dir_all(&kept);
            std::fs::rename(&stage, &kept)
        });
        let _ = std::fs::remove_dir_all(&stage);
        // The other host process may have made it first.
        if runnable(&path_of(&program), bk_core::platform()) {
            return Ok(program);
        }
        copied.and_then(|()| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)))
    }
}

fn copy_folder(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let (from, to) = (entry.path(), to.join(entry.file_name()));
        if entry.file_type()?.is_dir() {
            copy_folder(&from, &to)?;
        } else if from.is_file() {
            std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

fn read_json(file: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
}

fn program_name(name: &str) -> String {
    if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() }
}

/// The names GitHub gives this computer's runtime packages, the likeliest first.
fn targets() -> Vec<String> {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    let systems: &[&str] = match bk_core::platform() {
        "linux" if cfg!(target_env = "musl") => &["linuxmusl", "linux"],
        "linux" => &["linux", "linuxmusl"],
        "darwin" => &["darwin"],
        "win32" => &["win32"],
        _ => &[],
    };
    systems.iter().map(|system| format!("{system}-{arch}")).collect()
}

/// `validRuntime`: an exact version, and a release unless previews are asked for.
pub fn valid_runtime(version: &str, prerelease: bool) -> bool {
    Version::parse(version).is_ok_and(|parsed| parsed.build.is_empty() && (prerelease || parsed.pre.is_empty()) && parsed.to_string() == version)
}

/// `compareRuntimes`: by release, then by preview. With previews asked for, a preview ranks above its release.
pub fn compare_runtimes(a: &str, b: &str, prerelease: bool) -> Ordering {
    let (Ok(left), Ok(right)) = (Version::parse(a), Version::parse(b)) else { return Ordering::Equal };
    (left.major, left.minor, left.patch).cmp(&(right.major, right.minor, right.patch)).then_with(|| {
        if prerelease && left.pre.is_empty() != right.pre.is_empty() {
            if left.pre.is_empty() { Ordering::Less } else { Ordering::Greater }
        } else {
            left.pre.cmp(&right.pre)
        }
    })
}

/// `meetsRuntimeFloor`: the same major version as the shipped one, and no older. An old copy never
/// takes the shipped one's place.
pub fn meets_floor(version: &str, floor: &str, prerelease: bool) -> bool {
    let major = |version: &str| Version::parse(version).map(|parsed| parsed.major).ok();
    valid_runtime(version, prerelease)
        && (floor.is_empty() || (major(version) == major(floor) && compare_runtimes(version, floor, prerelease) != Ordering::Less))
}

/// What the app saved about its runtime (`sdk/active` in the Copilot folder): the channel and the copy.
fn saved(folder: &Path) -> (bool, Option<String>) {
    let text = std::fs::read_to_string(folder.join("sdk/active")).unwrap_or_default();
    let selection: Value = serde_json::from_str(&text).unwrap_or_default();
    let prerelease = match selection.text("channel") {
        Some("stable") => false,
        Some("prerelease") => true,
        // Nothing, or only the version of an SDK the app once downloaded.
        _ => return (false, None),
    };
    (prerelease, selection.filled("runtime").filter(|version| valid_runtime(version, prerelease)).map(str::to_owned))
}

/// The downloaded copy of this version, when it is whole and can be run.
fn managed(folder: &Path, version: &str) -> Option<Candidate> {
    targets().iter().find_map(|target| {
        let package = format!("@github/copilot-{target}");
        let files = folder.join("cli").join(version).join("node_modules").join(&package);
        let manifest = read_json(&files.join("package.json"))?;
        let path = path_of(&files.join(program_name("copilot")));
        (manifest.text("name") == Some(package.as_str()) && manifest.text("version") == Some(version) && runnable(&path, bk_core::platform()))
            .then(|| Candidate { source: Source::Managed, path, version: version.to_owned() })
    })
}

/// The person's own `copilot` (`discoverSystemCli`): the named one, else the first on the search path.
/// None when it can't say that it is GitHub Copilot, and which version.
async fn system(machine: &Machine, named: Option<&str>) -> Option<Candidate> {
    static LOCAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)[/\\]node_modules[/\\]\.bin[/\\]").expect("a fixed pattern"));
    static BANNER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)GitHub Copilot(?-u:\b)").expect("a fixed pattern"));
    static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|\s)v?(\d+\.\d+\.\d+\S*)").expect("a fixed pattern"));
    let given = machine.var("COPILOT_CLI_PATH").filter(|path| is_absolute(path));
    let file = find_binary("copilot", machine, &Find { override_path: named.or(given), folders: None }).await?;
    // A project's own program must never become the runtime that holds the account.
    if !is_absolute(&file) || LOCAL.is_match(&file) {
        return None;
    }
    let path = platform_binary(&path_of(&bk_base::os::realpath(&file).ok()?))?;
    let mut env = BTreeMap::from([("PATH".to_owned(), cli_env(machine, &[]).await.remove("PATH").unwrap_or_default())]);
    if machine.windows()
        && let Some(root) = machine.var("SystemRoot")
    {
        env.insert("SystemRoot".to_owned(), root.to_owned());
    }
    let options = RunOptions { timeout: PROBE_LIMIT, env: Some(env), platform: machine.platform.clone(), ..RunOptions::default() };
    let ran = run(&path, &["--version".to_owned(), "--no-auto-update".to_owned()], &options).await.ok()?;
    let output = if ran.stdout.is_empty() { &ran.stderr } else { &ran.stdout };
    // The banner has words and punctuation; the runtime's `status.get` must later say the same version.
    let found = VERSION.captures(output)?.get(1)?.as_str();
    let version = found.strip_suffix('.').unwrap_or(found);
    (ran.code == Some(0) && valid_runtime(version, true) && BANNER.is_match(output)).then(|| Candidate {
        source: Source::System,
        path,
        version: version.to_owned(),
    })
}

/// npm's Windows shim needs a shell and its loader can pick another copy: GitHub's own program beside
/// them is started instead.
fn platform_binary(path: &str) -> Option<String> {
    let lower = path.to_ascii_lowercase();
    let script = lower.ends_with("/npm-loader.js") || lower.ends_with("\\npm-loader.js");
    if !script && !lower.ends_with(".cmd") && !lower.ends_with(".bat") {
        return Some(path.to_owned());
    }
    let beside = Path::new(path).parent()?;
    let base = if script { beside.to_path_buf() } else { beside.join("node_modules/@github/copilot") };
    targets().iter().find_map(|target| {
        let package = format!("copilot-{target}");
        let program = program_name("copilot");
        [base.join("node_modules/@github").join(&package), base.parent()?.join(&package)]
            .iter()
            .find_map(|folder| bk_base::os::realpath(folder.join(&program)).ok())
            .map(|found| path_of(&found))
    })
}

/// The runtimes to try: the person's own and a downloaded copy that are at least the shipped one,
/// newest first, then the shipped one. `folder` is Botkins' Copilot folder, `named` the program the
/// person set for Botkins (`BOTKINS_COPILOT_BINARY`).
pub async fn select(machine: &Machine, named: Option<&str>, folder: Option<&Path>, shipped: Option<&Shipped>) -> Selection {
    let floor = shipped.map_or("", |shipped| shipped.version.as_str());
    let (prerelease, runtime) = folder.map(saved).unwrap_or_default();
    let downloaded = folder.zip(runtime.as_deref()).and_then(|(folder, version)| managed(folder, version));
    let own = system(machine, named).await;
    let mut candidates: Vec<Candidate> =
        [downloaded, own].into_iter().flatten().filter(|candidate| meets_floor(&candidate.version, floor, prerelease)).collect();
    // The downloaded copy comes first of two equal ones: the sort keeps their order.
    candidates.sort_by(|a, b| compare_runtimes(&b.version, &a.version, prerelease));
    let note = (runtime.is_some() && !candidates.iter().any(|candidate| candidate.source == Source::Managed)).then_some(SAVED_MISSING);
    if let Some(shipped) = shipped
        && let Some(path) = shipped.program(folder)
    {
        candidates.push(Candidate { source: Source::Bundled, path, version: shipped.version.clone() });
    }
    Selection { candidates, prerelease, note }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_are_exact_and_compared_as_the_app_compares_them() {
        assert!(valid_runtime("1.0.124", false));
        for bad in ["v1.0.124", "1.0", "1.0.124+build", "1.0.125-0", ""] {
            assert!(!valid_runtime(bad, false), "{bad}");
        }
        assert!(valid_runtime("1.0.125-0", true));
        assert_eq!(compare_runtimes("1.0.125-1", "1.0.125", false), Ordering::Less);
        // Asked for previews, one ranks above its own release, and never above a later one.
        assert_eq!(compare_runtimes("1.0.125-1", "1.0.125", true), Ordering::Greater);
        assert_eq!(compare_runtimes("1.0.125-1", "1.0.126", true), Ordering::Less);
        assert!(meets_floor("1.0.124", "1.0.124", false) && meets_floor("1.2.0", "1.0.124", false) && meets_floor("0.0.1", "", false));
        for low in ["1.0.123", "2.0.0", "0.9.0"] {
            assert!(!meets_floor(low, "1.0.124", false), "{low}");
        }
    }

    #[test]
    fn the_saved_choice_is_read_and_nothing_else_is_taken_from_it() {
        let folder = tempfile::tempdir().expect("a folder");
        let write = |text: &str| {
            std::fs::create_dir_all(folder.path().join("sdk")).expect("a folder");
            std::fs::write(folder.path().join("sdk/active"), text).expect("the choice");
        };
        assert_eq!(saved(folder.path()), (false, None));
        write("2.0.12");
        assert_eq!(saved(folder.path()), (false, None));
        write(r#"{"sdk":null,"runtime":"1.0.130","channel":"stable"}"#);
        assert_eq!(saved(folder.path()), (false, Some("1.0.130".to_owned())));
        write(r#"{"sdk":"2.0.12","runtime":"1.0.130-1","channel":"prerelease"}"#);
        assert_eq!(saved(folder.path()), (true, Some("1.0.130-1".to_owned())));
        write(r#"{"runtime":"../../bin","channel":"stable"}"#);
        assert_eq!(saved(folder.path()), (false, None));
    }
}
