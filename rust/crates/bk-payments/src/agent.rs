//! The payment machine (`agent-payments.mjs`): a bot asks to pay, the person approves the exact
//! amount and merchant, and a wallet or the merchant's own protocol pays.
//!
//! Every request is one handle with one state. The state is held for a moment and never across an
//! `.await`; each step reads what it needs, lets go, and checks again after it waits (`check`). A
//! payment is written to the journal before its request leaves, and one whose result is unknown is
//! never sent again: the machine only reads the receipt.

use std::{
    collections::HashSet,
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Value, js, json, uuid};
use parking_lot::Mutex;
use regex::Regex;
use std::sync::LazyLock;
use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::{
    agent_env::{CardStore, Device, Done, Env, Fail, Seller, StoredCard, Turn},
    agent_pure::{WireCard, card_secret_ttl_ms, checkout_origin, expiry_ms, is_card_checkout_tab_allowed, pan_scrub_variants, pick_browser, wire_card},
    followup::{Asker, Finished, PaymentFollowup, Tracked},
    help::{Facts, checkout_help, checkout_recovery},
    host::{Fut, Host},
    journal::{Journal, Terms as JournalTerms, purchase_key},
    link::{LinkWallet, PollHooks, PollOptions},
    model_input::{self, Selection},
    money::format_minor_units,
    order::{check_order_terms, checkout_order, compare_order, confirmed_order_id, link_order_terms, manual_fill_target},
    plans::{Approval as PlanApproval, Executed, Executor, PlanState, PurchasePlans, Run, World},
    redact::{normalize_card_brand, redact_text},
    review::{Approval as CardMessage, WalletReview, missing_wallet_field, payment_approval_messages, wallet_review},
    shop_wallet::{Steps, Who},
    terms::{
        APPROVAL_WINDOW_MS, LINK_APPROVAL_HOSTS, LINK_EXTERNAL_HOSTS, LINK_STATUSES, LPT_VALIDITY_MS, check_spend_request_terms, should_continue_polling,
        validate_link_external_url, validate_review_input,
    },
    util::safe_int,
};

/// How long a handle can be asked about.
pub const HANDLE_TTL_MS: i64 = 35 * 60_000;
const SHOP_WINDOW_MS: i64 = 600_000;
const PENDING: [&str; 4] = ["created", "pending_approval", "requires_action", "approved"];
const ACTIVE: [&str; 6] = ["created", "pending_approval", "requires_action", "approved", "filled", "pending_otp"];
const INSPECTION_CODES: [&str; 21] = [
    "missing_card_fields",
    "saved_card_only",
    "duplicate_fields",
    "invalid_fields",
    "multiple_submit_buttons",
    "ambiguous_scope",
    "no_card_fields",
    "no_token_target",
    "no_submit_button",
    "checkout_changed",
    "order_mismatch",
    "amount_mismatch",
    "total_unreadable",
    "total_mismatch",
    "cross_site_action",
    "origin_changed",
    "frame_origin",
    "frame_unavailable",
    "checkout_unverified",
    "verification_required",
    "3ds_required",
];

static SPEND_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:lsrq|sr|si)_[A-Za-z0-9_-]{1,100}$").expect("a fixed pattern"));
static SPT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^spt_[A-Za-z0-9_-]{6,240}$").expect("a fixed pattern"));
static LAST4: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{4}$").expect("a fixed pattern"));
static WALLET_TARGET_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").expect("a fixed pattern"));

fn pending(status: &str) -> bool {
    PENDING.contains(&status)
}

fn active(status: &str) -> bool {
    ACTIVE.contains(&status)
}

/// A card the person chose for one order.
#[derive(Clone, Debug, PartialEq)]
pub struct Selected {
    pub key: String,
    pub entry: StoredCard,
    pub cvv: bool,
}

/// What the person is shown to choose a card with, kept to check the answer against.
#[derive(Clone, Default)]
pub struct Sheet {
    pub review: String,
    pub cards: Vec<Selected>,
    /// Why a card can't be used, by key.
    pub unavailable: Vec<(String, Option<String>)>,
}

/// Everything one payment request knows (the `state` of the JavaScript).
#[derive(Clone, Default)]
pub struct State {
    pub handle: String,
    pub surface_id: String,
    pub turn: Turn,
    pub wallet: Option<Arc<LinkWallet>>,
    pub store: Option<Arc<dyn CardStore>>,
    pub store_identity: u64,
    pub local_card: bool,
    /// The Shop quote under review: `{ order, cards, disclosures }`, and how to check the turn.
    pub shop: Option<Value>,
    pub shop_active: Option<Arc<dyn Fn() -> Done<()> + Send + Sync>>,
    pub planned: Option<Arc<dyn Fn() -> Done<()> + Send + Sync>>,
    pub seller: Option<Arc<dyn Seller>>,
    pub manual: bool,
    pub intent: String,
    pub credential_type: String,
    pub test: bool,
    pub amount: i64,
    pub currency: String,
    pub merchant_name: Option<String>,
    pub merchant_handle: Option<String>,
    pub network_id: Option<String>,
    pub browser_selector: Option<String>,
    pub claim: Option<Value>,
    pub plan: Option<Value>,
    pub status: String,
    pub note: Option<String>,
    pub approval: Option<String>,
    pub reviewed: bool,
    pub dispatched: bool,
    pub applied: bool,
    /// None until a fill has said whether the page submitted.
    pub submitted: Option<bool>,
    /// A later purchase was sent from the same tab, so what it shows is no longer this one's.
    pub tab_reused: bool,
    /// Which purchase this is, for the built-in browser's payment lock. It stays on this host and is
    /// never written into a page.
    pub purchase: String,
    pub polling: bool,
    pub filling: bool,
    pub voiding: bool,
    pub void_pending: bool,
    pub posted: bool,
    pub secret_tab_protected: bool,
    pub order_id: Option<String>,
    pub fill_stage: Option<String>,
    pub failure_reason: Option<String>,
    pub provider_mode_confirmed: bool,
    pub approval_deadline: i64,
    pub expires_at: i64,
    pub spend_request_id: Option<String>,
    pub funding_source: Option<Value>,
    pub approval_url: Option<String>,
    pub action_url: Option<String>,
    pub merchant_account_id: Option<String>,
    pub merchant_url: Option<String>,
    pub tab_id: Option<i64>,
    pub browser_device_id: Option<String>,
    pub tab_origin: Option<String>,
    pub order: Option<Value>,
    pub wallet_target: Option<Value>,
    pub required_card_fields: Option<Value>,
    pub superseded_by: Option<String>,
    pub sheet: Option<Sheet>,
    pub unsubscribe: Option<u64>,
    pub acp: bool,
}

impl State {
    fn merchant(&self) -> &str {
        self.merchant_name.as_deref().unwrap_or("")
    }

    fn order_text(&self, key: &str) -> Option<String> {
        self.order.as_ref().and_then(|order| order.get(key)).filter(|value| !value.is_null()).map(js::string)
    }

    /// `nativePurchaseOptions(state)`: what the built-in browser tells this purchase apart by.
    fn native_purchase(&self) -> Option<&str> {
        (self.browser_device_id.as_deref() == Some("native") && self.intent == "purchase").then_some(self.purchase.as_str())
    }

    fn fork(&self) -> Option<Value> {
        (!self.turn.fork_id.is_empty()).then(|| Value::from(self.turn.fork_id.clone()))
    }

    /// `approvedNativePurchase(state)`.
    fn approved_native_purchase(&self) -> bool {
        self.local_card || (self.browser_device_id.as_deref() == Some("native") && self.intent == "purchase" && self.approval.as_deref() == Some("approved"))
    }
}

/// One payment request.
pub struct Handle {
    pub id: String,
    pub cancel: CancellationToken,
    pub journal: Mutex<Option<Journal>>,
    /// Waits for the person's choice of a card; None is a refusal or the end of the review.
    review: Mutex<Option<oneshot::Sender<Option<Selected>>>>,
    s: Mutex<State>,
}

impl Handle {
    fn new(state: State, cancel: CancellationToken) -> Arc<Self> {
        Arc::new(Self { id: state.handle.clone(), cancel, journal: Mutex::new(None), review: Mutex::new(None), s: Mutex::new(state) })
    }

    /// Reads the state for a moment.
    pub fn r<R>(&self, read: impl FnOnce(&State) -> R) -> R {
        read(&self.s.lock())
    }

    fn w<R>(&self, change: impl FnOnce(&mut State) -> R) -> R {
        change(&mut self.s.lock())
    }

    fn snapshot(&self) -> State {
        self.s.lock().clone()
    }
}

/// What the review of a button press gives back.
pub struct Reviewed {
    pub answer: Value,
    /// What the press goes on to do (cancel, show, open), when it has more to do.
    pub turn: Option<Fut<'static, ()>>,
}

fn answer_of(action: &Value, extra: &[(&str, Value)]) -> Value {
    let mut out = Map::new();
    out.put("ok", true);
    out.put("route", "payment");
    out.put("actionId", action.at("actionId").clone());
    out.put("idempotent", false);
    for (key, value) in extra {
        out.put(key, value.clone());
    }
    Value::Object(out)
}

/// The agent payments of one workspace.
pub struct AgentPayments {
    env: Arc<dyn Env>,
    host: Arc<dyn Host>,
    link: Arc<dyn Fn() -> Option<Arc<LinkWallet>> + Send + Sync>,
    shop: Option<Arc<crate::shop_wallet::ShopWallet>>,
    poll_interval: Duration,
    poll_timeout_ms: i64,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    handles: Mutex<Vec<Arc<Handle>>>,
    creating: Mutex<Vec<(u64, CancellationToken, String)>>,
    /// Checkouts whose review is being made.
    starting: Mutex<HashSet<String>>,
    /// Link requests being made, for identical calls to share.
    requests: Mutex<Vec<Creation>>,
    superseded: Mutex<Vec<Arc<Handle>>>,
    next_creating: AtomicU64,
    pub plans: Arc<PurchasePlans>,
    pub receipts: Arc<PaymentFollowup>,
    me: Weak<Self>,
}

/// What the machine is made from.
pub struct AgentConfig {
    pub env: Arc<dyn Env>,
    pub host: Arc<dyn Host>,
    pub link: Arc<dyn Fn() -> Option<Arc<LinkWallet>> + Send + Sync>,
    pub shop: Option<Arc<crate::shop_wallet::ShopWallet>>,
    pub poll_interval: Duration,
    pub poll_timeout_ms: i64,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

struct PlanWorld(Weak<AgentPayments>);
struct PlanExec(Weak<AgentPayments>);

/// What a request came to before any wait for Link: its answer, or a review still to be approved.
#[derive(Clone)]
enum Started {
    Answer(String),
    Waiting(Arc<Handle>),
}

/// A Link request being made. Only its creation is shared, never the person's decision.
struct Creation {
    id: u64,
    task: u64,
    bot_id: String,
    chat_id: String,
    fork_id: String,
    args: Value,
    made: watch::Receiver<Option<Done<Started>>>,
}

/// Takes a creation out when it ends, also when its caller has gone.
struct Ending<'a>(&'a Mutex<Vec<Creation>>, u64);

impl Drop for Ending<'_> {
    fn drop(&mut self) {
        self.0.lock().retain(|creation| creation.id != self.1);
    }
}

/// Holds a checkout while its review is made, so that two requests never make one each.
struct Starting<'a>(&'a Mutex<HashSet<String>>, String);

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        self.0.lock().remove(&self.1);
    }
}

/// Only a live review or submission can occupy a checkout. Results belong to their own handles, even
/// when the next purchase has exactly the same terms.
fn reviewing(s: &State) -> bool {
    pending(&s.status) || s.status == "submitting" || s.status == "pending_otp" || s.void_pending
}

fn plan_turn(plan: &Value, bot_name: String) -> Turn {
    Turn {
        chat_id: plan.text("chatId").unwrap_or("").to_owned(),
        bot_id: plan.text("botId").unwrap_or("").to_owned(),
        bot_name,
        fork_id: plan.text("forkId").unwrap_or("").to_owned(),
        run_id: plan.text("runId").unwrap_or("").to_owned(),
        task: 0,
    }
}

impl World for PlanWorld {
    fn principal_name(&self, principal_id: &str, bot_id: &str) -> Option<String> {
        self.0.upgrade()?.env.principal_name(principal_id, bot_id)
    }
    fn visible(&self, chat_id: &str, bot_id: &str, fork_id: &str) -> bool {
        self.0.upgrade().is_some_and(|me| me.env.plan_chat_visible(chat_id, bot_id, fork_id))
    }
    fn bot_present(&self, bot_id: &str) -> bool {
        self.0.upgrade().is_some_and(|me| me.env.bot_present(bot_id))
    }
    fn chat_busy(&self, chat_id: &str) -> bool {
        self.0.upgrade().is_none_or(|me| me.env.chat_busy(chat_id))
    }
    fn may_request(&self, bot_id: &str, chat_id: &str) -> bool {
        self.0.upgrade().is_some_and(|me| me.env.payments_allowed(&Turn { chat_id: chat_id.to_owned(), bot_id: bot_id.to_owned(), ..Turn::default() }))
    }
    fn card_updated_at(&self, card_id: &str) -> Option<f64> {
        let store = self.0.upgrade()?.env.card_store().filter(|store| !store.locked())?;
        store.find(card_id).map(|card| card.updated_at)
    }
    fn post_line(&self, chat_id: &str, bot_id: &str, text: &str) {
        if let Some(me) = self.0.upgrade() {
            me.env.post_line(chat_id, bot_id, text);
        }
    }
}

impl Executor for PlanExec {
    fn execute<'a>(&'a self, run: &'a Run) -> Fut<'a, Result<Executed, Error>> {
        Box::pin(async move {
            let me = self.0.upgrade().ok_or_else(|| Error::new("Wallet unavailable."))?;
            Ok(me.run_plan(run).await?)
        })
    }

    fn ended(&self, run: &Run, status: &str) {
        let Some(me) = self.0.upgrade() else { return };
        if matches!(status, "ordered" | "submitted" | "uncertain") {
            return;
        }
        let handle = run.plan.text("handle").unwrap_or("");
        let Some(h) = me.find(handle).filter(|h| h.r(|state| state.failure_reason.is_none())) else { return };
        h.w(|state| {
            state.status = if status == "expired" { "expired" } else { "invalid" }.to_owned();
            state.note = Some(if status == "expired" { "The plan expired." } else { "Review the checkout again before paying." }.to_owned());
        });
        me.post(&h);
    }
}

fn put_some(map: &mut Map, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        map.put(key, value);
    }
}

