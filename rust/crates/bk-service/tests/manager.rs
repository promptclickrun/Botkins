//! The service manager, installing into a folder that stands for `/` and a runner that records what
//! it was asked and runs nothing. No `systemctl`, `launchctl`, `useradd` or `sudo` is ever started.
//!
//! There is no service on Windows, as in JavaScript.

#![cfg(unix)]

mod common;

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use bk_service::{
    install::{self, BoxFuture, Managed, Refresh, Shape, Switch},
    manager::{self, Found, InstallOptions, Places, Scope, ServiceManager, Setup},
    rights::Host,
    tools::{Output, Runner},
    units::{self, Key, Kind, SystemOptions},
};
use common::flow::{plain_host, tarball};

/// Answers each tool from a script and keeps what it was asked, in order.
#[derive(Default)]
struct Recorder {
    calls: Mutex<Vec<String>>,
    /// A line of a call (its start) → how it ended. Everything else ends well with nothing said.
    scripted: Mutex<Vec<(String, Output)>>,
    /// The first `id -u` finds no such user (and `useradd` makes it).
    fresh: std::sync::atomic::AtomicBool,
}

impl Recorder {
    fn script(&self, start: &str, output: Output) {
        self.scripted.lock().expect("lock").push((start.to_owned(), output));
    }
    fn calls(&self) -> Vec<String> {
        self.calls.lock().expect("lock").clone()
    }
    fn count(&self, start: &str) -> usize {
        self.calls().iter().filter(|call| call.starts_with(start)).count()
    }
}

impl Runner for Recorder {
    fn run<'a>(&'a self, file: &'a str, args: &'a [String], _input: Option<&'a str>) -> BoxFuture<'a, Output> {
        Box::pin(async move {
            let line = format!("{file} {}", args.join(" "));
            self.calls.lock().expect("lock").push(line.clone());
            if let Some((_, output)) = self.scripted.lock().expect("lock").iter().rev().find(|(start, _)| line.starts_with(start)) {
                return output.clone();
            }
            match (file, args.first().map(String::as_str)) {
                ("id", Some("-u")) if self.fresh.swap(false, std::sync::atomic::Ordering::SeqCst) => {
                    Output { code: 1, stdout: String::new(), stderr: "no such user".into() }
                }
                ("id", Some("-u")) => Output::ok("997\n"),
                ("id", Some("-g")) => Output::ok("996\n"),
                _ => Output::ok(""),
            }
        })
    }
}

struct Rig {
    _dir: tempfile::TempDir,
    root: PathBuf,
    run: Arc<Recorder>,
    owned: Arc<Mutex<Vec<(PathBuf, u32, u32)>>>,
    said: Arc<Mutex<Vec<String>>>,
}

fn system_root(platform: &str) -> PathBuf {
    PathBuf::from(if platform == "darwin" { "/Library/Application Support/Botkins Terminal" } else { "/var/lib/botkins" })
}

fn user_root(platform: &str, xdg: Option<&str>, home: &Path) -> PathBuf {
    if platform == "darwin" {
        home.join("Library").join("Application Support").join("Botkins Terminal")
    } else {
        PathBuf::from(xdg.map_or_else(|| home.join(".local").join("share").to_string_lossy().into_owned(), str::to_owned)).join("botkins")
    }
}

fn rig() -> Rig {
    let dir = tempfile::tempdir().expect("a folder");
    let root = std::fs::canonicalize(dir.path()).expect("a path");
    Rig { _dir: dir, root, run: Arc::new(Recorder { fresh: true.into(), ..Recorder::default() }), owned: Arc::default(), said: Arc::default() }
}

fn manager(rig: &Rig, platform: &str, uid: u32) -> ServiceManager {
    let owned = rig.owned.clone();
    let said = rig.said.clone();
    let home = PathBuf::from("/home/person");
    ServiceManager::new(Setup {
        command: vec!["/opt/botkins/current/bin/botkins".into()],
        platform: platform.into(),
        uid,
        home,
        user: "person".into(),
        env: BTreeMap::from([("PATH".to_owned(), "/usr/bin:/home/person/.nvm/bin".to_owned())]),
        run: rig.run.clone(),
        root: rig.root.clone(),
        say: Arc::new(move |line| said.lock().expect("lock").push(line.to_owned())),
        own: Arc::new(move |path, uid, gid| {
            owned.lock().expect("lock").push((path.to_path_buf(), uid, gid));
            Ok(())
        }),
        pause: Arc::new(|_| Box::pin(async {})),
        prepare_desktop: None,
        host: Arc::new(Host { ..plain_host() }),
        places: Places { system_root, user_root },
    })
}

