//! What Link may be asked, what it may answer and what a person may be shown of it
//! (`link-wallet.mjs`: the checks before a spend request, and the checks of what came back).
//!
//! Every price and every limit is checked here, with the same words, whoever asks.

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use url::Url;

use crate::{
    money::{format_amount, format_minor_units, format_minor_units_of, is_supported_currency},
    redact::{clean_line, clean_text, normalize_card_brand, redact},
};

/// The most Link allows in one request in US dollars, in cents.
pub const MAX_USD_SPEND_CENTS: i64 = 50_000;
/// The least a Link request must say about itself.
pub const MIN_CONTEXT_LENGTH: usize = 100;
/// How long a person has to approve.
pub const APPROVAL_WINDOW_MS: i64 = 30 * 60_000;
/// How long a Link Pay Token is used.
pub const LPT_VALIDITY_MS: i64 = 30 * 60_000;
/// How long a virtual card is used.
pub const CARD_VALIDITY_MS: i64 = 60 * 60_000;

/// Where Link sends a person to approve.
pub const LINK_APPROVAL_HOSTS: [&str; 2] = ["app.link.com", "link.com"];
/// Where a sign-in is verified.
pub const LINK_VERIFICATION_HOSTS: [&str; 3] = ["app.link.com", "login.link.com", "link.com"];
/// Where any other page Link sends a person to may be.
pub const LINK_EXTERNAL_HOSTS: [&str; 3] = ["app.link.com", "login.link.com", "link.com"];

/// The states of a Link spend request.
pub const LINK_STATUSES: [&str; 10] =
    ["created", "pending_approval", "requires_action", "approved", "denied", "expired", "canceled", "submitted", "succeeded", "failed"];
/// The credentials Link gives.
pub const VALID_CREDENTIAL_TYPES: [&str; 3] = ["link_pay_token", "card", "shared_payment_token"];
/// The kinds of line in the totals of an order.
pub const VALID_TOTAL_TYPES: [&str; 12] =
    ["subtotal", "tax", "total", "items_base_amount", "items_discount", "discount", "fulfillment", "shipping", "fee", "gift_wrap", "tip", "store_credit"];

/// A refusal with the code programs read.
pub fn failure(code: &str, message: impl Into<String>) -> Error {
    Error::coded(code, message)
}

/// Whether a host is this computer.
pub fn is_loopback_host(host: &str) -> bool {
    matches!(host.to_lowercase().as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

/// Whether a base URL points at this computer.
pub fn is_loopback_base_url(base: &str) -> bool {
    Url::parse(base).ok().and_then(|url| url.host_str().map(is_loopback_host)).unwrap_or(false)
}

/// `validateLinkExternalUrl`: a URL from Link, on a listed https host only (and this computer when
/// allowed). With `strict` a bad one is refused; without, it is nothing.
pub fn validate_link_external_url(raw: &Value, allowed: &[&str], allow_loopback: bool, strict: bool) -> Result<Option<String>> {
    let given = raw.as_str().map(js::trim).filter(|text| !text.is_empty());
    let Some(text) = given else {
        if strict {
            return Err(failure("untrusted_link_url", "Link did not return a valid external URL."));
        }
        return Ok(None);
    };
    let Ok(parsed) = Url::parse(text) else {
        if strict {
            return Err(failure("untrusted_link_url", "Refused malformed external Link URL."));
        }
        return Ok(None);
    };
    let host = parsed.host_str().unwrap_or("").to_lowercase();
    let plain = parsed.username().is_empty() && parsed.password().is_none();
    if plain && parsed.port().is_none() && parsed.scheme() == "https" && allowed.contains(&host.as_str()) {
        return Ok(Some(parsed.to_string()));
    }
    if allow_loopback && plain && matches!(parsed.scheme(), "http" | "https") && is_loopback_host(&host) {
        return Ok(Some(parsed.to_string()));
    }
    if strict {
        let shown = if host.is_empty() { format!("{}:", parsed.scheme()) } else { host };
        return Err(failure("untrusted_link_url", format!("Refused untrusted external Link URL host \"{shown}\".")));
    }
    Ok(None)
}

/// `Number.isInteger(Number(value))` and the number.
fn integer_of(value: &Value) -> Option<f64> {
    let number = js::to_number(value);
    (number.is_finite() && number.fract() == 0.0).then_some(number)
}

fn is_plain_object(value: &Value) -> bool {
    value.is_object()
}

/// `a ?? b` for two fields of a request: nothing when neither is there.
fn pick<'a>(object: &'a Value, first: &str, second: &str) -> Option<&'a Value> {
    match object.get(first) {
        Some(value) if !value.is_null() => Some(value),
        _ => object.get(second),
    }
}

