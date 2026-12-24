//! The reference rules of the first-run and migration boundary, and of automatic work. Follows `improvement/policy.mjs`.
//!
//! The host does not run these yet (only its tests do), so they are pure: each takes what it needs and gives what the JavaScript gives.

use std::sync::LazyLock;

use bk_base::{
    Error, Json, Result, Value,
    json::{json, whole},
};

use crate::{
    contract::{COMMAND, Context, ID, LEARNING_RECEIPT, POLICY_RECORD, access, authorized, authorized_work},
    schema::{Schema, boolean, field, list, literal, optional, plain, strict},
};

fn refuse(message: &str) -> Error {
    Error::new(message)
}

/// How the host began: fresh, or upgraded from a version that had settings and bots.
static ORIGIN: LazyLock<Schema> = LazyLock::new(|| {
    crate::schema::tagged(
        "kind",
        vec![
            ("new", strict(vec![field("kind", literal("new"))])),
            (
                "upgrade",
                strict(vec![
                    field("kind", literal("upgrade")),
                    field("settings", plain(vec![optional("selfImprovement", boolean())])),
                    field(
                        "bots",
                        list(plain(vec![
                            field("id", ID.clone()),
                            optional("createdBy", ID.clone()),
                            optional("learning", plain(vec![optional("on", boolean())])),
                        ])),
                    ),
                ]),
            ),
        ],
    )
});

/// A host's first policy record, from how the host began. Only for state that has no v1 record yet (`initialPolicy`).
pub fn initial_policy(host_id: &str, input: &Value) -> Result<Value> {
    let source = ORIGIN.parse(input).map_err(|issues| refuse(&issues.message()))?;
    let upgrade = source.text("kind") == Some("upgrade");
    // The old defaults of "on" are kept without making up a Yes.
    let host_on = upgrade && source.at("settings").flag("selfImprovement") != Some(false);
    let mut opted_out: Vec<String> = if upgrade {
        source
            .list("bots")
            .iter()
            .filter(|bot| bot.text("createdBy").unwrap_or("owner") == "owner" && bot.at("learning").flag("on") == Some(false))
            .filter_map(|bot| bot.text("id").map(str::to_owned))
            .collect()
    } else {
        Vec::new()
    };
    opted_out.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let record = json!({"version": 1, "hostId": host_id, "person": "owner", "revision": 0, "consent": if upgrade { "legacy" } else { "new" },
        "hostOn": host_on, "showUpdates": false, "optedOut": opted_out});
    POLICY_RECORD.parse(&record).map_err(|issues| refuse(&issues.message()))
}

/// Whether the first-agent setup is asked now, for this bot (`setupDue`). `flow` is "first-agent" or "pair".
pub fn setup_due(policy: &Value, ctx: &Context, flow: &str, bot_id: &str) -> bool {
    flow == "first-agent"
        && policy.text("consent") == Some("new")
        && POLICY_RECORD.is(policy)
        && ctx.first_bot_id.as_deref().is_some_and(|first| !first.is_empty() && first == bot_id)
        && authorized(ctx, policy.text("hostId").unwrap_or_default(), Some(bot_id))
}

/// The old fields mirrored for rollback (`legacyProjection`): `{ selfImprovement, learning: { on, report } }`.
pub fn legacy_projection(policy: &Value, scope: &Value) -> Value {
    let valid = POLICY_RECORD.is(policy) && policy.at("hostId") == scope.at("hostId");
    let mine = valid && scope.text("person") == Some("owner") && scope.text("botId").is_some_and(|bot| ID.is(&Value::from(bot)));
    let bot = scope.text("botId").unwrap_or_default();
    let opted_out = policy.list("optedOut").iter().any(|id| id.as_str() == Some(bot));
    json!({"selfImprovement": valid && policy.yes("hostOn"), "learning": {"on": mine && !opted_out, "report": mine && policy.yes("showUpdates")}})
}

fn consent_answer(policy: &mut Value, answer: &str) {
    policy["consent"] = answer.into();
    policy["hostOn"] = (answer == "yes").into();
}

