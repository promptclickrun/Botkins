//! More of `desktop/test/native-payments.test.mjs`: a card form on another origin, WebMCP merchants, callers that may not pay, stale listings,
//! totals and the checkouts that have no markers at all.

mod common;

use bk_base::{Json, Value, json};
use bk_browser::{router::Context, secure::FillOptions};
use bk_checkout::{payments::Action, scripts::SECURE_FILL};
use common::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_one_page_checkout_with_a_card_form_on_another_origin_is_filled_inside_that_origin() {
    for saved in [false, true] {
        let processor = serve(|path| match path {
            "/worker.js" => Some(("application/javascript", WORKER.to_owned())),
            _ => Some((
                "text/html",
                format!("<!doctype html><form>{FIELDS}</form><script>document.addEventListener('input', () => parent.postMessage('field', '*'))</script>"),
            )),
        })
        .await;
        let html = format!(
            "<form>{TOTAL}<label>Contact<input type=email></label><label>Delivery<input autocomplete=\"shipping street-address\"></label>
      <label>Shipping method<select><option>Standard</option></select></label>
      <input autocomplete=\"billing postal-code\">
      <div style=\"position:absolute;left:-9999px\"><input id=\"autofill_firstName\"><input id=\"autofill_address1\"><input id=\"autofill_postalCode\" autocomplete=\"postal-code\"></div>
      <input tabindex=\"-1\" style=\"position:absolute;clip:rect(0,0,0,0)\" autocomplete=\"cc-number\">
      <input style=\"width:0;height:0;border:0;padding:0\" autocomplete=\"cc-exp\"><div inert>{FIELDS}</div>
      <iframe src=\"{processor}/card\"></iframe><button type=\"button\">Pay now</button></form>
      <script>window.eventsSeen=0;onmessage=e=>{{if(e.origin==='{processor}'&&e.data==='field')eventsSeen++}}</script>"
        );
        let Some(page) = Fixture::with(&html, false, "/checkout", Some(processor.clone())).await else { return };
        let args = page.args();
        let bound =
            page.engine.bind_tab(&json!(page.tab_id), &json!(page.origin), true, FillOptions { script: SECURE_FILL, cancel: None }).await.expect("bound");
        let mut sibling = None;
        if saved {
            let tab = page.open(&format!("{processor}/card")).await;
            let registered = page
                .call("browser_eval", json!({"tabId": tab, "expression": "(async () => { await caches.open('fixture'); await navigator.serviceWorker.register('/worker.js'); return !!(await navigator.serviceWorker.ready).active; })()"}))
                .await
                .expect("worker registered");
            assert_eq!(registered.at("value"), &json!(true));
            sibling = Some(tab);
            page.call("browser_eval", json!({"tabId": page.tab_id, "expression": "window.beforeReview = true"})).await.expect("script ran");
        }
        let review_args = if saved {
            with(&args, json!({"phase": "review", "savedCardReview": true, "docToken": bound.at("docToken").clone()}))
        } else {
            with(&args, json!({"phase": "review"}))
        };
        let review = page.inspect(&review_args).await.expect("review");
        let mut request = page.reviewed(&args, &review);
        if saved {
            assert_eq!(review.at("processor"), &json!(processor));
            assert!(page.engine.tab(sibling.expect("sibling")).is_none(), "the sibling at the processor's origin was closed");
            assert_ne!(review.at("docToken"), bound.at("docToken"));
            assert_eq!(page.observe("!!window.beforeReview").await, json!(false));
            request = with(
                &request,
                json!({"processor": processor, "savedCardReview": review.at("savedCardReview").clone(), "docToken": review.at("docToken").clone()}),
            );
            for wrong in [json!({"docToken": bound.at("docToken").clone()}), json!({"processor": page.origin})] {
                let error = page.card(&with(&request, with(&wrong, json!({"card": made_up_card()})))).await.expect_err("one-use authorization");
                assert!(refused(&error), "{}", error.message());
            }
        }
        let result = page.card(&with(&request, json!({"submit": false, "card": made_up_card()}))).await.expect("fills");
        assert_eq!(result.at("filled"), &json!(true));
        let mut fields: Vec<String> = result.list("filledFields").iter().filter_map(|field| field.as_str().map(str::to_owned)).collect();
        fields.sort();
        assert_eq!(fields, ["cvc", "expiry", "number"]);
        assert_eq!(page.observe("[eventsSeen,inputs,clicks]").await, json!([3, 0, 0]), "saved={saved}");
        page.close().await;
    }
}

