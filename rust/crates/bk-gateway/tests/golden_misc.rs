//! Replays the golden vectors of the image limit (`providers/shared/images.mjs`) and of the Claude session id
//! (`harness/claude.mjs` sessionIdFor).
mod common;

use bk_gateway::{
    images::{ImageCapState, ImageSlots, cap_images},
    seams::session_id_for,
};
use common::{golden, recorded, same};
use serde_json::{Value, json};

#[test]
fn the_image_limit() {
    for case in golden("misc-cap-images") {
        let (max, keep) = (case["max"].as_u64().unwrap_or(0) as usize, case["keep"].as_u64().unwrap_or(0) as usize);
        let mut state = ImageCapState::default();
        let stateful = case["stateful"] == true;
        let mut base: Vec<String> = Vec::new();
        for (n, step) in case["steps"].as_array().into_iter().flatten().enumerate() {
            if let Some(lists) = step["lists"].as_array() {
                base = lists.iter().map(|each| each.as_str().unwrap_or("").to_owned()).collect();
            }
            let mut shape = base.clone();
            shape.extend((0..n * 3).map(|_| "1".to_owned()));
            let lists: Vec<ImageSlots> = shape
                .iter()
                .enumerate()
                .map(|(i, images)| ImageSlots { key: format!("k{i}"), images: images.chars().map(|image| image == '1').collect() })
                .collect();
            let found = cap_images(&lists, max, keep, stateful.then_some(&mut state));
            let mut left = found.map(|mut positions| {
                positions.sort_unstable();
                positions.into_iter().map(|(i, j)| json!([i, j])).collect::<Vec<_>>()
            });
            // JavaScript answers null when the limit leaves nothing out; so does Rust.
            let got = json!({"left": left.take(), "evicted": if stateful { json!(state.evicted.iter().collect::<Vec<_>>()) } else { Value::Null }});
            let want = json!({"left": step["left"], "evicted": step["evicted"]});
            same(&json!({"max": max, "keep": keep, "stateful": stateful, "step": n}), &got, &want);
        }
    }
}

#[test]
fn session_ids() {
    for case in golden("misc-session-id") {
        let first = recorded(&case["first"]);
        let got = session_id_for(case["system"].as_str().unwrap_or("null"), Some(&first).filter(|first| !first.is_null()));
        // A system that is not text is not a case the gateway builds (it joins the texts it finds).
        if case["system"].is_string() {
            same(&case, &json!(got), &case["o"]);
        }
    }
}
