//! Replays the golden vectors of who runs a chat's turns (`Harness.via`) and of what the harness is given to run a
//! selection (`Harness.session`, in `harness/index.mjs`).
mod common;

use std::collections::HashMap;

use bk_gateway::{
    copilot::CopilotApi,
    plans::{SessionInput, Via, harness_field, session, via},
};
use common::{golden, same};
use serde_json::{Value, json};

/// Copilot's "auto" has the route of its other models here: the JavaScript left it to the Copilot runtime.
#[test]
fn who_runs_the_turns() {
    for case in golden("session-via") {
        let mut registered: Vec<String> = case["registered"].as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect();
        registered.push(case["owner"].as_str().unwrap_or("").to_owned());
        let has = |id: &str| registered.iter().any(|each| each == id);
        let app = Via { registered: &has, host: has("copilot"), relay: case["relay"] == true };
        let got = via(case["owner"].as_str().unwrap_or(""), harness_field(case["choice"].as_str().unwrap_or("")), &app);
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

fn api(name: &str) -> CopilotApi {
    match name {
        "messages" => CopilotApi::Messages,
        "responses" => CopilotApi::Responses,
        _ => CopilotApi::Completions,
    }
}

#[test]
fn what_the_harness_is_given() {
    let catalog: Vec<Value> = golden_catalog();
    for case in golden("session-config") {
        let input = &case["i"];
        let owner = input["owner"].as_str().unwrap_or("");
        let keyed: Vec<(String, String)> = input["keyed"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|pair| (pair[0].as_str().unwrap_or("").to_owned(), pair[1].as_str().unwrap_or("").to_owned()))
            .collect();
        let apis: HashMap<String, CopilotApi> =
            input["apis"].as_object().into_iter().flatten().map(|(id, name)| (id.clone(), api(name.as_str().unwrap_or("")))).collect();
        let selection = {
            let mut selection = input["selection"].clone();
            selection["provider"] = owner.into();
            selection
        };
        let owner_api = input["apiFor"][owner].get(selection["model"].as_str().unwrap_or("")).and_then(Value::as_str);
        let supplied = catalog.clone();
        let none = |_: &str| None;
        let result = session(&SessionInput {
            base: "http://127.0.0.1:4242",
            secret: "SECRET",
            selection: &selection,
            owner,
            owner_api,
            route: input["route"].as_str().unwrap_or(""),
            session_id: input["sessionId"].as_str(),
            catalog: &supplied,
            keyed: &keyed,
            copilot: input["copilot"] == true,
            apis: &apis,
            alias: &none,
        });
        let got = match result {
            Ok(value) => json!({"ok": value}),
            Err(error) => json!({"error": error.to_string()}),
        };
        same(&case["name"], &got, &case["o"]);
    }
}

/// The catalog the generator gave every case, with each model's provider (it is not in the vectors, which would
/// repeat it hundreds of times).
fn golden_catalog() -> Vec<Value> {
    golden("session-catalog")
}