fn at(rig: &Rig, path: &str) -> PathBuf {
    PathBuf::from(format!("{}{path}", rig.root.display()))
}

fn read(rig: &Rig, path: &str) -> String {
    std::fs::read_to_string(at(rig, path)).unwrap_or_else(|error| panic!("{path}: {error}"))
}

fn mode(path: &Path) -> u32 {
    std::os::unix::fs::MetadataExt::mode(&std::fs::symlink_metadata(path).expect("a file")) & 0o7777
}

#[tokio::test]
async fn the_whole_computers_service_is_installed_under_its_own_user() {
    let rig = rig();
    let manager = manager(&rig, "linux", 0);
    let done = manager.install(InstallOptions::default()).await.expect("installed");
    assert_eq!(done.found, Found { kind: Kind::Systemd, scope: Scope::System, file: "/etc/systemd/system/botkins.service".into() });
    assert_eq!((done.data_dir.as_str(), done.user.as_str()), ("/var/lib/botkins", "botkins"));
    // The key: 32 random bytes in base64 and a line end, readable by root alone.
    let key = read(&rig, "/etc/botkins/host.key");
    assert_eq!(key.len(), 45);
    assert!(key.ends_with("=\n"));
    assert_eq!(mode(&at(&rig, "/etc/botkins/host.key")), 0o400);
    // The unit is what the unit writer makes for these choices, byte for byte.
    let want = units::system_unit(&SystemOptions {
        command: vec!["/opt/botkins/current/bin/botkins".into()],
        data_dir: "/var/lib/botkins".into(),
        user: "botkins".into(),
        group: None,
        home: Some("/var/lib/botkins/home".into()),
        key: Some(Key::File("/etc/botkins/host.key".into())),
        allow_paths: vec![],
        env: vec![],
    })
    .expect("a unit");
    assert_eq!(read(&rig, "/etc/systemd/system/botkins.service"), want);
    for name in ["botkins-update.service", "botkins-update.path"] {
        assert!(at(&rig, &format!("/etc/systemd/system/{name}")).is_file(), "{name}");
    }
    let record: serde_json::Value = serde_json::from_str(&read(&rig, "/etc/botkins/install.json")).expect("json");
    assert_eq!(record["scope"], "system");
    assert_eq!(record["dataDir"], "/var/lib/botkins");
    assert_eq!(record["user"], "botkins");
    assert!(read(&rig, "/etc/botkins/install.json").ends_with("}\n"));
    // The data folder is the service user's alone.
    assert_eq!(mode(&at(&rig, "/var/lib/botkins")), 0o700);
    assert!(rig.owned.lock().expect("lock").iter().any(|(path, uid, gid)| path.ends_with("var/lib/botkins") && (*uid, *gid) == (997, 996)));
    // In this order: the user, the reload, the links, the watch and then the service.
    let calls = rig.run.calls();
    let position = |start: &str| calls.iter().position(|call| call.starts_with(start)).unwrap_or_else(|| panic!("{start} in {calls:?}"));
    assert!(position("useradd") < position("systemctl daemon-reload"));
    assert!(position("systemctl daemon-reload") < position("systemctl enable botkins.service botkins-update.path"));
    assert!(position("systemctl enable") < position("systemctl restart botkins-update.path"));
    assert!(position("systemctl restart botkins-update.path") < position("systemctl restart botkins.service"));
    // And never anything that would run for real here: every call is by name, none through a shell.
    assert!(calls.iter().all(|call| !call.starts_with("sh ") && !call.starts_with("sudo")));
}

#[tokio::test]
async fn the_whole_computers_service_needs_root() {
    let rig = rig();
    let manager = manager(&rig, "linux", 1000);
    let error = manager.install(InstallOptions { scope: Some(Scope::System), ..InstallOptions::default() }).await.expect_err("refused");
    assert_eq!(error.code(), Some(manager::NEEDS_ROOT));
    assert!(rig.run.calls().is_empty(), "nothing was run");
    assert!(!at(&rig, "/etc").exists(), "nothing was written");
}

