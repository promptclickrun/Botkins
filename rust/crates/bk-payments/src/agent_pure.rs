//! The small decisions of the payment machine that need no state (`agent-payments.mjs`): which origin
//! a checkout may be on, how a card is cut out of text, what a card from Link must look like.

use bk_base::{Json, JsonMut, Map, Value, js, time};
use url::Url;

use crate::{
    agent_env::{Device, Fail},
    terms::{CARD_VALIDITY_MS, LPT_VALIDITY_MS},
};

const MAX_CARD_SCRUB_TTL_MS: i64 = 24 * 60 * 60_000;

/// `checkoutOrigin(raw)`: the origin of a secure merchant page, or nothing. Plain HTTP is only for
/// the machine itself.
pub fn checkout_origin(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str()?;
    let local = ["localhost", "127.0.0.1", "[::1]"].contains(&host);
    match url.scheme() {
        "https" => Some(url.origin().ascii_serialization()),
        "http" if local => Some(url.origin().ascii_serialization()),
        _ => None,
    }
}

/// `isCardCheckoutTabAllowed(tabUrl, merchantUrl, pinnedTabOrigin)`.
pub fn is_card_checkout_tab_allowed(tab_url: &str, merchant_url: &str, pinned_tab_origin: Option<&str>) -> bool {
    let pinned = pinned_tab_origin.filter(|pinned| !pinned.is_empty()).unwrap_or(merchant_url);
    matches!((checkout_origin(tab_url), checkout_origin(pinned)), (Some(actual), Some(wanted)) if actual == wanted)
}

/// Every way a card number can be written in a page, so each can be cut out of text.
pub fn pan_scrub_variants(digits: &str) -> Vec<String> {
    let mut variants = vec![digits.to_owned()];
    let mut add = |text: String| {
        if !variants.contains(&text) {
            variants.push(text);
        }
    };
    let groups: Vec<&str> = digits.as_bytes().chunks(4).map(|chunk| std::str::from_utf8(chunk).unwrap_or("")).collect();
    add(groups.join(" "));
    add(groups.join("-"));
    if digits.len() == 15 {
        let amex = [&digits[..4], &digits[4..10], &digits[10..]];
        add(amex.join(" "));
        add(amex.join("-"));
    }
    variants
}

/// `computeCardSecretTtlMs(validUntil, now)`: how long a card number is kept out of text.
pub fn card_secret_ttl_ms(valid_until: &Value, now: i64) -> i64 {
    match valid_until.as_str().and_then(time::parse).filter(|parsed| *parsed > now) {
        Some(parsed) => LPT_VALIDITY_MS.max(MAX_CARD_SCRUB_TTL_MS.min(parsed - now + 60_000)),
        None => CARD_VALIDITY_MS,
    }
}

/// A card as it is sent to the browser.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WireCard {
    pub number: String,
    pub exp_month: i64,
    pub exp_year: i64,
    pub cvc: Option<String>,
    pub cardholder_name: Option<String>,
    pub postal_code: Option<String>,
}

impl WireCard {
    /// The card as the browser tool takes it. A secret: never log it.
    pub fn to_value(&self) -> Value {
        let mut card = Map::new();
        card.put("number", self.number.clone());
        card.put("expMonth", self.exp_month);
        card.put("expYear", self.exp_year);
        if let Some(cvc) = &self.cvc {
            card.put("cvc", cvc.clone());
        }
        if let Some(name) = &self.cardholder_name {
            card.put("cardholderName", name.clone());
        }
        if let Some(code) = &self.postal_code {
            card.put("postalCode", code.clone());
        }
        Value::Object(card)
    }
}

/// `wireCard(raw)`: the card Link or Wallet gave, or a refusal when it is not complete.
pub fn wire_card(raw: &Value) -> Result<WireCard, Fail> {
    let number: String = raw.text("number").map(|text| text.chars().filter(char::is_ascii_digit).collect()).unwrap_or_default();
    let whole = |value: &Value| {
        let number = js::to_number(value);
        (number.fract() == 0.0 && number.is_finite()).then_some(number as i64)
    };
    let (month, year) = (whole(raw.at("exp_month")), whole(raw.at("exp_year")));
    let cvc = raw.text("cvc").map(js::trim).unwrap_or("");
    let digits = |text: &str| (3..=4).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit());
    let (Some(exp_month), Some(exp_year)) = (month, year) else { return Err(incomplete()) };
    if !(12..=19).contains(&number.len()) || !(1..=12).contains(&exp_month) || exp_year < 2000 || (!cvc.is_empty() && !digits(cvc)) {
        return Err(incomplete());
    }
    let billing = raw.at("billing_address");
    Ok(WireCard {
        number,
        exp_month,
        exp_year,
        cvc: (!cvc.is_empty()).then(|| cvc.to_owned()),
        cardholder_name: billing.text("name").map(|name| js::trim(name).to_owned()),
        postal_code: billing.text("postal_code").map(|code| js::trim(code).to_owned()),
    })
}

fn incomplete() -> Fail {
    Fail::new("Link did not return complete virtual card credentials for this approved spend request.")
}

