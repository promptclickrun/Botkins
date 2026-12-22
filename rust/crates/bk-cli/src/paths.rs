//! Where the terminal host keeps things, and where its command line finds the running service
//! (`desktop/terminal/paths.mjs`).
//!
//! ```text
//! <root>/config.json        what `botkins config` edits
//! <root>/data/              the workspace
//! <root>/logs/botkins.log   the service's log
//! <root>/run/botkins.sock   the control socket the command line talks to
//! ```

use std::{
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
};

use bk_base::Value;

use crate::context::Env;

pub const SERVICE_USER: &str = "botkins";
/// What `botkins service install` leaves for the whole computer's service.
pub const INSTALL_RECORD: &str = "/etc/botkins/install.json";
pub const SOCKET_NAME: &str = "botkins.sock";
/// A Unix socket's path has to fit in the kernel's address.
pub const MAX_SOCKET_PATH: usize = 100;

/// Where the root came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    Custom,
    System,
    User,
}

/// The places of one host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Paths {
    pub root: PathBuf,
    pub data_dir: PathBuf,
    pub config: PathBuf,
    pub logs: PathBuf,
    pub log_file: PathBuf,
    pub run_dir: PathBuf,
    pub socket: PathBuf,
    pub scope: Scope,
}

/// The system service's folder on this platform.
pub fn system_root(darwin: bool) -> PathBuf {
    PathBuf::from(if darwin { "/Library/Application Support/Botkins Terminal" } else { "/var/lib/botkins" })
}

/// A person's own folder on this platform.
pub fn user_root(darwin: bool, env: &Env, home: &Path) -> PathBuf {
    if darwin {
        return home.join("Library").join("Application Support").join("Botkins Terminal");
    }
    match env.get_nonempty("XDG_DATA_HOME") {
        Some(data) => PathBuf::from(data).join("botkins"),
        None => home.join(".local").join("share").join("botkins"),
    }
}

/// `path.resolve`: an absolute path with `.` and `..` folded away, and no trailing slash.
pub fn resolve(path: &Path, cwd: &Path) -> PathBuf {
    let joined = if path.is_absolute() { path.to_path_buf() } else { cwd.join(path) };
    let mut out = PathBuf::from("/");
    for part in joined.components() {
        match part {
            Component::Normal(name) => out.push(name),
            Component::ParentDir => {
                out.pop();
            }
            _ => {}
        }
    }
    out
}

/// The home folder: `$HOME`, else the account's.
pub fn home_dir(env: &Env) -> PathBuf {
    if let Some(home) = env.get_nonempty("HOME") {
        return PathBuf::from(home);
    }
    account_home().unwrap_or_default()
}

fn account_home() -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut buffer = vec![0u8; 4096];
    let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: the buffer outlives the call, and its length is passed along; `found` points into `entry` or is null.
    let status = unsafe { libc::getpwuid_r(libc::getuid(), entry.as_mut_ptr(), buffer.as_mut_ptr().cast(), buffer.len(), &mut found) };
    if status != 0 || found.is_null() {
        return None;
    }
    // SAFETY: `getpwuid_r` filled `entry` and `pw_dir` points into `buffer`, a C string.
    let dir = unsafe { std::ffi::CStr::from_ptr((*found).pw_dir) };
    Some(PathBuf::from(std::ffi::OsString::from_vec(dir.to_bytes().to_vec())))
}

/// What the machine has to say, for a test to replace.
pub struct Machine {
    pub darwin: bool,
    pub home: PathBuf,
    pub uid: u32,
    pub record: Option<Value>,
}

impl Machine {
    /// This computer.
    pub fn here(env: &Env) -> Self {
        // SAFETY: `getuid` has no arguments and cannot fail.
        let uid = unsafe { libc::getuid() };
        Self { darwin: cfg!(target_os = "macos"), home: home_dir(env), uid, record: install_record(Path::new(INSTALL_RECORD)) }
    }
}

/// The record of the whole computer's service, or none when there is none or it can't be read.
pub fn install_record(file: &Path) -> Option<Value> {
    let record: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    record.get("dataDir").and_then(Value::as_str).is_some_and(|dir| dir.starts_with('/')).then_some(record)
}

fn owned_by(path: &Path, uid: u32) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.uid() == uid)
}

/// The places of the host named by `--data-dir` and `--socket`, else by the environment, else by who
/// is asking. A folder that is named goes with its own socket: the one of the environment is that of
/// the host whose shell this is.
pub fn terminal_paths(root: Option<&str>, socket: Option<&str>, env: &Env, machine: &Machine, cwd: &Path) -> Paths {
    let mut scope = Scope::Custom;
    let root = root.filter(|root| !root.is_empty());
    let mut dir = root.map(PathBuf::from).or_else(|| env.get_nonempty("BOTKINS_DATA_DIR").map(PathBuf::from));
    if dir.is_none() {
        let installed = machine.record.as_ref();
        let system = installed.and_then(|record| record.get("dataDir")).and_then(Value::as_str).map_or_else(|| system_root(machine.darwin), PathBuf::from);
        let own = user_root(machine.darwin, env, &machine.home);
        // The system's folder is used by root and by the user it belongs to. Anyone else has their own folder; someone who
        // has none, on a computer with the whole computer's service, means that service.
        scope = if machine.uid == 0 || owned_by(&system, machine.uid) || (installed.is_some() && !own.exists()) { Scope::System } else { Scope::User };
        dir = Some(if scope == Scope::System { system } else { own });
    }
    let dir = resolve(&dir.unwrap_or_default(), cwd);
    let run_dir = dir.join("run");
    let around = || env.get_nonempty("BOTKINS_SOCKET").filter(|_| root.is_none()).map(PathBuf::from);
    let socket = socket.filter(|socket| !socket.is_empty()).map(PathBuf::from).or_else(around);
    Paths {
        data_dir: dir.join("data"),
        config: dir.join("config.json"),
        logs: dir.join("logs"),
        log_file: dir.join("logs").join("botkins.log"),
        socket: resolve(&socket.unwrap_or_else(|| run_dir.join(SOCKET_NAME)), cwd),
        run_dir,
        root: dir,
        scope,
    }
}
