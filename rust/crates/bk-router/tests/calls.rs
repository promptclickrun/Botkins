//! What the router puts in the host's registry: its four calls, its two tools and what a chat is told.
//! (`testProjectRouting` and `jobUsage` are not here: they belong to the host's wiring.)

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_core::{Args, Call, Caller, Device, OWNER, Registry, ToolSource};
use bk_router::{
    fetch::HttpDecisionFetch,
    install::{install, router_brief, with_router},
    tools::OrchestrationTools,
};
use common::flow::{Flow, begin, decision};
use tokio_util::sync::CancellationToken;

fn call(flow: &Flow, method: &str, args: Vec<Value>, caller: Caller) -> Call {
    Call { ws: flow.ws.clone(), method: method.into(), args: Args(args), caller, cancel: CancellationToken::new() }
}

fn from(person: &str, kind: &str) -> Caller {
    Caller { person: person.into(), device: Some(Device { id: "d1".into(), kind: kind.into() }) }
}

async fn ask(registry: &Registry, call: Call) -> bk_base::Result<Value> {
    registry.dispatch(call).expect("the call is registered").await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_router_registers_its_calls_and_only_the_owner_manages_delegation_rules() {
    let flow = Flow::new("balanced", decision("balanced", 0.1)).await;
    let mut registry = Registry::default();
    // The flow's router is already the workspace's: a second one only fills the registry.
    let host = flow.router.clone();
    drop(host);
    let other = tempfile::tempdir().unwrap();
    let (ws, _) = common::host::open_in(other.path());
    let installed = install(&ws, &mut registry, Arc::new(HttpDecisionFetch::new().unwrap()));
    drop(installed);
    for method in ["routerStatus", "setRouter", "decisionModels", "previewOrchestration"] {
        assert!(registry.has(method), "{method}");
    }
    let refused = "Only the owner can manage delegation rules from a phone or computer.";
    for refusing in [from(OWNER, "gadget"), from(OWNER, "browser"), from("member-1", "phone"), Caller { person: "member-1".into(), device: None }] {
        let error = ask(&registry, call(&flow, "previewOrchestration", vec![json!({})], refusing)).await.expect_err("refused");
        assert_eq!(error.message(), refused);
    }
    // The owner, on this computer or on a phone, is past the gate: what comes back is the preview's own answer. No
    // argument is an empty preview (which has no model to check, and says so).
    for (args, caller) in [(vec![], Caller::local()), (vec![json!({})], from(OWNER, "phone"))] {
        let answered = ask(&registry, call(&flow, "previewOrchestration", args, caller)).await;
        let said = answered.err().map(|error| error.message().to_owned());
        assert_ne!(said.as_deref(), Some(refused));
        assert_eq!(said.as_deref(), Some("Orchestration rule: the selected model is unavailable or lacks required capabilities."));
    }
    let error = ask(&registry, call(&flow, "previewOrchestration", vec![Value::Null], Caller::local())).await.expect_err("refused");
    assert_eq!(error.message(), "Orchestration rule: invalid preview.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_status_names_the_pool_and_a_switched_off_router_is_no_longer_ready() {
    let flow = Flow::new("balanced", decision("balanced", 0.1)).await;
    let status = flow.router.status(&flow.ws).await.expect("a status");
    assert_eq!(status.at("enabled"), &Value::Bool(true), "{status}");
    assert_eq!(status.list("pool").len(), 3);
    let catalog = {
        let state = flow.ws.read();
        with_router(&state, flow.script.catalog.lock().clone())
    };
    assert_eq!(catalog.last().and_then(|entry| entry.text("id")), Some("router"), "the router is last in the catalog");
    let brief = {
        let state = flow.ws.read();
        router_brief(&state, state.chat(&flow.chat).expect("the chat"))
    };
    assert!(brief.contains("Botkins Router"), "{brief}");
    let after = flow.router.set(&flow.ws, &json!({"enabled": false})).await.expect("switched off");
    assert_eq!(after.at("enabled"), &Value::Bool(false), "{after}");
    let catalog = {
        let state = flow.ws.read();
        with_router(&state, flow.script.catalog.lock().clone())
    };
    assert!(catalog.iter().all(|entry| entry.text("id") != Some("router")), "a router that is off is not offered");
    let state = flow.ws.read();
    assert!(router_brief(&state, state.chat(&flow.chat).expect("the chat")).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_rule_tools_are_of_the_profile_family_and_reading_them_is_read_only() {
    let flow = Flow::new("balanced", decision("balanced", 0.1)).await;
    let turn = begin(&flow.ws, &flow.chat, "run-tools", "pip", "Show my delegation rules.");
    let tools = OrchestrationTools.tools(&flow.ws, &turn);
    let names: Vec<_> = tools.iter().map(|tool| tool.name.as_str()).collect();
    assert_eq!(names, ["orchestration_rules", "orchestration_rule_set"]);
    assert!(tools.iter().all(|tool| tool.family == Some("profile")));
    assert_eq!(tools[0].read_only, Some(true));
}
