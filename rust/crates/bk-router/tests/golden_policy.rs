//! The policy tables and the pool, checked against what the JavaScript says (tests/golden/policy.json).

mod common;

use bk_base::{Json, Value, json};
use bk_router::{
    policy::{self, Unread},
    pool,
};
use common::{Answer, replay, value};

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn refused<T>(done: bk_base::Result<T>, show: impl FnOnce(T) -> Value) -> Answer {
    done.map(|ok| Some(show(ok))).map_err(|error| error.message().to_owned())
}

fn strings(list: Vec<String>) -> Value {
    Value::Array(list.into_iter().map(Value::String).collect())
}

/// A source of policy files: `{ level: text }`, a level left out is a missing file.
fn load(files: &Value) -> Value {
    let mut log = Vec::new();
    let tables = policy::load_policies(
        |level| format!("/p/{level}.json"),
        |level| files.text(level).map(str::to_owned).ok_or(Unread::Missing),
        // The words of a parse error are the engine's own, so only the fact is compared.
        &mut |line| {
            log.push(Value::String(
                regex::Regex::new(r"doesn't parse \(.*\); using").map_or(line.clone(), |re| re.replace(&line, "doesn't parse; using").into_owned()),
            ))
        },
    );
    json!({"tables": tables, "log": log})
}

#[test]
fn policy_and_pool_match_the_javascript() {
    let steps = replay("policy", |step| {
        let arg = |at: usize| value(step.args.get(at).unwrap_or(&Value::Null));
        let (a, b) = (arg(0), arg(1));
        match step.call {
            "levels" => some(policy::levels().clone()),
            "builtin" => some(policy::builtin(a.as_str().unwrap_or_default())),
            "validate" => some(strings(policy::validate_policy(&a, b.as_str().unwrap_or_default()))),
            "keep" => some(policy::keep_of(&a)),
            "leg" => some(policy::leg_budget(&a, b.as_str().unwrap_or_default())),
            "depth" => some(policy::workflow_depth_of(&a).into()),
            "load" => some(load(&a)),
            "isRouter" => some(pool::is_router_choice(&a).into()),
            "levelOf" => some(pool::level_of(&a).into()),
            // A level left out is the balanced one.
            "choice" => {
                refused(pool::router_choice(if step.args.first().is_some_and(common::undefined) { "balanced" } else { a.as_str().unwrap_or("") }), |choice| {
                    choice
                })
            }
            "poolKey" => some(pool::pool_key(&a).into()),
            "roles" => some(strings(pool::entry_roles(&a))),
            "hasRole" => some(pool::has_role(&a, b.as_str().unwrap_or_default()).into()),
            "top" => Ok(pool::top_tier(&a).map(Value::from)),
            "normalize" => refused(pool::normalize_roles(&a), |roles| roles.map_or(Value::Null, strings)),
            "withRoles" => {
                let roles: Vec<String> = b.as_array().unwrap_or(&Vec::new()).iter().filter_map(|role| role.as_str().map(str::to_owned)).collect();
                some(pool::with_roles(&a, &roles))
            }
            "infer" => some(pool::infer_tier(&a).into()),
            "field" => refused(pool::router_field(&a), |field| field),
            "ready" => some(pool::router_ready(&a).into()),
            "policyField" => some(pool::policy_field(&a).unwrap_or(Value::Null)),
            "child" => some(pool::child_policy(&a).unwrap_or(Value::Null)),
            "domain" => some(pool::task_domain(&a).into()),
            "family" => some(pool::model_family(&a).into()),
            other => panic!("no call {other}"),
        }
    });
    assert!(steps > 250, "{steps} steps");
}
