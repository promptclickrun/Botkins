//! The host's processes, started by the program itself.

use std::{
    io::Write,
    net::{TcpListener, TcpStream},
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

/// The workspace, the harness and the Link.
const ROLES: usize = 3;

/// A host in a folder of its own, ended with the test.
struct Host {
    root: tempfile::TempDir,
    child: Child,
}

/// A folder whose paths stay short: a socket's path may be no longer than about a hundred bytes. A pipe on Windows is not a path.
fn short_folder() -> tempfile::TempDir {
    let mut builder = tempfile::Builder::new();
    builder.prefix("bk");
    #[cfg(unix)]
    return builder.tempdir_in("/tmp").unwrap();
    #[cfg(windows)]
    return builder.tempdir().unwrap();
}

fn program(root: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_botkins-host"));
    command
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env("BOTKINS_KEY_SOURCE", "file")
        .env("BOTKINS_LINK_BIND", "127.0.0.1")
        .env("BOTKINS_HOST_ROOT", root.join("host"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

impl Host {
    fn start() -> Self {
        Self::with(|command| command)
    }

    fn with(more: impl Fn(&mut Command) -> &mut Command) -> Self {
        Self::in_folder(short_folder(), more)
    }

    fn in_folder(root: tempfile::TempDir, more: impl Fn(&mut Command) -> &mut Command) -> Self {
        let child = more(program(root.path()).args(["run", "--incomplete"])).spawn().unwrap();
        let host = Self { root, child };
        host.until("it answers", |host| program(host.root.path()).arg("status").status().unwrap().success());
        host
    }

    /// The processes this one started.
    fn roles(&self) -> Vec<u32> {
        children(self.child.id())
    }

    fn until(&self, what: &str, fits: impl Fn(&Self) -> bool) {
        let begun = Instant::now();
        while !fits(self) {
            assert!(begun.elapsed() < Duration::from_secs(60), "{what}: not in time");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(unix)]
fn children(of: u32) -> Vec<u32> {
    let listed = Command::new("pgrep").args(["-P", &of.to_string()]).output().unwrap();
    String::from_utf8(listed.stdout).unwrap().split_whitespace().map(|pid| pid.parse().unwrap()).collect()
}

#[cfg(windows)]
fn children(of: u32) -> Vec<u32> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS},
    };
    // SAFETY: the call makes a new handle, which is closed when it is dropped here.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    assert!(snapshot != INVALID_HANDLE_VALUE, "no list of processes");
    // SAFETY: the handle is new and owned by nothing else.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot.cast()) };
    // SAFETY: a PROCESSENTRY32W is plain data, and its size is set as the call asks.
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    let mut found = Vec::new();
    // SAFETY: the snapshot is open and `entry` is the room for one row.
    let mut more = unsafe { Process32FirstW(snapshot.as_raw_handle().cast(), &raw mut entry) };
    while more != 0 {
        if entry.th32ParentProcessID == of && bk_base::os::alive(entry.th32ProcessID) {
            found.push(entry.th32ProcessID);
        }
        // SAFETY: as above.
        more = unsafe { Process32NextW(snapshot.as_raw_handle().cast(), &raw mut entry) };
    }
    found
}

fn runs(pid: u32) -> bool {
    #[cfg(unix)]
    return Command::new("ps").args(["-p", &pid.to_string()]).stdout(Stdio::null()).status().unwrap().success();
    #[cfg(windows)]
    return bk_base::os::alive(pid);
}

/// Ends one process at once, as a crash does.
fn end(pid: u32) {
    #[cfg(unix)]
    assert!(Command::new("kill").args(["-9", &pid.to_string()]).status().unwrap().success());
    #[cfg(windows)]
    assert!(bk_base::os::terminate(pid));
}

#[test]
fn nothing_is_left_when_the_supervisor_is_killed() {
    let mut host = Host::start();
    host.until("they run", |host| host.roles().len() == ROLES);
    let roles = host.roles();
    host.child.kill().unwrap();
    host.child.wait().unwrap();
    host.until("they are gone", |_| roles.iter().all(|pid| !runs(*pid)));
}

/// A service begins with few: 1024 on Linux, 256 on a Mac.
#[test]
#[cfg(unix)]
fn it_takes_as_many_open_files_as_it_may() {
    use std::os::unix::process::CommandExt as _;
    const FEW: u64 = 1024;
    let host = Host::with(|command| {
        // SAFETY: the call between fork and exec touches nothing but the structure of numbers it is given.
        unsafe {
            command.pre_exec(|| {
                let mut limit: libc::rlimit = std::mem::zeroed();
                libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit);
                limit.rlim_cur = FEW.min(limit.rlim_max);
                libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit);
                Ok(())
            })
        }
    });
    let said = program(host.root.path()).arg("status").stdout(Stdio::piped()).output().unwrap();
    let status: serde_json::Value = serde_json::from_slice(&said.stdout).unwrap();
    let limit = status["fileLimit"].as_u64().unwrap();
    assert!(limit > FEW, "the workspace may open {limit} files");
}

#[test]
fn a_role_that_is_killed_comes_back() {
    let host = Host::start();
    host.until("they run", |host| host.roles().len() == ROLES);
    for at in 0..ROLES {
        let before = host.roles();
        let gone = before[at];
        end(gone);
        host.until("another took its place", |host| {
            let now = host.roles();
            now.len() == ROLES && !now.contains(&gone)
        });
        host.until("it answers again", |host| program(host.root.path()).arg("status").status().unwrap().success());
    }
    assert!(program(host.root.path()).arg("stop").status().unwrap().success());
    host.until("it stopped", |host| host.roles().is_empty());
}

/// Whoever waits is in another process. Here it is somebody on the network who waits for the link, which waits for the
/// workspace.
#[test]
#[cfg(debug_assertions)]
fn a_workspace_that_waits_for_itself_is_replaced() {
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let host = Host::with(|command| command.env("BOTKINS_PATIENCE_MS", "300").env("BOTKINS_ANSWER_MS", "2000").args(["--link-port", &port.to_string()]));
    let calls = || {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
        stream.write_all(b"POST /botkins/v1/webhooks/none HTTP/1.1\r\nhost: here\r\ncontent-length: 2\r\n\r\n{}").ok()?;
        Some(stream)
    };
    host.until("they run", |host| host.roles().len() == ROLES);
    let on = program(host.root.path()).args(["call", "setPhoneLink", "[true]"]).stderr(Stdio::piped()).output().unwrap();
    assert!(on.status.success(), "phone access: {}", String::from_utf8_lossy(&on.stderr));
    host.until("the link listens", |_| calls().is_some());
    let before = host.roles();
    // One that is slow and well stays: the look finds that it answers.
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(host.roles(), before);
    let stuck = {
        let paths = bk_rt::Paths::new(host.root.path().join("host"));
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            runtime.block_on(async {
                let boot = std::fs::read_to_string(paths.run_dir().join("boot")).unwrap();
                let (peer, _) = bk_rt::hub::connect(&bk_rt::hub::address(&paths, &boot), bk_proto::role::Role::Cli, &boot, bk_ipc::Mute).await.unwrap();
                peer.request::<_, bool>("debug.stick", &()).await.unwrap_err()
            })
        })
    };
    // The state is locked when this doesn't come back.
    host.until("it is stuck", |host| {
        let mut asked = program(host.root.path()).arg("status").spawn().unwrap();
        std::thread::sleep(Duration::from_millis(500));
        let waits = asked.try_wait().unwrap().is_none();
        let _ = asked.kill();
        let _ = asked.wait();
        waits
    });
    let _waits = calls().expect("the link listens");
    host.until("another took its place", |host| {
        let now = host.roles();
        now.len() == ROLES && now.iter().filter(|pid| !before.contains(pid)).count() >= 1
    });
    host.until("it answers again", |host| program(host.root.path()).arg("status").status().unwrap().success());
    assert_eq!(stuck.join().unwrap().code.as_deref(), Some("DISCONNECTED"), "whoever waited for the old one hears that it is gone");
    assert!(program(host.root.path()).arg("stop").status().unwrap().success());
    host.until("it stopped", |host| host.roles().is_empty());
}

