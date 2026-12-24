//! Looks a purchase up by its payment handle (`payment-followup.mjs`).
//!
//! No checkout access, receipt jobs or chat reminders. Rows are kept in the vault, and the only timer
//! takes them out again when the retention period ends. One task sleeps until the soonest of those
//! times; there is none while nothing is kept.

use std::{
    sync::{
        Arc, LazyLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, JsonMut, Map, Result, Value, js, json};
use parking_lot::Mutex;
use regex::Regex;
use tokio::sync::Notify;

use crate::host::Host;

const OWNER: &str = "checkout-receipts";
const KEEP: i64 = 30 * 86_400_000;
/// The longest wait at once: a timer stands still while the computer sleeps, so the clock is looked at now and then.
const LOOK: i64 = 15 * 60_000;
const RETRY: i64 = 300_000;
const UNLOCK_RETRY: Duration = Duration::from_secs(60);

static HANDLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^pay_[a-f0-9-]{36}$").expect("a fixed pattern"));

fn key(handle: &str) -> String {
    format!("receipt-{handle}")
}

fn valid(handle: &str) -> bool {
    HANDLE.is_match(handle)
}

fn put_some(map: &mut Map, name: &str, value: &Option<Value>) {
    if let Some(value) = value {
        map.put(name, value.clone());
    }
}

/// What a purchase is, when its payment goes out (`track`).
#[derive(Clone, Debug, Default)]
pub struct Tracked {
    pub intent: String,
    pub dispatched: bool,
    pub handle: String,
    pub chat_id: String,
    pub bot_id: String,
    pub test: Option<Value>,
    pub approval: Option<Value>,
    pub fork_id: Option<Value>,
    pub local_card: bool,
    pub reviewed: bool,
}

/// What a review says of itself when it ends (`finish`).
#[derive(Clone, Debug, Default)]
pub struct Finished {
    pub handle: String,
    pub chat_id: String,
    pub bot_id: String,
    pub fork_id: Option<Value>,
    pub test: Option<Value>,
    pub intent: String,
    pub status: String,
    pub approval: Option<Value>,
    pub dispatched: bool,
    pub order_id: Option<String>,
    pub applied: bool,
    /// None until a fill has said whether the page submitted.
    pub submitted: Option<bool>,
}

/// Who asks for a row's status.
#[derive(Clone, Debug)]
pub struct Asker<'a> {
    pub chat_id: &'a str,
    pub bot_id: &'a str,
    pub active_fork: &'a str,
}

/// The status of purchases.
pub struct PaymentFollowup {
    host: Arc<dyn Host>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    me: Weak<Self>,
    /// Handle and the time it is taken out.
    pending: Mutex<Vec<(String, i64)>>,
    closed: AtomicBool,
    started: AtomicBool,
    /// The vault was locked when the rows were last looked for.
    recovering: AtomicBool,
    wake: Arc<Notify>,
}

