//! What the person is shown to approve a payment (`payment-review.mjs`): the A2UI card of one
//! request, and the wallet review with the cards to choose from.
//!
//! The card holds native catalog components only. Model context, provider errors, approval URLs,
//! request ids and the virtual credential never go into it.

use std::collections::HashMap;

use bk_a2ui::consts::{A2UI_BOTKINS_CATALOG_ID, A2UI_VERSION};
use bk_base::{Json, JsonMut, Map, Value, js, json};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::{money::format_minor_units, redact::normalize_card_brand};

/// What adds a component to a card, and to the children of its parent.
type Adder<'a> = dyn FnMut(Value, &mut Vec<Value>, &mut Vec<Value>) + 'a;

/// The badge words and tone of a request's status.
fn badge(status: &str) -> Option<(&'static str, &'static str)> {
    Some(match status {
        "scheduled" => ("Approved for later", "accent"),
        "approved" => ("Link approved", "accent"),
        "requires_action" => ("Action needed", "warning"),
        "submitting" => ("Submitting", "accent"),
        "submitted" => ("Submitted", "neutral"),
        "ordered" => ("Ordered", "positive"),
        "filled" => ("Filled", "accent"),
        "uncertain" => ("Result unknown", "neutral"),
        "denied" => ("Declined", "negative"),
        "failed" => ("Stopped", "negative"),
        "invalid" => ("Checkout stopped", "warning"),
        "canceled" => ("Canceled", "neutral"),
        "expired" => ("Expired", "neutral"),
        "superseded" => ("Replaced", "neutral"),
        _ => return None,
    })
}

/// What the card of a payment request is made from.
#[derive(Default)]
pub struct Approval<'a> {
    pub surface_id: &'a str,
    /// The order the page showed, as `checkout_order` made it.
    pub order: Option<&'a Value>,
    /// Whole minor units.
    pub amount: i64,
    pub currency: &'a str,
    pub merchant: &'a str,
    pub funding_source: Option<&'a Value>,
    /// "purchase" or "fill".
    pub intent: &'a str,
    pub test: bool,
    pub status: &'a str,
    pub note: Option<&'a str>,
    pub is_update: bool,
    pub can_review: bool,
    pub can_cancel: bool,
    pub order_id: Option<&'a str>,
    pub acp: bool,
    pub local_card: bool,
    pub plan: Option<&'a Value>,
}

