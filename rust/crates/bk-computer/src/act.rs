//! One action on a window: what is accepted, what the driver is given for it, and how it is said to the person.
//!
//! Follows `summarizeAction`, `validateActArgs` and `buildDriverActArgs` in computer-use.mjs.

use bk_base::{Error, Json, Map, Result, Value, js, json};

use crate::tree::format_visible_text;

/// The actions `computer_act` takes.
pub const ACTIONS: [&str; 9] = ["click", "double_click", "right_click", "type_text", "press_key", "hotkey", "scroll", "drag", "set_value"];
/// How an action reaches the app.
pub const DELIVERY_MODES: [&str; 2] = ["background", "foreground"];
/// Actions that are never remembered as allowed, and never go by coordinates.
pub const NON_REMEMBERED: [&str; 4] = ["type_text", "set_value", "hotkey", "press_key"];

/// An action in a few words.
pub fn summarize_action(args: &Value) -> String {
    let present = |key: &str| args.has(key) && !args.at(key).is_null();
    let target = if json::truthy(args.at("element_token")) {
        format!("element {}", js::string(args.at("element_token")))
    } else if let (Some(role), Some(_)) = (args.text("role"), args.text("label")) {
        format!("{role} \"{}\"", format_visible_text(args.at("label"), 80).replace('"', "'"))
    } else if present("x") && present("y") {
        let round = |key: &str| js::number(js::round(js::to_number(args.at(key))));
        format!("({}, {})", round("x"), round("y"))
    } else {
        format!("PID {}", if args.has("pid") { js::string(args.at("pid")) } else { "undefined".into() })
    };
    let pid = if args.has("pid") { js::string(args.at("pid")) } else { "undefined".into() };
    let action = args.text("action").unwrap_or_default();
    match action {
        "click" => format!("Click {target}"),
        "double_click" => format!("Double-click {target}"),
        "right_click" => format!("Right-click {target}"),
        "type_text" => format!("Type into {target}"),
        "set_value" => format!("Set value on {target}"),
        "press_key" => format!("Press {} in PID {pid}", if present("key") { js::string(args.at("key")) } else { "key".into() }),
        "hotkey" => {
            let keys: Vec<String> = args.list("keys").iter().map(|key| if key.is_null() { String::new() } else { js::string(key) }).collect();
            format!("Press {} in PID {pid}", keys.join("+"))
        }
        "scroll" => format!("Scroll {target}"),
        "drag" => format!("Drag in PID {pid}"),
        other => format!("{} on {target}", if args.has("action") { other.to_owned() } else { "undefined".into() }),
    }
}

fn finite(value: &Value) -> bool {
    value.is_number()
}

/// Checks an action as the person's tool call gave it, and fills in how it is delivered.
pub fn validate_act_args(args: &Value) -> Result<Value> {
    if !args.is_object() {
        return Err(Error::new("Provide an action object."));
    }
    let action = args.text("action").filter(|action| ACTIONS.contains(action));
    let Some(action) = action else {
        let said = if args.has("action") { js::string(args.at("action")) } else { "undefined".into() };
        return Err(Error::new(format!("Unsupported action \"{said}\". Use one of: {}.", ACTIONS.join(", "))));
    };
    if args.whole("pid").is_none_or(|pid| pid < 1) {
        return Err(Error::new("pid must be a positive integer."));
    }
    let mode = if args.at("delivery_mode").is_null() { Value::String("background".into()) } else { args.at("delivery_mode").clone() };
    if !mode.as_str().is_some_and(|mode| DELIVERY_MODES.contains(&mode)) {
        return Err(Error::new("delivery_mode must be \"background\" or \"foreground\"."));
    }
    if args.has("element_token") && args.at("element_token").as_str().is_none_or(|token| js::trim(token).is_empty()) {
        return Err(Error::new("element_token must be a non-empty string."));
    }
    if (action == "type_text" || action == "set_value") && args.text("text").is_none() {
        return Err(Error::new(format!("{action} requires text.")));
    }
    if action == "press_key" && args.text("key").is_none_or(|key| js::trim(key).is_empty()) {
        return Err(Error::new("press_key requires key."));
    }
    let keys = args.at("keys").as_array();
    if action == "hotkey" && !keys.is_some_and(|keys| !keys.is_empty() && keys.iter().all(|key| key.as_str().is_some_and(|key| !js::trim(key).is_empty()))) {
        return Err(Error::new("hotkey requires a non-empty keys array."));
    }
    if action == "drag" && !["x", "y", "to_x", "to_y"].iter().all(|key| finite(args.at(key))) {
        return Err(Error::new("drag requires finite x, y, to_x, and to_y coordinates."));
    }
    if NON_REMEMBERED.contains(&action) && (args.has("x") || args.has("y")) {
        return Err(Error::new("Use an accessibility token or verified focus for keyboard input, not coordinates."));
    }
    if action == "hotkey" && keys.is_some_and(|keys| keys.len() > 6) {
        return Err(Error::new("Use at most six keys."));
    }
    let mut out = args.as_object().cloned().unwrap_or_default();
    if action == "hotkey" {
        out.insert("keys".into(), Value::Array(keys.cloned().unwrap_or_default()));
    }
    out.insert("delivery_mode".into(), mode);
    Ok(Value::Object(out))
}

