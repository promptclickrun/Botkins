//! The simulators of this computer: what they hold, the tools they run, the helper they install and
//! the hub they start. Follows `DeviceSimulators` of `simulators.mjs` up to `ensureHub`.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::Duration,
};

use bk_base::{Error, Json, Map, Result, Value, js, json, now_ms};
use bk_core::Workspace;
use parking_lot::Mutex;
use tokio::sync::watch;

use crate::{
    input::{TOOL_LICENSE, TOOL_VERSIONS},
    system::{Computers, Http, NativeLoader, Panes, Process, Programs, Run, SimHid, SimNative, SystemPrograms},
};

const ENV_PROBE_TTL_MS: i64 = 30_000;
const HUB_START_TIMEOUT: Duration = Duration::from_secs(15);
const PATH_EXTRA: &str = ":/opt/homebrew/bin:/usr/local/bin";

/// What this computer's environment says: where the Android SDK is, and the places a Mac keeps tools.
#[derive(Clone, Debug)]
pub struct Env {
    pub path: Option<String>,
    pub android_home: Option<String>,
    pub android_sdk_root: Option<String>,
    pub home: PathBuf,
    /// Where short-lived folders are made.
    pub tmp: PathBuf,
}

impl Env {
    pub fn system() -> Self {
        let var = |name: &str| std::env::var(name).ok();
        Self {
            path: var("PATH"),
            android_home: var("ANDROID_HOME"),
            android_sdk_root: var("ANDROID_SDK_ROOT"),
            home: std::env::home_dir().unwrap_or_default(),
            tmp: std::env::temp_dir(),
        }
    }

    /// The variables a tool of a Mac needs set (`macToolEnv`): the places Homebrew puts programs, after the usual path.
    pub fn mac_tool_env(&self) -> Vec<(String, String)> {
        let path = self.path.as_deref().filter(|path| !path.is_empty()).unwrap_or("/usr/bin:/bin");
        vec![("PATH".into(), format!("{path}{PATH_EXTRA}"))]
    }
}

/// What a `Simulators` is made of.
pub struct Options {
    /// "darwin", "linux" or "win32".
    pub platform: String,
    /// Where the optional hub and agent-device are installed.
    pub tools_root: PathBuf,
    /// The native touch helper a packaged Mac carries.
    pub bundled_touch: PathBuf,
    pub env: Env,
    pub programs: Arc<dyn Programs>,
    pub http: Arc<dyn Http>,
    pub native: Arc<dyn NativeLoader>,
    /// The owner's other computers, when there are any.
    pub computers: Option<Arc<dyn Computers>>,
    pub panes: Arc<dyn Panes>,
    /// What this computer is called when it is a node host.
    pub node_name: Arc<dyn Fn() -> Option<String> + Send + Sync>,
}

impl Options {
    /// The real programs and paths of this computer. `resources` is the folder that holds the packaged helper.
    pub fn system(data_dir: &Path, resources: &Path, panes: Arc<dyn Panes>) -> Self {
        let env = Env::system();
        // The native touch helper is for a Mac's iOS Simulators: a Node of this computer runs it, or the app does.
        #[cfg(target_os = "macos")]
        let native: Arc<dyn NativeLoader> = Arc::new(crate::node_helper::NodeLoader::new(
            env.mac_tool_env().pop().map(|(_, path)| path).unwrap_or_default(),
            std::env::var_os("BOTKINS_APP_NODE").map(PathBuf::from),
        ));
        #[cfg(not(target_os = "macos"))]
        let native: Arc<dyn NativeLoader> = Arc::new(crate::system::NoNative);
        Self {
            platform: bk_core::platform().into(),
            tools_root: data_dir.join("tools").join("simulators"),
            bundled_touch: crate::stage::bundled_helper(resources),
            env,
            programs: Arc::new(SystemPrograms),
            http: Arc::new(crate::system::LoopbackHttp),
            native,
            computers: None,
            panes,
            node_name: Arc::new(|| None),
        }
    }
}

/// A hub that runs.
#[derive(Clone)]
pub(crate) struct HubInfo {
    pub process: Arc<dyn Process>,
    pub token: String,
    pub base_url: String,
}

