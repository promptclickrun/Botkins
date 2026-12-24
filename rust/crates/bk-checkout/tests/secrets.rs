//! A card number, a security code and a token never reach an answer, an error, a log line or the bot: not when a fill works, not when it is
//! refused for any reason, and not in what the browser tells about a tab that holds them. Every value here is made up and easy to find.

mod common;

use bk_base::{Json, json};
use common::*;

const NUMBER: &str = "4929000000009999";
const SECURITY_CODE: &str = "7371";
const TOKEN: &str = "lpt_made_up_5f1c9a";

fn card() -> bk_base::Value {
    json!({"number": NUMBER, "expMonth": 3, "expYear": 2032, "cvc": SECURITY_CODE, "cardholderName": "Test Holder"})
}

fn clean(what: &str, said: &impl std::fmt::Display) {
    let text = said.to_string();
    for secret in [NUMBER, SECURITY_CODE, TOKEN, "Test Holder", &NUMBER[NUMBER.len() - 8..]] {
        assert!(!text.contains(secret), "{what}: {secret} is in {text}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_answer_or_error_of_a_card_fill_or_of_the_browser_afterwards_holds_the_card() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>")).await else { return };
    let args = page.args();
    let review = page.review(json!({})).await;
    let request = page.reviewed(&args, &review);
    clean("review", &review);

    // Every way a fill is refused or fails before a write.
    let bad_terms = [
        ("no approval", with(&args, json!({"card": card()}))),
        ("another amount", with(&request, json!({"card": card(), "expectedAmount": 1235}))),
        ("another currency", with(&request, json!({"card": card(), "currency": "eur"}))),
        ("another origin", with(&request, json!({"card": card(), "origin": "http://127.0.0.1:1"}))),
        ("another tab", with(&request, json!({"card": card(), "tabId": 999}))),
        ("no card", with(&request, json!({}))),
        ("a month that is not one", with(&request, json!({"card": {"number": NUMBER, "expMonth": 13, "expYear": 2032, "cvc": SECURITY_CODE}}))),
        ("a number that is not one", with(&request, json!({"card": {"number": "49290000x0009999", "expMonth": 3, "expYear": 2032, "cvc": SECURITY_CODE}}))),
        ("an order that changed", with(&request, json!({"card": card(), "expectedOrder": {"checkoutId": "other"}}))),
        ("a token for a card", with(&request, json!({"token": TOKEN, "merchantAccountId": "acct_fixture"}))),
    ];
    for (what, payload) in bad_terms {
        match page.card(&payload).await {
            Ok(answer) => clean(what, &answer),
            Err(error) => clean(what, &format!("{} {:?}", error.message(), error.code())),
        }
        assert_eq!(page.observe("[inputs, clicks]").await, json!([0, 0]), "{what}: nothing was written");
    }
    // A token is a secret too, for a Link checkout that was not reviewed.
    let link = with(&args, json!({"credentialType": "link_pay_token", "token": TOKEN, "merchantAccountId": "acct_fixture"}));
    match page.token(&link).await {
        Ok(answer) => clean("token without a review", &answer),
        Err(error) => clean("token without a review", &format!("{} {:?}", error.message(), error.code())),
    }

    // The fill that works, and everything the browser answers while the card is in the page.
    // (A refused fill spends the review it was given, so the person reviews again.)
    let request = page.reviewed(&args, &page.review(json!({})).await);
    let done = page.card(&with(&request, json!({"card": card(), "submit": false}))).await.expect("fills");
    assert_eq!(done.at("filled"), &json!(true));
    clean("the fill", &done);
    for (name, args) in [
        ("browser_tabs", json!({})),
        ("browser_snapshot", json!({"tabId": page.tab_id})),
        ("browser_screenshot", json!({"tabId": page.tab_id})),
        ("browser_eval", json!({"tabId": page.tab_id, "expression": "document.querySelector('input').value"})),
        ("browser_cdp", json!({"tabId": page.tab_id, "method": "Runtime.evaluate", "params": {"expression": "1"}})),
    ] {
        match page.call(name, args).await {
            Ok(answer) => clean(name, &answer),
            Err(error) => clean(name, &error.message()),
        }
    }
    let again = page.card(&with(&request, json!({"card": card(), "submit": true}))).await;
    match again {
        Ok(answer) => clean("a second fill", &answer),
        Err(error) => clean("a second fill", &format!("{} {:?}", error.message(), error.code())),
    }
    assert_eq!(page.observe("clicks").await, json!(0), "nothing was clicked");
    page.close().await;
}
