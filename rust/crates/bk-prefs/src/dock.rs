//! The dock: what its setting may hold (desktop/dock.mjs, `dockField` and `savedDock`). Where its
//! window stands is the shell's part, which loads the same dock.mjs and dock-window.mjs as before.
//! `contracts/dock-v1.json` has the cases both hosts answer alike.

use bk_base::{Json, Result, Value, json, refuse};

use crate::util::plain;

pub const DOCK_STYLES: [&str; 3] = ["droplet", "composer", "roster"];
/// Never the bottom center: the system's own Dock and taskbar buttons are there.
pub const DOCK_PLACES: [&str; 5] = ["top", "left", "right", "bottom-left", "bottom-right"];
const FIELDS: [&str; 6] = ["enabled", "style", "place", "along", "spot", "display"];

/// A new dock: off, a droplet, at the top center.
pub fn default_dock() -> Value {
    json!({"enabled": false, "style": "droplet", "place": "top", "along": 0.5, "spot": null, "display": null})
}

/// A share of an edge or a screen, 0 to 1, with four decimals. A whole number stays one, as JavaScript writes it.
fn share(value: &Value) -> Option<Value> {
    let number = value.as_f64().filter(|number| (0.0..=1.0).contains(number))?;
    let rounded = (number * 10_000.0 + 0.5).floor() / 10_000.0;
    Some(if rounded.fract() == 0.0 { json!(rounded as i64) } else { json!(rounded) })
}

fn screen_id(text: &str) -> bool {
    let digits = text.strip_prefix('-').unwrap_or(text);
    (1..=20).contains(&digits.len()) && digits.bytes().all(|byte| byte.is_ascii_digit())
}

/// Checks a change to the dock against what it is, and gives the whole setting. `None` is nothing to change.
/// Choosing a place starts it in the middle of that edge, and the droplet leaves the spot it had.
pub fn dock_field(value: Option<&Value>, current: &Value) -> Result<Value> {
    let mut next = default_dock();
    for field in FIELDS {
        if current.has(field) {
            next[field] = current.at(field).clone();
        }
    }
    let Some(value) = value else { return Ok(next) };
    let Some(fields) = value.as_object().filter(|_| plain(value)) else { refuse!("Dock settings must be an object.") };
    if let Some(unknown) = fields.keys().find(|key| !FIELDS.contains(&key.as_str())) {
        refuse!("Unknown dock setting \"{unknown}\".");
    }
    if fields.has("enabled") {
        let Some(enabled) = fields.at("enabled").as_bool() else { refuse!("Dock enabled must be true or false.") };
        next["enabled"] = enabled.into();
    }
    if fields.has("style") {
        let Some(style) = fields.at("style").as_str().filter(|style| DOCK_STYLES.contains(style)) else { refuse!("Choose Droplet, Composer or Roster.") };
        next["style"] = style.into();
    }
    if fields.has("place") {
        let Some(place) = fields.at("place").as_str().filter(|place| DOCK_PLACES.contains(place)) else {
            refuse!("Choose where the dock sits: top, left, right, bottom left or bottom right.")
        };
        next["place"] = place.into();
        next["along"] = json!(0.5);
        next["spot"] = Value::Null;
    }
    if fields.has("along") {
        let Some(along) = share(fields.at("along")) else { refuse!("The dock's position is a number from 0 to 1.") };
        next["along"] = along;
    }
    if fields.has("spot") {
        let spot = fields.at("spot");
        next["spot"] = match (spot.is_null(), share(spot.at("x")), share(spot.at("y"))) {
            (true, ..) => Value::Null,
            (_, Some(x), Some(y)) if plain(spot) => json!({"x": x, "y": y}),
            _ => refuse!("The droplet's spot is two numbers from 0 to 1."),
        };
    }
    if fields.has("display") {
        let display = fields.at("display");
        if !display.is_null() && !display.as_str().is_some_and(screen_id) {
            refuse!("Choose one of this computer's screens.");
        }
        next["display"] = display.clone();
    }
    Ok(next)
}

/// A saved setting made whole, field by field: a damaged one costs only itself.
pub fn saved_dock(saved: Option<&Value>) -> Value {
    let mut next = default_dock();
    let Some(saved) = saved.filter(|saved| plain(saved)) else { return next };
    for field in FIELDS {
        if saved.has(field)
            && let Ok(checked) = dock_field(Some(&json!({ field: saved.at(field) })), &next)
        {
            next = checked;
        }
    }
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shared_cases_have_the_same_answers() {
        let contract: Value = serde_json::from_str(include_str!("../../../../contracts/dock-v1.json")).expect("the contract");
        assert_eq!(contract.at("default"), &default_dock());
        assert_eq!(contract.at("styles"), &json!(DOCK_STYLES));
        assert_eq!(contract.at("places"), &json!(DOCK_PLACES));
        let fields = contract.at("fields").as_array().expect("fields");
        let saved = contract.at("saved").as_array().expect("saved");
        assert!(fields.len() > 20 && saved.len() > 5);
        for case in fields {
            let value = case.as_object().and_then(|case| case.get("value"));
            match dock_field(value, case.at("current")) {
                Ok(out) => assert_eq!(&out, case.at("out"), "{case}"),
                Err(error) => assert_eq!(Some(error.to_string().as_str()), case.at("error").as_str(), "{case}"),
            }
        }
        for case in saved {
            assert_eq!(&saved_dock(case.as_object().and_then(|case| case.get("value"))), case.at("out"), "{case}");
        }
    }
}