/// One start or install that several callers wait for.
pub(crate) struct Flight<T: Clone>(Mutex<Option<watch::Receiver<Option<T>>>>);

impl<T: Clone> Default for Flight<T> {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

impl<T: Clone> Flight<T> {
    pub fn active(&self) -> bool {
        self.0.lock().is_some()
    }

    /// Either the right to do the work, or a way to wait for who does it.
    pub fn begin(&self) -> std::result::Result<watch::Sender<Option<T>>, watch::Receiver<Option<T>>> {
        let mut held = self.0.lock();
        if let Some(receiver) = held.as_ref() {
            return Err(receiver.clone());
        }
        let (sender, receiver) = watch::channel(None);
        *held = Some(receiver);
        Ok(sender)
    }

    /// Ends the work for everyone waiting.
    pub fn finish(&self, sender: &watch::Sender<Option<T>>, value: T) {
        *self.0.lock() = None;
        sender.send_replace(Some(value));
    }

    /// Forgets who is working: the next caller starts anew.
    pub fn forget(&self) {
        *self.0.lock() = None;
    }

    pub async fn wait(mut receiver: watch::Receiver<Option<T>>) -> Option<T> {
        receiver.wait_for(Option::is_some).await.ok().and_then(|held| held.clone())
    }
}

/// What the tools of the platform can do here (`probeEnvironment`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Capabilities {
    pub ios: bool,
    pub android: bool,
    pub emulator: bool,
    pub ffmpeg: bool,
}

impl Capabilities {
    pub fn to_value(self) -> Value {
        json!({"ios": self.ios, "android": self.android, "emulator": self.emulator, "ffmpeg": self.ffmpeg})
    }
}

/// What is installed under the tools folder (`toolchainInfo`).
#[derive(Clone, Debug)]
pub struct Toolchain {
    pub installed: bool,
    pub native_touch: bool,
    pub installing: bool,
    pub root: PathBuf,
    pub hub_bin: Option<PathBuf>,
    pub agent_device_bin: Option<PathBuf>,
    pub installed_versions: Option<Value>,
    pub error: Option<String>,
}

impl Toolchain {
    pub fn to_value(&self) -> Value {
        let path = |path: &Option<PathBuf>| path.as_ref().map_or(Value::Null, |path| json!(path.to_string_lossy()));
        let mut pinned = Map::new();
        for (name, version) in TOOL_VERSIONS {
            pinned.insert(name.into(), json!(version));
        }
        let mut out = Map::new();
        out.insert("installed".into(), json!(self.installed));
        out.insert("nativeTouch".into(), json!(self.native_touch));
        out.insert("installing".into(), json!(self.installing));
        out.insert("root".into(), json!(self.root.to_string_lossy()));
        out.insert("hubBin".into(), path(&self.hub_bin));
        out.insert("agentDeviceBin".into(), path(&self.agent_device_bin));
        out.insert("pinned".into(), Value::Object(pinned));
        out.insert("installedVersions".into(), self.installed_versions.clone().unwrap_or(Value::Null));
        out.insert("license".into(), json!(TOOL_LICENSE));
        if let Some(error) = &self.error {
            out.insert("error".into(), json!(error));
        }
        Value::Object(out)
    }
}

/// What the simulators remember between calls. Never held across an `await`.
#[derive(Default)]
pub(crate) struct Inner {
    pub hub: Option<HubInfo>,
    pub last_install_error: String,
    pub native_error: String,
    pub env_cache: Option<(i64, Capabilities)>,
    pub hosts_cache: Option<(i64, Vec<Value>)>,
    pub device_hosts: HashMap<String, DeviceHost>,
    pub last_dimensions: HashMap<String, (f64, f64)>,
    pub android_motion: HashMap<String, Motion>,
    pub ios_points: HashMap<String, (f64, f64)>,
    pub touches: HashMap<String, Arc<crate::control::Contact>>,
    pub queues: HashMap<String, Arc<crate::control::QueueItem>>,
    /// `None` until the helper was looked for; then the helper, or nothing.
    pub native: Option<Option<Arc<dyn SimNative>>>,
    pub hids: HashMap<String, Arc<Hid>>,
}

