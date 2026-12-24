//! The computer's screen, as paired devices see and use it.
//!
//! Follows the options that `LinkHost` gives `Screen` and `ScreenGrants` in
//! desktop/desktop/link/server.mjs, and `beforeScreenInput` in desktop/desktop/runtime.mjs.

use std::sync::{Arc, OnceLock};

use bk_base::{Error, Json, Result, Value, json, now_ms};
use bk_core::{BoxFuture, Call, Registry, platform};
use bk_linkextras::{GrantSession, Route, ScreenGrants, ScreenGrantsOptions};
use bk_linkhost::LinkHost;
use bk_linksync::{dispatch::session_of_call, sync::Via};
use bk_screen::{Capture, Granted, METHODS, NoScreen, Pressure, Screen, ScreenCalls, ScreenConfig, ScreenHost, TabSource, X11Screen};
use futures_util::FutureExt;
use tokio_util::sync::CancellationToken;

use super::Around;

/// What a phone that wants to use the computer waits for: a bot that uses it lets go.
pub type LetsGo = Box<dyn Fn() -> BoxFuture<()> + Send + Sync>;

/// The screen's side of the host: where the pictures come from, who may look and who is told.
struct Hosted(Arc<Around>, OnceLock<Arc<dyn Capture>>);

/// The pictures of a host with no window: its X display, or nothing. Never this computer's own screen.
fn without_window() -> Arc<dyn Capture> {
    let authority = std::env::var("XAUTHORITY").ok().filter(|path| !path.is_empty());
    match bk_core::x_display() {
        Some(display) => Arc::new(X11Screen::new(display, authority, bk_credentials::tools::search_dirs(None))),
        None => Arc::new(NoScreen),
    }
}

/// The view of a bot's browser, as the screen knows it: nothing of the screen goes out while the browser is parked for private entry,
/// and its viewer goes when the screen's do.
struct Tab(Arc<bk_browser::screen_tab::ScreenTab>);

impl TabSource for Tab {
    fn check_display(&self) -> Result<()> {
        self.0.check_display()
    }

    fn drop_viewer(&self, device: Option<&str>) {
        self.0.drop_viewer(device);
    }

    /// `link.screen.tab` is the browser's own call, so none comes this way.
    fn call(&self, _: &str, _: &str, _: &str, _: &Value, _: Option<&CancellationToken>) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("Update Botkins on this computer to show the browser.")) })
    }
}

impl ScreenHost for Hosted {
    /// The desktop app's own pictures, where there is one.
    fn capture(&self) -> Option<Arc<dyn Capture>> {
        if let Some(pictures) = self.0.pictures.get() {
            return Some(pictures.clone());
        }
        self.0.ws().is_some_and(|ws| ws.host.headless()).then(|| self.1.get_or_init(without_window).clone())
    }

    fn mode(&self) -> String {
        self.0.link().map_or_else(|| "off".into(), |link| link.store.read(|data| data.screen.clone()))
    }

    fn paired(&self, device: &str) -> bool {
        self.0.link().is_some_and(|link| link.store.device(device).is_some())
    }

    /// A phone that starts watching is always announced, whatever the notification settings.
    fn emit(&self, device: &str, started: bool) {
        let (Some(link), Some(ws)) = (self.0.link(), self.0.ws()) else { return };
        if started {
            let name = link.store.device(device).and_then(|device| device.text("name").map(str::to_owned)).unwrap_or_else(|| "A phone".into());
            ws.host.notify(json!({"title": format!("{name} is viewing this screen"), "body": "Stop it in Settings › Phone.", "silent": false}));
        }
        link.status_changed();
    }

    fn pressure(&self, via: &str) -> Pressure {
        self.0.sync().map_or_else(Pressure::default, |sync| Pressure::from_level(sync.load(if via == "relay" { Via::Relay } else { Via::Direct })))
    }

    fn log(&self, line: &str) {
        tracing::info!("{line}");
    }

    fn tab(&self) -> Option<Arc<dyn TabSource>> {
        let browser = self.0.browser.get()?.upgrade()?;
        Some(Arc::new(Tab(browser.screen_tab().clone())))
    }

    fn before_input(&self) -> BoxFuture<Result<()>> {
        let waits: Vec<BoxFuture<()>> = self.0.on_takeover.lock().iter().map(|lets_go| lets_go()).collect();
        Box::pin(async move {
            futures_util::future::join_all(waits).await;
            Ok(())
        })
    }
}

