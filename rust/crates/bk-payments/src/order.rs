//! The order a person approves, as the browser read it from the page, and every check that what
//! is paid for is that order (`link-checkout.mjs`).
//!
//! The browser supplies these facts, not the tool call. It enforces the order again in the page
//! right before filling and right before submitting. Here the same order is compared with the
//! words of one refusal for "cannot read it" and one for "it changed".

use std::sync::LazyLock;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use regex::Regex;

use crate::{
    redact::{clean_text, redact_text},
    terms::VALID_TOTAL_TYPES,
    util::{MAX_SAFE, digest, first, safe_int, strict_eq, strict_eq_opt},
};

fn unknown() -> Error {
    Error::new("Cannot verify the complete checkout. Show the browser and review the order yourself.")
}

fn changed() -> Error {
    Error::new("Checkout changed or does not match. Review the new order and request fresh approval.")
}

static ODD_CHARACTERS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]").expect("a fixed pattern"));
static LOOKS_LIKE_CARD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:[0-9][ -]?){12,}").expect("a fixed pattern"));

/// `label(value, max)`: text a person reads in an order. Nothing that could carry a number, a
/// control character or a secret.
fn label(value: Option<&Value>, max: usize) -> Result<String> {
    let text = value.and_then(Value::as_str).ok_or_else(unknown)?;
    if js::trim(text).is_empty()
        || js::len(text) > max
        || ODD_CHARACTERS.is_match(text)
        || LOOKS_LIKE_CARD.is_match(text)
        || redact_text(text, &[], &[]) != text
    {
        return Err(unknown());
    }
    Ok(js::trim(text).to_owned())
}

/// `integer(value, min)`: a whole number JavaScript counts exactly, at least `min`.
fn integer(value: Option<&Value>, min: i64) -> Result<i64> {
    value.and_then(safe_int).filter(|number| *number >= min).ok_or_else(unknown)
}

fn checked(sum: i128, min: i64) -> Result<i64> {
    i64::try_from(sum).ok().filter(|number| number.abs() <= MAX_SAFE && *number >= min).ok_or_else(unknown)
}

/// Whether the inspection shows a protected Link express checkout. A saved-card, one-click or
/// third-party wallet button is never one: those stay with the owner.
pub fn protected_express_checkout(inspection: &Value) -> Result<bool> {
    let express = first(&[inspection.get("expressCheckout"), inspection.at("checkout").get("expressCheckout")]);
    match express {
        None | Some(Value::Bool(false)) => Ok(false),
        Some(express) => {
            if express.text("provider") != Some("link") || !express.yes("protected") || !inspection.yes("supportsOrderGuard") {
                return Err(Error::new("This express checkout needs you. Show the browser and finish it yourself."));
            }
            Ok(true)
        }
    }
}

/// What a fill is for when the browser can't itemize: the destination only.
pub fn manual_fill_target(origin: &str, amount: i64, currency: &str, credential_type: &str, merchant_name: &str, inspection: Option<&Value>) -> Result<Value> {
    if credential_type == "card" {
        return Ok(json!({"origin": origin, "amount": amount, "currency": currency, "merchantName": label(Some(&Value::from(merchant_name)), 140)?}));
    }
    let none = Value::Null;
    let inspection = inspection.unwrap_or(&none);
    if protected_express_checkout(inspection)?
        || !inspection.yes("supported")
        || inspection.get("origin").is_some_and(|found| !found.is_null() && found.as_str() != Some(origin))
    {
        return Err(unknown());
    }
    let account = label(inspection.get("merchantAccountId"), 120)?;
    let name = inspection.filled("merchantName").map(Value::from).unwrap_or_else(|| Value::from(account.as_str()));
    Ok(json!({"origin": origin, "amount": amount, "currency": currency, "merchantAccountId": account, "merchantName": label(Some(&name), 140)?}))
}

