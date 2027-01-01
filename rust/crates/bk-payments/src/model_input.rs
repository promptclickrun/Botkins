//! Normalize only arguments supplied by the model. Provider replies, browser proof,
//! approval records and amounts read back from the page retain their strict checks.

use bk_base::{Json, JsonMut, Value, js, json};

use crate::{
    agent_env::{Done, Fail},
    terms::MIN_CONTEXT_LENGTH,
    util::{MAX_SAFE, safe_int},
};

/// Never infer a decimal point, currency, rounding rule or major/minor unit conversion.
pub(crate) fn whole(value: &Value) -> Option<i64> {
    if let Some(raw) = value.as_str() {
        let raw = raw.trim();
        if !raw.strip_prefix('-').unwrap_or(raw).bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        return raw.parse::<i64>().ok().filter(|n| (-MAX_SAFE..=MAX_SAFE).contains(n));
    }
    safe_int(value)
}

fn integer(row: &mut Value, key: &str) -> Done<()> {
    if let Some(value) = row.get(key) {
        let n = whole(value).ok_or_else(|| Fail::new(format!("Use a whole number for {key}. Give prices in minor units.")))?;
        row.put(key, n);
    }
    Ok(())
}

fn alias(row: &mut Value, key: &str, alternate: &str) -> Done<()> {
    if let Some(value) = row.as_object_mut().and_then(|o| o.remove(alternate)) {
        if row.get(key).is_some_and(|other| *other != value) {
            return Err(Fail::new(format!("Conflicting values for {key} and {alternate}. Check the checkout and supply one value.")));
        }
        row.put(key, value);
    }
    Ok(())
}

pub(crate) fn request(raw: &Value) -> Done<Value> {
    let mut args = raw.clone();
    for (key, alternate) in [
        ("credentialType", "credential_type"),
        ("merchantName", "merchant_name"),
        ("merchantUrl", "merchant_url"),
        ("merchantAccountId", "merchant_account_id"),
        ("lineItems", "line_items"),
        ("tabId", "tab_id"),
    ] {
        alias(&mut args, key, alternate)?;
    }
    for key in ["credentialType", "browser", "currency", "merchantName", "merchantUrl", "delivery"] {
        if let Some(text) = args.text(key) {
            args.put(key, text.trim().to_owned());
        }
    }
    if args.text("intent") == Some("prepare") {
        return Ok(args);
    }
    for key in ["test", "waitForApproval"] {
        if args.get(key).is_some_and(|value| !value.is_boolean()) {
            return Err(Fail::new(format!("Use true or false for {key}.")));
        }
    }
    integer(&mut args, "tabId")?;
    integer(&mut args, "amount")?;
    if let Some(rows) = args.get_mut("lineItems").and_then(Value::as_array_mut) {
        for row in rows {
            for key in ["quantity", "unitAmount", "unit_amount"] {
                integer(row, key)?;
            }
            alias(row, "unitAmount", "unit_amount")?;
        }
    }
    if let Some(rows) = args.get_mut("totals").and_then(Value::as_array_mut) {
        for row in rows {
            integer(row, "amount")?;
            alias(row, "displayText", "display_text")?;
        }
    }
    if args.has("intent") && args.filled("credentialType").is_none() {
        return Err(Fail::new("Choose a payment method with credentialType. Use intent prepare to list the remaining inputs."));
    }
    if args.has("intent") && args.filled("currency").is_none() {
        return Err(Fail::new("Supply the exact currency shown on the checkout or quote. Use intent prepare for an incomplete request."));
    }
    Ok(args)
}

/// A draft has no handle, provider call, page access or implicit transition to payment.
pub(crate) fn prepare(args: &Value) -> String {
    let mut keys = vec!["credentialType", "amount", "currency"];
    match args.text("credentialType") {
        Some("wallet") => keys.extend(["merchantName", "merchantUrl", "tabId", "browser"]),
        Some("card") => keys.extend(["merchantName", "merchantUrl", "tabId", "context"]),
        Some("link_pay_token") => keys.extend(["tabId", "context"]),
        Some("shared_payment_token") => keys.extend(["merchant", "context"]),
        Some("shop_pay") if args.has("tabId") => keys.extend(["tabId", "merchantUrl", "browser"]),
        Some("shop_pay") => keys.push("merchant"),
        _ => {}
    }
    let missing: Vec<_> = keys
        .into_iter()
        .filter(|key| match *key {
            "amount" | "tabId" => whole(args.at(key)).is_none_or(|n| n < 1),
            "context" => args.text(key).is_none_or(|text| js::len(text.trim()) < MIN_CONTEXT_LENGTH),
            _ => args.text(key).is_none_or(|text| text.trim().is_empty()),
        })
        .collect();
    js::stringify(&json!({"status":"draft","submitted":false,"ordered":false,"missingFields":missing,
        "next":"Check the merchant, delivery, items and exact total in minor units against the final checkout or quote. Supply any missing details in a new request. Only request purchase review if the owner asked to buy."}))
}

