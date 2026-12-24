//! Replays the golden vectors of the plan tables (`harness/index.mjs`, `connections.mjs`, `engines.mjs`, `modelnames.mjs`, `model-speed.mjs`).
mod common;

use bk_gateway::chatgpt::{is_astra_63, tier_rejected};
use bk_gateway::copilot::{CopilotApi, copilot_api};
use bk_gateway::plans::*;
use common::{golden, golden_one, same};
use serde_json::{Value, json};

fn none(_: &str) -> Option<String> {
    None
}

#[test]
fn friendly_names() {
    for case in golden("plans-friendly") {
        let got = friendly_model(case["i"].as_str().unwrap_or_default(), &none);
        same(&case, &json!(got), &case["o"]);
    }
}

#[test]
fn gateway_models() {
    for case in golden("plans-gateway-model") {
        let compat = (!case["i"]["compat"].is_null()).then(|| case["i"]["compat"].clone());
        let mut got = gateway_model(&case["i"]["model"], compat.as_ref(), &none);
        // The JavaScript host left the prompt's own limit out.
        let prompt = got.as_object_mut().and_then(|fields| fields.shift_remove("maxPrompt"));
        assert_eq!(prompt.as_ref(), case["i"]["model"].get("maxPrompt"));
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn plan_models() {
    for case in golden("plans-plan-model") {
        same(&case, &plan_model("prov", &case["i"], &none), &case["o"]);
    }
}

fn api_name(api: CopilotApi) -> &'static str {
    match api {
        CopilotApi::Messages => "messages",
        CopilotApi::Responses => "responses",
        CopilotApi::Completions => "completions",
    }
}

#[test]
fn constants() {
    let want = golden_one("plans-constants");
    let mut plans = serde_json::Map::new();
    for plan in gateway_plans() {
        let mut entry = json!({"name": plan.name, "title": plan.title, "api": plan.api, "path": plan.path});
        if let Some(compat) = plan.compat {
            entry["compat"] = compat;
        }
        if plan.speed {
            entry["speed"] = true.into();
        }
        plans.insert(plan.id.into(), entry);
    }
    same(&Value::Null, &Value::Object(plans), &want["gatewayPlans"]);

    let mut connections = serde_json::Map::new();
    for each in copilot_connections() {
        let mut entry = json!({"name": each.name, "title": each.title, "api": each.wire});
        if each.auth_header {
            entry["authHeader"] = true.into();
        }
        if let Some(compat) = each.compat {
            entry["compat"] = compat;
        }
        connections.insert(api_name(each.api).into(), entry);
    }
    same(&Value::Null, &Value::Object(connections), &want["copilotConnections"]);

    let mut plans = serde_json::Map::new();
    for plan in PLANS {
        let mut entry = json!({"name": plan.name, "type": plan.kind});
        if let Some(wire) = plan.wire_api {
            entry["wireApi"] = wire.into();
        }
        entry["path"] = plan.path.into();
        if plan.speed {
            entry["speed"] = true.into();
        }
        plans.insert(plan.id.into(), entry);
    }
    same(&Value::Null, &Value::Object(plans), &want["plans"]);

    for case in want["keyConnections"].as_array().into_iter().flatten() {
        let api = case["i"][1].as_str().unwrap_or("");
        same(case, &json!(key_connection(case["i"][0].as_str().unwrap_or(""), api)), &case["o"]);
    }
    for case in want["transport"].as_array().into_iter().flatten() {
        let got = transport_label(case["i"].as_str().unwrap_or("")).map_or(Value::Null, Value::from);
        same(case, &got, &case["o"]);
    }
}

#[test]
fn copilot_apis() {
    for case in golden("plans-copilot-api") {
        let endpoints: Vec<String> = case["i"][1].as_array().into_iter().flatten().filter_map(|each| each.as_str().map(str::to_owned)).collect();
        let id = case["i"][0].as_str().unwrap_or("");
        same(&case, &json!(api_name(copilot_api(id, &endpoints))), &case["o"]);
    }
}

#[test]
fn engines() {
    for case in golden("plans-engines") {
        let got = normalize_harness_engine(&case["i"]).map_or(Value::Null, Value::from);
        same(&case, &got, &case["o"]);
    }
    for case in golden("plans-migrate") {
        let mut row = case["i"].clone();
        migrate_harness_row(&mut row);
        same(&case, &row, &case["o"]);
    }
}

#[test]
fn speed() {
    let want = golden_one("plans-speed");
    for case in want["astra"].as_array().into_iter().flatten() {
        same(case, &json!(is_astra_63(&case["i"])), &case["o"]);
    }
    for case in want["tier"].as_array().into_iter().flatten() {
        same(case, &json!(tier_rejected(case["i"].as_str().unwrap_or(""))), &case["o"]);
    }
}
