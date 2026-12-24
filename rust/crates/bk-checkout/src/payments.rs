//! The payment lock of the built-in browser and the three ways a checkout is read or filled (`class NativePayments` of
//! `desktop/desktop/browser/native-payments.mjs`).
//!
//! Chromium's tabs share one debugging connection, so a payment protects the whole connection: after the first
//! value is written the browser stays locked to other tools until it closes. Only a new purchase of the host's, on the same
//! tab and store, is reviewed and filled on it, through these calls. Before a checkout is reviewed or filled, anything a bot's
//! script left in the page (injected scripts, bindings, workers, caches, other tabs of the same site) is cleaned up, and the
//! page is reloaded or replaced so that the person's review is of a page nobody had a hand in.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Error, Json, Value, js, json};
use bk_browser::{
    ax::{Settle, settle_page},
    cdp::{CdpClient, Filter, SendOptions},
    engine::{CallGuard, NativeBrowserEngine, Payments, ScriptHooks, Tab},
    policy::is_approved_submit_origin,
    router::Context,
    secure::FillOptions,
};
use parking_lot::Mutex;
use regex::Regex;
use tokio_util::sync::CancellationToken;
use url::Url;
use zeroize::Zeroizing;

use crate::{
    checkout::{ACCOUNT, CardSecret, Checkout, Fault, FillArgs, LockCell, REFUSALS, Res, Setup, pause_or_stop},
    scripts::SECURE_FILL,
};

static DIGITS: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[0-9]{12,19}$").expect("a valid pattern"));
static CVC: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[0-9]{3,4}$").expect("a valid pattern"));
static CURRENCY: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[A-Za-z]{3}$").expect("a valid pattern"));

/// What `checkoutHelp` says when the browser is not free of a payment.
const LOCKED: &str = "Built-in Chromium is payment-locked. Use payment_request directly on this tab for a new purchase.";

/// What a checkout just reloaded may refuse with while it is still being drawn.
const STILL_DRAWING: [&str; 4] = ["no_card_fields", "frame_unavailable", "order_mismatch", "multiple_submit_buttons"];

/// What a tab's page looked like when the person reviewed it.
#[derive(Clone)]
struct Inspection {
    id: String,
    card: bool,
    wallet_target: Option<Value>,
    frame_ids: HashSet<String>,
    purchase: Option<String>,
}

/// The state a clean-up of a tab left it in.
#[derive(Clone)]
struct Cleaned {
    epoch: Option<u64>,
    version: u64,
    origins: HashSet<String>,
}

#[derive(Default)]
struct State {
    /// The lock of the connection it was made on.
    lock: Option<(CdpClient, Arc<LockCell>)>,
    /// A number for the latest time a bot's script ran on the connection.
    epoch: Option<(CdpClient, u64)>,
    next_epoch: u64,
    cleaned: HashMap<u64, Cleaned>,
    hooks: HashMap<u64, Arc<ScriptHooks>>,
    inspections: HashMap<u64, Inspection>,
    frame_versions: HashMap<u64, u64>,
    /// The purchases a card or token was already written for.
    used_purchases: HashSet<String>,
}

/// The payment lock and the checkout flows of the built-in browser.
pub struct NativePayments {
    engine: Weak<NativeBrowserEngine>,
    fixture_origin: Option<String>,
    busy: AtomicBool,
    state: Mutex<State>,
}

/// Which credential a call writes.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Action {
    /// Reads the order and prepares a checkout (`inspect`).
    Inspect,
    /// Applies a Link payment token (`link_pay_token`).
    LinkPayToken,
    /// Writes a virtual card (`card`).
    Card,
}

impl Action {
    fn name(self) -> &'static str {
        match self {
            Self::Inspect => "inspect",
            Self::LinkPayToken => "link_pay_token",
            Self::Card => "card",
        }
    }
}

/// What a call did to the page before it failed. Kept outside of the flow so that the clean-up in the end sees it.
struct Run<'a> {
    checkout: Option<Checkout>,
    admission: Option<Admission<'a>>,
    tab: Option<Arc<Tab>>,
}

/// A payment's hold on the browser: while it lives no other call, payment, fill or Shop operation begins. Dropping it gives the browser back,
/// also when the future that holds it is dropped (the caller went away, a timeout, a panic), so that a counter is never left behind.
pub struct Admission<'a> {
    call: Option<CallGuard<'a>>,
    payments: &'a NativePayments,
}

impl Drop for Admission<'_> {
    fn drop(&mut self) {
        // The call ends first, so that nobody sees the browser free while a call still counts.
        self.call.take();
        self.payments.busy.store(false, Ordering::SeqCst);
    }
}

fn fail(code: &str) -> Fault {
    Fault::Refused(code.to_owned())
}

fn safe_integer(value: &Value) -> Option<i64> {
    js::integer(value).filter(|number| number.abs() <= 9_007_199_254_740_991)
}

impl NativePayments {
    /// A lock for this engine. `fixture_origin` lets a test serve the processor from a second local port.
    pub fn new(engine: &Arc<NativeBrowserEngine>, fixture_origin: Option<String>) -> Arc<Self> {
        Arc::new(Self { engine: Arc::downgrade(engine), fixture_origin, busy: AtomicBool::new(false), state: Mutex::new(State::default()) })
    }

