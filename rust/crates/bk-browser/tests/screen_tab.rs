//! The browser as a source within Screen: the grants, the session a viewer is bound to, and what ends a viewing. Ported from the second
//! test of `desktop/test/working-tab.test.mjs`. The screen is a stand-in with a mode, a pairing and a short idle time.

mod common;

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::Error;
use bk_browser::{
    engine::{EngineOptions, NativeBrowserEngine},
    screen_tab::{Screen, ScreenTab, Session},
    working::WorkingTab,
};
use bk_core::BoxFuture;
use common::ScriptedPane;
use parking_lot::Mutex;
use serde_json::{Value, json};

struct Stand {
    mode: Mutex<String>,
    paired: AtomicBool,
    stopped: Mutex<Vec<String>>,
    /// The screen ends a viewing that nobody keeps alive: the timer of the device and the tab it ends it on.
    timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    tab: Mutex<Option<std::sync::Weak<ScreenTab>>>,
}

impl Screen for Stand {
    fn mode(&self) -> String {
        self.mode.lock().clone()
    }
    fn paired(&self, _device_id: &str) -> bool {
        self.paired.load(Ordering::SeqCst)
    }
    fn need(&self, mode: &str) -> Result<(), Error> {
        let have = self.mode();
        let rank = |name: &str| ["off", "view", "control"].iter().position(|held| *held == name).unwrap_or(0);
        if rank(&have) >= rank(mode) { Ok(()) } else { Err(Error::new(format!("Screen sharing is off or not allowed to {mode}."))) }
    }
    fn stop(&self, device_id: &str) {
        self.stopped.lock().push(device_id.to_owned());
    }
    fn watch(&self, device_id: &str, ms: u64) {
        let (tab, device) = (self.tab.lock().clone(), device_id.to_owned());
        let task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            if let Some(tab) = tab.and_then(|tab| tab.upgrade()) {
                tab.drop_viewer(Some(&device));
            }
        });
        if let Some(before) = self.timer.lock().replace(task) {
            before.abort();
        }
    }
    fn idle_ms(&self) -> u64 {
        50
    }
    fn pause(&self) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

async fn setup() -> (Arc<Stand>, Arc<WorkingTab>, Arc<ScreenTab>, Arc<NativeBrowserEngine>) {
    let engine = NativeBrowserEngine::new(EngineOptions::default());
    engine.attach_pane(ScriptedPane::new());
    engine.ensure_started(None).await.expect("started");
    let tab = engine.active_tab().expect("a tab").id;
    let working = WorkingTab::new(engine.clone());
    working.target("native", Some(tab), None, None);
    let stand = Arc::new(Stand {
        mode: Mutex::new("off".into()),
        paired: AtomicBool::new(true),
        stopped: Mutex::new(Vec::new()),
        timer: Mutex::new(None),
        tab: Mutex::new(None),
    });
    let screen = ScreenTab::new(stand.clone(), Some(working.clone()));
    *stand.tab.lock() = Some(Arc::downgrade(&screen));
    (stand, working, screen, engine)
}

fn said(error: Error) -> String {
    error.message().to_lowercase()
}

#[tokio::test]
async fn screen_applies_grants_session_binding_and_the_idle_end_and_a_parked_tab_stays_parked() {
    let (stand, working, screen, _engine) = setup().await;
    let session = Arc::new(Session { device_id: "owner-phone".into() });
    let ask = |action: &'static str, options: Value, who: Arc<Session>| {
        let screen = screen.clone();
        async move { screen.call(&who, action, &options, None).await }
    };
    assert!(said(ask("show", json!({}), session.clone()).await.expect_err("off")).contains("off"));
    *stand.mode.lock() = "view".into();
    let first = ask("show", json!({}), session.clone()).await.expect("shown");
    assert!(first["frame"]["jpeg"].is_string());
    assert_eq!(first["canControl"], false);
    let id = first["id"].clone();
    assert!(said(ask("take", json!({"id": id}), session.clone()).await.expect_err("view only")).contains("off"));
    // A session that only has the same device id is not the session the viewer was opened by.
    let twin = Arc::new(Session { device_id: "owner-phone".into() });
    assert!(ask("frame", json!({"id": id}), twin).await.is_err());
    *stand.mode.lock() = "control".into();
    // Control was granted after the viewer opened: a new viewer is made.
    screen.drop_viewer(None);
    for _ in 0..100 {
        if !working.has_viewer() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let shown = ask("show", json!({}), session.clone()).await.expect("shown");
    let id = shown["id"].clone();
    ask("take", json!({"id": id}), session.clone()).await.expect("taken");
    assert!(working.is_paused());
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(ask("frame", json!({"id": id}), session.clone()).await.is_err(), "an idle viewer ended");
    let blocked = working.run("browser_snapshot", |_| async { Ok(json!({})) }, None, false).await.expect_err("still parked");
    assert!(said(blocked).contains("paused"));
    stand.paired.store(false, Ordering::SeqCst);
    assert!(said(ask("show", json!({}), session.clone()).await.expect_err("unpaired")).contains("paired"));
}