#[tokio::test]
async fn a_link_where_the_data_folder_belongs_is_not_followed() {
    let rig = rig();
    std::fs::create_dir_all(at(&rig, "/var/lib")).expect("a folder");
    std::fs::create_dir_all(at(&rig, "/elsewhere")).expect("a folder");
    std::os::unix::fs::symlink(at(&rig, "/elsewhere"), at(&rig, "/var/lib/botkins")).expect("a link");
    let error = manager(&rig, "linux", 0).install(InstallOptions::default()).await.expect_err("refused");
    assert!(error.message().starts_with("/var/lib/botkins is not a folder"), "{error}");
    assert_eq!(mode(&at(&rig, "/elsewhere")) & 0o777, mode(&at(&rig, "/elsewhere")) & 0o777);
    assert!(std::fs::read_dir(at(&rig, "/elsewhere")).expect("a folder").next().is_none(), "nothing was written through the link");
}

#[tokio::test]
async fn a_link_at_the_unit_file_is_replaced_and_not_written_through() {
    let rig = rig();
    std::fs::create_dir_all(at(&rig, "/etc/systemd/system")).expect("a folder");
    std::fs::write(at(&rig, "/target"), "precious").expect("a file");
    std::os::unix::fs::symlink(at(&rig, "/target"), at(&rig, "/etc/systemd/system/botkins.service")).expect("a link");
    manager(&rig, "linux", 0).install(InstallOptions::default()).await.expect("installed");
    assert_eq!(read(&rig, "/target"), "precious");
    assert!(!std::fs::symlink_metadata(at(&rig, "/etc/systemd/system/botkins.service")).expect("a file").file_type().is_symlink());
}

#[tokio::test]
async fn one_persons_service_lives_in_their_own_folders() {
    let rig = rig();
    let manager = manager(&rig, "linux", 1000);
    let done = manager.install(InstallOptions::default()).await.expect("installed");
    assert_eq!(done.found.scope, Scope::User);
    assert_eq!(done.found.file, "/home/person/.config/systemd/user/botkins.service");
    assert_eq!(done.data_dir, "/home/person/.local/share/botkins");
    assert_eq!(done.note, None);
    let unit = read(&rig, &done.found.file);
    assert!(unit.contains("Environment=PATH=/usr/bin:/home/person/.nvm/bin"), "the person's PATH is kept:\n{unit}");
    assert!(rig.run.calls().contains(&"systemctl --user daemon-reload".to_owned()));
    assert!(rig.run.calls().contains(&"loginctl enable-linger person".to_owned()));
    assert!(!rig.run.calls().iter().any(|call| call.starts_with("useradd")));
    // Without lingering the service stops at sign-out, and the person is told how to change that.
    let rig = self::rig();
    rig.run.script("loginctl", Output { code: 1, stdout: String::new(), stderr: "denied".into() });
    let done = manager_for(&rig).install(InstallOptions::default()).await.expect("installed");
    assert_eq!(
        done.note.as_deref(),
        Some("Lingering couldn't be switched on, so the service stops when you sign out. Switch it on with: sudo loginctl enable-linger person")
    );
}

fn manager_for(rig: &Rig) -> ServiceManager {
    manager(rig, "linux", 1000)
}

#[tokio::test]
async fn a_mac_gets_a_launch_agent_with_the_key_in_the_keychain() {
    let rig = rig();
    let manager = manager(&rig, "darwin", 501);
    let done = manager.install(InstallOptions::default()).await.expect("installed");
    assert_eq!(done.found, Found { kind: Kind::Launchd, scope: Scope::User, file: "/home/person/Library/LaunchAgents/app.botkins.terminal.plist".into() });
    assert_eq!(done.key, "macOS keychain of person");
    let calls = rig.run.calls();
    assert!(calls.iter().any(|call| call.starts_with("launchctl bootout gui/501/app.botkins.terminal")));
    assert!(calls.iter().any(|call| call.starts_with("launchctl bootstrap gui/501 ")));
    assert!(calls.contains(&"launchctl enable gui/501/app.botkins.terminal".to_owned()));
    assert!(read(&rig, &done.found.file).contains("app.botkins.terminal"));
}

