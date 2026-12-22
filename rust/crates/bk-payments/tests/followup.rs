//! The status of purchases (`payment-followup.test.mjs`).

mod common;

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicI64, Ordering},
};

use bk_base::{Json, Map, Value, js, json};
use bk_core::Vault;
use bk_payments::{
    followup::{Asker, Finished, PaymentFollowup, Tracked},
    host::Host,
};
use common::Safe;

struct Place(Arc<Safe>);

impl Host for Place {
    fn dir(&self) -> std::path::PathBuf {
        std::path::PathBuf::new()
    }
    fn vault(&self) -> Arc<dyn Vault> {
        self.0.clone()
    }
    fn vault_ids(&self, owner: &str) -> Vec<String> {
        let entries = self.0.entries.lock().expect("a lock");
        entries.iter().filter(|(_, (_, about))| about.get("owner").and_then(Value::as_str) == Some(owner)).map(|(id, _)| id.clone()).collect()
    }
}

struct Fixture {
    vault: Arc<Safe>,
    time: Arc<AtomicI64>,
}

impl Fixture {
    fn new() -> Self {
        Self { vault: Arc::new(Safe::default()), time: Arc::new(AtomicI64::new(1_700_000_000_000)) }
    }
    /// A host that starts on what the vault holds.
    fn open(&self) -> Arc<PaymentFollowup> {
        self.open_on(self.vault.clone())
    }
    fn open_on(&self, vault: Arc<Safe>) -> Arc<PaymentFollowup> {
        let time = self.time.clone();
        let queue = PaymentFollowup::new(Arc::new(Place(vault)), Arc::new(move || time.load(Ordering::SeqCst)));
        queue.recover();
        queue
    }
    fn advance(&self, minutes: i64) {
        self.time.fetch_add(minutes * 60_000, Ordering::SeqCst);
    }
}

fn handle() -> String {
    format!("pay_{}", bk_base::uuid())
}

fn tracked(handle: &str) -> Tracked {
    Tracked {
        intent: "purchase".into(),
        dispatched: true,
        handle: handle.into(),
        bot_id: "pip".into(),
        chat_id: "one".into(),
        test: Some(json!(true)),
        fork_id: Some(json!("main")),
        ..Default::default()
    }
}

fn finished(handle: &str, status: &str) -> Finished {
    Finished {
        handle: handle.into(),
        bot_id: "pip".into(),
        chat_id: "one".into(),
        fork_id: Some(json!("main")),
        intent: "purchase".into(),
        status: status.into(),
        dispatched: true,
        ..Default::default()
    }
}

fn asker<'a>(bot: &'a str, chat: &'a str, fork: &'a str) -> Asker<'a> {
    Asker { chat_id: chat, bot_id: bot, active_fork: fork }
}

fn mine(queue: &PaymentFollowup, handle: &str) -> Value {
    queue.status(handle, &asker("pip", "one", "main")).expect("a status")
}

#[tokio::test]
async fn a_receipt_job_of_an_earlier_version_becomes_a_quiet_status_on_restart() {
    let f = Fixture::new();
    let h = handle();
    let now = f.time.load(Ordering::SeqCst);
    let order = json!({"origin": "https://store.test", "checkoutId": "checkout-1", "merchantName": "Shop", "amount": 4200, "currency": "usd"});
    let legacy = json!({"version": 1, "handle": h, "chatId": "one", "botId": "pip", "review": "approved", "status": "uncertain", "started": now,
        "next": now + 1000, "order": order, "tabId": 7, "browserDeviceId": "native", "acp": {"store": "store.test"}});
    let mut about = Map::new();
    about.insert("owner".into(), json!("checkout-receipts"));
    f.vault.put(&format!("receipt-{h}"), &js::stringify(&legacy), about).expect("kept");

    let queue = f.open();
    f.advance(31);
    queue.expire();
    let row = queue.get(&h).expect("the status stays").to_string();
    for gone in ["\"next\"", "tabId", "browserDeviceId", "store.test", "\"acp\""] {
        assert!(!row.contains(gone), "{gone} is still kept: {row}");
    }
    let status = queue.status(&h, &asker("pip", "one", "")).expect("a status");
    assert_eq!((status.text("status"), status.text("review")), (Some("uncertain"), Some("approved")));
    assert_eq!(status.at("ordered"), &json!(false));
    assert!(queue.status(&h, &asker("other", "one", "")).is_none());
    assert!(queue.status(&h, &asker("pip", "other", "")).is_none());
    assert!(queue.status(&h, &asker("pip", "one", "other")).is_none());
    f.advance(31 * 1440);
    queue.expire();
    assert!(queue.get(&h).is_none());
    queue.close();
}

