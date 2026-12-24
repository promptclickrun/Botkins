//! What goes back to a bot after a fill, and the words of each refusal (`tests/golden/outcome.json`).

mod common;

use bk_base::{Json, Value, json};
use bk_secure::browser::{browser_label, pick_browser};
use bk_secure::outcome::{
    SecureFailure, extension_field_kind_for, extension_outcome, is_secret_field_source, safe_otp_fill_error, sanitize_credential_hit, secure_refusal,
};
use bk_secure::text::{clean_line, label};
use common::{cases, check, golden, words};

#[test]
fn a_fill_answers_with_allowed_keys_and_known_codes_only() {
    let file = golden("outcome");
    let list = cases(&file, "extensions");
    assert!(list.len() >= 50);
    for case in list {
        let keys: Vec<String> =
            case.at("keys").as_array().map(|keys| keys.iter().filter_map(|key| key.as_str().map(str::to_owned)).collect()).unwrap_or_default();
        check(case, Ok(extension_outcome(case.at("outcome"), &keys, case.at("submit").as_bool() == Some(true))));
    }
}

#[test]
fn a_refusal_has_a_fixed_sentence_and_never_the_error_text() {
    let file = golden("outcome");
    for case in cases(&file, "refusals") {
        let error = case.at("error");
        let failure = SecureFailure {
            message: "leaks 123456".to_owned(),
            code: error.at("secureCode").as_str().map(str::to_owned),
            aborted: error.at("name").as_str() == Some("AbortError"),
            ..SecureFailure::default()
        };
        let got = |fixed: Option<&str>| fixed.map_or(Value::Null, |text| json!(text));
        assert_eq!(got(secure_refusal(&failure)), *case.at("refusal"), "case {case}");
        assert_eq!(json!(safe_otp_fill_error(&failure)), *case.at("otp"), "case {case}");
    }
}

#[test]
fn fields_have_the_kind_and_secrecy_the_javascript_gives_them() {
    let file = golden("outcome");
    let list = cases(&file, "kinds");
    assert!(list.len() > 200);
    for case in list {
        let (kind, source) = (case.at("kind").as_str().unwrap_or(""), case.at("source").as_str().unwrap_or(""));
        assert_eq!(json!(extension_field_kind_for(kind, source)), *case.at("fieldKind"), "case {case}");
        assert_eq!(json!(is_secret_field_source(kind, source)), *case.at("secret"), "case {case}");
    }
}

#[test]
fn a_credential_hit_keeps_its_listed_keys_and_no_value() {
    let file = golden("outcome");
    for case in cases(&file, "hits") {
        check(case, Ok(sanitize_credential_hit(case.at("entry")).unwrap_or(Value::Null)));
    }
}

#[test]
fn browsers_are_named_and_picked_as_the_javascript_does() {
    let file = golden("outcome");
    for case in cases(&file, "labels") {
        check(case, Ok(json!(browser_label(case.at("device")))));
    }
    for case in cases(&file, "picks") {
        let browsers: Vec<Value> = case.at("browsers").as_array().cloned().unwrap_or_default();
        let selector = match case.at("selector") {
            Value::String(text) => Some(text.clone()),
            Value::Number(number) => Some(number.to_string()),
            _ => None,
        };
        // JavaScript's `cleanLine` reads anything that is not text as nothing.
        let selector = selector.filter(|_| case.at("selector").is_string());
        check(case, Ok(pick_browser(&browsers, selector.as_deref()).cloned().unwrap_or(Value::Null)));
    }
}

#[test]
fn labels_and_lines_are_cut_in_utf16_units() {
    let file = golden("outcome");
    for case in cases(&file, "texts") {
        let limit = usize::try_from(case.at("limit").as_u64().unwrap_or(0)).unwrap_or(0);
        check(case, words(label(case.at("text"), limit)).map(|text| json!(text)));
    }
    for case in cases(&file, "lines") {
        let limit = usize::try_from(case.at("limit").as_u64().unwrap_or(0)).unwrap_or(0);
        check(case, Ok(json!(clean_line(case.at("text").as_str(), limit))));
    }
}
