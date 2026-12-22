//! The browser as a source within Screen: a phone or the app's own window watches the working tab, takes it for private entry, and hands it back.
//!
//! Follows desktop/desktop/link/screen-tab.mjs. A missing browser must never fall through to a picture of the screen, video, the last
//! computer-use picture or an input injector of the operating system. What the screen gives this source is [`Screen`].

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Value, json::json as obj, uuid};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::working::WorkingTab;

/// What Screen gives the browser source. Each method is what the JavaScript `screen` object does.
pub trait Screen: Send + Sync {
    /// The person's choice for the screen: "off", "view" or "control".
    fn mode(&self) -> String;
    /// Whether the device is paired.
    fn paired(&self, device_id: &str) -> bool;
    /// Refuses unless the screen is switched to at least `mode` ("view" or "control").
    fn need(&self, mode: &str) -> Result<(), Error>;
    /// Ends a device's viewing of the screen.
    fn stop(&self, device_id: &str);
    /// Keeps a device's viewing alive for `ms` more.
    fn watch(&self, device_id: &str, ms: u64);
    /// How long a viewer may be idle.
    fn idle_ms(&self) -> u64;
    /// Stops what the screen does while the browser is parked for private entry (pictures, video, input in the queue). The future ends when
    /// the queue is empty.
    fn pause(&self) -> BoxFuture<()>;
}

/// Who calls: a paired device, or this computer's own window.
#[derive(Debug)]
pub struct Session {
    pub device_id: String,
}

struct Viewer {
    session: Arc<Session>,
    id: String,
    recovery: bool,
    watching: bool,
    timer: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct State {
    viewer: Option<Viewer>,
    /// The device that took control for private entry.
    private_to: Option<String>,
    private_viewer: Option<String>,
    /// The viewer that is asking for control: a viewer that goes meanwhile can't be told from one that was refused.
    taking: Option<String>,
}

/// The browser source within Screen.
pub struct ScreenTab {
    screen: Arc<dyn Screen>,
    source: Option<Arc<WorkingTab>>,
    /// This computer's own window: an identity, never chosen by an argument.
    pub local: Arc<Session>,
    state: Arc<Mutex<State>>,
}

/// Stops a task that waits for a call's connection when the call is over.
struct Watching(Option<JoinHandle<()>>, Arc<AtomicBool>);

impl Drop for Watching {
    fn drop(&mut self) {
        self.1.store(false, Ordering::SeqCst);
        if let Some(task) = self.0.take() {
            task.abort();
        }
    }
}

impl ScreenTab {
    /// Makes the source and hooks it to the working tab: what Screen stops while the tab is parked, and what a resume from chat ends.
    pub fn new(screen: Arc<dyn Screen>, source: Option<Arc<WorkingTab>>) -> Arc<Self> {
        let me = Arc::new(Self { screen, source, local: Arc::new(Session { device_id: "local-window".into() }), state: Arc::default() });
        if let Some(working) = &me.source {
            let (resume, pause) = (Arc::downgrade(&me), Arc::downgrade(&me));
            working.connect(|neighbours| {
                neighbours.on_chat_resume = Some(Arc::new(move |controller: &str, active: Option<&str>| {
                    if let Some(tab) = resume.upgrade() {
                        tab.chat_resumed(controller, active);
                    }
                }));
                neighbours.on_pause = Some(Arc::new(move || match pause.upgrade() {
                    Some(tab) => tab.screen.pause(),
                    None => Box::pin(async {}),
                }));
            });
        }
        me
    }

    fn chat_resumed(&self, controller: &str, active: Option<&str>) {
        let viewer = {
            let mut state = self.state.lock();
            if controller.is_empty() || state.private_viewer.as_deref() != Some(controller) {
                return;
            }
            state.private_to = None;
            state.private_viewer = None;
            if state.viewer.as_ref().map(|viewer| viewer.id.as_str()) != active {
                return;
            }
            state.viewer.take()
        };
        if let Some(mut viewer) = viewer {
            if let Some(timer) = viewer.timer.take() {
                timer.abort();
            }
            if viewer.watching {
                self.screen.stop(&viewer.session.device_id);
            }
        }
    }

    /// Refuses while the tools are paused for private entry.
    pub fn check_display(&self) -> Result<(), Error> {
        if self.source.as_ref().is_some_and(|source| source.is_paused()) {
            return Err(Error::new("Screen sharing is paused for private browser entry."));
        }
        Ok(())
    }

