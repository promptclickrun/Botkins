//! Paired browser extensions (Chrome or Edge, "browser-v1"): what a paired browser reports about itself, the asks that wait for it, and the
//! few answers a bot may be told.
//!
//! Follows desktop/desktop/link/browser.mjs. The extension registers as a paired device of kind "browser" (owner only). Every tool call waits
//! in a lean per-browser ask stream (`meta` and `asks` only: the extension never receives chats, runs, spaces or text), and the extension
//! answers through `link.browser.answer`. The asks of a secret (card, Link Pay Token, secure fill) are never kept in a cached view, and their
//! secret parts are taken out of the ask the moment it ends.
//!
//! The device list, the live sessions and the upload folder belong to the Link: [`Directory`] is what this needs of them.

use std::{collections::HashMap, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::Engine as _;
use bk_base::{Error, Json, JsonMut, Map, Value, js, json, json::json as obj, now_ms, random_bytes};
use parking_lot::Mutex;
use regex::Regex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::{
    router::{Context, Extension, browser_tools},
    secure::SecureError,
    working::{Transport, WorkingTab},
};

/// The capability a paired browser has.
pub const BROWSER_CAPABILITY: &str = "browser-v1";
/// How long a tool call waits for the extension.
pub const CALL_MS: u64 = 60_000;
/// Most asks that may wait at once.
pub const MAX_ASKS: usize = 24;
/// The largest answer: room for a snapshot and a base64 screenshot.
pub const MAX_RESULT: usize = 2 * 1024 * 1024;
/// What a paired browser may see: every tab or its own group.
pub const BROWSER_MODES: [&str; 2] = ["all", "group"];
/// The largest picture of a tab.
pub const MAX_TAB_JPEG: usize = (1.3 * 1024.0 * 1024.0) as usize;
/// The tab view asks wait only this long.
const TAB_MS: u64 = 8000;
const COMPUTER_USE_MODEL_CAP: &str = "computer-use-model-v1";
const AVATAR_MODEL_CAP: &str = "avatar-generation-v2";

const SAFE_SECURE_CODES: [&str; 11] = [
    "origin_mismatch",
    "https_required",
    "cross_site_action",
    "cross_site_submit",
    "password_type_mismatch",
    "type_mismatch",
    "ambiguous_field",
    "no_matching_field",
    "disallowed_payment_iframe",
    "frame_changed",
    "payment_lock_failed",
];
const SAFE_SECURE_ERROR_MESSAGES: [(&str, &str); 11] = [
    ("origin_mismatch", "Refused secure fill: tab origin does not match the approved page."),
    ("https_required", "Refused secure fill: the page is not served over HTTPS."),
    ("cross_site_action", "Refused secure fill: the form submits to a different origin than the approved page."),
    ("cross_site_submit", "Blocked cross-origin credential submission at the browser boundary."),
    ("password_type_mismatch", "Refused secure fill: a password value can only be filled into a password input."),
    ("type_mismatch", "Refused secure fill: the target input type does not match the requested field kind."),
    ("ambiguous_field", "Refused secure fill: multiple matching input fields were found on the page."),
    ("no_matching_field", "Refused secure fill: no matching input field was found on the page."),
    ("disallowed_payment_iframe", "Refused secure fill: target iframe host is not allowed."),
    ("frame_changed", "Refused secure fill: target frame changed before filling."),
    ("payment_lock_failed", "Refused secure fill: browser could not persist the tab lock."),
];
const ALLOWED_STEP_HINTS: [&str; 1] = ["No password input visible; submit/continue then fill password."];
const ALLOWED_SECURE_SOURCES: [&str; 3] = ["username", "value", "totp"];
const SAFE_PAYMENT_ERROR_MESSAGES: [(&str, &str); 13] = [
    ("origin_mismatch", "Refused payment action: tab origin does not match the approved merchant origin."),
    ("disallowed_payment_iframe", "Refused virtual card fill: checkout contains a payment iframe from a host outside the allow-list."),
    ("password_type_mismatch", "Refused payment action: target input type mismatch."),
    ("type_mismatch", "Refused payment action: target field type mismatch."),
    ("frame_changed", "Refused payment action: payment frame identity changed before filling."),
    ("payment_lock_failed", "Refused payment action: browser could not persist the payment tab lock."),
    ("cross_site_action", "Refused payment action: checkout form targets an unapproved site."),
    ("origin_changed", "Refused payment action: page origin changed during checkout."),
    ("amount_mismatch", "Refused payment action: checkout total did not match the approved amount."),
    ("total_unreadable", "Refused payment action: could not verify the live checkout total."),
    ("no_submit_button", "Refused payment action: no checkout submit button was found."),
    ("tab_locked", "Refused payment action: tab is locked."),
    ("not_supported", "This checkout page does not support the requested payment method."),
];
const SECRET_ASK_TOOLS: [&str; 4] = ["payment.cardFill", "payment.lptFill", "secure.fill", "screen.tab"];
const SAFE_SUBMIT_REFUSALS: [&str; 6] = ["order_mismatch", "cross_site_action", "origin_changed", "amount_mismatch", "total_unreadable", "no_submit_button"];
const SAFE_CARD_FILL_FIELDS: [&str; 7] = ["number", "expiry", "expMonth", "expYear", "cvc", "cardholderName", "postalCode"];
const ALLOWED_SECURE_KINDS: [&str; 10] = ["text", "password", "code", "secret", "card-number", "card-expiry", "card-cvv", "card-holder", "id-number", "date"];

/// What this needs of the Link: the paired devices, which are connected, where an uploaded file lies, and whom to wake.
pub trait Directory: Send + Sync {
    /// The owner's paired devices, each as the Link keeps it: `{id, name, platform, kind, memberId?, lastSeenAt?, browser?}`.
    fn devices(&self) -> Vec<Value>;
    /// Whether the device has a live session.
    fn is_live(&self, device_id: &str) -> bool;
    /// Keeps what a browser reports about itself. False when the device isn't a browser.
    fn set_browser(&self, device_id: &str, state: &Value) -> bool;
    /// The kind of a paired device.
    fn kind(&self, device_id: &str) -> Option<String>;
    /// The asks changed: a waiting browser wakes at once.
    fn changed(&self) {}
    /// The list of browser tools changed.
    fn tools_changed(&self) {}
    /// The real path of a file this device uploaded, when it is one.
    fn own_file(&self, _device_id: &str, _upload: &str) -> Option<String> {
        None
    }
}

/// A line without control characters, cut to `max` UTF-16 units.
fn clean_line(value: &Value, max: usize) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    let mut out = String::new();
    let mut gap = false;
    for ch in text.chars() {
        if (ch as u32) < 0x20 || ch as u32 == 0x7f {
            if !gap {
                out.push(' ');
            }
            gap = true;
        } else {
            out.push(ch);
            gap = false;
        }
    }
    js::head(js::trim(&out), max).to_owned()
}

