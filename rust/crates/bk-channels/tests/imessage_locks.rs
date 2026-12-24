//! The iMessage adapter's typing, stop and read signals must never wait on themselves: each runs on a thread of its own,
//! under a time limit kept by the test's thread, for the local watcher and for a node.

use std::{
    sync::{Arc, mpsc},
    thread,
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Result, Value, json};
use bk_channels::{
    adapter::{Adapter, Event, NodeBridge, Place, StartContext, Status},
    adapters::imessage::{IMessage, Options},
    imsg::{Imsg, ImsgStatusCache, Run},
};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

const LIMIT: Duration = Duration::from_secs(10);

/// Runs `work` on a thread with its own runtime and waits for it here, for a limited time. A call that waits on itself
/// fails the test instead of hanging it.
fn within<T: Send + 'static>(what: &str, work: impl std::future::Future<Output = T> + Send + 'static) -> T {
    let (done, wait) = mpsc::channel();
    thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
        let _ = done.send(runtime.block_on(work));
    });
    wait.recv_timeout(LIMIT).unwrap_or_else(|_| panic!("{what} did not come back within {LIMIT:?}"))
}

/// An imsg that is a program which just waits, and records what it is asked to run.
struct Program {
    runs: Mutex<Vec<Vec<String>>>,
}

impl Imsg for Program {
    fn find(&self) -> Option<String> {
        Some("/bin/sleep".into())
    }
    fn launch(&self, _file: &str, args: Vec<String>, _timeout: Duration) -> BoxFuture<Run> {
        self.runs.lock().push(args);
        Box::pin(async { Run::default() })
    }
}

fn advanced() -> Value {
    json!({"known": true, "tier": "advanced", "basic": true, "selectors": null, "bridge": {"connected": true}, "sip": "disabled", "version": "1"})
}

fn context(connection: Value, node: Option<Arc<dyn NodeBridge>>) -> StartContext {
    StartContext {
        connection,
        secrets: bk_channels::adapter::Secrets::default(),
        cancel: CancellationToken::new(),
        on_status: Arc::new(|_: Status| {}),
        on_message: Arc::new(|_: Event| Box::pin(async {}) as BoxFuture<()>),
        node,
    }
}

fn place() -> Place {
    Place { conversation_id: "42".into(), thread_id: None }
}

#[test]
fn the_local_adapter_signals_without_waiting_on_itself() {
    let program = Arc::new(Program { runs: Mutex::default() });
    let mut options = Options::with(program.clone());
    options.status = Some(ImsgStatusCache::fixed(advanced()));
    options.watch_args = vec!["60".into()];
    let adapter = Arc::new(IMessage::new(options, None));
    let connection = json!({"id": "ch_1", "botId": "bot", "transport": "imsg_local"});

    let started = adapter.clone();
    within("start", async move { started.start(context(connection, None)).await }).expect("it starts");

    let typing = adapter.clone();
    within("typing", async move { typing.typing(&place()).await }).expect("typing");
    let stop = adapter.clone();
    within("stop typing", async move { stop.stop_typing(&place()).await });
    let read = adapter.clone();
    within("mark read", async move { read.mark_read(&place()).await });

    let runs = program.runs.lock().clone();
    let commands: Vec<&str> = runs.iter().filter_map(|args| args.first().map(String::as_str)).collect();
    assert_eq!(commands, ["typing", "typing", "read"], "what imsg was asked to run: {runs:?}");
    assert!(runs[1].contains(&"--stop".to_owned()), "the second asks to stop the bubble: {runs:?}");

    let ended = adapter.clone();
    within("stop", async move { ended.stop().await });
}

/// A node that says it can do everything and records the presence it is asked for.
struct Mac {
    presence: Mutex<Vec<String>>,
}

#[async_trait]
impl NodeBridge for Mac {
    async fn watch(&self, _node: &str, _connection: &str, _bot: &str, _action: &str, _cursor: f64) -> Result<Value> {
        Ok(json!({"cursor": 0, "events": [], "imsg": advanced(), "nodeName": "Studio"}))
    }
    async fn send(&self, _node: &str, _connection: &str, _bot: &str, _chat: &str, _text: &str) -> Result<Value> {
        Ok(json!({"ok": true}))
    }
    async fn presence(&self, _node: &str, _connection: &str, _bot: &str, chat: &str, action: &str) -> Result<Value> {
        self.presence.lock().push(format!("{action}:{chat}"));
        Ok(json!({"ok": true}))
    }
    async fn check_node(&self, _node: &str) -> Result<Value> {
        Ok(json!({"ok": true}))
    }
}

#[test]
fn the_node_adapter_signals_without_waiting_on_itself() {
    let mac = Arc::new(Mac { presence: Mutex::default() });
    let mut options = Options::with(Arc::new(Program { runs: Mutex::default() }));
    options.poll_interval_ms = 60_000;
    let adapter = Arc::new(IMessage::new(options, Some(mac.clone())));
    let connection = json!({"id": "ch_2", "botId": "bot", "transport": "imsg_node", "nodeHostId": "mac1"});

    let started = adapter.clone();
    let bridge: Arc<dyn NodeBridge> = mac.clone();
    within("start", async move { started.start(context(connection, Some(bridge))).await }).expect("it starts");

    let typing = adapter.clone();
    within("typing", async move { typing.typing(&place()).await }).expect("typing");
    let stop = adapter.clone();
    within("stop typing", async move { stop.stop_typing(&place()).await });
    let read = adapter.clone();
    within("mark read", async move { read.mark_read(&place()).await });

    assert_eq!(*mac.presence.lock(), ["typing:42", "typing_stop:42", "read:42"]);
    let ended = adapter.clone();
    within("stop", async move { ended.stop().await });
}
