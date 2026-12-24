//! A new purchase on a browser that already holds a payment, a card form that changes while it is typed into, and the confirmation page a store
//! loads afterwards, ported from the real-Chromium cases of `desktop/test/link-shopping.test.mjs`. Every card here is made up.

mod common;

use bk_base::{Error, Json, Value, json};
use bk_browser::router::Context;
use bk_checkout::payments::Action;
use common::*;

fn bought(purchase: &str) -> Context {
    Context { purchase: Some(purchase.to_owned()), ..Context::default() }
}

async fn run(page: &Fixture, action: Action, args: &Value, purchase: &str) -> Result<Value, Error> {
    page.payments.run(action, args, &bought(purchase)).await
}

async fn review(page: &Fixture, args: &Value, purchase: &str) -> Result<Value, Error> {
    run(page, Action::Inspect, &with(args, json!({"phase": "review"})), purchase).await
}

fn paying(page: &Fixture, review: &Value) -> Value {
    with(&page.reviewed(&page.args(), review), json!({"card": made_up_card(), "submit": true}))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_purchase_is_reviewed_and_submitted_on_the_same_locked_page_and_nothing_else_is() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>")).await else { return };
    let first = review(&page, &page.args(), "one").await.expect("the first review");
    let done = run(&page, Action::Card, &paying(&page, &first), "one").await.expect("the first order");
    assert_eq!(done.at("submitted"), &json!(true), "{done}");
    assert!(page.payments.is_locked());
    let version = page.engine.tab(page.tab_id).expect("the tab").navigation_version();
    let blocked = page.call("browser_snapshot", json!({"tabId": page.tab_id})).await.expect_err("locked");
    assert!(blocked.message().contains("payment-locked"), "{}", blocked.message());

    // The purchase that was used, and a caller that names none, get nothing.
    review(&page, &page.args(), "one").await.expect_err("used");
    page.inspect(&with(&page.args(), json!({"phase": "review"}))).await.expect_err("no purchase");

    let again = review(&page, &page.args(), "two").await.expect("a new review");
    assert_eq!(again.at("supported"), &json!(true), "{again}");
    let request = paying(&page, &again);
    run(&page, Action::Card, &with(&request, json!({"submit": false})), "two").await.expect_err("a locked page is only submitted");
    run(&page, Action::Card, &request, "three").await.expect_err("not the purchase that was reviewed");
    assert_eq!(page.observe("clicks").await, json!(1));
    let done = run(&page, Action::Card, &request, "two").await.expect("the second order");
    assert_eq!(done.at("submitted"), &json!(true), "{done}");
    assert_eq!(page.observe("clicks").await, json!(2));
    run(&page, Action::Card, &request, "two").await.expect_err("used once");
    assert_eq!(page.observe("clicks").await, json!(2));
    assert!(page.payments.is_locked());
    assert_eq!(page.engine.tab(page.tab_id).expect("the same tab").navigation_version(), version, "no reload");
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_partly_filled_card_can_be_bought_again_as_a_new_purchase() {
    let script = "<script>document.forms[0].addEventListener('input', () => { document.getElementById('total').textContent = 'Order total: $12.36' }, {once: true})</script>";
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>{script}")).await else { return };
    let first = review(&page, &page.args(), "one").await.expect("a review");
    let refused = run(&page, Action::Card, &paying(&page, &first), "one").await.expect("a refusal is an answer");
    assert_eq!(refused.at("submitted"), &json!(false), "{refused}");
    assert_eq!(refused.at("secretTabProtected"), &json!(true), "{refused}");
    assert_eq!(page.observe("clicks").await, json!(0));
    // The store restores the quoted price. No navigation and no field reads.
    page.observe("document.getElementById('total').textContent = 'Order total: $12.34'").await;
    let again = review(&page, &page.args(), "two").await.expect("a new review");
    let done = run(&page, Action::Card, &paying(&page, &again), "two").await.expect("the order");
    assert_eq!(done.at("submitted"), &json!(true), "{done}");
    assert_eq!(page.observe("clicks").await, json!(1));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_late_required_security_code_and_new_wording_do_not_stop_a_card_that_is_being_typed() {
    let processor = serve(|_| {
        let frame =
            "<!doctype html><form><input autocomplete=\"cc-number\" required><input autocomplete=\"cc-exp\" required><input autocomplete=\"cc-csc\"></form>
        <script>const cvc = document.querySelector('[autocomplete=cc-csc]');
        // Shopify marks the security code required only once it has the number.
        document.oninput = () => { cvc.required = true; parent.postMessage('edited', '*'); };</script>";
        Some(("text/html", frame.to_owned()))
    })
    .await;
    let html = format!(
        "<!doctype html><title>Checkout - Bookshop</title><main>
        <form method=\"post\"><label><input type=\"radio\" checked>Ground shipping (3-6 days) $5.00</label>
        <input autocomplete=\"billing postal-code\" required value=\"00000\"><iframe src=\"{processor}/card\"></iframe><button>Pay now</button></form>
        <section role=\"table\"><div role=\"row\">Notebook / Blue 1 $29.99</div><div role=\"row\">Subtotal $29.99</div><div role=\"row\">Shipping $5.00</div>
        <div role=\"row\"><div role=\"rowheader\">Total</div><div role=\"cell\">USD <span aria-label=\"$34.99\"><span>$34</span><span>.99</span></span></div></div></section>
        </main><script>window.clicks = 0; let edited = false;
        onmessage = e => {{
          if (e.origin !== '{processor}' || edited) return;
          edited = true;
          document.querySelector('form').insertAdjacentHTML('beforeend', '<span>Card number</span>');
          document.querySelector('[role=cell] > span').innerHTML = '<span>$</span><span>34.99</span>';
        }};
        document.forms[0].onsubmit = e => {{ e.preventDefault(); window.clicks++; }};</script>"
    );
    let pages = move |_: &str| Some(("text/html", html.clone()));
    let Some(page) = Fixture::serving(pages, "/checkouts/cn/fixture-token/en-us", Some(processor.clone())).await else { return };
    let args = with(&page.args(), json!({"expectedAmount": 3499}));
    let claim = json!({"merchantName": "Bookshop", "currency": "usd", "delivery": "Ground shipping (3-6 days)",
        "lineItems": [{"name": "Notebook", "variant": "Blue", "quantity": 1, "unitAmount": 2999}], "totals": [{"type": "shipping", "displayText": "Shipping", "amount": 500}]});
    let seen = review(&page, &with(&args, json!({"claimedOrder": claim})), "one").await.expect("a review");
    let request = with(&page.reviewed(&args, &seen), json!({"card": made_up_card(), "submit": true}));
    let done = run(&page, Action::Card, &request, "one").await.expect("the order");
    assert_eq!(done.at("submitted"), &json!(true), "{done}");
    assert_eq!(page.observe("clicks").await, json!(1));
    page.close().await;
}

fn summary_only(summary: &str, click: &str) -> String {
    format!(
        "<!doctype html><style>html,body{{margin:0;height:100%;overflow:hidden}}#shell{{height:100%;overflow:hidden}}main{{height:100%;overflow:auto}}</style>
        <div id=\"shell\"><main data-currency=\"USD\"><h1>Bookshop</h1><div style=\"height:1600px\"></div><div class=\"checkout-main\">
        <input autocomplete=\"cc-number\"><input autocomplete=\"cc-exp\"><input autocomplete=\"cc-csc\">
        <button type=\"button\">Confirm &amp; Pay</button></div>
        <aside><div>{summary}</div><div>Shipping $5.00</div><div><span>Total</span> <span>$35.00</span></div>
        <button type=\"button\">Confirm &amp; Pay</button></aside></main></div>
        <script>window.clicks = 0; for (const b of document.querySelectorAll('button')) b.onclick = () => {{ {click} }};</script>"
    )
}

fn books(page: &Fixture) -> (Value, Value) {
    let args = with(&page.args(), json!({"expectedAmount": 3500}));
    let claim = json!({"merchantName": "Bookshop", "currency": "usd", "lineItems": [{"name": "Working in Public", "quantity": 2, "unitAmount": 1500}],
        "totals": [{"type": "shipping", "displayText": "Shipping", "amount": 500}]});
    let asked = with(&args, json!({"claimedOrder": claim}));
    (args, asked)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_checkout_that_lists_only_a_count_is_taken_when_the_count_matches() {
    for (summary, matching) in [("Subtotal (2 items) $30.00", true), ("Subtotal (3 items) $30.00", false)] {
        let html = summary_only(summary, "window.clicks++");
        let Some(page) = Fixture::serving(move |_| Some(("text/html", html.clone())), "/", None).await else { return };
        let (args, asked) = books(&page);
        let seen = review(&page, &asked, "one").await.expect("the review answers");
        assert_eq!(seen.at("supported") == &json!(true), matching, "{seen}");
        if matching {
            let request = with(&page.reviewed(&args, &seen), json!({"card": made_up_card(), "submit": true}));
            let done = run(&page, Action::Card, &request, "one").await.expect("the order");
            assert_eq!(done.at("submitted"), &json!(true), "{done}");
            assert_eq!(page.observe("clicks").await, json!(1));
        }
        page.close().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_confirmation_page_a_store_loads_after_payment_is_its_receipt() {
    for (number, total, confirmed) in
        [("1101000097759187", "$35.00", Some("1101000097759187")), ("4242424242424242", "$35.00", None), ("1101000097759187", "$45.00", None)]
    {
        let checkout = summary_only("Subtotal (2 items) $30.00", "location.assign('/thanks')");
        let thanks = format!(
            "<!doctype html><main><h4 class=\"order-thank-you-msg\">Thank you for your order!</h4>
            <div><svg width=\"12\" height=\"12\"><circle r=\"6\"/></svg><span>Account</span></div>
            <div><span>Order Number:</span> <span class=\"order-number\">{number}</span></div><p class=\"tax-total\">$1.00</p>
            <div class=\"grand-total\"><div><p><span>Total</span></p></div><div><p><span>{total}</span></p></div></div></main>"
        );
        let pages = move |path: &str| Some(("text/html", if path == "/thanks" { thanks.clone() } else { checkout.clone() }));
        let Some(page) = Fixture::serving(pages, "/", None).await else { return };
        let (args, asked) = books(&page);
        let seen = review(&page, &asked, "one").await.expect("a review");
        let request = with(&page.reviewed(&args, &seen), json!({"card": made_up_card(), "submit": true}));
        run(&page, Action::Card, &request, "one").await.expect("the order is sent");
        let order = seen.at("checkout");
        let receipt = with(&args, json!({"phase": "receipt", "checkoutId": order.at("checkoutId").clone()}));
        // Only the purchase that paid may read the page.
        run(&page, Action::Inspect, &receipt, "two").await.expect_err("another purchase");
        let mut found = None;
        for _ in 0..20 {
            pause(100).await;
            found = run(&page, Action::Inspect, &receipt, "one").await.ok().filter(|answer| !answer.at("receipt").is_null());
            if found.is_some() {
                break;
            }
        }
        let id = found.and_then(|answer| bk_payments::order::confirmed_order_id(order, answer.at("receipt")));
        assert_eq!(id.as_deref(), confirmed, "{number} {total}");
        page.close().await;
    }
}
