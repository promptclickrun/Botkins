//! The browser's part of what the payment machine asks of the host: the connected browsers and their tabs, reading and filling a checkout,
//! parking a tab for the person, and the Shop checkout of a page the person's browser shows.
//!
//! The machine's [`Env`] and [`Host`] stay the host's own. [`WithBrowser`] and [`ShopHost`] wrap them, and [`MerchantBrowser`] wraps what the
//! merchant tools ask ([`MerchantEnv`]); they answer the browser's questions from the router and the working tab, and hand everything else to
//! what they wrap. A card and a token travel in the payload that is handed over, and are wiped from it once the browser has had it.

use std::{path::PathBuf, sync::Arc, time::Duration};

use bk_base::{Error, Json, Value, json::json};
use bk_browser::{
    router::{BrowserRouter, Context},
    secure::SecureError,
    working::{Owner, WorkingTab},
};
use bk_core::{Checkouts, Turn as CoreTurn, Vault, Workspace};
use bk_payments::{
    agent_env::{Browsed, CardStore, Device, Env, Fail, Seller, ShopSeller, Tab, Turn},
    feature::{Bridge, PaymentsFeature},
    host::{Fut, Host},
    merchant::{Browser, MerchantEnv, Opened},
};
use bk_state::{Chat, State};
use tokio_util::sync::CancellationToken;

use crate::{
    checkout::wipe,
    handoff::{Policy, Request, offer_checkout_handoff},
};

/// What a failed secure call says to the machine: the sentence, the code the checkout gave it, and whether the tab stayed protected.
fn failure(error: SecureError, native: bool) -> Fail {
    let SecureError { message, secure_code, secret_tab_protected, .. } = error;
    if native {
        Fail { message, code: secure_code, secret_tab_protected, secure_code: None }
    } else {
        Fail { message, code: None, secret_tab_protected, secure_code }
    }
}

async fn within<T>(deadline: Option<Duration>, cancel: &CancellationToken, work: impl Future<Output = T>) -> Option<T> {
    match deadline {
        Some(limit) => match tokio::time::timeout(limit, work).await {
            Ok(done) => Some(done),
            Err(_) => {
                cancel.cancel();
                None
            }
        },
        None => Some(work.await),
    }
}

/// The tabs of a `browser_tabs` answer.
fn tabs_of(answer: &Value) -> Vec<Tab> {
    answer
        .list("tabs")
        .iter()
        .filter_map(|tab| Some(Tab { id: tab.at("id").as_i64()?, url: tab.text("url").unwrap_or("").to_owned(), payment_locked: tab.yes("paymentLocked") }))
        .collect()
}

/// The payments' [`Env`] with the browser's questions answered by the built-in browser and its router.
pub struct WithBrowser {
    inner: Arc<dyn Env>,
    router: Arc<BrowserRouter>,
    working: Arc<WorkingTab>,
    policy: Arc<dyn Policy>,
}

impl WithBrowser {
    /// `inner` answers everything that is not about the browser. `policy` says whether the side pane may be shown.
    pub fn new(inner: Arc<dyn Env>, router: Arc<BrowserRouter>, working: Arc<WorkingTab>, policy: Arc<dyn Policy>) -> Arc<Self> {
        Arc::new(Self { inner, router, working, policy })
    }

    fn context(cancel: &CancellationToken) -> Context {
        Context { cancel: Some(cancel.clone()), ..Context::default() }
    }

    async fn secure(
        &self,
        device: &str,
        cancel: &CancellationToken,
        deadline: Option<Duration>,
        call: Secure,
        mut payload: Value,
        purchase: Option<&str>,
    ) -> Browsed {
        let id = Value::from(device);
        let context = Context { purchase: purchase.map(str::to_owned), ..Self::context(cancel) };
        let native = device == "native";
        let done = within(deadline, cancel, async {
            match call {
                Secure::Inspect => self.router.payment_inspect(&id, &payload, &context).await,
                Secure::Card => self.router.payment_card_fill(&id, &payload, &context).await,
                Secure::Token => self.router.payment_lpt_fill(&id, &payload, &context).await,
            }
        })
        .await;
        wipe(&mut payload);
        match done {
            Some(done) => done.map_err(|error| failure(error, native)),
            None => Err(Fail::new("The browser didn't answer in time.")),
        }
    }
}

#[derive(Clone, Copy)]
enum Secure {
    Inspect,
    Card,
    Token,
}

