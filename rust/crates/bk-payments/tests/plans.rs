//! Orders approved once and sent later (`purchase-plans.mjs`).

mod common;

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering},
};

use bk_base::{Json, Value, json};
use bk_payments::{
    host::{Fut, Host},
    plans::{Approval, Caller, Executed, Executor, PlanState, PurchasePlans, Run, World},
};
use common::Safe;

struct Place {
    vault: Arc<Safe>,
    dir: tempfile::TempDir,
}
impl Host for Place {
    fn dir(&self) -> std::path::PathBuf {
        self.dir.path().to_path_buf()
    }
    fn vault(&self) -> Arc<dyn bk_core::Vault> {
        self.vault.clone()
    }
    fn vault_ids(&self, owner: &str) -> Vec<String> {
        self.vault
            .entries
            .lock()
            .expect("a lock")
            .iter()
            .filter(|(_, (_, about))| about.get("owner").and_then(Value::as_str) == Some(owner))
            .map(|(id, _)| id.clone())
            .collect()
    }
}

#[derive(Default)]
struct Scene {
    busy: AtomicBool,
    card_gone: AtomicBool,
    lines: Mutex<Vec<String>>,
}
impl World for Scene {
    fn principal_name(&self, id: &str, _bot: &str) -> Option<String> {
        (id == "agent-1").then(|| "Helper".to_owned())
    }
    fn visible(&self, chat: &str, bot: &str, fork: &str) -> bool {
        (chat, bot, fork) == ("one", "pip", "main")
    }
    fn bot_present(&self, bot: &str) -> bool {
        bot == "pip"
    }
    fn chat_busy(&self, _: &str) -> bool {
        self.busy.load(Ordering::SeqCst)
    }
    fn may_request(&self, _: &str, _: &str) -> bool {
        true
    }
    fn card_updated_at(&self, id: &str) -> Option<f64> {
        (id == "card-1" && !self.card_gone.load(Ordering::SeqCst)).then_some(77.0)
    }
    fn post_line(&self, _: &str, _: &str, text: &str) {
        self.lines.lock().expect("a lock").push(text.to_owned());
    }
}

struct Runs {
    count: AtomicUsize,
    order: Option<&'static str>,
    dispatch: bool,
    /// How the checkout says the request ended, when it answers without an order.
    status: Option<&'static str>,
}
impl Executor for Runs {
    fn execute<'a>(&'a self, run: &'a Run) -> Fut<'a, bk_base::Result<Executed>> {
        self.count.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            (run.check)()?;
            run.dispatched.store(self.dispatch, Ordering::SeqCst);
            *run.order_id.lock() = self.order.map(str::to_owned);
            if self.dispatch && self.order.is_none() && self.status.is_none() {
                Err(bk_base::Error::new("The connection dropped."))
            } else {
                let status = self.status.unwrap_or(if self.order.is_some() { "ordered" } else { "invalid" });
                Ok(Executed { ordered: self.order.is_some(), status: status.to_owned() })
            }
        })
    }
}

struct Fixture {
    plans: Arc<PurchasePlans>,
    scene: Arc<Scene>,
    runs: Arc<Runs>,
    time: Arc<AtomicI64>,
    place: Arc<Place>,
}

const T0: i64 = 1_800_000_000_000;

fn fixture(order: Option<&'static str>, dispatch: bool) -> Fixture {
    checkout_ending(order, dispatch, None)
}

fn checkout_ending(order: Option<&'static str>, dispatch: bool, status: Option<&'static str>) -> Fixture {
    let place = Arc::new(Place { vault: Arc::new(Safe::default()), dir: tempfile::tempdir().expect("a folder") });
    let scene = Arc::new(Scene::default());
    let runs = Arc::new(Runs { count: AtomicUsize::new(0), order, dispatch, status });
    let time = Arc::new(AtomicI64::new(T0));
    let clock = time.clone();
    let plans = PurchasePlans::new(place.clone(), scene.clone(), runs.clone(), Arc::new(move || clock.load(Ordering::SeqCst)));
    Fixture { plans, scene, runs, time, place }
}

fn order() -> Value {
    json!({"origin": "https://store.test", "checkoutId": "checkout-1", "merchantName": "Shop", "amount": 4200, "currency": "usd"})
}

fn describe(f: &Fixture, input: Value) -> bk_base::Result<Value> {
    let order = order();
    f.plans.describe(&input, &PlanState { local_card: true, order: &order, bot_id: "pip", shared_chat: false, owner_only: true })
}

