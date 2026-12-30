//! The Rust checkout and the JavaScript host's checkout do the same steps on the same pages (a local listener, real headless Chrome, a
//! temporary profile) and must answer the same, word for word: every review, refusal, fill, lock and Shop operation. Skipped on a computer
//! without Chrome or without Node. Every card, token, name and address is made up.
//!
//! The steps are `compare-script.json`; `compare.mjs` runs them on the JavaScript engine.

mod common;

use std::{path::Path, process::Stdio};

use bk_base::{Error, Value, json};
use bk_browser::router::Context;
use bk_checkout::{payments::Action, profile::fill_checkout_profile, shop::run_shop_checkout};
use common::*;

const SHOP_PAGE: &str = include_str!("shop_page.html");

fn shop_page() -> String {
    let state = json!({
        "ucp": {"version": "2026-08-25", "status": "success"},
        "id": "gid://shopify/Checkout/7f3a9e",
        "status": "ready_for_complete",
        "currency": "USD",
        "buyer": {"email": "buyer@example.invalid", "phone_number": ""},
        "line_items": [{"id": "gid://shopify/CartLine/line-1", "item": {"id": "gid://shopify/ProductVariant/12345678901", "title": "Crewneck Sweater", "price": 8800}, "quantity": 1}],
        "payment": {"instruments": [
            {"id": "saved_card_1", "type": "card", "selected": true, "display": {"brand": "visa", "last_digits": "4242"}},
            {"id": "saved_card_2", "type": "card", "selected": false, "display": {"brand": "mastercard", "last_digits": "8888"}}
        ]},
        "totals": [{"type": "total", "display_text": "Total", "amount": 10799}]
    });
    SHOP_PAGE.replace("__MODE__", "\"single\"").replace("__STATE__", &state.to_string()).replace("__EXTRA__", "")
}

const MODEL_CONTEXT: &str = r"<script>
      Object.defineProperty(navigator, 'modelContext', { value: { tools: [
        { name: 'get_link_pay_token_merchant', execute: () => ({ merchant_account_id: 'acct_fixture' }) },
        { name: 'set_link_pay_token', execute: ({ link_pay_token }) => {
          window.inputs++;
          return { ok: link_pay_token === 'fixture-only', text: link_pay_token };
        } }
      ] } });
    </script>";

const PROFILE: &str = r#"<form id="checkout"><fieldset><legend>Contact</legend><input autocomplete="email"><input type="tel" value="existing"></fieldset>
      <fieldset><legend>Shipping address</legend><input autocomplete="shipping name"><input autocomplete="address-line1">
        <input name="city"><select autocomplete="shipping address-level1"><option></option><option value="IL">Illinois</option></select>
        <input autocomplete="shipping postal-code"><input autocomplete="shipping country" readonly></fieldset>
      <fieldset><legend>Billing</legend><input autocomplete="email"><input autocomplete="billing postal-code"></fieldset>
      <fieldset><legend>Payment</legend><input autocomplete="name"><input autocomplete="cc-number"></fieldset>
      <button>Place order</button></form>
    <form><input autocomplete="email"><input type="password"></form><form id="newsletter"><input type="email"></form>"#;

