//! Installing the host as a service that starts with the computer and comes back when it fails:
//! systemd on Linux, launchd on macOS. Follows `desktop/desktop/terminal/manager.mjs`; the commands
//! of `botkins service install|uninstall|start|stop|restart|status` are thin over this file.
//!
//! ```text
//! Linux, the whole computer (as root)   /etc/systemd/system/botkins.service, run as the user
//!                                       `botkins`, with the data in /var/lib/botkins and the
//!                                       host key in /etc/botkins/host.key, which only root reads.
//! Linux, one person (--user)            ~/.config/systemd/user/botkins.service, with lingering
//!                                       so it runs while they are signed out.
//! macOS, one person                     ~/Library/LaunchAgents/app.botkins.terminal.plist, in
//!                                       their session, with the host key in their keychain.
//! macOS, the whole computer (as root)   /Library/LaunchDaemons/app.botkins.terminal.plist, run
//!                                       as a named user from the moment the Mac starts.
//! ```
//!
//! Everything is done with the system's own tools (`systemctl`, `loginctl`, `useradd`, `launchctl`),
//! each started without a shell and behind [`Runner`], so the tests install into a folder of their
//! own and nothing on the computer changes. Files that root writes are written beside their name and
//! renamed into it, so a link a bot's tool left there is replaced, never written through.

use std::{
    collections::BTreeMap,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{Error, Map, Result, Value, js, json};
use regex::Regex;

use crate::{
    fsx::{self, basename, dirname},
    install::{BoxFuture, Managed, ServiceStatus},
    rights::{Host, as_owner_of},
    tools::{Output, Runner},
    units::{self, Kind, LABEL, LaunchdOptions, SystemOptions, UNIT, UPDATE_PATH_UNIT, UPDATE_UNIT, UserOptions, env_set},
};

/// The credential name the key goes by (`CREDENTIAL` of the key store).
pub const CREDENTIAL: &str = "botkins-key";
/// What `botkins service install` leaves for the whole computer's service: where its data is and who it runs as.
pub const INSTALL_RECORD: &str = "/etc/botkins/install.json";
/// The user the whole computer's service runs as on Linux.
pub const SERVICE_USER: &str = "botkins";
pub const KEY_FILE: &str = "/etc/botkins/host.key";

pub const NOT_INSTALLED: &str = "NOT_INSTALLED";
pub const NEEDS_ROOT: &str = "NEEDS_ROOT";

const NOT_INSTALLED_WORDS: &str = "Botkins isn't installed as a service here. Install it with `botkins service install`.";
const BELONGS_TO_COMPUTER: &str = "The Botkins service belongs to the whole computer: run this as root (with sudo).";

/// Whose service it is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    System,
    User,
}

impl Scope {
    pub fn name(self) -> &'static str {
        match self {
            Scope::System => "system",
            Scope::User => "user",
        }
    }
    /// What the command line says: `system` or `user`.
    pub fn parse(text: &str) -> Result<Self> {
        match text {
            "system" => Ok(Scope::System),
            "user" => Ok(Scope::User),
            _ => Err(Error::new("A service is installed for the whole computer (--system) or for one person (--user).")),
        }
    }
}

/// The installed service: its kind, whose it is, and its file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub kind: Kind,
    pub scope: Scope,
    pub file: String,
}

impl Found {
    fn fields(&self, out: &mut Map) {
        out.insert("kind".into(), json!(self.kind.name()));
        out.insert("scope".into(), json!(self.scope.name()));
        out.insert("file".into(), json!(self.file));
    }
}

/// What the service's own files hold: `{ kind, scope, file, dir, files: { path: text } }`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub found: Found,
    pub dir: String,
    pub files: BTreeMap<String, String>,
}

/// The files a service should have (path and text), and the ones kept beside them.
type Wanted = (Vec<(String, String)>, Vec<Kept>);

/// A file that holds a setting no version of Botkins wrote: the person's own, which a new text would lose.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Kept {
    pub file: String,
    pub lines: Vec<String>,
}

/// What a refresh did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refreshed {
    pub found: Found,
    pub changed: Vec<String>,
    pub kept: Vec<Kept>,
}

impl Refreshed {
    /// `{ kind, scope, file, changed: [paths], kept: [{ file, lines }] }`.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        self.found.fields(&mut out);
        out.insert("changed".into(), json!(self.changed));
        out.insert("kept".into(), Value::Array(self.kept.iter().map(|kept| json!({"file": kept.file, "lines": kept.lines})).collect()));
        Value::Object(out)
    }
}

/// What an install did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Installed {
    pub found: Found,
    pub data_dir: String,
    pub user: String,
    pub key: String,
    pub note: Option<String>,
}

impl Installed {
    /// `{ kind, scope, file, dataDir, user, key, note? }`.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        self.found.fields(&mut out);
        out.insert("dataDir".into(), json!(self.data_dir));
        out.insert("user".into(), json!(self.user));
        out.insert("key".into(), json!(self.key));
        if let Some(note) = &self.note {
            out.insert("note".into(), json!(note));
        }
        Value::Object(out)
    }
}

/// What the service manager says of the service.
#[derive(Clone, Debug, PartialEq)]
pub struct Status {
    pub found: Option<Found>,
    pub active: bool,
    pub enabled: bool,
    pub state: Option<String>,
    pub pid: Option<u64>,
    pub restarts: Option<Value>,
    pub since: Option<String>,
}

impl Status {
    /// `{ installed, kind?, scope?, file?, active, enabled, state?, pid?, restarts?, since? }`.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("installed".into(), json!(self.found.is_some()));
        if let Some(found) = &self.found {
            found.fields(&mut out);
        }
        out.insert("active".into(), json!(self.active));
        if let Some(state) = &self.state {
            out.insert("state".into(), json!(state));
        }
        out.insert("enabled".into(), json!(self.enabled));
        if let Some(pid) = self.pid {
            out.insert("pid".into(), json!(pid));
        }
        if let Some(restarts) = &self.restarts {
            out.insert("restarts".into(), restarts.clone());
        }
        if let Some(since) = &self.since {
            out.insert("since".into(), json!(since));
        }
        Value::Object(out)
    }
}