impl AgentPayments {
    pub fn new(config: AgentConfig) -> Arc<Self> {
        let AgentConfig { env, host, link, shop, poll_interval, poll_timeout_ms, now } = config;
        Arc::new_cyclic(|me: &Weak<Self>| {
            let plans = PurchasePlans::new(host.clone(), Arc::new(PlanWorld(me.clone())), Arc::new(PlanExec(me.clone())), now.clone());
            let receipts = PaymentFollowup::new(host.clone(), now.clone());
            Self {
                env,
                host,
                link,
                shop,
                poll_interval,
                poll_timeout_ms,
                now,
                handles: Mutex::new(Vec::new()),
                creating: Mutex::new(Vec::new()),
                starting: Mutex::new(HashSet::new()),
                requests: Mutex::new(Vec::new()),
                superseded: Mutex::new(Vec::new()),
                next_creating: AtomicU64::new(1),
                plans,
                receipts,
                me: me.clone(),
            }
        })
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    fn wallet(&self) -> Option<Arc<LinkWallet>> {
        (self.link)()
    }

    fn find(&self, handle: &str) -> Option<Arc<Handle>> {
        self.handles.lock().iter().find(|h| h.id == handle).cloned()
    }

    fn all(&self) -> Vec<Arc<Handle>> {
        self.handles.lock().clone()
    }

    fn insert(&self, h: &Arc<Handle>) {
        let mut handles = self.handles.lock();
        match handles.iter_mut().find(|held| held.id == h.id) {
            Some(slot) => *slot = h.clone(),
            None => handles.push(h.clone()),
        }
    }

    fn remove_handle(&self, id: &str) {
        self.handles.lock().retain(|held| held.id != id);
    }

    /// A screen-taking tool needs only the fact of a protected review, never a handle, an order or the
    /// contents of the payment sheet.
    pub fn protecting_screen(&self) -> bool {
        if !self.creating.lock().is_empty() {
            return true;
        }
        self.all().iter().any(|h| h.r(|s| pending(&s.status) && s.approval_deadline > self.now()))
    }

    fn begin_creating(&self, chat_id: &str) -> (u64, CancellationToken) {
        let (id, token) = (self.next_creating.fetch_add(1, Ordering::SeqCst), CancellationToken::new());
        self.creating.lock().push((id, token.clone(), chat_id.to_owned()));
        (id, token)
    }

    fn end_creating(&self, id: u64) {
        self.creating.lock().retain(|(held, _, _)| *held != id);
    }

    /// Stops everything under way for a chat, or for every chat.
    pub fn cancel(&self, chat_id: Option<&str>) {
        for (_, token, chat) in self.creating.lock().iter() {
            if chat_id.is_none_or(|id| id.is_empty() || id == chat) {
                token.cancel();
            }
        }
        for h in self.all() {
            if chat_id.is_none_or(|id| id.is_empty() || h.r(|s| s.turn.chat_id == id)) {
                self.stop(&h, "canceled", None);
            }
        }
    }

    /// Lets go of the plans and the follow-up.
    pub fn close(&self) {
        self.plans.close();
        self.receipts.close();
    }

    /// `check(state)`: refuses unless the review is still live, and the turn, the approval and the
    /// wallet are what they were.
    fn check(&self, h: &Handle) -> Done<()> {
        let s = h.snapshot();
        match &s.planned {
            Some(planned) => planned()?,
            None => self.env.check_turn(&s.turn)?,
        }
        if h.cancel.is_cancelled() || !pending(&s.status) {
            return Err(Fail::new("Payment handle is no longer active."));
        }
        if self.now() >= s.approval_deadline {
            return Err(Fail::new(if s.local_card { "Wallet approval has expired." } else { "Link approval has expired." }));
        }
        if let Some(active) = &s.shop_active {
            return active();
        }
        if s.local_card {
            let current = self.env.card_store();
            let same = match (&s.store, &current) {
                (Some(held), Some(now)) => held.identity() == now.identity() && !held.locked(),
                _ => false,
            };
            if !same {
                return Err(Fail::new("Unlock Wallet and review again."));
            }
        } else {
            let same = match (&s.wallet, self.wallet()) {
                (Some(held), Some(now)) => Arc::ptr_eq(held, &now) && now.is_connected(),
                _ => false,
            };
            if !same {
                return Err(Fail::new("Link wallet is not connected."));
            }
        }
        Ok(())
    }

    fn record_audit(&self, h: &Handle, entry: Value) {
        if let Some(wallet) = h.r(|s| s.wallet.clone()) {
            wallet.record_audit(&entry);
        }
    }

    /// Writes down that a checkout was refused and gives the refusal.
    fn refuse_inspection(&self, h: &Handle, reason: &str) -> Fail {
        let code = if INSPECTION_CODES.contains(&reason) { reason } else { "checkout_unverified" };
        let (credential_type, test, note) = h.r(|s| {
            (
                s.credential_type.clone(),
                s.test,
                (s.local_card && s.reviewed).then(|| format!("wallet:approved:{}", s.fill_stage.clone().unwrap_or_else(|| "undefined".to_owned()))),
            )
        });
        let mut entry = Map::new();
        entry.put("action", format!("refused_{code}"));
        entry.put("status", "refused");
        entry.put("credentialType", credential_type);
        entry.put("test", test);
        put_some(&mut entry, "note", note);
        self.record_audit(h, Value::Object(entry));
        Fail::coded(checkout_help(Some(code)), code)
    }

    /// The browser that holds the tab, and the origin of its page. `purchase` is the request it is
    /// looked at for, when the browser's payment lock keeps the address back.
    async fn resolve_browser_for_tab(&self, tab_id: i64, selector: Option<&str>, purchase: Option<&State>) -> Done<(String, String)> {
        let devices: Vec<Device> = self.env.devices().into_iter().filter(|d| d.connected && d.enabled && (!d.native || d.id == "native")).collect();
        let candidates: Vec<&Device> = match selector.filter(|s| !s.is_empty()) {
            Some(selector) => pick_browser(&devices, selector).into_iter().collect(),
            None => devices.iter().collect(),
        };
        if candidates.is_empty() {
            return Err(Fail::new("No matching connected browser is enabled for checkout."));
        }
        let mut hits = Vec::new();
        for device in candidates {
            // A device's error may hold a private checkout URL, so nothing of it is kept.
            let tabs =
                self.env.tabs(&device.id).await.map_err(|_| Fail::new("Could not check the selected browser. Choose a connected browser and checkout tab."))?;
            if let Some(tab) = tabs.into_iter().find(|tab| tab.id == tab_id) {
                hits.push((device.id.clone(), tab));
            }
        }
        let [(device, tab)] = <[_; 1]>::try_from(hits).map_err(|_| Fail::new("Checkout needs one open tab. Specify the browser and tab ID."))?;
        let mut origin = checkout_origin(&tab.url);
        if origin.is_none()
            && tab.payment_locked
            && let Some(purchase) = purchase.filter(|purchase| purchase.intent == "purchase" && !purchase.manual)
        {
            // The extension keeps the address back. The review checks the origin of the document itself
            // before it gives out anything of the order.
            let prior = self.all().into_iter().rev().find_map(|h| {
                h.r(|s| {
                    (s.tab_id == Some(tab_id)
                        && s.browser_device_id.as_deref() == Some(device.as_str())
                        && s.turn.chat_id == purchase.turn.chat_id
                        && s.turn.bot_id == purchase.turn.bot_id
                        && s.turn.fork_id == purchase.turn.fork_id)
                        .then(|| s.tab_origin.clone())
                })
            });
            origin = purchase.tab_origin.clone().or_else(|| prior.flatten()).or_else(|| purchase.merchant_url.as_deref().and_then(checkout_origin));
        }
        let origin = origin.ok_or_else(|| Fail::new("Checkout requires a secure merchant origin."))?;
        Ok((device, origin))
    }

    /// Reads the checkout and gives the order the page shows (or, for `receipt`, the receipt).
    async fn inspect(&self, h: &Arc<Handle>, phase: &str) -> Done<Value> {
        let s = h.snapshot();
        if let Some(seller) = &s.seller {
            return seller.inspect(phase, &h.cancel).await.map_err(|_| Fail::new("The ACP order changed or could not be verified. Do not pay."));
        }
        let (origin, device) = (s.tab_origin.clone().unwrap_or_default(), s.browser_device_id.clone().unwrap_or_default());
        if s.manual && s.credential_type == "card" {
            return Ok(manual_fill_target(&origin, s.amount, &s.currency, &s.credential_type, s.merchant(), None)?);
        }
        if !self.env.can_inspect() {
            return Err(Fail::new("Update the browser to verify itemized checkout before payment."));
        }
        let native = device == "native";
        // A structured native summary supplies its own lines. A bare dollar sign still needs the
        // requested currency, and the page must corroborate the name.
        let claim = s
            .claim
            .clone()
            .or_else(|| (native && s.credential_type == "card").then(|| json!({"merchantName": s.merchant_name.clone(), "currency": s.currency.clone()})));
        let mut params = Map::new();
        put_some(&mut params, "tabId", s.tab_id);
        params.put("origin", origin.clone());
        params.put("phase", phase);
        params.put("credentialType", s.credential_type.clone());
        if !native && s.intent == "purchase" && !s.manual {
            params.put("idempotencyKey", purchase_key(&s.handle));
        }
        // Marker-free dollar totals need the same currency on every pass. Only review supplies a
        // claimed cart. Rechecks read the page against its pin.
        if native {
            params.put(
                "currency",
                s.order
                    .as_ref()
                    .and_then(|order| order.get("currency"))
                    .filter(|value| !value.is_null())
                    .cloned()
                    .unwrap_or_else(|| Value::from(s.currency.clone())),
            );
        }
        if s.local_card && phase != "receipt" {
            params.put("wallet", true);
            put_some(&mut params, "walletTarget", s.wallet_target.clone());
        }
        if phase == "receipt" {
            params.put("checkoutId", s.order.as_ref().map_or(Value::Null, |order| order.at("checkoutId").clone()));
        }
        if phase == "review" {
            put_some(&mut params, "claimedOrder", claim);
        }
        let params = Value::Object(params);
        let call = |cancel: CancellationToken, deadline: Option<Duration>| {
            let params = params.clone();
            let device = device.clone();
            let h = h.clone();
            async move {
                let purchase = h.r(|s| s.native_purchase().map(str::to_owned));
                match self.env.inspect(&device, params, purchase.as_deref(), &cancel, deadline).await {
                    Ok(result) => Ok(result),
                    Err(error) if error.secret_tab_protected => {
                        h.w(|s| s.secret_tab_protected = true);
                        Err(Fail::protected("The payment tab remains protected."))
                    }
                    Err(error) => {
                        if phase != "receipt"
                            && let Some(code) = error.code.as_deref().filter(|code| INSPECTION_CODES.contains(code))
                        {
                            return Err(self.refuse_inspection(&h, code));
                        }
                        Err(error)
                    }
                }
            }
        };
        if phase == "receipt" {
            let result = call(CancellationToken::new(), Some(Duration::from_secs(8))).await?;
            return Ok(result.get("receipt").cloned().unwrap_or(Value::Null));
        }
        let read = || async {
            let result = call(h.cancel.clone(), None).await?;
            self.check(h)?;
            if result.at("secretTabProtected").as_bool().unwrap_or(false) || json::truthy(result.at("secretTabProtected")) {
                h.w(|s| s.secret_tab_protected = true);
                return Err(Fail::protected("The payment tab remains protected."));
            }
            if native && !result.at("tabId").is_null() {
                match safe_int(result.at("tabId")).filter(|tab| *tab >= 1) {
                    Some(tab) => h.w(|s| s.tab_id = Some(tab)),
                    None => return Err(self.refuse_inspection(h, "checkout_changed")),
                }
            }
            Ok(result)
        };
        let mut result = read().await?;
        // Hosted forms can mount after the final checkout render. Only take a second look before
        // review. Never repeat approval, fill or submission.
        if phase == "review"
            && s.local_card
            && result.at("supported") == &Value::Bool(false)
            && matches!(result.text("refusalCode"), Some("no_card_fields" | "frame_unavailable" | "no_submit_button"))
        {
            tokio::select! { () = tokio::time::sleep(Duration::from_millis(600)) => {}, () = h.cancel.cancelled() => return Err(Fail::new("This operation was aborted")) }
            self.check(h)?;
            result = read().await?;
        }
        if result.at("supported") == &Value::Bool(false) && json::truthy(result.at("refusalCode")) {
            return Err(self.refuse_inspection(h, result.text("refusalCode").unwrap_or("")));
        }
        if s.manual {
            return Ok(manual_fill_target(&origin, s.amount, &s.currency, &s.credential_type, s.merchant(), Some(&result))?);
        }
        if s.local_card {
            let Some(required) = result.get("requiredCardFields").and_then(Value::as_array).cloned() else {
                return Err(Fail::new("Cannot verify the required card fields. Review checkout again."));
            };
            let target = result.get("walletTarget").filter(|target| !target.is_null()).cloned();
            if phase == "review" {
                if let Some(target) = &target {
                    let (id, processor) = (target.text("id"), target.text("processor"));
                    let valid = id.is_some_and(|id| WALLET_TARGET_ID.is_match(id))
                        && processor.is_some_and(|processor| {
                            processor.starts_with("https://")
                                && checkout_origin(processor).as_deref() == Some(processor)
                                && Some(processor) != s.tab_origin.as_deref()
                        });
                    if !valid {
                        return Err(self.refuse_inspection(h, "frame_origin"));
                    }
                    h.w(|s| s.wallet_target = Some(json!({"id": id, "processor": processor})));
                }
                h.w(|s| s.required_card_fields = Some(Value::Array(required.clone())));
            } else {
                let held = h.r(|s| (s.required_card_fields.clone(), s.wallet_target.clone()));
                let same_target = target.as_ref().map(|t| (t.text("id").map(str::to_owned), t.text("processor").map(str::to_owned)))
                    == held.1.as_ref().map(|t| (t.text("id").map(str::to_owned), t.text("processor").map(str::to_owned)))
                    || (target.is_none() && held.1.is_none());
                if held.0.as_ref().map(js::stringify) != Some(js::stringify(&Value::Array(required.clone()))) || !same_target {
                    return Err(self.refuse_inspection(h, "checkout_changed"));
                }
            }
        }
        Ok(checkout_order(&result, &origin, &s.credential_type)?)
    }

    /// Draws or updates the review card of a request, and tells the follow-up how it ended.
    fn post(&self, h: &Arc<Handle>) {
        let s = h.snapshot();
        if s.shop.is_none()
            && s.intent == "purchase"
            && (s.order_id.as_ref().is_some_and(|id| !id.is_empty()) || ["submitted", "uncertain", "invalid"].contains(&s.status.as_str()))
        {
            // The live handle keeps the outcome when the vault can't be written.
            let _ = self.receipts.finish(&Self::finished(&s), &Self::outcome(&s));
        }
        let can_cancel = (pending(&s.status) || s.status == "scheduled") && !s.dispatched;
        let can_review = can_cancel
            && (s.action_url.as_deref().is_some_and(|u| !u.is_empty()) || s.approval_url.as_deref().is_some_and(|u| !u.is_empty()))
            && (!s.reviewed || ["requires_action", "pending_approval", "created"].contains(&s.status.as_str()));
        let merchant = s.merchant().to_owned();
        let messages = payment_approval_messages(&CardMessage {
            surface_id: &s.surface_id,
            order: s.order.as_ref(),
            amount: s.amount,
            currency: &s.currency,
            merchant: &merchant,
            funding_source: s.funding_source.as_ref(),
            intent: &s.intent,
            test: s.test,
            status: &s.status,
            note: s.note.as_deref(),
            is_update: s.posted,
            can_review,
            can_cancel,
            order_id: s.order_id.as_deref(),
            acp: s.acp,
            local_card: s.local_card,
            plan: s.plan.as_ref(),
        });
        self.env.post_review(&s.turn, messages);
        h.w(|s| s.posted = true);
    }

    fn audit(&self, h: &Handle, action: &str, extra: &[(&str, Value)]) {
        let s = h.snapshot();
        let mut entry = Map::new();
        put_some(&mut entry, "spendRequestId", s.spend_request_id.clone());
        put_some(&mut entry, "merchant", s.order_text("merchantName"));
        put_some(&mut entry, "merchantUrl", s.tab_origin.clone());
        entry.put("amount", s.amount);
        entry.put("currency", s.currency.clone());
        entry.put("credentialType", s.credential_type.clone());
        entry.put("status", s.status.clone());
        entry.put("action", action);
        entry.put("chatId", s.turn.chat_id.clone());
        entry.put("botId", s.turn.bot_id.clone());
        entry.put("botName", s.turn.bot_name.clone());
        entry.put("test", s.test);
        entry.put("providerModeConfirmed", s.provider_mode_confirmed);
        entry.put("mode", format!("{}{}", if s.provider_mode_confirmed { "" } else { "unconfirmed_" }, if s.test { "test" } else { "live" }));
        for (key, value) in extra {
            entry.put(key, value.clone());
        }
        self.record_audit(h, Value::Object(entry));
    }

    /// What the kept status of a purchase is written from when a review ends.
    fn finished(s: &State) -> Finished {
        Finished {
            handle: s.handle.clone(),
            chat_id: s.turn.chat_id.clone(),
            bot_id: s.turn.bot_id.clone(),
            fork_id: s.fork(),
            test: Some(Value::from(s.test)),
            intent: s.intent.clone(),
            status: s.status.clone(),
            approval: s.approval.clone().map(Value::from),
            dispatched: s.dispatched,
            order_id: s.order_id.clone(),
            applied: s.applied,
            submitted: s.submitted,
        }
    }

    /// `paymentOutcome(state)`: what the model is told of how far an approved order got.
    fn outcome(s: &State) -> Map {
        let mut out = Map::new();
        if s.shop.is_some() {
            return out;
        }
        let review = if s.reviewed {
            "approved".to_owned()
        } else if s.status == "created" {
            "pending".to_owned()
        } else {
            s.status.clone()
        };
        if s.local_card {
            out.put("review", review);
            out.put("dispatched", s.fill_stage.as_deref() == Some("browser_fill"));
            out.put("retry", false);
        }
        if let Some(approval) = &s.approval {
            out.put("approval", approval.clone());
        }
        if s.secret_tab_protected {
            out.put("secretTabProtected", true);
        }
        if s.status == "uncertain" {
            let submitted = s.submitted == Some(true);
            out.put("submissionUnknown", !submitted);
            if !submitted {
                out.put("failureStage", "dispatch");
            }
            out.put("retry", false);
        } else if s.status == "invalid" && s.failure_reason.is_some() {
            put_some(&mut out, "failureStage", s.fill_stage.clone());
            put_some(&mut out, "reason", s.failure_reason.clone());
            out.put("retry", false);
        }
        out
    }

    /// The answer of a tool for a handle, as JSON text.
    fn result(&self, h: &Handle, extra: &[(&str, Value)]) -> String {
        let s = h.snapshot();
        let mut out = Map::new();
        out.put("handle", s.handle.clone());
        put_some(&mut out, "id", s.spend_request_id.clone());
        out.put("status", s.status.clone());
        out.put("amount", s.amount);
        out.put("currency", s.currency.clone());
        out.put("credentialType", if s.local_card { "wallet".to_owned() } else { s.credential_type.clone() });
        put_some(&mut out, "merchantName", s.order.as_ref().and_then(|order| order.get("merchantName")).cloned());
        if let Some(id) = s.merchant_account_id.as_ref().filter(|id| !id.is_empty()) {
            out.put("merchantAccountId", id.clone());
        }
        out.put("formattedAmount", format_minor_units(&Value::from(s.amount), &Value::from(s.currency.clone())));
        out.put("applied", s.applied);
        out.put("submitted", s.submitted == Some(true));
        out.put("ordered", s.status == "ordered");
        if let Some(id) = s.order_id.as_ref().filter(|id| !id.is_empty()) {
            out.put("orderId", id.clone());
        }
        for (key, value) in Self::outcome(&s) {
            out.put(&key, value);
        }
        if let Some(note) = s.note.as_ref().filter(|note| !note.is_empty()) {
            out.put("message", note.clone());
        }
        for (key, value) in extra {
            out.put(key, value.clone());
        }
        js::stringify(&Value::Object(out))
    }

    /// Ends a request: the state says why, and a payment that may have gone out is never reported as
    /// canceled.
    fn stop(&self, h: &Arc<Handle>, reason: &str, note: Option<String>) {
        let live = h.r(|s| active(&s.status) || s.status == "submitting");
        if !live {
            return;
        }
        h.w(|s| {
            // A dispatch may already have reached the merchant. Never report a successful cancellation
            // after crossing this boundary, even if the transport aborted.
            s.status = if s.dispatched && s.status != "filled" { "uncertain".to_owned() } else { reason.to_owned() };
            s.note = Some(if s.status == "uncertain" {
                "The payment result is unknown.".to_owned()
            } else {
                note.unwrap_or_else(|| {
                    if reason == "invalid" { "The order could not be verified. Review it again before paying." } else { "Checkout stopped." }.to_owned()
                })
            });
        });
        h.cancel.cancel();
        if let Some(finish) = h.review.lock().take() {
            let _ = finish.send(None);
        }
        let (unsubscribe, wallet, posted) = h.w(|s| (s.unsubscribe.take(), s.wallet.clone(), s.posted));
        if let (Some(id), Some(wallet)) = (unsubscribe, wallet) {
            wallet.forget_spend_cancellation(id);
        }
        if posted {
            self.post(h);
        }
    }

    async fn cancel_handle(&self, h: &Arc<Handle>) -> Done<String> {
        let (live, void_pending, voiding) = h.r(|s| (active(&s.status), s.void_pending, s.voiding));
        if !live && (!void_pending || voiding) {
            return Err(Fail::new("This checkout is no longer active."));
        }
        self.stop(h, "canceled", None);
        let (local_card, wallet, id) = h.r(|s| (s.local_card, s.wallet.clone(), s.spend_request_id.clone()));
        if local_card {
            return Ok(self.result(h, &[]));
        }
        let cancelled = match (&wallet, &id) {
            (Some(wallet), Some(id)) => {
                wallet.cancel_spend_request(id, None).await.ok().filter(|req| req.text("status") == Some("canceled") && req.text("id") == Some(id.as_str()))
            }
            _ => None,
        };
        if cancelled.is_none() {
            let note = "Stopped here. Check whether Link canceled the request.".to_owned();
            h.w(|s| s.note = Some(note.clone()));
            self.post(h);
            return Err(Fail::new(note));
        }
        if h.r(|s| s.void_pending) {
            h.w(|s| {
                s.void_pending = false;
                s.status = "canceled".to_owned();
                s.note = Some("Checkout stopped.".to_owned());
            });
            self.post(h);
        }
        self.audit(h, "canceled", &[]);
        Ok(self.result(h, &[]))
    }

    /// The person changed the order before it reached the page. The old Link request is voided
    /// first. An approval is never reused for a different amount.
    async fn supersede(&self, prior: &Arc<Handle>, state: &Arc<Handle>) -> Done<()> {
        let spent = prior.r(|s| s.spend_request_id.clone());
        let journal_dispatched = prior.journal.lock().as_ref().is_some_and(|journal| journal.dispatched(spent.as_deref()));
        if journal_dispatched || prior.r(|s| s.filling || s.dispatched || ["filled", "pending_otp", "submitting"].contains(&s.status.as_str())) {
            return Err(Fail::new("This payment request is already in use."));
        }
        // Stop first, synchronously: no poll or fill may pick up the old approval.
        if !prior.r(|s| s.void_pending) {
            self.stop(prior, "superseded", None);
        }
        let new_handle = state.id.clone();
        if prior.r(|s| s.local_card) {
            prior.w(|s| s.superseded_by = Some(new_handle));
            self.remove_handle(&prior.id);
            self.superseded.lock().push(prior.clone());
            return Ok(());
        }
        prior.w(|s| {
            s.void_pending = true;
            s.voiding = true;
        });
        let money = state.r(|s| format_minor_units(&Value::from(s.amount), &Value::from(s.currency.clone())));
        let (wallet, id) = prior.r(|s| (s.wallet.clone(), s.spend_request_id.clone().unwrap_or_default()));
        let cancelled = match &wallet {
            Some(wallet) => {
                wallet.cancel_spend_request(&id, None).await.ok().filter(|req| req.text("status") == Some("canceled") && req.text("id") == Some(id.as_str()))
            }
            None => None,
        };
        prior.w(|s| s.voiding = false);
        if cancelled.is_none() {
            // Keep the void pending: the next request for this checkout retries the cancel.
            prior.w(|s| {
                s.status = "invalid".to_owned();
                s.note = Some("Could not confirm Link canceled this request. Do not approve it.".to_owned());
            });
            if prior.r(|s| s.posted) {
                self.post(prior);
            }
            self.audit(prior, "supersede_refused", &[]);
            return Err(Fail::new(
                "Could not cancel the earlier Link approval, so no new request was made. Cancel it in Link, then call payment_request again.",
            ));
        }
        prior.w(|s| {
            s.void_pending = false;
            s.status = "superseded".to_owned();
            s.superseded_by = Some(new_handle);
            s.note = Some(format!("Replaced by a new request for {money}."));
        });
        if prior.r(|s| s.posted) {
            self.post(prior);
        }
        self.audit(prior, "superseded", &[]);
        self.remove_handle(&prior.id);
        self.superseded.lock().push(prior.clone());
        Ok(())
    }
}

/// The words of a payment handle that is not there.
fn unknown_handle() -> Fail {
    Fail::new("Unknown or expired payment handle for this chat.")
}

impl AgentPayments {
    /// `verifyTerms(req, state, now)`: refuses unless what Link returned is what was approved.
    fn verify_terms(&self, h: &Handle, req: &Value) -> Done<()> {
        let s = h.snapshot();
        let mut expected = Map::new();
        expected.put("credentialType", s.credential_type.clone());
        expected.put("test", s.test);
        expected.put("amount", s.amount);
        expected.put("currency", s.currency.clone());
        put_some(&mut expected, "merchantUrl", s.merchant_url.clone());
        put_some(&mut expected, "merchantAccountId", s.merchant_account_id.clone());
        put_some(&mut expected, "networkId", s.network_id.clone());
        let expected = Value::Object(expected);
        let check = check_spend_request_terms(req, &expected, false);
        if !check.ok || req.text("id") != s.spend_request_id.as_deref() {
            let field = if check.ok || check.field.is_empty() { "id" } else { check.field };
            let reason = if check.ok || check.reason.is_empty() { "mismatch" } else { check.reason };
            if let Some(wallet) = &s.wallet {
                wallet.log(&format!("[agent-payments] approved_spend_request_terms_mismatch: field={field} reason={reason}"));
            }
            let term = if reason == "livemode_flag_mismatch" { "livemode flag" } else { field };
            return Err(Fail::new(format!("Refused payment: retrieved {term} does not match the approved request.")));
        }
        if !req.text("status").is_some_and(|status| LINK_STATUSES.contains(&status)) {
            return Err(Fail::new("Cannot fill checkout: spend request is not approved."));
        }
        if !s.manual {
            check_order_terms(s.order.as_ref().unwrap_or(&Value::Null), req)?;
        } else if let Some(name) = req.get("merchant_name").filter(|name| !name.is_null())
            && (Some(js::string(name)) != s.order_text("merchantName") || !name.is_string())
        {
            return Err(Fail::new("Merchant does not match the approved request."));
        }
        if let Some(at) = req.get("expires_at").filter(|at| !at.is_null()) {
            let expiry = match at.as_f64() {
                Some(seconds) => Some(seconds * 1000.0),
                None => at.as_str().and_then(bk_base::time::parse).map(|ms| ms as f64),
            };
            match expiry.filter(|expiry| expiry.is_finite() && *expiry > self.now() as f64) {
                Some(expiry) => h.w(|s| s.approval_deadline = s.approval_deadline.min(expiry as i64)),
                None => return Err(Fail::new("Link approval has expired.")),
            }
        }
        h.w(|s| s.provider_mode_confirmed = check.provider_mode_confirmed);
        Ok(())
    }

