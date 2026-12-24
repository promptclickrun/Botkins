//! Lets terminals outside Botkins run a provider's command-line tool (`providers/cli-access.mjs`),
//! by adding a small shim that starts the command Botkins already selected. Nothing is installed
//! twice: the shim only points at that command. Botkins never edits shell profiles, the Windows
//! registry or `PATH`, never overwrites or shadows another command, and never asks for
//! administrator rights.
//!
//! Scopes:
//! - user: `<command>` (POSIX) or `<command>.cmd` (Windows) in a folder inside home that is already
//!   on the login `PATH` (`~/.local/bin` or `~/bin`).
//! - system: `/usr/local/bin` on Linux and macOS, only when Botkins already runs as root and every
//!   folder from the root down to the command (and its node) is root-owned and not writable by
//!   group or others. Never on Windows.
//!
//! Each shim starts with a marker line, so Botkins removes only the files it wrote.

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    path::Path,
    pin::Pin,
    sync::Arc,
};

use bk_base::{Error, Json, Result, Value, json};
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::cli::{dirname, is_absolute, join, normalize};

const MAX_SHIM: u64 = 4096;
/// The command's name, as a file name.
fn command_ok(command: &str) -> bool {
    Regex::new(r"(?i)^[a-z0-9][a-z0-9._-]{0,63}$").expect("a fixed pattern").is_match(command)
}

/// `PATH` of apps opened from the desktop, when it differs from the login shell. macOS launchd
/// gives Dock and Finder apps this `PATH`; systemd user sessions on Linux default to the second.
fn gui_path(platform: &str) -> Option<&'static str> {
    match platform {
        "darwin" => Some("/usr/bin:/bin:/usr/sbin:/sbin"),
        "linux" => Some("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"),
        _ => None,
    }
}

/// Variables an external shell would have. Botkins-only ones never reach the verification.
const KEEP_POSIX: [&str; 7] = ["USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"];
const KEEP_WINDOWS: [&str; 15] = [
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "PATHEXT",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERNAME",
    "ProgramFiles",
    "ProgramData",
];

/// How the person's own choice of command stands: `Candidate` of the resolver, as the access check reads it.
#[derive(Clone, Debug, Default)]
pub struct Selected {
    pub state: String,
    pub path: String,
    pub real_path: String,
    pub version: String,
    /// A Node beside the command, when it is a script for it.
    pub node: Option<String>,
    /// `None`: the copy has no outside runtime; `Some(None)`: it needs one and none was found; `Some(Some(path))`.
    pub external_node: Option<Option<String>>,
    /// The package's script a Windows shim points at.
    pub script: Option<String>,
}

type Verifying = Pin<Box<dyn Future<Output = bool> + Send>>;

/// Starts the command the way a terminal would, and says whether it came up with the version
/// that was chosen. The node is the one a script runs on, when there is one.
pub type Verify = Arc<dyn Fn(String, BTreeMap<String, String>, Option<String>) -> Verifying + Send + Sync>;

/// What a scan or a change is asked about.
pub struct AccessInput {
    pub command: String,
    pub selected: Option<Selected>,
    pub home: String,
    pub platform: String,
    pub env: BTreeMap<String, String>,
    /// The login shell's `PATH`.
    pub login_path: String,
    /// Whether the login shell has an alias of that name.
    pub alias: bool,
    pub verify: Verify,
}

/// For tests only: what the real computer decides.
#[derive(Clone, Debug, Default)]
pub struct Internals {
    pub system_dir: Option<String>,
    pub uid: Option<u32>,
    pub root_uid: Option<u32>,
    pub stop_at: Option<String>,
    pub gui_path: Option<String>,
}

fn refusal(code: &str, message: impl Into<String>) -> Error {
    Error::coded(code, message)
}

#[derive(Clone, Debug, Default)]
struct Entry {
    scope: &'static str,
    path: String,
    enabled: bool,
    can_enable: bool,
    can_disable: bool,
    message: String,
    stat: Option<Value>,
    content: Option<String>,
    fingerprint: Value,
    shim: Option<String>,
}

struct Target {
    ok: bool,
    message: String,
    path: String,
    real_path: String,
    node: Option<String>,
    fingerprint: Value,
}

struct Ctx<'a> {
    input: &'a AccessInput,
    windows: bool,
    delimiter: char,
    uid: i64,
    root_uid: i64,
    #[cfg_attr(not(unix), allow(dead_code, reason = "only the walk over owners reads it, and Windows has none"))]
    stop_at: Option<String>,
    system_dir: Option<String>,
    file: String,
    pathext: Vec<String>,
    shell_env: BTreeMap<String, String>,
    gui_env: BTreeMap<String, String>,
    gui: Option<String>,
    verified_node: Option<String>,
}