/// `String(value)` of a field that may be missing.
fn said(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

/// A field's number, as JavaScript multiplies it: `NaN` for one that isn't there.
fn number(value: Option<&Value>) -> f64 {
    value.map_or(f64::NAN, js::to_number)
}

/// `[a, b, c].filter(Boolean).join(" · ")`.
fn joined(parts: &[Option<&Value>]) -> String {
    parts.iter().flatten().filter(|part| bk_base::json::truthy(part)).map(|part| js::string(part)).collect::<Vec<_>>().join(" · ")
}

/// The messages that create or update a payment card.
pub fn payment_approval_messages(card: &Approval) -> Vec<Value> {
    let money = |value: &Value| format_minor_units(value, &Value::from(card.currency));
    let order = card.order;
    let status = card.status;
    let (label, tone) = badge(status).unwrap_or(("Waiting for approval", "accent"));
    let brand = card.funding_source.and_then(|source| normalize_card_brand(source.at("brand")));
    let last4 = card.funding_source.map(|source| js::string(source.at("last4"))).unwrap_or_default();
    let funding = match brand {
        Some(brand) if brand != "unknown" && last4.len() == 4 && last4.bytes().all(|byte| byte.is_ascii_digit()) => {
            let mut letters = brand.chars();
            let first: String = letters.next().map(|c| c.to_uppercase().collect()).unwrap_or_default();
            format!("{first}{} •••• {last4}", letters.as_str())
        }
        _ => "Check payment method in Link".to_owned(),
    };
    let mut children: Vec<Value> = Vec::new();
    let mut components: Vec<Value> = vec![json!({"id": "root", "component": "Card", "child": "body"}), Value::Null];
    let mut add = |component: Value, children: &mut Vec<Value>, components: &mut Vec<Value>| {
        children.push(component.at("id").clone());
        components.push(component);
    };
    let text = |id: &str, value: Option<Value>, variant: &str, children: &mut Vec<Value>, components: &mut Vec<Value>, add: &mut Adder| {
        let mut component = Map::new();
        component.put("id", id);
        component.put("component", "Text");
        if let Some(value) = value {
            component.put("text", value);
        }
        component.put("variant", variant);
        add(Value::Object(component), children, components);
    };
    let button = |id: &str, value: &str, variant: &str, confirm: Option<Value>, children: &mut Vec<Value>, components: &mut Vec<Value>, add: &mut Adder| {
        let mut component = Map::new();
        component.put("id", id);
        component.put("component", "Button");
        component.put("child", format!("{id}_label"));
        component.put("variant", variant);
        component.put("action", json!({"event": {"name": id}}));
        if let Some(confirm) = confirm {
            component.put("confirm", confirm);
        }
        add(Value::Object(component), children, components);
        components.push(json!({"id": format!("{id}_label"), "component": "Text", "text": value}));
    };
    let (c, k) = (&mut children, &mut components);

    let title = order.and_then(|order| order.get("merchantName")).filter(|name| !name.is_null()).cloned().unwrap_or_else(|| Value::from(card.merchant));
    text("title", Some(title), "h3", c, k, &mut add);
    let site = [
        Some(if card.local_card { "Wallet".to_owned() } else { "Link".to_owned() }),
        order.and_then(|order| order.get("origin")).filter(|v| bk_base::json::truthy(v)).map(js::string),
        card.test.then(|| "Test mode".to_owned()),
    ];
    text("site", Some(Value::from(site.into_iter().flatten().collect::<Vec<_>>().join(" · "))), "caption", c, k, &mut add);
    add(json!({"id": "status", "component": "Badge", "label": label, "tone": tone}), c, k);
    for (i, item) in order.map(|order| order.list("lineItems")).unwrap_or_default().iter().enumerate() {
        let name = joined(&[item.get("name"), item.get("variant"), item.get("sku")]);
        let unit = item.get("unitAmount").cloned().unwrap_or(Value::Null);
        let price = if item.at("quantity").as_f64() == Some(1.0) {
            money(&unit)
        } else {
            format!("{} each · {}", money(&unit), money(&json!(number(item.get("quantity")) * number(item.get("unitAmount")))))
        };
        text(&format!("item_{i}"), Some(Value::from(format!("{} × {name} · {price}", said(item.get("quantity"))))), "body", c, k, &mut add);
    }
    for (i, total) in order.map(|order| order.list("totals")).unwrap_or_default().iter().enumerate() {
        if total.text("type") != Some("total") {
            let amount = total.get("amount").cloned().unwrap_or(Value::Null);
            text(&format!("cost_{i}"), Some(Value::from(format!("{} · {}", said(total.get("displayText")), money(&amount)))), "body", c, k, &mut add);
        }
    }
    if let Some(delivery) = order.and_then(|order| order.get("delivery")).filter(|v| bk_base::json::truthy(v)) {
        let words = if card.local_card { js::string(delivery) } else { format!("Delivery · {}", js::string(delivery)) };
        text("delivery", Some(Value::from(words)), "body", c, k, &mut add);
    }
    let test = if card.test { " · Test mode" } else { "" };
    add(
        json!({"id": "amount_metric", "component": "Metric", "label": format!("Total · {}{test}", card.currency.to_uppercase()), "value": money(&Value::from(card.amount))}),
        c,
        k,
    );
    if !card.local_card {
        text("funding", Some(Value::from(funding)), "caption", c, k, &mut add);
    }
    if let Some(id) = card.order_id.filter(|id| !id.is_empty()) {
        text("receipt", Some(Value::from(format!("Order {id}"))), "body", c, k, &mut add);
        if !card.local_card && !card.test {
            text(
                "protections",
                Some(Value::from("Check Link Activity or your confirmation email for purchase protection eligibility and claim deadlines.")),
                "caption",
                c,
                k,
                &mut add,
            );
        }
    }
    if let Some(note) = card.note.filter(|note| !note.is_empty()) {
        text("note", Some(Value::from(note)), "caption", c, k, &mut add);
    }
    let amount = money(&Value::from(card.amount));
    if card.local_card && card.can_cancel && status == "created" {
        let intent = match card.plan {
            Some(plan) => plan.get("notice").cloned(),
            None => Some(Value::from("Choose a card and approve this order in Wallet.")),
        };
        text("intent", intent, "body", c, k, &mut add);
        button("payment_wallet", "Yes, review in Wallet", "primary", None, c, k, &mut add);
    } else if card.can_review {
        let purchase = card.intent == "purchase";
        let prompt = if purchase {
            format!("Place this order for {amount} using your Link approval?")
        } else {
            format!("Fill payment details for {amount} using your Link approval? You place the order.")
        };
        let words = if purchase {
            "After you approve in Link, Botkins submits this order."
        } else {
            "After you approve in Link, Botkins fills the payment details. You place the order."
        };
        text("intent", Some(Value::from(words)), "body", c, k, &mut add);
        // Opening a pending request is navigation. Keep explicit confirmation when Link has already
        // authorized the spend before the owner taps.
        let confirm = (status == "approved").then(|| json!({"prompt": prompt, "confirmLabel": "Review in Link", "cancelLabel": "Back", "tone": "warning"}));
        button("payment_review", "Review in Link", "primary", confirm, c, k, &mut add);
    }
    if card.can_cancel {
        let words = if status == "scheduled" {
            "Cancel plan"
        } else if card.local_card {
            "No, cancel"
        } else {
            "Cancel"
        };
        let confirm = json!({"prompt": "Cancel this payment request?", "confirmLabel": "Cancel request", "cancelLabel": "Keep request", "tone": "negative"});
        button("payment_cancel", words, "default", Some(confirm), c, k, &mut add);
    }
    let shown = order.and_then(|order| order.get("checkoutId")).is_some_and(bk_base::json::truthy);
    if !card.acp && shown && !["ordered", "canceled", "expired", "denied", "superseded", "scheduled"].contains(&status) {
        button("payment_show_browser", "Show browser", "borderless", None, c, k, &mut add);
    }
    components[1] = json!({"id": "body", "component": "Column", "children": children});
    let mut messages = Vec::new();
    if !card.is_update {
        messages.push(json!({"version": A2UI_VERSION, "createSurface": {"surfaceId": card.surface_id, "catalogId": A2UI_BOTKINS_CATALOG_ID}}));
    }
    messages.push(json!({"version": A2UI_VERSION, "updateComponents": {"surfaceId": card.surface_id, "components": components}}));
    messages
}

/// The first thing a card is missing for a store that asks for it, in the words shown to the owner.
pub fn missing_wallet_field(required: &[&str], cvc: Option<&str>, cardholder_name: Option<&str>, postal_code: Option<&str>) -> Option<&'static str> {
    let blank = |value: Option<&str>| value.is_none_or(|text| js::trim(text).is_empty());
    if required.contains(&"cvc") && cvc.is_none_or(str::is_empty) {
        return Some("This store requires a security code. Update the card in Wallet or choose another card.");
    }
    if required.contains(&"cardholderName") && blank(cardholder_name) {
        return Some("Add the cardholder name in Wallet or choose another card.");
    }
    if required.contains(&"postalCode") && blank(postal_code) {
        return Some("Add the billing postal code in Wallet or choose another card.");
    }
    None
}