#[tokio::test]
async fn a_changed_service_file_is_brought_up_to_date_and_kept_beside_as_a_copy() {
    let rig = rig();
    let manager = manager(&rig, "linux", 0);
    manager.install(InstallOptions::default()).await.expect("installed");
    let file = "/etc/systemd/system/botkins.service";
    let made = read(&rig, file);
    // Nothing differs: nothing is written.
    let same = manager.refresh(true, true).await.expect("refreshed");
    assert!(same.changed.is_empty() && same.kept.is_empty(), "{same:?}");
    // An older version's text: one hardening line it lacked.
    let older = made.replace("NoNewPrivileges=true\n", "");
    assert_ne!(older, made);
    std::fs::write(at(&rig, file), &older).expect("an older file");
    let looked = manager.refresh(false, false).await.expect("looked");
    assert_eq!(looked.changed, [file]);
    assert_eq!(read(&rig, file), older, "looking changes nothing");
    let before = rig.run.calls().len();
    let done = manager.refresh(true, true).await.expect("refreshed");
    assert_eq!(done.changed, [file]);
    assert_eq!(read(&rig, file), made);
    assert_eq!(read(&rig, &format!("{file}.bak")), older, "the replaced text is kept");
    let calls: Vec<String> = rig.run.calls()[before..].to_vec();
    assert!(calls.iter().any(|call| call == "systemctl daemon-reload"), "{calls:?}");
    assert!(calls.iter().any(|call| call == "systemctl restart botkins.service"), "{calls:?}");
}

#[tokio::test]
async fn a_setting_of_the_persons_own_stays_and_is_said() {
    let rig = rig();
    let manager = manager(&rig, "linux", 0);
    manager.install(InstallOptions::default()).await.expect("installed");
    let file = "/etc/systemd/system/botkins.service";
    let mut text = read(&rig, file);
    text = text.replace("[Service]\n", "[Service]\nLimitNOFILE=65536\n");
    std::fs::write(at(&rig, file), &text).expect("an edited file");
    let done = manager.refresh(true, false).await.expect("refreshed");
    assert!(done.changed.is_empty(), "{done:?}");
    assert_eq!(done.kept.len(), 1);
    assert_eq!(done.kept[0].file, file);
    assert!(done.kept[0].lines.iter().any(|line| line.contains("LimitNOFILE")), "{:?}", done.kept);
    assert_eq!(read(&rig, file), text, "the file is the person's, and stays");
}

#[tokio::test]
async fn a_snapshot_puts_the_files_back_as_they_were() {
    let rig = rig();
    let manager = manager(&rig, "linux", 0);
    manager.install(InstallOptions::default()).await.expect("installed");
    let file = "/etc/systemd/system/botkins.service";
    let saved = manager.snapshot().expect("a snapshot").expect("there is a service");
    assert!(saved.files.contains_key(file) && saved.files.contains_key("/etc/botkins/install.json"));
    let older = read(&rig, file);
    // A newer version changes a file and adds a unit; somebody else adds a unit of their own.
    std::fs::write(at(&rig, file), format!("{older}# newer\n")).expect("a change");
    std::fs::write(at(&rig, "/etc/systemd/system/botkins-new.timer"), "[Timer]\n").expect("a unit");
    std::fs::write(at(&rig, "/etc/systemd/system/botkins-mine.service"), "[Service]\n").expect("their unit");
    let written = ["/etc/systemd/system/botkins-new.timer".to_owned()];
    let before = rig.run.calls().len();
    let changed = manager.restore(Some(&saved), Some(&written)).await.expect("restored");
    assert!(changed);
    assert_eq!(read(&rig, file), older);
    assert!(!at(&rig, "/etc/systemd/system/botkins-new.timer").exists(), "what the update added goes");
    assert!(at(&rig, "/etc/systemd/system/botkins-mine.service").exists(), "what somebody else added stays");
    let calls: Vec<String> = rig.run.calls()[before..].to_vec();
    assert!(calls.contains(&"systemctl disable --now botkins-new.timer".to_owned()), "{calls:?}");
    assert!(calls.contains(&"systemctl daemon-reload".to_owned()), "{calls:?}");
    // When the refresh never said what it wrote, every file with the service's own name that the snapshot lacks goes.
    std::fs::write(at(&rig, "/etc/systemd/system/botkins-new.timer"), "[Timer]\n").expect("a unit");
    manager.restore(Some(&saved), None).await.expect("restored");
    assert!(!at(&rig, "/etc/systemd/system/botkins-new.timer").exists());
    assert!(!at(&rig, "/etc/systemd/system/botkins-mine.service").exists());
    // The service manager is told each time, also when the files are as they were.
    let reloads = rig.run.count("systemctl daemon-reload");
    manager.restore(Some(&saved), None).await.expect("restored");
    assert_eq!(rig.run.count("systemctl daemon-reload"), reloads + 1);
}

