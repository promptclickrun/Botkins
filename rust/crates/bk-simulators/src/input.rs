//! What can be said about a device or an input without running anything: ids, the checks of an
//! input action, the lists the platform tools print, picture sizes and the keyboard of the native
//! helper. Follows the top half of `simulators.mjs`.

use std::{cmp::Ordering, sync::LazyLock, sync::OnceLock};

use bk_base::{Error, Json, Map, Result, Value, js, json, json::number};
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences, options::CollatorOptions};
use regex::Regex;

/// The pinned tools the helper installs, in the order the JavaScript lists them.
pub const TOOL_VERSIONS: [(&str, &str); 2] = [("expo-device-hub", "0.26.1"), ("agent-device", "0.21.41")];
pub const TOOL_LICENSE: &str = "MIT";
pub const LOCAL_HOST: &str = "local";
/// The most a frame may weigh to travel over the link.
pub const MAX_FRAME_BYTES: usize = 512 * 1024;
pub const HARDWARE_KEYS: [&str; 10] = ["home", "back", "recents", "power", "lock", "volume_up", "volume_down", "enter", "backspace", "rotate"];
pub const IOS_REQUIRES_MAC: &str =
    "iOS Simulators require macOS. Pair a Mac running Botkins in Node Host mode (with Device simulators enabled) to run iOS simulators from this host.";
pub const DISABLED: &str = "Device simulators are disabled. Enable them in Settings › Bot access.";
pub(crate) const MAX_TEXT_LENGTH: usize = 500;
pub(crate) const DEFAULT_FRAME_WIDTH: f64 = 720.0;
pub(crate) const DEFAULT_FRAME_QUALITY: f64 = 70.0;

static UUID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$").expect("a fixed pattern"));
static RUNTIME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"SimRuntime\.([A-Za-z]+)-([0-9-]+)").expect("a fixed pattern"));

/// Whether a text is a simulator's UUID.
pub fn is_uuid(text: &str) -> bool {
    UUID.is_match(text)
}

/// `^[A-Za-z0-9._:@-]{1,128}$`.
pub(crate) fn is_device_id(text: &str) -> bool {
    (1..=128).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:@-".contains(&b))
}

