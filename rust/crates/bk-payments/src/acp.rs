//! A merchant's own checkout protocol (ACP 2026-04-17): the quote a session shows, the order that
//! quote makes, and the receipt that proves it (`merchant-acp.mjs`).
//!
//! Only the payment machine completes a pinned checkout. Everything the seller says is checked
//! against what was quoted, and nothing of its configuration, links or session ids is passed on.

use std::{collections::HashSet, sync::Arc};

use bk_base::{Error, Json, Map, Result, Value, js, json, now_ms, time, uuid};
use tokio_util::sync::CancellationToken;

use crate::{
    host::Fut,
    money::is_supported_currency,
    order::checkout_order,
    util::{digest, first, safe_int, strict_eq},
};

const VERSION: &str = "2026-04-17";
const TOTAL_TYPES: [&str; 11] =
    ["items_base_amount", "items_discount", "subtotal", "discount", "fulfillment", "tax", "fee", "gift_wrap", "tip", "store_credit", "total"];

fn invalid() -> Error {
    Error::new("Invalid ACP quote")
}

fn valid(condition: bool) -> Result<()> {
    if condition { Ok(()) } else { Err(invalid()) }
}

fn is_id(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|text| (1..=128).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'))
}

fn truthy(value: Option<&Value>) -> bool {
    value.is_some_and(bk_base::json::truthy)
}

/// The vault id of a merchant's credential, or None when the host name can't be one
/// (`acpKey`).
pub fn acp_key(host: &str) -> Option<String> {
    let labels: Vec<&str> = host.split('.').collect();
    let label = |part: &str| {
        !part.is_empty()
            && part.len() <= 63
            && !part.starts_with('-')
            && !part.ends_with('-')
            && part.bytes().all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    };
    let tld = labels.last().copied().unwrap_or("");
    let ok = host.len() <= 190
        && labels.len() >= 2
        && labels[..labels.len() - 1].iter().all(|part| label(part))
        && (2..=63).contains(&tld.len())
        && tld.bytes().all(|byte| byte.is_ascii_lowercase());
    ok.then(|| format!("acp-{}", digest(&Value::from(host))))
}

/// What a session of one merchant holds between calls.
#[derive(Clone, Debug, Default)]
pub struct AcpState {
    /// The merchant's host name.
    pub store: String,
    pub checkout_id: Option<String>,
    /// Lower case.
    pub currency: String,
    pub items: Vec<String>,
    /// What the quote looked like when it was first seen.
    pub quoted: Option<String>,
    pub purchase: Option<Purchase>,
    /// When the merchant session lapses, in milliseconds.
    pub expires: i64,
}

/// A quote that is ready to pay.
#[derive(Clone, Debug, PartialEq)]
pub struct Purchase {
    pub order: Value,
    pub network_id: String,
    pub handler_id: String,
    pub terms: String,
    pub test: bool,
    pub expires_at: i64,
}

/// What a request to the seller is for.
#[derive(Clone, Debug)]
pub struct Call {
    /// The vault id of the merchant's credential.
    pub key: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Value>,
    pub path: String,
    /// Whether it completes the order.
    pub complete: bool,
}

/// What a request checks just before it leaves.
pub struct Hooks<'a> {
    pub cancel: &'a CancellationToken,
    /// Refuses when the turn that asked is gone.
    pub active: &'a (dyn Fn() -> Result<()> + Send + Sync),
    /// Runs when nothing is left to check, just before the order is sent.
    pub before: Option<&'a (dyn Fn() -> Result<()> + Send + Sync)>,
}

/// The way to a merchant's checkout.
pub trait Transport: Send + Sync {
    fn send<'a>(&'a self, host: &'a str, call: Call, hooks: &'a Hooks<'a>) -> Fut<'a, Result<Value>>;
}

fn totals(rows: Option<&Value>) -> Result<Vec<Value>> {
    let rows = rows.and_then(Value::as_array).filter(|rows| rows.len() <= 40).ok_or_else(invalid)?;
    rows.iter()
        .map(|row| {
            let kind = row.text("type").filter(|kind| TOTAL_TYPES.contains(kind));
            let amount = row.get("amount").and_then(safe_int);
            valid(kind.is_some() && amount.is_some() && (kind != Some("total") || amount >= Some(0)))?;
            Ok(json!({"type": kind.unwrap_or_default(), "amount": amount.unwrap_or_default()}))
        })
        .collect()
}

