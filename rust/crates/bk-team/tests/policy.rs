//! device-policy.mjs and notify-targets.mjs against what the JavaScript answers.

mod common;

use std::collections::HashSet;

use bk_base::{Map, Value, json};
use bk_team::{
    device_policy as policy,
    notify_targets::{self as notify, Context, Push},
    proactive_rules as proactive,
};
use common::{Answer, check, load};

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn text(value: Option<&Value>) -> &str {
    value.and_then(Value::as_str).unwrap_or("\u{0}")
}

fn decision(value: Option<&Value>) -> policy::Decision {
    let level = match value.and_then(|value| value.get("level")).and_then(Value::as_str) {
        Some("read") => "read",
        Some("interact") => "interact",
        _ => "off",
    };
    policy::Decision { level, ask: value.and_then(|value| value.get("ask")).and_then(Value::as_bool).unwrap_or(false) }
}

fn capability_lists(args: &[Value]) -> Vec<Option<&Value>> {
    args.iter().skip(1).map(Some).collect()
}

fn source_rules() -> Value {
    let mut out = Map::new();
    for rule in policy::SOURCE_RULES {
        // Fields in name order: the golden writes them sorted, as the JavaScript's own order differs by source.
        let mut entry = Map::new();
        if rule.ask_only {
            entry.insert("askOnly".into(), true.into());
        }
        if let Some(capability) = rule.capability {
            entry.insert("capability".into(), capability.into());
        }
        if let Some(consent) = rule.final_consent {
            entry.insert("finalConsent".into(), consent.into());
        }
        entry.insert("levels".into(), rule.levels.to_vec().into());
        if rule.session {
            entry.insert("session".into(), true.into());
        }
        out.insert(rule.name.into(), Value::Object(entry));
    }
    Value::Object(out)
}

