//! Local device panels, the owner's other computers, and the node's RPC adapter.
use std::sync::{Arc, Mutex, OnceLock, Weak};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, json};
use bk_cards::sidepane::SidePane;
use bk_core::{BoxFuture, Feature, Registry, Workspace};
use bk_node::{host::NodeHost, ports};
use bk_simulators::{
    Options, Simulators,
    system::{Computers, Panes, PeerHost},
};
use bk_state::State;
use bk_teamwork::peers::Peers;
use tokio::{runtime::Handle, task::JoinHandle};

struct Tabs(Arc<SidePane>);

impl Panes for Tabs {
    fn front(&self, state: &mut State, chat: &str, bot: &str, run: &str, panel: &str) -> Value {
        let Some(chat) = state.chat_mut(chat) else { return json!({"opened":false}) };
        self.0.front_device(chat, bot, run, panel)
    }

    fn drop_panel(&self, state: &mut State, chat: &str, panel: &str) {
        if let Some(chat) = state.chat_mut(chat) {
            self.0.drop_device(chat, panel);
        }
    }
}

struct Nearby(Weak<dyn Peers>);

impl Nearby {
    fn peers(&self) -> Result<Arc<dyn Peers>> {
        self.0.upgrade().filter(|peers| peers.available()).ok_or_else(|| Error::new("Node host forwarding is not available on this computer."))
    }
}

#[async_trait]
impl Computers for Nearby {
    fn available(&self) -> bool {
        self.peers().is_ok()
    }

    async fn hosts(&self) -> Result<Vec<PeerHost>> {
        let hosts = self.peers()?.hosts(false).await?;
        Ok(hosts.into_iter().map(|peer| PeerHost { server_id: peer.server_id, name: peer.name }).collect())
    }

    async fn call(&self, server: &str, operation: &str, payload: Value) -> Result<Value> {
        self.peers()?.call(server, operation, payload, None).await
    }
}

pub struct Devices {
    sims: Arc<Simulators>,
    node: Arc<OnceLock<Weak<NodeHost>>>,
    runtime: Handle,
    closing: Mutex<Option<JoinHandle<()>>>,
}

pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, pane: Arc<SidePane>, peers: Arc<dyn Peers>) -> Arc<Devices> {
    let node = Arc::new(OnceLock::<Weak<NodeHost>>::new());
    let named = node.clone();
    let resources = bk_core::assets::resources().unwrap_or_else(|| ws.dir().join("resources"));
    let mut options = Options::system(ws.dir(), &resources, Arc::new(Tabs(pane)));
    options.node_name = Arc::new(move || named.get()?.upgrade().map(|host| host.name()));
    options.computers = Some(Arc::new(Nearby(Arc::downgrade(&peers))));
    let sims = bk_simulators::install(ws, registry, options);
    let devices = Arc::new(Devices { sims, node, runtime: Handle::current(), closing: Mutex::default() });
    ws.add_feature(devices.clone());
    devices
}

impl Devices {
    pub fn attach(&self, node: &Arc<NodeHost>) {
        let _ = self.node.set(Arc::downgrade(node));
    }

    // The preferences callback is synchronous and may run on a blocking worker.
    // Repeated "off" changes share a single release of the hub and its touches.
    pub fn close(&self) {
        let mut job = self.closing.lock().unwrap();
        if job.as_ref().is_some_and(|job| !job.is_finished()) {
            return;
        }
        let sims = self.sims.clone();
        *job = Some(self.runtime.spawn(async move { sims.close().await }));
    }
}

impl Feature for Devices {
    fn stop(&self, _: &Arc<Workspace>) -> BoxFuture<()> {
        let closing = self.closing.lock().unwrap().take();
        Box::pin(async move {
            if let Some(job) = closing {
                let _ = job.await;
            }
        })
    }
}

