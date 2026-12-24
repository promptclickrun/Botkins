//! A WooCommerce-style checkout whose summary carries no order markers, read, pinned and refused as the page changes, ported from
//! `desktop/test/native-checkout-stability.test.mjs` (the Link card half: the Wallet half serves the page over TLS with a throw-away
//! certificate, which this crate does not do). The test that replaces the browser connection's `send` to reprice the page between the
//! write and the click makes the page reprice itself when the card frame reports its edit. Every card is made up.

mod common;

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use bk_base::{Json, Value, json};
use bk_browser::router::Context;
use bk_checkout::{payments::Action, profile::fill_checkout_profile};
use common::*;

fn item(name: &str, count: u32, line: &str, unit: Option<&str>) -> String {
    let unit = unit.map_or(String::new(), |unit| {
        format!("<span class=\"wc-block-components-order-summary-item__individual-prices price wc-block-components-product-price\"><span class=\"wc-block-components-product-price__value\">{unit}</span></span>")
    });
    format!(
        r#"<div class="wc-block-components-order-summary-item">
  <div class="wc-block-components-order-summary-item__image">
    <div class="wc-block-components-order-summary-item__quantity"><span aria-hidden="true">{count}</span><span class="screen-reader-text">{count} items</span></div>
  </div>
  <div class="wc-block-components-order-summary-item__description">
    <h3 class="wc-block-components-product-name">{name}</h3>
    {unit}
  </div>
  <span class="wc-block-components-order-summary-item__total-price"><span class="screen-reader-text">Total price for {count} items:</span>
    <span class="price wc-block-components-product-price"><span class="wc-block-components-formatted-money-amount wc-block-components-product-price__value">{line}</span></span>
  </span></div>"#
    )
}

fn row(label: &str, value: &str, kind: &str) -> String {
    format!(
        r#"<div class="wc-block-components-totals-item {kind}">
  <span class="wc-block-components-totals-item__label">{label}</span>
  <div class="wc-block-components-totals-item__value"><span class="wc-block-components-formatted-money-amount">{value}</span></div></div>"#
    )
}

fn notebook() -> String {
    item("Notebook", 1, "$12.00", Some("$12.00"))
}

fn ground() -> String {
    row("UPS 2nd Day Air", "$3.00", "wc-block-components-totals-shipping")
}

fn footer(value: &str) -> String {
    row("Total", value, "wc-block-components-totals-footer-item")
}

struct Summary {
    items: String,
    subtotal: &'static str,
    shipping: String,
    extra: String,
    total: &'static str,
    split: bool,
}

impl Default for Summary {
    fn default() -> Self {
        Self { items: notebook(), subtotal: "$12.00", shipping: ground(), extra: String::new(), total: "USD $15.00", split: false }
    }
}

impl Summary {
    fn html(&self) -> String {
        let split = if self.split { "</aside><aside>" } else { "" };
        format!(
            r#"<aside class="wc-block-components-checkout-order-summary__content">
    <div class="wc-block-components-order-summary"><div class="wc-block-components-order-summary__content">{}</div></div>
    {split}
    {}{}{}{}</aside>"#,
            self.items,
            row("Subtotal", self.subtotal, ""),
            self.shipping,
            self.extra,
            footer(self.total)
        )
    }
}

/// The checkout the JavaScript test serves: the processor is the page's own origin.
fn page(summary: &str, sidebar: bool, hydrate: &str, origin: &str) -> String {
    let (inside, outside) = if sidebar { (String::new(), summary.to_owned()) } else { (summary.to_owned(), String::new()) };
    format!(
        r#"<!doctype html><title>Fixture checkout</title><main class="wc-block-checkout">
      <form class="wc-block-checkout__form" method="post">
      <fieldset><legend>Contact</legend><input autocomplete="email" type="email"></fieldset>
      <fieldset><legend>Shipping</legend><input autocomplete="section-shipping shipping given-name"></fieldset>
      <label><input type="radio" name="payment" checked>Card</label>
      <iframe id="card" src="{origin}/fields"></iframe><iframe id="help" src="/help"></iframe>
      {inside}<button type="button">Place order</button></form>
      {outside}</main>
      <script>window.edits = window.clicks = 0;
        onmessage = e => {{ if (e.data === 'edited' && e.origin === '{origin}') edits++ }};
        document.querySelector('button').onclick = () => clicks++;
        {hydrate}
      </script>"#
    )
}