/// What an extension reports about itself, cleaned.
pub fn clean_browser_state(input: &Value) -> Value {
    if !input.is_object() {
        return obj!({"enabled": false, "mode": "all"});
    }
    let mode = input.text("mode").filter(|mode| BROWSER_MODES.contains(mode)).unwrap_or("all");
    let mut out = Map::new();
    out.put("enabled", !input.no("enabled"));
    out.put("mode", mode);
    for (key, max) in [("browser", 40), ("profile", 60), ("version", 32)] {
        let value = clean_line(input.at(key), max);
        if !value.is_empty() {
            out.put(key, value);
        }
    }
    for key in ["pinnedFill", "batchV1", "tabViewV1"] {
        if input.yes(key) {
            out.put(key, true);
        }
    }
    Value::Object(out)
}

fn safe_int(value: &Value) -> Option<i64> {
    json::whole(value).filter(|number| number.abs() < 1 << 53)
}

/// A picture of a tab the extension sent, when it is a sound JPEG of a sane size, as the same text.
pub fn tab_frame(result: &Value) -> Option<Value> {
    let size = |key: &str| safe_int(result.at(key)).filter(|number| (1..=65535).contains(number));
    let (width, height) = (size("width")?, size("height")?);
    let jpeg = result.text("jpeg")?;
    if jpeg.len() > 4 * MAX_TAB_JPEG.div_ceil(3) || !jpeg.starts_with("/9j/") {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(jpeg).ok()?;
    if bytes.len() > MAX_TAB_JPEG || bytes.len() < 2 || bytes[bytes.len() - 2] != 0xff || bytes[bytes.len() - 1] != 0xd9 {
        return None;
    }
    if base64::engine::general_purpose::STANDARD.encode(&bytes) != jpeg {
        return None;
    }
    Some(obj!({"jpeg": jpeg, "width": width, "height": height}))
}

/// Text a checkout may show: not empty, short, no control characters, nothing that looks like a card number or a token.
fn text_ok(value: &Value, max: usize) -> bool {
    static BAD: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"(?i)[\p{Cc}\p{Cf}]|(?:(?-u:\d)[ -]?){12,}|(?-u:\b)(?:lpt|tok|pm|sk|lsrq)_").expect("a fixed pattern"));
    value.as_str().is_some_and(|text| js::len(text) <= max && !js::trim(text).is_empty() && !BAD.is_match(text))
}

fn only(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|map| map.keys().all(|key| keys.contains(&key.as_str())))
}

/// The private checkout protocol is deliberately narrower than arbitrary browser answers. Never forward page text, field values, URLs or
/// unrecognized terms.
fn payment_proof(result: &Value, args: &Value) -> Option<Value> {
    static CURRENCY: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[a-z]{3}$").expect("a fixed pattern"));
    static ACCOUNT: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^acct_[A-Za-z0-9_]+$").expect("a fixed pattern"));
    static ORDER: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]*$").expect("a fixed pattern"));
    let receipt = args.text("phase") == Some("receipt");
    let value = if receipt { result.at("receipt") } else { result.at("checkout") };
    let base = ["origin", "checkoutId", "merchantName", "merchantAccountId", "amount", "currency"];
    let account_bad = if args.text("credentialType") == Some("card") {
        value.has("merchantAccountId")
    } else {
        !text_ok(value.at("merchantAccountId"), 120) || !value.text("merchantAccountId").is_some_and(|id| ACCOUNT.is_match(id))
    };
    if !result.yes("supportsOrderGuard")
        || !json::truthy(value)
        || !json::truthy(args.at("origin"))
        || value.at("origin") != args.at("origin")
        || !text_ok(value.at("checkoutId"), 200)
        || !text_ok(value.at("merchantName"), 140)
        || safe_int(value.at("amount")).is_none_or(|amount| amount < 1)
        || !value.text("currency").is_some_and(|currency| CURRENCY.is_match(currency))
        || account_bad
    {
        return None;
    }
    if receipt {
        let keys: Vec<&str> = base.iter().copied().chain(["verified", "status", "orderId"]).collect();
        if !only(value, &keys)
            || value.at("checkoutId") != args.at("checkoutId")
            || !value.yes("verified")
            || value.text("status") != Some("confirmed")
            || !text_ok(value.at("orderId"), 80)
            || !value.text("orderId").is_some_and(|id| ORDER.is_match(id))
        {
            return None;
        }
        return Some(obj!({"supportsOrderGuard": true, "receipt": value}));
    }
    let keys: Vec<&str> = base.iter().copied().chain(["lineItems", "totals", "delivery", "expressCheckout"]).collect();
    let items = value.at("lineItems").as_array();
    let totals = value.at("totals").as_array();
    let item_ok = |item: &Value| {
        only(item, &["name", "variant", "sku", "quantity", "unitAmount"])
            && text_ok(item.at("name"), 160)
            && (item.at("variant").is_null() && item.has("variant") || text_ok(item.at("variant"), 160))
            && (!item.has("sku") || text_ok(item.at("sku"), 100))
            && safe_int(item.at("quantity")).is_some_and(|quantity| quantity > 0)
            && safe_int(item.at("unitAmount")).is_some_and(|amount| amount >= 0)
    };
    let total_ok = |total: &Value| {
        only(total, &["type", "displayText", "amount"])
            && text_ok(total.at("type"), 40)
            && text_ok(total.at("displayText"), 120)
            && safe_int(total.at("amount")).is_some()
    };
    if !only(value, &keys)
        || !value.no("expressCheckout")
        || !text_ok(value.at("delivery"), 240)
        || !items.is_some_and(|items| !items.is_empty() && items.len() <= 50 && items.iter().all(item_ok))
        || !totals.is_some_and(|totals| totals.len() <= 20 && totals.iter().all(total_ok))
    {
        return None;
    }
    Some(obj!({"supportsOrderGuard": true, "checkout": value}))
}

fn safe_message<'a>(table: &'a [(&str, &'a str)], code: &str) -> Option<&'a str> {
    table.iter().find(|(held, _)| *held == code).map(|(_, message)| *message)
}

/// What an ask is, for the answer it gets.
#[derive(Clone, Debug, PartialEq)]
enum Kind {
    Plain { file: bool },
    Secure { allowed: Vec<String> },
    PaymentInspect,
    LptFill,
    CardFill,
    ScreenTab,
}

/// Why an ask ended unanswered or badly.
type Outcome = Result<Value, SecureError>;

struct Pending {
    id: String,
    device_id: String,
    ask: Value,
    kind: Kind,
    send: Option<oneshot::Sender<Outcome>>,
}

#[derive(Clone)]
struct Part {
    json: String,
    v: u64,
}

/// What a browser extension is shown: its `meta` and its own `asks`, nothing else.
#[derive(Clone, Default)]
pub struct DeviceView {
    parts: Vec<(String, Part)>,
    /// The names of the parts, in order.
    pub names: Vec<String>,
}

impl DeviceView {
    /// The part by name: its JSON text and its version.
    pub fn part(&self, name: &str) -> Option<(&str, u64)> {
        self.parts.iter().find(|(held, _)| held == name).map(|(_, part)| (part.json.as_str(), part.v))
    }

    fn put(&mut self, name: &str, json: String, next: &mut dyn FnMut() -> u64) {
        match self.parts.iter_mut().find(|(held, _)| held == name) {
            Some((_, part)) if part.json == json => {}
            Some((_, part)) => *part = Part { json, v: next() },
            None => self.parts.push((name.to_owned(), Part { json, v: next() })),
        }
    }
}

#[derive(Default)]
struct State {
    pending: Vec<Pending>,
    views: HashMap<String, DeviceView>,
    secret_versions: HashMap<String, (String, u64)>,
}

/// The paired browsers' tool calls and asks.
pub struct BrowserTools {
    dir: Arc<dyn Directory>,
    state: Mutex<State>,
}

/// Ends an ask that nobody answered: gone, stopped or timed out.
struct Ending<'a> {
    tools: &'a BrowserTools,
    id: String,
}

impl Drop for Ending<'_> {
    fn drop(&mut self) {
        self.tools.finish(&self.id);
    }
}

