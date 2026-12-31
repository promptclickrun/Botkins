//! iMessage on this node: the watch, the send and the typing bubble that a channel on another of the
//! owner's computers asks for, each done with this Mac's `imsg` as a channel of this computer does it.

use std::{sync::Arc, time::Duration};

use bk_base::{Result, Value, json};
use bk_channels::{
    adapter::{Adapter as _, Event, StartContext, Status},
    adapters::imessage::{AUTOMATION, FULL_DISK, IMessage, Options, run_imsg_presence, run_imsg_send},
    imsg::ImsgStatusCache,
};
use bk_core::BoxFuture;
use tokio_util::sync::CancellationToken;

use crate::ports::{Messages, WatchSink, Watching};

/// This computer's `imsg`.
pub struct ImsgMessages {
    options: Options,
    status: Arc<ImsgStatusCache>,
}

impl ImsgMessages {
    pub fn new(mut options: Options) -> Arc<Self> {
        let status = options.status.clone().unwrap_or_else(|| ImsgStatusCache::system(options.imsg.clone()));
        options.status = Some(status.clone());
        Arc::new(Self { options, status })
    }
}

/// A watch that runs until it is stopped.
struct Watch(CancellationToken);

impl Watching for Watch {
    fn stop(&self) {
        self.0.cancel();
    }
}

impl Messages for ImsgMessages {
    fn available(&self) -> bool {
        cfg!(target_os = "macos") || self.options.imsg.find().is_some()
    }

    fn status(&self) -> Value {
        self.status.peek()
    }

    fn ensure_status(&self) -> BoxFuture<Value> {
        let status = self.status.clone();
        Box::pin(async move { status.current().await })
    }

    fn start_watch(&self, connection: &str, _node_name: &str, sink: Arc<dyn WatchSink>) -> BoxFuture<Result<Arc<dyn Watching>>> {
        // The adapter of a channel on this computer: it starts `imsg` again when it ends, reads what each
        // message came over, and says when macOS waits for the person.
        let adapter = IMessage::new(self.options.clone(), None);
        let cancel = CancellationToken::new();
        let (said, heard) = (sink.clone(), sink);
        let context = StartContext {
            connection: json!({"id": connection, "kind": "imessage", "transport": "imsg_local"}),
            secrets: Default::default(),
            cancel: cancel.clone(),
            on_status: Arc::new(move |status: Status| match status.state.as_str() {
                "waiting_permission" => said.permission_waiting(""),
                "connected" => said.watching(),
                "disconnected" => said.ended(),
                _ => {}
            }),
            on_message: Arc::new(move |event: Event| {
                heard.event(event.raw);
                Box::pin(async {}) as BoxFuture<()>
            }),
            node: None,
        };
        Box::pin(async move {
            adapter.start(context).await?;
            Ok(Arc::new(Watch(cancel)) as Arc<dyn Watching>)
        })
    }

    fn send(&self, chat_id: &str, text: &str, node_name: &str) -> BoxFuture<Result<Value>> {
        let (imsg, timeout) = (self.options.imsg.clone(), Duration::from_millis(self.options.send_timeout_ms));
        let (chat, text, node) = (chat_id.to_owned(), text.to_owned(), node_name.to_owned());
        let status = self.status.clone();
        Box::pin(async move {
            let current = status.current().await;
            match run_imsg_send(&chat, &text, &*imsg, &current, timeout, &node).await {
                Ok(sent) => Ok(json!({"ok":true, "guid":sent.id, "sendState":if sent.delivered { "delivered" } else { "sent" }})),
                Err(error) if matches!(error.code(), Some(AUTOMATION | FULL_DISK)) => {
                    Ok(json!({"ok":false,"waitingForPermission":true,"permissionKind":error.code(),"detail":error.message()}))
                }
                Err(error) => Err(error),
            }
        })
    }

    fn presence(&self, action: &str, chat_id: &str, status: Value) -> BoxFuture<Result<Value>> {
        let imsg = self.options.imsg.clone();
        let (action, chat) = (action.to_owned(), chat_id.to_owned());
        Box::pin(async move { Ok(json!({"ok": run_imsg_presence(&action, &chat, &status, &*imsg).await})) })
    }
}
