//! The Shop wallet (`shop-wallet.mjs`): attempts written down first, a lost reply never repeated,
//! and only the approved order counted.

mod common;

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Result, Value, json};
use bk_core::Vault;
use bk_payments::{
    host::Fut,
    quote::shop_quote,
    shop_client::{ShopService, Standing},
    shop_wallet::{ShopWallet, Steps, Who},
};
use common::Home;

type Handler = Box<dyn Fn(&str, &Value) -> Result<Value> + Send + Sync>;

struct Fake {
    calls: Mutex<Vec<(String, Value)>>,
    handler: Mutex<Handler>,
    standing: Mutex<Standing>,
}

impl Fake {
    fn new(handler: impl Fn(&str, &Value) -> Result<Value> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            handler: Mutex::new(Box::new(handler)),
            standing: Mutex::new(Standing { connected: true, can_connect: true, can_pay: true, can_grant: true }),
        })
    }
    fn names(&self) -> Vec<String> {
        self.calls.lock().expect("a lock").iter().map(|(name, _)| name.clone()).collect()
    }
}

impl ShopService for Fake {
    fn status(&self) -> Fut<'_, Result<Standing>> {
        let standing = *self.standing.lock().expect("a lock");
        Box::pin(async move { Ok(standing) })
    }
    fn call<'a>(&'a self, name: &'a str, args: Value, _deadline: Option<Duration>) -> Fut<'a, Result<Value>> {
        self.calls.lock().expect("a lock").push((name.to_owned(), args.clone()));
        let result = (self.handler.lock().expect("a lock"))(name, &args);
        Box::pin(async move { result })
    }
    fn connect(&self) -> Fut<'_, Result<Value>> {
        Box::pin(async { Ok(json!({"approvalUrl": "https://accounts.shop.app/oauth/authorize?x=1"})) })
    }
    fn disconnect(&self) -> Fut<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn close(&self) {}
}

fn source() -> Value {
    json!({"shop": "tea.myshopify.com", "origin": "https://tea.myshopify.com", "id": "gid://shopify/Checkout/example"})
}

fn doc() -> Value {
    json!({
        "id": "gid://shopify/Checkout/example", "status": "ready_for_complete", "currency": "USD", "totals": [{"type": "total", "amount": 2100}],
        "messages": [{"type": "warning", "code": "checkout_summary", "content": "**One bag**"}],
        "line_items": [{"item": {"id": "gid://shopify/ProductVariant/17", "price": 2100, "title": "Tea"}, "quantity": 1}],
        "payment": {"instruments": [{"id": "selected", "type": "shop_pay", "handler_id": "shop_pay", "display": {"last_digits": "1111"}}]},
    })
}

fn receipt() -> Value {
    let mut done = doc();
    done["status"] = json!("completed");
    done["order"] = json!({"id": "gid://shopify/Order/58"});
    done
}

fn wallet(client: Arc<Fake>) -> (Arc<ShopWallet>, Arc<Home>) {
    let (wallet, home, _) = timed(client, Home::new());
    (wallet, home)
}

/// A wallet whose clock is in the test's hands.
fn timed(client: Arc<Fake>, home: Arc<Home>) -> (Arc<ShopWallet>, Arc<Home>, Arc<AtomicI64>) {
    home.vault.put("shop-wallet-session", "session-secret", Default::default()).expect("kept");
    let now = Arc::new(AtomicI64::new(1_800_000_000_000));
    let clock = now.clone();
    (Arc::new(ShopWallet::new(home.clone(), client, Arc::new(move || clock.load(Ordering::SeqCst)))), home, now)
}

const QUIET: Steps<'static> = Steps { active: &|| Ok(()), dispatch: &|| {}, escalate: &|_| {} };

fn who() -> Who<'static> {
    Who { chat_id: "c", bot_id: "b", active_fork: None }
}