fn approve(f: &Fixture, window: &Value) -> bk_base::Result<String> {
    let order = order();
    let null = Value::Null;
    let journal = bk_payments::journal::Journal::open(
        Some(f.place.dir.path()),
        &order,
        &bk_payments::journal::Terms { credential_type: "card", test: false, intent: "purchase", handle: "", acp: false },
    )
    .expect("a journal");
    f.plans.approve(&Approval {
        window,
        reviewed: true,
        local_card: true,
        status: "approved",
        dispatched: false,
        card_id: "card-1",
        card_current: true,
        card_updated_at: Some(77.0),
        cvv: false,
        handle: &null,
        spend_request_id: &null,
        surface_id: &json!("surface"),
        run_id: &json!("run-1"),
        tab_id: &json!(7),
        order: &order,
        required_card_fields: &null,
        chat_id: "one",
        bot_id: "pip",
        fork_id: "main",
        checkout_key: &journal.checkout_key,
        terms_key: &journal.terms_key,
        wallet_target: None,
    })
}

fn at(offset_minutes: i64) -> String {
    bk_base::time::iso(T0 + offset_minutes * 60_000).replace(".000Z", "Z")
}

#[tokio::test]
async fn a_window_needs_the_exact_total_a_zone_and_a_future_time() {
    let f = fixture(None, false);
    let ok = describe(&f, json!({"executeAt": at(60), "maxAmount": 4200})).expect("a window");
    assert_eq!(ok.at("start"), &json!(T0 + 3_600_000));
    assert_eq!(ok.at("end"), &json!(T0 + 3_600_000 + 15 * 60_000));
    assert!(ok.text("notice").expect("a notice").starts_with("Submit once at 2027-01-15 "));
    assert!(ok.text("notice").expect("a notice").ends_with(" UTC. Any order change requires a new approval."));
    let invalid = "Use the exact order total, a future time with time zone or one enrolled agent, and a valid expiry within 30 days.";
    for input in [
        json!({"executeAt": at(60), "maxAmount": 4199}),
        json!({"executeAt": at(-5), "maxAmount": 4200}),
        json!({"executeAt": "2027-01-15T10:00:00", "maxAmount": 4200}),
        json!({"executeAt": at(60), "expiresAt": at(30), "maxAmount": 4200}),
        json!({"executeAt": at(60), "expiresAt": at(60 * 24 * 40), "maxAmount": 4200}),
        json!({"maxAmount": 4200}),
        json!({"executeAt": "tomorrow", "maxAmount": 4200}),
    ] {
        assert_eq!(describe(&f, input.clone()).expect_err("refused").message(), invalid, "{input}");
    }
    let unavailable = "This order is unavailable. Review the checkout again in Wallet.";
    for input in [json!({"executeAt": at(60), "maxAmount": 4200, "extra": 1}), json!([]), json!({"executeAt": at(60), "principalId": "", "maxAmount": 4200})] {
        assert_eq!(describe(&f, input).expect_err("refused").message(), unavailable);
    }
    let agent = describe(&f, json!({"principalId": "agent-1", "maxAmount": 4200})).expect("an agent plan");
    assert_eq!(agent.text("agentName"), Some("Helper"));
    assert!(agent.text("notice").expect("a notice").starts_with("Helper (agent-1) can request this exact purchase once from "));
    assert_eq!(describe(&f, json!({"principalId": "agent-9", "maxAmount": 4200})).expect_err("refused").message(), unavailable);
}

#[tokio::test]
async fn a_plan_runs_once_and_is_gone_before_it_starts() {
    let f = fixture(Some("ORDER-9"), true);
    let window = describe(&f, json!({"executeAt": at(60), "maxAmount": 4200})).expect("a window");
    let id = approve(&f, &window).expect("approved");
    assert_eq!(f.place.vault.entries.lock().expect("a lock").len(), 1);
    assert!(approve(&f, &window).expect_err("refused").message().contains("Cancel the existing order plan"));
    f.plans.drain().await;
    assert_eq!(f.runs.count.load(Ordering::SeqCst), 0, "not due yet");
    f.time.fetch_add(61 * 60_000, Ordering::SeqCst);
    f.plans.drain().await;
    assert_eq!(f.runs.count.load(Ordering::SeqCst), 1);
    assert!(f.place.vault.entries.lock().expect("a lock").is_empty());
    f.plans.drain().await;
    assert_eq!(f.runs.count.load(Ordering::SeqCst), 1, "a plan is never run twice");
    assert_eq!(f.scene.lines.lock().expect("a lock").as_slice(), ["Merchant confirmed order ORDER-9."]);
    assert!(f.plans.get(&id).is_none());
}