/// `^[A-Za-z0-9._:-]{1,160}$`.
fn is_host_id(text: &str) -> bool {
    (1..=160).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// `Math.min(high, Math.max(low, value))` for a finite number, else the fallback.
pub(crate) fn clamp(value: f64, low: f64, high: f64, fallback: f64) -> f64 {
    if value.is_finite() { value.min(high).max(low) } else { fallback }
}

/// A device id, trimmed. `label` names it in the refusal.
pub fn clean_id(value: &Value, label: &str) -> Result<String> {
    let text = value.as_str().map_or("", js::trim);
    if text.is_empty() || !is_device_id(text) {
        return Err(Error::new(format!("Invalid {label}.")));
    }
    Ok(text.to_owned())
}

/// `ios`, `android` or nothing.
pub fn clean_platform(value: &Value) -> Result<Option<String>> {
    if value.is_null() || value.as_str() == Some("") {
        return Ok(None);
    }
    let platform = js::trim(&js::string(value)).to_lowercase();
    if platform != "ios" && platform != "android" {
        return Err(Error::new("Platform must be 'ios' or 'android'."));
    }
    Ok(Some(platform))
}

/// A host id: this computer when nothing is said, "all", or a paired computer's id.
pub fn clean_host_id(value: &Value) -> Result<String> {
    if value.is_null() || value.as_str() == Some("") {
        return Ok(LOCAL_HOST.into());
    }
    let written = js::string(value);
    let host = js::trim(&written);
    if host == LOCAL_HOST || host == "all" {
        return Ok(host.into());
    }
    if !is_host_id(host) {
        return Err(Error::new("Invalid simulator host ID."));
    }
    Ok(host.into())
}

fn finite(value: &Value, low: f64, high: f64) -> bool {
    value.as_f64().is_some_and(|n| n.is_finite() && n >= low && n <= high)
}

/// `Number(raw[key])`: a field that is not there is `undefined`, which is not a number.
fn coerced(raw: &Value, key: &str) -> f64 {
    raw.get(key).map_or(f64::NAN, js::to_number)
}

fn in_unit(n: f64) -> bool {
    n.is_finite() && (0.0..=1.0).contains(&n)
}

/// Checks an input action and says it in its one normal form (`validateSimulatorInput`).
pub fn validate_input(raw: &Value) -> Result<Value> {
    if !raw.is_object() {
        return Err(Error::new("Simulator input action must be an object."));
    }
    let named = |key: &str| raw.get(key).filter(|value| !value.is_null());
    let kind = js::trim(&named("kind").or_else(|| named("type")).map_or_else(String::new, js::string)).to_lowercase();
    let mut out = Map::new();
    match kind.as_str() {
        "touch" => {
            let (phase, gesture) = (raw.at("phase"), raw.at("gestureId"));
            if !phase.as_str().is_some_and(|phase| ["begin", "move", "end", "cancel"].contains(&phase)) {
                return Err(Error::new("Invalid touch phase."));
            }
            let fine =
                gesture.as_str().is_some_and(|id| (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
            if !fine {
                return Err(Error::new("Invalid touch gesture ID."));
            }
            if !finite(raw.at("x"), 0.0, 1.0) || !finite(raw.at("y"), 0.0, 1.0) {
                return Err(Error::new("Touch requires numeric x and y between 0 and 1."));
            }
            for (key, value) in [
                ("kind", json!("touch")),
                ("type", json!("touch")),
                ("phase", phase.clone()),
                ("gestureId", gesture.clone()),
                ("x", raw.at("x").clone()),
                ("y", raw.at("y").clone()),
            ] {
                out.insert(key.into(), value);
            }
        }
        "tap" => {
            let (x, y) = (coerced(raw, "x"), coerced(raw, "y"));
            if !in_unit(x) || !in_unit(y) {
                return Err(Error::new("Tap requires numeric x and y between 0 and 1."));
            }
            for (key, value) in [("kind", json!("tap")), ("type", json!("tap")), ("x", number(x)), ("y", number(y))] {
                out.insert(key.into(), value);
            }
        }
        "swipe" => {
            let points = ["x1", "y1", "x2", "y2"].map(|key| coerced(raw, key));
            if !points.iter().all(|n| in_unit(*n)) {
                return Err(Error::new("Swipe requires numeric x1, y1, x2, y2 between 0 and 1."));
            }
            let duration = js::round(clamp(coerced(raw, "durationMs"), 50.0, 3000.0, 300.0));
            out.insert("kind".into(), json!("swipe"));
            out.insert("type".into(), json!("swipe"));
            for (key, value) in ["x1", "y1", "x2", "y2"].into_iter().zip(points) {
                out.insert(key.into(), number(value));
            }
            out.insert("durationMs".into(), number(duration));
        }
        "text" => {
            let Some(text) = raw.at("text").as_str().filter(|text| !text.is_empty()) else {
                return Err(Error::new("Text input cannot be empty."));
            };
            if js::len(text) > MAX_TEXT_LENGTH {
                return Err(Error::new(format!("Text input must be at most {MAX_TEXT_LENGTH} characters.")));
            }
            if text.chars().any(|c| matches!(c, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}')) {
                return Err(Error::new("Text input contains disallowed control characters."));
            }
            for (key, value) in [("kind", json!("text")), ("type", json!("text")), ("text", json!(text))] {
                out.insert(key.into(), value);
            }
        }
        "key" => {
            let key = js::trim(&named("key").map_or_else(String::new, js::string)).to_lowercase();
            if !HARDWARE_KEYS.contains(&key.as_str()) {
                return Err(Error::new(format!("Unsupported hardware key '{key}'.")));
            }
            for (name, value) in [("kind", json!("key")), ("type", json!("key")), ("key", json!(key))] {
                out.insert(name.into(), value);
            }
        }
        _ => return Err(Error::new("Unsupported simulator input kind; must be touch, tap, swipe, text, or key.")),
    }
    Ok(Value::Object(out))
}

/// `String(value || fallback)`.
fn text_or(value: &Value, fallback: &str) -> String {
    if json::truthy(value) { js::string(value) } else { fallback.to_owned() }
}

/// The devices `xcrun simctl list devices available -j` printed, or an already read document.
pub fn parse_simctl_devices(input: &Value) -> Vec<Value> {
    let parsed = match input {
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(parsed) => parsed,
            Err(_) => return Vec::new(),
        },
        other => other.clone(),
    };
    let runtimes: Vec<(String, &Value)> = match parsed.get("devices") {
        Some(Value::Object(map)) => map.iter().map(|(key, list)| (key.clone(), list)).collect(),
        Some(Value::Array(items)) => items.iter().enumerate().map(|(at, list)| (at.to_string(), list)).collect(),
        _ => return Vec::new(),
    };
    let mut devices = Vec::new();
    for (runtime, list) in runtimes {
        let Some(list) = list.as_array() else { continue };
        let found = RUNTIME.captures(&runtime);
        let family = found.as_ref().map_or("iOS", |found| found.get(1).map_or("iOS", |family| family.as_str()));
        if !["ios", "tvos", "watchos", "xros", "visionos"].contains(&family.to_lowercase().as_str())
            || ["watchos", "tvos"].contains(&family.to_lowercase().as_str())
        {
            continue;
        }
        let os_version = found.as_ref().map_or_else(|| family.to_owned(), |found| format!("{family} {}", found[2].replace('-', ".")));
        for item in list {
            let Some(udid) = item.get("udid").and_then(Value::as_str) else { continue };
            if item.no("isAvailable") {
                continue;
            }
            let state = if js::string(&named_or_empty(item, "state")).to_lowercase() == "booted" { "booted" } else { "shutdown" };
            let name = text_or(item.at("name"), "iOS Simulator");
            let last = text_or(item.at("deviceTypeIdentifier"), "").split('.').next_back().unwrap_or("").to_owned();
            let model = if last.is_empty() { text_or(item.at("name"), "") } else { last };
            devices.push(
                json!({"id": udid, "udid": udid, "name": name, "platform": "ios", "state": state, "osVersion": os_version, "model": model, "canStream": true}),
            );
        }
    }
    devices
}

/// `item.state ?? ""`.
fn named_or_empty(item: &Value, key: &str) -> Value {
    item.get(key).filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!(""))
}

/// The lines of a program's output, as `split(/\r?\n/)` cuts them, each one trimmed.
fn lines(text: &str) -> impl Iterator<Item = &str> {
    text.split('\n').map(|line| js::trim(line.strip_suffix('\r').unwrap_or(line)))
}

/// The running devices `adb devices -l` printed.
pub fn parse_adb_devices(text: &str) -> Vec<Value> {
    let mut devices = Vec::new();
    for line in lines(text).filter(|line| !line.is_empty() && !line.starts_with("List of devices") && !line.starts_with('*')) {
        let parts: Vec<&str> = line.split(js::is_space).filter(|part| !part.is_empty()).collect();
        let (Some(id), Some(status)) = (parts.first(), parts.get(1)) else { continue };
        if *status == "offline" || *status == "unauthorized" {
            continue;
        }
        let mut pairs: Vec<(&str, &str)> = Vec::new();
        for part in &parts[2..] {
            if let Some(at) = part.find(':').filter(|at| *at > 0) {
                match pairs.iter_mut().find(|(key, _)| *key == &part[..at]) {
                    Some(held) => held.1 = &part[at + 1..],
                    None => pairs.push((&part[..at], &part[at + 1..])),
                }
            }
        }
        let field = |key: &str| pairs.iter().find(|(name, _)| *name == key).map(|(_, value)| *value).filter(|value| !value.is_empty());
        let model = field("model").or_else(|| field("device")).unwrap_or(id).replace('_', " ");
        let state = if *status == "device" { "booted" } else { "shutdown" };
        devices.push(json!({
            "id": id, "udid": id, "name": model, "platform": "android", "state": state, "osVersion": "Android", "model": model,
            "isEmulator": id.starts_with("emulator-"), "canStream": true
        }));
    }
    devices
}

/// The stopped Android devices `emulator -list-avds` printed.
pub fn parse_emulator_avds(text: &str) -> Vec<Value> {
    lines(text)
        .filter(|line| !line.is_empty() && !["INFO", "WARNING", "ERROR"].iter().any(|prefix| line.starts_with(prefix)) && is_device_id(line))
        .map(|line| {
            json!({
                "id": line, "udid": line, "name": line.replace('_', " "), "platform": "android", "state": "shutdown", "osVersion": "Android AVD",
                "model": line, "avdName": line, "isEmulator": true, "canStream": true
            })
        })
        .collect()
}

/// The size of a PNG or JPEG, or 0 by 0 when it is neither.
pub fn image_dimensions(bytes: &[u8]) -> (u32, u32) {
    if bytes.len() < 24 {
        return (0, 0);
    }
    let be32 = |at: usize| u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]);
    let be16 = |at: usize| u32::from(u16::from_be_bytes([bytes[at], bytes[at + 1]]));
    if bytes[..4] == [0x89, 0x50, 0x4e, 0x47] {
        return (be32(16), be32(20));
    }
    if bytes[..2] == [0xff, 0xd8] {
        let mut at = 2;
        while at + 9 < bytes.len() {
            if bytes[at] != 0xff {
                break;
            }
            let marker = bytes[at + 1];
            let length = be16(at + 2) as usize;
            if length < 2 {
                break;
            }
            if (0xc0..=0xc2).contains(&marker) {
                return (be16(at + 7), be16(at + 5));
            }
            at += 2 + length;
        }
    }
    (0, 0)
}

