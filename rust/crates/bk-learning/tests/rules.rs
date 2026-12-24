//! Replays what the learning rules answered to many records and writes: who may change what, and what a write does.

mod common;

use bk_base::{Json, Value, json::json};
use bk_learning::{
    policy::{normalize_record, public_receipt, recovery_message, recovery_reason},
    rules::{Decision, canonical, decide, host_allows, last_change, normalize_fields, owner_bot, validate_change},
};
use common::{ok, replay, text};

#[test]
fn learning_rules_do_what_javascript_did() {
    replay("rules", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "hostAllows" => ok(host_allows(&a[0])),
            "lastChange" => ok(last_change(&a[0], text(a, 1))),
            "ownerBot" => ok(!a[0].is_null() && owner_bot(a[0].text("createdBy"))),
            "canonical" => ok(canonical(&a[0])),
            "validateChange" => Some(validate_change(&a[0]).map(|()| Value::Bool(true)).map_err(|error| error.message().to_owned())),
            "normalizeFields" => ok(normalize_fields((a[0].as_str() != Some("__absent")).then_some(&a[0])).map_or(Value::Null, Value::Object)),
            "decide" => {
                let bots = json!({"b1": true, "b2": false, "b3": true});
                let found = |id: &str| bots.get(id).and_then(Value::as_bool);
                Some(
                    decide(&a[0], &a[1], &found)
                        .map(|decision| match decision {
                            Decision::Retry { revision } => json!({"kind": "retry", "revision": revision}),
                            Decision::Answered => json!({"kind": "answered"}),
                            Decision::Conflict { fields } => json!({"kind": "conflict", "fields": fields}),
                            Decision::Noop => json!({"kind": "noop"}),
                            Decision::Apply { next, changes } => json!({"kind": "apply", "next": next, "changes": changes}),
                        })
                        .map_err(|error| error.message().to_owned()),
                )
            }
            "normalizeRecord" => ok(normalize_record(&a[0]).unwrap_or(Value::Null)),
            "recoveryReason" => ok(recovery_reason(&a[0])),
            "publicReceipt" => ok(public_receipt(&a[0])),
            "recoveryMessage" => ok(recovery_message(text(a, 0))),
            _ => None,
        }
    });
}