fn truthy_text(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).map(js::trim).filter(|text| !text.is_empty())
}

fn whole_value(number: f64) -> Value {
    json::number(number)
}

/// `validateSpendRequestInput(input, { localCard })`: what a bot asked for, checked and cleaned.
pub fn validate_spend_request_input(input: &Value, local_card: bool) -> Result<Value> {
    validate_input(input, local_card, false)
}

/// Only reviews bound to an independent order can omit merchant-supplied display labels.
/// The provider request and legacy manual approvals still require complete totals.
pub(crate) fn validate_review_input(input: &Value, local_card: bool) -> Result<Value> {
    validate_input(input, local_card, matches!(input.text("intent"), Some("purchase" | "fill")))
}

fn validate_input(input: &Value, local_card: bool, allow_missing_label: bool) -> Result<Value> {
    if !is_plain_object(input) {
        return Err(failure("invalid_input", "Payment request arguments must be an object."));
    }
    let credential = pick(input, "credentialType", "credential_type").filter(|value| json::truthy(value)).map(js::string).unwrap_or_default();
    let credential_type = js::trim(&credential).to_owned();
    if !VALID_CREDENTIAL_TYPES.contains(&credential_type.as_str()) {
        return Err(failure("invalid_credential_type", "credentialType must be \"link_pay_token\", \"shared_payment_token\" or \"card\"."));
    }
    let amount = match input.get("amount").map(integer_of) {
        Some(Some(amount)) if amount > 0.0 => amount,
        _ => return Err(failure("invalid_amount", "amount must be a positive integer in minor units (e.g. cents).")),
    };
    let currency = match input.at("currency").as_str().map(js::trim).filter(|text| !text.is_empty()) {
        Some(text) => text.to_lowercase(),
        None => "usd".to_owned(),
    };
    if !(currency.len() == 3 && currency.bytes().all(|byte| byte.is_ascii_lowercase()) && is_supported_currency(&currency.to_uppercase())) {
        return Err(failure("invalid_currency", "currency must be a three-letter ISO currency code (e.g. usd)."));
    }
    if currency == "usd" && amount > MAX_USD_SPEND_CENTS as f64 {
        return Err(failure(
            "amount_exceeds_cap",
            format!(
                "Spend request amount ({}) exceeds Link's maximum of {} ({MAX_USD_SPEND_CENTS} cents USD).",
                format_minor_units(&whole_value(amount), &json!(currency)),
                format_minor_units(&json!(MAX_USD_SPEND_CENTS), &json!("usd")),
            ),
        ));
    }
    let context = input.at("context").as_str().map(js::trim).unwrap_or("");
    if !local_card && js::len(context) < MIN_CONTEXT_LENGTH {
        return Err(failure(
            "context_too_short",
            format!("context must be at least {MIN_CONTEXT_LENGTH} characters explaining what is being purchased and why (got {}).", js::len(context)),
        ));
    }
    if js::len(context) > 2000 {
        return Err(failure("context_too_long", "context must be at most 2000 characters."));
    }
    let test_mode = input.yes("test");
    if test_mode && credential_type == "link_pay_token" {
        return Err(failure(
            "test_mode_unsupported",
            "Link test mode (test: true) is supported for virtual cards and shared payment tokens, not Link Pay Tokens.",
        ));
    }
    let (mut merchant_name, mut merchant_url, mut merchant_account_id, mut tab_id, mut browser) = (String::new(), String::new(), String::new(), None, None);
    match credential_type.as_str() {
        "card" => {
            merchant_name = clean_line(pick(input, "merchantName", "merchant_name").unwrap_or(&Value::Null), 140);
            merchant_url = clean_line(pick(input, "merchantUrl", "merchant_url").unwrap_or(&Value::Null), 500);
            if merchant_name.is_empty() {
                return Err(failure("missing_merchant_name", "merchantName is required for virtual card requests."));
            }
            if merchant_url.is_empty() {
                return Err(failure("missing_merchant_url", "merchantUrl is required for virtual card requests."));
            }
            let Ok(parsed) = Url::parse(&merchant_url) else {
                return Err(failure("invalid_merchant_url", "merchantUrl must be a valid https:// URL."));
            };
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err(failure("invalid_merchant_url", "merchantUrl must not include embedded credentials."));
            }
            if parsed.scheme() != "https" && !(parsed.scheme() == "http" && is_loopback_host(parsed.host_str().unwrap_or(""))) {
                return Err(failure("invalid_merchant_url", "merchantUrl must use https:// (or http:// on localhost for local tests)."));
            }
            if input.has("tabId") {
                tab_id = Some(positive_tab(input.at("tabId"), "tabId must be a positive integer.")?);
            }
            if input.has("browser") {
                browser = Some(clean_line(input.at("browser"), 120)).filter(|text| !text.is_empty());
            }
        }
        "shared_payment_token" => {
            let network = input.at("networkId").as_str().unwrap_or("");
            let proper = network
                .strip_prefix("profile_")
                .is_some_and(|rest| (1..=110).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
            if !proper || !input.at("tabId").is_null() || !input.at("browser").is_null() {
                return Err(failure("invalid_network_id", "A verified merchant network is required for an API payment."));
            }
        }
        _ => {
            if input.has("tabId") {
                tab_id = Some(positive_tab(input.at("tabId"), "tabId must be a positive integer for link_pay_token requests.")?);
            }
            if input.has("browser") {
                browser = Some(clean_line(input.at("browser"), 120)).filter(|text| !text.is_empty());
            }
            if let Some(account) = pick(input, "merchantAccountId", "merchant_account_id").filter(|value| json::truthy(value)) {
                merchant_account_id = clean_line(account, 120);
            }
            if tab_id.is_none() && merchant_account_id.is_empty() {
                return Err(failure(
                    "missing_tab_id",
                    "tabId is required for link_pay_token requests so Botkins can read the Stripe merchant account from the checkout page.",
                ));
            }
        }
    }
    let line_items = line_items_of(input)?;
    let totals = totals_of(input, allow_missing_label)?;
    let mut idempotency_key = None;
    if let Some(raw) = pick(input, "idempotencyKey", "idempotency_key").filter(|value| !value.is_null() && value.as_str() != Some("")) {
        match raw.as_str() {
            Some(text) if !text.is_empty() && text.len() <= 255 => idempotency_key = Some(text.to_owned()),
            _ => return Err(failure("invalid_idempotency_key", "idempotencyKey must be 1–255 UTF-8 bytes.")),
        }
    }
    let payment_details = clean_line(pick(input, "paymentDetails", "payment_details").unwrap_or(&Value::Null), 120);

    let mut out = Map::new();
    out.put("credentialType", credential_type.as_str());
    out.put("amount", whole_value(amount));
    out.put("currency", currency);
    out.put("context", context);
    if test_mode {
        out.put("test", true);
    }
    for (key, value) in [("merchantName", &merchant_name), ("merchantUrl", &merchant_url), ("merchantAccountId", &merchant_account_id)] {
        if !value.is_empty() {
            out.put(key, value.as_str());
        }
    }
    if credential_type == "shared_payment_token" {
        out.put("networkId", input.at("networkId").clone());
    }
    if let Some(tab) = tab_id {
        out.put("tabId", tab);
    }
    if let Some(name) = browser {
        out.put("browser", name);
    }
    if !line_items.is_empty() {
        out.put("lineItems", line_items);
    }
    if !totals.is_empty() {
        out.put("totals", totals);
    }
    if let Some(key) = idempotency_key {
        out.put("idempotencyKey", key);
    }
    if !payment_details.is_empty() {
        out.put("paymentDetails", payment_details);
    }
    Ok(Value::Object(out))
}