/// A simulator's touch and keyboard, and which way it is turned.
pub(crate) struct Hid {
    pub hid: Arc<dyn SimHid>,
    pub orientation: Mutex<i64>,
}

/// Where a device was last seen.
#[derive(Clone, Debug)]
pub(crate) struct DeviceHost {
    pub host_id: String,
    pub host_name: String,
    pub platform: Option<String>,
    pub name: String,
    pub at: i64,
}

/// Whether an Android device takes touch events, and cancels them.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Motion {
    pub at: i64,
    pub supported: bool,
    pub cancel: bool,
}

/// The iOS Simulators and Android emulators of this computer, and the paired computers' ones.
pub struct Simulators {
    pub(crate) ws: Weak<Workspace>,
    pub(crate) options: Options,
    pub(crate) inner: Mutex<Inner>,
    pub(crate) installing: Flight<Result<Value>>,
    pub(crate) hub_starting: Flight<Result<Option<HubInfo>>>,
    /// One look for the native helper at a time.
    looking: tokio::sync::Mutex<()>,
}

impl Simulators {
    pub fn new(ws: &Arc<Workspace>, options: Options) -> Arc<Self> {
        Arc::new(Self {
            ws: Arc::downgrade(ws),
            options,
            inner: Mutex::new(Inner::default()),
            installing: Flight::default(),
            hub_starting: Flight::default(),
            looking: Default::default(),
        })
    }

    /// This computer's system: "darwin", "linux" or "win32".
    pub fn platform(&self) -> &str {
        &self.options.platform
    }

    pub(crate) fn workspace(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    pub(crate) fn is_mac(&self) -> bool {
        self.options.platform == "darwin"
    }

    fn setting(&self, key: &str) -> bool {
        self.ws.upgrade().is_some_and(|ws| ws.read().settings().yes(key))
    }

    /// Whether the person turned the simulators on.
    pub fn enabled(&self) -> bool {
        self.setting("deviceSimulators")
    }

    /// Whether a bot may use them too.
    pub fn agent_control_enabled(&self) -> bool {
        self.ws.upgrade().is_some_and(|ws| Self::agent_control_in(ws.read().settings()))
    }

    pub(crate) fn agent_control_in(settings: &Value) -> bool {
        settings.yes("deviceSimulators") && settings.yes("deviceSimulatorAgentControl")
    }

    pub(crate) async fn exec(&self, file: &str, args: &[&str], run: Run) -> crate::system::Output {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        self.options.programs.run(file, &args, &run).await
    }

    pub(crate) fn mac_env(&self) -> Vec<(String, String)> {
        self.options.env.mac_tool_env()
    }

    /// The `adb` or `emulator` program: the SDK's own, else whatever the path finds.
    pub(crate) fn android_binary(&self, name: &str) -> String {
        let win = self.options.platform == "win32";
        let ext = if win { ".exe" } else { "" };
        let env = &self.options.env;
        let sdk = [&env.android_home, &env.android_sdk_root]
            .into_iter()
            .flatten()
            .find(|sdk| !sdk.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| env.home.join(if self.is_mac() { "Library/Android/sdk" } else { "Android/Sdk" }));
        let own = if name == "adb" { sdk.join("platform-tools").join(format!("adb{ext}")) } else { sdk.join("emulator").join(format!("emulator{ext}")) };
        if own.exists() { own.to_string_lossy().into_owned() } else { format!("{name}{ext}") }
    }

    pub(crate) fn ffmpeg_binary(&self) -> String {
        if self.is_mac()
            && let Some(found) = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].into_iter().find(|candidate| Path::new(candidate).exists())
        {
            return found.into();
        }
        if self.options.platform == "win32" { "ffmpeg.exe".into() } else { "ffmpeg".into() }
    }

    /// The `agent-device` program under the tools folder, when it is installed.
    pub fn agent_device_bin(&self) -> Option<PathBuf> {
        let ext = if self.options.platform == "win32" { ".cmd" } else { "" };
        let bin = self.options.tools_root.join("node_modules").join(".bin").join(format!("agent-device{ext}"));
        bin.exists().then_some(bin)
    }

