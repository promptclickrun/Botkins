//! Shopify Checkout through the page's WebMCP: four fixed operations on a verified Shop checkout page
//! (`desktop/desktop/browser/shop-webmcp.mjs`).
//!
//! Nothing a page offers beyond `get_checkout`, `update_checkout`, `navigate_checkout` and `complete_checkout`
//! is ever called, and nothing a page throws is passed on. Completing re-reads the checkout in the same
//! document, needs the last step, and sends only when it equals, field by field, what the person's review was
//! made of. It sends once: a lost answer is never sent again.

use std::sync::{
    Arc, LazyLock,
    atomic::{AtomicBool, Ordering},
};

use bk_base::{Error, Json, Value, js, json};
use bk_browser::{
    ax::{Settle, settle_page},
    cdp::{CdpClient, Filter, SendOptions},
    engine::{NativeBrowserEngine, Tab},
    policy::{Resolver, is_private_or_reserved_ip},
    router::Context,
};
use regex::Regex;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::{
    payments::NativePayments,
    scripts::{PROTECTED_WORLD, RETURN_DOCUMENT, SHOP_DOCUMENT},
};

/// What a Shop checkout operation may be.
pub const SHOP_CHECKOUT_OPERATIONS: [&str; 4] = ["get_checkout", "update_checkout", "navigate_checkout", "complete_checkout"];
/// The steps of a Shop checkout.
pub const SHOP_CHECKOUT_STEPS: [&str; 4] = ["information", "shipping", "payment", "review"];

const CHECKOUT_STATUSES: [&str; 5] = ["incomplete", "requires_escalation", "ready_for_complete", "complete_in_progress", "completed"];
const UPDATE_CHECKOUT_KEYS: [&str; 6] = ["buyer", "fulfillment", "discounts", "declared_fields", "payment", "context"];
const PAYMENT_INSTRUMENT_KEYS: [&str; 5] = ["id", "type", "selected", "display", "billing_address"];
const UCP_ERROR_CODES: [&str; 9] = [
    "invalid_request",
    "rejected",
    "completion_failed",
    "internal_error",
    "update_failed",
    "buyer_action_required",
    "checkout_busy",
    "completion_in_progress",
    "navigation_failed",
];
const FORBIDDEN_JSON_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

const MAX_ARGS_BYTES: usize = 256 * 1024;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const READ_TIMEOUT_MS: u64 = 15_000;
const MUTATION_TIMEOUT_MS: u64 = 35_000;

static MYSHOPIFY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$").expect("a valid pattern"));
static PUBLIC_DOMAIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$").expect("a valid pattern"));
static RESERVED_TLD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(?:local|localhost|internal|test|invalid|example|onion|arpa|lan)$").expect("a valid pattern"));
static SHOPIFY_EDGE_V4: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^23\.227\.38\.(?:[0-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])$").expect("a valid pattern"));
static CHECKOUT_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^/(?:(?:[a-z]{2}(?:-[a-z]{2})?|[0-9]{1,20})/)?(?:pay/)?checkouts?/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_.-]+)*/?$").expect("a valid pattern")
});
static ORDER_PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/(?:(?:[a-z]{2}(?:-[a-z]{2})?|[0-9]{1,20})/)?orders/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_.-]+)*/?$").expect("a valid pattern"));
static FORBIDDEN_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)[\x00-\x1f\x7f\\]|%(?:2e|2f|5c)").expect("a valid pattern"));
static CURRENCY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[A-Z]{3}$").expect("a valid pattern"));

