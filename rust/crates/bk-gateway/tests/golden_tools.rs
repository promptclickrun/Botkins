//! Replays the golden vectors of the tool schema measures (`tool-schema-size.mjs`).
mod common;

use bk_gateway::tool_schema::{payload_tools, request_context_breakdown, request_metrics, request_tool_schema};
use common::{golden, recorded, same};
use serde_json::{Value, json};

fn list(value: &Value) -> Value {
    json!({"ok": value})
}

fn tools_of(value: &Value) -> Option<Vec<Value>> {
    payload_tools(value)
}

#[test]
fn payloads() {
    for case in golden("tools-payload") {
        let payload = &case["i"];
        let tools = tools_of(payload);
        let (schema, breakdown) = request_metrics(payload);
        assert_eq!(schema, request_tool_schema(tools.as_deref()));
        assert_eq!(breakdown, request_context_breakdown(payload));
        let got = json!({
            "tools": tools.as_ref().map_or_else(|| json!({"ok": null}), |tools| list(&Value::Array(tools.clone()))),
            "breakdown": list(&breakdown.unwrap_or(Value::Null)),
            "schema": list(&schema.unwrap_or(Value::Null)),
        });
        same(&case["i"], &got, &case["o"]);
    }
}

#[test]
fn schemas() {
    for case in golden("tools-schema") {
        let tools = recorded(&case["i"]);
        let got = list(&request_tool_schema(tools.as_array().map(Vec::as_slice)).unwrap_or(Value::Null));
        same(&case, &got, &case["o"]);
    }
}