fn ask_id() -> String {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    URL_SAFE_NO_PAD.encode(random_bytes::<9>())
}

impl BrowserTools {
    pub fn new(dir: Arc<dyn Directory>) -> Self {
        Self { dir, state: Mutex::new(State::default()) }
    }

    /// Paired owner devices of kind "browser", the live ones first, then the most recently seen.
    pub fn devices(&self) -> Vec<Value> {
        let mut list: Vec<Value> =
            self.dir.devices().into_iter().filter(|device| device.text("kind") == Some("browser") && !json::truthy(device.at("memberId"))).collect();
        list.sort_by(|a, b| {
            let live = |device: &Value| device.text("id").is_some_and(|id| self.dir.is_live(id));
            live(b).cmp(&live(a)).then_with(|| b.at("lastSeenAt").as_f64().unwrap_or(0.0).total_cmp(&a.at("lastSeenAt").as_f64().unwrap_or(0.0)))
        });
        list
    }

    /// Paired browsers that are enabled (control on) and connected.
    pub fn enabled_devices(&self) -> Vec<Value> {
        self.devices().into_iter().filter(|device| !device.at("browser").no("enabled") && device.text("id").is_some_and(|id| self.dir.is_live(id))).collect()
    }

    /// Tools currently available to bots on this host.
    pub fn tools(&self) -> Vec<Value> {
        if self.enabled_devices().is_empty() {
            return Vec::new();
        }
        browser_tools()
            .iter()
            .map(|tool| obj!({"name": tool.at("name"), "description": tool.at("description"), "parameters": tool.at("parameters"), "readOnly": tool.yes("readOnly"), "source": "browser"}))
            .collect()
    }

    /// Updates what a paired browser extension reports about itself.
    pub fn set_state(&self, device_id: &str, input: &Value) -> Result<Value, Error> {
        if self.dir.kind(device_id).as_deref() != Some("browser") {
            return Err(Error::new("Only a browser extension can update browser state."));
        }
        let next = clean_browser_state(input);
        self.dir.set_browser(device_id, &next);
        if next.no("enabled") || !next.yes("tabViewV1") {
            let stuck: Vec<oneshot::Sender<Outcome>> = {
                let mut state = self.state.lock();
                let ids: Vec<String> =
                    state.pending.iter().filter(|entry| entry.device_id == device_id && entry.kind == Kind::ScreenTab).map(|entry| entry.id.clone()).collect();
                ids.iter().filter_map(|id| Self::take(&mut state, id)).filter_map(|mut entry| entry.send.take()).collect()
            };
            for send in stuck {
                let _ = send.send(Err(Error::new("Browser tab control is unavailable.").into()));
            }
        }
        self.dir.changed();
        self.dir.tools_changed();
        Ok(next)
    }

    /// Asks currently waiting for a specific browser device.
    pub fn asks_for(&self, device_id: &str) -> Vec<Value> {
        self.state.lock().pending.iter().filter(|entry| entry.device_id == device_id).map(|entry| entry.ask.clone()).collect()
    }

    /// The lean view for a browser extension device: only `meta` and its own `asks`. The asks of a secret are never kept in the cached
    /// views: they are made fresh each time, with a version that changes only when the set of asks does.
    pub fn view(&self, device_id: &str, meta: &Value, next_version: &mut dyn FnMut() -> u64) -> DeviceView {
        let mut state = self.state.lock();
        let mut view = state.views.remove(device_id).unwrap_or_default();
        let caps: Vec<Value> = meta
            .list("capabilities")
            .iter()
            .filter(|name| !matches!(name.as_str(), Some(COMPUTER_USE_MODEL_CAP | AVATAR_MODEL_CAP | "generated-avatars-v1")))
            .cloned()
            .collect();
        let shown = obj!({
            "app": meta.at("app"), "version": meta.at("version"), "name": meta.at("name"), "serverId": meta.at("serverId"), "protocol": meta.at("protocol"),
            "capabilities": caps, "you": {"kind": "browser", "deviceId": device_id}
        });
        view.put("meta", js::stringify(&shown), next_version);
        view.names = vec!["meta".into(), "asks".into()];
        let asks: Vec<Value> = state.pending.iter().filter(|entry| entry.device_id == device_id).map(|entry| entry.ask.clone()).collect();
        if asks.iter().any(|ask| SECRET_ASK_TOOLS.contains(&ask.text("tool").unwrap_or_default())) {
            view.parts.retain(|(name, _)| name != "asks");
            let signature = asks
                .iter()
                .map(|ask| {
                    format!(
                        "{}:{}:{}",
                        js::string(ask.at("id")),
                        js::string(ask.at("tool")),
                        if json::truthy(ask.at("at")) { js::string(ask.at("at")) } else { "0".into() }
                    )
                })
                .collect::<Vec<_>>()
                .join(",");
            let version = match state.secret_versions.get(device_id) {
                Some((held, version)) if *held == signature => *version,
                _ => {
                    let version = next_version();
                    state.secret_versions.insert(device_id.to_owned(), (signature, version));
                    version
                }
            };
            state.views.insert(device_id.to_owned(), view.clone());
            let mut transient = DeviceView { parts: Vec::new(), names: view.names.clone() };
            if let Some((_, meta)) = view.parts.iter().find(|(name, _)| name == "meta") {
                transient.parts.push(("meta".into(), meta.clone()));
            }
            transient.parts.push(("asks".into(), Part { json: js::stringify(&Value::Array(asks)), v: version }));
            return transient;
        }
        state.secret_versions.remove(device_id);
        view.put("asks", js::stringify(&Value::Array(asks)), next_version);
        state.views.insert(device_id.to_owned(), view.clone());
        view
    }

    /// Lists the enabled paired browsers with their connection and control state.
    pub fn list_devices(&self) -> Vec<Value> {
        self.enabled_devices()
            .into_iter()
            .map(|device| {
                let state = device.at("browser");
                let mut out = Map::new();
                out.put("id", device.at("id").clone());
                out.put("name", device.at("name").clone());
                out.put("platform", device.at("platform").clone());
                out.put("connected", device.text("id").is_some_and(|id| self.dir.is_live(id)));
                out.put("enabled", if state.is_object() { !state.no("enabled") } else { true });
                out.put("mode", if state.has("mode") && !state.at("mode").is_null() { state.at("mode").clone() } else { "all".into() });
                for key in ["batchV1", "tabViewV1"] {
                    if state.yes(key) {
                        out.put(key, true);
                    }
                }
                for key in ["browser", "profile"] {
                    if json::truthy(state.at(key)) {
                        out.put(key, state.at(key).clone());
                    }
                }
                if device.has("lastSeenAt") {
                    out.put("lastSeenAt", device.at("lastSeenAt").clone());
                }
                Value::Object(out)
            })
            .collect()
    }