/// The sentence for each code a Shop checkout refusal has.
pub fn error_message(code: &str) -> &'static str {
    match code {
        "invalid_request" => "Invalid Shopify checkout request.",
        "unverified_origin" => "The tab origin is not a verified Shopify checkout.",
        "checkout_changed" => "The Shopify checkout tab or page changed. Re-read checkout before continuing.",
        "busy" => "The built-in browser is busy or payment-locked.",
        "stopped" => "Shopify checkout operation was stopped.",
        "webmcp_unavailable" => "This checkout page does not expose WebMCP tools.",
        "tool_unavailable" => "The requested Shopify checkout WebMCP tool is not registered on this page.",
        "ambiguous_tool" => "Multiple conflicting Shopify checkout WebMCP tools were found on this page.",
        "not_on_last_step" => "Checkout is not on the final step. Advance to the last step before completing.",
        "checkout_not_ready" => "Checkout is not ready to complete. Resolve missing fields first.",
        "already_completed" => "This checkout has already been completed.",
        "completion_in_progress" => "Checkout completion is already in progress. Do not retry.",
        "buyer_action_required" => "Buyer action is required on the checkout page before completing.",
        "checkout_mismatch" => "Checkout state changed since it was last read. Re-read and review before completing.",
        "completion_unknown" => "Checkout completion was submitted but could not be confirmed. Check order status instead of retrying.",
        "invalid_response" => "Shopify checkout returned an unexpected WebMCP response.",
        "rejected" => "Shopify checkout rejected the requested update.",
        "completion_failed" => "Shopify checkout could not confirm completion. Refresh checkout state before acting.",
        "internal_error" => "Shopify checkout encountered an internal error.",
        "update_failed" => "Shopify checkout update failed or timed out. Re-read checkout state before retrying.",
        "checkout_busy" => "Shopify checkout is busy processing another change.",
        "navigation_failed" => "Shopify checkout could not move to the requested step.",
        _ => "Shopify checkout returned an error.",
    }
}

/// Why a Shop checkout operation didn't happen.
#[derive(Clone, Debug, PartialEq)]
pub struct ShopError {
    pub code: Option<String>,
    pub message: String,
    /// The step the page said it is on (`{step: {current, all}}`).
    pub webmcp: Option<Box<Value>>,
    /// The order may have gone through.
    pub uncertain: bool,
    /// The page was in the middle of the call when it failed.
    pub mid_call: bool,
}

impl ShopError {
    /// `shopError(code)`.
    pub fn new(code: &str) -> Self {
        Self { code: Some(code.to_owned()), message: error_message(code).to_owned(), webmcp: None, uncertain: false, mid_call: false }
    }

    fn uncertain(code: &str, dispatched: bool) -> Self {
        Self { uncertain: dispatched, ..Self::new(code) }
    }

    /// An error that has no code: the words only.
    pub fn plain(message: impl Into<String>) -> Self {
        Self { code: None, message: message.into(), webmcp: None, uncertain: false, mid_call: false }
    }

    fn midway(code: &str) -> Self {
        Self { mid_call: true, ..Self::new(code) }
    }
}

impl From<ShopError> for Error {
    fn from(error: ShopError) -> Self {
        match error.code {
            Some(code) => Error::coded(code, error.message),
            None => Error::new(error.message),
        }
    }
}

impl From<bk_browser::cdp::CdpError> for ShopError {
    fn from(error: bk_browser::cdp::CdpError) -> Self {
        Self::plain(error.message)
    }
}

type Done<T> = Result<T, ShopError>;

fn is_safe_integer(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0)
}

/// `isSafeJsonValue`: no key that could poison an object, nothing too deep.
fn is_safe_json(value: &Value, depth: usize) -> bool {
    if depth > 24 {
        return false;
    }
    match value {
        Value::Array(items) => items.iter().all(|item| is_safe_json(item, depth + 1)),
        Value::Object(fields) => fields.iter().all(|(key, held)| !FORBIDDEN_JSON_KEYS.contains(&key.as_str()) && is_safe_json(held, depth + 1)),
        _ => true,
    }
}

fn byte_length(value: &Value) -> usize {
    js::stringify(value).len()
}

fn is_ipv6_edge(address: &str) -> bool {
    let trimmed = js::trim(address);
    let clean = trimmed.strip_prefix('[').unwrap_or(trimmed);
    let clean = clean.strip_suffix(']').unwrap_or(clean);
    let clean = clean.split('%').next().unwrap_or("").to_lowercase();
    if clean.parse::<std::net::Ipv6Addr>().is_err() {
        return false;
    }
    let halves: Vec<&str> = clean.split("::").collect();
    if halves.len() > 2 {
        return false;
    }
    let left: Vec<&str> = if halves[0].is_empty() { Vec::new() } else { halves[0].split(':').filter(|group| !group.is_empty()).collect() };
    if left.len() < 3 || !left[..3].iter().all(|group| (1..=4).contains(&group.len()) && group.bytes().all(|byte| byte.is_ascii_hexdigit())) {
        return false;
    }
    let part = |index: usize| u32::from_str_radix(left[index], 16).unwrap_or(u32::MAX);
    part(0) == 0x2620 && part(1) == 0x0127 && part(2) == 0xf00f
}