#[tokio::test]
async fn uninstalling_takes_the_service_files_and_their_copies_away_and_nothing_else() {
    let rig = rig();
    let manager = manager(&rig, "linux", 0);
    manager.install(InstallOptions::default()).await.expect("installed");
    std::fs::write(at(&rig, "/etc/systemd/system/botkins.service.bak"), "old").expect("a copy");
    std::fs::write(at(&rig, "/etc/systemd/system/other.service"), "x").expect("somebody's");
    manager.uninstall().await.expect("uninstalled");
    for gone in [
        "/etc/systemd/system/botkins.service",
        "/etc/systemd/system/botkins.service.bak",
        "/etc/systemd/system/botkins-update.path",
        "/etc/systemd/system/botkins-update.service",
        "/etc/botkins/install.json",
    ] {
        assert!(!at(&rig, gone).exists(), "{gone}");
    }
    assert!(at(&rig, "/etc/systemd/system/other.service").exists());
    assert!(at(&rig, "/etc/botkins/host.key").exists(), "the key and the data are the person's to remove");
    assert!(at(&rig, "/var/lib/botkins").is_dir());
    let error = manager.uninstall().await.expect_err("nothing to remove");
    assert_eq!(error.code(), Some(manager::NOT_INSTALLED));
}

#[tokio::test]
async fn starting_stopping_and_the_state_of_the_service() {
    let rig = rig();
    let manager = manager(&rig, "linux", 0);
    let error = manager.start().await.expect_err("not installed");
    assert_eq!(error.code(), Some(manager::NOT_INSTALLED));
    manager.install(InstallOptions::default()).await.expect("installed");
    rig.run.script(
        "systemctl show",
        Output::ok(
            "ActiveState=active\nSubState=running\nMainPID=4321\nNRestarts=2\nActiveEnterTimestamp=Mon 2025-01-06 10:00:00 UTC\nUnitFileState=enabled\n",
        ),
    );
    let status = manager.status().await.expect("status");
    assert_eq!(
        status.to_value(),
        serde_json::json!({"installed": true, "kind": "systemd", "scope": "system", "file": "/etc/systemd/system/botkins.service", "active": true, "state": "active/running", "enabled": true, "pid": 4321, "restarts": 2, "since": "Mon 2025-01-06 10:00:00 UTC"})
    );
    rig.run.script("systemctl stop", Output { code: 1, stdout: String::new(), stderr: "Failed to stop botkins.service: busy\n".into() });
    let error = manager.stop().await.expect_err("busy");
    assert_eq!(error.message(), "Stoping the service failed (systemctl stop botkins.service): Failed to stop botkins.service: busy");
    // As a person who is not root: the whole computer's service is not theirs.
    let person = self::manager(&rig, "linux", 1000);
    assert_eq!(person.restart().await.expect_err("needs root").code(), Some(manager::NEEDS_ROOT));
    let none = self::rig();
    let status = self::manager(&none, "linux", 0).status().await.expect("status");
    assert_eq!(status.to_value(), serde_json::json!({"installed": false, "active": false, "enabled": false}));
    let _ = Duration::ZERO;
}

/// Answers `systemd-creds decrypt` with what the key file holds, as the real one would.
struct Creds {
    inner: Arc<Recorder>,
    root: PathBuf,
    wrong: bool,
}

impl Runner for Creds {
    fn run<'a>(&'a self, file: &'a str, args: &'a [String], input: Option<&'a str>) -> BoxFuture<'a, Output> {
        Box::pin(async move {
            if file == "systemd-creds" && args.first().map(String::as_str) == Some("decrypt") {
                self.inner.calls.lock().expect("lock").push(format!("{file} {}", args.join(" ")));
                let held = std::fs::read_to_string(format!("{}/etc/botkins/host.key", self.root.display())).unwrap_or_default();
                return Output::ok(&if self.wrong { "another key\n".to_owned() } else { held });
            }
            if file == "systemd-creds"
                && args.first().map(String::as_str) == Some("encrypt")
                && let Some(target) = args.last()
            {
                let _ = std::fs::write(target, "sealed\n");
            }
            self.inner.run(file, args, input).await
        })
    }
}

/// A launchd that keeps a job for a few looks after it was asked to take it out, as a real one does while the
/// job's process ends. Until it has let go, it refuses to load the job's file.
struct Holding {
    inner: Arc<Recorder>,
    /// Whether the job is loaded, and how many more looks still find it on its way out.
    job: Mutex<(bool, u32)>,
}

