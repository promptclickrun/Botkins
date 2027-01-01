//! The payment machine with a saved card (`agent-payments.test.mjs`): the rules a payment must hold,
//! with a browser, a card store and a chat that are fakes.

mod common;

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::Duration;

use bk_base::{Error, Json, Value, json};
use bk_payments::{
    agent::{AgentConfig, AgentPayments},
    agent_env::{CardStore, Device, Env, Fail, StoredCard, Tab, Turn},
    host::{Fut, Host},
};
use common::Safe;
use tokio_util::sync::CancellationToken;

const PAN: &str = "4242424242429876";
const CVC: &str = "987";

struct Cards;
impl CardStore for Cards {
    fn identity(&self) -> u64 {
        1
    }
    fn locked(&self) -> bool {
        false
    }
    fn list(&self) -> Vec<StoredCard> {
        vec![card()]
    }
    fn find(&self, id: &str) -> Option<StoredCard> {
        (id == "card-1").then(card)
    }
    fn read_field<'a>(&'a self, _: &'a str, field: &'a str) -> Fut<'a, Result<String, Error>> {
        Box::pin(async move { Ok(if field == "number" { PAN } else { CVC }.to_owned()) })
    }
}

fn card() -> StoredCard {
    StoredCard {
        id: "card-1".into(),
        name: Some("Everyday".into()),
        kind: "payment-card".into(),
        source: "vault".into(),
        brand: Some("visa".into()),
        last4: Some("9876".into()),
        expiry_month: json!(12),
        expiry_year: json!(2099),
        cardholder_name: Some("Pat Doe".into()),
        billing_zip: Some("94107".into()),
        fields: vec!["number".into(), "cvv".into()],
        updated_at: 5.0,
    }
}

#[derive(Default)]
struct Page {
    /// The total the page shows when the card is about to be written.
    later_amount: Mutex<Option<i64>>,
    /// What the browser says to the fill; None is a dropped connection.
    fill: Mutex<Option<Value>>,
    fills: Mutex<Vec<Value>>,
    reviews: Mutex<Vec<Value>>,
    remembered: Mutex<Vec<String>>,
    receipt: Mutex<Option<Value>>,
    stopped: AtomicBool,
    inspections: AtomicUsize,
    profiles: Mutex<Vec<Value>>,
    /// The purchase each card was written for, as the browser was told.
    purchases: Mutex<Vec<Option<String>>>,
}

struct World {
    page: Arc<Page>,
    dir: tempfile::TempDir,
}

fn checkout(amount: i64) -> Value {
    json!({"supported": true, "supportsOrderGuard": true, "requiredCardFields": ["cvc", "cardholderName", "postalCode"],
        "checkout": {"verified": true, "origin": "https://shop.test", "amount": amount, "currency": "USD", "checkoutId": "c-1", "merchantName": "Shop",
            "lineItems": [{"name": "Book", "variant": null, "quantity": 1, "unitAmount": amount}], "totals": [{"type": "total", "displayText": "Total", "amount": amount}], "delivery": "Pickup"}})
}