    /// Resolves a target browser by id or name, or picks the most recently active enabled browser.
    pub fn pick_device(&self, selector: &Value) -> Result<Value, Error> {
        let enabled = self.enabled_devices();
        if enabled.is_empty() {
            return Err(Error::new(
                "No Botkins Chromium extension is enabled on this host. Open the Botkins extension in Chrome or Edge and connect it to this host.",
            ));
        }
        if !json::truthy(selector) {
            return Ok(enabled[0].clone());
        }
        let query = js::trim(&js::string(selector)).to_owned();
        if query.is_empty() {
            return Err(Error::new("Specify a browser id or name."));
        }
        if self.devices().iter().any(|device| device.text("id") == Some(query.as_str()) && !enabled.contains(device)) {
            return Err(Error::new("That browser is offline or paused."));
        }
        if let Some(found) = enabled.iter().find(|device| device.text("id") == Some(query.as_str())) {
            return Ok(found.clone());
        }
        let lower = query.to_lowercase();
        let same = |device: &Value, partial: bool| {
            let names = [device.at("name"), device.at("browser").at("profile")];
            names.iter().filter_map(|name| name.as_str()).any(|name| if partial { name.to_lowercase().contains(&lower) } else { name.to_lowercase() == lower })
        };
        let exact: Vec<&Value> = enabled.iter().filter(|device| same(device, false)).collect();
        if exact.len() == 1 {
            return Ok(exact[0].clone());
        }
        let partial: Vec<&Value> = enabled.iter().filter(|device| same(device, true)).collect();
        if partial.len() == 1 {
            return Ok(partial[0].clone());
        }
        let available =
            enabled.iter().map(|device| format!("{} ({})", js::string(device.at("name")), js::string(device.at("id")))).collect::<Vec<_>>().join(", ");
        Err(Error::new(format!("Could not match browser \"{query}\". Connected browsers: {available}.")))
    }

    fn live_device(&self, device_id: &Value) -> Result<Value, Error> {
        let wanted = if json::truthy(device_id) { js::string(device_id) } else { String::new() };
        self.enabled_devices()
            .into_iter()
            .find(|device| device.text("id") == Some(wanted.as_str()) && device.text("id").is_some_and(|id| self.dir.is_live(id)))
            .ok_or_else(|| Error::new("The approved browser extension is no longer connected or enabled."))
    }

    fn room(&self) -> Result<(), Error> {
        if self.state.lock().pending.len() >= MAX_ASKS {
            return Err(Error::new("Too many browser tool calls are waiting. Try again in a moment."));
        }
        Ok(())
    }

    /// Takes an ask out and clears what it holds that is secret.
    fn take(state: &mut State, id: &str) -> Option<Pending> {
        let at = state.pending.iter().position(|entry| entry.id == id)?;
        let mut entry = state.pending.remove(at);
        let args = entry.ask.get_mut("args").and_then(Value::as_object_mut);
        match (&entry.kind, args) {
            (Kind::Secure { .. }, Some(args)) => {
                args.drop_field("fields");
                if let Some(view) = state.views.get_mut(&entry.device_id) {
                    view.parts.retain(|(name, _)| name != "asks");
                }
            }
            (Kind::LptFill, Some(args)) => {
                args.drop_field("token");
                if let Some(view) = state.views.get_mut(&entry.device_id) {
                    view.parts.retain(|(name, _)| name != "asks");
                }
            }
            (Kind::CardFill, Some(args)) => {
                args.drop_field("card");
                if let Some(view) = state.views.get_mut(&entry.device_id) {
                    view.parts.retain(|(name, _)| name != "asks");
                }
            }
            (Kind::ScreenTab, Some(args)) => {
                args.drop_field("events");
                state.secret_versions.remove(&entry.device_id);
            }
            _ => {}
        }
        Some(entry)
    }

    /// An ask ended by itself (timeout, stop, gone). Nothing to do when it was answered.
    fn finish(&self, id: &str) {
        let done = Self::take(&mut self.state.lock(), id).is_some();
        if done {
            self.dir.changed();
        }
    }