/// Whether an address is on Shopify's shared storefront edge (`23.227.38.0/24` or `2620:127:f00f::/48`).
pub fn is_shopify_edge_ip(address: &str) -> bool {
    let trimmed = js::trim(address);
    let clean = trimmed.strip_prefix('[').unwrap_or(trimmed);
    let clean = clean.strip_suffix(']').unwrap_or(clean);
    let bare = clean.split('%').next().unwrap_or("");
    if bare.parse::<std::net::Ipv4Addr>().is_ok() {
        SHOPIFY_EDGE_V4.is_match(clean)
    } else if bare.parse::<std::net::Ipv6Addr>().is_ok() {
        is_ipv6_edge(clean)
    } else {
        false
    }
}

/// Whether a path is a Shopify checkout path, or (for `get_checkout`) a Thank You or order status path.
pub fn is_verified_shopify_checkout_path(pathname: &str, allow_receipt: bool) -> bool {
    if !pathname.starts_with('/') || js::len(pathname) > 2048 || FORBIDDEN_PATH.is_match(pathname) {
        return false;
    }
    if pathname.split('/').any(|segment| segment == "." || segment == "..") {
        return false;
    }
    CHECKOUT_PATH.is_match(pathname) || (allow_receipt && ORDER_PATH.is_match(pathname))
}

/// What a verified Shopify checkout origin is.
#[derive(Clone, Debug, PartialEq)]
pub struct VerifiedOrigin {
    pub origin: String,
    pub host: String,
    pub local: bool,
}

/// Verifies that `origin` is a Shopify checkout origin: `https` without a port, a public name that is
/// `*.myshopify.com`, `shop.app`, `checkout.shopify.com`, `pay.shopify.com`, or a custom domain whose every
/// address is on Shopify's storefront edge. Loopback addresses count only when `allow_private` is set (a test's own server).
pub async fn verify_shopify_checkout_origin(origin: &Value, resolver: &dyn Resolver, allow_private: bool) -> Done<VerifiedOrigin> {
    let unverified = || ShopError::new("unverified_origin");
    let Some(text) = origin.as_str().filter(|text| !text.is_empty() && js::trim(text) == *text && js::len(text) <= 280) else { return Err(unverified()) };
    let parsed = Url::parse(text).map_err(|_| unverified())?;
    if parsed.origin().ascii_serialization() != text || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(unverified());
    }
    let host = parsed.host_str().unwrap_or("").to_lowercase();
    let loopback = host == "127.0.0.1" || host == "localhost" || host == "[::1]";
    if allow_private && loopback && (parsed.scheme() == "http" || parsed.scheme() == "https") {
        return Ok(VerifiedOrigin { origin: parsed.origin().ascii_serialization(), host, local: true });
    }
    if parsed.scheme() != "https" || parsed.port().is_some() {
        return Err(unverified());
    }
    let bare = host.strip_prefix('[').unwrap_or(&host);
    let bare = bare.strip_suffix(']').unwrap_or(bare).to_owned();
    if bare.parse::<std::net::IpAddr>().is_ok() || js::len(&bare) > 253 || !PUBLIC_DOMAIN.is_match(&bare) || RESERVED_TLD.is_match(&bare) {
        return Err(unverified());
    }
    let shopify_host = bare == "shop.app" || bare == "checkout.shopify.com" || bare == "pay.shopify.com" || MYSHOPIFY.is_match(&bare);
    let records = resolver.lookup(&bare).await.map_err(|_| unverified())?;
    if records.is_empty() {
        return Err(unverified());
    }
    for address in &records {
        if address.is_empty() || is_private_or_reserved_ip(address) {
            return Err(unverified());
        }
        if !shopify_host && !is_shopify_edge_ip(address) {
            return Err(unverified());
        }
    }
    Ok(VerifiedOrigin { origin: parsed.origin().ascii_serialization(), host: bare, local: false })
}

