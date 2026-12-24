//! What may leave this computer: the host's half of `contracts/telemetry-v1.json`. The Worker
//! that receives events drops anything else, so an event this does not pass is one it would not
//! keep. Here nothing is sent that the contract does not name: no path, no name, no text of a
//! chat, no key and no words of a model fit in a fixed list, a bounded number or a strict pattern.

use std::sync::LazyLock;

use bk_base::{Json, Map, Value};
use regex::Regex;

static CONTRACT: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("telemetry_host.json")).expect("the contract is JSON"));

/// How many events one batch may hold.
pub fn most_events() -> usize {
    CONTRACT.at("limits").whole("maxEvents").and_then(|count| usize::try_from(count).ok()).unwrap_or(50)
}

fn pattern(text: &str) -> Option<Regex> {
    Regex::new(text).ok()
}

/// Whether the value fits the spec: a name of a type in the contract, or a spec of its own.
fn fits(spec: &Value, value: &Value) -> bool {
    let named = spec.text("type").and_then(|name| CONTRACT.at("types").object(name).map(|_| CONTRACT.at("types").at(name)));
    let spec = named.unwrap_or(spec);
    let kind = spec.text("kind").or_else(|| spec.text("type")).unwrap_or_default();
    match kind {
        "integer" => bk_base::json::whole(value)
            .is_some_and(|number| value.is_number() && number >= spec.whole("min").unwrap_or(i64::MIN) && number <= spec.whole("max").unwrap_or(i64::MAX)),
        "boolean" | "bool" => value.is_boolean(),
        "pattern" => value.as_str().zip(spec.text("pattern")).is_some_and(|(text, source)| pattern(source).is_some_and(|re| re.is_match(text))),
        "enum" => value.as_str().is_some_and(|text| spec.list("values").iter().any(|allowed| allowed.as_str() == Some(text))),
        _ => false,
    }
}

/// An event as the contract allows it: its name must be there, every property must fit its
/// spec (one that does not is dropped), and every required one must be there (else the event is).
pub fn shape(name: &str, props: &Map) -> Option<Map> {
    let spec = CONTRACT.at("events").at(name).object("props")?;
    let mut kept = Map::new();
    for (key, value) in props {
        if let Some(prop) = spec.get(key)
            && fits(prop, value)
        {
            kept.insert(key.clone(), value.clone());
        }
    }
    spec.iter().all(|(key, prop)| !prop.yes("required") || kept.contains_key(key)).then_some(kept)
}

/// The names of the events the host may send.
pub fn event_names() -> Vec<String> {
    CONTRACT.object("events").map(|events| events.keys().cloned().collect()).unwrap_or_default()
}
