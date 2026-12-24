//! What the tests of this crate share: a Link that is a list of devices, and a way to wait for an ask.

#![allow(dead_code)]

use std::sync::Arc;

use bk_browser::extension::{BrowserTools, Directory};
use parking_lot::Mutex;
use serde_json::{Value, json};

/// A Link with paired devices in a list.
pub struct Devices {
    pub list: Mutex<Vec<Value>>,
    pub offline: Mutex<Vec<String>>,
    pub woke: Mutex<u32>,
    pub files: Mutex<Vec<(String, String, String)>>,
}

impl Devices {
    pub fn new(list: Vec<Value>) -> Arc<Self> {
        Arc::new(Self { list: Mutex::new(list), offline: Mutex::new(Vec::new()), woke: Mutex::new(0), files: Mutex::new(Vec::new()) })
    }

    /// A browser extension: `browser` is what it reported about itself.
    pub fn browser(id: &str, name: &str, state: Value) -> Value {
        json!({"id": id, "kind": "browser", "name": name, "platform": "darwin", "lastSeenAt": 1, "browser": state})
    }
}

impl Directory for Devices {
    fn devices(&self) -> Vec<Value> {
        self.list.lock().clone()
    }
    fn is_live(&self, device_id: &str) -> bool {
        !self.offline.lock().iter().any(|id| id == device_id)
    }
    fn set_browser(&self, device_id: &str, state: &Value) -> bool {
        let mut list = self.list.lock();
        match list.iter_mut().find(|device| device["id"] == device_id && device["kind"] == "browser") {
            Some(device) => {
                device["browser"] = state.clone();
                true
            }
            None => false,
        }
    }
    fn kind(&self, device_id: &str) -> Option<String> {
        self.list.lock().iter().find(|device| device["id"] == device_id).and_then(|device| device["kind"].as_str().map(str::to_owned))
    }
    fn changed(&self) {
        *self.woke.lock() += 1;
    }
    fn own_file(&self, device_id: &str, upload: &str) -> Option<String> {
        self.files.lock().iter().find(|(device, name, _)| device == device_id && name == upload).map(|(_, _, path)| path.clone())
    }
}

/// Waits (in the time the test runs on) until the device has this many asks, and gives them.
pub async fn asks(tools: &BrowserTools, device: &str, count: usize) -> Vec<Value> {
    for _ in 0..200 {
        let asks = tools.asks_for(device);
        if asks.len() >= count {
            return asks;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    panic!("{device} never had {count} asks");
}

// ---- a scripted DevTools peer ------------------------------------------------------------------

use async_trait::async_trait;
use bk_base::Error;
use bk_browser::{
    cdp::CdpError,
    pane::{OpenParams, Pane, PaneEvent, Rect},
};
use tokio::sync::broadcast;

/// The browser pane of the app, played by a script: it answers DevTools commands from what the test gave it, and keeps what it was asked.
pub struct ScriptedPane {
    pub seen: Mutex<Vec<(String, Value)>>,
    answers: Mutex<Vec<(String, Value)>>,
    events: broadcast::Sender<PaneEvent>,
}

impl ScriptedPane {
    /// A pane that is one blank page, 800 by 600, whose picture is a tiny JPEG.
    pub fn new() -> Arc<Self> {
        let pane = Self { seen: Mutex::new(Vec::new()), answers: Mutex::new(Vec::new()), events: broadcast::channel(64).0 };
        let jpeg = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [255u8, 216, 1, 2, 255, 217]);
        let arc = Arc::new(pane);
        arc.answer("Page.getFrameTree", json!({"frameTree": {"frame": {"id": "FRAME"}}}));
        arc.answer("Page.getLayoutMetrics", json!({"cssVisualViewport": {"clientWidth": 800, "clientHeight": 600, "pageX": 0, "pageY": 0}}));
        arc.answer("Page.captureScreenshot", json!({"data": jpeg}));
        arc.answer("Page.createIsolatedWorld", json!({"executionContextId": 1}));
        arc.answer("Runtime.evaluate", json!({"result": {"value": true}}));
        arc
    }

    /// What the pane says for a method from now on.
    pub fn answer(&self, method: &str, result: Value) {
        let mut answers = self.answers.lock();
        answers.retain(|(held, _)| held != method);
        answers.push((method.to_owned(), result));
    }

    /// How many times a method was asked.
    pub fn count(&self, method: &str) -> usize {
        self.seen.lock().iter().filter(|(held, _)| held == method).count()
    }

    /// What was asked, in order.
    pub fn asked(&self) -> Vec<(String, Value)> {
        self.seen.lock().clone()
    }

    /// Tells the host a DevTools event happened.
    pub fn event(&self, method: &str, params: Value) {
        let _ = self.events.send(PaneEvent::DevTools { method: method.to_owned(), params });
    }
}

#[async_trait]
impl Pane for ScriptedPane {
    async fn open(&self, _options: &OpenParams) -> Result<(), Error> {
        Ok(())
    }
    async fn navigate(&self, _url: &str) -> Result<(), Error> {
        Ok(())
    }
    async fn command(&self, method: &str, params: Value) -> Result<Value, CdpError> {
        self.seen.lock().push((method.to_owned(), params));
        Ok(self.answers.lock().iter().find(|(held, _)| held == method).map_or_else(|| json!({}), |(_, result)| result.clone()))
    }
    fn events(&self) -> broadcast::Receiver<PaneEvent> {
        self.events.subscribe()
    }
    async fn bounds(&self) -> Result<Rect, Error> {
        Ok(Rect { x: 0.0, y: 0.0, width: 800.0, height: 600.0 })
    }
    async fn set_bounds(&self, _bounds: Rect) -> Result<(), Error> {
        Ok(())
    }
    async fn picture(&self, _quality: u8) -> Result<Vec<u8>, Error> {
        Ok(vec![255, 216, 1, 2, 255, 217])
    }
    async fn close(&self) -> Result<(), Error> {
        let _ = self.events.send(PaneEvent::Closed);
        Ok(())
    }
}