impl Env for World {
    fn check_turn(&self, _: &Turn) -> Result<(), Fail> {
        if self.page.stopped.load(Ordering::SeqCst) { Err(Fail::new("This turn has ended.")) } else { Ok(()) }
    }
    fn owner_turn(&self, _: &Turn) -> bool {
        true
    }
    fn shared_chat(&self, _: &Turn) -> bool {
        false
    }
    fn owner_only_chat(&self, _: &Turn) -> bool {
        true
    }
    fn dir(&self) -> Option<std::path::PathBuf> {
        Some(self.dir.path().to_path_buf())
    }
    fn post_review(&self, _: &Turn, messages: Vec<Value>) {
        self.page.reviews.lock().expect("a lock").push(Value::Array(messages));
    }
    fn remember_secrets(&self, secrets: &[String], _: i64) {
        self.page.remembered.lock().expect("a lock").extend(secrets.iter().cloned());
    }
    fn card_store(&self) -> Option<Arc<dyn CardStore>> {
        Some(Arc::new(Cards))
    }
    fn devices(&self) -> Vec<Device> {
        vec![Device { id: "native".into(), name: Some("Botkins".into()), profile: None, connected: true, enabled: true, native: true }]
    }
    fn tabs<'a>(&'a self, _: &'a str) -> Fut<'a, Result<Vec<Tab>, Error>> {
        Box::pin(async { Ok(vec![Tab { id: 7, url: "https://shop.test/checkout".into(), payment_locked: false }]) })
    }
    fn can_inspect(&self) -> bool {
        true
    }
    fn inspect<'a>(&'a self, _: &'a str, params: Value, _: Option<&'a str>, _: &'a CancellationToken, _: Option<Duration>) -> Fut<'a, Result<Value, Fail>> {
        let page = self.page.clone();
        Box::pin(async move {
            let seen = page.inspections.fetch_add(1, Ordering::SeqCst);
            match params.text("phase") {
                Some("receipt") => Ok(json!({"receipt": page.receipt.lock().expect("a lock").clone()})),
                Some("fill" | "submit") if page.later_amount.lock().expect("a lock").is_some() => {
                    Ok(checkout(page.later_amount.lock().expect("a lock").unwrap_or(0)))
                }
                _ => {
                    let _ = seen;
                    Ok(checkout(4200))
                }
            }
        })
    }
    fn fill_profile<'a>(&'a self, params: Value, _: &'a CancellationToken, _: Duration) -> Option<Fut<'a, Result<Value, Fail>>> {
        let supplied = params.at("contact").has("email");
        self.page.profiles.lock().expect("a lock").push(params);
        Some(Box::pin(async move {
            Ok(json!({"code":if supplied { "filled" } else { "no_fields" }, "contactFilled":i32::from(supplied),
                "addressFilled":0,"missingFields":["shipping.city","untrusted page text"]}))
        }))
    }
    fn fill_card<'a>(&'a self, _: &'a str, payload: Value, purchase: Option<&'a str>, _: &'a CancellationToken) -> Fut<'a, Result<Value, Fail>> {
        let page = self.page.clone();
        Box::pin(async move {
            page.purchases.lock().expect("a lock").push(purchase.map(str::to_owned));
            page.fills.lock().expect("a lock").push(payload);
            page.fill.lock().expect("a lock").clone().ok_or_else(|| Fail::new(format!("connection reset while sending {PAN}")))
        })
    }
}

struct Place {
    vault: Arc<Safe>,
    dir: std::path::PathBuf,
}
impl Host for Place {
    fn dir(&self) -> std::path::PathBuf {
        self.dir.clone()
    }
    fn vault(&self) -> Arc<dyn bk_core::Vault> {
        self.vault.clone()
    }
}

fn turn() -> Turn {
    Turn { chat_id: "one".into(), bot_id: "pip".into(), bot_name: "Pip".into(), fork_id: "main".into(), run_id: "run-1".into(), task: 1 }
}

fn args() -> Value {
    json!({"intent": "purchase", "credentialType": "wallet", "amount": 4200, "currency": "usd", "context": "Buy the book the owner asked for.", "merchantName": "Shop",
        "merchantUrl": "https://shop.test/checkout", "tabId": 7, "browser": "native"})
}

fn machine() -> (Arc<AgentPayments>, Arc<Page>, Arc<Safe>) {
    let page = Arc::new(Page::default());
    *page.fill.lock().expect("a lock") = Some(json!({"filled": true, "submitted": true, "receipt": null, "pageTotal": 4200}));
    let dir = tempfile::tempdir().expect("a folder");
    let vault = Arc::new(Safe::default());
    let host = Arc::new(Place { vault: vault.clone(), dir: dir.path().to_path_buf() });
    let env = Arc::new(World { page: page.clone(), dir });
    let agent = AgentPayments::new(AgentConfig {
        env,
        host,
        link: Arc::new(|| None),
        shop: None,
        poll_interval: Duration::from_millis(10),
        poll_timeout_ms: 1000,
        now: Arc::new(bk_base::now_ms),
    });
    (agent, page, vault)
}

