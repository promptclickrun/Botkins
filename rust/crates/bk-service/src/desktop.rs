//! The private Linux desktop of a terminal host. Follows `desktop/desktop/terminal/{desktop-policy,
//! desktop-provision,managed-desktop}.mjs`.
//!
//! A server with no screen gets a virtual one (Xvfb, Openbox, a D-Bus session of its own) that the
//! workspace's tools inherit as `DISPLAY`, so a bot can run a browser or an app there. A person's own
//! screen is never taken over: the choice is [`wants_managed_desktop`].

use std::{
    collections::BTreeMap,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::Duration,
};

use bk_base::{Error, Result};
use regex::Regex;
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::{
    install::{BoxFuture, Layout, not_root_owned},
    manager::Scope,
    tools::{Runner, run},
    units::{Kind, unit_words},
};

/// Choose a private Linux desktop without taking over a personal login display. `read` gives the
/// text of a file, or nothing when it can't be read.
pub fn wants_managed_desktop(env: &BTreeMap<String, String>, trial: bool, read: &dyn Fn(&str) -> String) -> bool {
    static SERVER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^MODE=(screen|terminal)$").expect("a fixed pattern"));
    static LOCAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^:([0-9]+)(?:\.[0-9]+)?$").expect("a fixed pattern"));
    static PID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]+$").expect("a fixed pattern"));
    static X_SERVER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(Xvfb|Xvnc|Xtigervnc)$").expect("a fixed pattern"));
    static OWN_UNIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)/(?:bot-display|botkins-display|botkins)\.service(?:/|$)").expect("a fixed pattern"));
    let get = |name: &str| env.get(name).map(String::as_str).filter(|value| !value.is_empty());
    let mode = get("BOTKINS_DESKTOP").unwrap_or("auto");
    if mode == "managed" {
        return true;
    }
    if mode != "auto" || trial {
        return false;
    }
    let server = read("/etc/botkins-server/server.env");
    let azure = SERVER.captures(&server).map(|found| found[1].to_owned());
    if azure.as_deref() == Some("terminal") {
        return false;
    }
    let Some(display) = get("DISPLAY") else { return get("WAYLAND_DISPLAY").is_none() && get("XDG_SESSION_TYPE") != Some("wayland") };
    let Some(local) = LOCAL.captures(display) else { return false };
    // Azure binds the X socket into the service's private /tmp. Its lock is outside that namespace.
    if azure.as_deref() == Some("screen") && &local[1] == "20" && get("XAUTHORITY") == Some("/var/lib/botkins/display/Xauthority") {
        return true;
    }
    let pid = bk_base::js::trim(&read(&format!("/tmp/.X{}-lock", &local[1]))).to_owned();
    if !PID.is_match(&pid) || !X_SERVER.is_match(bk_base::js::trim(&read(&format!("/proc/{pid}/comm")))) {
        return false;
    }
    // Earlier VPS installs put the virtual X server in a dedicated systemd unit, or used xvfb-run
    // around the Botkins service. A personal virtual display has its own owner.
    OWN_UNIT.is_match(&read(&format!("/proc/{pid}/cgroup")))
}

