//! Puts workflows in the host: the calls of the apps, the fields they are shown, the tools of the bots, and the feature's start,
//! stop and migration.
//!
//! Follows the `workflow*` handlers of desktop/desktop/runtime.mjs, the member checks of desktop/desktop/device-call.mjs, and
//! the `workflows` and `workflowRuns` fields of the snapshot in workspace.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{BoxFuture, Call, Feature, Registry, Workspace};
use bk_state::{Docs, State};

use crate::{
    engine::{Manual, Save, Workflows},
    tools::WorkflowTools,
};

/// Puts workflows in the host.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Workflows> {
    let me = Workflows::new(ws);
    ws.add_feature(me.clone());
    me.register(registry);
    registry.tools(Arc::new(WorkflowTools { workflows: me.clone() }));
    me
}

/// Whether the nodes carry credentials, or let an outside event use them.
fn nodes_have_credentials(nodes: &Value) -> bool {
    nodes.as_array().is_some_and(|nodes| {
        nodes.iter().any(|node| {
            let config = node.at("config");
            let credentials = config.get("credentials");
            credentials.is_some() && !credentials.is_some_and(|list| list.as_array().is_some_and(Vec::is_empty))
                || config.at("allowExternalCredentials").as_bool() == Some(true)
        })
    })
}

fn saved_workflow(ws: &Workspace, id: &Value) -> Option<Value> {
    id.as_str().and_then(|id| ws.read().doc(Docs::Workflows, id).cloned())
}

impl Workflows {
    /// The name of a team member, as a run shows who started it.
    fn member_name(ws: &Workspace, member: &str) -> Option<String> {
        ws.team()
            .at("members")
            .as_array()
            .and_then(|members| members.iter().find(|entry| entry.text("id") == Some(member) || entry.text("memberId") == Some(member)))
            .and_then(|entry| entry.text("name"))
            .map(str::to_owned)
    }

    /// A call's workflow, for the member checks.
    fn refuse_members_credentials(&self, call: &Call) -> Result<()> {
        let Some(_) = call.caller.member() else { return Ok(()) };
        let ws = &call.ws;
        match &*call.method {
            "workflowCreate" if nodes_have_credentials(call.args.at(0).at("nodes")) => Err(Error::new("Only the owner can attach credentials to a workflow.")),
            "workflowUpdate" => {
                let saved = saved_workflow(ws, call.args.at(0));
                let patch = call.args.at(1);
                let resulting = if patch.get("nodes").is_some() {
                    patch.at("nodes").clone()
                } else {
                    saved.as_ref().map_or(Value::Null, |saved| saved.at("nodes").clone())
                };
                if nodes_have_credentials(&resulting) { Err(Error::new("Only the owner can edit a workflow with attached credentials.")) } else { Ok(()) }
            }
            "workflowRun" => {
                let saved = saved_workflow(ws, call.args.at(0));
                if saved.is_some_and(|saved| nodes_have_credentials(saved.at("nodes"))) {
                    Err(Error::new("Only the owner can run a workflow with attached credentials."))
                } else {
                    Ok(())
                }
            }
            "workflowRetryRun" => {
                if call.args.at(2).at("allowUncertainRetry").as_bool() == Some(true) {
                    return Err(Error::new("Only the owner can retry an uncertain GitHub action."));
                }
                let run = call.args.at(0).as_str().and_then(|id| self.get_run(id).ok());
                let saved = run.and_then(|run| saved_workflow(ws, run.at("workflowId")));
                if saved.is_some_and(|saved| nodes_have_credentials(saved.at("nodes"))) {
                    Err(Error::new("Only the owner can run a workflow with attached credentials."))
                } else {
                    Ok(())
                }
            }
            _ => Ok(()),
        }
    }

