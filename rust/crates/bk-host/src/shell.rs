//! The desktop app around the host, as the workspace uses it: the [`Host`] with a window, the
//! system's key store, and the pictures of the screen. `bk_proto::shell` has what goes over the
//! connection.
//!
//! The shell is there before the workspace opens its data, and it may go and come again: what is
//! asked of it meanwhile is refused with one sentence.
//!
//! Follows desktop/desktop/host/electron.mjs, and `show` of desktop/desktop/notify.mjs.

use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, json, json::truthy};
use bk_care::{
    platform::{MacProblem, RealFiles, diagnose_mac_install, mac_install_failure},
    release::{Release, latest_release},
    schedule::Power,
    updates::{InstallError, Kind, Restart, UpdateOptions, Updater},
    web::Net,
};
use bk_core::{BoxFuture, Host, Workspace};
use bk_core::{Call, Caller};
use bk_credentials::{keystore::KeyStore, secret::Secret};
use bk_ipc::{Answer, BoxFuture as Soon, Handler, Incoming, Peer, RpcError, reply};
use bk_proto::shell::{self, Attach, Facts, Seen};
use bk_screen::{Features, ShellCapture, ShellLink};
use bytes::Bytes;
use parking_lot::Mutex;
use serde::de::DeserializeOwned;
use serde_json::value::RawValue;
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

use crate::hub::Serves;

/// Events that wait to be sent. More are dropped: a shell that is this far behind is stuck.
const WAITING: usize = 1024;
/// Notifications whose click is still known.
const NOTIFICATIONS: usize = 64;

/// What answers the calls of the app's windows, and makes what they show.
pub trait Windows: Send + Sync {
    fn request(self: Arc<Self>, method: String, params: Value, cancel: CancellationToken) -> BoxFuture<Result<(Value, Bytes)>>;
    /// How the windows stand, whenever that changes.
    fn seen(&self, seen: Seen);
    /// The chat that the main window shows.
    fn viewing(&self) -> Option<String>;
    fn facts(&self) -> Facts;
    /// Sends what the windows show for as long as it is let run.
    fn run(self: Arc<Self>, to: Arc<Shell>) -> BoxFuture<()>;
}

/// The connection with the shell.
#[derive(Clone)]
struct Attached {
    number: u64,
    peer: Peer,
}

/// The shell, there or not.
pub struct Shell {
    /// Who said hello last. It is attached once it said what it is.
    came: watch::Sender<Option<Attached>>,
    attached: watch::Sender<Option<Attached>>,
    told: Mutex<Attach>,
    seen: Mutex<Seen>,
    battery: Mutex<Option<bool>>,
    notifications: Mutex<VecDeque<(String, Value)>>,
    count: AtomicU64,
    events: mpsc::Sender<(&'static str, Value)>,
    /// The workspace is open, or why it can't be.
    open: watch::Sender<Option<std::result::Result<(), String>>>,
    ws: OnceLock<Weak<Workspace>>,
    windows: OnceLock<Weak<dyn Windows>>,
    woke: Mutex<Vec<Box<dyn Fn() + Send + Sync>>>,
    measured: OnceLock<Measures>,
}

/// Hears of what only the app can see: its name, and its fields.
type Measures = Box<dyn Fn(&str, Value) + Send + Sync>;

fn gone() -> Error {
    Error::coded("HOST_UNAVAILABLE", "The Botkins window isn't there now. Try again in a moment.")
}

fn refused(error: RpcError) -> Error {
    match error.code.as_deref() {
        Some("DISCONNECTED") => gone(),
        Some(code) => Error::coded(code, error.message),
        None => Error::new(error.message),
    }
}

impl Shell {
    pub fn new() -> Arc<Self> {
        let (events, waiting) = mpsc::channel(WAITING);
        let shell = Arc::new(Self {
            came: watch::Sender::new(None),
            attached: watch::Sender::new(None),
            told: Mutex::default(),
            seen: Mutex::default(),
            battery: Mutex::default(),
            notifications: Mutex::default(),
            count: AtomicU64::new(1),
            events,
            open: watch::Sender::new(None),
            ws: OnceLock::new(),
            windows: OnceLock::new(),
            woke: Mutex::default(),
            measured: OnceLock::new(),
        });
        tokio::spawn(send_events(Arc::downgrade(&shell), waiting));
        shell
    }

    /// Waits until the shell said what it is, for the first time.
    pub async fn arrival(&self) -> Attach {
        let _ = self.attached.subscribe().wait_for(Option::is_some).await;
        self.told()
    }

    pub fn told(&self) -> Attach {
        self.told.lock().clone()
    }

    pub fn seen(&self) -> Seen {
        *self.seen.lock()
    }

    /// The workspace is open: its windows can be answered from now on.
    pub fn opened(&self, ws: &Arc<Workspace>, windows: &Arc<dyn Windows>) {
        let _ = self.ws.set(Arc::downgrade(ws));
        let _ = self.windows.set(Arc::downgrade(windows));
        self.open.send_replace(Some(Ok(())));
    }

    /// The workspace can't be opened: the app says why.
    pub fn failed(&self, why: &str) {
        self.open.send_replace(Some(Err(why.to_owned())));
    }

    /// Told when the computer woke from its sleep.
    pub fn on_wake(&self, hear: impl Fn() + Send + Sync + 'static) {
        self.woke.lock().push(Box::new(hear));
    }

