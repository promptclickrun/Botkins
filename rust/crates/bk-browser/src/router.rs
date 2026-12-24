//! The browser router that sits behind the browser tools: it picks the browser (a paired extension or the built-in Chromium), remembers
//! which tab a chat works in, checks what comes back, and gives a snapshot as a change from the one before when asked.
//!
//! Follows desktop/desktop/browser/router.mjs, with `guardWorkingTools` of working-tab.mjs folded in: every call, bind, fill and payment
//! goes through the working tab's lane.
//!
//! Security boundaries:
//! - Protected fills have host-only entry points. They are never reachable through [`BrowserRouter::call`].
//! - Unattended runs (routines, tasks, workflows, helpers, subagents, panel refreshes) cannot use the built-in engine, nor can they call
//!   `browser_eval` or `browser_cdp`.
//! - Member and shared turns are refused at the listing and at the call.

use std::{
    collections::HashSet,
    future::Future,
    sync::{Arc, LazyLock, OnceLock},
};

use async_trait::async_trait;
use base64::Engine as _;
use bk_base::{Error, Json, JsonMut, Map, Value, js, json, json::json as obj};
use parking_lot::{Mutex, RwLock};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::{
    engine::NativeBrowserEngine,
    execution::{prepare_batch, stopped, validate_condition},
    secure::{FillOptions, SecureError},
    working::WorkingTab,
};

const NATIVE_ALIASES: [&str; 6] = ["native", "built-in", "builtin", "built-in chromium", "chromium", "local"];
const UNATTENDED_BLOCKED_TOOLS: [&str; 2] = ["browser_eval", "browser_cdp"];
const MAX_PINS: usize = 256;

/// The tools of the browser, as the bots are told of them (`BROWSER_TOOLS` in link/browser.mjs), in order.
pub fn browser_tools() -> &'static [Value] {
    static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| serde_json::from_str(include_str!("browser_tools.json")).unwrap_or_default());
    &TOOLS
}

/// Whether a browser selector names the built-in Chromium.
pub fn is_native_selector(selector: &Value) -> bool {
    selector.as_str().is_some_and(|text| !text.is_empty() && NATIVE_ALIASES.contains(&js::trim(text).to_lowercase().as_str()))
}

/// What a call to a tool knows of who made it.
#[derive(Clone, Default)]
pub struct Context {
    /// Ends when nobody waits for the answer.
    pub cancel: Option<CancellationToken>,
    pub bot_id: Option<String>,
    pub chat_id: Option<String>,
    /// A routine, task, workflow, helper, subagent or panel refresh: no person is there.
    pub unattended: bool,
    pub member: bool,
    /// The host's mark of one purchase, for the built-in browser's payment lock. It stays on this
    /// computer: no page and no paired browser is told of it.
    pub purchase: Option<String>,
}

/// What a bind or a fill is told of who asks.
#[derive(Clone, Copy, Default)]
pub struct Access {
    pub member: bool,
    pub unattended: bool,
}

/// The paired browsers (Chromium extensions) that the router can use. Every method has the answer of a host without them.
#[async_trait]
pub trait Extension: Send + Sync {
    /// The paired browsers that are known: `{id, name, connected, enabled, kind, batchV1, ...}`.
    fn devices(&self) -> Vec<Value>;
    /// Makes a tool call on a paired browser.
    async fn call(&self, name: &str, args: Value, context: &Context) -> Result<Value, Error>;
    async fn secure_fill(&self, _device_id: &Value, _payload: &Value, _context: &Context) -> Result<Value, SecureError> {
        Err(Error::new("No connected Botkins Chromium extension is available for credential fill.").into())
    }
    async fn payment_inspect(&self, _device_id: &Value, _payload: &Value, _context: &Context) -> Result<Value, SecureError> {
        Err(Error::new("No connected Botkins Chromium extension is available for payment checkout inspection.").into())
    }
    async fn payment_lpt_fill(&self, _device_id: &Value, _payload: &Value, _context: &Context) -> Result<Value, SecureError> {
        Err(Error::new("No connected Botkins Chromium extension is available for Link Pay Token checkout.").into())
    }
    async fn payment_card_fill(&self, _device_id: &Value, _payload: &Value, _context: &Context) -> Result<Value, SecureError> {
        Err(Error::new("No connected Botkins Chromium extension is available for virtual card checkout.").into())
    }
}

/// What the checkout gives the built-in browser: the entry points a payment uses. A host without a checkout answers with the refusal.
#[async_trait]
pub trait NativeCheckout: Send + Sync {
    async fn payment_inspect(&self, _payload: &Value, _context: &Context) -> Result<Value, Error> {
        Err(not_updated())
    }
    async fn payment_lpt_fill(&self, _payload: &Value, _context: &Context) -> Result<Value, Error> {
        Err(not_updated())
    }
    async fn payment_card_fill(&self, _payload: &Value, _context: &Context) -> Result<Value, Error> {
        Err(not_updated())
    }
    async fn payment_shop_checkout(&self, _payload: &Value, _context: &Context) -> Result<Value, Error> {
        Err(not_updated())
    }
    async fn payment_profile_fill(&self, _payload: &Value, _context: &Context) -> Result<Value, Error> {
        Err(not_updated())
    }
}