const FIELDS_PAGE: &str = r#"<!doctype html><form>
      <input autocomplete="cc-number" required><input autocomplete="cc-exp" required><input autocomplete="cc-csc" required>
      </form><script>document.oninput = () => parent.postMessage('edited', '*')</script>"#;

struct Stab {
    page: Fixture,
    loads: Arc<AtomicUsize>,
}

/// `summary`: the whole page's order summary; `None` leaves the page with explicit order markers (the JavaScript fixture's other mode,
/// which `explicit_markers` serves).
async fn stab(summary: &str, sidebar: bool, hydrate: &'static str) -> Option<Stab> {
    let loads = Arc::new(AtomicUsize::new(0));
    let counted = loads.clone();
    let summary = summary.to_owned();
    // The listener's origin is not known until it listens, and the page names it: the page is made on each request from the Host header's port.
    let origin = Arc::new(std::sync::OnceLock::<String>::new());
    let seen = origin.clone();
    let page = Fixture::serving(
        move |path| {
            let origin = seen.get().cloned().unwrap_or_default();
            match path.split('?').next().unwrap_or("/") {
                "/fields" => Some(("text/html", FIELDS_PAGE.to_owned())),
                "/checkout" => {
                    counted.fetch_add(1, Ordering::SeqCst);
                    Some(("text/html", page(&summary, sidebar, hydrate, &origin)))
                }
                _ => Some(("text/html", "<!doctype html><p>Help</p>".to_owned())),
            }
        },
        "/nowhere",
        None,
    )
    .await?;
    origin.set(page.origin.clone()).ok();
    let tab = page.open(&format!("{}/checkout", page.origin)).await;
    let mut page = page;
    page.tab_id = tab;
    Some(Stab { page, loads })
}

impl Stab {
    fn args(&self) -> Value {
        json!({"tabId": self.page.tab_id, "origin": self.page.origin, "credentialType": "card", "wallet": false})
    }

    async fn inspect_with(&self, extra: Value) -> Value {
        self.page.inspect(&with(&self.args(), extra)).await.expect("it answers")
    }

    async fn inspect(&self, phase: &str) -> Value {
        self.inspect_with(json!({"phase": phase})).await
    }

    async fn simulate(&self, expression: &str) -> Value {
        self.page.observe(expression).await
    }

    async fn activity(&self) -> Value {
        let mut out = self.page.observe("({ edits, clicks })").await;
        out["loads"] = json!(self.loads.load(Ordering::SeqCst));
        out
    }

    async fn profile(&self) -> Value {
        let payload =
            json!({"tabId": self.page.tab_id, "origin": self.page.origin, "contact": {"email": "test@example.invalid"}, "address": {"name": "Fixture Buyer"}});
        fill_checkout_profile(&self.page.engine, &self.page.payments, &payload, &Context::default()).await
    }

    async fn script(&self) -> Result<Value, bk_base::Error> {
        self.page.call("browser_eval", json!({"tabId": self.page.tab_id, "expression": "window.scripted = true"})).await
    }

    async fn change_frame(&self, id: &str, src: &str) {
        self.simulate(&format!(
            "new Promise(resolve => {{ const frame = document.getElementById({id:?}); frame.onload = () => resolve(true); frame.src = {src:?}; }})"
        ))
        .await;
    }

    async fn card(&self, order: &Value, extra: Value) -> Result<Value, bk_base::Error> {
        let args = with(
            &self.args(),
            json!({"card": {"number": "0000000000000000", "expMonth": 4, "expYear": 2040, "cvc": "000"}, "submit": true, "expectedOrder": order, "expectedAmount": 1500, "currency": "usd"}),
        );
        self.page.card(&with(&args, extra)).await
    }
}

fn refusal(answer: &Value) -> Option<&str> {
    answer.text("refusalCode")
}

