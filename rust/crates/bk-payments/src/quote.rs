//! What a Shop checkout comes to, before anything is paid, and whether a finished one is the order
//! that was approved (`shopQuote`, `confirmShopOrder`, `validIntent` and `matching` of
//! `shop-wallet.mjs`).

use std::sync::LazyLock;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time, uuid};
use regex::Regex;
use url::Url;

use crate::{
    ledger::money,
    money::is_supported_currency,
    util::{digest, first, safe_int, strict_eq},
};

/// The refusal for a checkout that can't be trusted.
const REVIEW: &str = "Review this order in the merchant checkout.";

fn check(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(Error::new(REVIEW)) }
}

/// The interval code Shop uses for a spending period. A period without one has no `interval`.
pub fn period_code(period: &str) -> Option<&'static str> {
    match period {
        "week" => Some("P1W"),
        "month" => Some("P1M"),
        _ => None,
    }
}

fn unique(rows: &[&Value]) -> Option<Value> {
    (rows.len() == 1).then(|| rows[0].clone())
}

/// A short single line of text: no control characters.
fn clean(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| !text.is_empty() && js::len(text) <= 240 && !text.chars().any(|c| c < ' ' || c == '\u{7f}'))
}

/// The one `total` row of a document, and its amount.
fn total(doc: &Value) -> Option<Value> {
    let rows: Vec<&Value> = doc.at("totals").as_array()?.iter().filter(|row| row.text("type") == Some("total")).collect();
    unique(&rows)?.get("amount").cloned()
}

fn order_status(doc: &Value) -> &'static str {
    match doc.at("order").text("status") {
        Some("canceled") => "canceled",
        Some("refunded") => "refunded",
        Some("partially_refunded") => "partially_refunded",
        _ => "ordered",
    }
}

/// The ledger status a finished checkout stands for.
pub fn finished_status(doc: &Value) -> &'static str {
    order_status(doc)
}

/// Whether a description of the purchases a permission is for is acceptable: 100 to 500
/// characters, with no link, address or long number in it.
pub fn valid_intent(text: &Value) -> bool {
    static BAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)https?:|www\.|@|[0-9]{12,}").expect("a fixed pattern"));
    text.as_str().is_some_and(|text| js::len(js::trim(text)) >= 100 && js::len(text) <= 500 && !BAD.is_match(text))
}

/// Whether Shop's spend permission `permission` is the one the person set up for `grant`.
pub fn matching(grant: &Value, permission: &Value) -> bool {
    let shops: Vec<&Value> = permission.at("shops").as_array().map(|shops| shops.iter().collect()).unwrap_or_default();
    let interval = permission.at("period").get("interval").filter(|value| !value.is_null());
    let wanted = period_code(grant.text("period").unwrap_or("")).map(Value::from);
    permission.text("status") == Some("active")
        && unique(&shops).is_some_and(|shop| strict_eq(&shop, grant.at("shop")))
        && strict_eq(permission.at("currency"), grant.at("currency"))
        && strict_eq(permission.at("approval_limit"), grant.at("limit"))
        && strict_eq(permission.at("per_purchase_limit"), grant.at("perOrder"))
        && interval.cloned() == wanted
        && (!json::truthy(grant.at("providerId")) || strict_eq(grant.at("providerId"), permission.at("id")))
}

/// `[item.id, item.price, quantity]` of every line, sorted as `Array.prototype.sort` sorts them,
/// as a digest.
fn fingerprint_lines(doc: &Value) -> String {
    let mut rows: Vec<(Vec<u16>, Value)> = doc
        .list("line_items")
        .iter()
        .map(|line| {
            let row = Value::Array(vec![line.at("item").at("id").clone(), line.at("item").at("price").clone(), line.at("quantity").clone()]);
            (js::string(&row).encode_utf16().collect(), row)
        })
        .collect();
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    digest(&Value::Array(rows.into_iter().map(|(_, row)| row).collect()))
}

/// What a quote is bound to. The same three things must be true of the finished order.
#[derive(Clone, Debug, PartialEq)]
pub struct Expected {
    pub id: String,
    pub currency: String,
    pub amount: i64,
    pub lines: String,
}

impl Expected {
    pub fn to_value(&self) -> Value {
        json!({"id": self.id, "currency": self.currency, "amount": self.amount, "lines": self.lines})
    }

    pub fn from_value(value: &Value) -> Option<Self> {
        Some(Self {
            id: value.text("id")?.to_owned(),
            currency: value.text("currency")?.to_owned(),
            amount: value.whole("amount")?,
            lines: value.text("lines")?.to_owned(),
        })
    }
}