fn not_updated() -> Error {
    Error::new("Update the built-in browser or use a paired Chromium extension for checkout.")
}

fn owner_only() -> Error {
    Error::new("Browser tools are restricted to the host owner.")
}

fn interactive_only() -> Error {
    Error::new("The built-in browser is only available in interactive owner chats.")
}

fn turned_off() -> Error {
    Error::new("The built-in browser is turned off. Enable \"Built-in browser on this computer\" in Settings first.")
}

/// A paired browser that is connected, enabled, and not the built-in one.
fn online(device: &Value) -> bool {
    device.is_object() && !device.no("connected") && !device.no("enabled") && device.text("kind") != Some("native")
}

fn digest(value: &Value) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(js::stringify(value).as_bytes()))
}

fn digest_text(text: &str) -> String {
    digest(&Value::String(text.to_owned()))
}

fn tab_of(result: &Value) -> Option<&Value> {
    [result.at("tabId"), result.at("id")].into_iter().find(|value| !value.is_null())
}

/// The fingerprints of the last snapshot of a tab: never a second copy of page content or field values.
#[derive(Clone, Default)]
struct Last {
    hashes: Vec<(String, String)>,
    text: String,
    lines: Vec<String>,
    url: String,
}

#[derive(Clone)]
struct Pin {
    browser: String,
    tab_id: u64,
    last: Option<Last>,
}

/// A snapshot as what changed since the last one of the tab, when asked and when the page is the same.
fn snapshot_delta(snap: Value, pin: &mut Pin, enabled: bool) -> Value {
    let (Some(elements), Some(text)) = (snap.at("elements").as_array(), snap.text("text")) else { return snap };
    let lines: Vec<&str> = text.split('\n').collect();
    let previous = pin.last.take();
    let hashes: Vec<(String, String)> = elements
        .iter()
        .map(|element| {
            let mut rest = element.as_object().cloned().unwrap_or_default();
            rest.shift_remove("ref");
            rest.shift_remove("isNew");
            (js::string(element.at("ref")), digest(&Value::Object(rest)))
        })
        .collect();
    let now = Last {
        hashes: hashes.clone(),
        text: digest_text(text),
        lines: lines.iter().take(500).map(|line| digest_text(line)).collect(),
        url: digest_text(&if json::truthy(snap.at("url")) { js::string(snap.at("url")) } else { String::new() }),
    };
    pin.last = Some(now.clone());
    let Some(previous) = previous.filter(|previous| enabled && previous.url == now.url) else { return snap };
    let find = |list: &[(String, String)], reference: &str| list.iter().find(|(held, _)| held == reference).map(|(_, hash)| hash.clone());
    let changed_elements: Vec<Value> = elements
        .iter()
        .filter(|element| find(&hashes, &js::string(element.at("ref"))) != find(&previous.hashes, &js::string(element.at("ref"))))
        .cloned()
        .collect();
    let removed: Vec<Value> =
        previous.hashes.iter().filter(|(reference, _)| find(&hashes, reference).is_none()).map(|(reference, _)| Value::String(reference.clone())).collect();
    let text_changed = now.text != previous.text;
    let changed = if text_changed {
        lines
            .iter()
            .enumerate()
            .filter(|(index, line)| previous.lines.get(*index).map(String::as_str) != Some(digest_text(line).as_str()))
            .map(|(_, line)| *line)
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        String::new()
    };
    let mut out = snap.as_object().cloned().unwrap_or_default();
    out.shift_remove("interactiveTree");
    let truncated = json::truthy(snap.at("truncated")) || js::len(&changed) > 2500;
    out.put("delta", true);
    out.put("textChanged", text_changed);
    out.put("removedRefs", removed);
    out.put("elements", changed_elements);
    out.put("text", js::head(&changed, 2500));
    out.put("truncated", truncated);
    Value::Object(out)
}

/// Whether a wait asks for more than the extension's older waits could do.
fn needs_new_wait(args: &Value) -> bool {
    ["ref", "value", "checked", "selectedLabel", "textEquals", "state", "stableMs"].iter().any(|key| !args.at(key).is_null())
        || (json::truthy(args.at("urlContains")) && (json::truthy(args.at("selector")) || json::truthy(args.at("text"))))
}

type Source<T> = Arc<dyn Fn() -> Option<Arc<T>> + Send + Sync>;

/// Routes browser tools to paired browsers and the built-in one.
pub struct BrowserRouter {
    extension: Source<dyn Extension>,
    engine: Option<Arc<NativeBrowserEngine>>,
    enabled: Arc<dyn Fn() -> bool + Send + Sync>,
    working: OnceLock<Arc<WorkingTab>>,
    checkout: RwLock<Option<Arc<dyn NativeCheckout>>>,
    pins: Mutex<Vec<(String, Pin)>>,
}

