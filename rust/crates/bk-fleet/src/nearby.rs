//! Lets Botkins on a phone find this computer by itself on the local network, so nobody has to
//! type an address or a port. It follows `desktop/desktop/nearby.mjs`.
//!
//! While phone access is on, the computer announces a Bonjour service (mDNS and DNS-SD, the way
//! printers and AirPlay are found): type `_botkins._tcp`, the computer's name, the phone link's
//! port, and TXT `v=<link protocol>` and `id=<this computer's link id>`. It says nothing a phone on
//! the network couldn't already ask the link's own "hello" for, and it is not what lets a phone in:
//! that is still the pairing code.
//!
//! Two ways to announce, as in the JS:
//! * macOS: the system's own Bonjour, asked through its `dns-sd` tool, because macOS lets an app use
//!   the local network only once the person has allowed it, and only says "no" to an app that goes
//!   through the system ([`Launcher`] starts the tool; [`ShellLauncher`] is the real one).
//! * elsewhere: a responder ([`Responder`]). The JS uses a package for it; there is no such crate in
//!   this workspace yet, so the wirer gives one, or phone discovery is off on those systems.
//!
//! Everything here needs a tokio runtime (timers and the tool's output are read by tasks).

use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use bk_base::js;
use bk_base::json::{Map, Value, json};
use parking_lot::Mutex;
use regex::Regex;
use tokio::io::AsyncReadExt;
use tokio::time::Instant;

/// The Bonjour service type.
pub const SERVICE_TYPE: &str = "botkins";

/// How often a refused or failed announcement is tried again: allowing the local network in System
/// Settings takes effect without the app hearing of it.
const RETRY: Duration = Duration::from_secs(20);
/// How long a name is given to be accepted before another is tried.
const NAME_CHECK: Duration = Duration::from_secs(3);
/// How long a responder is given to say goodbye before it is let go anyway.
const GOODBYE: Duration = Duration::from_millis(1500);

/// The system's own name for this computer: on a Mac the one in Sharing ("Sam's MacBook Air"),
/// elsewhere the host name without its domain. A network's name for the computer (a tailnet's
/// "mac.tail1234.ts.net") is not what a person calls it.
///
/// `run(file, args)` is the system tool (it is only asked on macOS); `host()` the host name.
pub fn computer_name(platform: &str, run: &dyn Fn(&str, &[&str]) -> std::io::Result<String>, host: &dyn Fn() -> Option<String>) -> String {
    if platform == "macos" || platform == "darwin" {
        // No such name: the host name below.
        if let Ok(output) = run("/usr/sbin/scutil", &["--get", "ComputerName"]) {
            let name = js::trim(&output);
            if !name.is_empty() {
                return js::head(name, 60).to_owned();
            }
        }
    }
    let host = host().unwrap_or_default();
    let without_domain = host.split('.').next().unwrap_or_default();
    js::head(js::trim(without_domain), 60).to_owned()
}

/// This computer's name as it is, by the real tools of this system.
pub fn computer_name_here() -> String {
    let platform = if cfg!(target_os = "macos") { "macos" } else { "other" };
    computer_name(
        platform,
        &|file, args| {
            let mut child = std::process::Command::new(file).args(args).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
            let started = std::time::Instant::now();
            loop {
                if child.try_wait()?.is_some() {
                    break;
                }
                if started.elapsed() > Duration::from_secs(3) {
                    let _ = child.kill();
                    return Err(std::io::Error::other("timed out"));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let output = child.wait_with_output()?;
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        },
        &|| hostname::get().ok().map(|name| name.to_string_lossy().into_owned()),
    )
}

/// A name mDNS can carry as one label: no dots (they split labels), no control characters, at most 63
/// bytes of UTF-8.
pub fn service_name(name: &str) -> String {
    let mut cleaned = String::with_capacity(name.len());
    for c in name.chars() {
        if c <= '\u{1f}' || c == '\u{7f}' {
            continue;
        }
        cleaned.push(if c == '.' { ' ' } else { c });
    }
    // Each run of white space becomes one space.
    let mut collapsed = String::new();
    let mut in_space = false;
    for c in cleaned.chars() {
        if js::is_space(c) {
            if !in_space {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            in_space = false;
            collapsed.push(c);
        }
    }
    let mut text = js::trim(&collapsed).to_owned();
    while text.len() > 63 {
        text.pop();
    }
    let text = js::trim(&text);
    if text.is_empty() { "Botkins".to_owned() } else { text.to_owned() }
}

/// This computer's own `.local` name for the announcement, from its link id: letters, digits and dashes only.
pub fn host_label(id: &str) -> String {
    let kept: String = id.to_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).take(16).collect();
    format!("botkins-{}.local", if kept.is_empty() { "computer" } else { &kept })
}

/// One address of one network interface.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Interface {
    /// The address as text.
    pub address: String,
    /// Whether it is IPv4.
    pub ipv4: bool,
    /// Whether it is this computer's own (loopback).
    pub internal: bool,
}

/// The IPv4 addresses a phone could be given, as one string: when it changes, the announcement is made again.
pub fn address_key(interfaces: &[Interface]) -> String {
    let mut addresses: Vec<&str> = interfaces.iter().filter(|entry| !entry.internal && entry.ipv4).map(|entry| entry.address.as_str()).collect();
    addresses.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    addresses.join(",")
}

/// The network interfaces of this computer that carry something, as Node.js names them.
pub fn interfaces_here() -> Vec<Interface> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|interface| interface.is_oper_up())
        .map(|interface| Interface { address: interface.ip().to_string(), ipv4: interface.ip().is_ipv4(), internal: interface.is_loopback() })
        .collect()
}

