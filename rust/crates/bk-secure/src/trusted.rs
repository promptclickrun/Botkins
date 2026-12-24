//! Finding the one real program `env_exec` may run, and proving it is the one that was approved
//! (`desktop/desktop/trusted-executable.mjs`).
//!
//! Nothing comes from `PATH`. A relative path, a link that leaves the trusted folders, a program
//! that others can write to, a set-user-id program and every shell, interpreter or utility that
//! could print the secret back is refused. The program is opened without following links and
//! hashed from that open file, so what was checked is what is run.

use std::{fs, io::Read, path::Path};

use bk_base::{Result, js, refuse};
use sha2::{Digest, Sha256};

use crate::text::has_control;

/// Shells, script interpreters, programs that send data out, and programs that print the
/// environment. They are refused by the name asked for and by the name of what it resolves to.
pub const BLOCKED_SHELLS: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "dash",
    "ash",
    "ksh",
    "csh",
    "tcsh",
    "fish",
    "rc",
    "nu",
    "nushell",
    "cmd",
    "command",
    "powershell",
    "pwsh",
    "osascript",
    "wscript",
    "cscript",
    "env",
    "printenv",
    "set",
    "export",
    "node",
    "nodejs",
    "python",
    "python2",
    "python3",
    "perl",
    "ruby",
    "php",
    "awk",
    "gawk",
    "mawk",
    "nawk",
    "lua",
    "luajit",
    "deno",
    "bun",
    "tclsh",
    "wish",
    "rscript",
    "julia",
    "expect",
    "curl",
    "wget",
    "nc",
    "ncat",
    "netcat",
    "socat",
    "telnet",
    "ftp",
    "sftp",
    "scp",
    "rsync",
    "xargs",
    "find",
    "exec",
    "eval",
    "sudo",
    "su",
    "doas",
    "nohup",
    "screen",
    "tmux",
    "dd",
    "base64",
    "xxd",
    "od",
    "hexdump",
    "strings",
    "cat",
    "echo",
    "printf",
];

const POSIX_SEARCH_DIRS: [&str; 8] = ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/local/bin", "/snap/bin"];
/// The trusted folders besides the ones programs are usually found in.
const POSIX_MORE_ROOTS: [&str; 12] = [
    "/usr/local/sbin",
    "/usr/local/Cellar",
    "/usr/local/opt",
    "/usr/local/lib",
    "/usr/lib",
    "/usr/libexec",
    "/opt/homebrew/sbin",
    "/opt/homebrew/Cellar",
    "/opt/homebrew/opt",
    "/opt/local/libexec",
    "/snap",
    "/nix/store",
];

/// Whether a name is blocked.
pub fn is_blocked(name: &str) -> bool {
    BLOCKED_SHELLS.contains(&name)
}

/// What a command resolved to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trusted {
    pub requested: String,
    pub resolved_path: String,
    pub exe_sha256: String,
}

/// How a program is looked for.
pub struct Options<'a> {
    /// Folders to trust in place of the usual ones, when there are any.
    pub trusted_dirs: Option<&'a [String]>,
    /// Whether the rules of Windows apply.
    pub windows: bool,
    /// Who the current user is, where that means something.
    pub uid: Option<u32>,
    /// Reads a variable of the environment.
    pub env: &'a dyn Fn(&str) -> Option<String>,
}

impl Options<'_> {
    /// This computer, with the usual folders.
    pub fn host() -> Options<'static> {
        Options { trusted_dirs: None, windows: cfg!(windows), uid: current_uid(), env: &|name| std::env::var(name).ok() }
    }
}

#[cfg(unix)]
fn current_uid() -> Option<u32> {
    // SAFETY: `getuid` takes no arguments, reads nothing of ours and cannot fail.
    Some(unsafe { libc::getuid() })
}

#[cfg(not(unix))]
fn current_uid() -> Option<u32> {
    None
}

fn separator(windows: bool) -> char {
    if windows { '\\' } else { '/' }
}

/// `path.basename`.
fn basename(path: &str, windows: bool) -> &str {
    let trimmed = path.trim_end_matches(|c| c == '/' || (windows && c == '\\'));
    trimmed.rsplit(|c| c == '/' || (windows && c == '\\')).next().unwrap_or("")
}

/// `path.dirname` for an absolute path.
fn dirname(path: &str, windows: bool) -> String {
    let trimmed = path.trim_end_matches(|c| c == '/' || (windows && c == '\\'));
    match trimmed.rfind(|c| c == '/' || (windows && c == '\\')) {
        Some(0) => "/".to_owned(),
        Some(at) => trimmed[..at].to_owned(),
        None => ".".to_owned(),
    }
}

