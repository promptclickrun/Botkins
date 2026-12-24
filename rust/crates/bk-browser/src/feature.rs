//! The browser as a feature of the host: how it is put in, the calls it answers, the tools it gives, and what it does when chats or the host go.
//!
//! Follows the browser parts of desktop/desktop/runtime.mjs (the engine, the working tab, the router, `nativeBrowserStatus`,
//! `clearNativeBrowserProfile`), `link.browser.state` and `link.browser.answer` and `link.screen.tab` of link/server.mjs, and
//! `checkoutForInstruction` and `withdrawCheckoutOffer` of workspace.mjs.
//!
//! There is nothing here for `snapshot()` (the browser shows no field) and nothing for `registry.says` (it adds no part to a prompt).
//! The preferences (`nativeBrowser`, `nativeBrowserDisplay`, `nativeBrowserPersist`, `nativeBrowserArgs`) are saved and checked by the
//! preferences feature: it asks [`Browser::native_browser_busy`] before a change and calls [`Browser::close_native_browser`] after it.

use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, Map, Value, json};
use bk_core::{BoxFuture, Call, Checkouts, Feature, Registry, Workspace};
use bk_state::{Chat, State};
use parking_lot::Mutex;

use crate::{
    engine::{EngineOptions, FileScreenshots, NativeBrowserEngine, Settings},
    extension::{BrowserTools, Directory, PairedBrowsers, TabTransport},
    router::BrowserRouter,
    screen_tab::{Screen, ScreenTab, Session},
    tools::BrowserToolSource,
    working::WorkingTab,
};

/// The paired devices when the Link isn't there: none.
struct NoDevices;

impl Directory for NoDevices {
    fn devices(&self) -> Vec<Value> {
        Vec::new()
    }
    fn is_live(&self, _device_id: &str) -> bool {
        false
    }
    fn set_browser(&self, _device_id: &str, _state: &Value) -> bool {
        false
    }
    fn kind(&self, _device_id: &str) -> Option<String> {
        None
    }
}

/// The screen when none is there: off.
struct NoScreen;

impl Screen for NoScreen {
    fn mode(&self) -> String {
        "off".into()
    }
    fn paired(&self, _device_id: &str) -> bool {
        false
    }
    fn need(&self, _mode: &str) -> Result<(), Error> {
        Err(Error::new("Screen sharing is off. Turn it on in the app on your computer."))
    }
    fn stop(&self, _device_id: &str) {}
    fn watch(&self, _device_id: &str, _ms: u64) {}
    fn idle_ms(&self) -> u64 {
        0
    }
    fn pause(&self) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

/// What the browser needs of the rest of the host. The defaults are a host without it.
#[derive(Clone)]
pub struct Links {
    /// The paired devices (the Link).
    pub directory: Arc<dyn Directory>,
    /// The screen the phone watches.
    pub screen: Arc<dyn Screen>,
}

impl Default for Links {
    fn default() -> Self {
        Self { directory: Arc::new(NoDevices), screen: Arc::new(NoScreen) }
    }
}

/// What the person set, read from the workspace each time it is asked.
struct WorkspaceSettings {
    ws: Weak<Workspace>,
}

impl WorkspaceSettings {
    fn setting(&self, key: &str) -> Value {
        self.ws.upgrade().map_or(Value::Null, |ws| ws.read().settings().at(key).clone())
    }
}

impl Settings for WorkspaceSettings {
    fn display_mode(&self) -> Option<Value> {
        let mode = self.setting("nativeBrowserDisplay");
        Some(if mode.is_null() { Value::from("auto") } else { mode })
    }
    fn persist(&self) -> bool {
        !self.setting("nativeBrowserPersist").no_flag()
    }
    fn user_args(&self) -> Value {
        let args = self.setting("nativeBrowserArgs");
        if args.is_null() { Value::from("") } else { args }
    }
}

/// `false` itself, as the settings are tested.
trait NoFlag {
    fn no_flag(&self) -> bool;
}

impl NoFlag for Value {
    fn no_flag(&self) -> bool {
        self == &Value::Bool(false)
    }
}

/// Whether the person switched the built-in browser on.
fn switched_on(ws: &Workspace) -> bool {
    ws.read().settings().yes("nativeBrowser")
}

/// The browser: Chromium that Botkins starts or the app's own pane, the working tab, the router, the paired extensions, and the screen tab.
pub struct Browser {
    ws: Weak<Workspace>,
    engine: Arc<NativeBrowserEngine>,
    working: Arc<WorkingTab>,
    router: Arc<BrowserRouter>,
    paired: Arc<BrowserTools>,
    screen: Arc<ScreenTab>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
}

/// Puts the browser in the host with no Link and no screen.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Browser> {
    install_with(ws, registry, Links::default())
}