/// `pickBrowser(browsers, selector)`: the browser a name or an id means, when exactly one is.
pub fn pick_browser<'a>(browsers: &'a [Device], selector: &str) -> Option<&'a Device> {
    let query = js::trim(selector).to_lowercase();
    if let Some(found) = browsers.iter().find(|device| device.id == selector) {
        return Some(found);
    }
    let names = |device: &Device| -> Vec<String> {
        [device.name.as_deref(), device.profile.as_deref()].into_iter().flatten().filter(|name| !name.is_empty()).map(str::to_lowercase).collect()
    };
    let exact: Vec<&Device> = browsers.iter().filter(|device| names(device).contains(&query)).collect();
    if let [only] = exact.as_slice() {
        return Some(only);
    }
    let partial: Vec<&Device> = browsers.iter().filter(|device| names(device).iter().any(|name| name.contains(&query))).collect();
    if let [only] = partial.as_slice() { Some(only) } else { None }
}

/// `Date.UTC(year, month)` for a card's expiry: the first moment of the month after the one written
/// on the card (the JavaScript counts months from zero, and the card from one).
pub fn expiry_ms(year: &Value, month: &Value) -> Option<i64> {
    let (year, month) = (js::to_number(year), js::to_number(month));
    if !year.is_finite() || !month.is_finite() {
        return None;
    }
    let (year, month) = (year as i64, month as i64);
    let (y, m) = (year + month.div_euclid(12), month.rem_euclid(12) + 1);
    let shifted = if m <= 2 { y - 1 } else { y };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted.rem_euclid(400);
    let day_of_year = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    Some((era * 146_097 + day_of_era - 719_468) * 86_400_000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::json;

    #[test]
    fn origins_are_secure_or_the_machines_own() {
        assert_eq!(checkout_origin("https://shop.test/cart?a=1").as_deref(), Some("https://shop.test"));
        assert_eq!(checkout_origin("http://localhost:3000/x").as_deref(), Some("http://localhost:3000"));
        assert_eq!(checkout_origin("http://[::1]:8/x").as_deref(), Some("http://[::1]:8"));
        assert_eq!(checkout_origin("http://shop.test/"), None);
        assert_eq!(checkout_origin("https://a:b@shop.test/"), None);
        assert_eq!(checkout_origin("not a url"), None);
        assert!(is_card_checkout_tab_allowed("https://shop.test/pay", "https://shop.test/cart", None));
        assert!(!is_card_checkout_tab_allowed("https://evil.test/pay", "https://shop.test/cart", None));
        assert!(is_card_checkout_tab_allowed("https://pay.test/", "https://shop.test/", Some("https://pay.test")));
    }

    #[test]
    fn a_number_is_cut_out_in_every_spelling() {
        assert_eq!(pan_scrub_variants("4242424242424242"), ["4242424242424242", "4242 4242 4242 4242", "4242-4242-4242-4242"]);
        assert_eq!(
            pan_scrub_variants("378282246310005"),
            ["378282246310005", "3782 8224 6310 005", "3782-8224-6310-005", "3782 822463 10005", "3782-822463-10005"]
        );
    }

    #[test]
    fn a_card_from_link_must_be_complete() {
        let card = json!({"number": "4242 4242 4242 4242", "exp_month": "12", "exp_year": 2030, "cvc": " 123 ", "billing_address": {"name": " A B ", "postal_code": "94107 "}});
        let wire = wire_card(&card).expect("complete");
        assert_eq!(
            wire.to_value(),
            json!({"number": "4242424242424242", "expMonth": 12, "expYear": 2030, "cvc": "123", "cardholderName": "A B", "postalCode": "94107"})
        );
        for bad in [
            json!({"number": "4242", "exp_month": 1, "exp_year": 2030}),
            json!({"number": "4242424242424242", "exp_month": 13, "exp_year": 2030}),
            json!({"number": "4242424242424242", "exp_month": 1, "exp_year": 1999}),
            json!({"number": "4242424242424242", "exp_month": 1, "exp_year": 2030, "cvc": "12"}),
            json!({"number": "4242424242424242", "exp_month": 1.5, "exp_year": 2030}),
        ] {
            assert_eq!(
                wire_card(&bad).expect_err("incomplete").message,
                "Link did not return complete virtual card credentials for this approved spend request."
            );
        }
    }

    #[test]
    fn an_expiry_is_the_start_of_the_next_month() {
        assert_eq!(expiry_ms(&json!(2030), &json!(12)), Some(1_924_992_000_000));
        assert_eq!(expiry_ms(&json!(2030), &json!(1)), Some(1_896_134_400_000));
        assert_eq!(expiry_ms(&json!("2030"), &json!("11")), Some(1_922_313_600_000));
    }

    #[test]
    fn a_browser_is_picked_by_id_or_by_one_name() {
        let device = |id: &str, name: &str| Device { id: id.into(), name: Some(name.into()), connected: true, enabled: true, ..Device::default() };
        let all = [device("a", "Chrome Work"), device("b", "Chrome Home"), device("native", "Botkins")];
        assert_eq!(pick_browser(&all, "native").map(|d| d.id.as_str()), Some("native"));
        assert_eq!(pick_browser(&all, "chrome home").map(|d| d.id.as_str()), Some("b"));
        assert_eq!(pick_browser(&all, "chrome").map(|d| d.id.as_str()), None);
        assert_eq!(pick_browser(&all, "bot").map(|d| d.id.as_str()), Some("native"));
    }
}
