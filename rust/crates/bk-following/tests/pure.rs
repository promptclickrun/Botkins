//! The schemas and rules of the contract, the policy and the matters, against what the JavaScript answered.

mod common;

use bk_base::{Json, Value, json::json};
use bk_following::{
    contract::{self, Commit, Context, Plan},
    follow_up, policy,
    schema::Schema,
};
use common::{Case, replay};

fn context(case: &Case, at: usize) -> Context {
    Context::from_value(case.a.get(at).unwrap_or(&Value::Null))
}

fn arg(case: &Case, at: usize) -> &Value {
    case.a.get(at).unwrap_or(&Value::Null)
}

fn text(case: &Case, at: usize) -> &str {
    arg(case, at).as_str().unwrap_or_default()
}

fn parsed(schema: &Schema, value: &Value) -> Result<Value, String> {
    schema.parse(value).map_err(|issues| issues.message())
}

fn plan(plan: Plan) -> Value {
    match plan {
        Plan::Commit(c) => {
            json!({"kind": "commit", "hostId": c.host_id, "idempotencyKey": c.idempotency_key, "fingerprint": c.fingerprint, "revision": c.revision})
        }
        Plan::Return(result) => json!({"kind": "return", "result": result}),
    }
}

fn writer(value: &Value) -> Option<(Context, i64)> {
    value.is_object().then(|| (Context::from_value(value), value.whole("expectedRevision").unwrap_or_default()))
}

fn answer(case: &Case) -> Option<Result<Value, String>> {
    let a = |at| arg(case, at);
    let message = |error: bk_base::Error| error.message().to_owned();
    if let Some(name) = case.f.strip_prefix("parse:") {
        let schema = match name {
            "id" => &*contract::ID,
            "compact" => &*contract::COMPACT,
            "time" => &*contract::TIME,
            "revision" => &*contract::REVISION,
            "policyRecord" => &*contract::POLICY_RECORD,
            "followingRow" => &*contract::FOLLOWING_ROW,
            "linkPart" => &*contract::LINK_PART,
            "learningReceipt" => &*contract::LEARNING_RECEIPT,
            "query" => &*contract::QUERY,
            "resolutionRecord" => &*contract::RESOLUTION_RECORD,
            "matterEvent" => &*contract::MATTER_EVENT,
            "readResult" => &*contract::READ_RESULT,
            "command" => &*contract::COMMAND,
            "mutationResult" => &*contract::MUTATION_RESULT,
            "journalEntry" => &*contract::JOURNAL_ENTRY,
            "privateMatter" => &*follow_up::PRIVATE_MATTER,
            "operationalMatter" => &*follow_up::OPERATIONAL_MATTER,
            "delivered" => &*follow_up::DELIVERED,
            "compactRecord" => &*follow_up::COMPACT_RECORD,
            "watches" => &*follow_up::WATCHES,
            _ => return None,
        };
        return Some(parsed(schema, a(0)));
    }
    Some(match case.f.as_str() {
        "access" => Ok(json!(contract::access(&context(case, 0), a(1)))),
        "authorized" => Ok(json!(contract::authorized(&context(case, 0), text(case, 1), a(2).as_str()))),
        "authorizedWork" => Ok(json!(contract::authorized_work(&context(case, 0), text(case, 1), text(case, 2)))),
        "matchesRead" => Ok(json!(contract::matches_read(&context(case, 0), a(1), a(2)))),
        "legacyEdit" => Ok(json!(contract::legacy_edit(text(case, 0), a(1)))),
        "preflight" => {
            let prior = (!a(4).as_bool().unwrap_or(false)).then(|| a(3));
            Ok(plan(contract::preflight(&context(case, 0), a(1), a(2), prior)))
        }
        "applied" => {
            let given = a(0);
            let commit = Commit {
                host_id: given.text("hostId").unwrap_or_default().into(),
                idempotency_key: given.text("idempotencyKey").unwrap_or_default().into(),
                fingerprint: given.text("fingerprint").unwrap_or_default().into(),
                revision: given.whole("revision").unwrap_or_default(),
            };
            contract::applied(&commit, text(case, 1)).map_err(|issues| issues.message())
        }
        "initialPolicy" => policy::initial_policy(text(case, 0), a(1)).map_err(message),
        "setupDue" => Ok(json!(policy::setup_due(a(0), &context(case, 1), text(case, 2), text(case, 3)))),
        "legacyProjection" => Ok(policy::legacy_projection(a(0), a(1))),
        "effective" => Ok(policy::effective(a(0), a(1))),
        "visibility" => Ok(json!(policy::visibility(a(0), text(case, 1)))),
        "reviewTicket" => Ok(policy::review_ticket(&context(case, 0), a(1), a(2)).unwrap_or(Value::Null)),
        "canCommit" => Ok(json!(policy::can_commit(&context(case, 0), a(1), a(2), a(3)))),
        "policyAfter" => policy::policy_after(a(0), a(1), &context(case, 2)).map_err(message),
        "canUndo" => Ok(json!(policy::can_undo(&context(case, 0), a(1), a(2), a(3)))),
        "recoveryFor" => Ok(policy::recovery_for(&context(case, 0), a(1), a(2)).unwrap_or(Value::Null)),
        "matterKey" => Ok(json!(follow_up::matter_key(a(0)))),
        "deliveryKey" => Ok(json!(follow_up::delivery_key(a(0)))),
        "followUpSubject" => Ok(json!(follow_up::follow_up_subject(text(case, 0)))),
        "due" => follow_up::due(a(0).as_array().map_or(&[], Vec::as_slice), a(1).as_i64().unwrap_or_default()).map(Value::Array).map_err(message),
        "followingRows" => follow_up::following_rows(a(0).as_array().map_or(&[], Vec::as_slice), &context(case, 1)).map(Value::Array).map_err(message),
        "editMatter" => follow_up::edit_matter(a(0), a(1), &context(case, 2)).map_err(message),
        "afterCheck" => follow_up::after_check(a(0), a(1), a(2)).map_err(message),
        "resolveDelivery" => {
            let w = writer(a(3));
            follow_up::resolve_delivery(a(0), a(1), a(2), w.as_ref().map(|(ctx, revision)| (ctx, *revision))).map_err(message)
        }
        "recommendationContext" => follow_up::recommendation_context(
            &context(case, 0),
            text(case, 1),
            a(2).as_array().map_or(&[], Vec::as_slice),
            a(3).as_array().map_or(&[], Vec::as_slice),
            a(4),
            a(5).as_str(),
        )
        .map_err(message),
        _ => return None,
    })
}

#[test]
fn the_contract_the_policy_and_the_matters_answer_what_the_javascript_answered() {
    let count = replay("pure", answer);
    assert!(count > 400, "{count} cases");
}