/// What `install` is told.
pub struct InstallOptions {
    /// The whole computer for root, one person for anyone else, when left out.
    pub scope: Option<Scope>,
    /// The data folder. The usual one for the scope when left out.
    pub data_dir: Option<String>,
    /// The user the whole computer's service runs as (`botkins` on Linux; on macOS the person who ran sudo).
    pub run_as: Option<String>,
    /// Linux, the whole computer: more folders bots may write to.
    pub allow_paths: Vec<String>,
    /// Linux, the whole computer: encrypt the host key to this machine with systemd-creds.
    pub encrypted_key: bool,
    /// Linux: use a private desktop (`true`), or none (`false`); what the unit says now when left out.
    pub screen: Option<bool>,
    pub start: bool,
}

impl Default for InstallOptions {
    fn default() -> Self {
        Self { scope: None, data_dir: None, run_as: None, allow_paths: Vec::new(), encrypted_key: false, screen: None, start: true }
    }
}

/// Makes ready the private desktop before the service is installed, given the mode and the scope.
pub type Prepare = Arc<dyn Fn(String, Scope) -> BoxFuture<'static, Result<()>> + Send + Sync>;
/// Makes a folder or file somebody's (`chown`).
pub type Own = Arc<dyn Fn(&Path, u32, u32) -> std::io::Result<()> + Send + Sync>;
/// Waits.
pub type Pause = Arc<dyn Fn(Duration) -> BoxFuture<'static, ()> + Send + Sync>;

/// Where the folders of the host are, by system: the functions of `bk_control::paths`.
#[derive(Clone, Copy)]
pub struct Places {
    /// The folder of the whole computer's service on this platform.
    pub system_root: fn(&str) -> PathBuf,
    /// A person's own folder: the platform, `XDG_DATA_HOME` and the home.
    pub user_root: fn(&str, Option<&str>, &Path) -> PathBuf,
}

/// Everything the manager depends on that a test replaces.
pub struct Setup {
    /// How this copy of `botkins` is started: program and words.
    pub command: Vec<String>,
    /// `linux` or `darwin`.
    pub platform: String,
    pub uid: u32,
    pub home: PathBuf,
    pub user: String,
    /// The environment this was started with (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `PATH`, `SUDO_USER`).
    pub env: BTreeMap<String, String>,
    pub run: Arc<dyn Runner>,
    /// A folder that stands in for `/` for every file written (the tests).
    pub root: PathBuf,
    /// What is being done, for the person installing.
    pub say: Arc<dyn Fn(&str) + Send + Sync>,
    pub own: Own,
    pub pause: Pause,
    pub prepare_desktop: Option<Prepare>,
    pub host: Arc<Host>,
    pub places: Places,
}

/// The service manager of this computer.
pub struct ServiceManager {
    set: Setup,
    kind: Kind,
}

/// What is at a path, without following a link there.
fn existing(path: &Path) -> Option<std::fs::Metadata> {
    fsx::existing(path)
}

fn install_record_text(data_dir: &str, user: &str, command: &[String]) -> String {
    let record = json!({"version": 1, "scope": "system", "dataDir": data_dir, "user": user, "command": command});
    js::stringify_indented(&record, 2) + "\n"
}

/// `OWN_FILES`: the names the service's own files have in the service manager's folder. A person's
/// additions (`systemctl edit` makes a folder) are not among them.
fn is_own_file(kind: Kind, name: &str) -> bool {
    static SYSTEMD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^botkins[A-Za-z0-9@_.-]*\.(service|path|timer|socket|target)$").expect("a fixed pattern"));
    static LAUNCHD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^app\.botkins\.terminal[A-Za-z0-9_.-]*\.plist$").expect("a fixed pattern"));
    match kind {
        Kind::Systemd => SYSTEMD.is_match(name),
        Kind::Launchd => LAUNCHD.is_match(name),
    }
}

