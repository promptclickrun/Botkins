//! Replays what `link-checkout.mjs` answered (`tests/golden/order.json` and `journal.json`).

mod common;

use bk_base::{Json, Value, json};
use bk_payments::{
    journal::{Journal, Terms},
    order,
};
use common::{arg, golden, outcome, replay, same};

#[test]
fn an_order_is_read_from_the_page_or_refused() {
    let cases = golden("order");
    replay(cases.at("orders"), "orders", |case| {
        order::checkout_order(case.at("inspection"), case.text("origin").unwrap_or(""), case.text("type").unwrap_or(""))
    });
    replay(cases.at("express"), "express", |case| order::protected_express_checkout(&arg(case.at("inspection"))).map(Value::from));
}

#[test]
fn a_fill_names_only_where_the_money_goes() {
    let cases = golden("order");
    replay(cases.at("manual"), "manual", |case| {
        let state = case.at("state");
        let inspection = arg(case.at("inspection"));
        order::manual_fill_target(
            state.text("tabOrigin").unwrap_or(""),
            state.get("amount").and_then(Value::as_i64).unwrap_or(0),
            state.text("currency").unwrap_or(""),
            state.text("credentialType").unwrap_or(""),
            state.text("merchantName").unwrap_or(""),
            if inspection.is_null() { None } else { Some(&inspection) },
        )
    });
}

#[test]
fn what_was_said_of_an_order_must_match_it() {
    let cases = golden("order");
    replay(cases.at("compare"), "compare", |case| order::compare_order(case.at("order"), case.at("current")).map(|()| Value::Null));
    let good = cases.at("compare")[0].at("order").clone();
    replay(cases.at("terms"), "terms", |case| order::check_order_terms(&good, case.at("input")).map(|()| Value::Null));
    replay(cases.at("receipts"), "receipts", |case| {
        let order = if case.has("order") { case.at("order") } else { &good };
        Ok(order::confirmed_order_id(order, &arg(case.at("receipt"))).map(Value::from).unwrap_or(Value::Null))
    });
    replay(cases.at("linkTerms"), "linkTerms", |case| Ok(order::link_order_terms(case.at("order"))));
}

#[test]
fn a_spend_request_is_claimed_once_and_the_marks_stay() {
    let cases = golden("journal");
    for case in cases.at("scenarios").as_array().expect("scenarios") {
        let dir = tempfile::tempdir().expect("a folder");
        let name = case.text("name").unwrap_or("");
        let base = case.at("order");
        let mut open: std::collections::HashMap<String, (Journal, Option<String>)> = std::collections::HashMap::new();
        for step in case.at("steps").as_array().expect("steps") {
            let what = step.at("step");
            let result = if let Some(key) = what.text("open") {
                let (order, input) = (if what.has("order") { what.at("order") } else { base }, what.at("input"));
                let spend = input.text("spendRequestId").map(str::to_owned);
                let terms = Terms {
                    credential_type: input.text("credentialType").unwrap_or("card"),
                    test: input.at("test").as_bool() == Some(true),
                    intent: input.text("intent").unwrap_or("purchase"),
                    handle: if input.has("handle") { input.text("handle").unwrap_or("") } else { "handle-1" },
                    acp: input.yes("acp"),
                };
                Journal::open(Some(dir.path()), order, &terms).map(|journal| {
                    let value = json!({"idempotencyKey": journal.idempotency_key.clone(), "termsKey": journal.terms_key.clone(), "checkoutKey": journal.checkout_key.clone(), "dispatched": journal.dispatched(spend.as_deref())});
                    open.insert(key.to_owned(), (journal, spend));
                    value
                })
            } else if what.has("write") {
                let file = what.at("write").text("file").unwrap_or("");
                let file = if file == "@proof" {
                    bk_payments::util::digest(&json!([base.at("origin").clone(), base.at("checkoutId").clone()]))
                } else {
                    file.to_owned()
                };
                std::fs::write(dir.path().join("link-checkouts").join(file), what.at("write").text("text").unwrap_or(""))
                    .map(|()| Value::Null)
                    .map_err(Into::into)
            } else {
                let (journal, spend) = open.get(what.text("on").unwrap_or("")).expect("a journal that was opened");
                match what.text("claim") {
                    Some(id) => journal.claim(id).map(|()| Value::from(journal.dispatched(Some(id)))),
                    None => {
                        let asked = what.text("dispatched").filter(|id| !id.is_empty()).or(spend.as_deref());
                        Ok(Value::from(journal.dispatched(asked)))
                    }
                }
            };
            let got = outcome(result);
            for field in ["value", "error"] {
                if step.has(field) || got.has(field) {
                    assert!(
                        same(got.at(field), step.at(field)) && got.has(field) == step.has(field),
                        "{name}: {}\n got  {}\n want {}",
                        bk_base::js::stringify(what),
                        bk_base::js::stringify(&got),
                        bk_base::js::stringify(step)
                    );
                }
            }
            let mut files: Vec<String> = std::fs::read_dir(dir.path().join("link-checkouts"))
                .expect("the folder")
                .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
                .map(|file| {
                    let (prefix, rest) = file.strip_prefix("request-").map_or(("", file.as_str()), |rest| ("request-", rest));
                    if rest.len() == 64 && rest.bytes().all(|byte| byte.is_ascii_hexdigit()) { format!("{prefix}@") } else { file.clone() }
                })
                .collect();
            files.sort();
            assert_eq!(json!(files), step.at("files").clone(), "{name}: the files after {}", bk_base::js::stringify(what));
        }
    }
    for (index, dir) in [None, Some(std::path::Path::new(""))].into_iter().enumerate() {
        let want = &cases.at("missing")[index];
        let order = json!({"origin": "https://shoes.example", "checkoutId": "co_123"});
        let terms = Terms { credential_type: "card", test: false, intent: "purchase", handle: "handle-1", acp: false };
        let got = outcome(Journal::open(dir.filter(|path| !path.as_os_str().is_empty()), &order, &terms).map(|_| Value::Null));
        assert_eq!(got.at("error"), want.at("error"));
    }
}
