//! The checks and the arithmetic of routines, against what the JavaScript answers.

mod common;

use bk_base::{Json, Value, json, time::with_now};
use bk_routines::{cadence, cron, geofence, location};
use common::{golden, same};

#[test]
fn cron_gives_the_same_next_time() {
    let golden = golden("pure.json");
    let cases = golden.list("next");
    assert!(cases.len() > 500);
    for case in cases {
        let now = case.whole("now").expect("a time");
        same(case, cron::next_time(case.at("cron"), case.at("zone"), now).map(Value::from));
    }
}

#[test]
fn the_slow_enough_check_agrees() {
    let golden = golden("pure.json");
    for case in golden.list("slow") {
        let got = with_now(1_784_000_000_000, || cron::slow_enough(case.text("cron").unwrap_or(""), case.whole("min").unwrap_or(0), case.text("tz")));
        same(case, Ok(Value::Bool(got)));
    }
}

#[test]
fn cadences_are_checked_and_compiled_the_same() {
    let golden = golden("pure.json");
    let cadence_cases = golden.at("cadence");
    for case in cadence_cases.list("field") {
        same(case, cadence::cadence_field(case.at("cadence")));
    }
    for case in cadence_cases.list("compile") {
        let now = case.whole("now").expect("a time");
        // A case without a zone takes the zone of the computer it was recorded on. Where this one is in another (on the
        // Windows runner, where the shell does not hand `TZ` on) that zone is said, and `zones` below tries the default.
        let recorded = Value::from(case.at("ok").text("timezone").unwrap_or("America/Chicago"));
        let zone = match case.at("zone") {
            zone if !bk_base::json::truthy(zone) && recorded.as_str() != Some(&cadence::local_zone()) => &recorded,
            zone => zone,
        };
        let got = cadence::compile_cadence(case.at("cadence"), zone, now).map(|compiled| {
            let mut out = json!({"cadence": compiled.cadence, "timezone": compiled.timezone, "recurring": compiled.recurring});
            if let Some(cron) = compiled.cron {
                out["cron"] = cron.into();
            }
            out["nextAt"] = compiled.next_at.map_or(Value::Null, Value::from);
            out
        });
        same(case, got);
    }
    for case in cadence_cases.list("zoned") {
        same(case, cadence::zoned_time(case.at("date"), case.at("time"), case.text("zone").unwrap_or("")).map(Value::from));
    }
    for case in cadence_cases.list("describe") {
        same(case, cadence::describe_cadence(case.at("cadence")).map(Value::from));
    }
    for case in cadence_cases.list("zones") {
        let zone = if case.yes("undef") { Value::Null } else { case.at("zone").clone() };
        let got = cadence::zone_field(&zone);
        if (zone.is_null() && case.at("err").is_null()) || zone == json!("") {
            assert_eq!(got.map(Value::from), Ok(Value::from(cadence::local_zone())));
        } else {
            same(case, got.map(Value::from));
        }
    }
}

#[test]
fn small_fields_are_checked_the_same() {
    let golden = golden("pure.json");
    let fields = golden.at("fields");
    for case in fields.list("script") {
        let got = cadence::script_field(case.at("value")).map(|script| script.map_or(Value::Null, Value::from));
        if case.yes("undefined") {
            assert_eq!(got.map(|value| value.is_null()), Ok(true));
        } else {
            same(case, got);
        }
    }
    for case in fields.list("notify") {
        let got = cadence::notify_field(case.at("value")).map(|flag| flag.map_or(Value::Null, Value::Bool));
        if case.yes("undefined") {
            assert_eq!(got, Ok(Value::Null));
        } else {
            same(case, got);
        }
    }
    for case in fields.list("deleteAfter") {
        let got = cadence::delete_after_run_field(case.at("value"), case.at("cadence")).map(|flag| flag.map_or(Value::Null, Value::Bool));
        if case.yes("undefined") {
            assert_eq!(got, Ok(Value::Null));
        } else {
            same(case, got);
        }
    }
    for case in fields.list("follows") {
        assert_eq!(cadence::follows_up(case.at("entry")), case.yes("out"), "{case}");
    }
}

#[test]
fn geofence_payloads_and_filters_are_checked_the_same() {
    let golden = golden("pure.json");
    let geofences = golden.at("geofence");
    for case in geofences.list("validate") {
        same(case, geofence::validate_payload(case.at("payload")));
    }
    for case in geofences.list("labels") {
        assert_eq!(geofence::label_matches(case.at("filter"), case.at("label")), case.yes("out"), "{case}");
    }
    for case in geofences.list("events") {
        assert_eq!(geofence::event_matches(case.at("filter"), case.at("event")), case.yes("out"), "{case}");
    }
}

#[test]
fn precise_places_are_found_the_same() {
    let golden = golden("pure.json");
    for case in golden.list("location") {
        let text = case.at("text");
        assert_eq!(text.as_str().is_some_and(location::is_precise_location_text), case.yes("out"), "{case}");
    }
}

#[test]
fn delivery_destinations_are_checked_the_same() {
    let golden = golden("pure.json");
    let delivery = golden.at("delivery");
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = common::workspace(&dir.path().join("data"));
    {
        let mut state = ws.write();
        for chat in delivery.list("chats") {
            state.push_chat(serde_json::from_value(chat.clone()).expect("a chat"));
        }
    }
    let state = ws.read();
    let people = ws.people(&state);
    for case in delivery.list("out") {
        let seen = case.yes("withWs").then_some(cadence::Where { state: &state, people: &people });
        let value = if case.yes("undef") { &Value::Null } else { case.at("value") };
        let got = cadence::delivery_field(value, seen, case.text("bot").unwrap_or_default(), case.text("person").unwrap_or_default())
            .map(|kept| kept.unwrap_or(Value::Null));
        same(case, got);
    }
}