/// A turn's plugin folders are never removed while the host runs, so those of the runs before go when it starts.
#[test]
fn the_plugin_folders_of_the_last_run_go_at_a_start() {
    let root = short_folder();
    let data = root.path().join("host/data");
    let left = data.join(".botkins-plugin-runtime/chat/plugin-0123456789");
    let kept = data.join(".botkins-plugin-data/plugin");
    for folder in [&left, &kept] {
        std::fs::create_dir_all(folder).unwrap();
        std::fs::write(folder.join("plugin.json"), "{}").unwrap();
    }
    let host = Host::in_folder(root, |command| command);
    let data = host.root.path().join("host/data");
    assert!(!data.join(".botkins-plugin-runtime").exists(), "the last run's folders are out of the way");
    assert!(data.join(".botkins-plugin-data/plugin/plugin.json").exists(), "what a plugin keeps stays");
    host.until("their files are gone", |_| {
        std::fs::read_dir(&data).unwrap().flatten().all(|entry| !entry.file_name().to_string_lossy().starts_with(".botkins-plugin-runtime"))
    });
}

#[test]
fn a_second_start_leaves_the_first_alone() {
    let host = Host::start();
    let before = host.roles();
    // Many at once, also while a role of the first one is started again.
    end(before[0]);
    let others: Vec<Child> = (0..4).map(|_| program(host.root.path()).args(["run", "--incomplete"]).stderr(Stdio::piped()).spawn().unwrap()).collect();
    for other in others {
        let ended = other.wait_with_output().unwrap();
        assert!(!ended.status.success());
        assert!(String::from_utf8_lossy(&ended.stderr).contains("already runs"), "{}", String::from_utf8_lossy(&ended.stderr));
    }
    host.until("it still answers", |host| host.roles().len() == ROLES && program(host.root.path()).arg("status").status().unwrap().success());
    assert!(program(host.root.path()).arg("stop").status().unwrap().success());
    host.until("it stopped", |host| host.roles().is_empty());
}

