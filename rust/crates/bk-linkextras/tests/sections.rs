//! Chat sections and message pins: the scenarios `tests/generate.mjs` ran through the JavaScript.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_linkextras::{NoLink, Pins, Sections};
use common::{World, check, golden, rename_ids};

#[test]
fn sections_and_pins_end_where_the_javascript_ended() {
    let scenarios = golden("sections");
    assert!(scenarios.len() >= 4);
    for scenario in &scenarios {
        let world = World::new();
        world.chats(scenario.list("chats"));
        world.ws.set_team(scenario.at("team").clone());
        let sections = Sections::new(&world.ws, Arc::new(NoLink));
        let pins = Pins::new(&world.ws, Arc::new(NoLink));
        // The ids made here, in the order they were made; the file calls them @1, @2…
        let mut made: Vec<String> = Vec::new();
        for (number, step) in scenario.list("steps").iter().enumerate() {
            let label = format!("{} step {number} {} {}", scenario.at("name"), step.at("call"), step.at("args"));
            let pairs: Vec<(String, String)> = made.iter().enumerate().map(|(index, id)| (id.clone(), format!("@{}", index + 1))).collect();
            let back = |id: &Value| -> Value {
                id.as_str()
                    .and_then(|id| id.strip_prefix('@'))
                    .and_then(|n| n.parse::<usize>().ok())
                    .and_then(|n| made.get(n - 1))
                    .map_or_else(|| id.clone(), |own| Value::String(own.clone()))
            };
            let args: Vec<Value> = step
                .list("args")
                .iter()
                .map(|arg| if let Value::Array(items) = arg { Value::Array(items.iter().map(&back).collect()) } else { back(arg) })
                .collect();
            // What the JavaScript was given: `$undefined` is no argument at all.
            let given = |at: usize| args.get(at).filter(|value| value.as_str() != Some("$undefined"));
            let person = args.first().and_then(Value::as_str).unwrap_or("owner");
            let outcome: Result<Value, String> = match step.text("call").unwrap_or_default() {
                "add" => sections
                    .add(person, given(1), given(2), given(3))
                    .map_err(|error| error.message().to_owned())
                    .inspect(|id| made.push(id.as_str().unwrap_or_default().to_owned()))
                    .map(|_| json!(format!("@{}", made.len()))),
                "rename" => sections.rename(person, given(1), given(2), given(3)).map_err(|error| error.message().to_owned()),
                "remove" => sections.remove(person, given(1)).map_err(|error| error.message().to_owned()),
                "order" => sections.order(person, given(1)).map_err(|error| error.message().to_owned()),
                "set" => sections.set(person, given(1), given(2)).map_err(|error| error.message().to_owned()),
                "matches" => Ok(Value::Object(sections.matches(&sections.candidates()))),
                "pin" => pins.set(person, given(1), given(2), given(3), given(4), given(5)).map_err(|error| error.message().to_owned()),
                other => panic!("no call {other}"),
            };
            let pairs: Vec<(String, String)> =
                if made.len() > pairs.len() { made.iter().enumerate().map(|(index, id)| (id.clone(), format!("@{}", index + 1))).collect() } else { pairs };
            match (outcome, step.get("error")) {
                (Ok(got), None) => {
                    let got = if step.text("call") == Some("matches") { rename_ids(&got, &pairs) } else { got };
                    check(&label, &got, step.at("expect"));
                }
                (Err(got), Some(want)) => check(&label, &json!(got), want),
                (got, _) => panic!("{label}: got {got:?}, the JavaScript gave {:?} {:?}", step.get("expect"), step.get("error")),
            }
            let mut team = rename_ids(&world.ws.team(), &pairs);
            clear_pin_times(&mut team);
            check(&format!("{label}: the team"), &team, step.at("team"));
        }
    }
}

/// `pinnedAt` is the time of the call: the file holds "$now" for it.
fn clear_pin_times(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, inner) in map.iter_mut() {
                if key == "pinnedAt" && inner.as_f64().is_some_and(|time| time > 1e12) {
                    *inner = json!("$now");
                } else {
                    clear_pin_times(inner);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(clear_pin_times),
        _ => {}
    }
}
