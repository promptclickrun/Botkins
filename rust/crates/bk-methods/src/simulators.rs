//! Live device simulator calls ("simulators-v1"), validated to bounded shapes. It follows
//! `simulatorArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, coerced, g, is_true, len, num, number, plain, refusal, s, text, yes};
use crate::checks::{clean, re};
use crate::methods::SIMULATOR_METHODS;

static BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"[\r\n\x00]"));
static GESTURE: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-zA-Z0-9_-]{1,64}$"));

const KEYS: [&str; 10] = ["home", "back", "recents", "power", "lock", "enter", "backspace", "volume_up", "volume_down", "rotate"];

/// A device or host id: text of up to `max` characters once trimmed, on one line.
fn id(value: A, max: usize) -> Option<String> {
    text(value).filter(|value| !js::trim(value).is_empty() && len(js::trim(value)) <= max && !BREAK.is_match(value)).map(|value| js::trim(value).to_owned())
}

/// A number the way a phone sends one, within the range 0 to 1.
fn unit(value: f64) -> bool {
    value.is_finite() && (0.0..=1.0).contains(&value)
}

/// `Math.min(high, Math.max(low, Math.round(value)))` of a number, or nothing for anything else.
fn clamped(value: A, low: f64, high: f64) -> Option<Value> {
    number(value).map(|value| num(js::round(value).clamp(low, high)))
}

/// What `String(value ?? fallback ?? "")` makes of the two.
fn string_of(first: A, second: A) -> String {
    first.filter(|value| !value.is_null()).or(second.filter(|value| !value.is_null())).map_or_else(String::new, js::string)
}

fn input_action(a: A) -> Result<Value> {
    if !plain(a) {
        return Err(refusal("Input action is required."));
    }
    let kind = string_of(g(a, "kind"), g(a, "type"));
    let mut action = Map::new();
    match kind.as_str() {
        "touch" => {
            let (phase, gesture) = (g(a, "phase"), g(a, "gestureId"));
            let fine = text(phase).is_some_and(|phase| ["begin", "move", "end", "cancel"].contains(&phase))
                && text(gesture).is_some_and(|gesture| GESTURE.is_match(gesture));
            if !fine {
                return Err(refusal("Invalid simulator touch."));
            }
            if ![g(a, "x"), g(a, "y")].iter().all(|n| number(*n).is_some_and(unit)) {
                return Err(refusal("Touch coordinates must be between 0 and 1."));
            }
            action.insert("kind".into(), s("touch"));
            for key in ["phase", "gestureId", "x", "y"] {
                action.insert(key.into(), g(a, key).cloned().unwrap_or(Value::Null));
            }
        }
        "tap" => {
            let (x, y) = (coerced(g(a, "x")), coerced(g(a, "y")));
            if !unit(x) || !unit(y) {
                return Err(refusal("Tap coordinates must be between 0 and 1."));
            }
            action.insert("kind".into(), s("tap"));
            action.insert("x".into(), num(x));
            action.insert("y".into(), num(y));
        }
        "swipe" => {
            let coords = ["x1", "y1", "x2", "y2"].map(|key| coerced(g(a, key)));
            if !coords.iter().all(|n| unit(*n)) {
                return Err(refusal("Swipe coordinates must be between 0 and 1."));
            }
            let duration = clamped(g(a, "durationMs"), 50.0, 2000.0).unwrap_or_else(|| Value::from(260));
            action.insert("kind".into(), s("swipe"));
            for (key, value) in ["x1", "y1", "x2", "y2"].iter().zip(coords) {
                action.insert((*key).to_owned(), num(value));
            }
            action.insert("durationMs".into(), duration);
        }
        "text" => {
            let words = text(g(a, "text")).filter(|words| !words.is_empty() && len(words) <= 500);
            let Some(words) = words else { return Err(refusal("Text must be 1 to 500 characters.")) };
            action.insert("kind".into(), s("text"));
            action.insert("text".into(), s(words));
        }
        "key" => {
            let key = string_of(g(a, "key"), None).to_lowercase();
            if !KEYS.contains(&key.as_str()) {
                return Err(refusal("Unsupported hardware key."));
            }
            action.insert("kind".into(), s("key"));
            action.insert("key".into(), Value::String(key));
        }
        _ => return Err(refusal("Unsupported simulator input action.")),
    }
    Ok(Value::Object(action))
}

