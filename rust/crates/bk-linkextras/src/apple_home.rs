//! What may cross the link for Apple Home, and what a reading is allowed to hold. It follows
//! `mobile/link-host/apple-home.mjs`. Only scalar operations cross the link; the iPhone checks the actual
//! HomeKit service, characteristic, range and permission before each write.
//!
//! A reading from a phone is rebuilt field by field: a native diagnostic, a stale value or an arbitrary
//! field must not become tool output. Where the JavaScript fails with its own error (a missing list), this
//! fails with the same sentence as for any bad reading, "Invalid Apple Home result."

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Error, Json, Map, Result, Value, js};
use regex::Regex;

/// The scalar operations a phone may be asked for.
pub const HOME_ACTIONS: [&str; 7] = ["power", "brightness", "position", "speed", "hue", "saturation", "targetTemperature"];
/// The sentence for a reading that can't be used.
pub const INVALID: &str = "Invalid Apple Home result.";

static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9._:-]{1,128}$").expect("a fixed pattern"));
static HOME_TOOL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:^|[_-])phone_home_(?:list|status|control|set|run_scene)$").expect("a fixed pattern"));

/// A step as the receipt other people see: without what was asked and answered, and labelled by its name.
pub fn home_receipt(step: &Value) -> Value {
    let mut receipt = step.as_object().cloned().unwrap_or_default();
    for key in ["input", "output", "progress", "more"] {
        receipt.shift_remove(key);
    }
    receipt.insert("label".into(), step.at("name").clone());
    Value::Object(receipt)
}

/// Whether a tool name is one of Apple Home's (`isHomeTool`); a name is trimmed first.
pub fn is_home_tool(name: &str) -> bool {
    HOME_TOOL.is_match(js::trim(name))
}

fn id(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| ID.is_match(text))
}

fn text(value: Option<&Value>) -> bool {
    let Some(text) = value.and_then(Value::as_str) else { return false };
    js::len(text) <= 256
        && !js::trim(text).is_empty()
        && !text.chars().any(|c| matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
}

fn integer(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|number| number.fract() == 0.0)
}

fn finite(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|number| number.is_finite())
}

/// What a tool needs to be checked: its name, its level and the arguments it requires.
pub struct HomeTool<'a> {
    pub name: &'a str,
    pub level: &'a str,
    pub required: Vec<&'a str>,
}

/// Whether a request's arguments are in the shape its tool takes (`validHomeRequest`).
pub fn valid_home_request(tool: &HomeTool, args: &Value) -> bool {
    let Some(args) = args.as_object() else { return false };
    if tool.required.iter().any(|key| !args.contains_key(*key)) {
        return false;
    }
    if args.iter().any(|(key, value)| key != "deviceId" && key.ends_with("Id") && !id(Some(value))) {
        return false;
    }
    if tool.level == "read" {
        let limit_fits = args.get("limit").is_none_or(|limit| integer(Some(limit)).is_some_and(|n| (1.0..=50.0).contains(&n)));
        let offset_fits = args.get("offset").is_none_or(|offset| integer(Some(offset)).is_some_and(|n| (0.0..=9_007_199_254_740_991.0).contains(&n)));
        return limit_fits && offset_fits;
    }
    if tool.name == "phone_home_run_scene" {
        return true;
    }
    if tool.name == "phone_home_control" {
        let named = |key: &str| args.get(key).is_none_or(|value| text(Some(value)) && js::len(value.as_str().unwrap_or_default()) <= 100);
        let by_name = named("accessory") && named("home") && named("room") && text(args.get("accessory"));
        let change = match args.get("power") {
            None => integer(args.get("brightness")).is_some_and(|n| (0.0..=100.0).contains(&n)),
            Some(power) => power.is_boolean() && !args.contains_key("brightness"),
        };
        return by_name && change;
    }
    let action = args.get("action").and_then(Value::as_str).unwrap_or_default();
    if tool.name != "phone_home_set" || !HOME_ACTIONS.contains(&action) {
        return false;
    }
    let value = args.get("value");
    if action == "power" {
        return value.is_some_and(Value::is_boolean);
    }
    let Some(number) = finite(value) else { return false };
    if action == "targetTemperature" {
        return true; // HomeKit specifies the thermostat's range.
    }
    if (action == "brightness" || action == "position") && number.fract() != 0.0 {
        return false;
    }
    (0.0..=if action == "hue" { 360.0 } else { 100.0 }).contains(&number)
}