/// What a responder is asked to announce.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceSpec {
    /// The shown name.
    pub name: String,
    /// The service type (`botkins`).
    pub kind: String,
    /// The port.
    pub port: u16,
    /// This computer's `.local` name.
    pub host: String,
    /// TXT records, in order.
    pub txt: Vec<(String, String)>,
    /// Never announce on IPv6.
    pub disable_ipv6: bool,
}

/// One announced service of a [`Responder`].
pub trait Service: Send + Sync {
    /// The name announced.
    fn name(&self) -> String;
    /// Whether the name was accepted. A responder drops a name that is taken without saying so.
    fn published(&self) -> bool;
    /// Says goodbye, so phones drop this computer from their list at once, then calls `done`.
    fn stop(&self, done: Box<dyn FnOnce() + Send>);
}

/// A Bonjour responder of this process.
pub trait Responder: Send + Sync {
    /// Starts announcing.
    fn publish(&self, spec: ServiceSpec) -> Result<Arc<dyn Service>, String>;
    /// Lets go of the sockets.
    fn destroy(&self);
}

/// Makes a responder; the argument is told of errors it finds later.
pub type CreateResponder = Arc<dyn Fn(Arc<dyn Fn(&str) + Send + Sync>) -> Result<Arc<dyn Responder>, String> + Send + Sync>;

/// What a started tool tells.
pub struct ProcessEvents {
    /// Text it wrote (standard output and error).
    pub output: Box<dyn Fn(&str) + Send + Sync>,
    /// It could not run.
    pub error: Box<dyn Fn(&str) + Send + Sync>,
    /// It ended.
    pub exit: Box<dyn Fn() + Send + Sync>,
}

/// A started tool.
pub trait Process: Send + Sync {
    /// Asks it to end.
    fn kill(&self);
}

/// Starts the system's tool.
pub trait Launcher: Send + Sync {
    /// Starts `file` with `args`.
    fn launch(&self, file: &str, args: &[String], events: ProcessEvents) -> Result<Arc<dyn Process>, String>;
}

/// The real tool starter.
pub struct ShellLauncher;

struct TokioProcess(Mutex<Option<tokio::sync::oneshot::Sender<()>>>);

impl Process for TokioProcess {
    fn kill(&self) {
        if let Some(stop) = self.0.lock().take() {
            let _ = stop.send(());
        }
    }
}