fn positive_tab(value: &Value, refusal: &str) -> Result<i64> {
    match value.as_f64().filter(|number| number.fract() == 0.0 && *number >= 1.0) {
        Some(number) => Ok(number as i64),
        None => Err(failure("invalid_tab_id", refusal)),
    }
}

fn line_items_of(input: &Value) -> Result<Vec<Value>> {
    let Some(raw) = pick(input, "lineItems", "line_items") else { return Ok(Vec::new()) };
    let Some(rows) = raw.as_array().filter(|rows| rows.len() <= 50) else {
        return Err(failure("invalid_line_items", "lineItems must be an array of up to 50 items."));
    };
    let mut items = Vec::new();
    for item in rows {
        let name = item.at("name").as_str().filter(|name| !js::trim(name).is_empty());
        let Some(name) = name.filter(|_| is_plain_object(item)) else {
            return Err(failure("invalid_line_items", "Each line item requires a non-empty name."));
        };
        let mut clean = Map::new();
        clean.put("name", clean_text(name, 200));
        if item.has("quantity") {
            match item.at("quantity").as_f64().filter(|q| q.fract() == 0.0 && *q >= 1.0) {
                Some(quantity) => clean.put("quantity", whole_value(quantity)),
                None => return Err(failure("invalid_line_items", "line item quantity must be a positive integer.")),
            }
        }
        if let Some(unit) = pick(item, "unitAmount", "unit_amount") {
            match unit.as_f64().filter(|u| u.fract() == 0.0 && *u >= 0.0) {
                Some(unit) => clean.put("unit_amount", whole_value(unit)),
                None => return Err(failure("invalid_line_items", "line item unit_amount must be a non-negative integer.")),
            }
        }
        for (field, key, max) in [
            ("description", "description", 300),
            ("sku", "sku", 100),
            ("url", "url", 500),
            ("imageUrl", "image_url", 500),
            ("image_url", "image_url", 500),
            ("productUrl", "product_url", 500),
            ("product_url", "product_url", 500),
        ] {
            if truthy_text(item.get(field)).is_some() {
                clean.put(key, clean_line(item.at(field), max));
            }
        }
        items.push(Value::Object(clean));
    }
    Ok(items)
}