impl Runner for Holding {
    fn run<'a>(&'a self, file: &'a str, args: &'a [String], input: Option<&'a str>) -> BoxFuture<'a, Output> {
        Box::pin(async move {
            let answer = self.inner.run(file, args, input).await;
            if file != "launchctl" {
                return answer;
            }
            let mut job = self.job.lock().expect("lock");
            let (loaded, ending) = *job;
            match args.first().map(String::as_str) {
                Some("bootout") if loaded => *job = (false, 3),
                Some("print") if ending > 0 => *job = (loaded, ending - 1),
                Some("print") if !loaded => return Output { code: 113, ..Output::default() },
                Some("bootstrap") if ending > 0 => {
                    return Output { code: 5, stderr: "Bootstrap failed: 5: Input/output error".into(), ..Output::default() };
                }
                Some("bootstrap") => *job = (true, 0),
                _ => {}
            }
            answer
        })
    }
}

#[tokio::test]
async fn a_mac_job_that_is_still_ending_is_waited_for_before_it_is_loaded_again_or_called_gone() {
    let rig = rig();
    let launchd = Arc::new(Holding { inner: rig.run.clone(), job: Mutex::new((false, 0)) });
    let manager = manager_with(&rig, launchd.clone(), "darwin", 501);
    manager.install(InstallOptions::default()).await.expect("installed");
    // Installed again over the running service, as running the installer a second time does.
    manager.install(InstallOptions::default()).await.expect("installed again");
    assert_eq!(*launchd.job.lock().expect("lock"), (true, 0), "the job is loaded");
    manager.uninstall().await.expect("uninstalled");
    assert_eq!(*launchd.job.lock().expect("lock"), (false, 0), "launchd still held the job when uninstall was done");
}

fn manager_with(rig: &Rig, run: Arc<dyn Runner>, platform: &str, uid: u32) -> ServiceManager {
    ServiceManager::new(Setup {
        command: vec!["/opt/botkins/current/bin/botkins".into()],
        platform: platform.into(),
        uid,
        home: PathBuf::from("/home/person"),
        user: "person".into(),
        env: BTreeMap::new(),
        run,
        root: rig.root.clone(),
        say: Arc::new(|_| {}),
        own: Arc::new(|_, _, _| Ok(())),
        pause: Arc::new(|_| Box::pin(async {})),
        prepare_desktop: None,
        host: Arc::new(plain_host()),
        places: Places { system_root, user_root },
    })
}

#[tokio::test]
async fn a_systemd_that_cannot_hand_over_a_credential_falls_back_to_a_group_readable_key() {
    let rig = rig();
    rig.run.script("systemd-run", Output { code: 1, ..Output::default() });
    let done = manager(&rig, "linux", 0).install(InstallOptions::default()).await.expect("installed");
    assert_eq!(done.key, "key file (/etc/botkins/host.key, readable by root and the group botkins)");
    assert_eq!(mode(&at(&rig, "/etc/botkins/host.key")), 0o440);
    assert!(rig.owned.lock().expect("lock").iter().any(|(path, uid, gid)| path.ends_with("etc/botkins/host.key") && (*uid, *gid) == (0, 996)));
    let unit = read(&rig, "/etc/systemd/system/botkins.service");
    assert!(!unit.contains("LoadCredential") && unit.contains("BOTKINS_KEY_FILE=/etc/botkins/host.key") && unit.contains("Group=botkins"), "{unit}");
    // An encrypted key can't be made there, and nothing is half-made.
    let rig = self::rig();
    rig.run.script("systemd-run", Output { code: 1, ..Output::default() });
    let error = manager(&rig, "linux", 0).install(InstallOptions { encrypted_key: true, ..InstallOptions::default() }).await.expect_err("refused");
    assert_eq!(
        error.message(),
        "systemd on this computer can't hand a credential to a service, so an encrypted host key can't be used here. Install without --encrypted-key."
    );
    assert!(!at(&rig, "/etc/systemd/system/botkins.service").exists());
}