/// The policy after a command, one revision on (`policyAfter`).
pub fn policy_after(current: &Value, input: &Value, ctx: &Context) -> Result<Value> {
    let mut policy = POLICY_RECORD.parse(current).map_err(|issues| refuse(&issues.message()))?;
    if access(ctx, input) != "ok" || ctx.host_id.as_deref() != policy.text("hostId") {
        return Err(refuse("Owner access required"));
    }
    let op = COMMAND.parse(input).map_err(|issues| refuse(&issues.message()))?;
    if op.whole("expectedRevision") != policy.whole("revision") {
        return Err(refuse("Revision conflict"));
    }
    let kind = op.text("type").unwrap_or_default();
    match kind {
        "setup" => {
            if !setup_due(&policy, ctx, "first-agent", op.text("botId").unwrap_or_default()) {
                return Err(refuse("Setup unavailable"));
            }
            consent_answer(&mut policy, op.text("answer").unwrap_or_default());
        }
        "consent" => consent_answer(&mut policy, op.text("answer").unwrap_or_default()),
        "updates" => policy["showUpdates"] = op.at("showUpdates").clone(),
        "agent" => {
            let bot = op.text("botId").unwrap_or_default();
            let mut ids: Vec<String> = policy.texts("optedOut").into_iter().map(str::to_owned).collect();
            ids.retain(|id| id != bot);
            if op.yes("optedOut") {
                ids.push(bot.to_owned());
            }
            ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            ids.dedup();
            policy["optedOut"] = json!(ids);
        }
        _ => return Err(refuse("Not a policy mutation")),
    }
    policy["revision"] = Value::from(whole(policy.at("revision")).unwrap_or_default() + 1);
    POLICY_RECORD.parse(&policy).map_err(|issues| refuse(&issues.message()))
}

/// What automatic work may do for a scope (`effective`): `{ automatic, showUpdates }`.
pub fn effective(policy: &Value, scope: &Value) -> Value {
    let projected = legacy_projection(policy, scope);
    json!({"automatic": projected.yes("selfImprovement") && projected.at("learning").yes("on"), "showUpdates": projected.at("learning").yes("report")})
}

/// Whether a kind of update is shown or only kept in the history (`visibility`).
pub fn visibility(policy: &Value, kind: &str) -> &'static str {
    if matches!(kind, "decision" | "reminder" | "failed-work") || policy.yes("showUpdates") { "visible" } else { "history" }
}

/// The ticket of automatic work: taken when it is observed, and asked for again before it commits (`reviewTicket`).
pub fn review_ticket(ctx: &Context, policy: &Value, scope: &Value) -> Option<Value> {
    let (host, bot) = (scope.text("hostId")?, scope.text("botId")?);
    if !authorized_work(ctx, host, bot) || !effective(policy, scope).yes("automatic") {
        return None;
    }
    Some(json!({"version": 1, "hostId": scope.at("hostId"), "person": scope.at("person"), "botId": scope.at("botId"), "policyRevision": policy.at("revision")}))
}

/// Whether work with this ticket may still commit (`canCommit`).
pub fn can_commit(ctx: &Context, policy: &Value, scope: &Value, ticket: &Value) -> bool {
    let Some(now) = review_ticket(ctx, policy, scope) else { return false };
    ticket.is_object() && ["version", "hostId", "person", "botId", "policyRevision"].iter().all(|key| ticket.at(key) == now.at(key))
}

/// Whether an applied change may be undone now (`canUndo`).
pub fn can_undo(ctx: &Context, entry: &Value, input: &Value, current_revision: &Value) -> bool {
    let (Some(saved), Some(op)) = (LEARNING_RECEIPT.safe(entry), COMMAND.safe(input)) else { return false };
    op.text("type") == Some("undo")
        && access(ctx, input) == "ok"
        && authorized(ctx, saved.text("hostId").unwrap_or_default(), saved.text("botId"))
        && saved.text("status") == Some("applied")
        && saved.at("changeId") == op.at("changeId")
        && saved.whole("afterRevision").is_some()
        && saved.whole("afterRevision") == whole(current_revision)
        && op.whole("expectedRevision") == whole(current_revision)
}

/// The strategy a recovery receipt names, when this scope may use it (`recoveryFor`).
pub fn recovery_for(ctx: &Context, scope: &Value, entry: &Value) -> Option<Value> {
    let saved = LEARNING_RECEIPT.safe(entry)?;
    let ok = saved.text("kind") == Some("recovery")
        && saved.text("status") == Some("applied")
        && authorized_work(ctx, scope.text("hostId")?, scope.text("botId")?)
        && scope.at("hostId") == saved.at("hostId")
        && scope.at("person") == saved.at("person")
        && scope.at("botId") == saved.at("botId");
    ok.then(|| saved.at("strategy").clone())
}