    /// Told of a crash or a hang of a page, and how long the start took.
    pub fn on_measured(&self, hear: impl Fn(&str, Value) + Send + Sync + 'static) {
        let _ = self.measured.set(Box::new(hear));
    }

    fn windows(&self) -> Option<Arc<dyn Windows>> {
        self.windows.get()?.upgrade()
    }

    fn peer(&self) -> Result<Peer> {
        self.attached.borrow().as_ref().filter(|attached| !attached.peer.is_closed()).map(|attached| attached.peer.clone()).ok_or_else(gone)
    }

    /// Asks the shell something, and waits for its answer. Stops asking when this is dropped.
    pub async fn ask<T: DeserializeOwned>(&self, method: &str, params: Value) -> Result<T> {
        self.peer()?.request(method, &params).await.map_err(refused)
    }

    async fn ask_bytes(&self, method: &str, params: Value) -> Result<Vec<u8>> {
        let (_, bytes) = self.peer()?.request_bytes::<_, Value>(method, &params, Bytes::new()).await.map_err(refused)?;
        Ok(bytes.to_vec())
    }

    /// [`Shell::ask`] for who can't wait in a task. It holds a thread, so only what is answered at
    /// once is asked like this, and never with the state held. Whoever needs what its caller holds
    /// waits with it, and that can be every thread that works and what the window told before: the
    /// answer comes in on the hub's own thread, ahead of that ([`crate::hub::thread`]).
    fn ask_now<T: DeserializeOwned + Send>(&self, method: &str, params: Value) -> Result<T> {
        let runtime = tokio::runtime::Handle::current();
        let peer = self.peer()?;
        tokio::task::block_in_place(|| runtime.block_on(peer.request_now(method, &params))).map_err(refused)
    }

    /// Tells the shell something, behind what it was told before. False when nobody is there.
    pub fn tell(&self, event: &'static str, params: Value) -> bool {
        if self.peer().is_err() {
            return false;
        }
        match self.events.try_send((event, params)) {
            Ok(()) => true,
            Err(_) => {
                tracing::warn!("the window doesn't take what it is told: {event} was dropped");
                false
            }
        }
    }

    /// Sends a request whose answer matters only when it is a refusal, for the log.
    fn ask_later(self: &Arc<Self>, method: &'static str, params: Value) {
        let shell = self.clone();
        tokio::spawn(async move {
            if let Err(error) = shell.ask::<Value>(method, params).await {
                tracing::warn!("{method}: {error}");
            }
        });
    }

    /// The state's next step, for who makes what the windows show. Refused with the code
    /// `shell::BASE_GONE` when the shell doesn't hold what it builds on.
    pub async fn state(&self, patch: &shell::Patch) -> Result<()> {
        self.peer()?.request::<_, Value>(shell::STATE, patch).await.map(drop).map_err(refused)
    }

    /// A step of what lives, behind the state it builds on.
    pub async fn hot(&self, message: &Value) -> Result<()> {
        self.peer()?.event(shell::HOT, message).await.map_err(refused)
    }

    /// What the shell needs to know for its own part. On its way when this returns, so ahead of the
    /// answer of a call that changed it.
    pub async fn facts(&self, facts: &Facts) {
        let Ok(peer) = self.peer() else { return };
        if let Err(error) = peer.event(shell::FACTS, facts).await {
            tracing::debug!("the window wasn't told of a setting: {error}");
        }
    }

    /// The person did something with a notification.
    fn notified(self: &Arc<Self>, id: &str, did: &str, action: Option<usize>) {
        let note = {
            let mut kept = self.notifications.lock();
            kept.iter().position(|(known, _)| known == id).and_then(|at| kept.remove(at)).map(|(_, note)| note)
        };
        let Some(note) = note else { return };
        let show = |chat: &Value, request: &Value| self.tell(shell::SHOW, json!({"chat": chat, "request": request}));
        match did {
            "click" => {
                let opens = note.at("opens");
                if truthy(opens.at("chatId")) {
                    show(opens.at("chatId"), opens.at("requestId"));
                } else if truthy(opens.at("settings")) {
                    self.tell(shell::SHOW, json!({"settings": opens.at("settings")}));
                } else if truthy(opens.at("item")) {
                    self.tell(shell::SHOW, json!({"item": opens.at("item")}));
                } else if let Some(version) = opens.text("update").map(str::to_owned) {
                    let shell = self.clone();
                    tokio::spawn(async move { shell.offer_update(&version).await });
                }
            }
            "action" => {
                let Some(chosen) = action.and_then(|at| note.list("actions").get(at)).and_then(|action| action.text("action")).map(str::to_owned) else {
                    return;
                };
                let (Some(ws), shell) = (self.ws.get().and_then(Weak::upgrade), self.clone()) else { return };
                let alert = note.at("alert").clone();
                tokio::spawn(async move {
                    let args = vec![alert.at("botId").clone(), alert.at("runId").clone(), json!(chosen)].into();
                    let call = Call { ws: ws.clone(), method: "proactiveAct".into(), args, caller: Caller::local(), cancel: CancellationToken::new() };
                    match ws.call(call).await {
                        Ok(done) if chosen == "take" && truthy(done.at("chatId")) => {
                            shell.tell(shell::SHOW, json!({"chat": done.at("chatId")}));
                        }
                        Ok(_) => {}
                        Err(error) => tracing::warn!("Notification: {error}"),
                    }
                });
            }
            _ => {}
        }
    }