/// `validateWebmcpStep`: nothing when the page said nothing of its step, `Err(())` when what it said is wrong.
fn validate_webmcp_step(webmcp: Option<&Value>) -> Result<Option<Value>, ()> {
    let Some(webmcp) = webmcp else { return Ok(None) };
    let Some(step) = webmcp.as_object().and_then(|held| held.get("step")).and_then(Value::as_object) else { return Err(()) };
    let current = step.get("current");
    let all = step.get("all");
    let known = |value: &Value| value.as_str().is_some_and(|name| SHOP_CHECKOUT_STEPS.contains(&name));
    if current.is_none_or(|current| !current.is_null() && !known(current)) {
        return Err(());
    }
    let Some(all) = all.and_then(Value::as_array).filter(|all| all.iter().all(known)) else { return Err(()) };
    let mut seen: Vec<&Value> = Vec::new();
    for name in all {
        if seen.contains(&name) {
            return Err(());
        }
        seen.push(name);
    }
    let current = current.cloned().unwrap_or(Value::Null);
    if !current.is_null() && !all.is_empty() && !all.contains(&current) {
        return Err(());
    }
    Ok(Some(json!({"step": {"current": current, "all": all}})))
}

/// `validateCheckoutObject`: what a page answered is a UCP checkout, or the refusal of one.
pub fn validate_checkout_object(value: &Value, require_status: bool) -> Done<Value> {
    let invalid = || ShopError::new("invalid_response");
    if !value.is_object() || !is_safe_json(value, 0) || byte_length(value) > MAX_RESPONSE_BYTES {
        return Err(invalid());
    }
    let ucp = value.at("ucp");
    if !ucp.is_object() || !ucp.text("version").is_some_and(|version| !version.is_empty() && js::len(version) <= 64) {
        return Err(invalid());
    }
    let webmcp = validate_webmcp_step(value.get("webmcp")).map_err(|()| invalid())?;
    if ucp.text("status") == Some("error") {
        let Some(code) = value.at("error").is_object().then(|| value.at("error").text("code")).flatten() else { return Err(invalid()) };
        let code = if UCP_ERROR_CODES.contains(&code) { code } else { "checkout_error" };
        return Err(ShopError { webmcp: webmcp.map(Box::new), ..ShopError::new(code) });
    }
    if ucp.text("status") != Some("success") || value.text("status") == Some("navigation_started") {
        return Err(invalid());
    }
    match value.get("status") {
        Some(status) => {
            if !status.as_str().is_some_and(|name| CHECKOUT_STATUSES.contains(&name)) {
                return Err(invalid());
            }
        }
        None => {
            if require_status || (value.get("id").is_none() && webmcp.is_none()) {
                return Err(invalid());
            }
        }
    }
    if value.get("id").is_some_and(|id| !id.as_str().is_some_and(|id| !id.is_empty() && js::len(id) <= 2048)) {
        return Err(invalid());
    }
    if value.get("currency").is_some_and(|currency| !currency.as_str().is_some_and(|text| CURRENCY.is_match(text))) {
        return Err(invalid());
    }
    if let Some(totals) = value.get("totals")
        && !totals.as_array().is_some_and(|rows| rows.iter().all(|row| row.is_object() && row.at("type").is_string() && is_safe_integer(row.at("amount"))))
    {
        return Err(invalid());
    }
    for key in ["line_items", "messages"] {
        if value.get(key).is_some_and(|rows| !rows.as_array().is_some_and(|rows| rows.iter().all(Value::is_object))) {
            return Err(invalid());
        }
    }
    if value.get("order").is_some_and(|order| !(order.is_object() && order.text("id").is_some_and(|id| !id.is_empty()))) {
        return Err(invalid());
    }
    Ok(value.clone())
}