#[tokio::test]
async fn an_order_is_confirmed_by_the_receipt_and_only_by_it() {
    let current = Arc::new(Mutex::new(doc()));
    let seen = current.clone();
    let client = Fake::new(move |name, _| Ok(if name == "complete_checkout" { receipt() } else { seen.lock().expect("a lock").clone() }));
    let (wallet, home) = wallet(client.clone());
    let quote = shop_quote(&doc(), &source(), bk_base::now_ms()).expect("a quote");
    let key = quote.cards[0].text("key").unwrap_or("").to_owned();
    // A checkout that changed since it was shown is not paid.
    *current.lock().expect("a lock") = {
        let mut changed = doc();
        changed["fulfillment"] = json!({"destination": "changed"});
        changed
    };
    let error = wallet.complete(&source(), &quote, &key, &who(), &QUIET).await.expect_err("refused");
    assert!(error.message().contains("changed"), "{}", error.message());
    assert!(!client.names().contains(&"complete_checkout".to_owned()), "nothing was sent");
    assert!(wallet.ledger().expect("a ledger").list().expect("a list").is_empty(), "nothing was written down");
    *current.lock().expect("a lock") = doc();
    let done = wallet.complete(&source(), &quote, &key, &who(), &QUIET).await.expect("paid");
    assert_eq!((done.text("status"), done.text("orderId"), done.at("ordered")), (Some("ordered"), Some("58"), &json!(true)));
    let id = done.text("id").expect("an id").to_owned();
    // The binding is in the vault, and it names no card.
    let binding = home.vault.get(&format!("shop-receipt-{id}")).expect("a binding");
    assert!(binding.contains("gid://shopify/Checkout/example") && !binding.contains("1111"));
    // Later reads refresh the state of the same order, and never write again.
    for (order, status) in [
        (json!({"id": "gid://shopify/Order/59", "status": "canceled"}), "ordered"),
        (json!({"id": "gid://shopify/Order/58", "status": "partially_refunded"}), "partially_refunded"),
        (json!({"id": "gid://shopify/Order/58", "status": "refunded"}), "refunded"),
    ] {
        let mut later = receipt();
        later["order"] = order;
        *current.lock().expect("a lock") = later;
        wallet.verify(&id).await.expect("verified");
        assert_eq!(wallet.outcome(&id).expect("an outcome").text("status"), Some(status));
    }
    assert_eq!(client.names().iter().filter(|name| *name == "complete_checkout").count(), 1);
}

#[tokio::test]
async fn a_lost_reply_is_uncertain_and_never_sent_again() {
    let reads = Arc::new(Mutex::new(0));
    let counted = reads.clone();
    let client = Fake::new(move |name, _| match name {
        "complete_checkout" => Err(bk_base::Error::new("connection dropped")),
        _ => {
            *counted.lock().expect("a lock") += 1;
            Ok(doc())
        }
    });
    let (wallet, home) = wallet(client.clone());
    let quote = shop_quote(&doc(), &source(), bk_base::now_ms()).expect("a quote");
    let key = quote.cards[0].text("key").unwrap_or("").to_owned();
    let started = Arc::new(Mutex::new(Vec::new()));
    let log = started.clone();
    let kept = home.vault.clone();
    let dispatch = move || {
        // By the time the request leaves, the attempt and its binding are already written down.
        log.lock().expect("a lock").push(kept.entries.lock().expect("a lock").keys().cloned().collect::<Vec<_>>());
    };
    let steps = Steps { active: &|| Ok(()), dispatch: &dispatch, escalate: &|_| {} };
    let done = wallet.complete(&source(), &quote, &key, &who(), &steps).await.expect("an outcome");
    assert_eq!((done.text("status"), done.at("ordered"), done.at("retry")), (Some("uncertain"), &json!(false), &json!(false)));
    assert!(started.lock().expect("a lock")[0].iter().any(|id| id.starts_with("shop-receipt-")));
    assert_eq!(client.names().iter().filter(|name| *name == "complete_checkout").count(), 1);
    // The same checkout is never reserved twice.
    let again = wallet.complete(&source(), &quote, &key, &who(), &QUIET).await.expect_err("refused");
    assert_eq!(again.message(), "Already attempted. Check the existing order in Wallet.");
    assert_eq!(client.names().iter().filter(|name| *name == "complete_checkout").count(), 1);
}

#[tokio::test]
async fn a_locked_vault_stops_before_anything_is_written() {
    let client = Fake::new(|_, _| Ok(doc()));
    let (wallet, _home) = wallet(client.clone());
    let quote = shop_quote(&doc(), &source(), bk_base::now_ms()).expect("a quote");
    let key = quote.cards[0].text("key").unwrap_or("").to_owned();
    let locked = Home::locked();
    let (wallet_locked, _, _) = timed(client.clone(), locked);
    let error = wallet_locked.complete(&source(), &quote, &key, &who(), &QUIET).await.expect_err("refused");
    assert_eq!(error.message(), "Unlock Wallet before placing this order.");
    assert!(wallet_locked.ledger().expect("a ledger").list().expect("a list").is_empty());
    assert!(!client.names().contains(&"complete_checkout".to_owned()));
    drop(wallet);
}

