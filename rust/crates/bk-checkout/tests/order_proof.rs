//! A guarded checkout from the review to the receipt, ported from the native half of `desktop/test/browser-order-proof.test.mjs`: the approved
//! order is checked again before the card or token is written and before the click, a click that leaves the page leaves the outcome unknown, and
//! the receipt is only believed when the confirmed page is the approved checkout. Every card and token is made up.
//!
//! The JavaScript test makes the click's reply get lost by replacing the browser connection's `send`. A connection cannot be replaced here, so
//! this test lets the page itself leave: the Pay button navigates, which destroys the world the click's reply would come from.

mod common;

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value, json};
use bk_browser::{
    cdp::{Filter, SendOptions, Subscription},
    router::Context,
};
use bk_checkout::payments::Action;
use common::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::Notify,
};

/// The listener of the fixture: pages by path, a record of every path asked for, and `/processing`, which answers only when it is released.
struct Site {
    origin: String,
    events: Arc<Mutex<Vec<String>>>,
    arrived: Arc<Notify>,
    release: Arc<Notify>,
    confirmed: Arc<Notify>,
}

async fn site(scenario: &'static str) -> Site {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let port = listener.local_addr().expect("an address").port();
    let events = Arc::new(Mutex::new(Vec::<String>::new()));
    let (arrived, release, confirmed) = (Arc::new(Notify::new()), Arc::new(Notify::new()), Arc::new(Notify::new()));
    let navigate = scenario.starts_with("navigate");
    let token = scenario == "link_pay_token" || scenario == "navigateToken";
    let (seen, on_arrival, on_release, on_confirm) = (events.clone(), arrived.clone(), release.clone(), confirmed.clone());
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let (seen, on_arrival, on_release, on_confirm) = (seen.clone(), on_arrival.clone(), on_release.clone(), on_confirm.clone());
            tokio::spawn(async move {
                let mut buffer = vec![0u8; 8192];
                let count = stream.read(&mut buffer).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buffer[..count]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_owned();
                if path != "/" && path != "/favicon.ico" {
                    seen.lock().expect("events").push(path.clone());
                }
                let account = if token { "data-stripe-merchant-account=\"acct_synthetic\"" } else { "" };
                let body = match path.as_str() {
                    "/processing" => {
                        on_arrival.notify_one();
                        on_release.notified().await;
                        String::new()
                    }
                    "/confirmed" => {
                        on_confirm.notify_one();
                        String::new()
                    }
                    "/click" if navigate => format!(
                        r#"<!doctype html><main data-checkout-id="cart-7" data-merchant-name="Bookshop" data-currency="USD" {account}>
          <h1 data-order-id="order-17">Processing</h1><div id="order-total">Total $35.00</div></main>
          <script>onload = async () => {{
            await fetch('/processing');
            document.querySelector('h1').textContent = 'Order confirmed';
            fetch('/confirmed');
          }}</script>"#
                    ),
                    "/" => {
                        let currency = if scenario == "noCurrency" { "" } else { "data-currency=\"USD\"" };
                        let input = if token { "type=\"hidden\" name=\"link_pay_token\"" } else { "autocomplete=\"cc-number\"" };
                        let text = if scenario == "unconfirmed" { "Processing" } else { "Order confirmed" };
                        format!(
                            r#"<!doctype html><form method="post" data-checkout-id="cart-7" {currency} data-merchant-name="Bookshop" data-one-time="true" {account}>
        <div data-line-item data-quantity="2" data-unit-amount="1500"><span class="item-name">Book</span>
          <span class="item-variant">Hardcover</span></div>
        <div class="shipping-total">Shipping $5.00</div><div class="delivery-summary">Standard, Friday</div>
        <div id="order-total">Total $35.00</div>
        <input {input}>
        <button type="button">Pay now</button></form>
        <script>
          document.querySelector('input').oninput = () => {{
            fetch('/input', {{ keepalive: true }});
            if ({change}) document.querySelector('.item-variant').textContent = 'Paperback';
          }};
          document.querySelector('button').onclick = () => {{
            if ({navigate}) {{ location.assign('/click'); return; }}
            if ({lost}) {{ fetch('/click', {{ keepalive: true }}); location.assign('http://localhost:{port}/away'); return; }}
            fetch('/click');
            if ({wrong}) document.querySelector('form').dataset.checkoutId = 'other-cart';
            document.querySelector('form').innerHTML = '<h1 data-order-id="order-17">{text}</h1><div id="order-total">Total $35.00</div>';
          }};
        </script>"#,
                            lost = scenario == "lost",
                            change = scenario == "change",
                            wrong = scenario == "wrongReceipt",
                        )
                    }
                    _ => String::new(),
                };
                let _ = stream
                    .write_all(
                        format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
                            .as_bytes(),
                    )
                    .await;
            });
        }
    });
    Site { origin: format!("http://127.0.0.1:{port}"), events, arrived, release, confirmed }
}

