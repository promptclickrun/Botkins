//! What may cross the Link between a bot and Apple Home, and the result a phone sends back
//! (`desktop/desktop/link/apple-home.mjs`).
//!
//! Only these scalar operations cross. The phone also checks the real HomeKit service,
//! characteristic, range and permission before it writes. What it answers is copied field by field:
//! a diagnostic, a stale value or any other field of the phone is never tool output.

use std::sync::LazyLock;

use bk_base::{Json, JsonMut, Map, Value, js};
use regex::Regex;

/// The operations a write may be.
pub const HOME_ACTIONS: [&str; 7] = ["power", "brightness", "position", "speed", "hue", "saturation", "targetTemperature"];

/// Whether a tool is one of Apple Home's.
pub fn is_home_tool(name: &str) -> bool {
    static HOME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:^|[_-])phone_home_(?:list|status|control|set|run_scene)$").expect("a fixed pattern"));
    HOME.is_match(js::trim(name))
}

/// A step of a chat as a person invited later may see it: without what went in and out.
pub fn home_receipt(step: &Value) -> Value {
    let mut receipt = step.as_object().cloned().unwrap_or_default();
    for key in ["input", "output", "progress", "more"] {
        receipt.shift_remove(key);
    }
    // A step with no name gives `label: undefined`, which is left out of what is sent (and replaces any label it had).
    match step.get("name") {
        Some(name) => receipt.put("label", name.clone()),
        None => {
            receipt.shift_remove("label");
        }
    }
    Value::Object(receipt)
}

fn is_id(value: &Value) -> bool {
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9._:-]{1,128}$").expect("a fixed pattern"));
    value.as_str().is_some_and(|text| ID.is_match(text))
}

fn is_text(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        js::len(text) <= 256
            && !js::trim(text).is_empty()
            && !text.chars().any(|c| matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    })
}

fn whole(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.fract() == 0.0)
}

fn safe_integer(value: &Value) -> Option<f64> {
    whole(value).filter(|number| number.abs() <= 9_007_199_254_740_991.0)
}

/// Whether the arguments of an Apple Home request are well formed for the tool.
pub fn valid_home_request(name: &str, level: &str, required: &[&str], args: &Map) -> bool {
    if required.iter().any(|key| !args.contains_key(*key)) {
        return false;
    }
    if args.iter().any(|(key, value)| key != "deviceId" && key.ends_with("Id") && !is_id(value)) {
        return false;
    }
    if level == "read" {
        return args.get("limit").is_none_or(|limit| whole(limit).is_some_and(|limit| (1.0..=50.0).contains(&limit)))
            && args.get("offset").is_none_or(|offset| safe_integer(offset).is_some_and(|offset| offset >= 0.0));
    }
    if name == "phone_home_run_scene" {
        return true;
    }
    if name == "phone_home_control" {
        let short = |key: &str| args.get(key).is_none_or(|value| is_text(value) && value.as_str().is_some_and(|text| js::len(text) <= 100));
        let accessory = args.at("accessory");
        let brightness = args.get("brightness");
        return short("accessory")
            && short("home")
            && short("room")
            && is_text(accessory)
            && match args.get("power") {
                None => brightness.and_then(whole).is_some_and(|brightness| (0.0..=100.0).contains(&brightness)),
                Some(power) => power.is_boolean() && brightness.is_none(),
            };
    }
    let (action, value) = (args.at("action"), args.at("value"));
    if name != "phone_home_set" || !action.as_str().is_some_and(|action| HOME_ACTIONS.contains(&action)) {
        return false;
    }
    let action = action.as_str().unwrap_or_default();
    if action == "power" {
        return value.is_boolean();
    }
    let Some(number) = value.as_f64().filter(|number| number.is_finite()) else { return false };
    if action == "targetTemperature" {
        // HomeKit specifies the thermostat's range.
        return true;
    }
    if (action == "brightness" || action == "position") && whole(value).is_none() {
        return false;
    }
    (0.0..=if action == "hue" { 360.0 } else { 100.0 }).contains(&number)
}

/// A result of the phone that is not what it should be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Invalid;

type Checked<T> = Result<T, Invalid>;

fn require(ok: bool) -> Checked<()> {
    if ok { Ok(()) } else { Err(Invalid) }
}

fn named(item: &Value) -> Checked<Map> {
    require(is_id(item.at("id")) && is_text(item.at("name")))?;
    let mut out = Map::new();
    out.put("id", item.at("id").clone());
    out.put("name", item.at("name").clone());
    Ok(out)
}

fn items<'a>(value: &'a Value, key: &str) -> Checked<&'a [Value]> {
    value.get(key).and_then(Value::as_array).map(Vec::as_slice).ok_or(Invalid)
}

fn finite(value: &Value) -> bool {
    value.as_f64().is_some_and(f64::is_finite)
}