fn context<'a>(input: &'a AccessInput, internals: &Internals) -> Result<Ctx<'a>> {
    if !command_ok(&input.command) {
        return Err(refusal("invalid", "Unknown command."));
    }
    if !is_absolute(&input.home) {
        return Err(refusal("invalid", "Unknown home folder."));
    }
    if !["linux", "darwin", "win32"].contains(&input.platform.as_str()) {
        return Err(refusal("invalid", "Unsupported platform."));
    }
    let windows = input.platform == "win32";
    let mut base = BTreeMap::new();
    for key in if windows { KEEP_WINDOWS.as_slice() } else { KEEP_POSIX.as_slice() } {
        if let Some(value) = input.env.get(*key) {
            base.insert((*key).to_owned(), value.clone());
        }
    }
    if windows {
        base.entry("USERPROFILE".to_owned()).or_insert_with(|| input.home.clone());
    } else {
        base.insert("HOME".into(), input.home.clone());
    }
    let mut shell_env = base.clone();
    shell_env.insert("PATH".into(), input.login_path.clone());
    let mut gui_env = base;
    gui_env
        .insert("PATH".into(), internals.gui_path.clone().or_else(|| gui_path(&input.platform).map(str::to_owned)).unwrap_or_else(|| input.login_path.clone()));
    let pathext = input.env.get("PATHEXT").filter(|value| !value.is_empty()).map_or(".COM;.EXE;.BAT;.CMD", String::as_str);
    let ext = Regex::new(r"(?i)^\.[a-z0-9]+$").expect("a fixed pattern");
    let uid = internals.uid.map_or_else(current_uid, i64::from);
    Ok(Ctx {
        input,
        windows,
        delimiter: if windows { ';' } else { ':' },
        uid,
        root_uid: internals.root_uid.map_or(0, i64::from),
        stop_at: internals.stop_at.clone(),
        system_dir: (!windows).then(|| internals.system_dir.clone().unwrap_or_else(|| "/usr/local/bin".into())),
        file: if windows { format!("{}.cmd", input.command) } else { input.command.clone() },
        pathext: pathext.split(';').filter(|item| ext.is_match(item)).take(24).map(str::to_owned).collect(),
        shell_env,
        gui_env,
        gui: None,
        verified_node: None,
    })
}

/// Who runs Botkins, or -1 where that has no meaning.
#[cfg(unix)]
fn current_uid() -> i64 {
    // SAFETY: `getuid` takes no arguments, touches no memory and cannot fail.
    i64::from(unsafe { libc::getuid() })
}

#[cfg(not(unix))]
fn current_uid() -> i64 {
    -1
}

static LOCKS: parking_lot::Mutex<Option<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = parking_lot::Mutex::new(None);

fn lock_for(command: &str) -> Arc<tokio::sync::Mutex<()>> {
    LOCKS.lock().get_or_insert_with(HashMap::new).entry(command.to_owned()).or_default().clone()
}

/// Scans or changes terminal access to the selected command. Answers one entry per scope for a
/// scan and after every change. A change needs `{action: "enable" | "disable", scope, revision,
/// confirmed: true}`; the revision must match a fresh scan. `available` means the switch can be
/// changed now.
pub async fn cli_access(input: &AccessInput, request: &Value, internals: &Internals) -> Result<Value> {
    let mut ctx = context(input, internals)?;
    let action = request.text("action");
    if action == Some("scan") {
        return Ok(publish(&scan(&mut ctx).await));
    }
    if action != Some("enable") && action != Some("disable") {
        return Err(refusal("invalid", "Unknown action."));
    }
    let scope = request.text("scope");
    let revision = request.text("revision");
    if request.at("confirmed") != &Value::Bool(true) {
        return Err(refusal("unconfirmed", "Confirm the change first."));
    }
    if scope != Some("user") && scope != Some("system") {
        return Err(refusal("invalid", "Unknown scope."));
    }
    let Some(revision) = revision.filter(|revision| !revision.is_empty()) else { return Err(refusal("invalid", "Missing revision.")) };
    let lock = lock_for(&input.command);
    let _held = lock.lock().await;
    let entries = scan(&mut ctx).await;
    let entry = entries.iter().find(|entry| Some(entry.0.scope) == scope).expect("both scopes are scanned").clone();
    if entry.1 != revision {
        return Err(refusal("stale", "This changed. Check again."));
    }
    let entry = entry.0;
    if action == Some("enable") {
        if entry.enabled {
            return Ok(publish(&scan(&mut ctx).await));
        }
        if !entry.can_enable {
            return Err(refusal("unavailable", entry.message));
        }
        enable(&mut ctx, &entry).await?;
    } else {
        if !entry.enabled {
            return Ok(publish(&scan(&mut ctx).await));
        }
        if !entry.can_disable {
            return Err(refusal("unavailable", entry.message));
        }
        remove(&entry.path, entry.content.as_deref().unwrap_or(""))?;
    }
    Ok(publish(&scan(&mut ctx).await))
}