/// Waits until the card of the review is on the screen and gives its surface id.
async fn surface(page: &Page) -> String {
    for _ in 0..400 {
        if let Some(first) = page.reviews.lock().expect("a lock").first() {
            let text = first.to_string();
            let at = text.find("\"surfaceId\":\"").expect("a surface") + 13;
            return text[at..].split('"').next().expect("an id").to_owned();
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("no review was drawn");
}

fn action(name: &str, context: Value) -> Value {
    json!({"name": name, "sourceComponentId": name, "actionId": "a-1", "context": context})
}

fn surface_of(id: &str) -> Value {
    json!({"surfaceId": id, "ownerBotId": "pip"})
}

/// Waits for a review other than `seen`, as a second purchase draws one, and gives its surface id.
async fn next_surface(page: &Page, seen: &str) -> String {
    for _ in 0..400 {
        for review in page.reviews.lock().expect("a lock").iter() {
            let text = review.to_string();
            let Some(at) = text.find("\"surfaceId\":\"").map(|at| at + 13) else { continue };
            let id = text[at..].split('"').next().expect("an id");
            if id != seen {
                return id.to_owned();
            }
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("no second review was drawn");
}

/// The person opens Wallet and answers. Returns what the review showed.
async fn answer(agent: &Arc<AgentPayments>, id: &str, decision: &str) -> Value {
    let opened = agent.review_action("one", "main", &surface_of(id), &action("payment_wallet", json!({"openWallet": true}))).expect("opened");
    let view = opened.answer.at("walletReview").clone();
    let key = view.list("cards").first().and_then(|card| card.text("key")).expect("a card").to_owned();
    let context = if decision == "approve" {
        json!({"review": view.at("review").clone(), "decision": "approve", "card": key})
    } else {
        json!({"review": view.at("review").clone(), "decision": "deny"})
    };
    agent.review_action("one", "main", &surface_of(id), &action("payment_wallet", context)).expect("answered");
    view
}

#[tokio::test]
async fn nothing_is_paid_before_the_person_answers_and_the_card_names_the_exact_order() {
    let (agent, page, _) = machine();
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let id = surface(&page).await;
    assert!(page.fills.lock().expect("a lock").is_empty(), "no card is written before the answer");
    let card = page.reviews.lock().expect("a lock")[0].to_string();
    assert!(card.contains("Shop") && card.contains("$42.00") && card.contains("Wallet"), "{card}");
    let view = answer(&agent, &id, "approve").await;
    assert_eq!(view.text("total"), Some("$42.00 USD"));
    assert_eq!(view.text("merchant"), Some("Shop"));
    let done: Value = serde_json::from_str(&asked.await.expect("joined").expect("paid")).expect("json");
    assert_eq!(done.at("ordered"), &json!(false), "only a confirmed receipt makes it an order");
    assert_eq!(page.fills.lock().expect("a lock").len(), 1);
}

#[tokio::test]
async fn a_scheduled_order_does_not_block_a_purchase_made_now() {
    let (agent, page, _) = machine();
    let mut later = args();
    later["plan"] = json!({"executeAt": bk_base::time::iso(bk_base::now_ms() + 3_600_000), "maxAmount": 4200});
    let planned = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &later).await })
    };
    let id = surface(&page).await;
    answer(&agent, &id, "approve").await;
    let planned: Value = serde_json::from_str(&planned.await.expect("joined").expect("planned")).expect("json");
    assert!(planned.text("planId").is_some(), "{planned}");
    let now = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let fresh = next_surface(&page, &id).await;
    assert!(page.fills.lock().expect("a lock").is_empty(), "nothing is written for either before its time or its answer");
    answer(&agent, &fresh, "deny").await;
    let done: Value = serde_json::from_str(&now.await.expect("joined").expect("answered")).expect("json");
    assert_eq!(done.text("status"), Some("denied"), "{done}");
}