impl Env for WithBrowser {
    fn check_turn(&self, turn: &Turn) -> Result<(), Fail> {
        self.inner.check_turn(turn)
    }
    fn owner_turn(&self, turn: &Turn) -> bool {
        self.inner.owner_turn(turn)
    }
    fn turn_stopped(&self, turn: &Turn) -> bool {
        self.inner.turn_stopped(turn)
    }
    fn active_fork(&self, chat_id: &str) -> Option<String> {
        self.inner.active_fork(chat_id)
    }
    fn payments_allowed(&self, turn: &Turn) -> bool {
        self.inner.payments_allowed(turn)
    }
    fn bot_name(&self, bot_id: &str) -> String {
        self.inner.bot_name(bot_id)
    }
    fn shared_chat(&self, turn: &Turn) -> bool {
        self.inner.shared_chat(turn)
    }
    fn owner_only_chat(&self, turn: &Turn) -> bool {
        self.inner.owner_only_chat(turn)
    }
    fn principal_name(&self, principal_id: &str, bot_id: &str) -> Option<String> {
        self.inner.principal_name(principal_id, bot_id)
    }
    fn plan_chat_visible(&self, chat_id: &str, bot_id: &str, fork_id: &str) -> bool {
        self.inner.plan_chat_visible(chat_id, bot_id, fork_id)
    }
    fn bot_present(&self, bot_id: &str) -> bool {
        self.inner.bot_present(bot_id)
    }
    fn chat_busy(&self, chat_id: &str) -> bool {
        self.inner.chat_busy(chat_id)
    }
    fn post_line(&self, chat_id: &str, bot_id: &str, text: &str) {
        self.inner.post_line(chat_id, bot_id, text);
    }
    fn can_show_browser(&self) -> bool {
        self.inner.can_show_browser()
    }
    fn dir(&self) -> Option<PathBuf> {
        self.inner.dir()
    }
    fn post_review(&self, turn: &Turn, messages: Vec<Value>) {
        self.inner.post_review(turn, messages);
    }
    fn remember_secrets(&self, secrets: &[String], ttl_ms: i64) {
        self.inner.remember_secrets(secrets, ttl_ms);
    }
    fn scrub_recent(&self, text: &str) -> String {
        self.inner.scrub_recent(text)
    }
    fn card_store(&self) -> Option<Arc<dyn CardStore>> {
        self.inner.card_store()
    }

    /// The browsers that are connected: the paired extensions and the built-in Chromium (`browserTools.devices()`).
    fn devices(&self) -> Vec<Device> {
        self.router
            .devices(false, false)
            .iter()
            .map(|device| Device {
                id: device.text("id").unwrap_or("").to_owned(),
                name: device.text("name").map(str::to_owned),
                profile: device.text("profile").map(str::to_owned),
                connected: device.yes("connected"),
                enabled: !device.at("enabled").is_boolean() || device.yes("enabled"),
                native: device.text("kind") == Some("native"),
            })
            .collect()
    }

    /// `browserTools.call("browser_tabs", { browser })`.
    fn tabs<'a>(&'a self, device: &'a str) -> Fut<'a, Result<Vec<Tab>, Error>> {
        Box::pin(async move {
            let answer = self.router.call("browser_tabs", &json!({"browser": device}), &Context::default()).await?;
            Ok(tabs_of(&answer))
        })
    }

    fn can_inspect(&self) -> bool {
        true
    }

