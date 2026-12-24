//! Finding a Chromium on this computer, and the flags and profile it starts with.
//!
//! Follows `desktop/desktop/browser/chromium.mjs`. The person's own Chrome, Chromium, Edge or
//! Brave is used when there is one: nothing is downloaded. It always starts with
//! `--remote-debugging-pipe` (never a port), on a profile that is Botkins' own and private to the
//! user (`0700`), with the password manager and autofill off and the OS sandbox on.

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{Error, Result, Value, js, json};
use regex::Regex;

/// Blink features turned off on every launch. `AutomationControlled` makes `navigator.webdriver`
/// true, and Google sign-in then refuses the browser.
pub const DISABLED_BLINK_FEATURES: [&str; 1] = ["AutomationControlled"];

/// Most characters the extra-flags setting may hold.
pub const EXTRA_CHROMIUM_ARGS_MAX: usize = 2000;

/// Flags the person may not add: they open a debugging port, swap the profile, load code, drop the
/// sandbox or web security, or replace a flag Botkins depends on.
const BLOCKED_EXTRA_FLAGS: [&str; 27] = [
    "--remote-debugging-port",
    "--remote-debugging-address",
    "--remote-debugging-pipe",
    "--remote-allow-origins",
    "--user-data-dir",
    "--profile-directory",
    "--load-extension",
    "--disable-extensions-except",
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-web-security",
    "--allow-running-insecure-content",
    "--ignore-certificate-errors",
    "--ignore-certificate-errors-spki-list",
    "--user-agent",
    "--headless",
    "--password-store",
    "--proxy-server",
    "--proxy-pac-url",
    "--host-resolver-rules",
    "--host-rules",
    "--enable-automation",
    "--renderer-cmd-prefix",
    "--gpu-launcher",
    "--utility-cmd-prefix",
    "--browser-subprocess-path",
    "--js-flags",
];

/// The display modes the setting knows.
pub const NATIVE_BROWSER_DISPLAY_MODES: [&str; 3] = ["auto", "visible", "headless"];

const FORWARDED_ENV_VARS: [&str; 10] =
    ["DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "LANG", "LC_ALL", "TZ", "TMPDIR", "USER", "LOGNAME"];
const WINDOWS_ENV_VARS: [&str; 8] = ["SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PROGRAMFILES", "PROGRAMFILES(X86)"];
const SINGLETON_FILES: [&str; 3] = ["SingletonLock", "SingletonCookie", "SingletonSocket"];

/// A set of environment variables.
pub type Env = BTreeMap<String, String>;

/// This process's environment.
pub fn process_env() -> Env {
    std::env::vars().collect()
}

fn var<'a>(env: &'a Env, name: &str) -> Option<&'a str> {
    // Windows takes a name in any letters, and so does Node there.
    let any = || env.iter().find(|(key, _)| cfg!(windows) && key.eq_ignore_ascii_case(name)).map(|(_, value)| value);
    env.get(name).or_else(any).map(String::as_str).filter(|value| !value.is_empty())
}

/// The system's name for this platform, as `process.platform` says it.
pub fn this_platform() -> &'static str {
    bk_core::platform()
}

/// The pattern of one flag: `--name` or `--name=value`, the value without white space.
static FLAG: LazyLock<Regex> = LazyLock::new(|| {
    let space = r"\x09-\x0d\x20\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
    Regex::new(&format!(r"^--[A-Za-z0-9][A-Za-z0-9-]*(=[^{space}]*)?$")).expect("a valid pattern")
});

static BLINK_FEATURES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^--disable-blink-features=(.*)$").expect("a valid pattern"));
static X11_DISPLAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_.-]*:[0-9]+(\.[0-9]+)?$").expect("a valid pattern"));

/// A flag that was left out, and why.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rejected {
    pub flag: String,
    pub reason: &'static str,
}

/// What was made of the person's extra flags.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Extra {
    pub args: Vec<String>,
    pub rejected: Vec<Rejected>,
}