fn totals_of(input: &Value, allow_missing_label: bool) -> Result<Vec<Value>> {
    let Some(raw) = input.get("totals") else { return Ok(Vec::new()) };
    let Some(rows) = raw.as_array().filter(|rows| rows.len() <= 20) else {
        return Err(failure("invalid_totals", "totals must be an array of up to 20 entries."));
    };
    let mut totals = Vec::new();
    for entry in rows {
        if !is_plain_object(entry) {
            return Err(failure("invalid_totals", "Each total entry must be an object."));
        }
        let kind = if json::truthy(entry.at("type")) { js::string(entry.at("type")) } else { String::new() };
        let kind = js::trim(&kind).to_owned();
        let text = clean_line(pick(entry, "displayText", "display_text").unwrap_or(&Value::Null), 120);
        let amount = entry.get("amount").and_then(integer_of);
        match amount {
            Some(amount) if VALID_TOTAL_TYPES.contains(&kind.as_str()) && !text.is_empty() => {
                totals.push(json!({"type": kind, "display_text": text, "amount": whole_value(amount)}))
            }
            Some(amount) if allow_missing_label && VALID_TOTAL_TYPES.contains(&kind.as_str()) && !entry.has("displayText") && !entry.has("display_text") => {
                totals.push(json!({"type": kind, "amount": whole_value(amount)}))
            }
            _ => return Err(failure("invalid_totals", "Each total requires valid type, display_text, and integer amount.")),
        }
    }
    Ok(totals)
}

/// `checkSpendEligibility`: Link's own limits and a sign-in that still wants a step, before a request.
pub fn check_spend_eligibility(user_info: &Value, amount: f64, currency: &str, allow_loopback: bool) -> Result<()> {
    if !user_info.is_object() {
        return Ok(());
    }
    let verification = match user_info.at("agent_wallet_verification_requirement") {
        Value::Null => user_info.at("agent_wallet_step_up"),
        found => found,
    };
    let status = verification.at("status");
    if json::truthy(status) && status.as_str() != Some("not_required") && status.as_str() != Some("complete") {
        let safe = match json::truthy(verification.at("action_url")) {
            true => validate_link_external_url(verification.at("action_url"), &LINK_EXTERNAL_HOSTS, allow_loopback, false)?,
            false => None,
        };
        return Err(failure(
            "verification_required",
            format!(
                "Link account verification is required ({}) before creating spend requests.{}",
                js::string(status),
                safe.map(|url| format!(" Open {url} to complete verification.")).unwrap_or_default()
            ),
        ));
    }
    let limits = user_info.at("agent_wallet_spend_limits");
    if limits.is_object() {
        let money = |value: f64| format_amount(&whole_value(value), currency);
        let comparable = |bucket: &Value| -> bool {
            let code =
                [bucket.at("currency"), limits.at("currency"), user_info.at("default_spend_request_currency")].into_iter().find(|value| !value.is_null());
            match code {
                Some(Value::String(code)) => code.to_lowercase() == currency.to_lowercase(),
                Some(_) => false,
                None => "usd" == currency.to_lowercase(),
            }
        };
        let number_of = |bucket: &Value, field: &str| -> Option<f64> { comparable(bucket).then(|| bucket.at(field).as_f64()).flatten() };
        if let Some(limit) = number_of(limits.at("per_transaction"), "limit").filter(|limit| amount > *limit) {
            return Err(failure(
                "per_transaction_limit_exceeded",
                format!("Amount ({}) exceeds your Link per-transaction limit ({}).", money(amount), money(limit)),
            ));
        }
        if let Some(left) = number_of(limits.at("daily"), "remaining").filter(|left| amount > *left) {
            return Err(failure(
                "daily_limit_exceeded",
                format!("Amount ({}) exceeds your remaining daily Link spend limit ({}).", money(amount), money(left)),
            ));
        }
        if let Some(left) = number_of(limits.at("thirty_day"), "remaining").filter(|left| amount > *left) {
            return Err(failure(
                "thirty_day_limit_exceeded",
                format!("Amount ({}) exceeds your remaining 30-day Link spend limit ({}).", money(amount), money(left)),
            ));
        }
    }
    Ok(())
}