impl Launcher for ShellLauncher {
    fn launch(&self, file: &str, args: &[String], events: ProcessEvents) -> Result<Arc<dyn Process>, String> {
        let runtime = tokio::runtime::Handle::try_current().map_err(|error| error.to_string())?;
        let mut command = tokio::process::Command::new(file);
        // Its input stays open for as long as this process lives, so that a watcher beside the tool learns of the end.
        command.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let _guard = runtime.enter();
        let mut child = command.spawn().map_err(|error| error.to_string())?;
        let input = child.stdin.take();
        let events = Arc::new(events);
        for stream in [
            child.stdout.take().map(|out| Box::new(out) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
            child.stderr.take().map(|err| Box::new(err) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
        ]
        .into_iter()
        .flatten()
        {
            let events = events.clone();
            runtime.spawn(async move {
                let mut stream = stream;
                let mut buffer = [0u8; 4096];
                while let Ok(read) = stream.read(&mut buffer).await {
                    if read == 0 {
                        break;
                    }
                    (events.output)(&String::from_utf8_lossy(&buffer[..read]));
                }
            });
        }
        let (stop, stopped) = tokio::sync::oneshot::channel();
        runtime.spawn(async move {
            let _input = input;
            tokio::select! {
                status = child.wait() => {
                    if let Err(error) = status {
                        (events.error)(&error.to_string());
                    }
                }
                _ = stopped => end(&mut child).await,
            }
            (events.exit)();
        });
        Ok(Arc::new(TokioProcess(Mutex::new(Some(stop)))))
    }
}

/// Asks the shell around the tool to end, so that it ends the tool too. Killed outright, it would leave
/// the tool running, announcing a computer that may no longer answer. (A process that ends without asking
/// is seen to by the shell itself, which watches for that.)
async fn end(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // SAFETY: kill(2) takes plain integers, and the child is not collected yet, so the number is still its own.
        unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
        let _ = child.wait().await;
        return;
    }
    let _ = child.kill().await;
}

/// How the announcer is made.
#[derive(Clone)]
pub struct NearbyOptions {
    /// Makes the responder. Giving one also chooses the responder on macOS.
    pub create: Option<CreateResponder>,
    /// The network interfaces now.
    pub interfaces: Arc<dyn Fn() -> Vec<Interface> + Send + Sync>,
    /// Told when announcing can't start. The app works without it.
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    /// `macos` or anything else.
    pub platform: String,
    /// Starts the system's tool on macOS.
    pub launcher: Arc<dyn Launcher>,
    /// Called when the state changes, so a page that shows it can look again.
    pub changed: Arc<dyn Fn() + Send + Sync>,
}

impl Default for NearbyOptions {
    fn default() -> Self {
        Self {
            create: None,
            interfaces: Arc::new(interfaces_here),
            log: Arc::new(|line| tracing::debug!("{line}")),
            platform: if cfg!(target_os = "macos") { "macos".into() } else { "other".into() },
            launcher: Arc::new(ShellLauncher),
            changed: Arc::new(|| {}),
        }
    }
}

/// What to announce.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Announce {
    /// Whether phone access is on.
    pub on: bool,
    /// The computer's name.
    pub name: String,
    /// The phone link's port; 0 for none.
    pub port: u16,
    /// This computer's link id.
    pub id: String,
    /// The link protocol.
    pub protocol: u32,
}

impl Announce {
    /// An announcement with the protocol of the link (1).
    pub fn new(name: &str, port: u16, id: &str) -> Self {
        Self { on: true, name: name.into(), port, id: id.into(), protocol: 1 }
    }

    /// Nothing announced.
    pub fn off() -> Self {
        Self { on: false, name: String::new(), port: 0, id: String::new(), protocol: 1 }
    }
}

/// How far the announcement is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NearbyState {
    /// Nothing is announced.
    Off,
    /// Asked, not yet confirmed.
    Starting,
    /// Announced.
    On,
    /// macOS has not allowed Botkins to use the local network.
    Blocked,
    /// The announcement could not be made.
    Failed,
}

impl NearbyState {
    /// The word the page shows.
    pub fn word(self) -> &'static str {
        match self {
            NearbyState::Off => "off",
            NearbyState::Starting => "starting",
            NearbyState::On => "on",
            NearbyState::Blocked => "blocked",
            NearbyState::Failed => "failed",
        }
    }
}

/// The announcer of this computer: one of two ways, as chosen by the options.
pub struct Nearby(Mode);

enum Mode {
    Responder(ByResponder),
    System(BySystem),
}

impl Nearby {
    /// Makes the announcer. Nothing is announced until [`update`](Self::update).
    pub fn new(options: NearbyOptions) -> Self {
        if (options.platform == "macos" || options.platform == "darwin") && options.create.is_none() {
            return Nearby(Mode::System(BySystem::new(options)));
        }
        Nearby(Mode::Responder(ByResponder::new(options)))
    }

    /// Announces this computer, or stops when `on` is false. Call it as often as you like: it only
    /// announces again when the name, the port, the id or this computer's addresses changed.
    pub fn update(&self, announce: Announce) {
        match &self.0 {
            Mode::Responder(inner) => inner.update(announce),
            Mode::System(inner) => inner.update(announce),
        }
    }

    /// Announces again when this computer's addresses changed (a new network, waking from sleep).
    pub fn refresh(&self) {
        match &self.0 {
            Mode::Responder(inner) => inner.refresh(),
            Mode::System(inner) => inner.refresh(),
        }
    }

