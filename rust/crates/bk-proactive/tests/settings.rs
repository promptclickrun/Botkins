//! Replays what the settings and the words of the Proactive agent answered.

mod common;

use bk_base::{Value, json};
use bk_proactive::{settings::*, words::*};
use common::{arg, replay, text};

fn nul(value: &Value) -> Option<&Value> {
    (!value.is_null()).then_some(value)
}

fn pair(value: (Value, Value)) -> Value {
    json!({"settings": value.0, "state": value.1})
}

#[test]
fn settings_do_what_javascript_did() {
    replay("settings", |case| {
        let a = &case.a;
        let null = Value::Null;
        match case.f.as_str() {
            "proactiveField" => Some(proactive_field(arg(a, 0), nul(arg(a, 1)).unwrap_or(&default_proactive())).map_err(|e| e.message().to_owned())),
            "botProactiveField" => Some(bot_proactive_field(arg(a, 0), nul(arg(a, 1)).unwrap_or(&default_bot_proactive())).map_err(|e| e.message().to_owned())),
            "peopleField" => Some(people_field(arg(a, 0), nul(arg(a, 1)).unwrap_or(&json!({}))).map_err(|e| e.message().to_owned())),
            "migrateProactive" => {
                let _ = null;
                Some(Ok(pair(migrate_proactive(arg(a, 0), arg(a, 1)))))
            }
            _ => None,
        }
    });
}

#[test]
fn words_do_what_javascript_did() {
    replay("words", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "WIZARD.title" => Some(Ok(wizard_title(text(a, 0), text(a, 1)).map_or(Value::Null, Into::into))),
            "WIZARD.note" => Some(Ok(wizard_note(text(a, 0)).map_or(Value::Null, Into::into))),
            "TRACE_REASON" => Some(Ok(trace_reason(text(a, 0)).map_or(Value::Null, Into::into))),
            "TRACE_OUTCOME" => Some(Ok(trace_outcome(text(a, 0)).map_or(Value::Null, Into::into))),
            "TRACE_FILTER_REASON" => Some(Ok(trace_filter_reason(text(a, 0)).map_or(Value::Null, Into::into))),
            "constants" => Some(Ok(json!({
                "WIZARD": {"rules": WIZARD_RULES, "rulesPlaceholder": WIZARD_RULES_PLACEHOLDER, "lookAround": WIZARD_LOOK_AROUND, "lookAroundNote": WIZARD_LOOK_AROUND_NOTE,
                    "every": WIZARD_EVERY, "cap": WIZARD_CAP, "setUp": WIZARD_SET_UP, "next": WIZARD_NEXT, "back": WIZARD_BACK, "finish": WIZARD_FINISH,
                    "needsOne": WIZARD_NEEDS_ONE, "waiting": WIZARD_WAITING},
                "ALERT": {"take": ALERT_TAKE, "later": ALERT_LATER, "taken": ALERT_TAKEN, "held": ALERT_HELD, "why": ALERT_WHY, "whyHide": ALERT_WHY_HIDE, "whyEmpty": ALERT_WHY_EMPTY},
                "PREFERENCES_TITLE": PREFERENCES_TITLE, "PREFERENCES_HELP": PREFERENCES_HELP,
            }))),
            "wizardPeople" => Some(Ok(wizard_people(arg(a, 0), text(a, 1), arg(a, 2), text(a, 3)))),
            "wizardStart" => Some(Ok(wizard_start(arg(a, 0), arg(a, 1), arg(a, 2)))),
            "wizardReady" => Some(Ok(wizard_ready(arg(a, 0)).into())),
            "wizardPatch" => Some(Ok(wizard_patch(arg(a, 0), arg(a, 1), arg(a, 2)))),
            "proactiveStanding" => Some(Ok(proactive_standing(arg(a, 0), arg(a, 1), text(a, 2)).into())),
            "personLine" => Some(Ok(person_line(arg(a, 0)).into())),
            _ => None,
        }
    });
}