    /// Puts an ask in and waits for its answer, the clock or the stop.
    async fn wait(&self, device: &Value, ask: Value, kind: Kind, timeout: (u64, String), cancel: Option<&CancellationToken>) -> Outcome {
        let id = ask.text("id").unwrap_or_default().to_owned();
        let (send, receive) = oneshot::channel();
        self.state.lock().pending.push(Pending { id: id.clone(), device_id: js::string(device.at("id")), ask, kind, send: Some(send) });
        self.dir.changed();
        let _ending = Ending { tools: self, id };
        let stopped = async {
            match cancel {
                Some(cancel) => cancel.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            answered = receive => answered.unwrap_or_else(|_| Err(Error::new("Botkins is closing.").into())),
            () = stopped => Err(Error::new("Stopped.").into()),
            () = tokio::time::sleep(Duration::from_millis(timeout.0)) => Err(Error::new(timeout.1).into()),
        }
    }

    fn timeout_note(device: &Value) -> String {
        format!("Browser \"{}\" didn't answer in time.", js::string(device.at("name")))
    }

    /// Sends the internal `secure.fill` ask to a connected, enabled extension. Never a bot-callable tool: the values are taken out of the ask
    /// when it ends.
    pub async fn secure_fill(&self, device_id: &Value, payload: &Value, cancel: Option<&CancellationToken>) -> Outcome {
        let device = self.live_device(device_id)?;
        self.room()?;
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::new("Stopped.").into());
        }
        let tab_id = js::to_number(payload.at("tabId"));
        let origin = js::trim(&if json::truthy(payload.at("origin")) { js::string(payload.at("origin")) } else { String::new() }).to_owned();
        let raw = payload.list("fields");
        if !(tab_id.fract() == 0.0 && tab_id >= 0.0) || origin.is_empty() || raw.is_empty() {
            return Err(Error::new("Invalid secure fill payload.").into());
        }
        // A scoped workflow credential goes only to an extension that enforces its destinations in the page.
        let destinations = payload
            .at("destinations")
            .as_array()
            .map(|list| list.iter().filter(|d| d.as_str().is_some_and(|d| !d.is_empty())).take(10).cloned().collect::<Vec<_>>());
        if payload.at("destinations").is_array() && !device.at("browser").yes("pinnedFill") {
            return Err(Error::new(
                "This browser extension is too old to keep a workflow credential on its allowed addresses. Update the Botkins extension and try again.",
            )
            .into());
        }
        let mut allowed: Vec<String> = Vec::new();
        let mut fields: Vec<Value> = Vec::new();
        for item in raw {
            let key = js::trim(&if json::truthy(item.at("key")) { js::string(item.at("key")) } else { String::new() }).to_owned();
            let kind = item.text("kind").filter(|kind| ALLOWED_SECURE_KINDS.contains(kind)).unwrap_or("text");
            let source = item.text("source").filter(|source| ALLOWED_SECURE_SOURCES.contains(source));
            let value = item.text("value").unwrap_or_default();
            if key.is_empty() || value.is_empty() {
                return Err(Error::new("Invalid secure fill field.").into());
            }
            allowed.push(key.clone());
            let mut field = Map::new();
            field.put("key", key);
            field.put("kind", kind);
            if let Some(source) = source {
                field.put("source", source);
            }
            if item.yes("autoMap") {
                field.put("autoMap", true);
            }
            field.put("value", value);
            fields.push(Value::Object(field));
        }
        let mut args = Map::new();
        args.put("tabId", json::number(tab_id));
        args.put("origin", origin);
        args.put("fields", fields);
        if payload.yes("autoMap") {
            args.put("autoMap", true);
        }
        args.put("submit", json::truthy(payload.at("submit")));
        if payload.yes("allowLocalHttp") {
            args.put("allowLocalHttp", true);
        }
        if let Some(destinations) = destinations {
            args.put("destinations", destinations);
        }
        let ask = obj!({"id": ask_id(), "deviceId": device.at("id"), "tool": "secure.fill", "args": args, "at": now_ms()});
        let note = Self::timeout_note(&device);
        self.wait(&device, ask, Kind::Secure { allowed }, (CALL_MS, note), cancel).await
    }

    /// Sends an internal `payment.inspect` ask: whether the tab supports Link Pay Token (WebMCP or Stripe DOM merchant account).
    pub async fn payment_inspect(&self, device_id: &Value, payload: &Value, cancel: Option<&CancellationToken>) -> Outcome {
        let device = self.live_device(device_id)?;
        self.room()?;
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::new("Stopped.").into());
        }
        let tab_id = js::to_number(payload.at("tabId"));
        let origin = js::trim(&if json::truthy(payload.at("origin")) { js::string(payload.at("origin")) } else { String::new() }).to_owned();
        let phase = payload.at("phase");
        let bad_phase = !phase.is_null()
            && (!matches!(phase.as_str(), Some("review" | "fill" | "submit" | "receipt"))
                || !matches!(payload.text("credentialType"), Some("card" | "link_pay_token")));
        if !(tab_id.fract() == 0.0 && tab_id >= 0.0) || bad_phase {
            return Err(Error::new("Invalid payment inspect payload.").into());
        }
        let mut args = Map::new();
        args.put("tabId", json::number(tab_id));
        if json::truthy(phase) {
            args.put("phase", phase.clone());
            args.put("credentialType", payload.at("credentialType").clone());
        }
        if phase.as_str() == Some("receipt") && payload.has("checkoutId") {
            args.put("checkoutId", payload.at("checkoutId").clone());
        }
        if json::truthy(phase)
            && let Some(key) = payload.text("idempotencyKey").filter(|key| purchase_key(key))
        {
            args.put("idempotencyKey", key);
        }
        if !origin.is_empty() {
            args.put("origin", origin);
        }
        if json::truthy(payload.at("currency")) {
            args.put("currency", js::string(payload.at("currency")));
        }
        if payload.yes("allowLocalHttp") {
            args.put("allowLocalHttp", true);
        }
        let ask = obj!({"id": ask_id(), "deviceId": device.at("id"), "tool": "payment.inspect", "args": args, "at": now_ms()});
        let note = Self::timeout_note(&device);
        self.wait(&device, ask, Kind::PaymentInspect, (CALL_MS, note), cancel).await
    }

    fn order_fields(args: &mut Map, payload: &Value) {
        if payload.has("expectedOrder") {
            args.put("expectedOrder", payload.at("expectedOrder").clone());
        }
        if json::truthy(payload.at("idempotencyKey")) {
            args.put("idempotencyKey", payload.at("idempotencyKey").clone());
        }
        if let Some(amount) =
            payload.at("expectedAmount").as_i64().or_else(|| json::whole(payload.at("expectedAmount")).filter(|_| payload.at("expectedAmount").is_number()))
        {
            args.put("expectedAmount", amount);
        }
        if json::truthy(payload.at("currency")) {
            args.put("currency", js::string(payload.at("currency")));
        }
    }

    /// Sends the Link Pay Token straight to a connected, enabled extension. The token is taken out of the ask when it ends.
    pub async fn payment_lpt_fill(&self, device_id: &Value, payload: &Value, cancel: Option<&CancellationToken>) -> Outcome {
        let device = self.live_device(device_id)?;
        self.room()?;
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::new("Stopped.").into());
        }
        let tab_id = js::to_number(payload.at("tabId"));
        let origin = js::trim(&if json::truthy(payload.at("origin")) { js::string(payload.at("origin")) } else { String::new() }).to_owned();
        let token = payload.text("token").unwrap_or_default();
        if !(tab_id.fract() == 0.0 && tab_id >= 0.0) || token.is_empty() {
            return Err(Error::new("Invalid payment fill payload.").into());
        }
        let mut args = Map::new();
        args.put("tabId", json::number(tab_id));
        if !origin.is_empty() {
            args.put("origin", origin);
        }
        args.put("token", token);
        Self::order_fields(&mut args, payload);
        if json::truthy(payload.at("merchantAccountId")) {
            args.put("merchantAccountId", js::string(payload.at("merchantAccountId")));
        }
        args.put("submit", payload.yes("submit"));
        if payload.yes("allowLocalHttp") {
            args.put("allowLocalHttp", true);
        }
        let ask = obj!({"id": ask_id(), "deviceId": device.at("id"), "tool": "payment.lptFill", "args": args, "at": now_ms()});
        let note = Self::timeout_note(&device);
        self.wait(&device, ask, Kind::LptFill, (CALL_MS, note), cancel).await
    }

    /// Sends a virtual card fill ask directly to a paired extension. The card is held in memory only, sent sealed over the Link, never logged,
    /// never kept in a cached view or shown to a bot or the phone, and taken out of the ask when it ends.
    pub async fn payment_card_fill(&self, device_id: &Value, payload: &Value, cancel: Option<&CancellationToken>) -> Outcome {
        let device = self.live_device(device_id)?;
        self.room()?;
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::new("Stopped.").into());
        }
        let tab_id = js::to_number(payload.at("tabId"));
        let origin = js::trim(&if json::truthy(payload.at("origin")) { js::string(payload.at("origin")) } else { String::new() }).to_owned();
        let raw = Some(payload.at("card")).filter(|card| card.is_object());
        let number: String = raw.and_then(|card| card.text("number")).map(|number| number.chars().filter(char::is_ascii_digit).collect()).unwrap_or_default();
        let pick = |a: &str, b: &str| raw.map(|card| if card.at(a).is_null() { card.at(b) } else { card.at(a) });
        let month = pick("expMonth", "exp_month").map_or(f64::NAN, js::to_number);
        let year = pick("expYear", "exp_year").map_or(f64::NAN, js::to_number);
        let whole = |value: f64| value.is_finite() && value.fract() == 0.0;
        let sound = tab_id.fract() == 0.0 && tab_id >= 0.0 && number.len() >= 12 && whole(month) && (1.0..=12.0).contains(&month) && whole(year) && year >= 0.0;
        if !sound {
            return Err(Error::new("Invalid virtual card fill payload.").into());
        }
        let mut card = Map::new();
        card.put("number", number);
        card.put("expMonth", json::number(month));
        card.put("expYear", json::number(year));
        if let Some(raw) = raw {
            if let Some(cvc) = raw.text("cvc").filter(|cvc| !js::trim(cvc).is_empty()) {
                card.put("cvc", js::trim(cvc));
            }
            if raw.text("cardholderName").is_some_and(|name| !js::trim(name).is_empty()) {
                card.put("cardholderName", clean_line(raw.at("cardholderName"), 120));
            }
            if raw.text("postalCode").is_some_and(|code| !js::trim(code).is_empty()) {
                card.put("postalCode", clean_line(raw.at("postalCode"), 32));
            }
        }
        let mut args = Map::new();
        args.put("tabId", json::number(tab_id));
        if !origin.is_empty() {
            args.put("origin", origin);
        }
        args.put("card", card);
        Self::order_fields(&mut args, payload);
        args.put("submit", payload.yes("submit"));
        if payload.yes("allowLocalHttp") {
            args.put("allowLocalHttp", true);
        }
        let ask = obj!({"id": ask_id(), "deviceId": device.at("id"), "tool": "payment.cardFill", "args": args, "at": now_ms()});
        let note = Self::timeout_note(&device);
        self.wait(&device, ask, Kind::CardFill, (CALL_MS, note), cancel).await
    }

    /// Host viewer only. The working-tab adapter sanitizes events before dispatch.
    pub async fn working_tab(&self, device_id: &str, args: &Value, cancel: Option<&CancellationToken>) -> Result<Value, Error> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::new("Stopped."));
        }
        let device = self
            .enabled_devices()
            .into_iter()
            .find(|device| !device_id.is_empty() && device.text("id") == Some(device_id) && device.at("browser").yes("tabViewV1"))
            .ok_or_else(|| Error::new("Connect and enable a browser extension that supports tab viewing."))?;
        let action = args.text("action").unwrap_or_default();
        let tab_id = safe_int(args.at("tabId"));
        let events = args.at("events");
        if !["frame", "input", "back", "release"].contains(&action)
            || tab_id.is_none_or(|id| id <= 0)
            || (action == "input" && events.as_array().is_none_or(|list| list.len() > 64))
        {
            return Err(Error::new("Invalid browser tab request."));
        }
        if self.state.lock().pending.len() >= MAX_ASKS {
            return Err(Error::new("Too many browser requests are waiting."));
        }
        // One id across sync snapshots: the extension deduplicates by id, and input is never retried.
        let mut ask_args = Map::new();
        ask_args.put("action", action);
        ask_args.put("tabId", tab_id);
        if action == "input" {
            ask_args.put("events", events.clone());
        }
        let ask = obj!({"id": ask_id(), "deviceId": device_id, "tool": "screen.tab", "at": now_ms(), "args": ask_args});
        self.wait(&device, ask, Kind::ScreenTab, (TAB_MS, "Browser tab request timed out.".into()), cancel).await.map_err(Error::from)
    }

    /// Runs a browser tool call and waits for the extension to answer through `link.browser.answer`.
    pub async fn call(
        &self,
        name: &str,
        args: &Value,
        bot_id: Option<&str>,
        chat_id: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, Error> {
        let Some(tool) = browser_tools().iter().find(|tool| tool.text("name") == Some(name)) else {
            return Err(Error::new(format!("There is no browser tool named {}.", js::head(name, 60))));
        };
        if !args.is_object() {
            return Err(Error::new("The arguments must be an object."));
        }
        if tool.yes("hostOnly") {
            return Ok(obj!({"browsers": self.list_devices()}));
        }
        let device = self.pick_device(args.at("browser"))?;
        if name == "browser_batch" && !device.at("browser").yes("batchV1") {
            return Err(Error::new("Update the extension for local batches."));
        }
        if self.state.lock().pending.len() >= MAX_ASKS {
            return Err(Error::new("Too many browser tool calls are waiting. Try again in a moment."));
        }
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::new("Stopped."));
        }
        let mut tool_args = args.as_object().cloned().unwrap_or_default();
        tool_args.shift_remove("browser");
        let mut ask = Map::new();
        ask.put("id", ask_id());
        ask.put("deviceId", device.at("id").clone());
        ask.put("tool", tool.at("name").clone());
        ask.put("args", tool_args);
        ask.put("at", now_ms());
        if let Some(bot) = bot_id.filter(|bot| !bot.is_empty()) {
            ask.put("botId", bot);
        }
        if let Some(chat) = chat_id.filter(|chat| !chat.is_empty()) {
            ask.put("chatId", chat);
        }
        let note = format!("{} Check that Chrome/Edge is open and the Botkins extension is connected.", Self::timeout_note(&device));
        self.wait(&device, Value::Object(ask), Kind::Plain { file: tool.yes("file") }, (CALL_MS, note), cancel).await.map_err(Error::from)
    }

    /// The extension's answer to one of its asks.
    pub fn answer(&self, device_id: &str, id: &Value, answer: &Value) -> Result<(), Error> {
        let (kind, ask, send) = {
            let mut state = self.state.lock();
            let wanted = js::string(id);
            let Some(at) = state.pending.iter().position(|entry| entry.id == wanted && entry.device_id == device_id) else {
                return Err(Error::new("That browser request is no longer open."));
            };
            let (kind, ask) = (state.pending[at].kind.clone(), state.pending[at].ask.clone());
            let send = state.pending[at].send.take();
            Self::take(&mut state, &wanted);
            (kind, ask, send)
        };
        let outcome = self.outcome(&kind, &ask, answer, device_id);
        self.dir.changed();
        if let Some(send) = send {
            let _ = send.send(outcome);
        }
        Ok(())
    }

    fn outcome(&self, kind: &Kind, ask: &Value, answer: &Value, device_id: &str) -> Outcome {
        let fail = |message: &str| -> Outcome { Err(Error::new(message).into()) };
        let args = ask.at("args");
        if *kind == Kind::ScreenTab {
            let result = if answer.yes("ok") { answer.at("result") } else { &Value::Bool(false) };
            let out = if args.text("action") == Some("frame") {
                tab_frame(result)
            } else if result.yes("ok") {
                let mut out = Map::new();
                out.put("ok", true);
                if args.text("action") == Some("back") && result.yes("closed") {
                    out.put("closed", true);
                }
                Some(Value::Object(out))
            } else {
                None
            };
            return out.ok_or_else(|| Error::new("The browser extension couldn't complete the tab request.").into());
        }
        if !answer.yes("ok") {
            let code = answer.text("code").unwrap_or_default();
            if matches!(kind, Kind::CardFill | Kind::LptFill | Kind::PaymentInspect) {
                // Only fixed allow-listed codes and sentences leave on a payment ask, so arbitrary extension text can never leak credentials.
                let message = safe_message(&SAFE_PAYMENT_ERROR_MESSAGES, code).unwrap_or("The browser extension couldn't complete that payment action.");
                let mut error = SecureError { message: message.to_owned(), ..SecureError::default() };
                if SAFE_SECURE_CODES.contains(&code) || safe_message(&SAFE_PAYMENT_ERROR_MESSAGES, code).is_some() {
                    error.secure_code = Some(code.to_owned());
                }
                error.secret_tab_protected = answer.yes("secretTabProtected");
                return Err(error);
            }
            if let Kind::Secure { .. } = kind {
                // The same for secure fills: arbitrary adapter text could echo a short OTP or a secret value back into model output.
                let message = safe_message(&SAFE_SECURE_ERROR_MESSAGES, code).unwrap_or("The browser extension couldn't complete that secure fill action.");
                let mut error = SecureError { message: message.to_owned(), ..SecureError::default() };
                if SAFE_SECURE_CODES.contains(&code) {
                    error.secure_code = Some(code.to_owned());
                    if (code == "ambiguous_field" || code == "no_matching_field") && answer.at("fieldKeys").is_array() {
                        static KEY: std::sync::LazyLock<fancy_regex::Regex> = std::sync::LazyLock::new(|| {
                            fancy_regex::Regex::new(r"^[A-Za-z_](?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9_-])){0,127}$").expect("a fixed pattern")
                        });
                        error.field_keys = Some(
                            answer.list("fieldKeys").iter().filter_map(Value::as_str).filter(|key| key_ok(&KEY, key)).take(64).map(str::to_owned).collect(),
                        );
                    }
                }
                return Err(error);
            }
            let message = match answer.text("error").filter(|text| !text.is_empty()) {
                Some(text) => js::head(text, 600),
                None => "The browser extension couldn't complete that action.",
            };
            return fail(message);
        }
        let result = if answer.has("result") && !answer.at("result").is_null() { answer.at("result").clone() } else { Value::Null };
        match kind {
            Kind::CardFill => {
                let unknown = result.yes("submitUnknown");
                let mut out = Map::new();
                out.put("filled", result.yes("filled"));
                out.put(
                    "filledFields",
                    result
                        .list("filledFields")
                        .iter()
                        .filter(|field| field.as_str().is_some_and(|field| SAFE_CARD_FILL_FIELDS.contains(&field)))
                        .cloned()
                        .collect::<Vec<_>>(),
                );
                out.put("frameCount", safe_int(result.at("frameCount")).unwrap_or(0));
                out.put("submitted", if unknown { Value::Null } else { Value::Bool(result.yes("submitted")) });
                if unknown {
                    out.put("submitUnknown", true);
                }
                out.put("secretTabProtected", result.yes("secretTabProtected"));
                if let Some(total) = safe_int(result.at("pageTotal")) {
                    out.put("pageTotal", total);
                }
                if !unknown && result.text("submitRefused").is_some_and(|reason| SAFE_SUBMIT_REFUSALS.contains(&reason)) {
                    out.put("submitRefused", result.at("submitRefused").clone());
                }
                Ok(Value::Object(out))
            }
            Kind::LptFill => {
                let unknown = result.yes("submitUnknown");
                let mut out = Map::new();
                out.put("filled", result.yes("filled"));
                if matches!(result.text("method"), Some("stripe_dom" | "webmcp")) {
                    out.put("method", result.at("method").clone());
                }
                out.put("submitted", if unknown { Value::Null } else { Value::Bool(result.yes("submitted")) });
                if unknown {
                    out.put("submitUnknown", true);
                }
                out.put("secretTabProtected", result.yes("secretTabProtected"));
                if let Some(total) = safe_int(result.at("pageTotal")) {
                    out.put("pageTotal", total);
                }
                if !unknown && result.text("submitRefused").is_some_and(|reason| SAFE_SUBMIT_REFUSALS.contains(&reason)) {
                    out.put("submitRefused", result.at("submitRefused").clone());
                }
                Ok(Value::Object(out))
            }
            Kind::PaymentInspect => Ok(self.inspected(&result, args)),
            Kind::Secure { allowed } => {
                let keep = |name: &str| -> Vec<Value> {
                    result.list(name).iter().filter(|key| key.as_str().is_some_and(|key| allowed.iter().any(|held| held == key))).cloned().collect()
                };
                let mut out = Map::new();
                out.put("filled", keep("filled"));
                out.put("missing", keep("missing"));
                if result.text("stepHint").is_some_and(|hint| ALLOWED_STEP_HINTS.contains(&hint)) {
                    out.put("stepHint", result.at("stepHint").clone());
                }
                if json::truthy(args.at("submit")) {
                    out.put("submitted", result.yes("submitted"));
                    if result.text("submitRefused").is_some_and(|reason| SAFE_SUBMIT_REFUSALS.contains(&reason)) {
                        out.put("submitRefused", result.at("submitRefused").clone());
                    }
                }
                Ok(Value::Object(out))
            }
            Kind::Plain { file } => {
                let mut result = result;
                if *file && (json::truthy(result.at("path")) || json::truthy(result.at("uploadId"))) {
                    let upload = if json::truthy(result.at("path")) { js::string(result.at("path")) } else { js::string(result.at("uploadId")) };
                    let Some(path) = self.dir.own_file(device_id, &upload) else { return fail("The browser screenshot didn't arrive.") };
                    let mut rest = result.as_object().cloned().unwrap_or_default();
                    rest.shift_remove("uploadId");
                    rest.put("path", path);
                    result = Value::Object(rest);
                }
                if js::len(&js::stringify(&result)) > MAX_RESULT {
                    return fail("The browser extension's answer was too large.");
                }
                Ok(result)
            }
            Kind::ScreenTab => unreachable_kind(),
        }
    }

    fn inspected(&self, result: &Value, args: &Value) -> Value {
        if args.at("phase").is_string() {
            let unsupported = obj!({"supported": false});
            let Some(proof) = payment_proof(result, args) else { return unsupported };
            if json::truthy(proof.at("receipt")) {
                return proof;
            }
            let checkout = proof.at("checkout");
            let (name, account, amount) = (checkout.at("merchantName"), checkout.at("merchantAccountId"), checkout.at("amount"));
            if !result.yes("supported")
                || (!result.at("pageTotal").is_null() && result.at("pageTotal") != amount)
                || result.at("merchantAccountId") != account
                || (json::truthy(result.at("merchantName")) && result.at("merchantName") != name)
            {
                return unsupported;
            }
            let mut out = proof.as_object().cloned().unwrap_or_default();
            out.put("supported", true);
            out.put("merchantName", name.clone());
            out.put("pageTotal", amount.clone());
            if json::truthy(account) {
                out.put("merchantAccountId", account.clone());
            }
            if matches!(result.text("method"), Some("stripe_dom" | "webmcp" | "virtual_card")) {
                out.put("method", result.at("method").clone());
            }
            return Value::Object(out);
        }
        static ACCOUNT: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^acct_[A-Za-z0-9_]+$").expect("a fixed pattern"));
        let mut out = Map::new();
        out.put("supported", result.yes("supported"));
        if json::truthy(result.at("method")) {
            out.put("method", js::head(&js::string(result.at("method")), 32));
        }
        if result.text("merchantAccountId").is_some_and(|id| ACCOUNT.is_match(id)) {
            out.put("merchantAccountId", result.at("merchantAccountId").clone());
        }
        if result.at("merchantName").is_string() {
            out.put("merchantName", clean_line(result.at("merchantName"), 120));
        }
        if let Some(total) = safe_int(result.at("pageTotal")) {
            out.put("pageTotal", total);
        }
        if result.at("reason").is_string() {
            out.put("reason", clean_line(result.at("reason"), 200));
        }
        Value::Object(out)
    }

    /// A device was removed: its asks end.
    pub fn forget(&self, device_id: &str) {
        let ended: Vec<oneshot::Sender<Outcome>> = {
            let mut state = self.state.lock();
            state.views.remove(device_id);
            state.secret_versions.remove(device_id);
            let ids: Vec<String> = state.pending.iter().filter(|entry| entry.device_id == device_id).map(|entry| entry.id.clone()).collect();
            ids.iter().filter_map(|id| Self::take(&mut state, id)).filter_map(|mut entry| entry.send.take()).collect()
        };
        for send in ended {
            let _ = send.send(Err(Error::new("That browser extension was removed.").into()));
        }
        self.dir.tools_changed();
    }

    /// The host stops: every ask ends.
    pub fn dispose(&self) {
        let ended: Vec<oneshot::Sender<Outcome>> = {
            let mut state = self.state.lock();
            state.secret_versions.clear();
            let ids: Vec<String> = state.pending.iter().map(|entry| entry.id.clone()).collect();
            ids.iter().filter_map(|id| Self::take(&mut state, id)).filter_map(|mut entry| entry.send.take()).collect()
        };
        for send in ended {
            let _ = send.send(Err(Error::new("Botkins is closing.").into()));
        }
    }
}

