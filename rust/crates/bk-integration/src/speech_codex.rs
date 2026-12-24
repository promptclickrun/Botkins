//! Live voice on the person's ChatGPT sign-in: an app server of Codex's own for each session, started
//! from the command the Codex provider uses, and what its sessions say and ask brought to the voice
//! desk (`codexVoice` of `runtime.mjs`).

use std::{
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_plans::{Plans, provider::Provider, providers::codex::Codex, registry::Providers, rpc::Rpc};
use bk_voice::{
    codex::{Callbacks, CodexVoice, Connector, Event, Helper, Notified, Peer, PeerError, Served},
    desk::{Desk, Said},
    voice::CodexHelper,
};
use parking_lot::Mutex;
use tokio::{
    sync::{broadcast::error::RecvError, mpsc},
    task::JoinHandle,
};

const NOT_INSTALLED: &str = "The Codex CLI isn't installed.";
/// What a session said that the desk hasn't taken yet. Speech comes slower than it is written down.
const WAITING: usize = 512;

/// What a session has to tell the desk, in the order it told it.
enum Told {
    Session(String, Value),
    Event(String, Event),
}

/// Codex's live voice, for the voice feature.
pub struct ChatGptVoice {
    helper: Arc<dyn CodexHelper>,
    /// The same sessions, for computer use.
    codex: Arc<CodexVoice>,
    /// Set once the desk is there: it is made after the helper it is given.
    desk: Arc<OnceLock<Weak<Desk>>>,
}

impl ChatGptVoice {
    /// Nothing where Codex isn't one of this host's providers. Called inside the runtime.
    pub fn new(ws: &Arc<Workspace>, plans: &Plans) -> Option<Self> {
        let providers = plans.providers().clone();
        providers.require("codex").ok()?;
        let desk: Arc<OnceLock<Weak<Desk>>> = Arc::default();
        let (tell, mut told) = mpsc::channel::<Told>(WAITING);
        let (tools, events, sessions) = (desk.clone(), tell.clone(), tell);
        let log: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(|line| tracing::info!("{line}"));
        let callbacks = Callbacks {
            on_tool: Arc::new(move |session, tool, args| {
                let desk = tools.get().and_then(Weak::upgrade);
                Box::pin(async move {
                    let Some(desk) = desk else { return Err(Error::new("That live voice session has ended.")) };
                    desk.live_tool(&session, &tool, &args).await
                })
            }),
            on_event: Arc::new(move |session, event| {
                if events.try_send(Told::Event(session.to_owned(), event)).is_err() {
                    tracing::warn!("voice: words of a live session were left out");
                }
            }),
            on_session: Arc::new(move |session, about| {
                if sessions.try_send(Told::Session(session.to_owned(), about)).is_err() {
                    tracing::warn!("voice: a live session's chat couldn't be noted");
                }
            }),
            bot_name: Arc::new(String::new),
            log,
        };
        let voice = CodexVoice::new(Arc::new(Found { codex: plans.codex(), providers }), callbacks);
        let (to, owner) = (desk.clone(), Arc::downgrade(ws));
        tokio::spawn(async move {
            while let Some(told) = told.recv().await {
                let (Some(desk), Some(ws)) = (to.get().and_then(Weak::upgrade), owner.upgrade()) else { continue };
                deliver(&ws, &desk, told).await;
            }
        });
        Some(Self { helper: Arc::new(Helper(voice.clone())), codex: voice, desk })
    }

    pub fn helper(&self) -> Arc<dyn CodexHelper> {
        self.helper.clone()
    }

    /// The sessions themselves, for computer use's channel.
    pub fn sessions(&self) -> Arc<CodexVoice> {
        self.codex.clone()
    }

    pub fn connect(&self, desk: &Arc<Desk>) {
        let _ = self.desk.set(Arc::downgrade(desk));
    }
}

async fn deliver(ws: &Arc<Workspace>, desk: &Arc<Desk>, told: Told) {
    match told {
        // A session the link started for a phone says which chat it is for, so its tool calls run there.
        Told::Session(session, about) => {
            desk.note_session(
                &session,
                about.at("chatId"),
                about.at("author").as_object().cloned(),
                about.text("delivery"),
                about.text("place") == Some("car"),
            )
            .await;
        }
        // Only this window's own session is shown here and decides its peer-to-peer rule: a phone's
        // session, which the link started, is the phone's to show.
        Told::Event(session, event) => {
            let own = desk.is_own(&session);
            let shown = match event {
                Event::Transcript { role, item, text, is_final, started } => {
                    let said = Said { role: &role, item: item.as_deref(), replace: false, started, run_id: None };
                    desk.heard(&session, &text, is_final, said).await;
                    let mut shown = json!({"sessionId": session, "type": "transcript", "role": role, "text": text, "final": is_final});
                    if let Some(item) = item {
                        shown["item"] = json!(item);
                        if started || is_final {
                            shown["started"] = json!(started);
                        }
                    }
                    shown
                }
                Event::Ended { reason } => {
                    if own {
                        ws.host.peer_to_peer(false);
                    }
                    desk.forget(&session).await;
                    let mut shown = json!({"sessionId": session, "type": "ended"});
                    if let Some(reason) = reason {
                        shown["reason"] = json!(reason);
                    }
                    shown
                }
            };
            if own {
                ws.host.window_send("live-voice", shown);
            }
        }
    }
}

/// The Codex provider's command and account.
struct Found {
    codex: Codex,
    providers: Arc<Providers>,
}

impl Connector for Found {
    fn connect(&self) -> BoxFuture<Result<Arc<dyn Peer>>> {
        let cli = self.codex.cli();
        Box::pin(async move {
            let Some(cli) = cli else { return Err(Error::new(NOT_INSTALLED)) };
            let Some(file) = cli.locate().await? else { return Err(Error::new(NOT_INSTALLED)) };
            let env = cli.environment(&[("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", Some("Botkins"))]).await;
            let rpc = Rpc::spawn(&file, &["app-server".to_owned()], &env, None, false).map_err(|error| Error::system(error.message))?;
            Ok(Arc::new(Stdio { rpc, telling: Mutex::default() }) as Arc<dyn Peer>)
        })
    }

    /// Codex is asked only while it is switched on.
    fn signed_in(&self) -> BoxFuture<bool> {
        let on = self.providers.require("codex").is_ok_and(|provider| self.providers.is_enabled(provider.as_ref()));
        let status = on.then(|| self.codex.status());
        Box::pin(async move {
            let Some(status) = status else { return false };
            status.await.is_ok_and(|status| status.truthy("installed") && status.truthy("connected"))
        })
    }
}

struct Stdio {
    rpc: Arc<Rpc>,
    /// A notification that is still being written: the next request goes after it.
    telling: Mutex<Option<JoinHandle<()>>>,
}

impl Peer for Stdio {
    fn request(&self, method: &str, params: Value, timeout: Duration) -> BoxFuture<std::result::Result<Value, PeerError>> {
        let (rpc, method, before) = (self.rpc.clone(), method.to_owned(), self.telling.lock().take());
        Box::pin(async move {
            if let Some(before) = before {
                let _ = before.await;
            }
            let params = (!params.is_null()).then_some(params);
            rpc.request(&method, params, timeout).await.map_err(|error| PeerError { message: error.message })
        })
    }

    fn notify(&self, method: &str, params: Value) {
        let (rpc, method) = (self.rpc.clone(), method.to_owned());
        let before = self.telling.lock().take();
        *self.telling.lock() = Some(tokio::spawn(async move {
            if let Some(before) = before {
                let _ = before.await;
            }
            let params = (!params.is_null()).then_some(params);
            let _ = rpc.notify(&method, params).await;
        }));
    }

    fn on_notification(&self, handler: Notified) {
        let (mut notices, mut exited) = (self.rpc.notifications(), self.rpc.exited());
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    notice = notices.recv() => match notice {
                        Ok((method, params)) => handler(&method, &params),
                        Err(RecvError::Lagged(_)) => {}
                        Err(RecvError::Closed) => break,
                    },
                    // What it said before it ended is read first.
                    _ = exited.wait_for(Option::is_some) => break,
                }
            }
        });
    }

    fn on_request(&self, handler: Arc<dyn Fn(String, Value) -> BoxFuture<Served> + Send + Sync>) {
        self.rpc.on_request(Arc::new(move |method, params| handler(method, params)));
    }

    fn exited(&self) -> BoxFuture<()> {
        let mut exited = self.rpc.exited();
        Box::pin(async move {
            let _ = exited.wait_for(Option::is_some).await;
        })
    }

    fn close(&self) -> BoxFuture<()> {
        let rpc = self.rpc.clone();
        Box::pin(async move { rpc.close().await })
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// Writes down what it is sent. It tells something and asks something before it answers.
    const SERVER: &str = r#"
read -r line; printf '%s\n' "$line" >> "$1"
read -r line; printf '%s\n' "$line" >> "$1"
echo '{"method":"thread/started","params":{"n":1}}'
echo '{"id":"s1","method":"item/tool/call","params":{"tool":"look"}}'
read -r line; printf '%s\n' "$line" >> "$1"
echo '{"id":1,"result":{"ok":true}}'
"#;

    #[tokio::test]
    async fn an_app_server_hears_in_order_and_is_answered() {
        let folder = tempfile::tempdir().unwrap();
        let log = folder.path().join("sent");
        let args = ["-c", SERVER, "sh", log.to_str().unwrap()].map(str::to_owned);
        let rpc = Rpc::spawn("/bin/sh", &args, &Default::default(), None, false).unwrap();
        let peer = Stdio { rpc, telling: Mutex::default() };
        let told: Arc<Mutex<Vec<String>>> = Arc::default();
        let kept = told.clone();
        peer.on_notification(Arc::new(move |method, _| kept.lock().push(method.to_owned())));
        peer.on_request(Arc::new(|method, params| Box::pin(async move { Ok(json!({"asked": method, "tool": params["tool"]})) })));

        // A notification is written before the request that follows it, and a null is no `params`.
        peer.notify("initialized", Value::Null);
        let answer = peer.request("initialize", json!({"a": 1}), Duration::from_secs(20)).await.map_err(|error| error.message);
        assert_eq!(answer, Ok(json!({"ok": true})));
        tokio::time::timeout(Duration::from_secs(20), peer.exited()).await.unwrap();
        peer.close().await;

        let sent: Vec<Value> = std::fs::read_to_string(&log).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(sent[0], json!({"method": "initialized"}));
        assert_eq!(sent[1], json!({"id": 1, "method": "initialize", "params": {"a": 1}}));
        assert_eq!(sent[2], json!({"id": "s1", "result": {"asked": "item/tool/call", "tool": "look"}}));
        let heard = async {
            while told.lock().is_empty() {
                tokio::task::yield_now().await;
            }
        };
        tokio::time::timeout(Duration::from_secs(20), heard).await.unwrap();
        assert_eq!(*told.lock(), ["thread/started"]);
    }
}
