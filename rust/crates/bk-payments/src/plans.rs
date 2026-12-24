//! Orders the person approved once, to be sent later (`purchase-plans.mjs`).
//!
//! A plan is an immutable instruction made by the owner in the native review, not a general
//! permission to spend. Only a verified, unchanged browser cart works. The plan is used once: it is
//! taken away before the first request goes out, so a failed, interrupted or uncertain attempt must
//! be reviewed again. The checkout journal also keeps a second process out.

use std::{
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time, uuid};
use parking_lot::Mutex;
use regex::Regex;
use std::sync::LazyLock;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    host::{Fut, Host},
    journal::{Journal, Terms},
    util::{safe_int, strict_eq_opt},
};

const OWNER: &str = "wallet-order-plans";
const DAY: i64 = 86_400_000;
const RETRY: i64 = 60_000;

static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9-]{36}$").expect("a fixed pattern"));
static ZONE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(Z|[+-][0-9][0-9]:[0-9][0-9])$").expect("a fixed pattern"));

fn key(id: &str) -> String {
    format!("plan-{id}")
}

fn denied() -> Error {
    Error::new("This order is unavailable. Review the checkout again in Wallet.")
}

fn date(at: i64) -> String {
    let text = time::iso(at).replace('T', " ");
    format!("{} UTC", text.split('.').next().unwrap_or(&text))
}

/// What the chat and the bot need to be for a plan to run, asked of the workspace.
pub trait World: Send + Sync {
    /// The agent (a person's other bot or program) that may be told to buy once, by its name. None
    /// when it is not active, has no active credential or may not reach this bot.
    fn principal_name(&self, _principal_id: &str, _bot_id: &str) -> Option<String> {
        None
    }

    /// The chat is still the person's own private chat with the bot, on this fork, not archived, and
    /// the workspace is not closing.
    fn visible(&self, _chat_id: &str, _bot_id: &str, _fork_id: &str) -> bool {
        false
    }

    /// The bot is still there.
    fn bot_present(&self, _bot_id: &str) -> bool {
        false
    }

    /// A turn is running in the chat.
    fn chat_busy(&self, _chat_id: &str) -> bool {
        true
    }

    /// The bot's `payment_request` tool is allowed or deferred in the chat.
    fn may_request(&self, _bot_id: &str, _chat_id: &str) -> bool {
        false
    }

    /// The saved card: when it was last changed, or None when it is gone or the store is locked.
    fn card_updated_at(&self, _card_id: &str) -> Option<f64> {
        None
    }

    /// Adds a line from the bot to the chat, marked unread.
    fn post_line(&self, _chat_id: &str, _bot_id: &str, _text: &str) {}
}

/// What was left of a plan's run, for the one who executes it.
pub struct Run {
    /// The stored plan.
    pub plan: Value,
    pub cancel: CancellationToken,
    /// The journal of the checkout; the executor takes it.
    pub journal: Mutex<Option<Journal>>,
    /// Refuses unless the plan may still run. The executor asks it before every step.
    pub check: Arc<dyn Fn() -> Result<()> + Send + Sync>,
    /// When the run itself expires.
    pub expires_at: i64,
    /// Set by the executor the moment a payment may have gone out.
    pub dispatched: AtomicBool,
    /// Set by the executor when the merchant confirmed an order.
    pub order_id: Mutex<Option<String>>,
}

/// How an execution ended.
pub struct Executed {
    pub ordered: bool,
    /// The status of the request when the checkout ended.
    pub status: String,
}

/// The one who carries a plan out: the native checkout.
pub trait Executor: Send + Sync {
    fn execute<'a>(&'a self, run: &'a Run) -> Fut<'a, Result<Executed>>;
    /// A run ended with this status (`ordered`, `submitted`, `uncertain`, `expired` or `needs_review`).
    fn ended(&self, _run: &Run, _status: &str) {}
}

/// Who asks to run or list plans: an enrolled agent.
pub struct Caller {
    pub principal_id: String,
    /// Whether it may send to this bot (`bot.send`).
    pub authorize: Box<dyn Fn(&str) -> bool + Send + Sync>,
}

/// What a review is, when a plan is described (`describe`).
pub struct PlanState<'a> {
    pub local_card: bool,
    pub order: &'a Value,
    pub bot_id: &'a str,
    /// The chat is a group, a project's or a job's.
    pub shared_chat: bool,
    pub owner_only: bool,
}