/// The key a purchase is known by to a store: `botkins_` and a digest.
fn purchase_key(key: &str) -> bool {
    key.strip_prefix("botkins_").is_some_and(|digest| digest.len() == 64 && digest.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
}

fn key_ok(pattern: &fancy_regex::Regex, key: &str) -> bool {
    pattern.is_match(key).unwrap_or(false)
}

fn unreachable_kind() -> Outcome {
    Err(Error::system("an ask of the tab view was answered as a tool").into())
}

/// The paired browsers as the router's [`Extension`]: each tool call goes through the working tab's lane, with the device it was sent to.
pub struct PairedBrowsers {
    tools: Arc<BrowserTools>,
    working: Arc<WorkingTab>,
}

impl PairedBrowsers {
    pub fn new(tools: Arc<BrowserTools>, working: Arc<WorkingTab>) -> Self {
        Self { tools, working }
    }
}

/// A paired browser's device as the router reads it: the state it reported is at the top.
fn flat(device: &Value, live: bool) -> Value {
    let mut out = device.as_object().cloned().unwrap_or_default();
    out.put("connected", live);
    let state = device.at("browser");
    out.put("enabled", if state.is_object() { !state.no("enabled") } else { true });
    for key in ["batchV1", "tabViewV1"] {
        if state.yes(key) {
            out.put(key, true);
        }
    }
    Value::Object(out)
}

#[async_trait]
impl Extension for PairedBrowsers {
    fn devices(&self) -> Vec<Value> {
        self.tools.devices().iter().map(|device| flat(device, device.text("id").is_some_and(|id| self.tools.dir.is_live(id)))).collect()
    }

    async fn call(&self, name: &str, args: Value, context: &Context) -> Result<Value, Error> {
        let (bot, chat, cancel) = (context.bot_id.as_deref(), context.chat_id.as_deref(), context.cancel.as_ref());
        if name == "browser_list" {
            return self.tools.call(name, &args, bot, chat, cancel).await;
        }
        // The router has already resolved a unique device. Do not reselect from a different list.
        let wanted = args.at("browser").clone();
        let device = self.devices().into_iter().find(|device| device.at("id") == &wanted && device.yes("connected") && !device.no("enabled"));
        let Some(device) = device else { return Err(Error::new("The selected browser disconnected. Choose a connected browser.")) };
        let id = js::string(device.at("id"));
        let browser_id = id.clone();
        let label = js::string(device.at("name"));
        let tools = self.tools.clone();
        let (chat, bot, cancel) = (chat.map(str::to_owned), bot.map(str::to_owned), cancel.cloned());
        let name_owned = name.to_owned();
        self.working
            .browser_step(&browser_id, Some(&label), name, args, move |args| async move {
                let mut sent = args.as_object().cloned().unwrap_or_default();
                sent.put("browser", id);
                tools.call(&name_owned, &Value::Object(sent), bot.as_deref(), chat.as_deref(), cancel.as_ref()).await
            })
            .await
    }

    async fn secure_fill(&self, device_id: &Value, payload: &Value, context: &Context) -> Result<Value, SecureError> {
        self.tools.secure_fill(device_id, payload, context.cancel.as_ref()).await
    }

    async fn payment_inspect(&self, device_id: &Value, payload: &Value, context: &Context) -> Result<Value, SecureError> {
        self.tools.payment_inspect(device_id, payload, context.cancel.as_ref()).await
    }

    async fn payment_lpt_fill(&self, device_id: &Value, payload: &Value, context: &Context) -> Result<Value, SecureError> {
        self.tools.payment_lpt_fill(device_id, payload, context.cancel.as_ref()).await
    }

    async fn payment_card_fill(&self, device_id: &Value, payload: &Value, context: &Context) -> Result<Value, SecureError> {
        self.tools.payment_card_fill(device_id, payload, context.cancel.as_ref()).await
    }
}

/// The transport of one tab of a paired browser, for the working tab's pictures and input.
pub struct TabTransport {
    tools: Arc<BrowserTools>,
    device_id: String,
    tab_id: u64,
}

impl TabTransport {
    /// The transport, when the browser can show tabs and is connected now.
    pub fn of(tools: &Arc<BrowserTools>, device_id: &str, tab_id: u64) -> Option<Arc<dyn Transport>> {
        let transport = Self { tools: tools.clone(), device_id: device_id.to_owned(), tab_id };
        transport.available().then(|| Arc::new(transport) as Arc<dyn Transport>)
    }
}

#[async_trait]
impl Transport for TabTransport {
    fn available(&self) -> bool {
        self.tools.devices().iter().any(|device| {
            let state = device.at("browser");
            device.text("id") == Some(self.device_id.as_str()) && state.yes("tabViewV1") && self.tools.dir.is_live(&self.device_id) && !state.no("enabled")
        })
    }

    async fn send(&self, message: Value) -> Result<Value, Error> {
        let mut args = message.as_object().cloned().unwrap_or_default();
        args.put("tabId", self.tab_id);
        self.tools.working_tab(&self.device_id, &Value::Object(args), None).await
    }
}
