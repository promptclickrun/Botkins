//! Replays what the text rules, the scoring and the closed vocabulary of lessons answered to many inputs.

mod common;

use bk_base::{Value, json::json};
use bk_learning::{
    classify,
    climber::max_changes_field,
    lessons::{fingerprint, guidance, matching_slots, preference, slot_for, valid_lesson},
    pattern_key,
    profile::proactive_rule,
    scoring::{Window, judge, own_target, scope_of, window_stats},
    scrub,
    text::{READ_OF_A_RUN, bot_written, cheap_model, display, error_class, fold, repair_label},
};
use bk_state::{Chat, Doc, Message, Run};
use common::{ok, replay, text};

fn chat(value: &Value) -> Option<Chat> {
    let mut map = value.as_object()?.clone();
    map.shift_remove("messages");
    Some(Chat::from_map(map))
}

fn window(value: &Value) -> Window {
    let number = |key: &str| value.get(key).and_then(Value::as_f64);
    Window {
        turns: number("turns").unwrap_or(0.0),
        friction: number("friction").unwrap_or(0.0) as usize,
        rate: number("rate"),
        watched: number("watched").map(|n| n as usize),
        watched_rate: number("watchedRate"),
    }
}

#[test]
fn text_scoring_and_lessons_do_what_javascript_did() {
    replay("text", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "fold" => ok(fold(text(a, 0))),
            "classify" => ok(classify(text(a, 0)).map_or(Value::Null, Value::from)),
            "preference" => ok(preference(text(a, 0)).map_or(Value::Null, |intent| json!({"code": intent.code, "explicit": intent.explicit}))),
            "repairLabel" => ok(repair_label(text(a, 0)).map_or(Value::Null, Value::from)),
            "proactiveRule" => ok(proactive_rule(text(a, 0))),
            "matchingSlots" => ok(matching_slots(text(a, 0))),
            "errorClass" => ok(error_class(&display(&a[0]))),
            "scrub" => ok(match &a[0] {
                Value::String(value) => Value::from(scrub(value)),
                other => other.clone(),
            }),
            "patternKey" => ok(pattern_key(&a[0])),
            "slotFor" => ok(slot_for(text(a, 0)).map_or(Value::Null, Value::from)),
            "guidance" => ok(guidance(text(a, 0)).map_or(Value::Null, Value::from)),
            "validLesson" => ok(valid_lesson(&a[0], a[1].as_str())),
            "fingerprint" => ok(fingerprint(&a[0])),
            "botWritten" => {
                let (chat, run) = (chat(&a[0]), a[1].as_object().map(|map| Run::from_map(map.clone())));
                let message = a[2].as_object().map(|map| Message::from_map(map.clone()));
                let why = |run: Option<&Run>| bot_written(chat.as_ref(), run, message.as_ref(), a[3].as_bool().unwrap_or(false));
                // Whoever keeps no more of a turn than this list decides the same.
                let little = run.as_ref().map(|run| run.only(&READ_OF_A_RUN));
                assert_eq!(why(little.as_ref()), why(run.as_ref()), "{:?}", a[1]);
                ok(why(run.as_ref()).map_or(Value::Null, Value::from))
            }
            "windowStats" => {
                let watch = a[4].as_str().map(|source| fancy_regex::Regex::new(source).expect("a plain pattern"));
                let signals: Vec<Value> = a[0].as_array().cloned().unwrap_or_default();
                ok(window_stats(&signals, &a[1], a[2].as_f64().unwrap_or(0.0), a[3].as_f64().unwrap_or(0.0), watch.as_ref()).to_value())
            }
            "judge" => {
                let (verdict, reason) = judge(&window(&a[0]), &window(&a[1]), a[2].as_bool().unwrap_or(false), a[3].as_f64().unwrap_or(30.0));
                ok(json!([verdict, reason]))
            }
            "scopeOf" => ok(scope_of(&a[0], &a[1])),
            "ownTarget" => ok(own_target(&a[0])),
            "cheapModel" => ok(cheap_model(&a[0], a[1].as_array().map_or(&[][..], Vec::as_slice))),
            "maxChangesField" => Some(max_changes_field(&a[0]).map(Value::from).map_err(|error| error.message().to_owned())),
            _ => None,
        }
    });
}