/// `validateArgs`: the arguments of an operation as the text the page is given.
pub fn validate_args(operation: &str, raw: Option<&Value>) -> Done<String> {
    let invalid = || ShopError::new("invalid_request");
    let empty = json!({});
    let args = raw.unwrap_or(&empty);
    if !args.is_object() || !is_safe_json(args, 0) {
        return Err(invalid());
    }
    let serialized = js::stringify(args);
    if serialized.len() > MAX_ARGS_BYTES {
        return Err(invalid());
    }
    let keys: Vec<&String> = args.as_object().map(|fields| fields.keys().collect()).unwrap_or_default();
    match operation {
        "get_checkout" | "complete_checkout" => {
            if !keys.is_empty() {
                return Err(invalid());
            }
            Ok("{}".to_owned())
        }
        "navigate_checkout" => {
            if keys.len() != 1 || keys[0] != "destination" || !args.at("destination").as_str().is_some_and(|step| SHOP_CHECKOUT_STEPS.contains(&step)) {
                return Err(invalid());
            }
            Ok(js::stringify(&json!({"destination": args.at("destination")})))
        }
        "update_checkout" => {
            let checkout = args.at("checkout");
            if keys.len() != 1 || keys[0] != "checkout" || !checkout.is_object() {
                return Err(invalid());
            }
            if checkout.as_object().is_some_and(|fields| fields.keys().any(|key| !UPDATE_CHECKOUT_KEYS.contains(&key.as_str()))) {
                return Err(invalid());
            }
            if let Some(payment) = checkout.get("payment") {
                if !payment.is_object() {
                    return Err(invalid());
                }
                if let Some(instruments) = payment.get("instruments") {
                    let Some(instruments) = instruments.as_array().filter(|list| list.len() <= 1) else { return Err(invalid()) };
                    for instrument in instruments {
                        let Some(fields) = instrument.as_object() else { return Err(invalid()) };
                        if fields.keys().any(|key| !PAYMENT_INSTRUMENT_KEYS.contains(&key.as_str())) {
                            return Err(invalid());
                        }
                    }
                }
            }
            Ok(serialized)
        }
        _ => Err(invalid()),
    }
}

/// `validateExpected`: the checkout the review was made of.
pub fn validate_expected(expected: Option<&Value>) -> Done<Value> {
    let invalid = || ShopError::new("invalid_request");
    let Some(expected) = expected.filter(|value| value.is_object() && is_safe_json(value, 0)) else { return Err(invalid()) };
    if byte_length(expected) > MAX_RESPONSE_BYTES || expected.at("ucp").text("status") != Some("success") {
        return Err(invalid());
    }
    validate_checkout_object(expected, true).map_err(|_| invalid())
}

/// The answer of one operation in the page, and the address it ended on.
struct Outcome {
    value: Value,
}

impl Outcome {
    fn ok(&self) -> bool {
        self.value.yes("ok")
    }

    fn code(&self) -> String {
        self.value.filled("code").unwrap_or("checkout_changed").to_owned()
    }

    fn dispatched(&self) -> bool {
        json::truthy(self.value.at("dispatched"))
    }

    fn navigated(&self) -> bool {
        json::truthy(self.value.at("navigated"))
    }
}

/// The top document of the tab: its remote object, and the address it has.
struct TopDocument {
    object_id: String,
    href: String,
}