/// What the driver is given for an action: the same pid and window, and the control it resolved to.
pub fn build_driver_act_args(args: &Value, effective_token: Option<&str>, window: Option<&Value>) -> Value {
    let mut out = Map::new();
    out.insert("pid".into(), args.at("pid").clone());
    out.insert("delivery_mode".into(), args.at("delivery_mode").clone());
    if let Some(window) = window {
        out.insert("window_id".into(), window.clone());
    }
    let copy = |out: &mut Map, from: &str, to: &str| {
        if args.has(from) {
            out.insert(to.into(), args.at(from).clone());
        }
    };
    let token = |out: &mut Map| {
        if let Some(token) = effective_token {
            out.insert("element_token".into(), token.into());
        }
    };
    let point = |out: &mut Map| {
        copy(out, "x", "x");
        copy(out, "y", "y");
    };
    match args.text("action").unwrap_or_default() {
        "click" | "double_click" | "right_click" => {
            token(&mut out);
            point(&mut out);
        }
        "type_text" => {
            copy(&mut out, "text", "text");
            if !args.has("text") {
                out.insert("text".into(), Value::Null);
            }
            token(&mut out);
            point(&mut out);
        }
        "set_value" => {
            copy(&mut out, "text", "value");
            token(&mut out);
        }
        "press_key" => {
            copy(&mut out, "key", "key");
            token(&mut out);
            point(&mut out);
        }
        "hotkey" => {
            copy(&mut out, "keys", "keys");
            token(&mut out);
            point(&mut out);
        }
        "scroll" => {
            let number = |key: &str| args.at(key).as_f64().unwrap_or(0.0);
            let (dx, dy) = (number("delta_x"), number("delta_y"));
            let given = args.text("direction").filter(|direction| ["up", "down", "left", "right"].contains(direction));
            let (direction, primary) = match given {
                Some(direction) => (direction, if direction == "up" || direction == "down" { dy.abs() } else { dx.abs() }),
                None if dx.abs() > dy.abs() => (if dx < 0.0 { "left" } else { "right" }, dx.abs()),
                None => (if dy < 0.0 { "up" } else { "down" }, dy.abs()),
            };
            let raw = args.at("amount").as_f64().unwrap_or(primary);
            let amount = if raw > 0.0 { js::round(raw).clamp(1.0, 50.0) } else { 3.0 };
            out.insert("direction".into(), direction.into());
            out.insert("amount".into(), json::number(amount));
            token(&mut out);
            point(&mut out);
        }
        "drag" => {
            let first = |a: &str, b: &str| {
                if !args.at(a).is_null() {
                    Some(args.at(a))
                } else if args.has(b) {
                    Some(args.at(b))
                } else {
                    None
                }
            };
            if let Some(from) = first("from_x", "x") {
                out.insert("from_x".into(), from.clone());
            }
            if let Some(from) = first("from_y", "y") {
                out.insert("from_y".into(), from.clone());
            }
            copy(&mut out, "to_x", "to_x");
            copy(&mut out, "to_y", "to_y");
        }
        _ => {}
    }
    Value::Object(out)
}

/// Whether the action is one of those that go through the keyboard.
pub fn is_keyboard(action: &str) -> bool {
    NON_REMEMBERED.contains(&action)
}