/// Puts the browser in the host, with the Link's devices and the screen it was given.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, links: Links) -> Arc<Browser> {
    let browser = install_for_wallet(ws, registry, links);
    ws.put_checkouts(browser.clone());
    browser
}

/// Installs the browser when the payments feature will own the workspace's
/// checkout offers. Both features share the working tab and its admission guard.
pub fn install_for_wallet(ws: &Arc<Workspace>, registry: &mut Registry, links: Links) -> Arc<Browser> {
    let engine = NativeBrowserEngine::new(EngineOptions {
        data_dir: Some(ws.dir().to_path_buf()),
        screenshots: Some(Arc::new(FileScreenshots { data_dir: ws.dir().to_path_buf() })),
        settings: Arc::new(WorkspaceSettings { ws: Arc::downgrade(ws) }),
        ..EngineOptions::default()
    });
    let working = WorkingTab::new(engine.clone());
    let paired = Arc::new(BrowserTools::new(links.directory));
    let extension = Arc::new(PairedBrowsers::new(paired.clone(), working.clone()));
    let enabled = {
        let ws = Arc::downgrade(ws);
        Arc::new(move || ws.upgrade().is_some_and(|ws| switched_on(&ws)))
    };
    let router = Arc::new(BrowserRouter::new(Arc::new(move || Some(extension.clone() as Arc<dyn crate::router::Extension>)), Some(engine.clone()), enabled));
    router.guard(working.clone());
    {
        let tools = paired.clone();
        working.connect(move |neighbours| {
            neighbours.paired = Some(Arc::new(move |device: &str, tab_id: u64| TabTransport::of(&tools, device, tab_id)));
        });
    }
    let screen = ScreenTab::new(links.screen, Some(working.clone()));
    let me = Arc::new(Browser { ws: Arc::downgrade(ws), engine, working, router, paired, screen, sessions: Mutex::new(HashMap::new()) });
    ws.add_feature(me.clone());
    registry.tools(Arc::new(BrowserToolSource::new(me.router.clone(), me.working.clone())));
    me.register(registry);
    me
}

fn owner_only(call: &Call) -> Result<(), Error> {
    if call.caller.is_owner() { Ok(()) } else { Err(Error::new("Only the owner can do that.")) }
}

impl Browser {
    /// The built-in browser.
    pub fn engine(&self) -> &Arc<NativeBrowserEngine> {
        &self.engine
    }

    /// The working tab: what a viewer sees, and the lane that every tool of the browser (and of the computer's screen) goes through.
    pub fn working(&self) -> &Arc<WorkingTab> {
        &self.working
    }

    /// The router the tools and the checkout call through.
    pub fn router(&self) -> &Arc<BrowserRouter> {
        &self.router
    }

    /// The paired browser extensions.
    pub fn paired(&self) -> &Arc<BrowserTools> {
        &self.paired
    }

    /// The browser as a source of the screen.
    pub fn screen_tab(&self) -> &Arc<ScreenTab> {
        &self.screen
    }

    /// Whether a handoff or a checkout holds the built-in browser's tab, so its display or profile can't change now.
    pub fn native_browser_busy(&self) -> bool {
        self.working.pinned() || self.engine.payments().busy()
    }

    /// The built-in browser was turned off, or its display or profile changed: it closes.
    pub fn close_native_browser(&self) {
        let engine = self.engine.clone();
        tokio::spawn(async move { engine.close().await });
    }

    /// The Link session of a device. One for each device, so that a viewer stays tied to the session that opened it.
    fn session_of(&self, call: &Call) -> Arc<Session> {
        match &call.caller.device {
            Some(device) => self.sessions.lock().entry(device.id.clone()).or_insert_with(|| Arc::new(Session { device_id: device.id.clone() })).clone(),
            None => self.screen.local.clone(),
        }
    }

    /// A device went away: its viewer and its session end.
    pub fn close_device(&self, device_id: &str) {
        if let Some(session) = self.sessions.lock().remove(device_id) {
            self.screen.close_session(&session);
        }
    }

    fn register(self: &Arc<Self>, registry: &mut Registry) {
        let me = self.clone();
        registry.answer("nativeBrowserStatus", move |call| Ok(me.engine.status(switched_on(&call.ws))));
        let me = self.clone();
        registry.call("clearNativeBrowserProfile", move |_call| {
            let me = me.clone();
            async move { Ok(me.engine.clear_profile().await) }
        });
        let me = self.clone();
        registry.answer("link.browser.state", move |call| {
            owner_only(call)?;
            let Some(device) = &call.caller.device else { return Err(Error::new("Only a browser extension can update browser state.")) };
            me.paired.set_state(&device.id, call.args.at(0))
        });
        let me = self.clone();
        registry.answer("link.browser.answer", move |call| {
            owner_only(call)?;
            let Some(device) = &call.caller.device else { return Err(Error::new("That browser request is no longer open.")) };
            me.paired.answer(&device.id, call.args.at(0), call.args.at(1))?;
            Ok(Value::Null)
        });
        let me = self.clone();
        registry.call("link.screen.tab", move |call| {
            let me = me.clone();
            async move {
                owner_only(&call)?;
                let session = me.session_of(&call);
                let options = call.args.at(1).clone();
                me.screen.call(&session, call.args.text(0).unwrap_or_default(), &options, Some(&call.cancel)).await
            }
        });
    }
}