    /// `lookupHandle`: the request of this chat and bot, or the refusal.
    fn lookup(&self, handle: &Value, chat_id: &str, bot_id: &str) -> Done<Arc<Handle>> {
        let entry = handle.as_str().and_then(|text| self.find(js::trim(text))).filter(|h| h.r(|s| s.turn.chat_id == chat_id && s.turn.bot_id == bot_id));
        let entry = entry.ok_or_else(unknown_handle)?;
        if entry.r(|s| s.expires_at) <= self.now() {
            self.stop(&entry, "expired", None);
            self.remove_handle(&entry.id);
            return Err(Fail::new("Payment handle has expired."));
        }
        Ok(entry)
    }

    /// An old handle answers with the request that replaced it, never with its approval.
    fn replaced(&self, handle: &Value, chat_id: &str, bot_id: &str) -> Option<String> {
        let held: Vec<Arc<Handle>> = self.superseded.lock().clone();
        let entry = handle
            .as_str()
            .and_then(|text| held.iter().find(|h| h.id == js::trim(text)))
            .filter(|h| h.r(|s| s.turn.chat_id == chat_id && s.turn.bot_id == bot_id))?
            .clone();
        if entry.r(|s| s.expires_at) <= self.now() {
            self.superseded.lock().retain(|h| h.id != entry.id);
            return None;
        }
        let by = entry.r(|s| s.superseded_by.clone()).unwrap_or_default();
        let mut latest = by.clone();
        loop {
            let next = held.iter().find(|h| h.id == latest).and_then(|h| h.r(|s| s.superseded_by.clone()));
            match next {
                Some(next) => latest = next,
                None => break,
            }
        }
        let mut extra = vec![("supersededBy", Value::from(by.clone()))];
        if latest != by {
            extra.push(("latestHandle", Value::from(latest)));
        }
        Some(self.result(&entry, &extra))
    }

    /// What `bk-secure` asks before it fills a payment into a tab: the handle is this chat's, active,
    /// and pinned to this origin, browser and tab.
    pub fn verify_checkout_handle(
        &self,
        handle: &str,
        chat_id: &str,
        bot_id: &str,
        origin: &str,
        browser_device_id: Option<&str>,
        tab_id: Option<i64>,
    ) -> Done<Value> {
        let entry = self.lookup(&Value::from(handle), chat_id, bot_id)?;
        let s = entry.snapshot();
        if s.local_card {
            return Err(Fail::new("Wallet approvals only apply to the reviewed order."));
        }
        if !active(&s.status) || entry.cancel.is_cancelled() {
            return Err(Fail::new("Payment handle is no longer active."));
        }
        let (Some(device), Some(tab)) = (s.browser_device_id.clone().filter(|d| !d.is_empty()), s.tab_id.filter(|tab| *tab != 0)) else {
            return Err(Fail::new("Payment handle is not bound to a concrete checkout browser tab."));
        };
        if origin.is_empty() || s.tab_origin.as_deref() != Some(origin) {
            return Err(Fail::new("Payment handle is pinned to another origin."));
        }
        if browser_device_id.is_some_and(|wanted| wanted != device) {
            return Err(Fail::new("Target browser does not match the pinned browser."));
        }
        if tab_id.is_some_and(|wanted| wanted != tab) {
            return Err(Fail::new("Target tab does not match the pinned tab."));
        }
        Ok(json!({"handle": entry.id, "origin": origin, "tabId": tab, "browserDeviceId": device, "status": s.status}))
    }

    /// The plan stored for a handle that was canceled, as a state to draw the card from.
    fn plan_state(&self, plan: &Value, turn: Turn) -> State {
        State {
            handle: plan.text("handle").unwrap_or("").to_owned(),
            surface_id: plan.text("surfaceId").unwrap_or("").to_owned(),
            turn,
            amount: safe_int(plan.at("order").at("amount")).unwrap_or(0),
            currency: plan.at("order").text("currency").unwrap_or("").to_owned(),
            order: plan.get("order").cloned(),
            local_card: true,
            intent: "purchase".to_owned(),
            posted: true,
            tab_id: safe_int(plan.at("tabId")),
            ..State::default()
        }
    }

    /// Cancels the stored plan that belongs to a handle or a review card of this chat, and draws it as
    /// canceled. None when no plan matches.
    fn cancel_plan(&self, matches: impl Fn(&Value) -> bool, chat_id: &str, turn: &Turn) -> Option<Value> {
        for id in self.plans.ids() {
            let Some(plan) = self.plans.get(&id).filter(|plan| matches(plan)) else { continue };
            let result = self.plans.cancel(&id, chat_id).ok()?;
            let h = match plan.text("handle").and_then(|handle| self.find(handle)) {
                Some(h) => h,
                None => {
                    Handle::new(self.plan_state(&plan, Turn { run_id: plan.text("runId").unwrap_or("").to_owned(), ..turn.clone() }), CancellationToken::new())
                }
            };
            h.w(|s| {
                s.status = "canceled".to_owned();
                s.note = Some("Order plan canceled. Nothing was submitted.".to_owned());
            });
            self.post(&h);
            return Some(result);
        }
        None
    }

