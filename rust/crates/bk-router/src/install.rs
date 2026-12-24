//! Puts the router in the workspace and the registry: its calls, its prompt part, its tools and the
//! catalog entry the picker shows.
//!
//! Follows the router parts of workspace.mjs (`routerEntry`, `routerBrief`, `routerStatus`, `setRouter`,
//! `decisionModels`, `previewOrchestration`) and their entries in runtime.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Value, json};
use bk_core::{Registry, Workspace};
use bk_state::{Chat, State};

use crate::fetch::HttpDecisionFetch;
use crate::host::{RouterHost, chosen_model, decision_models};
use crate::orchestration::{may_manage, orchestration_brief, preview_orchestration};
use crate::pick::router_context_window;
use crate::pool::{is_router_choice, level_of, router_ready};
use crate::prompts::router_guidance;
use crate::tools::OrchestrationTools;

/// The refusal for a phone or computer that is not the owner's.
const OWNER_ONLY: &str = "Only the owner can manage delegation rules from a phone or computer.";

/// The Botkins Router as a catalog entry: last, never recommended, its levels as its efforts.
pub fn router_entry(state: &State, catalog: &[Value]) -> Value {
    let mut out = Map::new();
    out.put("id", "router");
    out.put("name", "Botkins Router");
    out.put("provider", "botkins-router");
    out.put("providerName", "Botkins");
    out.put("available", true);
    out.put("virtual", true);
    out.put("efforts", json!(["lite", "balanced", "ultra"]));
    out.put("defaultEffort", "balanced");
    out.put("tools", true);
    if let Some(window) = router_context_window(state.settings().at("router"), catalog).filter(|window| *window > 0.0) {
        out.put("contextWindow", bk_base::json::number(window));
    }
    out.put("description", "Picks a model from your pool for each turn.");
    Value::Object(out)
}

/// The catalog with the router appended when it is ready: what `models` of the workspace answers.
pub fn with_router(state: &State, mut catalog: Vec<Value>) -> Vec<Value> {
    if router_ready(state.settings()) {
        let entry = router_entry(state, &catalog);
        catalog.push(entry);
    }
    catalog
}

/// What a chat that uses the router is told of it: nothing for a helper, a panel's chat or a router that
/// is not ready. A chat that runs routed work under an inherited policy is told too, while its run works.
pub fn router_brief(state: &State, chat: &Chat) -> String {
    if chat.extra.truthy("helper") || chat.extra.truthy("panelId") || !router_ready(state.settings()) {
        return String::new();
    }
    let chosen = chosen_model(state, chat);
    let pin = chat.extra.at("routerPolicy");
    let working = pin.text("runId").and_then(|id| state.run(id)).is_some_and(|run| run.status == "Working");
    let pinned = working.then(|| pin.text("level").map(str::to_owned)).flatten();
    let level = if is_router_choice(&chosen) { Some(level_of(&chosen).to_owned()) } else { pinned };
    level.map(|level| router_guidance(&level, state.settings().at("router").list("pool"))).unwrap_or_default()
}

/// Makes the router and puts it in the workspace and the registry. Once, when the host starts, before the
/// registry is fixed. The caller gives the router its workers with [`RouterHost::put_drafts`] once the
/// teamwork hub exists, and passes the result to the hub as its `Router` and `Rules`.
///
/// Calls: `routerStatus()`, `setRouter(patch)`, `decisionModels()` and `previewOrchestration(input)`.
/// Prompt parts: `router` and `orchestration`. Tools: `orchestration_rules` and `orchestration_rule_set`.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, fetch: Arc<HttpDecisionFetch>) -> Arc<RouterHost> {
    let host = RouterHost::new(ws, fetch);
    ws.add_feature(host.clone());
    ws.put_router(host.clone());
    ws.put_orchestration(host.clone());

    let router = host.clone();
    registry.call("routerStatus", move |call| {
        let router = router.clone();
        async move { router.status(&call.ws).await }
    });
    let router = host.clone();
    registry.call("setRouter", move |call| {
        let router = router.clone();
        async move { router.set(&call.ws, call.args.at(0)).await }
    });
    registry.call("decisionModels", |call| async move { decision_models(&call.ws).await });
    registry.call("previewOrchestration", |call| async move {
        if !may_manage(&call.caller) {
            return Err(Error::new(OWNER_ONLY));
        }
        // No argument is an empty preview; a value that is not an object is refused by the preview itself.
        let input = match call.args.at(0) {
            Value::Null if call.args.0.is_empty() => json!({}),
            other => other.clone(),
        };
        preview_orchestration(&call.ws, &input).await
    });

    registry.tools(Arc::new(OrchestrationTools));
    registry.says("router", |prompting| router_brief(prompting.state, prompting.chat));
    registry.says("orchestration", |prompting| orchestration_brief(prompting.state));
    host
}