/// The merchant's order number when `doc` is the completed checkout that was approved.
pub fn confirm_shop_order(doc: &Value, expected: &Expected) -> Option<String> {
    let amount = total(doc);
    if doc.text("id") != Some(&expected.id)
        || doc.text("currency") != Some(&expected.currency)
        || amount.as_ref().and_then(Value::as_i64) != Some(expected.amount)
        || doc.text("status") != Some("completed")
    {
        return None;
    }
    static ORDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^gid://shopify/Order/[0-9]+$").expect("a fixed pattern"));
    let order = doc.at("order");
    let id = order.text("id").filter(|id| ORDER.is_match(id))?;
    if json::truthy(order.at("checkout_id")) && order.text("checkout_id") != Some(&expected.id) {
        return None;
    }
    if json::truthy(order.at("currency")) && order.text("currency") != Some(&expected.currency) {
        return None;
    }
    if json::truthy(order.at("totals")) && total(order).as_ref().and_then(Value::as_i64) != Some(expected.amount) {
        return None;
    }
    if json::truthy(doc.at("line_items")) && fingerprint_lines(doc) != expected.lines {
        return None;
    }
    id.rsplit('/').next().map(str::to_owned)
}

/// What a checkout shows and what it is bound to.
#[derive(Clone, Debug)]
pub struct Quote {
    pub expected: Expected,
    /// Changes when anything the person is told changes.
    pub fingerprint: String,
    /// What the person can pay with: `{ key, brand, last4 }`.
    pub cards: Vec<Value>,
    /// The instruments of the checkout the cards stand for, in the same order.
    pub offered: Vec<Value>,
    pub disclosures: Vec<String>,
    pub raw: Value,
    /// The order, as the approval card shows it.
    pub order: Value,
}

fn display(instrument: &Value) -> Value {
    first(&[instrument.get("display"), instrument.get("card")]).cloned().unwrap_or_else(|| json!({}))
}

fn digits(instrument: &Value) -> Option<Value> {
    let shown = display(instrument);
    first(&[shown.get("last_digits"), shown.get("last4"), shown.get("last_four")]).cloned()
}