/// `extractApiError`: the sentence an error answer holds.
pub fn extract_api_error(data: &Value, raw_body: &str) -> String {
    if is_plain_object(data) {
        let filled = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned);
        if let Some(text) = filled(data.at("error_description")).or_else(|| filled(data.at("error"))) {
            return text;
        }
        if data.at("error").is_object()
            && let Some(text) = filled(data.at("error").at("message")).or_else(|| filled(data.at("error").at("code")))
        {
            return text;
        }
        if let Some(text) = filled(data.at("message")) {
            return text;
        }
    }
    let cleaned = clean_text(raw_body, 300);
    if cleaned.is_empty() { "unknown error".to_owned() } else { cleaned }
}

/// `extractOAuthErrorCode`.
pub fn extract_oauth_error_code(data: &Value) -> Option<String> {
    if !is_plain_object(data) {
        return None;
    }
    match data.at("error") {
        Value::String(code) => Some(code.clone()),
        Value::Object(_) => data.at("error").text("code").map(str::to_owned),
        _ => None,
    }
}

/// `normalizeUserInfo`: what of Link's account answer is kept.
pub fn normalize_user_info(raw: &Value, allow_loopback: bool) -> Result<Option<Value>> {
    if !is_plain_object(raw) {
        return Ok(None);
    }
    let verification = match raw.at("agent_wallet_verification_requirement") {
        Value::Null => raw.at("agent_wallet_step_up"),
        found => found,
    };
    let verification = Some(verification).filter(|value| json::truthy(value));
    let safe = match verification.filter(|value| json::truthy(value.at("action_url"))) {
        Some(found) => validate_link_external_url(found.at("action_url"), &LINK_EXTERNAL_HOSTS, allow_loopback, false)?,
        None => None,
    };
    let mut out = Map::new();
    if json::truthy(raw.at("id")) {
        out.put("id", js::string(raw.at("id")));
    }
    out.put("email", raw.text("email").map(Value::from).unwrap_or(Value::Null));
    out.put("name", raw.text("name").map(Value::from).unwrap_or(Value::Null));
    out.put("defaultSpendRequestCurrency", raw.text("default_spend_request_currency").map_or_else(|| "usd".to_owned(), str::to_lowercase));
    if json::truthy(raw.at("agent_wallet_spend_limits")) {
        out.put("spendLimits", raw.at("agent_wallet_spend_limits").clone());
    }
    if let Some(found) = verification {
        out.put("verificationRequirement", json!({"status": found.at("status").clone(), "actionUrl": safe}));
    }
    Ok(Some(Value::Object(out)))
}

/// `maskedFundingSource`: the brand and last four digits of the card Link will charge, when exactly
/// one is known.
pub fn masked_funding_source(info: &Value, request: &Value, requested_id: &Value) -> Option<Value> {
    let methods = [info.at("eligible_payment_methods"), info.at("agent_wallet_eligible_payment_methods"), info.at("eligible_payment_details")]
        .into_iter()
        .find(|value| !value.is_null())?
        .as_array()?;
    let details = request.at("payment_details");
    let selected = [details.at("id"), details, requested_id].into_iter().find(|value| !value.is_null()).unwrap_or(&Value::Null);
    let same = |id: &Value| !matches!(selected, Value::Object(_) | Value::Array(_)) && id == selected;
    let matches: Vec<&Value> = methods
        .iter()
        .filter(|method| {
            json::truthy(method)
                && !method.no("eligible")
                && !method.no("is_eligible")
                && if json::truthy(selected) { same(method.at("id")) } else { method.yes("is_default") || methods.len() == 1 }
        })
        .collect();
    if matches.len() != 1 {
        return None;
    }
    let card = match matches[0].at("card") {
        Value::Null => matches[0],
        found => found,
    };
    let brand = normalize_card_brand(card.at("brand")).filter(|brand| brand != "unknown")?;
    let last4 = card.text("last4").filter(|digits| digits.len() == 4 && digits.bytes().all(|b| b.is_ascii_digit()))?;
    Some(json!({"brand": brand, "last4": last4}))
}

