//! Replays the golden vectors `tests/generate.mjs` and `tests/scripts.mjs` made from the JavaScript modules: every input is run through the Rust
//! port, and the answer, or the exact words of a refusal, must be the same. Make them again with node when the JavaScript changes.

use std::path::{Path, PathBuf};

use async_trait::async_trait;
use bk_base::{Json, Value, js, json};
use bk_browser::policy::Resolver;
use bk_checkout::{
    handoff::{NEXT_STEP, checkout_handoff_help},
    scripts,
    shop::{
        ShopError, error_message, is_shopify_edge_ip, is_verified_shopify_checkout_path, validate_args, validate_checkout_object, validate_expected,
        verify_shopify_checkout_origin,
    },
};
use bk_payments::help::{Facts, checkout_help, checkout_recovery, is_handoff_reason};
use sha2::{Digest, Sha256};

fn golden(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    expand(serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display())))
}

/// A long string is in the file as `{"$repeat": [unit, times]}`.
fn expand(value: Value) -> Value {
    match value {
        Value::Object(map) if map.len() == 1 && map.contains_key("$repeat") => {
            let unit = map["$repeat"][0].as_str().expect("a unit");
            Value::String(unit.repeat(map["$repeat"][1].as_u64().expect("a count") as usize))
        }
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, value)| (key, expand(value))).collect()),
        Value::Array(list) => Value::Array(list.into_iter().map(expand).collect()),
        other => other,
    }
}

fn hex(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn list<'a>(file: &'a Value, key: &str) -> &'a Vec<Value> {
    file.at(key).as_array().unwrap_or_else(|| panic!("{key} is a list"))
}

/// What a refusal says, in the shape the generator wrote.
fn said(error: &ShopError) -> Value {
    let mut out = json!({"code": error.code, "message": error.message});
    if let Some(webmcp) = &error.webmcp {
        out["webmcp"] = (**webmcp).clone();
    }
    if error.uncertain {
        out["uncertain"] = json!(true);
    }
    out
}

fn same(result: Result<Value, ShopError>, expected: &Value, what: &str) {
    match result {
        Ok(value) => assert_eq!(&json!({"ok": value}), expected, "{what}"),
        Err(error) => assert_eq!(&json!({"error": said(&error)}), expected, "{what}"),
    }
}

#[test]
fn the_native_scripts_match_their_reviewed_hashes() {
    let file = golden("scripts");
    let ours: [(&str, &str); 13] = [
        ("secure_fill", scripts::SECURE_FILL),
        ("secret_status", scripts::SECRET_STATUS),
        ("is_secret_element", scripts::IS_SECRET_ELEMENT),
        ("order_proof", scripts::ORDER_PROOF),
        ("native_order_summary", scripts::NATIVE_ORDER_SUMMARY),
        ("link_webmcp", scripts::LINK_WEBMCP),
        ("mirrored", scripts::MIRRORED),
        ("submit_group", scripts::SUBMIT_GROUP),
        ("order_action", scripts::ORDER_ACTION),
        ("checkout_document", scripts::CHECKOUT_DOCUMENT),
        ("link_merchant", scripts::LINK_MERCHANT),
        ("fill_document", scripts::FILL_DOCUMENT),
        ("shop_document", scripts::SHOP_DOCUMENT),
    ];
    for (name, text) in ours {
        assert_eq!(file.at("scripts").at(name).as_str(), Some(hex(text).as_str()), "{name}");
    }
    for (name, text) in [
        ("protected_merchant", &*scripts::PROTECTED_MERCHANT),
        ("native_proof", &*scripts::NATIVE_PROOF),
        ("protected_document", &*scripts::PROTECTED_DOCUMENT),
    ] {
        let expected = file.at("composites").at(name);
        assert_eq!(expected.at("hash").as_str(), Some(hex(text).as_str()), "{name}");
        assert_eq!(expected.at("length").as_u64(), Some(js::len(text) as u64), "{name}");
    }
}

#[test]
fn unchanged_scripts_match_the_frozen_host_and_bk_browser_holds_the_same_two() {
    let browser: PathBuf = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/desktop/browser");
    if !browser.exists() {
        eprintln!("skipped: the JavaScript modules are not here");
        return;
    }
    // Native checkout_document and fill_document now handle merchant-specific fields.
    // Their own hashes above and the local browser tests cover the new behavior.
    let places = [
        ("secure-fill-dom.mjs", vec![scripts::SECURE_FILL, scripts::SECRET_STATUS, scripts::IS_SECRET_ELEMENT]),
        ("order-proof.mjs", vec![scripts::ORDER_PROOF]),
        ("native-order-summary.mjs", vec![scripts::NATIVE_ORDER_SUMMARY]),
        ("link-webmcp.mjs", vec![scripts::LINK_WEBMCP]),
        ("native-payments.mjs", vec![scripts::MIRRORED, scripts::SUBMIT_GROUP, scripts::ORDER_ACTION, scripts::LINK_MERCHANT]),
        ("shop-webmcp.mjs", vec![scripts::SHOP_DOCUMENT]),
    ];
    for (file, texts) in places {
        let source = std::fs::read_to_string(browser.join(file)).expect("the module");
        for text in texts {
            assert!(source.contains(text), "{file} no longer holds a script of scripts/");
        }
    }
    assert_eq!(bk_browser::scripts::SECRET_STATUS, scripts::SECRET_STATUS);
    assert_eq!(bk_browser::scripts::IS_SECRET_ELEMENT, scripts::IS_SECRET_ELEMENT);
}