#[tokio::test]
async fn a_refusal_in_wallet_pays_nothing() {
    let (agent, page, _) = machine();
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let id = surface(&page).await;
    answer(&agent, &id, "deny").await;
    let done: Value = serde_json::from_str(&asked.await.expect("joined").expect("answered")).expect("json");
    assert_eq!(done.text("status"), Some("denied"));
    assert!(page.fills.lock().expect("a lock").is_empty());
}

#[tokio::test]
async fn a_changed_total_after_approval_is_not_paid() {
    let (agent, page, _) = machine();
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let id = surface(&page).await;
    *page.later_amount.lock().expect("a lock") = Some(4300);
    answer(&agent, &id, "approve").await;
    let done: Value = serde_json::from_str(&asked.await.expect("joined").expect("answered")).expect("json");
    assert_eq!(done.text("status"), Some("invalid"));
    assert_eq!(done.text("reason"), Some("order_mismatch"));
    assert_eq!(done.at("retry"), &json!(false));
    assert!(page.fills.lock().expect("a lock").is_empty(), "the card never reached the page");
}

#[tokio::test]
async fn an_approval_is_used_once_and_a_lost_reply_is_never_sent_again() {
    let (agent, page, _) = machine();
    *page.fill.lock().expect("a lock") = None;
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let id = surface(&page).await;
    answer(&agent, &id, "approve").await;
    let done: Value = serde_json::from_str(&asked.await.expect("joined").expect("answered")).expect("json");
    assert_eq!(done.text("status"), Some("uncertain"));
    assert_eq!(done.at("ordered"), &json!(false));
    assert_eq!(page.fills.lock().expect("a lock").len(), 1);
    let handle = done.text("handle").expect("a handle").to_owned();
    let again = agent.call_tool(&turn(), "payment_fill", &json!({"handle": handle, "tabId": 7, "submit": true})).await.expect_err("refused");
    assert_eq!(again.message, "Payment handle is no longer active.");
    // The same cart asked for again is a purchase of its own: it gets a review and pays nothing without the person.
    let second = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let fresh = next_surface(&page, &id).await;
    assert_eq!(page.fills.lock().expect("a lock").len(), 1, "the card was written once and only once");
    *page.fill.lock().expect("a lock") = Some(json!({"filled": true, "submitted": true, "receipt": null, "pageTotal": 4200}));
    answer(&agent, &fresh, "approve").await;
    let done: Value = serde_json::from_str(&second.await.expect("joined").expect("paid")).expect("json");
    assert_eq!(done.text("status"), Some("submitted"));
    let purchases = page.purchases.lock().expect("a lock").clone();
    assert!(matches!(purchases.as_slice(), [Some(first), Some(second)] if first != second), "{purchases:?}");
}

/// The text without what is random in it: a security code has three digits, and an id or a time in
/// milliseconds holds the same three by chance now and then.
fn without_ids_and_times(text: &str) -> String {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '-';
    text.split_inclusive(|c| !word(c))
        .map(|part| {
            let held = part.trim_end_matches(|c| !word(c));
            let id =
                held.len() == 36 && held.split('-').map(str::len).eq([8, 4, 4, 4, 12]) && held.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-');
            let time = held.len() == 13 && held.starts_with("17") && held.bytes().all(|byte| byte.is_ascii_digit());
            if id || time { &part[held.len()..] } else { part }
        })
        .collect()
}

#[tokio::test]
async fn the_card_goes_only_to_the_page_and_never_into_an_answer_a_card_or_a_log() {
    let (agent, page, vault) = machine();
    *page.fill.lock().expect("a lock") = None;
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let id = surface(&page).await;
    answer(&agent, &id, "approve").await;
    let done = asked.await.expect("joined").expect("answered");
    let everything = format!("{done}{}", page.reviews.lock().expect("a lock").iter().map(Value::to_string).collect::<String>());
    let everything = without_ids_and_times(&everything);
    for secret in [PAN, CVC, "4242 4242 4242 9876"] {
        assert!(!everything.contains(secret), "{secret} leaked");
    }
    let sent = page.fills.lock().expect("a lock")[0].at("card").clone();
    assert_eq!(sent.text("number"), Some(PAN));
    assert_eq!(sent.text("cvc"), Some(CVC));
    assert!(page.remembered.lock().expect("a lock").iter().any(|secret| secret == PAN), "the number is kept out of later text");
    assert!(vault.entries.lock().expect("a lock").values().all(|(secret, _)| !secret.contains(PAN)), "the card isn't copied into the vault by a payment");
}

