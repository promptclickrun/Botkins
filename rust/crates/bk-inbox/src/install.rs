//! Puts the Inbox in the host: the feature the engine asks, the calls the apps make, the tools the
//! bots have, and the listener outside agents reach it by.
//!
//! Calls: the fourteen `externalAgent*` calls (`external-agents-v1`) and `inboxTodos`
//! (`inbox-todos-v1`). Features: [`bk_core::Inbox`], plus the ports the Task Board and teammates
//! use ([`Hub::outside`], [`Hub::external_work`]). Tools: the Inbox tools of `tools.rs` and
//! `shared_todos`. The to-dos are kept in the saved state under `inboxTodos` and shown to nobody whole.

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
};

use bk_base::{Error, Map, Result, Value};
use bk_core::{BoxFuture, Event, Feature, Registry, Workspace};
use bk_tasks::links::ExternalWork;
use bk_teamwork::port::Outside;
use parking_lot::Mutex;
use tokio::runtime::Handle;

use crate::{
    a2a_peer::PeerProfile,
    delivery::{Admission, Delivery},
    ipc::{Listening, Management},
    todos::{TaskMaker, TodoTools, Todos},
    tools::InboxTools,
    transport::{ListenOptions, Listener, Purchases, listen},
};

/// What the Inbox takes from the rest of the host.
pub struct Options {
    /// Starts a turn for a request of an outside agent (the engine's `send_with`, with the admission).
    pub admission: Arc<dyn Admission>,
    /// Makes the task of a to-do that is given to a bot (the Task Board's `save`).
    pub tasks: Arc<dyn TaskMaker>,
    /// Order plans an agent may list and run, when the host has them.
    pub purchases: Option<Arc<dyn Purchases>>,
    /// The runtime the Inbox's timers and pumps run on.
    pub runtime: Handle,
}

/// The Inbox of one workspace.
pub struct Hub {
    pub delivery: Arc<Delivery>,
    pub todos: Arc<Todos>,
    pub management: Arc<Management>,
    listener: Listening,
    purchases: Option<Arc<dyn Purchases>>,
}

/// Stops the listener before the Inbox it serves is closed.
struct Closing(Listening);

impl Feature for Closing {
    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        let held = self.0.lock().take();
        Box::pin(async move {
            if let Some(listener) = held {
                listener.close().await;
            }
        })
    }
}

impl Hub {
    /// Puts the Inbox in the workspace and the registry. Once, when the host starts, before the
    /// registry is fixed.
    pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, options: Options) -> Arc<Self> {
        let delivery = Delivery::new(ws, options.runtime, options.admission);
        let listener: Listening = Arc::new(Mutex::new(None));
        let todos = Todos::new(options.tasks);
        let management = Management::new(delivery.clone(), listener.clone());
        ws.add_feature(Arc::new(Closing(listener.clone())));
        ws.add_feature(delivery.clone());
        ws.put_inbox(delivery.clone());
        management.register(registry);
        let held = todos.clone();
        registry.answer("inboxTodos", move |call| {
            // Whose list it is comes from who calls, never from what they send.
            let listed = held.call(&call.ws, call.args.at(0), &call.caller.person)?;
            // A reminder set or done with changes when the host's clock next has to wake.
            if call.args.at(0).get("op").and_then(Value::as_str) != Some("list") {
                call.ws.tell(Event::Told { name: "inbox.todos", about: Value::Null });
            }
            Ok(listed)
        });
        registry.tools(Arc::new(InboxTools(delivery.clone())));
        registry.tools(Arc::new(TodoTools(todos.clone())));
        Arc::new(Self { delivery, todos, management, listener, purchases: options.purchases })
    }

    /// What teammates that are outside agents ask ([`bk_teamwork::port::Ports::outside`]).
    pub fn outside(&self) -> Arc<dyn Outside> {
        self.delivery.clone()
    }

    /// What the Task Board, Pipelines and Workflows ask ([`bk_tasks::links::Links::external`]).
    pub fn external_work(&self) -> Arc<dyn ExternalWork> {
        self.delivery.clone()
    }

    /// Starts listening on this computer's loopback address. A busy port is the caller's to report: it must not stop the app.
    pub async fn listen(&self, ws: &Arc<Workspace>, port: u16) -> Result<u16> {
        self.listen_with(ws, port, None).await
    }

    /// As [`Hub::listen`], with the A2A peers to ask given here instead of read from the person's private peers file.
    pub async fn listen_with(&self, ws: &Arc<Workspace>, port: u16, peers: Option<Vec<PeerProfile>>) -> Result<u16> {
        if self.listener.lock().as_ref().is_some_and(|listener| listener.active()) {
            return Err(Error::new("The external listener is already running."));
        }
        let (principals, service) = (self.delivery.principals()?, self.delivery.service()?);
        let names = Arc::downgrade(ws);
        let listener = listen(ListenOptions {
            address: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
            principals,
            service,
            bots: Arc::new(move || {
                names.upgrade().map(|ws| ws.read().bots().iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect()).unwrap_or_default()
            }),
            purchases: self.purchases.clone(),
            extensions: Map::new(),
            webhooks: None,
            client: None,
            dir: ws.dir().to_owned(),
            peers,
        })
        .await?;
        let port = listener.port();
        *self.listener.lock() = Some(Arc::new(listener));
        Ok(port)
    }

    /// Starts listening when the person switched it on (`BOTKINS_EXTERNAL_PORT`), unless this is a trial. Gives the port.
    /// A trial that is to be reached by an agent of its own computer says so (`BOTKINS_EXTERNAL_TRIAL=1`), as the
    /// tests of outside agents do.
    pub async fn listen_from_env(&self, ws: &Arc<Workspace>, trial: bool) -> Result<Option<u16>> {
        let trial = trial && !std::env::var("BOTKINS_EXTERNAL_TRIAL").is_ok_and(|value| value == "1");
        let Some(port) = std::env::var("BOTKINS_EXTERNAL_PORT").ok().filter(|port| !port.is_empty()).filter(|_| !trial) else { return Ok(None) };
        let valid = !port.starts_with('0') && port.len() <= 5 && port.bytes().all(|byte| byte.is_ascii_digit());
        let number = port.parse::<u32>().ok().filter(|number| valid && *number <= 65535).ok_or_else(|| Error::new("Invalid BOTKINS_EXTERNAL_PORT."))?;
        self.listen(ws, number as u16).await.map(Some)
    }

    /// The running listener.
    pub fn listener(&self) -> Option<Arc<Listener>> {
        self.listener.lock().clone()
    }
}

/// The calls the capability `external-agents-v1` stands for. `inbox-todos-v1` stands for `inboxTodos`.
pub const EXTERNAL_CALLS: [&str; 14] = [
    "externalAgentsOverview",
    "externalAgentDetail",
    "externalAgentCreateInvitation",
    "externalAgentRevokeInvitation",
    "externalAgentSetRole",
    "externalAgentSetOverrides",
    "externalAgentSetSetup",
    "externalAgentRevoke",
    "externalAgentSaveRole",
    "externalAgentDeleteRole",
    "externalAgentIssueCredential",
    "externalAgentRotateCredential",
    "externalAgentRevokeCredential",
    "externalAgentAudit",
];
