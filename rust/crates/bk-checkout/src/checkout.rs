//! One checkout page, read and filled frame by frame (`class Checkout` of `desktop/desktop/browser/native-payments.mjs`).
//!
//! A checkout is the tab's top document and the payment frames that belong to it. Each frame is
//! inspected in an isolated world and the remote object that stays is the only way back to it: a
//! navigation destroys the object, even a reload of the same address. Nothing is written until every
//! frame has been checked again, and every check after a write goes through the same frames.
//!
//! A card number, a security code or a token is passed to the page as a separate argument of a call,
//! never in its source, and the host's copy is wiped when the call is done.

use std::{
    collections::HashSet,
    future::Future,
    pin::Pin,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Map, Value, js, json};
use bk_browser::{
    cdp::{CdpClient, Filter, SendOptions, Subscription},
    engine::{NativeBrowserEngine, Tab},
    guard::{ArmOptions, GuardOptions, NavigationGuard, SubmitGuard},
    policy::{extract_secret_needles, is_approved_submit_origin, parse_allowed_url_str},
};
use regex::Regex;
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;
use url::Url;
use zeroize::{Zeroize, Zeroizing};

use crate::scripts::{NATIVE_PROOF, PROTECTED_DOCUMENT, PROTECTED_MERCHANT, PROTECTED_WORLD, RETURN_DOCUMENT};

const LABEL: &str = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const CARD_HOSTS: [&str; 4] = ["js.stripe.com", "assets.braintreegateway.com", "checkout.shopifycs.com", "checkout.pci.shopifyinc.com"];
/// What a page's own refusal may be, and so what a fill may report as `submitRefused`.
pub const REFUSALS: [&str; 7] =
    ["missing_card_fields", "order_mismatch", "amount_mismatch", "total_unreadable", "cross_site_action", "origin_changed", "no_submit_button"];

static PROCESSOR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"^(?:checkoutshopper-{LABEL}\.adyen\.com|(?:{LABEL}\.)+squarecdn\.com)$")).expect("a valid pattern"));
static STRIPE_HOST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|\.)stripe\.com$").expect("a valid pattern"));
/// `ACCOUNT` of `native-payments.mjs`: a Stripe merchant account.
pub static ACCOUNT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^acct_[A-Za-z0-9_]{1,120}$").expect("a valid pattern"));
static LOOPBACK_ORIGIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^http://127\.0\.0\.1:[0-9]+$").expect("a valid pattern"));

/// Why a checkout step ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Fault {
    /// A refusal with a code a person is told of (`CheckoutRefusal`).
    Refused(String),
    /// Anything else: the page, the browser or a check failed. The person is told the checkout could not be verified.
    Failed,
}

impl Fault {
    pub fn refused(code: &str) -> Self {
        Self::Refused(code.to_owned())
    }
}

impl From<bk_browser::cdp::CdpError> for Fault {
    fn from(_: bk_browser::cdp::CdpError) -> Self {
        Self::Failed
    }
}

impl From<bk_base::Error> for Fault {
    fn from(_: bk_base::Error) -> Self {
        Self::Failed
    }
}

/// What a checkout step gives.
pub type Res<T> = Result<T, Fault>;

fn card_field(key: &str) -> bool {
    matches!(key, "number" | "expiry" | "expMonth" | "expYear" | "cvc")
}

/// `walletFrame`: a frame the wallet may fill is a public https page, the browser's own URL policy applying.
fn wallet_frame(src: &str, allow_private: bool) -> bool {
    parse_allowed_url_str(src, allow_private).is_ok_and(|url| url.scheme() == "https")
}

/// `allowedProcessor`: the card hosts a payment form may be served from.
fn allowed_processor(url: &str, card: bool, local: &str) -> Res<bool> {
    let parsed = Url::parse(url).map_err(|_| Fault::Failed)?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Ok(false);
    }
    if !local.is_empty() && parsed.origin().ascii_serialization() == local {
        return Ok(true);
    }
    if parsed.scheme() != "https" || parsed.port().is_some() {
        return Ok(false);
    }
    let host = parsed.host_str().unwrap_or("");
    Ok(if card { CARD_HOSTS.contains(&host) || PROCESSOR.is_match(host) } else { STRIPE_HOST.is_match(host) })
}

/// Text of a field the way `Array.prototype.join` writes it: nothing for what is missing.
fn joined(frame: &Value, key: &str) -> String {
    match frame.get(key) {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => js::string(other),
    }
}

fn frame_key(frame: &Value) -> String {
    ["id", "parentId", "loaderId", "securityOrigin", "url", "urlFragment"].iter().map(|key| joined(frame, key)).collect::<Vec<_>>().join("\n")
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|list| list.iter().map(js::string).collect()).unwrap_or_default()
}

/// What the page said of one frame when it was inspected (`inspect()` of `checkoutDocument`).
#[derive(Clone, Debug, Default)]
pub struct Info(pub Value);

impl Info {
    pub fn fields(&self) -> Vec<String> {
        strings(self.0.at("fields"))
    }

    pub fn required_fields(&self) -> Vec<String> {
        strings(self.0.at("requiredFields"))
    }

    pub fn pay(&self) -> bool {
        json::truthy(self.0.at("pay"))
    }

    pub fn account(&self) -> Option<String> {
        let account = self.0.at("account");
        (!account.is_null()).then(|| js::string(account))
    }

    /// The total the frame shows, when it shows one (`info.value != null`).
    pub fn has_value(&self) -> bool {
        !self.0.at("value").is_null()
    }

    fn refused(&self) -> bool {
        json::truthy(self.0.at("refused"))
    }

    fn children(&self) -> Vec<String> {
        strings(self.0.at("children"))
    }

    fn evidence(&self) -> bool {
        !self.fields().is_empty() || self.pay() || self.account().is_some() || self.has_value() || self.refused()
    }
}

/// A frame of the checkout that was inspected.
pub struct Frame {
    pub session: String,
    pub frame: Value,
    pub parent: Option<usize>,
    pub top: bool,
    pub key: String,
    pub origin: String,
    pub info: Info,
    object_id: String,
    pub web_account: Option<String>,
    /// The page's document node, when this frame may hold a merchant's WebMCP.
    document: Option<String>,
    /// The merchant's `apply`, from the last time its account was read.
    apply_object: Option<String>,
}