    /// The person clicked on the news of a release: they are asked whether to install it, or to look
    /// at it when this copy can't replace itself.
    async fn offer_update(self: Arc<Self>, version: &str) {
        self.tell(shell::SHOW, json!({}));
        let Some(ws) = self.ws.get().and_then(Weak::upgrade) else { return };
        let ask = |method: &str| {
            let call = Call { ws: ws.clone(), method: method.into(), args: Vec::new().into(), caller: Caller::local(), cancel: CancellationToken::new() };
            let ws = ws.clone();
            async move { ws.call(call).await }
        };
        let installs = ask("appUpdateStatus").await.is_ok_and(|status| status.yes("canInstall"));
        let (detail, button) = if installs {
            ("Download the update and restart Botkins. Active chats resume after restart.", "Update and restart")
        } else {
            ("View the release and its downloads on GitHub.", "Open release")
        };
        let options = json!({"message": format!("Botkins {version} is available."), "detail": detail, "buttons": [button, "Later"], "cancelId": 1});
        let answer: Result<Value> = self.ask(shell::ASK, json!({"options": options})).await;
        if answer.ok().and_then(|answer| answer.whole("button")) != Some(0) {
            return;
        }
        if let Err(error) = ask(if installs { "installAppUpdate" } else { "openAppRelease" }).await {
            self.tell(shell::ERROR, json!({"title": "Botkins update", "text": error.shown()}));
        }
    }

    async fn attach(self: Arc<Self>, number: u64, told: Attach) -> std::result::Result<Facts, RpcError> {
        let came = {
            let mut came = self.came.subscribe();
            let own = came.wait_for(|came| came.as_ref().is_some_and(|came| came.number >= number)).await.map_err(|_| RpcError::disconnected())?;
            own.clone().filter(|came| came.number == number).ok_or_else(RpcError::disconnected)?
        };
        *self.seen.lock() = told.window;
        *self.battery.lock() = told.on_battery;
        *self.told.lock() = told;
        let peer = came.peer.clone();
        self.attached.send_replace(Some(came));
        // The workspace may still be opening: it asks for its keys now.
        let open = self.open.subscribe().wait_for(Option::is_some).await.ok().and_then(|open| open.clone());
        if let Some(Err(why)) = open {
            return Err(RpcError::coded("CANT_OPEN", why));
        }
        let windows = self.windows().ok_or_else(RpcError::disconnected)?;
        windows.seen(self.seen());
        let facts = windows.facts();
        let shell = self.clone();
        tokio::spawn(async move {
            tokio::select! {
                () = peer.closed() => {}
                () = windows.run(shell) => {}
            }
        });
        Ok(facts)
    }
}

/// Sends events one behind the other. What nobody is there for is let go.
async fn send_events(shell: Weak<Shell>, mut waiting: mpsc::Receiver<(&'static str, Value)>) {
    while let Some((event, params)) = waiting.recv().await {
        let Some(peer) = shell.upgrade().and_then(|shell| shell.peer().ok()) else { continue };
        if let Err(error) = peer.event(event, &params).await {
            tracing::debug!("{event}: {error}");
        }
    }
}

/// The connection of a shell with the hub.
pub struct ForShell(pub Arc<Shell>, pub CancellationToken);

impl Serves for ForShell {
    fn handler(&self, number: u64) -> Arc<dyn Handler> {
        Arc::new(FromShell { shell: self.0.clone(), number, stop: self.1.clone() })
    }

    fn arrived(&self, peer: Peer, number: u64) -> Soon<()> {
        let shell = self.0.clone();
        Box::pin(async move {
            shell.came.send_if_modified(|came| {
                let newer = came.as_ref().is_none_or(|came| came.number < number);
                if newer {
                    *came = Some(Attached { number, peer: peer.clone() });
                }
                newer
            });
            peer.closed().await;
            let detached = shell.attached.send_if_modified(|attached| {
                let own = attached.as_ref().is_some_and(|attached| attached.number == number);
                if own {
                    *attached = None;
                }
                own
            });
            if detached
                && let Some(ws) = shell.ws.get().and_then(Weak::upgrade)
                && let Some(device) = ws.services.get::<crate::local_device::LocalDevice>()
            {
                device.stop();
            }
        })
    }
}

/// What the shell sends.
struct FromShell {
    shell: Arc<Shell>,
    number: u64,
    stop: CancellationToken,
}

impl Handler for FromShell {
    fn request(&self, call: Incoming, cancel: CancellationToken) -> Soon<std::result::Result<Box<RawValue>, RpcError>> {
        let answer = self.answer(call, cancel);
        Box::pin(async move { answer.await.map(|answer| answer.value) })
    }

    fn answer(&self, call: Incoming, cancel: CancellationToken) -> Soon<std::result::Result<Answer, RpcError>> {
        let (shell, number, stop) = (self.shell.clone(), self.number, self.stop.clone());
        Box::pin(async move {
            match call.method.as_str() {
                shell::ATTACH => {
                    let told = call.parse()?;
                    Ok(reply(&shell.attach(number, told).await?)?.into())
                }
                shell::QUIT => {
                    // The workspace saves before it ends, and this connection ends behind that.
                    stop.cancel();
                    Ok(reply(&true)?.into())
                }
                _ => {
                    let windows = shell.windows().ok_or_else(|| RpcError::coded("STARTING", "Botkins is still starting. Try again in a moment."))?;
                    let method = call.method.clone();
                    match windows.request(call.method.clone(), call.parse()?, cancel).await {
                        Ok((value, bytes)) => Ok(Answer { value: reply(&value)?, bytes }),
                        Err(error) => {
                            if error.is_system() {
                                tracing::warn!("{method}: {}", error.message());
                            }
                            Err(RpcError { message: error.shown().into(), code: error.code().map(str::to_owned), data: None })
                        }
                    }
                }
            }
        })
    }

    fn event(&self, event: Incoming) -> Soon<()> {
        let params: Value = event.parse().unwrap_or_default();
        match event.method.as_str() {
            shell::SEEN => {
                let seen: Seen = serde_json::from_value(params).unwrap_or_default();
                *self.shell.seen.lock() = seen;
                if let Some(windows) = self.shell.windows() {
                    windows.seen(seen);
                }
            }
            shell::BATTERY => *self.shell.battery.lock() = params.flag("on"),
            shell::RESUMED => self.shell.woke.lock().iter().for_each(|hear| hear()),
            shell::NOTIFIED => {
                let action = params.whole("action").and_then(|at| usize::try_from(at).ok());
                self.shell.notified(params.text("id").unwrap_or_default(), params.text("did").unwrap_or_default(), action);
            }
            shell::MEASURED => {
                let name = params.text("name").filter(|name| matches!(*name, "crash" | "hang" | "perf.launch"));
                if let (Some(name), Some(hear)) = (name, self.shell.measured.get()) {
                    hear(name, params.at("fields").clone());
                }
            }
            other => tracing::debug!("the shell told something unknown: {other}"),
        }
        Box::pin(async {})
    }
}

// ── the host with a window ──────────────────────────────────────────────────────────────────────

/// The [`Host`] that the desktop app is.
pub struct Desktop(pub Arc<Shell>);

impl Desktop {
    fn later<T: Send + 'static>(&self, ask: impl Future<Output = Result<T>> + Send + 'static) -> BoxFuture<Result<T>> {
        Box::pin(ask)
    }
}

impl Host for Desktop {
    fn kind(&self) -> &'static str {
        "desktop"
    }