/// The simulator calls, cut to their shapes, or nothing when `method` is not one.
pub fn simulator_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !SIMULATOR_METHODS.contains(&method) {
        return Ok(None);
    }
    let object = arg(args, 0).filter(|object| plain(Some(object)));
    let host = match g(object, "hostId") {
        None => None,
        Some(host) => Some(id(Some(host), 120).ok_or_else(|| refusal("Invalid simulator host."))?),
    };
    let platform = match g(object, "platform") {
        None => None,
        Some(platform) if matches!(platform.as_str(), Some("ios" | "android")) => Some(platform.clone()),
        Some(_) => return Err(refusal("Platform must be ios or android.")),
    };
    // The fields every call that names a device carries, in the order they are written.
    let named = |device: String| {
        let mut out = Map::new();
        if let Some(host) = &host {
            out.insert("hostId".into(), s(host));
        }
        out.insert("deviceId".into(), Value::String(device));
        if let Some(platform) = &platform {
            out.insert("platform".into(), platform.clone());
        }
        out
    };
    let device = || id(g(object, "deviceId"), 160).ok_or_else(|| refusal("Choose a simulator device."));
    Ok(Some(match method {
        "simulators.status" => vec![if yes(g(object, "force")) { crate::access::obj([("force", Value::Bool(true))]) } else { Value::Object(Map::new()) }],
        "simulators.install" | "simulators.hosts" => Vec::new(),
        "simulators.list" => vec![Value::Object(host.iter().map(|host| ("hostId".to_owned(), s(host))).collect())],
        "simulators.boot" | "simulators.shutdown" => vec![Value::Object(named(device()?))],
        "simulators.frame" => {
            let mut out = named(device()?);
            if let Some(width) = clamped(g(object, "maxWidth"), 240.0, 1280.0) {
                out.insert("maxWidth".into(), width);
            }
            if let Some(quality) = clamped(g(object, "quality"), 25.0, 95.0) {
                out.insert("quality".into(), quality);
            }
            vec![Value::Object(out)]
        }
        "simulators.input" => {
            let mut out = named(device()?);
            out.insert("action".into(), input_action(g(object, "action"))?);
            vec![Value::Object(out)]
        }
        "simulators.open" => {
            if !clean(g(object, "chatId")) {
                return Err(refusal("Choose a chat."));
            }
            let device = if is_true(g(object, "deviceId")) {
                id(g(object, "deviceId"), 160).ok_or_else(|| refusal("Invalid simulator device."))?
            } else {
                String::new()
            };
            let short =
                |key: &str, limit: usize| text(g(object, key)).map(js::trim).filter(|value| !value.is_empty()).map(|value| js::head(value, limit).to_owned());
            let (device_name, host_name, query) = (short("deviceName", 60), short("hostName", 60), short("query", 120));
            let mut out = Map::new();
            out.insert("chatId".into(), g(object, "chatId").cloned().unwrap_or(Value::Null));
            for (key, value) in
                [("hostId", host), ("hostName", host_name), ("deviceId", Some(device).filter(|device| !device.is_empty())), ("deviceName", device_name)]
            {
                if let Some(value) = value {
                    out.insert(key.into(), Value::String(value));
                }
            }
            if let Some(platform) = &platform {
                out.insert("platform".into(), platform.clone());
            }
            if let Some(query) = query {
                out.insert("query".into(), Value::String(query));
            }
            if yes(g(object, "boot")) {
                out.insert("boot".into(), Value::Bool(true));
            }
            vec![Value::Object(out)]
        }
        _ => return Ok(None),
    }))
}
