//! What the computer is doing, and which processes are whose (`compute/system.mjs`).
//!
//! A process is known by its number and the moment it began, never by its number alone: a number
//! is reused. The table is read for accounting only; nothing here gives authority to signal a process.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::Duration,
};

use bk_base::{Map, Value, js, json};
use regex::Regex;
use tokio::process::Command;

fn linux() -> bool {
    cfg!(target_os = "linux")
}

fn windows() -> bool {
    cfg!(windows)
}

/// A file's text, trimmed; nothing when it can't be read.
fn read(path: impl AsRef<Path>) -> String {
    fs::read_to_string(path).map(|text| js::trim(&text).to_owned()).unwrap_or_default()
}

const CGROUPS: &str = "/sys/fs/cgroup";

/// This process's group in the cgroup hierarchy, or nothing.
fn location() -> Option<PathBuf> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| Regex::new(r"(?m)^0::(/.*)$").expect("a fixed pattern"));
    let text = read("/proc/self/cgroup");
    let path = pattern.captures(&text)?.get(1)?.as_str().to_owned();
    if path.contains("..") {
        return None;
    }
    // `path.join` of an absolute path would replace the root: the JavaScript joins them.
    Some(Path::new(CGROUPS).join(path.trim_start_matches('/')))
}

/// How many cores the commands may use: the ones this process may run on, cut by every CPU quota
/// of its cgroups (`"max 100000"` and the like say none).
pub fn effective(affinity: usize, quotas: &[String]) -> usize {
    let mut cores = affinity as f64;
    for max in quotas {
        let mut parts = js_split_space(max).into_iter().map(|part| js::parse_number(&part));
        let (quota, period) = (parts.next().unwrap_or(f64::NAN), parts.next().unwrap_or(f64::NAN));
        if quota > 0.0 && period > 0.0 {
            cores = cores.min(quota / period);
        }
    }
    cores.floor().max(1.0) as usize
}

/// `text.split(/\s+/)`.
fn js_split_space(text: &str) -> Vec<String> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| Regex::new(r"[\s\u{feff}]+").expect("a fixed pattern"));
    pattern.split(text).map(str::to_owned).collect()
}

/// What the computer has to spare right now.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Sample {
    pub cores: f64,
    /// How long the CPU has been waited for, in percent (Linux).
    pub pressure: Option<f64>,
    /// Processes that could run now (Linux).
    pub runnable: Option<f64>,
    /// The load average of the last minute.
    pub load1: Option<f64>,
    /// How late the host's own timers fire, in milliseconds.
    pub lag: Option<f64>,
}

impl Sample {
    /// As the window shows it (`metrics` of the resources page): a number the host couldn't read is null.
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("cores".into(), bk_base::json::number(self.cores));
        for (name, value) in [("pressure", self.pressure), ("runnable", self.runnable), ("load1", self.load1)] {
            map.insert(name.into(), value.map_or(Value::Null, bk_base::json::number));
        }
        if let Some(lag) = self.lag {
            map.insert("lag".into(), bk_base::json::number(lag));
        }
        Value::Object(map)
    }
}

/// Reads the computer's load (`load`).
pub fn load() -> Sample {
    let mut quotas = Vec::new();
    let mut pressure: Option<f64> = None;
    let dir = if linux() { location() } else { None };
    if linux() {
        let mut current = Some(dir.clone().unwrap_or_else(|| PathBuf::from(CGROUPS)));
        while let Some(at) = current {
            quotas.push(read(at.join("cpu.max")));
            current = if at == Path::new(CGROUPS) { None } else { at.parent().map(Path::to_path_buf) };
        }
        static PATTERN: OnceLock<Regex> = OnceLock::new();
        let pattern = PATTERN.get_or_init(|| Regex::new(r"(?m)^some avg10=([.0-9]+)").expect("a fixed pattern"));
        let paths = ["/proc/pressure/cpu".into()].into_iter().chain(dir.iter().map(|dir| dir.join("cpu.pressure").to_string_lossy().into_owned()));
        for path in paths {
            if let Some(avg) = pattern.captures(&read(path)).and_then(|found| found.get(1).map(|found| js::parse_number(found.as_str()))) {
                pressure = Some(pressure.unwrap_or(0.0).max(avg));
            }
        }
    }
    let runnable = if linux() {
        let text = read("/proc/loadavg");
        text.split(' ').nth(3).and_then(|part| part.split('/').next()).map(js::parse_number).filter(|number| number.is_finite())
    } else {
        None
    };
    let affinity = std::thread::available_parallelism().map_or(1, usize::from);
    Sample { cores: effective(affinity, &quotas) as f64, pressure, runnable, load1: if windows() { None } else { load_average() }, lag: None }
}

