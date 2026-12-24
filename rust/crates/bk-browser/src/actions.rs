//! What the browser tools do: open, navigate, snapshot, click, type, press, scroll, wait, batch,
//! evaluate, raw DevTools, screenshots, tabs.
//!
//! Follows the tool methods of `desktop/desktop/browser/native-engine.mjs`. Every answer has the
//! same fields, in the same order, as the JavaScript host gives, and every refusal the same words.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use base64::Engine as _;
use bk_base::{Error, Json, JsonMut, Map, Value, js, json};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
    ax::{self, AxOptions, BoxRect, Settle},
    cdp::CdpError,
    engine::{MAX_WAIT_MS, NativeBrowserEngine, Tab},
    execution::{Patience, Probe, StepError, Steps, pause, run_sequence, until_ready, validate_condition},
    keys::{PASSIVE_CDP, is_blocked_cdp_method, parse_key_combo},
    policy::assert_safe_navigation_url,
    scripts::{self, SECURE_WORLD_NAME},
};

type R<T> = Result<T, StepError>;

fn truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// `args.key`, or nothing when it isn't there (null counts as there).
fn arg<'a>(args: &'a Value, key: &str) -> Option<&'a Value> {
    args.get(key)
}

/// `Number(args.key)`: nothing there is NaN, null is 0.
fn num(args: &Value, key: &str) -> f64 {
    arg(args, key).map_or(f64::NAN, js::to_number)
}

fn finite(value: f64) -> bool {
    value.is_finite()
}

fn text_arg(args: &Value, key: &str) -> String {
    arg(args, key).filter(|value| truthy(value)).map(js::string).unwrap_or_default()
}

/// A found element: the remote object, its box, and what to call it in the highlight.
struct Located {
    object_id: String,
    rect: Option<BoxRect>,
    label: String,
}

impl NativeBrowserEngine {
    /// Sends a DevTools command to a tab's page.
    pub async fn send(&self, tab: &Tab, method: &str, params: Value, cancel: Option<&CancellationToken>, ms: Option<u64>) -> Result<Value, CdpError> {
        let cdp = self.cdp().map_err(|error| CdpError::new(error.message()))?;
        cdp.send(method, params, tab.options(cancel, ms)).await
    }

    /// Runs one browser tool and gives its answer.
    pub async fn call(&self, name: &str, args: &Value, chat_id: Option<&str>, cancel: Option<&CancellationToken>) -> Result<Value, Error> {
        let empty = json!({});
        let args = if args.is_null() { &empty } else { args };
        let payments = self.payments();
        if name == "browser_tabs" && payments.locked() {
            return Ok(payments.redacted_tabs());
        }
        let _call = self.admit(|| payments.assert_available())?;
        let done = async {
            match name {
                "browser_tabs" => self.tabs_tool(cancel).await,
                "browser_open" => self.open(args, cancel).await,
                "browser_navigate" => self.navigate(args, cancel).await,
                "browser_close_tab" => self.close_tab(args, cancel).await,
                "browser_snapshot" => self.snapshot(args, cancel).await,
                "browser_screenshot" => self.screenshot(args, chat_id, cancel).await,
                "browser_click" => self.click(args, true, cancel).await,
                "browser_type" => self.type_text(args, true, cancel).await,
                "browser_select" => self.select(args, true, cancel).await,
                "browser_press" => self.press(args, true, cancel).await,
                "browser_scroll" => self.scroll(args, cancel).await,
                "browser_wait" => self.wait(args, cancel, false).await,
                "browser_batch" => self.batch(args, cancel).await,
                "browser_eval" => self.eval(args, cancel).await,
                "browser_cdp" => self.raw_cdp(args, cancel).await,
                _ => Err(StepError::new(format!("Unsupported browser tool \"{name}\"."))),
            }
        }
        .await;
        done.map_err(Error::from)
    }

    fn assert_no_blocking_dialog(tab: &Tab) -> R<()> {
        match tab.pending_dialog() {
            Some(dialog) => Err(StepError::new(format!(
                "A browser {} dialog is open (\"{}\"). Inspect it or press Escape before continuing.",
                js::string(dialog.at("type")),
                js::string(dialog.at("message"))
            ))),
            None => Ok(()),
        }
    }

    fn with_dialog(tab: &Tab, out: &mut Map) {
        if let Some(dialog) = tab.pending_dialog() {
            out.insert("dialog".into(), dialog);
        }
    }

    /// Reads the tab's address and title from the page.
    pub async fn refresh_tab_meta(&self, tab: &Tab, cancel: Option<&CancellationToken>) -> Value {
        let read = self
            .send(
                tab,
                "Runtime.evaluate",
                json!({"expression": "({ url: location.href, title: document.title || '' })", "returnByValue": true}),
                cancel,
                Some(2500),
            )
            .await;
        if let Ok(read) = read {
            let value = read.at("result").at("value");
            if truthy(value) {
                tab.with(|state| {
                    state.url = value.filled("url").map_or_else(|| state.url.clone(), str::to_owned);
                    state.title = value.filled("title").unwrap_or("").to_owned();
                });
            }
        }
        json!({"id": tab.id, "title": tab.title(), "url": tab.url(), "active": Some(tab.id) == self.active_tab_id()})
    }

    async fn tabs_tool(&self, cancel: Option<&CancellationToken>) -> R<Value> {
        self.ensure_started(cancel).await?;
        let parked = self.hooks().checkout_parked;
        let mut tabs = Vec::new();
        for tab in self.tabs() {
            if parked.as_ref().is_some_and(|parked| parked(tab.id)) {
                continue;
            }
            let version = tab.navigation_version();
            tabs.push(self.refresh_tab_meta(&tab, cancel).await);
            tab.with(|state| state.payment_listed_version = Some(version));
        }
        Ok(json!({"browser": "native", "kind": "native", "tabs": tabs}))
    }

