//! The shop ledger (`shop-ledger.mjs`): what the JavaScript answered for the same steps.

mod common;

use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_payments::ledger::{ShopLedger, money, period_start, shop_host};
use common::{arg, golden, outcome, replay, same};

#[test]
fn the_periods_start_where_the_javascript_says() {
    let cases = golden("ledger");
    replay(cases.at("periods"), "periods", |case| {
        period_start(case.at("period").as_str().filter(|_| case.at("period").at("@").is_null()).unwrap_or(""), case.whole("now").unwrap_or(0)).map(Value::from)
    });
    for case in cases.at("moneyCases").as_array().expect("a list") {
        let amount = case.at("amount");
        let amount = if amount.at("@").as_str() == Some("nan") || amount.at("@").as_str() == Some("undefined") { Value::Null } else { amount.clone() };
        assert_eq!(money(&amount), case.at("value").as_bool().unwrap_or(false), "{amount}");
    }
    for case in cases.at("hosts").as_array().expect("a list") {
        assert_eq!(shop_host(&arg(case.at("shop"))), case.at("value").as_bool().unwrap_or(false), "{}", case.at("shop"));
    }
}

#[test]
fn the_ledger_answers_step_by_step_as_the_javascript_does() {
    let cases = golden("ledger");
    for scenario in cases.at("scenarios").as_array().expect("a list") {
        let dir = tempfile::tempdir().expect("a folder");
        let name = scenario.text("name").unwrap_or("");
        let now = Arc::new(AtomicI64::new(bk_base::time::parse(scenario.text("start").unwrap_or("")).expect("a time")));
        let clock = now.clone();
        let ledger = ShopLedger::open(dir.path(), Arc::new(move || clock.load(Ordering::SeqCst))).expect("opened");
        for grant in scenario.list("grants") {
            ledger.save_grant(grant).expect("kept");
        }
        let mut names: Vec<String> = Vec::new();
        let mut tag = |id: &str, names: &mut Vec<String>| -> String {
            let at = names.iter().position(|known| known == id).unwrap_or_else(|| {
                names.push(id.to_owned());
                names.len() - 1
            });
            format!("#{}", at + 1)
        };
        let id_of = |label: &str, names: &[String]| {
            names.get(label.trim_start_matches('#').parse::<usize>().unwrap_or(0).saturating_sub(1)).cloned().unwrap_or_default()
        };
        let tagged = |mut row: Value, names: &mut Vec<String>, tag: &mut dyn FnMut(&str, &mut Vec<String>) -> String| {
            let label = tag(row.text("id").unwrap_or(""), names);
            row.put("id", label);
            row
        };
        for step in scenario.list("trace") {
            let what = step.at("step").as_array().expect("a step");
            let op = what[0].as_str().unwrap_or("");
            let text = |at: usize| what.get(at).and_then(Value::as_str);
            let result: Result<Value> = match op {
                "clock" => {
                    now.fetch_add(what[1].as_i64().unwrap_or(0), Ordering::SeqCst);
                    Ok(Value::from(now.load(Ordering::SeqCst)))
                }
                "reserve" => ledger.reserve(&what[1], text(2)).map(|id| Value::from(tag(&id, &mut names))),
                "finish" => ledger.finish(&id_of(text(1).unwrap_or(""), &names), text(2).unwrap_or(""), text(3)).map(|()| Value::Null),
                "abandon" => ledger.abandon_before_dispatch(&id_of(text(1).unwrap_or(""), &names)).map(|()| Value::Null),
                "checked" => ledger.checked(&id_of(text(1).unwrap_or(""), &names)).map(|()| Value::Null),
                "get" => ledger.get(&id_of(text(1).unwrap_or(""), &names)).map(|row| row.map_or(Value::Null, |row| tagged(row, &mut names, &mut tag))),
                "balance" => ledger.balance(&what[1]),
                "due" => ledger.due().map(|rows| Value::Array(rows.into_iter().map(|row| tagged(row, &mut names, &mut tag)).collect())),
                "list" => ledger.list().map(|rows| Value::Array(rows.into_iter().map(|row| tagged(row, &mut names, &mut tag)).collect())),
                "grants" => ledger.grants().map(Value::Array),
                "forget" => ledger.forget(text(1).unwrap_or("")).map(|()| Value::Null),
                "clear" => ledger.clear_grants().map(|()| Value::Null),
                other => Err(Error::new(format!("unknown step {other}"))),
            };
            let got = outcome(result);
            let want = if step.has("error") { json!({"error": step.at("error").clone()}) } else { json!({"value": step.at("value").clone()}) };
            assert!(
                same(&got, &want),
                "{name}: {}\n got  {}\n want {}",
                bk_base::js::stringify(step.at("step")),
                bk_base::js::stringify(&got),
                bk_base::js::stringify(&want)
            );
        }
    }
}

#[test]
fn two_hosts_on_one_file_share_what_is_reserved() {
    let dir = tempfile::tempdir().expect("a folder");
    let now = Arc::new(AtomicI64::new(1_793_577_599_000));
    let (a, b) = (now.clone(), now.clone());
    let first = ShopLedger::open(dir.path(), Arc::new(move || a.load(Ordering::SeqCst))).expect("opened");
    let second = ShopLedger::open(dir.path(), Arc::new(move || b.load(Ordering::SeqCst))).expect("opened");
    let grant = json!({"id": "coffee", "shop": "tea.myshopify.com", "currency": "USD", "limit": 5000, "perOrder": 3000, "period": "week", "active": true});
    first.save_grant(&grant).expect("kept");
    let row = json!({"checkout": "a", "owner": "owner", "shop": "tea.myshopify.com", "currency": "USD", "amount": 2600});
    first.reserve(&row, Some("coffee")).expect("reserved");
    let mut other = row.clone();
    other.put("checkout", "b");
    assert_eq!(second.reserve(&other, Some("coffee")).expect_err("refused").message(), "This purchase needs individual review.");
    assert_eq!(second.reserve(&row, None).expect_err("refused").message(), "Already attempted. Check the existing order in Wallet.");
}