impl Feature for Browser {
    fn chats_go(&self, _ws: &Arc<Workspace>, _state: &mut State, chats: &[String]) {
        // The tab a chat last worked in is nothing to remember once the chat is gone. A checkout offer of the chat goes with it.
        self.router.forget_pins(|key| match serde_json::from_str::<Vec<Value>>(key) {
            Ok(parts) => !parts.get(1).and_then(Value::as_str).is_some_and(|chat| chats.iter().any(|gone| gone == chat)),
            Err(_) => true,
        });
        if let Some(offer) = self.working.checkout().filter(|offer| chats.contains(&offer.chat_id)) {
            let working = self.working.clone();
            tokio::spawn(async move { working.dismiss_checkout(&offer.chat_id, offer.fork_id.as_deref()).await });
        }
    }

    fn bot_goes(&self, _ws: &Arc<Workspace>, _state: &mut State, bot: &str) {
        self.router.forget_pins(|key| match serde_json::from_str::<Vec<Value>>(key) {
            Ok(parts) => parts.first().and_then(Value::as_str) != Some(bot),
            Err(_) => true,
        });
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        let (engine, paired) = (self.engine.clone(), self.paired.clone());
        Box::pin(async move {
            paired.dispose();
            engine.close().await;
        })
    }
}

impl Checkouts for Browser {
    /// The offer that a new instruction of the person's would answer: an offer of this chat and fork, in a chat only the owner reads, and an
    /// instruction that is the person's own (spoken or typed), not a job, a routine, a task, a panel or somebody else.
    fn offer_for(&self, state: &State, chat: &Chat, options: &Map) -> Option<String> {
        let offer = self.working.checkout()?;
        let ws = self.ws.upgrade()?;
        if offer.chat_id != chat.id || offer.fork_id.as_deref() != chat.extra.text("activeFork") || !ws.people(state).is_owner_only(chat) {
            return None;
        }
        let author_is_member = options.at("author").filled("memberId").is_some() || json::truthy(options.at("author").at("memberId"));
        let truthy = |key: &str| options.truthy(key);
        if author_is_member
            || truthy("from")
            || truthy("agentOrigin")
            || truthy("recipeEvent")
            || truthy("planAdmission")
            || truthy("inboxAdmission")
            || !options.at("scheduleId").is_null() && options.has("scheduleId")
            || truthy("taskId")
            || truthy("panelId")
            || truthy("proactiveCheck")
            || truthy("workflowRunId")
            || truthy("reaction")
            || truthy("internal")
            || truthy("trigger")
            || truthy("proactive")
            || truthy("unattended")
            || truthy("routineId")
            || truthy("workflowId")
            || truthy("taskReviewId")
            || truthy("goalRevision")
            || truthy("helper")
            || !options.list("also").is_empty()
        {
            return None;
        }
        (options.yes("ownerInstruction") || truthy("voiceId")).then_some(offer.id)
    }

    /// The person said something else: an offer nobody claimed is taken back.
    fn withdraw(&self, ws: &Arc<Workspace>, chat: &str, offer: &str) {
        let Some(held) = self.working.checkout().filter(|held| held.id == offer) else { return };
        let owner_only = {
            let state = ws.read();
            state.chat(chat).is_some_and(|chat| ws.people(&state).is_owner_only(chat))
        };
        if owner_only {
            let working = self.working.clone();
            tokio::spawn(async move { working.dismiss_checkout(&held.chat_id, held.fork_id.as_deref()).await });
        }
    }
}

/// What a listing of the catalog shows of each browser tool (`listed()` in browsertools.mjs): name, family, description, parameters.
pub fn catalog(router: &BrowserRouter) -> Vec<Value> {
    // The tools of a paired browser are always in it, whether one is paired or not.
    let mut all: Vec<Value> = crate::router::browser_tools().to_vec();
    all.extend(router.tools(false, false));
    crate::tools::listed_browser_tools(&all)
        .into_iter()
        .map(|tool| json::json!({"name": tool.at("name"), "family": "browser", "description": tool.at("description"), "parameters": tool.at("parameters")}))
        .collect()
}