/// `path.normalize`: one separator, no `.` and no `..` inside.
fn normalize(path: &str, windows: bool) -> String {
    let slash = if windows { path.replace('/', "\\") } else { path.to_owned() };
    let sep = separator(windows);
    let absolute = slash.starts_with(sep);
    let mut parts: Vec<&str> = Vec::new();
    for part in slash.split(sep) {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            other => parts.push(other),
        }
    }
    let joined = parts.join(&sep.to_string());
    if absolute {
        format!("{sep}{joined}")
    } else if joined.is_empty() {
        ".".to_owned()
    } else {
        joined
    }
}

fn is_absolute(path: &str, windows: bool) -> bool {
    if windows {
        let bytes = path.as_bytes();
        path.starts_with('\\')
            || path.starts_with('/')
            || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/'))
    } else {
        path.starts_with('/')
    }
}

/// `path.resolve(dir)`.
fn resolve(dir: &str, windows: bool) -> String {
    if is_absolute(dir, windows) {
        return normalize(dir, windows);
    }
    let base = std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".to_owned());
    normalize(&format!("{base}{}{dir}", separator(windows)), windows)
}

/// Node's `realpathSync`: the path is made absolute and tidied first, then each part is looked at
/// in turn and a link is followed from where it stands. A part keeps the spelling it was given,
/// which on a disk that ignores case is not always the one on the disk.
fn real_path(path: &str, windows: bool) -> Option<String> {
    if windows {
        return bk_base::os::realpath(path).ok().map(|real| real.to_string_lossy().into_owned());
    }
    let parts = |text: &str| -> Vec<String> { text.split('/').filter(|part| !part.is_empty()).rev().map(str::to_owned).collect() };
    let mut rest = parts(&resolve(path, false));
    let mut base = std::path::PathBuf::from("/");
    let mut links = 0;
    while let Some(part) = rest.pop() {
        let next = base.join(&part);
        if fs::symlink_metadata(&next).ok()?.file_type().is_symlink() {
            links += 1;
            if links > 40 {
                return None;
            }
            let target = fs::read_link(&next).ok()?;
            let target = if target.is_absolute() { target } else { base.join(target) };
            rest.extend(parts(&resolve(&target.to_string_lossy(), false)));
            base = std::path::PathBuf::from("/");
        } else {
            base = next;
        }
    }
    Some(base.to_string_lossy().into_owned())
}

fn base_name(path: &str, windows: bool) -> String {
    let lower = basename(path, windows).to_lowercase();
    for suffix in [".exe", ".cmd", ".bat", ".com"] {
        if let Some(stem) = lower.strip_suffix(suffix) {
            return stem.to_owned();
        }
    }
    lower
}

fn inside(target: &str, root: &str, windows: bool) -> bool {
    let (target, root) = (normalize(target, windows), normalize(root, windows));
    let (target, root) = if windows { (target.to_lowercase(), root.to_lowercase()) } else { (target, root) };
    if target == root {
        return true;
    }
    let sep = separator(windows);
    let prefix = if root.ends_with(sep) { root } else { format!("{root}{sep}") };
    target.starts_with(&prefix)
}

fn windows_dirs(env: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    let first =
        |names: &[&str], fallback: &str| names.iter().find_map(|name| env(name).filter(|value| !value.is_empty())).unwrap_or_else(|| fallback.to_owned());
    let root = first(&["SystemRoot", "WINDIR"], "C:\\Windows");
    let files = first(&["ProgramFiles"], "C:\\Program Files");
    let files_x86 = first(&["ProgramFiles(x86)"], "C:\\Program Files (x86)");
    vec![format!("{root}\\System32"), format!("{root}\\SysWOW64"), files, files_x86]
}

fn canonical_roots(dirs: &[String], windows: bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for dir in dirs {
        if js::trim(dir).is_empty() {
            continue;
        }
        let absolute = resolve(js::trim(dir), windows);
        let real = real_path(&absolute, windows);
        for candidate in [Some(absolute), real].into_iter().flatten() {
            if !out.contains(&candidate) {
                out.push(candidate);
            }
        }
    }
    out
}

#[cfg(unix)]
fn mode_and_owner(meta: &fs::Metadata) -> (u32, u32) {
    use std::os::unix::fs::MetadataExt;
    (meta.mode(), meta.uid())
}

#[cfg(not(unix))]
fn mode_and_owner(_: &fs::Metadata) -> (u32, u32) {
    (0, 0)
}

fn assert_dir_chain_trusted(file_dir: &str, stop_at: &str, options: &Options, check_above_root: bool) -> Result<()> {
    if options.windows {
        return Ok(());
    }
    let mut current = normalize(file_dir, false);
    let limit = normalize(stop_at, false);
    loop {
        let Ok(meta) = fs::metadata(&current) else { refuse!("Trusted executable directory is inaccessible: {current}") };
        if !meta.is_dir() {
            refuse!("Invalid executable directory: {current}");
        }
        let (mode, owner) = mode_and_owner(&meta);
        if mode & 0o002 != 0 {
            refuse!("Refused executable in world-writable directory \"{current}\".");
        }
        if let Some(uid) = options.uid
            && owner != 0
            && owner != uid
        {
            refuse!("Refused executable under directory \"{current}\" owned by another user.");
        }
        if !check_above_root && current == limit {
            break;
        }
        let parent = dirname(&current, false);
        if parent == current {
            break;
        }
        current = parent;
    }
    Ok(())
}