/// The page for a path of the script.
fn page(path: &str) -> Option<Page> {
    let html = |body: String| Some(("text/html", body));
    match path {
        "/checkout" => html(document(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>"), false)),
        "/nototal" => html(document(&format!("<form>{FIELDS}{PAY}</form>"), false)),
        "/dup" => html(document(&format!("<form>{TOTAL}{FIELDS}{FIELDS}{PAY}</form>"), false)),
        "/saved" => html(document(&format!("<form>{TOTAL}<input autocomplete=\"cc-csc\">{PAY}</form>"), false)),
        "/nofields" => html(document(&format!("<form>{TOTAL}{PAY}</form>"), false)),
        "/nosubmit" => html(document(&format!("<form>{TOTAL}{FIELDS}</form>"), false)),
        "/twosubmit" => html(document(&format!("<form>{TOTAL}{FIELDS}{PAY}{PAY}</form>"), false)),
        "/cross" => html(document(&format!("<form action=\"https://other.invalid/pay\" method=\"post\">{TOTAL}{FIELDS}{PAY}</form>"), false)),
        "/link-dom" => html(document(
            &format!("<form data-stripe-merchant-account=\"acct_fixture\">{TOTAL}<input type=\"hidden\" name=\"link_pay_token\">{PAY}</form>"),
            false,
        )),
        "/link-webmcp" => html(document(&format!("{TOTAL}{PAY}{MODEL_CONTEXT}"), false)),
        "/profile" => html(format!(
            "<!doctype html><script>let submits = 0; document.addEventListener('submit', e => {{ submits++; e.preventDefault() }})</script>{PROFILE}"
        )),
        "/checkouts/cn/fixture-1p" => html(shop_page()),
        "/two" | "/cart" => html("<!doctype html><title>Second</title><p>The second page</p>".to_owned()),
        _ => Some(("text/plain", "not found".to_owned())),
    }
}

const VOLATILE: [&str; 10] = ["elapsedMs", "durationMs", "ms", "waitedMs", "path", "bytes", "at", "ts", "time", "checkoutRevision"];

/// What changes from run to run, or between the engines, is left out (the same as `compare.mjs`).
fn normal(value: &Value, base: &str) -> Value {
    match value {
        Value::String(text) => Value::String(text.replace(base, "{base}")),
        Value::Array(list) => Value::Array(list.iter().map(|held| normal(held, base)).collect()),
        Value::Object(map) => {
            Value::Object(map.iter().filter(|(key, _)| !VOLATILE.contains(&key.as_str())).map(|(key, held)| (key.clone(), normal(held, base))).collect())
        }
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9e15 => json!(float as i64),
            _ => value.clone(),
        },
        other => other.clone(),
    }
}

fn resolve(value: &Value, base: &str, tab: Option<u64>, kept: &std::collections::HashMap<String, Value>) -> Value {
    match value {
        Value::String(text) if text == "{tab}" => tab.map_or(Value::Null, |id| json!(id)),
        Value::String(text) => Value::String(text.replace("{base}", base)),
        Value::Array(list) => Value::Array(list.iter().map(|held| resolve(held, base, tab, kept)).collect()),
        Value::Object(map) if map.contains_key("$kept") => {
            let mut held = kept.get(map["$kept"].as_str().unwrap_or("")).cloned().unwrap_or(Value::Null);
            for key in map.get("path").and_then(Value::as_str).unwrap_or("").split('.').filter(|key| !key.is_empty()) {
                held = held.get(key).cloned().unwrap_or(Value::Null);
            }
            held
        }
        Value::Object(map) => Value::Object(map.iter().map(|(key, held)| (key.clone(), resolve(held, base, tab, kept))).collect()),
        other => other.clone(),
    }
}

fn node() -> Option<String> {
    ["/opt/homebrew/opt/node@24/bin/node", "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
        .iter()
        .find(|path| Path::new(path).exists())
        .map(|path| (*path).to_owned())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "historical comparison with the frozen JavaScript host; run the opt-in legacy reference audit"]
async fn the_rust_checkout_answers_what_the_javascript_checkout_answers() {
    let Some(node) = node() else { return eprintln!("skipped: no Node on this computer") };
    let Some(fx) = Bare::new(|path| page(path.split('?').next().unwrap_or("/")), None).await else { return };
    let base = fx.origin.clone();
    let here = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let dir = tempfile::tempdir().expect("a folder");
    let out = dir.path().join("js.json");
    let status = tokio::process::Command::new(node).arg(here.join("compare.mjs")).arg(&base).arg(&out).stdin(Stdio::null()).status().await.expect("node ran");
    assert!(status.success(), "the JavaScript engine's run failed");
    let js: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(&out).expect("its answers")).expect("JSON");
    let script: Value = serde_json::from_str(&std::fs::read_to_string(here.join("compare-script.json")).expect("the steps")).expect("JSON");
    let steps = script["steps"].as_array().expect("steps");
    assert_eq!(js.len(), steps.len());

    let context = Context::default();
    let (mut tab, mut kept, mut wrong) = (None::<u64>, std::collections::HashMap::new(), Vec::new());
    for (index, step) in steps.iter().enumerate() {
        let args = resolve(&step["args"], &base, tab, &kept);
        let name = step["name"].as_str().unwrap_or("");
        let answered: Result<Value, Error> = match name {
            "payment_inspect" => fx.payments.run(Action::Inspect, &args, &context).await,
            "payment_card_fill" => fx.payments.run(Action::Card, &args, &context).await,
            "payment_lpt_fill" => fx.payments.run(Action::LinkPayToken, &args, &context).await,
            "payment_shop_checkout" => run_shop_checkout(&fx.engine, &fx.payments, &args, &context).await.map_err(Error::from),
            "payment_profile_fill" => Ok(fill_checkout_profile(&fx.engine, &fx.payments, &args, &context).await),
            "engine_close" => {
                fx.engine.close().await;
                Ok(json!({"closed": true}))
            }
            _ => fx.engine.call(name, &args, Some("chat-1"), None).await,
        };
        let got = match answered {
            Ok(value) => {
                if step["tab"] == true
                    && let Some(id) = value["tabId"].as_u64().or_else(|| value["id"].as_u64())
                {
                    tab = Some(id);
                }
                if let Some(name) = step["keep"].as_str() {
                    kept.insert(name.to_owned(), value.clone());
                }
                json!({"ok": value})
            }
            Err(error) => {
                let mut said = json!({"message": error.message()});
                if let Some(code) = error.code() {
                    said["code"] = json!(code);
                }
                json!({"error": said})
            }
        };
        let got = normal(&got, &base);
        if got != js[index] {
            wrong.push(format!("step {index} {name} {args}\n  js:   {}\n  rust: {got}", js[index]));
        }
    }
    fx.engine.close().await;
    if let Some(path) = std::env::var_os("COMPARE_DUMP") {
        let _ = std::fs::write(path, serde_json::to_string_pretty(&js).unwrap_or_default());
    }
    assert!(wrong.is_empty(), "{} of {} steps differ:\n{}", wrong.len(), steps.len(), wrong.join("\n"));
}