#[tokio::test]
async fn a_tab_on_another_site_is_refused() {
    let (agent, _, _) = machine();
    let mut other = args();
    other["merchantUrl"] = json!("https://evil.test/checkout");
    let refused = agent.call_tool(&turn(), "payment_request", &other).await.expect_err("refused");
    assert!(!refused.message.is_empty());
}

#[tokio::test]
async fn a_request_for_another_amount_than_the_page_shows_is_refused() {
    let (agent, page, _) = machine();
    let mut other = args();
    other["amount"] = json!(4100);
    let refused = agent.call_tool(&turn(), "payment_request", &other).await.expect_err("refused");
    assert_eq!(refused.code.as_deref(), Some("total_mismatch"));
    assert!(page.fills.lock().expect("a lock").is_empty());
}

#[tokio::test]
async fn a_review_in_another_turn_cannot_be_used() {
    let (agent, page, _) = machine();
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let id = surface(&page).await;
    let handle = agent.protecting_screen();
    assert!(handle, "a review in the open protects the screen");
    let other_bot = Turn { bot_id: "other".into(), ..turn() };
    let refused = agent.call_tool(&other_bot, "payment_status", &json!({"handle": "pay_unknown"})).await.expect_err("refused");
    assert_eq!(refused.message, "Unknown or expired payment handle for this chat.");
    answer(&agent, &id, "deny").await;
    let _ = asked.await;
    assert!(!agent.protecting_screen());
}

#[tokio::test]
async fn only_the_owner_is_given_the_tools_and_a_teammate_never_pays() {
    struct Teammate;
    impl Env for Teammate {
        fn check_turn(&self, _: &Turn) -> Result<(), Fail> {
            Err(Fail::new("Payments require a live, private, interactive owner chat."))
        }
        fn owner_turn(&self, _: &Turn) -> bool {
            false
        }
    }
    let dir = tempfile::tempdir().expect("a folder");
    let vault = Arc::new(Safe::default());
    let host = Arc::new(Place { vault, dir: dir.path().to_path_buf() });
    let agent = AgentPayments::new(AgentConfig {
        env: Arc::new(Teammate),
        host,
        link: Arc::new(|| None),
        shop: None,
        poll_interval: Duration::from_millis(10),
        poll_timeout_ms: 1000,
        now: Arc::new(bk_base::now_ms),
    });
    assert!(agent.tools_for(&turn(), false).is_empty(), "a teammate is given no payment tool");
    assert_eq!(agent.tools_for(&turn(), true).len(), 5, "the catalog lists them all");
    let refused = agent.call_tool(&turn(), "payment_request", &args()).await.expect_err("refused");
    assert_eq!(refused.message, "Payments require a live, private, interactive owner chat.");
}

#[tokio::test]
async fn an_amount_that_is_not_whole_minor_units_never_gets_a_review() {
    let (agent, page, _) = machine();
    for bad in [
        json!(42.5),
        json!(0),
        json!(-100),
        json!("42.00"),
        json!("4,200"),
        json!("4.2e3"),
        json!(true),
        json!([4200]),
        json!(9_007_199_254_740_993_i64),
        json!(i64::MIN),
    ] {
        let mut other = args();
        other["amount"] = bad.clone();
        assert!(agent.call_tool(&turn(), "payment_request", &other).await.is_err(), "{bad}");
    }
    assert!(page.reviews.lock().expect("a lock").is_empty());
    assert!(page.fills.lock().expect("a lock").is_empty());
}

