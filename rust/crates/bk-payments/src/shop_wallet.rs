//! The person's Shop wallet: spending permissions for a shop, and the orders placed under them
//! (`ShopWallet` of `shop-wallet.mjs`).
//!
//! The ledger writes an attempt down before anything is sent, a lost reply is never a reason to send
//! again, and an order counts only when Shop shows the same checkout, the same total and the same
//! items as the person approved.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, uuid};
use parking_lot::Mutex;
use tokio::sync::{Mutex as Gate, Notify};
use url::Url;

use crate::{
    host::Host,
    ledger::{ShopLedger, money, shop_host},
    money::is_supported_currency,
    quote::{Expected, Quote, confirm_shop_order, finished_status, matching, period_code, shop_quote, valid_intent},
    shop_client::ShopService,
    util::{digest, safe_int},
};

const REVIEW: &str = "Review this order in the merchant checkout.";

fn check(ok: bool, message: &str) -> Result<()> {
    if ok { Ok(()) } else { Err(Error::new(message)) }
}

fn receipt_id(id: &str) -> String {
    format!("shop-receipt-{id}")
}

/// Whom an order is for.
pub struct Who<'a> {
    pub chat_id: &'a str,
    pub bot_id: &'a str,
    pub active_fork: Option<&'a str>,
}

/// What `complete` tells the person's screen as it goes.
pub struct Steps<'a> {
    /// Asked before the order is placed: it refuses when the review is no longer live.
    pub active: &'a (dyn Fn() -> Result<()> + Send + Sync),
    /// The request is about to leave.
    pub dispatch: &'a (dyn Fn() + Send + Sync),
    /// Shop wants the person to finish in its own page.
    pub escalate: &'a (dyn Fn(Option<&str>) + Send + Sync),
}

/// The Shop wallet of one workspace.
pub struct ShopWallet {
    host: Arc<dyn Host>,
    pub(crate) client: Arc<dyn ShopService>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    ledger: Mutex<Option<Arc<ShopLedger>>>,
    epoch: AtomicU64,
    closed: AtomicBool,
    checking: Mutex<HashMap<String, Arc<Gate<()>>>>,
    scanning: AtomicBool,
    wake: Arc<Notify>,
    started: AtomicBool,
}

impl ShopWallet {
    pub fn new(host: Arc<dyn Host>, client: Arc<dyn ShopService>, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self {
            host,
            client,
            now,
            ledger: Mutex::new(None),
            epoch: AtomicU64::new(0),
            closed: AtomicBool::new(false),
            checking: Mutex::new(HashMap::new()),
            scanning: AtomicBool::new(false),
            wake: Arc::new(Notify::new()),
            started: AtomicBool::new(false),
        }
    }

    /// The ledger, opened when it is first needed.
    pub fn ledger(&self) -> Result<Arc<ShopLedger>> {
        let mut held = self.ledger.lock();
        if let Some(ledger) = held.as_ref() {
            return Ok(ledger.clone());
        }
        let ledger = Arc::new(ShopLedger::open(&self.host.dir(), self.now.clone())?);
        *held = Some(ledger.clone());
        Ok(ledger)
    }

    fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub(crate) fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    fn bump(&self) -> u64 {
        self.epoch.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Starts looking at the attempts whose result is not known: now, and then at the time each is
    /// due. There is no timer while there is nothing to look at.
    pub fn recover(self: &Arc<Self>) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let wallet = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                let Some(this) = wallet.upgrade() else { return };
                if this.closed() {
                    return;
                }
                this.scan().await;
                let due = this.ledger().ok().and_then(|ledger| ledger.next_due().ok().flatten());
                let wait = due.map(|at| if at > (this.now)() { Duration::from_millis((at - (this.now)()) as u64) } else { Duration::from_secs(60) });
                let wake = this.wake.clone();
                drop(this);
                match wait {
                    Some(wait) => {
                        tokio::select! { () = tokio::time::sleep(wait) => {}, () = wake.notified() => {} }
                    }
                    None => wake.notified().await,
                }
            }
        });
    }

    /// Lets go of everything: later work does nothing.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.bump();
        self.client.close();
        self.wake.notify_one();
        self.ledger.lock().take();
    }

    /// Looks at the attempts that are due, one after the other.
    pub async fn scan(&self) {
        if self.closed() || self.host.vault().is_locked() || self.scanning.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(ledger) = self.ledger() {
            for row in ledger.due().unwrap_or_default() {
                if self.closed() {
                    break;
                }
                let id = row.text("id").unwrap_or("").to_owned();
                if self.verify_scheduled(&id).await.is_err() && !self.closed() {
                    let _ = ledger.checked(&id);
                }
            }
        }
        self.scanning.store(false, Ordering::SeqCst);
    }

    /// What the Wallet screen shows of Shop.
    pub async fn status(&self) -> Result<Value> {
        let standing = self.client.status().await;
        let mut state = match &standing {
            Ok(standing) => standing.to_value(),
            Err(_) => {
                json!({"connected": false, "canConnect": false, "canPay": false, "canGrant": false, "notice": "Shop is unavailable. Use the built-in browser."})
            }
        };
        let (connected, can_pay) = (state.yes("connected"), state.yes("canPay"));
        let can_grant = state.yes("canGrant") && can_pay;
        state.put("canGrant", can_grant);
        let ledger = self.ledger()?;
        let mut permissions = Vec::new();
        for grant in ledger.grants()? {
            let mut shown = grant.clone();
            shown.put("active", grant.yes("active") && connected && can_pay);
            permissions.push(ledger.balance(&shown)?);
        }
        state.put("permissions", permissions);
        state.put("orders", ledger.list()?);
        Ok(state)
    }

    /// Makes each permission here agree with Shop's account.
    pub async fn sync(&self) -> Result<()> {
        let epoch = self.epoch();
        let ledger = self.ledger()?;
        let grants = ledger.grants()?;
        let account = self.client.call("get_account", json!({}), None).await?;
        check(self.epoch() == epoch && !self.closed(), REVIEW)?;
        for grant in grants {
            let found: Vec<&Value> = account.list("spend_permissions").iter().filter(|permission| matching(&grant, permission)).collect();
            let one = (found.len() == 1).then(|| found[0].clone());
            let available = one.as_ref().and_then(|permission| {
                crate::util::first(&[permission.get("remaining_allowance"), permission.get("remaining"), permission.get("remaining_amount")]).cloned()
            });
            let instruments = one.as_ref().map(|permission| permission.list("instrument_ids").to_vec()).unwrap_or_default();
            let mut saved = grant.clone();
            saved.put("active", one.is_some());
            if let Some(id) = one.as_ref().and_then(|permission| permission.get("id")).filter(|id| !id.is_null()).or_else(|| grant.get("providerId")) {
                saved.put("providerId", id.clone());
            } else {
                saved.drop_field("providerId");
            }
            match available.as_ref().and_then(safe_int) {
                Some(left) => saved.put("available", left.max(0)),
                None => saved.drop_field("available"),
            }
            let card = if instruments.is_empty() {
                account.get("preferred_instrument_id").cloned()
            } else if instruments.len() == 1 {
                Some(instruments[0].clone())
            } else {
                None
            };
            match card {
                Some(card) => saved.put("cardId", card),
                None => saved.drop_field("cardId"),
            }
            ledger.save_grant(&saved)?;
        }
        Ok(())
    }

    /// One thing the person did on the Wallet screen.
    pub async fn action(&self, action: &Value) -> Result<Value> {
        check(action.is_object(), REVIEW)?;
        let mut extra = Map::new();
        let ledger = self.ledger()?;
        match action.text("action") {
            Some("connect") => {
                let started = self.client.connect().await?;
                extra = started.as_object().cloned().unwrap_or_default();
                self.bump();
                ledger.clear_grants()?;
            }
            Some("disconnect") => {
                self.bump();
                ledger.clear_grants()?;
                self.client.disconnect().await?;
            }
            Some("refresh") => {
                if self.client.status().await?.connected {
                    self.sync().await?;
                }
            }
            Some("verify") => {
                // The ledger's query can bind text, a number or null; nothing, a flag, a list or an object is its own failure.
                if !matches!(action.get("id"), Some(Value::String(_) | Value::Number(_) | Value::Null)) {
                    return Err(Error::system("The order could not be looked up."));
                }
                self.verify(action.text("id").unwrap_or("")).await?
            }
            Some("revoke") => {
                let found = ledger.grants()?.into_iter().find(|grant| grant.text("id") == action.text("id") && action.has("id"));
                let Some(grant) = found else { return Err(Error::new(REVIEW)) };
                self.bump();
                ledger.forget(grant.text("shop").unwrap_or(""))?;
                extra.put("notice", "Stopped on this computer. Remove the permission in Shop to revoke it there.");
            }
            Some("grant") => extra = self.grant(action).await?,
            _ => return Err(Error::new("Choose a Wallet action.")),
        }
        self.host.changed();
        let mut out = self.status().await?;
        for (key, value) in extra {
            out.put(&key, value);
        }
        Ok(out)
    }

    async fn grant(&self, action: &Value) -> Result<Map> {
        let (shop, currency, per_order, limit, period, intent) =
            (action.at("shop"), action.at("currency"), action.at("perOrder"), action.at("limit"), action.at("period"), action.at("intent"));
        let period_ok = matches!(period.as_str(), Some("week" | "month" | "total"));
        let per = safe_int(per_order);
        check(
            shop_host(shop)
                && currency.as_str().is_some_and(is_supported_currency)
                && money(limit)
                && money(per_order)
                && per.zip(safe_int(limit)).is_some_and(|(per, limit)| per <= limit)
                && period_ok,
            "Check the store, currency and limits.",
        )?;
        check(valid_intent(intent), "Describe the intended purchases in 100 to 500 characters, without personal details or links.")?;
        let epoch = self.bump();
        let caps = self.client.status().await?;
        check(caps.can_pay && caps.can_grant && caps.connected && epoch == self.epoch(), REVIEW)?;
        self.sync().await?;
        check(epoch == self.epoch(), REVIEW)?;
        let mut permission = Map::new();
        permission.put("currency", currency.clone());
        permission.put("approval_limit", limit.clone());
        permission.put("per_purchase_limit", per_order.clone());
        if let Some(code) = period_code(period.as_str().unwrap_or("")) {
            permission.put("period", json!({"interval": code}));
        }
        permission.put("shops", json!([shop.clone()]));
        permission.put("context", json!({"intent": intent.clone()}));
        let response = self.client.call("create_spend_permission", json!({"spend_permission": Value::Object(permission)}), None).await?;
        check(epoch == self.epoch() && response.text("status") == Some("pending"), REVIEW)?;
        let url = response.text("continue_url").and_then(|text| Url::parse(text).ok()).ok_or_else(|| Error::coded("ERR_INVALID_URL", "Invalid URL"))?;
        check(
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_none()
                && matches!(url.host_str(), Some("shop.app" | "shop.com" | "pay.shopify.com")),
            REVIEW,
        )?;
        let mut grant = Map::new();
        grant.put("id", uuid());
        grant.put("shop", shop.clone());
        grant.put("currency", currency.clone());
        grant.put("limit", limit.clone());
        grant.put("perOrder", per_order.clone());
        grant.put("period", period.clone());
        grant.put("active", false);
        if let Some(id) = response.get("id") {
            grant.put("providerId", id.clone());
        }
        self.ledger()?.save_grant(&Value::Object(grant))?;
        let mut extra = Map::new();
        extra.put("approvalUrl", response.at("continue_url").clone());
        extra.put("notice", "Approve in Shop, then refresh Wallet.");
        Ok(extra)
    }

    /// The permission of a shop that has room for this amount, after asking Shop what it allows.
    pub async fn permission(&self, shop: &str, currency: &str, amount: i64) -> Result<Option<Value>> {
        let ledger = self.ledger()?;
        if !ledger.grants()?.iter().any(|grant| grant.text("shop") == Some(shop)) {
            return Ok(None);
        }
        self.sync().await?;
        let Some(grant) =
            ledger.grants()?.into_iter().find(|grant| grant.text("shop") == Some(shop) && grant.yes("active") && grant.text("currency") == Some(currency))
        else {
            return Ok(None);
        };
        let room = grant.whole("perOrder").unwrap_or(0) >= amount && ledger.balance(&grant)?.whole("remaining").unwrap_or(0) >= amount;
        Ok(room.then_some(grant))
    }

    /// Reads the checkout, from the page the person's browser shows or from Shop.
    pub async fn read(&self, source: &Value, deadline: Option<Duration>) -> Result<Value> {
        match source.get("tabId").filter(|tab| json::truthy(tab)) {
            Some(tab) => self.host.shop_checkout(tab, source.text("origin").unwrap_or(""), "get_checkout", None, deadline).await,
            None => self.client.call("get_checkout", json!({"shop": source.at("shop").clone(), "id": source.at("id").clone()}), deadline).await,
        }
    }

    /// Pays for an approved checkout. The attempt is written down and its binding is kept in the
    /// vault before the request leaves, and what comes back is only believed when it is the order
    /// that was approved.
    pub async fn complete(&self, source: &Value, quote: &Quote, key: &str, who: &Who<'_>, steps: &Steps<'_>) -> Result<Value> {
        let started = Instant::now();
        let left = || Duration::from_millis(35_000).saturating_sub(started.elapsed());
        let epoch = self.epoch();
        let permission = if json::truthy(source.at("permission")) {
            self.permission(source.text("shop").unwrap_or(""), &quote.expected.currency, quote.expected.amount).await?
        } else {
            None
        };
        check(
            !json::truthy(source.at("permission")) || permission.as_ref().and_then(|grant| grant.get("id")) == source.get("permission"),
            "The store allowance changed. Review the order in Shop.",
        )?;
        let current = shop_quote(&self.read(source, Some(left())).await?, source, (self.now)())?;
        check(epoch == self.epoch() && current.fingerprint == quote.fingerprint, "Checkout changed. Review the new total.")?;
        let chosen = match &permission {
            Some(grant) => current.offered.iter().find(|instrument| instrument.get("id") == grant.get("cardId")),
            None => quote.cards.iter().position(|card| card.text("key") == Some(key)).and_then(|index| current.offered.get(index)),
        };
        let chosen = chosen.filter(|instrument| permission.is_none() || instrument.text("handler_id") == Some("shop_pay")).cloned();
        check(chosen.is_some(), REVIEW)?;
        let vault = self.host.vault();
        check(!vault.is_locked(), "Unlock Wallet before placing this order.")?;
        (steps.active)()?;
        let owner = digest(&json!([who.chat_id, who.bot_id, who.active_fork]));
        let ledger = self.ledger()?;
        let checkout = digest(&Value::from(quote.expected.id.split('?').next().unwrap_or("")));
        let id = ledger.reserve(
            &json!({"checkout": checkout, "owner": owner, "shop": source.at("shop").clone(), "amount": quote.expected.amount, "currency": quote.expected.currency}),
            source.text("permission").filter(|_| json::truthy(source.at("permission"))),
        )?;
        self.wake.notify_one();
        let browser = source.get("tabId").filter(|tab| json::truthy(tab)).cloned();
        let mut binding = Map::new();
        binding.put(
            "source",
            json!({"id": quote.expected.id, "shop": source.at("shop").clone(), "origin": source.at("origin").clone(), "tabId": browser.clone()}),
        );
        binding.put("expected", quote.expected.to_value());
        binding.put("chatId", who.chat_id);
        binding.put("botId", who.bot_id);
        if browser.is_none() {
            binding.put("account", digest(&Value::from(vault.get("shop-wallet-session").unwrap_or_default())));
        }
        let mut about = Map::new();
        about.put("owner", "shop-receipts");
        about.put("kind", "shop-receipt");
        about.put("label", "Shop order status");
        if vault.put(&receipt_id(&id), &bk_base::js::stringify(&Value::Object(binding)), about).is_err() {
            ledger.abandon_before_dispatch(&id)?;
            return Err(Error::new("Open Wallet before placing this order."));
        }
        (steps.dispatch)();
        // A lost response is never a reason to write twice.
        let result = match &browser {
            Some(tab) => self.host.shop_checkout(tab, source.text("origin").unwrap_or(""), "complete_checkout", Some(&current.raw), Some(left())).await,
            None => {
                let mut instrument = chosen.unwrap_or(Value::Null);
                instrument.put("selected", true);
                let mut body = Map::new();
                body.put("shop", source.at("shop").clone());
                body.put("id", quote.expected.id.clone());
                let mut checkout = Map::new();
                if let Some(context) = source.get("context") {
                    checkout.put("context", context.clone());
                }
                checkout.put("payment", json!({"instruments": [instrument]}));
                body.put("checkout", Value::Object(checkout));
                self.client.call("complete_checkout", Value::Object(body), Some(left())).await
            }
        }
        .unwrap_or(Value::Null);
        if self.closed() {
            return Ok(json!({"id": id, "status": "uncertain", "ordered": false}));
        }
        if let Some(order_id) = confirm_shop_order(&result, &quote.expected) {
            ledger.finish(&id, finished_status(&result), Some(&order_id))?;
        } else if result.text("status") == Some("requires_escalation")
            && browser.is_none()
            && result.text("id") == Some(&quote.expected.id)
            && !json::truthy(result.at("order"))
        {
            ledger.finish(&id, "declined", None)?;
            let url = [result.get("continue_url"), current.raw.get("continue_url")].into_iter().flatten().find(|url| json::truthy(url)).and_then(Value::as_str);
            (steps.escalate)(url);
        } else {
            ledger.finish(&id, "uncertain", None)?;
            self.verify(&id).await?;
        }
        self.host.changed();
        self.outcome(&id)
    }

    /// How an attempt stands now.
    pub fn outcome(&self, id: &str) -> Result<Value> {
        let row = self.ledger()?.get(id)?.ok_or_else(|| Error::new(REVIEW))?;
        let mut out = Map::new();
        out.put("id", id);
        out.put("status", row.at("status").clone());
        out.put("ordered", row.text("status") == Some("ordered"));
        if let Some(order_id) = row.text("orderId").filter(|text| !text.is_empty()) {
            out.put("orderId", order_id);
        }
        out.put("retry", false);
        Ok(Value::Object(out))
    }

    /// Asks Shop what became of an attempt. Callers that ask at the same time share one asking.
    pub async fn verify(&self, id: &str) -> Result<()> {
        self.verify_with(id, false).await
    }

    async fn verify_scheduled(&self, id: &str) -> Result<()> {
        self.verify_with(id, true).await
    }

    async fn verify_with(&self, id: &str, scheduled: bool) -> Result<()> {
        let (gate, mine) = {
            let mut checking = self.checking.lock();
            match checking.get(id) {
                Some(gate) => (gate.clone(), false),
                None => {
                    let gate = Arc::new(Gate::new(()));
                    checking.insert(id.to_owned(), gate.clone());
                    (gate, true)
                }
            }
        };
        let held = gate.lock().await;
        if !mine {
            return Ok(());
        }
        let done = self.check_receipt(id, scheduled).await;
        self.checking.lock().remove(id);
        drop(held);
        done
    }

    async fn check_receipt(&self, id: &str, scheduled: bool) -> Result<()> {
        let ledger = self.ledger()?;
        let row = ledger.get(id)?.ok_or_else(|| Error::new(REVIEW))?;
        if !["pending", "uncertain", "ordered", "partially_refunded"].contains(&row.text("status").unwrap_or("")) {
            return Ok(());
        }
        let vault = self.host.vault();
        let binding: Value = vault.get(&receipt_id(id)).and_then(|text| serde_json::from_str(&text).ok()).ok_or_else(|| Error::new(REVIEW))?;
        check(json::truthy(&binding), REVIEW)?;
        let tab = binding.at("source").get("tabId").filter(|tab| json::truthy(tab));
        if tab.is_none() {
            check(
                binding.text("account") == Some(&digest(&Value::from(vault.get("shop-wallet-session").unwrap_or_default()))),
                "Reconnect the original Shop account to verify this order.",
            )?;
        }
        let epoch = self.epoch();
        let result = self.read(binding.at("source"), Some(Duration::from_secs(12))).await.unwrap_or(Value::Null);
        if self.closed() || self.epoch() != epoch {
            return Ok(());
        }
        let expected = Expected::from_value(binding.at("expected")).ok_or_else(|| Error::new(REVIEW))?;
        if let Some(order_id) = confirm_shop_order(&result, &expected) {
            ledger.finish(id, finished_status(&result), Some(&order_id))?;
        } else if scheduled {
            ledger.checked(id)?;
        }
        let after = ledger.get(id)?.ok_or_else(|| Error::new(REVIEW))?;
        if scheduled && (after.text("status") == Some("ordered") || after.at("due").is_null()) {
            let shop = row.text("shop").unwrap_or("");
            let text = match after.text("orderId").filter(|text| !text.is_empty()) {
                Some(order_id) => format!("{shop} order {order_id}: {}.", after.text("status").unwrap_or("").replace('_', " ")),
                None => format!("No matching receipt from {shop}."),
            };
            self.host.tell_owner_chat(binding.text("chatId").unwrap_or(""), binding.text("botId").unwrap_or(""), row.text("owner").unwrap_or(""), &text);
        }
        self.host.changed();
        Ok(())
    }
}