/// Parses extra Chromium flags from a setting or an environment value: text split on white space,
/// or a list. Each flag must look like `--name` or `--name=value`; one that would weaken the
/// browser's isolation is left out with the reason.
pub fn parse_extra_chromium_args(value: &Value) -> Extra {
    let raw: Vec<Option<String>> = match value {
        Value::Array(items) => items.iter().map(|item| item.as_str().map(str::to_owned)).collect(),
        Value::String(text) => text.split(js::is_space).map(|word| Some(word.to_owned())).collect(),
        _ => Vec::new(),
    };
    let mut extra = Extra::default();
    for item in &raw {
        let flag = item.as_deref().map_or("", js::trim);
        if flag.is_empty() {
            continue;
        }
        if !FLAG.is_match(flag) {
            extra.rejected.push(Rejected { flag: flag.to_owned(), reason: "not a --flag" });
            continue;
        }
        let name = flag.split('=').next().unwrap_or("").to_lowercase();
        if BLOCKED_EXTRA_FLAGS.contains(&name.as_str()) {
            extra.rejected.push(Rejected { flag: flag.to_owned(), reason: "not allowed: it weakens the built-in browser's isolation" });
            continue;
        }
        extra.args.push(flag.to_owned());
    }
    extra
}

/// Checks a value for the `nativeBrowserArgs` setting, and gives it trimmed.
pub fn validate_extra_chromium_args(value: &Value) -> Result<String> {
    let Some(text) = value.as_str().filter(|text| js::len(text) <= EXTRA_CHROMIUM_ARGS_MAX) else {
        return Err(Error::new(format!("Use up to {EXTRA_CHROMIUM_ARGS_MAX} characters of Chromium flags.")));
    };
    if let Some(first) = parse_extra_chromium_args(value).rejected.first() {
        return Err(Error::new(format!("Chromium flag {} is {}.", first.flag, first.reason)));
    }
    Ok(js::trim(text).to_owned())
}

/// One `--disable-blink-features` for all of them: Chromium keeps only the last copy of a switch.
fn merge_blink_features(extra: &[String]) -> (String, Vec<String>) {
    let mut features: Vec<String> = DISABLED_BLINK_FEATURES.iter().map(|feature| (*feature).to_owned()).collect();
    let mut rest = Vec::new();
    for arg in extra {
        let Some(found) = BLINK_FEATURES.captures(arg) else {
            rest.push(arg.clone());
            continue;
        };
        for feature in found[1].split(',') {
            if !feature.is_empty() && !features.iter().any(|known| known == feature) {
                features.push(feature.to_owned());
            }
        }
    }
    (format!("--disable-blink-features={}", features.join(",")), rest)
}

/// Node's `homedir()`, which on Windows is the profile folder.
fn home() -> PathBuf {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .filter(|home| !home.as_os_str().is_empty())
        .unwrap_or_else(|| PathBuf::from("/"))
}

fn is_executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        path.exists()
    }
}

/// The places a Chromium-family browser may be, best first.
pub fn candidate_paths(platform: &str, env: &Env) -> Vec<PathBuf> {
    candidate_paths_for(platform, env, &home())
}

/// [`candidate_paths`] for a given home folder (a test gives its own).
pub fn candidate_paths_for(platform: &str, env: &Env, home: &Path) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(path) = var(env, "BOTKINS_CHROMIUM_PATH") {
        candidates.push(path.into());
    }
    match platform {
        "darwin" => {
            for path in [
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
                "/Applications/Chromium.app/Contents/MacOS/Chromium",
                "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
                "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            ] {
                candidates.push(path.into());
            }
            candidates.push(home.join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
            candidates.push(home.join("Applications/Chromium.app/Contents/MacOS/Chromium"));
            candidates.push("/opt/homebrew/bin/chromium".into());
            candidates.push("/usr/local/bin/chromium".into());
        }
        "win32" => {
            let program_files = var(env, "PROGRAMFILES").unwrap_or("C:\\Program Files");
            let program_files_x86 = var(env, "PROGRAMFILES(X86)").unwrap_or("C:\\Program Files (x86)");
            let local = var(env, "LOCALAPPDATA").unwrap_or("");
            let suffixes = [
                "Google\\Chrome\\Application\\chrome.exe",
                "Microsoft\\Edge\\Application\\msedge.exe",
                "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
                "Chromium\\Application\\chrome.exe",
            ];
            for root in [local, program_files, program_files_x86].into_iter().filter(|root| !root.is_empty()) {
                for suffix in suffixes {
                    candidates.push(format!("{root}\\{suffix}").into());
                }
            }
        }
        _ => {
            let mut dirs: Vec<PathBuf> =
                ["/usr/bin", "/usr/local/bin", "/opt/google/chrome", "/opt/chromium.org/chromium", "/snap/bin"].into_iter().map(PathBuf::from).collect();
            dirs.push(home.join(".local").join("share").join("botkins-desktop-tools").join("bin"));
            if let Some(path) = var(env, "PATH") {
                dirs.extend(path.split(':').filter(|dir| !dir.is_empty()).map(PathBuf::from));
            }
            let mut seen: Vec<PathBuf> = Vec::new();
            for name in ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"] {
                for dir in &dirs {
                    let full = dir.join(name);
                    if !seen.contains(&full) {
                        seen.push(full.clone());
                        candidates.push(full);
                    }
                }
            }
        }
    }
    candidates
}

