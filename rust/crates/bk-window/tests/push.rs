//! The messages of the window, against what `window-push.mjs` sends for the same states.
//! `tests/golden/push.json` holds scripts of states, and what the JavaScript sent for each.

use bk_base::{Json, Map, Value, json};
use bk_proto::shell::{ListPatch, Patch};
use bk_window::{
    held::Held,
    push::{Pusher, Step},
};

/// What the shell does with a patch: it holds the state, and makes the whole from it.
#[derive(Default)]
struct Shell {
    state: Map,
}

impl Shell {
    fn take(&mut self, patch: &Patch) -> Value {
        if patch.base == 0 {
            self.state.clear();
        }
        for (name, value) in &patch.set {
            self.state.insert(name.clone(), value.clone());
        }
        for name in &patch.gone {
            self.state.shift_remove(name);
        }
        for (name, list) in &patch.lists {
            let same_order = !list.has("order");
            let mut list: ListPatch = serde_json::from_value(list.clone()).expect("a list patch");
            let held = self.state.get(name).and_then(Value::as_array).cloned().unwrap_or_default();
            if same_order {
                list.order = held.iter().map(|row| row.at("id").clone()).collect();
            }
            let rows = list
                .order
                .iter()
                .map(|id| list.items.iter().chain(&held).find(|row| row.at("id") == id).cloned().expect("a row for each id"))
                .collect::<Vec<_>>();
            self.state.insert(name.clone(), Value::Array(rows));
        }
        self.state.insert("seq".into(), patch.seq.into());
        Value::Object(self.state.clone())
    }
}

fn scripts() -> Map {
    serde_json::from_str(include_str!("golden/push.json")).expect("the golden file")
}

#[test]
fn the_window_is_sent_what_the_javascript_sends() {
    let mut cases = 0;
    for (name, steps) in scripts() {
        let (mut held, mut pusher, mut shell) = (Held::default(), Pusher::default(), Shell::default());
        for (at, step) in steps.as_array().expect("steps").iter().enumerate() {
            let visible = step.yes("vis");
            if let Some(state) = step.get("state").filter(|state| state.is_object()) {
                held.take(state);
            }
            let sent = step.list("out");
            let made = pusher.step(&held, visible);
            let at = format!("{name}, step {at}");
            match (made, sent.first()) {
                (Step::Nothing, None) => {}
                (Step::State(patch), Some(expected)) if expected.text("k") == Some("state") => {
                    assert_eq!(shell.take(&patch), *expected.at("state"), "{at}");
                }
                (Step::Hot(message), Some(expected)) if expected.text("k") == Some("hot") => {
                    assert_eq!(message, *expected.at("message"), "{at}");
                }
                (made, expected) => panic!("{at}: made {made:?}, the javascript sent {expected:?}"),
            }
            cases += 1;
        }
    }
    assert!(cases > 30, "{cases} steps");
}

#[test]
fn the_numbers_go_on_from_the_one_that_is_given() {
    let mut held = Held::default();
    held.put("theme", json!("dark"));
    let mut pusher = Pusher::after(41);
    let Step::State(first) = pusher.step(&held, true) else { panic!("a state") };
    held.put("theme", json!("light"));
    let Step::State(second) = pusher.step(&held, true) else { panic!("a change") };
    assert_eq!(((first.seq, first.base), (second.seq, second.base)), ((42, 0), (43, 42)));
}