    fn register(self: &Arc<Self>, registry: &mut Registry) {
        macro_rules! answer {
            ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
                let $me = self.clone();
                registry.answer($name, move |$call| {
                    $me.refuse_members_credentials($call)?;
                    $body
                });
            }};
        }
        macro_rules! call {
            ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
                let $me = self.clone();
                registry.call($name, move |$call| {
                    let $me = $me.clone();
                    async move {
                        $me.refuse_members_credentials(&$call)?;
                        $body
                    }
                });
            }};
        }
        let id_of = |call: &Call, index: usize| call.args.text(index).unwrap_or_default().to_owned();

        answer!("workflowsList", |me, call| Ok(json!({"workflows": me.list()?, "runs": me.list_runs(None, &json!(100))?})));
        answer!("workflowCreate", |me, call| {
            let save = if call.caller.member().is_some() { Save::by("member") } else { Save::default() };
            me.create(call.args.at(0), &save, None)
        });
        answer!("workflowUpdate", |me, call| {
            let save = if call.caller.member().is_some() { Save::by("member") } else { Save::default() };
            me.update(&id_of(call, 0), call.args.at(1), &save, None)
        });
        {
            let me = self.clone();
            registry.call("workflowCredentialChoices", move |call: Call| {
                let me = me.clone();
                async move { me.around().secrets.workflow_choices(call.args.at(0)).await }
            });
        }
        answer!("workflowDelete", |me, call| me.remove(&id_of(call, 0)).map(Value::Bool));
        answer!("workflowPause", |me, call| me.pause(&id_of(call, 0)));
        answer!("workflowResume", |me, call| me.resume(&id_of(call, 0), None));
        answer!("workflowRun", |me, call| {
            let mut options = call.args.options(1).clone();
            let member = call.caller.member().map(str::to_owned);
            if let Some(member) = &member {
                // A member's name is what the run shows. A name that isn't there leaves the default.
                match Self::member_name(&call.ws, member) {
                    Some(name) => options.put("triggeredBy", name),
                    None => options.drop_field("triggeredBy"),
                }
            }
            me.run_manual(&id_of(call, 0), &Manual::from_options(&options), member.as_deref())
        });
        answer!("workflowRetryRun", |me, call| {
            let member = call.caller.member().map(str::to_owned);
            let allow = member.is_none() && call.args.at(2).at("allowUncertainRetry").as_bool() == Some(true);
            let node = call.args.at(1).as_str().filter(|node| !node.is_empty());
            me.retry_run(&id_of(call, 0), node, allow, member.as_deref())
        });
        answer!("workflowRespondApproval", |me, call| {
            let node = call.args.at(1).as_str().filter(|node| !node.is_empty());
            me.respond_approval(&id_of(call, 0), node, call.args.at(2), call.args.at(3), None)
        });
        answer!("workflowCancelRun", |me, call| me.cancel_run(&id_of(call, 0)));
        answer!("workflowRotateWebhookSecret", |me, call| me.rotate_webhook_secret(&id_of(call, 0), &id_of(call, 1)));
        answer!("workflowSetWebhookSecret", |me, call| me.set_webhook_secret(&id_of(call, 0), &id_of(call, 1), call.args.at(2)));
        answer!("workflowExportText", |me, call| {
            let doc = me.export_json(&id_of(call, 0), call.ws.version())?;
            Ok(Value::String(js::stringify_indented(&doc, 2)))
        });
        answer!("workflowImportText", |me, call| {
            let map = if call.args.at(1).is_null() { json!({}) } else { call.args.at(1).clone() };
            me.import_json(call.args.at(0), &map)
        });
        call!("workflowExport", |me, call| {
            let doc = me.export_json(&id_of(&call, 0), call.ws.version())?;
            let name = js::string(doc.at("workflow").at("name"));
            let name = if bk_base::json::truthy(doc.at("workflow").at("name")) { name } else { "workflow".to_owned() };
            let cleaned: String = {
                let mut out = String::new();
                let mut in_run = false;
                for ch in name.chars() {
                    if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                        if !in_run {
                            out.push(' ');
                        }
                        in_run = true;
                    } else {
                        in_run = false;
                        out.push(ch);
                    }
                }
                out
            };
            let safe = if js::trim(&cleaned).is_empty() { "workflow".to_owned() } else { js::trim(&cleaned).to_owned() };
            let chosen = call
                .ws
                .host
                .choose_save(json!({"title": "Export workflow", "defaultPath": format!("{safe}.botkins-workflow.json"), "filters": [{"name": "Botkins Workflow", "extensions": ["json"]}]}))
                .await?;
            let Some(path) = chosen else { return Ok(Value::Bool(false)) };
            std::fs::write(&path, format!("{}\n", js::stringify_indented(&doc, 2))).map_err(|error| Error::system(error.to_string()))?;
            Ok(Value::Bool(true))
        });
        call!("workflowImport", |me, call| {
            let chosen = call
                .ws
                .host
                .choose_open(json!({"title": "Import workflow", "properties": ["openFile"], "filters": [{"name": "Botkins Workflow", "extensions": ["json"]}]}))
                .await?;
            let Some(path) = chosen.and_then(|paths| paths.into_iter().next()) else { return Ok(Value::Null) };
            let text = std::fs::read_to_string(&path).map_err(|error| Error::system(error.to_string()))?;
            me.import_json(&Value::String(text), &json!({}))
        });

        // What the apps are shown: each workflow, with the GitHub binding that ended on the ones it ended on, and the runs.
        let shown = self.clone();
        registry.show("workflows", &["workflows", "githubAgent"], move |_ws, state: &State| {
            let around = shown.around();
            Value::Array(
                state
                    .docs(Docs::Workflows)
                    .iter()
                    .map(crate::graph::sanitize_workflow)
                    .map(|workflow| {
                        let mut workflow = workflow;
                        if let Some(revoked) = around.github.revoked(state, &workflow).filter(bk_base::json::truthy) {
                            workflow.put("githubRevoked", revoked);
                        }
                        workflow
                    })
                    .collect(),
            )
        });
        registry.show("workflowRuns", &["workflowRuns"], move |_ws, state: &State| {
            let runs = crate::engine::runs_of(state, None, &json!(200));
            Value::Array(
                runs.into_iter()
                    .enumerate()
                    .filter(|(index, run)| *index < 100 || (run.text("status") == Some("waiting_approval") && run.truthy("pendingApproval")))
                    .map(|(_, run)| run)
                    .collect(),
            )
        });
    }
}

impl Feature for Workflows {
    fn migrate(&self, state: &mut State) {
        if !state.key("workflowWebhookSeen").is_object() {
            *state.key_mut("workflowWebhookSeen") = Value::Object(Map::new());
        }
        self.around().github.migrate(state);
        // Webhook triggers saved before `authMode` existed keep their old way of signing.
        for workflow in state.docs_mut(Docs::Workflows).iter_mut() {
            let Some(nodes) = workflow.get_mut("nodes").and_then(Value::as_array_mut) else { continue };
            for node in nodes {
                if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("webhook") {
                    continue;
                }
                let config = node.fields().entry("config").or_insert_with(|| Value::Object(Map::new()));
                if !config.is_object() {
                    continue;
                }
                if !config.truthy("authMode") {
                    config.put("authMode", "legacy");
                }
            }
        }
    }

    fn start(&self, ws: &Arc<Workspace>) {
        let Some(me) = self.me.upgrade() else { return };
        me.listen(ws);
        me.recover_external();
        me.rearm();
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        let mut timers = self.timers.lock();
        timers.watch = None;
        for handle in [timers.schedule.take(), timers.external.take()].into_iter().flatten() {
            handle.abort();
        }
        Box::pin(async {})
    }
}