    fn engine(&self) -> Res<Arc<NativeBrowserEngine>> {
        self.engine.upgrade().ok_or(Fault::Failed)
    }

    /// The lock of the engine's connection.
    fn lock(&self, cdp: &CdpClient) -> Option<Arc<LockCell>> {
        self.state.lock().lock.as_ref().filter(|(held, _)| held.same(cdp)).map(|(_, lock)| lock.clone())
    }

    /// Whether a payment is in the middle of its work on the browser.
    pub fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    /// Takes the browser for a payment, or gives nothing when another payment or call holds it or a card is written. Checking and taking is one
    /// step under the engine's gate, shared with every browser call, so that of several racing callers only one enters.
    pub fn admit<'a>(&'a self, engine: &'a NativeBrowserEngine) -> Option<Admission<'a>> {
        self.admit_with(engine, false)
    }

    /// `admit`, but a payment that holds the browser is not a reason to refuse: the call that reads the receipt of that payment, and those of a
    /// new purchase on the same page, run while it still holds the page.
    fn admit_with<'a>(&'a self, engine: &'a NativeBrowserEngine, locked_ok: bool) -> Option<Admission<'a>> {
        let call = engine
            .admit(|| {
                if self.busy.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
                    return Err(());
                }
                if (!locked_ok && self.is_locked()) || engine.in_flight() > 0 {
                    self.busy.store(false, Ordering::SeqCst);
                    return Err(());
                }
                Ok(())
            })
            .ok()?;
        Some(Admission { call: Some(call), payments: self })
    }

    /// Whether a payment holds the browser.
    pub fn is_locked(&self) -> bool {
        self.engine.upgrade().and_then(|engine| engine.cdp().ok()).and_then(|cdp| self.lock(&cdp)).is_some_and(|lock| lock.is_active())
    }

    fn epoch(&self, cdp: &CdpClient) -> Option<u64> {
        self.state.lock().epoch.as_ref().filter(|(held, _)| held.same(cdp)).map(|(_, epoch)| *epoch)
    }

    /// Whether nothing a bot ran can still be in the tab's page: it was cleaned after the last script ran, and has not navigated since.
    pub fn is_clean(&self, cdp: &CdpClient, tab: &Tab) -> bool {
        let previous = self.state.lock().cleaned.get(&tab.id).cloned();
        let dirty =
            self.epoch(cdp) != previous.as_ref().and_then(|held| held.epoch) || previous.as_ref().is_some_and(|held| held.version != tab.navigation_version());
        !dirty
    }

    // --- cleaning a checkout page -----------------------------------------------------------------------------------------------

    /// `removeHooks`: takes back what bots' scripts registered in the tabs. False when something could not be removed.
    async fn remove_hooks(&self, engine: &NativeBrowserEngine, cancel: Option<&CancellationToken>) -> Res<bool> {
        let cdp = engine.cdp()?;
        let mut complete = true;
        for owner in engine.tabs() {
            let Some(hooks) = self.state.lock().hooks.get(&owner.id).cloned() else { continue };
            let remove = |method: String, params: Value| {
                let (cdp, session) = (cdp.clone(), owner.session_id.clone());
                async move { cdp.send(&method, params, SendOptions::session(&session).stoppable_by(cancel).millis(3000)).await }
            };
            let scripts: Vec<(String, String)> = hooks.scripts.lock().iter().map(|(id, method)| (id.clone(), method.clone())).collect();
            let bindings: Vec<String> = hooks.bindings.lock().iter().cloned().collect();
            let done: Result<(), bk_browser::cdp::CdpError> = async {
                for (identifier, method) in scripts {
                    remove(method, json!({"identifier": identifier})).await?;
                }
                for name in bindings {
                    remove("Runtime.removeBinding".into(), json!({"name": name})).await?;
                }
                if hooks.interception.load(Ordering::SeqCst) {
                    remove("Network.setRequestInterception".into(), json!({"patterns": []})).await?;
                }
                Ok(())
            }
            .await;
            match done {
                Ok(()) if hooks.unknown.load(Ordering::SeqCst) => complete = false,
                Ok(()) => {
                    self.state.lock().hooks.remove(&owner.id);
                }
                Err(_) if cancel.is_some_and(CancellationToken::is_cancelled) || cdp.is_closed() => return Err(Fault::Failed),
                Err(_) => complete = false,
            }
        }
        Ok(complete)
    }

    /// `closeRelatedTabs`: closes every other page of the checkout's origins, and what they opened or were opened by. True when the tab
    /// itself has an opener and should be replaced.
    async fn close_related_tabs(&self, engine: &NativeBrowserEngine, tab: &Tab, origins: &HashSet<String>, cancel: Option<&CancellationToken>) -> Res<bool> {
        let cdp = engine.cdp()?;
        let send = |method: &'static str, params: Value| {
            let cdp = cdp.clone();
            async move { cdp.send(method, params, SendOptions::default().stoppable_by(cancel).millis(3000)).await }
        };
        let pages = || async {
            let answer = send("Target.getTargets", json!({})).await?;
            Ok::<Vec<Value>, bk_browser::cdp::CdpError>(
                answer.list("targetInfos").iter().filter(|target| target.text("type") == Some("page")).cloned().collect(),
            )
        };
        let mut related: HashSet<String> = HashSet::from([tab.target_id.clone()]);
        let mut closing: HashSet<String> = HashSet::new();
        let mut replace = false;
        let deadline = Instant::now() + Duration::from_millis(3000);
        loop {
            let targets = pages().await?;
            for target in &targets {
                let id = target.text("targetId").unwrap_or("");
                let opener = target.filled("openerId");
                if target.text("url").and_then(|url| Url::parse(url).ok()).is_some_and(|url| origins.contains(&url.origin().ascii_serialization())) {
                    related.insert(id.to_owned());
                }
                if opener == Some(tab.target_id.as_str()) || (id == tab.target_id && opener.is_some()) {
                    replace = true;
                }
            }
            // Keep opener links even if an intermediate popup disappears during cleanup.
            loop {
                let size = related.len();
                for target in &targets {
                    if let Some(opener) = target.filled("openerId") {
                        let id = target.text("targetId").unwrap_or("");
                        if related.contains(id) || related.contains(opener) {
                            related.insert(id.to_owned());
                            related.insert(opener.to_owned());
                        }
                    }
                }
                if related.len() == size {
                    break;
                }
            }
            let siblings: Vec<String> = targets
                .iter()
                .filter_map(|target| target.text("targetId"))
                .filter(|id| *id != tab.target_id && related.contains(*id))
                .map(str::to_owned)
                .collect();
            if siblings.is_empty() {
                return Ok(replace);
            }
            if Instant::now() >= deadline {
                return Err(Fault::Failed);
            }
            for id in siblings {
                if !closing.insert(id.clone()) {
                    continue;
                }
                if send("Target.closeTarget", json!({"targetId": id})).await.is_err() {
                    let stopped = cancel.is_some_and(CancellationToken::is_cancelled) || cdp.is_closed();
                    if stopped || pages().await?.iter().any(|target| target.text("targetId") == Some(id.as_str())) {
                        return Err(Fault::Failed);
                    }
                }
            }
            // closeTarget acknowledges the request before the renderer has exited.
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// `current` of `cleanCheckout`: the tab is still the one the clean-up was started for, and nothing is happening in it.
    fn current(&self, engine: &NativeBrowserEngine, cdp: &CdpClient, target: &Arc<Tab>, expected: u64, cancel: Option<&CancellationToken>) -> Res<()> {
        engine.check_working_step(target.id).map_err(|_| Fault::Failed)?;
        let same_cdp = engine.cdp().is_ok_and(|now| now.same(cdp)) && !cdp.is_closed();
        let known = engine.tab(target.id).is_some_and(|held| Arc::ptr_eq(&held, target))
            && engine.tab_by_target(&target.target_id).is_some_and(|held| held.id == target.id);
        let quiet = target.navigation_version() == expected
            && target.pending_dialog().is_none()
            && target.secret_lock().is_none()
            && !target.with(|state| state.payment_navigating);
        if cancel.is_some_and(CancellationToken::is_cancelled) || !same_cdp || !known || !quiet {
            return Err(Fault::Failed);
        }
        Ok(())
    }

    /// `cleanCheckout`: gives back the tab to review, reloaded (or replaced) after everything of a bot's has been removed.
    async fn clean_checkout(
        &self,
        engine: &Arc<NativeBrowserEngine>,
        tab: &Arc<Tab>,
        origin: &str,
        origins: &HashSet<String>,
        cancel: Option<&CancellationToken>,
    ) -> Res<Arc<Tab>> {
        let cdp = engine.cdp()?;
        let version = tab.navigation_version();
        self.current(engine, &cdp, tab, version, cancel)?;
        let send = |method: &'static str, params: Value| {
            let (cdp, session) = (cdp.clone(), tab.session_id.clone());
            async move { cdp.send(method, params, SendOptions::session(&session).stoppable_by(cancel).millis(3000)).await }
        };
        let tree = send("Page.getFrameTree", json!({})).await?;
        let frame = tree.at("frameTree").at("frame").clone();
        let href = format!("{}{}", js::string(&frame.get("url").cloned().unwrap_or(Value::Null)).replace("null", ""), frame.text("urlFragment").unwrap_or(""));
        let url = Url::parse(&href).map_err(|_| Fault::Failed)?;
        let loader = frame.text("loaderId").unwrap_or("").to_owned();
        if loader.is_empty()
            || frame.text("id") != Some(tab.target_id.as_str())
            || url.origin().ascii_serialization() != origin
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(Fault::Failed);
        }
        let old_token = tab.doc_token();
        let mut replace = !self.remove_hooks(engine, cancel).await?;
        if self.close_related_tabs(engine, tab, origins, cancel).await? {
            replace = true;
        }
        for site in origins {
            self.current(engine, &cdp, tab, version, cancel)?;
            send("Storage.clearDataForOrigin", json!({"origin": site, "storageTypes": "service_workers,cache_storage"})).await?;
        }
        self.current(engine, &cdp, tab, version, cancel)?;
        let mut target = tab.clone();
        let mut expected = version + 1;
        if !replace {
            // A framework can write history state while the one fresh document mounts. Count only exact-URL events after that commit. A
            // second document or even a temporary URL change still fails `current`.
            let seen: Arc<Mutex<(Option<String>, u64)>> = Arc::new(Mutex::new((None, 0)));
            let listening = {
                let (seen, id, loader, href) = (seen.clone(), tab.target_id.clone(), loader.clone(), url.as_str().to_owned());
                cdp.on_event(Filter::Session(tab.session_id.clone()), move |method, params, _| {
                    let mut held = seen.lock();
                    if method == "Page.frameNavigated" && params.at("frame").text("id") == Some(id.as_str()) {
                        let next = params.at("frame");
                        let loaded = next.text("loaderId").unwrap_or("");
                        if loaded != loader && format!("{}{}", next.text("url").unwrap_or(""), next.text("urlFragment").unwrap_or("")) == href {
                            held.0 = Some(loaded.to_owned());
                        }
                    } else if held.0.is_some()
                        && method == "Page.navigatedWithinDocument"
                        && params.text("frameId") == Some(id.as_str())
                        && params.text("url") == Some(href.as_str())
                    {
                        held.1 += 1;
                    }
                })
            };
            let reloaded: Res<bool> = async {
                send("Page.reload", json!({"loaderId": loader, "ignoreCache": true})).await?;
                settle_page(&cdp, &tab.session_id, Settle::default(), cancel).await;
                let fresh = send("Page.getFrameTree", json!({})).await?;
                let fresh = fresh.at("frameTree").at("frame");
                let committed = seen.lock().0.clone();
                Ok(committed.is_none()
                    || fresh.text("loaderId") != committed.as_deref()
                    || fresh.text("id") != Some(tab.target_id.as_str())
                    || json::truthy(fresh.at("unreachableUrl")))
            }
            .await;
            replace = reloaded.unwrap_or(true);
            expected += seen.lock().1;
            drop(listening);
        }
        if replace {
            self.current(engine, &cdp, tab, version, cancel)?;
            let active = engine.active_tab().is_some_and(|held| held.id == tab.id);
            let opened = engine.open(&json!({"url": url.as_str(), "active": active}), cancel).await.map_err(|_| Fault::Failed)?;
            self.current(engine, &cdp, tab, version, cancel)?;
            let opened_id = opened.at("tabId").as_u64().ok_or(Fault::Failed)?;
            target = engine.tab(opened_id).ok_or(Fault::Failed)?;
            if Arc::ptr_eq(&target, tab) || opened.text("url") != Some(url.as_str()) {
                return Err(Fault::Failed);
            }
            expected = target.navigation_version();
        }
        self.current(engine, &cdp, &target, expected, cancel)?;
        let bound = engine
            .bind_tab(&Value::from(target.id), &Value::String(origin.to_owned()), engine.options().allow_private, FillOptions { script: SECURE_FILL, cancel })
            .await
            .map_err(|_| Fault::Failed)?;
        self.current(engine, &cdp, &target, expected, cancel)?;
        let fresh_token = bound.filled("docToken").map(str::to_owned);
        if fresh_token.is_none() || fresh_token == old_token || bound.text("url") != Some(url.as_str()) {
            return Err(Fault::Failed);
        }
        if replace {
            self.current(engine, &cdp, tab, version, cancel)?;
            engine.close_tab(&json!({"tabId": tab.id}), cancel).await.map_err(|_| Fault::Failed)?;
            self.current(engine, &cdp, &target, expected, cancel)?;
        }
        {
            let mut state = self.state.lock();
            let epoch = state.epoch.as_ref().filter(|(held, _)| held.same(&cdp)).map(|(_, epoch)| *epoch);
            state.cleaned.insert(target.id, Cleaned { epoch, version: expected, origins: origins.clone() });
        }
        target.with(|state| state.payment_listed_version = Some(expected));
        Ok(target)
    }

    // --- the three calls -------------------------------------------------------------------------------------------------------

    /// `run(action, args, options)`: reads the order for review (`Inspect`), or fills the approved credential (`Card`, `LinkPayToken`),
    /// or reads the receipt after a submit. Everything that goes wrong is told as a coded error whose words never carry a value of the page or
    /// of the credential.
    pub async fn run(&self, action: Action, args: &Value, context: &Context) -> Result<Value, Error> {
        let Ok(engine) = self.engine() else { return Err(coded("checkout_unverified")) };
        let inspect = action == Action::Inspect;
        let receipt = inspect && args.text("phase") == Some("receipt");
        let mut run = Run { checkout: None, admission: None, tab: None };
        let result = self.flow(&engine, action, args, context, &mut run).await;
        // Whatever happened, the page's objects are let go and the browser is free for others, unless a payment holds it. (If this future is
        // dropped before here, the admission still gives the browser back; the page's objects are let go with the tab.)
        if run.admission.is_some() {
            if let Some(checkout) = run.checkout.as_mut() {
                checkout.close().await;
            }
            run.admission = None;
        }
        match result {
            Ok(value) => Ok(value),
            // A refusal of a review is an answer, not an error (except a frame of another origin).
            Err(Fault::Refused(code)) if inspect && !receipt && code != "frame_origin" => Ok(self.refusal(&engine, args, run.tab.as_ref(), &code)),
            Err(fault) => {
                let code = match fault {
                    Fault::Refused(code) => code,
                    Fault::Failed => "checkout_unverified".to_owned(),
                };
                Err(coded(&code))
            }
        }
    }

    fn refusal(&self, _engine: &NativeBrowserEngine, args: &Value, tab: Option<&Arc<Tab>>, code: &str) -> Value {
        let mut out = json!({"supported": false, "refusalCode": code});
        if let Some(tab) = tab.filter(|tab| Some(tab.id as i64) != safe_integer(args.at("tabId"))) {
            out["tabId"] = Value::from(tab.id);
        }
        out
    }

    #[allow(clippy::too_many_lines)]
    async fn flow<'a>(&'a self, engine: &'a Arc<NativeBrowserEngine>, action: Action, args: &Value, context: &Context, run: &mut Run<'a>) -> Res<Value> {
        let cancel = context.cancel.as_ref();
        let inspect = action == Action::Inspect;
        let receipt = inspect && args.text("phase") == Some("receipt");
        let card = action == Action::Card || (inspect && args.text("credentialType") == Some("card"));
        let tab_id = safe_integer(args.at("tabId")).filter(|id| *id >= 1);
        let mut tab = tab_id.and_then(|id| engine.tab(id as u64));
        run.tab = tab.clone();
        let cdp = engine.cdp().map_err(|_| Fault::Failed)?;
        let lock = self.lock(&cdp);
        let origin = args.text("origin").map(str::to_owned);
        let purchase = context.purchase.as_deref();
        let allow_private = engine.options().allow_private;
        let Some(held) = tab.clone() else { return Err(Fault::Failed) };
        if context.member
            || context.unattended
            || cancel.is_some_and(CancellationToken::is_cancelled)
            || cdp.is_closed()
            || engine.tab_by_target(&held.target_id).is_none_or(|found| found.id != held.id)
            || self.is_busy()
            || engine.in_flight() > 0
        {
            return Err(Fault::Failed);
        }
        let Some(origin) = origin else { return Err(Fault::Failed) };
        if !is_approved_submit_origin(&Value::String(origin.clone()), &Value::String(origin.clone()), allow_private) {
            return Err(Fault::Failed);
        }
        // AgentPayments lists tabs before fetching a credential from Link. Reject a reload during that await, even when it returns to the same
        // merchant URL.
        if !inspect && held.with(|state| state.payment_listed_version).is_some_and(|listed| listed != held.navigation_version()) {
            return Err(Fault::Failed);
        }
        if receipt {
            let order_id = lock.as_ref().and_then(|lock| lock.order.lock().clone()).map(|order| order.at("checkoutId").clone());
            let matches = lock.as_ref().is_some_and(|lock| {
                lock.is_active()
                    && lock.purchase.as_deref() == purchase
                    && order_id.as_ref().is_some_and(|id| id == args.at("checkoutId"))
                    && lock.tab_id == held.id
                    && lock.origin == origin
                    && args.text("credentialType") == Some(lock.action.as_str())
            });
            if !matches {
                return Err(Fault::Failed);
            }
        }
        // A browser that holds a payment takes a new purchase of the host's on the same tab and store, and nothing else.
        let held_lock = lock.as_ref().filter(|lock| !receipt && lock.is_active());
        let repeat = held_lock.is_some();
        if let Some(lock) = held_lock {
            let new_purchase = lock.purchase.is_some() && purchase.is_some_and(|purchase| !self.state.lock().used_purchases.contains(purchase));
            if !new_purchase
                || lock.tab_id != held.id
                || lock.origin != origin
                || json::truthy(args.at("savedCardReview"))
                || (!inspect && args.at("submit") != &Value::Bool(true))
            {
                return Err(Fault::Failed);
            }
        }
        let mut secret_card: Option<CardSecret> = None;
        let mut secret_token: Option<Zeroizing<String>> = None;
        if !inspect {
            let amount = safe_integer(args.at("expectedAmount")).filter(|amount| *amount >= 1).ok_or(Fault::Failed)?;
            let currency = js::string(args.at("currency"));
            if !CURRENCY.is_match(&currency) || (currency.to_lowercase() == "usd" && amount > 50000) {
                return Err(Fault::Failed);
            }
            if card {
                let raw = args.at("card");
                let number = raw.at("number").as_str().filter(|number| DIGITS.is_match(number)).ok_or(Fault::Failed)?;
                let month = js::integer(raw.at("expMonth")).filter(|month| (1..=12).contains(month)).ok_or(Fault::Failed)?;
                let year = js::integer(raw.at("expYear")).filter(|year| (2000..=9999).contains(year)).ok_or(Fault::Failed)?;
                let cvc = raw.at("cvc");
                if !cvc.is_null() && !CVC.is_match(&js::string(cvc)) {
                    return Err(Fault::Failed);
                }
                let text = |key: &str| raw.at(key).as_str().filter(|text| !text.is_empty()).map(|text| Zeroizing::new(text.to_owned()));
                secret_card = Some(CardSecret {
                    number: Zeroizing::new(number.to_owned()),
                    exp_month: month,
                    exp_year: year,
                    cvc: (!cvc.is_null()).then(|| js::string(cvc)).filter(|cvc| !cvc.is_empty()).map(Zeroizing::new),
                    cardholder_name: text("cardholderName"),
                    postal_code: text("postalCode"),
                });
            } else {
                let token = args.at("token").as_str().filter(|token| !js::trim(token).is_empty()).ok_or(Fault::Failed)?;
                if !ACCOUNT.is_match(&js::string(args.at("merchantAccountId"))) {
                    return Err(Fault::Failed);
                }
                secret_token = Some(Zeroizing::new(token.to_owned()));
            }
        }
        run.admission = Some(self.admit_with(engine, receipt || repeat).ok_or(Fault::Failed)?);

        let (previous, pin) = {
            let state = self.state.lock();
            (state.cleaned.get(&held.id).cloned(), state.inspections.get(&held.id).cloned())
        };
        let dirty = self.epoch(&cdp) != previous.as_ref().and_then(|held| held.epoch)
            || previous.as_ref().is_some_and(|held_state| held_state.version != held.navigation_version());
        if repeat && (dirty || ((!inspect || args.text("phase") != Some("review")) && pin.as_ref().and_then(|pin| pin.purchase.as_deref()) != purchase)) {
            return Err(Fault::Failed);
        }
        let saved_review = json::truthy(args.at("savedCardReview"));
        let mut reloaded = false;
        let mut destinations: Option<String> = None;
        let mut reviewed_order: Option<Value> = None;
        let mut doc_token = args.filled("docToken").map(str::to_owned);
        let setup = |tab: &Arc<Tab>, frame_version: Option<u64>| -> Setup<'_> { self.setup(args, &origin, card, saved_review, frame_version, tab) };
        if dirty && !receipt {
            let held_token = held.doc_token();
            if saved_review && (doc_token.is_none() || doc_token != held_token) {
                return Err(Fault::Failed);
            }
            let mut origins: HashSet<String> = HashSet::from([origin.clone()]);
            let recheck = !inspect || args.text("phase") != Some("review");
            if card || recheck {
                // Use the same verified frame traversal as fill, including out-of-process frames.
                let frame_version = self.state.lock().frame_versions.get(&held.id).copied();
                let mut checkout = Checkout::new(engine, &held, &setup(&held, frame_version), cancel)?;
                let supported = checkout.open().await;
                let supported = match supported {
                    Ok(supported) => supported,
                    Err(fault) => {
                        run.checkout = Some(checkout);
                        return Err(fault);
                    }
                };
                for frame in checkout.cleanup_frames() {
                    origins.insert(frame.origin.clone());
                }
                let mut verdict: Res<()> = Ok(());
                if recheck {
                    // Scripting between review and fill cannot excuse a stale approval.
                    if pin.as_ref().is_none_or(|pin| pin.card != card || pin.id != checkout.id) || !supported {
                        verdict = Err(fail("checkout_changed"));
                    } else {
                        destinations = Some(checkout.destinations());
                        match checkout.read_proof("recheck").await {
                            Ok(proof) if json::truthy(proof.at("checkout")) => reviewed_order = Some(proof.at("checkout").clone()),
                            Ok(_) => verdict = Err(fail("order_mismatch")),
                            Err(fault) => verdict = Err(fault),
                        }
                    }
                }
                checkout.close().await;
                let version = checkout.version;
                verdict?;
                if version != held.navigation_version() {
                    return Err(fail("checkout_changed"));
                }
            }
            match self.clean_checkout(engine, &held, &origin, &origins, cancel).await {
                Ok(fresh) => {
                    run.tab = Some(fresh.clone());
                    tab = Some(fresh);
                }
                Err(_) => return Err(fail("checkout_changed")),
            }
            doc_token = tab.as_ref().and_then(|tab| tab.doc_token());
            reloaded = true;
        }
        let Some(tab) = tab else { return Err(Fault::Failed) };
        let frame_version = self.state.lock().frame_versions.get(&tab.id).copied();
        run.checkout = Some(Checkout::new(engine, &tab, &setup(&tab, frame_version), cancel)?);
        if receipt {
            let checkout = run.checkout.as_mut().ok_or(Fault::Failed)?;
            let order = lock.as_ref().and_then(|lock| lock.order.lock().clone()).unwrap_or(Value::Null);
            checkout.proof.insert("expectedOrder".into(), order);
            // A new document may be replacing the submit page. A missing execution context is not a refusal or a receipt. Leave the original
            // lock intact.
            let found = checkout.read_proof("receipt").await.ok().filter(|result| json::truthy(result.at("receipt")));
            return Ok(found.unwrap_or_else(|| json!({"supported": false})));
        }
        // A checkout just reloaded may still be drawing its card frame and order summary. Review only reads the page, so give it a few seconds.
        let mut attempt = 0;
        let supported = loop {
            let wait = reloaded && inspect && args.text("phase") == Some("review") && attempt < 8 && !cancel.is_some_and(CancellationToken::is_cancelled);
            let checkout = run.checkout.as_mut().ok_or(Fault::Failed)?;
            let opened = async {
                let supported = checkout.open().await?;
                let drawn = !wait || (supported && json::truthy(checkout.read_proof("quote").await?.at("checkout")));
                Ok::<_, Fault>((supported, drawn))
            }
            .await;
            match opened {
                Ok((supported, true)) => break supported,
                Err(fault) if !wait || matches!(&fault, Fault::Refused(code) if !STILL_DRAWING.contains(&code.as_str())) => return Err(fault),
                _ => {}
            }
            checkout.close().await;
            run.checkout = None;
            if !pause_or_stop(cancel, Duration::from_secs(1)).await {
                return Err(Fault::Failed);
            }
            run.checkout = Some(Checkout::new(engine, &tab, &setup(&tab, frame_version), cancel)?);
            attempt += 1;
        };
        let checkout = run.checkout.as_mut().ok_or(Fault::Failed)?;
        let cleaned = self.state.lock().cleaned.get(&tab.id).cloned();
        if card
            && let Some(cleaned) = &cleaned
            && checkout.cleanup_frames().iter().any(|frame| !cleaned.origins.contains(&frame.origin))
        {
            self.state.lock().cleaned.remove(&tab.id);
            return Err(fail("checkout_changed"));
        }
        if let Some(before) = &destinations
            && (!supported || *before != checkout.destinations())
        {
            return Err(fail("checkout_changed"));
        }
        if let Some(order) = &reviewed_order {
            // The isolated world's order pin is document-local. Rebuild it from the refreshed page.
            checkout.proof.insert("claimedOrder".into(), order.clone());
            let fresh = checkout.read_proof("quote").await.unwrap_or(Value::Null);
            if js::stringify(fresh.at("checkout")) != js::stringify(order) {
                return Err(fail("order_mismatch"));
            }
        }
        let reviewed_id = match (&destinations, &pin) {
            (Some(_), Some(pin)) => pin.id.clone(),
            _ => checkout.id.clone(),
        };
        // The tab's latest inspection can be superseded while the owner is reviewing. Match the original sheet as well, before any credential write.
        let mut wallet_target: Option<Value> = None;
        let requested_target = args.at("walletTarget");
        if checkout.wallet && (checkout.processor.is_some() || json::truthy(requested_target)) {
            let Some(processor) = checkout.processor.clone() else { return Err(fail("checkout_changed")) };
            if inspect && args.text("phase") == Some("review") {
                wallet_target = Some(json!({"id": checkout.id, "processor": processor}));
            } else {
                let held_target = pin.as_ref().and_then(|pin| pin.wallet_target.clone());
                let ok = held_target.as_ref().is_some_and(|target| {
                    target.text("processor") == Some(processor.as_str())
                        && requested_target.at("id") == target.at("id")
                        && requested_target.at("processor") == target.at("processor")
                });
                if !ok {
                    return Err(fail("checkout_changed"));
                }
                wallet_target = held_target;
            }
        }
        // A saved card has a separate, one-use authorization. Never broaden it to merchant fields or another checkout reviewed while the prompt was
        // open.
        if saved_review {
            let targets: Vec<usize> =
                checkout.recipients.iter().copied().filter(|index| checkout.field_keys(*index).iter().any(|key| is_card_field(key))).collect();
            let keys: HashSet<String> = targets.iter().flat_map(|index| checkout.field_keys(*index)).collect();
            let processor = targets.first().map(|index| checkout.frame_origin(*index));
            let has = |key: &str| keys.contains(key);
            let bad = !card
                || !supported
                || json::truthy(args.at("submit"))
                || doc_token.is_none()
                || doc_token != tab.doc_token()
                || targets.iter().any(|index| checkout.is_top(*index) || Some(checkout.frame_origin(*index)) != processor)
                || processor.as_deref() == Some(origin.as_str())
                || !has("number")
                || !has("cvc")
                || !(has("expiry") || (has("expMonth") && has("expYear")))
                || (!inspect && (args.text("savedCardReview") != Some(reviewed_id.as_str()) || processor.as_deref() != args.text("processor")));
            if bad {
                return Err(Fault::Failed);
            }
            checkout.processor = processor;
        }
        if inspect {
            if !supported {
                let code = if checkout.wallet && checkout.frame_count() > 1 { "frame_unavailable" } else { "no_card_fields" };
                return Err(fail(if card { code } else { "no_token_target" }));
            }
            if !checkout.submitter_is_top() {
                return Err(fail("no_submit_button"));
            }
            let phase = args.text("phase");
            if !matches!(phase, Some("review" | "fill" | "submit"))
                || (phase != Some("review") && pin.as_ref().map(|pin| pin.id.as_str()) != Some(reviewed_id.as_str()))
            {
                return Err(fail("checkout_changed"));
            }
            if repeat && phase == Some("review") {
                checkout.proof.insert("newPurchase".into(), Value::Bool(true));
            }
            let proof = checkout.read_proof(if phase == Some("review") { "quote" } else { "recheck" }).await?;
            if !json::truthy(proof.at("checkout")) {
                return Err(fail(if proof.text("refused") == Some("total_unreadable") { "total_unreadable" } else { "order_mismatch" }));
            }
            let check = checkout.verify(js::integer(proof.at("checkout").at("amount")).unwrap_or(0), false).await?;
            let shown = check.at("value");
            if json::truthy(check.at("refused")) || !json::truthy(shown) {
                let code = check.text("refused").filter(|code| REFUSALS.contains(code)).unwrap_or("total_unreadable");
                return Err(fail(code));
            }
            let frame_ids = checkout.pinned_frame_ids();
            let seen = Inspection { id: checkout.id.clone(), card, wallet_target: wallet_target.clone(), frame_ids, purchase: purchase.map(str::to_owned) };
            self.state.lock().inspections.insert(tab.id, seen);
            if repeat && phase == Some("review") {
                let version = tab.navigation_version();
                tab.with(|state| state.payment_listed_version = Some(version));
            }
            let mut out = proof.as_object().cloned().unwrap_or_default();
            out.insert("supported".into(), Value::Bool(true));
            out.insert("method".into(), Value::from(checkout.method));
            out.insert("pageTotal".into(), shown.clone());
            if card {
                out.insert("requiredCardFields".into(), Value::from(checkout.required_card_fields()));
            }
            if dirty {
                out.insert("tabId".into(), Value::from(tab.id));
                if saved_review && let Some(token) = tab.doc_token() {
                    out.insert("docToken".into(), Value::from(token));
                }
            }
            if let Some(target) = wallet_target {
                out.insert("walletTarget".into(), target);
            }
            if saved_review {
                out.insert("processor".into(), checkout.processor.clone().map_or(Value::Null, Value::from));
                out.insert("savedCardReview".into(), Value::from(checkout.id.clone()));
            }
            if !card && let Some(account) = &checkout.account {
                out.insert("merchantAccountId".into(), Value::from(account.clone()));
            }
            return Ok(Value::Object(out));
        }
        let account_ok = card || checkout.account.as_deref() == args.text("merchantAccountId");
        let pin_ok = pin.as_ref().is_some_and(|pin| pin.card == card && pin.id == reviewed_id);
        if !supported || !checkout.submitter_is_top() || !json::truthy(args.at("expectedOrder")) || !account_ok || !pin_ok {
            return Err(Fault::Failed);
        }
        if let Some(purchase) = purchase {
            self.state.lock().used_purchases.insert(purchase.to_owned());
        }
        // A refusal before the next write must not unlock a prior protected fill.
        let cell = Arc::new(LockCell {
            tab_id: tab.id,
            origin: origin.clone(),
            action: action.name().to_owned(),
            active: AtomicBool::new(repeat),
            order: Mutex::new(None),
            purchase: purchase.map(str::to_owned),
        });
        self.state.lock().lock = Some((cdp.clone(), cell.clone()));
        let fill = FillArgs {
            expected_amount: safe_integer(args.at("expectedAmount")).unwrap_or(0),
            submit: args.at("submit") == &Value::Bool(true),
            card: secret_card.as_ref(),
            token: secret_token.as_ref(),
        };
        let result = checkout.fill(&fill, &cell).await?;
        Ok(match (tab_id, result) {
            (Some(original), mut result) if original as u64 != tab.id => {
                if let Some(map) = result.as_object_mut() {
                    map.insert("tabId".into(), Value::from(tab.id));
                }
                result
            }
            (_, result) => result,
        })
    }

    fn setup<'a>(&'a self, args: &'a Value, origin: &'a str, card: bool, saved_review: bool, frame_version: Option<u64>, _tab: &Arc<Tab>) -> Setup<'a> {
        Setup {
            origin,
            card,
            saved_card_review: saved_review,
            wallet_flag: args.at("wallet") == &Value::Bool(true),
            phase: args.text("phase"),
            expected_order: args.get("expectedOrder"),
            expected_amount: args.get("expectedAmount"),
            currency: args.get("currency"),
            claimed_order: args.get("claimedOrder"),
            fixture_origin: self.fixture_origin.as_deref(),
            frame_version,
        }
    }

    /// The frames of the checkout the tab showed, remembered with the loader of each, so that a navigation inside one invalidates the review.
    fn note_history(&self, tab: &Tab, frame_id: &str) {
        let mut state = self.state.lock();
        if state.inspections.get(&tab.id).is_some_and(|pin| pin.frame_ids.contains(frame_id)) {
            *state.frame_versions.entry(tab.id).or_insert(0) += 1;
        }
    }
}