/// Missing optional item details can come only from an independently itemized checkout.
/// Retain every supplied claim for the normal exact comparison. Never complete a provider echo.
pub(crate) fn check_claim(order: &Value, args: &Value) -> Done<()> {
    let mut stated = args.clone();
    if let Some(rows) = stated.get_mut("lineItems").and_then(Value::as_array_mut) {
        for (row, verified) in rows.iter_mut().zip(order.list("lineItems")) {
            for key in ["quantity", "unitAmount", "variant"] {
                if !row.has(key) && !(key == "variant" && row.has("description")) {
                    row.put(key, verified.at(key).clone());
                }
            }
        }
    }
    // A merchant label may be omitted only when the type and amount
    // identify one charge. The grand total is compared directly to order.amount.
    if let Some(rows) = stated.get_mut("totals").and_then(Value::as_array_mut) {
        for row in rows.iter_mut().filter(|row| !row.has("displayText") && row.text("type") != Some("total")) {
            let mut matches = order.list("totals").iter().filter(|t| t.at("type") == row.at("type") && t.at("amount") == row.at("amount"));
            let (Some(verified), None) = (matches.next(), matches.next()) else {
                return Err(Fail::new("Check the charge against the checkout. Give its exact type, amount and displayText."));
            };
            row.put("displayText", verified.at("displayText").clone());
        }
    }
    Ok(crate::order::check_order_terms(order, &stated)?)
}

pub(crate) const PROFILE_SOURCES: &[&str] = &[
    "contact.name",
    "contact.first",
    "contact.last",
    "contact.email",
    "contact.phone",
    "shipping.name",
    "shipping.first",
    "shipping.last",
    "shipping.line1",
    "shipping.line2",
    "shipping.city",
    "shipping.region",
    "shipping.postalCode",
    "shipping.country",
];

/// Keep group fills compatible. An explicit list never expands to a group, even if a target disappears.
pub(crate) struct Selection {
    pub contact: bool,
    pub shipping: bool,
    pub fields: Option<Vec<Value>>,
}

impl Selection {
    pub fn parse(value: &Value) -> Done<Self> {
        if let Some(group @ ("contact" | "shipping" | "both")) = value.as_str() {
            return Ok(Self { contact: group != "shipping", shipping: group != "contact", fields: None });
        }
        let invalid = || {
            Fail::new(
                "Select contact, shipping, both, or a list of Wallet profile sources. Each source can name one input by name or id. Never send private values.",
            )
        };
        let mut fields = vec![];
        for field in value.as_array().filter(|list| !list.is_empty()).ok_or_else(invalid)? {
            let source = field.as_str().or_else(|| field.text("source")).filter(|source| PROFILE_SOURCES.contains(source)).ok_or_else(invalid)?;
            let mut target = json!({"source":source});
            if let Some(map) = field.as_object() {
                if map.keys().any(|k| !matches!(k.as_str(), "source" | "name" | "id")) || (field.has("id") && field.has("name")) {
                    return Err(invalid());
                }
                for key in ["name", "id"] {
                    if field.has(key) {
                        target.put(key, field.text(key).filter(|s| !s.trim().is_empty()).ok_or_else(invalid)?);
                    }
                }
            }
            fields.push(target);
        }
        let uses = |group: &str| fields.iter().any(|f| f.text("source").is_some_and(|s| s.starts_with(group)));
        Ok(Self { contact: uses("contact."), shipping: uses("shipping."), fields: Some(fields) })
    }

    /// Only send the selected values into the isolated world. First and last come from the saved name.
    pub fn values(&self, group: &str, source: &Value) -> Value {
        let mut result = json!({});
        for (key, value) in source.as_object().into_iter().flatten() {
            if self.fields.as_ref().is_none_or(|fields| {
                fields.iter().any(|field| {
                    let Some((part, wanted)) = field.text("source").and_then(|s| s.split_once('.')) else { return false };
                    group == part && (wanted == key || (key == "name" && matches!(wanted, "first" | "last")))
                })
            }) {
                result.put(key, value.clone());
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_charge_without_a_label_must_identify_one_verified_charge() {
        let mut order = json!({"amount":4200,"currency":"usd","totals":[{"type":"fee","amount":100,"displayText":"Packing"}]});
        let mut claim = json!({"amount":4200,"currency":"USD","totals":[{"type":"fee","amount":100}]});
        check_claim(&order, &claim).unwrap();
        order["totals"].as_array_mut().unwrap().push(json!({"type":"fee","amount":100,"displayText":"Handling"}));
        assert!(check_claim(&order, &claim).is_err());
        claim["totals"][0]["displayText"] = json!("Handling");
        check_claim(&order, &claim).unwrap();
        claim["totals"][0]["displayText"] = json!("Delivery");
        assert!(check_claim(&order, &claim).is_err());
    }
}