#[tokio::test]
async fn canceling_while_the_card_waits_pays_nothing_and_frees_the_screen() {
    let (agent, page, _) = machine();
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let _ = surface(&page).await;
    assert!(agent.protecting_screen());
    agent.cancel(Some("one"));
    let done = tokio::time::timeout(Duration::from_secs(5), asked).await.expect("it ends").expect("joined");
    assert!(done.is_err() || serde_json::from_str::<Value>(&done.expect("text")).expect("json").text("status") != Some("approved"));
    assert!(page.fills.lock().expect("a lock").is_empty());
    assert!(!agent.protecting_screen());
}

#[tokio::test]
async fn a_review_answered_for_another_chat_does_nothing() {
    let (agent, page, _) = machine();
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    let id = surface(&page).await;
    let stray = agent.review_action("elsewhere", "main", &surface_of(&id), &action("payment_wallet", json!({"openWallet": true})));
    assert!(stray.is_err(), "another chat can't open this review");
    assert!(page.fills.lock().expect("a lock").is_empty());
    answer(&agent, &id, "deny").await;
    let _ = asked.await;
}

#[tokio::test]
async fn prepare_an_incomplete_request_without_a_review_or_a_payment() {
    let (agent, page, _) = machine();
    let request = agent.tools_for(&turn(), false).into_iter().find(|tool| tool.name == "payment_request").unwrap();
    assert_eq!(request.parameters.at("required"), &json!(["intent"]));
    assert!(request.parameters.at("properties").at("intent").list("enum").contains(&json!("prepare")));
    let mut complete = args();
    complete["intent"] = json!("prepare");
    for draft in [json!({"intent":"prepare","credential_type":" wallet ","lineItems":[{"name":"Book"}]}), complete] {
        let result: Value = serde_json::from_str(&agent.call_tool(&turn(), "payment_request", &draft).await.unwrap()).unwrap();
        assert_eq!(result.text("status"), Some("draft"));
        assert!(result.no("submitted") && result.no("ordered") && !result.has("handle"));
        if !draft.has("amount") {
            for key in ["amount", "currency", "merchantUrl", "tabId"] {
                assert!(result.list("missingFields").contains(&json!(key)), "{result}");
            }
        } else {
            assert_eq!(result.at("missingFields"), &json!([]));
        }
    }
    assert_eq!(page.inspections.load(Ordering::SeqCst), 0);
    assert!(page.reviews.lock().unwrap().is_empty() && page.fills.lock().unwrap().is_empty());
}

#[tokio::test]
async fn normalized_model_terms_still_need_the_owners_exact_review() {
    let (agent, page, _) = machine();
    let model = json!({"intent":"purchase","credentialType":"wallet","amount":" 4200 ","currency":" USD ",
        "merchantName":" Shop ", "merchantUrl":"https://shop.test/checkout", "tabId":"7", "browser":"native",
        "lineItems":[{"name":"Book","quantity":"1","unit_amount":"4200"}],
        "totals":[{"type":"total","amount":"4200","display_text":"Total"}]});
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &model).await })
    };
    let id = surface(&page).await;
    let view = answer(&agent, &id, "deny").await;
    assert_eq!(view.text("total"), Some("$42.00 USD"));
    assert_eq!(view.text("merchant"), Some("Shop"));
    assert!(asked.await.unwrap().unwrap().contains("denied"));
    assert!(page.fills.lock().unwrap().is_empty());
}

#[tokio::test]
async fn partial_item_claims_must_agree_with_the_independent_order() {
    let (agent, page, _) = machine();
    let mut model = args();
    model["lineItems"] = json!([{"name":"Book","quantity":"2"}]);
    assert!(agent.call_tool(&turn(), "payment_request", &model).await.is_err());
    model["lineItems"] = json!([{"name":"Book","unitAmount":"4200","unit_amount":1}]);
    assert!(agent.call_tool(&turn(), "payment_request", &model).await.is_err());
    model["lineItems"] = json!([{"name":"Book"}]);
    model["totals"] = json!([{"type":"fee","amount":"100"}]);
    assert!(agent.call_tool(&turn(), "payment_request", &model).await.is_err());
    model["totals"] = json!([{"type":"total","amount":"4201"}]);
    assert!(agent.call_tool(&turn(), "payment_request", &model).await.is_err());
    model["totals"] = json!([{"type":"total","amount":"4200"}]);
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &model).await })
    };
    let id = surface(&page).await;
    let view = answer(&agent, &id, "deny").await;
    assert_eq!(view.text("total"), Some("$42.00 USD"));
    asked.await.unwrap().unwrap();
    assert!(page.fills.lock().unwrap().is_empty());
}