#[cfg(unix)]
fn load_average() -> Option<f64> {
    let mut averages = [0f64; 3];
    // SAFETY: `getloadavg` writes at most the three doubles of the array it is given.
    let read = unsafe { libc::getloadavg(averages.as_mut_ptr(), 3) };
    (read >= 1).then_some(averages[0])
}

#[cfg(not(unix))]
fn load_average() -> Option<f64> {
    None
}

/// What the computer lets Botkins weigh its commands by (`isolation`).
pub fn isolation(linux: bool, v2: bool, writable: bool) -> &'static str {
    if !linux {
        "Process supervision"
    } else if !v2 {
        "No cgroup v2"
    } else if !writable {
        "No writable delegation (check ProtectControlGroups)"
    } else {
        "Delegation available"
    }
}

/// What `gateway` found: how commands are weighed, and where their groups are made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Gateway {
    pub mode: String,
    pub exec: Option<PathBuf>,
}

fn can_write(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return false };
        // SAFETY: `access` reads the NUL-terminated path it is given and nothing else.
        unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        false
    }
}

/// Makes the weighted groups a delegated service subtree allows. Never loosens a unit's protections
/// or moves a sibling. A preconfigured gateway leaf also works with other services.
pub fn gateway() -> Gateway {
    let home = if linux() { location() } else { None };
    let base =
        home.as_ref().map(|home| if home.to_string_lossy().ends_with("/botkins-gateway") { home.parent().unwrap_or(home).to_path_buf() } else { home.clone() });
    let v2 = base.is_some();
    let mut writable = false;
    if let Some(base) = base.as_ref().filter(|base| base.as_path() != Path::new(CGROUPS)) {
        writable = [base.clone(), base.join("cgroup.procs"), base.join("cgroup.subtree_control")].iter().all(|path| can_write(path));
    }
    let fallback = isolation(linux(), v2, writable);
    let plain = |mode: &str| Gateway { mode: mode.to_owned(), exec: None };
    let (Some(base), Some(home)) = (base, home) else { return plain(fallback) };
    if !writable {
        return plain(fallback);
    }
    if !read(base.join("cgroup.controllers")).split(' ').any(|name| name == "cpu") {
        return plain("CPU controller unavailable in the delegated group");
    }
    let (gateway, exec) = (base.join("botkins-gateway"), base.join("botkins-exec"));
    let (mut made, mut moved, mut enabled) = (Vec::new(), false, false);
    let mut attempt = || -> std::io::Result<Option<Gateway>> {
        let own = home == base;
        if own && (!base.to_string_lossy().ends_with(".service") || read(base.join("cgroup.procs")) != std::process::id().to_string()) {
            return Ok(Some(plain("No exclusive delegated service")));
        }
        for path in [&gateway, &exec] {
            match fs::create_dir(path) {
                Ok(()) => made.push(path.clone()),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
        if own {
            fs::write(gateway.join("cgroup.procs"), std::process::id().to_string())?;
            moved = true;
        }
        if !read(base.join("cgroup.subtree_control")).split(' ').any(|name| name == "cpu") {
            fs::write(base.join("cgroup.subtree_control"), "+cpu")?;
            enabled = true;
        }
        fs::write(exec.join("cpu.weight"), "25")?;
        fs::write(gateway.join("cpu.weight"), "100")?;
        Ok(Some(Gateway { mode: "Weighted groups".into(), exec: Some(exec.clone()) }))
    };
    match attempt() {
        Ok(Some(done)) => done,
        Ok(None) | Err(_) => {
            let undone = (|| -> std::io::Result<()> {
                if enabled {
                    fs::write(base.join("cgroup.subtree_control"), "-cpu")?;
                }
                if moved {
                    fs::write(base.join("cgroup.procs"), std::process::id().to_string())?;
                }
                for path in &made {
                    fs::remove_dir(path)?;
                }
                Ok(())
            })();
            if undone.is_err() { plain("Partial delegation, check service groups") } else { plain(&format!("{fallback}, weights unavailable")) }
        }
    }
}

fn scope_id_ok(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-')
}

fn gateway_home() -> Option<PathBuf> {
    let home = if linux() { location()? } else { return None };
    home.to_string_lossy().ends_with("/botkins-gateway").then_some(home)
}

/// Moves the calling process into a group of its own, for a command to be weighed and ended as one.
/// Run by the new group leader before the command can fork; never for a number a caller supplied.
pub fn enter_scope(id: &str) -> bool {
    let Some(home) = gateway_home().filter(|_| scope_id_ok(id)) else { return false };
    let scope = home.parent().unwrap_or(&home).join("botkins-exec").join(id);
    if fs::create_dir(&scope).is_err() {
        return false;
    }
    if fs::write(scope.join("cgroup.procs"), std::process::id().to_string()).is_ok() {
        return true;
    }
    let _ = fs::remove_dir(&scope);
    false
}

/// Ends every process of the guard's own fresh group. A directory's name found on disk is never
/// authority to write `cgroup.kill`.
pub fn stop_scope(id: &str) {
    if let Some(dir) = if linux() { location() } else { None }
        && dir.to_string_lossy().ends_with(&format!("/botkins-exec/{id}"))
    {
        let _ = fs::write(dir.join("cgroup.kill"), "1");
    }
}

/// What a command's group has used.
#[derive(Clone, Debug, PartialEq)]
pub struct ScopeUsage {
    pub populated: bool,
    pub cpu_ms: f64,
    pub memory: f64,
}

/// Reads a command's group; with `clean`, takes it away once it is empty.
pub fn scope_usage(id: &str, clean: bool) -> Option<ScopeUsage> {
    let home = gateway_home().filter(|_| scope_id_ok(id))?;
    let dir = home.parent().unwrap_or(&home).join("botkins-exec").join(id);
    let events = read(dir.join("cgroup.events"));
    if events.is_empty() {
        return None;
    }
    static USAGE: OnceLock<Regex> = OnceLock::new();
    let usage = USAGE.get_or_init(|| Regex::new(r"usage_usec ([0-9]+)").expect("a fixed pattern"));
    let cpu_ms = usage.captures(&read(dir.join("cpu.stat"))).map_or(f64::NAN, |found| js::parse_number(&found[1]) / 1000.0);
    let memory = js::parse_number(&read(dir.join("memory.current")));
    let populated = events.contains("populated 1");
    if clean && !populated {
        let _ = fs::remove_dir(&dir);
    }
    Some(ScopeUsage { populated, cpu_ms, memory })
}

/// A process: its number, when it began, and what it has used.
#[derive(Clone, Debug, PartialEq)]
pub struct Proc {
    pub pid: i64,
    pub parent: i64,
    /// The process group; nothing on Windows.
    pub group: Option<i64>,
    /// When it began, as a text that is the same for the same process and differs for a reused number.
    pub birth: String,
    pub running: bool,
    pub cpu_ms: f64,
    pub memory: f64,
    /// Which numbers of a record that was not well formed could not be read (1 pid, 2 parent, 4 group), as JavaScript's NaN is.
    pub unread: u8,
}

impl Proc {
    /// As the JavaScript has it.
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        let unread = |bit: u8, value: i64| if self.unread & bit != 0 { Value::Null } else { json!(value) };
        map.insert("pid".into(), unread(1, self.pid));
        map.insert("parent".into(), unread(2, self.parent));
        if let Some(group) = self.group {
            map.insert("group".into(), unread(4, group));
        }
        map.insert("birth".into(), json!(self.birth));
        map.insert("running".into(), json!(self.running));
        map.insert("cpuMs".into(), bk_base::json::number(self.cpu_ms));
        map.insert("memory".into(), bk_base::json::number(self.memory));
        Value::Object(map)
    }
}

/// A process and when it began: what a recorded process is checked against.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    pub pid: i64,
    pub birth: String,
}