    /// A button of a review card was used. Routing is synchronous. No payload-supplied URL, tab, terms,
    /// handle or decision is trusted, and repeated Review never approves Link.
    pub fn review_action(self: &Arc<Self>, chat_id: &str, active_fork: &str, surface: &Value, action: &Value) -> Done<Reviewed> {
        let turn_of_plan = Turn { chat_id: chat_id.to_owned(), fork_id: active_fork.to_owned(), ..Turn::default() };
        let named = action.text("name");
        if named == Some("payment_cancel") && action.text("sourceComponentId") == named {
            let matches = |plan: &Value| {
                plan.text("surfaceId") == surface.text("surfaceId")
                    && plan.text("chatId") == Some(chat_id)
                    && plan.text("botId") == surface.text("ownerBotId")
                    && plan.text("forkId") == Some(active_fork)
            };
            let turn = Turn {
                bot_id: surface.text("ownerBotId").unwrap_or("").to_owned(),
                bot_name: self.env.bot_name(surface.text("ownerBotId").unwrap_or("")),
                ..turn_of_plan
            };
            if self.cancel_plan(matches, chat_id, &turn).is_some() {
                return Ok(Reviewed { answer: answer_of(action, &[]), turn: None });
            }
        }
        let state = self.all().into_iter().find(|h| h.r(|s| Some(s.surface_id.as_str()) == surface.text("surfaceId")));
        let Some(h) = state.filter(|h| {
            h.r(|s| s.turn.chat_id == chat_id && Some(s.turn.bot_id.as_str()) == surface.text("ownerBotId"))
                && action.text("name") == action.text("sourceComponentId")
        }) else {
            return Err(Fail::new("This payment review is no longer available."));
        };
        self.env.check_turn(&h.r(|s| s.turn.clone()))?;
        let name = action.text("name").unwrap_or("");
        if name == "payment_show_browser" {
            let (turn, acp, device, tab) = h.r(|s| (s.turn.clone(), s.acp, s.browser_device_id.clone().unwrap_or_default(), s.tab_id));
            if acp || !self.env.can_show_browser() {
                return Err(Fail::new("Show browser is unavailable on this computer."));
            }
            self.env.show_browser(&turn, &device, tab)?;
            return Ok(Reviewed { answer: answer_of(action, &[]), turn: None });
        }
        self.check(&h)?;
        if name == "payment_cancel" {
            let (me, h2) = (self.clone(), h.clone());
            return Ok(Reviewed {
                answer: answer_of(action, &[]),
                turn: Some(Box::pin(async move {
                    let _ = me.cancel_handle(&h2).await;
                })),
            });
        }
        if name == "payment_wallet" && h.r(|s| s.local_card) {
            return self.wallet_decision(&h, action.get("context").filter(|context| !context.is_null()).unwrap_or(&json!({})), action);
        }
        if name != "payment_review" {
            return Err(Fail::new("Unknown Link review action."));
        }
        let url = h.r(|s| s.action_url.clone().filter(|url| !url.is_empty()).or_else(|| s.approval_url.clone().filter(|url| !url.is_empty())));
        let Some(url) = url else { return Err(Fail::new("Link has no review page for this request.")) };
        if action.at("context").at("openOnDevice") == &Value::Bool(true) {
            let review_url = validate_link_external_url(&Value::from(url), &LINK_EXTERNAL_HOSTS, false, true)?;
            h.w(|s| s.reviewed = true);
            return Ok(Reviewed { answer: answer_of(action, &[("reviewUrl", review_url.map_or(Value::Null, Value::from))]), turn: None });
        }
        let (wallet, id) = h.r(|s| (s.wallet.clone(), s.spend_request_id.clone().unwrap_or_default()));
        h.w(|s| s.reviewed = true);
        let (me, h2) = (self.clone(), h.clone());
        let opening: Fut<'static, ()> = Box::pin(async move {
            let notify: Box<dyn Fn() + Send + Sync> = Box::new(move || {
                if let Some(wallet) = &wallet {
                    wallet.notify_spend_request_changed(&id);
                }
            });
            if me.env.open_review(&url, notify).await.is_err() && h2.r(|s| pending(&s.status)) {
                h2.w(|s| s.note = Some("Could not open Link. Try Review in Link again.".to_owned()));
                me.post(&h2);
            }
        });
        Ok(Reviewed { answer: answer_of(action, &[]), turn: Some(opening) })
    }

    fn wallet_decision(&self, h: &Arc<Handle>, context: &Value, action: &Value) -> Done<Reviewed> {
        let count = context.as_object().map_or(0, Map::len);
        let reviewing = h.review.lock().is_some();
        if !reviewing || h.r(|s| s.status != "created") {
            return Err(Fail::new("This Wallet review has ended."));
        }
        let s = h.snapshot();
        if context.at("openWallet") == &Value::Bool(true) && count == 1 {
            let review = uuid();
            if let Some(shop) = &s.shop {
                let order = shop.at("order");
                let money = |value: f64| format_minor_units(&json!(value), order.at("currency"));
                let cards: Vec<Value> = shop.list("cards").to_vec();
                let sheet = Sheet {
                    review: review.clone(),
                    cards: cards
                        .iter()
                        .map(|card| Selected { key: card.text("key").unwrap_or("").to_owned(), entry: StoredCard::default(), cvv: false })
                        .collect(),
                    unavailable: Vec::new(),
                };
                h.w(|s| s.sheet = Some(sheet));
                let items: Vec<Value> = order
                    .list("lineItems")
                    .iter()
                    .map(|line| {
                        let (quantity, unit) = (js::to_number(line.at("quantity")), js::to_number(line.at("unitAmount")));
                        json!({"label": line.at("name").clone(), "detail": format!("{} × {}", js::string(line.at("quantity")), money(unit)), "amount": money(quantity * unit)})
                    })
                    .collect();
                let costs: Vec<Value> = order
                    .list("costs")
                    .iter()
                    .map(|cost| json!({"label": cost.at("label").clone(), "amount": money(js::to_number(cost.at("amount")))}))
                    .collect();
                let view = json!({"review": review, "agent": s.turn.bot_name.clone(), "merchant": order.at("merchantName").clone(), "origin": order.at("origin").clone(),
                    "delivery": order.at("delivery").clone(), "total": money(js::to_number(order.at("amount"))), "cards": cards, "disclosures": shop.at("disclosures").clone(),
                    "items": items, "costs": costs});
                return Ok(Reviewed { answer: answer_of(action, &[("walletReview", view)]), turn: None });
            }
            let store = s.store.clone().ok_or_else(|| Fail::new("Unlock Wallet and review again."))?;
            let now = self.now();
            let usable = |card: &StoredCard| {
                card.source == "vault"
                    && card.kind == "payment-card"
                    && card.last4.as_deref().is_some_and(|last4| LAST4.is_match(last4))
                    && json::truthy(&card.expiry_month)
                    && json::truthy(&card.expiry_year)
                    && expiry_ms(&card.expiry_year, &card.expiry_month).is_some_and(|expiry| expiry > now)
            };
            let cards: Vec<Selected> = store
                .list()
                .into_iter()
                .filter(|card| usable(card))
                .map(|entry| Selected { key: uuid(), cvv: entry.fields.iter().any(|field| field == "cvv"), entry })
                .collect();
            if cards.is_empty() {
                return Err(Fail::new("Add a card with a current expiry date in Settings › Credential Vault › Wallet first."));
            }
            let required: Vec<String> = s
                .required_card_fields
                .as_ref()
                .map(|fields| fields.as_array().into_iter().flatten().filter_map(|field| field.as_str().map(str::to_owned)).collect())
                .unwrap_or_default();
            let required: Vec<&str> = required.iter().map(String::as_str).collect();
            let shown: Vec<Value> = cards
                .iter()
                .map(|card| {
                    json!({"key": card.key.clone(), "cvv": card.cvv, "entry": {"name": card.entry.name.clone(), "card": {"brand": card.entry.brand.clone(), "last4": card.entry.last4.clone(),
                        "cardholderName": card.entry.cardholder_name.clone(), "billingZip": card.entry.billing_zip.clone()}}})
                })
                .collect();
            let order = s.order.clone().unwrap_or(Value::Null);
            let view = wallet_review(
                &WalletReview {
                    bot: &s.turn.bot_name,
                    order: &order,
                    currency: &s.currency,
                    amount: s.amount,
                    required_card_fields: &required,
                    plan: s.plan.as_ref(),
                    wallet_target: s.wallet_target.as_ref(),
                },
                &Value::from(review.clone()),
                &shown,
            );
            let unavailable =
                view.list("cards").iter().map(|card| (card.text("key").unwrap_or("").to_owned(), card.text("unavailable").map(str::to_owned))).collect();
            h.w(|s| s.sheet = Some(Sheet { review, cards, unavailable }));
            return Ok(Reviewed { answer: answer_of(action, &[("walletReview", view)]), turn: None });
        }
        let sheet = s
            .sheet
            .clone()
            .filter(|sheet| context.text("review") == Some(sheet.review.as_str()))
            .ok_or_else(|| Fail::new("Reopen Wallet on an updated device to review this order."))?;
        if context.text("decision") == Some("deny") && count == 2 {
            h.w(|s| s.approval = Some("denied".to_owned()));
            self.stop(h, "denied", None);
            return Ok(Reviewed { answer: answer_of(action, &[]), turn: None });
        }
        let selected = sheet.cards.iter().find(|card| context.text("card") == Some(card.key.as_str())).cloned();
        let processor = s.wallet_target.as_ref().and_then(|target| target.text("processor")).map(str::to_owned);
        if processor.as_ref().is_some_and(|processor| context.text("processor") != Some(processor.as_str())) {
            return Err(Fail::new("Review the payment site in an updated Wallet before paying."));
        }
        let selected = match selected {
            Some(selected) if context.text("decision") == Some("approve") && count == if processor.is_some() { 4 } else { 3 } => selected,
            _ => return Err(Fail::new("Choose a card in Wallet.")),
        };
        if let Some(words) =
            sheet.unavailable.iter().find(|(key, _)| *key == selected.key).and_then(|(_, words)| words.clone()).filter(|words| !words.is_empty())
        {
            return Err(Fail::new(words));
        }
        // The decision is written down before the review resumes. A later verification failure can't
        // undo it.
        if s.shop.is_none() {
            h.w(|s| {
                s.reviewed = true;
                s.approval = Some("approved".to_owned());
            });
        }
        h.w(|s| s.sheet = None);
        if let Some(finish) = h.review.lock().take() {
            let _ = finish.send(Some(selected));
        }
        Ok(Reviewed { answer: answer_of(action, &[]), turn: None })
    }

    /// Waits for the person to choose a card in Wallet and then pays or schedules the order.
    async fn wait_for_wallet(self: &Arc<Self>, h: &Arc<Handle>) -> Done<String> {
        let (finish, choice) = oneshot::channel();
        *h.review.lock() = Some(finish);
        self.post(h);
        let wait = Duration::from_millis((h.r(|s| s.approval_deadline) - self.now()).max(0) as u64);
        let selected = tokio::select! {
            chosen = choice => chosen.ok().flatten(),
            () = tokio::time::sleep(wait) => { self.stop(h, "expired", None); None }
        };
        let Some(selected) = selected else { return Ok(self.result(h, &[])) };
        self.check(h)?;
        h.w(|s| s.status = "approved".to_owned());
        if let Some(plan) = h.r(|s| s.plan.clone()) {
            let plan_id = self.approve_plan(h, &plan, &selected)?;
            h.w(|s| {
                s.status = "scheduled".to_owned();
                s.note = plan.text("notice").map(str::to_owned);
            });
            self.post(h);
            self.audit(h, "order_scheduled", &[]);
            return Ok(self.result(h, &[("planId", Value::from(plan_id)), ("expiresAt", plan.at("end").clone())]));
        }
        let tab = h.r(|s| s.tab_id);
        self.fill(h, tab, None, true, Some(selected)).await
    }

    fn approve_plan(&self, h: &Arc<Handle>, window: &Value, selected: &Selected) -> Done<String> {
        let s = h.snapshot();
        let store = s.store.clone();
        let (checkout_key, terms_key) = h.journal.lock().as_ref().map(|journal| (journal.checkout_key.clone(), journal.terms_key.clone())).unwrap_or_default();
        let current = store.as_ref().and_then(|store| store.find(&selected.entry.id));
        let order = s.order.clone().unwrap_or(Value::Null);
        let null = Value::Null;
        let tab = s.tab_id.map_or(Value::Null, Value::from);
        let (handle, spend, surface, run) = (
            Value::from(s.handle.clone()),
            s.spend_request_id.clone().map_or(Value::Null, Value::from),
            Value::from(s.surface_id.clone()),
            Value::from(s.turn.run_id.clone()),
        );
        let required = s.required_card_fields.clone().unwrap_or(Value::Null);
        Ok(self.plans.approve(&PlanApproval {
            window,
            reviewed: s.reviewed,
            local_card: s.local_card,
            status: &s.status,
            dispatched: s.dispatched,
            card_id: &selected.entry.id,
            card_current: current.as_ref() == Some(&selected.entry),
            card_updated_at: Some(selected.entry.updated_at),
            cvv: selected.cvv,
            handle: &handle,
            spend_request_id: &spend,
            surface_id: &surface,
            run_id: &run,
            tab_id: &tab,
            order: &order,
            required_card_fields: &required,
            chat_id: &s.turn.chat_id,
            bot_id: &s.turn.bot_id,
            fork_id: &s.turn.fork_id,
            checkout_key: &checkout_key,
            terms_key: &terms_key,
            wallet_target: s.wallet_target.as_ref().or(Some(&null)).filter(|target| !target.is_null()),
        })?)
    }
}

/// What `request` goes on with after a step.
enum Flow {
    /// The answer is ready.
    Done(String),
    /// The Link review was drawn and the request goes on to wait for it.
    Wait,
}

/// What a refusal of a payment says, with every secret and card number taken out.
fn safe_text(env: &dyn Env, message: &str, secrets: &[String], cvcs: &[String]) -> String {
    let message = redact_text(if message.is_empty() { "Payment failed." } else { message }, secrets, cvcs);
    env.scrub_recent(&message)
}

impl AgentPayments {
    async fn shop_purchase(&self, turn: &Turn, args: &Value) -> Done<String> {
        let unusable = || Fail::new("Use a final Shop quote or a native Shopify checkout.");
        let Some(service) = self.shop.clone() else { return Err(unusable()) };
        let merchant = args.get("merchant").filter(|value| json::truthy(value));
        let tab = args.get("tabId").filter(|value| json::truthy(value));
        if args.text("intent") != Some("purchase")
            || args.yes("test")
            || args.has("plan")
            || args.at("waitForApproval") == &Value::Bool(false)
            || merchant.is_some() == tab.is_some()
            || !json::truthy(args.at("currency"))
            || args.has("lineItems")
            || args.has("totals")
            || args.has("delivery")
            || (tab.is_some() && (args.text("browser") != Some("native") || safe_int(tab.unwrap_or(&Value::Null)).is_none()))
        {
            return Err(unusable());
        }
        let (creating, cancel) = self.begin_creating(&turn.chat_id);
        let handle_id = format!("pay_{}", uuid());
        let sent = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let escalation: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let mut state_handle: Option<Arc<Handle>> = None;
        let mut binding = None;
        let outcome: Done<String> = async {
            let source;
            if let Some(handle) = merchant {
                let bound = self.env.bind_shop(handle.as_str().unwrap_or(""), turn)?;
                source = bound.source();
                binding = Some(bound);
            } else {
                let tab_id = safe_int(tab.unwrap_or(&Value::Null)).unwrap_or(0);
                let (_, origin) = self.resolve_browser_for_tab(tab_id, Some("native"), None).await?;
                if Some(origin.as_str()) != args.text("merchantUrl").and_then(checkout_origin).as_deref() {
                    return Err(Fail::new("Wrong tab."));
                }
                let host = url::Url::parse(&origin).ok().and_then(|url| url.host_str().map(str::to_owned)).unwrap_or_default();
                source = json!({"tabId": tab_id, "origin": origin, "shop": host});
            }
            let live = {
                let (env, turn, cancel, binding) = (self.env.clone(), turn.clone(), cancel.clone(), binding.clone());
                let by_tab = json::truthy(source.at("tabId"));
                Arc::new(move || -> Done<()> {
                    env.check_turn(&turn)?;
                    if cancel.is_cancelled() {
                        return Err(Fail::new("This operation was aborted"));
                    }
                    if let Some(binding) = &binding {
                        binding.active()?;
                    }
                    if by_tab && env.tab_paused() {
                        return Err(Fail::new("Return the tab to Botkins first."));
                    }
                    if !env.payments_allowed(&turn) {
                        return Err(Fail::new("Payments disabled."));
                    }
                    Ok(())
                })
            };
            live()?;
            let quote = {
                let read = service.read(&source, Some(Duration::from_secs(15)));
                let doc = tokio::select! { doc = read => doc?, () = cancel.cancelled() => return Err(Fail::new("This operation was aborted")) };
                crate::quote::shop_quote(&doc, &source, self.now())?
            };
            live()?;
            if quote.expected.amount != safe_int(args.at("amount")).unwrap_or(-1)
                || quote.expected.currency != args.text("currency").unwrap_or("").to_uppercase()
                || binding.as_ref().is_some_and(|binding| quote.fingerprint != binding.fingerprint() || Some(quote.expected.id.as_str()) != source.text("id"))
            {
                return Err(Fail::new("Order changed."));
            }
            let source_tab = safe_int(source.at("tabId"));
            for other in self.all() {
                let busy = other.r(|s| s.shop.as_ref().and_then(|shop| shop.text("id")) == Some(quote.expected.id.as_str()) || (source_tab.is_some() && s.browser_device_id.as_deref() == Some("native") && s.tab_id == source_tab));
                if busy && other.r(|s| active(&s.status) || s.status == "submitting") {
                    return Ok(json!({"status": "review_in_progress", "ordered": false, "retry": false}).to_string());
                }
            }
            let now = self.now();
            let state = State {
                handle: handle_id.clone(),
                surface_id: format!("payment_approval_{}", uuid()),
                turn: turn.clone(),
                local_card: true,
                shop: Some(json!({"id": quote.expected.id.clone(), "order": quote.order.clone(), "cards": quote.cards.clone(), "disclosures": quote.disclosures.clone()})),
                shop_active: Some(live.clone()),
                acp: binding.is_some(),
                browser_device_id: Some("native".to_owned()),
                tab_id: source_tab,
                expires_at: now + SHOP_WINDOW_MS,
                status: "created".to_owned(),
                intent: "purchase".to_owned(),
                order: Some(quote.order.clone()),
                amount: quote.expected.amount,
                currency: quote.order.text("currency").unwrap_or("").to_owned(),
                approval_deadline: now + SHOP_WINDOW_MS,
                ..State::default()
            };
            let h = Handle::new(state, cancel.clone());
            state_handle = Some(h.clone());
            self.insert(&h);
            let mut card = None;
            if !json::truthy(source.at("permission")) {
                let (finish, choice) = oneshot::channel();
                *h.review.lock() = Some(finish);
                self.post(&h);
                card = tokio::select! {
                    chosen = choice => chosen.ok().flatten(),
                    () = tokio::time::sleep(Duration::from_millis(SHOP_WINDOW_MS as u64)) => { self.stop(&h, "expired", None); None }
                };
                if card.is_none() {
                    return Ok(json!({"ordered": false, "status": h.r(|s| s.status.clone())}).to_string());
                }
            }
            self.check(&h)?;
            h.w(|s| s.status = "approved".to_owned());
            let who = Who { chat_id: &turn.chat_id, bot_id: &turn.bot_id, active_fork: Some(&turn.fork_id) };
            let check = { let (me, h) = (self.me.clone(), h.clone()); move || -> bk_base::Result<()> { me.upgrade().ok_or_else(|| Error::new("The host stopped."))?.check(&h).map_err(Error::from) } };
            let dispatch = { let (h, sent) = (h.clone(), sent.clone()); move || { sent.store(true, Ordering::SeqCst); h.w(|s| { s.dispatched = true; s.status = "submitting".to_owned(); }); } };
            let escalate = { let escalation = escalation.clone(); move |url: Option<&str>| { *escalation.lock() = url.map(str::to_owned); } };
            let done = service.complete(&source, &quote, card.as_ref().map_or("", |card| card.key.as_str()), &who, &Steps { active: &check, dispatch: &dispatch, escalate: &escalate }).await?;
            let escalated = escalation.lock().clone();
            h.w(|s| {
                s.status = if done.text("status") == Some("declined") { "failed".to_owned() } else { done.text("status").unwrap_or("").to_owned() };
                s.order_id = done.text("orderId").map(str::to_owned);
                s.note = Some(if escalated.is_some() { "The store requires review. Continue at checkout." } else if done.yes("ordered") { "The merchant confirmed your order." } else { "No merchant receipt was returned." }.to_owned());
            });
            self.post(&h);
            let mut out = done.clone();
            if escalated.is_some() {
                out.put("next", "merchant_continue");
            }
            Ok(js::stringify(&out))
        }
        .await;
        self.end_creating(creating);
        let result = match outcome {
            Ok(text) => Ok(text),
            Err(_) => {
                if let Some(h) = &state_handle {
                    self.stop(h, "invalid", None);
                }
                if sent.load(Ordering::SeqCst) {
                    Ok(json!({"status": "uncertain", "ordered": false, "retry": false, "message": "The payment result is unknown."}).to_string())
                } else {
                    Err(Fail::new(
                        "Shop checkout is unavailable or changed. Nothing was submitted. Recheck the original quote and order before starting a new protected review.",
                    ))
                }
            }
        };
        if state_handle.is_some() {
            self.remove_handle(&handle_id);
        }
        if let Some(binding) = &binding {
            binding.release(sent.load(Ordering::SeqCst), escalation.lock().as_deref());
        }
        result
    }
}

impl AgentPayments {
    /// `payment_request`: the person is asked to approve an order, and it is paid when they do.
    async fn request(self: &Arc<Self>, turn: &Turn, args: &Value) -> Done<String> {
        match args.text("credentialType") {
            Some("shop_pay") => return self.shop_purchase(turn, args).await,
            Some("wallet") => {
                return Ok(match self.start_request(turn, args).await? {
                    Started::Answer(text) => text,
                    Started::Waiting(h) => self.result(&h, &[]),
                });
            }
            _ => {}
        }
        // Identical calls of one turn share the creation of one spend request. An open review has its
        // own handle and answers the other calls at once.
        let (shared, own) = {
            let mut requests = self.requests.lock();
            let same =
                |c: &&Creation| c.task == turn.task && c.bot_id == turn.bot_id && c.chat_id == turn.chat_id && c.fork_id == turn.fork_id && c.args == *args;
            match requests.iter().find(same).map(|creation| creation.made.clone()) {
                Some(made) => (Some(made), None),
                None => {
                    let (sender, made) = watch::channel(None);
                    let id = self.next_creating.fetch_add(1, Ordering::SeqCst);
                    let (bot_id, chat_id, fork_id) = (turn.bot_id.clone(), turn.chat_id.clone(), turn.fork_id.clone());
                    requests.push(Creation { id, task: turn.task, bot_id, chat_id, fork_id, args: args.clone(), made });
                    (None, Some((id, sender)))
                }
            }
        };
        if let Some(mut made) = shared {
            let made = made.wait_for(Option::is_some).await.ok().and_then(|made| made.clone());
            return Ok(match made.unwrap_or_else(|| Err(Fail::new("This operation was aborted")))? {
                Started::Answer(text) => text,
                Started::Waiting(h) => self.result(&h, &[]),
            });
        }
        let started = {
            let _ending = own.as_ref().map(|(id, _)| Ending(&self.requests, *id));
            let started = self.start_request(turn, args).await;
            if let Some((_, sender)) = &own {
                let _ = sender.send(Some(started.clone()));
            }
            started
        };
        match started? {
            Started::Answer(text) => Ok(text),
            Started::Waiting(h) => self.poll(&h, args).await,
        }
    }