/// Builds the notify context a golden describes, and runs `then` with it.
fn with_context<T>(value: Option<&Value>, then: impl FnOnce(&Context) -> T) -> T {
    let value = value.cloned().unwrap_or(Value::Null);
    let push = value.get("push").cloned().unwrap_or(Value::Null);
    let set: HashSet<String> = push
        .get("set")
        .or_else(|| push.get("fn"))
        .and_then(Value::as_array)
        .map(|ids| ids.iter().filter_map(|id| id.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    let ask = |id: &str| set.contains(id);
    let map = push.get("map");
    let wanted = if let Some(map) = map {
        Push::Map(map)
    } else if push.get("set").is_some() {
        Push::Set(&set)
    } else if push.get("fn").is_some() {
        Push::Ask(&ask)
    } else {
        Push::Off
    };
    let context = Context {
        team: value.get("team"),
        devices: value.get("devices"),
        bot_id: value.get("botId"),
        host: value.get("host"),
        push_enabled: wanted,
        profiles: value.get("profiles"),
        owner_name: value.get("ownerName"),
        host_headless: value.get("hostHeadless").is_some_and(|flag| flag.as_bool().unwrap_or(false)),
    };
    then(&context)
}

fn flag(options: Option<&Value>, key: &str) -> bool {
    options.and_then(|options| options.get(key)).is_some_and(|value| value.as_bool().unwrap_or(false))
}

fn run(name: &str, a: &[Value]) -> Answer {
    let arg = |index: usize| a.get(index);
    match name {
        "sourceRules" => some(source_rules()),
        "sourceAvailable" => some(policy::source_available(text(arg(0)), &capability_lists(a)).into()),
        "choicesOf" => some(policy::choices_of(text(arg(0))).into()),
        "decisionOf" => some(policy::decision_of(text(arg(0)), arg(1).and_then(Value::as_str)).to_value()),
        "meet" => some(policy::meet(decision(arg(0)), decision(arg(1))).to_value()),
        "allowsLevel" => some(policy::allows_level(&decision(arg(0)), text(arg(1))).into()),
        "widens" => some(policy::widens(&decision(arg(0)), &decision(arg(1))).into()),
        "cleanPolicy" => some(policy::clean_policy(arg(0), flag(arg(1), "hosted"))),
        "migrateSources" => some(policy::migrate_sources(arg(0))),
        "resolve" => some(policy::resolve(arg(0), text(arg(1)), &policy::Who::of(arg(2))).to_value()),
        "reachOf" => some(Value::Object(policy::reach_of(arg(0)))),
        "legacySources" => {
            let listed: Vec<String> = arg(1)
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(|source| source.as_str().map(str::to_owned)).collect())
                .unwrap_or_else(|| policy::LEGACY_SOURCES.iter().map(|source| (*source).to_owned()).collect());
            let listed: Vec<&str> = listed.iter().map(String::as_str).collect();
            some(Value::Object(policy::legacy_sources(arg(0), &listed)))
        }
        "hostPolicy" => some(policy::host_policy(arg(0), arg(1))),
        "canonical" => some(policy::canonical(arg(0)).into()),
        "actionDigest" => some(policy::action_digest(arg(0).unwrap_or(&Value::Null)).into()),
        "sessionScope" => some(policy::session_scope(arg(0).unwrap_or(&Value::Null)).into()),
        "grantCovers" => {
            let wants = arg(1).cloned().unwrap_or(Value::Null);
            some(policy::grant_covers(arg(0), wants.get("digest").and_then(Value::as_str), wants.get("scope").and_then(Value::as_str)).into())
        }
        "memberSeesBot" => some(notify::member_sees_bot(arg(0), arg(1), arg(2)).into()),
        "isEligiblePerson" => some(notify::is_eligible_person(arg(0), arg(1), arg(2)).into()),
        "isNotifiableDevice" => some(notify::is_notifiable_device(arg(0)).into()),
        "ownerOfDevice" => some(notify::owner_of_device(arg(0)).into()),
        "discoverNotifyTargets" => some(with_context(arg(0), |context| notify::people_value(&notify::discover_notify_targets(context, arg(1))))),
        "validateNotifyTargets" => with_context(arg(1), |context| {
            let options = arg(2);
            let actor = options.and_then(|options| options.get("actor"));
            notify::validate_notify_targets(arg(0), context, flag(options, "resolveNames"), actor)
                .map(|found| Some(found.to_value()))
                .map_err(|error| error.to_string())
        }),
        "normalizeRunNotifyTargets" => with_context(arg(1), |context| {
            let options = arg(2);
            let resolve_names = options.and_then(|options| options.get("resolveNames")).is_none_or(|value| value.as_bool().unwrap_or(false));
            notify::normalize_run_notify_targets(arg(0), context, resolve_names, options.and_then(|options| options.get("actor")))
                .map(|found| Some(found.to_value()))
                .map_err(|error| error.to_string())
        }),
        "expandExplicitTargets" => with_context(arg(1), |context| {
            let reach = notify::expand_explicit_targets(arg(0), context);
            some(json!({ "host": reach.host, "deviceIds": reach.device_ids }))
        }),
        "resolveRoutineTargets" => with_context(arg(3), |context| some(notify::resolve_routine_targets(arg(0), arg(1), arg(2), context).to_value())),
        "countRemovedTargets" => with_context(arg(1), |context| some(Value::from(notify::count_removed_targets(arg(0), context) as u64))),
        "summarizeNotifyTargets" => with_context(arg(1), |context| {
            let extras = arg(1).cloned().unwrap_or(Value::Null);
            some(notify::summarize_notify_targets(arg(0), context, extras.get("actor"), extras.get("notify")).into())
        }),
        "normalizeRecordTypes" => proactive::normalize_record_types(arg(0)).map(|found| found.map(Value::from)).map_err(|error| error.to_string()),
        "activeHoursField" => proactive::active_hours_field(arg(0)).map(Some).map_err(|error| error.to_string()),
        "proactiveSees" => some(proactive::proactive_sees(arg(0), arg(1), arg(2)).into()),
        "proactiveManages" => some(proactive::proactive_manages(arg(0), arg(1), arg(2)).into()),
        "proactiveChats" => some(proactive::proactive_chats(arg(0), arg(1)).into()),
        "proactiveEligible" => some(proactive::proactive_eligible(arg(0), arg(1), arg(2))),
        "proactivePatch" => {
            let asked = arg(0).cloned().unwrap_or(Value::Null);
            let asked = proactive::Asked {
                patch: asked.get("patch"),
                start: asked.get("start"),
                by: asked.get("by"),
                team: asked.get("team"),
                bot_id: asked.get("botId"),
            };
            proactive::proactive_patch(&asked).map(|change| Some(json!({ "set": change.set, "cleared": change.cleared }))).map_err(|error| error.to_string())
        }
        "proactiveStart" => some(proactive::proactive_start(arg(0), arg(1))),
        other => panic!("no function named {other}"),
    }
}

#[test]
fn policy_and_notify_goldens() {
    check(&load("policy.json"), run);
}
