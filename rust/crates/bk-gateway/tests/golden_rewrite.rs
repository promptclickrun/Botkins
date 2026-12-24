//! Replays the golden vectors of the request rewrites (`harness/gateway.mjs` clampOutput and applyLongCache) and of
//! the Botkins session helpers (`harness/botkins-sessions.mjs`).
mod common;

use bk_gateway::{
    request_prompt::Api,
    rewrite::{apply_long_cache, clamp_output},
    sessions::{connection_route, is_warming_request},
};
use common::{api_of, golden, recorded, same};
use serde_json::{Value, json};

#[test]
fn clamping() {
    for case in golden("rewrite-clamp") {
        // A cap that is not a whole number above zero is no cap; the signature takes only those.
        let max = recorded(&case["max"]).as_u64().filter(|max| *max > 0 && case["max"].is_u64());
        let mut body = case["body"].clone();
        clamp_output(&mut body, max);
        same(&case, &json!({"ok": body}), &case["o"]);
    }
}

#[test]
fn long_cache() {
    for case in golden("rewrite-long-cache") {
        let mut body = case["body"].clone();
        apply_long_cache(&mut body, api_of(case["api"].as_str().unwrap_or("")), case["path"].as_str().unwrap_or(""));
        same(&case, &json!({"ok": body}), &case["o"]);
    }
}

#[test]
fn warming() {
    for case in golden("rewrite-warming") {
        let api = match case["api"].as_str() {
            Some("responses") => Api::Responses,
            Some("messages") => Api::Messages,
            _ => Api::Chat,
        };
        let got = is_warming_request(&case["body"], api);
        // A body the JS could not read at all (`{ length: 1 }` and the like) answers an error there and false here.
        if case["o"].is_object() {
            assert!(!got, "case {case}");
        } else {
            same(&case, &json!(got), &case["o"]);
        }
    }
}

#[test]
fn routes() {
    for case in golden("rewrite-routes") {
        let got = connection_route(case["path"].as_str().unwrap_or("")).map_or(Value::Null, |each| json!({"connection": each.connection, "rest": each.rest}));
        same(&case, &got, &case["o"]);
    }
}