/// `checkoutOrder(inspection, origin, type)`: the order the page shows, or the refusal that says it
/// can't be verified or doesn't add up.
pub fn checkout_order(inspection: &Value, origin: &str, credential_type: &str) -> Result<Value> {
    let express = protected_express_checkout(inspection)?;
    let raw = Some(inspection.at("checkout")).filter(|raw| json::truthy(raw)).ok_or_else(unknown)?;
    if !inspection.yes("supportsOrderGuard") || raw.no("verified") || raw.get("origin").is_some_and(|found| !found.is_null() && found.as_str() != Some(origin))
    {
        return Err(unknown());
    }
    if let (Some(amount), Some(page)) = (raw.get("amount").filter(|v| !v.is_null()), raw.get("pageTotal").filter(|v| !v.is_null()))
        && !strict_eq(amount, page)
    {
        return Err(unknown());
    }
    let amount = integer(first(&[raw.get("amount"), raw.get("pageTotal")]), 1)?;
    let currency = label(raw.get("currency"), 3)?.to_lowercase();
    let items = raw.at("lineItems").as_array().filter(|items| !items.is_empty() && items.len() <= 50);
    if !(currency.len() == 3 && currency.bytes().all(|byte| byte.is_ascii_lowercase())) || items.is_none() {
        return Err(unknown());
    }
    let mut line_items = Vec::new();
    let mut subtotal: i128 = 0;
    for item in items.unwrap_or(&Vec::new()) {
        let name = label(item.get("name"), 160)?;
        let variant = if item.get("variant").is_some_and(Value::is_null) { Value::Null } else { Value::from(label(item.get("variant"), 160)?) };
        let sku = match item.get("sku").filter(|sku| !sku.is_null()) {
            Some(sku) => Some(label(Some(sku), 100)?),
            None => None,
        };
        let quantity = integer(item.get("quantity"), 1)?;
        let unit = integer(first(&[item.get("unitAmount"), item.get("unit_amount")]), 0)?;
        subtotal = i128::from(checked(subtotal + i128::from(quantity) * i128::from(unit), 0)?);
        let mut row = Map::new();
        row.put("name", name);
        row.put("variant", variant);
        if let Some(sku) = sku {
            row.put("sku", sku);
        }
        row.put("quantity", quantity);
        row.put("unitAmount", unit);
        line_items.push(Value::Object(row));
    }
    let mut total = subtotal;
    let rows = raw.get("totals");
    if let Some(rows) = rows
        && rows.as_array().is_none_or(|rows| rows.len() > 20)
    {
        return Err(unknown());
    }
    let mut totals = Vec::new();
    for row in rows.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        let kind = row.text("type").filter(|kind| VALID_TOTAL_TYPES.contains(kind)).ok_or_else(unknown)?;
        let value = integer(row.get("amount"), -MAX_SAFE)?;
        match kind {
            "total" => {
                if value != amount {
                    return Err(changed());
                }
            }
            "subtotal" | "items_base_amount" => {
                if i128::from(value) != subtotal {
                    return Err(changed());
                }
            }
            _ => total = i128::from(checked(total + i128::from(value), -MAX_SAFE)?),
        }
        totals.push(json!({"type": kind, "displayText": label(first(&[row.get("displayText"), row.get("display_text")]), 120)?, "amount": value}));
    }
    if total != i128::from(amount) {
        return Err(changed());
    }
    let account = first(&[raw.get("merchantAccountId"), inspection.get("merchantAccountId")]);
    if credential_type == "link_pay_token" && (!inspection.yes("supported") || !account.is_some_and(json::truthy)) {
        return Err(unknown());
    }
    if json::truthy(inspection.at("merchantAccountId")) && !strict_eq_opt(inspection.get("merchantAccountId"), account) {
        return Err(changed());
    }
    if json::truthy(inspection.at("merchantName")) && json::truthy(raw.at("merchantName")) && !strict_eq(inspection.at("merchantName"), raw.at("merchantName"))
    {
        return Err(changed());
    }
    let mut order = Map::new();
    order.put("checkoutId", label(raw.get("checkoutId"), 200)?);
    order.put("origin", origin);
    order.put("merchantName", label(first(&[raw.get("merchantName"), inspection.get("merchantName")]), 140)?);
    if let Some(account) = account.filter(|account| json::truthy(account)) {
        order.put("merchantAccountId", label(Some(account), 120)?);
    }
    order.put("amount", amount);
    order.put("currency", currency);
    order.put("lineItems", line_items);
    order.put("totals", totals);
    order.put("delivery", label(raw.get("delivery"), 240)?);
    order.put("expressCheckout", express);
    Ok(Value::Object(order))
}

/// `compareOrder(order, current)`: refuses unless the two are the same, to the byte.
pub fn compare_order(order: &Value, current: &Value) -> Result<()> {
    if digest(current) == digest(order) { Ok(()) } else { Err(changed()) }
}

/// The order as Link's request words it.
pub fn link_order_terms(order: &Value) -> Value {
    let items: Vec<Value> = order
        .list("lineItems")
        .iter()
        .map(|item| {
            let mut row = Map::new();
            row.put("name", item.at("name").clone());
            row.put("quantity", item.at("quantity").clone());
            row.put("unit_amount", item.at("unitAmount").clone());
            if json::truthy(item.at("variant")) {
                row.put("description", item.at("variant").clone());
            }
            if json::truthy(item.at("sku")) {
                row.put("sku", item.at("sku").clone());
            }
            Value::Object(row)
        })
        .collect();
    let totals: Vec<Value> = order
        .list("totals")
        .iter()
        .map(|row| json!({"type": row.at("type").clone(), "display_text": row.at("displayText").clone(), "amount": row.at("amount").clone()}))
        .collect();
    json!({"lineItems": items, "totals": totals})
}

