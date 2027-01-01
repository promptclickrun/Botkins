//! The payment machine with a card from Link (`link-shopping.test.mjs`): each request for a purchase
//! is its own, with a browser, a chat and a Link that are fakes.

mod common;

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use bk_base::{Error, Json, JsonMut as _, Value, json};
use bk_core::Vault as _;
use bk_payments::{
    agent::{AgentConfig, AgentPayments},
    agent_env::{Device, Env, Fail, Tab, Turn},
    host::{Fut, Host},
    http::{Http, Reply, Request},
    link::{LinkConfig, LinkWallet, NoEvents},
};
use common::{Home, reply};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// Link: it makes spend requests and says what the person decided about them.
#[derive(Default)]
struct Link {
    /// The bodies of the spend requests that were asked for.
    asked: Mutex<Vec<Value>>,
    /// The spend requests made, newest last.
    made: Mutex<Vec<Value>>,
    /// The next creation waits here, and then its connection is lost.
    hold: Mutex<Option<oneshot::Receiver<()>>>,
}

impl Link {
    fn decide(&self, status: &str) {
        self.made.lock().expect("a lock").last_mut().expect("a spend request").put("status", status);
    }

    fn keys(&self) -> Vec<String> {
        self.asked.lock().expect("a lock").iter().map(|body| body.text("idempotency_key").unwrap_or("").to_owned()).collect()
    }
}

struct Net(Arc<Link>);
impl Http for Net {
    fn send(&self, request: Request) -> bk_core::BoxFuture<bk_base::Result<Reply>> {
        let link = self.0.clone();
        Box::pin(async move {
            let url = url::Url::parse(&request.url).expect("a URL");
            match (request.method, url.path()) {
                (_, "/userinfo") => Ok(reply(200, &json!({"agent_wallet_step_up": {"status": "complete"}}))),
                ("POST", "/spend_requests") => {
                    let body: Value = serde_json::from_slice(request.body.as_deref().unwrap_or_default()).expect("JSON");
                    link.asked.lock().expect("a lock").push(body.clone());
                    let held = link.hold.lock().expect("a lock").take();
                    if let Some(held) = held {
                        let _ = held.await;
                        return Err(Error::new("connection closed"));
                    }
                    let mut made = body;
                    let id = format!("lsrq_{}", link.made.lock().expect("a lock").len() + 1);
                    made.put("id", id.as_str());
                    made.put("status", "pending_approval");
                    made.put("approval_url", format!("https://app.link.com/approve/{id}"));
                    link.made.lock().expect("a lock").push(made.clone());
                    Ok(reply(200, &made))
                }
                ("GET", path) => {
                    let id = path.rsplit('/').next().unwrap_or("");
                    let mut found = link.made.lock().expect("a lock").iter().find(|made| made.text("id") == Some(id)).cloned().expect("a spend request");
                    if url.query().is_some_and(|query| query.contains("include")) {
                        found.put("card", json!({"brand": "visa", "number": "4242424242429876", "cvc": "847", "exp_month": 12, "exp_year": 2099}));
                    }
                    Ok(reply(200, &found))
                }
                _ => Err(Error::new("Unexpected endpoint")),
            }
        })
    }
}

#[derive(Default)]
struct Page {
    /// What the browser says to the fill; None is a dropped connection.
    fill: Mutex<Option<Value>>,
    fills: Mutex<Vec<Value>>,
    reviews: Mutex<Vec<Value>>,
    /// The tab holds a payment, so the browser keeps its address back.
    locked: AtomicBool,
}

struct World {
    page: Arc<Page>,
    dir: tempfile::TempDir,
}

fn checkout() -> Value {
    json!({"supported": true, "supportsOrderGuard": true, "requiredCardFields": [],
        "checkout": {"verified": true, "origin": "https://shop.test", "amount": 4200, "currency": "USD", "checkoutId": "c-1", "merchantName": "Shop",
            "lineItems": [{"name": "Book", "variant": null, "quantity": 1, "unitAmount": 4200}], "totals": [{"type": "total", "displayText": "Total", "amount": 4200}], "delivery": "Pickup"}})
}