/// What a review is, when a plan is approved (`approve`).
pub struct Approval<'a> {
    pub window: &'a Value,
    pub reviewed: bool,
    pub local_card: bool,
    pub status: &'a str,
    pub dispatched: bool,
    pub card_id: &'a str,
    /// The card is the same one the review read.
    pub card_current: bool,
    pub card_updated_at: Option<f64>,
    pub cvv: bool,
    pub handle: &'a Value,
    pub spend_request_id: &'a Value,
    pub surface_id: &'a Value,
    pub run_id: &'a Value,
    pub tab_id: &'a Value,
    pub order: &'a Value,
    pub required_card_fields: &'a Value,
    pub chat_id: &'a str,
    pub bot_id: &'a str,
    pub fork_id: &'a str,
    pub checkout_key: &'a str,
    pub terms_key: &'a str,
    pub wallet_target: Option<&'a Value>,
}

/// The plans of orders.
pub struct PurchasePlans {
    host: Arc<dyn Host>,
    world: Arc<dyn World>,
    executor: Arc<dyn Executor>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    me: Weak<Self>,
    /// Plan id and when it is due, in the order they were first set.
    jobs: Mutex<Vec<(String, i64)>>,
    active: Mutex<Vec<(String, CancellationToken)>>,
    closed: AtomicBool,
    started: AtomicBool,
    recovering: AtomicBool,
    wake: Arc<Notify>,
}