/// Finds an installed Chromium-family executable on this computer. `check` says whether a path
/// can be run.
pub fn find_chromium_executable_with(platform: &str, env: &Env, check: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    candidate_paths(platform, env).into_iter().find(|candidate| check(candidate))
}

/// Finds an installed Chromium-family executable on this computer, or nothing.
pub fn find_chromium_executable(platform: &str, env: &Env) -> Option<PathBuf> {
    find_chromium_executable_with(platform, env, is_executable)
}

#[cfg(windows)]
fn should_disable_dev_shm(_platform: &str) -> bool {
    false
}

#[cfg(unix)]
fn should_disable_dev_shm(platform: &str) -> bool {
    if platform != "linux" {
        return false;
    }
    match rustix::fs::statvfs("/dev/shm") {
        Ok(stat) => {
            let total = stat.f_blocks.saturating_mul(stat.f_frsize);
            total > 0 && total < 256 * 1024 * 1024
        }
        Err(_) => false,
    }
}

/// `"auto"`, `"visible"` or `"headless"` for whatever a setting holds.
pub fn normalize_native_browser_display(value: &Value) -> &'static str {
    if let Some(text) = value.as_str() {
        let lower = js::trim(text).to_lowercase();
        if let Some(mode) = NATIVE_BROWSER_DISPLAY_MODES.iter().find(|mode| **mode == lower) {
            return mode;
        }
    }
    "auto"
}

/// Whether `DISPLAY` names an X11 display (":103", ":0.0").
pub fn has_valid_x11_display(env: &Env) -> bool {
    X11_DISPLAY.is_match(js::trim(env.get("DISPLAY").map_or("", String::as_str)))
}

/// How the browser shows itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DisplayMode {
    pub mode: &'static str,
    pub headless: bool,
    pub visible: bool,
}

/// Turns the display setting into launch flags. On Linux with an X11 display "auto" shows the
/// browser; everywhere else it runs without a window. `display_mode` is nothing when the caller
/// gave none, and then a plain `headless` choice decides.
pub fn resolve_display_mode(display_mode: Option<&Value>, headless: Option<bool>, platform: &str, env: &Env) -> DisplayMode {
    if display_mode.is_none()
        && let Some(headless) = headless
    {
        return DisplayMode { mode: if headless { "headless" } else { "visible" }, headless, visible: !headless };
    }
    let mode = display_mode.map_or("auto", normalize_native_browser_display);
    match mode {
        "visible" => DisplayMode { mode: "visible", headless: false, visible: true },
        "headless" => DisplayMode { mode: "headless", headless: true, visible: false },
        _ => {
            let visible = platform == "linux" && has_valid_x11_display(env);
            DisplayMode { mode: "auto", headless: !visible, visible }
        }
    }
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) {}

#[cfg(unix)]
fn make_private_dir(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path)
}

#[cfg(not(unix))]
fn make_private_dir(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)
}

/// Writes `<profile>/Default/Preferences` when the profile is new, so that Chromium never offers
/// to save passwords or to fill payment or profile details outside Botkins' vault. Gives whether
/// it wrote.
pub fn seed_profile_preferences(profile_dir: &Path) -> Result<bool> {
    let default_dir = profile_dir.join("Default");
    let prefs = default_dir.join("Preferences");
    if prefs.exists() {
        return Ok(false);
    }
    make_private_dir(&default_dir)?;
    set_mode(&default_dir, 0o700);
    let initial = json!({
        "credentials_enable_service": false,
        "profile": {"password_manager_enabled": false},
        "autofill": {"profile_enabled": false, "credit_card_enabled": false},
    });
    write_private_file(&prefs, format!("{}\n", js::stringify_indented(&initial, 2)).as_bytes())?;
    Ok(true)
}