impl ports::Simulators for Devices {
    fn enabled(&self) -> bool {
        self.sims.enabled()
    }
    fn enabled_in(&self, settings: &Value) -> bool {
        settings.yes("deviceSimulators")
    }
    fn platform(&self) -> String {
        self.sims.platform().to_owned()
    }
    fn environment(&self) -> Option<Value> {
        self.sims.known_capabilities().map(|caps| caps.to_value())
    }
    fn probe_environment(&self) -> BoxFuture<Result<()>> {
        let sims = self.sims.clone();
        Box::pin(async move {
            if sims.enabled() {
                sims.probe_environment(false).await;
            }
            Ok(())
        })
    }
    fn handle_node_rpc(&self, payload: Value) -> BoxFuture<Result<Value>> {
        let sims = self.sims.clone();
        Box::pin(async move { sims.handle_node_rpc(&payload).await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::JsonMut;
    use bk_core::{Headless, Opening};
    use bk_node::ports::Simulators as _;
    use bk_state::{Chat, Doc};
    use bk_teamwork::peers;

    fn workspace(dir: &tempfile::TempDir) -> Arc<Workspace> {
        Workspace::open(Opening {
            dir: dir.path().into(),
            host: Arc::new(Headless::default()),
            version: "test".into(),
            scrub: None,
            closing: Default::default(),
        })
        .unwrap()
    }

    struct Other;
    impl Peers for Other {
        fn available(&self) -> bool {
            true
        }
        fn hosts(&self, with_pin: bool) -> BoxFuture<Result<Vec<peers::PeerHost>>> {
            assert!(!with_pin);
            Box::pin(async { Ok(vec![peers::PeerHost { server_id: "other".into(), name: "Second computer".into(), pin: None }]) })
        }
        fn call(&self, server: &str, op: &str, payload: Value, pin: Option<&str>) -> BoxFuture<Result<Value>> {
            assert_eq!((server, op, pin), ("other", "simulator.rpc", None));
            Box::pin(async move { Ok(payload) })
        }
    }

    #[tokio::test]
    async fn node_capabilities_follow_the_held_settings_without_probing_a_device() {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(&dir);
        let mut registry = Registry::default();
        let peers = Arc::new(Other);
        let devices = install(&ws, &mut registry, Arc::new(SidePane::new(None, None)), peers.clone());
        let node = NodeHost::install(&ws, &mut registry, peers, ports::Adapters { simulators: Some(devices.clone()), ..Default::default() });
        devices.attach(&node);
        ws.set_registry(registry);
        node.setup(&json!("Desktop")).unwrap();
        assert!(!node.capabilities().has("simulators"));
        assert!(devices.handle_node_rpc(json!({"action":"frame"})).await.is_err());
        ws.write().settings_mut().put("deviceSimulators", true);
        let caps = node.capabilities();
        assert_eq!(caps.at("simulators"), &devices.sims.node_capabilities().unwrap());
        assert_eq!(
            caps.list("operations").iter().filter(|op| op.text("id").is_some_and(|id| id.starts_with("simulator."))).cloned().collect::<Vec<_>>(),
            devices.sims.node_operations()
        );
        assert!(devices.environment().is_none());
        let sent = devices.sims.forward_to_node("other", "list", json!({"action":"boot"})).await.unwrap();
        assert_eq!(sent, json!({"action":"list"}));
        ws.write().settings_mut().put("deviceSimulators", false);
        assert!(!node.capabilities().has("simulators"));
        devices.close();
        devices.stop(&ws).await;
    }

    #[tokio::test]
    async fn device_tabs_obey_pins_and_cannot_remove_another_kind_of_panel() {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(&dir);
        let tabs = Tabs(Arc::new(SidePane::new(None, None)));
        let mut state = ws.write();
        state.push_chat(Chat::from_map(
            json!({"id":"chat","botId":"bot","title":"Trial","time":1,
                "pane":{"active":"table","panels":[{"id":"table","kind":"table","pinned":true},{"id":"phone","kind":"device","deviceId":"fake"}]}
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        let answer = tabs.front(&mut state, "chat", "bot", "run", "phone");
        assert_eq!(answer.at("opened"), &json!(false));
        assert!(answer.text("note").unwrap().contains("pinned"));
        let pane = state.chat("chat").unwrap().extra.at("pane");
        assert_eq!(pane.text("active"), Some("table"));
        assert!(pane.list("panels")[1].yes("unseen"));
        tabs.drop_panel(&mut state, "chat", "table");
        tabs.drop_panel(&mut state, "chat", "phone");
        let pane = state.chat("chat").unwrap().extra.at("pane");
        assert_eq!(pane.list("panels").len(), 1);
        assert_eq!(pane.text("active"), Some("table"));
    }
}
