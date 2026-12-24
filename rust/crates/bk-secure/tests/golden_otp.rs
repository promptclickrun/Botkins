//! One-time codes against the JavaScript's answers (`tests/golden/otp.json`).

mod common;

use bk_base::{Json, Value, json};
use bk_secure::otp::{
    OtpQuery, canonical_otp_sender, configured_issuer_origins, extract_otp_from_message, extract_sender_email, safe_otp_sender, scrub_active_otp_codes,
    search_query_tokens,
};
use common::{cases, check, golden};

#[test]
fn senders_are_cleaned_and_named_as_the_javascript_does() {
    let file = golden("otp");
    let list = cases(&file, "senders");
    assert!(list.len() > 60);
    for case in list {
        let input = case.at("input");
        let got = match (case.at("fn").as_str(), input.as_str()) {
            (Some("safeOtpSender"), text) => json!(safe_otp_sender(text.unwrap_or(""))),
            (Some("canonicalOtpSender"), text) => json!(canonical_otp_sender(text.unwrap_or(""))),
            (Some("extractSenderEmail"), Some(text)) => {
                extract_sender_email(text).map_or(Value::Null, |(email, domain)| json!({"email": email, "domain": domain}))
            }
            (Some("extractSenderEmail"), None) => Value::Null,
            (other, _) => panic!("a function this test does not know: {other:?}"),
        };
        check(case, Ok(got));
    }
}

#[test]
fn issuers_name_exact_origins_only() {
    let file = golden("otp");
    let list = cases(&file, "issuers");
    assert!(list.len() > 100);
    for case in list {
        let sender = case.at("sender").as_str().unwrap_or("");
        let found = configured_issuer_origins(sender, case.at("issuers"));
        check(case, Ok(json!(found)));
    }
}

#[test]
fn search_tokens_are_the_host_only() {
    let file = golden("otp");
    for case in cases(&file, "tokens") {
        check(case, Ok(json!(search_query_tokens(case.at("origin").as_str().unwrap_or("")))));
    }
}

#[test]
fn active_codes_are_hidden_where_they_stand_alone_and_in_base64() {
    let file = golden("otp");
    for case in cases(&file, "scrubs") {
        let codes: Vec<&str> = case.at("codes").as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        check(case, Ok(json!(scrub_active_otp_codes(case.at("text").as_str().unwrap_or(""), &codes))));
    }
}

#[test]
fn a_message_gives_a_code_only_for_the_site_it_is_bound_to() {
    let file = golden("otp");
    let list = cases(&file, "extracts");
    assert!(list.len() > 300);
    let mut found = 0;
    for case in list {
        let query = case.at("query");
        let none = Value::Null;
        let found_in = extract_otp_from_message(
            case.at("message"),
            &OtpQuery {
                origin: query.at("origin").as_str().unwrap_or(""),
                sender_filter: if query.has("senderFilter") { query.at("senderFilter") } else { &none },
                window_ms: query.at("windowMs").as_i64().unwrap_or(600_000),
                now: case.at("now").as_i64().unwrap_or(0),
                issuers: if query.has("otpIssuers") { query.at("otpIssuers") } else { &none },
            },
        );
        let got = found_in.map_or(Value::Null, |code| {
            found += 1;
            json!({
                "code": code.code.expose(), "origin": code.origin, "binding": code.binding,
                "source": code.source, "sender": code.sender, "receivedAt": code.received_at,
            })
        });
        check(case, Ok(got));
    }
    assert!(found > 20, "the cases must include real codes: {found}");
}
