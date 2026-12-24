//! Replays what `payment-review.mjs` answered (`tests/golden/review.json`).

mod common;

use bk_base::{Json, Value};
use bk_payments::review::{Approval, WalletReview, missing_wallet_field, payment_approval_messages, wallet_review};
use common::{golden, replay};

#[test]
fn the_card_says_what_will_be_paid_and_to_whom() {
    let cases = golden("review");
    replay(cases.at("cards"), "cards", |case| {
        let input = case.at("input");
        let order = input.get("order").filter(|order| !order.is_null());
        let card = Approval {
            surface_id: input.text("surfaceId").unwrap_or(""),
            order,
            amount: input.whole("amount").unwrap_or(0),
            currency: input.text("currency").unwrap_or(""),
            merchant: input.text("merchant").unwrap_or(""),
            funding_source: input.get("fundingSource").filter(|source| !source.is_null()),
            intent: input.text("intent").unwrap_or(""),
            test: input.yes("test"),
            status: input.text("status").unwrap_or(""),
            note: input.text("note"),
            is_update: input.yes("isUpdate"),
            can_review: input.yes("canReview"),
            can_cancel: input.yes("canCancel"),
            order_id: input.text("orderId"),
            acp: input.yes("acp"),
            local_card: input.yes("localCard"),
            plan: input.get("plan"),
        };
        Ok(Value::Array(payment_approval_messages(&card)))
    });
}

#[test]
fn a_card_that_lacks_what_a_store_asks_for_is_not_offered() {
    let cases = golden("review");
    replay(cases.at("missing"), "missing", |case| {
        let required = case.at("required").as_array().map(|list| list.iter().filter_map(Value::as_str).collect::<Vec<_>>()).unwrap_or_default();
        let card = case.at("card");
        Ok(missing_wallet_field(&required, card.text("cvc"), card.text("cardholderName"), card.text("postalCode")).map(Value::from).unwrap_or(Value::Null))
    });
}

#[test]
fn the_wallet_review_lists_cards_and_marks_those_that_look_alike() {
    let cases = golden("review");
    replay(cases.at("walletCases"), "wallet", |case| {
        let args = case.at("args");
        let required = args.at("requiredCardFields").as_array().map(|list| list.iter().filter_map(Value::as_str).collect::<Vec<_>>()).unwrap_or_default();
        let from = WalletReview {
            bot: args.at("bot").text("name").unwrap_or(""),
            order: args.at("order"),
            currency: args.text("currency").unwrap_or(""),
            amount: args.whole("amount").unwrap_or(0),
            required_card_fields: &required,
            plan: args.get("plan"),
            wallet_target: args.get("walletTarget"),
        };
        Ok(wallet_review(&from, case.at("review"), case.at("cards").as_array().map(Vec::as_slice).unwrap_or_default()))
    });
}