impl Identity {
    pub fn of(proc: &Proc) -> Self {
        Self { pid: proc.pid, birth: proc.birth.clone() }
    }

    /// `{ pid, birth }`.
    pub fn to_value(&self) -> Value {
        json!({"pid": self.pid, "birth": self.birth})
    }

    /// The identity a stored `{ pid, birth }` says.
    pub fn from_value(value: &Value) -> Option<Self> {
        let pid = value.get("pid").and_then(bk_base::json::whole)?;
        Some(Self { pid, birth: value.get("birth").and_then(Value::as_str).unwrap_or_default().to_owned() })
    }
}

/// Whether two records are the same process. A number alone never says so.
pub fn same_process(a: Option<&Identity>, b: Option<&Identity>) -> bool {
    matches!((a, b), (Some(a), Some(b)) if !a.birth.is_empty() && a.pid > 0 && a.pid == b.pid && a.birth == b.birth)
}

fn seconds(time: &str) -> f64 {
    let mut parts = time.split('-').rev();
    let clock = parts.next().unwrap_or_default();
    let days = parts.next().map_or(0.0, js::parse_number);
    let days = if days.is_nan() { 0.0 } else { days };
    days * 86400.0 + clock.split(':').fold(0.0, |sum, part| sum * 60.0 + js::parse_number(part))
}