impl PurchasePlans {
    pub fn new(host: Arc<dyn Host>, world: Arc<dyn World>, executor: Arc<dyn Executor>, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            host,
            world,
            executor,
            now,
            me: me.clone(),
            jobs: Mutex::new(Vec::new()),
            active: Mutex::new(Vec::new()),
            closed: AtomicBool::new(false),
            started: AtomicBool::new(false),
            recovering: AtomicBool::new(false),
            wake: Arc::new(Notify::new()),
        })
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn set_job(&self, id: &str, due: i64) {
        let mut jobs = self.jobs.lock();
        match jobs.iter_mut().find(|(held, _)| held == id) {
            Some(slot) => slot.1 = due,
            None => jobs.push((id.to_owned(), due)),
        }
    }

    fn has_job(&self, id: &str) -> bool {
        self.jobs.lock().iter().any(|(held, _)| held == id)
    }

    /// The window a plan is allowed to run in, and the sentence the person reads before they approve.
    pub fn describe(&self, input: &Value, state: &PlanState) -> Result<Value> {
        let fields = input.as_object().ok_or_else(denied)?;
        let principal_set = input.get("principalId").is_some();
        let principal_bad = principal_set && input.text("principalId").is_none_or(|id| id.is_empty());
        if !state.local_card
            || !json::truthy(state.order.at("checkoutId"))
            || principal_bad
            || state.shared_chat
            || !state.owner_only
            || fields.keys().any(|name| !["executeAt", "expiresAt", "principalId", "maxAmount"].contains(&name.as_str()))
        {
            return Err(denied());
        }
        let now = self.now();
        let principal_id = input.text("principalId");
        let execute_at = input.get("executeAt").filter(|value| !value.is_null());
        let expires_at = input.get("expiresAt").filter(|value| !value.is_null());
        let parse = |value: &Value| value.as_str().and_then(time::parse);
        let invalid = || Error::new("Use the exact order total, a future time with time zone or one enrolled agent, and a valid expiry within 30 days.");
        let start = match execute_at {
            None => Some(now),
            Some(value) => parse(value),
        };
        let start_at = start.ok_or_else(invalid)?;
        let end = match expires_at {
            None if execute_at.is_some_and(json::truthy) => Some((start_at + 15 * 60_000).min(now + 30 * DAY)),
            None => Some(now + DAY / 2),
            Some(value) => parse(value),
        };
        let end_at = end.ok_or_else(invalid)?;
        let zoned = |value: Option<&Value>| value.is_none_or(|value| value.as_str().is_some_and(|text| ZONE.is_match(text)));
        let limit = now + if execute_at.is_some_and(json::truthy) { 30 * DAY } else { DAY / 2 };
        if safe_int(&Value::from(start_at)).is_none()
            || safe_int(&Value::from(end_at)).is_none()
            || end_at <= start_at
            || start_at < now
            || end_at > limit
            || (principal_id.is_none() && start_at <= now)
            || !zoned(execute_at)
            || !zoned(expires_at)
            || !strict_eq_opt(input.get("maxAmount"), state.order.get("amount"))
        {
            return Err(invalid());
        }
        let principal = match principal_id {
            Some(id) => Some((id, self.principal(id, state.bot_id)?)),
            None => None,
        };
        let trigger = match &principal {
            Some((id, name)) => format!("{name} ({id}) can request this exact purchase once from {}", date(start_at)),
            None => format!("Submit once at {}", date(start_at)),
        };
        let mut out = Map::new();
        out.put("start", start_at);
        out.put("end", end_at);
        if let Some((id, name)) = &principal {
            out.put("principalId", *id);
            out.put("agentName", name.clone());
        }
        out.put("notice", format!("{trigger}. Expires {}. Any order change requires a new approval.", date(end_at)));
        Ok(Value::Object(out))
    }

    fn principal(&self, id: &str, bot_id: &str) -> Result<String> {
        self.world.principal_name(id, bot_id).ok_or_else(denied)
    }

    /// The plan kept under an id.
    pub fn get(&self, id: &str) -> Option<Value> {
        if !ID.is_match(id) {
            return None;
        }
        let plan: Value = serde_json::from_str(&self.host.vault().get(&key(id))?).ok()?;
        (plan.at("version") == &json!(1) && plan.text("id") == Some(id)).then_some(plan)
    }

    fn save(&self, plan: &Value) -> Result<()> {
        let mut about = Map::new();
        about.put("owner", OWNER);
        about.put("kind", "wallet-plan");
        about.put("label", "One approved order");
        let id = plan.text("id").unwrap_or("").to_owned();
        self.host.vault().put(&key(&id), &js::stringify(plan), about)?;
        let due = if json::truthy(plan.at("principalId")) { plan.at("end") } else { plan.at("start") };
        self.set_job(&id, js::to_number(due) as i64);
        self.arm();
        Ok(())
    }

    /// Keeps the plan the person just approved and gives its id. Everything that could have changed
    /// since the review is looked at again, and a card or a cart that changed refuses.
    pub fn approve(&self, s: &Approval) -> Result<String> {
        let window = s.window;
        let end = js::to_number(window.at("end"));
        let start = js::to_number(window.at("start"));
        let now = self.now() as f64;
        let principal_id = window.text("principalId");
        if !s.reviewed
            || !json::truthy(window)
            || !s.local_card
            || s.status != "approved"
            || s.dispatched
            || !s.card_current
            || !s.card_updated_at.is_some_and(f64::is_finite)
            || end <= now
            || (principal_id.is_none() && start <= now)
        {
            return Err(denied());
        }
        if let Some(id) = principal_id
            && self.principal(id, s.bot_id)? != window.text("agentName").unwrap_or("")
        {
            return Err(denied());
        }
        let ids: Vec<String> = self.jobs.lock().iter().map(|(id, _)| id.clone()).collect();
        if ids.iter().any(|id| self.get(id).is_some_and(|held| held.text("checkoutKey") == Some(s.checkout_key))) {
            return Err(Error::new("Cancel the existing order plan before approving a replacement."));
        }
        let mut plan = window.as_object().cloned().unwrap_or_default();
        let id = uuid();
        plan.put("id", id.clone());
        plan.put("version", 1);
        for (name, value) in [("handle", s.handle), ("spendRequestId", s.spend_request_id), ("surfaceId", s.surface_id), ("runId", s.run_id)] {
            if !value.is_null() {
                plan.put(name, value.clone());
            }
        }
        plan.put("merchantName", s.order.at("merchantName").clone());
        plan.put("merchantUrl", s.order.at("origin").clone());
        if !s.tab_id.is_null() {
            plan.put("tabId", s.tab_id.clone());
        }
        plan.put("order", s.order.clone());
        plan.put("chatId", s.chat_id);
        plan.put("botId", s.bot_id);
        plan.put("forkId", s.fork_id);
        if !s.required_card_fields.is_null() {
            plan.put("requiredCardFields", s.required_card_fields.clone());
        }
        plan.put("checkoutKey", s.checkout_key);
        if let Some(target) = s.wallet_target.filter(|target| json::truthy(target)) {
            plan.put("walletTarget", target.clone());
        }
        plan.put("termsKey", s.terms_key);
        plan.put("cardId", s.card_id);
        plan.put("updatedAt", s.card_updated_at.map_or(Value::Null, |at| json!(at)));
        plan.put("cvv", s.cvv);
        self.save(&Value::Object(plan))?;
        Ok(id)
    }

    /// Finds the plans kept before this start.
    pub fn recover(&self) {
        if self.closed() {
            return;
        }
        self.recovering.store(true, Ordering::SeqCst);
        self.scan_vault();
        self.arm();
    }

    fn scan_vault(&self) -> bool {
        if self.host.vault().is_locked() {
            return false;
        }
        for id in self.host.vault_ids(OWNER) {
            let Some(plan) = id.strip_prefix("plan-").and_then(|plan| self.get(plan)) else { continue };
            let due = if json::truthy(plan.at("principalId")) { plan.at("end") } else { plan.at("start") };
            self.set_job(plan.text("id").unwrap_or(""), js::to_number(due) as i64);
        }
        self.recovering.store(false, Ordering::SeqCst);
        true
    }

    /// Makes sure one task waits for the soonest plan, and none runs while there is none.
    fn arm(&self) {
        if self.closed() || self.jobs.lock().is_empty() && !self.recovering.load(Ordering::SeqCst) {
            return;
        }
        self.wake.notify_one();
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        if tokio::runtime::Handle::try_current().is_err() {
            self.started.store(false, Ordering::SeqCst);
            return;
        }
        let (me, wake) = (self.me.clone(), self.wake.clone());
        tokio::spawn(async move {
            loop {
                let Some(this) = me.upgrade() else { return };
                if this.closed() {
                    return;
                }
                if this.recovering.load(Ordering::SeqCst) && !this.scan_vault() {
                    drop(this);
                    tokio::select! { () = tokio::time::sleep(Duration::from_secs(60)) => {}, () = wake.notified() => {} }
                    continue;
                }
                this.drain().await;
                let due = this.jobs.lock().iter().map(|(_, at)| *at).min();
                let wait = due.map(|at| Duration::from_millis((at - this.now()).clamp(0, DAY) as u64));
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

    /// Runs the plans that are due, one after the other.
    pub async fn drain(&self) {
        let jobs: Vec<(String, i64)> = self.jobs.lock().clone();
        for (id, due) in jobs {
            if due > self.now() || self.closed() {
                continue;
            }
            if self.run(&id, None).await.is_err() && self.has_job(&id) {
                self.set_job(&id, self.now() + RETRY);
            }
        }
    }

    /// Lets go of everything and stops what is running.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.wake.notify_one();
        for (_, cancel) in self.active.lock().iter() {
            cancel.cancel();
        }
    }

    fn remove(&self, id: &str) {
        self.host.vault().remove(&key(id));
        self.jobs.lock().retain(|(held, _)| held != id);
        self.arm();
    }

    /// The ids of the plans kept, in the order they were first kept.
    pub fn ids(&self) -> Vec<String> {
        self.jobs.lock().iter().map(|(id, _)| id.clone()).collect()
    }

    /// Cancels a plan of the chat that made it.
    pub fn cancel(&self, id: &str, chat_id: &str) -> Result<Value> {
        let plan = self.get(id).filter(|plan| plan.text("chatId") == Some(chat_id) && self.has_job(id)).ok_or_else(denied)?;
        self.remove(plan.text("id").unwrap_or(id));
        Ok(json!({"planId": id, "status": "canceled", "ordered": false}))
    }

    /// The plans an enrolled agent may ask to run.
    pub fn list(&self, caller: &Caller) -> Value {
        let ids: Vec<String> = self.jobs.lock().iter().map(|(id, _)| id.clone()).collect();
        let mut plans = Vec::new();
        for id in ids {
            let Some(plan) = self.get(&id) else { continue };
            let Some(principal) = plan.text("principalId") else { continue };
            let bot = plan.text("botId").unwrap_or("");
            if principal != caller.principal_id
                || (self.now() as f64) >= js::to_number(plan.at("end"))
                || !(caller.authorize)(bot)
                || self.principal(principal, bot).is_err()
            {
                continue;
            }
            let order = plan.at("order");
            plans.push(json!({"id": id, "botId": bot, "merchant": order.at("origin").clone(), "amount": order.at("amount").clone(), "currency": order.at("currency").clone(),
                "start": plan.at("start").clone(), "end": plan.at("end").clone()}));
        }
        json!({"plans": plans})
    }

    /// Runs one plan, once. `caller` is the agent that asked, or None when the time came.
    pub async fn run(&self, id: &str, caller: Option<&Caller>) -> Result<Value> {
        let plan =
            self.get(id).filter(|plan| !self.closed() && self.has_job(id) && (self.now() as f64) >= js::to_number(plan.at("start"))).ok_or_else(denied)?;
        let end = js::to_number(plan.at("end")) as i64;
        let (bot_id, chat_id, fork_id) =
            (plan.text("botId").unwrap_or("").to_owned(), plan.text("chatId").unwrap_or("").to_owned(), plan.text("forkId").unwrap_or("").to_owned());
        let principal = plan.text("principalId").map(str::to_owned);
        let expired = self.now() >= end;
        if let Some(caller) = caller {
            if principal.as_deref() != Some(caller.principal_id.as_str()) || !(caller.authorize)(&bot_id) {
                return Err(denied());
            }
        } else if principal.is_some() && !expired {
            return Err(denied());
        }
        // Taken away before the first step: an attempt that fails or is cut short is reviewed again.
        self.remove(id);
        let cancel = CancellationToken::new();
        let check = {
            let (world, now, cancel) = (self.world.clone(), self.now.clone(), cancel.clone());
            let (plan, bot_id, chat_id, fork_id) = (plan.clone(), bot_id.clone(), chat_id.clone(), fork_id.clone());
            let agent = caller.map(|caller| (caller.principal_id.clone(), (caller.authorize)(&bot_id)));
            move || -> Result<()> {
                let at = now();
                let busy = world.chat_busy(&chat_id);
                if !world.visible(&chat_id, &bot_id, &fork_id)
                    || !world.bot_present(&bot_id)
                    || cancel.is_cancelled()
                    || at >= end
                    || (at as f64) < js::to_number(plan.at("start"))
                    || busy
                    || !world.may_request(&bot_id, &chat_id)
                {
                    return Err(denied());
                }
                if let (Some(principal), Some((_, may))) = (plan.text("principalId"), &agent) {
                    let named = world.principal_name(principal, &bot_id);
                    if !may || named.as_deref() != plan.text("agentName") {
                        return Err(denied());
                    }
                }
                Ok(())
            }
        };
        let mut status = if expired { "expired" } else { "needs_review" };
        let journal_terms = Terms { credential_type: "card", test: false, intent: "purchase", handle: plan.text("handle").unwrap_or(""), acp: false };
        let prepared = (|| -> Result<Run> {
            check()?;
            let card_id = plan.text("cardId").unwrap_or("");
            let updated = self.world.card_updated_at(card_id).ok_or_else(denied)?;
            if Some(updated) != plan.get("updatedAt").and_then(Value::as_f64) {
                return Err(denied());
            }
            let journal = Journal::open(Some(&self.host.dir()), plan.at("order"), &journal_terms)?;
            if journal.dispatched(plan.text("spendRequestId")) || Some(journal.terms_key.as_str()) != plan.text("termsKey") {
                return Err(denied());
            }
            Ok(Run {
                plan: plan.clone(),
                cancel: cancel.clone(),
                journal: Mutex::new(Some(journal)),
                check: Arc::new(check.clone()),
                expires_at: self.now() + 35 * 60_000,
                dispatched: AtomicBool::new(false),
                order_id: Mutex::new(None),
            })
        })();
        let run = prepared.ok();
        if let Some(run) = &run {
            self.active.lock().push((id.to_owned(), cancel.clone()));
            match self.executor.execute(run).await {
                Ok(done) if done.ordered => status = "ordered",
                Ok(done) if done.status == "submitted" => status = "submitted",
                Ok(done) if run.dispatched.load(Ordering::SeqCst) && done.status != "invalid" => status = "uncertain",
                Ok(_) => {}
                Err(_) if run.dispatched.load(Ordering::SeqCst) => status = "uncertain",
                Err(_) => {}
            }
            self.active.lock().retain(|(held, _)| held != id);
        }
        if self.world.visible(&chat_id, &bot_id, &fork_id) {
            let order_id = run.as_ref().and_then(|run| run.order_id.lock().clone());
            if let Some(run) = &run {
                self.executor.ended(run, status);
            }
            let text = match status {
                "ordered" => format!("Merchant confirmed order {}.", order_id.unwrap_or_else(|| "undefined".to_owned())),
                "submitted" => "The browser submitted the planned order.".to_owned(),
                "uncertain" => "The planned payment result is unknown.".to_owned(),
                "expired" => "The order plan expired without a purchase.".to_owned(),
                _ => "The planned checkout stopped before submission.".to_owned(),
            };
            self.world.post_line(&chat_id, &bot_id, &text);
            self.host.changed();
        }
        Ok(json!({"id": id, "status": status, "ordered": status == "ordered"}))
    }
}