impl BrowserRouter {
    /// A router. `extension` gives the paired browsers when there are any, and `enabled` says whether the built-in browser is switched on.
    pub fn new(extension: Source<dyn Extension>, engine: Option<Arc<NativeBrowserEngine>>, enabled: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
        Self { extension, engine, enabled, working: OnceLock::new(), checkout: RwLock::new(None), pins: Mutex::new(Vec::new()) }
    }

    /// Puts every call through the working tab's lane. Once, when the host starts.
    pub fn guard(&self, working: Arc<WorkingTab>) {
        let _ = self.working.set(working);
    }

    /// Gives the checkout's entry points for the built-in browser.
    pub fn set_checkout(&self, checkout: Arc<dyn NativeCheckout>) {
        *self.checkout.write() = Some(checkout);
    }

    /// The working tab the router goes through.
    pub fn working(&self) -> Option<&Arc<WorkingTab>> {
        self.working.get()
    }

    /// The built-in browser.
    pub fn engine(&self) -> Option<&Arc<NativeBrowserEngine>> {
        self.engine.as_ref()
    }

    fn extension(&self) -> Option<Arc<dyn Extension>> {
        (self.extension)()
    }

    fn has_enabled_extension(&self) -> bool {
        self.extension().is_some_and(|extension| extension.devices().iter().any(online))
    }

    /// Whether the built-in browser is on, and there is one.
    pub fn is_native_on(&self) -> bool {
        self.engine.is_some() && (self.enabled)()
    }

    /// The connected browsers: paired extensions first, then the built-in Chromium in interactive owner turns when it is on.
    pub fn devices(&self, unattended: bool, member: bool) -> Vec<Value> {
        let mut list: Vec<Value> = self.extension().map(|extension| extension.devices().into_iter().filter(online).collect()).unwrap_or_default();
        if !unattended
            && !member
            && self.is_native_on()
            && let Some(engine) = &self.engine
        {
            let status = engine.status(true);
            let name = if json::truthy(status.at("name")) { status.at("name").clone() } else { "Built-in Chromium".into() };
            list.push(obj!({
                "id": "native", "name": name, "kind": "native", "batchV1": true,
                "connected": json::truthy(status.at("available")), "enabled": true, "running": json::truthy(status.at("running")),
                "tabs": if status.at("tabs").is_null() { Value::from(0) } else { status.at("tabs").clone() },
                "visible": json::truthy(status.at("visible")), "persistent": json::truthy(status.at("persistent")),
                "displayMode": status.at("displayMode"),
                "supportsCredentialFill": true
            }));
        }
        list
    }

    /// Runs `work` as the lane's tool `name`. Called inside the lane already, it runs at once.
    async fn lane<F, Fut>(&self, name: &str, work: F) -> Result<Value, Error>
    where
        F: FnOnce() -> Fut + Send,
        Fut: Future<Output = Result<Value, Error>> + Send,
    {
        match self.working.get() {
            Some(working) => working.run(name, |_check| work(), None, false).await,
            None => work().await,
        }
    }

    /// Makes sure a native bind or fill is allowed.
    fn native_access(&self, access: Access) -> Result<&Arc<NativeBrowserEngine>, Error> {
        if access.member {
            return Err(owner_only());
        }
        if access.unattended {
            return Err(interactive_only());
        }
        match &self.engine {
            Some(engine) if self.is_native_on() => Ok(engine),
            _ => Err(turned_off()),
        }
    }

    /// Binds `(tabId, liveOrigin, docToken)` on the built-in browser before credential fill. Nothing for another browser.
    pub async fn bind_tab(
        &self,
        device_id: &Value,
        tab_id: &Value,
        expected_origin: &Value,
        allow_local_http: bool,
        access: Access,
        fill: FillOptions<'_>,
    ) -> Result<Option<Value>, SecureError> {
        if !is_native_selector(device_id) {
            return Ok(None);
        }
        let engine = self.native_access(access)?;
        if let Some(working) = self.working.get() {
            working.check_snapshot("bindTab", tab_id)?;
        }
        match self.lane_secure("bindTab", engine.with_credential_access(engine.bind_tab(tab_id, expected_origin, allow_local_http, fill))).await {
            Some(done) => done.map(Some),
            None => Ok(None),
        }
    }

    /// [`Self::lane_secure`] for a call that always runs.
    async fn secure_lane<Fut>(&self, name: &str, work: Fut) -> Result<Value, SecureError>
    where
        Fut: Future<Output = Result<Value, SecureError>> + Send,
    {
        self.lane_secure(name, work).await.unwrap_or(Ok(Value::Null))
    }

    /// A secure fill keeps the errors of its own kind, so it goes through the lane here and not through [`Self::lane`].
    async fn lane_secure<Fut>(&self, name: &str, work: Fut) -> Option<Result<Value, SecureError>>
    where
        Fut: Future<Output = Result<Value, SecureError>> + Send,
    {
        let slot: Arc<Mutex<Option<Result<Value, SecureError>>>> = Arc::default();
        let held = slot.clone();
        let outcome = self
            .lane(name, || async move {
                let done = work.await;
                let refusal = done.as_ref().err().map(|error| Error::new(error.message.clone()));
                *held.lock() = Some(done);
                match refusal {
                    Some(error) => Err(error),
                    None => Ok(Value::Null),
                }
            })
            .await;
        let kept = slot.lock().take();
        match (kept, outcome) {
            (Some(done), _) => Some(done),
            (None, Err(error)) => Some(Err(SecureError::from(error))),
            (None, Ok(_)) => None,
        }
    }