impl Env for World {
    fn check_turn(&self, _: &Turn) -> Result<(), Fail> {
        Ok(())
    }
    fn owner_turn(&self, _: &Turn) -> bool {
        true
    }
    fn dir(&self) -> Option<std::path::PathBuf> {
        Some(self.dir.path().to_path_buf())
    }
    fn post_review(&self, _: &Turn, messages: Vec<Value>) {
        self.page.reviews.lock().expect("a lock").push(Value::Array(messages));
    }
    fn remember_secrets(&self, _: &[String], _: i64) {}
    fn devices(&self) -> Vec<Device> {
        vec![Device { id: "native".into(), name: Some("Botkins".into()), profile: None, connected: true, enabled: true, native: true }]
    }
    fn tabs<'a>(&'a self, _: &'a str) -> Fut<'a, Result<Vec<Tab>, Error>> {
        let locked = self.page.locked.load(Ordering::SeqCst);
        let url = if locked { "" } else { "https://shop.test/checkout" };
        Box::pin(async move { Ok(vec![Tab { id: 7, url: url.into(), payment_locked: locked }]) })
    }
    fn can_inspect(&self) -> bool {
        true
    }
    fn inspect<'a>(&'a self, _: &'a str, _: Value, _: Option<&'a str>, _: &'a CancellationToken, _: Option<Duration>) -> Fut<'a, Result<Value, Fail>> {
        Box::pin(async { Ok(checkout()) })
    }
    fn fill_card<'a>(&'a self, _: &'a str, payload: Value, _: Option<&'a str>, _: &'a CancellationToken) -> Fut<'a, Result<Value, Fail>> {
        let page = self.page.clone();
        Box::pin(async move {
            page.fills.lock().expect("a lock").push(payload);
            page.fill.lock().expect("a lock").clone().ok_or_else(|| Fail::new("connection reset"))
        })
    }
}

fn turn() -> Turn {
    Turn { chat_id: "one".into(), bot_id: "pip".into(), bot_name: "Pip".into(), fork_id: "main".into(), run_id: "run-1".into(), task: 1 }
}

fn args() -> Value {
    json!({"intent": "purchase", "credentialType": "card", "amount": 4200, "currency": "usd", "merchantName": "Shop", "merchantUrl": "https://shop.test/checkout",
        "tabId": 7, "browser": "native",
        "context": "Buy the hardcover copy of the book the owner asked for, picked up in the store on Friday, paying forty-two dollars in total."})
}

fn machine() -> (Arc<AgentPayments>, Arc<Page>, Arc<Link>) {
    let page = Arc::new(Page::default());
    let link = Arc::new(Link::default());
    let home = Home::new();
    let tokens = json!({"access_token": "access", "refresh_token": "refresh", "token_type": "Bearer", "expires_at": bk_base::now_ms() + 3_600_000, "scope": "userinfo:read payment_methods.agentic"});
    home.vault.put("link-wallet-tokens", &tokens.to_string(), Default::default()).expect("kept");
    std::fs::write(home.dir().join("link-wallet.json"), json!({"connected": true, "tokenRef": "vault:link-wallet-tokens"}).to_string()).expect("written");
    let wallet = Arc::new(
        LinkWallet::new(LinkConfig {
            dir: home.dir(),
            vault: home.vault(),
            http: Arc::new(Net(link.clone())),
            auth_base_url: Some("http://127.0.0.1:9".to_owned()),
            api_base_url: Some("http://127.0.0.1:8".to_owned()),
            client_id: Some("lwlpk_test".to_owned()),
            client_name: None,
            host_name: "test-machine".to_owned(),
            now: Arc::new(bk_base::now_ms),
            events: Arc::new(NoEvents),
        })
        .expect("a wallet"),
    );
    let env = Arc::new(World { page: page.clone(), dir: tempfile::tempdir().expect("a folder") });
    let agent = AgentPayments::new(AgentConfig {
        env,
        host: home,
        link: Arc::new(move || Some(wallet.clone())),
        shop: None,
        poll_interval: Duration::from_millis(10),
        poll_timeout_ms: 3000,
        now: Arc::new(bk_base::now_ms),
    });
    (agent, page, link)
}

fn ask(agent: &Arc<AgentPayments>, args: Value) -> tokio::task::JoinHandle<Result<Value, Fail>> {
    let agent = agent.clone();
    tokio::spawn(async move { Ok(serde_json::from_str(&agent.call_tool(&turn(), "payment_request", &args).await?).expect("JSON")) })
}