async fn resolve_top_document(
    cdp: &CdpClient,
    tab: &Tab,
    origin: &str,
    allow_receipt: bool,
    group: &str,
    cancel: Option<&CancellationToken>,
) -> Done<TopDocument> {
    let changed = || ShopError::new("checkout_changed");
    let options = || SendOptions::session(&tab.session_id).stoppable_by(cancel).millis(5000);
    let tree = cdp.send("Page.getFrameTree", json!({}), options()).await?;
    let frame = tree.at("frameTree").at("frame");
    if !frame.is_object()
        || json::truthy(frame.at("parentId"))
        || frame.text("id") != Some(tab.target_id.as_str())
        || !json::truthy(frame.at("loaderId"))
        || json::truthy(frame.at("unreachableUrl"))
    {
        return Err(changed());
    }
    let href =
        format!("{}{}", js::string(frame.at("url")), if json::truthy(frame.at("urlFragment")) { js::string(frame.at("urlFragment")) } else { String::new() });
    let parsed = Url::parse(&href).map_err(|_| changed())?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.origin().ascii_serialization() != origin
        || frame.text("securityOrigin") != Some(origin)
    {
        return Err(changed());
    }
    if !is_verified_shopify_checkout_path(parsed.path(), allow_receipt) {
        return Err(changed());
    }
    let world =
        cdp.send("Page.createIsolatedWorld", json!({"frameId": frame.at("id"), "worldName": PROTECTED_WORLD, "grantUniveralAccess": false}), options()).await?;
    let Some(context) = world.at("executionContextId").as_i64().filter(|id| *id != 0) else { return Err(changed()) };
    let doc = cdp
        .send(
            "Runtime.callFunctionOn",
            json!({"executionContextId": context, "objectGroup": group, "functionDeclaration": RETURN_DOCUMENT, "returnByValue": false, "silent": true}),
            options(),
        )
        .await?;
    let object = doc.at("result").filled("objectId");
    let Some(object) = object.filter(|_| !json::truthy(doc.at("exceptionDetails"))) else { return Err(changed()) };
    let node = cdp.send("DOM.describeNode", json!({"objectId": object}), options()).await?;
    let Some(backend) = node.at("node").at("backendNodeId").as_i64().filter(|id| *id != 0) else { return Err(changed()) };
    let resolved = cdp.send("DOM.resolveNode", json!({"backendNodeId": backend, "objectGroup": group}), options()).await?;
    let Some(object_id) = resolved.at("object").filled("objectId") else { return Err(changed()) };
    Ok(TopDocument { object_id: object_id.to_owned(), href })
}

struct Operation<'a> {
    origin: &'a str,
    operation: &'a str,
    args_json: &'a str,
    expected: Option<&'a Value>,
    allow_receipt: bool,
}

async fn invoke(cdp: &CdpClient, tab: &Tab, group: &str, op: &Operation<'_>, cancel: Option<&CancellationToken>) -> Done<Outcome> {
    let top = resolve_top_document(cdp, tab, op.origin, op.allow_receipt, group, cancel).await?;
    let timeout = if op.operation == "get_checkout" { READ_TIMEOUT_MS } else { MUTATION_TIMEOUT_MS };
    let mut argument = json!({"origin": op.origin, "href": top.href, "operation": op.operation, "argsJson": op.args_json});
    if let (Some(expected), Some(fields)) = (op.expected, argument.as_object_mut()) {
        fields.insert("expected".into(), expected.clone());
    }
    let midway = || ShopError::midway(if op.operation == "complete_checkout" { "completion_unknown" } else { "checkout_changed" });
    let answer = cdp
        .send(
            "Runtime.callFunctionOn",
            json!({"objectId": top.object_id, "objectGroup": group, "functionDeclaration": SHOP_DOCUMENT, "arguments": [{"value": argument}],
                "returnByValue": true, "awaitPromise": true, "silent": true}),
            SendOptions::session(&tab.session_id).stoppable_by(cancel).millis(timeout),
        )
        .await;
    let answer = match answer {
        Ok(answer) => answer,
        Err(_) if cancel.is_some_and(CancellationToken::is_cancelled) => return Err(ShopError::new("stopped")),
        Err(_) => return Err(midway()),
    };
    let value = answer.at("result").at("value");
    if json::truthy(answer.at("exceptionDetails")) || !value.is_object() {
        return Err(midway());
    }
    Ok(Outcome { value: value.clone() })
}

/// Who asks, and how long the answer is waited for.
pub type Access = Context;

fn engine_cdp(engine: &NativeBrowserEngine) -> Done<CdpClient> {
    engine.cdp().map_err(|_| ShopError::new("checkout_changed"))
}

