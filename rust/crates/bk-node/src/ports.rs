//! What the node host needs of the rest of the host. Each trait is one thing another area gives; each
//! has an answer for a host without it, so the node works alone and a test can put one part in.

use std::sync::Arc;

use bk_base::{Error, Result, Value};
use bk_computer::{Screen, neighbours::Injector};
use bk_core::BoxFuture;
use tokio_util::sync::CancellationToken;

/// Who asked for a native computer action: the bot that asked on the other computer, and what ends it.
#[derive(Clone)]
pub struct Actor {
    pub bot_id: String,
    pub bot_name: String,
    pub cancel: CancellationToken,
    /// Asked right before each step of the action: it refuses when the job was stopped, the node was
    /// paused or the approval was taken back.
    pub check_active: Arc<dyn Fn() -> Result<()> + Send + Sync>,
    /// No approval card was shown for this job.
    pub unasked: bool,
}

/// What a request was tied to when it was checked, kept until the action runs.
pub type Bound = Arc<dyn std::any::Any + Send + Sync>;

/// Native computer use on this node: the apps that run, a window's controls, and input into one.
pub trait NativeComputer: Send + Sync {
    /// Whether the person turned it on, by the settings of whoever has the state.
    fn enabled_in(&self, _settings: &Value) -> bool {
        true
    }
    /// Whether this node can check an action of the person's other computer before it asks.
    fn can_preflight(&self) -> bool {
        false
    }
    /// Reads the window again and ties the action to what is there. The checked request, and what
    /// `act` is given back.
    fn preflight_act(&self, _params: Value, _cancel: CancellationToken, _step: bool) -> BoxFuture<Result<(Value, Option<Bound>)>> {
        Box::pin(async { Err(Error::new("This node cannot verify native input.")) })
    }
    fn apps(&self, params: Value, actor: Actor) -> BoxFuture<Result<Value>>;
    fn observe(&self, params: Value, actor: Actor) -> BoxFuture<Result<Value>>;
    fn act(&self, params: Value, bound: Option<Bound>, actor: Actor) -> BoxFuture<Result<Value>>;
    /// Ends what the node does for the other computer (it was paused, or its person took over).
    fn cancel_sessions(&self) {}
}

/// Shows a notification on this computer.
pub trait Notifier: Send + Sync {
    fn notify(&self, title: &str, body: &str) -> BoxFuture<Result<()>>;
}

/// Where an iMessage watcher on this node tells what it saw.
pub trait WatchSink: Send + Sync {
    fn event(&self, event: Value);
    fn permission_waiting(&self, detail: &str);
    /// The watcher watches (again): nothing is waited for.
    fn watching(&self) {}
    /// The watcher ended by itself.
    fn ended(&self) {}
}

/// A watcher that runs.
pub trait Watching: Send + Sync {
    fn stop(&self);
}

/// iMessage on this node: what `imsg` can do here, a watcher of incoming messages, sending, and the
/// typing bubble and read receipts.
pub trait Messages: Send + Sync {
    /// Whether this computer can run iMessage channel operations.
    fn available(&self) -> bool;
    /// What `imsg` can do now, as last read.
    fn status(&self) -> Value;
    /// The same, read once before the first answer.
    fn ensure_status(&self) -> BoxFuture<Value>;
    fn start_watch(&self, connection: &str, node_name: &str, sink: Arc<dyn WatchSink>) -> BoxFuture<Result<Arc<dyn Watching>>>;
    /// `{ ok, skipped?, waitingForPermission?, detail? }`.
    fn send(&self, chat_id: &str, text: &str, node_name: &str) -> BoxFuture<Result<Value>>;
    /// `{ ok }`.
    fn presence(&self, action: &str, chat_id: &str, status: Value) -> BoxFuture<Result<Value>>;
}

/// The device simulators of this node.
pub trait Simulators: Send + Sync {
    fn enabled(&self) -> bool;
    /// The capabilities document is built with the workspace state held.
    fn enabled_in(&self, _settings: &Value) -> bool {
        self.enabled()
    }
    fn platform(&self) -> String;
    /// What the environment offers, `{ ios, android, emulator }`, when it was probed.
    fn environment(&self) -> Option<Value> {
        None
    }
    fn probe_environment(&self) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn handle_node_rpc(&self, payload: Value) -> BoxFuture<Result<Value>>;
}

/// Converting this computer into a node and back (`node-convert.mjs`).
pub trait Conversions: Send + Sync {
    fn receipt_version(&self) -> i64 {
        2
    }
    /// The snapshots a conversion kept, `{ id, path, createdAt, botCount, chatCount, nodeName, status }`.
    fn snapshots(&self) -> Vec<Value> {
        Vec::new()
    }
    /// A job as the apps see it.
    fn summarize_job(&self, job: &Value) -> Value {
        job.clone()
    }
    /// The `migrate.*` operations a peer sends.
    fn receive_migration(&self, _peer: &bk_teamwork::peers::Peer, _operation: &str, _payload: Value) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("This node host does not support that operation.")) })
    }
}

/// The Link of this computer, as the node calls use it.
pub trait Link: Send + Sync {
    /// Whether the Link listens for the owner's devices.
    fn listening(&self) -> bool {
        false
    }
    /// Whether the Link is set up and may be changed.
    fn available(&self) -> bool {
        false
    }
    fn name(&self) -> String {
        String::new()
    }
    fn set_name(&self, _name: &str) {}
    fn enabled(&self) -> bool {
        false
    }
    fn enable(&self) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    /// Tells the others on the network that this computer's name changed.
    fn announce(&self) {}
    /// The name of this computer, when the Link has none.
    fn computer_name(&self) -> String {
        String::new()
    }
}

/// What this node reaches the world with. Every part but the peers can be left out.
#[derive(Clone, Default)]
pub struct Adapters {
    pub screen: Option<Arc<dyn Screen>>,
    pub injector: Option<Arc<dyn Injector>>,
    pub computer: Option<Arc<dyn NativeComputer>>,
    /// The computer-use engine that opens a live view of a display.
    pub live: Option<Arc<bk_computer::computer::ComputerUse>>,
    pub notifier: Option<Arc<dyn Notifier>>,
    pub messages: Option<Arc<dyn Messages>>,
    pub simulators: Option<Arc<dyn Simulators>>,
    pub conversions: Option<Arc<dyn Conversions>>,
    pub link: Option<Arc<dyn Link>>,
}