#[tokio::test]
async fn select_profile_fields_without_disclosing_values_or_needing_an_address() {
    let (agent, page, vault) = machine();
    bk_payments::profile::wallet_save_profile(
        Some(vault.as_ref()),
        &json!({"revision":0,"contact":{"name":"Test Person","email":"test@example.invalid"},"addresses":[]}),
    )
    .unwrap();
    let mut input = json!({"action":"fill","tabId":"7","revision":"1","origin":"https://shop.test/",
        "fields":[{"name":"buyer_mail","source":"contact.email"},"shipping.city"]});
    let result = agent.call_tool(&turn(), "payment_profile", &input).await.unwrap();
    assert!(!result.contains("test@example.invalid") && !result.contains("untrusted"));
    let answer: Value = serde_json::from_str(&result).unwrap();
    assert_eq!(answer.at("missingFields"), &json!(["shipping.city"]));
    assert!(answer.no("submitted"));
    for (key, value) in [
        ("revision", json!(0)),
        ("addressId", json!("unavailable")),
        ("origin", json!("https://shop.test/another-checkout")),
        ("origin", json!("https://other.test")),
        ("fields", json!([{"source":"card.number","name":"buyer_mail"}])),
        ("fields", json!([{"source":"contact.email","name":"buyer_mail","value":"raw"}])),
    ] {
        let mut bad = input.clone();
        bad[key] = value;
        assert!(agent.call_tool(&turn(), "payment_profile", &bad).await.is_err());
    }
    input["fields"] = json!("both");
    agent.call_tool(&turn(), "payment_profile", &input).await.unwrap();
    input["fields"] = json!("shipping");
    let empty: Value = serde_json::from_str(&agent.call_tool(&turn(), "payment_profile", &input).await.unwrap()).unwrap();
    assert_eq!(empty.at("contactFilled"), &json!(0));
    assert_eq!(empty.at("missingFields"), &json!(["shipping.city"]));
    let profiles = page.profiles.lock().unwrap();
    assert_eq!(profiles.len(), 3);
    assert_eq!(profiles[2].at("contact"), &json!({}));
    assert!(profiles[2].at("address").is_null());
    assert_eq!(profiles[0].at("contact"), &json!({"email":"test@example.invalid"}));
    assert_eq!(profiles[0].at("fields")[0].text("name"), Some("buyer_mail"));
    assert!(profiles[0].at("address").is_null());
    assert_eq!(profiles[1].at("contact").text("name"), Some("Test Person"));
    assert!(page.fills.lock().unwrap().is_empty());
}

#[tokio::test]
async fn merchant_required_card_fields_are_actionable_and_cannot_be_replayed() {
    let (agent, page, _) = machine();
    *page.fill.lock().unwrap() =
        Some(json!({"filled":false,"submitted":false,"submitRefused":"missing_card_fields","missingFields":["postalCode","untrusted page text"]}));
    let asked = {
        let agent = agent.clone();
        tokio::spawn(async move { agent.call_tool(&turn(), "payment_request", &args()).await })
    };
    answer(&agent, &surface(&page).await, "approve").await;
    let result: Value = serde_json::from_str(&asked.await.unwrap().unwrap()).unwrap();
    assert_eq!(result.at("missingFields"), &json!(["postalCode"]));
    assert!(result.no("submitted") && result.no("retry"), "{result}");
    assert!(result.text("message").unwrap().contains("privately"));
    assert!(agent.call_tool(&turn(), "payment_fill", &json!({"handle":result.at("handle"),"tabId":"7","submit":true})).await.is_err());
    assert_eq!(page.fills.lock().unwrap().len(), 1);
}