#[tokio::test]
async fn an_unknown_outcome_stays_unknown_until_a_matching_receipt_finishes_it() {
    let f = Fixture::new();
    let h = handle();
    let queue = f.open();
    queue.track(&tracked(&h));
    queue.finish(&finished(&h, "invalid"), &Map::new()).expect("saved");
    f.advance(90);
    queue.expire();
    assert_eq!(mine(&queue, &h).text("status"), Some("uncertain"));
    let ordered = Finished { order_id: Some("ORDER-1".into()), ..finished(&h, "ordered") };
    queue.finish(&ordered, &Map::new()).expect("saved");
    queue.close();
    let again = f.open();
    let status = mine(&again, &h);
    assert_eq!((status.text("status"), status.text("orderId")), (Some("ordered"), Some("ORDER-1")));
    assert_eq!(status.at("ordered"), &json!(true));
    again.close();
}

#[tokio::test]
async fn a_submitted_order_is_told_as_submitted_and_not_as_unknown() {
    let f = Fixture::new();
    let h = handle();
    let queue = f.open();
    queue.track(&tracked(&h));
    let done = Finished { submitted: Some(true), applied: true, ..finished(&h, "submitted") };
    queue.finish(&done, &Map::new()).expect("saved");
    let status = mine(&queue, &h);
    assert_eq!(status.text("status"), Some("submitted"));
    assert_eq!((status.at("submitted"), status.at("submissionUnknown"), status.at("retry")), (&json!(true), &json!(false), &json!(false)));
    queue.close();
}

#[tokio::test]
async fn a_fill_only_payment_makes_no_order_record() {
    let f = Fixture::new();
    let h = handle();
    let queue = f.open();
    queue.track(&Tracked { intent: "fill".into(), ..tracked(&h) });
    assert!(queue.get(&h).is_none());
    queue.track(&Tracked { dispatched: false, ..tracked(&h) });
    assert!(queue.get(&h).is_none());
    assert!(f.vault.entries.lock().expect("a lock").is_empty());
    queue.close();
}

#[tokio::test]
async fn an_approval_the_checkout_refused_is_still_read_after_a_restart() {
    let f = Fixture::new();
    let h = handle();
    let queue = f.open();
    let refused = Finished { approval: Some(json!("approved")), dispatched: false, ..finished(&h, "invalid") };
    let mut outcome = Map::new();
    outcome.insert("failureStage".into(), json!("verify_tab"));
    outcome.insert("reason".into(), json!("order_mismatch"));
    queue.finish(&refused, &outcome).expect("saved");
    queue.close();
    let again = f.open();
    let status = mine(&again, &h);
    assert_eq!((status.text("status"), status.text("reason"), status.text("failureStage")), (Some("invalid"), Some("order_mismatch"), Some("verify_tab")));
    assert_eq!((status.at("dispatched"), status.at("submitted"), status.at("applied")), (&json!(false), &json!(false), &json!(false)));
    again.close();
}

#[tokio::test]
async fn a_locked_vault_keeps_the_row_for_later() {
    let f = Fixture::new();
    let h = handle();
    let first = f.open();
    first.track(&tracked(&h));
    first.close();
    let locked = Arc::new(Safe { locked: true, entries: Mutex::new(f.vault.entries.lock().expect("a lock").clone()) });
    let again = f.open_on(locked.clone());
    f.advance(31 * 1440);
    again.expire();
    assert_eq!(locked.entries.lock().expect("a lock").len(), 1, "a locked vault loses nothing");
    again.close();
}