const MODEL_CONTEXT: &str = r"<script>
      Object.defineProperty(navigator, 'modelContext', { value: { tools: [
        { name: 'get_link_pay_token_merchant', execute: () => ({ merchant_account_id: 'acct_fixture' }) },
        { name: 'set_link_pay_token', execute: ({ link_pay_token }) => {
          window.inputs++;
          return { ok: link_pay_token === 'fixture-only', text: link_pay_token };
        } }
      ] } });
    </script>";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_verified_webmcp_merchant_is_used_once_and_its_reply_is_never_echoed() {
    let Some(page) = Fixture::new(&format!("{TOTAL}{PAY}{MODEL_CONTEXT}")).await else { return };
    let link = with(&page.args(), json!({"credentialType": "link_pay_token"}));
    let inspected = page.inspect(&with(&link, json!({"phase": "review"}))).await.expect("review");
    assert_eq!(inspected.at("method"), &json!("webmcp"), "{inspected}");
    let pinned = page.reviewed(&link, &inspected);
    let (page_ref, pinned_ref, inspected_ref) = (&page, &pinned, &inspected);
    let fill = |submit: bool| async move {
        let (page, pinned, inspected) = (page_ref, pinned_ref, inspected_ref);
        page.token(&with(pinned, json!({"submit": submit, "token": "fixture-only", "merchantAccountId": inspected.at("merchantAccountId").clone()}))).await
    };
    let done = fill(false).await.expect("applies");
    assert_eq!(done, json!({"method": "webmcp", "filled": true, "submitted": false, "pageTotal": 1234, "secretTabProtected": true}));
    assert!(!done.to_string().contains("fixture-only"));
    let error = fill(true).await.expect_err("used once");
    assert!(refused(&error), "{}", error.message());
    assert_eq!(page.observe("[inputs, clicks]").await, json!([1, 0]));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_current_documents_two_link_tool_objects_are_used_and_chromium_replies_are_decoded() {
    let script = r"<script>
      const get = { name: 'get_link_pay_token_merchant', origin, source: window };
      const set = { name: 'set_link_pay_token', origin, source: window };
      window.unexpected = 0;
      Object.defineProperty(navigator, 'modelContext', { get() { unexpected++; } });
      Object.defineProperty(document, 'modelContext', { value: {
        async getTools() {
          return [{ ...set, source: null }, { ...get, origin: 'https://other.test' },
            { name: 'other', origin, window }, get, set];
        },
        async executeTool(tool, args) {
          if (tool === get && !Object.keys(args).length) {
            return JSON.stringify({ content: [{ type: 'text', text: 'acct_fixture' }] });
          }
          if (tool === set && Object.keys(args).length === 1 && args.link_pay_token === 'fixture-only') {
            inputs++;
            return JSON.stringify({ isError: false, text: args.link_pay_token });
          }
          unexpected++;
          throw new Error('Unexpected tool');
        }
      } });
    </script>";
    let Some(page) = Fixture::new(&format!("{TOTAL}{PAY}{script}")).await else { return };
    let link = with(&page.args(), json!({"credentialType": "link_pay_token"}));
    let inspected = page.inspect(&with(&link, json!({"phase": "review"}))).await.expect("review");
    assert_eq!(inspected.at("method"), &json!("webmcp"), "{inspected}");
    let pinned = page.reviewed(&link, &inspected);
    let fill = || async { page.token(&with(&pinned, json!({"token": "fixture-only", "merchantAccountId": "acct_fixture"}))).await };
    page.observe("set.source = null").await;
    let error = fill().await.expect_err("a tool of another source");
    assert!(refused(&error), "{}", error.message());
    assert_eq!(page.observe("[inputs, clicks]").await, json!([0, 0]));
    page.observe("set.source = window; unexpected = 0").await;
    assert_eq!(fill().await.expect("applies"), json!({"method": "webmcp", "filled": true, "submitted": false, "pageTotal": 1234, "secretTabProtected": true}));
    assert_eq!(page.observe("[inputs, clicks, unexpected]").await, json!([1, 0, 0]));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stale_listings_wrong_origins_restricted_callers_and_replaced_frames_are_refused() {
    let Some(page) = Fixture::new(&format!("{TOTAL}<iframe src=\"/fields\"></iframe>{PAY}")).await else { return };
    let review = with(&page.args(), json!({"phase": "review"}));
    for context in [Context { member: true, ..Context::default() }, Context { unattended: true, ..Context::default() }] {
        let error = page.payments.run(Action::Inspect, &review, &context).await.expect_err("no payment for this caller");
        assert!(refused(&error), "{}", error.message());
    }
    let error = page.inspect(&with(&review, json!({"origin": "http://127.0.0.1:1"}))).await.expect_err("another origin");
    assert!(refused(&error), "{}", error.message());
    let listed = page.reviewed(&page.args(), &page.inspect(&review).await.expect("review"));
    page.call("browser_tabs", json!({})).await.expect("tabs");
    page.call("browser_navigate", json!({"tabId": page.tab_id, "action": "reload"})).await.expect("reloaded");
    let error = page.card(&with(&listed, json!({"card": made_up_card()}))).await.expect_err("the listing is stale");
    assert!(refused(&error), "{}", error.message());
    page.call("browser_tabs", json!({})).await.expect("tabs");
    assert_eq!(page.inspect(&review).await.expect("review").at("supported"), &json!(true));
    page.observe("document.querySelector('iframe').hidden = true").await;
    assert_eq!(page.inspect(&review).await.expect("review").at("supported"), &json!(false));
    page.observe("document.querySelector('iframe').hidden = false").await;
    let pinned = page.reviewed(&page.args(), &page.inspect(&review).await.expect("review"));
    page.observe("new Promise(done => { const frame = document.querySelector('iframe'); frame.onload = () => done(true); frame.src = '/fields'; })").await;
    let error = page.card(&with(&pinned, json!({"card": made_up_card()}))).await.expect_err("the frame's document was replaced");
    assert!(refused(&error), "{}", error.message());
    assert_eq!(page.observe("frames[0].inputs").await, json!(0));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_is_written_without_a_review_and_a_changed_merchant_or_item_stops_the_fill() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>")).await else { return };
    let args = page.args();
    for phase in [None, Some("fill"), Some("submit")] {
        let asked = match phase {
            Some(phase) => with(&args, json!({"phase": phase})),
            None => args.clone(),
        };
        assert_eq!(page.inspect(&asked).await.expect("answers").at("supported"), &json!(false), "{phase:?}");
    }
    let pinned = page.reviewed(&args, &page.review(json!({})).await);
    let error = page.card(&with(&args, json!({"card": made_up_card()}))).await.expect_err("no review");
    assert!(refused(&error), "{}", error.message());
    for selector in ["h1", ".item-variant"] {
        page.observe(&format!("document.querySelector('{selector}').textContent += ' changed'")).await;
        assert_eq!(page.inspect(&with(&pinned, json!({"phase": "submit"}))).await.expect("answers").at("supported"), &json!(false));
        let done = page.card(&with(&pinned, json!({"card": made_up_card(), "submit": true}))).await.expect("a refusal is an answer");
        assert_eq!(done.at("submitRefused"), &json!("order_mismatch"));
        page.observe(&format!("document.querySelector('{selector}').textContent = document.querySelector('{selector}').textContent.replace(' changed', '')"))
            .await;
    }
    assert_eq!(page.observe("[inputs, clicks]").await, json!([0, 0]));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_card_frames_total_is_checked_independently_of_the_merchants_order() {
    let Some(page) = Fixture::new(&format!("{TOTAL}<iframe src=\"/fields\"></iframe>{PAY}")).await else { return };
    page.observe("frames[0].document.body.insertAdjacentHTML('beforeend', '<span id=\"total\">Order total: $12.34</span>')").await;
    let pinned = page.reviewed(&page.args(), &page.review(json!({})).await);
    let fill = || async { page.card(&with(&pinned, json!({"card": made_up_card(), "submit": true}))).await };
    page.observe("frames[0].document.querySelector('#total').textContent = '$12.35'").await;
    let mismatch = fill().await.expect("a refusal is an answer");
    assert_eq!(mismatch.at("submitRefused"), &json!("amount_mismatch"));
    assert_eq!(mismatch.at("pageTotal"), &json!(1235));
    assert_eq!(mismatch.at("secretTabProtected"), &json!(false));
    page.observe("frames[0].document.body.insertAdjacentHTML('beforeend', '<span id=\"order-total\">$12.34</span>')").await;
    assert_eq!(fill().await.expect("a refusal is an answer").at("submitRefused"), &json!("total_unreadable"));
    assert_eq!(page.observe("[frames[0].inputs, clicks]").await, json!([0, 0]));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn amount_currency_conflicting_totals_and_the_form_destination_are_checked_before_any_write() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>")).await else { return };
    let review = with(&page.args(), json!({"phase": "review"}));
    let pinned = page.reviewed(&page.args(), &page.inspect(&review).await.expect("review"));
    let fill = |overrides: Value| {
        let request = with(&with(&pinned, json!({"card": made_up_card(), "submit": true})), overrides);
        let page = &page;
        async move { page.card(&request).await }
    };
    for amount in [json!(0), json!(1.5), json!(50001)] {
        let error = fill(json!({"expectedAmount": amount})).await.expect_err("an amount nobody approved");
        assert!(refused(&error), "{}", error.message());
    }
    assert_eq!(fill(json!({"currency": "eur"})).await.expect("answers").at("submitRefused"), &json!("order_mismatch"));
    page.observe("document.querySelector('#total').textContent = '$12.35'").await;
    let mismatch = fill(json!({})).await.expect("answers");
    assert_eq!(mismatch.at("submitRefused"), &json!("order_mismatch"));
    assert_eq!(mismatch.at("pageTotal"), &Value::Null);
    assert_eq!(mismatch.at("secretTabProtected"), &json!(false));
    page.observe("document.querySelector('#total').textContent = '$12.34'; document.querySelector('button').textContent = 'Pay $12.35'").await;
    assert_eq!(fill(json!({})).await.expect("answers").at("submitRefused"), &json!("order_mismatch"));
    page.observe("document.querySelector('button').textContent = 'Pay'; document.forms[0].action = 'http://127.0.0.1:1/'").await;
    assert_eq!(page.inspect(&review).await.expect("review").at("supported"), &json!(false));
    let error = fill(json!({})).await.expect_err("the form sends elsewhere");
    assert!(refused(&error), "{}", error.message());
    assert_eq!(page.observe("[inputs, clicks]").await, json!([0, 0]));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_partial_fill_stays_locked_when_the_total_changes_during_input() {
    let html = format!("<form oninput=\"document.querySelector('#total').textContent = '$99.99'\">{TOTAL}{FIELDS}{PAY}</form>");
    let Some(page) = Fixture::new(&html).await else { return };
    let pinned = page.reviewed(&page.args(), &page.review(json!({})).await);
    let result = page.card(&with(&pinned, json!({"card": made_up_card(), "submit": true}))).await.expect("answers");
    assert_eq!(result.at("submitRefused"), &json!("order_mismatch"));
    assert_eq!(result.at("pageTotal"), &Value::Null);
    assert_eq!(result.at("secretTabProtected"), &json!(true));
    assert_eq!(result.at("submitted"), &json!(false));
    assert_eq!(page.observe("[inputs, clicks]").await, json!([1, 0]));
    let error = page.call("browser_snapshot", page.args()).await.expect_err("locked");
    assert!(error.message().contains("payment-locked"));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_token_checkout_reads_the_summary_and_checks_any_price_on_the_button() {
    let html = format!(
        "<main><form method=\"post\">{FIELDS}<button>Pay now</button></form>
      <section role=\"table\"><div role=\"row\">Mug 1 $12.34</div><div role=\"row\">Subtotal $12.34</div>
        <div role=\"row\"><div role=\"rowheader\">Total</div><div role=\"cell\">USD <span aria-label=\"$12.34\"><span>$12</span><span>.34</span></span></div></div></section></main>"
    );
    let Some(page) = Fixture::with(&html, true, "/checkouts/cn/fixture-token/en-us", None).await else { return };
    let claimed = json!({"merchantName": "Fixture", "lineItems": [{"name": "Mug", "quantity": 1, "unitAmount": 1234}]});
    let review = || async { page.review(json!({"claimedOrder": claimed})).await };
    let button = |label: &str| {
        let expression = format!("document.querySelector('button').textContent = {}", json!(label));
        let page = &page;
        async move { page.observe(&expression).await }
    };
    for label in ["Pay now", "Place order", "Pay now $12.34"] {
        button(label).await;
        let result = review().await;
        assert_eq!(result.at("supported"), &json!(true), "{label}: {result}");
        assert_eq!(result.at("checkout").at("amount"), &json!(1234));
        assert_eq!(result.at("checkout").at("merchantName"), &json!("Fixture"));
        let submit = page.inspect(&with(&page.args(), json!({"phase": "submit", "expectedOrder": result.at("checkout").clone()}))).await.expect("answers");
        assert_eq!(submit.at("supported"), &json!(true));
    }
    button("Pay now $15.00").await;
    assert_eq!(review().await.at("supported"), &json!(false));
    button("Place order").await;
    page.observe("document.querySelector('section').insertAdjacentHTML('beforeend', '<div>Grand total $15.00</div>')").await;
    assert_eq!(review().await.at("supported"), &json!(false));
    page.observe("document.querySelector('section').lastElementChild.remove(); document.querySelector('[role=rowheader]').parentElement.remove()").await;
    assert_eq!(review().await.at("supported"), &json!(false));
    button("Pay now $12.34").await;
    assert_eq!(review().await.at("supported"), &json!(false));
    assert_eq!(page.observe("inputs").await, json!(0));
    page.close().await;
}

mod marker_free {
    use super::*;

    const SHAPE: &str = r#"<header><a href="/">Fixture</a></header>
      <section><div>Fixture Cable</div><div>$23.98</div><div>Qty: 2</div>
        <div><span>Subtotal</span><span>$23.98</span></div><div><span>Estimated tax</span><span>$2.33</span></div>
        <div class="sum">Total: $26.31</div><div><span>Total</span><span class="amt">$26.31</span></div></section>
      <button data-track="a" class="go" aria-busy="false">Place order</button>
      <button type="button" role="button" aria-label="Pay with two cards">Pay with two cards</button>
      <label>Saved card CVV <input id="cvv"></label>
      <div role="dialog"><input id="number"><input id="expirationDate"><input id="cvv"></div>
      <button data-track="a" class="go" aria-busy="false">Place order</button>
      <script>document.querySelectorAll('button').forEach((b,i) => b.addEventListener('click', () => clicks += i + 1))</script>"#;

    fn claimed() -> Value {
        json!({"merchantName": "Fixture", "currency": "usd", "lineItems": [{"name": "Fixture Cable", "quantity": 2, "unitAmount": 1199}],
            "totals": [{"type": "tax", "displayText": "Estimated tax", "amount": 233}]})
    }

    async fn setup() -> Option<Fixture> {
        Fixture::with(SHAPE, true, "/checkout", None).await
    }

    async fn review(page: &Fixture, extra: Value) -> Value {
        let args = with(&page.args(), json!({"expectedAmount": 2631, "phase": "review", "claimedOrder": claimed()}));
        page.inspect(&with(&args, extra)).await.expect("the review answers")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_add_card_sheet_is_filled_one_place_order_is_clicked_and_the_receipt_is_confirmed() {
        let Some(page) = setup().await else { return };
        let inspected = review(&page, json!({})).await;
        assert_eq!(inspected.at("supported"), &json!(true), "{inspected}");
        let id = inspected.at("checkout").at("checkoutId").as_str().expect("an id").to_owned();
        assert!(id.starts_with("dom_") && id.len() == 68 && id[4..].chars().all(|c| ('a'..='p').contains(&c)), "{id}");
        let mut order = inspected.at("checkout").clone();
        order.as_object_mut().expect("an order").remove("checkoutId");
        assert_eq!(
            order,
            json!({"origin": page.origin, "merchantName": "Fixture", "amount": 2631, "currency": "usd", "expressCheckout": false,
                "lineItems": [{"name": "Fixture Cable", "variant": null, "quantity": 2, "unitAmount": 1199}],
                "totals": [{"type": "tax", "displayText": "Estimated tax", "amount": 233}], "delivery": "Shown on the merchant checkout page"})
        );
        let args = with(&page.args(), json!({"expectedAmount": 2631}));
        let pinned = with(&args, json!({"expectedOrder": inspected.at("checkout").clone()}));
        assert_eq!(page.inspect(&with(&pinned, json!({"phase": "submit"}))).await.expect("answers"), inspected);
        let result = page.card(&with(&pinned, json!({"card": made_up_card(), "submit": true}))).await.expect("fills");
        assert_eq!(result.at("submitted"), &json!(true));
        let mut fields: Vec<String> = result.list("filledFields").iter().filter_map(|field| field.as_str().map(str::to_owned)).collect();
        fields.sort();
        assert_eq!(fields, ["cvc", "expiry", "number"]);
        assert_eq!(
            page.observe("[inputs, clicks, document.querySelector('label > #cvv').value === '', [...document.querySelectorAll('[role=dialog] input')].every(el => !!el.value)]").await,
            json!([3, 1, true, true])
        );
        let receipt = || async { page.inspect(&with(&args, json!({"phase": "receipt", "checkoutId": id}))).await.expect("answers") };
        page.observe("document.querySelectorAll('button,[role=dialog]').forEach(b => b.remove()); document.querySelector('#app-shell').insertAdjacentHTML('afterbegin', '<h1>Thank you for your order</h1><p id=\"no\">Order placed</p>')").await;
        assert_eq!(receipt().await.at("supported"), &json!(false), "a heading without an order number is not a receipt");
        page.observe("document.querySelector('#no').textContent = 'Order number: BBY01-806512'").await;
        assert_eq!(receipt().await.at("receipt").at("orderId"), &json!("BBY01-806512"));
        page.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_page_that_changed_after_the_review_is_refused_before_any_write() {
        let Some(page) = setup().await else { return };
        let pinned = with(&page.args(), json!({"expectedAmount": 2631, "expectedOrder": review(&page, json!({})).await.at("checkout").clone()}));
        page.observe("document.querySelector('section').insertAdjacentHTML('beforeend', '<div>Gift card applied</div>')").await;
        let done = page.card(&with(&pinned, json!({"card": made_up_card(), "submit": true}))).await.expect("answers");
        assert_eq!(done.at("submitRefused"), &json!("order_mismatch"));
        assert_eq!(page.observe("[inputs, clicks]").await, json!([0, 0]));
        page.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn refusals_of_the_summary() {
        let Some(page) = setup().await else { return };
        assert_eq!(review(&page, json!({"expectedAmount": 2632})).await.at("refusalCode"), &json!("order_mismatch"), "another amount");
        page.observe("document.querySelector('.amt').textContent = '$26.32'").await;
        assert_eq!(review(&page, json!({})).await.at("refusalCode"), &json!("order_mismatch"), "two totals");
        page.observe("document.querySelector('.amt').textContent = '$26.31'; document.querySelector('.sum').textContent = 'Total: $26.30'").await;
        assert_eq!(review(&page, json!({})).await.at("refusalCode"), &json!("order_mismatch"), "two totals, the other way");
        page.observe("document.querySelector('.sum').textContent = 'Total: $26.31'").await;
        let mut no_totals = claimed();
        no_totals["totals"] = json!([]);
        assert_eq!(review(&page, json!({"claimedOrder": no_totals})).await.at("refusalCode"), &json!("order_mismatch"), "items that do not add up");
        let mut other = claimed();
        other["lineItems"] = json!([{"name": "Other Cable", "quantity": 2, "unitAmount": 1199}]);
        assert_eq!(review(&page, json!({"claimedOrder": other})).await.at("refusalCode"), &json!("order_mismatch"), "items that are not on the page");
        assert_eq!(review(&page, json!({"claimedOrder": null})).await.at("refusalCode"), &json!("order_mismatch"), "no stated order");
        page.observe("document.querySelector('section').insertAdjacentHTML('beforeend', '<p>Renews monthly until canceled</p>')").await;
        assert_eq!(review(&page, json!({})).await.at("refusalCode"), &json!("order_mismatch"), "a subscription");
        page.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_different_currency_next_to_an_amount_is_refused() {
        let Some(page) = setup().await else { return };
        page.observe("document.querySelector('section').insertAdjacentHTML('beforeend', '<p>Approx. CA$35.90</p>')").await;
        assert_eq!(review(&page, json!({})).await.at("refusalCode"), &json!("order_mismatch"));
        page.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn differently_captioned_or_non_mirrored_submitters_are_refused() {
        let Some(page) = setup().await else { return };
        page.observe("document.querySelectorAll('button')[2].textContent = 'Pay now'").await;
        assert_eq!(review(&page, json!({})).await.at("refusalCode"), &json!("multiple_submit_buttons"));
        page.observe("document.querySelectorAll('button')[2].textContent = 'Place order'; document.querySelectorAll('button')[2].type = 'button'").await;
        assert_eq!(review(&page, json!({})).await.at("refusalCode"), &json!("multiple_submit_buttons"));
        assert_eq!(page.observe("[inputs, clicks]").await, json!([0, 0]));
        page.close().await;
    }
}