#[tokio::test]
async fn a_dropped_connection_after_dispatch_is_uncertain_and_is_not_repeated() {
    let f = fixture(None, true);
    let window = describe(&f, json!({"executeAt": at(10), "maxAmount": 4200})).expect("a window");
    approve(&f, &window).expect("approved");
    f.time.fetch_add(11 * 60_000, Ordering::SeqCst);
    f.plans.drain().await;
    f.plans.drain().await;
    assert_eq!(f.runs.count.load(Ordering::SeqCst), 1);
    assert_eq!(f.scene.lines.lock().expect("a lock").as_slice(), ["The planned payment result is unknown."]);
}

#[tokio::test]
async fn a_checkout_without_an_order_says_how_far_it_got() {
    for (dispatch, status, line) in [
        (true, "submitted", "The browser submitted the planned order."),
        (true, "uncertain", "The planned payment result is unknown."),
        (true, "invalid", "The planned checkout stopped before submission."),
        (false, "invalid", "The planned checkout stopped before submission."),
    ] {
        let f = checkout_ending(None, dispatch, Some(status));
        let window = describe(&f, json!({"executeAt": at(10), "maxAmount": 4200})).expect("a window");
        approve(&f, &window).expect("approved");
        f.time.fetch_add(11 * 60_000, Ordering::SeqCst);
        f.plans.drain().await;
        assert_eq!(f.scene.lines.lock().expect("a lock").as_slice(), [line], "{dispatch} {status}");
    }
}

#[tokio::test]
async fn a_changed_card_or_a_busy_chat_needs_a_new_review() {
    for busy in [false, true] {
        let f = fixture(Some("ORDER-1"), true);
        let window = describe(&f, json!({"executeAt": at(10), "maxAmount": 4200})).expect("a window");
        approve(&f, &window).expect("approved");
        f.time.fetch_add(11 * 60_000, Ordering::SeqCst);
        if busy {
            f.scene.busy.store(true, Ordering::SeqCst);
        } else {
            f.scene.card_gone.store(true, Ordering::SeqCst);
        }
        f.plans.drain().await;
        assert_eq!(f.scene.lines.lock().expect("a lock").as_slice(), ["The planned checkout stopped before submission."]);
        assert!(f.place.vault.entries.lock().expect("a lock").is_empty());
    }
}

#[tokio::test]
async fn an_agent_plan_runs_only_when_that_agent_asks_and_it_may_send() {
    let f = fixture(Some("ORDER-2"), true);
    let window = describe(&f, json!({"principalId": "agent-1", "executeAt": at(10), "maxAmount": 4200})).expect("a window");
    let id = approve(&f, &window).expect("approved");
    f.time.fetch_add(11 * 60_000, Ordering::SeqCst);
    f.plans.drain().await;
    assert_eq!(f.runs.count.load(Ordering::SeqCst), 0, "the time alone does not send it");
    let other = Caller { principal_id: "agent-2".into(), authorize: Box::new(|_| true) };
    assert!(f.plans.run(&id, Some(&other)).await.is_err());
    let barred = Caller { principal_id: "agent-1".into(), authorize: Box::new(|_| false) };
    assert!(f.plans.run(&id, Some(&barred)).await.is_err());
    let caller = Caller { principal_id: "agent-1".into(), authorize: Box::new(|bot| bot == "pip") };
    assert_eq!(f.plans.list(&caller).at("plans").as_array().map(Vec::len), Some(1));
    assert_eq!(f.plans.list(&other).at("plans").as_array().map(Vec::len), Some(0));
    let done = f.plans.run(&id, Some(&caller)).await.expect("run");
    assert_eq!(done, json!({"id": id, "status": "ordered", "ordered": true}));
    assert_eq!(f.runs.count.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn cancel_is_for_the_chat_that_made_the_plan_and_recovery_finds_kept_plans() {
    let f = fixture(Some("ORDER-3"), true);
    let window = describe(&f, json!({"executeAt": at(10), "maxAmount": 4200})).expect("a window");
    let id = approve(&f, &window).expect("approved");
    assert!(f.plans.cancel(&id, "other").is_err());
    let clock = f.time.clone();
    let again = PurchasePlans::new(f.place.clone(), f.scene.clone(), f.runs.clone(), Arc::new(move || clock.load(Ordering::SeqCst)));
    again.recover();
    f.time.fetch_add(11 * 60_000, Ordering::SeqCst);
    assert_eq!(again.cancel(&id, "one").expect("cancelled"), json!({"planId": id, "status": "canceled", "ordered": false}));
    again.drain().await;
    assert_eq!(f.runs.count.load(Ordering::SeqCst), 0);
    assert!(f.place.vault.entries.lock().expect("a lock").is_empty());
    again.close();
}