/// Where a call to the page is made.
enum Receiver {
    Context(i64),
    Object(String),
}

/// What a fill is told of the page it was approved for.
pub struct FillArgs<'a> {
    pub expected_amount: i64,
    pub submit: bool,
    pub card: Option<&'a CardSecret>,
    pub token: Option<&'a Zeroizing<String>>,
}

/// A card as the page is given it. The host's copy goes with the call.
pub struct CardSecret {
    pub number: Zeroizing<String>,
    pub exp_month: i64,
    pub exp_year: i64,
    pub cvc: Option<Zeroizing<String>>,
    pub cardholder_name: Option<Zeroizing<String>>,
    pub postal_code: Option<Zeroizing<String>>,
}

/// What the lock of a payment holds while a fill is under way (`lock` of `NativePayments`).
pub struct LockCell {
    pub tab_id: u64,
    pub origin: String,
    pub action: String,
    pub active: AtomicBool,
    pub order: parking_lot::Mutex<Option<Value>>,
    /// The host's mark of the purchase the card or token was written for, if it came with one.
    pub purchase: Option<String>,
}

impl LockCell {
    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }
}

/// What a fill gave back, as the person's payment machine reads it.
pub type Outcome = Value;

/// `cardValues`: what each field the frame offers is given from the card.
fn card_values(fields: &[String], card: &CardSecret) -> Map {
    let mut values = Map::new();
    let month = format!("{:02}", card.exp_month);
    for key in fields {
        match key.as_str() {
            "expiry" => {
                values.insert("expiry".into(), Value::String(format!("{month}/{}", card.exp_year)));
            }
            "expMonth" => {
                values.insert("expMonth".into(), Value::String(month.clone()));
            }
            "expYear" => {
                values.insert("expYear".into(), Value::String(card.exp_year.to_string()));
            }
            "number" => put_secret(&mut values, "number", Some(&card.number)),
            "cvc" => put_secret(&mut values, "cvc", card.cvc.as_ref()),
            "cardholderName" => put_secret(&mut values, "cardholderName", card.cardholder_name.as_ref()),
            "postalCode" => put_secret(&mut values, "postalCode", card.postal_code.as_ref()),
            _ => {}
        }
    }
    values
}

fn put_secret(values: &mut Map, key: &str, secret: Option<&Zeroizing<String>>) {
    if let Some(secret) = secret.filter(|secret| !secret.is_empty()) {
        values.insert(key.into(), Value::String(secret.to_string()));
    }
}

/// Wipes every text of a value before it is dropped.
pub fn wipe(value: &mut Value) {
    match value {
        Value::String(text) => text.zeroize(),
        Value::Array(items) => items.iter_mut().for_each(wipe),
        Value::Object(fields) => fields.values_mut().for_each(wipe),
        _ => {}
    }
}

/// The checkout of one tab.
pub struct Checkout {
    engine: Arc<NativeBrowserEngine>,
    pub tab: Arc<Tab>,
    cdp: CdpClient,
    pub version: u64,
    cancel: Option<CancellationToken>,
    group: String,
    pub origin: String,
    pub proof: Map,
    pub card: bool,
    pub wallet: bool,
    local: String,
    currency: String,
    decimals: usize,
    pub frames: Vec<Frame>,
    sessions: Vec<(String, Option<Arc<NavigationGuard>>)>,
    /// The frames that began to load, went away or moved within their document.
    touched: Arc<parking_lot::Mutex<HashSet<String>>>,
    watching: Option<Subscription>,
    /// The sessions those frames are heard from: the tab's own and those of the frames attached later.
    watched: Arc<parking_lot::Mutex<HashSet<String>>>,
    pub account: Option<String>,
    pub method: &'static str,
    pub recipients: Vec<usize>,
    pub relevant: Vec<usize>,
    pub pinned: Vec<usize>,
    pub submitter: Option<usize>,
    pub processor: Option<String>,
    pub id: String,
    allow_private: bool,
    frame_version: Option<u64>,
}

/// What a checkout is made from: the arguments of the call that are not secret.
pub struct Setup<'a> {
    pub origin: &'a str,
    pub card: bool,
    pub saved_card_review: bool,
    pub wallet_flag: bool,
    pub phase: Option<&'a str>,
    pub expected_order: Option<&'a Value>,
    pub expected_amount: Option<&'a Value>,
    pub currency: Option<&'a Value>,
    pub claimed_order: Option<&'a Value>,
    pub fixture_origin: Option<&'a str>,
    pub frame_version: Option<u64>,
}