async fn waits(notify: &Notify) {
    tokio::time::timeout(Duration::from_secs(5), notify.notified()).await.expect("the page did what the scenario says");
}

/// Waits until the listener has been asked for `path`. The page does not wait for what it sends: it shows what it shows, and a
/// receipt can be read, before the request is here.
async fn came(site: &Site, path: &str) {
    let asked = async {
        while !site.events.lock().expect("events").iter().any(|seen| seen == path) {
            pause(10).await;
        }
    };
    let waited = tokio::time::timeout(Duration::from_secs(5), asked).await;
    assert!(waited.is_ok(), "the page never asked for {path}: {:?}", site.events.lock().expect("events"));
}

async fn scenario(name: &'static str) {
    let Some(bare) = Bare::new(|_| None, None).await else { return };
    let site = site(name).await;
    let origin = site.origin.clone();
    let navigate = name.starts_with("navigate");
    let token = name == "link_pay_token" || name == "navigateToken";
    let opened = bare.engine.call("browser_open", &json!({"url": format!("{origin}/")}), Some("chat-1"), None).await.expect("the page opens");
    let tab_id = opened.at("id").as_u64().expect("a tab");
    let context = Context::default();
    let credential = if token { "link_pay_token" } else { "card" };
    let inspect = |phase: &'static str, checkout_id: Option<&'static str>| {
        let (payments, origin, context) = (bare.payments.clone(), origin.clone(), context.clone());
        async move {
            let mut args = json!({"phase": phase, "origin": origin, "credentialType": credential, "tabId": tab_id});
            if let Some(id) = checkout_id {
                args["checkoutId"] = json!(id);
            }
            payments.run(Action::Inspect, &args, &context).await.expect("it answers")
        }
    };
    let quote = inspect("review", None).await;
    if name == "noCurrency" {
        assert_eq!(quote.at("supported"), &json!(false));
        assert!(quote.get("checkout").is_none());
        return bare.engine.close().await;
    }
    assert_eq!(quote.at("supportsOrderGuard"), &json!(true), "{quote}");
    let mut expected = json!({
        "checkoutId": "cart-7", "origin": origin, "merchantName": "Bookshop", "amount": 3500, "currency": "usd", "expressCheckout": false, "delivery": "Standard, Friday",
        "lineItems": [{"name": "Book", "variant": "Hardcover", "quantity": 2, "unitAmount": 1500}],
        "totals": [{"type": "shipping", "displayText": "Shipping", "amount": 500}]
    });
    if token {
        expected["merchantAccountId"] = json!("acct_synthetic");
    }
    assert_eq!(quote.at("checkout"), &expected);
    assert_eq!(inspect("fill", None).await.at("checkout"), &expected);
    if name != "fill" {
        assert_eq!(inspect("submit", None).await.at("checkout"), &expected);
    }
    let submit = !["change", "fill"].contains(&name);
    let fill = |order: Value| {
        let (payments, origin, context) = (bare.payments.clone(), origin.clone(), context.clone());
        async move {
            let mut args = json!({"origin": origin, "tabId": tab_id, "expectedAmount": 3500, "currency": "usd", "expectedOrder": order, "idempotencyKey": "synthetic-checkout", "submit": name != "fill"});
            if token {
                merge(&mut args, &json!({"merchantAccountId": "acct_synthetic", "token": "synthetic-only"}));
            } else {
                merge(&mut args, &json!({"card": {"number": "4242424242424242", "expMonth": 12, "expYear": 2030}}));
            }
            let action = if token { Action::LinkPayToken } else { Action::Card };
            payments.run(action, &args, &context).await.expect("it answers")
        }
    };
    let refused = fill(with(&expected, json!({"delivery": "Overnight"}))).await;
    assert_eq!(refused.at("submitRefused"), &json!("order_mismatch"), "{refused}");
    assert_eq!(refused.at("secretTabProtected"), &json!(false));
    assert_eq!(refused.at("submitted"), &json!(false));
    assert_eq!(refused.at("filled"), &json!(false));

    let result = fill(expected.clone()).await;
    assert_eq!(result.at("secretTabProtected"), &json!(true), "{result}");
    assert_eq!(result.at("submitted"), &json!(submit), "{result}");
    if navigate {
        // The JavaScript test loses the click's reply here; this one cannot, so the click is answered and the page leaves afterwards.
        assert_eq!(result.at("filled"), &json!(true));
        waits(&site.arrived).await;
        assert!(inspect("receipt", Some("cart-7")).await.get("receipt").is_none(), "no receipt while the page is still processing");
        site.release.notify_one();
        waits(&site.confirmed).await;
    }
    if name == "change" {
        assert_eq!(result.at("submitRefused"), &json!("order_mismatch"));
    }
    if submit {
        let receipt = inspect("receipt", Some("cart-7")).await;
        if ["unconfirmed", "wrongReceipt"].contains(&name) {
            assert!(receipt.get("receipt").is_none(), "{receipt}");
        } else {
            let mut want = json!({"verified": true, "status": "confirmed", "orderId": "order-17", "checkoutId": "cart-7", "origin": origin, "merchantName": "Bookshop", "amount": 3500, "currency": "usd"});
            if token {
                want["merchantAccountId"] = json!("acct_synthetic");
            }
            assert_eq!(receipt.at("receipt"), &want, "{receipt}");
        }
    }
    came(&site, "/input").await;
    if submit {
        came(&site, "/click").await;
    }
    // And time for a second one, which must not come.
    pause(50).await;
    let events = site.events.lock().expect("events").clone();
    assert_eq!(events.iter().filter(|path| *path == "/input").count(), 1, "{events:?}");
    assert_eq!(events.iter().filter(|path| *path == "/click").count(), usize::from(submit), "{events:?}");
    bare.engine.close().await;
}

