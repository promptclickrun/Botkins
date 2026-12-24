//! The relay link against the JavaScript one: the same scenarios (tests/gen/relay.mjs) play against both, and each step must have done the
//! same: the sockets it opened, what it wrote on them, what it told its owner, what it asked of the handler.

mod common;

use bk_base::{Json, Value, json};

use common::relay::Rig;

/// The part of a result that does not change from run to run (an install address has a nonce and a signature in it).
fn steady(value: &mut Value) {
    if let Some(url) = value.pointer_mut("/value/url")
        && let Some(text) = url.as_str()
    {
        *url = Value::String(text.split("?state=").next().unwrap_or_default().to_owned());
    }
}

fn expected_step(step: &Value, dead: &[usize]) -> Value {
    let mut step = step.clone();
    if let Some(pressure) = step.get_mut("pressure").and_then(Value::as_object_mut) {
        pressure.shift_remove("queuedFrames");
    }
    if let Some(step) = step.as_object_mut() {
        step.shift_remove("installations");
    }
    // A socket that is gone is told to close all the same by the JavaScript; here the order goes nowhere, so it is not written down.
    if let Some(wire) = step.get_mut("wire").and_then(Value::as_object_mut) {
        for id in dead {
            let key = id.to_string();
            if let Some(lines) = wire.get_mut(&key).and_then(Value::as_array_mut) {
                lines.retain(|line| !line.as_str().is_some_and(|line| line.starts_with("close:")));
                if lines.is_empty() {
                    wire.shift_remove(&key);
                }
            }
        }
    }
    if let Some(results) = step.get_mut("results").and_then(Value::as_array_mut) {
        results.iter_mut().for_each(steady);
    }
    step
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn the_rust_link_does_what_the_javascript_one_does() {
    let cases = common::load("relay");
    assert!(cases.len() > 100);
    let mut steps_checked = 0;
    for case in &cases {
        let name = case.text("name").unwrap_or_default();
        let mut rig = Rig::new(case.at("setup"));
        for (index, step) in case.list("steps").iter().enumerate() {
            let mut got = rig.step(step).await;
            let want = &case.list("out")[index];
            let mut want = expected_step(want, rig.dead());
            if got.get("skipped").is_none() {
                if let Some(results) = got.get_mut("results").and_then(Value::as_array_mut) {
                    results.iter_mut().for_each(steady);
                }
                // The wire of a dead socket loses its close order here as well.
                if let Some(wire) = got.get_mut("wire").and_then(Value::as_object_mut) {
                    wire.retain(|_, lines| !lines.as_array().is_some_and(Vec::is_empty));
                }
            }
            if want.get("skipped").is_some() {
                want = json!({"skipped": true});
            }
            assert!(
                common::same_json(&want, &got),
                "{name}, step {index} ({step})\n  at {}\n  JavaScript: {want}\n  Rust:       {got}",
                common::first_difference(&want, &got)
            );
            steps_checked += 1;
        }
        rig.stop();
    }
    assert!(steps_checked > 4000, "{steps_checked} steps");
}