fn is_card_field(key: &str) -> bool {
    matches!(key, "number" | "expiry" | "expMonth" | "expYear" | "cvc")
}

/// What a failed call says: the code, and the sentence the person is told. Never anything the page or the credential held.
fn coded(code: &str) -> Error {
    Error::coded(code, bk_payments::help::checkout_help(Some(code)))
}

impl Payments for NativePayments {
    fn locked(&self) -> bool {
        self.is_locked()
    }

    fn busy(&self) -> bool {
        self.is_busy()
    }

    fn redacted_tabs(&self) -> Value {
        let Some(engine) = self.engine.upgrade() else { return json!({"browser": "native", "kind": "native", "tabs": []}) };
        let lock = engine.cdp().ok().and_then(|cdp| self.lock(&cdp));
        let tabs: Vec<Value> = lock
            .filter(|lock| engine.tab(lock.tab_id).is_some())
            .map(|lock| json!({"id": lock.tab_id, "title": "Protected checkout", "url": lock.origin, "paymentLocked": true}))
            .into_iter()
            .collect();
        json!({"browser": "native", "kind": "native", "tabs": tabs})
    }

    fn assert_available(&self) -> Result<(), Error> {
        if self.is_busy() || self.is_locked() {
            return Err(Error::new(LOCKED));
        }
        Ok(())
    }

    fn note_frame_history(&self, tab: &Tab, frame_id: &str) {
        self.note_history(tab, frame_id);
    }

    fn mark_scripted(&self, tab: &Tab) -> Arc<ScriptHooks> {
        let engine = self.engine.upgrade();
        let mut state = self.state.lock();
        state.next_epoch += 1;
        let epoch = state.next_epoch;
        if let Some(cdp) = engine.and_then(|engine| engine.cdp().ok()) {
            state.epoch = Some((cdp, epoch));
        }
        state.hooks.entry(tab.id).or_default().clone()
    }
}