/// What a wallet review is made from.
pub struct WalletReview<'a> {
    /// The name of the bot that asks.
    pub bot: &'a str,
    pub order: &'a Value,
    pub currency: &'a str,
    pub amount: i64,
    pub required_card_fields: &'a [&'a str],
    pub plan: Option<&'a Value>,
    /// Where the card details go: `{ processor }`.
    pub wallet_target: Option<&'a Value>,
}

/// A card as the vault has it: `{ key, entry: { name, card: { brand, last4, cardholderName,
/// billingZip } }, cvv }`.
pub fn wallet_review(from: &WalletReview, review: &Value, cards: &[Value]) -> Value {
    static NICKNAME: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^[\p{L}\p{M} .’'&-]+$").expect("a fixed pattern"));
    let money = |value: &Value| format_minor_units(value, &Value::from(from.currency));
    struct Choice {
        key: Value,
        brand: String,
        last4: Option<Value>,
        nickname: Option<String>,
        unavailable: Option<&'static str>,
    }
    let mut choices: Vec<Choice> = cards
        .iter()
        .map(|card| {
            let (entry, details) = (card.at("entry"), card.at("entry").at("card"));
            let name: String = entry.text("name").unwrap_or("").nfkc().collect();
            let name = js::trim(&name).split(js::is_space).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ");
            // A free-form credential name might itself contain a card number or code.
            let nickname = (NICKNAME.is_match(&name)).then_some(name);
            // The card says only whether it has a security code: a flag, or the code itself.
            let cvc = json::truthy(card.at("cvv")).then_some("x");
            let unavailable = missing_wallet_field(from.required_card_fields, cvc, details.text("cardholderName"), details.text("billingZip"));
            let brand = normalize_card_brand(details.at("brand")).filter(|brand| !brand.is_empty()).unwrap_or_else(|| "Card".to_owned());
            Choice { key: card.at("key").clone(), brand, last4: details.get("last4").cloned(), nickname, unavailable }
        })
        .collect();
    let mut labels: HashMap<String, usize> = HashMap::new();
    let (mut masks, mut repeated) = (std::collections::HashSet::new(), std::collections::HashSet::new());
    for index in 0..choices.len() {
        let mask = format!("{}:{}", choices[index].brand, choices[index].last4.as_ref().map_or_else(|| "undefined".to_owned(), js::string));
        if !masks.insert(mask.clone()) {
            repeated.insert(mask.clone());
        }
        let label = format!("{mask}:{}", choices[index].nickname.as_deref().map(str::to_lowercase).unwrap_or_default());
        match labels.get(&label) {
            Some(previous) => {
                let words = "Rename these cards in Wallet so you can tell them apart.";
                choices[*previous].unavailable = Some(words);
                choices[index].unavailable = Some(words);
            }
            None => {
                labels.insert(label, index);
            }
        }
    }
    let cards: Vec<Value> = choices
        .into_iter()
        .map(|choice| {
            let mask = format!("{}:{}", choice.brand, choice.last4.as_ref().map_or_else(|| "undefined".to_owned(), js::string));
            let mut row = Map::new();
            row.put("key", choice.key);
            row.put("brand", choice.brand);
            if let Some(last4) = choice.last4 {
                row.put("last4", last4);
            }
            if let Some(nickname) = choice.nickname.filter(|_| repeated.contains(&mask)) {
                row.put("nickname", nickname);
            }
            if let Some(words) = choice.unavailable {
                row.put("unavailable", words);
            }
            Value::Object(row)
        })
        .collect();
    let order = from.order;
    let mut out = Map::new();
    out.put("review", review.clone());
    out.put("agent", from.bot);
    for key in ["merchantName", "origin"] {
        if let Some(value) = order.get(key) {
            out.put(if key == "merchantName" { "merchant" } else { "origin" }, value.clone());
        }
    }
    if let Some(target) = from.wallet_target {
        let processor = target.at("processor");
        out.put("processor", processor.clone());
        out.put("disclosures", json!([format!("Your card details go to `{}`. Approve only if you trust this payment site.", js::string(processor))]));
    }
    let delivery = order.get("delivery");
    match (from.plan, delivery) {
        (Some(plan), _) => out.put("delivery", format!("{}\n{}", said(delivery), said(plan.get("notice")))),
        (None, Some(delivery)) => out.put("delivery", delivery.clone()),
        (None, None) => {}
    }
    if from.plan.is_some() {
        out.put("scheduled", true);
    }
    out.put("total", format!("{} {}", money(&Value::from(from.amount)), from.currency.to_uppercase()));
    out.put(
        "items",
        order
            .list("lineItems")
            .iter()
            .map(|item| {
                let unit = item.get("unitAmount").cloned().unwrap_or(Value::Null);
                json!({
                    "label": joined(&[item.get("name"), item.get("variant"), item.get("sku")]),
                    "detail": format!("{} × {}", said(item.get("quantity")), money(&unit)),
                    "amount": money(&json!(number(item.get("quantity")) * number(item.get("unitAmount")))),
                })
            })
            .collect::<Vec<_>>(),
    );
    out.put(
        "costs",
        order
            .list("totals")
            .iter()
            .filter(|row| row.text("type") != Some("total"))
            .map(|row| json!({"label": row.at("displayText").clone(), "amount": money(row.at("amount"))}))
            .collect::<Vec<_>>(),
    );
    out.put("cards", cards);
    Value::Object(out)
}