/// `shouldContinuePolling`: whether Link's request is still moving on its own.
pub fn should_continue_polling(request: &Value) -> bool {
    if !request.is_object() {
        return false;
    }
    match request.text("status") {
        Some("created") | Some("pending_approval") => true,
        Some("requires_action") => request.at("status_details").at("requires_action").at("next_action").text("resolution") == Some("auto_resume"),
        _ => false,
    }
}

/// `sanitizeSpendRequestForModel`: a spend request with every credential taken out, so only safe
/// facts can reach a model, a card, a log or the phone.
pub fn sanitize_spend_request(
    req: &Value,
    handle: Option<&str>,
    merchant_name: Option<&str>,
    merchant_url: Option<&str>,
    merchant_account_id: Option<&str>,
    allow_loopback: bool,
) -> Result<Option<Value>> {
    if !req.is_object() && !req.is_array() {
        return Ok(None);
    }
    let card = Some(req.at("card")).filter(|card| card.is_object());
    let pan: String = card.and_then(|card| card.text("number")).map(|number| number.chars().filter(char::is_ascii_digit).collect()).unwrap_or_default();
    let last4 = if pan.len() >= 4 {
        Some(pan[pan.len() - 4..].to_owned())
    } else {
        card.and_then(|card| card.text("last4")).filter(|digits| digits.len() == 4 && digits.bytes().all(|b| b.is_ascii_digit())).map(str::to_owned)
    };
    let brand = card.and_then(|card| normalize_card_brand(card.at("brand")));
    let truthy_of = |given: Option<&str>, field: &str| -> Option<String> {
        given.filter(|text| !text.is_empty()).map(str::to_owned).or_else(|| req.text(field).filter(|text| !text.is_empty()).map(str::to_owned))
    };
    let name = truthy_of(merchant_name, "merchant_name");
    let url = truthy_of(merchant_url, "merchant_url");
    let account = truthy_of(merchant_account_id, "merchant_account_id");
    let amount = req.get("amount").map_or(f64::NAN, js::to_number);
    let currency = if json::truthy(req.at("currency")) { js::string(req.at("currency")) } else { "usd".to_owned() };
    let mut out = Map::new();
    if let Some(handle) = handle.filter(|handle| !handle.is_empty()) {
        out.put("handle", handle);
    }
    out.put("id", if json::truthy(req.at("id")) { js::string(req.at("id")) } else { String::new() });
    out.put("status", if json::truthy(req.at("status")) { js::string(req.at("status")) } else { "created".to_owned() });
    let kind = match req.at("credential_type") {
        value if json::truthy(value) => value.clone(),
        _ => Value::from(if json::truthy(req.at("merchant_account_id")) { "link_pay_token" } else { "card" }),
    };
    out.put("credentialType", kind);
    out.put("amount", json::number(amount));
    out.put("currency", currency.to_lowercase());
    out.put("formattedAmount", format_minor_units_of(req.get("amount"), req.at("currency")));
    if let Some(name) = name {
        out.put("merchantName", clean_text(&name, 120));
    }
    if let Some(url) = url {
        out.put("merchantUrl", clean_text(&url, 300));
    }
    if let Some(account) = account {
        out.put("merchantAccountId", clean_text(&account, 120));
    }
    if brand.is_some() || last4.is_some() {
        let mut shown = Map::new();
        if let Some(brand) = brand {
            shown.put("brand", brand);
        }
        if let Some(last4) = last4 {
            shown.put("last4", last4);
        }
        out.put("card", Value::Object(shown));
    }
    for (field, key) in [("expires_at", "expiresAt"), ("created_at", "createdAt"), ("updated_at", "updatedAt")] {
        if json::truthy(req.at(field)) {
            out.put(key, req.at(field).clone());
        }
    }
    let details = req.at("status_details");
    if req.text("status") == Some("requires_action") && json::truthy(details.at("requires_action")) {
        let action = details.at("requires_action");
        let next = Some(action.at("next_action")).filter(|next| next.is_object());
        let safe = match next.filter(|next| json::truthy(next.at("action_url"))) {
            Some(next) => validate_link_external_url(next.at("action_url"), &LINK_EXTERNAL_HOSTS, allow_loopback, false)?,
            None => None,
        };
        let mut shown = Map::new();
        if json::truthy(action.at("code")) {
            shown.put("code", js::string(action.at("code")));
        }
        if json::truthy(action.at("message")) {
            shown.put("message", clean_text(&js::string(action.at("message")), 300));
        }
        if let Some(next) = next {
            let mut step = Map::new();
            if json::truthy(next.at("type")) {
                step.put("type", js::string(next.at("type")));
            }
            if json::truthy(next.at("resolution")) {
                step.put("resolution", js::string(next.at("resolution")));
            }
            if let Some(url) = safe {
                step.put("actionUrl", url);
            }
            if json::truthy(next.at("expires_at")) {
                step.put("expiresAt", next.at("expires_at").clone());
            }
            shown.put("nextAction", Value::Object(step));
        }
        out.put("requiresAction", Value::Object(shown));
    }
    if req.text("status") == Some("failed") && json::truthy(details.at("failed")) {
        let failed = details.at("failed");
        let mut shown = Map::new();
        if json::truthy(failed.at("code")) {
            shown.put("code", js::string(failed.at("code")));
        }
        if json::truthy(failed.at("message")) {
            shown.put("message", clean_text(&js::string(failed.at("message")), 300));
        }
        if json::truthy(failed.at("next_action")) {
            shown.put("nextAction", redact(failed.at("next_action")));
        }
        out.put("failed", Value::Object(shown));
    }
    let paid = req.at("payment_status_details");
    if paid.is_object() || paid.is_array() {
        let mut shown = Map::new();
        if json::truthy(paid.at("code")) {
            shown.put("code", js::string(paid.at("code")));
        }
        if json::truthy(paid.at("decline_code")) {
            shown.put("declineCode", js::string(paid.at("decline_code")));
        }
        out.put("paymentStatusDetails", Value::Object(shown));
    }
    Ok(Some(Value::Object(out)))
}

