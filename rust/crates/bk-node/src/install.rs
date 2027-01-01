//! What the node host offers the rest of the host: the calls the apps make, the field they show and
//! the answer to what the owner's other computers send. Follows the node calls of runtime.mjs.

use std::{sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Result, Value, js, json};
use bk_core::{BoxFuture, Call, Feature, Registry, Workspace};
use bk_teamwork::{
    peers::{Peer, Peers},
    remote::{remote_node_control, remote_node_status},
};

use crate::{
    host::{KEY, NodeHost},
    ports::Adapters,
};

/// How often the owner's computer asks how a remote control action went, and how long it waits.
const CONTROL_POLL: Duration = Duration::from_millis(1500);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// What the workspace holds for the node host: it stops what runs when the host stops.
struct Hosting(Arc<NodeHost>);

impl Feature for Hosting {
    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.0.close();
        Box::pin(async {})
    }
}

impl NodeHost {
    /// Puts the node host in the workspace and the registry. Once, when the host starts, before the
    /// registry is fixed.
    ///
    /// Calls: `nodeStatus`, `nodeSetup`, `nodeRename`, `nodePause`, `nodeSetWholeComputer`,
    /// `nodeSetExecMode`, `nodeAddAllowlistRule`, `nodeRemoveAllowlistRule`, `nodeAuditLog`,
    /// `nodeShareProject`, `nodeRevokeGrant`, `nodeDisconnect`, `nodeRemoteStatus` and
    /// `nodeRemoteControl`. Field: `nodeHost`. The state key `nodeHost` is what the host keeps.
    ///
    /// What the other computers send reaches [`NodeHost::answer`].
    pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, peers: Arc<dyn Peers>, adapters: Adapters) -> Arc<Self> {
        let host = Self::open(ws, peers, adapters);
        ws.add_feature(Arc::new(Hosting(host.clone())));

        let listening = |host: &Arc<Self>, mut view: Value| {
            view.put("listening", host.adapters.link.as_ref().is_some_and(|link| link.listening()));
            view
        };

        let me = host.clone();
        registry.answer("nodeStatus", move |_| Ok(listening(&me, me.view_now())));

        let me = host.clone();
        registry.call("nodeSetup", move |call: Call| {
            let me = me.clone();
            async move {
                let given = call.args.at(0);
                let chosen = if given.is_string() { given.clone() } else { given.at("name").clone() };
                let link = me.adapters.link.clone();
                let fallback = {
                    let named = link.as_ref().map(|link| link.name()).unwrap_or_default();
                    let computer = link.as_ref().map(|link| link.computer_name()).unwrap_or_default();
                    [named, computer].into_iter().find(|name| !name.is_empty()).unwrap_or_else(|| "Node Host".into())
                };
                let name = chosen.as_str().map(js::trim).filter(|name| !name.is_empty()).map_or(fallback, str::to_owned);
                let status = me.setup(&json!(name))?;
                if let Some(link) = link.filter(|link| link.available()) {
                    if status.text("name").is_some_and(|name| link.name() != name) {
                        link.set_name(status.text("name").unwrap_or_default());
                    }
                    if !link.enabled()
                        && let Err(error) = link.enable().await
                    {
                        tracing::error!("Phone link: {}", error.message());
                    }
                    link.announce();
                }
                Ok(listening(&me, status))
            }
        });

        let me = host.clone();
        registry.answer("nodeRename", move |call| {
            let status = me.rename(call.args.at(0))?;
            if let Some(link) = me.adapters.link.as_ref().filter(|link| link.available())
                && status.text("name").is_some_and(|name| link.name() != name)
            {
                link.set_name(status.text("name").unwrap_or_default());
                link.announce();
            }
            Ok(listening(&me, status))
        });

        let me = host.clone();
        registry.answer("nodePause", move |call| Ok(listening(&me, me.set_paused(call.args.at(0) == &Value::Bool(true)))));
        let me = host.clone();
        registry.answer("nodeSetWholeComputer", move |call| Ok(listening(&me, me.set_whole_computer(call.args.at(0) == &Value::Bool(true)))));
        let me = host.clone();
        registry.answer("nodeSetExecMode", move |call| {
            let mode = if call.args.at(0).is_null() { String::new() } else { js::string(call.args.at(0)) };
            Ok(listening(&me, me.set_exec_mode(&mode)?))
        });
        let me = host.clone();
        registry.answer("nodeAddAllowlistRule", move |call| {
            let rule = if call.args.at(0).is_null() { json!({}) } else { call.args.at(0).clone() };
            Ok(listening(&me, me.add_allowlist_rule(&rule)?))
        });
        let me = host.clone();
        registry.answer("nodeRemoveAllowlistRule", move |call| {
            let id = bk_base::json::truthy(call.args.at(0)).then(|| js::string(call.args.at(0)));
            Ok(listening(&me, me.remove_allowlist_rule(id.as_deref())?))
        });
        let me = host.clone();
        registry.answer("nodeAuditLog", move |call| Ok(me.audit_log(call.args.at(0))));
        let me = host.clone();
        registry.answer("nodeShareProject", move |call| Ok(listening(&me, me.share_project(&call.args.string(0), call.args.at(1) != &Value::Bool(false))?)));
        let me = host.clone();
        registry.answer("nodeRevokeGrant", move |call| {
            let id = bk_base::json::truthy(call.args.at(0)).then(|| js::string(call.args.at(0)));
            Ok(listening(&me, me.revoke_grant(id.as_deref())?))
        });
        let me = host.clone();
        registry.answer("nodeDisconnect", move |_| Ok(listening(&me, me.disconnect(None))));

        let me = host.clone();
        registry.call("nodeRemoteStatus", move |call: Call| {
            let peers = me.peers.clone();
            async move {
                let id = if call.args.at(0).is_null() { String::new() } else { js::string(call.args.at(0)) };
                remote_node_status(&*peers, &id).await
            }
        });
        let me = host.clone();
        registry.call("nodeRemoteControl", move |call: Call| {
            let peers = me.peers.clone();
            async move {
                let text = |index: usize| if call.args.at(index).is_null() { String::new() } else { js::string(call.args.at(index)) };
                let params = if call.args.at(2).is_null() { json!({}) } else { call.args.at(2).clone() };
                remote_node_control(&*peers, &text(0), &text(1), &params, CONTROL_POLL, CONTROL_TIMEOUT, &call.cancel).await
            }
        });

        let me = host.clone();
        registry.show("nodeHost", &[KEY, "projects", "bots", "chats", "settings", "asks"], move |_, state| me.view(state));
        host
    }

    /// Answers what another computer of the owner sent to the node (`Handlers::node` of teamwork).
    pub fn answer(self: &Arc<Self>, peer: Peer, operation: String, payload: Value) -> BoxFuture<Result<Value>> {
        let me = self.clone();
        let sessions = me.shared.lock().clone();
        Box::pin(async move {
            let probe = operation == "capabilities" && payload == crate::sharing::route_probe();
            if sessions.is_empty() {
                // Don't inspect native resources for a reachability check.
                return if probe { Ok(Value::Bool(!me.closing())) } else { me.receive(peer, &operation, payload).await };
            }
            if operation == "capabilities" && !payload.has("sourceBotId") {
                // Host settings and channel discovery need the available operations, never
                // the recipient list. An actual job always goes to its own bot below.
                let mut all = Vec::new();
                let mut response = Value::Null;
                for node in sessions.values() {
                    response = node.scoped_answer(peer.clone(), &operation, payload.clone()).await?;
                    if probe {
                        return Ok(response);
                    }
                    for op in response.list("operations") {
                        if !all.contains(op) {
                            all.push(op.clone());
                        }
                    }
                }
                response["operations"] = Value::Array(all);
                return Ok(response);
            }
            let session = if let Some(bot) = payload.text("sourceBotId") {
                sessions.get(bot)
            } else if operation == "job.cancel" {
                // A stop from the outgoing job tracker carries only the original job id.
                let host = crate::host::digest(&json!(Self::identity(&peer)?));
                let key = format!("{host}:{}", payload.text("id").unwrap_or_default());
                sessions.values().find(|node| node.snapshot(&key).is_some() || node.plans.lock().contains_key(&key))
            } else if sessions.len() == 1 && operation == "job.status" {
                sessions.values().next()
            } else {
                None
            };
            let node = session.ok_or_else(|| bk_base::Error::new("This computer isn’t shared with that bot."))?;
            node.scoped_answer(peer, &operation, payload).await
        })
    }
}