    /// Makes the review of a request: everything up to the wait for Link.
    async fn start_request(self: &Arc<Self>, turn: &Turn, args: &Value) -> Done<Started> {
        let wallet = self.wallet();
        let local_card = args.text("credentialType") == Some("wallet");
        if args.has("plan") && !local_card {
            return Err(Fail::new("One-order plans require a saved card in Wallet."));
        }
        let store = if local_card { self.env.card_store() } else { None };
        if local_card {
            if store.as_ref().is_none_or(|store| store.locked()) {
                return Err(Fail::new("Unlock Wallet in Settings › Credential Vault first."));
            }
            if args.text("intent") != Some("purchase")
                || args.yes("test")
                || args.at("waitForApproval") == &Value::Bool(false)
                || args.text("browser") != Some("native")
                || !args.text("merchantUrl").and_then(checkout_origin).is_some_and(|origin| origin.starts_with("https://"))
            {
                return Err(Fail::new("Wallet requires a protected HTTPS purchase in the built-in browser."));
            }
        } else if !wallet.as_ref().is_some_and(|wallet| wallet.is_connected()) {
            return Err(Fail::new("Connect Link in Settings › Credential Vault first."));
        }
        let api = args.text("credentialType") == Some("shared_payment_token");
        let merchant = args.get("merchant").filter(|value| !value.is_null());
        let loose = |key: &str| args.get(key).is_some_and(|value| !value.is_null());
        if loose("networkId")
            || loose("network_id")
            || args.text("credential_type") == Some("shared_payment_token")
            || api != merchant.is_some()
            || (api
                && (args.text("intent") != Some("purchase")
                    || args.has("tabId")
                    || args.has("browser")
                    || loose("merchantAccountId")
                    || loose("merchantUrl")
                    || !merchant.is_some_and(json::truthy)))
        {
            return Err(Fail::new("ACP requires a purchase intent and a verified merchant handle without browser or destination overrides."));
        }
        let seller = if api { Some(self.env.bind_seller(merchant.and_then(Value::as_str).unwrap_or(""), turn, false)?) } else { None };
        let mut merged = args.clone();
        if local_card {
            // Wallet displays the verified order. Free-text context is only sent to Link.
            merged.drop_field("context");
            merged.put("credentialType", "card");
        } else if let Some(seller) = &seller {
            merged.put("networkId", seller.network_id());
        }
        let input = validate_review_input(&merged, local_card)?;
        if (input.text("credentialType") == Some("shared_payment_token")) != seller.is_some() {
            return Err(Fail::new("Invalid ACP checkout."));
        }
        if seller.as_ref().is_some_and(|seller| seller.test() != input.yes("test")) {
            return Err(Fail::new("Test mode does not match the ACP seller."));
        }
        // Older clients requested Link approval first, then manually filled a tab. Purchase permission
        // and auto-resume are never inferred from that request shape.
        let manual = !args.has("intent");
        let intent = args.text("intent");
        let card_type = input.text("credentialType") == Some("card");
        if (!manual && !matches!(intent, Some("purchase" | "fill"))) || (seller.is_none() && !json::truthy(input.at("tabId")) && !(manual && card_type)) {
            return Err(Fail::new("Checkout requires an explicit purchase or fill intent and a concrete checkout browser tab."));
        }
        let (creating, cancel) = self.begin_creating(&turn.chat_id);
        let now = self.now();
        // Never offer a partial cart to the page as proof. It must supply its own itemization.
        let complete = !args.list("lineItems").is_empty()
            && args.list("lineItems").iter().all(|line| line.has("quantity") && line.has("unitAmount"))
            && args.list("totals").iter().all(|row| row.has("displayText"));
        let claim = (!manual && complete).then(|| {
            let mut claim = Map::new();
            claim.put("merchantName", input.at("merchantName").clone());
            claim.put("currency", input.at("currency").clone());
            if let Some(delivery) = args.text("delivery") {
                claim.put("delivery", delivery);
            }
            let lines: Vec<Value> = args
                .list("lineItems")
                .iter()
                .map(|line| {
                    let mut out = Map::new();
                    out.put("name", line.at("name").clone());
                    out.put("quantity", line.at("quantity").clone());
                    out.put("unitAmount", line.at("unitAmount").clone());
                    out.put("variant", crate::util::first(&[line.get("variant"), line.get("description")]).cloned().unwrap_or(Value::Null));
                    if json::truthy(line.at("sku")) {
                        out.put("sku", line.at("sku").clone());
                    }
                    Value::Object(out)
                })
                .collect();
            claim.put("lineItems", lines);
            if args.at("totals").is_array() {
                let totals: Vec<Value> = args
                    .list("totals")
                    .iter()
                    .map(|total| json!({"type": total.at("type").clone(), "displayText": total.at("displayText"), "amount": total.at("amount").clone()}))
                    .collect();
                claim.put("totals", totals);
            }
            Value::Object(claim)
        });
        let state = State {
            handle: format!("pay_{}", uuid()),
            surface_id: format!("payment_approval_{}", uuid()),
            turn: turn.clone(),
            wallet: wallet.clone(),
            store: store.clone(),
            store_identity: store.as_ref().map_or(0, |store| store.identity()),
            local_card,
            manual,
            intent: if manual { "fill".to_owned() } else { intent.unwrap_or("").to_owned() },
            merchant_name: input.text("merchantName").filter(|name| !name.is_empty()).map(str::to_owned),
            browser_selector: input.text("browser").map(str::to_owned),
            claim,
            acp: seller.is_some(),
            network_id: seller.as_ref().map(|seller| seller.network_id()),
            merchant_handle: seller.as_ref().and_then(|_| merchant.and_then(Value::as_str).map(str::to_owned)),
            seller: seller.clone(),
            credential_type: input.text("credentialType").unwrap_or("").to_owned(),
            test: input.yes("test"),
            amount: safe_int(input.at("amount")).unwrap_or(0),
            currency: input.text("currency").unwrap_or("").to_owned(),
            status: "created".to_owned(),
            approval_deadline: now + APPROVAL_WINDOW_MS,
            expires_at: now + HANDLE_TTL_MS,
            purchase: uuid(),
            ..State::default()
        };
        let h = Handle::new(state, cancel.clone());
        let inner = self.request_inner(&h, args, &input, manual).await;
        let outcome = match inner {
            Ok(flow) => Ok(flow),
            Err(err) => self.request_failed(&h, args, err).await.map(Flow::Done),
        };
        self.end_creating(creating);
        Ok(match outcome? {
            Flow::Done(text) => Started::Answer(text),
            Flow::Wait if args.at("waitForApproval") == &Value::Bool(false) || h.r(|s| s.status == "approved") => Started::Answer(self.result(&h, &[])),
            Flow::Wait => Started::Waiting(h),
        })
    }

    /// The catch of `payment_request`: an approved Wallet order explains itself; a checkout that can
    /// be helped is told how; anything else is the refusal.
    async fn request_failed(&self, h: &Arc<Handle>, args: &Value, err: Fail) -> Done<String> {
        let s = h.snapshot();
        if s.local_card && s.reviewed && s.status == "created" {
            let note = self.approved_failure(h, err.code.as_deref());
            self.stop(h, "invalid", Some(note));
            return Ok(self.result(h, &[]));
        }
        // A completed attempt must not keep a new checkout from being helped.
        let tab = args.get("tabId").and_then(safe_int);
        let busy = self.all().iter().any(|other| {
            other.id != h.id && other.r(|o| (o.tab_id == s.tab_id || o.tab_id == tab) && o.browser_device_id == s.browser_device_id && reviewing(o))
        });
        let s = h.snapshot();
        let pre_review = s.order.is_none() && !busy && !err.secret_tab_protected && !h.cancel.is_cancelled();
        let recovery = pre_review
            .then(|| {
                checkout_recovery(
                    &Facts {
                        native_browser: s.browser_device_id.as_deref() == Some("native"),
                        acp: s.acp,
                        manual: s.manual,
                        planned: s.planned.is_some(),
                        dispatched: s.dispatched,
                        applied: s.applied,
                        submitted: s.submitted == Some(true),
                        secret_tab_protected: s.secret_tab_protected,
                        tab_id: s.tab_id,
                        browser_device_id: s.browser_device_id.as_deref().unwrap_or(""),
                    },
                    err.code.as_deref(),
                )
            })
            .flatten();
        let handoff = if pre_review && recovery.is_none() { self.env.offer_handoff(&s.turn, s.tab_id, err.code.as_deref()).await } else { None };
        self.stop(h, "invalid", None);
        if let Some(recovery) = recovery {
            return Ok(recovery);
        }
        if let Some(handoff) = handoff {
            return Ok(self.manual_step(&handoff, h, None));
        }
        Err(err)
    }

    /// `manualStep(handoff, state)`.
    fn manual_step(&self, handoff: &Value, h: &Handle, with_outcome: Option<()>) -> String {
        let mut out = Map::new();
        out.put("status", "manual_step");
        out.put("handle", handoff.at("id").clone());
        out.put("submitted", false);
        out.put("ordered", false);
        if with_outcome.is_some() {
            for (key, value) in Self::outcome(&h.snapshot()) {
                out.put(&key, value);
            }
        }
        out.put("message", checkout_help(handoff.text("reason")));
        out.put("handoff", handoff.clone());
        js::stringify(&Value::Object(out))
    }

    /// `approvedFailure(state, code)`: only known failure codes are reported. Provider, vault and page
    /// errors can contain secrets.
    fn approved_failure(&self, h: &Handle, code: Option<&str>) -> String {
        h.w(|s| {
            s.fill_stage.get_or_insert_with(|| "review_resume".to_owned());
            s.failure_reason = Some(code.filter(|code| INSPECTION_CODES.contains(code)).unwrap_or("checkout_unverified").to_owned());
        });
        let s = h.snapshot();
        let approval = if s.local_card { "You approved this order in Wallet." } else { "You approved this order in Link." };
        if s.fill_stage.as_deref() == Some("dispatch_claim") {
            return format!("{approval} The payment request could not start.");
        }
        let help = if s.secret_tab_protected {
            "The payment tab remains protected.".to_owned()
        } else {
            match s.fill_stage.as_deref() {
                Some("wallet_card") => "Check the selected card in Wallet.".to_owned(),
                Some("link_credential") => "Check the approved payment method in Link.".to_owned(),
                _ => checkout_help(s.failure_reason.as_deref()),
            }
        };
        format!("{approval} Nothing was submitted. {help}")
    }
}

impl AgentPayments {
    /// The body of `payment_request` that can fail: look at the checkout, find what it duplicates, and
    /// ask the person (in Wallet) or Link.
    async fn request_inner(self: &Arc<Self>, h: &Arc<Handle>, args: &Value, input: &Value, manual: bool) -> Done<Flow> {
        let s0 = h.snapshot();
        let (local_card, acp) = (s0.local_card, s0.acp);
        if let Some(tab) = safe_int(input.at("tabId")).filter(|tab| *tab != 0) {
            let (device, origin) = self.resolve_browser_for_tab(tab, input.text("browser"), Some(&s0)).await?;
            h.w(|s| {
                s.browser_device_id = Some(device);
                s.tab_id = Some(tab);
                s.tab_origin = Some(origin);
            });
        } else {
            h.w(|s| s.tab_origin = input.text("merchantUrl").and_then(checkout_origin));
        }
        self.check(h)?;
        if input.text("credentialType") == Some("card")
            && !is_card_checkout_tab_allowed(h.r(|s| s.tab_origin.clone()).as_deref().unwrap_or(""), input.text("merchantUrl").unwrap_or(""), None)
        {
            return Err(Fail::new("Checkout tab does not match merchantUrl."));
        }
        let order = self.inspect(h, "review").await?;
        h.w(|s| s.order = Some(order.clone()));
        if args.has("plan") {
            let described = {
                let s = h.snapshot();
                self.plans.describe(
                    args.at("plan"),
                    &PlanState {
                        local_card: s.local_card,
                        order: &order,
                        bot_id: &s.turn.bot_id,
                        shared_chat: self.env.shared_chat(&s.turn),
                        owner_only: self.env.owner_only_chat(&s.turn),
                    },
                )?
            };
            h.w(|s| s.plan = Some(described));
        }
        if local_card && (h.r(|s| s.browser_device_id.as_deref() != Some("native")) || order.yes("expressCheckout")) {
            return Err(Fail::new("Open the card form in the built-in browser."));
        }
        if acp {
            h.w(|s| s.tab_origin = order.text("origin").map(str::to_owned));
        }
        if !manual
            && (safe_int(order.at("amount")) != safe_int(input.at("amount"))
                || order.text("currency") != input.text("currency").map(str::to_lowercase).as_deref())
        {
            return Err(self.refuse_inspection(h, "total_mismatch"));
        }
        if !manual {
            model_input::check_claim(&order, args)?;
        }
        h.w(|s| {
            s.merchant_url = order.text("origin").map(str::to_owned);
            s.merchant_account_id = order.text("merchantAccountId").map(str::to_owned);
        });
        let journal_order = if manual {
            let mut o = order.clone();
            o.put("checkoutId", h.id.clone());
            o
        } else {
            order.clone()
        };
        let journal = {
            let s = h.snapshot();
            let terms = JournalTerms { credential_type: &s.credential_type, test: s.test, intent: &s.intent, handle: &s.handle, acp };
            Journal::open(self.env.dir().as_deref(), &journal_order, &terms)?
        };
        if acp && journal.dispatched(None) {
            return Err(Fail::new("This ACP session has already been used."));
        }
        let (checkout_key, terms_key, idempotency_key) = (journal.checkout_key.clone(), journal.terms_key.clone(), journal.idempotency_key.clone());
        *h.journal.lock() = Some(journal);
        let in_progress = || Fail::new("This checkout already has a review in progress.");
        if self.starting.lock().contains(&checkout_key) {
            return Err(in_progress());
        }
        if h.r(|s| s.plan.is_some())
            && self.plans.ids().iter().any(|id| self.plans.get(id).is_some_and(|plan| plan.text("checkoutKey") == Some(checkout_key.as_str())))
        {
            return Err(Fail::new("An approved plan already exists for this order. Cancel it before changing checkout."));
        }
        let mut prior: Option<Arc<Handle>> = None;
        let state = h.snapshot();
        for other in self.all() {
            let o = other.snapshot();
            if o.shop.is_some() {
                if state.tab_id.is_some() && o.tab_id == state.tab_id && state.browser_device_id.as_deref() == Some("native") {
                    return Err(Fail::new("Finish the current Shop review first."));
                }
                continue;
            }
            let other_key = other.journal.lock().as_ref().map(|journal| journal.checkout_key.clone());
            let other_terms = other.journal.lock().as_ref().map(|journal| journal.terms_key.clone());
            if o.expires_at <= self.now() {
                self.stop(&other, "expired", None);
                self.remove_handle(&other.id);
            } else if other_key.as_deref() == Some(checkout_key.as_str()) && reviewing(&o) {
                if o.local_card != local_card
                    || o.turn.chat_id != state.turn.chat_id
                    || o.turn.bot_id != state.turn.bot_id
                    || o.turn.fork_id != state.turn.fork_id
                    || o.browser_device_id != state.browser_device_id
                    || o.tab_id != state.tab_id
                    || o.merchant_handle != state.merchant_handle
                    || o.acp != acp
                {
                    return Err(Fail::new("This checkout already has a review."));
                }
                if o.voiding {
                    return Err(Fail::new("Wait for Link to cancel the earlier approval, then check payment_status."));
                }
                if o.plan.as_ref().and_then(|plan| plan.text("notice")) != state.plan.as_ref().and_then(|plan| plan.text("notice")) {
                    return Err(Fail::new("Finish or cancel the current review before changing the plan."));
                }
                let same_order = o.order.as_ref().is_some_and(|prior_order| compare_order(prior_order, &order).is_ok());
                if !o.void_pending && same_order {
                    if other_terms.as_deref() != Some(terms_key.as_str()) {
                        return Err(Fail::new("This checkout already has a review."));
                    }
                    return Ok(Flow::Done(self.result(&other, &[])));
                }
                if o.manual || state.manual || o.intent != state.intent || o.credential_type != state.credential_type || o.test != state.test {
                    compare_order(o.order.as_ref().unwrap_or(&Value::Null), &order)?;
                }
                prior = Some(other.clone());
                break;
            }
        }
        // A changed order replaces a review that never reached the page. The old one is stopped
        // synchronously so that no fill can start, then Link confirms it voided the request.
        if !self.starting.lock().insert(checkout_key.clone()) {
            return Err(in_progress());
        }
        let starting = Starting(&self.starting, checkout_key.clone());
        if let Some(old) = prior {
            self.supersede(&old, h).await?;
        }
        self.check(h)?;
        if local_card {
            h.w(|s| s.spend_request_id = Some(format!("wallet_{}", uuid())));
            self.insert(h);
            drop(starting);
            return Ok(Flow::Done(self.wait_for_wallet(h).await?));
        }
        let state = h.snapshot();
        let wallet = state.wallet.clone().ok_or_else(|| Fail::new("Connect Link in Settings › Credential Vault first."))?;
        if let Some(seller) = &state.seller {
            seller.reserve()?;
        }
        let mut body = Map::new();
        body.put("credentialType", input.at("credentialType").clone());
        body.put("test", state.test);
        body.put("amount", order.at("amount").clone());
        body.put("currency", order.at("currency").clone());
        body.put("context", input.at("context").clone());
        body.put("idempotencyKey", idempotency_key);
        if manual {
            put_some(&mut body, "lineItems", input.get("lineItems").cloned());
            put_some(&mut body, "totals", input.get("totals").cloned());
        } else if let Some(terms) = link_order_terms(&order).as_object() {
            for (key, value) in terms {
                body.put(key, value.clone());
            }
        }
        if let Some(seller) = &state.seller {
            body.put("networkId", seller.network_id());
        } else if state.credential_type == "card" {
            body.put("merchantName", order.at("merchantName").clone());
            body.put("merchantUrl", order.at("origin").clone());
        } else {
            body.put("merchantAccountId", order.at("merchantAccountId").clone());
        }
        let made = wallet.create_spend_request(&Value::Object(body), Some(&h.cancel)).await?;
        self.check(h)?;
        let request = made.at("request").clone();
        let id = request.text("id").filter(|id| SPEND_ID.is_match(id)).ok_or_else(|| Fail::new("Invalid Link spend request ID."))?.to_owned();
        h.w(|s| s.spend_request_id = Some(id.clone()));
        if h.journal.lock().as_ref().is_some_and(|journal| journal.dispatched(Some(&id))) {
            return Err(Fail::new("This payment request has already been used."));
        }
        self.verify_terms(h, &request)?;
        let status = request.text("status").unwrap_or("").to_owned();
        if !pending(&status) {
            return Err(Fail::new("Link did not return an active approval request."));
        }
        for other in self.all() {
            let o = other.snapshot();
            let same_key = other.journal.lock().as_ref().is_some_and(|journal| journal.checkout_key == checkout_key);
            if o.spend_request_id.as_deref() == Some(id.as_str())
                || (same_key && reviewing(&o))
                || (o.shop.is_some() && state.tab_id.is_some() && o.tab_id == state.tab_id && state.browser_device_id.as_deref() == Some("native"))
            {
                return Err(Fail::new("This payment request is already in use."));
            }
        }
        h.w(|s| {
            s.funding_source = made.get("fundingSource").filter(|source| !source.is_null()).cloned();
            s.status = status.clone();
            if status == "approved" {
                s.approval = Some("approved".to_owned());
            }
        });
        self.insert(h);
        let me = self.me.clone();
        let hid = h.id.clone();
        let spend_id = id.clone();
        let subscription = wallet.on_spend_cancellation(Arc::new(move |cancelled: Option<&str>| {
            if cancelled.is_none_or(|cancelled| cancelled.is_empty() || cancelled == spend_id)
                && let Some(me) = me.upgrade()
                && let Some(h) = me.find(&hid)
            {
                me.stop(&h, "canceled", None);
            }
        }));
        h.w(|s| s.unsubscribe = Some(subscription));
        let mut url = [request.get("approval_url"), request.get("approval_link")].into_iter().flatten().find(|url| json::truthy(url)).cloned();
        if url.is_none() && ["created", "pending_approval"].contains(&status.as_str()) {
            let approval = wallet.request_approval(&id, Some(&h.cancel)).await?;
            if approval.text("id") != Some(id.as_str()) {
                return Err(Fail::new("Link returned a different approval request."));
            }
            url = approval.get("approvalUrl").filter(|url| !url.is_null()).cloned();
        }
        self.check(h)?;
        let approval_url = match &url {
            Some(url) => validate_link_external_url(url, &LINK_APPROVAL_HOSTS, wallet.allows_loopback_external_urls(), true)?,
            None => None,
        };
        h.w(|s| s.approval_url = approval_url);
        self.audit(h, "created", &[]);
        self.post(h);
        Ok(Flow::Wait)
    }
}

