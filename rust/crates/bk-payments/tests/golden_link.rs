//! Replays what `link-wallet.mjs` answered (`tests/golden/money.json` and `link.json`).

mod common;

use bk_base::{Json, Result, Value, json};
use bk_payments::{money, redact, terms};
use common::{arg, golden, replay};

#[test]
fn money_is_written_as_the_apps_write_it() {
    let money_cases = golden("money");
    replay(money_cases.at("format"), "format", |case| Ok(Value::from(money::format_minor_units(case.at("amount"), &arg(case.at("currency"))))));
}

#[test]
fn secrets_are_taken_out_of_text_and_objects() {
    let cases = golden("money");
    replay(cases.at("redactions"), "redactions", |case| {
        let strings = |list: &Value| -> Vec<String> {
            list.as_array().map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default()
        };
        let (secrets, cvcs) = (strings(case.at("secrets")), strings(case.at("cvcs")));
        let value = arg(case.at("value"));
        Ok(match case.at("value") {
            Value::String(text) => Value::from(redact::redact_text(text, &secrets, &cvcs)),
            _ => redact::redact_value(&value, &secrets, &cvcs),
        })
    });
    replay(cases.at("brands"), "brands", |case| Ok(redact::normalize_card_brand(case.at("brand")).map(Value::from).unwrap_or(Value::Null)));
}

fn hosts(set: &str) -> Vec<&'static str> {
    match set {
        "approval" => terms::LINK_APPROVAL_HOSTS.to_vec(),
        "verification" => terms::LINK_VERIFICATION_HOSTS.to_vec(),
        _ => terms::LINK_EXTERNAL_HOSTS.to_vec(),
    }
}

#[test]
fn link_urls_are_trusted_by_host_only() {
    let cases = golden("link");
    replay(cases.at("external"), "external", |case| {
        let found = terms::validate_link_external_url(
            &arg(case.at("url")),
            &hosts(case.at("set").as_str().unwrap_or("")),
            case.yes("allowLoopback"),
            case.yes("strict"),
        )?;
        Ok(found.map(Value::from).unwrap_or(Value::Null))
    });
}

#[test]
fn a_request_is_checked_before_it_goes_to_link() {
    let cases = golden("link");
    replay(cases.at("validate"), "validate", |case| {
        let input = case.at("input");
        terms::validate_spend_request_input(&if input.at("@").as_str() == Some("undefined") { json!({}) } else { input.clone() }, case.yes("localCard"))
    });
    replay(cases.at("eligibility"), "eligibility", |case| {
        let amount = case.number("amount").unwrap_or(0.0);
        terms::check_spend_eligibility(&arg(case.at("info")), amount, case.text("currency").unwrap_or(""), case.yes("allowLoopback"))
            .map(|()| json!({"ok": true}))
    });
}

#[test]
fn what_link_returned_is_what_was_asked() {
    let cases = golden("link");
    replay(cases.at("terms"), "terms", |case| {
        let found = terms::check_spend_request_terms(&arg(case.at("request")), case.at("expected"), case.yes("explicit"));
        Ok(if found.ok {
            json!({"ok": true, "providerModeConfirmed": found.provider_mode_confirmed})
        } else {
            json!({"ok": false, "field": found.field, "reason": found.reason})
        })
    });
    replay(cases.at("polling"), "polling", |case| Ok(Value::from(terms::should_continue_polling(&arg(case.at("request"))))));
}

#[test]
fn a_spend_request_is_cleaned_for_a_model() {
    let cases = golden("link");
    replay(cases.at("sanitize"), "sanitize", |case| -> Result<Value> {
        let options = case.at("options");
        let found = terms::sanitize_spend_request(
            case.at("request"),
            options.text("handle"),
            options.text("merchantName"),
            options.text("merchantUrl"),
            options.text("merchantAccountId"),
            options.yes("allowLoopback"),
        )?;
        Ok(found.unwrap_or(Value::Null))
    });
    replay(cases.at("funding"), "funding", |case| {
        Ok(terms::masked_funding_source(case.at("info"), case.at("request"), &arg(case.at("id"))).unwrap_or(Value::Null))
    });
}