    fn packaged(&self) -> bool {
        self.0.told.lock().packaged
    }

    fn headless(&self) -> bool {
        false
    }

    fn info(&self) -> Value {
        let told = self.0.told();
        json!({"version": told.version, "electron": told.electron, "chrome": told.chrome, "platform": bk_core::platform()})
    }

    fn display(&self) -> Value {
        json!({"available": true})
    }

    fn window_focused(&self) -> bool {
        self.0.seen().focused
    }

    fn window_viewing(&self) -> Option<String> {
        self.0.windows()?.viewing()
    }

    fn window_send(&self, channel: &str, value: Value) -> bool {
        let seen = self.0.seen();
        (channel == "local-device-sharing" || seen.open || (seen.voice && channel == "live-voice"))
            && self.0.tell(shell::TELL, json!({"channel": channel, "value": value}))
    }

    fn open_chat(&self, chat: &str, request: Option<&str>) {
        self.0.tell(shell::SHOW, json!({"chat": chat, "request": request}));
    }

    fn open_settings(&self, tab: Option<&str>) {
        self.0.tell(shell::SHOW, json!({"settings": tab}));
    }

    fn start_dictation(&self) {
        self.0.tell(shell::DICTATE, json!({}));
    }

    fn peer_to_peer(&self, on: bool) {
        self.0.tell(shell::PEER_TO_PEER, json!({"on": on}));
    }

    fn cache_size(&self) -> BoxFuture<u64> {
        let shell = self.0.clone();
        Box::pin(async move {
            let answer: Result<Value> = shell.ask(shell::CACHE, json!({})).await;
            answer.ok().and_then(|answer| answer.at("bytes").as_u64()).unwrap_or(0)
        })
    }

    fn clear_cache(&self) -> BoxFuture<()> {
        let shell = self.0.clone();
        Box::pin(async move {
            if let Err(error) = shell.ask::<Value>(shell::CACHE, json!({"clear": true})).await {
                tracing::warn!("the window's cache could not be emptied: {error}");
            }
        })
    }

    fn fill_secure_page(&self, plan: Value, values: Value) -> BoxFuture<Result<Value>> {
        let shell = self.0.clone();
        self.later(async move { shell.ask(shell::FILL_PAGE, json!({"plan": plan, "values": values})).await })
    }

    fn open_external(&self, url: &str) -> BoxFuture<Result<()>> {
        let (shell, asked) = (self.0.clone(), json!({"url": url}));
        self.later(async move { shell.ask::<Value>(shell::OPEN, asked).await.map(drop) })
    }

    fn open_path(&self, path: &str) -> BoxFuture<Result<()>> {
        let (shell, asked) = (self.0.clone(), json!({"path": path}));
        self.later(async move { shell.ask::<Value>(shell::OPEN, asked).await.map(drop) })
    }

    fn show_in_folder(&self, path: &str) -> Result<()> {
        self.0.peer()?;
        self.0.ask_later(shell::OPEN, json!({"reveal": path}));
        Ok(())
    }

    fn write_clipboard(&self, text: &str) -> Result<()> {
        self.0.peer()?;
        self.0.ask_later(shell::COPY, json!({"text": text}));
        Ok(())
    }