/// Runs one verified Shopify Checkout WebMCP operation on a tab of the built-in browser. Gives the checkout as the page
/// answered it (a UCP object, with no wrapper).
pub async fn run_shop_checkout(engine: &Arc<NativeBrowserEngine>, payments: &NativePayments, payload: &Value, access: &Access) -> Result<Value, ShopError> {
    let cancel = access.cancel.as_ref();
    let stopped = || cancel.is_some_and(CancellationToken::is_cancelled);
    if access.member {
        return Err(ShopError::plain("Browser tools are restricted to the host owner."));
    }
    if access.unattended {
        return Err(ShopError::plain("The built-in browser is only available in interactive owner chats."));
    }
    if stopped() {
        return Err(ShopError::new("stopped"));
    }
    let invalid = || ShopError::new("invalid_request");
    if !payload.is_object() {
        return Err(invalid());
    }
    let tab_id = payload.at("tabId");
    let Some(tab_id) = tab_id
        .as_u64()
        .filter(|id| *id >= 1)
        .or_else(|| tab_id.as_f64().filter(|n| n.fract() == 0.0 && *n >= 1.0 && *n <= 9_007_199_254_740_991.0).map(|n| n as u64))
    else {
        return Err(invalid());
    };
    let Some(operation) = payload.text("operation").filter(|name| SHOP_CHECKOUT_OPERATIONS.contains(name)) else { return Err(invalid()) };
    let args_json = validate_args(operation, payload.get("args"))?;
    let complete = operation == "complete_checkout";
    let validated = if complete { Some(validate_expected(payload.get("expected"))?) } else { None };
    if !complete && payload.get("expected").is_some() {
        return Err(invalid());
    }

    verify_shopify_checkout_origin(payload.at("origin"), engine.options().resolver.as_ref(), engine.options().allow_private).await?;
    if stopped() {
        return Err(ShopError::new("stopped"));
    }
    let origin = payload.text("origin").unwrap_or_default().to_owned();
    let cdp = engine_cdp(engine)?;
    if cdp.is_closed() {
        return Err(ShopError::new("checkout_changed"));
    }
    if payments.is_busy() || payments.is_locked() || engine.in_flight() > 0 {
        return Err(ShopError::new("busy"));
    }
    let Some(tab) = engine.tab(tab_id).filter(|tab| tab.id == tab_id) else { return Err(ShopError::new("checkout_changed")) };
    if engine.tab_by_target(&tab.target_id).is_none_or(|held| held.id != tab_id) || tab.pending_dialog().is_some() || tab.with(|state| state.payment_navigating)
    {
        return Err(ShopError::new("checkout_changed"));
    }
    if !payments.is_clean(&cdp, &tab) {
        return Err(ShopError::new("checkout_changed"));
    }

    let start_version = tab.navigation_version();
    let group = bk_base::uuid();
    let stale = Arc::new(AtomicBool::new(false));
    let off = {
        let (stale, session) = (stale.clone(), tab.session_id.clone());
        cdp.on_event(Filter::Session(tab.session_id.clone()), move |method, _, event_session| {
            if event_session == Some(session.as_str())
                && matches!(method, "Page.frameStartedLoading" | "Page.frameDetached" | "Page.frameNavigated" | "Page.navigatedWithinDocument")
            {
                stale.store(true, Ordering::SeqCst);
            }
        })
    };
    let attached = || {
        !stopped()
            && engine.cdp().is_ok_and(|now| now.same(&cdp))
            && !cdp.is_closed()
            && engine.tab(tab_id).is_some_and(|held| Arc::ptr_eq(&held, &tab))
            && engine.tab_by_target(&tab.target_id).is_some_and(|held| held.id == tab_id)
            && tab.pending_dialog().is_none()
    };

    let Some(admission) = payments.admit(engine) else { return Err(ShopError::new("busy")) };
    let result = work(engine, &cdp, &tab, &group, &origin, operation, &args_json, validated.as_ref(), &attached, &stale, start_version, cancel).await;
    drop(off);
    let _ = cdp.send("Runtime.releaseObjectGroup", json!({"objectGroup": group}), SendOptions::session(&tab.session_id).millis(1000)).await;
    drop(admission);
    result
}