    /// What is installed under the tools folder.
    pub async fn toolchain(&self) -> Toolchain {
        let root = &self.options.tools_root;
        let bin = root.join("node_modules").join(".bin");
        let ext = if self.options.platform == "win32" { ".cmd" } else { "" };
        let hub_bin = bin.join(format!("expo-device-hub{ext}"));
        let agent_bin = self.agent_device_bin();
        let versions = root.join("versions.json");
        let installed_versions =
            if versions.exists() { std::fs::read_to_string(&versions).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) } else { None };
        let hub_installed = root.join("node_modules").join("expo-device-hub").join("package.json").exists() && hub_bin.exists();
        let agent_installed = agent_bin.is_some();
        let (last_error, installing) = (self.inner.lock().last_install_error.clone(), self.installing.active());
        Toolchain {
            installed: hub_installed && agent_installed,
            native_touch: self.is_mac() && self.enabled() && self.sim_native().await.is_some(),
            installing,
            root: root.clone(),
            hub_bin: hub_installed.then_some(hub_bin),
            agent_device_bin: agent_bin,
            installed_versions,
            error: (!last_error.is_empty()).then_some(last_error),
        }
    }

    /// What the platform tools can do, looked at again after thirty seconds or when asked to.
    pub async fn probe_environment(&self, force: bool) -> Capabilities {
        let now = now_ms();
        if !force && let Some((at, caps)) = self.inner.lock().env_cache.filter(|(at, _)| now - at < ENV_PROBE_TTL_MS) {
            let _ = at;
            return caps;
        }
        let (adb, emulator, ffmpeg) = (self.android_binary("adb"), self.android_binary("emulator"), self.ffmpeg_binary());
        let ios = async { if self.is_mac() { self.exec("xcrun", &["simctl", "help"], Run::within(4000)).await.code == 0 } else { false } };
        let (ios, adb, emulator, ffmpeg) = tokio::join!(
            ios,
            self.exec(&adb, &["version"], Run::within(4000)),
            self.exec(&emulator, &["-version"], Run::within(4000)),
            self.exec(&ffmpeg, &["-version"], Run::within(4000)),
        );
        let caps = Capabilities { ios, android: adb.code == 0, emulator: emulator.code == 0, ffmpeg: ffmpeg.code == 0 };
        self.inner.lock().env_cache = Some((now, caps));
        caps
    }

    /// The last capabilities that were probed, when there were any.
    pub fn known_capabilities(&self) -> Option<Capabilities> {
        self.inner.lock().env_cache.map(|(_, caps)| caps)
    }

    /// `simulators.status`.
    pub async fn status(&self, force: bool) -> Value {
        let capabilities = self.probe_environment(force).await;
        let toolchain = self.toolchain().await;
        let hub_running = self.hub_running();
        json!({
            "enabled": self.enabled(),
            "agentControl": self.agent_control_enabled(),
            "platform": self.options.platform,
            "capabilities": capabilities.to_value(),
            "toolchain": toolchain.to_value(),
            "hubRunning": hub_running,
        })
    }

    pub(crate) fn hub_running(&self) -> bool {
        self.inner.lock().hub.as_ref().is_some_and(|hub| !hub.process.ended() && !hub.process.exited())
    }

    /// Installs the pinned hub and agent-device under the tools folder, once at a time.
    pub async fn install_toolchain(self: &Arc<Self>) -> Result<Value> {
        let sender = match self.installing.begin() {
            Ok(sender) => sender,
            Err(waiting) => return Flight::wait(waiting).await.unwrap_or_else(|| Err(Error::new("The install ended without an answer."))),
        };
        self.inner.lock().last_install_error.clear();
        let me = self.clone();
        let work = tokio::spawn(async move {
            let result = me.install_steps().await;
            if let Err(error) = &result {
                me.inner.lock().last_install_error = error.message().to_owned();
            }
            let result = match result {
                Ok(()) => Ok(me.status(true).await),
                Err(error) => Err(error),
            };
            me.installing.finish(&sender, result.clone());
            result
        });
        work.await.unwrap_or_else(|_| Err(Error::system("the install ended without an answer")))
    }

    async fn install_steps(self: &Arc<Self>) -> Result<()> {
        let root = &self.options.tools_root;
        let parent = root.join("..");
        std::fs::create_dir_all(&parent)?;
        let stage = parent.join(format!(".simulators-stage-{}", &bk_base::uuid()[..8]));
        std::fs::create_dir_all(&stage)?;
        let result = self.install_into(&stage).await;
        if result.is_err() {
            let _ = std::fs::remove_dir_all(&stage);
        }
        result
    }

    async fn install_into(self: &Arc<Self>, stage: &Path) -> Result<()> {
        let root = &self.options.tools_root;
        std::fs::write(stage.join("package.json"), js::stringify_indented(&json!({"name": "botkins-simulators-toolchain", "private": true}), 2))?;
        let npm = if self.options.platform == "win32" { "npm.cmd" } else { "npm" };
        let specs: Vec<String> = TOOL_VERSIONS.iter().map(|(name, version)| format!("{name}@{version}")).collect();
        let mut args = vec!["install", "--no-audit", "--no-fund", "--omit=dev", "--prefix", stage.to_str().unwrap_or("")];
        args.extend(specs.iter().map(String::as_str));
        let mut run = Run::within(180_000);
        if self.is_mac() {
            run = run.with_env(self.mac_env());
        }
        let result = self.exec(npm, &args, run).await;
        if result.code != 0 {
            let detail = if result.missing {
                "npm was not found on this computer.".to_owned()
            } else {
                let text = if !result.stderr.is_empty() {
                    result.stderr.clone()
                } else if !result.stdout.is_empty() {
                    result.text()
                } else {
                    "npm install failed".into()
                };
                js::head(js::trim(&text), 400).to_owned()
            };
            return Err(Error::new(format!("Could not install simulator toolchain: {detail}")));
        }
        let mut versions = Map::new();
        for (name, version) in TOOL_VERSIONS {
            versions.insert(name.into(), json!(version));
        }
        versions.insert("installedAt".into(), json!(now_ms()));
        std::fs::write(stage.join("versions.json"), js::stringify_indented(&Value::Object(versions), 2))?;
        self.stop_hub().await;
        let backup = root.exists().then(|| PathBuf::from(format!("{}.old-{}", root.to_string_lossy(), &bk_base::uuid()[..6])));
        if let Some(backup) = &backup {
            std::fs::rename(root, backup)?;
        }
        match std::fs::rename(stage, root) {
            Ok(()) => {
                if let Some(backup) = &backup {
                    let _ = std::fs::remove_dir_all(backup);
                }
                Ok(())
            }
            Err(error) => {
                if let Some(backup) = &backup
                    && !root.exists()
                {
                    let _ = std::fs::rename(backup, root);
                }
                Err(error.into())
            }
        }
    }

    /// Lets go of every touch, and ends the hub.
    pub async fn stop_hub(self: &Arc<Self>) {
        self.release_touches(None).await;
        let hub = {
            let mut inner = self.inner.lock();
            self.hub_starting.forget();
            inner.native = None;
            inner.hids.clear();
            inner.hub.take()
        };
        if let Some(hub) = hub
            && !hub.process.ended()
        {
            hub.process.end();
        }
    }

    /// The same, when the person turns the simulators off or the host closes.
    pub async fn close(self: &Arc<Self>) {
        self.stop_hub().await;
    }

    /// Starts the loopback-only hub when it is installed and not running. Nothing when it isn't installed.
    pub(crate) async fn ensure_hub(self: &Arc<Self>) -> Result<Option<HubInfo>> {
        {
            let mut inner = self.inner.lock();
            if let Some(hub) = &inner.hub {
                if hub.process.exited() {
                    inner.hub = None;
                } else if !hub.process.ended() {
                    return Ok(Some(hub.clone()));
                }
            }
        }
        let sender = match self.hub_starting.begin() {
            Ok(sender) => sender,
            Err(waiting) => return Flight::wait(waiting).await.unwrap_or(Ok(None)),
        };
        let Some(bin) = self.toolchain().await.hub_bin else {
            self.hub_starting.finish(&sender, Ok(None));
            return Ok(None);
        };
        let me = self.clone();
        let work = tokio::spawn(async move {
            let result = me.start_hub(&bin).await;
            me.hub_starting.finish(&sender, result.clone());
            result
        });
        work.await.unwrap_or_else(|_| Err(Error::system("the hub start ended without an answer")))
    }

    async fn start_hub(self: &Arc<Self>, bin: &Path) -> Result<Option<HubInfo>> {
        let port = self.options.programs.free_port().await?;
        let token: String = bk_base::random_bytes::<32>().iter().map(|byte| format!("{byte:02x}")).collect();
        let base_url = format!("http://127.0.0.1:{port}");
        let mut env = if self.is_mac() { self.mac_env() } else { Vec::new() };
        env.extend([
            ("EXPO_DEVICE_HUB_TOKEN".to_owned(), token.clone()),
            ("DEVICE_HUB_TOKEN".to_owned(), token.clone()),
            ("HOST".to_owned(), "127.0.0.1".to_owned()),
            ("PORT".to_owned(), port.to_string()),
        ]);
        let args = ["--host".to_owned(), "127.0.0.1".to_owned(), "--port".to_owned(), port.to_string()];
        let process = match self.options.programs.spawn_hub(&bin.to_string_lossy(), &args, &env) {
            Ok(process) => process,
            Err(error) => {
                self.inner.lock().last_install_error = format!("Could not start the simulator hub: {}", error.message());
                return Ok(None);
            }
        };
        let deadline = tokio::time::Instant::now() + HUB_START_TIMEOUT;
        while tokio::time::Instant::now() < deadline && !process.exited() {
            let headers = [("authorization".to_owned(), format!("Bearer {token}"))];
            if let Ok(reply) = self.options.http.request("GET", &format!("{base_url}/api/devices"), &headers, None, Duration::from_millis(1500)).await
                && (reply.ok() || reply.status == 401)
            {
                let hub = HubInfo { process: process.clone(), token: token.clone(), base_url: base_url.clone() };
                self.inner.lock().hub = Some(hub.clone());
                return Ok(Some(hub));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        process.end();
        Ok(None)
    }

    /// A call to the hub, or nothing when it isn't installed.
    pub(crate) async fn hub_fetch(self: &Arc<Self>, path: &str, method: &str, body: Option<Value>, timeout: Duration) -> Result<Option<crate::system::Reply>> {
        let Some(hub) = self.ensure_hub().await? else { return Ok(None) };
        let mut headers = vec![("authorization".to_owned(), format!("Bearer {}", hub.token))];
        let body = body.map(|body| {
            headers.push(("content-type".to_owned(), "application/json".to_owned()));
            js::stringify(&body).into_bytes()
        });
        self.options.http.request(method, &format!("{}{path}", hub.base_url), &headers, body, timeout).await.map(Some)
    }

    /// The native touch helper, loaded once. Nothing where it cannot work.
    pub(crate) async fn sim_native(&self) -> Option<Arc<dyn SimNative>> {
        if let Some(known) = self.inner.lock().native.clone() {
            return known;
        }
        let _looking = self.looking.lock().await;
        if let Some(known) = self.inner.lock().native.clone() {
            return known;
        }
        let found = self.find_native().await;
        self.inner.lock().native = Some(found.clone());
        found
    }

    async fn find_native(&self) -> Option<Arc<dyn SimNative>> {
        if !self.is_mac() {
            return None;
        }
        let addon = self.options.tools_root.join("node_modules/expo-device-hub/vendor/serve-sim/dist").join(crate::stage::HELPER_FILE);
        for candidate in [self.options.bundled_touch.clone(), addon] {
            if !candidate.exists() {
                continue;
            }
            match self.options.native.load(&candidate).await {
                Ok(native) => {
                    self.inner.lock().native_error.clear();
                    return Some(native);
                }
                Err(failure) => {
                    let code = failure.code.filter(|code| !code.is_empty()).unwrap_or_else(|| "invalid helper".into());
                    self.inner.lock().native_error = format!("Simulator controls failed to load ({code}). Update Botkins on the Mac.");
                }
            }
        }
        None
    }

    pub(crate) fn computers(&self) -> Option<&Arc<dyn Computers>> {
        self.options.computers.as_ref()
    }

    pub(crate) fn peers_available(&self) -> bool {
        self.computers().is_some_and(|peers| peers.available())
    }
}