impl PaymentFollowup {
    pub fn new(host: Arc<dyn Host>, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            host,
            now,
            me: me.clone(),
            pending: Mutex::new(Vec::new()),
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

    fn set_due(&self, handle: &str, at: i64) {
        let mut pending = self.pending.lock();
        match pending.iter_mut().find(|(held, _)| held == handle) {
            Some(slot) => slot.1 = at,
            None => pending.push((handle.to_owned(), at)),
        }
    }

    /// The row of a handle, when there is one that is this kind.
    pub fn get(&self, handle: &str) -> Option<Value> {
        if !valid(handle) {
            return None;
        }
        let row: Value = serde_json::from_str(&self.host.vault().get(&key(handle))?).ok()?;
        (row.text("handle") == Some(handle) && row.at("version") == &json!(1)).then_some(row)
    }

    fn save(&self, row: &Value) -> Result<()> {
        let mut about = Map::new();
        about.put("owner", OWNER);
        about.put("kind", "payment-receipt");
        about.put("label", "Checkout status");
        let handle = row.text("handle").unwrap_or("").to_owned();
        self.host.vault().put(&key(&handle), &js::stringify(row), about)?;
        self.set_due(&handle, js::to_number(row.at("started")) as i64 + KEEP);
        self.schedule();
        Ok(())
    }

    /// Finds the rows kept before this start and drops the old ones.
    pub fn recover(&self) {
        if self.closed() {
            return;
        }
        self.recovering.store(true, Ordering::SeqCst);
        if self.scan_vault() {
            self.expire();
        }
        self.schedule();
    }

    /// True when the vault could be read.
    fn scan_vault(&self) -> bool {
        if self.host.vault().is_locked() {
            return false;
        }
        for id in self.host.vault_ids(OWNER) {
            let Some(row) = id.strip_prefix("receipt-").and_then(|handle| self.get(handle)) else { continue };
            self.set_due(row.text("handle").unwrap_or(""), js::to_number(row.at("started")) as i64 + KEEP);
            if ["next", "order", "acp"].iter().any(|name| json::truthy(row.at(name))) {
                // Retire a receipt job of an earlier version without guessing what the store did.
                let mut status = row;
                for name in ["order", "acp", "next", "tabId", "browserDeviceId"] {
                    status.drop_field(name);
                }
                let _ = self.save(&status);
            }
        }
        self.recovering.store(false, Ordering::SeqCst);
        true
    }

    /// Remembers a purchase whose payment went out.
    pub fn track(&self, state: &Tracked) {
        if state.intent != "purchase" || !state.dispatched || !valid(&state.handle) {
            return;
        }
        let mut row = Map::new();
        row.put("version", 1);
        row.put("handle", state.handle.clone());
        row.put("chatId", state.chat_id.clone());
        row.put("botId", state.bot_id.clone());
        put_some(&mut row, "test", &state.test);
        put_some(&mut row, "approval", &state.approval);
        put_some(&mut row, "forkId", &state.fork_id);
        if state.local_card && state.reviewed {
            row.put("review", "approved");
        }
        row.put("started", self.now());
        row.put("status", "uncertain");
        row.put("dispatched", true);
        row.put("submissionUnknown", true);
        // When it can't be kept, the live handle remains available.
        let _ = self.save(&Value::Object(row));
    }

    /// What a review came to. `outcome` is what the bot is told of how far it got. A Link approval
    /// that was refused before any dispatch is kept too, so that it can still be read after a restart.
    pub fn finish(&self, state: &Finished, outcome: &Map) -> Result<()> {
        let row = self.get(&state.handle);
        if row.is_none()
            && !state.dispatched
            && state.status == "invalid"
            && state.approval.as_ref().is_some_and(|approval| approval == &json!("approved"))
            && state.intent == "purchase"
            && valid(&state.handle)
        {
            let mut row = Map::new();
            row.put("version", 1);
            row.put("handle", state.handle.clone());
            row.put("chatId", state.chat_id.clone());
            row.put("botId", state.bot_id.clone());
            put_some(&mut row, "forkId", &state.fork_id);
            put_some(&mut row, "test", &state.test);
            row.put("started", self.now());
            for (name, value) in outcome {
                row.put(name, value.clone());
            }
            row.put("status", "invalid");
            row.put("dispatched", false);
            row.put("submitted", false);
            row.put("applied", false);
            row.put("submissionUnknown", false);
            return self.save(&Value::Object(row));
        }
        let Some(Value::Object(mut row)) = row else { return Ok(()) };
        if row.get("orderId").is_some_and(json::truthy) || row.get("status").and_then(Value::as_str) == Some("invalid") {
            return Ok(());
        }
        let refused = state.status == "invalid" && state.submitted == Some(false) && outcome.get("reason").is_some_and(json::truthy);
        let order_id = state.order_id.clone().filter(|id| !id.is_empty());
        let status = if order_id.is_some() {
            "ordered"
        } else if refused {
            "invalid"
        } else if state.status == "submitted" {
            "submitted"
        } else {
            "uncertain"
        };
        row.put("failureStage", Value::Null);
        for (name, value) in outcome {
            row.put(name, value.clone());
        }
        if !outcome.contains_key("failureStage") {
            row.shift_remove("failureStage");
        }
        row.put("status", status);
        match &order_id {
            Some(id) => {
                row.put("orderId", id.clone());
            }
            None => {
                row.shift_remove("orderId");
            }
        }
        row.put("applied", state.applied);
        row.put("submitted", order_id.is_some() || state.submitted == Some(true));
        row.put("submissionUnknown", status == "uncertain" && state.submitted != Some(true));
        self.save(&Value::Object(row))
    }

    /// What the bot may say of a purchase it made in this chat, and nothing of another's.
    pub fn status(&self, handle: &str, asker: &Asker) -> Option<Value> {
        let row = self.get(handle)?;
        if row.text("chatId") != Some(asker.chat_id)
            || row.text("botId") != Some(asker.bot_id)
            || row.text("forkId").unwrap_or("") != asker.active_fork
            || self.now() - js::to_number(row.at("started")) as i64 >= KEEP
        {
            return None;
        }
        let order_id = row.get("orderId").filter(|id| json::truthy(id));
        let mut out = Map::new();
        out.put("handle", handle);
        out.put("status", row.at("status").clone());
        out.put("ordered", order_id.is_some());
        for name in ["orderId", "review"] {
            if let Some(value) = row.get(name) {
                out.put(name, value.clone());
            }
        }
        out.put("dispatched", row.get("dispatched").filter(|value| !value.is_null()).cloned().unwrap_or(Value::Bool(true)));
        for name in ["approval", "applied", "submitted", "failureStage", "reason", "submissionUnknown", "test"] {
            if let Some(value) = row.get(name) {
                out.put(name, value.clone());
            }
        }
        out.put("retry", false);
        Some(Value::Object(out))
    }

    /// Lets go of everything: the task ends.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.wake.notify_one();
    }

    /// Makes sure one task is waiting for the soonest time a row is taken out.
    fn schedule(&self) {
        if self.closed() || self.pending.lock().is_empty() && !self.recovering.load(Ordering::SeqCst) {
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
        let me = self.me.clone();
        let wake = self.wake.clone();
        tokio::spawn(async move {
            loop {
                let Some(this) = me.upgrade() else { return };
                if this.closed() {
                    return;
                }
                if this.recovering.load(Ordering::SeqCst) && !this.scan_vault() {
                    drop(this);
                    tokio::select! { () = tokio::time::sleep(UNLOCK_RETRY) => {}, () = wake.notified() => {} }
                    continue;
                }
                this.expire();
                let due = this.pending.lock().iter().map(|(_, at)| *at).min();
                let wait = due.map(|at| Duration::from_millis((at - this.now()).clamp(0, LOOK) as u64));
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

    /// Takes out every row whose time is up. A locked vault is tried again later.
    pub fn expire(&self) {
        if self.closed() {
            return;
        }
        let rows: Vec<(String, i64)> = self.pending.lock().clone();
        for (handle, due) in rows {
            if due > self.now() {
                continue;
            }
            if self.host.vault().is_locked() {
                self.set_due(&handle, self.now() + RETRY);
            } else {
                self.host.vault().remove(&key(&handle));
                self.pending.lock().retain(|(held, _)| *held != handle);
            }
        }
    }
}