    /// The dedicated vault fill path: paired extensions and the built-in Chromium.
    pub async fn secure_fill(
        &self,
        device_id: &Value,
        payload: &Value,
        access: Access,
        context: &Context,
        fill: FillOptions<'_>,
    ) -> Result<Value, SecureError> {
        if is_native_selector(device_id) {
            let engine = self.native_access(access)?;
            if let Some(working) = self.working.get() {
                working.check_snapshot("secureFill", payload.at("tabId"))?;
            }
            return match self.lane_secure("secureFill", engine.with_credential_access(engine.secure_fill(payload, fill))).await {
                Some(done) => done,
                None => Ok(Value::Null),
            };
        }
        let Some(extension) = self.extension() else {
            return Err(Error::new("No connected Botkins Chromium extension is available for credential fill.").into());
        };
        self.secure_lane("secureFill", extension.secure_fill(device_id, payload, context)).await
    }

    async fn native_payment(&self, method: &'static str, payload: &Value, context: &Context) -> Result<Value, Error> {
        if context.member {
            return Err(owner_only());
        }
        if context.unattended {
            return Err(interactive_only());
        }
        if !self.is_native_on() {
            return Err(Error::new("The built-in browser is turned off."));
        }
        let Some(checkout) = self.checkout.read().clone() else { return Err(not_updated()) };
        if let Some(working) = self.working.get() {
            working.check_snapshot(method, payload.at("tabId"))?;
        }
        self.lane(method, || async move {
            match method {
                "paymentInspect" => checkout.payment_inspect(payload, context).await,
                "paymentLptFill" => checkout.payment_lpt_fill(payload, context).await,
                "paymentCardFill" => checkout.payment_card_fill(payload, context).await,
                "paymentShopCheckout" => checkout.payment_shop_checkout(payload, context).await,
                _ => checkout.payment_profile_fill(payload, context).await,
            }
        })
        .await
    }

    /// What a native payment's error says to a caller: the code the checkout gave it, and whether the
    /// browser kept the tab protected (the JavaScript error carries both as properties).
    fn payment_error(&self, error: Error) -> SecureError {
        let protected = error.code().is_some() && self.engine.as_ref().is_some_and(|engine| engine.payments().locked());
        let mut out = SecureError::from(error.clone());
        out.secure_code = error.code().map(str::to_owned);
        out.secret_tab_protected = protected;
        out
    }

    pub async fn payment_inspect(&self, device_id: &Value, payload: &Value, context: &Context) -> Result<Value, SecureError> {
        if device_id.as_str() == Some("native") {
            return self.native_payment("paymentInspect", payload, context).await.map_err(|error| self.payment_error(error));
        }
        let Some(extension) = self.extension() else {
            return Err(Error::new("No connected Botkins Chromium extension is available for payment checkout inspection.").into());
        };
        if is_native_selector(device_id) {
            return Err(Error::new("Use the exact browser ID \"native\" for built-in checkout.").into());
        }
        self.secure_lane("paymentInspect", extension.payment_inspect(device_id, payload, context)).await
    }

    pub async fn payment_profile_fill(&self, device_id: &Value, payload: &Value, context: &Context) -> Result<Value, Error> {
        if device_id.as_str() != Some("native") {
            return Err(Error::new("Checkout profile fill requires the native browser."));
        }
        self.native_payment("paymentProfileFill", payload, context).await
    }

    pub async fn payment_shop_checkout(&self, device_id: &Value, payload: &Value, context: &Context) -> Result<Value, Error> {
        if device_id.as_str() != Some("native") {
            return Err(Error::new("Shop checkout requires the native browser."));
        }
        self.native_payment("paymentShopCheckout", payload, context).await
    }

    pub async fn payment_lpt_fill(&self, device_id: &Value, payload: &Value, context: &Context) -> Result<Value, SecureError> {
        if device_id.as_str() == Some("native") {
            return self.native_payment("paymentLptFill", payload, context).await.map_err(|error| self.payment_error(error));
        }
        let Some(extension) = self.extension() else {
            return Err(Error::new("No connected Botkins Chromium extension is available for Link Pay Token checkout.").into());
        };
        if is_native_selector(device_id) {
            return Err(Error::new("Use the exact browser ID \"native\" for built-in checkout.").into());
        }
        self.secure_lane("paymentLptFill", extension.payment_lpt_fill(device_id, payload, context)).await
    }

    pub async fn payment_card_fill(&self, device_id: &Value, payload: &Value, context: &Context) -> Result<Value, SecureError> {
        if device_id.as_str() == Some("native") {
            return self.native_payment("paymentCardFill", payload, context).await.map_err(|error| self.payment_error(error));
        }
        let Some(extension) = self.extension() else {
            return Err(Error::new("No connected Botkins Chromium extension is available for virtual card checkout.").into());
        };
        if is_native_selector(device_id) {
            return Err(Error::new("Use the exact browser ID \"native\" for built-in checkout.").into());
        }
        self.secure_lane("paymentCardFill", extension.payment_card_fill(device_id, payload, context)).await
    }