    /// Tries again at once, after the person was sent to System Settings. Only the system's way has it.
    pub fn retry(&self) {
        if let Mode::System(inner) = &self.0 {
            inner.retry();
        }
    }

    /// Ends the announcement; a later refresh does not bring it back.
    pub fn stop(&self) {
        match &self.0 {
            Mode::Responder(inner) => inner.stop(),
            Mode::System(inner) => inner.stop(),
        }
    }

    /// "on" once the announcement is out, "starting" until then, "off" when nothing is announced.
    pub fn state(&self) -> NearbyState {
        match &self.0 {
            Mode::Responder(inner) => inner.state(),
            Mode::System(inner) => inner.state(),
        }
    }

    /// What is announced now: `{ name, port, host?, txt, published }`, or nothing.
    pub fn announced(&self) -> Option<Value> {
        match &self.0 {
            Mode::Responder(inner) => inner.announced(),
            Mode::System(inner) => inner.announced(),
        }
    }
}

fn txt_value(txt: &[(String, String)]) -> Value {
    Value::Object(txt.iter().map(|(key, value)| (key.clone(), Value::String(value.clone()))).collect())
}

// ---- the responder's way ----

struct ResponderState {
    responder: Option<Arc<dyn Responder>>,
    service: Option<Arc<dyn Service>>,
    spec: Option<ServiceSpec>,
    told: String,
    wanted: Option<Announce>,
    attempt: usize,
    check: Option<tokio::task::JoinHandle<()>>,
    /// Which service the check belongs to.
    generation: u64,
}

struct ByResponder {
    options: NearbyOptions,
    state: Arc<Mutex<ResponderState>>,
}

impl ByResponder {
    fn new(options: NearbyOptions) -> Self {
        Self {
            options,
            state: Arc::new(Mutex::new(ResponderState {
                responder: None,
                service: None,
                spec: None,
                told: String::new(),
                wanted: None,
                attempt: 0,
                check: None,
                generation: 0,
            })),
        }
    }

    fn key(&self, announce: &Announce) -> String {
        json!([announce.name, announce.port, announce.id, announce.protocol, address_key(&(self.options.interfaces)())]).to_string()
    }

    fn stop_announcing(&self) {
        let (service, responder) = {
            let mut state = self.state.lock();
            if let Some(check) = state.check.take() {
                check.abort();
            }
            state.generation += 1;
            state.told.clear();
            state.spec = None;
            (state.service.take(), state.responder.take())
        };
        let Some(responder) = responder else { return };
        // Says goodbye, so phones drop this computer from their list at once, then lets go of the
        // socket; and once more after a moment in case the goodbye never comes back.
        let done = {
            let responder = responder.clone();
            Arc::new(move || responder.destroy())
        };
        match service {
            Some(service) => {
                let first = done.clone();
                service.stop(Box::new(move || first()));
            }
            None => done(),
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                tokio::time::sleep(GOODBYE).await;
                done();
            });
        }
    }

    fn start(&self) {
        let Some(wanted) = self.state.lock().wanted.clone() else { return };
        let attempt = self.state.lock().attempt;
        // A second computer with the same name would silence one of them, so a clash gets the id added.
        let shown = if attempt == 0 {
            service_name(&wanted.name)
        } else {
            service_name(&format!("{} {}", js::head(&service_name(&wanted.name), 40), js::head(&wanted.id, 4 + attempt)))
        };
        let log = self.options.log.clone();
        let Some(create) = self.options.create.clone() else {
            log("nearby: there is no responder on this system");
            return;
        };
        let report = {
            let log = log.clone();
            Arc::new(move |message: &str| log(&format!("nearby: {message}")))
        };
        let made = create(report.clone()).and_then(|responder| {
            let spec = ServiceSpec {
                name: shown,
                kind: SERVICE_TYPE.into(),
                port: wanted.port,
                host: host_label(&wanted.id),
                txt: vec![("v".into(), wanted.protocol.to_string()), ("id".into(), wanted.id.clone())],
                disable_ipv6: true,
            };
            responder.publish(spec.clone()).map(|service| (responder, service, spec))
        });
        match made {
            Ok((responder, service, spec)) => {
                let key = self.key(&wanted);
                let generation = {
                    let mut state = self.state.lock();
                    state.responder = Some(responder);
                    state.service = Some(service.clone());
                    state.spec = Some(spec);
                    state.told = key;
                    state.generation
                };
                // The package drops a name that is taken without saying so: look once it has had time to ask around.
                if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                    let (state, options) = (self.state.clone(), self.options.clone());
                    let handle = runtime.spawn(async move {
                        tokio::time::sleep(NAME_CHECK).await;
                        let again = ByResponder { options, state };
                        {
                            let mut held = again.state.lock();
                            if held.generation != generation || held.service.is_none() || service.published() || held.attempt >= 3 {
                                return;
                            }
                            held.attempt += 1;
                        }
                        again.stop_announcing();
                        again.start();
                    });
                    self.state.lock().check = Some(handle);
                }
            }
            Err(error) => {
                log(&format!("nearby: {error}"));
                self.stop_announcing();
            }
        }
    }

    fn update(&self, announce: Announce) {
        if !announce.on || announce.port == 0 || announce.id.is_empty() {
            self.state.lock().wanted = None;
            self.stop_announcing();
            return;
        }
        let key = self.key(&announce);
        {
            let mut state = self.state.lock();
            state.wanted = Some(announce);
            if state.responder.is_some() && state.told == key {
                return;
            }
            state.attempt = 0;
        }
        self.stop_announcing();
        self.start();
    }

    fn refresh(&self) {
        let wanted = self.state.lock().wanted.clone();
        if let Some(wanted) = wanted {
            self.update(wanted);
        }
    }

    fn stop(&self) {
        self.state.lock().wanted = None;
        self.stop_announcing();
    }

    fn state(&self) -> NearbyState {
        match &self.state.lock().service {
            None => NearbyState::Off,
            Some(service) if service.published() => NearbyState::On,
            Some(_) => NearbyState::Starting,
        }
    }

    fn announced(&self) -> Option<Value> {
        let state = self.state.lock();
        let (service, spec) = (state.service.as_ref()?, state.spec.as_ref()?);
        let mut out = Map::new();
        out.insert("name".into(), service.name().into());
        out.insert("port".into(), spec.port.into());
        out.insert("host".into(), spec.host.clone().into());
        out.insert("txt".into(), txt_value(&spec.txt));
        out.insert("published".into(), service.published().into());
        Some(Value::Object(out))
    }
}

