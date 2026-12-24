//! Replays what the model-reply reader answered.

mod common;

use bk_proactive::model_json::*;
use common::{arg, replay, text};

#[test]
fn model_json_does_what_javascript_did() {
    replay("model", |case| {
        let reason = arg(&case.a, 1).as_str();
        match case.f.as_str() {
            "parseModelJson" => Some(Ok(parse_model_json(text(&case.a, 0), reason).unwrap_or(bk_base::Value::Null))),
            "safeStopReason" => Some(Ok(safe_stop_reason(arg(&case.a, 0).as_str()).into())),
            _ => None,
        }
    });
}