/// A process from a line of `/proc/<pid>/stat`. Names can have spaces and closing parentheses:
/// everything up to the last one is dropped before the rest is read.
pub fn linux_record(stat: &str, boot: &str, ticks: f64, page_size: f64) -> Option<Proc> {
    let rest = match stat.rfind(')') {
        Some(at) => stat.get(at + 2..).unwrap_or_default(),
        None => stat.get(1..).unwrap_or_default(),
    };
    let fields: Vec<&str> = rest.split(' ').collect();
    let at = |index: usize| fields.get(index).copied().filter(|field| !field.is_empty());
    let (state, birth) = (at(0), at(19));
    at(21)?;
    if matches!(state, Some("Z" | "X")) {
        return None;
    }
    let number = |index: usize| js::parse_number(fields.get(index).copied().unwrap_or_default());
    let whole = |value: f64| if value.is_nan() { 0 } else { value as i64 };
    let (pid, parent, group) = (js::parse_number(stat.split(' ').next().unwrap_or_default()), number(1), number(2));
    let unread = u8::from(pid.is_nan()) | (u8::from(parent.is_nan()) << 1) | (u8::from(group.is_nan()) << 2);
    Some(Proc {
        unread,
        pid: whole(pid),
        parent: whole(parent),
        group: Some(whole(group)),
        birth: format!("{boot}/{}", birth.unwrap_or("undefined")),
        running: state == Some("R"),
        cpu_ms: (number(11) + number(12)) * 1000.0 / ticks,
        memory: number(21) * page_size,
    })
}

fn boot() -> &'static str {
    static BOOT: OnceLock<String> = OnceLock::new();
    BOOT.get_or_init(|| if linux() { read("/proc/sys/kernel/random/boot_id") } else { String::new() })
}

async fn unit(name: &str, fallback: f64) -> f64 {
    let run = Command::new("/usr/bin/getconf").arg(name).kill_on_drop(true).output();
    match tokio::time::timeout(Duration::from_millis(500), run).await {
        Ok(Ok(output)) if output.status.success() => {
            let number = js::parse_number(&String::from_utf8_lossy(&output.stdout));
            if number.is_finite() && number != 0.0 { number } else { fallback }
        }
        _ => fallback,
    }
}

async fn units() -> (f64, f64) {
    static UNITS: tokio::sync::OnceCell<(f64, f64)> = tokio::sync::OnceCell::const_new();
    *UNITS.get_or_init(|| async { (unit("CLK_TCK", 100.0).await, unit("PAGESIZE", 4096.0).await) }).await
}

/// Linux has /proc even in a container without procps.
async fn linux_processes(pid: Option<i64>) -> Vec<Proc> {
    let (ticks, page) = units().await;
    tokio::task::spawn_blocking(move || {
        let ids: Vec<String> = match pid {
            Some(pid) => vec![pid.to_string()],
            None => fs::read_dir("/proc")
                .map(|entries| {
                    entries
                        .flatten()
                        .map(|entry| entry.file_name().to_string_lossy().into_owned())
                        .filter(|name| name.bytes().all(|byte| byte.is_ascii_digit()) && !name.is_empty())
                        .collect()
                })
                .unwrap_or_default(),
        };
        ids.iter().filter_map(|id| fs::read_to_string(format!("/proc/{id}/stat")).ok().and_then(|stat| linux_record(&stat, boot(), ticks, page))).collect()
    })
    .await
    .unwrap_or_default()
}

#[cfg(target_os = "macos")]
mod darwin;

/// Keeps the program from opening a console window of its own.
#[cfg(windows)]
fn hide_window(command: &mut Command) {
    command.creation_flags(0x0800_0000);
}

#[cfg(not(windows))]
fn hide_window(_: &mut Command) {}

