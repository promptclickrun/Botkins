//! Replays what `shop-wallet.mjs` answered for a Shop checkout (`tests/golden/quote.json`).

mod common;

use bk_base::{Json, Value, json};
use bk_payments::quote::{Expected, confirm_shop_order, shop_quote, valid_intent};
use common::{arg, golden, replay};

/// The base document with a patch laid over it: a field marked `undefined` is taken away.
fn patched(base: &Value, patch: &Value) -> Value {
    let mut doc = base.clone();
    for (key, value) in patch.as_object().into_iter().flatten() {
        if value.at("@").as_str() == Some("undefined") {
            doc.as_object_mut().expect("an object").remove(key);
        } else {
            doc[key.as_str()] = value.clone();
        }
    }
    doc
}

#[test]
fn a_checkout_is_quoted_or_refused_in_the_javascripts_words() {
    let cases = golden("quote");
    let base = cases.at("base");
    let source = json!({"shop": "tea.myshopify.com", "origin": "https://tea.myshopify.com", "id": "gid://shopify/Checkout/example"});
    let tab = json!({"shop": "tea.myshopify.com", "origin": "https://tea.myshopify.com", "id": "gid://shopify/Checkout/example", "tabId": 7});
    replay(cases.at("quotes"), "quotes", |case| {
        let doc = patched(base, case.at("patch"));
        let quote = shop_quote(&doc, if case.text("source") == Some("tab") { &tab } else { &source }, 1_800_000_000_000)?;
        let mut value = json!({
            "id": quote.expected.id, "amount": quote.expected.amount, "currency": quote.expected.currency, "lines": quote.expected.lines, "fingerprint": quote.fingerprint,
            "cards": quote.cards.iter().map(|card| json!({"brand": card.at("brand").clone(), "last4": card.at("last4").clone(), "key": if card.text("key").is_some_and(|key| key.len() == 36) { "<key>" } else { "?" }})).collect::<Vec<_>>(),
            "offered": quote.offered, "disclosures": quote.disclosures, "order": quote.order,
        });
        if value.at("cards").as_array().is_some_and(Vec::is_empty) {
            value["cards"] = json!([]);
        }
        Ok(value)
    });
}

#[test]
fn only_the_approved_order_confirms() {
    let cases = golden("quote");
    let expected = Expected::from_value(cases.at("expected")).expect("an expectation");
    replay(cases.at("confirms"), "confirms", |case| {
        let patch = case.at("patch");
        let doc = if patch.at("@").as_str() == Some("undefined") { Value::Null } else { patched(cases.at("receipt"), patch) };
        Ok(confirm_shop_order(&doc, &expected).map(Value::from).unwrap_or(Value::Null))
    });
}

#[test]
fn an_intent_is_long_enough_and_holds_no_link_or_number() {
    let cases = golden("quote");
    for case in cases.at("intents").as_array().expect("a list") {
        assert_eq!(valid_intent(&arg(case.at("text"))), case.at("value").as_bool().unwrap_or(false), "{}", case.at("text"));
    }
}
