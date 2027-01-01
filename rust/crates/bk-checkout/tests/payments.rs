//! The checkout flows against a real headless Chrome and pages from a local listener, ported from `desktop/test/native-payments.test.mjs`.
//! Every card here is made up.

mod common;

use bk_base::{Json, json};
use common::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_missing_security_code_is_checked_before_anything_is_written() {
    for requirement in ["required", "aria-required=\"true\"", ""] {
        let inputs = FIELDS.replace("autocomplete=\"cc-csc\"", &format!("autocomplete=\"cc-csc\" {requirement}"));
        let Some(page) = Fixture::new(&format!("<form>{TOTAL}{inputs}{PAY}</form>")).await else { return };
        let args = page.args();
        let inspection = page.review(json!({})).await;
        let request = page.reviewed(&args, &inspection);
        let mut card = made_up_card();
        card.as_object_mut().expect("a card").remove("cvc");
        let result = page.card(&with(&request, json!({"card": card, "submit": true}))).await;
        let expected_fields = if requirement.is_empty() { json!([]) } else { json!(["cvc"]) };
        assert_eq!(inspection.at("requiredCardFields"), &expected_fields, "{requirement}");
        if requirement.is_empty() {
            assert_eq!(result.expect("it fills").at("submitted"), &json!(true));
            assert_eq!(page.observe("[inputs, clicks]").await, json!([2, 1]));
        } else {
            let result = result.expect("a refusal is an answer");
            assert_eq!(result.at("submitRefused"), &json!("missing_card_fields"));
            assert_eq!(result.at("missingFields"), &json!(["cvc"]));
            assert_eq!(result.at("submitted"), &json!(false));
            assert_eq!(result.at("filled"), &json!(false));
            assert_eq!(page.observe("[inputs, clicks]").await, json!([0, 0]), "nothing is written when the security code is missing");
        }
        page.close().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_that_changed_at_the_same_price_is_not_filled() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>")).await else { return };
    let args = page.args();
    let request = page.reviewed(&args, &page.review(json!({})).await);
    page.call("browser_eval", json!({"tabId": page.tab_id, "expression": "document.querySelector('.item-name').textContent = 'Bowl'"}))
        .await
        .expect("script ran");
    let error = page.card(&with(&request, json!({"card": made_up_card()}))).await.expect_err("the order changed");
    assert_eq!(error.code(), Some("order_mismatch"));
    assert_eq!(page.observe("inputs").await, json!(0));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_scripted_worker_a_cache_and_hooks_are_removed_before_review_and_fill() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>")).await else { return };
    let registered = page
        .call(
            "browser_eval",
            json!({"tabId": page.tab_id, "expression": "(async () => { await caches.open('fixture'); await navigator.serviceWorker.register('/worker.js'); return !!(await navigator.serviceWorker.ready).active; })()"}),
        )
        .await
        .expect("worker registered");
    assert_eq!(registered.at("value"), &json!(true));
    for call in
        [("Page.addScriptToEvaluateOnNewDocument", json!({"source": "window.fixtureHook = true"})), ("Runtime.addBinding", json!({"name": "fixtureBinding"}))]
    {
        page.call("browser_cdp", json!({"tabId": page.tab_id, "method": call.0, "params": call.1})).await.expect("hook added");
    }
    let args = page.args();
    let review = page.review(json!({})).await;
    let request = page.reviewed(&with(&args, json!({"tabId": review.at("tabId").clone()})).clone(), &review);
    let tab = review.at("tabId").as_u64().unwrap_or(page.tab_id);
    assert_eq!(
        page.observe_in(tab, "Promise.all([navigator.serviceWorker.getRegistrations().then(r => r.length), caches.has('fixture'), !!navigator.serviceWorker.controller, inputs, !window.fixtureHook && !window.fixtureBinding])").await,
        json!([0, false, false, 0, true])
    );
    let request = if review.at("tabId").is_null() { request } else { with(&request, json!({"tabId": tab})) };
    assert_eq!(page.card(&with(&request, json!({"card": made_up_card()}))).await.expect("fills").at("filled"), &json!(true));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_popup_that_holds_the_checkout_is_closed_and_the_checkout_replaced() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>")).await else { return };
    page.call("browser_eval", json!({"tabId": page.tab_id, "expression": "1"})).await.expect("script ran");
    let cdp = page.engine.cdp().expect("a browser");
    let session = page.engine.tab(page.tab_id).expect("tab").session_id.clone();
    let popup = cdp
        .send(
            "Runtime.evaluate",
            json!({"userGesture": true, "awaitPromise": true, "expression": "new Promise(resolve => { const w = open('/fields'); w.onload = () => resolve(w.opener === window) })"}),
            bk_browser::cdp::SendOptions::session(&session),
        )
        .await
        .expect("evaluated");
    assert_eq!(popup.at("result").at("value"), &json!(true));
    let pages = || async {
        let targets = cdp.send("Target.getTargets", json!({}), bk_browser::cdp::SendOptions::default()).await.expect("targets");
        targets
            .list("targetInfos")
            .iter()
            .filter(|target| target.text("type") == Some("page") && target.text("url").is_some_and(|url| url.starts_with(&page.origin)))
            .count()
    };
    assert_eq!(pages().await, 2);
    let review = page.review(json!({})).await;
    let tab = review.at("tabId").as_u64().expect("the replacement tab");
    assert_ne!(tab, page.tab_id);
    assert_eq!(pages().await, 1);
    let request = page.reviewed(&with(&page.args(), json!({"tabId": tab})), &review);
    assert_eq!(page.card(&with(&request, json!({"card": made_up_card()}))).await.expect("fills").at("filled"), &json!(true));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_late_refusal_names_the_replacement_tab() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}<input autocomplete=\"postal-code\">{PAY}</form>")).await else { return };
    page.call("browser_eval", json!({"tabId": page.tab_id, "expression": "1"})).await.expect("script ran");
    let cdp = page.engine.cdp().expect("a browser");
    let session = page.engine.tab(page.tab_id).expect("tab").session_id.clone();
    let popup = cdp
        .send(
            "Runtime.evaluate",
            json!({"userGesture": true, "awaitPromise": true, "expression": "new Promise(resolve => { const w = open('/fields'); w.onload = () => resolve(!!w.opener) })"}),
            bk_browser::cdp::SendOptions::session(&session),
        )
        .await
        .expect("evaluated");
    assert_eq!(popup.at("result").at("value"), &json!(true));
    let review = page.review(json!({})).await;
    assert_eq!(review.at("refusalCode"), &json!("no_card_fields"));
    assert!(page.engine.tab(page.tab_id).is_none(), "the old tab is gone");
    assert!(page.engine.tab(review.at("tabId").as_u64().expect("the replacement")).is_some());
    assert!(!page.payments.is_locked());
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn persistent_hooks_are_cleaned_and_the_reloaded_page_is_filled() {
    let Some(page) = Fixture::with(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>"), false, "/checkout?cart=fixture#payment", None).await else { return };
    // Another site's tab of the person's: cleaning the checkout must leave it alone.
    let other = page.open(&format!("{}/fields", page.origin.replace("127.0.0.1", "localhost"))).await;
    page.observe_in(other, "document.body.appendChild(document.createElement('textarea')).value = 'unsaved'").await;
    for call in
        [("Page.addScriptToEvaluateOnNewDocument", json!({"source": "window.fixtureHook = true"})), ("Runtime.addBinding", json!({"name": "fixtureBinding"}))]
    {
        page.call("browser_cdp", json!({"tabId": page.tab_id, "method": call.0, "params": call.1})).await.expect("hook added");
    }
    let blocked = page.call("browser_cdp", json!({"tabId": page.tab_id, "method": "Fetch.enable", "params": {}})).await.expect_err("blocked");
    assert!(blocked.message().contains("blocked"), "{}", blocked.message());
    let review = page.review(json!({})).await;
    assert_eq!(review.at("tabId").as_u64().unwrap_or(page.tab_id), page.tab_id, "the page was reloaded, not replaced");
    assert!(page.engine.tab(page.tab_id).is_some());
    assert_eq!(page.observe("location.href").await, json!(format!("{}/checkout?cart=fixture#payment", page.origin)));
    assert_eq!(page.observe("!window.fixtureHook && !window.fixtureBinding").await, json!(true));
    let request = page.reviewed(&page.args(), &review);
    assert_eq!(page.card(&with(&request, json!({"card": made_up_card()}))).await.expect("fills").at("filled"), &json!(true));
    assert_eq!(page.observe("inputs").await, json!(3));
    assert_eq!(page.observe_in(other, "document.querySelector('textarea').value").await, json!("unsaved"), "another tab of the person is left alone");
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn autofill_mirrors_are_ignored_but_a_second_active_card_field_is_refused() {
    let html = format!(
        "<form>{TOTAL}{FIELDS}<input type=\"hidden\" autocomplete=\"cc-number\"><div aria-hidden=\"TRUE\"><input id=\"autofill_cvv\" autocomplete=\"cc-csc\"></div><input autocomplete=\"shipping postal-code\"><input autocomplete=\"billing postal-code\">{PAY}</form>"
    );
    let Some(page) = Fixture::new(&html).await else { return };
    let first = page.review(json!({})).await;
    assert_eq!(first.at("supported"), &json!(true), "{first}");
    page.observe("document.querySelector('[aria-hidden]').removeAttribute('aria-hidden')").await;
    assert_eq!(page.review(json!({})).await.at("refusalCode"), &json!("duplicate_fields"));
    assert_eq!(page.observe("inputs").await, json!(0));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_saved_card_only_page_an_ambiguous_one_and_an_unrelated_submitter_are_told_apart() {
    let Some(page) = Fixture::new(&format!("{TOTAL}<input id=\"cvv\">{PAY}")).await else { return };
    let reason = || async { page.review(json!({})).await.at("refusalCode").clone() };
    assert_eq!(reason().await, json!("saved_card_only"));
    page.observe("document.querySelector('#cvv').hidden = true").await;
    assert_eq!(reason().await, json!("no_card_fields"));
    page.observe("document.querySelector('#cvv').hidden = false").await;
    page.observe(&format!("document.querySelector('main').insertAdjacentHTML('beforeend','{FIELDS}')")).await;
    assert_eq!(reason().await, json!("duplicate_fields"));
    page.observe(&format!("document.querySelector('#cvv').remove(); document.querySelector('main').insertAdjacentHTML('beforeend','{PAY}')")).await;
    assert_eq!(reason().await, json!("multiple_submit_buttons"));
    assert_eq!(page.observe("[inputs,clicks]").await, json!([0, 0]));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mirrored_submitters_are_pinned_and_only_the_open_card_sheet_is_filled() {
    let place = "<button type=\"submit\">Place order</button>";
    let html = format!(
        "<form method=\"post\" onsubmit=\"event.preventDefault(); clicks++\">{place}{TOTAL}<input id=\"cvv\"><dialog open><input id=\"number\"><input id=\"expirationDate\"><input id=\"cvv\"></dialog>{place}</form>"
    );
    let Some(page) = Fixture::new(&html).await else { return };
    let args = page.args();
    let pinned = page.reviewed(&args, &page.review(json!({})).await);
    page.observe("document.querySelector('button:last-child').setAttribute('formaction','/different')").await;
    assert_eq!(page.review(json!({})).await.at("refusalCode"), &json!("multiple_submit_buttons"));
    page.observe("document.querySelector('button:last-child').removeAttribute('formaction')").await;
    let done = page.card(&with(&pinned, json!({"card": made_up_card(), "submit": true}))).await.expect("fills");
    assert_eq!(done.at("submitted"), &json!(true));
    assert_eq!(
        page.observe(
            "[inputs,clicks,document.querySelector('form > input').value === '',[...document.querySelectorAll('dialog input')].every(el=>!!el.value)]"
        )
        .await,
        json!([3, 1, true, true])
    );
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn split_payment_is_told_from_mirrored_default_order_buttons() {
    let place = "<button>Place order</button>";
    let html = format!(
        "<button role=\"button\" aria-label=\"Pay with two cards\">Pay with two cards</button>{place}{TOTAL}<input id=\"cvv\"><div role=\"dialog\" aria-label=\"Add card\"><input id=\"number\"><input id=\"expirationDate\"><input id=\"cvv\"></div>{place}<script>window.actions = []; document.addEventListener('click', e => actions.push(e.target.innerText))</script>"
    );
    let Some(page) = Fixture::with(&html, true, "/checkout", None).await else { return };
    let inspected = page.review(json!({})).await;
    assert_eq!(inspected.at("supported"), &json!(true), "{inspected}");
    for caption in ["Pay later", "PayPal", "Pay now", "Pay $12.34"] {
        page.observe(&format!("document.querySelector('button').textContent = '{caption}'")).await;
        let next = page.review(json!({})).await;
        if caption == "Pay later" || caption == "PayPal" {
            assert_eq!(next.at("supported"), &json!(true), "{caption}");
        } else {
            assert_eq!(next.at("refusalCode"), &json!("multiple_submit_buttons"), "{caption}");
        }
    }
    page.observe("document.querySelector('button').textContent = 'Pay with two cards'").await;
    for (attr, value) in [("type", "button"), ("type", "reset"), ("formmethod", "post"), ("formenctype", "text/plain")] {
        page.observe(&format!("document.querySelectorAll('button')[2].setAttribute('{attr}','{value}')")).await;
        assert_eq!(page.review(json!({})).await.at("refusalCode"), &json!("multiple_submit_buttons"), "{attr}={value}");
        page.observe(&format!("document.querySelectorAll('button')[2].removeAttribute('{attr}')")).await;
    }
    let request = with(&page.args(), json!({"expectedOrder": inspected.at("checkout").clone(), "card": made_up_card(), "submit": true}));
    assert_eq!(page.card(&request).await.expect("fills").at("submitted"), &json!(true));
    assert_eq!(
        page.observe("[inputs, actions, document.querySelector('#app-shell > input').value === '', [...document.querySelectorAll('[role=dialog] input')].every(el => !!el.value)]").await,
        json!([3, ["Place order"], true, true])
    );
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_formless_card_sheet_is_filled_and_only_the_pinned_submitter_is_clicked() {
    let place = "<button type=\"submit\">Place order</button>";
    let html = format!(
        "{place}{TOTAL}<input id=\"cvv\">{place}<div role=\"dialog\" hidden><input id=\"number\"><input id=\"expirationDate\"><input id=\"cvv\"></div><script>document.querySelectorAll('button').forEach((b,i) => b.addEventListener('click', () => clicks += i + 1))</script>"
    );
    let Some(page) = Fixture::with(&html, true, "/checkout", None).await else { return };
    assert_eq!(page.review(json!({})).await.at("refusalCode"), &json!("saved_card_only"));
    page.observe("document.querySelector('[role=dialog]').hidden = false").await;
    let inspected = page.review(json!({})).await;
    assert_eq!(inspected.at("supported"), &json!(true), "{inspected}");
    let id = inspected.at("checkout").at("checkoutId").as_str().expect("an id").to_owned();
    assert!(id.starts_with("dom_") && id.len() == 68 && id[4..].chars().all(|c| ('a'..='p').contains(&c)), "{id}");
    let pinned = with(&page.args(), json!({"expectedOrder": inspected.at("checkout").clone()}));
    assert_eq!(page.inspect(&with(&pinned, json!({"phase": "submit"}))).await.expect("submit phase"), inspected);
    for attr in ["value", "name", "formaction", "formtarget"] {
        page.observe(&format!("document.querySelectorAll('button')[1].setAttribute('{attr}','different')")).await;
        let error = page.card(&with(&pinned, json!({"card": made_up_card(), "submit": true}))).await.expect_err(attr);
        assert!(refused(&error), "{attr}: {}", error.message());
        page.observe(&format!("document.querySelectorAll('button')[1].removeAttribute('{attr}')")).await;
    }
    assert_eq!(page.observe("[document.forms.length, inputs, clicks]").await, json!([0, 0, 0]));
    let done = page.card(&with(&pinned, json!({"card": made_up_card(), "submit": true}))).await.expect("fills");
    assert_eq!(done.at("submitted"), &json!(true));
    assert_eq!(
        page.observe("[inputs, clicks, document.querySelector('#app-shell > input').value === '', [...document.querySelectorAll('[role=dialog] input')].every(el=>!!el.value)]").await,
        json!([3, 1, true, true])
    );
    let receipt = || async { page.inspect(&with(&page.args(), json!({"phase": "receipt", "checkoutId": id}))).await };
    page.observe("document.querySelectorAll('button').forEach(b => b.remove()); document.querySelector('#app-shell').insertAdjacentHTML('beforeend','<h2 data-order-id=\"ord_fixture\">Order confirmed</h2>'); document.querySelector('.item-name').textContent = 'Wrong item'").await;
    assert_eq!(receipt().await.expect("answers").at("supported"), &json!(false));
    page.observe("document.querySelector('.item-name').textContent = 'Mug'").await;
    assert_eq!(receipt().await.expect("answers").at("receipt").at("orderId"), &json!("ord_fixture"));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn disconnected_evidence_is_refused_and_the_pinned_container_is_rechecked() {
    let place = "<button type=\"submit\">Place order</button>";
    let Some(page) = Fixture::with(&format!("<section>{place}{FIELDS}{TOTAL}{place}</section>"), true, "/checkout", None).await else { return };
    let inspected = page.review(json!({})).await;
    assert_eq!(inspected.at("supported"), &json!(true), "{inspected}");
    page.observe("globalThis.root = document.querySelector('section'); globalThis.shell = root.parentElement; shell.append(document.querySelector('#total'))")
        .await;
    let attempt =
        || async { page.card(&with(&page.args(), json!({"expectedOrder": inspected.at("checkout").clone(), "card": made_up_card(), "submit": true}))).await };
    let blocked = attempt().await.expect("a refusal is an answer");
    assert_eq!(blocked.at("submitRefused"), &json!("order_mismatch"));
    assert_eq!(blocked.at("filled"), &json!(false));
    assert_eq!(blocked.at("submitted"), &json!(false));
    assert_eq!(page.review(json!({})).await.at("supported"), &json!(false));
    page.observe("root.append(document.querySelector('#total')); shell.append(...document.querySelectorAll('input'))").await;
    assert_eq!(page.review(json!({})).await.at("supported"), &json!(false));
    page.observe("root.append(...document.querySelectorAll('input')); document.body.append(document.querySelector('button'))").await;
    assert_eq!(page.review(json!({})).await.at("supported"), &json!(false));
    page.observe("root.prepend(document.body.lastElementChild); const replacement = document.createElement('div'); replacement.append(...root.childNodes); root.replaceWith(replacement)").await;
    let error = attempt().await.expect_err("the container is gone");
    assert!(refused(&error), "{}", error.message());
    assert_eq!(page.observe("[inputs, clicks]").await, json!([0, 0]));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_browser_is_locked_once_a_card_is_written_and_the_card_never_comes_back() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}<iframe src=\"/fields\"></iframe>{PAY}</form>")).await else { return };
    let other = page.open(&format!("{}/fields", page.origin)).await;
    page.call("browser_tabs", json!({})).await.expect("tabs");
    let inspected = page.review(json!({})).await;
    assert_eq!(inspected.at("supported"), &json!(true), "{inspected}");
    assert_eq!(inspected.at("method"), &json!("virtual_card"));
    assert_eq!(inspected.at("pageTotal"), &json!(1234));
    let args = page.args();
    let pinned = page.reviewed(&args, &inspected);
    assert_eq!(page.inspect(&with(&pinned, json!({"phase": "fill"}))).await.expect("fill phase"), inspected);
    let error = page.card(&with(&pinned, json!({"tabId": other, "card": made_up_card()}))).await.expect_err("another tab");
    assert!(refused(&error), "{}", error.message());
    let result = page.card(&with(&pinned, json!({"card": made_up_card()}))).await.expect("fills");
    assert_eq!(
        result,
        json!({"method": "virtual_card", "filled": true, "submitted": false, "secretTabProtected": true, "filledFields": ["number", "expiry", "cvc"], "pageTotal": 1234})
    );
    assert!(!result.to_string().contains("0000000000000000"), "the card is not in the answer");
    assert_eq!(
        page.observe("Array.from(frames[0].document.querySelectorAll('input'), el => el.value).join('|') === '0000000000000000|03/32|000'").await,
        json!(true)
    );
    assert_eq!(page.observe("[clicks, frames[0].inputs]").await, json!([0, 3]));
    let tabs = page.call("browser_tabs", json!({})).await.expect("tabs");
    assert_eq!(tabs.at("tabs"), &json!([{"id": page.tab_id, "title": "Protected checkout", "url": page.origin, "paymentLocked": true}]));
    for tool in ["browser_snapshot", "browser_screenshot", "browser_eval", "browser_cdp", "browser_close_tab"] {
        let error = page.call(tool, json!({"tabId": other})).await.expect_err(tool);
        assert!(error.message().contains("payment-locked"), "{tool}: {}", error.message());
    }
    let error = page.inspect(&with(&args, json!({"phase": "review"}))).await.expect_err("locked");
    assert!(refused(&error), "{}", error.message());
    for extra in [json!({"expectedAmount": 1235}), json!({"tabId": other}), json!({})] {
        let error = page.card(&with(&pinned, with(&extra, json!({"card": made_up_card(), "submit": true})))).await.expect_err("locked");
        assert!(refused(&error), "{}", error.message());
    }
    assert_eq!(page.observe("[clicks, frames[0].inputs]").await, json!([0, 3]));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_is_used_once_and_a_second_submit_is_refused() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}<iframe src=\"/fields\"></iframe>{PAY}</form>")).await else { return };
    let inspected = page.review(json!({})).await;
    let pinned = page.reviewed(&page.args(), &inspected);
    assert_eq!(page.inspect(&with(&pinned, json!({"phase": "submit"}))).await.expect("submit phase"), inspected);
    let submit = || async { page.card(&with(&pinned, json!({"card": made_up_card(), "submit": true}))).await };
    assert_eq!(submit().await.expect("submits").at("submitted"), &json!(true));
    let error = submit().await.expect_err("used once");
    assert!(refused(&error), "{}", error.message());
    let snapshot = page.call("browser_snapshot", page.args()).await.expect_err("locked");
    assert!(snapshot.message().contains("payment-locked"));
    assert_eq!(page.observe("[clicks, frames[0].inputs]").await, json!([1, 3]));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_link_token_is_bound_to_the_inspected_account_and_the_token_is_never_returned() {
    let html = format!("<form data-stripe-merchant-account=\"acct_fixture\">{TOTAL}<input type=\"hidden\" name=\"link_pay_token\">{PAY}</form>");
    let Some(page) = Fixture::new(&html).await else { return };
    let sibling = page.open(&format!("{}/fields", page.origin)).await;
    page.call("browser_cdp", json!({"tabId": sibling, "method": "Page.addScriptToEvaluateOnNewDocument", "params": {"source": "window.fixtureHook = true"}}))
        .await
        .expect("hook added");
    page.observe("window.beforeReview = true").await;
    let link = with(&page.args(), json!({"credentialType": "link_pay_token"}));
    let inspected = page.inspect(&with(&link, json!({"phase": "review"}))).await.expect("review");
    assert_eq!(page.observe("!!window.beforeReview").await, json!(false), "the page was reloaded");
    assert!(page.engine.tab(sibling).is_none(), "the sibling was closed");
    assert_eq!(inspected.at("method"), &json!("stripe_dom"));
    assert_eq!(inspected.at("merchantAccountId"), &json!("acct_fixture"));
    let payload = with(&page.reviewed(&link, &inspected), json!({"token": "fixture-only", "merchantAccountId": "acct_other"}));
    let error = page.token(&payload).await.expect_err("another account");
    assert!(refused(&error), "{}", error.message());
    assert_eq!(page.observe("inputs").await, json!(0));
    let valid = with(&payload, json!({"merchantAccountId": inspected.at("merchantAccountId").clone()}));
    let done = page.token(&valid).await.expect("fills");
    assert_eq!(done, json!({"method": "stripe_dom", "filled": true, "submitted": false, "pageTotal": 1234, "secretTabProtected": true}));
    assert!(!done.to_string().contains("fixture-only"));
    assert_eq!(page.observe("document.querySelector('input').value === 'fixture-only' && clicks === 0").await, json!(true));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_card_dialog_without_a_security_code_uses_the_merchants_expiry_mask() {
    for mask in ["MMYY", "MM - YYYY"] {
        let html =
            format!(r#"<form>{TOTAL}<dialog open><input autocomplete="cc-number"><input autocomplete="cc-exp" placeholder="{mask}"></dialog>{PAY}</form>"#);
        let Some(page) = Fixture::new(&html).await else { return };
        let inspection = page.review(json!({})).await;
        assert!(inspection.yes("supported"), "{inspection}");
        let request = page.reviewed(&page.args(), &inspection);
        let result = page.card(&with(&request, json!({"card":made_up_card(),"submit":false}))).await.unwrap();
        assert!(result.yes("filled") && result.no("submitted"), "{result}");
        assert_eq!(result.at("filledFields"), &json!(["number", "expiry"]));
        assert_eq!(page.observe("clicks === 0 && document.querySelector('[autocomplete=cc-exp]').value.length === document.querySelector('[autocomplete=cc-exp]').placeholder.length").await,json!(true));
        page.close().await;
    }
}