#[cfg(unix)]
fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    file.write_all(bytes)?;
    set_mode(path, 0o600);
    Ok(())
}

#[cfg(not(unix))]
fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    fs::write(path, bytes)
}

/// The persistent profile of the built-in browser (`<data>/browser-profile/default`), made private
/// (`0700`) with its preferences seeded.
pub fn persistent_profile_dir(data_dir: &Path) -> Result<PathBuf> {
    if data_dir.as_os_str().is_empty() {
        return Err(Error::new("getPersistentProfileDir requires a non-empty dataDir."));
    }
    let root = data_dir.join("browser-profile");
    let dir = root.join("default");
    make_private_dir(&dir)?;
    set_mode(&root, 0o700);
    set_mode(&dir, 0o700);
    seed_profile_preferences(&dir)?;
    Ok(dir)
}

/// What cleaning up an earlier browser's lock files found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LockCleanup {
    pub cleaned: bool,
    pub reason: &'static str,
    pub pid: Option<u32>,
    pub removed: Vec<String>,
}

impl LockCleanup {
    fn without(reason: &'static str) -> Self {
        Self { cleaned: false, reason, pid: None, removed: Vec::new() }
    }

    /// As the JavaScript host reports it.
    pub fn to_json(&self) -> Value {
        let mut out = json!({"cleaned": self.cleaned, "reason": self.reason});
        if let Some(pid) = self.pid {
            out["pid"] = json!(pid);
        }
        out["removed"] = json!(self.removed);
        out
    }
}

/// Whether a process is there. One that can't be asked about still counts as there.
pub fn is_pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Some(pid) = i32::try_from(pid).ok().and_then(rustix::process::Pid::from_raw) else { return false };
        !matches!(rustix::process::test_kill_process(pid), Err(rustix::io::Errno::SRCH))
    }
    #[cfg(windows)]
    bk_base::os::alive(pid)
}

enum Lock {
    Missing,
    Unreadable,
    Pid(u32),
}

fn read_singleton_lock_pid(path: &Path) -> Lock {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Lock::Missing,
        Err(_) => return Lock::Unreadable,
    };
    let raw = if meta.file_type().is_symlink() {
        fs::read_link(path).map(|target| target.to_string_lossy().into_owned())
    } else if meta.is_file() {
        fs::read_to_string(path).map(|text| js::trim(&text).to_owned())
    } else {
        return Lock::Unreadable;
    };
    let Ok(raw) = raw else { return Lock::Unreadable };
    static AFTER_DASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-([0-9]+)$").expect("a valid pattern"));
    static ALL_DIGITS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]+)$").expect("a valid pattern"));
    let found = AFTER_DASH.captures(&raw).or_else(|| ALL_DIGITS.captures(&raw));
    match found.and_then(|found| found[1].parse::<u32>().ok()).filter(|pid| *pid > 0) {
        Some(pid) => Lock::Pid(pid),
        None => Lock::Unreadable,
    }
}

/// Removes the lock files an earlier browser left in a profile, and only after checking that the
/// process they name is gone.
pub fn cleanup_stale_singleton_locks(profile_dir: &Path, alive: impl Fn(u32) -> bool) -> LockCleanup {
    if profile_dir.as_os_str().is_empty() {
        return LockCleanup::without("missing_dir");
    }
    let pid = match read_singleton_lock_pid(&profile_dir.join("SingletonLock")) {
        Lock::Missing => return LockCleanup::without("no_lock"),
        Lock::Unreadable => return LockCleanup::without("unparseable_pid"),
        Lock::Pid(pid) => pid,
    };
    if alive(pid) {
        return LockCleanup { pid: Some(pid), ..LockCleanup::without("pid_alive") };
    }
    let mut removed = Vec::new();
    for name in SINGLETON_FILES {
        let target = profile_dir.join(name);
        if fs::symlink_metadata(&target).is_err() {
            continue;
        }
        if fs::remove_file(&target).is_ok() {
            removed.push(name.to_owned());
        }
    }
    LockCleanup { cleaned: !removed.is_empty(), reason: "stale_removed", pid: Some(pid), removed }
}