#[test]
fn of_two_that_start_at_once_one_runs() {
    let root = short_folder();
    let mut both: Vec<Child> = (0..2).map(|_| program(root.path()).args(["run", "--incomplete"]).spawn().unwrap()).collect();
    let begun = Instant::now();
    let loser = loop {
        if let Some(at) = both.iter_mut().position(|child| child.try_wait().unwrap().is_some()) {
            break at;
        }
        assert!(begun.elapsed() < Duration::from_secs(30), "both run");
        std::thread::sleep(Duration::from_millis(20));
    };
    let _ = both.remove(loser).wait();
    let host = Host { root, child: both.remove(0) };
    host.until("the other answers", |host| program(host.root.path()).arg("status").status().unwrap().success());
}

/// A script passed `BOTKINS_DATA_DIR` on to the app, and the app made a trial of the person's own folder: the paired computers,
/// which only the keychain opens, were saved as none.
#[test]
fn a_trial_does_not_start_where_a_person_has_their_own_botkins() {
    // Phone access is off in a new folder, so a host like any other tells nobody of itself.
    let mut host = Host::with(|command| command.arg("--live"));
    let folder = host.root.path().join("host");
    program(host.root.path()).arg("stop").status().unwrap();
    host.child.wait().unwrap();
    let pairings = folder.join("data/remote-hosts.json");
    let saved = r#"{"current":null,"unified":true,"hosts":[{"name":"Studio","addedAt":5,"pairing":{"wrapped":"another key's"}}],"joins":[]}"#;
    std::fs::write(&pairings, saved).unwrap();
    for trial in [&["run", "--shell", "--trial", "--incomplete"][..], &["run", "--incomplete"]] {
        let refused = program(host.root.path()).arg("--root").arg(&folder).args(trial).stderr(Stdio::piped()).output().unwrap();
        assert!(!refused.status.success());
        let said = String::from_utf8(refused.stderr).unwrap();
        assert!(said.contains("has your own Botkins data, so a trial can't run on it"), "{said}");
    }
    assert_eq!(std::fs::read_to_string(&pairings).unwrap(), saved);
    // A start without the key that opens them keeps them, whatever it saves.
    host.child = program(host.root.path()).args(["run", "--incomplete", "--live"]).spawn().unwrap();
    host.until("it answers", |host| program(host.root.path()).arg("status").status().unwrap().success());
    program(host.root.path()).arg("stop").status().unwrap();
    host.child.wait().unwrap();
    let after: serde_json::Value = serde_json::from_slice(&std::fs::read(&pairings).unwrap()).unwrap();
    assert_eq!(after["hosts"], serde_json::from_str::<serde_json::Value>(saved).unwrap()["hosts"]);
    // A copy of the folder may be tried.
    let copy = host.root.path().join("copy");
    std::fs::create_dir_all(copy.join("data")).unwrap();
    std::fs::copy(folder.join("data/own-folder.json"), copy.join("data/own-folder.json")).unwrap();
    let mut tried = program(host.root.path()).arg("--root").arg(&copy).args(["run", "--incomplete"]).spawn().unwrap();
    host.until("the copy answers", |host| program(host.root.path()).arg("--root").arg(&copy).arg("status").status().unwrap().success());
    program(host.root.path()).arg("--root").arg(&copy).arg("stop").status().unwrap();
    tried.wait().unwrap();
}