struct Invalid;
type Checked<T> = std::result::Result<T, Invalid>;

fn require(ok: bool) -> Checked<()> {
    ok.then_some(()).ok_or(Invalid)
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|map| map.get(key))
}

fn list<'a>(value: &'a Value, key: &str) -> Checked<&'a Vec<Value>> {
    field(value, key).and_then(Value::as_array).ok_or(Invalid)
}

fn named(item: &Value) -> Checked<Map> {
    require(id(field(item, "id")) && text(field(item, "name")))?;
    let mut out = Map::new();
    out.insert("id".into(), item.at("id").clone());
    out.insert("name".into(), item.at("name").clone());
    Ok(out)
}

fn characteristic(input: &Value, live: bool) -> Checked<Value> {
    let readable = field(input, "readable").and_then(Value::as_bool);
    let writable = field(input, "writable").and_then(Value::as_bool);
    require(id(field(input, "id")) && text(field(input, "type")) && readable.is_some() && writable.is_some())?;
    let mut out = Map::new();
    for key in ["id", "type"] {
        out.insert(key.into(), input.at(key).clone());
    }
    out.insert("readable".into(), Value::Bool(readable.unwrap_or_default()));
    out.insert("writable".into(), Value::Bool(writable.unwrap_or_default()));
    if writable == Some(true) && input.at("action").as_str().is_some_and(|action| HOME_ACTIONS.contains(&action)) {
        out.insert("action".into(), input.at("action").clone());
    }
    if text(field(input, "unit")) {
        out.insert("unit".into(), input.at("unit").clone());
    }
    for key in ["min", "max", "step"] {
        if finite(field(input, key)).is_some() {
            out.insert(key.into(), input.at(key).clone());
        }
    }
    let error = field(input, "error").filter(|error| !error.is_null());
    if let Some(error) = error {
        let known = error.as_str().is_some_and(|name| ["unreachable", "unavailable", "timeout", "failed"].contains(&name));
        out.insert("error".into(), if known { error.clone() } else { Value::String("unavailable".into()) });
    } else if live && readable == Some(true) && field(input, "value").is_some_and(|value| !value.is_null()) {
        let value = input.at("value");
        require(value.is_boolean() || finite(Some(value)).is_some() || text(Some(value)))?;
        out.insert("value".into(), value.clone());
    }
    Ok(Value::Object(out))
}

/// A filter or id the way JavaScript's `!!value` sees it: absent, null, `""`, 0 and false mean none.
fn wanted<'a>(request: &'a Value, key: &str) -> Option<&'a Value> {
    Some(request.at(key)).filter(|value| bk_base::json::truthy(value))
}

fn truthy_text<'a>(request: &'a Value, key: &str) -> Option<&'a str> {
    request.at(key).as_str().filter(|text| !text.is_empty())
}

/// The projection applied before a response leaves the phone and before the host delivers it. Accessory
/// filters also restrict the surrounding catalog metadata.
fn home_view(homes: Vec<Value>, request: &Value, live: bool) -> Checked<Vec<Value>> {
    let (home_id, room_id, accessory_id) = (wanted(request, "homeId"), wanted(request, "roomId"), wanted(request, "accessoryId"));
    let scoped = room_id.is_some() || accessory_id.is_some();
    let mut out = Vec::new();
    for home in homes {
        require(home_id.is_none_or(|wanted| home.at("id") == wanted))?;
        let accessories = list(&home, "accessories")?;
        if scoped && accessories.is_empty() {
            continue;
        }
        if !scoped && !live {
            out.push(home);
            continue;
        }
        let mut rooms: HashSet<&str> = HashSet::new();
        for accessory in accessories {
            require(room_id.is_none_or(|wanted| accessory.at("roomId") == wanted) && accessory_id.is_none_or(|wanted| accessory.at("id") == wanted))?;
            if let Some(room) = truthy_text(accessory, "roomId") {
                rooms.insert(room);
            }
        }
        let kept: Vec<Value> = list(&home, "rooms")?.iter().filter(|room| room.at("id").as_str().is_some_and(|id| rooms.contains(id))).cloned().collect();
        let mut view = home.as_object().cloned().unwrap_or_default();
        view.insert("rooms".into(), Value::Array(kept));
        view.insert("scenes".into(), Value::Array(Vec::new()));
        out.push(Value::Object(view));
    }
    Ok(out)
}