/// Only the fields the interface promises; internal state never leaves this module.
fn publish(entries: &[(Entry, String)]) -> Value {
    Value::Array(
        entries
            .iter()
            .map(|(entry, revision)| {
                json!({"scope": entry.scope, "path": entry.path, "enabled": entry.enabled, "available": if entry.enabled { entry.can_disable } else { entry.can_enable }, "message": entry.message, "revision": revision})
            })
            .collect(),
    )
}

async fn scan(ctx: &mut Ctx<'_>) -> Vec<(Entry, String)> {
    let target = check_selected(ctx).await;
    let shell_path = ctx.shell_env.get("PATH").cloned().unwrap_or_default();
    let resolved = resolve_command(ctx, &shell_path);
    let gui_path = ctx.gui_env.get("PATH").cloned().unwrap_or_default();
    ctx.gui = resolve_command(ctx, &gui_path);
    let entries = vec![user_entry(ctx, &target, resolved.as_deref()), system_entry(ctx, &target, resolved.as_deref())];
    entries
        .into_iter()
        .map(|entry| {
            let revision = revision_of(ctx, &entry, resolved.as_deref());
            (entry, revision)
        })
        .collect()
}

// ---- The selected command --------------------------------------------------------------------

/// Rechecks the host's selection on disk.
async fn check_selected(ctx: &mut Ctx<'_>) -> Target {
    let no =
        |message: &str| Target { ok: false, message: message.to_owned(), path: String::new(), real_path: String::new(), node: None, fingerprint: Value::Null };
    let Some(selected) = ctx.input.selected.clone() else { return no("Choose a working command first.") };
    if selected.state != "ready" || !is_absolute(&selected.path) || !is_absolute(&selected.real_path) {
        return no("Choose a working command first.");
    }
    let runtime = selected.external_node.clone().flatten().or_else(|| selected.node.clone().filter(|_| selected.external_node.is_none()));
    let needs_node = "This copy needs a compatible Node.js outside Botkins. Choose a standalone copy or install Node.js and check again.";
    if selected.external_node == Some(None) {
        return no(needs_node);
    }
    if let Some(runtime) = &runtime
        && !is_absolute(runtime)
    {
        return no("Choose a working command first.");
    }
    let Ok(real) = bk_base::os::realpath(&selected.path) else { return no("The command changed. Check again.") };
    if real.to_string_lossy() != selected.real_path {
        return no("The command changed. Check again.");
    }
    if !runnable(ctx, &selected.real_path.clone(), runtime.is_none()) {
        return no(&format!("{} can't run.", selected.path));
    }
    let node = runtime.as_ref().and_then(|runtime| bk_base::os::realpath(runtime).ok()).map(|node| node.to_string_lossy().into_owned());
    if let Some(runtime) = &runtime
        && !node.as_deref().is_some_and(|node| runnable(ctx, node, true))
    {
        return no(&format!("{runtime} can't run."));
    }
    // Botkins can launch a bundled script with Electron. A shortcut has no such runtime.
    if selected.external_node.as_ref().is_some_and(Option::is_some) && ctx.verified_node != node {
        let verify = ctx.input.verify.clone();
        if !verify(selected.path.clone(), ctx.shell_env.clone(), node.clone()).await {
            return no(needs_node);
        }
        ctx.verified_node.clone_from(&node);
    }
    if ctx.windows && node.is_none() && !Regex::new(r"(?i)\.(exe|cmd|bat)$").expect("a fixed pattern").is_match(&selected.path) {
        return no("Windows can't start this command from a terminal.");
    }
    if let Some(script) = &selected.script
        && !runnable(ctx, script, false)
    {
        return no("The package changed. Check again.");
    }
    // Windows npm launchers are batch, not JavaScript. Pin the script that passed the probe.
    let mut fingerprint = Vec::new();
    for file in [Some(selected.path.as_str()), selected.script.as_deref(), node.as_deref()].into_iter().flatten() {
        let Ok(info) = bk_base::os::stat(file) else { return no("The command changed. Check again.") };
        fingerprint.push(stat_row(&info));
    }
    Target {
        ok: true,
        message: String::new(),
        path: selected.script.clone().unwrap_or(selected.path.clone()),
        real_path: real.to_string_lossy().into_owned(),
        node,
        fingerprint: Value::Array(fingerprint),
    }
}