/// What a terms check found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Terms {
    pub ok: bool,
    pub field: &'static str,
    pub reason: &'static str,
    /// Whether the provider said which mode (test or live) the request is in.
    pub provider_mode_confirmed: bool,
}

impl Terms {
    fn bad(field: &'static str, reason: &'static str) -> Self {
        Self { ok: false, field, reason, provider_mode_confirmed: false }
    }
}

/// `checkSpendRequestTerms(req, expected, { requireExplicitTestMode })`: whether what Link returned
/// is what was asked, on every term that makes a payment the person approved.
pub fn check_spend_request_terms(req: &Value, expected: &Value, require_explicit_test_mode: bool) -> Terms {
    if !is_plain_object(req) {
        return Terms::bad("response", "not_an_object");
    }
    if req.text("id").is_none_or(|id| js::trim(id).is_empty()) {
        return Terms::bad("id", "missing");
    }
    let amount = req.at("amount");
    let same_amount =
        !(amount.is_null() || amount.as_str() == Some("")) && integer_of(amount).is_some() && js::to_number(amount) == js::to_number(expected.at("amount"));
    if !same_amount {
        let missing = amount.is_null() || amount.as_str() == Some("");
        return Terms::bad("amount", if missing { "missing" } else { "mismatch" });
    }
    let currency = req.text("currency").map(js::trim).unwrap_or("");
    let expected_currency = if json::truthy(expected.at("currency")) { js::string(expected.at("currency")) } else { String::new() };
    if currency.is_empty() || currency.to_lowercase() != js::trim(&expected_currency).to_lowercase() {
        return Terms::bad("currency", if currency.is_empty() { "missing" } else { "mismatch" });
    }
    let expected_type = expected.text("credentialType").map(js::trim).unwrap_or("");
    let request_type = req.text("credential_type").map(js::trim).unwrap_or("");
    if expected_type.is_empty() || request_type != expected_type {
        return Terms::bad("credential_type", if request_type.is_empty() { "missing" } else { "mismatch" });
    }
    match expected_type {
        "card" => {
            let given = req.text("merchant_url").filter(|url| !js::trim(url).is_empty());
            let wanted = expected.text("merchantUrl").filter(|url| !url.is_empty());
            let (Some(given), Some(wanted)) = (given, wanted) else { return Terms::bad("merchant_url", "missing") };
            match (Url::parse(given), Url::parse(wanted)) {
                (Ok(a), Ok(b)) => {
                    if !a.username().is_empty() || a.password().is_some() || a.origin().ascii_serialization() != b.origin().ascii_serialization() {
                        return Terms::bad("merchant_url", "origin_mismatch");
                    }
                }
                _ => return Terms::bad("merchant_url", "invalid_url"),
            }
        }
        "shared_payment_token" => {
            let buffer = req.at("buffer_amount");
            if !buffer.is_null() && !(buffer.as_f64() == Some(0.0)) {
                return Terms::bad("buffer_amount", "mismatch");
            }
            let wanted = expected.text("networkId").filter(|id| !id.is_empty());
            if wanted.is_none() || req.text("network_id") != wanted || !req.at("recurring").is_null() {
                return Terms::bad("network_id", "mismatch");
            }
        }
        "link_pay_token" => {
            let given = req.text("merchant_account_id").map(js::trim).unwrap_or("");
            let wanted = if json::truthy(expected.at("merchantAccountId")) { Some(js::string(expected.at("merchantAccountId"))) } else { None };
            match wanted {
                Some(wanted) if !given.is_empty() && given == js::trim(&wanted) => {}
                _ => return Terms::bad("merchant_account_id", if given.is_empty() { "missing" } else { "mismatch" }),
            }
        }
        _ => return Terms::bad("credential_type", "unsupported"),
    }
    let expected_test = expected.yes("test");
    if !req.at("test").is_null() && !req.at("test").is_boolean() {
        return Terms::bad("test_mode", "invalid_test_flag_type");
    }
    if !req.at("livemode").is_null() && !req.at("livemode").is_boolean() {
        return Terms::bad("test_mode", "invalid_livemode_flag_type");
    }
    let test = req.at("test").as_bool();
    let live = req.at("livemode").as_bool();
    if test.is_some_and(|test| test != expected_test) {
        return Terms::bad("test_mode", "test_flag_mismatch");
    }
    if live.is_some_and(|live| live == expected_test) {
        return Terms::bad("test_mode", "livemode_flag_mismatch");
    }
    let confirmed = test.is_some() || live.is_some();
    if expected_test && require_explicit_test_mode && !confirmed {
        return Terms::bad("test_mode", "unconfirmed_duplicate_test_mode");
    }
    Terms { ok: true, field: "", reason: "", provider_mode_confirmed: confirmed }
}