/// A private (`0700`) profile folder for one session of the browser. Remove it with
/// [`remove_private_profile_dir`].
pub fn create_private_profile_dir(prefix: &str) -> Result<PathBuf> {
    let dir = tempfile::Builder::new().prefix(prefix).tempdir()?.keep();
    set_mode(&dir, 0o700);
    seed_profile_preferences(&dir)?;
    Ok(dir)
}

/// Takes a profile folder away, as well as it can: a browser that is still closing may hold files.
pub fn remove_private_profile_dir(dir: &Path) {
    if dir.as_os_str().is_empty() {
        return;
    }
    for attempt in 0..5 {
        if fs::remove_dir_all(dir).is_ok() || !dir.exists() {
            return;
        }
        if attempt < 4 {
            std::thread::sleep(std::time::Duration::from_millis(80));
        }
    }
}

/// The few variables the browser starts with, no secrets among them: display, X11, D-Bus and
/// language where they are set.
pub fn build_chromium_env(env: &Env, platform: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let path = match var(env, "PATH") {
        Some(path) => path.to_owned(),
        None if platform == "win32" => format!("{}\\System32", var(env, "SystemRoot").unwrap_or("C:\\Windows")),
        None => "/usr/local/bin:/usr/bin:/bin".to_owned(),
    };
    out.push(("PATH".into(), path));
    out.push(("HOME".into(), var(env, "HOME").map_or_else(|| home().to_string_lossy().into_owned(), str::to_owned)));
    let windows: &[&str] = if platform == "win32" { &WINDOWS_ENV_VARS } else { &[] };
    for name in FORWARDED_ENV_VARS.iter().chain(windows) {
        if let Some(value) = var(env, name) {
            out.push(((*name).to_owned(), value.to_owned()));
        }
    }
    out
}

/// Everything [`build_chromium_args`] needs.
#[derive(Clone, Debug)]
pub struct LaunchArgs<'a> {
    pub profile_dir: &'a Path,
    pub headless: Option<bool>,
    pub display_mode: Option<&'a Value>,
    pub platform: &'a str,
    pub env: &'a Env,
    /// Flags from Botkins' own code (tests use them for self-signed certificates): trusted.
    pub extra_args: &'a [String],
    /// The person's `nativeBrowserArgs` setting: filtered.
    pub user_args: &'a Value,
}

/// The hardened flags Chromium starts with, for `--remote-debugging-pipe`.
pub fn build_chromium_args(launch: &LaunchArgs<'_>) -> Vec<String> {
    let LaunchArgs { profile_dir, headless, display_mode, platform, env, extra_args, user_args } = *launch;
    let resolved = resolve_display_mode(display_mode, headless, platform, env);
    let mut args: Vec<String> = vec!["--remote-debugging-pipe".into(), format!("--user-data-dir={}", profile_dir.display())];
    if resolved.headless {
        args.push("--headless=new".into());
    }
    for flag in [
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "--disable-extensions",
        "--disable-default-apps",
        "--disable-component-update",
        "--disable-background-networking",
        "--disable-breakpad",
        "--disable-client-side-phishing-detection",
        "--disable-features=Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints",
        "--metrics-recording-only",
        "--mute-audio",
    ] {
        args.push(flag.into());
    }
    args.push(if resolved.headless { "--hide-scrollbars" } else { "--window-position=0,0" }.into());
    args.push("--window-size=1280,900".into());
    args.push("--force-color-profile=srgb".into());
    let from_env = env.get("BOTKINS_CHROMIUM_ARGS").map_or(Value::Null, |text| Value::String(text.clone()));
    let mut extra: Vec<String> = parse_extra_chromium_args(&from_env).args;
    extra.extend(parse_extra_chromium_args(user_args).args);
    extra.extend(extra_args.iter().cloned());
    let (blink, rest) = merge_blink_features(&extra);
    args.push(blink);
    if platform == "linux" {
        args.push("--password-store=basic".into());
    }
    if should_disable_dev_shm(platform) {
        args.push("--disable-dev-shm-usage".into());
    }
    if platform == "linux" && env.get("BOTKINS_CHROMIUM_NO_SANDBOX").is_some_and(|value| value == "1") {
        args.push("--no-sandbox".into());
    }
    args.extend(rest);
    args.push("about:blank".into());
    args
}