fn number_or(value: Option<&Value>, default: f64) -> f64 {
    match value {
        None => default,
        Some(Value::Null) => 0.0,
        Some(other) => other.as_f64().unwrap_or(f64::NAN),
    }
}

fn reading(ask: &Value, input: &Value) -> Checked<Value> {
    let args = ask.at("args");
    let (offset, limit) = (number_or(field(args, "offset"), 0.0), number_or(field(args, "limit"), 50.0));
    let homes = list(input, "homes")?;
    let next = field(input, "nextOffset").filter(|next| !next.is_null());
    require(next.is_none_or(|next| next.as_f64().is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 && n > offset)))?;
    let status = ask.at("tool").as_str() == Some("phone_home_status");
    let mut count = 0.0;
    let mut built = Vec::new();
    for home in homes {
        let mut out = named(home)?;
        let rooms: Checked<Vec<Value>> = list(home, "rooms")?.iter().map(|room| named(room).map(Value::Object)).collect();
        let scenes: Checked<Vec<Value>> = list(home, "scenes")?.iter().map(|scene| named(scene).map(Value::Object)).collect();
        out.insert("rooms".into(), Value::Array(rooms?));
        out.insert("scenes".into(), Value::Array(scenes?));
        let mut accessories = Vec::new();
        for accessory in list(home, "accessories")? {
            let reachable = field(accessory, "reachable").and_then(Value::as_bool);
            count += 1.0;
            let room = field(accessory, "roomId").filter(|room| !room.is_null());
            require(count <= limit && reachable.is_some() && room.is_none_or(|room| id(Some(room))))?;
            let live = reachable == Some(true) && status;
            let mut entry = named(accessory)?;
            entry.insert("reachable".into(), Value::Bool(reachable.unwrap_or_default()));
            if let Some(room) = truthy_text(accessory, "roomId") {
                entry.insert("roomId".into(), Value::String(room.to_owned()));
            }
            let mut services = Vec::new();
            for service in list(accessory, "services")? {
                require(text(field(service, "type")))?;
                let mut shown = named(service)?;
                shown.insert("type".into(), service.at("type").clone());
                let characteristics: Checked<Vec<Value>> = list(service, "characteristics")?.iter().map(|each| characteristic(each, live)).collect();
                shown.insert("characteristics".into(), Value::Array(characteristics?));
                services.push(Value::Object(shown));
            }
            entry.insert("services".into(), Value::Array(services));
            accessories.push(Value::Object(entry));
        }
        out.insert("accessories".into(), Value::Array(accessories));
        built.push(Value::Object(out));
    }
    let mut result = Map::new();
    result.insert("deviceId".into(), ask.at("deviceId").clone());
    if let Some(next) = next {
        result.insert("nextOffset".into(), next.clone());
    }
    result.insert("homes".into(), Value::Array(home_view(built, args, status)?));
    Ok(Value::Object(result))
}

/// A phone's answer to `phone_home_list` or `phone_home_status`, rebuilt from allowed fields and bound to the
/// phone that answered. `ask` is `{ tool, deviceId, args }`.
pub fn home_reading(ask: &Value, input: &Value) -> Result<Value> {
    reading(ask, input).map_err(|Invalid| Error::new(INVALID))
}