    fn copied_files(&self) -> BoxFuture<Vec<PathBuf>> {
        let shell = self.0.clone();
        Box::pin(async move {
            let answer: Result<Value> = shell.ask(shell::COPIED_FILES, json!({})).await;
            answer.map(|answer| answer.texts("paths").into_iter().map(PathBuf::from).collect()).unwrap_or_default()
        })
    }

    fn choose_save(&self, options: Value) -> BoxFuture<Result<Option<PathBuf>>> {
        let shell = self.0.clone();
        self.later(async move {
            let answer: Value = shell.ask(shell::CHOOSE_SAVE, json!({"options": options})).await?;
            Ok(answer.filled("path").map(PathBuf::from))
        })
    }

    fn choose_open(&self, options: Value) -> BoxFuture<Result<Option<Vec<PathBuf>>>> {
        let shell = self.0.clone();
        self.later(async move {
            let answer: Value = shell.ask(shell::CHOOSE_OPEN, json!({"options": options})).await?;
            Ok(answer.at("paths").as_array().map(|paths| paths.iter().filter_map(Value::as_str).map(PathBuf::from).collect()))
        })
    }

    fn ask(&self, options: Value) -> BoxFuture<Result<usize>> {
        let shell = self.0.clone();
        self.later(async move {
            let answer: Value = shell.ask(shell::ASK, json!({"options": options})).await?;
            Ok(answer.whole("button").and_then(|button| usize::try_from(button).ok()).unwrap_or_default())
        })
    }

    fn show_error(&self, title: &str, text: &str) {
        tracing::error!("{title}: {text}");
        self.0.tell(shell::ERROR, json!({"title": title, "text": text}));
    }

    fn documents(&self) -> PathBuf {
        PathBuf::from(&self.0.told.lock().documents)
    }

    fn notify(&self, notification: Value) -> bool {
        if !self.can_notify() {
            return false;
        }
        let id = self.0.count.fetch_add(1, Ordering::Relaxed).to_string();
        let actions: Vec<&str> = notification.list("actions").iter().filter_map(|action| action.text("text")).collect();
        let shown =
            json!({"id": id, "title": notification.at("title"), "body": notification.at("body"), "silent": notification.yes("silent"), "actions": actions});
        {
            let mut kept = self.0.notifications.lock();
            kept.truncate(NOTIFICATIONS - 1);
            kept.push_front((id, notification));
        }
        self.0.tell(shell::NOTIFY, shown)
    }

    fn can_notify(&self) -> bool {
        self.0.told.lock().notifies
    }

    fn set_theme(&self, theme: &str) {
        self.0.tell(shell::THEME, json!({"theme": theme}));
    }

    fn apply_background(&self, setting: &Value) -> Result<()> {
        // Nobody is there before the workspace is open to a window: the shell reads the setting from
        // the facts then.
        if self.0.peer().is_err() {
            return Ok(());
        }
        self.0.ask_now::<Value>(shell::BACKGROUND, json!({"setting": setting})).map(drop)
    }

    fn on_battery(&self) -> Option<bool> {
        *self.0.battery.lock()
    }

    fn thumbnail(&self, path: &str, size: u32) -> BoxFuture<Result<Value>> {
        let (shell, asked) = (self.0.clone(), json!({"path": path, "size": size}));
        self.later(async move { shell.ask(shell::THUMBNAIL, asked).await })
    }

    fn pdf(&self, html: String) -> BoxFuture<Result<Vec<u8>>> {
        let shell = self.0.clone();
        self.later(async move { shell.ask_bytes(shell::PDF, json!({"html": html})).await })
    }

    fn page_picture(&self, html: String, width: u32) -> BoxFuture<Result<Vec<u8>>> {
        let shell = self.0.clone();
        self.later(async move { shell.ask_bytes(shell::PICTURE, json!({"html": html, "width": width})).await })
    }

    fn screen_displays(&self) -> BoxFuture<Result<Value>> {
        let shell = self.0.clone();
        self.later(async move { shell.ask::<Value>(shell::SCREEN, json!({"op": "displays"})).await.map(|answer| answer.at("displays").clone()) })
    }

    fn screen_capture(&self, options: Value) -> BoxFuture<Result<Value>> {
        let shell = self.0.clone();
        self.later(async move {
            let mut asked = options;
            if let Some(asked) = asked.as_object_mut() {
                asked.insert("op".into(), "capture".into());
            }
            shell.ask(shell::SCREEN, asked).await
        })
    }

    fn screen_permissions(&self) -> BoxFuture<Result<Value>> {
        let shell = self.0.clone();
        self.later(async move { shell.ask(shell::SCREEN, json!({"op": "permissions"})).await })
    }
}

// ── a newer release ─────────────────────────────────────────────────────────────────────────────

/// Looks for a newer release of the desktop app. A signed Mac app replaces itself by the release
/// that is found here, and one from a Linux tarball asks the system's own unit to. Any other copy
/// says that there is one (`desktopUpdates` of desktop/desktop/mac-update.mjs, linux-update.mjs).
pub struct AppUpdater {
    shell: Arc<Shell>,
    mac: bool,
    linux: bool,
    /// An installed copy, which is the only one that takes a preview.
    installed: bool,
    /// What the updater of this computer lacks for a preview or the way back, once it was looked at.
    lacks: Arc<Mutex<Option<String>>>,
}