/// The part of [`run_shop_checkout`] that holds the browser.
#[allow(clippy::too_many_arguments)]
async fn work(
    engine: &Arc<NativeBrowserEngine>,
    cdp: &CdpClient,
    tab: &Arc<Tab>,
    group: &str,
    origin: &str,
    operation: &str,
    args_json: &str,
    expected: Option<&Value>,
    attached: &(dyn Fn() -> bool + Sync),
    stale: &AtomicBool,
    start_version: u64,
    cancel: Option<&CancellationToken>,
) -> Result<Value, ShopError> {
    engine.check_working_step(tab.id).map_err(|error| ShopError::plain(error.message()))?;
    let changed = || ShopError::new("checkout_changed");
    let stopped = || cancel.is_some_and(CancellationToken::is_cancelled);
    let read = |allow_receipt: bool| Operation { origin, operation: "get_checkout", args_json: "{}", expected: None, allow_receipt };
    let settle = || async { settle_page(cdp, &tab.session_id, Settle::default(), cancel).await };
    // After a page that moved on, the checkout is read again (`get_checkout`), never sent again.
    let reread = |allow_receipt: bool| async move {
        let recovered = invoke(cdp, tab, group, &read(allow_receipt), cancel).await?;
        Ok::<Outcome, ShopError>(recovered)
    };
    let receipt = |recovered: Outcome| -> Option<Value> {
        if !recovered.ok() {
            return None;
        }
        let receipt = validate_checkout_object(recovered.value.at("value"), true).ok()?;
        let same = expected.is_none_or(|expected| expected.at("id").as_str().is_none_or(str::is_empty) || receipt.at("id") == expected.at("id"));
        (receipt.text("status") == Some("completed") && same).then_some(receipt)
    };

    let allow_receipt = operation == "get_checkout";
    let op = Operation { origin, operation, args_json, expected, allow_receipt };
    let outcome = match invoke(cdp, tab, group, &op, cancel).await {
        Ok(outcome) => outcome,
        Err(error) => {
            if stopped() {
                return Err(ShopError::new("stopped"));
            }
            if !error.mid_call {
                return Err(error);
            }
            if operation == "navigate_checkout" && attached() {
                settle().await;
                if !attached() {
                    return Err(changed());
                }
                let recovered = reread(false).await?;
                if !recovered.ok() {
                    return Err(ShopError::new(&recovered.code()));
                }
                return validate_checkout_object(recovered.value.at("value"), false);
            }
            if complete_op(operation) {
                // Never send again. Only read a receipt, when the page went on to the Thank You page.
                if attached() {
                    settle().await;
                    if attached()
                        && let Ok(recovered) = reread(true).await
                        && let Some(done) = receipt(recovered)
                    {
                        return Ok(done);
                    }
                }
                return Err(ShopError { uncertain: true, ..ShopError::new("completion_unknown") });
            }
            return Err(changed());
        }
    };

    if stopped() {
        return Err(ShopError::new("stopped"));
    }
    if !attached() {
        return Err(ShopError::uncertain(if outcome.dispatched() { "completion_unknown" } else { "checkout_changed" }, outcome.dispatched()));
    }
    if outcome.navigated() {
        if operation == "navigate_checkout" {
            settle().await;
            if !attached() {
                return Err(changed());
            }
            let recovered = reread(false).await?;
            if !recovered.ok() {
                return Err(ShopError::new(&recovered.code()));
            }
            return validate_checkout_object(recovered.value.at("value"), false);
        }
        if complete_op(operation) && outcome.dispatched() {
            settle().await;
            if attached()
                && let Ok(recovered) = reread(true).await
                && let Some(done) = receipt(recovered)
            {
                return Ok(done);
            }
            return Err(ShopError { uncertain: true, ..ShopError::new("completion_unknown") });
        }
        return Err(changed());
    }
    if !outcome.ok() {
        return Err(ShopError { uncertain: outcome.dispatched(), ..ShopError::new(&outcome.code()) });
    }
    if operation == "get_checkout" && (stale.load(Ordering::SeqCst) || tab.navigation_version() != start_version) {
        return Err(changed());
    }
    if let Some(href) = outcome.value.at("href").as_str() {
        let allow_post = operation == "get_checkout" || operation == "complete_checkout";
        let verified =
            Url::parse(href).ok().filter(|url| url.origin().ascii_serialization() == origin && is_verified_shopify_checkout_path(url.path(), allow_post));
        if verified.is_none() {
            return Err(ShopError::uncertain(if outcome.dispatched() { "completion_unknown" } else { "checkout_changed" }, outcome.dispatched()));
        }
    }
    validate_checkout_object(outcome.value.at("value"), operation != "navigate_checkout")
}

fn complete_op(operation: &str) -> bool {
    operation == "complete_checkout"
}