#[cfg(unix)]
fn open_without_following(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(path)
}

#[cfg(not(unix))]
fn open_without_following(path: &Path) -> std::io::Result<fs::File> {
    fs::File::open(path)
}

#[cfg(unix)]
fn executable_by_user(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(name) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return false };
    // SAFETY: `name` is a valid NUL-terminated string that outlives the call, and `access` only reads it.
    unsafe { libc::access(name.as_ptr(), libc::X_OK) == 0 }
}

#[cfg(not(unix))]
fn executable_by_user(_: &Path) -> bool {
    true
}

fn hash_file(file: &mut fs::File) -> std::io::Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    Ok(hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Resolves a command to the real, trusted program and its SHA-256, or says why not.
///
/// A relative path is refused, and so is a bare name: there is no search of `PATH`. A link is followed
/// once, and where it ends must be inside a trusted folder and must not be a blocked program.
pub fn resolve_trusted_executable(command: &str, options: &Options) -> Result<Trusted> {
    let windows = options.windows;
    let cmd = js::trim(command);
    if cmd.is_empty() || js::len(cmd) > 512 || cmd.contains('\0') || cmd.chars().any(js::is_space) || has_control(cmd) {
        refuse!("Provide a single executable name or path without spaces or shell operators.");
    }
    let requested = base_name(cmd, windows);
    if requested.is_empty() || is_blocked(&requested) {
        refuse!("Refused to run shell, interpreter, or utility \"{}\" with a secret.", if requested.is_empty() { cmd } else { &requested });
    }
    let custom = options.trusted_dirs.is_some_and(|dirs| !dirs.is_empty());
    let roots = match options.trusted_dirs.filter(|dirs| !dirs.is_empty()) {
        Some(dirs) => canonical_roots(dirs, windows),
        None if windows => canonical_roots(&windows_dirs(options.env), windows),
        None => {
            let usual: Vec<String> = POSIX_SEARCH_DIRS.iter().chain(&POSIX_MORE_ROOTS).map(|dir| (*dir).to_owned()).collect();
            canonical_roots(&usual, windows)
        }
    };
    if !is_absolute(cmd, windows) {
        refuse!("env_exec requires an absolute path to a trusted executable (bare names and PATH lookup are not allowed).");
    }
    let Some(resolved) = real_path(cmd, windows) else { refuse!("Executable \"{cmd}\" does not exist or cannot be resolved.") };
    let resolved_name = base_name(&resolved, windows);
    if resolved_name.is_empty() || is_blocked(&resolved_name) {
        refuse!("Refused to run shell, interpreter, or utility \"{}\" with a secret.", if resolved_name.is_empty() { &resolved } else { &resolved_name });
    }
    let Some(root) = roots.iter().find(|root| inside(&resolved, root, windows)) else {
        refuse!("Refused untrusted executable \"{resolved}\": outside trusted executable directories.");
    };
    assert_dir_chain_trusted(&dirname(&resolved, windows), root, options, !custom)?;
    let Ok(mut file) = open_without_following(Path::new(&resolved)) else { refuse!("Executable \"{resolved}\" could not be opened safely for verification.") };
    let meta = file.metadata().map_err(|_| bk_base::Error::new(format!("Executable \"{resolved}\" could not be opened safely for verification.")))?;
    if !meta.is_file() {
        refuse!("Refused non-regular executable \"{resolved}\".");
    }
    if !windows {
        let (mode, owner) = mode_and_owner(&meta);
        if mode & 0o111 == 0 {
            refuse!("File \"{resolved}\" is not executable.");
        }
        if mode & 0o022 != 0 {
            refuse!("Refused writable executable \"{resolved}\": must not be group- or world-writable.");
        }
        if mode & 0o6000 != 0 {
            refuse!("Refused setuid/setgid executable \"{resolved}\".");
        }
        if let Some(uid) = options.uid
            && owner != 0
            && owner != uid
        {
            refuse!("Refused executable \"{resolved}\" owned by another user.");
        }
        if !executable_by_user(Path::new(&resolved)) {
            refuse!("Executable \"{resolved}\" is not executable by the current user.");
        }
    }
    let exe_sha256 = hash_file(&mut file).map_err(|error| bk_base::Error::system(error.to_string()))?;
    Ok(Trusted { requested: cmd.to_owned(), resolved_path: resolved, exe_sha256 })
}

/// The program's file name without its extension and in lower case, as the blocked list names it.
pub fn program_name(path: &str) -> String {
    base_name(path, cfg!(windows))
}
