//! Playwright's WebKit over its inspector pipe: JSON messages ended by a zero byte. A page lives in a
//! "page proxy"; what is asked of the page itself goes wrapped in `Target.sendMessageToTarget`. Each
//! view gets a context of its own with a proxy that answers nothing, so a page reaches no network.

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use bk_base::{Error, Json as _, Result, Value, json, refuse};
use tokio::io::{AsyncBufReadExt as _, AsyncRead, AsyncWrite, AsyncWriteExt as _, BufReader};
use tokio::time::{Instant, timeout_at};

use super::{METRICS, Shot, View, measured, prepared, process, tap_script};

/// The most one view may take.
const VIEW_TIME: Duration = Duration::from_secs(45);
/// After the load, for scripts that draw on a timer.
const SETTLE: Duration = Duration::from_millis(700);
/// A port nothing listens on: every request of a page ends there.
const NOWHERE: &str = "http://127.0.0.1:9";

struct Wire<R, W> {
    read: BufReader<R>,
    write: W,
    next: u64,
    replies: HashMap<u64, Value>,
    /// The page being drawn: its proxy, its target, whether it waits to be resumed.
    proxy: String,
    target: Option<String>,
    paused: bool,
    /// A target that took over from the first one and still needs its domains.
    fresh: Option<(String, bool)>,
    loaded: bool,
    errors: Vec<String>,
    deadline: Instant,
}

fn gone() -> Error {
    Error::new("WebKit closed before the page was drawn.")
}

impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> Wire<R, W> {
    fn new(read: R, write: W) -> Self {
        Self {
            read: BufReader::new(read),
            write,
            next: 0,
            replies: HashMap::new(),
            proxy: String::new(),
            target: None,
            paused: false,
            fresh: None,
            loaded: false,
            errors: Vec::new(),
            deadline: Instant::now() + VIEW_TIME,
        }
    }

    async fn send(&mut self, message: &Value) -> Result<()> {
        let mut bytes = message.to_string().into_bytes();
        bytes.push(0);
        self.write.write_all(&bytes).await.map_err(|_| gone())?;
        self.write.flush().await.map_err(|_| gone())
    }

    /// Reads and takes in one message, waiting until `until` at most. False when the time passed.
    async fn pump(&mut self, until: Instant) -> Result<bool> {
        let mut bytes = Vec::new();
        // `read_until` keeps what it read when it is dropped only inside `bytes`, so a wait that may
        // end early is only for the first byte.
        match timeout_at(until, self.read.fill_buf()).await {
            Err(_) => return Ok(false),
            Ok(Ok([])) | Ok(Err(_)) => return Err(gone()),
            Ok(Ok(_)) => {}
        }
        match timeout_at(self.deadline, self.read.read_until(0, &mut bytes)).await {
            Ok(Ok(read)) if read > 0 && bytes.pop() == Some(0) => {}
            Ok(_) => return Err(gone()),
            Err(_) => refuse!("The page took too long to draw."),
        }
        if let Ok(message) = serde_json::from_slice::<Value>(&bytes) {
            self.take(message);
        }
        if let Some((target, paused)) = self.fresh.take() {
            for method in ["Page.enable", "Runtime.enable", "Console.enable"] {
                self.ask_target(&target, method, json!({})).await?;
            }
            if paused {
                self.ask(Some(&self.proxy.clone()), "Target.resume", json!({"targetId": target})).await?;
            }
        }
        Ok(true)
    }

    fn take(&mut self, message: Value) {
        if let Some(id) = message.whole("id").and_then(|id| u64::try_from(id).ok()) {
            self.replies.insert(id, message);
            return;
        }
        // A new page's target is announced before the answer that names its proxy.
        let ours = self.proxy.is_empty() || message.text("pageProxyId").is_none_or(|proxy| proxy == self.proxy);
        let params = message.at("params");
        match message.text("method").unwrap_or("") {
            "Target.dispatchMessageFromTarget" if ours => {
                if let Some(inner) = params.text("message").and_then(|text| serde_json::from_str::<Value>(text).ok()) {
                    self.take(inner);
                }
            }
            "Target.targetCreated" if ours => {
                let info = params.at("targetInfo");
                let Some(target) = info.text("targetId").map(str::to_owned) else { return };
                if info.text("type") != Some("page") {
                    return;
                }
                if info.truthy("isProvisional") {
                    self.fresh = Some((target, info.truthy("isPaused")));
                } else {
                    (self.target, self.paused) = (Some(target), info.truthy("isPaused"));
                }
            }
            "Target.didCommitProvisionalTarget" if ours => self.target = params.text("newTargetId").map(str::to_owned),
            "Page.loadEventFired" => self.loaded = true,
            "Console.messageAdded" => {
                let said = params.at("message");
                if said.text("level") == Some("error")
                    && self.errors.len() < 20
                    && let Some(text) = said.text("text")
                {
                    self.errors.push(text.chars().take(300).collect());
                }
            }
            _ => {}
        }
    }

    /// Sends a command and gives its id, without waiting.
    async fn ask(&mut self, proxy: Option<&str>, method: &str, params: Value) -> Result<u64> {
        self.next += 1;
        let id = self.next;
        let mut message = json!({"id": id, "method": method, "params": params});
        if let Some(proxy) = proxy {
            message["pageProxyId"] = json!(proxy);
        }
        self.send(&message).await?;
        Ok(id)
    }

    async fn ask_target(&mut self, target: &str, method: &str, params: Value) -> Result<(u64, u64)> {
        self.next += 1;
        let inner = self.next;
        let message = json!({"id": inner, "method": method, "params": params}).to_string();
        let proxy = self.proxy.clone();
        let outer = self.ask(Some(&proxy), "Target.sendMessageToTarget", json!({"targetId": target, "message": message})).await?;
        Ok((outer, inner))
    }

    async fn reply(&mut self, id: u64, method: &str) -> Result<Value> {
        loop {
            if let Some(reply) = self.replies.remove(&id) {
                if let Some(error) = reply.get("error") {
                    refuse!("WebKit refused {method}: {}", error.text("message").unwrap_or("unknown"));
                }
                return Ok(reply.at("result").clone());
            }
            if !self.pump(self.deadline).await? {
                refuse!("The page took too long to draw.");
            }
        }
    }

    async fn call(&mut self, proxy: Option<&str>, method: &str, params: Value) -> Result<Value> {
        let id = self.ask(proxy, method, params).await?;
        self.reply(id, method).await
    }

    async fn page(&mut self, method: &str, params: Value) -> Result<Value> {
        let target = self.target.clone().ok_or_else(gone)?;
        let (_, inner) = self.ask_target(&target, method, params).await?;
        self.reply(inner, method).await
    }

    async fn value(&mut self, expression: &str) -> Result<String> {
        let answer = self.page("Runtime.evaluate", json!({"expression": expression, "returnByValue": true})).await?;
        Ok(answer.at("result").text("value").unwrap_or("").to_owned())
    }

    /// Takes in messages for a while.
    async fn wait(&mut self, time: Duration) -> Result<()> {
        let until = (Instant::now() + time).min(self.deadline);
        while self.pump(until).await? {}
        Ok(())
    }

    async fn picture(&mut self, view: &View) -> Result<Vec<u8>> {
        let params = json!({"x": 0, "y": 0, "width": view.width, "height": view.height, "coordinateSystem": "Viewport", "format": "jpeg", "quality": 80});
        let answer = self.page("Page.snapshotRect", params).await?;
        let data = answer.text("dataURL").and_then(|url| url.split_once(',')).map(|(_, data)| data).unwrap_or("");
        match STANDARD.decode(data) {
            Ok(bytes) if !bytes.is_empty() => Ok(bytes),
            _ => refuse!("WebKit gave no picture of the page."),
        }
    }

    async fn draw(&mut self, document: &str, view: &View) -> Result<Shot> {
        self.deadline = Instant::now() + VIEW_TIME;
        self.replies.clear();
        self.errors.clear();
        (self.proxy, self.target, self.paused, self.fresh) = (String::new(), None, false, None);
        let context = self.call(None, "Playwright.createContext", json!({"proxyServer": NOWHERE})).await?;
        let context = context.text("browserContextId").ok_or_else(gone)?.to_owned();
        self.next += 1;
        let made = self.next;
        self.send(&json!({"id": made, "method": "Playwright.createPage", "params": {"browserContextId": context}})).await?;
        let proxy = self.reply(made, "Playwright.createPage").await?;
        self.proxy = proxy.text("pageProxyId").ok_or_else(gone)?.to_owned();
        while self.target.is_none() {
            if !self.pump(self.deadline).await? {
                refuse!("WebKit opened no page.");
            }
        }
        let proxy = self.proxy.clone();
        let metrics = json!({"width": view.width, "height": view.height, "fixedLayout": view.width <= 500, "deviceScaleFactor": view.scale});
        self.call(Some(&proxy), "Emulation.setDeviceMetricsOverride", metrics).await?;
        for method in ["Page.enable", "Runtime.enable", "Console.enable"] {
            self.page(method, json!({})).await?;
        }
        let tree = self.page("Page.getResourceTree", json!({})).await?;
        let frame = tree.at("frameTree").at("frame").text("id").ok_or_else(gone)?.to_owned();
        if self.paused {
            let target = self.target.clone().ok_or_else(gone)?;
            self.call(Some(&proxy), "Target.resume", json!({"targetId": target})).await?;
        }
        self.loaded = false;
        let url = format!("data:text/html;charset=utf-8;base64,{}", STANDARD.encode(prepared(document, view.top)));
        self.call(None, "Playwright.navigate", json!({"url": url, "pageProxyId": proxy, "frameId": frame})).await?;
        let loading = Instant::now() + Duration::from_secs(20);
        while !self.loaded && self.pump(loading).await? {}
        self.wait(SETTLE).await?;

        let mut shot = Shot { label: view.label.clone(), width: view.width, height: view.height, ..Shot::default() };
        let answer = self.value(METRICS).await?;
        measured(&mut shot, &answer);
        shot.picture = self.picture(view).await?;
        if !view.tap.is_empty() {
            for selector in &view.tap {
                if self.value(&tap_script(selector)).await? != "ok" {
                    shot.errors.push(format!("Nothing on the page matches {selector}, so it wasn't tapped."));
                }
                self.wait(Duration::from_millis(400)).await?;
            }
            shot.after = Some(self.picture(view).await?);
            let answer = self.value(METRICS).await?;
            measured(&mut shot, &answer);
        }
        for error in std::mem::take(&mut self.errors) {
            if !shot.errors.iter().any(|known| error.contains(known.as_str()) || known.contains(&error)) {
                shot.errors.push(error);
            }
        }
        self.call(None, "Playwright.deleteContext", json!({"browserContextId": context})).await?;
        Ok(shot)
    }
}

pub(super) async fn draw(launcher: &Path, document: &str, views: &[View]) -> Result<Vec<Shot>> {
    // A home of its own, removed afterwards: nothing of the person's is read or kept.
    let home = std::env::temp_dir().join(format!("botkins-webkit-{}", bk_base::uuid()));
    std::fs::create_dir_all(&home).map_err(|error| Error::system(error.to_string()))?;
    let result = async {
        let (mut child, read, write) = process::spawn(launcher, &["--inspector-pipe", "--headless", "--no-startup-window"], &home).await?;
        let mut wire = Wire::new(read, write);
        let drawn = async {
            wire.call(None, "Playwright.enable", json!({})).await?;
            let mut shots = Vec::new();
            for view in views {
                shots.push(wire.draw(document, view).await?);
            }
            Ok(shots)
        }
        .await;
        let _ = wire.ask(None, "Playwright.close", json!({})).await;
        child.end().await;
        drawn
    }
    .await;
    let _ = std::fs::remove_dir_all(&home);
    result
}