    /// The tools for this turn: each is `{name, description, parameters, readOnly, source: "browser"}`.
    pub fn tools(&self, unattended: bool, member: bool) -> Vec<Value> {
        if member {
            return Vec::new();
        }
        let has_extension = self.has_enabled_extension();
        let has_native = !unattended && self.is_native_on();
        if !has_extension && !has_native {
            return Vec::new();
        }
        let restart = obj!({
            "name": "browser_restart",
            "description": "Restart built-in Chromium after owner confirmation. Closes all built-in tabs and loses unsaved work.",
            "parameters": {"type": "object", "properties": {}, "additionalProperties": false}
        });
        let mut all: Vec<&Value> = browser_tools().iter().collect();
        if has_native {
            all.push(&restart);
        }
        all.into_iter()
            .filter(|tool| !(unattended && UNATTENDED_BLOCKED_TOOLS.contains(&tool.text("name").unwrap_or_default())))
            .map(|tool| obj!({"name": tool.at("name"), "description": tool.at("description"), "parameters": tool.at("parameters"), "readOnly": tool.yes("readOnly"), "source": "browser"}))
            .collect()
    }

    /// Restarts the built-in Chromium after `confirm` says yes (it is given the number of tabs). Nothing may have changed meanwhile.
    pub async fn restart_native<F, Fut>(&self, context: &Context, confirm: F) -> Result<Value, Error>
    where
        F: FnOnce(usize) -> Fut + Send,
        Fut: Future<Output = Result<bool, Error>> + Send,
    {
        let Some(engine) = self.engine.clone() else { return Err(Error::new("Finish the active browser task before restarting Chromium.")) };
        let cancel = context.cancel.as_ref();
        let idle = || {
            !context.member
                && !context.unattended
                && !cancel.is_some_and(CancellationToken::is_cancelled)
                && self.is_native_on()
                && !engine.busy()
                && !engine.payments().locked()
                && !engine.payments().busy()
        };
        let ready = || idle() && !engine.tabs().iter().any(|tab| tab.secret_lock().is_some());
        if idle() {
            for tab in engine.tabs() {
                if tab.secret_lock().is_some() {
                    engine.refresh_secret_lock(&tab, cancel).await;
                }
            }
        }
        if !ready() {
            return Err(Error::new("Finish the active browser task before restarting Chromium."));
        }
        let previous = engine.cdp().ok();
        let fingerprint = || js::stringify(&Value::Array(engine.tabs().iter().map(|tab| obj!([tab.id, tab.navigation_version()])).collect()));
        let before = fingerprint();
        let count = engine.tabs().len();
        let same_pipe = || match (&previous, engine.cdp()) {
            (Some(previous), Ok(now)) => previous.same(&now),
            (None, Err(_)) => true,
            _ => false,
        };
        if !confirm(count).await.unwrap_or(false) || !ready() || !same_pipe() || before != fingerprint() {
            return Err(Error::new("Browser restart cancelled."));
        }
        engine.close().await;
        self.pins.lock().retain(|(_, pin)| pin.browser != "native");
        engine.ensure_started(cancel).await?;
        match (engine.cdp(), &previous) {
            (Ok(now), Some(previous)) if !previous.same(&now) && !now.is_closed() => {}
            (Ok(now), None) if !now.is_closed() => {}
            _ => return Err(Error::new("Browser restart failed.")),
        }
        Ok(obj!({"browser": "native", "restarted": true}))
    }

    /// `browser_list`: every browser a call can use, with the one that is used when none is named marked as default.
    async fn list_browsers(&self, unattended: bool) -> Value {
        let mut browsers: Vec<Value> = Vec::new();
        let extension = self.extension();
        let has_extension = self.has_enabled_extension();
        let mut default_assigned = false;
        let mut push = |item: &Value, browsers: &mut Vec<Value>| {
            if !online(item) {
                return;
            }
            let eligible = !item.no("enabled") && !item.no("connected");
            let is_default = !default_assigned && eligible;
            if is_default {
                default_assigned = true;
            }
            let mut out = item.as_object().cloned().unwrap_or_default();
            out.put("kind", "extension");
            out.put("visible", true);
            out.put("persistent", true);
            out.put("default", is_default);
            out.put("supportsCredentialFill", true);
            browsers.push(Value::Object(out));
        };
        if let Some(extension) = &extension {
            if has_extension {
                let mut listed = false;
                if let Ok(answer) = extension.call("browser_list", obj!({}), &Context::default()).await
                    && let Some(items) = answer.at("browsers").as_array()
                {
                    for item in items {
                        push(item, &mut browsers);
                    }
                    listed = true;
                }
                if !listed {
                    for device in extension.devices() {
                        push(&device, &mut browsers);
                    }
                }
            } else {
                for device in extension.devices() {
                    push(&device, &mut browsers);
                }
            }
        }
        if !unattended
            && self.is_native_on()
            && let Some(engine) = &self.engine
        {
            let status = engine.status(true);
            browsers.push(obj!({
                "id": "native", "name": status.at("name"), "kind": "native", "batchV1": true, "connected": status.at("available"), "enabled": true,
                "running": status.at("running"), "tabs": status.at("tabs"), "headless": status.at("headless"), "visible": status.at("visible"),
                "persistent": status.at("persistent"), "displayMode": status.at("displayMode"), "default": !has_extension && !default_assigned,
                "supportsCredentialFill": true, "transport": status.at("transport")
            }));
        }
        obj!({"browsers": browsers})
    }