fn random_key() -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes = bk_base::random_bytes::<32>();
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().fold(0u32, |n, byte| (n << 8) | u32::from(*byte)) << (8 * (3 - chunk.len()));
        for at in 0..4 {
            if at <= chunk.len() {
                out.push(ALPHABET[((n >> (18 - 6 * at)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

impl ServiceManager {
    pub fn new(set: Setup) -> Self {
        let kind = if set.platform == "darwin" { Kind::Launchd } else { Kind::Systemd };
        Self { set, kind }
    }

    fn at(&self, path: &str) -> PathBuf {
        PathBuf::from(format!("{}{path}", self.set.root.display()))
    }

    fn env(&self, name: &str) -> Option<&str> {
        self.set.env.get(name).map(String::as_str).filter(|value| !value.is_empty())
    }

    /// The service's files by kind and scope.
    pub fn file(&self, kind: Kind, scope: Scope) -> String {
        let home = self.set.home.to_string_lossy();
        let config = self.env("XDG_CONFIG_HOME").map_or_else(|| format!("{home}/.config"), str::to_owned);
        let config = fsx::normalize(Path::new(&config)).to_string_lossy().into_owned();
        match (kind, scope) {
            (Kind::Systemd, Scope::System) => format!("/etc/systemd/system/{UNIT}"),
            (Kind::Systemd, Scope::User) => format!("{config}/systemd/user/{UNIT}"),
            (Kind::Launchd, Scope::System) => format!("/Library/LaunchDaemons/{LABEL}.plist"),
            (Kind::Launchd, Scope::User) => {
                fsx::normalize(&self.set.home.join("Library").join("LaunchAgents").join(format!("{LABEL}.plist"))).to_string_lossy().into_owned()
            }
        }
    }

    fn domain(&self, scope: Scope) -> String {
        match scope {
            Scope::System => "system".into(),
            Scope::User => format!("gui/{}", self.set.uid),
        }
    }

    /// `systemctl [--user] args…`.
    fn systemctl(&self, scope: Scope, args: &[&str]) -> (&'static str, Vec<String>) {
        let mut all: Vec<String> = Vec::new();
        if scope == Scope::User {
            all.push("--user".into());
        }
        all.extend(args.iter().map(|arg| (*arg).to_owned()));
        ("systemctl", all)
    }

    async fn run(&self, file: &str, args: &[&str]) -> Output {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        self.set.run.run(file, &args, None).await
    }

    async fn run_owned(&self, call: (&str, Vec<String>)) -> Output {
        self.set.run.run(call.0, &call.1, None).await
    }

    async fn must(&self, file: &str, args: &[String], what: &str) -> Result<Output> {
        let result = self.set.run.run(file, args, None).await;
        if result.code != 0 {
            let said = if !js::trim(&result.stderr).is_empty() {
                js::trim(&result.stderr).to_owned()
            } else if !js::trim(&result.stdout).is_empty() {
                js::trim(&result.stdout).to_owned()
            } else {
                format!("exit {}", result.code)
            };
            return Err(Error::new(format!("{what} failed ({file} {}): {}", args.join(" "), said.split('\n').next_back().unwrap_or(""))));
        }
        Ok(result)
    }

    async fn must_call(&self, call: (&str, Vec<String>), what: &str) -> Result<Output> {
        self.must(call.0, &call.1, what).await
    }

    async fn must_args(&self, file: &str, args: &[&str], what: &str) -> Result<Output> {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        self.must(file, &args, what).await
    }

    /// Writes a service file whole: made beside its name and renamed into it.
    fn write(&self, path: &str, text: &str, mode: u32) -> Result<()> {
        let at = self.at(path);
        if let Some(parent) = at.parent() {
            std::fs::create_dir_all(parent)?;
        }
        fsx::replace_file(&at, text, mode)?;
        Ok(())
    }

    fn read(&self, path: &str) -> Option<String> {
        fsx::read_plain(&self.at(path))
    }

    /// One person's service finds the tools that person does: it is given the PATH of the terminal it
    /// was installed from, where a provider's command-line tool may be (a version manager's folder,
    /// say). The whole computer's service has the system's own PATH.
    fn own_path(&self) -> units::Env {
        match self.env("PATH") {
            Some(path) if !path.contains(['\n', '\r', '\0']) => vec![("PATH".into(), path.to_owned())],
            _ => Vec::new(),
        }
    }

    /// The installed service, if there is one. The whole computer's wins when both are there.
    pub fn installed(&self) -> Option<Found> {
        [Scope::System, Scope::User].into_iter().find_map(|scope| {
            let file = self.file(self.kind, scope);
            self.at(&file).exists().then_some(Found { kind: self.kind, scope, file })
        })
    }

    fn need(&self) -> Result<Found> {
        let found = self.installed().ok_or_else(|| Error::coded(NOT_INSTALLED, NOT_INSTALLED_WORDS))?;
        if found.scope == Scope::System && self.set.uid != 0 {
            return Err(Error::coded(NEEDS_ROOT, BELONGS_TO_COMPUTER));
        }
        Ok(found)
    }

    /// Installs the service and (unless `start` is false) starts it.
    pub async fn install(&self, options: InstallOptions) -> Result<Installed> {
        let scope = options.scope.unwrap_or(if self.set.uid == 0 { Scope::System } else { Scope::User });
        if scope == Scope::System && self.set.uid != 0 {
            return Err(Error::coded(
                NEEDS_ROOT,
                "Installing for the whole computer needs root. Run it with sudo, or install for yourself with `botkins service install --user`.",
            ));
        }
        if options.screen.is_some_and(|on| on) && self.kind == Kind::Launchd {
            return Err(Error::new("The private virtual desktop requires Linux."));
        }
        static DESKTOP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?m)^Environment="?BOTKINS_DESKTOP=(managed|off|auto)"?$"#).expect("a fixed pattern"));
        let previous = if self.kind == Kind::Systemd {
            let text = self.read(&self.file(Kind::Systemd, scope)).unwrap_or_default();
            DESKTOP.captures(&text).map(|found| found[1].to_owned())
        } else {
            None
        };
        let mode = match options.screen {
            None => previous,
            Some(true) => Some("managed".to_owned()),
            Some(false) => Some("off".to_owned()),
        };
        let desktop_env: units::Env = mode.iter().map(|mode| ("BOTKINS_DESKTOP".to_owned(), mode.clone())).collect();
        if self.kind == Kind::Systemd
            && mode.as_deref() != Some("off")
            && let Some(prepare) = &self.set.prepare_desktop
        {
            prepare(mode.clone().unwrap_or_default(), scope).await?;
        }
        match (self.kind, scope) {
            (Kind::Launchd, _) => self.install_launchd(scope, &options).await,
            (Kind::Systemd, Scope::System) => self.install_system(&options, desktop_env).await,
            (Kind::Systemd, Scope::User) => self.install_user(&options, desktop_env).await,
        }
    }

    async fn install_system(&self, options: &InstallOptions, desktop_env: units::Env) -> Result<Installed> {
        let command = &self.set.command;
        let data_dir = options.data_dir.clone().unwrap_or_else(|| (self.set.places.system_root)("linux").to_string_lossy().into_owned());
        let account = options.run_as.clone().unwrap_or_else(|| SERVICE_USER.to_owned());
        let account_home = format!("{data_dir}/home");
        // The service's own user: no password, no shell, its home inside the data folder.
        if self.run("id", &["-u", &account]).await.code != 0 {
            (self.set.say)(&format!("Creating the user {account}."));
            self.must_args(
                "useradd",
                &["--system", "--user-group", "--home-dir", &account_home, "--no-create-home", "--shell", "/usr/sbin/nologin", &account],
                &format!("Creating the user {account}"),
            )
            .await?;
        }
        let reading = format!("Reading the user {account}");
        let number = |out: Output| js::parse_number(js::trim(&out.stdout));
        let uid = number(self.must_args("id", &["-u", &account], &reading).await?);
        let gid = number(self.must_args("id", &["-g", &account], &reading).await?);
        let (uid, gid) = (uid as u32, gid as u32);
        // The data folder itself sits in a folder that is root's, so its name can't be swapped under
        // this. It has to be a real folder: a link or a file in its place is refused, never followed.
        let there = existing(&self.at(&data_dir));
        if there.as_ref().is_some_and(|meta| !meta.is_dir()) {
            return Err(Error::new(format!(
                "{data_dir} is not a folder (a link or a file is in its place). Move it aside, or name another data folder with --data-dir."
            )));
        }
        if there.is_none() {
            std::fs::create_dir_all(self.at(&dirname(&data_dir)))?;
            std::fs::DirBuilder::new().mode(0o700).create(self.at(&data_dir))?;
        }
        std::fs::set_permissions(self.at(&data_dir), std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
        // A folder that was already there keeps what is in it as it is; only the folder itself is made the service's.
        if there.as_ref().is_none_or(|meta| meta.uid() != uid) {
            (self.set.own)(&self.at(&data_dir), uid, gid)?;
        }
        // Everything inside the data folder is the service user's, and so is every tool a bot runs:
        // a name in there may have been made a link to anywhere. Root makes the home folder with
        // that user's rights and changes no owner or mode inside, so such a link leads nowhere new.
        as_owner_of(self.set.host.identity.as_ref(), &self.at(&data_dir), || {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(self.at(&account_home))?;
            Ok(())
        })?;
        // The host key: 32 random bytes only root can read. systemd hands the service a copy when it starts.
        let mut key = units::Key::File(KEY_FILE.into());
        let encrypted = format!("{KEY_FILE}.cred");
        if self.at(&encrypted).exists() {
            key = units::Key::Encrypted(encrypted.clone());
        } else if !self.at(KEY_FILE).exists() {
            (self.set.say)(&format!("Making the host key ({KEY_FILE}, readable by root only)."));
            std::fs::DirBuilder::new().recursive(true).mode(0o755).create(self.at(&dirname(KEY_FILE)))?;
            fsx::create_new(&self.at(KEY_FILE), 0o400, format!("{}\n", random_key()).as_bytes())?;
        }
        if matches!(key, units::Key::File(_)) {
            std::fs::set_permissions(self.at(KEY_FILE), std::os::unix::fs::PermissionsExt::from_mode(0o400))?;
        }
        // Can systemd here hand a credential to a service? In some containers it can't (it has no way
        // to make the memory-only folder), and says nothing: the service would start without its key.
        let (property, source) = match &key {
            units::Key::Encrypted(path) => ("LoadCredentialEncrypted=", path.as_str()),
            _ => ("LoadCredential=", KEY_FILE),
        };
        let probe = self
            .run(
                "systemd-run",
                &[
                    "--quiet",
                    "--wait",
                    "--collect",
                    "--pipe",
                    "-p",
                    &format!("User={account}"),
                    "-p",
                    &format!("{property}{CREDENTIAL}:{source}"),
                    "sh",
                    "-c",
                    &format!("test -r \"$CREDENTIALS_DIRECTORY/{CREDENTIAL}\""),
                ],
            )
            .await;
        let mut key_note = None;
        if probe.code != 0 {
            if matches!(key, units::Key::Encrypted(_)) || options.encrypted_key {
                return Err(Error::new(
                    "systemd on this computer can't hand a credential to a service, so an encrypted host key can't be used here. Install without --encrypted-key.",
                ));
            }
            // The next best: the file stays root's, outside the data folder, and the service's group may read it.
            (self.set.say)("systemd here can't hand a credential to a service (usual inside a container): the service's group reads the key file instead.");
            (self.set.own)(&self.at(KEY_FILE), 0, gid)?;
            std::fs::set_permissions(self.at(KEY_FILE), std::os::unix::fs::PermissionsExt::from_mode(0o440))?;
            key = units::Key::GroupFile(KEY_FILE.into());
            key_note = Some(format!("key file ({KEY_FILE}, readable by root and the group {account})"));
        }
        if options.encrypted_key && matches!(key, units::Key::File(_)) {
            // Encrypted to this machine (its TPM when it has one, else its own secret): a copy of the file is useless elsewhere.
            (self.set.say)("Encrypting the host key to this machine with systemd-creds.");
            self.must_args(
                "systemd-creds",
                &["encrypt", &format!("--name={CREDENTIAL}"), &self.at(KEY_FILE).to_string_lossy(), &self.at(&encrypted).to_string_lossy()],
                "Encrypting the host key",
            )
            .await?;
            std::fs::set_permissions(self.at(&encrypted), std::os::unix::fs::PermissionsExt::from_mode(0o400))?;
            let back = self
                .must_args(
                    "systemd-creds",
                    &["decrypt", &format!("--name={CREDENTIAL}"), &self.at(&encrypted).to_string_lossy(), "-"],
                    "Checking the encrypted host key",
                )
                .await?;
            let written = std::fs::read_to_string(self.at(KEY_FILE))?;
            if js::trim(&back.stdout) != js::trim(&written) {
                return Err(Error::new("The encrypted host key didn't read back as it was written. Nothing was changed."));
            }
            std::fs::remove_file(self.at(KEY_FILE))?;
            key = units::Key::Encrypted(encrypted.clone());
        }
        let unit = units::system_unit(&SystemOptions {
            command: command.clone(),
            data_dir: data_dir.clone(),
            user: account.clone(),
            group: None,
            home: Some(account_home),
            key: Some(key.clone()),
            allow_paths: options.allow_paths.clone(),
            env: desktop_env,
        })?;
        let file = self.file(Kind::Systemd, Scope::System);
        self.write(&file, &unit, 0o644)?;
        for (name, text) in units::update_units(command, &data_dir)? {
            self.write(&format!("/etc/systemd/system/{name}"), &text, 0o644)?;
        }
        self.write(INSTALL_RECORD, &install_record_text(&data_dir, &account, command), 0o644)?;
        self.must_call(self.systemctl(Scope::System, &["daemon-reload"]), "Reloading systemd").await?;
        self.must_call(self.systemctl(Scope::System, &["enable", UNIT, UPDATE_PATH_UNIT]), "Enabling the service").await?;
        if options.start {
            self.must_call(self.systemctl(Scope::System, &["restart", UPDATE_PATH_UNIT]), "Starting the update watch").await?;
            self.must_call(self.systemctl(Scope::System, &["restart", UNIT]), "Starting the service").await?;
        }
        let said = key_note.unwrap_or_else(|| match &key {
            units::Key::Encrypted(path) => format!("encrypted with systemd-creds ({path}), handed over as a systemd credential"),
            _ => format!("root-only key file ({KEY_FILE}), handed over as a systemd credential"),
        });
        Ok(Installed { found: Found { kind: Kind::Systemd, scope: Scope::System, file }, data_dir, user: account, key: said, note: None })
    }

    async fn install_user(&self, options: &InstallOptions, desktop_env: units::Env) -> Result<Installed> {
        let home = &self.set.home;
        let data_dir =
            options.data_dir.clone().unwrap_or_else(|| (self.set.places.user_root)("linux", self.env("XDG_DATA_HOME"), home).to_string_lossy().into_owned());
        let config = self.env("XDG_CONFIG_HOME").map_or_else(|| home.join(".config"), PathBuf::from);
        let key_file = fsx::normalize(&config.join("botkins").join("host.key")).to_string_lossy().into_owned();
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(self.at(&data_dir))?;
        let mut env = self.own_path();
        for (name, value) in &desktop_env {
            env_set(&mut env, name, value);
        }
        let unit = units::user_unit(&UserOptions { command: self.set.command.clone(), data_dir: data_dir.clone(), key_file: Some(key_file.clone()), env })?;
        let file = self.file(Kind::Systemd, Scope::User);
        self.write(&file, &unit, 0o644)?;
        self.must_call(self.systemctl(Scope::User, &["daemon-reload"]), "Reloading systemd").await?;
        self.must_call(self.systemctl(Scope::User, &["enable", UNIT]), "Enabling the service").await?;
        // Lingering keeps a person's services running while they are signed out, and starts them with the computer.
        let linger = self.run("loginctl", &["enable-linger", &self.set.user]).await;
        if options.start {
            self.must_call(self.systemctl(Scope::User, &["restart", UNIT]), "Starting the service").await?;
        }
        let note = (linger.code != 0).then(|| {
            format!(
                "Lingering couldn't be switched on, so the service stops when you sign out. Switch it on with: sudo loginctl enable-linger {}",
                self.set.user
            )
        });
        Ok(Installed {
            found: Found { kind: Kind::Systemd, scope: Scope::User, file },
            data_dir,
            user: self.set.user.clone(),
            key: format!("key file ({key_file})"),
            note,
        })
    }

    async fn install_launchd(&self, scope: Scope, options: &InstallOptions) -> Result<Installed> {
        let system = scope == Scope::System;
        let account = if system { options.run_as.clone().or_else(|| self.env("SUDO_USER").map(str::to_owned)) } else { Some(self.set.user.clone()) };
        let account = match account {
            Some(account) if !(system && (account.is_empty() || account == "root")) && !account.is_empty() => account,
            _ if system => return Err(Error::new("Say which user the service runs as: `sudo botkins service install --system --run-as <user>`.")),
            _ => self.set.user.clone(),
        };
        let folder = options.data_dir.clone().unwrap_or_else(|| {
            if system {
                (self.set.places.system_root)("darwin").to_string_lossy().into_owned()
            } else {
                (self.set.places.user_root)("darwin", None, &self.set.home).to_string_lossy().into_owned()
            }
        });
        let log_file = fsx::normalize(&Path::new(&folder).join("logs").join("launchd.log")).to_string_lossy().into_owned();
        let there = existing(&self.at(&folder));
        if there.as_ref().is_some_and(|meta| !meta.is_dir()) {
            return Err(Error::new(format!(
                "{folder} is not a folder (a link or a file is in its place). Move it aside, or name another data folder with --data-dir."
            )));
        }
        let fresh = there.is_none();
        if fresh {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(self.at(&folder))?;
        }
        std::fs::set_permissions(self.at(&folder), std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
        let mut key_note = format!("macOS keychain of {account}");
        let mut extra = if system { Vec::new() } else { self.own_path() };
        if system {
            let reading = format!("Reading the user {account}");
            let uid = js::parse_number(js::trim(&self.must_args("id", &["-u", &account], &reading).await?.stdout)) as u32;
            let gid = js::parse_number(js::trim(&self.must_args("id", &["-g", &account], &reading).await?.stdout)) as u32;
            if fresh {
                (self.set.own)(&self.at(&folder), uid, gid)?;
            }
            // A daemon has no keychain session to ask: its key is a file only its user reads, outside the data folder.
            if !self.at(KEY_FILE).exists() {
                std::fs::DirBuilder::new().recursive(true).mode(0o755).create(self.at(&dirname(KEY_FILE)))?;
                fsx::create_new(&self.at(KEY_FILE), 0o400, format!("{}\n", random_key()).as_bytes())?;
                (self.set.own)(&self.at(KEY_FILE), uid, gid)?;
            }
            extra.push(("BOTKINS_KEY_FILE".into(), KEY_FILE.into()));
            let home = js::trim(&self.run("sh", &["-c", "eval echo \"~$0\"", &account]).await.stdout).to_owned();
            extra.push(("HOME".into(), if home.is_empty() { format!("/Users/{account}") } else { home }));
            key_note = format!("key file ({KEY_FILE}, readable by {account} only)");
            self.write(INSTALL_RECORD, &install_record_text(&folder, &account, &self.set.command), 0o644)?;
        }
        // The log folder is inside the data folder: made with its owner's rights, as everything in there is.
        as_owner_of(self.set.host.identity.as_ref(), &self.at(&folder), || {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(self.at(&format!("{folder}/logs")))?;
            Ok(())
        })?;
        let file = self.file(Kind::Launchd, scope);
        let domain = self.domain(scope);
        // A job that is loaded is taken out first, so the new file is the one that runs.
        self.run("launchctl", &["bootout", &format!("{domain}/{LABEL}")]).await;
        let job = units::launchd_job(&LaunchdOptions {
            command: self.set.command.clone(),
            data_dir: folder.clone(),
            log_file,
            user: system.then(|| account.clone()),
            env: extra,
        })?;
        self.write(&file, &job, 0o644)?;
        self.let_go(scope).await;
        if options.start {
            self.must_args("launchctl", &["bootstrap", &domain, &self.at(&file).to_string_lossy()], "Loading the service").await?;
            self.run("launchctl", &["enable", &format!("{domain}/{LABEL}")]).await;
        }
        Ok(Installed { found: Found { kind: Kind::Launchd, scope, file }, data_dir: folder, user: account, key: key_note, note: None })
    }

    // Keeping the service's files up to date.
    //
    // A release may change what a service file says: one more line that closes something off, a
    // changed way to start. `refresh` writes the files this version would install, for the service
    // that is installed, with everything the person chose when they installed it. An update runs it:
    // the old version's updater asks the new version, which is in place by then, to write its own
    // files. `snapshot` and `restore` are the other half: the updater keeps what the files held, and
    // puts that back when it puts the old version back.

    /// Waits until launchd has let go of a job that it was asked to take out: `bootout` answers before
    /// the job's process has ended, and until it has, launchd refuses to load the job again.
    async fn let_go(&self, scope: Scope) {
        let target = format!("{}/{LABEL}", self.domain(scope));
        for _ in 0..150 {
            if self.run("launchctl", &["print", &target]).await.code != 0 {
                break;
            }
            (self.set.pause)(Duration::from_millis(200)).await;
        }
    }

    /// Takes a launchd job out, changes its file, and loads it again: launchd reads a job's file only when it loads it.
    async fn load_again(&self, scope: Scope, file: &str, change: impl FnOnce() -> Result<()>) -> Result<()> {
        let target = format!("{}/{LABEL}", self.domain(scope));
        self.run("launchctl", &["bootout", &target]).await;
        self.let_go(scope).await;
        change()?;
        self.must_args("launchctl", &["bootstrap", &self.domain(scope), &self.at(file).to_string_lossy()], "Loading the service").await?;
        self.run("launchctl", &["enable", &target]).await;
        Ok(())
    }

    /// The files this version would write for the installed service, from what its own file says was
    /// chosen, and the files that hold a setting no version of Botkins wrote (the person's own, which
    /// a new text would lose): those are left as they are, and are not among the texts.
    fn wanted(&self, found: &Found) -> Result<Wanted> {
        let text =
            self.read(&found.file).ok_or_else(|| Error::coded(units::UNREADABLE_UNIT, format!("The installed service file {} can't be read.", found.file)))?;
        let mut kept = Vec::new();
        // A line that can't be carried into a new text for sure (a variable written in a way of the
        // person's own, a line that is no setting) decides it before any text is made: the file stays.
        let own = units::odd(found.kind, &text)?;
        if !own.is_empty() {
            kept.push(Kept { file: found.file.clone(), lines: own.clone() });
        }
        let mut texts: Vec<(String, String)> = Vec::new();
        match (found.kind, found.scope) {
            (Kind::Launchd, scope) => {
                let chosen = units::read_launchd_job(&text)?;
                if own.is_empty() {
                    texts.push((found.file.clone(), units::launchd_job(&chosen)?));
                }
                if scope == Scope::System
                    && let Some(user) = chosen.user.as_deref().filter(|user| !user.is_empty())
                {
                    texts.push((INSTALL_RECORD.into(), install_record_text(&chosen.data_dir, user, &chosen.command)));
                }
            }
            (Kind::Systemd, Scope::User) => {
                if own.is_empty() {
                    texts.push((found.file.clone(), units::user_unit(&units::read_user_unit(&text)?)?));
                }
            }
            (Kind::Systemd, Scope::System) => {
                // The other files are made from what this one says was chosen, read without the lines that are the person's own.
                let chosen = units::read_system_unit(&if own.is_empty() { text.clone() } else { units::without_odd(&text) })?;
                if own.is_empty() {
                    texts.push((found.file.clone(), units::system_unit(&chosen)?));
                }
                for (name, unit) in units::update_units(&chosen.command, &chosen.data_dir)? {
                    texts.push((format!("/etc/systemd/system/{name}"), unit));
                }
                texts.push((INSTALL_RECORD.into(), install_record_text(&chosen.data_dir, &chosen.user, &chosen.command)));
            }
        }
        let mut kept_back: Vec<String> = Vec::new();
        for (path, made) in &texts {
            let now = if path == INSTALL_RECORD { None } else { self.read(path) };
            let Some(now) = now else { continue };
            if &now == made {
                continue;
            }
            let lines = units::strange(found.kind, &now, made).unwrap_or_else(|_| vec!["(it can't be read as a service file)".to_owned()]);
            if lines.is_empty() {
                continue;
            }
            kept.push(Kept { file: path.clone(), lines });
            kept_back.push(path.clone());
        }
        texts.retain(|(path, _)| !kept_back.contains(path));
        Ok((texts, kept))
    }

    /// Brings the installed service's files up to date with this version.
    ///
    /// A file that is replaced is kept once more beside it, as `<name>.bak`. A file that holds a
    /// setting of the person's own that can't be carried into the new text is not replaced at all.
    /// `write` false only says which files differ, and changes nothing. `restart` restarts the
    /// service when a file changed, so it runs with the new one (on macOS a changed job is loaded
    /// again either way, which starts it).
    pub async fn refresh(&self, write: bool, restart: bool) -> Result<Refreshed> {
        let found = self.installed().ok_or_else(|| Error::coded(NOT_INSTALLED, NOT_INSTALLED_WORDS))?;
        let (texts, kept) = self.wanted(&found)?;
        let before: BTreeMap<String, Option<String>> = texts.iter().map(|(path, _)| (path.clone(), self.read(path))).collect();
        // Where something other than a plain file is under a name (a unit the person masked is a link), it is theirs and stays.
        let changed: Vec<String> = texts
            .iter()
            .filter(|(path, text)| before[path].as_ref() != Some(text) && (before[path].is_some() || existing(&self.at(path)).is_none()))
            .map(|(path, _)| path.clone())
            .collect();
        let done = |changed: Vec<String>, kept: Vec<Kept>| Refreshed { found: found.clone(), changed, kept };
        if !write || changed.is_empty() {
            return Ok(done(changed, kept));
        }
        if found.scope == Scope::System && self.set.uid != 0 {
            return Err(Error::coded(NEEDS_ROOT, BELONGS_TO_COMPUTER));
        }
        let put = || -> Result<()> {
            for path in &changed {
                let at = self.at(path);
                if let Some(parent) = at.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                if let Some(old) = &before[path] {
                    fsx::replace_file(&self.at(&format!("{path}.bak")), old, 0o644)?;
                }
                let text = &texts.iter().find(|(held, _)| held == path).expect("it was changed from these").1;
                fsx::replace_file(&at, text, 0o644)?;
            }
            Ok(())
        };
        if found.kind == Kind::Launchd {
            // Only the job's own file needs launchd to load it again.
            if changed.contains(&found.file) {
                self.load_again(found.scope, &found.file, put).await?;
            } else {
                put()?;
            }
            return Ok(done(changed, kept));
        }
        let scope = found.scope;
        let names: Vec<String> = changed.iter().filter(|path| *path != INSTALL_RECORD).map(|path| basename(path)).collect();
        // What the person switched off stays off: only a unit that starts with the computer now is linked again.
        let mut enabled = Vec::new();
        for name in &names {
            let held = before.get(&format!("{}/{name}", dirname(&found.file))).is_some_and(Option::is_some);
            if held && js::trim(&self.run_owned(self.systemctl(scope, &["is-enabled", name])).await.stdout) == "enabled" {
                enabled.push(name.clone());
            }
        }
        put()?;
        if !names.is_empty() {
            self.must_call(self.systemctl(scope, &["daemon-reload"]), "Reloading systemd").await?;
            for name in &enabled {
                self.must_call(self.systemctl(scope, &["reenable", name]), &format!("Enabling {name}")).await?;
            }
            // The watch that starts the update job. This may run inside that job, which is left alone.
            if names.iter().any(|name| name == UPDATE_PATH_UNIT) {
                if before.get(&format!("/etc/systemd/system/{UPDATE_PATH_UNIT}")).is_some_and(Option::is_none) {
                    self.must_call(self.systemctl(scope, &["enable", "--now", UPDATE_PATH_UNIT]), "Starting the update watch").await?;
                } else {
                    self.must_call(self.systemctl(scope, &["try-restart", UPDATE_PATH_UNIT]), "Restarting the update watch").await?;
                }
            }
            if restart {
                self.must_call(self.systemctl(scope, &["restart", UNIT]), "Restarting the service").await?;
            }
        }
        Ok(done(changed, kept))
    }

    /// What the service's own files hold now, or nothing when no service is installed.
    pub fn snapshot(&self) -> Result<Option<Snapshot>> {
        let Some(found) = self.installed() else { return Ok(None) };
        let dir = dirname(&found.file);
        let mut files = BTreeMap::new();
        for entry in std::fs::read_dir(self.at(&dir))? {
            let name = entry?.file_name().to_string_lossy().into_owned();
            if is_own_file(found.kind, &name)
                && let Some(text) = self.read(&format!("{dir}/{name}"))
            {
                files.insert(format!("{dir}/{name}"), text);
            }
        }
        if found.scope == Scope::System
            && let Some(text) = self.read(INSTALL_RECORD)
        {
            files.insert(INSTALL_RECORD.into(), text);
        }
        Ok(Some(Snapshot { found, dir, files }))
    }

    /// Puts the service's files back as a snapshot has them, and has the service manager read them
    /// again: what changed since is written as it was.
    ///
    /// A file that was not there is removed when it has a name of the service's own and is one the
    /// refresh said it wrote (`written`): a unit somebody else added meanwhile is not this update's to
    /// take away. When the refresh never said what it wrote (it ended badly), nothing tells its files
    /// from anyone else's, so every file with a name of the service's own that the snapshot doesn't
    /// hold is taken for one it added (`written` nothing).
    ///
    /// The service manager is told every time, also when the files already are as the snapshot has
    /// them. This may be the second try, after a first one that wrote the files and then failed to have
    /// them read: the files on disk say nothing of what systemd or launchd has loaded.
    ///
    /// Answers whether a file was put back or removed.
    pub async fn restore(&self, saved: Option<&Snapshot>, written: Option<&[String]>) -> Result<bool> {
        let Some(saved) = saved else { return Ok(false) };
        let now = self.snapshot()?.map_or_else(BTreeMap::new, |now| now.files);
        let added: Vec<String> =
            now.keys().filter(|path| !saved.files.contains_key(*path) && written.is_none_or(|written| written.contains(path))).cloned().collect();
        let back: Vec<String> = saved.files.keys().filter(|path| now.get(*path) != saved.files.get(*path)).cloned().collect();
        let put = || -> Result<()> {
            for path in &added {
                fsx::remove_all(&self.at(path))?;
            }
            // Whatever is under the name now goes: a link there is replaced, never written through.
            for path in &back {
                fsx::replace_file(&self.at(path), &saved.files[path], 0o644)?;
            }
            Ok(())
        };
        if saved.found.kind == Kind::Launchd {
            self.load_again(saved.found.scope, &saved.found.file, put).await?;
            return Ok(!added.is_empty() || !back.is_empty());
        }
        let scope = saved.found.scope;
        // A unit the newer version added is stopped and unlinked before its file goes.
        for path in added.iter().filter(|path| *path != INSTALL_RECORD) {
            self.run_owned(self.systemctl(scope, &["disable", "--now", &basename(path)])).await;
        }
        put()?;
        self.must_call(self.systemctl(scope, &["daemon-reload"]), "Reloading systemd").await?;
        // The newer version may have linked a unit to start somewhere else: the links are made again from the files that are back.
        let units: Vec<String> = saved.files.keys().filter(|path| *path != INSTALL_RECORD).map(|path| basename(path)).collect();
        for name in &units {
            if js::trim(&self.run_owned(self.systemctl(scope, &["is-enabled", name])).await.stdout) == "enabled" {
                self.run_owned(self.systemctl(scope, &["reenable", name])).await;
            }
        }
        if units.iter().any(|name| name == UPDATE_PATH_UNIT) {
            self.run_owned(self.systemctl(scope, &["try-restart", UPDATE_PATH_UNIT])).await;
        }
        Ok(!added.is_empty() || !back.is_empty())
    }

    /// Removes the service's files. The data folder, the key and the user stay: they are the person's to remove.
    pub async fn uninstall(&self) -> Result<Found> {
        let found = self.need()?;
        // Each file goes with the copy a refresh may have kept beside it (<name>.bak).
        let gone = |path: &str| -> Result<()> {
            for file in [path.to_owned(), format!("{path}.bak")] {
                fsx::remove_all(&self.at(&file))?;
            }
            Ok(())
        };
        if found.kind == Kind::Launchd {
            self.run("launchctl", &["bootout", &format!("{}/{LABEL}", self.domain(found.scope))]).await;
            gone(&found.file)?;
            self.let_go(found.scope).await;
        } else {
            let mut names = vec![UNIT];
            if found.scope == Scope::System {
                names.push(UPDATE_PATH_UNIT);
            }
            let mut args = vec!["disable", "--now"];
            args.extend(names);
            self.run_owned(self.systemctl(found.scope, &args)).await;
            gone(&found.file)?;
            if found.scope == Scope::System {
                for name in [UPDATE_UNIT, UPDATE_PATH_UNIT] {
                    gone(&format!("/etc/systemd/system/{name}"))?;
                }
            }
            self.run_owned(self.systemctl(found.scope, &["daemon-reload"])).await;
        }
        if found.scope == Scope::System {
            gone(INSTALL_RECORD)?;
        }
        Ok(found)
    }

    async fn act(&self, verb: &str) -> Result<()> {
        let found = self.need()?;
        if found.kind == Kind::Systemd {
            // The words are the JavaScript's, the verb and "ing" ("Stoping the service").
            let mut said = verb.to_owned();
            said.get_mut(..1).map(str::make_ascii_uppercase);
            self.must_call(self.systemctl(found.scope, &[verb, UNIT]), &format!("{said}ing the service")).await?;
            return Ok(());
        }
        let target = format!("{}/{LABEL}", self.domain(found.scope));
        let loaded = self.run("launchctl", &["print", &target]).await.code == 0;
        if verb == "stop" {
            // Ended on purpose: launchd leaves a job that ended well alone until it is started again.
            if loaded {
                self.must_args("launchctl", &["kill", "SIGTERM", &target], "Stopping the service").await?;
            }
            return Ok(());
        }
        if !loaded {
            self.must_args("launchctl", &["bootstrap", &self.domain(found.scope), &self.at(&found.file).to_string_lossy()], "Loading the service").await?;
        }
        let mut args = vec!["kickstart"];
        if verb == "restart" {
            args.push("-k");
        }
        args.push(&target);
        self.must_args("launchctl", &args, if verb == "restart" { "Restarting the service" } else { "Starting the service" }).await?;
        Ok(())
    }

    pub async fn start(&self) -> Result<()> {
        self.act("start").await
    }
    pub async fn stop(&self) -> Result<()> {
        self.act("stop").await
    }
    pub async fn restart(&self) -> Result<()> {
        self.act("restart").await
    }

    /// Restarts the service for a new version that wrote the files `written`. When a Mac job's own
    /// file is among them, the job was loaded again for launchd to read it, and loading starts it: it
    /// is only made sure to run. Restarting it as well would end that start, and launchd then waits
    /// its `ThrottleInterval` before it starts the job once more.
    pub async fn restart_after(&self, written: Option<&[String]>) -> Result<()> {
        let loaded = self.installed().is_some_and(|found| found.kind == Kind::Launchd && written.is_some_and(|written| written.contains(&found.file)));
        if loaded { self.start().await } else { self.restart().await }
    }

    /// How the installed service stands.
    pub async fn status(&self) -> Result<Status> {
        let Some(found) = self.installed() else {
            return Ok(Status { found: None, active: false, enabled: false, state: None, pid: None, restarts: None, since: None });
        };
        if found.kind == Kind::Systemd {
            let show = self
                .run_owned(self.systemctl(found.scope, &["show", UNIT, "--property=ActiveState,SubState,MainPID,NRestarts,ActiveEnterTimestamp,UnitFileState"]))
                .await;
            let mut fields: BTreeMap<&str, &str> = BTreeMap::new();
            for line in show.stdout.split('\n').filter(|line| line.contains('=')) {
                let cut = line.find('=').unwrap_or(0);
                fields.insert(&line[..cut], &line[cut + 1..]);
            }
            let state: Vec<&str> = ["ActiveState", "SubState"].iter().filter_map(|name| fields.get(name).copied()).filter(|text| !text.is_empty()).collect();
            let pid = fields.get("MainPID").map_or(f64::NAN, |text| js::parse_number(text));
            return Ok(Status {
                active: fields.get("ActiveState") == Some(&"active"),
                state: Some(if state.is_empty() { "unknown".to_owned() } else { state.join("/") }),
                enabled: fields.get("UnitFileState") == Some(&"enabled"),
                pid: (pid > 0.0).then_some(pid as u64),
                restarts: fields.get("NRestarts").map(|text| bk_base::json::number(js::parse_number(text))),
                since: fields.get("ActiveEnterTimestamp").filter(|text| !text.is_empty()).map(|text| (*text).to_owned()),
                found: Some(found),
            });
        }
        let print = self.run("launchctl", &["print", &format!("{}/{LABEL}", self.domain(found.scope))]).await;
        static PID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*pid = ([0-9]+)").expect("a fixed pattern"));
        static STATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*state = (\S+)").expect("a fixed pattern"));
        let pid = PID.captures(&print.stdout).map_or(0, |found| found[1].parse::<u64>().unwrap_or(0));
        let state = STATE
            .captures(&print.stdout)
            .map(|found| found[1].to_owned())
            .unwrap_or_else(|| if print.code == 0 { "loaded".to_owned() } else { "not loaded".to_owned() });
        Ok(Status {
            active: pid > 0,
            state: Some(state),
            enabled: print.code == 0,
            pid: (pid > 0).then_some(pid),
            restarts: None,
            since: None,
            found: Some(found),
        })
    }
}

impl Managed for ServiceManager {
    fn snapshot(&self) -> Result<Option<Snapshot>> {
        ServiceManager::snapshot(self)
    }
    fn restore<'a>(&'a self, saved: &'a Option<Snapshot>, written: Option<&'a [String]>) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async move { ServiceManager::restore(self, saved.as_ref(), written).await })
    }
    fn restart(&self) -> BoxFuture<'_, Result<()>> {
        Box::pin(ServiceManager::restart(self))
    }
    fn restart_after<'a>(&'a self, written: Option<&'a [String]>) -> BoxFuture<'a, Result<()>> {
        Box::pin(ServiceManager::restart_after(self, written))
    }
    fn status(&self) -> BoxFuture<'_, Result<ServiceStatus>> {
        Box::pin(async move {
            let status = ServiceManager::status(self).await?;
            Ok(ServiceStatus { active: status.active, pid: status.pid })
        })
    }
}