/// The text of a file, or nothing.
pub fn read_text(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

const PROVISION_UNIT: &str = "botkins-desktop-provision.service";
const SYSTEMCTL: &str = "/usr/bin/systemctl";
const DISPLAY_KEYS: [&str; 5] = ["BOTKINS_DESKTOP", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_SESSION_TYPE"];

fn flags(scope: Scope) -> Vec<String> {
    if scope == Scope::User { vec!["--user".to_owned()] } else { Vec::new() }
}

async fn provisioning(scope: Scope, runner: &dyn Runner) -> bool {
    let mut args = flags(scope);
    args.extend(["show", PROVISION_UNIT, "--property=ActiveState", "--value"].map(str::to_owned));
    let status = runner.run(SYSTEMCTL, &args, None).await;
    ["active", "activating", "reloading"].contains(&bk_base::js::trim(&status.stdout))
}

/// Which service manager this process runs under, from the text of `/proc/self/cgroup`.
pub fn current_scope(cgroup: Option<&str>) -> Scope {
    static USER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/user@[0-9]+\.service/").expect("a fixed pattern"));
    if cgroup.is_some_and(|text| USER.is_match(text)) { Scope::User } else { Scope::System }
}

/// Waits while a separate package job is setting up the desktop for this installation. The service
/// is `Type=simple`, which keeps its pid steady during the old updater's health check. The wait ends
/// when the job does; it has no time of its own (the job is `RuntimeMaxSec=15min`).
pub async fn wait_for_desktop_provision(scope: Scope, runner: &dyn Runner, pause: &(dyn Fn(Duration) -> BoxFuture<'static, ()> + Send + Sync)) {
    while provisioning(scope, runner).await {
        pause(Duration::from_secs(1)).await;
    }
}

/// The display settings a unit's `Environment=` words name, and no others.
fn display_environment(raw: &str) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for word in unit_words(raw, false) {
        let Some(at) = word.find('=').filter(|at| *at > 0) else { continue };
        if DISPLAY_KEYS.contains(&&word[..at]) {
            env.insert(word[..at].to_owned(), word[at + 1..].to_owned());
        }
    }
    env
}

/// What `prepare_desktop_update` needs to know about the service being updated.
pub struct Service {
    pub kind: Kind,
    pub scope: Scope,
}

/// Starts the setup of the private desktop for the service being updated, as its own systemd job.
///
/// The *incoming* release owns this migration: already-installed updaters call its service refresh
/// before restarting the host. The package manager can run longer than an outgoing release's refresh
/// deadline, so it gets a unit of its own (`botkins-desktop-provision.service`); a second refresh joins
/// the same job. As root, the helper it runs must belong to root and nobody else may write to it.
pub async fn prepare_desktop_update(service: &Service, layout: Option<&Layout>, runner: &dyn Runner, uid: u32) -> Result<()> {
    let Some(layout) = layout.filter(|_| service.kind == Kind::Systemd) else { return Ok(()) };
    let scope = service.scope;
    if (scope == Scope::System) != (uid == 0) {
        return Ok(());
    }
    let mut show = flags(scope);
    show.extend(["show", "botkins.service", "--property=Environment", "--value"].map(str::to_owned));
    let settings = runner.run(SYSTEMCTL, &show, None).await;
    if settings.code != 0 {
        return Err(Error::new("Could not inspect the Botkins service before setting up its desktop."));
    }
    let inherited =
        if scope == Scope::User { runner.run(SYSTEMCTL, &["--user".to_owned(), "show-environment".to_owned()], None).await.stdout } else { String::new() };
    let mut env = display_environment(&inherited);
    env.extend(display_environment(&settings.stdout));
    if !wants_managed_desktop(&env, false, &read_text) {
        return Ok(());
    }
    let helper = layout.folder.join("docker/desktop/install-tools");
    if uid == 0 {
        let file = std::fs::symlink_metadata(&helper).map_err(|error| Error::new(error.to_string()))?;
        let parent = helper.parent().unwrap_or(Path::new("/"));
        if not_root_owned(parent, Path::new("/")).is_some() || !file.is_file() || file.uid() != 0 || file.mode() & 0o022 != 0 {
            return Err(Error::new("System desktop setup requires the installed release to be owned by root."));
        }
    }
    let helper = helper.to_string_lossy().into_owned();
    if run(runner, "/bin/sh", &[&helper, "--check"]).await.code == 0 || provisioning(scope, runner).await {
        return Ok(());
    }
    // Running the distro package manager can take longer than an outgoing release's refresh
    // deadline. Give it its own unit. A second refresh joins the same job.
    let mut args = flags(scope);
    args.extend(
        ["--quiet", "--collect", &format!("--unit={PROVISION_UNIT}"), "--property=Type=exec", "--property=RuntimeMaxSec=15min", "--", "/bin/sh", &helper]
            .map(str::to_owned),
    );
    let job = runner.run("/usr/bin/systemd-run", &args, None).await;
    if job.code != 0 && !provisioning(scope, runner).await {
        return Err(Error::new(format!("Could not start {PROVISION_UNIT} to set up the desktop.")));
    }
    Ok(())
}

/// The tools of the machine, found the way the rest of Botkins finds them (`bk_credentials::tools`).
pub trait Tools: Send + Sync {
    /// Is there a program of this name in these folders?
    fn find(&self, name: &str, dirs: &[PathBuf]) -> bool;
    /// What a tool is started with: PATH, HOME, and the variables named.
    fn env(&self, dirs: &[PathBuf], extra: &[(String, String)]) -> Vec<(String, String)>;
}

/// What `start_managed_desktop` is given.
pub struct DesktopSetup<'a> {
    /// The host's root folder: the display's home is `<root>/display/home`.
    pub root: &'a Path,
    pub socket: &'a str,
    /// The program that runs the desktop session (`docker/desktop/botkins-desktop-session`).
    pub session: &'a Path,
    pub trial: bool,
    pub dirs: Vec<PathBuf>,
    pub tools: &'a dyn Tools,
    pub note: &'a (dyn Fn(&str) + Send + Sync),
    /// Waits for a package job that is setting the desktop up (a service of systemd's own): [`wait_for_desktop_provision`] for the scope.
    pub provision: Option<BoxFuture<'a, ()>>,
    pub home: PathBuf,
}

/// A running desktop: its display, and how to end it.
pub struct Desktop {
    pub display: String,
    pub xauthority: String,
    child: Option<tokio::process::Child>,
    pid: Option<u32>,
}

impl Desktop {
    /// Ends the session: its input is closed, and what is left after three seconds is killed, with its process group.
    pub async fn stop(&mut self) {
        let Some(mut child) = self.child.take() else { return };
        drop(child.stdin.take());
        let group = self.pid;
        let kill = async {
            tokio::time::sleep(Duration::from_secs(3)).await;
            kill_group(group);
        };
        tokio::select! {
            _ = child.wait() => {}
            () = kill => { let _ = child.wait().await; }
        }
    }
}

fn kill_group(pid: Option<u32>) {
    if let Some(pid) = pid.and_then(|pid| i32::try_from(pid).ok()) {
        // SAFETY: a signal to a process group made by this process (`process_group(0)` at spawn); no memory is touched.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
}

/// Starts the terminal host's private Linux desktop before the workspace and its tools inherit
/// `DISPLAY`. `env` is the host's own environment: when this answers a desktop, `DISPLAY`,
/// `XAUTHORITY` and `XDG_SESSION_TYPE` are set in it, and `PATH` has the desktop tools' folder.
pub async fn start_managed_desktop(setup: DesktopSetup<'_>, env: &mut BTreeMap<String, String>) -> Result<Option<Desktop>> {
    static GEOMETRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{3,4}x[0-9]{3,4}x24$").expect("a fixed pattern"));
    static READY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(:[0-9]+)\t(/[^\t\r\n]+)$").expect("a fixed pattern"));
    if std::env::consts::OS != "linux" || !wants_managed_desktop(env, setup.trial, &read_text) {
        return Ok(None);
    }
    // An explicit request for a private display must never fall back to a personal screen.
    for name in ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY"] {
        env.remove(name);
    }
    let home = env.get("HOME").filter(|home| !home.is_empty()).map_or(setup.home.clone(), PathBuf::from);
    let profile = home.join(".local/share/botkins-desktop-tools/bin");
    // An updated systemd service can start while the signed release's package setup is finishing.
    if let Some(wait) = setup.provision {
        wait.await;
    }
    let mut dirs = setup.dirs;
    if profile.exists() {
        dirs.insert(0, profile.clone());
        let path = [profile.to_string_lossy().into_owned(), env.get("PATH").cloned().unwrap_or_default()]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(":");
        env.insert("PATH".into(), path);
    }
    let needed = ["xvfb-run", "Xvfb", "xauth", "dbus-run-session", "openbox", "xdpyinfo", "xprop", "hsetroot", "xdotool"];
    let mut missing: Vec<&str> = needed.iter().copied().filter(|name| !setup.tools.find(name, &dirs)).collect();
    if !setup.tools.find("ffmpeg", &dirs) && !setup.tools.find("import", &dirs) {
        missing.push("ffmpeg or ImageMagick");
    }
    if !missing.is_empty() {
        (setup.note)(&format!("The private desktop needs {}. Install the Linux screen tools and restart Botkins.", missing.join(", ")));
        return Ok(None);
    }
    let own_home = setup.root.join("display").join("home");
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&own_home)?;
    let geometry = env.get("BOTKINS_DISPLAY_GEOMETRY").filter(|text| !text.is_empty()).cloned().unwrap_or_else(|| "1440x900x24".to_owned());
    if !GEOMETRY.is_match(&geometry) {
        return Err(Error::new("BOTKINS_DISPLAY_GEOMETRY must be WIDTHxHEIGHTx24."));
    }
    // Desktop apps get their own home and D-Bus session. A terminal can reach this exact workspace.
    // The private X cookie and every display socket stay local. xvfb-run chooses a free display.
    let lang = env.get("LANG").filter(|text| !text.is_empty()).cloned().unwrap_or_else(|| "C.UTF-8".to_owned());
    let extra = vec![
        ("HOME".to_owned(), own_home.to_string_lossy().into_owned()),
        ("LANG".to_owned(), lang),
        ("BOTKINS_DESKTOP_MANAGED".to_owned(), "1".to_owned()),
        ("BOTKINS_DATA_DIR".to_owned(), setup.root.to_string_lossy().into_owned()),
        ("BOTKINS_SOCKET".to_owned(), setup.socket.to_owned()),
    ];
    let mut command = tokio::process::Command::new("xvfb-run");
    command
        .args(["-a", "-s", &format!("-screen 0 {geometry} -nolisten tcp -noreset"), "dbus-run-session", "--"])
        .arg(setup.session)
        .env_clear()
        .envs(setup.tools.env(&dirs, &extra))
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(_) => {
            (setup.note)("The Botkins desktop could not start its private X display. Check the Xvfb and Openbox installation.");
            return Ok(None);
        }
    };
    let pid = child.id();
    let mut lines = child.stdout.take().map(|out| BufReader::new(out).lines());
    let first = async {
        match lines.as_mut() {
            Some(lines) => lines.next_line().await.ok().flatten().unwrap_or_default(),
            None => String::new(),
        }
    };
    // The first line, or the end of the session, or fifteen seconds.
    let ready = tokio::time::timeout(Duration::from_secs(15), first).await.unwrap_or_default();
    let mut desktop = Desktop { display: String::new(), xauthority: String::new(), child: Some(child), pid };
    let Some(found) = READY.captures(&ready) else {
        desktop.stop().await;
        (setup.note)("The Botkins desktop could not start its private X display. Check the Xvfb and Openbox installation.");
        return Ok(None);
    };
    desktop.display = found[1].to_owned();
    desktop.xauthority = found[2].to_owned();
    env.insert("DISPLAY".into(), desktop.display.clone());
    env.insert("XAUTHORITY".into(), desktop.xauthority.clone());
    env.insert("XDG_SESSION_TYPE".into(), "x11".into());
    // The rest of the session's output is read by nobody: its pipe is closed with it.
    drop(lines);
    Ok(Some(desktop))
}