macro_rules! scenarios {
    ($($test:ident => $name:literal),* $(,)?) => {$(
        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        async fn $test() {
            scenario($name).await;
        }
    )*};
}

scenarios! {
    card_is_checked_filled_submitted_and_its_receipt_verified => "card",
    link_pay_token_is_bound_to_the_account_and_its_receipt_verified => "link_pay_token",
    an_order_that_changes_on_input_is_not_submitted => "change",
    a_receipt_that_is_still_processing_is_not_believed => "unconfirmed",
    a_receipt_of_another_checkout_is_not_believed => "wrongReceipt",
    a_page_without_a_currency_is_not_supported => "noCurrency",
    a_fill_without_a_submit_clicks_nothing => "fill",
    a_click_that_navigates_to_a_processing_page_is_only_believed_once_it_confirms => "navigate",
    the_same_for_a_link_token_that_navigates => "navigateToken",
}

/// A click that leads to another site: the browser stops the page from leaving, the outcome is unknown (as it is when the click's reply is lost),
/// the approval is spent, and the Pay button that is still there is never clicked again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lost_reply_to_the_click_is_never_sent_again() {
    leaves_for_another_site(None).await;
}

/// The same on a slow computer: the browser comes to the page's leaving long after the click was answered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_that_is_stopped_late_leaves_the_outcome_unknown() {
    leaves_for_another_site(Some(Duration::from_millis(1200))).await;
}

/// Holds the page's navigation to `/away` for `delay` before the browser asks the guard about it. A second DevTools session that watches the same
/// requests is asked first, and the guard hears of a request only when that one has let it go. Gives how many it held.
async fn hold_leaving(bare: &Bare, tab_id: u64, delay: Duration) -> (Subscription, Arc<AtomicUsize>) {
    let cdp = bare.engine.cdp().expect("a browser");
    let target = bare.engine.tab(tab_id).expect("the tab").target_id.clone();
    let attached = cdp.send("Target.attachToTarget", json!({"targetId": target, "flatten": true}), SendOptions::default()).await.expect("a second session");
    let session = attached.text("sessionId").expect("its id").to_owned();
    let held = Arc::new(AtomicUsize::new(0));
    let (client, answering, count) = (cdp.clone(), session.clone(), held.clone());
    let listening = cdp.on_event(Filter::Session(session.clone()), move |method, params, _| {
        if method != "Fetch.requestPaused" {
            return;
        }
        let (client, session, request) = (client.clone(), answering.clone(), params.at("requestId").clone());
        let wait = if params.at("request").text("url").is_some_and(|url| url.ends_with("/away")) {
            count.fetch_add(1, Ordering::SeqCst);
            delay
        } else {
            Duration::ZERO
        };
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let _ = client.send("Fetch.continueRequest", json!({"requestId": request}), SendOptions::session(&session)).await;
        });
    });
    cdp.send("Fetch.enable", json!({"patterns": [{"urlPattern": "*", "requestStage": "Request"}]}), SendOptions::session(&session)).await.expect("it watches");
    (listening, held)
}