// ---- the system's way (macOS) ----

struct SystemState {
    state: NearbyState,
    /// The tool running now, with the number of its start.
    child: Option<(u64, Arc<dyn Process>)>,
    starts: u64,
    wanted: Option<Announce>,
    told: String,
    tried: Option<Instant>,
}

struct BySystem {
    options: NearbyOptions,
    inner: Arc<Mutex<SystemState>>,
}

fn announce_key(announce: &Announce) -> String {
    json!([announce.name, announce.port, announce.id, announce.protocol]).to_string()
}

impl BySystem {
    fn new(options: NearbyOptions) -> Self {
        Self {
            options,
            inner: Arc::new(Mutex::new(SystemState { state: NearbyState::Off, child: None, starts: 0, wanted: None, told: String::new(), tried: None })),
        }
    }

    fn set(&self, next: NearbyState) {
        set_state(&self.inner, &self.options, next);
    }

    fn stop_tool(&self) {
        let old = self.inner.lock().child.take();
        if let Some((_, process)) = old {
            process.kill();
        }
        self.set(NearbyState::Off);
    }

    fn publish_tool(&self, name: &str, port: u16, txt: Vec<(String, String)>) {
        self.stop_tool();
        self.set(NearbyState::Starting);
        // A small shell around the tool ends it when Botkins is gone, however Botkins went, so a
        // computer that no longer answers is never left announced.
        let watch = r#""$@" & tool=$!; trap "kill $tool 2>/dev/null; exit 0" TERM INT; while kill -0 $PPID 2>/dev/null && kill -0 $tool 2>/dev/null; do sleep 2; done; kill $tool 2>/dev/null"#;
        let mut args: Vec<String> = ["-c", watch, "sh", "/usr/bin/dns-sd", "-R", name, &format!("_{SERVICE_TYPE}._tcp"), "local.", &port.to_string()]
            .iter()
            .map(|part| (*part).to_owned())
            .collect();
        args.extend(txt.iter().map(|(key, value)| format!("{key}={value}")));
        let start = {
            let mut held = self.inner.lock();
            held.starts += 1;
            held.starts
        };
        let denied = Regex::new(r"(?i)-65570|PolicyDenied").expect("a fixed pattern");
        let registered = Regex::new(r"(?i)registered and active").expect("a fixed pattern");
        let failed = Regex::new(r"(?i)failed|error").expect("a fixed pattern");
        let events = ProcessEvents {
            output: {
                let (inner, options) = (self.inner.clone(), self.options.clone());
                Box::new(move |text| {
                    let (mine, state) = {
                        let held = inner.lock();
                        (held.child.as_ref().is_some_and(|(number, _)| *number == start), held.state)
                    };
                    if !mine {
                        return;
                    }
                    // -65570 is the system's "policy denied": the person has not allowed the local network.
                    if denied.is_match(text) {
                        set_state(&inner, &options, NearbyState::Blocked);
                    } else if registered.is_match(text) {
                        set_state(&inner, &options, NearbyState::On);
                    } else if failed.is_match(text) && state != NearbyState::On {
                        set_state(&inner, &options, NearbyState::Failed);
                    }
                })
            },
            error: {
                let (inner, options) = (self.inner.clone(), self.options.clone());
                Box::new(move |message| {
                    (options.log)(&format!("nearby: {message}"));
                    if inner.lock().child.as_ref().is_some_and(|(number, _)| *number == start) {
                        set_state(&inner, &options, NearbyState::Failed);
                    }
                })
            },
            exit: {
                let (inner, options) = (self.inner.clone(), self.options.clone());
                Box::new(move || {
                    let state = {
                        let mut held = inner.lock();
                        if held.child.as_ref().is_none_or(|(number, _)| *number != start) {
                            return;
                        }
                        held.child = None;
                        held.state
                    };
                    // A tool that ends without having said why did not announce anything.
                    if state == NearbyState::On || state == NearbyState::Starting {
                        set_state(&inner, &options, NearbyState::Off);
                    }
                })
            },
        };
        match self.options.launcher.launch("/bin/sh", &args, events) {
            Ok(process) => {
                let mut held = self.inner.lock();
                // The tool may already have said it ended; then it is not kept.
                if held.starts == start {
                    held.child = Some((start, process));
                }
            }
            Err(error) => {
                (self.options.log)(&format!("nearby: {error}"));
                self.set(NearbyState::Failed);
            }
        }
    }