/// What a poll of Link asks of the machine while it waits.
struct Watch<'a> {
    me: &'a AgentPayments,
    h: &'a Arc<Handle>,
}

fn hook_error(fail: Fail) -> crate::link::LinkError {
    crate::link::LinkError::new(fail.code.as_deref().unwrap_or("hook_failed"), fail.message)
}

impl PollHooks for Watch<'_> {
    fn update<'a>(&'a self, request: &'a Value) -> Fut<'a, Result<(), crate::link::LinkError>> {
        Box::pin(async move {
            self.me.check(self.h).map_err(hook_error)?;
            self.me.verify_terms(self.h, request).map_err(hook_error)
        })
    }

    fn auto_resume<'a>(&'a self, action: &'a Value, _request: &'a Value) -> Fut<'a, Result<(), crate::link::LinkError>> {
        Box::pin(async move {
            self.me.check(self.h).map_err(hook_error)?;
            let loopback = self.h.r(|s| s.wallet.as_ref().is_some_and(|wallet| wallet.allows_loopback_external_urls()));
            let _ = loopback;
            let url = validate_link_external_url(action.at("action_url"), &LINK_EXTERNAL_HOSTS, false, false).map_err(|error| hook_error(error.into()))?;
            self.h.w(|s| {
                s.status = "requires_action".to_owned();
                s.action_url = url;
                s.note = Some("Finish the extra step in Link. Checkout will resume here.".to_owned());
            });
            self.me.post(self.h);
            Ok(())
        })
    }
}

impl AgentPayments {
    async fn poll(self: &Arc<Self>, h: &Arc<Handle>, args: &Value) -> Done<String> {
        let (local_card, busy) = h.r(|s| (s.local_card, s.polling || s.filling || !pending(&s.status)));
        if local_card || busy {
            return Ok(self.result(h, &[]));
        }
        self.check(h)?;
        h.w(|s| s.polling = true);
        let outcome = self.poll_inner(h, args).await;
        h.w(|s| s.polling = false);
        match outcome {
            Ok(text) => Ok(text),
            Err(err) => {
                if h.cancel.is_cancelled() {
                    return Ok(self.result(h, &[]));
                }
                self.stop(h, "invalid", None);
                Err(err)
            }
        }
    }

    async fn poll_inner(self: &Arc<Self>, h: &Arc<Handle>, args: &Value) -> Done<String> {
        let (wallet, id, deadline) = h.r(|s| (s.wallet.clone(), s.spend_request_id.clone().unwrap_or_default(), s.approval_deadline));
        let wallet = wallet.ok_or_else(|| Fail::new("Link wallet is not connected."))?;
        let requested = match args.get("pollTimeoutSec").map(js::to_number).filter(|sec| *sec != 0.0 && !sec.is_nan()) {
            Some(sec) => (sec * 1000.0).max(5000.0) as i64,
            None => self.poll_timeout_ms,
        };
        let options = PollOptions {
            interval: Some(self.poll_interval),
            max_attempts: 0,
            timeout: Some(Duration::from_millis(requested.min(deadline - self.now()).max(0) as u64)),
            signal: Some(h.cancel.clone()),
        };
        let polled = wallet.poll_spend_request(&id, &options, &Watch { me: self, h }).await?;
        self.check(h)?;
        let request = match (&polled.request, polled.aborted) {
            (Some(request), false) => request.clone(),
            _ => return Err(Fail::new("Link approval stopped.")),
        };
        self.verify_terms(h, &request)?;
        let status = request.text("status").unwrap_or("").to_owned();
        h.w(|s| {
            s.status = status.clone();
            if status == "approved" || status == "denied" {
                s.approval = Some(status.clone());
            }
            if status != "requires_action" {
                s.action_url = None;
            }
            s.note = None;
        });
        if polled.timed_out {
            h.w(|s| s.note = Some("Still waiting for Link. Check this request again instead of starting another one.".to_owned()));
        } else if status == "requires_action" && !should_continue_polling(&request) {
            let url = validate_link_external_url(
                request.at("status_details").at("requires_action").at("next_action").at("action_url"),
                &LINK_EXTERNAL_HOSTS,
                false,
                false,
            )?;
            h.w(|s| {
                s.note = Some("Finish the required step in Link before continuing.".to_owned());
                s.action_url = url;
            });
        } else if status == "submitted" || status == "succeeded" {
            h.w(|s| {
                s.status = "uncertain".to_owned();
                s.note = Some("Link reported payment activity without a merchant receipt.".to_owned());
            });
        }
        self.audit(h, if polled.timed_out { "polling_timeout" } else { "status_update" }, &[]);
        self.post(h);
        if !h.r(|s| pending(&s.status)) {
            self.unsubscribe(h);
        }
        if polled.timed_out {
            return Ok(self.result(h, &[("pollingTimeout", Value::Bool(true)), ("code", Value::from("POLLING_TIMEOUT"))]));
        }
        let (manual, now_status, reviewed, tab, purchase) = h.r(|s| (s.manual, s.status.clone(), s.reviewed, s.tab_id, s.intent == "purchase"));
        if !manual && now_status == "approved" && reviewed && args.at("waitForApproval") != &Value::Bool(false) {
            return self.fill(h, tab, None, purchase, None).await;
        }
        Ok(self.result(h, &[]))
    }

    fn unsubscribe(&self, h: &Handle) {
        if let Some((id, wallet)) = h.w(|s| s.unsubscribe.take().zip(s.wallet.clone())) {
            wallet.forget_spend_cancellation(id);
        }
    }

    /// Reads the receipt of a dispatched purchase and says what is known. A one-page checkout often
    /// paints its confirmation after the click returns, so only the first browser submission gets the
    /// short read-only probes. A payment is never sent again from here.
    async fn reconcile(&self, h: &Arc<Handle>, receipt: Option<&Value>, wait_for_page: bool) -> Done<String> {
        let s = h.snapshot();
        if s.intent != "purchase" || !s.dispatched || s.status == "ordered" || s.tab_reused {
            return Ok(self.result(h, &[]));
        }
        let read = || async {
            match &s.seller {
                Some(_) => {
                    let seller = self.env.bind_seller(s.merchant_handle.as_deref().unwrap_or(""), &s.turn, true).map_err(|_| ())?;
                    seller.receipt(Duration::from_secs(8)).await.map_err(|_| ())
                }
                None => self.inspect(h, "receipt").await.map_err(|_| ()),
            }
        };
        let order = s.order.clone().unwrap_or(Value::Null);
        let mut id = confirmed_order_id(&order, receipt.unwrap_or(&Value::Null));
        let started = std::time::Instant::now();
        let probes: &[u64] = if wait_for_page && s.browser_device_id.as_deref() == Some("native") { &[0, 350, 850, 2500, 3500] } else { &[0] };
        for ms in probes {
            if id.is_some() || h.r(|s| s.order_id.is_some()) {
                break;
            }
            if *ms > 0 {
                if started.elapsed() + Duration::from_millis(*ms) > Duration::from_millis(8000) || self.env.turn_stopped(&s.turn) {
                    break;
                }
                tokio::select! { () = tokio::time::sleep(Duration::from_millis(*ms)) => {}, () = h.cancel.cancelled() => {} }
                if h.cancel.is_cancelled() || self.env.turn_stopped(&s.turn) || h.r(|s| s.order_id.is_some()) {
                    break;
                }
            }
            id = confirmed_order_id(&order, &read().await.unwrap_or(Value::Null));
        }
        if h.r(|s| s.order_id.is_some() || s.tab_reused) {
            return Ok(self.result(h, &[]));
        }
        match id {
            Some(id) => {
                h.w(|s| {
                    s.submitted = Some(true);
                    s.order_id = Some(id);
                    s.status = "ordered".to_owned();
                    s.note = Some("The merchant confirmed your order.".to_owned());
                });
                self.audit(h, "merchant_confirmed", &[]);
            }
            None => h.w(|s| {
                let submitted = s.submitted == Some(true);
                s.status = if submitted { "submitted" } else { "uncertain" }.to_owned();
                s.note = Some(if submitted { "The browser submitted the order." } else { "The payment result is unknown." }.to_owned());
            }),
        }
        self.post(h);
        Ok(self.result(h, &[]))
    }

    /// Pays an order of the merchant protocol with the shared token Link approved.
    async fn complete_acp(&self, h: &Arc<Handle>) -> Done<String> {
        let s = h.snapshot();
        let (Some(wallet), Some(seller)) = (s.wallet.clone(), s.seller.clone()) else { return Err(Fail::new("Link wallet is not connected.")) };
        let id = s.spend_request_id.clone().unwrap_or_default();
        let order = s.order.clone().unwrap_or(Value::Null);
        h.w(|s| s.filling = true);
        let mut receipt = None;
        let attempt: Done<()> = async {
            compare_order(&order, &self.inspect(h, "fill").await?)?;
            self.check(h)?;
            let raw = wallet.retrieve_spend_request(&id, &["shared_payment_token"], Some(&h.cancel)).await?.unwrap_or(Value::Null);
            self.check(h)?;
            self.verify_terms(h, &raw)?;
            let credential = raw.at("shared_payment_token");
            let token = credential.as_str().or_else(|| credential.text("id")).map(str::to_owned);
            if let Some(until) = credential.get("valid_until").filter(|until| !until.is_null()) {
                let expiry = until.as_str().and_then(bk_base::time::parse).ok_or_else(|| Fail::new(String::new()))?;
                h.w(|s| s.approval_deadline = s.approval_deadline.min(expiry));
                self.check(h)?;
            }
            let token = token.filter(|token| raw.text("status") == Some("approved") && SPT.is_match(token)).ok_or_else(|| Fail::new(String::new()))?;
            let token = zeroize::Zeroizing::new(token);
            self.env.remember_secrets(std::slice::from_ref(&*token), LPT_VALIDITY_MS);
            compare_order(&order, &self.inspect(h, "submit").await?)?;
            self.check(h)?;
            let before = || -> Done<()> {
                self.check(h)?;
                self.verify_terms(h, &raw)?;
                h.journal.lock().as_ref().ok_or_else(|| Fail::new("Cannot record this payment request."))?.claim(&id)?;
                h.w(|s| {
                    s.dispatched = true;
                    s.status = "submitting".to_owned();
                });
                self.receipts.track(&Self::tracked(&h.snapshot()));
                Ok(())
            };
            let key = h.journal.lock().as_ref().map(|journal| journal.idempotency_key.clone()).unwrap_or_default();
            receipt = Some(seller.complete(&token, &key, &h.cancel, &before).await?);
            Ok(())
        }
        .await;
        h.w(|s| s.filling = false);
        if attempt.is_err() && !h.r(|s| s.dispatched) {
            self.stop(h, "invalid", None);
            let _ = wallet.cancel_spend_request(&id, None).await;
            return Err(Fail::new("ACP order or approval could not be verified. No order was submitted."));
        }
        // A lost response: only the same session is read. /complete is never repeated.
        self.unsubscribe(h);
        h.w(|s| s.status = "uncertain".to_owned());
        self.audit(h, "acp_dispatched", &[]);
        if h.cancel.is_cancelled() {
            return Ok(self.result(h, &[]));
        }
        self.env.check_turn(&h.r(|s| s.turn.clone()))?;
        self.reconcile(h, receipt.as_ref(), false).await
    }

    /// What is kept of a purchase when its payment goes out.
    fn tracked(s: &State) -> Tracked {
        Tracked {
            intent: s.intent.clone(),
            dispatched: s.dispatched,
            handle: s.handle.clone(),
            chat_id: s.turn.chat_id.clone(),
            bot_id: s.turn.bot_id.clone(),
            test: Some(Value::from(s.test)),
            approval: s.approval.clone().map(Value::from),
            fork_id: s.fork(),
            local_card: s.local_card,
            reviewed: s.reviewed,
        }
    }

    async fn recheck(&self, h: &Arc<Handle>, phase: &str) -> Done<()> {
        let current = self.inspect(h, phase).await?;
        let order = h.r(|s| s.order.clone()).unwrap_or(Value::Null);
        match compare_order(&order, &current) {
            Ok(()) => Ok(()),
            Err(error) => {
                if h.r(State::approved_native_purchase) {
                    return Err(self.refuse_inspection(h, "order_mismatch"));
                }
                Err(error.into())
            }
        }
    }
}

/// What `fill` writes to the page and the secrets it must keep out of every message.
#[derive(Default)]
struct Secrets {
    list: Vec<String>,
    cvcs: Vec<String>,
    card_meta: Option<(Option<String>, String)>,
}

impl Drop for Secrets {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.list.zeroize();
        self.cvcs.zeroize();
    }
}

/// Blanks every text in a value that holds a card or a token, before it is let go.
fn wipe(value: &mut Value) {
    use zeroize::Zeroize;
    match value {
        Value::String(text) => text.zeroize(),
        Value::Array(items) => items.iter_mut().for_each(wipe),
        Value::Object(fields) => fields.values_mut().for_each(wipe),
        _ => {}
    }
}