/// The program behind the units. An administrator installs it apart from the app, and no update of
/// the app replaces it (desktop/desktop/linux-service/README.md).
const LINUX_HELPER: &str = "/usr/local/libexec/botkins-update-helper.mjs";
/// The first version of it that finds a preview that has a release's own name, and goes back to the
/// release before this host. It says its version in a line of its own; the ones before it don't.
const LINUX_HELPER_VERSION: u32 = 2;

/// The version that the helper says it is.
fn helper_version(helper: &str) -> u32 {
    helper.lines().find_map(|line| line.strip_prefix("export const helperVersion = ")?.strip_suffix(';')?.parse().ok()).unwrap_or(1)
}

/// What to do about a helper that is too old, with the command as it is typed on this computer. `folder` holds
/// the app that runs, and its own copy of the helper is the one that goes with it.
fn newer_helper(folder: &Path, unit: bool) -> String {
    let own = folder.parent().map_or_else(|| folder.to_owned(), |root| root.join("current")).join("resources/app/desktop/linux-service");
    let own = own.display().to_string();
    let quoted = |name: &str| {
        let path = format!("{own}/{name}");
        if path.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"/._-@".contains(&byte)) { path } else { format!("'{}'", path.replace('\'', "'\\''")) }
    };
    if !unit {
        return format!("This needs the newer updater on this computer. An administrator installs it with the steps in {}.", quoted("README.md"));
    }
    format!(
        "This needs the newer updater on this computer. An administrator installs it with: sudo install -m 0644 {} {LINUX_HELPER}",
        quoted("botkins-update-helper.mjs")
    )
}

/// The unit that replaces an app from a tarball. Only its helper, installed apart, may change files.
/// The one for a preview and the one for going back are instances of the template unit that a newer
/// updater installs (desktop/desktop/linux-service/README.md).
fn linux_unit(kind: Option<Kind>) -> &'static str {
    match kind {
        None => "botkins-update.service",
        Some(Kind::Preview) => "botkins-update@preview.service",
        Some(Kind::Back) => "botkins-update@back.service",
    }
}

/// Whether this program runs from the folder that `current` points at, as the tarball's installer leaves it.
fn from_a_tarball(program: &Path) -> bool {
    let (Some(folder), true) = (program.parent(), program.file_name().is_some_and(|name| name == "botkins-desktop")) else { return false };
    let Some(current) = folder.parent().map(|above| above.join("current")) else { return false };
    let points = std::fs::symlink_metadata(&current).is_ok_and(|info| info.file_type().is_symlink());
    points && (folder.ends_with("current") || matches!((current.canonicalize(), folder.canonicalize()), (Ok(current), Ok(own)) if current == own))
}

async fn systemctl(arguments: &[&str], patience: Duration) -> Option<String> {
    let run = tokio::process::Command::new("systemctl").args(arguments).stdin(std::process::Stdio::null()).kill_on_drop(true).output();
    let done = tokio::time::timeout(patience, run).await.ok()?.ok()?;
    done.status.success().then(|| String::from_utf8_lossy(&done.stdout).trim().to_owned())
}

/// Asks systemd for a job and waits for it. False when the job couldn't be asked for, or failed. The job that
/// installs a release restarts this app, and systemd stops the `systemctl` that waits along with the rest of the
/// service: one that a signal ended says nothing against the job, which the system goes on with.
async fn asked(mut asker: tokio::process::Command) -> bool {
    let run = asker.stdin(std::process::Stdio::null()).kill_on_drop(true).output();
    matches!(tokio::time::timeout(Duration::from_secs(480), run).await, Ok(Ok(done)) if done.status.success() || done.status.code().is_none())
}

impl AppUpdater {
    pub fn of(shell: &Arc<Shell>) -> Arc<Self> {
        let told = shell.told.lock();
        let linux = cfg!(target_os = "linux") && told.packaged && std::env::var_os("APPIMAGE").is_none() && from_a_tarball(Path::new(&told.program));
        Arc::new(Self { shell: shell.clone(), mac: told.updates, linux, installed: told.packaged, lacks: Arc::default() })
    }

    fn problem(&self) -> Option<MacProblem> {
        let (program, placed) = {
            let told = self.shell.told.lock();
            (told.program.clone(), told.in_applications)
        };
        diagnose_mac_install(&program, placed, &RealFiles, bk_rt::env::home_dir().as_deref())
    }

    fn step(&self, asked: Value) -> BoxFuture<std::result::Result<(), InstallError>> {
        let shell = self.shell.clone();
        Box::pin(async move {
            shell
                .ask::<Value>(shell::UPDATE, asked)
                .await
                .map(drop)
                .map_err(|error| InstallError { code: error.code().map(str::to_owned), message: error.message().to_owned() })
        })
    }
}

impl Updater for AppUpdater {
    fn latest(&self) -> BoxFuture<std::result::Result<Release, String>> {
        let (web, mac) = (Net::new(), self.mac);
        Box::pin(async move { latest_release(&web, None, mac).await.map_err(|cause| cause.message()) })
    }

    fn stage(&self, version: &str, back: bool) -> BoxFuture<std::result::Result<(), InstallError>> {
        // The unit gets its download itself.
        if self.linux { Box::pin(async { Ok(()) }) } else { self.step(json!({"op": "stage", "version": version, "back": back})) }
    }