fn idle(loads: u64) -> Value {
    json!({"loads": loads, "edits": 0, "clicks": 0})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unmarked_item_and_named_rate_are_read_without_a_supplied_cart() {
    let Some(it) = stab(&Summary::default().html(), false, "").await else { return };
    let review = it.inspect("review").await;
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    let id = review.at("checkout").text("checkoutId").expect("an id");
    assert!(id.starts_with("dom_") && id.len() == 68 && id[4..].chars().all(|c| ('a'..='p').contains(&c)), "{id}");
    assert_eq!(
        review.at("checkout"),
        &json!({
            "checkoutId": id, "origin": it.page.origin, "merchantName": "127.0.0.1", "expressCheckout": false, "currency": "usd", "amount": 1500, "delivery": "UPS 2nd Day Air",
            "lineItems": [{"name": "Notebook", "variant": null, "quantity": 1, "unitAmount": 1200}],
            "totals": [{"type": "subtotal", "displayText": "Subtotal", "amount": 1200}, {"type": "shipping", "displayText": "UPS 2nd Day Air", "amount": 300}]
        })
    );
    assert_eq!(it.inspect("fill").await.at("checkout"), review.at("checkout"));
    assert_eq!(it.inspect("submit").await.at("checkout"), review.at("checkout"));
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_named_rate_from_the_shipping_section_and_the_visible_variant_are_bound() {
    let items = notebook().replace("</h3>", "</h3><div class=\"wc-block-components-item-variant\">Blue</div>");
    let shipping = format!("<div class=\"wc-block-components-totals-shipping\">{}</div>", row("Parcel service", "$3.00", ""));
    let Some(it) = stab(&Summary { items, shipping, total: "$15.00", ..Summary::default() }.html(), false, "").await else { return };
    let review = it.inspect_with(json!({"phase": "review", "claimedOrder": {"merchantName": "Fixture", "currency": "usd"}})).await;
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    assert_eq!(review.at("checkout").at("merchantName"), &json!("Fixture"));
    assert_eq!(review.at("checkout").at("delivery"), &json!("Parcel service"));
    assert_eq!(review.at("checkout").at("lineItems")[0].at("variant"), &json!("Blue"));
    it.simulate("document.querySelector('.wc-block-components-item-variant').textContent = 'Red'").await;
    assert_eq!(refusal(&it.inspect("fill").await), Some("order_mismatch"));
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn personalization_and_coupon_codes_stay_out_of_the_review_but_their_changes_are_pinned() {
    let items = notebook().replace("</h3>", "</h3><div class=\"wc-block-components-product-details\">Gift note: FixtureOnly</div>");
    let extra = row("Coupon: PRIVATE-FIXTURE", "-$2.00", "");
    let Some(it) = stab(&Summary { items, extra, total: "USD $13.00", ..Summary::default() }.html(), false, "").await else { return };
    let review = it.inspect("review").await;
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    assert!(!review.to_string().contains("FixtureOnly") && !review.to_string().contains("PRIVATE-FIXTURE"), "{review}");
    it.simulate("document.querySelector('.wc-block-components-product-details').textContent = 'New note'").await;
    assert_eq!(refusal(&it.inspect("fill").await), Some("order_mismatch"));
    it.simulate(
        "document.querySelector('.wc-block-components-product-details').textContent = 'Gift note: FixtureOnly'; document.querySelectorAll('.wc-block-components-totals-item__label')[2].textContent = 'Coupon: DIFFERENT'",
    )
    .await;
    assert_eq!(refusal(&it.inspect("submit").await), Some("order_mismatch"));
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn recurring_charges_outside_the_item_rows_are_refused() {
    let Some(it) = stab(&Summary::default().html(), false, "").await else { return };
    for terms in [
        "Billed every four weeks",
        "Every 2 months",
        "Reorders weekly",
        "USD 15.00 / yr",
        "<select name=\"billing_frequency\"><option selected>Every 14 days</option></select>",
        "<label><input type=\"radio\" name=\"purchase_type\" checked>Ongoing</label>",
    ] {
        it.simulate(&format!("document.querySelector('main').insertAdjacentHTML('beforeend', {:?}); true", format!("<div id=\"terms\">{terms}</div>"))).await;
        assert_eq!(refusal(&it.inspect("review").await), Some("total_unreadable"), "{terms}");
        it.simulate("document.querySelector('#terms').remove()").await;
    }
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_secondary_total_is_checked_even_outside_the_summary() {
    let Some(it) = stab(&Summary::default().html(), false, "").await else { return };
    async fn secondary(it: &Stab, html: &str) {
        it.simulate(&format!(
            "document.querySelector('#second')?.remove(); document.querySelector('main').insertAdjacentHTML('beforeend', {:?}); true",
            format!("<div id=\"second\">{html}</div>")
        ))
        .await;
    }
    secondary(&it, "Order total: USD 15.00").await;
    assert_eq!(it.inspect("review").await.at("supported"), &json!(true));
    for html in [
        "Total USD 17.00",
        "Grand total: USD $17.00",
        "Total due: 17.00 USD",
        "<span>Amount due</span><strong><span>USD 17.00</span></strong>",
        "Total: pending",
        "<span aria-label=\"Total USD 17.00\">$15.00</span>",
        "<table><tr><th>Total</th><td aria-label=\"USD 17.00\">$15.00</td></tr></table>",
    ] {
        secondary(&it, html).await;
        assert_eq!(refusal(&it.inspect("review").await), Some("total_unreadable"), "{html}");
    }
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cosmetic_edit_changes_the_review_id_but_not_the_pinned_order() {
    let Some(it) = stab(&Summary::default().html(), false, "").await else { return };
    let before = it.inspect("review").await;
    assert_eq!(before.at("supported"), &json!(true), "{before}");
    it.simulate("document.querySelector('.wc-block-components-order-summary-item').insertAdjacentHTML('beforeend', '<small>Help</small>')").await;
    assert_eq!(refusal(&it.inspect("submit").await), Some("order_mismatch"));
    let after = it.inspect("review").await;
    assert_eq!(after.at("supported"), &json!(true), "{after}");
    assert_ne!(before.at("checkout").at("checkoutId"), after.at("checkout").at("checkoutId"));
    let mut same = after.at("checkout").clone();
    same["checkoutId"] = before.at("checkout").at("checkoutId").clone();
    assert_eq!(&same, before.at("checkout"), "only the id of the markup differs");
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stale_sidebar_is_refused_after_the_selected_shipping_rate_changes() {
    let rates = r#"<fieldset class="wc-block-components-shipping-rates-control"><legend>Shipping options</legend>
      <label><input type="radio" name="rates" checked><span>UPS 2nd Day Air</span> <span>$3.00</span></label>
      <label><input type="radio" name="rates">Ground $3.00</label></fieldset>"#;
    let Some(it) = stab(&Summary::default().html(), true, "").await else { return };
    it.simulate(&format!("document.querySelector('form').insertAdjacentHTML('afterbegin', {rates:?})")).await;
    let review = it.inspect("review").await;
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    it.simulate("document.querySelectorAll('[name=rates]')[1].checked = true").await;
    assert_eq!(refusal(&it.inspect("submit").await), Some("order_mismatch"));
    assert_eq!(refusal(&it.inspect("review").await), Some("total_unreadable"));
    it.simulate("document.querySelectorAll('[name=rates]')[1].checked = false").await;
    assert_eq!(refusal(&it.inspect("review").await), Some("total_unreadable"));
    it.simulate("document.querySelector('fieldset').outerHTML = '<select name=\"shipping_method[0]\"><option>UPS 2nd Day Air $4.00</option></select>'").await;
    assert_eq!(refusal(&it.inspect("review").await), Some("total_unreadable"));
    it.simulate("document.querySelector('select').className = 'shipping-method'; document.querySelector('option').textContent = 'UPS 2nd Day Air $3.00'").await;
    let valid = it.inspect("review").await;
    assert_eq!(valid.at("supported"), &json!(true), "{valid}");
    it.simulate("document.querySelector('option').value = 'new-rate'").await;
    assert_eq!(refusal(&it.inspect("submit").await), Some("order_mismatch"));
    it.simulate("document.querySelector('select').remove()").await;
    assert_eq!(refusal(&it.inspect("fill").await), Some("order_mismatch"));
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn several_lines_a_quantity_free_shipping_tax_and_a_coupon_are_reconciled() {
    let summary = Summary {
        items: notebook() + &item("Pencils", 3, "$4.50", None),
        subtotal: "$16.50",
        shipping: row("Free shipping", "Free", ""),
        extra: row("Tax", "$1.30", "") + &row("Discount", "−$2.00", "wc-block-components-totals-discount"),
        total: "$15.80",
        split: false,
    };
    let Some(it) = stab(&summary.html(), true, "").await else { return };
    let review = it.inspect_with(json!({"phase": "review", "claimedOrder": {"merchantName": "Fixture", "currency": "usd"}})).await;
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    let order = review.at("checkout");
    assert_eq!(order.at("amount"), &json!(1580));
    assert_eq!(
        order.at("lineItems"),
        &json!([{"name": "Notebook", "variant": null, "quantity": 1, "unitAmount": 1200}, {"name": "Pencils", "variant": null, "quantity": 3, "unitAmount": 150}])
    );
    let totals: Vec<(String, i64)> =
        order.list("totals").iter().map(|row| (row.text("type").unwrap_or("").to_owned(), row.at("amount").as_i64().unwrap_or(0))).collect();
    assert_eq!(totals, [("subtotal".to_owned(), 1650), ("shipping".to_owned(), 0), ("tax".to_owned(), 130), ("discount".to_owned(), -200)]);
    assert_eq!(order.at("delivery"), &json!("Free shipping"));
    assert_eq!(it.inspect("submit").await.at("checkout"), order);
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ambiguous_or_inconsistent_unmarked_evidence_refuses_before_review() {
    let Some(it) = stab(&Summary::default().html(), false, "").await else { return };
    let cases: Vec<(&str, Summary)> = vec![
        ("extraPrice", Summary { items: notebook().replace("</h3>", "</h3><span class=\"product-price\">$99.00</span>"), ..Summary::default() }),
        (
            "invisiblePrice",
            Summary {
                items: notebook()
                    .replace("class=\"wc-block-components-product-price__value\"", "class=\"wc-block-components-product-price__value\" style=\"opacity:0\""),
                ..Summary::default()
            },
        ),
        ("extraTotal", Summary { extra: "<div>Total: USD $17.00</div>".into(), ..Summary::default() }),
        ("separated", Summary { split: true, ..Summary::default() }),
        ("wrongCount", Summary { items: notebook().replace("for 1 items", "for 2 items"), ..Summary::default() }),
        (
            "hiddenCount",
            Summary {
                items: notebook().replace("aria-hidden=\"true\"", "hidden").replace("<span class=\"screen-reader-text\">1 items</span>", ""),
                ..Summary::default()
            },
        ),
        ("unknownFee", Summary { shipping: row("Express processing fee", "$3.00", ""), ..Summary::default() }),
        ("missingItem", Summary { items: String::new(), ..Summary::default() }),
        ("missingShipping", Summary { shipping: String::new(), total: "USD $12.00", ..Summary::default() }),
        ("unaccounted", Summary { extra: "<div><span>Gift wrap</span><span>$6.00</span></div>".into(), ..Summary::default() }),
        (
            "extraDiscount",
            Summary { extra: row("Discount", "−$2.00", "wc-block-components-totals-discount").repeat(2), total: "USD $11.00", ..Summary::default() },
        ),
        ("wrongRate", Summary { shipping: row("Free shipping", "$3.00", ""), ..Summary::default() }),
        ("total", Summary { total: "USD $15.01", ..Summary::default() }),
        ("subtotal", Summary { subtotal: "$11.00", ..Summary::default() }),
        ("conflictingUnit", Summary { items: item("Notebook", 2, "$12.00", Some("$5.99")), ..Summary::default() }),
        ("fractionalCent", Summary { items: item("Notebook", 7, "$12.00", None), ..Summary::default() }),
        ("quantity", Summary { items: notebook().replace("1 items", "2 items"), ..Summary::default() }),
        ("missingQuantity", Summary { items: notebook().replace("__quantity", "__unknown"), ..Summary::default() }),
        ("duplicate", Summary { extra: footer("USD $15.00"), ..Summary::default() }),
        ("rates", Summary { extra: ground(), total: "USD $18.00", ..Summary::default() }),
        ("unknown", Summary { extra: row("Fee", "$1.00", ""), total: "USD $16.00", ..Summary::default() }),
        ("currency", Summary { subtotal: "CA$12.00", ..Summary::default() }),
        ("secret", Summary { items: item("tok_fixture", 1, "$12.00", None), ..Summary::default() }),
        ("recurring", Summary { items: item("Monthly delivery", 1, "$12.00", None), ..Summary::default() }),
    ];
    for (reason, summary) in cases {
        it.simulate(&format!(
            "document.querySelectorAll('aside').forEach(el => el.remove()); document.querySelector('form').insertAdjacentHTML('beforeend', {:?}); true",
            summary.html()
        ))
        .await;
        let claimed = json!({"currency": "usd", "lineItems": [{"name": "Notebook", "quantity": 1, "unitAmount": 1200}], "totals": [{"type": "shipping", "amount": 300, "displayText": "Shipping"}]});
        let answer = it.inspect_with(json!({"phase": "review", "claimedOrder": claimed})).await;
        assert_eq!(answer.at("supported"), &json!(false), "{reason}: {answer}");
        assert!(answer.get("checkout").is_none(), "{reason}");
        assert!(matches!(refusal(&answer), Some("order_unreadable" | "total_unreadable")), "{reason}: {answer}");
    }
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repriced_summary_after_the_card_is_written_does_not_get_the_click() {
    // The JavaScript test reprices the page when the click's call is about to go out; here the page reprices itself when the card frame
    // reports the edit, which is before the checks that come after the write.
    let hydrate = "onmessage = e => { if (e.data === 'edited') { edits++; document.querySelector('.wc-block-components-totals-footer-item .wc-block-components-formatted-money-amount').textContent = 'USD $19.00'; } };";
    let Some(it) = stab(&Summary::default().html(), false, hydrate).await else { return };
    let review = it.inspect("review").await;
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    let result = it.card(review.at("checkout"), json!({})).await.expect("an answer");
    assert_eq!(result.at("filled"), &json!(true), "{result}");
    assert_eq!(result.at("secretTabProtected"), &json!(true));
    assert!(result.at("submitted") != &json!(true), "{result}");
    assert!(result.text("submitRefused").is_some(), "{result}");
    assert!(!result.to_string().contains("0000000000000000"));
    let seen = it.activity().await;
    assert_eq!((seen.at("edits").as_u64().unwrap_or(0), seen.at("clicks").as_u64()), (3, Some(0)), "{seen}");
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_compact_line_price_and_shipping_description_are_bound_across_rechecks() {
    let items = r#"<div class="order-summary-item"><span class="item-name">Book</span>
      <span class="item-quantity">2</span><span class="formatted-money-amount">$12.00</span></div>"#
        .to_owned();
    let shipping = row("Shipping", "$3.00", "").replace("</div></div>", "</div><div class=\"totals-item__description\">Postal service</div></div>");
    let Some(it) = stab(&Summary { items, shipping, ..Summary::default() }.html(), false, "").await else { return };
    let review = it.inspect("review").await;
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    assert_eq!(review.at("checkout").at("lineItems"), &json!([{"name": "Book", "variant": null, "quantity": 2, "unitAmount": 600}]));
    assert_eq!(review.at("checkout").at("delivery"), &json!("Postal service"));
    it.simulate("document.querySelector('.item-quantity').textContent = '3'").await;
    assert_eq!(refusal(&it.inspect("submit").await), Some("order_mismatch"));
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_differently_prefixed_summary_is_pinned_and_one_submit_is_allowed() {
    let Some(it) = stab(&Summary::default().html().replace("wc-block-components-", "store-"), false, "").await else { return };
    let review = it.inspect("review").await;
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    let order = review.at("checkout").clone();
    it.simulate("document.querySelector('.store-product-name').textContent = 'Other'").await;
    assert_eq!(refusal(&it.inspect("submit").await), Some("order_mismatch"));
    it.simulate("document.querySelector('.store-product-name').textContent = 'Notebook'; document.querySelector('.store-totals-shipping .store-totals-item__label').textContent = 'Ground'").await;
    let refused = it.card(&order, json!({})).await.expect("an answer");
    assert_eq!(refused.at("submitRefused"), &json!("order_mismatch"), "{refused}");
    assert_eq!(it.activity().await, idle(1));
    it.simulate("document.querySelector('.store-totals-shipping .store-totals-item__label').textContent = 'UPS 2nd Day Air'").await;
    let result = it.card(&order, json!({})).await.expect("it submits");
    assert_eq!(result.at("submitted"), &json!(true), "{result}");
    assert_eq!(result.at("secretTabProtected"), &json!(true));
    assert!(!result.to_string().contains("0000000000000000"));
    let again = it.card(&order, json!({})).await.expect_err("only one submit");
    assert!(refused_error(&again));
    assert_eq!(it.activity().await, json!({"loads": 1, "edits": 3, "clicks": 1}));
    // The receipt is believed only for the same order.
    let receipt = || it.page.inspect_value(json!({"phase": "receipt", "checkoutId": order.at("checkoutId")}));
    it.simulate(
        "document.querySelector('button').remove(); document.querySelector('main').insertAdjacentHTML('afterbegin', '<h1>Order confirmed</h1><p>Order number: ABC-5123</p>'); document.querySelector('.store-product-name').textContent = 'Different item'",
    )
    .await;
    assert!(receipt_of(&it, receipt().await).is_none());
    it.simulate("document.querySelector('.store-product-name').textContent = 'Notebook'").await;
    assert_eq!(receipt_of(&it, receipt().await).as_deref(), Some("ABC-5123"));
    it.page.close().await;
}

fn refused_error(error: &bk_base::Error) -> bool {
    error.code().is_some()
}

fn receipt_of(_it: &Stab, answer: Value) -> Option<String> {
    answer.at("receipt").text("orderId").map(str::to_owned)
}

trait InspectValue {
    async fn inspect_value(&self, extra: Value) -> Value;
}

impl InspectValue for Fixture {
    async fn inspect_value(&self, extra: Value) -> Value {
        let args = with(&json!({"tabId": self.tab_id, "origin": self.origin, "credentialType": "card", "wallet": false}), extra);
        self.payments.run(Action::Inspect, &args, &Context::default()).await.expect("it answers")
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn same_url_hydration_after_required_cleanup_keeps_the_verified_checkout() {
    let Some(it) = stab(&Summary::default().html(), false, "history.replaceState({ ready: true }, '', location.href)").await else { return };
    it.script().await.expect("a script ran");
    assert_eq!(it.profile().await, json!({"code": "checkout_changed", "filled": 0, "contactFilled": 0, "addressFilled": 0}));
    let first = it.inspect("review").await;
    let second = it.inspect("review").await;
    assert!(first.get("refusalCode").is_none() && second.get("refusalCode").is_none(), "{first} {second}");
    assert_eq!(first.at("checkout").at("amount"), &json!(1500));
    assert_eq!(it.simulate("!!window.scripted").await, json!(false));
    assert_eq!(it.inspect("submit").await.at("supported"), &json!(true));
    assert_eq!(it.activity().await, idle(2));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refreshed_help_frame_is_not_a_recipient_and_a_refreshed_card_frame_needs_a_new_review() {
    let Some(it) = stab(&Summary::default().html(), false, "").await else { return };
    let review = it.inspect("review").await;
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    it.change_frame("help", "/help?refresh").await;
    assert_eq!(it.inspect("submit").await.at("supported"), &json!(true));
    it.simulate("document.querySelector('#help').contentWindow.history.replaceState(null, '', '/help#next')").await;
    assert_eq!(it.inspect("submit").await.at("supported"), &json!(true));
    it.change_frame("card", &format!("{}/fields", it.page.origin)).await;
    let after = it.page.inspect(&with(&it.args(), json!({"phase": "submit"}))).await;
    assert!(
        match &after {
            Ok(answer) => refusal(answer) == Some("checkout_changed"),
            Err(error) => error.code() == Some("checkout_changed"),
        },
        "{after:?}"
    );
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn widgets_are_found_again_and_only_one_dispatch_goes_to_the_pinned_fields() {
    let Some(it) = stab(&Summary::default().html(), false, "").await else { return };
    let order = it.inspect("review").await.at("checkout").clone();
    it.change_frame("help", &format!("{}/fields", it.page.origin)).await;
    assert_eq!(refusal(&it.inspect("fill").await), Some("duplicate_fields"));
    it.change_frame("help", "/help?back").await;
    assert_eq!(it.inspect("fill").await.at("supported"), &json!(true));
    it.simulate("document.querySelector('.wc-block-components-product-name').textContent = 'Other item'").await;
    assert_eq!(refusal(&it.inspect("submit").await), Some("order_mismatch"));
    it.simulate("document.querySelector('.wc-block-components-product-name').textContent = 'Notebook'").await;
    assert_eq!(it.inspect("submit").await.at("supported"), &json!(true));
    assert_eq!(it.activity().await, idle(1));
    let result = it.card(&order, json!({})).await.expect("it submits");
    assert_eq!(result.at("submitted"), &json!(true), "{result}");
    assert_eq!(result.at("secretTabProtected"), &json!(true));
    assert!(!result.to_string().contains("0000000000000000"));
    assert!(it.card(&order, json!({})).await.is_err(), "only one dispatch");
    assert_eq!(it.activity().await, json!({"loads": 1, "edits": 3, "clicks": 1}));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn passive_frame_and_dom_reads_do_not_taint_the_page_or_stop_a_protected_profile_fill() {
    let Some(it) = stab(&Summary::default().html(), false, "").await else { return };
    let read = |method: &'static str, params: Value| {
        let page = &it.page;
        async move { page.call("browser_cdp", json!({"tabId": page.tab_id, "method": method, "params": params})).await.map(|answer| answer.at("result").clone()) }
    };
    read("Page.getFrameTree", json!({})).await.expect("a passive read");
    read("Page.getLayoutMetrics", json!({})).await.expect("a passive read");
    let root = read("DOM.getDocument", json!({})).await.expect("a passive read");
    let query = json!({"nodeId": root.at("root").at("nodeId"), "selector": "form"});
    let node = read("DOM.querySelector", query.clone()).await.expect("a passive read");
    read("DOM.querySelectorAll", query).await.expect("a passive read");
    read("DOM.describeNode", json!({"nodeId": node.at("nodeId")})).await.expect("a passive read");
    read("DOM.getAttributes", json!({"nodeId": node.at("nodeId")})).await.expect("a passive read");
    assert_eq!(it.profile().await, json!({"code": "filled", "filled": 2, "contactFilled": 1, "addressFilled": 1}));
    assert_eq!(it.inspect("review").await.at("supported"), &json!(true));
    assert_eq!(it.activity().await, idle(1));
    let scripted = it.script().await.expect_err("the page holds private values");
    assert!(scripted.message().contains("securely filled"), "{}", scripted.message());
    let again = read("Page.getFrameTree", json!({})).await.expect_err("nor is this allowed now");
    assert!(again.message().contains("securely filled"), "{}", again.message());
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cleanup_refuses_an_intervening_top_level_url_change_even_if_the_final_url_matches() {
    let Some(it) = stab(&Summary::default().html(), false, "history.replaceState(null, '', '/other'); history.replaceState(null, '', '/checkout')").await
    else {
        return;
    };
    it.script().await.expect("a script ran");
    assert_eq!(refusal(&it.inspect("review").await), Some("checkout_changed"));
    assert_eq!(it.activity().await, idle(2));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pinned_child_changing_its_route_and_back_still_invalidates_the_review() {
    let Some(it) = stab(&Summary::default().html(), false, "").await else { return };
    assert_eq!(it.inspect("review").await.at("supported"), &json!(true));
    it.simulate("{ const frame = document.querySelector('#card').contentWindow; frame.history.replaceState(null, '', '/other'); frame.history.replaceState(null, '', '/fields'); }").await;
    assert_eq!(refusal(&it.inspect("fill").await), Some("checkout_changed"));
    assert_eq!(it.activity().await, idle(1));
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_passive_read_cannot_erase_prior_scripting_or_turn_a_second_document_into_hydration() {
    let Some(it) = stab(&Summary::default().html(), false, "if (sessionStorage.reload === 'once') { sessionStorage.clear(); location.reload() }").await else {
        return;
    };
    let cdp = |method: &'static str, params: Value| it.page.call("browser_cdp", json!({"tabId": it.page.tab_id, "method": method, "params": params}));
    cdp("Runtime.evaluate", json!({"expression": "sessionStorage.reload = 'once'; true"})).await.expect("a script ran");
    cdp("Page.getFrameTree", json!({})).await.expect("a passive read");
    assert_eq!(it.profile().await.at("code"), &json!("checkout_changed"));
    assert_eq!(refusal(&it.inspect("review").await), Some("checkout_changed"));
    assert_eq!(it.activity().await, idle(3));
    it.page.close().await;
}