/// The log line for a terms mismatch: field and reason, never a value.
pub fn terms_mismatch_log(check: &Terms, req: &Value, expected: &Value, duplicate: bool) -> String {
    let id = match req.text("id").map(js::trim) {
        Some(id) if req.is_object() => {
            let proper = ["lsrq_", "sr_", "si_"]
                .iter()
                .find_map(|prefix| id.strip_prefix(prefix))
                .is_some_and(|rest| (1..=80).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
            if proper { id.to_owned() } else { "redacted".to_owned() }
        }
        _ => "unknown".to_owned(),
    };
    let present: Vec<&str> = if req.is_object() {
        [
            "id",
            "status",
            "amount",
            "currency",
            "credential_type",
            "merchant_name",
            "merchant_url",
            "merchant_account_id",
            "test",
            "livemode",
            "expires_at",
            "created_at",
            "updated_at",
        ]
        .into_iter()
        .filter(|key| req.has(key))
        .collect()
    } else {
        Vec::new()
    };
    let kind = expected.text("credentialType").filter(|kind| VALID_CREDENTIAL_TYPES.contains(kind)).unwrap_or("unknown");
    format!(
        "[link-wallet] spend_request_terms_mismatch: field={} reason={} duplicate={duplicate} spendRequestId={id} expectedCredentialType={kind} expectedTest={} presentFields={}",
        check.field,
        check.reason,
        expected.yes("test"),
        if present.is_empty() { "none".to_owned() } else { present.join(",") },
    )
}

/// `safeCredentialRetrieveError`: what is said when Link would not give the approved credential.
/// Never a word of Link's own.
pub fn credential_retrieve_error(status: u16, data: &Value) -> Error {
    const SAFE: [&str; 7] = ["invalid_token", "expired_token", "access_denied", "insufficient_scope", "rate_limit_exceeded", "not_found", "invalid_request"];
    let oauth = extract_oauth_error_code(data).filter(|code| SAFE.contains(&code.as_str()));
    let code = oauth.unwrap_or_else(|| {
        match status {
            401 => "unauthorized",
            403 => "forbidden",
            429 => "rate_limited",
            500.. => "upstream_unavailable",
            _ => "retrieve_spend_request_failed",
        }
        .to_owned()
    });
    let message = match status {
        401 => "Link session expired. Reconnect Link in Settings › Credential Vault.",
        403 => "Link denied access to retrieve this payment credential.",
        429 => "Link rate limited the credential retrieval request. Try again shortly.",
        500.. => "Link is temporarily unavailable while retrieving the payment credential.",
        _ => "Link could not retrieve the approved payment credential.",
    };
    failure(&code, message)
}