    async fn navigation_answer(&self, tab: &Tab, args: &Value, cancel: Option<&CancellationToken>) -> R<Value> {
        let meta = self.refresh_tab_meta(tab, cancel).await;
        let mut out = meta.as_object().cloned().unwrap_or_default();
        out.insert("tabId".into(), json!(tab.id));
        Self::with_dialog(tab, &mut out);
        if args.yes("snapshot") {
            let mut ask = Map::new();
            ask.insert("tabId".into(), json!(tab.id));
            if let Some(max) = arg(args, "maxChars") {
                ask.insert("maxChars".into(), max.clone());
            }
            out.insert("snapshot".into(), self.snapshot(&Value::Object(ask), cancel).await?);
        }
        Ok(Value::Object(out))
    }

    fn refused_navigation(tab: &Tab, error_text: &str) -> StepError {
        match tab.with(|state| state.last_blocked.clone()) {
            Some(blocked) => StepError::new(js::string(blocked.at("reason"))),
            None => StepError::new(format!("Navigation failed: {error_text}")),
        }
    }

    /// `_open`: opens a page (`{url, active}`) without the checks of a tool call.
    pub async fn open(&self, args: &Value, cancel: Option<&CancellationToken>) -> R<Value> {
        let safe = assert_safe_navigation_url(args.at("url"), self.options().resolver.as_ref(), self.options().allow_private).await?;
        self.ensure_started(cancel).await?;
        let active = !args.no("active");
        let tab = if self.on_pane() {
            self.resolve_tab(&Value::Null, cancel).await?
        } else {
            let cdp = self.cdp()?;
            let created = cdp.send("Target.createTarget", json!({"url": "about:blank"}), crate::cdp::SendOptions::default().stoppable_by(cancel)).await?;
            self.attach_page_target(created.text("targetId").unwrap_or(""), active, cancel).await?
        };
        tab.with(|state| state.last_blocked = None);
        let nav = self.send(&tab, "Page.navigate", json!({"url": safe}), cancel, None).await?;
        if let Some(text) = nav.filled("errorText") {
            return Err(Self::refused_navigation(&tab, text));
        }
        self.settle(&tab, Settle::default(), cancel).await?;
        self.navigation_answer(&tab, args, cancel).await
    }

    pub(crate) async fn settle(&self, tab: &Tab, settle: Settle, cancel: Option<&CancellationToken>) -> R<()> {
        let cdp = self.cdp()?;
        ax::settle_page(&cdp, tab.session().unwrap_or(""), settle, cancel).await;
        Ok(())
    }

    async fn navigate(&self, args: &Value, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        Self::assert_no_blocking_dialog(&tab)?;
        let action = if truthy(args.at("action")) {
            js::string(args.at("action"))
        } else if truthy(args.at("url")) {
            "goto".to_owned()
        } else {
            "reload".to_owned()
        };
        tab.with(|state| state.last_blocked = None);
        let (resolver, allow_private) = (self.options().resolver.clone(), self.options().allow_private);
        match action.as_str() {
            "goto" => {
                let safe = assert_safe_navigation_url(args.at("url"), resolver.as_ref(), allow_private).await?;
                let nav = self.send(&tab, "Page.navigate", json!({"url": safe}), cancel, None).await?;
                if let Some(text) = nav.filled("errorText") {
                    return Err(Self::refused_navigation(&tab, text));
                }
            }
            "reload" => {
                self.send(&tab, "Page.reload", json!({}), cancel, None).await?;
            }
            "back" | "forward" => {
                let history = self.send(&tab, "Page.getNavigationHistory", json!({}), cancel, None).await?;
                let index = history.at("currentIndex").as_i64().unwrap_or(0) + if action == "back" { -1 } else { 1 };
                let target = usize::try_from(index).ok().and_then(|index| history.list("entries").get(index));
                let Some(target) = target else { return Err(StepError::new(format!("Cannot go {action}: no history entry."))) };
                if let Some(url) = target.filled("url")
                    && url != "about:blank"
                {
                    assert_safe_navigation_url(&Value::String(url.to_owned()), resolver.as_ref(), allow_private).await?;
                }
                self.send(&tab, "Page.navigateToHistoryEntry", json!({"entryId": target.at("id")}), cancel, None).await?;
            }
            _ => return Err(StepError::new(format!("Unknown navigate action \"{action}\"."))),
        }
        tab.with(|state| state.ref_map.clear());
        self.settle(&tab, Settle::default(), cancel).await?;
        self.navigation_answer(&tab, args, cancel).await
    }