async fn leaves_for_another_site(delay: Option<Duration>) {
    let Some(bare) = Bare::new(|_| None, None).await else { return };
    let site = site("lost").await;
    let origin = site.origin.clone();
    let opened = bare.engine.call("browser_open", &json!({"url": format!("{origin}/")}), Some("chat-1"), None).await.expect("the page opens");
    let tab_id = opened.at("id").as_u64().expect("a tab");
    let context = Context::default();
    let args = json!({"origin": origin, "tabId": tab_id, "credentialType": "card", "expectedAmount": 3500, "currency": "usd"});
    let review = bare.payments.run(Action::Inspect, &with(&args, json!({"phase": "review"})), &context).await.expect("a review");
    assert_eq!(review.at("supportsOrderGuard"), &json!(true), "{review}");
    let request = with(
        &args,
        json!({"expectedOrder": review.at("checkout").clone(), "card": {"number": "4242424242424242", "expMonth": 12, "expYear": 2030}, "submit": true}),
    );
    let slow = match delay {
        Some(delay) => Some(hold_leaving(&bare, tab_id, delay).await),
        None => None,
    };
    let result = bare.payments.run(Action::Card, &request, &context).await.expect("an answer, not an error");
    if let Some((_, held)) = &slow {
        assert_eq!(held.load(Ordering::SeqCst), 1, "the page's leaving was held");
    }
    assert_eq!(result.at("submitted"), &Value::Null, "{result}");
    assert_eq!(result.at("submitUnknown"), &json!(true));
    assert_eq!(result.at("secretTabProtected"), &json!(true));
    assert!(!result.to_string().contains("4242"), "{result}");
    pause(300).await;
    let again = bare.payments.run(Action::Card, &request, &context).await;
    match &again {
        Ok(answer) => assert!(answer.at("submitted") != &json!(true) && answer.at("filled") != &json!(true), "{answer}"),
        Err(error) => assert!(refused(error) && !error.message().contains("4242"), "{error}"),
    }
    came(&site, "/input").await;
    came(&site, "/click").await;
    let events = site.events.lock().expect("events").clone();
    assert_eq!(events.iter().filter(|path| *path == "/click").count(), 1, "{events:?}");
    assert_eq!(events.iter().filter(|path| *path == "/input").count(), 1, "{events:?}");
    bare.engine.close().await;
}

/// Pays on a page whose Pay button runs `click`, at a shop that answers `/order` only when the payment has been answered.
async fn pays(click: &str) {
    let html = format!(
        r#"<form method="post" action="/order">{TOTAL}{FIELDS}<button type="button">Pay</button></form>
        <script>document.querySelector('button').onclick = () => {{ {click} }};</script>"#
    );
    let page = document(&html, false);
    let (release, released) = std::sync::mpsc::channel::<()>();
    let released = Mutex::new(released);
    let pages = move |path: &str| {
        if path == "/order" {
            // In place: the other tasks, and their timers, go on meanwhile.
            let _ = tokio::task::block_in_place(|| released.lock().expect("the gate").recv_timeout(Duration::from_secs(20)));
        }
        Some(("text/html", page.clone()))
    };
    let Some(page) = Fixture::serving(pages, "/checkout", None).await else { return };
    let request = with(&page.reviewed(&page.args(), &page.review(json!({})).await), json!({"card": made_up_card(), "submit": true}));
    let result = page.card(&request).await.expect("an answer");
    drop(release);
    assert_eq!(result.at("submitted"), &json!(true), "{click}: {result}");
    page.close().await;
}

/// The shop may take its time with an order: that it was sent to the shop is known before. A page that waits for the shop answers nothing, so
/// waiting for it would end in "unknown".
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_sent_to_a_slow_shop_is_submitted() {
    pays("document.forms[0].submit()").await;
}

/// Neither does a page that shows a dialog.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_with_a_dialog_after_it_is_submitted() {
    pays("setTimeout(() => alert('Thank you'), 0)").await;
}