    fn publish(&self) {
        let wanted = {
            let mut held = self.inner.lock();
            let Some(wanted) = held.wanted.clone() else { return };
            held.told = announce_key(&wanted);
            held.tried = Some(Instant::now());
            wanted
        };
        self.publish_tool(&service_name(&wanted.name), wanted.port, vec![("v".into(), wanted.protocol.to_string()), ("id".into(), wanted.id.clone())]);
    }

    fn update(&self, announce: Announce) {
        if !announce.on || announce.port == 0 || announce.id.is_empty() {
            {
                let mut held = self.inner.lock();
                held.wanted = None;
                held.told.clear();
            }
            self.stop_tool();
            return;
        }
        {
            let mut held = self.inner.lock();
            let state = held.state;
            let same = held.told == announce_key(&announce);
            let recent = held.tried.is_some_and(|tried| tried.elapsed() < RETRY);
            held.wanted = Some(announce);
            // Announced, or on its way: nothing to do. Refused or failed: tried again now and then.
            if same && (state == NearbyState::On || state == NearbyState::Starting || recent) {
                return;
            }
        }
        self.publish();
    }

    fn refresh(&self) {
        let wanted = self.inner.lock().wanted.clone();
        if let Some(wanted) = wanted {
            self.update(wanted);
        }
    }

    fn retry(&self) {
        let (wanted, state) = {
            let held = self.inner.lock();
            (held.wanted.is_some(), held.state)
        };
        if wanted && state != NearbyState::On {
            self.publish();
        }
    }

    fn stop(&self) {
        {
            let mut held = self.inner.lock();
            held.wanted = None;
            held.told.clear();
        }
        self.stop_tool();
    }

    fn state(&self) -> NearbyState {
        self.inner.lock().state
    }

    fn announced(&self) -> Option<Value> {
        let held = self.inner.lock();
        let wanted = held.wanted.as_ref().filter(|_| held.state == NearbyState::On)?;
        Some(
            json!({ "name": service_name(&wanted.name), "port": wanted.port, "txt": { "v": wanted.protocol.to_string(), "id": wanted.id }, "published": true }),
        )
    }
}

/// Sets the state; the page is told once the lock is let go.
fn set_state(inner: &Arc<Mutex<SystemState>>, options: &NearbyOptions, next: NearbyState) {
    {
        let mut held = inner.lock();
        if held.state == next {
            return;
        }
        held.state = next;
    }
    (options.changed)();
}