pub(crate) async fn pause_or_stop(cancel: Option<&CancellationToken>, wait: Duration) -> bool {
    let stopped = async {
        match cancel {
            Some(cancel) => cancel.cancelled().await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        () = tokio::time::sleep(wait) => true,
        () = stopped => false,
    }
}

impl Checkout {
    /// `new Checkout(engine, tab, args, card, signal)`.
    pub fn new(engine: &Arc<NativeBrowserEngine>, tab: &Arc<Tab>, setup: &Setup<'_>, cancel: Option<&CancellationToken>) -> Res<Self> {
        let cdp = engine.cdp()?;
        let card = setup.card;
        let mut proof = Map::new();
        proof.insert("origin".into(), Value::String(setup.origin.to_owned()));
        proof.insert("tabId".into(), Value::from(tab.id));
        if let Some(order) = setup.expected_order {
            proof.insert("expectedOrder".into(), order.clone());
        }
        proof.insert("nativeCard".into(), Value::Bool(card && !setup.saved_card_review));
        if let Some(amount) = setup.expected_amount {
            proof.insert("expectedAmount".into(), amount.clone());
        }
        if let Some(currency) = setup.currency {
            proof.insert("currency".into(), currency.clone());
        }
        if setup.phase == Some("review")
            && let Some(claimed) = setup.claimed_order.filter(|claimed| json::truthy(claimed))
        {
            proof.insert("claimedOrder".into(), claimed.clone());
        }
        let wallet = card && setup.wallet_flag && !setup.saved_card_review;
        if wallet && !setup.origin.starts_with("https://") {
            return Err(Fault::refused("origin_changed"));
        }
        let allow_private = engine.options().allow_private;
        let parsed = Url::parse(setup.origin).map_err(|_| Fault::Failed)?;
        let mut local = if allow_private && parsed.scheme() == "http" { setup.origin.to_owned() } else { String::new() };
        // Loopback integration tests may host the processor on a second port. This is constructor-only, never taken from a tool payload or a page.
        if !local.is_empty()
            && LOOPBACK_ORIGIN.is_match(&local)
            && let Some(fixture) = setup.fixture_origin.filter(|fixture| LOOPBACK_ORIGIN.is_match(fixture))
        {
            local = fixture.to_owned();
        }
        let currency = setup.currency.filter(|value| json::truthy(value)).map_or_else(|| "usd".to_owned(), js::string).to_uppercase();
        if !bk_payments::money::is_supported_currency(&currency) {
            return Err(Fault::Failed);
        }
        let decimals = bk_payments::money::currency_digits(&currency);
        let touched: Arc<parking_lot::Mutex<HashSet<String>>> = Arc::default();
        let top_session = tab.session_id.clone();
        let watched: Arc<parking_lot::Mutex<HashSet<String>>> = Arc::new(parking_lot::Mutex::new(HashSet::from([top_session.clone()])));
        let watching = {
            let (touched, watched) = (touched.clone(), watched.clone());
            cdp.on_event(Filter::Any, move |method, params, session| {
                if session.is_some_and(|session| watched.lock().contains(session))
                    && matches!(method, "Page.frameStartedLoading" | "Page.frameDetached" | "Page.navigatedWithinDocument")
                {
                    touched.lock().insert(params.text("frameId").unwrap_or("").to_owned());
                }
            })
        };
        Ok(Self {
            engine: engine.clone(),
            tab: tab.clone(),
            cdp,
            version: tab.navigation_version(),
            cancel: cancel.cloned(),
            group: bk_base::uuid(),
            origin: setup.origin.to_owned(),
            proof,
            card,
            wallet,
            local,
            currency,
            decimals,
            frames: Vec::new(),
            sessions: vec![(top_session, tab.guard())],
            touched,
            watching: Some(watching),
            watched,
            account: None,
            method: "virtual_card",
            recipients: Vec::new(),
            relevant: Vec::new(),
            pinned: Vec::new(),
            submitter: None,
            processor: None,
            id: String::new(),
            allow_private,
            frame_version: setup.frame_version,
        })
    }

    fn stopped(&self) -> bool {
        self.cancel.as_ref().is_some_and(CancellationToken::is_cancelled)
    }

    /// Checkouts load and drop tracking and wallet-button frames all the time. Only the merchant page and the frames reviewed for payment can
    /// invalidate this.
    fn stale(&self) -> bool {
        let touched = self.touched.lock();
        touched.contains(&self.tab.target_id) || self.pinned.iter().any(|index| self.frames[*index].frame.text("id").is_some_and(|id| touched.contains(id)))
    }

    /// `send`: a command, but only while the tab is still the one the checkout was made for.
    async fn send(&self, session: Option<&str>, method: &str, params: Value) -> Res<Value> {
        let current = self.engine.cdp().is_ok_and(|now| now.same(&self.cdp))
            && !self.stale()
            && !self.stopped()
            && self.engine.tab(self.tab.id).is_some_and(|held| Arc::ptr_eq(&held, &self.tab))
            && self.tab.navigation_version() == self.version
            && self.tab.pending_dialog().is_none()
            && !self.tab.with(|state| state.payment_navigating);
        if !current {
            return Err(Fault::Failed);
        }
        let options = match session {
            Some(session) if !session.is_empty() => SendOptions::session(session),
            _ => SendOptions::default(),
        };
        Ok(self.cdp.send(method, params, options.stoppable_by(self.cancel.as_ref()).millis(5000)).await?)
    }

    /// `invoke`: runs a function in the page, with the values as arguments. Gives the value, or the remote object.
    async fn invoke(&self, session: &str, receiver: Receiver, function: &str, args: Vec<Value>, by_value: bool) -> Res<Value> {
        let mut params = Map::new();
        match receiver {
            Receiver::Context(id) => params.insert("executionContextId".into(), Value::from(id)),
            Receiver::Object(id) => params.insert("objectId".into(), Value::String(id)),
        };
        params.insert("objectGroup".into(), Value::String(self.group.clone()));
        params.insert("functionDeclaration".into(), Value::String(function.to_owned()));
        params.insert("returnByValue".into(), Value::Bool(by_value));
        params.insert("arguments".into(), Value::Array(args.into_iter().map(|value| json!({"value": value})).collect()));
        params.insert("awaitPromise".into(), Value::Bool(true));
        params.insert("silent".into(), Value::Bool(true));
        let answer = self.send(Some(session), "Runtime.callFunctionOn", Value::Object(params)).await?;
        let result = answer.at("result");
        if json::truthy(answer.at("exceptionDetails")) || !result.is_object() || (!by_value && !json::truthy(result.at("objectId"))) {
            return Err(Fault::Failed);
        }
        Ok(if by_value { result.at("value").clone() } else { result.at("objectId").clone() })
    }

    async fn isolated(&self, session: &str, frame_id: &str) -> Res<i64> {
        let world = self
            .send(Some(session), "Page.createIsolatedWorld", json!({"frameId": frame_id, "worldName": PROTECTED_WORLD, "grantUniveralAccess": false}))
            .await?;
        Ok(world.at("executionContextId").as_i64().unwrap_or(0))
    }

    /// `readProof(phase)`: the order the page shows, or what it refuses.
    pub async fn read_proof(&self, phase: &str) -> Res<Value> {
        let context = self.isolated(&self.tab.session_id, &self.tab.target_id).await?;
        let mut options = self.proof.clone();
        options.insert("phase".into(), Value::String(phase.to_owned()));
        self.invoke(&self.tab.session_id, Receiver::Context(context), &NATIVE_PROOF, vec![Value::Object(options)], true).await
    }

    /// `open()`: finds the frames, the fields and the one submit button. False when the page has no checkout this can fill.
    pub async fn open(&mut self) -> Res<bool> {
        let tree = self.send(Some(&self.tab.session_id.clone()), "Page.getFrameTree", json!({})).await?;
        let top = tree.at("frameTree").clone();
        if json::truthy(top.at("frame").at("parentId")) || top.at("frame").text("id") != Some(self.tab.target_id.as_str()) {
            return Err(Fault::Failed);
        }
        let (session, origin) = (self.tab.session_id.clone(), self.origin.clone());
        self.visit(session, top, origin, 0, None).await?;

        // An unrelated address widget must never receive saved billing details.
        let recipients: Vec<usize> = self
            .frames
            .iter()
            .enumerate()
            .filter(|(_, frame)| {
                if self.wallet && !frame.top {
                    frame.info.fields().iter().any(|key| card_field(key))
                } else {
                    !frame.info.fields().is_empty() || frame.web_account.is_some()
                }
            })
            .map(|(index, _)| index)
            .collect();
        let fields: Vec<String> = recipients.iter().flat_map(|index| self.frames[*index].info.fields()).collect();
        if self.card {
            if fields.len() == 1 && fields[0] == "cvc" && self.frames[recipients[0]].top {
                return Err(Fault::refused("saved_card_only"));
            }
            if !fields.iter().any(|key| key == "number") {
                return Ok(false);
            }
            let unique: HashSet<&String> = fields.iter().collect();
            let has = |name: &str| fields.iter().any(|key| key == name);
            if unique.len() != fields.len() || (has("expiry") && (has("expYear") || has("expMonth"))) {
                return Err(Fault::refused("duplicate_fields"));
            }
            let mut processors: Vec<&String> = Vec::new();
            for index in recipients.iter().filter(|index| !self.frames[**index].top) {
                let origin = &self.frames[*index].origin;
                if !processors.contains(&origin) {
                    processors.push(origin);
                }
            }
            if processors.len() > 1 {
                return Err(Fault::refused("frame_origin"));
            }
            if self.wallet && !processors.is_empty() {
                let processor = processors[0].clone();
                if recipients.iter().any(|index| self.frames[*index].top && self.frames[*index].info.fields().iter().any(|key| card_field(key))) {
                    return Err(Fault::refused("frame_origin"));
                }
                // Some payment forms omit the security code. Never treat a lone number input in an unrelated embed as a complete card group.
                if !(has("expiry") || has("expMonth") && has("expYear")) {
                    return Err(Fault::refused("invalid_fields"));
                }
                if processor != self.origin {
                    self.processor = Some(processor);
                }
            }
        } else {
            if recipients.is_empty() {
                return Ok(false);
            }
            if recipients.len() != 1 {
                return Err(Fault::Failed);
            }
            let only = &self.frames[recipients[0]];
            self.account = only.web_account.clone().filter(|account| !account.is_empty()).or_else(|| only.info.account());
            if let Some(account) = &self.account {
                self.proof.insert("merchantAccountId".into(), Value::String(account.clone()));
            }
            let valid = self.account.as_deref().is_some_and(|account| ACCOUNT.is_match(account));
            let account = self.account.clone();
            if !valid || self.frames.iter().any(|frame| frame.info.account().is_some_and(|held| Some(&held) != account.as_ref())) {
                return Err(Fault::Failed);
            }
        }
        self.method = if self.card {
            "virtual_card"
        } else if self.frames[recipients[0]].web_account.as_deref().is_some_and(|account| !account.is_empty()) {
            "webmcp"
        } else {
            "stripe_dom"
        };
        self.recipients = recipients.clone();

        // Keep the whole path to a nested field live, not just its leaf. No third origin may mediate the reviewed merchant-to-processor relationship.
        let mut path: HashSet<usize> = HashSet::from([0]);
        path.extend(recipients.iter().copied());
        for recipient in &recipients {
            let mut at = Some(*recipient);
            while let Some(index) = at {
                let frame = &self.frames[index];
                if self.wallet && frame.origin != self.origin && Some(&frame.origin) != self.processor.as_ref() {
                    return Err(Fault::refused("frame_origin"));
                }
                path.insert(index);
                at = frame.parent;
            }
        }
        self.relevant = (0..self.frames.len()).filter(|index| path.contains(index)).collect();
        // Re-discover every candidate on each pass, but don't make the approval depend on the loader or URL of an empty, unrelated widget. Keep all
        // paths to payment evidence, even if a frame won't receive any values.
        for index in 0..self.frames.len() {
            if self.frames[index].info.evidence() {
                let mut at = Some(index);
                while let Some(held) = at {
                    path.insert(held);
                    at = self.frames[held].parent;
                }
            }
        }
        self.pinned = (0..self.frames.len()).filter(|index| path.contains(index)).collect();
        let buttons: Vec<usize> = self.relevant.iter().copied().filter(|index| self.frames[*index].info.pay()).collect();
        if buttons.len() > 1 {
            return Err(Fault::refused("multiple_submit_buttons"));
        }
        self.submitter = buttons.first().copied();
        let facts: Vec<Value> = self
            .pinned
            .iter()
            .map(|index| {
                let frame = &self.frames[*index];
                json!([frame.key, frame.info.0.at("identity"), frame.info.0.at("action"), frame.info.0.at("fields"), frame.info.0.at("requiredFields")])
            })
            .collect();
        let version = self.frame_version.map_or(Value::Null, Value::from);
        let account = self.account.clone().map_or(Value::Null, Value::String);
        let seed = json!([self.tab.id, self.version, version, self.method, account, self.wallet, facts]);
        self.id = Sha256::digest(js::stringify(&seed).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
        Ok(true)
    }

    /// The field keys the frame at `index` offers.
    pub fn field_keys(&self, index: usize) -> Vec<String> {
        self.frames[index].info.fields()
    }

    /// The origin of the frame at `index`.
    pub fn frame_origin(&self, index: usize) -> String {
        self.frames[index].origin.clone()
    }

    /// Whether the frame at `index` is the tab's top document.
    pub fn is_top(&self, index: usize) -> bool {
        self.frames[index].top
    }

    /// How many frames were read.
    pub fn frame_count(&self) -> usize {
        self.frames.len()
    }

    /// Whether the one submit button is in the top document.
    pub fn submitter_is_top(&self) -> bool {
        self.submitter.is_some_and(|index| self.frames[index].top)
    }

    /// The ids of the frames the review is bound to.
    pub fn pinned_frame_ids(&self) -> std::collections::HashSet<String> {
        self.pinned.iter().filter_map(|index| self.frames[*index].frame.text("id").map(str::to_owned)).collect()
    }

    /// The fields each recipient frame needs, in order.
    pub fn required_card_fields(&self) -> Vec<String> {
        self.recipients.iter().flat_map(|index| self.frames[*index].info.required_fields()).collect()
    }

    /// The frames whose origins a cleanup must treat as the checkout's own: a shipping or help widget beside the checkout must not cause the host
    /// to close other tabs or remove workers on that widget's origin.
    pub fn cleanup_frames(&self) -> Vec<&Frame> {
        if self.wallet { self.relevant.iter().map(|index| &self.frames[*index]).collect() } else { self.frames.iter().collect() }
    }

    /// Where the checkout sends what is filled, for comparing across a reload of the page, where the DOM and loader ids must change.
    pub fn destinations(&self) -> String {
        let pinned: Vec<Value> = self
            .pinned
            .iter()
            .map(|index| {
                let frame = &self.frames[*index];
                json!([
                    frame.frame.at("url"),
                    frame.frame.get("urlFragment").cloned().unwrap_or(Value::Null),
                    frame.info.0.at("action"),
                    frame.info.0.at("fields"),
                    frame.info.0.at("requiredFields"),
                    frame.info.pay()
                ])
            })
            .collect();
        js::stringify(&json!([self.method, self.account.clone().map_or(Value::Null, Value::String), pinned]))
    }

    /// Reads one frame and, from it, the child frames that belong to the checkout.
    fn visit(
        &mut self,
        session: String,
        tree: Value,
        origin: String,
        depth: usize,
        parent: Option<usize>,
    ) -> Pin<Box<dyn Future<Output = Res<()>> + Send + '_>> {
        Box::pin(async move {
            let frame = tree.at("frame").clone();
            if self.wallet && depth > 0 && json::truthy(frame.at("unreachableUrl")) {
                return Err(Fault::refused("frame_unavailable"));
            }
            if self.frames.len() >= 24
                || depth > 4
                || !json::truthy(frame.at("loaderId"))
                || json::truthy(frame.at("unreachableUrl"))
                || frame.text("securityOrigin") != Some(origin.as_str())
                || !is_approved_submit_origin(frame.at("url"), &Value::String(origin.clone()), !self.local.is_empty())
            {
                return Err(Fault::refused("frame_origin"));
            }
            let href = format!("{}{}", joined(&frame, "url"), joined(&frame, "urlFragment"));
            let stripe = !self.card && allowed_processor(&href, false, &self.local)?;
            let frame_id = frame.text("id").unwrap_or("");
            self.touched.lock().remove(frame_id);
            let context = self.isolated(&session, frame_id).await?;
            if context == 0 {
                return Err(Fault::Failed);
            }
            let options = json!({"href": href, "origin": origin, "top": depth == 0, "card": self.card, "nativeCard": self.proof.get("nativeCard").cloned().unwrap_or(Value::Null),
                "wallet": self.wallet, "stripe": stripe, "currency": self.currency, "decimals": self.decimals});
            let object = self.invoke(&session, Receiver::Context(context), &PROTECTED_DOCUMENT, vec![options], false).await?;
            let object_id = js::string(&object);
            let info = self.invoke(&session, Receiver::Object(object_id.clone()), "function() { return this.inspect(); }", vec![], true).await?;
            if let Some(code) = info.text("refusalCode")
                && ["duplicate_fields", "invalid_fields", "multiple_submit_buttons", "ambiguous_scope", "no_card_fields"].contains(&code)
            {
                return Err(Fault::refused(code));
            }
            let index = self.frames.len();
            self.frames.push(Frame {
                session: session.clone(),
                frame: frame.clone(),
                parent,
                top: depth == 0,
                key: frame_key(&frame),
                origin: origin.clone(),
                info: Info(info),
                object_id: object_id.clone(),
                web_account: None,
                document: None,
                apply_object: None,
            });
            if !self.card && self.frames[index].info.fields().is_empty() && (origin == self.origin || stripe) {
                let document = self.invoke(&session, Receiver::Context(context), RETURN_DOCUMENT, vec![], false).await?;
                let node = self.send(Some(&session), "DOM.describeNode", json!({"objectId": document})).await?;
                let backend = node.at("node").at("backendNodeId").clone();
                let resolved = self.send(Some(&session), "DOM.resolveNode", json!({"backendNodeId": backend, "objectGroup": self.group})).await?;
                let Some(held) = resolved.at("object").filled("objectId") else { return Err(Fault::Failed) };
                self.frames[index].document = Some(held.to_owned());
                let account = self.merchant(index).await?;
                self.frames[index].web_account = account;
            }

            // Out-of-process iframes are absent from the parent's frame tree. Only attach to an allowed visible child resolved from this exact parent DOM node.
            for (child_index, src) in self.frames[index].info.children().into_iter().enumerate() {
                if src.is_empty() {
                    continue;
                }
                if self.wallet {
                    if !wallet_frame(&src, self.allow_private) {
                        continue;
                    }
                } else if !allowed_processor(&src, self.card, &self.local)?
                    && (self.card || Url::parse(&src).map_err(|_| Fault::Failed)?.origin().ascii_serialization() != self.origin)
                {
                    continue;
                }
                let child = self
                    .invoke(
                        &session,
                        Receiver::Object(object_id.clone()),
                        "function(index) { return this.child(index); }",
                        vec![Value::from(child_index)],
                        false,
                    )
                    .await?;
                let node = self.send(Some(&session), "DOM.describeNode", json!({"objectId": child})).await?;
                let node = node.at("node").clone();
                let Some(frame_id) = node.filled("frameId").map(str::to_owned).filter(|_| node.text("nodeName") == Some("IFRAME")) else {
                    return Err(Fault::Failed);
                };
                let mut found = tree.list("childFrames").iter().find(|item| item.at("frame").text("id") == Some(frame_id.as_str())).cloned();
                let mut child_session = session.clone();
                let expected = Url::parse(&src).map_err(|_| Fault::Failed)?.origin().ascii_serialization();
                if found.is_none() {
                    let target = self.send(None, "Target.getTargetInfo", json!({"targetId": frame_id})).await?;
                    let info = target.at("targetInfo");
                    let same_origin = info.text("url").and_then(|url| Url::parse(url).ok()).is_some_and(|url| url.origin().ascii_serialization() == expected);
                    if info.text("type") != Some("iframe")
                        || info.text("parentId") != frame.text("id") && info.text("parentFrameId") != frame.text("id")
                        || !same_origin
                    {
                        return Err(Fault::refused("frame_origin"));
                    }
                    let attached = self.send(None, "Target.attachToTarget", json!({"targetId": frame_id, "flatten": true})).await?;
                    child_session = attached.text("sessionId").unwrap_or("").to_owned();
                    self.sessions.push((child_session.clone(), None));
                    self.watched.lock().insert(child_session.clone());
                    self.send(Some(&child_session), "Page.enable", json!({})).await?;
                    let mut options = GuardOptions::new(self.engine.options().resolver.clone());
                    options.allow_private = self.allow_private;
                    let guard = NavigationGuard::install(&self.cdp, &child_session, options).await.map_err(|_| Fault::Failed)?;
                    if let Some(entry) = self.sessions.iter_mut().find(|(held, _)| *held == child_session) {
                        entry.1 = Some(Arc::new(guard));
                    }
                    let sub = self.send(Some(&child_session), "Page.getFrameTree", json!({})).await?;
                    found = Some(sub.at("frameTree").clone());
                }
                let child_tree = found.unwrap_or(Value::Null);
                if child_tree.at("frame").text("id") != Some(frame_id.as_str()) || child_tree.at("frame").text("parentId") != frame.text("id") {
                    return Err(Fault::Failed);
                }
                self.visit(child_session, child_tree, expected, depth + 1, Some(index)).await?;
            }
            Ok(())
        })
    }

    /// The merchant's own account, read again from its WebMCP; the page keeps the object that can apply a Link token.
    async fn merchant(&mut self, index: usize) -> Res<Option<String>> {
        let (session, document, href, origin) = {
            let frame = &self.frames[index];
            let href = format!("{}{}", joined(&frame.frame, "url"), joined(&frame.frame, "urlFragment"));
            (frame.session.clone(), frame.document.clone().ok_or(Fault::Failed)?, href, frame.origin.clone())
        };
        let handle = self.invoke(&session, Receiver::Object(document), &PROTECTED_MERCHANT, vec![Value::String(href), Value::String(origin)], false).await?;
        let handle = js::string(&handle);
        let account = self.invoke(&session, Receiver::Object(handle.clone()), "function() { return this.account; }", vec![], true).await?;
        let account = match account {
            Value::Null => None,
            Value::String(text) if ACCOUNT.is_match(&text) => Some(text),
            _ => return Err(Fault::Failed),
        };
        self.frames[index].apply_object = Some(handle);
        Ok(account)
    }

    /// `verify(amount, submitting)`: every frame still shows what was checked, and the total is the approved one.
    pub async fn verify(&self, amount: i64, submitting: bool) -> Res<Value> {
        let mut keys: HashSet<String> = HashSet::new();
        fn collect(tree: &Value, keys: &mut HashSet<String>) {
            keys.insert(frame_key(tree.at("frame")));
            for child in tree.list("childFrames") {
                collect(child, keys);
            }
        }
        let mut sessions = vec![self.tab.session_id.as_str()];
        for index in &self.pinned {
            let session = self.frames[*index].session.as_str();
            if !sessions.contains(&session) {
                sessions.push(session);
            }
        }
        for session in sessions {
            let tree = self.send(Some(session), "Page.getFrameTree", json!({})).await?;
            collect(tree.at("frameTree"), &mut keys);
        }
        if self.pinned.iter().any(|index| !keys.contains(&self.frames[*index].key)) {
            return Err(Fault::Failed);
        }
        for index in &self.relevant {
            let frame = &self.frames[*index];
            let needs_amount = frame.info.has_value();
            let check = self
                .invoke(
                    &frame.session,
                    Receiver::Object(frame.object_id.clone()),
                    "function(expected, submitting) { return this.check(expected, submitting); }",
                    vec![if needs_amount { Value::from(amount) } else { Value::Null }, Value::Bool(submitting)],
                    true,
                )
                .await?;
            if json::truthy(check.at("refused")) {
                return Ok(check);
            }
            if !check.at("value").is_null() && check.at("value") != &Value::from(amount) {
                return Ok(json!({"refused": "amount_mismatch", "value": check.at("value")}));
            }
        }
        Ok(json!({"value": amount}))
    }

    /// The reply of a fill: what was done, never a number the page showed after the first write could have been made.
    #[allow(clippy::too_many_arguments)]
    fn outcome(
        &self,
        lock: &LockCell,
        amount: i64,
        filled: bool,
        fields: &[String],
        refused: Option<&Value>,
        value: Option<&Value>,
        submitted: bool,
    ) -> Res<Outcome> {
        let refusal = refused.and_then(Value::as_str).filter(|code| !code.is_empty());
        if refusal.is_some_and(|code| !REFUSALS.contains(&code)) {
            return Err(Fault::Failed);
        }
        let mut out = Map::new();
        out.insert("method".into(), Value::String(self.method.to_owned()));
        out.insert("filled".into(), Value::Bool(filled));
        out.insert("submitted".into(), Value::Bool(submitted));
        out.insert("secretTabProtected".into(), Value::Bool(lock.is_active()));
        if self.card {
            out.insert("filledFields".into(), Value::Array(fields.iter().cloned().map(Value::String).collect()));
        }
        if let Some(code) = refusal {
            out.insert("submitRefused".into(), Value::String(code.to_owned()));
            if code == "missing_card_fields" {
                let missing: Vec<_> = value
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter(|key| card_field(key) || matches!(*key, "cardholderName" | "postalCode"))
                    .collect();
                out.insert("missingFields".into(), json!(missing));
            }
        }
        let shown = match (refusal, value) {
            (None, _) => Value::from(amount),
            (Some("amount_mismatch"), Some(held)) if !lock.is_active() && is_safe_integer(held) => held.clone(),
            _ => Value::Null,
        };
        out.insert("pageTotal".into(), shown);
        Ok(Value::Object(out))
    }

    /// `fill(args, lock)`: writes the card or the token into the frames that were reviewed, and submits when it was asked for.
    pub async fn fill(&mut self, args: &FillArgs<'_>, lock: &LockCell) -> Res<Outcome> {
        let amount = args.expected_amount;
        let mut fields: Vec<String> = Vec::new();
        let mut filled = false;
        let refusal = |check: &Value| (check.get("refused").cloned(), check.get("value").cloned());

        let before = self.verify(amount, false).await?;
        if json::truthy(before.at("refused")) {
            let (refused, value) = refusal(&before);
            return self.outcome(lock, amount, filled, &fields, refused.as_ref(), value.as_ref(), false);
        }
        // Check every processor frame before writing even the first field.
        if self.card && args.submit {
            let card = args.card.ok_or(Fault::Failed)?;
            let missing: Vec<_> = self
                .required_card_fields()
                .into_iter()
                .filter(|key| match key.as_str() {
                    "expiry" => card.exp_month == 0 || card.exp_year == 0,
                    "number" => card.number.trim().is_empty(),
                    "cvc" => card.cvc.as_ref().is_none_or(|text| text.trim().is_empty()),
                    "cardholderName" => card.cardholder_name.as_ref().is_none_or(|text| text.trim().is_empty()),
                    "postalCode" => card.postal_code.as_ref().is_none_or(|text| text.trim().is_empty()),
                    "expMonth" => card.exp_month == 0,
                    "expYear" => card.exp_year == 0,
                    _ => true,
                })
                .collect();
            if !missing.is_empty() {
                return self.outcome(lock, amount, filled, &fields, Some(&Value::from("missing_card_fields")), Some(&json!(missing)), false);
            }
        }
        // Stripe.js sends the payment to its own API, not back to the card frame.
        let stripe = self.card && self.recipients.iter().any(|index| self.frames[*index].origin == "https://js.stripe.com");
        let processor_origins: Vec<String> = stripe.then(|| "https://api.stripe.com".to_owned()).into_iter().collect();
        let mut guards: Vec<SubmitGuard> = Vec::new();
        for (session, guard) in &self.sessions {
            let frame = self.frames.iter().find(|frame| frame.session == *session).ok_or(Fault::Failed)?;
            let guard = guard.as_ref().ok_or(Fault::Failed)?;
            let secret = if self.card { args.card.map(|card| card.number.to_string()) } else { args.token.map(|token| token.to_string()) };
            let mut needles = json!([{"key": "token", "value": secret.clone().map_or(Value::Null, Value::String)}]);
            let found = extract_secret_needles(&needles);
            wipe(&mut needles);
            let armed = guard
                .arm_submit_guard(ArmOptions {
                    expected_origin: Value::String(frame.origin.clone()),
                    allow_local_http: !self.local.is_empty(),
                    settle_ms: Some(10_000.0),
                    main_frame_id: frame.frame.text("id").map(str::to_owned),
                    secrets: found,
                    on_submit_blocked: None,
                    // Analytics that post off-site are still blocked. Only a request carrying the card, or a navigation, stops the payment.
                    card_fill_only: self.card,
                    processor_origins: processor_origins.clone(),
                })
                .map_err(|_| Fault::Failed)?;
            guards.push(armed);
        }
        let guarded = |guards: &[SubmitGuard]| guards.iter().all(|guard| guard.active() && guard.blocked().is_none());

        // One read-only settling budget for the entire hosted fill. Never replay apply or submit. Revalidate the frame tree and controls after every wait.
        let hosted = self.card && self.recipients.iter().any(|index| !self.frames[*index].top);
        let mut waits: Vec<u64> = vec![50, 100, 200, 300];

        macro_rules! verify_step {
            ($submitting:expr) => {{
                loop {
                    let fresh = self.verify(amount, $submitting).await?;
                    if json::truthy(fresh.at("refused")) {
                        break fresh;
                    }
                    let proof = self.read_proof("check").await?;
                    if proof.yes("verified") {
                        break fresh;
                    }
                    // Keep the existing unwritten-refusal and journal semantics until at least one field has been written on a hosted checkout.
                    if !hosted || fields.is_empty() {
                        break json!({"refused": "order_mismatch"});
                    }
                    if proof.text("refused") == Some("amount_mismatch") {
                        break json!({"refused": "amount_mismatch"});
                    }
                    if proof.text("refused") != Some("total_unreadable") {
                        break json!({"refused": "order_mismatch"});
                    }
                    if waits.is_empty() {
                        break json!({"refused": "total_unreadable"});
                    }
                    if !guarded(&guards) {
                        break json!({"refused": "cross_site_action"});
                    }
                    if !pause_or_stop(self.cancel.as_ref(), Duration::from_millis(waits.remove(0))).await {
                        return Err(Fault::Failed);
                    }
                }
            }};
        }

        let recipients = self.recipients.clone();
        for index in &recipients {
            let has_web = self.frames[*index].web_account.as_deref().is_some_and(|account| !account.is_empty());
            if has_web && self.merchant(*index).await? != self.account {
                return Err(Fault::Failed);
            }
            let fresh = verify_step!(false);
            if json::truthy(fresh.at("refused")) {
                let (refused, value) = refusal(&fresh);
                return self.outcome(lock, amount, filled, &fields, refused.as_ref(), value.as_ref(), false);
            }
            if !guarded(&guards) {
                return self.outcome(lock, amount, filled, &fields, Some(&Value::from("cross_site_action")), None, false);
            }
            lock.active.store(true, Ordering::SeqCst);
            self.tab.with(|state| state.ref_map.clear());
            let (session, object, top, has_value) = {
                let frame = &self.frames[*index];
                (frame.session.clone(), frame.object_id.clone(), frame.top, frame.info.has_value())
            };
            if has_web {
                let Some(token) = args.token else { return Err(Fault::Failed) };
                let apply = self.frames[*index].apply_object.clone().ok_or(Fault::Failed)?;
                let done = self
                    .invoke(&session, Receiver::Object(apply), "function(value) { return this.apply(value); }", vec![Value::String(token.to_string())], true)
                    .await?;
                if done != Value::Bool(true) {
                    return Err(Fault::Failed);
                }
            } else {
                let mut values = if self.card {
                    card_values(&self.frames[*index].info.fields(), args.card.ok_or(Fault::Failed)?)
                } else {
                    let mut values = Map::new();
                    values.insert("token".into(), Value::String(args.token.map(|token| token.to_string()).unwrap_or_default()));
                    values
                };
                let order = if top {
                    let mut options = self.proof.clone();
                    options.insert("phase".into(), Value::from("check"));
                    Value::Object(options)
                } else {
                    Value::Null
                };
                let names: Vec<String> = values.keys().cloned().collect();
                let sent = Value::Object(values.clone());
                let check = self
                    .invoke(
                        &session,
                        Receiver::Object(object),
                        "function(expected, values, order) {\n            return this.apply(expected, values, order);\n          }",
                        vec![if has_value { Value::from(amount) } else { Value::Null }, sent, order],
                        true,
                    )
                    .await;
                for held in values.values_mut() {
                    wipe(held);
                }
                values.clear();
                let check = check?;
                if json::truthy(check.at("refused")) {
                    let (refused, value) = refusal(&check);
                    return self.outcome(lock, amount, filled, &fields, refused.as_ref(), value.as_ref(), false);
                }
                if self.card {
                    fields.extend(names);
                    self.proof.insert("entered".into(), Value::Bool(true));
                }
            }
        }
        filled = true;
        for index in &recipients {
            let has_web = self.frames[*index].web_account.as_deref().is_some_and(|account| !account.is_empty());
            if has_web && self.merchant(*index).await? != self.account {
                return Err(Fault::Failed);
            }
        }
        let last = if hosted && args.submit { verify_step!(true) } else { self.verify(amount, args.submit).await? };
        if json::truthy(last.at("refused")) {
            let (refused, value) = refusal(&last);
            return self.outcome(lock, amount, filled, &fields, refused.as_ref(), value.as_ref(), false);
        }
        if !guarded(&guards) {
            return self.outcome(lock, amount, filled, &fields, Some(&Value::from("cross_site_action")), None, false);
        }
        if !args.submit {
            return self.outcome(lock, amount, filled, &fields, None, None, false);
        }
        let Some(submitter) = self.submitter else {
            return self.outcome(lock, amount, filled, &fields, Some(&Value::from("no_submit_button")), None, false);
        };
        // Navigation can destroy the isolated world before CDP returns the click. Only a refusal from the pre-click checks can undo this receipt binding.
        let order = self.proof.get("expectedOrder").cloned().unwrap_or(Value::Null);
        *lock.order.lock() = Some(order.clone());
        let unknown = |this: &Self| -> Res<Outcome> {
            let mut out = this.outcome(lock, amount, filled, &fields, None, None, false)?;
            if let Some(map) = out.as_object_mut() {
                map.insert("submitted".into(), Value::Null);
                map.insert("pageTotal".into(), Value::Null);
                map.insert("submitUnknown".into(), Value::Bool(true));
            }
            Ok(out)
        };
        let mut options = self.proof.clone();
        options.insert("expectedOrder".into(), order);
        options.insert("phase".into(), Value::from("submit"));
        let (session, object) = (self.frames[submitter].session.clone(), self.frames[submitter].object_id.clone());
        let result =
            self.invoke(&session, Receiver::Object(object), "function(order) { return this.submit(null, order); }", vec![Value::Object(options)], true).await;
        let Ok(result) = result else { return unknown(self) };
        if let Some(code) = result.text("refused").filter(|code| REFUSALS.contains(code))
            && result.at("submitted").is_null()
        {
            *lock.order.lock() = None;
            return self.outcome(lock, amount, filled, &fields, Some(&Value::from(code)), result.get("value"), false);
        }
        if result.at("submitted") != &Value::Bool(true) {
            return unknown(self);
        }
        futures_util::future::join_all(guards.iter().map(|guard| guard.wait_for_block(Some(150.0), self.cancel.as_ref()))).await;
        // The page may have asked to leave without the browser having come to it: what happened to the order is known only when that is decided.
        if guards.iter().any(|guard| guard.blocked().is_some()) || !self.settled(&guards).await || guards.iter().any(|guard| guard.blocked().is_some()) {
            return unknown(self);
        }
        self.outcome(lock, amount, filled, &fields, None, None, true)
    }

    /// Whether everything the page did up to now was heard, and what it sent to another site was decided. False when that is not known in time.
    ///
    /// The browser's messages come in order, so an answer of the page comes after the news of all it did before. A page that is leaving does not
    /// answer until the next document is there, which is as slow as the shop: where it goes is known by then, so nobody waits for it.
    async fn settled(&self, guards: &[SubmitGuard]) -> bool {
        let Some(top) = self.sessions.iter().position(|(session, _)| *session == self.tab.session_id).and_then(|index| guards.get(index)) else { return false };
        let limit = Duration::from_secs(5);
        let decided = async {
            // A page that shows a dialog answers nothing, and does nothing, until the dialog is closed.
            if self.tab.pending_dialog().is_none() {
                tokio::select! {
                    // An error is an answer too: the document that was asked is gone.
                    _ = self.cdp.send("Runtime.evaluate", json!({"expression": "0", "silent": true}), self.tab.options(None, Some(10_000))) => {}
                    () = top.leaves() => {}
                }
            }
            futures_util::future::join_all(guards.iter().map(SubmitGuard::decided)).await;
            !self.cdp.is_closed() && !top.expired()
        };
        tokio::select! {
            settled = decided => settled,
            _ = pause_or_stop(self.cancel.as_ref(), limit) => false,
        }
    }

    /// `close()`: lets go of the page's objects and of the frames' sessions the checkout attached.
    pub async fn close(&mut self) {
        drop(self.watching.take());
        let top = self.tab.session_id.clone();
        let sessions = std::mem::take(&mut self.sessions);
        let cdp = self.cdp.clone();
        let group = self.group.clone();
        futures_util::future::join_all(sessions.into_iter().map(|(session, guard)| {
            let (cdp, group, top) = (cdp.clone(), group.clone(), top.clone());
            async move {
                let _ = cdp.send("Runtime.releaseObjectGroup", json!({"objectGroup": group}), SendOptions::session(&session).millis(1000)).await;
                if session != top {
                    drop(guard);
                    let _ = cdp.send("Target.detachFromTarget", json!({"sessionId": session}), SendOptions::default().millis(1000)).await;
                }
            }
        }))
        .await;
    }
}

fn is_safe_integer(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0)
}