async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..600 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{what} did not happen");
}

/// The surface of the newest review card.
fn surface(page: &Page) -> String {
    let text = page.reviews.lock().expect("a lock").last().expect("a review").to_string();
    let at = text.find("\"surfaceId\":\"").expect("a surface") + 13;
    text[at..].split('"').next().expect("an id").to_owned()
}

/// The person opens Link from the newest card.
fn review(agent: &Arc<AgentPayments>, page: &Page) {
    let action = json!({"name": "payment_review", "sourceComponentId": "payment_review", "actionId": "a-1", "context": {"openOnDevice": true}});
    agent.review_action("one", "main", &json!({"surfaceId": surface(page), "ownerBotId": "pip"}), &action).expect("opened");
}

async fn fill(agent: &Arc<AgentPayments>, handle: &str, submit: bool) -> Result<Value, Fail> {
    let text = agent.call_tool(&turn(), "payment_fill", &json!({"handle": handle, "tabId": 7, "submit": submit})).await?;
    Ok(serde_json::from_str(&text).expect("JSON"))
}

#[tokio::test]
async fn link_calls_made_at_once_share_one_spend_and_a_failed_creation_is_forgotten() {
    let (agent, page, link) = machine();
    let (lose, held) = oneshot::channel();
    *link.hold.lock().expect("a lock") = Some(held);
    let first = ask(&agent, args());
    until("the creation", || link.asked.lock().expect("a lock").len() == 1).await;
    let second = ask(&agent, args());
    tokio::time::sleep(Duration::from_millis(100)).await;
    lose.send(()).expect("waiting");
    let failed = first.await.expect("joined").expect_err("lost");
    assert_eq!(second.await.expect("joined").expect_err("lost").message, failed.message);
    assert_eq!(link.asked.lock().expect("a lock").len(), 1, "one creation for both calls");

    // Nothing of the failed creation is left in the way, and the card on screen answers a repeat call.
    let third = ask(&agent, args());
    until("the review", || !page.reviews.lock().expect("a lock").is_empty()).await;
    let shared = ask(&agent, args()).await.expect("joined").expect("answered");
    assert_eq!(shared.text("status"), Some("pending_approval"));
    link.decide("denied");
    let done = third.await.expect("joined").expect("answered");
    assert_eq!(done.text("status"), Some("denied"));
    assert_eq!(done.text("handle"), shared.text("handle"));
    assert_eq!(link.asked.lock().expect("a lock").len(), 2);
    assert!(page.fills.lock().expect("a lock").is_empty());
}

#[tokio::test]
async fn approving_in_link_alone_lets_payment_fill_place_the_order() {
    let (agent, page, link) = machine();
    *page.fill.lock().expect("a lock") = Some(json!({"filled": true, "submitted": true, "pageTotal": 4200,
        "receipt": {"verified": true, "status": "confirmed", "orderId": "order-17", "checkoutId": "c-1", "origin": "https://shop.test", "merchantName": "Shop",
            "amount": 4200, "currency": "usd"}}));
    let asked = ask(&agent, args());
    until("the review", || !page.reviews.lock().expect("a lock").is_empty()).await;
    link.decide("approved");
    let approved = asked.await.expect("joined").expect("approved");
    assert_eq!(approved.text("status"), Some("approved"), "{approved}");
    assert!(page.fills.lock().expect("a lock").is_empty(), "the card in the chat was not tapped, so nothing is filled yet");
    let done = fill(&agent, approved.text("handle").expect("a handle"), true).await.expect("placed");
    assert_eq!(done.at("ordered"), &json!(true), "{done}");
    assert_eq!(page.fills.lock().expect("a lock").len(), 1);
}