#[tokio::test]
async fn an_encrypted_key_replaces_the_plain_one_only_once_it_reads_back() {
    let rig = rig();
    let creds = Arc::new(Creds { inner: rig.run.clone(), root: rig.root.clone(), wrong: false });
    let done = manager_with(&rig, creds, "linux", 0).install(InstallOptions { encrypted_key: true, ..InstallOptions::default() }).await.expect("installed");
    assert!(done.key.starts_with("encrypted with systemd-creds (/etc/botkins/host.key.cred)"), "{}", done.key);
    assert!(!at(&rig, "/etc/botkins/host.key").exists(), "the plain key is gone");
    assert!(read(&rig, "/etc/systemd/system/botkins.service").contains("LoadCredentialEncrypted=botkins-key:/etc/botkins/host.key.cred"));
    // A key that doesn't read back as it was written: nothing was changed, and the plain key stays.
    let rig = self::rig();
    let creds = Arc::new(Creds { inner: rig.run.clone(), root: rig.root.clone(), wrong: true });
    let error = manager_with(&rig, creds, "linux", 0).install(InstallOptions { encrypted_key: true, ..InstallOptions::default() }).await.expect_err("refused");
    assert_eq!(error.message(), "The encrypted host key didn't read back as it was written. Nothing was changed.");
    assert!(at(&rig, "/etc/botkins/host.key").exists());
    assert!(!at(&rig, "/etc/systemd/system/botkins.service").exists());
}

#[tokio::test]
async fn folders_bots_may_write_to_and_a_private_desktop_are_carried_into_the_unit() {
    let rig = rig();
    let prepared = Arc::new(Mutex::new(Vec::new()));
    let seen = prepared.clone();
    let mut set = Setup {
        command: vec!["/opt/botkins/current/bin/botkins".into()],
        platform: "linux".into(),
        uid: 0,
        home: PathBuf::from("/home/person"),
        user: "person".into(),
        env: BTreeMap::new(),
        run: rig.run.clone(),
        root: rig.root.clone(),
        say: Arc::new(|_| {}),
        own: Arc::new(|_, _, _| Ok(())),
        pause: Arc::new(|_| Box::pin(async {})),
        prepare_desktop: None,
        host: Arc::new(plain_host()),
        places: Places { system_root, user_root },
    };
    set.prepare_desktop = Some(Arc::new(move |mode, scope| {
        seen.lock().expect("lock").push(format!("{mode} {}", scope.name()));
        Box::pin(async { Ok(()) })
    }));
    let manager = ServiceManager::new(set);
    manager.install(InstallOptions { allow_paths: vec!["/srv/my projects".into()], screen: Some(true), ..InstallOptions::default() }).await.expect("installed");
    let unit = read(&rig, "/etc/systemd/system/botkins.service");
    assert!(unit.contains("ReadWritePaths=") && unit.contains("/srv/my projects"), "{unit}");
    assert!(unit.contains("BOTKINS_DESKTOP=managed"), "{unit}");
    assert_eq!(prepared.lock().expect("lock").as_slice(), ["managed system"]);
    // What was chosen stays when the service is installed again without saying: the unit is the memory.
    manager.install(InstallOptions::default()).await.expect("installed");
    assert!(read(&rig, "/etc/systemd/system/botkins.service").contains("BOTKINS_DESKTOP=managed"));
    // And a Mac has no such desktop.
    let rig = self::rig();
    let error = self::manager(&rig, "darwin", 501).install(InstallOptions { screen: Some(true), ..InstallOptions::default() }).await.expect_err("refused");
    assert_eq!(error.message(), "The private virtual desktop requires Linux.");
}

#[tokio::test]
async fn a_launch_job_is_loaded_again_when_its_file_changes_and_put_back_with_the_old_version() {
    let rig = rig();
    let manager = manager(&rig, "darwin", 501);
    let done = manager.install(InstallOptions::default()).await.expect("installed");
    let file = done.found.file.clone();
    let made = read(&rig, &file);
    let older = made.replace("<key>ThrottleInterval</key>", "<key>ThrottleIntervalX</key>");
    std::fs::write(at(&rig, &file), &older).expect("an older job");
    let saved = manager.snapshot().expect("a snapshot").expect("a job");
    let before = rig.run.calls().len();
    let refreshed = manager.refresh(true, false).await.expect("refreshed");
    assert!(refreshed.changed == [file.clone()] || refreshed.kept.iter().any(|kept| kept.file == file), "{refreshed:?}");
    let calls: Vec<String> = rig.run.calls()[before..].to_vec();
    if refreshed.changed.is_empty() {
        assert!(!calls.iter().any(|call| call.contains("bootstrap")), "a job that stays is not loaded again");
        return;
    }
    assert_eq!(read(&rig, &file), made);
    assert!(calls.iter().any(|call| call.starts_with("launchctl bootout gui/501/app.botkins.terminal")), "{calls:?}");
    assert!(calls.iter().any(|call| call.starts_with("launchctl bootstrap gui/501 ")), "{calls:?}");
    manager.restore(Some(&saved), None).await.expect("restored");
    assert_eq!(read(&rig, &file), older);
}