struct Inspected {
    result: Value,
    fingerprint: String,
    terms: String,
    lines: Vec<Value>,
    summary: Vec<Value>,
}

fn field(value: &Value, name: &str) -> Value {
    value.get(name).cloned().unwrap_or(Value::Null)
}

fn inspect(session: &Value, state: &AcpState, completed: bool) -> Result<Inspected> {
    valid(is_id(session.get("id")) && state.checkout_id.as_deref().is_none_or(|id| id.is_empty() || session.text("id") == Some(id)))?;
    if completed {
        valid(
            session.text("status") == Some("completed")
                && session.at("order").get("checkout_session_id").and_then(Value::as_str) == state.checkout_id.as_deref(),
        )?;
    } else {
        valid(["incomplete", "not_ready_for_payment", "requires_escalation", "ready_for_payment"].contains(&session.text("status").unwrap_or("")))?;
        let expires = session.get("expires_at");
        valid(!truthy(session.get("order")) && (!truthy(expires) || expires.and_then(Value::as_str).and_then(time::parse).is_some_and(|at| at > now_ms())))?;
    }
    valid(session.text("currency") == Some(state.currency.as_str()))?;
    valid(!truthy(session.get("presentment_currency")) || session.text("presentment_currency") == Some(state.currency.as_str()))?;
    let items = session.get("line_items").and_then(Value::as_array).filter(|items| items.len() == state.items.len()).ok_or_else(invalid)?;
    let mut wanted: HashSet<&str> = state.items.iter().map(String::as_str).collect();
    let mut lines = Vec::new();
    for line in items {
        let item = line.at("item");
        let known = item.text("id").is_some_and(|id| wanted.remove(id));
        let availability = line.get("availability_status");
        valid(
            known
                && line.get("quantity").and_then(safe_int) == Some(1)
                && (!truthy(availability) || ["in_stock", "low_stock"].contains(&availability.and_then(Value::as_str).unwrap_or(""))),
        )?;
        let price = first(&[line.get("unit_amount"), item.get("unit_amount")]).and_then(safe_int);
        valid(price.is_some_and(|price| price >= 0) && item.get("unit_amount").is_none_or(|own| own.is_null() || safe_int(own) == price))?;
        lines.push(json!({"variantId": item.at("id").clone(), "quantity": 1, "price": price.unwrap_or_default(), "totals": totals(line.get("totals"))?}));
    }
    let summary = totals(session.get("totals"))?;
    valid(summary.iter().filter(|row| row.text("type") == Some("total")).count() == 1)?;
    let handlers = match session.at("capabilities").at("payment").get("handlers") {
        Some(handlers) if !handlers.is_null() => handlers.clone(),
        _ => json!([]),
    };
    valid(handlers.as_array().is_some_and(|handlers| handlers.len() <= 32))?;
    // The handler's configuration, links, the seller's own words and the session id stay here.
    let result = json!({"protocol": "acp", "status": session.at("status").clone(), "currency": state.currency.to_uppercase(), "lines": lines.clone(), "totals": summary.clone(),
        "final": false, "buyerRequired": true, "canContinue": truthy(session.get("continue_url")), "paymentHandlers": handlers.as_array().map_or(0, Vec::len), "submitted": false});
    let kept: Vec<Value> = items
        .iter()
        .map(|line| {
            json!([
                field(line, "id"),
                field(line, "name"),
                field(line.at("item"), "name"),
                field(line, "variant_options"),
                field(line, "custom_attributes"),
                field(line, "marketplace_seller_details")
            ])
        })
        .collect();
    let terms = digest(&json!([
        field(session, "id"),
        field(session, "currency"),
        lines.clone(),
        summary.clone(),
        kept,
        field(session, "selected_fulfillment_options"),
        field(session, "fulfillment_details")
    ]));
    let disclosures: Vec<Value> = items.iter().map(|line| field(line, "disclosures")).collect();
    let fingerprint = digest(&json!([
        terms.clone(),
        field(session, "status"),
        field(session, "continue_url"),
        field(session, "fulfillment_options"),
        field(session, "fulfillment_groups"),
        field(session, "buyer"),
        field(session, "messages"),
        disclosures,
        handlers,
        field(session, "expires_at")
    ]));
    if completed {
        valid(state.purchase.as_ref().is_some_and(|purchase| purchase.terms == terms))?;
    } else {
        valid(state.quoted.as_deref().is_none_or(|quoted| quoted.is_empty() || quoted == fingerprint))?;
    }
    Ok(Inspected { result, fingerprint, terms, lines, summary })
}