fn characteristic(input: &Value, live: bool) -> Checked<Value> {
    let (readable, writable) = (input.at("readable"), input.at("writable"));
    require(is_id(input.at("id")) && is_text(input.at("type")) && readable.is_boolean() && writable.is_boolean())?;
    let mut result = Map::new();
    for key in ["id", "type", "readable", "writable"] {
        result.put(key, input.at(key).clone());
    }
    if writable == &Value::Bool(true) && input.at("action").as_str().is_some_and(|action| HOME_ACTIONS.contains(&action)) {
        result.put("action", input.at("action").clone());
    }
    if is_text(input.at("unit")) {
        result.put("unit", input.at("unit").clone());
    }
    for field in ["min", "max", "step"] {
        if finite(input.at(field)) {
            result.put(field, input.at(field).clone());
        }
    }
    let (error, value) = (input.at("error"), input.at("value"));
    if !error.is_null() {
        let known = error.as_str().is_some_and(|error| ["unreachable", "unavailable", "timeout", "failed"].contains(&error));
        result.put("error", if known { error.clone() } else { Value::from("unavailable") });
    } else if live && readable == &Value::Bool(true) && !value.is_null() {
        require(value.is_boolean() || finite(value) || is_text(value))?;
        result.put("value", value.clone());
    }
    Ok(Value::Object(result))
}

/// The homes as the request asked for them. A filter on an accessory also restricts the rooms and
/// scenes around it.
pub fn home_view(homes: Vec<Value>, request: &Value, live: bool) -> Checked<Vec<Value>> {
    let (home_id, room_id, accessory_id) = (request.at("homeId"), request.at("roomId"), request.at("accessoryId"));
    let scoped = js_truthy(room_id) || js_truthy(accessory_id);
    let mut out = Vec::new();
    for home in homes {
        require(!js_truthy(home_id) || home.at("id") == home_id)?;
        let accessories = items(&home, "accessories")?;
        if scoped && accessories.is_empty() {
            continue;
        }
        if !scoped && !live {
            out.push(home);
            continue;
        }
        let mut rooms: Vec<&Value> = Vec::new();
        for accessory in accessories {
            require((!js_truthy(room_id) || accessory.at("roomId") == room_id) && (!js_truthy(accessory_id) || accessory.at("id") == accessory_id))?;
            if js_truthy(accessory.at("roomId")) {
                rooms.push(accessory.at("roomId"));
            }
        }
        let kept: Vec<Value> = items(&home, "rooms")?.iter().filter(|room| rooms.contains(&room.at("id"))).cloned().collect();
        let mut view = home.clone();
        view.put("rooms", kept);
        view.put("scenes", Vec::<Value>::new());
        out.push(view);
    }
    Ok(out)
}

fn js_truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// What a phone read of Apple Home becomes for the bot: every level copied by name and checked, the
/// ids bound to the phone that answered. `ask` is `{ tool, deviceId, args }`.
pub fn home_reading(ask: &Value, input: &Value) -> Result<Value, Invalid> {
    let args = ask.at("args");
    // A default applies to a missing value only; a text or null is compared as JavaScript would.
    let offset = args.get("offset").map_or(0.0, bk_base::js::to_number);
    let limit = args.get("limit").map_or(50.0, bk_base::js::to_number);
    let next = input.at("nextOffset");
    let homes = items(input, "homes")?;
    require(next.is_null() || safe_integer(next).is_some_and(|next| next > offset))?;
    let live_tool = ask.text("tool") == Some("phone_home_status");
    let mut count = 0.0;
    let mut made = Vec::new();
    for home in homes {
        let mut out = named(home)?;
        out.put("rooms", home_names(home, "rooms")?);
        out.put("scenes", home_names(home, "scenes")?);
        let mut accessories = Vec::new();
        for accessory in items(home, "accessories")? {
            count += 1.0;
            let reachable = accessory.at("reachable");
            require(count <= limit && reachable.is_boolean() && (accessory.at("roomId").is_null() || is_id(accessory.at("roomId"))))?;
            let live = reachable == &Value::Bool(true) && live_tool;
            let mut made_accessory = named(accessory)?;
            made_accessory.put("reachable", reachable.clone());
            if js_truthy(accessory.at("roomId")) {
                made_accessory.put("roomId", accessory.at("roomId").clone());
            }
            let mut services = Vec::new();
            for service in items(accessory, "services")? {
                require(is_text(service.at("type")))?;
                let mut made_service = named(service)?;
                made_service.put("type", service.at("type").clone());
                let characteristics: Checked<Vec<Value>> = items(service, "characteristics")?.iter().map(|each| characteristic(each, live)).collect();
                made_service.put("characteristics", characteristics?);
                services.push(Value::Object(made_service));
            }
            made_accessory.put("services", services);
            accessories.push(Value::Object(made_accessory));
        }
        out.put("accessories", accessories);
        made.push(Value::Object(out));
    }
    let mut out = Map::new();
    out.put("deviceId", ask.at("deviceId").clone());
    if !next.is_null() {
        out.put("nextOffset", next.clone());
    }
    out.put("homes", home_view(made, args, live_tool)?);
    Ok(Value::Object(out))
}

fn home_names(home: &Value, key: &str) -> Checked<Vec<Value>> {
    items(home, key)?.iter().map(|item| named(item).map(Value::Object)).collect()
}