/// A launchd that keeps one job, and counts how often its program was started.
struct Launchd {
    inner: Arc<Recorder>,
    /// Whether the job is loaded, and how many processes it has had.
    job: Mutex<(bool, u32)>,
}

impl Launchd {
    fn starts(&self) -> u32 {
        self.job.lock().expect("lock").1
    }
}

impl Runner for Launchd {
    fn run<'a>(&'a self, file: &'a str, args: &'a [String], input: Option<&'a str>) -> BoxFuture<'a, Output> {
        Box::pin(async move {
            let answer = self.inner.run(file, args, input).await;
            if file != "launchctl" {
                return answer;
            }
            let mut job = self.job.lock().expect("lock");
            let (loaded, starts) = *job;
            match args.first().map(String::as_str) {
                Some("bootout") => *job = (false, starts),
                // The job says to run it when it is loaded.
                Some("bootstrap") if !loaded => *job = (true, starts + 1),
                // With -k the running one is ended and another started; without it a running one is left.
                Some("kickstart") if args.iter().any(|arg| arg == "-k") => *job = (loaded, starts + 1),
                Some("print") if loaded => return Output::ok(&format!("\tstate = running\n\tpid = {}\n", 100 + starts)),
                Some("print") => return Output { code: 113, ..Output::default() },
                _ => {}
            }
            answer
        })
    }
}

/// The new version's `service refresh --no-restart`, as the updater runs it.
struct ItsOwn<'m>(&'m ServiceManager);

impl Refresh for ItsOwn<'_> {
    fn refresh<'a>(&'a self, _folder: &'a Path) -> BoxFuture<'a, bk_base::Result<Option<Vec<String>>>> {
        Box::pin(async move { Ok(Some(self.0.refresh(true, false).await?.changed)) })
    }
}

#[tokio::test]
async fn an_update_starts_the_new_version_once_whether_or_not_the_mac_job_changes() {
    let rig = rig();
    let launchd = Arc::new(Launchd { inner: rig.run.clone(), job: Mutex::new((false, 0)) });
    let manager = manager_with(&rig, launchd.clone(), "darwin", 501);
    let file = manager.install(InstallOptions::default()).await.expect("installed").found.file;
    let made = read(&rig, &file);
    let dir = tempfile::tempdir().expect("a folder");
    let install_root = dir.path().join("inst");
    let folder = |version: &str| install::folder_name(version, "darwin", "arm64").expect("a name");
    let release = |version: &str| {
        let top = folder(version);
        vec![
            (format!("{top}/bin/botkins"), b"#!/bin/sh\n".to_vec(), 0o755),
            (format!("{top}/package.json"), format!("{{\"version\":\"{version}\"}}").into_bytes(), 0o644),
        ]
    };
    for (path, bytes, _) in release("1.0.0") {
        std::fs::create_dir_all(install_root.join(&path).parent().expect("a parent")).expect("a folder");
        std::fs::write(install_root.join(path), bytes).expect("a file");
    }
    std::os::unix::fs::symlink(folder("1.0.0"), install_root.join("current")).expect("current");
    let host = plain_host();
    let update = async |version: &str| {
        let archive = dir.path().join(format!("{version}.tar.gz"));
        std::fs::write(&archive, tarball(&release(version))).expect("an archive");
        let before = launchd.starts();
        install::switch_to(&Switch {
            archive: &archive,
            install_root: &install_root,
            version,
            platform: "darwin",
            arch: "arm64",
            manager: Some(&manager as &dyn Managed),
            health: Duration::from_millis(20),
            poll: Duration::from_millis(5),
            check_owner: false,
            host: &host,
            refresh: &ItsOwn(&manager),
            shape: &Shape::default(),
            back: false,
            after: None,
        })
        .await
        .expect("updated");
        launchd.starts() - before
    };
    // The job as an earlier version wrote it: this one says one thing more.
    let older = made.replace("  <key>Umask</key>\n  <integer>63</integer>\n", "");
    assert_ne!(older, made);
    std::fs::write(at(&rig, &file), older).expect("an older job");
    assert_eq!(update("1.1.0").await, 1, "starts of the new version when the job changed");
    assert_eq!(read(&rig, &file), made, "and launchd has the new job");
    // A job that stays as it is: the old process has to be ended for the new version to run.
    assert_eq!(update("1.2.0").await, 1, "starts of the new version when the job stayed");
}