/// The screen, and the calls about it.
pub fn open(around: &Arc<Around>, link: &Arc<LinkHost>, registry: &mut Registry) -> Arc<ScreenCalls> {
    let screen =
        Screen::new(Arc::new(Hosted(around.clone(), OnceLock::new())), ScreenConfig::for_platform(platform(), bk_credentials::tools::search_dirs(None)));
    let (records, headless, applies, own) = (Arc::downgrade(link), around.clone(), Arc::downgrade(link), around.clone());
    let mut options = ScreenGrantsOptions::new(
        link.store.read(|data| data.server_id.clone()),
        move |device| records.upgrade().and_then(|link| link.store.device(device)).map(Value::Object).unwrap_or_default(),
        move || headless.ws().is_some_and(|ws| ws.host.headless()),
        move |mode, by| {
            if let Some(link) = applies.upgrade()
                && let Err(error) = link.apply_screen(mode, Some(by))
            {
                tracing::warn!("what phones may do with the screen could not be kept: {error}");
            }
        },
    );
    options.over_relay = Arc::new(move || own.own_relay && own.link().is_some_and(|link| link.relay_settings().is_some()));
    options.now = Arc::new(now_ms);
    let calls = Arc::new(ScreenCalls::new(screen, Arc::new(ScreenGrants::new(options))));
    // The browser of a bot is shown by who has the browser.
    for method in METHODS.into_iter().filter(|method| *method != "link.screen.tab") {
        let calls = calls.clone();
        registry.call(method, move |call| {
            let calls = calls.clone();
            async move { answer(&calls, method, &call).await }
        });
    }
    calls
}

impl Around {
    /// What the system allows this app of the screen, as far as that is known now. Where somebody has
    /// to be asked, the page is told again when the answer is another one.
    pub fn screen_granted(self: &Arc<Self>) -> Granted {
        let Some(screen) = self.screen() else { return Granted::OPEN };
        let mut asking = {
            let screen = screen.clone();
            Box::pin(async move { screen.screen().granted().await })
        };
        if let Some(granted) = asking.as_mut().now_or_never() {
            *self.granted.lock() = Some(granted);
            return granted;
        }
        let around = self.clone();
        tokio::spawn(async move {
            let granted = asking.await;
            let before = around.granted.lock().replace(granted);
            if before != Some(granted)
                && let Some(link) = around.link()
            {
                link.status_changed();
            }
        });
        self.granted.lock().unwrap_or(Granted { system: true, screen_recording: false, accessibility: false })
    }
}

async fn answer(calls: &ScreenCalls, method: &str, call: &Call) -> Result<Value> {
    let (Some(device), Some(id)) = (&call.caller.device, session_of_call()) else {
        return Err(Error::new("This call comes from a paired device."));
    };
    let session = GrantSession { id, device_id: device.id.clone() };
    let via = match bk_linksync::dispatch::came_by() {
        Some(Via::Direct) => Route::Http,
        Some(Via::Peer) => Route::Peer,
        _ => Route::Relay,
    };
    calls.call(method, &session, &call.args.0, Some(&call.cancel), via).await
}

/// The screen, as the view of a bot's browser needs it.
pub struct ForBrowser(pub Arc<ScreenCalls>);

impl bk_browser::screen_tab::Screen for ForBrowser {
    fn mode(&self) -> String {
        self.0.screen().mode()
    }

    fn paired(&self, device: &str) -> bool {
        self.0.screen().paired(device)
    }

    fn need(&self, mode: &str) -> Result<()> {
        self.0.screen().need(mode)
    }

    fn stop(&self, device: &str) {
        self.0.screen().stop(device);
    }

    fn watch(&self, device: &str, ms: u64) {
        self.0.screen().watch(device, Some(ms));
    }

    fn idle_ms(&self) -> u64 {
        self.0.screen().idle_ms()
    }

    fn pause(&self) -> BoxFuture<()> {
        self.0.screen().pause()
    }
}

/// The paired browsers, as the tools that work in one need them.
pub struct Browsers(pub Arc<Around>);

impl bk_browser::extension::Directory for Browsers {
    fn devices(&self) -> Vec<Value> {
        let owners = |device: &bk_base::Map| device.filled("memberId").is_none();
        self.0
            .link()
            .map(|link| link.store.read(|data| data.devices.iter().filter(|device| owners(device)).cloned().map(Value::Object).collect()))
            .unwrap_or_default()
    }

    fn is_live(&self, device: &str) -> bool {
        self.0.link().is_some_and(|link| link.is_live(device))
    }

    fn set_browser(&self, device: &str, state: &Value) -> bool {
        use bk_base::JsonMut;
        let Some(link) = self.0.link() else { return false };
        if link.device_kind(device).as_deref() != Some("browser") {
            return false;
        }
        super::devices::kept("what a paired browser says of itself", link.store.change_device(device, |device| device.put("browser", state.clone())))
    }

    fn kind(&self, device: &str) -> Option<String> {
        self.0.link()?.device_kind(device)
    }

    fn changed(&self) {
        if let Some(link) = self.0.link() {
            link.changed();
        }
    }

    fn tools_changed(&self) {
        if let Some(link) = self.0.link() {
            link.status_changed();
        }
    }

    fn own_file(&self, device: &str, upload: &str) -> Option<String> {
        self.0.extras()?.uploads.own_file(device, upload)
    }
}