    /// The viewer of this device (or of anyone, with no device) is dropped, and the working tab told.
    pub fn drop_viewer(&self, device_id: Option<&str>) {
        let viewer = {
            let mut state = self.state.lock();
            if state.viewer.as_ref().is_none_or(|viewer| device_id.is_some_and(|id| viewer.session.device_id != id)) {
                return;
            }
            state.viewer.take()
        };
        if let (Some(mut viewer), Some(source)) = (viewer, self.source.clone()) {
            if let Some(timer) = viewer.timer.take() {
                timer.abort();
            }
            let id = viewer.id;
            tokio::spawn(async move {
                let _ = source.request("stop", &id, &Value::Null).await;
            });
        }
    }

    /// A session ended: its viewer goes.
    pub fn close_session(&self, session: &Arc<Session>) {
        let mine = self.state.lock().viewer.as_ref().is_some_and(|viewer| Arc::ptr_eq(&viewer.session, session));
        if mine {
            self.drop_viewer(None);
        }
    }

    /// Whether this viewer is still the open one.
    fn is_open(&self, id: &str) -> bool {
        self.state.lock().viewer.as_ref().is_some_and(|viewer| viewer.id == id)
    }

    /// Keeps the viewer alive: in Screen's own clock for a watching one, else by a timer of its own that drops it.
    fn watch(self: &Arc<Self>, id: &str, ms: u64) {
        let mut state = self.state.lock();
        let Some(viewer) = state.viewer.as_mut().filter(|viewer| viewer.id == id) else { return };
        let ms = if viewer.recovery { 55_000 } else { ms };
        if viewer.watching {
            let device = viewer.session.device_id.clone();
            drop(state);
            self.screen.watch(&device, ms);
            return;
        }
        if let Some(timer) = viewer.timer.take() {
            timer.abort();
        }
        let (me, device) = (Arc::downgrade(self), viewer.session.device_id.clone());
        viewer.timer = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            if let Some(tab) = me.upgrade() {
                tab.drop_viewer(Some(&device));
            }
        }));
    }

    /// One action of a viewer: "show", "frame", "take", "back", "input" or "stop". `gone` ends when the connection of the call closes.
    pub async fn call(self: &Arc<Self>, session: &Arc<Session>, action: &str, options: &Value, gone: Option<&CancellationToken>) -> Result<Value, Error> {
        let Some(source) = self.source.clone() else { return Err(Error::new("Update Botkins on this computer to show the browser.")) };
        let local = Arc::ptr_eq(session, &self.local);
        let device_id = session.device_id.clone();
        let paused = source.is_paused();
        let recovery = if action == "show" {
            options.yes("recovery") || (paused && self.screen.mode() != "control")
        } else {
            self.state.lock().viewer.as_ref().is_some_and(|viewer| viewer.recovery)
        };
        let control = ["take", "back", "input"].contains(&action);
        let closed = || gone.is_some_and(CancellationToken::is_cancelled);
        let allowed = || -> Result<(), Error> {
            if !local && (device_id.is_empty() || !self.screen.paired(&device_id)) {
                return Err(Error::new("This device isn't paired."));
            }
            if !recovery {
                self.screen.need(if control { "control" } else { "view" })?;
            } else if !["show", "stop", "back"].contains(&action) {
                return Err(Error::new("This viewer can only resume paused tools."));
            }
            if closed() {
                return Err(Error::new("Screen viewing stopped."));
            }
            Ok(())
        };
        allowed()?;
        if action == "show" {
            let mut state = self.state.lock();
            if state.viewer.is_some() || state.taking.is_some() {
                return Err(Error::new("Close the browser viewer on the other device first."));
            }
            if paused && state.private_to.as_ref().is_some_and(|to| *to != device_id) && !local {
                return Err(Error::new("Finish private entry on the device that took control."));
            }
            if recovery && !paused {
                return Err(Error::new("Browser tools are not paused."));
            }
            state.viewer = Some(Viewer { session: session.clone(), id: uuid(), recovery, watching: !local && !recovery, timer: None });
        }
        let (viewer_id, watching, viewer_recovery) = {
            let state = self.state.lock();
            match state
                .viewer
                .as_ref()
                .filter(|viewer| Arc::ptr_eq(&viewer.session, session) && (action == "show" || options.text("id") == Some(viewer.id.as_str())))
            {
                Some(viewer) => (viewer.id.clone(), viewer.watching, viewer.recovery),
                None => return Err(Error::new("This browser viewer has closed.")),
            }
        };
        if action == "back" && recovery && !(options.yes("recovery") && options.yes("confirmed")) {
            return Err(Error::new("Confirm that private entry is finished first."));
        }
        if action == "take" && self.state.lock().taking.is_some() {
            return Err(Error::new("Wait for the handoff to finish."));
        }
        if action == "stop" {
            self.drop_viewer(None);
            if watching {
                self.screen.stop(&device_id);
            }
            return Ok(Value::Null);
        }
        self.watch(&viewer_id, self.screen.idle_ms().max(10_000));
        // Revoke the viewer while the private-field check is outstanding, not after it has resumed the workspace. A completed HTTP request may
        // also close.
        let pending_back = Arc::new(AtomicBool::new(action == "back"));
        let _watching = {
            let task = match (action == "back", gone) {
                (true, Some(gone)) => {
                    let (gone, flag, me, id) = (gone.clone(), pending_back.clone(), self.clone(), viewer_id.clone());
                    Some(tokio::spawn(async move {
                        gone.cancelled().await;
                        if flag.load(Ordering::SeqCst) && me.is_open(&id) {
                            me.drop_viewer(None);
                        }
                    }))
                }
                _ => None,
            };
            Watching(task, pending_back.clone())
        };
        // Bind private entry to the verified viewer, not a caller-supplied id.
        let mut input = options.as_object().cloned().unwrap_or_default();
        if action == "take" {
            input.put("controllerDevice", device_id.clone());
            // A disconnect can drop the viewer before the workspace confirms the lease. Block a new viewer until we know whether control was granted.
            self.state.lock().taking = Some(viewer_id.clone());
        }
        let sent = if recovery { obj!({"recovery": true, "confirmed": action == "back"}) } else { Value::Object(input) };
        let outcome = self.go(&source, action, &viewer_id, &sent, &allowed, &device_id, (local, recovery, viewer_recovery)).await;
        pending_back.store(false, Ordering::SeqCst);
        let ended = outcome.map_err(|error| {
            if self.is_open(&viewer_id) && (action == "show" || closed()) {
                self.drop_viewer(None);
                if watching {
                    self.screen.stop(&device_id);
                }
            }
            // Never pass an input, protocol error or browser URL through the host logger.
            if error.is_system() { Error::new("Couldn't reach the working tab.") } else { error }
        });
        let mut state = self.state.lock();
        if action == "take" && state.taking.as_deref() == Some(viewer_id.as_str()) {
            state.taking = None;
        }
        ended
    }

    #[allow(clippy::too_many_arguments)]
    async fn go(
        self: &Arc<Self>,
        source: &Arc<WorkingTab>,
        action: &str,
        viewer_id: &str,
        sent: &Value,
        allowed: &(dyn Fn() -> Result<(), Error> + Send + Sync),
        device_id: &str,
        (_local, recovery, _viewer_recovery): (bool, bool, bool),
    ) -> Result<Value, Error> {
        let result = source.request(action, viewer_id, sent).await?;
        if action == "take" {
            let mut state = self.state.lock();
            state.private_to = Some(device_id.to_owned());
            state.private_viewer = Some(viewer_id.to_owned());
        }
        if action == "back" {
            let mut state = self.state.lock();
            state.private_to = None;
            state.private_viewer = None;
        }
        allowed()?;
        let watching = {
            let state = self.state.lock();
            let Some(viewer) = state.viewer.as_ref().filter(|viewer| viewer.id == viewer_id) else { return Err(Error::new("Screen viewing stopped.")) };
            viewer.watching
        };
        if recovery || result.text("kind") == Some("recovery") {
            if result.text("kind") != Some("recovery") {
                return Err(Error::new("Update Botkins on this computer to resume paused tools."));
            }
            if let Some(viewer) = self.state.lock().viewer.as_mut().filter(|viewer| viewer.id == viewer_id) {
                viewer.recovery = true;
            }
            if action == "back" {
                self.drop_viewer(None);
                if watching {
                    self.screen.stop(device_id);
                }
            } else {
                self.watch(viewer_id, self.screen.idle_ms());
            }
            return Ok(
                obj!({"id": viewer_id, "kind": "recovery", "phase": if action == "back" { "watch" } else { "paused" }, "tabId": 0, "canControl": false}),
            );
        }
        self.watch(viewer_id, self.screen.idle_ms());
        // `{...result, id, canControl}`: the fields of the result first, then the two that are set here.
        let mut merged = result.as_object().cloned().unwrap_or_default();
        merged.put("id", viewer_id);
        merged.put("canControl", self.screen.mode() == "control");
        Ok(Value::Object(merged))
    }
}