    fn restart(&self, restart: Restart) -> BoxFuture<std::result::Result<(), InstallError>> {
        if !self.linux {
            return self.step(json!({"op": "restart"}));
        }
        // The system has the job and the look at how it went, also after this program was started again.
        Box::pin(async move {
            let unit = linux_unit(restart.kind);
            let mut asker = tokio::process::Command::new("systemctl");
            asker.args(["--no-ask-password", "start", unit]);
            if asked(asker).await { Ok(()) } else { Err(InstallError::new(format!("{unit} did not start"))) }
        })
    }

    fn linux_unit_available(&self, kind: Option<Kind>) -> BoxFuture<bool> {
        let (lacks, program) = (self.lacks.clone(), PathBuf::from(&self.shell.told.lock().program));
        Box::pin(async move {
            let state = systemctl(&["show", linux_unit(kind), "--property=LoadState", "--value"], Duration::from_secs(10)).await;
            let unit = state.as_deref() == Some("loaded");
            if kind.is_none() {
                return unit;
            }
            let helper = tokio::fs::read_to_string(LINUX_HELPER).await.unwrap_or_default();
            let ready = unit && helper_version(&helper) >= LINUX_HELPER_VERSION;
            *lacks.lock() = (!ready).then(|| newer_helper(program.parent().unwrap_or(Path::new("/")), unit));
            ready
        })
    }

    fn newer_unit(&self) -> Option<String> {
        self.lacks.lock().clone()
    }

    fn install_blocker(&self) -> BoxFuture<Option<String>> {
        let problem = self.mac.then(|| self.problem()).flatten().map(|problem| problem.message.to_owned());
        Box::pin(async move { problem })
    }

    fn configure(&self, options: &mut UpdateOptions) {
        options.mac = self.mac;
        options.linux = self.linux;
        if !self.mac && !self.linux {
            options.auto = None;
        }
        // A copy that isn't installed takes no preview. Windows installs by hand, from the release's
        // page, and so does a Linux copy that came some other way than the tarball (an AppImage).
        if !self.installed {
            options.preview = None;
        }
        let of_arch = if options.arch == "arm64" { "-arm64" } else { "" };
        if cfg!(windows) {
            options.files = Some(Arc::new(|version| vec![vec![format!("Botkins-{version}-win.zip")]]));
        } else if cfg!(target_os = "linux") && !self.linux {
            options.files = Some(Arc::new(move |version| vec![vec![format!("Botkins-{version}{of_arch}.AppImage"), "SHA256SUMS".into()]]));
        }
    }

    /// A trial answers too what version it is, and looks when a person asks. It never looks by itself.
    fn in_trial(&self) -> bool {
        true
    }

    fn install_failure(&self, error: &InstallError) -> Option<String> {
        let reason = mac_install_failure(error, &|| self.problem());
        if let Some(reason) = &reason {
            tracing::warn!("Mac update failed: {reason}");
        }
        reason
    }

    fn notify(&self, version: &str) {
        let body = format!("Version {version} is available. Click to review it.");
        Desktop(self.shell.clone()).notify(json!({"title": "Botkins update available", "body": body, "opens": {"update": version}}));
    }
}

/// The computer's wake, for what looks at something now and then.
pub struct Wakes(pub Arc<Shell>);

impl Power for Wakes {
    fn on_resume(&self, listener: Box<dyn Fn() + Send + Sync>) {
        self.0.woke.lock().push(listener);
    }
}

// ── the screen ──────────────────────────────────────────────────────────────────────────────────

struct Pictures(Arc<Shell>);

impl ShellLink for Pictures {
    fn request(&self, message: Value) -> BoxFuture<Result<Value>> {
        let shell = self.0.clone();
        Box::pin(async move { shell.ask(shell::SCREEN, message).await })
    }
}

/// The pictures of the screen that the shell takes, or nothing when it takes none.
pub fn capture(shell: &Arc<Shell>) -> Option<Arc<ShellCapture>> {
    let can = shell.told.lock().screen?;
    let features = Features { video: can.video, pointer: can.pointer, super_key: can.super_key, permissions: can.permissions };
    Some(Arc::new(ShellCapture::new(Arc::new(Pictures(shell.clone())), features)))
}

// ── the keys ────────────────────────────────────────────────────────────────────────────────────

/// The system's key store, asked through the shell. What was wrapped or opened once isn't asked
/// again: what holds a key is saved often, and the key stays the same.
pub struct ShellKeys {
    /// Asks the shell, and waits for its answer.
    ask: Box<dyn Fn(&'static str, Value) -> Result<Value> + Send + Sync>,
    known: Mutex<Known>,
}

#[derive(Default)]
struct Known {
    /// By the wrapping: what it holds, and whether only the earlier entry opens it.
    opened: HashMap<String, (Option<Secret>, bool)>,
    /// By the mark of a text: its wrapping.
    wrapped: HashMap<[u8; 32], String>,
}

fn mark(text: &str) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(text.as_bytes()).into()
}

impl ShellKeys {
    pub fn new(shell: &Arc<Shell>) -> Self {
        let shell = shell.clone();
        Self { ask: Box::new(move |method, params| shell.ask_now(method, params)), known: Mutex::default() }
    }

