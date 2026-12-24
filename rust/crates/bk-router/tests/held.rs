//! What a caller that holds the workspace state hands the seams: its settings. A seam that answers from the
//! workspace would read the state a second time, so a held path never asks without them.

mod common;

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use bk_base::{Json, Value, json};
use bk_router::{
    fetch::HttpDecisionFetch,
    host::RouterHost,
    pick::{Env, Seams, candidates, fallback_choice},
};
use common::host::Host;

/// A host that switches providers on and off by the settings it is given, and counts each time it is given none.
#[derive(Default)]
struct BySettings {
    unheld: AtomicUsize,
    connections: AtomicUsize,
}

impl Seams for BySettings {
    fn is_enabled(&self, provider: &Value, settings: Option<&Value>) -> bool {
        let Some(settings) = settings else {
            self.unheld.fetch_add(1, Ordering::SeqCst);
            return true;
        };
        settings.at("providers").at(provider.text("id").unwrap_or_default()).at("enabled") != &Value::Bool(false)
    }
    fn decision_connection(&self, provider: &str, settings: Option<&Value>) -> Option<Value> {
        let Some(settings) = settings else {
            self.unheld.fetch_add(1, Ordering::SeqCst);
            return None;
        };
        assert_eq!((provider, settings.at("marker")), ("openai-api", &json!("held")));
        self.connections.fetch_add(1, Ordering::SeqCst);
        None
    }
}

fn router() -> Value {
    json!({"enabled": true, "pool": [
        {"provider": "p", "model": "first", "roles": ["balanced"]},
        {"provider": "q", "model": "second", "roles": ["balanced"]}
    ]})
}

fn settings(p_enabled: bool) -> Value {
    json!({"providers": {"p": {"enabled": p_enabled}}, "marker": "held"})
}

#[test]
fn the_fallback_asks_the_held_settings() {
    let seams = BySettings::default();
    let router = router();
    let choose = |settings: &Value| fallback_choice(&router, "balanced", None, Some(&seams), Some(settings)).expect("a model");
    assert_eq!(choose(&settings(true)).text("model"), Some("first"));
    assert_eq!(choose(&settings(false)).text("model"), Some("second"));
    assert_eq!(seams.unheld.load(Ordering::SeqCst), 0);
}

#[test]
fn a_pick_made_with_the_state_held_asks_the_held_settings() {
    let seams = BySettings::default();
    let router = router();
    let catalog = vec![json!({"id": "first", "provider": "p", "available": true}), json!({"id": "second", "provider": "q", "available": true})];
    let off = settings(false);
    let held = Env::held(&catalog, &seams, &off);
    let found: Vec<String> =
        candidates(&router, "balanced", &held, None, &[], 0.0).iter().map(|c| c.entry.text("model").unwrap_or_default().to_owned()).collect();
    assert_eq!(found, ["second"]);
    assert_eq!(seams.unheld.load(Ordering::SeqCst), 0);
    let open = Env::new(&catalog, &seams);
    assert_eq!(candidates(&router, "balanced", &open, None, &[], 0.0).len(), 2);
    assert!(seams.unheld.load(Ordering::SeqCst) > 0, "a pick without the state held asks without settings");
}

#[test]
fn a_choice_resolved_with_the_state_held_never_reads_it_again() {
    let host = Host::new();
    let seams = Arc::new(BySettings::default());
    host.ws.services.put::<dyn Seams>(seams.clone());
    host.set("router", router());
    host.set("providers", json!({"p": {"enabled": false}}));
    let routing = RouterHost::new(&host.ws, Arc::new(HttpDecisionFetch::new().expect("a client")));
    let choice = json!({"provider": "botkins-router", "model": "router", "reasoningEffort": "balanced"});
    let state = host.ws.read();
    let found = routing.resolve_choice(&state, &choice, None, None).expect("a model");
    assert_eq!(found.text("model"), Some("second"));
    assert_eq!(seams.unheld.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn switching_the_router_off_never_reads_the_held_state_again() {
    let host = Host::new();
    let seams = Arc::new(BySettings::default());
    host.ws.services.put::<dyn Seams>(seams.clone());
    host.set("router", router());
    host.set("providers", json!({"p": {"enabled": false}}));
    host.set("model", json!({"provider": "botkins-router", "model": "router", "reasoningEffort": "balanced"}));
    let routing = RouterHost::new(&host.ws, Arc::new(HttpDecisionFetch::new().expect("a client")));
    routing.set(&host.ws, &json!({"enabled": false})).await.expect("switched off");
    let model = host.ws.read().settings().at("model").clone();
    assert_eq!((model.text("provider"), model.text("model")), (Some("q"), Some("second")));
    assert_eq!(seams.unheld.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scoring_asks_for_the_decision_connection_with_the_held_settings() {
    let host = Host::new();
    let seams = Arc::new(BySettings::default());
    host.ws.services.put::<dyn Seams>(seams.clone());
    host.set("marker", json!("held"));
    host.set("decisionModel", json!({"provider": "openai-api", "model": "decider"}));
    let routing = RouterHost::new(&host.ws, Arc::new(HttpDecisionFetch::new().expect("a client")));
    let scored = routing.score(&host.ws, &host.chat, "run-1", "hello", "balanced", 0, None).await;
    assert!(scored.scores.is_none());
    assert_eq!((seams.connections.load(Ordering::SeqCst), seams.unheld.load(Ordering::SeqCst)), (1, 0));
}
