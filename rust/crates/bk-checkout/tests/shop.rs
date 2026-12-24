//! Shop checkout through the page's WebMCP, ported from `desktop/test/shop-browser.test.mjs`: the routing and the origin and path contract, and
//! the four operations on a real headless Chrome with a checkout page of the test's own making (`shop_page.html`, the fixture of the JavaScript test).

mod common;

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use async_trait::async_trait;
use bk_base::{Error, Json, Value, json};
use bk_browser::{
    policy::Resolver,
    router::{BrowserRouter, Context, NativeCheckout},
};
use bk_checkout::{
    native::install,
    shop::{ShopError, is_verified_shopify_checkout_path, run_shop_checkout, verify_shopify_checkout_origin},
};
use common::*;
use tokio_util::sync::CancellationToken;

const PAGE: &str = include_str!("shop_page.html");

/// The fixture's page, with its mode, its checkout and a script that runs last.
fn page(state: &Value, mode: &str, extra: &str) -> String {
    PAGE.replace("__MODE__", &json!(mode).to_string()).replace("__STATE__", &state.to_string()).replace("__EXTRA__", extra)
}

fn single() -> Value {
    json!({
        "ucp": {"version": "2026-08-25", "status": "success"},
        "id": "gid://shopify/Checkout/7f3a9e",
        "status": "ready_for_complete",
        "currency": "USD",
        "buyer": {"email": "buyer@example.invalid", "phone_number": ""},
        "line_items": [{"id": "gid://shopify/CartLine/line-1", "item": {"id": "gid://shopify/ProductVariant/12345678901", "title": "Crewneck Sweater", "price": 8800}, "quantity": 1}],
        "payment": {"instruments": [
            {"id": "saved_card_1", "type": "card", "selected": true, "display": {"brand": "visa", "last_digits": "4242"}},
            {"id": "saved_card_2", "type": "card", "selected": false, "display": {"brand": "mastercard", "last_digits": "8888"}}
        ]},
        "totals": [{"type": "total", "display_text": "Total", "amount": 10799}]
    })
}

fn multi(with_review: bool, current: &str) -> Value {
    let mut state = single();
    let all = if with_review { json!(["information", "shipping", "payment", "review"]) } else { json!(["information", "shipping", "payment"]) };
    state["webmcp"] = json!({"step": {"current": current, "all": all}});
    state
}

