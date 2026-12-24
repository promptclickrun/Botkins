//! The golden cases of time-location.mjs: zones, the turn's time-zone line, home address, location and redaction.

use bk_base::{Json, Value};
use bk_talk::time_location as t;
use serde_json::json;

use crate::common::*;

fn host(value: &Value) -> Option<&str> {
    value.as_str()
}

fn text_or_null(value: Option<String>) -> Value {
    value.map_or(Value::Null, Value::from)
}

#[test]
fn time() {
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("a runtime");
    replay("time", |f, a| match f {
        "normalize_time_zone" => ok(a[0].as_str().and_then(t::normalize_time_zone).map_or(Value::Null, Value::from)),
        "validate_time_zone_input" => result(t::validate_time_zone_input(&a[0], a[1].as_str().unwrap_or_default()).map(text_or_null)),
        "timezones_field" => {
            result(t::timezones_field(a[0].at("has").as_bool().unwrap_or(false).then(|| a[0].at("value")), &a[1]).map(|zones| zones.to_json()))
        }
        "resolve_time_zone" => ok(t::resolve_time_zone(&a[0], &a[1], host(&a[2])).to_json()),
        "resolve_owner_host_time_zone" => ok(t::resolve_owner_host_time_zone(&a[0], host(&a[1])).to_json()),
        "format_turn_time_zone_metadata" => ok(t::format_turn_time_zone_metadata(&a[0], &a[1], host(&a[2]), a[3].as_i64().unwrap_or(0))),
        "short_names" => {
            let name = a[0].as_str().unwrap_or_default();
            let names: Vec<Value> = a[1]
                .as_array()
                .into_iter()
                .flatten()
                .map(|now| {
                    let line = t::format_turn_time_zone_metadata(&json!(name), &json!({}), Some("Europe/Paris"), now.as_i64().unwrap_or(0));
                    let local = line.split("; ").nth(1).unwrap_or_default();
                    Value::from(local.rsplit(' ').next().unwrap_or_default().replace(']', ""))
                })
                .collect();
            ok(Value::Array(names))
        }
        "constants" => {
            ok(json!({ "MAX_TIMEZONE_LENGTH": t::MAX_TIMEZONE_LENGTH, "LOCATION_SOURCES": t::LOCATION_SOURCES, "LOCATION_GUIDANCE": t::LOCATION_GUIDANCE }))
        }
        "extract_home_address_from_user_md" => ok(a[0].as_str().and_then(t::extract_home_address_from_user_md).map_or(Value::Null, Value::from)),
        "resolve_location" => {
            let ctx = &a[0];
            let location = t::LocationContext {
                private_chat: ctx.at("privateChat").as_bool() == Some(true),
                stated_in_chat: ctx.at("statedInChat").clone(),
                message_location: ctx.at("messageLocation").clone(),
                interactive: ctx.at("interactive").as_bool() == Some(true),
                allow_phone_read: ctx.at("allowPhoneRead").as_bool() != Some(false),
                last_seen: ctx.at("lastSeen").clone(),
                home_address: ctx.at("homeAddress").clone(),
            };
            let phone = a[1].clone();
            let read = (!phone.is_null()).then_some(move || async move {
                if phone.at("fail").as_bool() == Some(true) { Err(bk_base::Error::new("no phone")) } else { Ok(phone.at("ok").clone()) }
            });
            ok(runtime.block_on(t::resolve_location(&location, read)))
        }
        "is_location_tool_name" => ok(a[0].as_str().is_some_and(t::is_location_tool_name)),
        "redact_location_step_input" => ok(t::redact_location_step_input(a[0].as_str().unwrap_or_default(), Some(&a[1]))),
        "redact_location_step_output" => ok(t::redact_location_step_output(a[0].as_str().unwrap_or_default(), Some(&a[1]), a[2].as_str().unwrap_or_default())),
        other => panic!("unknown case {other}"),
    });
}