impl AgentPayments {
    /// Pays the order, or only fills the form, on the checkout tab that was reviewed.
    async fn fill(self: &Arc<Self>, h: &Arc<Handle>, tab_id: Option<i64>, browser: Option<&str>, submit: bool, selected: Option<Selected>) -> Done<String> {
        self.check(h)?;
        let s = h.snapshot();
        if s.local_card && selected.is_none() {
            return Err(Fail::new("Approve this order in Wallet."));
        }
        // Approving in Link is the owner's review, with or without the chat card.
        let link_approved = !s.acp && !s.local_card && s.approval.as_deref() == Some("approved");
        if (!s.manual && !s.reviewed && !link_approved) || (submit && s.intent != "purchase") {
            return Err(Fail::new("This operation requires explicit owner review and Link approval."));
        }
        if s.filling || s.dispatched {
            return Err(Fail::new("This payment request is already in use."));
        }
        if s.acp {
            if !submit || tab_id.is_some() || browser.is_some() {
                return Err(Fail::new("Use payment_status to resume a reviewed ACP order."));
            }
            return self.complete_acp(h).await;
        }
        let tab_id = match tab_id.filter(|tab| *tab >= 1) {
            Some(tab) if s.tab_id.is_none_or(|held| held == tab) => tab,
            _ => return Err(Fail::new("Target tab does not match the approved merchant and browser.")),
        };
        if s.browser_device_id.is_none() && s.browser_selector.is_some() && browser.is_some_and(|browser| Some(browser) != s.browser_selector.as_deref()) {
            return Err(Fail::new("Target browser does not match the request."));
        }
        h.w(|s| {
            s.filling = true;
            s.fill_stage = Some("verify_tab".to_owned());
        });
        let mut secrets = Secrets::default();
        let attempt = self.fill_attempt(h, tab_id, browser, submit, selected.as_ref(), &mut secrets).await;
        h.w(|s| s.filling = false);
        let outcome = match attempt {
            Ok(outcome) => outcome,
            Err(err) => return self.fill_failed(h, err, submit, &secrets).await,
        };
        if h.cancel.is_cancelled() {
            return Ok(self.result(h, &[]));
        }
        if h.r(|s| s.planned.is_none()) {
            self.env.check_turn(&h.r(|s| s.turn.clone()))?;
        }
        let s = h.snapshot();
        let applied = outcome.at("filled") == &Value::Bool(true);
        let submitted = outcome.at("submitted") == &Value::Bool(true);
        h.w(|s| {
            s.applied = applied;
            s.submitted = Some(submitted);
        });
        let mut extra: Vec<(&str, Value)> = vec![
            ("secretTabProtected", Value::Bool(outcome.at("secretTabProtected") == &Value::Bool(true))),
            ("pageTotal", safe_int(outcome.at("pageTotal")).map_or(Value::Null, Value::from)),
        ];
        let set_extra = |extra: &mut Vec<(&'static str, Value)>, key: &'static str, value: Value| match extra.iter_mut().find(|(held, _)| *held == key) {
            Some(slot) => slot.1 = value,
            None => extra.push((key, value)),
        };
        if s.manual
            && applied
            && let Some((brand, last4)) = &secrets.card_meta
        {
            let mut card = Map::new();
            put_some(&mut card, "brand", brand.clone().filter(|brand| !brand.is_empty()));
            card.put("last4", last4.clone());
            set_extra(&mut extra, "card", Value::Object(card));
        }
        if let Some(fields) = outcome.at("filledFields").as_array() {
            let kept: Vec<Value> =
                fields.iter().filter(|field| matches!(field.as_str(), Some("number" | "expiry" | "cvc" | "cardholderName" | "postalCode"))).cloned().collect();
            set_extra(&mut extra, "filledFields", Value::Array(kept));
        }
        let meta: Vec<(&str, Value)> = secrets
            .card_meta
            .iter()
            .flat_map(|(brand, last4)| [("cardBrand", brand.clone().map_or(Value::Null, Value::from)), ("cardLast4", Value::from(last4.clone()))])
            .filter(|(_, value)| !value.is_null())
            .collect();
        if submitted && !submit {
            h.w(|s| {
                s.status = "uncertain".to_owned();
                s.note = Some("The browser reported an unexpected submission.".to_owned());
            });
            self.unsubscribe(h);
            self.audit(h, "unexpected_submission", &[]);
            self.post(h);
        } else if submitted {
            h.w(|s| s.status = "submitted".to_owned());
            self.unsubscribe(h);
            self.audit(h, "filled_and_submitted", &meta);
            self.reconcile(h, outcome.get("receipt"), true).await?;
        } else if submit
            && (json::truthy(outcome.at("submitUnknown")) || outcome.get("submitted").is_none_or(Value::is_null) || json::truthy(outcome.at("receipt")))
        {
            h.w(|s| s.status = "uncertain".to_owned());
            self.unsubscribe(h);
            self.audit(h, "submission_unconfirmed", &meta);
            self.reconcile(h, outcome.get("receipt"), outcome.at("submitUnknown") == &Value::Bool(true)).await?;
        } else if json::truthy(outcome.at("submitRefused")) || !applied || submit {
            let reason = outcome.text("submitRefused").filter(|reason| !reason.is_empty());
            let refused = reason
                .filter(|reason| {
                    [
                        "amount_mismatch",
                        "total_unreadable",
                        "cross_site_action",
                        "origin_changed",
                        "no_submit_button",
                        "order_changed",
                        "order_mismatch",
                        "missing_card_fields",
                    ]
                    .contains(reason)
                })
                .unwrap_or("unverified");
            if refused == "missing_card_fields" {
                let missing: Vec<_> = outcome
                    .texts("missingFields")
                    .into_iter()
                    .filter(|key| matches!(*key, "number" | "expiry" | "expMonth" | "expYear" | "cvc" | "cardholderName" | "postalCode"))
                    .collect();
                set_extra(&mut extra, "missingFields", json!(missing));
            }
            set_extra(&mut extra, "submitRefused", Value::from(refused));
            set_extra(&mut extra, "approvedAmount", Value::from(s.amount));
            h.w(|s| {
                s.status = if reason.is_some() { "invalid" } else { "uncertain" }.to_owned();
                if extra_flag(&outcome, "secretTabProtected") {
                    s.secret_tab_protected = true;
                }
                if let Some(reason) = reason {
                    s.failure_reason = Some(if INSPECTION_CODES.contains(&reason) { reason } else { "checkout_unverified" }.to_owned());
                }
            });
            let note = if refused == "missing_card_fields" {
                "Nothing was submitted. The merchant requires additional card details. Have the owner check the payment method privately in Wallet or Link. Do not retry this approval.".to_owned()
            } else if h.r(|s| s.approved_native_purchase()) && reason.is_some() {
                self.approved_failure(h, reason)
            } else if reason.is_some() {
                "Checkout stopped before submission.".to_owned()
            } else {
                "The payment result is unknown.".to_owned()
            };
            h.w(|s| s.note = Some(note));
            self.unsubscribe(h);
            self.audit(h, &format!("submit_refused_{refused}"), &[]);
            self.post(h);
        } else {
            h.w(|s| {
                s.status = "filled".to_owned();
                s.note = Some("Payment details filled. You place the order.".to_owned());
            });
            self.audit(h, "filled", &meta);
            self.post(h);
        }
        Ok(self.result(h, &extra))
    }

    /// The steps of a fill up to and including the browser's answer. A failure leaves what it learned
    /// of the secrets in `secrets`, so its message can be cleaned.
    async fn fill_attempt(
        &self,
        h: &Arc<Handle>,
        tab_id: i64,
        browser: Option<&str>,
        submit: bool,
        selected: Option<&Selected>,
        secrets: &mut Secrets,
    ) -> Done<Value> {
        let s = h.snapshot();
        let order = s.order.clone().unwrap_or(Value::Null);
        let origin = s.tab_origin.clone().unwrap_or_default();
        let is_card = s.credential_type == "card";
        let id = s.spend_request_id.clone().unwrap_or_default();
        let mut payload = Map::new();
        payload.put("tabId", tab_id);
        payload.put("origin", origin.clone());
        payload.put("expectedAmount", order.at("amount").clone());
        payload.put("currency", order.at("currency").clone());
        if !s.manual {
            payload.put("expectedOrder", order.clone());
        }
        let key = h.journal.lock().as_ref().map(|journal| journal.idempotency_key.clone()).unwrap_or_default();
        payload.put("idempotencyKey", key);
        payload.put("submit", submit);
        if s.local_card {
            payload.put("wallet", true);
            put_some(&mut payload, "walletTarget", s.wallet_target.clone());
        }
        if !is_card {
            payload.put("merchantAccountId", order.at("merchantAccountId").clone());
        }
        let wanted = browser.filter(|b| !b.is_empty()).map(str::to_owned).or_else(|| s.browser_device_id.clone()).or_else(|| s.browser_selector.clone());
        let (device, tab_origin) = self.resolve_browser_for_tab(tab_id, wanted.as_deref(), Some(&s)).await?;
        self.check(h)?;
        if s.browser_device_id.as_deref().is_some_and(|held| held != device) || tab_origin != origin {
            if s.approved_native_purchase() {
                return Err(self.refuse_inspection(h, "origin_changed"));
            }
            return Err(Fail::new("Checkout does not match the approved merchant."));
        }
        h.w(|s| s.fill_stage = Some("verify_fill".to_owned()));
        if !s.manual || !is_card {
            self.recheck(h, "fill").await?;
        }
        self.check(h)?;
        let mut raw = Value::Null;
        if !s.local_card {
            h.w(|s| s.fill_stage = Some("link_credential".to_owned()));
            let wallet = s.wallet.clone().ok_or_else(|| Fail::new("Link wallet is not connected."))?;
            raw = wallet.retrieve_spend_request(&id, &[s.credential_type.as_str()], Some(&h.cancel)).await?.unwrap_or(Value::Null);
            self.check(h)?;
            self.verify_terms(h, &raw)?;
            if raw.text("status") != Some("approved") {
                return Err(Fail::new("Cannot fill checkout: spend request is not approved."));
            }
        }
        h.w(|s| s.fill_stage = Some("verify_submit".to_owned()));
        if submit {
            self.recheck(h, "submit").await?;
        }
        if !s.local_card {
            h.w(|s| s.fill_stage = Some("link_credential".to_owned()));
        }
        self.check(h)?;
        if s.local_card {
            h.w(|s| s.fill_stage = Some("wallet_card".to_owned()));
            let entry = selected.map(|selected| selected.entry.clone()).ok_or_else(|| Fail::new("Approve this order in Wallet."))?;
            let store = s.store.clone().ok_or_else(|| Fail::new("Wallet card changed."))?;
            // Saving a credential replaces the entry, even for a same-last-four edit.
            if store.find(&entry.id).as_ref() != Some(&entry) || entry.kind != "payment-card" || entry.source != "vault" {
                return Err(Fail::new("Wallet card changed."));
            }
            let mut card = Map::new();
            put_some(&mut card, "brand", entry.brand.clone());
            card.put("exp_month", entry.expiry_month.clone());
            card.put("exp_year", entry.expiry_year.clone());
            let mut billing = Map::new();
            put_some(&mut billing, "name", entry.cardholder_name.clone());
            put_some(&mut billing, "postal_code", entry.billing_zip.clone());
            card.put("billing_address", Value::Object(billing));
            card.put("number", store.read_approved(&entry, "number").await?);
            if selected.is_some_and(|selected| selected.cvv) {
                card.put("cvc", store.read_approved(&entry, "cvv").await?);
            }
            raw = json!({"card": Value::Object(card)});
            self.check(h)?;
            let digits: String = raw.at("card").text("number").unwrap_or("").chars().filter(char::is_ascii_digit).collect();
            let expired = expiry_ms(&entry.expiry_year, &entry.expiry_month).is_none_or(|expiry| expiry <= self.now());
            if store.find(&entry.id).as_ref() != Some(&entry) || !digits.ends_with(entry.last4.as_deref().unwrap_or("\u{0}")) || expired {
                return Err(Fail::new("Wallet card changed or expired."));
            }
        }
        if is_card {
            let wire: WireCard = wire_card(raw.at("card"))?;
            if s.local_card {
                let required: Vec<&str> = s
                    .required_card_fields
                    .as_ref()
                    .map(|fields| fields.as_array().into_iter().flatten().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                if missing_wallet_field(&required, wire.cvc.as_deref(), wire.cardholder_name.as_deref(), wire.postal_code.as_deref()).is_some() {
                    return Err(Fail::new("Incomplete Wallet card."));
                }
            }
            secrets.card_meta =
                Some((normalize_card_brand(raw.at("card").at("brand")), wire.number.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect()));
            secrets.list = pan_scrub_variants(&wire.number);
            if let Some(cvc) = &wire.cvc {
                secrets.cvcs = vec![cvc.clone()];
                if cvc.len() == 4 {
                    secrets.list.push(cvc.clone());
                }
            }
            self.env.remember_secrets(&secrets.list, card_secret_ttl_ms(raw.at("card").at("valid_until"), self.now()));
            payload.put("card", wire.to_value());
            wipe(&mut raw);
        } else {
            let token = raw
                .text("link_pay_token")
                .filter(|token| !token.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| Fail::new("Link did not return an approved Link Pay Token."))?;
            secrets.list = vec![token.clone()];
            payload.put("token", token);
            wipe(&mut raw);
            self.env.remember_secrets(&secrets.list, LPT_VALIDITY_MS);
        }
        self.check(h)?;
        // No wait between the final liveness check, the durable claim and the dispatch.
        h.w(|s| s.fill_stage = Some("dispatch_claim".to_owned()));
        h.journal.lock().as_ref().ok_or_else(|| Fail::new("Cannot record this payment request."))?.claim(&id)?;
        h.w(|s| {
            if s.browser_device_id.is_none() {
                s.browser_device_id = Some(device.clone());
                s.tab_id = Some(tab_id);
                s.tab_origin = Some(tab_origin.clone());
            }
            s.dispatched = true;
            s.status = "submitting".to_owned();
        });
        let tab_now = h.r(|s| s.tab_id);
        payload.put("tabId", tab_now.unwrap_or(tab_id));
        // This tab can now show a receipt for the new purchase, even if the cart and the merchant's
        // checkout id are the same. The older result is kept as it is.
        for other in self.all() {
            if other.id != h.id && other.r(|o| o.dispatched && o.tab_id == tab_now && o.browser_device_id.as_deref() == Some(device.as_str())) {
                other.w(|o| o.tab_reused = true);
            }
        }
        if submit && !s.manual {
            self.receipts.track(&Self::tracked(&h.snapshot()));
        }
        h.w(|s| s.fill_stage = Some("browser_fill".to_owned()));
        let mut payload = Value::Object(payload);
        let purchase = h.r(|s| s.native_purchase().map(str::to_owned));
        let sent = if is_card {
            self.env.fill_card(&device, payload.clone(), purchase.as_deref(), &h.cancel).await
        } else {
            self.env.fill_token(&device, payload.clone(), purchase.as_deref(), &h.cancel).await
        };
        wipe(&mut payload);
        let outcome = sent?;
        if device == "native"
            && let Some(tab) = safe_int(outcome.at("tabId")).filter(|tab| *tab != 0)
        {
            h.w(|s| s.tab_id = Some(tab));
        }
        Ok(outcome)
    }

    /// The catch of `fill`.
    async fn fill_failed(&self, h: &Arc<Handle>, err: Fail, submit: bool, secrets: &Secrets) -> Done<String> {
        let s = h.snapshot();
        let handoff = if s.planned.is_none() && !s.dispatched && !err.secret_tab_protected {
            self.env.offer_handoff(&s.turn, s.tab_id, err.code.as_deref()).await
        } else {
            None
        };
        // Once a review is approved, no other route is proposed.
        if s.approved_native_purchase() && (s.local_card || !s.dispatched) {
            if handoff.is_some() {
                h.w(|s| s.fill_stage = Some("manual_step".to_owned()));
            }
            let note = if s.dispatched { None } else { Some(self.approved_failure(h, err.code.as_deref())) };
            self.stop(h, "invalid", note);
            if let Some(handoff) = handoff {
                return Ok(self.manual_step(&handoff, h, Some(())));
            }
            return if h.r(|s| s.dispatched) { self.reconcile(h, None, false).await } else { Ok(self.result(h, &[])) };
        }
        if let Some(handoff) = handoff {
            self.stop(h, "invalid", None);
            return Ok(self.manual_step(&handoff, h, None));
        }
        let mut safe = Fail {
            message: redact_text(if err.message.is_empty() { "Payment failed." } else { &err.message }, &secrets.list, &secrets.cvcs),
            ..Fail::default()
        };
        if let Some(code) = err.code.as_deref().filter(|code| INSPECTION_CODES.contains(code)) {
            safe.code = Some(code.to_owned());
            if s.dispatched {
                self.record_audit(
                    h,
                    json!({"action": format!("refused_{code}"), "status": "refused", "credentialType": s.credential_type.clone(), "test": s.test}),
                );
            }
        }
        if err.secret_tab_protected {
            safe.secret_tab_protected = true;
            safe.message.push_str(" (The payment tab remains locked and protected.)");
        }
        safe.secure_code = err.secure_code.clone();
        self.stop(h, "invalid", None);
        let s = h.snapshot();
        if s.dispatched && submit && !s.manual && self.env.owner_turn(&s.turn) && !self.env.turn_stopped(&s.turn) {
            return self.reconcile(h, None, false).await;
        }
        Err(safe)
    }
}

fn extra_flag(outcome: &Value, key: &str) -> bool {
    outcome.at(key) == &Value::Bool(true)
}

impl AgentPayments {
    /// The plan's checkout, sent on its own when its time comes (the executor of `PurchasePlans`).
    async fn run_plan(self: &Arc<Self>, run: &Run) -> Done<Executed> {
        let plan = &run.plan;
        let wallet = self.wallet().ok_or_else(|| Fail::new("Wallet unavailable."))?;
        let store = self.env.card_store().ok_or_else(|| Fail::new("Wallet unavailable."))?;
        let entry = store
            .find(plan.text("cardId").unwrap_or(""))
            .filter(|entry| Some(entry.updated_at) == plan.at("updatedAt").as_f64())
            .ok_or_else(|| Fail::new("This order is unavailable. Review the checkout again in Wallet."))?;
        let order = plan.at("order").clone();
        let planned = {
            let check = run.check.clone();
            Arc::new(move || check().map_err(Fail::from)) as Arc<dyn Fn() -> Done<()> + Send + Sync>
        };
        let state = State {
            handle: plan.text("handle").unwrap_or("").to_owned(),
            surface_id: plan.text("surfaceId").unwrap_or("").to_owned(),
            turn: plan_turn(plan, self.env.bot_name(plan.text("botId").unwrap_or(""))),
            wallet: Some(wallet),
            store: Some(store.clone()),
            store_identity: store.identity(),
            local_card: true,
            planned: Some(planned),
            intent: "purchase".to_owned(),
            credential_type: "card".to_owned(),
            amount: safe_int(order.at("amount")).unwrap_or(0),
            currency: order.text("currency").unwrap_or("").to_owned(),
            merchant_name: plan.text("merchantName").map(str::to_owned),
            status: "approved".to_owned(),
            reviewed: true,
            posted: true,
            purchase: uuid(),
            approval_deadline: js::to_number(plan.at("end")) as i64,
            expires_at: run.expires_at,
            spend_request_id: plan.text("spendRequestId").map(str::to_owned),
            merchant_url: plan.text("merchantUrl").map(str::to_owned),
            tab_id: safe_int(plan.at("tabId")),
            browser_device_id: Some("native".to_owned()),
            tab_origin: order.text("origin").map(str::to_owned),
            wallet_target: plan.get("walletTarget").cloned(),
            required_card_fields: plan.get("requiredCardFields").cloned(),
            order: Some(order),
            ..State::default()
        };
        let h = Handle::new(state, run.cancel.clone());
        *h.journal.lock() = run.journal.lock().take();
        let selected = Selected { key: String::new(), entry, cvv: plan.at("cvv") == &Value::Bool(true) };
        let tab = h.r(|s| s.tab_id);
        let result = self.fill(&h, tab, None, true, Some(selected)).await;
        run.dispatched.store(h.r(|s| s.dispatched), Ordering::SeqCst);
        *run.order_id.lock() = h.r(|s| s.order_id.clone());
        self.insert(&h);
        let result = serde_json::from_str::<Value>(&result?).unwrap_or(Value::Null);
        Ok(Executed { ordered: result.yes("ordered"), status: result.text("status").unwrap_or("").to_owned() })
    }
}

/// A tool the bot is given.
#[derive(Clone, Debug)]
pub struct ToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub parameters: Value,
}

fn tool_schema(properties: Value, required: &[&str]) -> Value {
    json!({"type": "object", "additionalProperties": false, "properties": properties, "required": required})
}

/// The five payment tools (`family: "payments"`), with the words the model reads.
pub fn tool_specs() -> Vec<ToolSpec> {
    let text = json!({"type": "string"});
    let integer = json!({"anyOf":[{"type":"integer"},{"type":"string","description":"Whole number written in decimal digits."}]});
    let tab = integer.clone();
    let wait = json!({
        "waitForApproval": {"type": "boolean", "description": "Wait in this turn for approval. Defaults to true for payment_request and is required for Wallet."},
        "pollTimeoutSec": {"type": "integer", "minimum": 5, "maximum": 1800},
    });
    let mut request = Map::new();
    request.put("plan", json!({"type": "object", "additionalProperties": false, "description": "Only when requested: one exact saved-card purchase later. Set executeAt (ISO with time zone, within 30 days) or one enrolled principalId to trigger once. maxAmount must equal the exact total. The owner reviews and approves now in Wallet.",
        "properties": {"executeAt": text.clone(), "expiresAt": text.clone(), "principalId": text.clone(), "maxAmount": {"type": "integer", "minimum": 1}}, "required": ["maxAmount"]}));
    request.put(
        "intent",
        json!({"type": "string", "enum": ["prepare", "purchase", "fill"], "description": "Use prepare with partial details to list missing inputs locally. It never opens a review or pays. Use purchase only if the person explicitly asked to buy. Fill never submits."}),
    );
    request.put("credentialType", json!({"type": "string", "enum": ["wallet", "link_pay_token", "card", "shared_payment_token", "shop_pay"], "description": "Use shop_pay for a direct Shop quote or Shopify checkout in the native tab with a selected card. For a saved card use wallet, intent purchase and the built-in native browser. Never supply a card ID."}));
    request.put(
        "merchant",
        json!({"type": "string", "description": "ACP or direct Shop purchase. Exact merchant handle from the verified final quote instead of a tab."}),
    );
    let mut amount = integer.clone();
    amount.put("description", "Exact positive total in minor units, up to 50000 cents USD. Required with currency for review.");
    request.put("amount", amount);
    request.put("currency", text.clone());
    request.put("merchantName", text.clone());
    request.put("merchantUrl", text.clone());
    request.put("tabId", tab.clone());
    request.put("browser", json!({"type": "string", "description": "Browser name or device ID, including native."}));
    request.put(
        "context",
        json!({"type": "string", "description": "Optional for Wallet and Shop. Link needs 100–2000 characters describing what is being purchased and why."}),
    );
    request.put("test", json!({"type": "boolean", "description": "Link test mode for virtual cards or sandbox ACP quotes."}));
    request.put("delivery", text.clone());
    request.put(
        "lineItems",
        json!({"type": "array", "items": {"type": "object", "additionalProperties": false, "description":"Give known details. Omitted quantities and unit prices must be independently verifiable at review.", "properties": {
            "name": text.clone(), "quantity": integer, "unitAmount": integer, "unit_amount": integer, "variant": text.clone(), "sku": text.clone(), "description": text.clone()}}}),
    );
    let totals: Vec<&str> = crate::terms::VALID_TOTAL_TYPES.to_vec();
    request.put(
        "totals",
        json!({"type": "array", "items": {"type": "object", "additionalProperties": false, "properties": {
            "type": {"type": "string", "enum": totals}, "displayText": text.clone(), "display_text": text.clone(), "amount": integer}}}),
    );
    for (key, value) in wait.as_object().into_iter().flatten() {
        request.put(key, value.clone());
    }
    let mut status = Map::new();
    status.put("handle", text.clone());
    for (key, value) in wait.as_object().into_iter().flatten() {
        status.put(key, value.clone());
    }
    vec![
        ToolSpec {
            name: "payment_request",
            description: "For each explicit purchase request, start a new review, even for the same cart. No previous receipt or duplicate confirmation is required. Use the same checkout tab directly, including a protected tab. Do not reload or reopen it. A retry:false result applies only to its handle. Never replay an approval or click Pay separately. Wait for owner approval in Wallet or Link. Only ordered:true confirms purchase. For a final ACP purchase use intent purchase, shared_payment_token and merchant handle instead of tabId. Match quote amount, currency and test mode. Browser orders require tabId. For saved cards use wallet with intent purchase and browser native. Both wallet and Link card require merchantName and merchantUrl.",
            parameters: tool_schema(Value::Object(request), &["intent"]),
        },
        ToolSpec {
            name: "payment_profile",
            description: "Check saved Wallet contact and address choices before asking for checkout details. For an owner-requested checkout, fill only missing contact or shipping fields in the selected native browser tab. Use the tab’s exact HTTPS origin and the revision returned by check. Never submits an order.",
            parameters: tool_schema(
                json!({"action": {"type": "string", "enum": ["check", "fill"]}, "tabId": tab.clone(), "origin": text.clone(), "revision": integer,
                    "fields": {"description":"Choose a group or a list of saved sources, for example [\"contact.phone\", {\"source\":\"shipping.city\",\"name\":\"town\"}]. Use the exact input name or id. Use browser_batch for ordinary public values. Never provide payment credentials.",
                      "anyOf":[{"type":"string","enum":["contact","shipping","both"]},{"type":"array","items":{"anyOf":[
                        {"type":"string","enum":model_input::PROFILE_SOURCES},
                        {"type":"object","additionalProperties":false,"properties":{"source":{"type":"string","enum":model_input::PROFILE_SOURCES},"name":text,"id":text},"required":["source"]}
                      ]}}]}, "addressId": text.clone()}),
                &["action"],
            ),
        },
        ToolSpec {
            name: "payment_status",
            description: "Check a Wallet or Link approval, reconcile a merchant receipt or check a manual_step using handoff.id as the handle. Approval alone does not confirm a purchase. Changed orders need a new review.",
            parameters: tool_schema(Value::Object(status), &["handle"]),
        },
        ToolSpec {
            name: "payment_cancel",
            description: "Stop an open checkout and cancel its Link spend request. To withdraw an abandoned manual_step, pass handoff.id as the handle. This cannot end private control.",
            parameters: tool_schema(json!({"handle": text.clone()}), &["handle"]),
        },
        ToolSpec {
            name: "payment_fill",
            description: "Resume a manually deferred, owner-reviewed checkout on the exact tab. Only a reviewed purchase may submit. Never retry after dispatch.",
            parameters: tool_schema(json!({"handle": text.clone(), "tabId": tab, "browser": text, "submit": {"type": "boolean"}}), &["handle", "tabId"]),
        },
    ]
}

impl AgentPayments {
    /// Whether the bot is given the payment tools in this turn.
    pub fn tools_for(&self, turn: &Turn, catalog: bool) -> Vec<ToolSpec> {
        if !catalog && !self.env.owner_turn(turn) {
            return Vec::new();
        }
        tool_specs()
    }