/// `String(Math.min(size - 1, Math.round(value * size)))`: where a point of 0 to 1 lands on a screen.
pub(crate) fn pixel(value: f64, size: f64) -> String {
    js::number((size - 1.0).min(js::round(value * size)))
}

/// The Shift key of the native keyboard.
pub(crate) const HID_SHIFT: u32 = 0xe1;

/// US-QWERTY ASCII to a USB HID usage code and whether Shift is held.
pub(crate) fn hid_usage(c: char) -> Option<(u32, bool)> {
    Some(match c {
        'a'..='z' => (0x04 + (c as u32 - 'a' as u32), false),
        '1'..='9' => (0x1e + (c as u32 - '1' as u32), false),
        '0' => (0x27, false),
        '!' => (0x1e, true),
        '@' => (0x1f, true),
        '#' => (0x20, true),
        '$' => (0x21, true),
        '%' => (0x22, true),
        '^' => (0x23, true),
        '&' => (0x24, true),
        '*' => (0x25, true),
        '(' => (0x26, true),
        ')' => (0x27, true),
        '\n' | '\r' => (0x28, false),
        '\t' => (0x2b, false),
        ' ' => (0x2c, false),
        '-' => (0x2d, false),
        '_' => (0x2d, true),
        '=' => (0x2e, false),
        '+' => (0x2e, true),
        '[' => (0x2f, false),
        '{' => (0x2f, true),
        ']' => (0x30, false),
        '}' => (0x30, true),
        '\\' => (0x31, false),
        '|' => (0x31, true),
        ';' => (0x33, false),
        ':' => (0x33, true),
        '\'' => (0x34, false),
        '"' => (0x34, true),
        '`' => (0x35, false),
        '~' => (0x35, true),
        ',' => (0x36, false),
        '<' => (0x36, true),
        '.' => (0x37, false),
        '>' => (0x37, true),
        '/' => (0x38, false),
        '?' => (0x38, true),
        _ => return None,
    })
}

/// `a.localeCompare(b)`: Node compares with the root collation of the Unicode locale data.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| Collator::try_new(CollatorPreferences::default(), CollatorOptions::default()).expect("the compiled-in collation data loads"))
        .compare(a, b)
}