fn digits_only(text: &str, from: usize) -> bool {
    text.len() > from && text.bytes().skip(from).all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Link Agent Wallet issues a token for a Stripe business profile, not an account id. A handler
/// that asks for a separate delegation call can't take this direct flow.
fn purchase(session: &Value, state: &AcpState, inspected: &Inspected) -> Result<Option<Purchase>> {
    if session.text("status") != Some("ready_for_payment") {
        return Ok(None);
    }
    let handlers = session.at("capabilities").at("payment").get("handlers").and_then(Value::as_array).ok_or_else(invalid)?;
    let matches: Vec<&Value> = handlers
        .iter()
        .filter(|handler| {
            handler.text("name") == Some("dev.acp.tokenized.card")
                && handler.text("psp") == Some("stripe")
                && handler.get("requires_delegate_payment") == Some(&Value::Bool(false))
                && handler.get("requires_pci_compliance") == Some(&Value::Bool(false))
                && is_id(handler.get("id"))
        })
        .collect();
    valid(matches.len() == 1)?;
    let handler = matches[0];
    let handler_id = handler.text("id").unwrap_or_default();
    let config = handler.get("config").filter(|config| config.is_object()).ok_or_else(invalid)?;
    valid(
        handlers.iter().filter(|other| other.text("id") == Some(handler_id)).count() == 1
            && (!truthy(config.get("psp")) || config.text("psp") == Some("stripe")),
    )?;
    let network = first(&[config.get("business_profile"), config.get("network_id"), config.get("merchant_id")]);
    let network_id = network.and_then(Value::as_str).filter(|id| id.starts_with("profile_") && id.len() <= 118 && digits_only(id, 8)).ok_or_else(invalid)?;
    valid(config.get("network_id").is_none_or(|own| own.is_null() || own.as_str() == Some(network_id)))?;
    let environment = config.text("environment").unwrap_or("");
    valid(["production", "livemode", "test", "testmode", "sandbox"].contains(&environment))?;
    let test = !["production", "livemode"].contains(&environment);
    let selections = session.get("selected_fulfillment_options").and_then(Value::as_array).filter(|rows| !rows.is_empty()).ok_or_else(invalid)?;
    // The spec names line ids; the published examples use catalog item ids. Either counts when it
    // names exactly one purchased line.
    let rows = session.get("line_items").and_then(Value::as_array).ok_or_else(invalid)?;
    let mut remaining: HashSet<usize> = (0..rows.len()).collect();
    let distinct: HashSet<&str> = rows.iter().filter_map(|line| line.text("id")).collect();
    valid(distinct.len() == remaining.len() && rows.iter().all(|line| is_id(line.get("id"))))?;
    let mut take = |key: &Value| {
        let found: Vec<usize> =
            rows.iter().enumerate().filter(|(_, line)| strict_eq(line.at("id"), key) || strict_eq(line.at("item").at("id"), key)).map(|(at, _)| at).collect();
        found.len() == 1 && remaining.remove(&found[0])
    };
    let options = session.get("fulfillment_options").and_then(Value::as_array).ok_or_else(invalid)?;
    let address = session.at("fulfillment_details").at("address");
    let mut delivery = Vec::new();
    for selection in selections {
        let found: Vec<&Value> = options
            .iter()
            .filter(|option| strict_eq(option.at("id"), selection.at("option_id")) && strict_eq(option.at("type"), selection.at("type")))
            .collect();
        let kind = selection.text("type").unwrap_or("");
        let ids = selection.get("item_ids").and_then(Value::as_array).filter(|ids| !ids.is_empty());
        valid(
            found.len() == 1
                && found[0].text("title").is_some_and(|title| !js::trim(title).is_empty())
                && ["shipping", "digital", "pickup", "local_delivery"].contains(&kind)
                && ids.is_some_and(|ids| ids.iter().all(&mut take)),
        )?;
        let ships = ["shipping", "local_delivery"].contains(&kind);
        if ships {
            valid(["city", "postal_code", "line_one", "country"].iter().all(|name| truthy(address.get(name))))?;
        }
        let destination = if ships {
            format!("{}, {}", js::string(address.at("city")), js::string(address.at("postal_code")))
        } else {
            found[0].at("location").get("name").filter(|name| json::truthy(name)).map(js::string).unwrap_or_default()
        };
        delivery.push(format!(
            "{kind}: {}{}",
            found[0].text("title").unwrap_or_default(),
            if destination.is_empty() { String::new() } else { format!(" ({destination})") }
        ));
    }
    let messages = session.get("messages").filter(|messages| !messages.is_null());
    valid(
        remaining.is_empty()
            && messages
                .is_none_or(|messages| messages.as_array().is_some_and(|rows| rows.iter().all(|row| !matches!(row.text("type"), Some("error" | "warning"))))),
    )?;
    let mut line_items = Vec::new();
    for (line, source) in inspected.lines.iter().zip(rows) {
        let parts = |name: &str| -> Result<Vec<Value>> {
            match source.get(name) {
                None | Some(Value::Null) => Ok(Vec::new()),
                Some(Value::Array(rows)) => Ok(rows.clone()),
                Some(_) => Err(invalid()),
            }
        };
        let mut variant = Vec::new();
        for part in parts("variant_options")?.into_iter().chain(parts("custom_attributes")?) {
            let name = first(&[part.get("name"), part.get("display_name")]).and_then(Value::as_str);
            valid(name.is_some() && part.get("value").is_some_and(Value::is_string))?;
            variant.push(format!("{}: {}", name.unwrap_or_default(), part.text("value").unwrap_or_default()));
        }
        let variant = if variant.is_empty() { Value::Null } else { Value::from(variant.join(", ")) };
        let name = first(&[source.get("name"), source.at("item").get("name")]).cloned().unwrap_or(Value::Null);
        line_items.push(json!({"name": name, "sku": line.at("variantId").clone(), "variant": variant, "quantity": 1, "unitAmount": line.at("price").clone()}));
    }
    let rows: Vec<Value> = inspected
        .summary
        .iter()
        .map(|row| {
            let mut copy = row.as_object().cloned().unwrap_or_default();
            copy.insert("displayText".into(), Value::from(row.text("type").unwrap_or_default().replace('_', " ")));
            Value::Object(copy)
        })
        .collect();
    let origin = format!("https://{}", state.store);
    let total = rows.iter().find(|row| row.text("type") == Some("total")).map(|row| row.at("amount").clone()).unwrap_or(Value::Null);
    let seen = json!({"supportsOrderGuard": true, "supported": true, "checkout": {"checkoutId": format!("acp_{}", digest(session.at("id"))), "merchantName": state.store.clone(), "origin": origin.clone(),
        "amount": total, "currency": session.at("currency").clone(), "delivery": delivery.join("; "), "lineItems": line_items, "totals": rows}});
    let mut order = checkout_order(&seen, &origin, "shared_payment_token")?;
    if let Some(order) = order.as_object_mut() {
        order.insert("networkId".into(), network_id.into());
        order.insert("handlerId".into(), handler_id.into());
        if let Some(quoted) = &state.quoted {
            order.insert("acpRevision".into(), quoted.clone().into());
        }
    }
    let expires_at =
        if session.get("expires_at").is_none_or(Value::is_null) { state.expires } else { session.text("expires_at").and_then(time::parse).unwrap_or(i64::MIN) };
    Ok(Some(Purchase { order, network_id: network_id.to_owned(), handler_id: handler_id.to_owned(), terms: inspected.terms.clone(), test, expires_at }))
}

async fn call(
    hooks: &Hooks<'_>,
    state: &AcpState,
    transport: &dyn Transport,
    body: Option<Value>,
    complete_key: Option<&str>,
    has_credential: bool,
) -> Result<Value> {
    let key = acp_key(&state.store).filter(|_| has_credential).ok_or_else(invalid)?;
    let mut headers =
        vec![("API-Version".to_owned(), VERSION.to_owned()), ("Request-Id".to_owned(), uuid()), ("Content-Type".to_owned(), "application/json".to_owned())];
    if body.is_some() {
        headers.push(("Idempotency-Key".to_owned(), complete_key.map_or_else(uuid, str::to_owned)));
    }
    let path = match &state.checkout_id {
        Some(id) if !id.is_empty() => format!("/checkout_sessions/{id}{}", if complete_key.is_some() { "/complete" } else { "" }),
        _ => "/checkout_sessions".to_owned(),
    };
    transport.send(&state.store, Call { key, headers, body, path, complete: complete_key.is_some() }, hooks).await
}

/// The receipt in a completed session: the order that was quoted, and the seller's own order id.
fn receipt(session: &Value, state: &AcpState) -> Result<Value> {
    inspect(session, state, true)?;
    let order = &state.purchase.as_ref().ok_or_else(invalid)?.order;
    let record = session.at("order");
    if let Some(rows) = record.get("line_items").filter(|rows| !rows.is_null()) {
        let ours = order.list("lineItems");
        let rows = rows.as_array().filter(|rows| rows.len() == ours.len()).ok_or_else(invalid)?;
        let mut pending: Vec<&Value> = ours.iter().collect();
        for row in rows {
            let found: Vec<usize> = pending
                .iter()
                .enumerate()
                .filter(|(_, item)| {
                    strict_eq(row.at("title"), item.at("name")) && row.get("product_id").is_none_or(|id| id.is_null() || strict_eq(id, item.at("sku")))
                })
                .map(|(at, _)| at)
                .collect();
            valid(found.len() == 1)?;
            let item = pending[found[0]];
            let quantity = row.at("quantity");
            valid(
                quantity.get("ordered").and_then(safe_int) == Some(1)
                    && quantity.get("current").and_then(safe_int) == Some(1)
                    && row.text("status") != Some("removed")
                    && row.get("unit_price").is_none_or(|price| price.is_null() || strict_eq(price, item.at("unitAmount")))
                    && row.get("subtotal").is_none_or(|price| price.is_null() || strict_eq(price, item.at("unitAmount"))),
            )?;
            pending.remove(found[0]);
        }
    }
    valid(
        record
            .get("status")
            .is_none_or(|status| status.is_null() || ["confirmed", "processing", "shipped", "completed"].contains(&status.as_str().unwrap_or(""))),
    )?;
    valid(
        record.get("currency").is_none_or(|currency| currency.is_null() || strict_eq(currency, order.at("currency")))
            && record.get("total").is_none_or(|total| total.is_null() || strict_eq(total, order.at("amount"))),
    )?;
    if truthy(record.get("totals")) {
        let rows: Vec<Value> = totals(record.get("totals"))?.into_iter().filter(|row| row.text("type") == Some("total")).collect();
        valid(rows.len() == 1 && strict_eq(rows[0].at("amount"), order.at("amount")))?;
    }
    let mut done = order.as_object().cloned().unwrap_or_else(Map::new);
    done.insert("verified".into(), true.into());
    done.insert("status".into(), "confirmed".into());
    if let Some(id) = record.get("id") {
        done.insert("orderId".into(), id.clone());
    }
    Ok(Value::Object(done))
}

/// The payment of a quoted order: what the seller shows now, and the one request that sends it.
pub struct AcpPayment {
    state: AcpState,
    transport: Arc<dyn Transport>,
    has_credential: bool,
}

impl AcpPayment {
    /// `acpPayment(ctx, state, transport)`. `has_credential` says the vault holds the merchant's
    /// credential.
    pub fn new(state: AcpState, transport: Arc<dyn Transport>, has_credential: bool) -> Self {
        Self { state, transport, has_credential }
    }

    /// The network id of the seller the token is issued for.
    pub fn network_id(&self) -> String {
        self.state.purchase.as_ref().map(|purchase| purchase.network_id.clone()).unwrap_or_default()
    }

    /// Whether the seller is in test mode.
    pub fn test(&self) -> bool {
        self.state.purchase.as_ref().is_some_and(|purchase| purchase.test)
    }

    /// The order as the seller shows it now (phase `receipt`: the receipt of the one that was sent).
    pub async fn inspect(&self, phase: &str, hooks: &Hooks<'_>) -> Result<Value> {
        let session = call(hooks, &self.state, self.transport.as_ref(), None, None, self.has_credential).await?;
        if phase == "receipt" {
            return receipt(&session, &self.state);
        }
        let inspected = inspect(&session, &self.state, false)?;
        purchase(&session, &self.state, &inspected)?.map(|purchase| purchase.order).ok_or_else(invalid)
    }

    /// Sends the order with the one-time token, and gives the receipt of what was sent.
    pub async fn complete(&self, token: &str, key: &str, hooks: &Hooks<'_>) -> Result<Value> {
        let handler = self.state.purchase.as_ref().map(|purchase| purchase.handler_id.clone()).ok_or_else(invalid)?;
        let body = json!({"payment_data": {"handler_id": handler, "instrument": {"type": "card", "credential": {"type": "spt", "token": token}}}});
        let session = call(hooks, &self.state, self.transport.as_ref(), Some(body), Some(key), self.has_credential).await?;
        receipt(&session, &self.state)
    }
}

/// What a quote asked for: the first call gives the items and the currency, a refresh gives neither.
#[derive(Clone, Debug, Default)]
pub struct QuoteArgs {
    pub item_ids: Option<Value>,
    pub currency: Option<Value>,
}

/// What a quote gives back: the result for the bot, and the page the buyer could continue on.
pub struct Quoted {
    pub result: Value,
    pub continuation: Option<String>,
}

/// Where the buyer and the delivery go in a new checkout.
#[derive(Clone, Debug, Default)]
pub struct Buyer {
    pub fulfillment: Option<Value>,
    pub buyer: Option<Value>,
}

/// `acpQuote`: opens the checkout the first time and shows what it holds ever after. The caller
/// keeps the session stopped when this fails, because a lost reply to the first call is not a
/// reason to create another checkout.
pub async fn acp_quote(
    hooks: &Hooks<'_>,
    state: &mut AcpState,
    args: &QuoteArgs,
    buyer: &Buyer,
    transport: &dyn Transport,
    has_credential: bool,
    stopped: &mut bool,
) -> Result<Quoted> {
    let create = state.checkout_id.as_deref().is_none_or(str::is_empty);
    if create {
        // The published item schema has no quantity. A repeated item is never collapsed.
        let ids = args.item_ids.as_ref().and_then(Value::as_array).filter(|ids| !ids.is_empty() && ids.len() <= 20 && ids.iter().all(|id| is_id(Some(id))));
        let unique = ids.is_some_and(|ids| ids.iter().filter_map(Value::as_str).collect::<HashSet<_>>().len() == ids.len());
        valid(unique)?;
        let currency = args
            .currency
            .as_ref()
            .and_then(Value::as_str)
            .filter(|code| code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_alphabetic()) && is_supported_currency(&code.to_uppercase()));
        valid(currency.is_some())?;
        state.items = ids.map(|ids| ids.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default();
        state.currency = currency.unwrap_or_default().to_lowercase();
    } else {
        valid(args.item_ids.is_none() && args.currency.is_none())?;
    }
    // A lost reply to the first call is ambiguous. No other checkout is created on this handle.
    *stopped = true;
    if create {
        let mut body = Map::new();
        body.insert("line_items".into(), Value::Array(state.items.iter().map(|id| json!({"id": id})).collect()));
        body.insert("currency".into(), state.currency.clone().into());
        body.insert("capabilities".into(), json!({}));
        if let Some(fulfillment) = &buyer.fulfillment {
            body.insert("fulfillment_details".into(), fulfillment.clone());
        }
        if let Some(who) = &buyer.buyer {
            body.insert("buyer".into(), who.clone());
        }
        let session = call(hooks, state, transport, Some(Value::Object(body)), None, has_credential).await?;
        if let Some(wanted) = &buyer.fulfillment {
            let returned = session.at("fulfillment_details").at("address");
            let asked = wanted.at("address").as_object().cloned().unwrap_or_default();
            valid(
                json::truthy(returned) && asked.iter().all(|(name, value)| !json::truthy(value) || returned.get(name).is_some_and(|got| strict_eq(got, value))),
            )?;
        }
        state.quoted = Some(inspect(&session, state, false)?.fingerprint);
        state.checkout_id = session.text("id").map(str::to_owned);
    }
    let session = call(hooks, state, transport, None, None, has_credential).await?;
    let checked = inspect(&session, state, false)?;
    let mut result = checked.result.clone();
    state.purchase = purchase(&session, state, &checked).ok().flatten();
    if let (Some(purchase), Some(result)) = (&state.purchase, result.as_object_mut()) {
        let order = &purchase.order;
        for (name, value) in [
            ("final", Value::Bool(true)),
            ("buyerRequired", Value::Bool(false)),
            ("paymentTool", "payment_request".into()),
            ("credentialType", "shared_payment_token".into()),
            ("test", purchase.test.into()),
            ("amount", order.at("amount").clone()),
            ("delivery", order.at("delivery").clone()),
            ("lineItems", order.at("lineItems").clone()),
        ] {
            result.insert(name.into(), value);
        }
    }
    let continuation = session.text("continue_url").map(str::to_owned);
    Ok(Quoted { result, continuation })
}
