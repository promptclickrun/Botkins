//! One running `codex app-server`, and who hears what of it.
//!
//! What Codex tells and what it asks arrive on one pipe, and are kept in that order for the thread
//! they are about: an approval is never handled before the item it is for.

use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Weak},
    time::Duration,
};

use bk_next::failure::{Failure, Outcome, PROVIDER_EXIT};
use bk_plans::{
    resolver::ProviderCli,
    rpc::{Rpc, RpcError},
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::wire::text;

/// The answer to a request of Codex's: a result, or an error's code and words.
pub type Answer = Result<Value, (i64, String)>;

pub enum Heard {
    Told { method: String, params: Value },
    Asked { method: String, params: Value, answer: oneshot::Sender<Answer> },
}

type Routes = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Heard>>>>;

pub struct Link {
    pub rpc: Arc<Rpc>,
    routes: Routes,
}

/// A program that nobody can talk to any more is ended: its reader would keep it.
impl Drop for Link {
    fn drop(&mut self) {
        self.rpc.kill_now();
    }
}

/// A thread's own stream of what Codex says of it. Dropped, the thread is heard by nobody.
pub struct Route {
    thread: String,
    routes: Routes,
    pub heard: mpsc::UnboundedReceiver<Heard>,
}

impl Drop for Route {
    fn drop(&mut self) {
        self.routes.lock().remove(&self.thread);
    }
}

pub fn failed(error: RpcError) -> Failure {
    if error.is(PROVIDER_EXIT) { Failure::coded(PROVIDER_EXIT, error.message) } else { Failure::new(error.message) }
}

/// What is answered when no turn waits for a request: nothing is allowed.
pub fn refusal(method: &str) -> Answer {
    match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => Ok(json!({"decision": "decline"})),
        "item/permissions/requestApproval" => Ok(json!({"permissions": {}, "scope": "turn"})),
        "mcpServer/elicitation/request" => Ok(json!({"action": "cancel", "content": null, "_meta": null})),
        other => Err((-32601, format!("Unsupported request: {other}"))),
    }
}

fn thread_of(params: &Value) -> Option<&str> {
    text(params, "threadId").or_else(|| params.get("thread").and_then(|thread| text(thread, "id")))
}

impl Link {
    /// Starts Codex's app server and shakes hands. `account_changed` hears that the sign-in changed.
    pub async fn start(cli: &ProviderCli, home: Option<&Path>, version: &str, account_changed: Weak<dyn Fn() + Send + Sync>) -> Outcome<Arc<Link>> {
        let Some(file) = cli.locate().await.map_err(|error| Failure::new(error.message()))? else {
            return Err(Failure::new("The Codex CLI isn't installed. Install it from https://developers.openai.com/codex/cli and try again."));
        };
        // Botkins decides when a thread is unloaded; Codex's own delay would only add to that.
        // The folder whose sign-in is watched is the one Codex reads. It refuses one that isn't there.
        let home = home.filter(|home| home.is_dir()).map(|home| home.to_string_lossy().into_owned());
        let mut own = vec![("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", Some("Botkins"))];
        if let Some(home) = &home {
            own.push(("CODEX_HOME", Some(home.as_str())));
        }
        let env = cli.environment(&own).await;
        let args = ["app-server".to_owned(), "-c".to_owned(), "thread_unload_delay_secs=0".to_owned()];
        let rpc = Rpc::spawn(&file, &args, &env, None, false).map_err(failed)?;
        let routes: Routes = Arc::default();
        let told = routes.clone();
        rpc.on_notification(Arc::new(move |method, params| {
            if method == "account/updated"
                && let Some(changed) = account_changed.upgrade()
            {
                changed();
            }
            if let Some(thread) = thread_of(params)
                && let Some(route) = told.lock().get(thread)
            {
                let _ = route.send(Heard::Told { method: method.to_owned(), params: params.clone() });
            }
        }));
        let asked = routes.clone();
        rpc.on_request(Arc::new(move |method, params| {
            // Queued before this returns, so it keeps its place among what is told.
            let (answer, answered) = oneshot::channel();
            let waiting = thread_of(&params).and_then(|thread| asked.lock().get(thread).cloned());
            let unheard = match waiting {
                Some(route) => route.send(Heard::Asked { method: method.clone(), params, answer }).err().map(|_| ()),
                None => Some(()),
            };
            Box::pin(async move {
                if unheard.is_some() {
                    return refusal(&method);
                }
                answered.await.unwrap_or_else(|_| refusal(&method))
            })
        }));
        // "Run everything" is Codex's granular policy, which it takes only from a client that says it
        // uses the experimental API.
        let hello = json!({"clientInfo": {"name": "botkins", "title": "Botkins", "version": version}, "capabilities": {"experimentalApi": true, "requestAttestation": false}});
        // Whole before the greeting: a start that is given up half way ends the program, as the drop does.
        let link = Link { rpc, routes };
        if let Err(error) = link.rpc.request("initialize", Some(hello), Duration::from_secs(60)).await {
            link.rpc.close().await;
            return Err(failed(error));
        }
        let _ = link.rpc.notify("initialized", None).await;
        Ok(Arc::new(link))
    }

    /// Hears a thread from here on.
    pub fn route(&self, thread: &str) -> Route {
        let (send, heard) = mpsc::unbounded_channel();
        self.routes.lock().insert(thread.to_owned(), send);
        Route { thread: thread.to_owned(), routes: self.routes.clone(), heard }
    }

    pub fn busy(&self) -> bool {
        !self.routes.lock().is_empty()
    }

    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, RpcError> {
        self.rpc.request(method, Some(params), timeout).await
    }

    /// Unsubscribes from a thread and waits a moment until Codex has closed it.
    pub async fn unload(&self, thread: &str) {
        if self.rpc.is_closed() {
            return;
        }
        let mut notices = self.rpc.notifications();
        let asked = self.request("thread/unsubscribe", json!({"threadId": thread}), Duration::from_secs(10)).await;
        if asked.ok().as_ref().and_then(|answer| text(answer, "status")) != Some("unsubscribed") {
            return;
        }
        let closed = async {
            loop {
                match notices.recv().await {
                    Ok((method, params)) if method == "thread/closed" && thread_of(&params) == Some(thread) => break,
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(5), closed).await;
    }
}