#[tokio::test]
async fn a_grant_needs_the_stores_limits_and_an_intent_and_waits_for_the_person_in_shop() {
    let client = Fake::new(|name, args| match name {
        "get_account" => Ok(json!({"spend_permissions": [], "preferred_instrument_id": "card_1"})),
        "create_spend_permission" => Ok(json!({"status": "pending", "id": "perm_1", "continue_url": "https://shop.app/approve/1", "echo": args.clone()})),
        _ => Ok(doc()),
    });
    let (wallet, _home) = wallet(client.clone());
    let intent =
        "Weekly tea and coffee for the office kitchen, ordered by the assistant when the cupboard is low and never more than a few bags at once, as asked.";
    let base = json!({"action": "grant", "shop": "tea.myshopify.com", "currency": "USD", "perOrder": 3000, "limit": 5000, "period": "week", "intent": intent});
    for (field, value) in [
        ("shop", json!("tea.example.com")),
        ("currency", json!("usd")),
        ("perOrder", json!(6000)),
        ("limit", json!(0)),
        ("period", json!("year")),
        ("intent", json!("too short")),
    ] {
        let mut bad = base.clone();
        bad[field] = value;
        assert!(wallet.action(&bad).await.is_err(), "{field}");
    }
    assert!(client.names().iter().all(|name| name != "create_spend_permission"));
    let shown = wallet.action(&base).await.expect("granted");
    assert_eq!(shown.text("approvalUrl"), Some("https://shop.app/approve/1"));
    assert_eq!(shown.text("notice"), Some("Approve in Shop, then refresh Wallet."));
    let asked = client.calls.lock().expect("a lock").iter().find(|(name, _)| name == "create_spend_permission").cloned().expect("asked").1;
    assert_eq!(asked["spend_permission"]["period"], json!({"interval": "P1W"}));
    assert_eq!(asked["spend_permission"]["shops"], json!(["tea.myshopify.com"]));
    assert_eq!(shown.at("permissions")[0].at("active"), &json!(false), "not active until Shop says so");
    let mut off = shown.at("permissions")[0].clone();
    off["active"] = json!(false);
    let id = off.text("id").expect("an id").to_owned();
    let revoked = wallet.action(&json!({"action": "revoke", "id": id})).await.expect("revoked");
    assert_eq!(revoked.text("notice"), Some("Stopped on this computer. Remove the permission in Shop to revoke it there."));
    assert_eq!(revoked.at("permissions"), &json!([]));
    assert_eq!(wallet.action(&json!({"action": "nope"})).await.expect_err("refused").message(), "Choose a Wallet action.");
    assert!(wallet.action(&json!("x")).await.is_err());
}

#[tokio::test]
async fn a_scheduled_check_tells_the_owner_chat_when_the_order_is_known() {
    let current = Arc::new(Mutex::new(doc()));
    let seen = current.clone();
    let client =
        Fake::new(move |name, _| if name == "complete_checkout" { Err(bk_base::Error::new("dropped")) } else { Ok(seen.lock().expect("a lock").clone()) });
    let (wallet, home, now) = timed(client, Home::new());
    let quote = shop_quote(&doc(), &source(), 1_800_000_000_000).expect("a quote");
    let key = quote.cards[0].text("key").unwrap_or("").to_owned();
    let done = wallet.complete(&source(), &quote, &key, &who(), &QUIET).await.expect("an outcome");
    let id = done.text("id").expect("an id").to_owned();
    assert_eq!(done.text("status"), Some("uncertain"));
    *current.lock().expect("a lock") = receipt();
    wallet.scan().await;
    assert_eq!(wallet.outcome(&id).expect("an outcome").text("status"), Some("uncertain"), "an attempt that is not due yet is not looked at");
    assert!(home.said.lock().expect("a lock").is_empty());
    now.fetch_add(601_000, Ordering::SeqCst);
    wallet.scan().await;
    assert_eq!(wallet.outcome(&id).expect("an outcome").text("status"), Some("ordered"));
    let said = home.said.lock().expect("a lock").clone();
    assert_eq!(said.len(), 1);
    assert!(said[0].starts_with("c|b|") && said[0].ends_with("|tea.myshopify.com order 58: ordered."), "{}", said[0]);
}

#[tokio::test]
async fn an_unanswered_check_gives_up_with_a_warning_instead_of_guessing() {
    let client = Fake::new(move |name, _| if name == "complete_checkout" { Err(bk_base::Error::new("dropped")) } else { Err(bk_base::Error::new("down")) });
    // The first read, before paying, must work, so the quote is made from a good document.
    let good = Arc::new(Mutex::new(true));
    let flag = good.clone();
    *client.handler.lock().expect("a lock") = Box::new(move |name, _| {
        if name == "complete_checkout" {
            Err(bk_base::Error::new("dropped"))
        } else if *flag.lock().expect("a lock") {
            Ok(doc())
        } else {
            Err(bk_base::Error::new("down"))
        }
    });
    let (wallet, home, now) = timed(client, Home::new());
    let quote = shop_quote(&doc(), &source(), 1_800_000_000_000).expect("a quote");
    let key = quote.cards[0].text("key").unwrap_or("").to_owned();
    let done = wallet.complete(&source(), &quote, &key, &who(), &QUIET).await.expect("an outcome");
    let id = done.text("id").expect("an id").to_owned();
    *good.lock().expect("a lock") = false;
    now.fetch_add(601_000, Ordering::SeqCst);
    wallet.scan().await;
    // The first look is pushed out to half an hour after the attempt; a second finds nothing and stops.
    now.fetch_add(1_300_000, Ordering::SeqCst);
    wallet.scan().await;
    assert_eq!(wallet.outcome(&id).expect("an outcome").text("status"), Some("uncertain"));
    let said = home.said.lock().expect("a lock").clone();
    assert_eq!(said.len(), 1);
    assert!(said[0].ends_with("No matching receipt from tea.myshopify.com."), "{}", said[0]);
}