    fn open(&self, wrapped: &str) -> (Option<Secret>, bool) {
        if let Some(known) = self.known.lock().opened.get(wrapped) {
            return known.clone();
        }
        // The person may be asked by the system meanwhile, so this has no end of its own.
        let answer = match (self.ask)(shell::UNWRAP, json!({"data": wrapped})) {
            Ok(answer) => answer,
            Err(error) => {
                tracing::error!("the system's key store could not be asked: {error}");
                return (None, false);
            }
        };
        let found = (answer.text("text").map(Secret::new), answer.yes("earlier"));
        let mut known = self.known.lock();
        if let (Some(text), false) = (&found.0, found.1) {
            known.wrapped.insert(mark(text.expose()), wrapped.to_owned());
        }
        known.opened.insert(wrapped.to_owned(), found.clone());
        found
    }
}

impl KeyStore for ShellKeys {
    fn wrap(&self, text: &str) -> Result<String> {
        if let Some(known) = self.known.lock().wrapped.get(&mark(text)) {
            return Ok(known.clone());
        }
        let answer = (self.ask)(shell::WRAP, json!({"text": text}))?;
        let data = answer.filled("data").ok_or_else(|| Error::new("The system's key store gave no answer."))?.to_owned();
        let mut known = self.known.lock();
        known.wrapped.insert(mark(text), data.clone());
        known.opened.insert(data.clone(), (Some(Secret::new(text)), false));
        Ok(data)
    }

    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        self.open(wrapped).0
    }

    /// Only what was opened in this run is known here. To ask would have the shell put a question to
    /// the person about an entry that nobody needs.
    fn earlier(&self, wrapped: &str) -> bool {
        self.known.lock().opened.get(wrapped).is_some_and(|(_, earlier)| *earlier)
    }
}

#[cfg(test)]
mod tests {
    use bk_credentials::vault::Vault;

    use super::*;

    /// The app's own entry opens "own:…", and only the earlier one "theirs:…". Each question is noted.
    fn keys(asked: &Arc<Mutex<Vec<String>>>) -> Arc<dyn KeyStore> {
        let asked = asked.clone();
        let ask = move |method: &'static str, params: Value| {
            if method == shell::WRAP {
                return Ok(json!({"data": format!("own:{}", params.text("text").unwrap_or_default())}));
            }
            let data = params.text("data").unwrap_or_default().to_owned();
            asked.lock().push(data.split(':').next().unwrap_or_default().to_owned());
            Ok(match data.split_once(':') {
                Some(("own", text)) => json!({"text": text}),
                Some(("theirs", text)) => json!({"text": text, "earlier": true}),
                _ => json!({"text": null}),
            })
        };
        Arc::new(ShellKeys { ask: Box::new(ask), known: Mutex::default() })
    }

    fn key_of(file: &Path) -> Value {
        serde_json::from_str::<Value>(&std::fs::read_to_string(file).unwrap()).unwrap().at("key").clone()
    }

    fn rewrite(file: &Path, key: Value) {
        let mut saved: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
        saved["key"] = key;
        std::fs::write(file, saved.to_string()).unwrap();
    }

    // A "failed" install switches automatic updates on again and removes the copy of the data made for a preview.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_asker_that_the_restart_stopped_is_no_failed_install() {
        let shell = |script: &str| {
            let mut command = tokio::process::Command::new("sh");
            command.args(["-c", script]);
            command
        };
        assert!(asked(shell("kill -TERM $$")).await, "stopped with the service that the job restarts");
        assert!(asked(shell("exit 0")).await);
        assert!(!asked(shell("exit 1")).await, "the job failed, or could not be asked for");
    }

    #[test]
    fn a_vault_of_an_app_that_had_another_name_opens_without_a_question() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("vault.json");
        let asked = Arc::new(Mutex::new(Vec::new()));
        let reference = Vault::new(folder.path(), Some(keys(&asked))).unwrap().put("made up", &json!({"label": "One"}), None).unwrap();
        // As the app that was renamed leaves it: its own wrapping, beside the one from before.
        let own = key_of(&file).text("data").unwrap().to_owned();
        let theirs = own.replacen("own", "theirs", 1);
        let both = json!({"by": "os", "data": theirs, "botkins": own});
        rewrite(&file, both.clone());

        let mut vault = Vault::new(folder.path(), Some(keys(&asked))).unwrap();
        assert_eq!(vault.get(&reference).map(|secret| secret.expose().to_owned()).as_deref(), Some("made up"));
        assert_eq!(*asked.lock(), ["own"], "the earlier entry isn't needed, so nobody is asked about it");
        vault.put("another", &json!({"label": "Two"}), None).unwrap();
        assert_eq!(key_of(&file), both, "an earlier version still opens it");
    }

    #[test]
    fn a_vault_that_only_the_earlier_entry_opens_gets_a_wrapping_of_its_own() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("vault.json");
        let asked = Arc::new(Mutex::new(Vec::new()));
        drop(Vault::new(folder.path(), Some(keys(&asked))).unwrap());
        let own = key_of(&file).text("data").unwrap().to_owned();
        let theirs = own.replacen("own", "theirs", 1);
        rewrite(&file, json!({"by": "os", "data": theirs}));

        let vault = Vault::new(folder.path(), Some(keys(&asked))).unwrap();
        assert!(!vault.locked());
        assert_eq!(key_of(&file), json!({"by": "os", "data": theirs, "botkins": own}));
        assert_eq!(*asked.lock(), ["theirs"]);
    }
}