/// `shopQuote(doc, source)`: refuses a checkout that isn't ready, isn't whole or isn't safe to show.
/// `source` holds `{ shop, origin, tabId? }`, `now` is the time in milliseconds.
pub fn shop_quote(doc: &Value, source: &Value, now: i64) -> Result<Quote> {
    let browser = source.get("tabId").is_some_and(|tab| !tab.is_null());
    if browser && let Some(step) = doc.at("webmcp").get("step").filter(|step| json::truthy(step)) {
        let (current, all) = (step.at("current"), step.at("all"));
        check(
            all.as_array().is_some_and(|all| all.last().is_some_and(|last| strict_eq(last, current))) && matches!(current.as_str(), Some("payment" | "review")),
        )?;
    }
    let warnings: Vec<&Value> = match doc.get("messages").filter(|messages| !messages.is_null()) {
        Some(messages) => messages.as_array().ok_or_else(|| Error::new("warnings.filter is not a function"))?.iter().collect(),
        None => Vec::new(),
    };
    let summaries: Vec<&Value> = warnings.iter().copied().filter(|message| message.text("code") == Some("checkout_summary")).collect();
    let summary = unique(&summaries).and_then(|message| message.get("content").cloned());
    let reviewed_page =
        browser && doc.text("status") == Some("requires_escalation") && warnings.iter().any(|message| message.text("code") == Some("buyer_review_required"));
    check(doc.text("status") == Some("ready_for_complete") || reviewed_page)?;
    check(warnings.iter().all(|message| message.text("type") != Some("error") || (reviewed_page && message.text("code") == Some("buyer_review_required"))))?;
    check(browser || summary.as_ref().and_then(Value::as_str).is_some_and(|text| !js::trim(text).is_empty() && js::len(text) <= 8000))?;
    let amount = total(doc);
    let id = doc.text("id").unwrap_or("");
    check(
        doc.text("id").is_some_and(|id| id.starts_with("gid://shopify/Checkout/") && js::len(id) < 4096)
            && doc.text("currency").is_some_and(is_supported_currency)
            && amount.as_ref().is_some_and(money),
    )?;
    check(!json::truthy(doc.at("expires_at")) || doc.text("expires_at").and_then(time::parse).is_some_and(|expires| expires > now))?;
    let items = doc.at("line_items").as_array().filter(|items| !items.is_empty() && items.len() <= 50);
    check(items.is_some())?;
    let mut line_items = Vec::new();
    for line in items.map(Vec::as_slice).unwrap_or_default() {
        let (item, quantity) = (line.at("item"), line.at("quantity"));
        check(
            clean(item.get("title"))
                && clean(item.get("id"))
                && safe_int(quantity).is_some_and(|q| (1..=99).contains(&q))
                && safe_int(item.at("price")).is_some_and(|price| price >= 0),
        )?;
        line_items.push(
            json!({"name": item.at("title").clone(), "quantity": quantity.clone(), "unitAmount": item.at("price").clone(), "sku": item.at("id").clone()}),
        );
    }
    let instruments = doc.at("payment").get("instruments").filter(|list| !list.is_null()).and_then(Value::as_array).cloned().unwrap_or_default();
    let offered: Vec<Value> = instruments
        .into_iter()
        .filter(|instrument| {
            let kind = instrument.get("type").map(js::string).unwrap_or_else(|| "undefined".into());
            let last = digits(instrument).map(|last| js::string(&last)).unwrap_or_else(|| "undefined".into());
            clean(instrument.get("id"))
                && (kind == "shop_pay" || kind == "card")
                && (if browser { instrument.get("selected") == Some(&Value::Bool(true)) } else { instrument.text("handler_id") == Some("shop_pay") })
                && last.len() == 4
                && last.bytes().all(|byte| byte.is_ascii_digit())
        })
        .collect();
    check(!offered.is_empty() && offered.len() <= 12)?;
    let cards: Vec<Value> = offered
        .iter()
        .map(|instrument| {
            let shown = display(instrument);
            let brand = if clean(shown.get("brand")) { shown.at("brand").clone() } else { Value::from("Shop Pay") };
            json!({"key": uuid(), "brand": brand, "last4": js::string(&digits(instrument).unwrap_or(Value::Null))})
        })
        .collect();
    let mut marks: Vec<String> = cards.iter().map(|card| format!("{}:{}", js::string(card.at("brand")), js::string(card.at("last4")))).collect();
    marks.sort();
    marks.dedup();
    check(marks.len() == cards.len())?;
    let mut disclosures: Vec<Value> = warnings.iter().filter_map(|message| message.get("content")).filter(|content| json::truthy(content)).cloned().collect();
    for link in doc.get("links").filter(|links| !links.is_null()).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
        let url = link.text("url").and_then(|text| Url::parse(text).ok()).ok_or_else(|| Error::coded("ERR_INVALID_URL", "Invalid URL"))?;
        check(url.scheme() == "https" && url.username().is_empty() && url.password().is_none())?;
        let title = [link.get("title"), link.get("type")]
            .into_iter()
            .flatten()
            .find(|value| json::truthy(value))
            .map_or_else(|| "Merchant terms".to_owned(), js::string);
        disclosures.push(Value::from(format!("{title}: {}", url.as_str())));
    }
    let texts: Vec<String> = disclosures.iter().filter_map(|text| text.as_str().map(str::to_owned)).collect();
    check(texts.len() == disclosures.len() && js::len(&texts.join("\n")) <= 12000)?;
    let mut costs = Vec::new();
    for row in doc.list("totals").iter().filter(|row| row.text("type") != Some("total")) {
        let label = [row.get("display_text"), row.get("type")].into_iter().flatten().find(|value| json::truthy(value));
        check(safe_int(row.at("amount")).is_some() && clean(label))?;
        costs.push(json!({"label": label.cloned().unwrap_or(Value::Null), "amount": row.at("amount").clone()}));
    }
    let expected = Expected {
        id: id.to_owned(),
        currency: doc.text("currency").unwrap_or("").to_owned(),
        amount: amount.as_ref().and_then(Value::as_i64).unwrap_or(0),
        lines: fingerprint_lines(doc),
    };
    let missing = |key: &str| doc.get(key).cloned().unwrap_or(Value::Null);
    let marks_of: Vec<Value> = offered
        .iter()
        .map(|instrument| {
            Value::Array(
                ["id", "handler_id", "type"]
                    .iter()
                    .map(|key| instrument.get(key).cloned().unwrap_or(Value::Null))
                    .chain([display(instrument), instrument.get("selected").cloned().unwrap_or(Value::Null)])
                    .collect(),
            )
        })
        .collect();
    let fingerprint = digest(&Value::Array(vec![
        json!({"id": expected.id, "amount": expected.amount, "currency": expected.currency, "lines": expected.lines}),
        missing("line_items"),
        missing("totals"),
        missing("buyer"),
        missing("fulfillment"),
        missing("discounts"),
        missing("messages"),
        missing("links"),
        missing("webmcp"),
        missing("continue_url"),
        Value::Array(marks_of),
        missing("status"),
    ]));
    let mut order = Map::new();
    order.put("origin", source.at("origin").clone());
    order.put("merchantName", source.at("shop").clone());
    order.put("currency", expected.currency.to_lowercase());
    order.put("amount", expected.amount);
    order.put("checkoutId", digest(&Value::from(id)));
    order.put("delivery", if browser { "As shown on the current Shopify checkout page" } else { "As shown in the Shop checkout summary" });
    order.put("lineItems", line_items);
    order.put("costs", costs);
    Ok(Quote { expected, fingerprint, cards, offered, disclosures: texts, raw: doc.clone(), order: Value::Object(order) })
}