    /// `payment_profile`: what Wallet has on file, and filling the missing contact or shipping fields.
    async fn profile(&self, turn: &Turn, args: &Value) -> Done<String> {
        let vault = self.host.vault();
        if args.text("action") == Some("check") {
            let mut summary = crate::profile::wallet_profile_summary(Some(vault.as_ref()))?;
            summary.put("revision", crate::profile::wallet_profile(Some(vault.as_ref()))?.at("revision").clone());
            return Ok(js::stringify(&summary));
        }
        let tab = model_input::whole(args.at("tabId")).filter(|tab| *tab >= 1);
        let revision = model_input::whole(args.at("revision")).filter(|v| *v >= 0);
        let (Some("fill"), Some(tab), Some(revision)) = (args.text("action"), tab, revision) else {
            return Err(Fail::new("For fill, give the checkout tabId, HTTPS origin and revision from payment_profile check."));
        };
        let selection = Selection::parse(args.at("fields"))?;
        let (device, origin) = self.resolve_browser_for_tab(tab, Some("native"), None).await?;
        self.env.check_turn(turn)?;
        let requested_origin = args.text("origin").map(|raw| raw.trim().strip_suffix('/').unwrap_or(raw.trim()));
        if device != "native" || !origin.starts_with("https://") || Some(origin.as_str()) != requested_origin {
            return Err(Fail::new("The selected checkout has changed. Check the merchant and tab again."));
        }
        let profile = crate::profile::wallet_profile(Some(vault.as_ref()))?;
        if safe_int(profile.at("revision")) != Some(revision) {
            return Err(Fail::new("Wallet changed. Check available addresses again."));
        }
        let address = if !selection.shipping {
            None
        } else {
            let wanted = crate::util::first(&[args.get("addressId"), profile.get("defaultAddressId")]);
            profile.list("addresses").iter().find(|address| wanted.is_some_and(|wanted| address.get("id") == Some(wanted))).cloned()
        };
        if address.is_none() && selection.shipping && args.has("addressId") {
            return Err(Fail::new("Choose a current shipping address from payment_profile check."));
        }
        // With no saved address the page can still report its required fields.
        let contact = if selection.contact { selection.values("contact", profile.at("contact")) } else { json!({}) };
        let mut shipping = selection.values("shipping", address.as_ref().unwrap_or(&Value::Null));
        shipping.drop_field("label");
        shipping.drop_field("id");
        let values: Vec<String> = [&contact, &shipping]
            .iter()
            .flat_map(|part| part.as_object().into_iter().flat_map(|fields| fields.values()))
            .filter_map(Value::as_str)
            .filter(|text| js::len(text) >= 4)
            .map(str::to_owned)
            .collect();
        self.env.remember_secrets(&values, 1_800_000);
        let (creating, cancel) = self.begin_creating(&turn.chat_id);
        let params = json!({"tabId": tab, "origin": origin, "fields":selection.fields, "contact": contact, "address": if address.is_some() { shipping } else { Value::Null }});
        let filled = match self.env.fill_profile(params, &cancel, Duration::from_secs(15)) {
            Some(call) => call.await,
            None => {
                self.end_creating(creating);
                return Err(Fail::new("Update the built-in browser to use a Wallet profile."));
            }
        };
        self.end_creating(creating);
        let unreadable =
            || Fail::new("Inspect this tab again. Open the missing contact or shipping fields and check what was already filled before continuing.");
        let result = filled.map_err(|_| unreadable())?;
        self.env.check_turn(turn).map_err(|_| unreadable())?;
        let count = |value: &Value| safe_int(value).filter(|n| *n >= 0).unwrap_or(0);
        let missing: Vec<_> = result.texts("missingFields").into_iter().filter(|name| model_input::PROFILE_SOURCES.contains(name)).collect();
        let message = match result.text("code") {
            Some("busy") => "Finish the current private checkout before filling profile fields.",
            Some("unavailable" | "stopped" | "checkout_changed") => "Check the current checkout tab and merchant before continuing.",
            _ if !missing.is_empty() => {
                "The merchant still requires the listed fields. Check the empty controls and available Wallet details before continuing."
            }
            Some("no_fields") => "No selected empty field was filled. Check the current input names and saved details.",
            _ => "Check the final delivery option and total again before requesting purchase approval.",
        };
        Ok(js::stringify(&json!({"contactFilled": count(result.at("contactFilled")), "addressFilled": count(result.at("addressFilled")), "submitted": false,
            "missingFields":missing, "message": message})))
    }

    /// One call of a payment tool by a bot. The answer is JSON text; a refusal never repeats a secret.
    pub async fn call_tool(self: &Arc<Self>, turn: &Turn, name: &str, args: &Value) -> Done<String> {
        self.env.check_turn(turn)?;
        let handle = args.at("handle");
        if name == "payment_status" || name == "payment_cancel" {
            if let Some(text) = handle.as_str().filter(|text| text.starts_with("handoff_")) {
                let offer = self
                    .env
                    .handoff_offer()
                    .filter(|(id, bot, chat, fork)| text == id && *bot == turn.bot_id && *chat == turn.chat_id && *fork == turn.fork_id);
                let Some((id, ..)) = offer else { return Err(Fail::new("That checkout handoff is no longer active in this chat.")) };
                let canceled = name == "payment_cancel" && self.env.release_handoff(&id).await;
                return Ok(js::stringify(
                    &json!({"handle": id, "status": if canceled { "canceled" } else { "manual_step" }, "ordered": false, "submitted": false,
                    "message": if canceled { "Take a fresh snapshot of the checkout tab." } else { "Wait for the owner to finish verification in this tab." }}),
                ));
            }
            let mine = |plan: &Value| {
                plan.at("handle") == handle
                    && plan.text("botId") == Some(turn.bot_id.as_str())
                    && plan.text("chatId") == Some(turn.chat_id.as_str())
                    && plan.text("forkId") == Some(turn.fork_id.as_str())
            };
            for id in self.plans.ids() {
                let Some(plan) = self.plans.get(&id).filter(|plan| mine(plan)) else { continue };
                if name == "payment_status" {
                    return Ok(js::stringify(
                        &json!({"handle": plan.at("handle").clone(), "status": "scheduled", "ordered": false, "expiresAt": plan.at("end").clone()}),
                    ));
                }
                if let Some(result) = self.cancel_plan(|candidate| candidate.text("id") == Some(id.as_str()), &turn.chat_id, turn) {
                    return Ok(js::stringify(&result));
                }
            }
            if name == "payment_status" {
                let receipt = handle
                    .as_str()
                    .and_then(|text| self.receipts.status(text, &Asker { chat_id: &turn.chat_id, bot_id: &turn.bot_id, active_fork: &turn.fork_id }));
                let live = handle.as_str().and_then(|text| self.find(text));
                if let Some(receipt) =
                    receipt.filter(|receipt| receipt.yes("ordered") || live.as_ref().is_none_or(|live| live.r(|s| s.expires_at) <= self.now()))
                {
                    return Ok(js::stringify(&receipt));
                }
            }
            if let Some(replaced) = self.replaced(handle, &turn.chat_id, &turn.bot_id) {
                return Ok(replaced);
            }
        }
        let state = if matches!(name, "payment_request" | "payment_profile") { None } else { Some(self.lookup(handle, &turn.chat_id, &turn.bot_id)?) };
        if let Some(h) = &state {
            let s = h.snapshot();
            if s.shop.is_some() {
                return Err(Fail::new("Use the current Wallet review or check Shop orders in Wallet."));
            }
            // A review that ended can be read in a later owner turn on the same fork. Nothing is
            // polled, no credential is touched and nothing resumes.
            if name == "payment_status"
                && s.turn.fork_id == turn.fork_id
                && !s.dispatched
                && ["invalid", "denied", "canceled", "expired", "failed"].contains(&s.status.as_str())
            {
                return Ok(self.result(h, &[]));
            }
            if s.turn.task != turn.task && name != "payment_cancel" && !(name == "payment_status" && s.dispatched) {
                return Err(Fail::new("This approval belongs to a different turn."));
            }
        }
        let done = match (name, &state) {
            ("payment_request", _) => {
                let request = model_input::request(args)?;
                if request.text("intent") == Some("prepare") { Ok(model_input::prepare(&request)) } else { self.request(turn, &request).await }
            }
            ("payment_profile", _) => self.profile(turn, args).await,
            ("payment_status", Some(h)) => {
                if args.has("updateAmount") {
                    self.stop(h, "invalid", None);
                    Err(Fail::new("A changed order needs fresh review and approval."))
                } else if h.r(|s| ["submitted", "uncertain"].contains(&s.status.as_str())) {
                    self.reconcile(h, None, false).await
                } else {
                    let mut asked = args.clone();
                    asked.put("waitForApproval", args.at("waitForApproval") == &Value::Bool(true));
                    self.poll(h, &asked).await
                }
            }
            ("payment_cancel", Some(h)) => self.cancel_handle(h).await,
            ("payment_fill", Some(h)) => {
                let tab = model_input::whole(args.at("tabId")).filter(|id| *id > 0).ok_or_else(|| Fail::new("Give the exact reviewed tabId."))?;
                self.fill(h, Some(tab), args.text("browser"), args.yes("submit"), None).await
            }
            _ => Err(Fail::new("Unknown payment tool.")),
        };
        done.map_err(|err| {
            let message = safe_text(self.env.as_ref(), &err.message, &[], &[]);
            Fail { message, ..err }
        })
    }
}