    fn pick_device(&self, selector: &Value, pin: Option<&Pin>, unattended: bool) -> Result<Value, Error> {
        let devices: Vec<Value> = self.extension().map(|extension| extension.devices().into_iter().filter(online).collect()).unwrap_or_default();
        let mut selector = selector.clone();
        if selector.is_null()
            && let Some(pin) = pin
        {
            if pin.browser != "native" {
                return devices
                    .into_iter()
                    .find(|device| device.text("id") == Some(pin.browser.as_str()))
                    .ok_or_else(|| Error::new("Pinned browser is offline or paused. Choose a browser explicitly."));
            }
            selector = Value::from("native");
        }
        if selector.is_null() && !devices.is_empty() {
            return Ok(devices[0].clone());
        }
        if selector.is_null() || is_native_selector(&selector) {
            if unattended {
                return Err(interactive_only());
            }
            if !self.is_native_on() {
                return Err(Error::new("No available browser. The built-in browser is turned off."));
            }
            return Ok(obj!({"id": "native", "kind": "native"}));
        }
        if let Some(device) = devices.iter().find(|device| device.at("id") == &selector) {
            return Ok(device.clone());
        }
        let query = js::trim(&js::string(&selector)).to_lowercase();
        let named = |device: &Value, text: &Value| text.as_str().is_some_and(|text| text.to_lowercase() == query) && device.is_object();
        let matches: Vec<&Value> = devices
            .iter()
            .filter(|device| [device.at("name"), device.at("profile"), device.at("browser").at("profile")].into_iter().any(|text| named(device, text)))
            .collect();
        if !query.is_empty() && matches.len() == 1 {
            return Ok(matches[0].clone());
        }
        Err(Error::new("Browser offline, paused or ambiguous. Use an exact id from browser_list."))
    }

    /// Runs `browser_batch` on a paired extension that has no batch of its own, a step at a time with stop-on-error and abort checks.
    async fn batch_over_extension(&self, extension: &Arc<dyn Extension>, args: &Value, context: &Context) -> Result<Value, Error> {
        let batch = prepare_batch(args)?;
        let (steps, verify) = (batch.steps, batch.verify);
        if !verify.is_empty()
            || steps.iter().any(|step| matches!(step.text("action"), Some("verify" | "fill")) || (step.text("action") == Some("wait") && needs_new_wait(step)))
        {
            return Err(Error::new("Update the extension for verified waits and multi-field fill."));
        }
        let browser = args.at("browser").clone();
        let cancel = context.cancel.as_ref();
        let tabs = || async {
            let answer = extension.call("browser_tabs", obj!({"browser": browser}), context).await?;
            answer.at("tabs").as_array().cloned().ok_or_else(|| Error::new("Could not confirm the extension tab list."))
        };
        let list = tabs().await?;
        let wanted = args.at("tabId");
        let tab = if wanted.is_null() {
            list.iter().find(|tab| json::truthy(tab.at("active"))).or_else(|| list.first())
        } else {
            list.iter().find(|tab| tab.at("id") == wanted)
        };
        let Some(tab) = tab.filter(|tab| !json::truthy(tab.at("paymentLocked"))) else { return Err(Error::new("No eligible tab for this batch.")) };
        let tab_id = tab.at("id").clone();
        let mut url = tab.at("url").clone();
        let mut results: Vec<Value> = Vec::new();
        for (index, step) in steps.iter().enumerate() {
            stopped(cancel).map_err(Error::from)?;
            let action = step.text("action").unwrap_or_default().to_owned();
            let tool = format!("browser_{action}");
            let mut step_args = step.as_object().cloned().unwrap_or_default();
            step_args.shift_remove("action");
            if !tab_id.is_null() && step_args.at("tabId").is_null() {
                step_args.put("tabId", tab_id.clone());
            }
            if json::truthy(&browser) {
                step_args.put("browser", browser.clone());
            }
            let rest = Value::Object(step_args.clone());
            let outcome: Result<Value, Error> = async {
                let out = extension.call(&tool, Value::Object(step_args), context).await?;
                stopped(cancel).map_err(Error::from)?;
                let different_tab = tab_of(&out).is_some_and(|id| id != &tab_id);
                let failed = !json::truthy(&out)
                    || ["ok", "matched", "clicked", "selected", "typed"].iter().any(|key| out.no(key))
                    || json::truthy(out.at("dialog"))
                    || (json::truthy(out.at("navigated")) && action != "navigate")
                    || different_tab
                    || (action == "wait" && validate_condition(&rest, false)? && !json::truthy(out.at("matched")));
                if failed {
                    return Err(Error::new("Browser step failed or the page changed."));
                }
                let current = tabs().await?.into_iter().find(|tab| tab.at("id") == &tab_id);
                match current {
                    Some(current) if !json::truthy(current.at("paymentLocked")) && (action == "navigate" || current.at("url") == &url) => {
                        url = current.at("url").clone();
                    }
                    _ => return Err(Error::new("Tab navigated or became unavailable.")),
                }
                Ok(out)
            }
            .await;
            match outcome {
                Ok(out) => results.push(obj!({"step": index + 1, "action": action, "ok": true, "result": out})),
                Err(error) => {
                    let message = error.message().to_owned();
                    results.push(obj!({"step": index + 1, "action": action, "ok": false, "error": message}));
                    stopped(cancel).map_err(Error::from)?;
                    return Ok(obj!({"ok": false, "tabId": tab_id, "completedSteps": index, "failedStep": index + 1, "error": message, "results": results}));
                }
            }
        }
        let completed = results.iter().filter(|result| result.yes("ok")).count();
        let mut response = obj!({"tabId": tab_id, "ok": results.iter().all(|result| result.yes("ok")), "completedSteps": completed, "results": results});
        if args.yes("snapshot") {
            let mut snap = Map::new();
            if !tab_id.is_null() {
                snap.put("tabId", tab_id.clone());
            }
            if !args.at("maxChars").is_null() {
                snap.put("maxChars", args.at("maxChars").clone());
            }
            if json::truthy(&browser) {
                snap.put("browser", browser.clone());
            }
            let taken = extension.call("browser_snapshot", Value::Object(snap), context).await?;
            response.put("snapshot", taken);
        }
        Ok(response)
    }