    fn inspect<'a>(
        &'a self,
        device: &'a str,
        params: Value,
        purchase: Option<&'a str>,
        cancel: &'a CancellationToken,
        deadline: Option<Duration>,
    ) -> Fut<'a, Browsed> {
        Box::pin(self.secure(device, cancel, deadline, Secure::Inspect, params, purchase))
    }

    fn fill_card<'a>(&'a self, device: &'a str, payload: Value, purchase: Option<&'a str>, cancel: &'a CancellationToken) -> Fut<'a, Browsed> {
        Box::pin(self.secure(device, cancel, None, Secure::Card, payload, purchase))
    }

    fn fill_token<'a>(&'a self, device: &'a str, payload: Value, purchase: Option<&'a str>, cancel: &'a CancellationToken) -> Fut<'a, Browsed> {
        Box::pin(self.secure(device, cancel, None, Secure::Token, payload, purchase))
    }

    fn fill_profile<'a>(&'a self, params: Value, cancel: &'a CancellationToken, deadline: Duration) -> Option<Fut<'a, Browsed>> {
        Some(Box::pin(async move {
            let context = Self::context(cancel);
            let done = within(Some(deadline), cancel, self.router.payment_profile_fill(&Value::from("native"), &params, &context)).await;
            match done {
                Some(done) => done.map_err(Fail::from),
                None => Err(Fail::new("The browser didn't answer in time.")),
            }
        }))
    }

    /// The Screen shows the checkout tab only while it is still the working tab; the side pane itself is the host's.
    fn show_browser(&self, turn: &Turn, device: &str, tab: Option<i64>) -> Result<(), Fail> {
        let here = self.working.target_of().is_some_and(|(browser, id)| browser == device && tab.is_some_and(|tab| u64::try_from(tab) == Ok(id)));
        if !here || self.working.check_source().is_err() {
            return Err(Fail::new("The checkout is no longer the working tab. Return to that tab before opening this view."));
        }
        self.inner.show_browser(turn, device, tab)
    }

    fn tab_paused(&self) -> bool {
        self.working.is_paused()
    }

    fn open_review<'a>(&'a self, url: &'a str, notify: Box<dyn Fn() + Send + Sync>) -> Fut<'a, Result<(), Error>> {
        self.inner.open_review(url, notify)
    }

    fn offer_handoff<'a>(&'a self, turn: &'a Turn, tab: Option<i64>, code: Option<&'a str>) -> Fut<'a, Option<Value>> {
        Box::pin(async move {
            offer_checkout_handoff(Request { env: self.inner.as_ref(), policy: self.policy.as_ref(), working: &self.working, turn, tab, code }).await
        })
    }

    fn handoff_offer(&self) -> Option<(String, String, String, String)> {
        self.working.checkout().map(|offer| (offer.id, offer.bot_id, offer.chat_id, offer.fork_id.unwrap_or_default()))
    }

    fn release_handoff<'a>(&'a self, id: &'a str) -> Fut<'a, bool> {
        Box::pin(self.working.release_checkout(id))
    }

    fn bind_seller(&self, merchant: &str, turn: &Turn, receipt_only: bool) -> Result<Arc<dyn Seller>, Error> {
        self.inner.bind_seller(merchant, turn, receipt_only)
    }
    fn bind_shop(&self, merchant: &str, turn: &Turn) -> Result<Arc<dyn ShopSeller>, Error> {
        self.inner.bind_shop(merchant, turn)
    }
}

/// The payments' [`Host`] with the Shop checkout of a browser tab answered by the built-in browser.
pub struct ShopHost {
    inner: Arc<dyn Host>,
    router: Arc<BrowserRouter>,
}

impl ShopHost {
    pub fn new(inner: Arc<dyn Host>, router: Arc<BrowserRouter>) -> Arc<Self> {
        Arc::new(Self { inner, router })
    }
}

impl Host for ShopHost {
    fn dir(&self) -> PathBuf {
        self.inner.dir()
    }
    fn vault(&self) -> Arc<dyn Vault> {
        self.inner.vault()
    }
    fn changed(&self) {
        self.inner.changed();
    }
    fn tell_owner_chat(&self, chat_id: &str, bot_id: &str, owner: &str, text: &str) -> bool {
        self.inner.tell_owner_chat(chat_id, bot_id, owner, text)
    }
    fn vault_ids(&self, owner: &str) -> Vec<String> {
        self.inner.vault_ids(owner)
    }

    /// `paymentShopCheckout("native", { tabId, origin, operation, args: {}, expected })`.
    fn shop_checkout<'a>(
        &'a self,
        tab_id: &'a Value,
        origin: &'a str,
        operation: &'a str,
        expected: Option<&'a Value>,
        deadline: Option<Duration>,
    ) -> Fut<'a, bk_base::Result<Value>> {
        Box::pin(async move {
            let mut payload = json!({"tabId": tab_id, "origin": origin, "operation": operation, "args": {}});
            if let Some(expected) = expected {
                payload["expected"] = expected.clone();
            }
            let cancel = CancellationToken::new();
            let context = Context { cancel: Some(cancel.clone()), ..Context::default() };
            within(deadline, &cancel, self.router.payment_shop_checkout(&Value::from("native"), &payload, &context))
                .await
                .unwrap_or_else(|| Err(Error::new("The browser didn't answer in time.")))
        })
    }
}

/// The offer of a checkout the working tab holds and what a new instruction does to it. The turn, member and owner-only questions are the
/// host's own.
pub struct BrowserBridge {
    inner: Arc<dyn Bridge>,
    working: Arc<WorkingTab>,
}

impl BrowserBridge {
    pub fn new(inner: Arc<dyn Bridge>, working: Arc<WorkingTab>) -> Arc<Self> {
        Arc::new(Self { inner, working })
    }
}

