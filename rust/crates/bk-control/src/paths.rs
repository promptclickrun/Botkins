//! Where the terminal host keeps things, and where its command line finds the running host.
//! Follows `desktop/desktop/terminal/paths.mjs`.
//!
//! ```text
//! <root>/config.json        what `botkins config` edits
//! <root>/data/              the workspace
//! <root>/logs/botkins.log   the host's log
//! <root>/run/botkins.sock   the control socket the command line talks to
//! ```
//!
//! The root is the folder `BOTKINS_DATA_DIR` names, else the system's folder when this runs as the
//! system service (or as root), else the person's own. It is never the desktop app's own folder, so
//! the two can be installed on one Mac. The root and everything in it belong to the user the host
//! runs as, and nobody else can read them (0700): that, and the socket's own mode (0600), is what
//! "owner-only" means here.

use std::path::{Component, Path, PathBuf};

use bk_base::Value;

/// Whether a path belongs to a user, by their number.
pub type OwnedBy = Box<dyn Fn(&Path, u32) -> bool>;

/// What `botkins service install` leaves for the whole computer's service: where its data is.
pub const INSTALL_RECORD: &str = "/etc/botkins/install.json";
pub const SOCKET_NAME: &str = "botkins.sock";

/// The system service's folder on this platform.
pub fn system_root(platform: &str) -> PathBuf {
    PathBuf::from(if platform == "darwin" { "/Library/Application Support/Botkins Terminal" } else { "/var/lib/botkins" })
}

/// `path.join`/`path.resolve`: steps that climb and stay are taken out.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `path.resolve(path)`: from the working folder when it isn't from the top.
pub fn resolve(path: &Path) -> PathBuf {
    if path.is_absolute() { normalize(path) } else { normalize(&std::env::current_dir().unwrap_or_default().join(path)) }
}

/// A person's own folder on this platform.
pub fn user_root(platform: &str, xdg_data_home: Option<&str>, home: &Path) -> PathBuf {
    if platform == "darwin" {
        return normalize(&home.join("Library").join("Application Support").join("Botkins Terminal"));
    }
    match xdg_data_home.filter(|folder| !folder.is_empty()) {
        Some(folder) => normalize(&Path::new(folder).join("botkins")),
        None => normalize(&home.join(".local").join("share").join("botkins")),
    }
}

/// The record of the whole computer's service, or nothing when there is none or it can't be read.
pub fn install_record(file: &Path) -> Option<Value> {
    let record: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    record.get("dataDir").and_then(Value::as_str).is_some_and(|folder| folder.starts_with('/')).then_some(record)
}

/// What the paths are made from. A test gives each of these; [`Settings::from_environment`] is this computer's.
pub struct Settings {
    /// A folder named on the command line (`--data-dir`).
    pub root: Option<String>,
    /// A socket named on the command line (`--socket`).
    pub socket: Option<String>,
    pub data_dir_env: Option<String>,
    pub socket_env: Option<String>,
    pub xdg_data_home: Option<String>,
    pub platform: String,
    pub home: PathBuf,
    pub uid: Option<u32>,
    /// Whether a path is owned by that user.
    pub owns: OwnedBy,
    /// The whole computer's service record.
    pub record: Box<dyn Fn() -> Option<Value>>,
    pub exists: Box<dyn Fn(&Path) -> bool>,
}

fn owned_by(path: &Path, uid: u32) -> bool {
    use bk_base::os::MetadataExt;
    bk_base::os::stat(path).is_ok_and(|meta| meta.uid() == uid)
}

impl Settings {
    /// This computer, its environment and the user that runs this.
    pub fn from_environment(root: Option<String>, socket: Option<String>) -> Self {
        let env = |name: &str| std::env::var(name).ok();
        Self {
            root,
            socket,
            data_dir_env: env("BOTKINS_DATA_DIR"),
            socket_env: env("BOTKINS_SOCKET"),
            xdg_data_home: env("XDG_DATA_HOME"),
            platform: bk_core::platform().to_owned(),
            home: PathBuf::from(env("HOME").unwrap_or_default()),
            uid: bk_base::os::uid(),
            owns: Box::new(owned_by),
            record: Box::new(|| install_record(Path::new(INSTALL_RECORD))),
            exists: Box::new(|path| path.exists()),
        }
    }
}

/// `root` is "custom", "system" or "user", by where the root came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Paths {
    pub root: PathBuf,
    pub data_dir: PathBuf,
    pub config: PathBuf,
    pub logs: PathBuf,
    pub log_file: PathBuf,
    pub run_dir: PathBuf,
    pub socket: PathBuf,
    pub scope: &'static str,
}

/// Where everything is. A folder that is named goes with its own socket: the one of the environment
/// is that of the host whose shell this is.
pub fn terminal_paths(settings: &Settings) -> Paths {
    let mut scope = "custom";
    let named = settings.root.clone().filter(|root| !root.is_empty()).or_else(|| settings.data_dir_env.clone().filter(|root| !root.is_empty()));
    let dir = match named {
        Some(dir) => PathBuf::from(dir),
        None => {
            // The whole computer's service may have been installed on a folder of its own choosing.
            let installed = (settings.record)();
            let system = installed
                .as_ref()
                .and_then(|record| record.get("dataDir"))
                .and_then(Value::as_str)
                .filter(|dir| !dir.is_empty())
                .map_or_else(|| system_root(&settings.platform), PathBuf::from);
            let own = user_root(&settings.platform, settings.xdg_data_home.as_deref(), &settings.home);
            // The system's folder is used by root and by the user it belongs to (the service's own).
            // Anyone else has their own folder; someone who has none, on a computer with the whole
            // computer's service, means that service.
            let uid = settings.uid;
            let system_user = uid == Some(0) || uid.is_some_and(|uid| (settings.owns)(&system, uid)) || (installed.is_some() && !(settings.exists)(&own));
            scope = if system_user { "system" } else { "user" };
            if system_user { system } else { own }
        }
    };
    let root = resolve(&dir);
    let run_dir = normalize(&root.join("run"));
    let given = |text: &Option<String>| text.clone().filter(|text| !text.is_empty());
    let around = || given(&settings.socket_env).filter(|_| given(&settings.root).is_none());
    let socket = match given(&settings.socket).or_else(around) {
        Some(socket) => resolve(Path::new(&socket)),
        None => resolve(&run_dir.join(SOCKET_NAME)),
    };
    Paths {
        data_dir: root.join("data"),
        config: root.join("config.json"),
        logs: root.join("logs"),
        log_file: root.join("logs").join("botkins.log"),
        run_dir,
        socket,
        scope,
        root,
    }
}