    async fn extension_call(&self, device: &Value, name: &str, args: Value, context: &Context) -> Result<Value, Error> {
        let Some(extension) = self.extension() else { return Err(Error::new("The browser extension link isn't running.")) };
        if name == "browser_batch" {
            if device.yes("batchV1") {
                let batch = prepare_batch(&args)?;
                return extension.call(name, batch.args, context).await;
            }
            return self.batch_over_extension(&extension, &args, context).await;
        }
        if name == "browser_wait" && !device.yes("batchV1") && needs_new_wait(&args) {
            return Err(Error::new("Update the extension for verified waits."));
        }
        if (name == "browser_open" || name == "browser_navigate") && args.yes("snapshot") {
            let mut forward = args.as_object().cloned().unwrap_or_default();
            forward.shift_remove("snapshot");
            let max_chars = forward.shift_remove("maxChars").unwrap_or(Value::Null);
            let forwarded = Value::Object(forward);
            let res = extension.call(name, forwarded.clone(), context).await?;
            let tab_id = [res.at("id"), res.at("tabId"), forwarded.at("tabId")].into_iter().find(|value| !value.is_null()).cloned().unwrap_or(Value::Null);
            if tab_id.is_null() || json::truthy(res.at("dialog")) {
                return Err(Error::new("Cannot snapshot an unconfirmed tab."));
            }
            let mut snap = Map::new();
            snap.put("tabId", tab_id);
            if !max_chars.is_null() {
                snap.put("maxChars", max_chars);
            }
            if json::truthy(forwarded.at("browser")) {
                snap.put("browser", forwarded.at("browser").clone());
            }
            let snapshot = extension.call("browser_snapshot", Value::Object(snap), context).await?;
            let mut out = res.as_object().cloned().unwrap_or_default();
            out.put("snapshot", snapshot);
            return Ok(Value::Object(out));
        }
        extension.call(name, args, context).await
    }

    async fn native_call(&self, name: &str, input: Value, context: &Context) -> Result<Value, Error> {
        let Some(engine) = self.engine.clone() else { return Err(Error::new("The built-in browser is turned off.")) };
        let (chat, cancel) = (context.chat_id.clone(), context.cancel.clone());
        let name_owned = name.to_owned();
        let work = move |args: Value| async move { engine.call(&name_owned, &args, chat.as_deref(), cancel.as_ref()).await };
        match self.working.get() {
            Some(working) => working.browser_step("native", None, name, input, work).await,
            None => work(input).await,
        }
    }

    /// Makes one tool call: the built-in browser or a paired one, chosen by the `browser` argument, the chat's pin or what is there.
    pub async fn call(&self, name: &str, args: &Value, context: &Context) -> Result<Value, Error> {
        self.lane(name, || self.route(name, args, context)).await
    }