fn stat_row(info: &bk_base::os::Meta) -> Value {
    use bk_base::os::MetadataExt as _;
    json!([info.dev(), info.ino(), info.mode(), info.size(), mtime_ms(info)])
}

fn mtime_ms(info: &std::fs::Metadata) -> f64 {
    info.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |since| since.as_secs_f64() * 1000.0)
}

fn runnable(ctx: &Ctx<'_>, file: &str, executable: bool) -> bool {
    let Ok(info) = std::fs::metadata(file) else { return false };
    if !info.is_file() {
        return false;
    }
    if executable && !ctx.windows {
        return crate::cli::runnable(file, &ctx.input.platform);
    }
    std::fs::File::open(file).is_ok()
}

// ---- Shims -----------------------------------------------------------------------------------

fn digest(body: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(body.as_bytes());
    hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

fn header(command: &str, windows: bool, body: &str) -> String {
    let mark = format!("Botkins command access: {command} {}", digest(body));
    if windows { format!("@echo off\r\nrem {mark}\r\n") } else { format!("#!/bin/sh\n# {mark}\n") }
}

fn owns(command: &str, windows: bool, content: &str) -> bool {
    let first = content.find('\n').map_or(0, |at| at + 1);
    let second = content[first.min(content.len())..].find('\n').map(|at| first + at);
    let body_at = second.map_or(0, |at| at + 1);
    let body = &content[body_at.min(content.len())..];
    !body.is_empty() && content == format!("{}{}", header(command, windows, body), body)
}

/// A shortcut is an output of setup, not another candidate or an update target.
pub fn is_access_shim(file: &str, command: &str, platform: &str) -> bool {
    let Ok(info) = std::fs::metadata(file) else { return false };
    if !info.is_file() || info.len() > MAX_SHIM {
        return false;
    }
    std::fs::read_to_string(file).is_ok_and(|content| owns(command, platform == "win32", &content))
}

/// The shim's text for `program` (and `node`, when the command is a script for it), or none.
fn shim_text(ctx: &Ctx<'_>, program: &str, node: Option<&str>) -> Option<String> {
    let parts: Vec<&str> = node.into_iter().chain(std::iter::once(program)).collect();
    if parts.iter().any(|part| part.chars().any(|c| (c as u32) < 0x20 || c as u32 == 0x7f)) {
        return None;
    }
    if ctx.windows && parts.iter().any(|part| part.chars().any(|c| "\"%!^&|<>".contains(c))) {
        return None;
    }
    let quote = |part: &str| format!("'{}'", part.replace('\'', "'\\''"));
    let body = if ctx.windows {
        format!("{} %*\r\n", parts.iter().map(|part| format!("\"{part}\"")).collect::<Vec<_>>().join(" "))
    } else {
        format!("exec {} \"$@\"\n", parts.iter().map(|part| quote(part)).collect::<Vec<_>>().join(" "))
    };
    let text = format!("{}{}", header(&ctx.input.command, ctx.windows, &body), body);
    (text.len() as u64 <= MAX_SHIM).then_some(text)
}

enum Kind {
    None,
    Ours,
    Other,
}

struct Here {
    kind: Kind,
    content: Option<String>,
    stat: Option<Value>,
}

/// The current file at `path`.
fn inspect(ctx: &Ctx<'_>, path: &str) -> Here {
    let Ok(info) = bk_base::os::lstat(path) else { return Here { kind: Kind::None, content: None, stat: None } };
    let stat = Some(file_stat(&info));
    if !info.is_file() || info.len() > MAX_SHIM {
        return Here { kind: Kind::Other, content: None, stat };
    }
    let content = std::fs::read_to_string(path).unwrap_or_default();
    Here { kind: if owns(&ctx.input.command, ctx.windows, &content) { Kind::Ours } else { Kind::Other }, content: Some(content), stat }
}

fn file_stat(info: &bk_base::os::Meta) -> Value {
    use bk_base::os::MetadataExt as _;
    json!({"mode": info.mode(), "uid": info.uid(), "size": info.size(), "ino": info.ino(), "mtimeMs": mtime_ms(info)})
}

/// Removes `path` only if it still holds exactly `content`.
fn remove(path: &str, content: &str) -> Result<()> {
    let info = std::fs::symlink_metadata(path)?;
    let now = if info.is_file() { std::fs::read_to_string(path).ok() } else { None };
    if now.as_deref() != Some(content) {
        return Err(refusal("stale", "This changed. Check again."));
    }
    std::fs::remove_file(path)?;
    Ok(())
}

async fn enable(ctx: &mut Ctx<'_>, entry: &Entry) -> Result<()> {
    let dir = dirname(&entry.path);
    // A user folder on PATH that doesn't exist yet is created, and removed again on failure.
    let created = if entry.scope == "user" { make_dirs(&dir)? } else { None };
    let mut wrote = false;
    let staging = join(&[&dir, &format!(".botkins-{}", bk_base::uuid())]);
    let shim = entry.shim.clone().unwrap_or_default();
    let outcome: Result<()> = async {
        // Publish a complete file without replacing a command that appeared after the scan.
        let made = write_staged(&staging, &shim, entry.scope == "system", &entry.path, ctx.windows);
        if made.is_ok() {
            wrote = true;
        }
        let _ = std::fs::remove_file(&staging);
        made?;
        check_startup(ctx, &entry.path).await
    }
    .await;
    if let Err(error) = outcome {
        if wrote && let Err(undo) = remove(&entry.path, &shim) {
            let gone = !Path::new(&entry.path).exists();
            if !gone {
                tracing::warn!("could not undo a command shortcut: {undo}");
                return Err(Error::new(format!("Couldn't undo the change at {}. Check the shortcut.", entry.path)));
            }
        }
        if let Some(created) = created {
            let mut p = dir.clone();
            while inside(&created, &p) {
                let _ = std::fs::remove_dir(&p);
                let next = dirname(&p);
                if next == p {
                    break;
                }
                p = next;
            }
        }
        return Err(error);
    }
    Ok(())
}

/// Makes the folder and the ones above it that are missing; the first it made, or none.
fn make_dirs(dir: &str) -> Result<Option<String>> {
    let mut first = None;
    let mut missing = Vec::new();
    let mut p = dir.to_owned();
    while !Path::new(&p).exists() {
        missing.push(p.clone());
        let next = dirname(&p);
        if next == p {
            break;
        }
        p = next;
    }
    if let Some(top) = missing.last() {
        first = Some(top.clone());
    }
    for folder in missing.iter().rev() {
        std::fs::create_dir(folder)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(first)
}

#[cfg(unix)]
fn write_staged(staging: &str, shim: &str, system: bool, target: &str, windows: bool) -> Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(staging)?;
    file.write_all(shim.as_bytes())?;
    drop(file);
    if !windows {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(staging, std::fs::Permissions::from_mode(if system { 0o755 } else { 0o700 }))?;
    }
    std::fs::hard_link(staging, target)?;
    Ok(())
}

#[cfg(not(unix))]
fn write_staged(staging: &str, shim: &str, _system: bool, target: &str, _windows: bool) -> Result<()> {
    std::fs::OpenOptions::new().write(true).create_new(true).open(staging).and_then(|mut file| std::io::Write::write_all(&mut file, shim.as_bytes()))?;
    std::fs::hard_link(staging, target)?;
    Ok(())
}

/// Resolves the command like a fresh terminal (and a desktop app) would, then starts it.
async fn check_startup(ctx: &mut Ctx<'_>, shim: &str) -> Result<()> {
    let shell_path = ctx.shell_env.get("PATH").cloned().unwrap_or_default();
    let found = resolve_command(ctx, &shell_path);
    if !found.as_deref().is_some_and(|found| same(ctx, found, shim)) {
        return Err(refusal("failed", format!("Terminals would run {} instead.", found.as_deref().unwrap_or("nothing"))));
    }
    let verify = ctx.input.verify.clone();
    if !verify(if ctx.windows { shim.to_owned() } else { ctx.input.command.clone() }, ctx.shell_env.clone(), None).await {
        return Err(refusal("failed", format!("{} didn't start from a terminal.", ctx.input.command)));
    }
    let gui_path = ctx.gui_env.get("PATH").cloned().unwrap_or_default();
    let gui = resolve_command(ctx, &gui_path);
    if let Some(gui) = &gui
        && !same(ctx, gui, shim)
    {
        return Err(refusal("failed", format!("Desktop apps would run {gui} instead.")));
    }
    // A GUI that does not search the shortcut directory can still use its absolute path.
    let again = if gui.is_some() && !ctx.windows { ctx.input.command.clone() } else { shim.to_owned() };
    if !verify(again, ctx.gui_env.clone(), None).await {
        return Err(refusal("failed", format!("{} didn't start for desktop apps.", ctx.input.command)));
    }
    Ok(())
}

// ---- Command resolution ----------------------------------------------------------------------

fn path_dirs(ctx: &Ctx<'_>, value: &str) -> Vec<String> {
    value
        .split(ctx.delimiter)
        .take(128)
        .filter(|dir| !dir.is_empty() && is_absolute(dir))
        // `path.resolve`: no separator at the end, but for a root.
        .map(normalize)
        .map(|dir| if dir.len() > 1 && dirname(&dir) != dir { dir.trim_end_matches(std::path::is_separator).to_owned() } else { dir })
        .collect()
}

/// The file a clean shell would start for the command on `path_value`, or none.
fn resolve_command(ctx: &Ctx<'_>, path_value: &str) -> Option<String> {
    let names: Vec<String> = if ctx.windows {
        ctx.pathext.iter().map(|ext| format!("{}{}", ctx.input.command, ext.to_lowercase())).collect()
    } else {
        vec![ctx.input.command.clone()]
    };
    for dir in path_dirs(ctx, path_value) {
        for name in &names {
            let file = join(&[&dir, name]);
            if runnable(ctx, &file, true) {
                return Some(file);
            }
        }
    }
    None
}

fn same(ctx: &Ctx<'_>, a: &str, b: &str) -> bool {
    if ctx.windows { a.eq_ignore_ascii_case(b) } else { a == b }
}

fn inside(parent: &str, child: &str) -> bool {
    // As `path.relative` compares them: Windows doesn't tell letter cases apart.
    if cfg!(windows) {
        return Path::new(&child.to_lowercase()).starts_with(parent.to_lowercase());
    }
    Path::new(child).starts_with(parent)
}

// ---- Scopes ----------------------------------------------------------------------------------

fn gui_note(ctx: &Ctx<'_>, scope: &str) -> &'static str {
    if ctx.input.platform == "darwin" {
        return " Use the full path in apps opened from the Dock or Finder.";
    }
    if ctx.input.platform == "linux" && scope == "user" {
        return " Sign out and back in. If desktop apps still can't find it, use the full path.";
    }
    " Restart desktop apps to pick up the change."
}

#[derive(Default)]
struct Problem {
    enable: Option<String>,
    disable: Option<String>,
}

/// Shared state checks for a scope folder.
fn entry_for(ctx: &Ctx<'_>, scope: &'static str, path: &str, target: &Target, resolved: Option<&str>, problem: Option<Problem>) -> Entry {
    let here = inspect(ctx, path);
    let mut base = Entry {
        scope,
        path: path.to_owned(),
        stat: here.stat.clone(),
        content: here.content.clone(),
        fingerprint: target.fingerprint.clone(),
        ..Entry::default()
    };
    let command = &ctx.input.command;
    if matches!(here.kind, Kind::Ours) {
        let shim = if target.ok { shim_text(ctx, if scope == "system" { &target.real_path } else { &target.path }, target.node.as_deref()) } else { None };
        let message = if let Some(disable) = problem.as_ref().and_then(|problem| problem.disable.clone()) {
            disable
        } else if !target.ok {
            "The shortcut is on, but its command is unavailable. Turn it off before choosing another copy.".to_owned()
        } else if !resolved.is_some_and(|resolved| same(ctx, resolved, path)) {
            format!("On, but terminals run {} first.", resolved.unwrap_or("nothing"))
        } else if shim.as_ref().is_some_and(|shim| here.content.as_ref() != Some(shim)) {
            "On, but it starts an older command. Turn it off and on again to update.".to_owned()
        } else {
            format!("On. Terminals run {command} from {path}.{}", gui_note(ctx, scope))
        };
        base.enabled = true;
        base.can_disable = problem.as_ref().is_none_or(|problem| problem.disable.is_none());
        base.message = message;
        return base;
    }
    if let Some(enable) = problem.as_ref().and_then(|problem| problem.enable.clone()) {
        base.message = enable;
        return base;
    }
    if !target.ok {
        base.message.clone_from(&target.message);
        return base;
    }
    if ctx.input.alias {
        base.message = format!("Your login shell already has an alias for {command}. Botkins won't replace it.");
        return base;
    }
    let too_many = [ctx.shell_env.get("PATH"), ctx.gui_env.get("PATH")].into_iter().flatten().any(|value| value.split(ctx.delimiter).count() > 128);
    if too_many {
        base.message = "Too many search folders to check for conflicts. No shortcut added.".into();
        return base;
    }
    if let (Some(gui), None) = (&ctx.gui, resolved) {
        base.message = format!("Desktop apps already run {gui}. Botkins won't hide it.");
        return base;
    }
    if matches!(here.kind, Kind::Other) {
        base.message = format!("Another {command} is already at {path}. Botkins won't replace it.");
        return base;
    }
    if let Some(resolved) = resolved {
        let same_copy = bk_base::os::realpath(resolved).ok().is_some_and(|real| real.to_string_lossy() == target.real_path);
        base.message = if same_copy {
            format!("Terminals already run this command from {resolved}.")
        } else {
            format!("Terminals already run {resolved}. Botkins won't hide it.")
        };
        return base;
    }
    let Some(shim) = shim_text(ctx, if scope == "system" { &target.real_path } else { &target.path }, target.node.as_deref()) else {
        base.message = "This command's folder has characters a shim can't use.".into();
        return base;
    };
    base.can_enable = true;
    base.message = format!("Off. Turning it on adds {path}. Open a new terminal if it isn't found.{}", gui_note(ctx, scope));
    base.shim = Some(shim);
    base
}

fn user_entry(ctx: &Ctx<'_>, target: &Target, resolved: Option<&str>) -> Entry {
    let home = &ctx.input.home;
    let mut candidates = vec![join(&[home, ".local", "bin"]), join(&[home, "bin"])];
    if ctx.windows {
        candidates.push(join(&[home, "AppData", "Roaming", "npm"]));
        candidates.push(join(&[home, "AppData", "Local", "Microsoft", "WinGet", "Links"]));
    }
    let shell_path = ctx.shell_env.get("PATH").cloned().unwrap_or_default();
    let on_path = path_dirs(ctx, &shell_path);
    // A shim we wrote earlier wins, wherever it is, so it can always be turned off.
    for dir in &candidates {
        let path = join(&[dir, &ctx.file]);
        if matches!(inspect(ctx, &path).kind, Kind::Ours) {
            return entry_for(ctx, "user", &path, target, resolved, user_folder_problem(ctx, dir));
        }
    }
    let dir = candidates.iter().find(|candidate| on_path.iter().any(|dir| same(ctx, candidate, dir)));
    let first = join(&[&candidates[0], &ctx.file]);
    match dir {
        None if resolved.is_some() => entry_for(ctx, "user", &first, target, resolved, None),
        None => {
            let shown = if ctx.windows { candidates[0].clone() } else { "~/.local/bin".to_owned() };
            let how = if ctx.windows { "your user Path in Environment Variables" } else { "PATH in your shell profile" };
            let enable = format!(
                "Add {shown} to {how}, then open a new terminal. Botkins doesn't change {}.",
                if ctx.windows { "the registry" } else { "shell profiles" }
            );
            entry_for(ctx, "user", &first, target, resolved, Some(Problem { enable: Some(enable), disable: None }))
        }
        Some(dir) => entry_for(ctx, "user", &join(&[dir, &ctx.file]), target, resolved, user_folder_problem(ctx, dir)),
    }
}

/// Refuses user folders outside home, or ones another account can write to.
fn user_folder_problem(ctx: &Ctx<'_>, dir: &str) -> Option<Problem> {
    let home_real = bk_base::os::realpath(&ctx.input.home).map_or_else(|_| ctx.input.home.clone(), |real| real.to_string_lossy().into_owned());
    let mut existing = dir.to_owned();
    while existing != dirname(&existing) && std::fs::symlink_metadata(&existing).is_err() {
        existing = dirname(&existing);
    }
    let both = |message: String| Some(Problem { enable: Some(message.clone()), disable: Some(message) });
    let Some(real) = bk_base::os::realpath(&existing).ok().map(|real| real.to_string_lossy().into_owned()).filter(|real| inside(&home_real, real)) else {
        return both(format!("{dir} is outside your home folder."));
    };
    let _ = real;
    let home = normalize(&ctx.input.home);
    let mut p = existing;
    loop {
        if !inside(&home, &p) || p == dirname(&p) {
            return both("Choose a folder inside your home folder.".into());
        }
        let Ok(info) = std::fs::symlink_metadata(&p) else { return both("Choose a folder inside your home folder.".into()) };
        if info.file_type().is_symlink() || !info.is_dir() || (!ctx.windows && !private(ctx, &info)) {
            return both(format!("{dir} isn't a private command folder."));
        }
        if same(ctx, &p, &home) {
            return None;
        }
        p = dirname(&p);
    }
}

#[cfg(unix)]
fn private(ctx: &Ctx<'_>, info: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    i64::from(info.uid()) == ctx.uid && info.mode() & 0o022 == 0
}

#[cfg(not(unix))]
fn private(_ctx: &Ctx<'_>, _info: &std::fs::Metadata) -> bool {
    true
}

fn system_entry(ctx: &Ctx<'_>, target: &Target, resolved: Option<&str>) -> Entry {
    let Some(system_dir) = &ctx.system_dir else {
        return Entry {
            scope: "system",
            message: "Windows has no safe shared command folder. Turn it on for you instead.".into(),
            fingerprint: Value::Null,
            ..Entry::default()
        };
    };
    let path = join(&[&normalize(system_dir), &ctx.file]);
    let problem = if ctx.uid != ctx.root_uid {
        Some(Problem {
            enable: Some("Needs administrator rights. Botkins doesn't ask for them.".into()),
            disable: Some("On for all users. Removing it needs administrator rights, and Botkins doesn't ask for them.".into()),
        })
    } else {
        system_problem(ctx, target)
    };
    entry_for(ctx, "system", &path, target, resolved, problem)
}

/// Every folder from the root to the system folder, the command and its node must be root's alone.
fn system_problem(ctx: &Ctx<'_>, target: &Target) -> Option<Problem> {
    let dir = normalize(ctx.system_dir.as_deref().unwrap_or_default());
    let enable_only = |message: String| Some(Problem { enable: Some(message), disable: None });
    if std::fs::symlink_metadata(&dir).is_err() {
        return enable_only(format!("{dir} doesn't exist."));
    }
    if !trusted(ctx, &dir) {
        return Some(Problem { enable: Some(format!("{dir} can be changed by other accounts.")), disable: Some(format!("Check the permissions on {dir}.")) });
    }
    let shell_path = ctx.shell_env.get("PATH").cloned().unwrap_or_default();
    if !path_dirs(ctx, &shell_path).iter().any(|d| same(ctx, d, &dir)) {
        return enable_only(format!("{dir} isn't on the terminal PATH."));
    }
    if !writable(&dir) {
        return enable_only(format!("Botkins can't write to {dir}."));
    }
    if !target.ok {
        return None;
    }
    for file in [Some(target.real_path.as_str()), target.node.as_deref()].into_iter().flatten() {
        if !trusted(ctx, file) {
            return enable_only(format!("{file} can be changed by other accounts, so it can't be shared with all users."));
        }
        if (Some(file) == target.node.as_deref() || target.node.is_none()) && !others_can_run(file) {
            return enable_only(format!("{file} cannot run for all accounts."));
        }
    }
    None
}

#[cfg(unix)]
fn others_can_run(file: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(file).is_ok_and(|info| info.mode() & 0o001 != 0)
}

#[cfg(not(unix))]
fn others_can_run(_file: &str) -> bool {
    true
}

fn writable(dir: &str) -> bool {
    std::fs::metadata(dir).is_ok_and(|info| !info.permissions().readonly())
}

#[cfg(unix)]
fn trusted(ctx: &Ctx<'_>, file: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    let mut p = file.to_owned();
    loop {
        let Ok(info) = std::fs::symlink_metadata(&p) else { return false };
        let need = if info.is_dir() { 0o001 } else { 0o004 };
        if info.file_type().is_symlink() || i64::from(info.uid()) != ctx.root_uid || info.mode() & 0o022 != 0 || info.mode() & need == 0 {
            return false;
        }
        if p == dirname(&p) || ctx.stop_at.as_deref().is_some_and(|stop| p == normalize(stop)) {
            return true;
        }
        p = dirname(&p);
    }
}

#[cfg(not(unix))]
fn trusted(_ctx: &Ctx<'_>, _file: &str) -> bool {
    false
}

fn revision_of(ctx: &Ctx<'_>, entry: &Entry, resolved: Option<&str>) -> String {
    let selected = ctx.input.selected.as_ref().map(|s| json!({"path": s.path, "realPath": s.real_path, "version": s.version, "node": s.node}));
    let state = json!({
        "v": 1, "command": ctx.input.command, "platform": ctx.input.platform, "scope": entry.scope, "path": entry.path, "enabled": entry.enabled,
        "canEnable": entry.can_enable, "canDisable": entry.can_disable, "message": entry.message, "resolved": resolved,
        "selected": selected, "stat": entry.stat, "target": entry.fingerprint, "content": entry.content, "shim": entry.shim,
    });
    digest(&bk_base::js::stringify(&state))[..32].to_owned()
}