/// A browser on `routes` (path, body), opened at `start`.
async fn start(routes: Vec<(&'static str, String)>, start: &str) -> Option<Fixture> {
    Fixture::serving(
        move |path| {
            let path = path.split('?').next().unwrap_or("/");
            let body = routes.iter().find(|(known, _)| *known == path).map_or_else(|| "<!doctype html><p>Not found</p>".to_owned(), |(_, body)| body.clone());
            Some(("text/html", body))
        },
        start,
        None,
    )
    .await
}

/// The operation as the tool would send it, on the fixture's tab, with `extra` over it.
fn payload(fx: &Fixture, extra: Value) -> Value {
    with(&json!({"tabId": fx.tab_id, "origin": fx.origin}), extra)
}

async fn shop(fx: &Fixture, extra: Value) -> Result<Value, ShopError> {
    shop_as(fx, extra, &Context::default()).await
}

async fn shop_as(fx: &Fixture, extra: Value, context: &Context) -> Result<Value, ShopError> {
    run_shop_checkout(&fx.engine, &fx.payments, &payload(fx, extra), context).await
}

async fn get(fx: &Fixture) -> Value {
    shop(fx, json!({"operation": "get_checkout", "args": {}})).await.expect("the checkout is read")
}

fn op(name: &str, args: Value) -> Value {
    json!({"operation": name, "args": args})
}

async fn expect_code(result: impl std::future::Future<Output = Result<Value, ShopError>>, code: &str) -> ShopError {
    let error = result.await.expect_err(code);
    assert_eq!(error.code.as_deref(), Some(code), "{error:?}");
    error
}

struct Records(Arc<AtomicBool>);

#[async_trait]
impl NativeCheckout for Records {
    async fn payment_shop_checkout(&self, _payload: &Value, _context: &Context) -> Result<Value, Error> {
        self.0.store(true, Ordering::SeqCst);
        Ok(Value::Null)
    }
}

#[tokio::test]
async fn shop_checkout_is_native_interactive_owner_only_and_not_a_generic_browser_tool() {
    let dir = tempfile::tempdir().expect("a folder");
    let engine = engine(dir.path()).await;
    let called = Arc::new(AtomicBool::new(false));
    let router = BrowserRouter::new(Arc::new(|| None), Some(engine.clone()), Arc::new(|| true));
    router.set_checkout(Arc::new(Records(called.clone())));
    let payload = json!({"tabId": 1, "origin": "https://store.myshopify.com", "operation": "get_checkout", "args": {}});
    for id in [json!("builtin"), json!("chromium"), json!("extension-1"), Value::Null] {
        let error = router.payment_shop_checkout(&id, &payload, &Context::default()).await.expect_err("only the built-in browser");
        assert!(error.message().contains("native"), "{error}");
    }
    for context in [Context { member: true, ..Context::default() }, Context { unattended: true, ..Context::default() }] {
        let error = router.payment_shop_checkout(&json!("native"), &payload, &context).await.expect_err("an owner who is there");
        assert!(error.message().contains("owner"), "{error}");
    }
    let off = BrowserRouter::new(Arc::new(|| None), Some(engine), Arc::new(|| false));
    off.set_checkout(Arc::new(Records(called.clone())));
    let error = off.payment_shop_checkout(&json!("native"), &payload, &Context::default()).await.expect_err("the browser is off");
    assert!(error.message().contains("turned off"), "{error}");
    assert!(!called.load(Ordering::SeqCst));
    let tools = router.tools(false, false);
    assert!(!tools.is_empty());
    assert!(tools.iter().all(|tool| {
        let name = tool.text("name").unwrap_or_default().to_lowercase();
        !(name.contains("shop") || name.contains("webmcp") || name.contains("checkout"))
    }));
}

struct Dns(Vec<&'static str>);

#[async_trait]
impl Resolver for Dns {
    async fn lookup(&self, _host: &str) -> Result<Vec<String>, String> {
        Ok(self.0.iter().map(|address| (*address).to_owned()).collect())
    }
}

#[tokio::test]
async fn canonical_shopify_origins_and_shared_edge_custom_domains_pass_and_spoofed_hosts_do_not() {
    let public = Dns(vec!["93.184.216.34"]);
    let edge_v4 = Dns(vec!["23.227.38.65"]);
    let edge_v6 = Dns(vec!["2620:127:f00f:5::"]);
    let mixed = Dns(vec!["23.227.38.65", "93.184.216.34"]);
    let private = Dns(vec!["127.0.0.1"]);
    for origin in ["https://coffee.myshopify.com", "https://shop.app", "https://checkout.shopify.com", "https://pay.shopify.com"] {
        let ok = verify_shopify_checkout_origin(&json!(origin), &public, false).await.expect(origin);
        assert_eq!(ok.origin, origin);
        assert!(!ok.local);
    }
    assert_eq!(
        verify_shopify_checkout_origin(&json!("https://brand-store.com"), &edge_v4, false).await.expect("an edge address").origin,
        "https://brand-store.com"
    );
    assert_eq!(
        verify_shopify_checkout_origin(&json!("https://checkout.brand-store.com"), &edge_v6, false).await.expect("an edge address").origin,
        "https://checkout.brand-store.com"
    );
    assert!(verify_shopify_checkout_origin(&json!("http://127.0.0.1:4321"), &public, true).await.expect("a local one").local);

    let bad: [(&str, &Dns, bool); 12] = [
        ("https://evil.com", &public, false),
        ("https://evil.com", &public, true),
        ("https://brand-store.com", &mixed, false),
        ("https://coffee.myshopify.com", &private, false),
        ("http://coffee.myshopify.com", &edge_v4, false),
        ("https://coffee.myshopify.com:8443", &edge_v4, false),
        ("https://a.b.myshopify.com", &public, false),
        ("https://coffee.myshopify.com.evil.com", &public, false),
        ("https://coffee.myshopify.com/", &edge_v4, false),
        ("https://user:pass@coffee.myshopify.com", &edge_v4, false),
        ("https://23.227.38.65", &edge_v4, false),
        ("http://127.0.0.1:4321", &public, false),
    ];
    for (origin, dns, allow_private) in bad {
        let error = verify_shopify_checkout_origin(&json!(origin), dns, allow_private).await.expect_err(origin);
        assert_eq!(error.code.as_deref(), Some("unverified_origin"), "{origin}");
    }
}

#[test]
fn shopify_checkout_and_receipt_paths_are_verified() {
    for path in [
        "/checkouts/cn/abc123",
        "/checkouts/cn/abc123/en-us",
        "/checkouts/7f3a9e/review",
        "/checkouts/cn/abc123/thank-you",
        "/en-ca/checkouts/cn/abc123/shipping",
        "/12345678/checkouts/abc123/thank_you",
        "/checkout/7f3a9e",
        "/pay/checkouts/7f3a9e",
    ] {
        assert!(is_verified_shopify_checkout_path(path, false), "{path}");
    }
    assert!(!is_verified_shopify_checkout_path("/orders/1042/status", false));
    assert!(is_verified_shopify_checkout_path("/orders/1042/status", true));
    assert!(is_verified_shopify_checkout_path("/12345678/orders/tok123", true));
    for bad in ["/", "/cart", "/products/mug", "/checkout", "/admin", "/checkouts/../admin", "/checkouts/%2e%2e/admin"] {
        assert!(!is_verified_shopify_checkout_path(bad, true), "{bad}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn single_page_get_update_and_exact_expected_complete_and_other_tools_are_blocked() {
    let Some(fx) = start(vec![("/checkouts/cn/fixture-1p", page(&single(), "single", ""))], "/checkouts/cn/fixture-1p").await else { return };

    let initial = get(&fx).await;
    assert_eq!(initial, single());
    assert_eq!(fx.observe("__counts.navContextReads").await, json!(0));

    // Other tools and bad arguments are refused without a call to the page.
    for bad in [
        op("navigate_to_storefront", json!({})),
        op("search_catalog", json!({})),
        op("get_checkout", json!({"extra": 1})),
        op("update_checkout", json!({"checkout": {"line_items": []}})),
        op("update_checkout", json!({"checkout": {"payment": {"instruments": [{"id": "saved_card_1", "credential": "pan"}]}}})),
        op("complete_checkout", json!({})),
    ] {
        expect_code(shop(&fx, bad), "invalid_request").await;
    }
    expect_code(shop(&fx, op("navigate_checkout", json!({"destination": "shipping"}))), "tool_unavailable").await;

    let updated =
        shop(&fx, op("update_checkout", json!({"checkout": {"discounts": {"codes": ["WELCOME10"]}, "payment": {"instruments": [{"id": "saved_card_2"}]}}})))
            .await
            .expect("it updates");
    assert_eq!(updated["totals"][0]["amount"], json!(9919));
    assert_eq!(updated["payment"]["instruments"][1]["selected"], json!(true));

    // A stale expected checkout is refused, and complete_checkout is never called.
    expect_code(shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": initial}))), "checkout_mismatch").await;
    assert_eq!(fx.observe("__counts.complete").await, json!(0));

    fx.observe(r#"__patchState(s => { s.status = "incomplete"; })"#).await;
    let incomplete = get(&fx).await;
    expect_code(shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": incomplete}))), "checkout_not_ready").await;
    fx.observe(r#"__patchState(s => { s.status = "requires_escalation"; s.messages = [{ type: "error", code: "payment_challenge" }]; })"#).await;
    let challenged = get(&fx).await;
    expect_code(shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": challenged}))), "buyer_action_required").await;
    assert_eq!(fx.observe("__counts.complete").await, json!(0));

    // Ready again: the exact checkout completes once.
    fx.observe(r#"__patchState(s => { s.status = "ready_for_complete"; delete s.messages; })"#).await;
    let fresh = get(&fx).await;
    let done = shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": fresh}))).await.expect("it completes");
    assert_eq!(done.at("status"), &json!("completed"));
    assert_eq!(done.at("order").at("id"), &json!("gid://shopify/Order/1042"));
    assert_eq!(done["totals"][0]["amount"], json!(9919));
    assert_eq!(fx.observe("[__counts.complete, __counts.unexpected]").await, json!([1, 0]));

    // The second one is refused before it is sent.
    expect_code(shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": fresh}))), "already_completed").await;
    assert_eq!(fx.observe("__counts.complete").await, json!(1));

    // The same through the router's entry point.
    let router = BrowserRouter::new(Arc::new(|| None), Some(fx.engine.clone()), Arc::new(|| true));
    install(&fx.engine, &router, None);
    let read =
        router.payment_shop_checkout(&json!("native"), &payload(&fx, op("get_checkout", json!({}))), &Context::default()).await.expect("the router reads it");
    assert_eq!(read.at("status"), &json!("completed"));
    let refused = router
        .payment_shop_checkout(&json!("native"), &payload(&fx, op("get_checkout", json!({"extra": 1}))), &Context::default())
        .await
        .expect_err("bad arguments");
    assert_eq!(refused.code(), Some("invalid_request"));
    fx.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_review_step_then_a_thank_you_page_that_answers_null() {
    let completed = {
        let mut state = single();
        state["status"] = json!("completed");
        state["order"] = json!({"id": "gid://shopify/Order/2048", "label": "#2048", "permalink_url": "https://example.invalid/orders/2048/status"});
        state
    };
    let extra = r#"
          window.__onComplete = (state, clone) => {
            if (state.status === "ready_for_complete") {
              state.status = "requires_escalation";
              state.continue_url = location.origin + "/checkouts/cn/fixture-review/review";
              state.messages = [{ type: "error", code: "buyer_review_required", severity: "requires_buyer_review", content: "Review order." }];
              return JSON.stringify(clone(state));
            }
            location.assign("/checkouts/cn/fixture-review/thank-you");
            return null;
          };
    "#;
    let Some(fx) = start(
        vec![("/checkouts/cn/fixture-review", page(&single(), "single", extra)), ("/checkouts/cn/fixture-review/thank-you", page(&completed, "single", ""))],
        "/checkouts/cn/fixture-review",
    )
    .await
    else {
        return;
    };
    let before = get(&fx).await;
    let review = shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": before}))).await.expect("the review step opens");
    assert_eq!(review.at("status"), &json!("requires_escalation"));
    assert_eq!(review["messages"][0]["code"], json!("buyer_review_required"));
    assert_eq!(fx.observe("__counts.complete").await, json!(1));

    let read = get(&fx).await;
    let receipt = shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": read}))).await.expect("the receipt is read after the null");
    assert_eq!(receipt.at("status"), &json!("completed"));
    assert_eq!(receipt.at("order").at("id"), &json!("gid://shopify/Order/2048"));
    fx.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_completion_is_thrown_once_without_a_retry_and_without_the_page_s_words() {
    let extra = r#"
          window.__onComplete = () => JSON.stringify({
            ucp: { version: "2026-08-25", status: "error" },
            error: { code: "completion_failed", message: "SECRET_SHOULD_NOT_LEAK" },
          });
    "#;
    let Some(fx) = start(vec![("/checkouts/cn/fixture-fail", page(&single(), "single", extra))], "/checkouts/cn/fixture-fail").await else { return };
    let prior = get(&fx).await;
    let error = expect_code(shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": prior}))), "completion_failed").await;
    assert!(!error.message.contains("SECRET_SHOULD_NOT_LEAK"), "{error:?}");
    assert_eq!(fx.observe("__counts.complete").await, json!(1));
    fx.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_three_page_checkout_with_a_review_step() {
    let Some(fx) =
        start(vec![("/checkouts/cn/fixture-3p/information", page(&multi(true, "information"), "multi", ""))], "/checkouts/cn/fixture-3p/information").await
    else {
        return;
    };
    let navigate = |destination: &str| op("navigate_checkout", json!({"destination": destination}));
    let info = get(&fx).await;
    assert_eq!(info.at("webmcp").at("step").at("current"), &json!("information"));

    // Nothing completes from a step that is not the last.
    expect_code(shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": info}))), "not_on_last_step").await;
    let refused = expect_code(shop(&fx, navigate("review")), "navigation_failed").await;
    assert_eq!(refused.webmcp.as_deref().map(|step| step.at("step").at("current").clone()), Some(json!("information")));

    let shipping = shop(&fx, navigate("shipping")).await.expect("shipping");
    assert_eq!(shipping.at("webmcp").at("step").at("current"), &json!("shipping"));
    expect_code(shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": shipping}))), "not_on_last_step").await;
    let payment = shop(&fx, navigate("payment")).await.expect("payment");
    assert_eq!(payment.at("webmcp").at("step").at("current"), &json!("payment"));
    expect_code(shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": payment}))), "not_on_last_step").await;

    let back = shop(&fx, navigate("information")).await.expect("back");
    assert_eq!(back.at("webmcp").at("step").at("current"), &json!("information"));
    shop(&fx, navigate("shipping")).await.expect("shipping again");
    shop(&fx, navigate("payment")).await.expect("payment again");
    let review = shop(&fx, navigate("review")).await.expect("review");
    assert_eq!(review.at("webmcp").at("step").at("current"), &json!("review"));
    assert_eq!(review.at("status"), &json!("requires_escalation"));
    assert_eq!(fx.observe("__counts.complete").await, json!(0));

    let exact = get(&fx).await;
    let done = shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": exact}))).await.expect("it completes");
    assert_eq!(done.at("status"), &json!("completed"));
    assert_eq!(fx.observe("__counts.complete").await, json!(1));
    fx.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_a_review_step_the_payment_step_is_the_last() {
    let Some(fx) =
        start(vec![("/checkouts/cn/fixture-3p-pay/payment", page(&multi(false, "payment"), "multi_no_review", ""))], "/checkouts/cn/fixture-3p-pay/payment")
            .await
    else {
        return;
    };
    let last = get(&fx).await;
    let done = shop(&fx, with(&op("complete_checkout", json!({})), json!({"expected": last}))).await.expect("it completes");
    assert_eq!(done.at("status"), &json!("completed"));
    assert_eq!(fx.observe("__counts.complete").await, json!(1));
    fx.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_full_page_reload_during_navigation_recovers_the_new_step() {
    let Some(fx) = start(
        vec![
            ("/checkouts/cn/fixture-reload/information", page(&multi(false, "information"), "multi_reload", "")),
            ("/checkouts/cn/fixture-reload/shipping", page(&multi(false, "shipping"), "multi_reload", "")),
        ],
        "/checkouts/cn/fixture-reload/information",
    )
    .await
    else {
        return;
    };
    let moved = shop(&fx, op("navigate_checkout", json!({"destination": "shipping"}))).await.expect("the new page is read");
    assert_eq!(moved.at("webmcp").at("step").at("current"), &json!("shipping"));
    fx.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tab_identity_path_descriptors_toolchange_and_abort() {
    let receipt = {
        let mut state = single();
        state["status"] = json!("completed");
        state["order"] = json!({"id": "gid://shopify/Order/3001", "label": "#3001"});
        state
    };
    let Some(fx) = start(
        vec![
            ("/checkouts/cn/fixture-sec", page(&single(), "single", "")),
            ("/cart", page(&single(), "single", "")),
            ("/orders/3001/status", page(&receipt, "single", "")),
        ],
        "/checkouts/cn/fixture-sec",
    )
    .await
    else {
        return;
    };
    let prior = get(&fx).await;
    let complete = || with(&op("complete_checkout", json!({})), json!({"expected": prior}));

    // Another tab or another origin refuses before any call to the page.
    expect_code(shop(&fx, json!({"tabId": fx.tab_id + 99, "operation": "get_checkout", "args": {}})), "checkout_changed").await;
    expect_code(shop(&fx, json!({"origin": "http://127.0.0.1:1", "operation": "get_checkout", "args": {}})), "checkout_changed").await;

    // A stopped call does not touch the page.
    let stopped = CancellationToken::new();
    stopped.cancel();
    let context = Context { cancel: Some(stopped), ..Context::default() };
    let error = shop_as(&fx, complete(), &context).await.expect_err("stopped");
    assert_eq!(error.code.as_deref(), Some("stopped"));
    assert_eq!(fx.observe("__counts.complete").await, json!(0));

    // Two tools of one name, or a tool whose window and source disagree.
    fx.observe(r#"__setTools([{ name: "get_checkout", origin: location.origin, window }, { name: "get_checkout", origin: location.origin, source: window }])"#)
        .await;
    expect_code(shop(&fx, op("get_checkout", json!({}))), "ambiguous_tool").await;
    fx.observe(r#"__setTools([{ name: "get_checkout", origin: location.origin, window, source: null }])"#).await;
    expect_code(shop(&fx, op("get_checkout", json!({}))), "tool_unavailable").await;

    // A toolchange while the checkout is read again stops the completion.
    fx.observe(
        r#"__setTools([{ name: "get_checkout", origin: location.origin, window }, { name: "complete_checkout", origin: location.origin, window }]);
           window.__onGet = () => { window.__onGet = null; __fireToolChange(); };"#,
    )
    .await;
    expect_code(shop(&fx, complete()), "checkout_changed").await;
    assert_eq!(fx.observe("__counts.complete").await, json!(0));

    // A page with a navigate tool and no step fails closed.
    fx.observe(
        r#"__setTools([{ name: "get_checkout", origin: location.origin, window }, { name: "navigate_checkout", origin: location.origin, window },
                      { name: "complete_checkout", origin: location.origin, window }])"#,
    )
    .await;
    expect_code(shop(&fx, complete()), "not_on_last_step").await;
    assert_eq!(fx.observe("__counts.complete").await, json!(0));

    // The cart is no checkout. An order page can be read and nothing else.
    let cart = fx.open(&format!("{}/cart", fx.origin)).await;
    expect_code(shop(&fx, json!({"tabId": cart, "operation": "get_checkout", "args": {}})), "checkout_changed").await;
    let order = fx.open(&format!("{}/orders/3001/status", fx.origin)).await;
    let read = shop(&fx, json!({"tabId": order, "operation": "get_checkout", "args": {}})).await.expect("the receipt is read");
    assert_eq!(read.at("order").at("id"), &json!("gid://shopify/Order/3001"));
    expect_code(shop(&fx, json!({"tabId": order, "operation": "update_checkout", "args": {"checkout": {}}})), "checkout_changed").await;
    let mut asked = complete();
    asked["tabId"] = json!(order);
    expect_code(shop(&fx, asked), "checkout_changed").await;

    // A script the person's agent ran in the tab ends the trust in the checkout.
    fx.call("browser_eval", json!({"tabId": fx.tab_id, "expression": "1"})).await.expect("the script ran");
    expect_code(shop(&fx, op("get_checkout", json!({}))), "checkout_changed").await;
    assert!(!fx.payments.is_busy());
    fx.close().await;
}