#[test]
fn validate_args_answers_as_the_module_does() {
    let file = golden("shop");
    for case in list(&file, "args") {
        let operation = case.text("operation").expect("an operation");
        let raw: Option<Value> = match case.text("json") {
            Some(text) => Some(serde_json::from_str(text).expect("json")),
            None => case.get("args").cloned(),
        };
        let raw = raw.as_ref();
        let outcome = case.at("outcome");
        match validate_args(operation, raw) {
            Ok(text) => match outcome.get("long") {
                Some(long) => {
                    assert_eq!(long.at("length").as_u64(), Some(js::len(&text) as u64), "{operation} {raw:?}");
                    assert_eq!(long.at("sha256").as_str(), Some(hex(&text).as_str()), "{operation}");
                }
                None => assert_eq!(outcome, &json!({"ok": text}), "{operation} {raw:?}"),
            },
            Err(error) => assert_eq!(outcome, &json!({"error": said(&error)}), "{operation} {raw:?}"),
        }
    }
}

#[test]
fn validate_checkout_object_and_expected_answer_as_the_module_does() {
    let file = golden("shop");
    for case in list(&file, "objects") {
        let require = case.at("requireStatus").as_bool().expect("a flag");
        same(validate_checkout_object(case.at("value"), require), case.at("outcome"), &format!("{} {require}", case.at("value")));
    }
    for case in list(&file, "expected") {
        let given = if case.get("omit").is_some() { None } else { Some(case.at("value")) };
        same(validate_expected(given), case.at("outcome"), &format!("{given:?}"));
    }
}

#[test]
fn paths_and_edge_addresses_are_judged_as_the_module_does() {
    let file = golden("shop");
    for case in list(&file, "paths") {
        let allow = case.at("allowReceipt").as_bool().expect("a flag");
        // The module answers false to what is not text.
        let expected = case.at("ok").as_bool().expect("an answer");
        let got = case.at("path").as_str().is_some_and(|path| is_verified_shopify_checkout_path(path, allow));
        assert_eq!(got, expected, "{} {allow}", case.at("path"));
    }
    for case in list(&file, "edge") {
        let address = case.text("address").expect("an address");
        assert_eq!(is_shopify_edge_ip(address), case.at("ok").as_bool().expect("an answer"), "{address:?}");
    }
}

struct Dns(Option<Vec<String>>);

#[async_trait]
impl Resolver for Dns {
    async fn lookup(&self, _host: &str) -> Result<Vec<String>, String> {
        self.0.clone().ok_or_else(|| "no such host".to_owned())
    }
}

#[tokio::test]
async fn origins_are_verified_as_the_module_does() {
    let file = golden("shop");
    for case in list(&file, "origins") {
        let records = case.at("records");
        let dns = Dns(records.as_array().map(|list| list.iter().filter_map(|address| address.as_str().map(str::to_owned)).collect()));
        let allow = case.at("allowPrivate").as_bool().expect("a flag");
        let label = format!("{} {records} {allow}", case.at("origin"));
        match verify_shopify_checkout_origin(case.at("origin"), &dns, allow).await {
            Ok(done) => assert_eq!(case.at("outcome"), &json!({"ok": {"origin": done.origin, "host": done.host, "local": done.local}}), "{label}"),
            Err(error) => {
                let expected = case.at("outcome").at("error");
                assert_eq!(expected.at("code"), &json!(error.code), "{label}");
                assert_eq!(expected.at("message"), &json!(error.message), "{label}");
            }
        }
    }
}

#[test]
fn every_refusal_has_the_modules_sentence() {
    let file = golden("shop");
    for case in list(&file, "messages") {
        assert_eq!(case.at("message").as_str(), Some(error_message(case.text("code").expect("a code"))), "{}", case.at("code"));
    }
}

#[test]
fn checkout_help_and_handoff_help_are_the_modules_words() {
    let file = golden("help");
    assert_eq!(file.at("nextStep").as_str(), Some(NEXT_STEP));
    for case in list(&file, "help") {
        let code = case.get("code").and_then(Value::as_str);
        assert_eq!(case.at("help").as_str(), Some(checkout_help(code).as_str()), "{code:?}");
        assert_eq!(case.at("isHandoff").as_bool(), Some(is_handoff_reason(code)), "{code:?}");
        assert_eq!(case.at("handoff").as_str().map(str::to_owned), checkout_handoff_help(code), "{code:?}");
    }
}

#[test]
fn recovery_instructions_are_the_modules_words() {
    let file = golden("help");
    for case in list(&file, "recovery") {
        let state = case.at("state");
        let tab = state.at("tabId");
        let facts = Facts {
            native_browser: state.text("browserDeviceId") == Some("native"),
            acp: json::truthy(state.at("acp")),
            manual: json::truthy(state.at("manual")),
            planned: json::truthy(state.at("plannedCheck")),
            dispatched: json::truthy(state.at("dispatched")),
            applied: json::truthy(state.at("applied")),
            submitted: json::truthy(state.at("submitted")),
            secret_tab_protected: json::truthy(state.at("secretTabProtected")),
            tab_id: tab.as_i64().filter(|tab| *tab <= 9_007_199_254_740_991),
            browser_device_id: state.text("browserDeviceId").unwrap_or(""),
        };
        let code = case.text("code");
        assert_eq!(case.at("out").as_str().map(str::to_owned), checkout_recovery(&facts, code), "{code:?} {state}");
    }
}