    async fn route(&self, name: &str, args: &Value, context: &Context) -> Result<Value, Error> {
        let unattended = context.unattended;
        if context.member {
            return Err(owner_only());
        }
        if unattended && UNATTENDED_BLOCKED_TOOLS.contains(&name) {
            return Err(Error::new(format!("{name} is only available in interactive owner chats.")));
        }
        if name == "browser_list" {
            return Ok(self.list_browsers(unattended).await);
        }
        let cancel = context.cancel.as_ref();
        stopped(cancel).map_err(Error::from)?;
        let empty = obj!({});
        let args = if args.is_object() { args } else { &empty };
        let wanted = args.at("tabId");
        let wanted_id = if wanted.is_null() {
            None
        } else {
            Some(json::whole(wanted).and_then(|id| u64::try_from(id).ok()).filter(|id| *id < 1 << 53).ok_or_else(|| Error::new("Invalid tab id."))?)
        };
        let key = context.chat_id.as_ref().filter(|chat| !chat.is_empty()).map(|chat| js::stringify(&obj!([context.bot_id, chat, unattended])));
        let prev = key.as_ref().and_then(|key| self.pins.lock().iter().find(|(held, _)| held == key).map(|(_, pin)| pin.clone()));
        let device = self.pick_device(args.at("browser"), prev.as_ref(), unattended)?;
        let browser = device.text("id").map_or_else(|| js::string(device.at("id")), str::to_owned);
        let tab_id = if name == "browser_open" || name == "browser_tabs" {
            None
        } else {
            wanted_id.or(prev.as_ref().filter(|pin| pin.browser == browser).map(|pin| pin.tab_id))
        };
        let mut input = args.as_object().cloned().unwrap_or_default();
        input.put("browser", browser.as_str());
        if let Some(tab_id) = tab_id {
            input.put("tabId", tab_id);
        }
        let input = Value::Object(input);
        let conditional_wait = name == "browser_wait" && validate_condition(&input, false)?;
        let result = if device.text("kind") == Some("native") {
            self.native_call(name, input.clone(), context).await?
        } else {
            self.extension_call(&device, name, input.clone(), context).await?
        };
        stopped(cancel).map_err(Error::from)?;
        if name == "browser_wait" && (result.no("ok") || result.no("matched") || (conditional_wait && !json::truthy(result.at("matched")))) {
            return Err(Error::new("Browser wait condition did not match."));
        }
        if name == "browser_batch" && !result.no("ok") {
            let count = input.list("steps").len() as i64;
            let unconfirmed =
                !result.yes("ok") || json::whole(result.at("completedSteps")) != Some(count) || (!input.list("verify").is_empty() && !result.yes("verified"));
            if unconfirmed {
                return Err(Error::new("Unconfirmed browser batch outcome. Inspect the tab before continuing."));
            }
        }
        let actual = tab_of(&result).and_then(|id| json::whole(id).and_then(|id| u64::try_from(id).ok())).or(tab_id);
        if let (Some(tab_id), actual) = (tab_id, actual)
            && actual != Some(tab_id)
        {
            return Err(Error::new("Browser answered for a different tab. Inspect the tab before continuing."));
        }
        if result.at("snapshot").is_object() && tab_of(result.at("snapshot")).and_then(|id| json::whole(id).and_then(|id| u64::try_from(id).ok())) != actual {
            return Err(Error::new("Snapshot does not match the requested tab."));
        }
        if name == "browser_close_tab"
            && let (Some(key), Some(prev), Some(actual)) = (&key, &prev, actual)
            && prev.browser == browser
            && actual == prev.tab_id
        {
            self.pins.lock().retain(|(held, _)| held != key);
        }
        let Some(actual) = actual.filter(|_| name != "browser_close_tab") else { return Ok(result) };
        let mut pin = match &prev {
            Some(prev) if prev.browser == browser && prev.tab_id == actual => prev.clone(),
            _ => Pin { browser: browser.clone(), tab_id: actual, last: None },
        };
        let mut out = result.as_object().cloned().unwrap_or_default();
        out.put("browser", browser.as_str());
        out.put("tabId", actual);
        if name == "browser_open" || name == "browser_navigate" {
            out.put("id", actual);
        }
        let delta = args.yes("delta");
        if let Some(snapshot) = out.get("snapshot").filter(|snapshot| json::truthy(snapshot)).cloned() {
            out.insert("snapshot".into(), snapshot_delta(snapshot, &mut pin, delta));
        }
        let answer = if name == "browser_snapshot" { snapshot_delta(Value::Object(out), &mut pin, delta) } else { Value::Object(out) };
        if let Some(key) = key {
            let mut pins = self.pins.lock();
            pins.retain(|(held, _)| *held != key);
            pins.push((key, pin));
            if pins.len() > MAX_PINS {
                pins.remove(0);
            }
        }
        Ok(answer)
    }

    /// The chats a pin was kept for are gone, or the person turned the built-in browser off: forgets what it pinned.
    pub fn forget_pins(&self, keep: impl Fn(&str) -> bool) {
        self.pins.lock().retain(|(key, _)| keep(key));
    }

    /// Forgets the pins of the built-in browser.
    pub fn forget_native_pins(&self) {
        self.pins.lock().retain(|(_, pin)| pin.browser != "native");
    }

    /// Ids of every pin: the key is `[botId, chatId, unattended]` as JSON.
    pub fn pinned_keys(&self) -> HashSet<String> {
        self.pins.lock().iter().map(|(key, _)| key.clone()).collect()
    }
}