    /// `_closeTab`: closes the page `{tabId}` without the checks of a tool call.
    pub async fn close_tab(&self, args: &Value, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        if self.on_pane() {
            self.close().await;
            return Ok(json!({"closed": true, "tabId": tab.id}));
        }
        let cdp = self.cdp()?;
        cdp.send("Target.closeTarget", json!({"targetId": tab.target_id}), crate::cdp::SendOptions::default().stoppable_by(cancel)).await?;
        // The reply can come before the tab is gone: the discovery event drops the exact tab,
        // sometimes before the reply reaches us.
        let still_open = self.tab(tab.id).is_some_and(|held| Arc::ptr_eq(&held, &tab));
        if still_open {
            let (done, finished) = tokio::sync::oneshot::channel::<()>();
            let done = Arc::new(Mutex::new(Some(done)));
            let (target, notify) = (tab.target_id.clone(), done.clone());
            let _event = cdp.on_event(crate::cdp::Filter::Browser, move |method, params, _| {
                if method == "Target.targetDestroyed"
                    && params.text("targetId") == Some(target.as_str())
                    && let Some(done) = notify.lock().take()
                {
                    let _ = done.send(());
                }
            });
            let _closed = cdp.on_close(move |_| {
                if let Some(done) = done.lock().take() {
                    let _ = done.send(());
                }
            });
            if self.tab(tab.id).is_some_and(|held| Arc::ptr_eq(&held, &tab)) {
                let stopped = async {
                    match cancel {
                        Some(cancel) => cancel.cancelled().await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    _ = finished => {}
                    () = tokio::time::sleep(Duration::from_secs(5)) => return Err(StepError::new("Chromium did not finish closing the tab.")),
                    () = stopped => return Err(StepError::stopped()),
                }
            }
        }
        Ok(json!({"closed": true, "tabId": tab.id}))
    }

    /// The isolated world of a tab's main frame, where the engine's own scripts run:
    /// `(execution context id, main frame id)`.
    pub async fn get_isolated_world(&self, tab: &Tab, cancel: Option<&CancellationToken>) -> Result<(i64, String), Error> {
        let tree = self.send(tab, "Page.getFrameTree", json!({}), cancel, None).await?;
        let Some(frame_id) = tree.at("frameTree").at("frame").filled("id").map(str::to_owned) else {
            return Err(Error::new("Could not resolve main frame for isolated world."));
        };
        let world = self
            .send(tab, "Page.createIsolatedWorld", json!({"frameId": frame_id, "worldName": SECURE_WORLD_NAME, "grantUniveralAccess": false}), cancel, None)
            .await?;
        let context = world.at("executionContextId").as_i64().ok_or_else(|| Error::new("Could not resolve main frame for isolated world."))?;
        Ok((context, frame_id))
    }

    async fn locate_element(&self, tab: &Arc<Tab>, args: &Value, cancel: Option<&CancellationToken>, action: &str) -> R<Located> {
        let version = tab.navigation_version();
        let (context, _) = self.get_isolated_world(tab, cancel).await?;
        let click_text = (action == "click").then(|| args.at("text").clone());
        let timeout = arg(args, "timeoutMs").filter(|value| !value.is_null()).map_or(1800.0, js::to_number);
        let (engine, tab) = (self, tab.clone());
        until_ready(
            move || {
                let (tab, click_text) = (tab.clone(), click_text.clone());
                async move {
                    Self::assert_no_blocking_dialog(&tab)?;
                    if version != tab.navigation_version() {
                        return Err(StepError::new("Page navigated while waiting for target."));
                    }
                    let found = engine.target_object(&tab, args.at("ref"), args.at("selector"), click_text.as_ref().unwrap_or(&Value::Null), context, cancel).await?;
                    let Some(object_id) = found else {
                        return Ok(Probe::Retry { error: Some("Target not found.".into()), skippable: truthy(args.at("selector")) });
                    };
                    let answer = engine
                        .send(
                            &tab,
                            "Runtime.callFunctionOn",
                            json!({"objectId": object_id, "functionDeclaration": scripts::locate_function(), "arguments": [{"value": action}], "returnByValue": true}),
                            cancel,
                            None,
                        )
                        .await?;
                    let state = answer.at("result").at("value");
                    if truthy(state.at("matched")) {
                        let named = if truthy(args.at("ref")) { js::string(args.at("ref")) } else { text_arg(args, "selector") };
                        return Ok(Probe::Ready(Located { object_id, rect: BoxRect::from_json(state.at("box")), label: js::head(&named, 24).to_owned() }));
                    }
                    engine.send(&tab, "Runtime.releaseObject", json!({"objectId": object_id}), cancel, None).await?;
                    if !truthy(state) || (truthy(args.at("ref")) && !truthy(state.at("error"))) {
                        return Err(StepError::new("Stale or unavailable target. Take a new snapshot."));
                    }
                    Ok(Probe::Retry { error: state.filled("error").map(str::to_owned), skippable: false })
                }
            },
            Patience { timeout_ms: Some(timeout), stable_ms: 0.0 },
            cancel,
        )
        .await
    }

    /// The remote object of a target named by `ref`, `selector` or visible text, in a world.
    pub async fn target_object(
        &self,
        tab: &Tab,
        reference: &Value,
        selector: &Value,
        text: &Value,
        context: i64,
        cancel: Option<&CancellationToken>,
    ) -> R<Option<String>> {
        if truthy(reference) {
            let key = js::trim(&js::string(reference)).to_owned();
            let Some(entry) = tab.with(|state| state.ref_map.get(&key).cloned()) else {
                return Err(StepError::new(format!("Ref \"{key}\" is stale or unknown (page navigated or not yet snapshotted). Run browser_snapshot first.")));
            };
            let node =
                self.send(tab, "DOM.resolveNode", json!({"backendNodeId": entry.backend_node_id, "executionContextId": context}), cancel, None).await.ok();
            return node
                .as_ref()
                .and_then(|node| node.at("object").filled("objectId"))
                .map(|id| Some(id.to_owned()))
                .ok_or_else(|| StepError::new("Stale ref. Take a new snapshot."));
        }
        let expression = if truthy(selector) {
            format!("document.querySelector({})", js::stringify(&Value::String(js::string(selector))))
        } else if !truthy(text) {
            "document.activeElement".to_owned()
        } else {
            let needle = js::string(text);
            scripts::find_by_text_expression(&js::stringify(&Value::String(js::trim(&needle).to_lowercase())))
        };
        let answer = self.send(tab, "Runtime.evaluate", json!({"expression": expression, "contextId": context, "returnByValue": false}), cancel, None).await?;
        if truthy(selector) && truthy(answer.at("exceptionDetails")) {
            return Err(StepError::new("Invalid target selector."));
        }
        if !truthy(selector) && truthy(text) {
            return Ok(answer.at("result").filled("objectId").map(str::to_owned));
        }
        Ok(answer.at("result").filled("objectId").map(str::to_owned))
    }

    async fn release(&self, tab: &Tab, object_id: &str, cancel: Option<&CancellationToken>) -> R<()> {
        self.send(tab, "Runtime.releaseObject", json!({"objectId": object_id}), cancel, None).await?;
        Ok(())
    }

    /// Reads the page: its text, headings and interactive elements with refs.
    pub async fn snapshot(&self, args: &Value, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        self.refresh_secret_lock(&tab, cancel).await;
        let cdp = self.cdp()?;
        let session = tab.session().unwrap_or("").to_owned();
        let summary = ax::read_page_summary(&cdp, &session, args.at("maxChars"), cancel).await?;
        tab.with(|state| {
            state.url = if summary.url().is_empty() { state.url.clone() } else { summary.url().to_owned() };
            state.title = summary.title().to_owned();
        });
        let nodes = match self.send(&tab, "Accessibility.getFullAXTree", json!({}), cancel, None).await {
            Ok(tree) => tree.list("nodes").to_vec(),
            Err(_) => Vec::new(),
        };
        let secret_locked = tab.secret_lock().is_some();
        let mut world = None;
        if secret_locked && let Ok((context, _)) = self.get_isolated_world(&tab, cancel).await {
            world = Some(context);
        }
        let meta = ax::read_form_control_metadata(&cdp, &session, &nodes, cancel, world, secret_locked).await;
        let (previous, prev_keys) = tab.with(|state| {
            (
                state.ref_map.values().map(|entry| (entry.backend_node_id, entry.r#ref.clone())).collect::<std::collections::HashMap<_, _>>(),
                state.prev_ref_keys.clone(),
            )
        });
        let mut name_ref = |id: i64| Some(previous.get(&id).cloned().unwrap_or_else(|| format!("e{}", self.next_ref.fetch_add(1, Ordering::SeqCst) + 1)));
        let built = ax::build_compact_ax_state(
            &nodes,
            AxOptions { prev_ref_keys: Some(&prev_keys), max_elements: None, dom_meta: Some(&meta), secret_locked, ref_for_node: Some(&mut name_ref) },
        );
        let (url, title) = tab.with(|state| {
            state.ref_map = built.ref_map.clone();
            state.prev_ref_keys = built.ref_keys.clone();
            (state.url.clone(), state.title.clone())
        });
        let page = &summary.0;
        let mut out = Map::new();
        out.insert("tabId".into(), json!(tab.id));
        out.insert("url".into(), json!(url));
        out.insert("title".into(), json!(title));
        for (key, value) in [("headings", page.at("headings")), ("elements", &Value::Array(built.elements.clone()))] {
            out.insert(key.into(), value.clone());
        }
        out.insert("interactiveTree".into(), json!(built.compact_lines.join("\n")));
        for key in ["text", "truncated", "scroll"] {
            if page.has(key) {
                out.insert(key.into(), page.at(key).clone());
            }
        }
        Self::with_dialog(&tab, &mut out);
        Ok(Value::Object(out))
    }

    async fn screenshot(&self, args: &Value, chat_id: Option<&str>, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        self.refresh_secret_lock(&tab, cancel).await;
        if tab.secret_lock().is_some_and(|lock| lock.has_visible_secret) {
            return Err(StepError::new(
                "Refused browser_screenshot: this tab currently displays a securely filled visible secret value. Submit, clear, or navigate away first.",
            ));
        }
        let asked = num(args, "quality");
        let quality = js::round(if asked.is_nan() || asked == 0.0 { 70.0 } else { asked }).clamp(20.0, 90.0);
        let full_page = args.yes("fullPage");
        let shot = self
            .send(
                &tab,
                "Page.captureScreenshot",
                json!({"format": "jpeg", "quality": bk_base::json::number(quality), "captureBeyondViewport": full_page, "fromSurface": true}),
                cancel,
                Some(25_000),
            )
            .await?;
        let bytes = base64::engine::general_purpose::STANDARD.decode(shot.text("data").unwrap_or("")).unwrap_or_default();
        if bytes.is_empty() {
            return Err(StepError::new("Failed to capture browser screenshot."));
        }
        let length = bytes.len();
        let path = match (&self.options().screenshots, &self.options().data_dir) {
            (Some(store), _) => store.save(bytes, chat_id, tab.id).await?,
            (None, Some(dir)) => crate::engine::fallback_screenshot(dir, bytes).await?,
            (None, None) => return Err(StepError::new("No screenshot storage directory is configured.")),
        };
        let meta = self.refresh_tab_meta(&tab, cancel).await;
        Ok(json!({"tabId": tab.id, "path": path, "url": meta.at("url"), "title": meta.at("title"), "bytes": length, "format": "jpeg", "fullPage": full_page}))
    }

    async fn click(&self, args: &Value, settle: bool, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        Self::assert_no_blocking_dialog(&tab)?;
        let clicks = if truthy(args.at("doubleClick")) { 2 } else { 1 };
        let (mut x, mut y) = (num(args, "x"), num(args, "y"));
        let mut rect = None;
        let mut label = String::new();
        if truthy(args.at("ref")) || truthy(args.at("selector")) || truthy(args.at("text")) {
            let found = self.locate_element(&tab, args, cancel, "click").await?;
            label = found.label.clone();
            match found.rect.filter(|rect| finite(rect.cx) && finite(rect.cy)) {
                Some(found_rect) => {
                    x = found_rect.cx;
                    y = found_rect.cy;
                    rect = Some(found_rect);
                }
                None => return Err(StepError::new("Target has no visible click point.")),
            }
            self.release(&tab, &found.object_id, cancel).await?;
        }
        if !finite(x) || !finite(y) {
            return Err(StepError::new("browser_click requires `ref`, `selector`, `text`, or numeric `x` and `y` coordinates."));
        }
        let cdp = self.cdp()?;
        if rect.is_some() {
            ax::show_action_highlight(&cdp, tab.session().unwrap_or(""), rect.as_ref(), &label, cancel).await;
        }
        let (px, py) = (bk_base::json::number(x), bk_base::json::number(y));
        self.send(&tab, "Input.dispatchMouseEvent", json!({"type": "mouseMoved", "x": px, "y": py}), cancel, None).await?;
        self.send(&tab, "Input.dispatchMouseEvent", json!({"type": "mousePressed", "x": px, "y": py, "button": "left", "clickCount": clicks}), cancel, None)
            .await?;
        self.send(&tab, "Input.dispatchMouseEvent", json!({"type": "mouseReleased", "x": px, "y": py, "button": "left", "clickCount": clicks}), cancel, None)
            .await?;
        if settle {
            self.settle(&tab, Settle::quiet(100), cancel).await?;
        } else {
            pause(Duration::from_millis(45), cancel).await?;
        }
        let meta = self.refresh_tab_meta(&tab, cancel).await;
        let mut out = Map::new();
        out.insert("clicked".into(), json!(true));
        out.insert("tabId".into(), json!(tab.id));
        out.insert("x".into(), bk_base::json::number(js::round(x)));
        out.insert("y".into(), bk_base::json::number(js::round(y)));
        out.insert("url".into(), meta.at("url").clone());
        Self::with_dialog(&tab, &mut out);
        Ok(Value::Object(out))
    }

    async fn type_text(&self, args: &Value, settle: bool, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        Self::assert_no_blocking_dialog(&tab)?;
        let Some(text) = args.text("text") else { return Err(StepError::new("browser_type requires a `text` string.")) };
        self.refresh_secret_lock(&tab, cancel).await;
        if tab.secret_lock().is_some() {
            let none = !truthy(args.at("ref")) && !truthy(args.at("selector"));
            if self.is_secret_target(&tab, args.at("ref"), args.at("selector"), none, cancel).await {
                return Err(StepError::new(
                    "Refused browser_type: target element holds a securely filled value. Use use_credential or request_secure_input instead.",
                ));
            }
        }
        let found = self.locate_element(&tab, args, cancel, "type").await?;
        let clear = truthy(args.at("clear"));
        let typed = async {
            if let Some(rect) = &found.rect {
                let cdp = self.cdp()?;
                ax::show_action_highlight(&cdp, tab.session().unwrap_or(""), Some(rect), &found.label, cancel).await;
            }
            let focused = self
                .send(
                    &tab,
                    "Runtime.callFunctionOn",
                    json!({"objectId": found.object_id, "functionDeclaration": scripts::FOCUS_FOR_TYPE, "arguments": [{"value": clear}], "returnByValue": true}),
                    cancel,
                    None,
                )
                .await?;
            if focused.at("result").at("value") != &Value::Bool(true) {
                return Err(StepError::new("Input is not editable or lost focus."));
            }
            if js::len(text) > 0 || clear {
                self.send(&tab, "Input.insertText", json!({"text": text}), cancel, None).await?;
            }
            let written = self
                .send(
                    &tab,
                    "Runtime.callFunctionOn",
                    json!({"objectId": found.object_id, "returnByValue": true, "functionDeclaration": scripts::TEXT_WRITTEN_CHECK, "arguments": [{"value": text}, {"value": clear}]}),
                    cancel,
                    None,
                )
                .await?;
            if written.at("result").at("value") != &Value::Bool(true) {
                return Err(StepError::new("The input did not retain the requested text."));
            }
            Ok::<(), StepError>(())
        }
        .await;
        let _ = self.release(&tab, &found.object_id, cancel).await;
        typed?;
        let submit = truthy(args.at("submit"));
        if submit {
            self.press(&json!({"tabId": tab.id, "key": "Enter"}), false, cancel).await?;
        }
        if settle && submit {
            self.settle(&tab, Settle::quiet(100), cancel).await?;
        }
        let mut out = Map::new();
        out.insert("typed".into(), json!(true));
        out.insert("tabId".into(), json!(tab.id));
        out.insert("length".into(), json!(js::len(text)));
        out.insert("submitted".into(), json!(submit));
        Self::with_dialog(&tab, &mut out);
        Ok(Value::Object(out))
    }

    async fn select(&self, args: &Value, settle: bool, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        Self::assert_no_blocking_dialog(&tab)?;
        if !truthy(args.at("ref")) && !truthy(args.at("selector")) {
            return Err(StepError::new("browser_select requires `ref` or `selector`."));
        }
        self.refresh_secret_lock(&tab, cancel).await;
        if tab.secret_lock().is_some() && self.is_secret_target(&tab, args.at("ref"), args.at("selector"), false, cancel).await {
            return Err(StepError::new(
                "Refused browser_select: target element holds a securely filled value. Use use_credential or request_secure_input instead.",
            ));
        }
        let found = self.locate_element(&tab, args, cancel, "select").await?;
        if let Some(rect) = &found.rect {
            let cdp = self.cdp()?;
            ax::show_action_highlight(&cdp, tab.session().unwrap_or(""), Some(rect), &found.label, cancel).await;
        }
        let mut wanted = Map::new();
        for key in ["value", "label", "index"] {
            if let Some(value) = arg(args, key) {
                wanted.insert(key.into(), value.clone());
            }
        }
        let answer = self
            .send(
                &tab,
                "Runtime.callFunctionOn",
                json!({"objectId": found.object_id, "functionDeclaration": scripts::SELECT_OPTION, "arguments": [{"value": wanted}], "returnByValue": true}),
                cancel,
                None,
            )
            .await?;
        let out = answer.at("result").at("value").clone();
        self.release(&tab, &found.object_id, cancel).await?;
        if !truthy(&out) || truthy(out.at("error")) {
            return Err(StepError::new(out.filled("error").unwrap_or("Selection failed.")));
        }
        if settle {
            let mut again = Map::new();
            again.insert("tabId".into(), json!(tab.id));
            for key in ["selector", "ref"] {
                if let Some(value) = arg(args, key) {
                    again.insert(key.into(), value.clone());
                }
            }
            again.insert("value".into(), out.at("value").clone());
            again.insert("stableMs".into(), json!(100));
            again.insert("timeoutMs".into(), json!(1000));
            self.wait(&Value::Object(again), cancel, false).await?;
        }
        let mut done = Map::new();
        done.insert("selected".into(), json!(true));
        done.insert("tabId".into(), json!(tab.id));
        done.extend(out.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(done))
    }

    async fn press(&self, args: &Value, settle: bool, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        let spec = if truthy(args.at("key")) { js::string(args.at("key")) } else { String::new() };
        let key = parse_key_combo(&spec)?;
        // Escape may dismiss an open dialog.
        if tab.pending_dialog().is_some() && key.key == "Escape" {
            self.send(&tab, "Page.handleJavaScriptDialog", json!({"accept": false}), cancel, None).await?;
            tab.with(|state| state.pending_dialog = None);
            return Ok(json!({"pressed": key.key, "dismissedDialog": true, "tabId": tab.id}));
        }
        Self::assert_no_blocking_dialog(&tab)?;
        self.refresh_secret_lock(&tab, cancel).await;
        if tab.secret_lock().is_some() {
            let safe = ((key.key == "Enter" || key.key == "Escape") && key.modifiers == 0) || (key.key == "Tab" && (key.modifiers == 0 || key.modifiers == 8));
            if !safe && self.is_secret_target(&tab, &Value::Null, &Value::Null, true, cancel).await {
                return Err(StepError::new("Refused browser_press: cannot send keys to a securely filled field."));
            }
        }
        let mut down = Map::new();
        down.insert("type".into(), json!(if key.text.is_some() { "keyDown" } else { "rawKeyDown" }));
        down.insert("key".into(), json!(key.key));
        down.insert("code".into(), json!(key.code));
        down.insert("windowsVirtualKeyCode".into(), json!(key.key_code));
        down.insert("nativeVirtualKeyCode".into(), json!(key.key_code));
        down.insert("modifiers".into(), json!(key.modifiers));
        if let Some(text) = &key.text {
            down.insert("text".into(), json!(text));
            down.insert("unmodifiedText".into(), json!(text));
        }
        self.send(&tab, "Input.dispatchKeyEvent", Value::Object(down), cancel, None).await?;
        let up = json!({"type": "keyUp", "key": key.key, "code": key.code, "windowsVirtualKeyCode": key.key_code, "nativeVirtualKeyCode": key.key_code, "modifiers": key.modifiers});
        self.send(&tab, "Input.dispatchKeyEvent", up, cancel, None).await?;
        if settle && key.key == "Enter" {
            self.settle(&tab, Settle::quiet(100), cancel).await?;
        }
        let mut out = Map::new();
        out.insert("pressed".into(), args.at("key").clone());
        out.insert("tabId".into(), json!(tab.id));
        Self::with_dialog(&tab, &mut out);
        Ok(Value::Object(out))
    }

    async fn scroll(&self, args: &Value, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        Self::assert_no_blocking_dialog(&tab)?;
        let direction = if truthy(args.at("direction")) { args.at("direction").clone() } else { json!("down") };
        let asked = num(args, "amount");
        let amount = (if asked.is_nan() || asked == 0.0 { 600.0 } else { asked }).clamp(50.0, 10_000.0);
        let selector = if truthy(args.at("selector")) { js::stringify(&Value::String(js::string(args.at("selector")))) } else { "null".to_owned() };
        let expression = scripts::scroll_expression(&selector, &js::stringify(&direction), &js::number(amount));
        let answer = self.send(&tab, "Runtime.evaluate", json!({"expression": expression, "returnByValue": true}), cancel, None).await?;
        let out = answer.at("result").at("value");
        if !truthy(out) || truthy(out.at("error")) {
            return Err(StepError::new(out.filled("error").unwrap_or("Scroll failed.")));
        }
        let mut done = Map::new();
        done.insert("scrolled".into(), json!(true));
        done.insert("tabId".into(), json!(tab.id));
        done.insert("direction".into(), direction);
        done.extend(out.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(done))
    }

    /// Waits for a condition on the page (or for a time). With `once`, looks once and gives nothing
    /// when it doesn't hold.
    pub async fn wait(&self, args: &Value, cancel: Option<&CancellationToken>, once: bool) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        Self::assert_no_blocking_dialog(&tab)?;
        if !validate_condition(args, false)? {
            let asked = js::to_number(&args.get("ms").filter(|value| !value.is_null()).cloned().unwrap_or(json!(1000)));
            let ms = (if asked.is_nan() { 0.0 } else { asked }).clamp(0.0, MAX_WAIT_MS);
            pause(Duration::from_secs_f64(ms / 1000.0), cancel).await?;
            return Ok(json!({"waited": true, "ms": bk_base::json::number(ms), "tabId": tab.id}));
        }
        let probe = || async {
            Self::assert_no_blocking_dialog(&tab)?;
            let compares = ["value", "checked", "selectedLabel", "textEquals"].iter().any(|key| !args.at(key).is_null());
            if tab.secret_lock().is_some() && compares {
                return Err(StepError::new("Cannot compare values on a protected tab."));
            }
            let (context, _) = self.get_isolated_world(&tab, cancel).await?;
            let object = if truthy(args.at("ref")) {
                self.target_object(&tab, args.at("ref"), args.at("selector"), args.at("text"), context, cancel).await?
            } else {
                None
            };
            let mut call_args = vec![json!({"value": args})];
            if let Some(object) = &object {
                call_args.push(json!({"objectId": object}));
            }
            let answer = self
                .send(
                    &tab,
                    "Runtime.callFunctionOn",
                    json!({"executionContextId": context, "returnByValue": true, "arguments": call_args, "functionDeclaration": scripts::wait_function()}),
                    cancel,
                    None,
                )
                .await;
            if let Some(object) = &object {
                let _ = self.release(&tab, object, cancel).await;
            }
            let answer = answer?;
            let state = answer.at("result").at("value");
            if !truthy(state) || truthy(state.at("stale")) {
                return Err(StepError::new("Invalid selector or stale ref."));
            }
            if truthy(state.at("protected")) {
                return Err(StepError::new("Cannot compare a protected field."));
            }
            Ok(if truthy(state.at("matched")) { Some(json!({"matched": true, "tabId": tab.id, "url": tab.url()})) } else { None })
        };
        if once {
            return Ok(probe().await?.unwrap_or(Value::Null));
        }
        let patience = Patience {
            timeout_ms: arg(args, "timeoutMs").filter(|value| !value.is_null()).map(js::to_number),
            stable_ms: arg(args, "stableMs").map_or(0.0, |value| if truthy(value) { js::to_number(value) } else { 0.0 }),
        };
        until_ready(|| async { Ok(probe().await?.map_or(Probe::Pending, Probe::Ready)) }, patience, cancel).await
    }

    async fn batch(&self, args: &Value, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        let inner = cancel.map_or_else(CancellationToken::new, CancellationToken::child_token);
        let run = Arc::new(BatchRun {
            engine: self.me(),
            tab: tab.clone(),
            inner: inner.clone(),
            halted: Arc::new(AtomicBool::new(false)),
            navigating: Arc::new(AtomicBool::new(false)),
            version: Mutex::new(tab.navigation_version()),
            max_chars: args.get("maxChars").cloned(),
        });
        let cdp = self.cdp()?;
        let (halted, navigating, stop) = (run.halted.clone(), run.navigating.clone(), inner.clone());
        let _hearing = cdp.on_event(tab.filter(), move |method, params, _| {
            let navigated = method == "Page.navigatedWithinDocument" || (method == "Page.frameNavigated" && !truthy(params.at("frame").at("parentId")));
            if method == "Page.javascriptDialogOpening" || (!navigating.load(Ordering::SeqCst) && navigated) {
                halted.store(true, Ordering::SeqCst);
                stop.cancel();
            }
        });
        let mut result = run_sequence(args, &json!(tab.id), run.as_ref(), cancel).await?;
        if !result.yes("ok") && run.halted.load(Ordering::SeqCst) && !cancel.is_some_and(CancellationToken::is_cancelled) && tab.pending_dialog().is_none() {
            // A search or submit may already have navigated. Never replay the action.
            result.put("navigated", true);
            result.put("error", "Page navigated. Inspect the new page before continuing. Do not repeat the action.");
            if args.yes("snapshot") {
                self.check_working_step(tab.id)?;
                self.settle(&tab, Settle::quiet(150), cancel).await?;
                let mut ask = Map::new();
                ask.insert("tabId".into(), json!(tab.id));
                if let Some(max) = args.get("maxChars") {
                    ask.insert("maxChars".into(), max.clone());
                }
                let snapshot = self.snapshot(&Value::Object(ask), cancel).await?;
                result.put("snapshot", snapshot);
            }
        }
        Ok(result)
    }

    pub fn check_working_step(&self, tab_id: u64) -> Result<(), Error> {
        match self.hooks().check_working_step {
            Some(check) => check(tab_id),
            None => Ok(()),
        }
    }

    async fn eval(&self, args: &Value, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        Self::assert_no_blocking_dialog(&tab)?;
        self.refresh_secret_lock(&tab, cancel).await;
        if tab.secret_lock().is_some() {
            return Err(StepError::new("Refused browser_eval: this tab holds a securely filled value. Submit, clear, or navigate away first."));
        }
        let expression = if truthy(args.at("expression")) { js::string(args.at("expression")) } else { String::new() };
        if js::trim(&expression).is_empty() {
            return Err(StepError::new("browser_eval requires a JavaScript `expression`."));
        }
        self.payments().mark_scripted(&tab);
        let answer = self
            .send(&tab, "Runtime.evaluate", json!({"expression": expression, "returnByValue": true, "awaitPromise": !args.no("awaitPromise")}), cancel, None)
            .await?;
        if truthy(answer.at("exceptionDetails")) {
            let details = answer.at("exceptionDetails");
            let said = [details.at("exception").at("description"), details.at("text")]
                .into_iter()
                .find(|value| truthy(value))
                .map_or_else(|| "JavaScript evaluation error".to_owned(), js::string);
            return Err(StepError::new(js::head(&said, 600)));
        }
        let value = answer.at("result").at("value");
        Ok(json!({"tabId": tab.id, "value": if value.is_null() { Value::Null } else { value.clone() }}))
    }

    async fn raw_cdp(&self, args: &Value, cancel: Option<&CancellationToken>) -> R<Value> {
        let tab = self.resolve_tab(args.at("tabId"), cancel).await?;
        self.refresh_secret_lock(&tab, cancel).await;
        if tab.secret_lock().is_some() {
            return Err(StepError::new("Refused browser_cdp: this tab holds a securely filled value. Submit, clear, or navigate away first."));
        }
        let method = js::trim(&if truthy(args.at("method")) { js::string(args.at("method")) } else { String::new() }).to_owned();
        if is_blocked_cdp_method(&method) {
            return Err(StepError::new(format!("CDP method \"{method}\" is blocked on the built-in browser for security.")));
        }
        let params = if args.at("params").is_object() { args.at("params").clone() } else { json!({}) };
        if method == "Page.navigate" && truthy(params.at("url")) {
            assert_safe_navigation_url(params.at("url"), self.options().resolver.as_ref(), self.options().allow_private).await?;
        }
        let hooks = (!PASSIVE_CDP.contains(&method.as_str())).then(|| self.payments().mark_scripted(&tab));
        let result = match self.send(&tab, &method, params.clone(), cancel, None).await {
            Ok(result) => result,
            Err(error) => {
                // A lost answer can leave a registration without a way to take it back.
                if let Some(hooks) = &hooks
                    && error.code != Some(-32601)
                {
                    hooks.unknown.store(true, Ordering::SeqCst);
                }
                return Err(error.into());
            }
        };
        if let Some(hooks) = &hooks {
            match method.as_str() {
                "Page.addScriptToEvaluateOnNewDocument" | "Page.addScriptToEvaluateOnLoad" => match result.filled("identifier") {
                    Some(id) => {
                        hooks.scripts.lock().insert(id.to_owned(), method.replace("Page.add", "Page.remove"));
                    }
                    None => hooks.unknown.store(true, Ordering::SeqCst),
                },
                "Page.removeScriptToEvaluateOnNewDocument" | "Page.removeScriptToEvaluateOnLoad" => {
                    hooks.scripts.lock().remove(&js::string(params.at("identifier")));
                }
                "Runtime.addBinding" => {
                    hooks.bindings.lock().insert(js::string(params.at("name")));
                }
                "Runtime.removeBinding" => {
                    hooks.bindings.lock().remove(&js::string(params.at("name")));
                }
                "Network.setRequestInterception" => {
                    hooks.interception.store(params.at("patterns").as_array().is_none_or(|patterns| !patterns.is_empty()), Ordering::SeqCst)
                }
                // `Fetch` belongs to the request guard. It is never disabled.
                "Fetch.enable" => hooks.unknown.store(true, Ordering::SeqCst),
                _ => {}
            }
        }
        Ok(json!({"tabId": tab.id, "method": method, "result": result}))
    }

    /// Whether the page may hold work that a restart would lose: only a yes or no leaves the
    /// isolated world; frames or editors it can't see count as work.
    pub async fn has_pending_edits(&self, tab: &Tab, cancel: Option<&CancellationToken>) -> bool {
        let check = async {
            let (context, _) = self.get_isolated_world(tab, cancel).await.ok()?;
            let answer = self
                .send(
                    tab,
                    "Runtime.callFunctionOn",
                    json!({"executionContextId": context, "returnByValue": true, "functionDeclaration": scripts::HAS_PENDING_EDITS}),
                    cancel,
                    Some(1500),
                )
                .await
                .ok()?;
            Some(answer.at("result").at("value") != &Value::Bool(false))
        };
        check.await.unwrap_or(true)
    }
}

/// A batch while it runs: one tab, stopped when the page navigates or a dialog opens.
struct BatchRun {
    engine: Arc<NativeBrowserEngine>,
    tab: Arc<Tab>,
    inner: CancellationToken,
    halted: Arc<AtomicBool>,
    navigating: Arc<AtomicBool>,
    version: Mutex<u64>,
    max_chars: Option<Value>,
}

#[async_trait]
impl Steps for BatchRun {
    async fn perform(&self, action: &str, rest: Value, probe: bool) -> R<Value> {
        self.engine.check_working_step(self.tab.id)?;
        let mut input = rest.as_object().cloned().unwrap_or_default();
        input.insert("tabId".into(), json!(self.tab.id));
        let input = Value::Object(input);
        let cancel = Some(&self.inner);
        self.navigating.store(action == "navigate", Ordering::SeqCst);
        let engine = &self.engine;
        let done = match action {
            "click" => engine.click(&input, false, cancel).await,
            "type" => engine.type_text(&input, false, cancel).await,
            "select" => engine.select(&input, false, cancel).await,
            "press" => engine.press(&input, false, cancel).await,
            "scroll" => engine.scroll(&input, cancel).await,
            "wait" => engine.wait(&input, cancel, probe).await,
            "navigate" => engine.navigate(&input, cancel).await,
            _ => Ok(Value::Null),
        };
        self.navigating.store(false, Ordering::SeqCst);
        match done {
            Ok(value) => Ok(value),
            Err(error) => {
                if self.tab.pending_dialog().is_some() {
                    return Err(StepError::new("Browser dialog opened. Inspect the tab."));
                }
                if self.halted.load(Ordering::SeqCst) {
                    return Err(StepError::new("Page navigated. Take a new snapshot."));
                }
                Err(error)
            }
        }
    }

    async fn guard(&self, navigated: bool) -> R<()> {
        self.engine.check_working_step(self.tab.id)?;
        if navigated {
            *self.version.lock() = self.tab.navigation_version();
        }
        if self.tab.pending_dialog().is_some() {
            return Err(StepError::new("Browser dialog opened. Inspect the tab."));
        }
        if *self.version.lock() != self.tab.navigation_version() || self.halted.load(Ordering::SeqCst) {
            return Err(StepError::new("Page navigated. Take a new snapshot."));
        }
        let cancel = Some(&self.inner);
        let (context, _) = self.engine.get_isolated_world(&self.tab, cancel).await?;
        let state = self
            .engine
            .send(&self.tab, "Runtime.evaluate", json!({"contextId": context, "expression": scripts::OPEN_DIALOG_CHECK, "returnByValue": true}), cancel, None)
            .await?;
        if state.at("result").at("value") != &Value::Bool(false) {
            return Err(StepError::new("Page dialog or unavailable document. Inspect the tab."));
        }
        Ok(())
    }

    async fn snapshot(&self) -> R<Value> {
        let mut ask = Map::new();
        ask.insert("tabId".into(), json!(self.tab.id));
        if let Some(max) = &self.max_chars {
            ask.insert("maxChars".into(), max.clone());
        }
        self.engine.snapshot(&Value::Object(ask), Some(&self.inner)).await
    }
}