/// `checkOrderTerms(order, input)`: refuses when what was said of the order (by the bot, by Link, by
/// a receipt) conflicts with the order. A missing echo is no conflict; a different one is.
pub fn check_order_terms(order: &Value, input: &Value) -> Result<()> {
    let wrong = |value: &Value, wanted: &Value| !value.is_null() && !strict_eq(value, wanted);
    let currency_differs = match input.at("currency") {
        Value::String(code) => Some(code.to_lowercase()) != order.text("currency").map(str::to_owned),
        _ => true,
    };
    let name = order.at("merchantName");
    if !input.get("amount").is_some_and(|amount| strict_eq(amount, order.at("amount")))
        || currency_differs
        || wrong(input.at("merchantName"), name)
        || wrong(input.at("merchant_name"), name)
        || wrong(input.at("delivery"), order.at("delivery"))
    {
        return Err(changed());
    }
    let items = first(&[input.get("lineItems"), input.get("line_items")]);
    if let Some(items) = items {
        let ours = order.list("lineItems");
        let differs = match items.as_array() {
            Some(rows) if rows.len() == ours.len() => rows.iter().zip(ours).any(|(row, item)| {
                !strict_eq_opt(row.get("name"), item.get("name"))
                    || !strict_eq_opt(row.get("quantity"), item.get("quantity"))
                    || !strict_eq_opt(first(&[row.get("unitAmount"), row.get("unit_amount")]), item.get("unitAmount"))
                    || !strict_eq(first(&[row.get("variant"), row.get("description")]).unwrap_or(&Value::Null), item.at("variant"))
                    || (row.get("sku").is_some_and(|sku| !sku.is_null()) && !strict_eq_opt(row.get("sku"), item.get("sku")))
            }),
            _ => true,
        };
        if differs {
            return Err(changed());
        }
    }
    if let Some(totals) = input.get("totals").filter(|totals| !totals.is_null()) {
        let ours = order.list("totals");
        let differs = match totals.as_array() {
            Some(rows) => rows.iter().any(|row| {
                if row.text("type") == Some("total") {
                    !strict_eq_opt(row.get("amount"), order.get("amount"))
                } else {
                    !ours.iter().any(|ours| {
                        strict_eq_opt(ours.get("type"), row.get("type"))
                            && strict_eq_opt(ours.get("amount"), row.get("amount"))
                            && strict_eq_opt(ours.get("displayText"), first(&[row.get("displayText"), row.get("display_text")]))
                    })
                }
            }),
            None => true,
        };
        if differs {
            return Err(changed());
        }
    }
    Ok(())
}

static ORDER_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$").expect("a fixed pattern"));
static CARD_DIGITS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[2-6][0-9]{11,18}$").expect("a fixed pattern"));

/// Whether an order number has the shape of a card number. Stores such as GameStop use 16-digit
/// order numbers, so only card shapes are refused.
fn card_shaped(id: &str) -> bool {
    CARD_DIGITS.is_match(id)
        && id
            .bytes()
            .rev()
            .enumerate()
            .map(|(at, byte)| {
                let digit = u32::from(byte - b'0');
                match at % 2 {
                    1 if digit * 2 > 9 => digit * 2 - 9,
                    1 => digit * 2,
                    _ => digit,
                }
            })
            .sum::<u32>()
            % 10
            == 0
}

/// `confirmedOrderId(order, receipt)`: the merchant's order number, but only from a receipt that is
/// verified and says the same checkout, shop, total, items and delivery as the order.
pub fn confirmed_order_id(order: &Value, receipt: &Value) -> Option<String> {
    let status_ok = matches!(receipt.text("status"), Some("confirmed" | "ordered"));
    let currency_ok = receipt.text("currency").map(str::to_lowercase) == order.text("currency").map(str::to_owned);
    let id = receipt.text("orderId")?;
    if !receipt.yes("verified")
        || !status_ok
        || !strict_eq_opt(receipt.get("checkoutId"), order.get("checkoutId"))
        || !strict_eq_opt(receipt.get("origin"), order.get("origin"))
        || !strict_eq_opt(receipt.get("merchantName"), order.get("merchantName"))
        || !strict_eq_opt(receipt.get("merchantAccountId"), order.get("merchantAccountId"))
        || !strict_eq_opt(receipt.get("amount"), order.get("amount"))
        || !currency_ok
        || !ORDER_ID.is_match(id)
        || redact_text(id, &[], &[]) != id
        || card_shaped(id)
    {
        return None;
    }
    check_order_terms(order, receipt).ok()?;
    Some(id.to_owned())
}

/// A short, safe line of a name, for the places that show one.
pub fn short_name(text: &str, max: usize) -> String {
    clean_text(text, max)
}