#[tokio::test]
async fn a_link_purchase_asked_again_after_any_end_is_a_purchase_of_its_own() {
    for (ended, outcome) in [
        ("invalid", Some(json!({"filled": false, "submitted": false, "submitRefused": "order_mismatch", "secretTabProtected": true}))),
        ("invalid", Some(json!({"filled": true, "submitted": false, "submitRefused": "amount_mismatch", "secretTabProtected": true}))),
        ("uncertain", None),
        ("submitted", Some(json!({"filled": true, "submitted": true, "receipt": null, "pageTotal": 4200}))),
    ] {
        let (agent, page, link) = machine();
        *page.fill.lock().expect("a lock") = outcome;
        let asked = ask(&agent, args());
        until("the review", || !page.reviews.lock().expect("a lock").is_empty()).await;
        review(&agent, &page);
        link.decide("approved");
        let old = asked.await.expect("joined").expect("answered");
        assert_eq!(old.text("status"), Some(ended), "{old}");
        let handle = old.text("handle").expect("a handle");
        // The page is not reloaded: the tab is still the protected one.
        page.locked.store(true, Ordering::SeqCst);

        let cards = page.reviews.lock().expect("a lock").len();
        let again = ask(&agent, args());
        until("a second spend request and its card", || link.made.lock().expect("a lock").len() == 2 && page.reviews.lock().expect("a lock").len() > cards)
            .await;
        assert_eq!(page.fills.lock().expect("a lock").len(), 1, "{ended}: nothing is paid before the person answers");
        link.decide("denied");
        let fresh = again.await.expect("joined").expect("answered");
        assert_ne!(fresh.text("handle"), Some(handle), "{ended}");
        let keys = link.keys();
        assert_ne!(keys[0], keys[1], "{ended}");
        assert_eq!(fill(&agent, handle, true).await.expect_err("refused").message, "Payment handle is no longer active.");
    }
}

#[tokio::test]
async fn a_filled_form_leaves_the_next_link_request_free() {
    let (agent, page, link) = machine();
    *page.fill.lock().expect("a lock") = Some(json!({"filled": true, "submitted": false, "pageTotal": 4200}));
    let asked = ask(&agent, args());
    until("the review", || !page.reviews.lock().expect("a lock").is_empty()).await;
    link.decide("approved");
    let approved = asked.await.expect("joined").expect("approved");
    let handle = approved.text("handle").expect("a handle");
    let done = fill(&agent, handle, false).await.expect("filled");
    assert_eq!(done.text("status"), Some("filled"), "{done}");

    let again = ask(&agent, args());
    until("a second spend request", || link.made.lock().expect("a lock").len() == 2).await;
    link.decide("denied");
    assert_ne!(again.await.expect("joined").expect("answered").text("handle"), Some(handle));
    assert_eq!(fill(&agent, handle, true).await.expect_err("refused").message, "Payment handle is no longer active.");
    assert_eq!(page.fills.lock().expect("a lock").len(), 1);
}

#[tokio::test]
async fn link_sees_verified_terms_only_after_a_real_request() {
    let (agent, page, link) = machine();
    let mut draft = args();
    draft["intent"] = json!("prepare");
    draft["context"] = json!("Book");
    let prepared = ask(&agent, draft.clone()).await.unwrap().unwrap();
    assert_eq!(prepared.at("missingFields"), &json!(["context"]));
    draft["intent"] = json!("purchase");
    assert_eq!(ask(&agent, draft).await.unwrap().unwrap_err().code.as_deref(), Some("context_too_short"));
    for (key, value) in [
        ("currency", json!("eur")),
        ("currency", json!(null)),
        ("amount", json!("50001")),
        ("test", json!("false")),
        ("merchant_name", json!("Different shop")),
        ("merchant_url", json!("https://other.test")),
        ("tab_id", json!(99)),
    ] {
        let mut other = args();
        other[key] = value;
        assert!(ask(&agent, other).await.unwrap().is_err(), "{key}");
    }
    assert!(link.keys().is_empty());
    let mut purchase = args();
    purchase["amount"] = json!("4200");
    purchase["tabId"] = json!("7");
    purchase["lineItems"] = json!([{"name":"Book"}]);
    purchase["totals"] = json!([{"type":"total","amount":"4200"}]);
    purchase["waitForApproval"] = json!(false);
    let pending = ask(&agent, purchase).await.unwrap().unwrap();
    assert_eq!(pending.text("status"), Some("pending_approval"));
    let body = link.asked.lock().unwrap()[0].clone();
    assert_eq!(body.at("amount"), &json!(4200));
    assert_eq!(body.at("totals")[0].text("display_text"), Some("Total"));
    assert_eq!(body.at("line_items")[0].at("unit_amount"), &json!(4200));
    assert_eq!(body.at("line_items")[0].at("quantity"), &json!(1));
    assert!(page.fills.lock().unwrap().is_empty());
}