impl Bridge for BrowserBridge {
    fn turn_of(&self, ws: &Arc<Workspace>, turn: &Arc<CoreTurn>) -> Turn {
        self.inner.turn_of(ws, turn)
    }
    fn member(&self, ws: &Arc<Workspace>, turn: &Arc<CoreTurn>) -> bool {
        self.inner.member(ws, turn)
    }
    fn owner_only(&self, state: &State, chat: &Chat) -> bool {
        self.inner.owner_only(state, chat)
    }
    /// `workingTab.checkout`.
    fn offer(&self) -> Option<(String, String, String, String)> {
        self.working.checkout().map(|offer| (offer.id, offer.bot_id, offer.chat_id, offer.fork_id.unwrap_or_default()))
    }
    /// `workingTab.dismissCheckout(chat)`: takes back the offer of this chat that nobody claimed.
    fn dismiss(&self, _ws: &Arc<Workspace>, chat: &str) {
        let (working, chat) = (self.working.clone(), chat.to_owned());
        let fork = working.checkout().and_then(|offer| offer.fork_id);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                working.dismiss_checkout(&chat, fork.as_deref()).await;
            });
        }
    }
}

/// The payments feature as the part of the host that decides what a new instruction does to an offer to pay.
pub fn checkouts(feature: Arc<PaymentsFeature>) -> Arc<dyn Checkouts> {
    feature
}

/// The merchant tools' [`MerchantEnv`] with the handoff of a checkout to the person's browser (`continueCheckout`): the browsers, a tab
/// opened in one, and the working tab pointed at it.
pub struct MerchantBrowser {
    inner: Arc<dyn MerchantEnv>,
    router: Arc<BrowserRouter>,
    working: Arc<WorkingTab>,
}

impl MerchantBrowser {
    pub fn new(inner: Arc<dyn MerchantEnv>, router: Arc<BrowserRouter>, working: Arc<WorkingTab>) -> Arc<Self> {
        Arc::new(Self { inner, router, working })
    }

    async fn call(&self, turn: &Turn, name: &str, args: Value, cancel: &CancellationToken) -> Result<Value, Error> {
        let context = Context { cancel: Some(cancel.clone()), bot_id: Some(turn.bot_id.clone()), chat_id: Some(turn.chat_id.clone()), ..Context::default() };
        self.router.call(name, &args, &context).await
    }
}

impl MerchantEnv for MerchantBrowser {
    fn private_owner(&self, turn: &Turn) -> bool {
        self.inner.private_owner(turn)
    }
    fn turn_live(&self, turn: &Turn) -> bool {
        self.inner.turn_live(turn)
    }
    fn allowed(&self, turn: &Turn, tool: &str, family: &str) -> bool {
        self.inner.allowed(turn, tool, family)
    }
    fn remember_secrets(&self, secrets: &[String], ttl_ms: i64) {
        self.inner.remember_secrets(secrets, ttl_ms);
    }
    fn browser_ready(&self) -> bool {
        true
    }
    fn working_tab(&self) -> bool {
        true
    }

    fn browsers<'a>(&'a self, turn: &'a Turn, cancel: &'a CancellationToken) -> Fut<'a, Result<Vec<Browser>, Error>> {
        Box::pin(async move {
            let answer = self.call(turn, "browser_list", json!({}), cancel).await?;
            Ok(answer
                .list("browsers")
                .iter()
                .map(|found| Browser {
                    id: found.text("id").unwrap_or_default().to_owned(),
                    name: found.text("name").map(str::to_owned),
                    connected: found.truthy("connected"),
                    enabled: found.at("enabled") != &Value::Bool(false),
                    visible: found.at("visible") != &Value::Bool(false),
                    headless: found.truthy("headless"),
                })
                .collect())
        })
    }

    fn open<'a>(&'a self, turn: &'a Turn, device: &'a str, url: &'a str, cancel: &'a CancellationToken) -> Fut<'a, Result<Opened, Error>> {
        Box::pin(async move {
            let args = json!({"browser": device, "url": url, "active": true, "snapshot": false});
            let opened = self.call(turn, "browser_open", args, cancel).await?;
            let id = if opened.at("tabId").is_null() { opened.at("id") } else { opened.at("tabId") };
            Ok(Opened { tab_id: id.as_i64(), url: opened.text("url").unwrap_or_default().to_owned() })
        })
    }

    fn tabs<'a>(&'a self, turn: &'a Turn, device: &'a str, cancel: &'a CancellationToken) -> Fut<'a, Result<Vec<Tab>, Error>> {
        Box::pin(async move {
            let answer = self.call(turn, "browser_tabs", json!({"browser": device}), cancel).await?;
            Ok(tabs_of(&answer))
        })
    }

    fn target_tab(&self, turn: &Turn, device: &str, tab_id: i64, name: Option<&str>) {
        let fork_id = Some(turn.fork_id.clone()).filter(|fork| !fork.is_empty());
        let owner = Owner { bot_id: turn.bot_id.clone(), chat_id: turn.chat_id.clone(), fork_id };
        self.working.target(device, u64::try_from(tab_id).ok(), name, Some(owner));
    }
}
