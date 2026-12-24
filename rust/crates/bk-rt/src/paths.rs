//! Where a Botkins host keeps things, and how its processes find each other.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// The folders of one host. Everything is under `root`, so a second host (a test, a trial) is just
/// another root. What is in the data folder has the names and shapes of the JavaScript app's, so
/// that either can open what the other wrote.
#[derive(Clone, Debug)]
pub struct Paths {
    pub root: PathBuf,
}

/// A Unix socket path may be at most ~104 bytes on macOS (108 on Linux).
const MAX_SOCKET_PATH: usize = 100;

impl Paths {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// `BOTKINS_HOST_ROOT`, or the platform's per-user data folder plus `botkins-rs`.
    pub fn from_env() -> Self {
        match std::env::var_os("BOTKINS_HOST_ROOT") {
            Some(root) if !root.is_empty() => Self::new(root),
            _ => Self::new(default_root()),
        }
    }

    /// The workspace's own files: `workspace.db`, bot files, memory, wiki.
    pub fn data_dir(&self) -> PathBuf {
        self.root.join("data")
    }

    /// `link.json` and uploads.
    pub fn link_dir(&self) -> PathBuf {
        self.data_dir().join("link")
    }

    /// The harness's engine copy, its sessions, and the contexts of its conversations.
    pub fn engine_dir(&self) -> PathBuf {
        self.data_dir().join("botkins-harness")
    }

    /// Where the programs of a person's plans run.
    pub fn harness_dir(&self) -> PathBuf {
        self.data_dir().join("harness")
    }

    pub fn logs_dir(&self) -> PathBuf {
        self.root.join("logs")
    }

    /// Sockets live here, in a folder only this user can open.
    pub fn run_dir(&self) -> PathBuf {
        self.root.join("run")
    }

    /// The workspace's socket: the hub every other role connects to.
    pub fn hub_socket(&self) -> PathBuf {
        socket_path(&self.run_dir(), "hub.sock")
    }

    /// Creates the folders (the run folder private to the user).
    pub fn ensure(&self) -> io::Result<()> {
        for dir in [self.data_dir(), self.link_dir(), self.engine_dir(), self.harness_dir(), self.logs_dir()] {
            fs::create_dir_all(&dir)?;
        }
        let run = self.run_dir();
        fs::create_dir_all(&run)?;
        private(&run)?;
        private(&self.link_dir())?;
        Ok(())
    }
}

#[cfg(unix)]
fn private(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn private(_path: &Path) -> io::Result<()> {
    Ok(())
}

/// `dir/name`, unless that is too long for a Unix socket; then a short path in a private
/// per-user temporary folder, named after a hash of `dir` so each host root gets its own.
pub fn socket_path(dir: &Path, name: &str) -> PathBuf {
    let direct = dir.join(name);
    if direct.as_os_str().len() <= MAX_SOCKET_PATH {
        return direct;
    }
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    dir.hash(&mut hasher);
    let uid = current_uid();
    let base = PathBuf::from(format!("/tmp/bk-{uid}"));
    let _ = fs::create_dir_all(&base);
    let _ = private(&base);
    base.join(format!("{:016x}-{name}", hasher.finish()))
}

#[cfg(unix)]
fn current_uid() -> u32 {
    // SAFETY: getuid has no preconditions and cannot fail.
    unsafe { libc::getuid() }
}

#[cfg(not(unix))]
fn current_uid() -> u32 {
    0
}

pub fn default_root() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        home().join("Library/Application Support/botkins-rs")
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(home).join("botkins-rs")
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".local/share")).join("botkins-rs")
    }
}

fn home() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_paths_stay_and_long_ones_move() {
        let short = socket_path(Path::new("/tmp/a"), "hub.sock");
        assert_eq!(short, PathBuf::from("/tmp/a/hub.sock"));
        let long_dir = PathBuf::from(format!("/tmp/{}", "x".repeat(120)));
        let long = socket_path(&long_dir, "hub.sock");
        assert!(long.as_os_str().len() <= MAX_SOCKET_PATH);
        assert!(long.to_string_lossy().ends_with("-hub.sock"));
        assert_eq!(long, socket_path(&long_dir, "hub.sock"));
    }
}
