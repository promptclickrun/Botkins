//! The calls the app and the paired computers make of the simulators, and putting the feature in
//! the host. Follows the `simulators.*` handlers of `runtime.mjs`, `handleNodeRpc` of
//! `simulators.mjs`, and the simulator parts of `capabilities` in `node-host.mjs`.

use std::sync::Arc;

use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::{BoxFuture, Feature, Registry, Workspace};

use crate::{
    agent::SimulatorTools,
    input::LOCAL_HOST,
    sim::{Options, Simulators},
};

/// What a call was given as its first argument: an object, or nothing (`options ?? {}`).
fn options(value: &Value) -> Value {
    if value.is_null() { json!({}) } else { value.clone() }
}

/// The operations a node host offers for its simulators (`capabilities` of `node-host.mjs`).
pub const NODE_OPERATIONS: [(&str, bool); 5] =
    [("simulator.list", true), ("simulator.boot", false), ("simulator.shutdown", false), ("simulator.frame", true), ("simulator.input", false)];

impl Simulators {
    /// What a node host says of its simulators in its capabilities, when they are on.
    pub fn node_capabilities(&self) -> Option<Value> {
        self.enabled().then(|| {
            let known = self.known_capabilities();
            json!({
                "enabled": true,
                "platform": self.options.platform,
                "ios": known.map_or(self.is_mac(), |caps| caps.ios),
                "android": known.is_some_and(|caps| caps.android || caps.emulator)
            })
        })
    }

    /// The operations to add to a node host's capabilities, when the simulators are on.
    pub fn node_operations(&self) -> Vec<Value> {
        if !self.enabled() {
            return Vec::new();
        }
        NODE_OPERATIONS.iter().map(|(id, read_only)| json!({"id": id, "version": 1, "readOnly": read_only})).collect()
    }

    /// `simulator.rpc` from a paired computer: one action on this computer's own devices.
    pub async fn handle_node_rpc(self: &Arc<Self>, payload: &Value) -> Result<Value> {
        if !self.enabled() {
            return Err(Error::new("Device simulators are off on this node host. Enable them in Settings › Simulators."));
        }
        let action = js::trim(&payload.get("action").filter(|action| !action.is_null()).map_or_else(String::new, js::string)).to_owned();
        let local = |keys: &[&str]| {
            let mut options = json!({"hostId": LOCAL_HOST});
            for key in keys {
                if let Some(value) = payload.get(*key) {
                    options.as_object_mut().map(|map| map.insert((*key).to_owned(), value.clone()));
                }
            }
            options
        };
        match action.as_str() {
            "status" => Ok(self.status(false).await),
            "list" => {
                let name = (self.options.node_name)().filter(|name| !name.is_empty()).unwrap_or_else(|| "Node host".into());
                Ok(json!({"hostName": name, "devices": self.list_local().await?}))
            }
            "boot" => self.boot(&local(&["deviceId", "platform"])).await,
            "shutdown" => self.shutdown(&local(&["deviceId", "platform"])).await,
            "frame" => self.frame(&local(&["deviceId", "platform", "maxWidth", "quality"])).await,
            "input" => {
                let mut options = local(&["deviceId", "platform"]);
                if let Some(action) = ["input", "actionPayload", "data", "event"].iter().find_map(|key| payload.get(*key).filter(|value| !value.is_null())) {
                    options.as_object_mut().map(|map| map.insert("action".into(), action.clone()));
                }
                self.input(&options).await
            }
            other => Err(Error::new(format!("Unknown simulator RPC action '{other}'."))),
        }
    }
}

/// Hears that the host stops: every finger still down is lifted, and the hub ends.
struct Stopper(Arc<Simulators>);

impl Feature for Stopper {
    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        let sims = self.0.clone();
        Box::pin(async move { sims.close().await })
    }
}

/// Puts the simulators in the host: the `simulators.*` calls, the bot's tools, and what hears of a
/// stop. The caller keeps the result to turn the simulators off (`close`) when the person does.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, options_for: Options) -> Arc<Simulators> {
    let sims = Simulators::new(ws, options_for);
    ws.services.put(sims.clone());
    ws.add_feature(Arc::new(Stopper(sims.clone())));
    registry.tools(Arc::new(SimulatorTools::new(sims.clone())));

    macro_rules! call {
        ($name:literal, |$sims:ident, $first:ident| $body:expr) => {{
            let held = sims.clone();
            registry.call($name, move |call| {
                let $sims = held.clone();
                let $first = options(call.args.at(0));
                async move { $body }
            });
        }};
    }
    call!("simulators.status", |sims, first| Ok(sims.status(bk_base::json::truthy(first.at("force"))).await));
    call!("simulators.install", |sims, _first| sims.install_toolchain().await);
    call!("simulators.hosts", |sims, _first| Ok(Value::Array(sims.hosts().await)));
    call!("simulators.list", |sims, first| sims.list(&first).await);
    call!("simulators.boot", |sims, first| sims.boot(&first).await);
    call!("simulators.shutdown", |sims, first| sims.shutdown(&first).await);
    call!("simulators.frame", |sims, first| sims.frame(&first).await);
    call!("simulators.input", |sims, first| sims.input(&first).await);
    call!("simulators.open", |sims, first| sims.open_from_call(&first).await);
    sims
}