/// The process table: no command columns. Birth is evidence for accounting only, never authority to kill.
pub async fn processes(pid: Option<i64>) -> std::io::Result<Vec<Proc>> {
    if linux() {
        return Ok(linux_processes(pid).await);
    }
    if windows() {
        let script = "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks) $($_.KernelModeTime) $($_.UserModeTime) $($_.WorkingSetSize)\" }";
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let exe = Path::new(&root).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
        let mut command = Command::new(exe);
        command.args(["-NoProfile", "-NonInteractive", "-Command", script]).kill_on_drop(true);
        hide_window(&mut command);
        let output =
            tokio::time::timeout(Duration::from_secs(4), command.output()).await.map_err(|_| std::io::Error::other("the process list timed out"))??;
        if !output.status.success() {
            return Err(std::io::Error::other("the process list failed"));
        }
        let text = String::from_utf8_lossy(&output.stdout);
        return Ok(text
            .trim()
            .lines()
            .map(|line| {
                let mut parts = line.split(' ');
                let mut next = || parts.next().unwrap_or_default();
                let (pid, parent, birth, kernel, user, rss) = (next(), next(), next().to_owned(), next(), next(), next());
                Proc {
                    unread: 0,
                    pid: js::parse_number(pid) as i64,
                    parent: js::parse_number(parent) as i64,
                    group: None,
                    birth,
                    running: false,
                    cpu_ms: (js::parse_number(kernel) + js::parse_number(user)) / 10000.0,
                    memory: js::parse_number(rss),
                }
            })
            .collect());
    }
    let mut command = Command::new("/bin/ps");
    match pid {
        Some(pid) => command.args(["-p", &pid.to_string()]),
        None => command.arg("-A"),
    };
    // `lstart` is a local time, and it says which process one is. Whoever asks, it has to be the computer's own zone and
    // not one from their environment (`TZ`): the guard of a command has no environment, its supervisor has the host's.
    command.args(["-o", "pid=,ppid=,pgid=,lstart=,state=,time=,rss="]).env_clear().env("LC_ALL", "C").kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(3), command.output()).await.map_err(|_| std::io::Error::other("the process list timed out"))?;
    // macOS refuses to execute the privileged ps binary in a sandbox. Ask the kernel
    // for the same accounting fields directly, still requiring an observed process group.
    #[cfg(target_os = "macos")]
    if matches!(&output, Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied) {
        return tokio::task::spawn_blocking(move || darwin::processes(pid)).await?;
    }
    let output = output?;
    if !output.status.success() && pid.is_none() {
        return Err(std::io::Error::other("the process list failed"));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim()
        .split('\n')
        .filter_map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            let get = |index: usize| parts.get(index).copied();
            let (pid, parent, group, state, cpu, rss) = (get(0)?, get(1), get(2), get(8)?, get(9)?, get(10)?);
            let number = js::parse_number(pid);
            if number == 0.0 || number.is_nan() || state.starts_with('Z') {
                return None;
            }
            let rss = js::parse_number(rss);
            Some(Proc {
                unread: 0,
                pid: number as i64,
                parent: parent.map_or(0, |parent| js::parse_number(parent) as i64),
                group: group.map(|group| js::parse_number(group) as i64),
                birth: [get(3), get(4), get(5), get(6), get(7)].map(Option::unwrap_or_default).join(" "),
                running: state.starts_with('R'),
                cpu_ms: seconds(cpu) * 1000.0,
                memory: rss * 1024.0,
            })
        })
        .collect())
}

/// This process or another, by its number and birth.
pub async fn identity(pid: Option<i64>) -> Option<Identity> {
    let pid = pid.unwrap_or_else(|| i64::from(std::process::id()));
    if linux() {
        let stat = read(format!("/proc/{pid}/stat"));
        let row = linux_record(&stat, boot(), 100.0, 4096.0).filter(|_| !stat.is_empty())?;
        return Some(Identity { pid, birth: row.birth });
    }
    let rows = processes(Some(pid)).await.ok()?;
    rows.iter().find(|row| row.pid == pid).map(|row| Identity { pid, birth: row.birth.clone() })
}

/// The processes of `rows` that descend from the leader or from a process seen earlier.
pub fn tree<'a>(rows: &'a [Proc], leader: &Identity, prior: &[Proc]) -> Vec<&'a Proc> {
    let known = |row: &Proc| {
        same_process(Some(leader), Some(&Identity::of(row))) || prior.iter().any(|old| same_process(Some(&Identity::of(old)), Some(&Identity::of(row))))
    };
    let mut owned: std::collections::HashSet<i64> = rows.iter().filter(|row| known(row)).map(|row| row.pid).collect();
    let mut size = usize::MAX;
    while size != owned.len() {
        size = owned.len();
        for row in rows {
            if owned.contains(&row.parent) {
                owned.insert(row.pid);
            }
        }
    }
    rows.iter().filter(|row| owned.contains(&row.pid)).collect()
}
