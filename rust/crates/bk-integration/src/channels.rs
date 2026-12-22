//! The two ways channels and workflows reach each other: a message heard on a channel starts the workflows that wait for it,
//! and a workflow's Notification step is sent through the channels.
//!
//! Follows `onChannelMessage` and the notification step of desktop/desktop/workflows.mjs, and `checkNotifyTargets`,
//! `describeNotifyTargets` and `notifyWorkflowStep` of desktop/desktop/channels/index.mjs. Each side holds the other weakly,
//! so neither keeps the other (or the workspace) alive.
//!
//! Wire them in this order, outside any hold of the state:
//! ```ignore
//! let workflows = bk_workflows::install(&ws, &mut registry);
//! let manager = bk_channels::install(&ws, &mut registry, Ports { workflows: Some(ChannelTrigger::port(&workflows)), ..ports });
//! let links = WorkflowChannels::install(&workflows, &ws, &manager);
//! ```
//! Keep `links` for the routines: they check and describe their destinations through it.

use std::sync::{Arc, Weak};

use bk_base::{Error, JsonMut, Result, Value};
use bk_channels::{ChannelManager, WorkflowTrigger, types::clean_notify_channels};
use bk_core::{BoxFuture, Workspace};
use bk_state::State;
use bk_workflows::{Workflows, collab::NotifyChannels};

const UNAVAILABLE: &str = "Channels aren't available on this computer.";

/// Tells the workflows that wait for it that a message came in on a channel.
pub struct ChannelTrigger {
    workflows: Weak<Workflows>,
}

impl ChannelTrigger {
    pub fn new(workflows: &Arc<Workflows>) -> Arc<Self> {
        Arc::new(Self { workflows: Arc::downgrade(workflows) })
    }

    /// For `Ports { workflows: Some(..) }`: it is made before the manager, so the workflows come first.
    pub fn port(workflows: &Arc<Workflows>) -> Arc<dyn WorkflowTrigger> {
        Self::new(workflows)
    }
}

impl WorkflowTrigger for ChannelTrigger {
    /// Nothing happens when the workflows are gone. The text is passed on as heard, as the JavaScript host does.
    fn on_channel_message(&self, event: &Value) {
        if let Some(workflows) = self.workflows.upgrade() {
            workflows.on_channel_message(event);
        }
    }
}

/// What a workflow's Notification step and a routine's channel destinations ask of the channels.
///
/// The checks and descriptions take the state from the caller, which holds it already: nothing here asks for it again,
/// and nothing is copied from it, so what they say is what the connections serve at that moment. The methods without
/// `_in` read the state themselves, for a caller that doesn't hold it.
pub struct WorkflowChannels {
    ws: Weak<Workspace>,
    manager: Weak<ChannelManager>,
}

impl WorkflowChannels {
    pub fn new(ws: &Arc<Workspace>, manager: &Arc<ChannelManager>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), manager: Arc::downgrade(manager) })
    }

    /// Makes it, and gives it to the workflows to check and send their notifications through.
    pub fn install(workflows: &Arc<Workflows>, ws: &Arc<Workspace>, manager: &Arc<ChannelManager>) -> Arc<Self> {
        let links = Self::new(ws, manager);
        workflows.set_channels(links.clone());
        links
    }

    fn manager(&self) -> Result<Arc<ChannelManager>> {
        self.manager.upgrade().ok_or_else(|| Error::new(UNAVAILABLE))
    }

    fn live(&self) -> Option<(Arc<Workspace>, Arc<ChannelManager>)> {
        let ws = self.ws.upgrade().filter(|ws| !ws.is_closing())?;
        Some((ws, self.manager.upgrade()?))
    }

    /// Cleans and checks destinations the owner chose: an error says in words which one its connection doesn't serve. A
    /// destination in `keep` passes as it is.
    pub fn check_in(&self, state: &State, raw: &Value, keep: &[Value]) -> Result<Vec<Value>> {
        self.manager()?.check_notify_targets_in(state, raw, keep)
    }

    /// [`WorkflowChannels::check_in`] for the lists a routine carries.
    pub fn check_value_in(&self, state: &State, list: &Value, keep: &Value) -> Result<Value> {
        let keep = keep.as_array().map(Vec::as_slice).unwrap_or_default();
        self.check_in(state, list, keep).map(Value::Array)
    }

    /// Where destinations go, in words ("Team bot: Una").
    pub fn describe_in(&self, state: &State, targets: &[Value]) -> Vec<String> {
        match self.manager.upgrade() {
            Some(manager) => manager.describe_notify_targets_in(state, targets),
            None => Vec::new(),
        }
    }

    /// [`WorkflowChannels::describe_in`] for the lists a routine's view carries.
    pub fn describe_value_in(&self, state: &State, list: &Value) -> Value {
        let targets = clean_notify_channels(list).unwrap_or_default();
        Value::Array(self.describe_in(state, &targets).into_iter().map(Value::String).collect())
    }

    /// The conversations a connection (or every connection, for `null`) may notify.
    pub fn destinations_in(&self, state: &State, reference: &Value) -> Vec<Value> {
        match self.manager.upgrade() {
            Some(manager) => manager.notify_destinations_in(state, reference),
            None => Vec::new(),
        }
    }

    /// [`WorkflowChannels::check_in`] for a caller that doesn't hold the state.
    pub fn check_targets(&self, raw: &Value, keep: &[Value]) -> Result<Vec<Value>> {
        let (ws, manager) = self.live().ok_or_else(|| Error::new(UNAVAILABLE))?;
        manager.check_notify_targets(&ws, raw, keep)
    }

    /// [`WorkflowChannels::destinations_in`] for a caller that doesn't hold the state.
    pub fn destinations(&self, reference: &Value) -> Vec<Value> {
        match self.live() {
            Some((ws, manager)) => manager.notify_destinations(&ws, reference),
            None => Vec::new(),
        }
    }
}

/// A target that could not be tried: nothing was sent.
fn unavailable(target: &Value) -> Value {
    let mut out = target.as_object().cloned().unwrap_or_default();
    out.put("ok", false);
    out.put("reason", "unavailable");
    Value::Object(out)
}

impl NotifyChannels for WorkflowChannels {
    /// An error is the refusal of a workflow's save, as in the JavaScript host.
    fn check_notify_targets(&self, state: &State, wanted: &[Value], keep: &[Value]) -> Result<Vec<Value>> {
        self.check_in(state, &Value::Array(wanted.to_vec()), keep)
    }

    fn can_notify(&self) -> bool {
        self.live().is_some()
    }

    /// The manager decides each one again when it sends (approved, running, not paused, not in quiet hours) and keeps what
    /// goes out free of secrets; nothing is held while it waits.
    fn notify_workflow_step(&self, targets: &[Value], title: &str, body: &str, run_id: &str) -> BoxFuture<Vec<Value>> {
        let live = self.live();
        let (targets, title, body, run_id) = (targets.to_vec(), title.to_owned(), body.to_owned(), run_id.to_owned());
        Box::pin(async move {
            let Some((ws, manager)) = live else { return targets.iter().map(unavailable).collect() };
            manager.notify_workflow_step(&ws, &targets, &title, &body, &run_id).await
        })
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex as Locked},
        time::{Duration, Instant},
    };

    use bk_base::{Json, Map, Result, Value, js, json, now_ms};
    use bk_channels::{
        ChannelManager, Ports,
        adapter::Adapter,
        adapters::telegram::{Options, Telegram},
    };
    use bk_core::{Engine, Headless, Opening, Registry, Sent, Vault, Workspace};
    use bk_state::{Bot, Docs, Message, Run};
    use bk_workflows::{Save, Workflows};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };
    use tokio_util::sync::CancellationToken;

    use super::*;

    const TOKEN: &str = "123456:tg-test-token-abcdef";

    /// Keeps secrets in memory.
    #[derive(Default)]
    struct MemoryVault(Locked<HashMap<String, String>>);

    impl Vault for MemoryVault {
        fn is_locked(&self) -> bool {
            false
        }
        fn get(&self, id: &str) -> Option<String> {
            self.0.lock().unwrap().get(id).cloned()
        }
        fn put(&self, id: &str, secret: &str, _about: Map) -> Result<()> {
            self.0.lock().unwrap().insert(id.to_owned(), secret.to_owned());
            Ok(())
        }
        fn remove(&self, id: &str) {
            self.0.lock().unwrap().remove(id);
        }
    }

    /// An engine that adds the run and the message to the chat and goes no further.
    struct Quiet;

    impl Engine for Quiet {
        fn submit(&self, ws: &Arc<Workspace>, chat: &str, text: &str, _options: Map) -> Result<Sent> {
            let run = format!("run-{}", now_ms());
            let mut state = ws.write();
            state.add_run(Run { id: run.clone(), chat_id: chat.into(), time: now_ms(), status: "Working".into(), ..Run::default() });
            if let Some(held) = state.chat_mut(chat) {
                held.messages.push(Message {
                    role: "user".into(),
                    text: Some(text.into()),
                    run_id: Some(run.clone()),
                    time: Some(now_ms()),
                    ..Message::default()
                });
            }
            Ok(Sent { run: Some(run), ..Sent::default() })
        }
    }

    /// A Bot API on this computer: it serves the updates it is given and keeps what it is asked to send.
    struct BotApi {
        base: String,
        updates: Arc<Locked<Vec<Value>>>,
        hits: Arc<Locked<Vec<(String, Value)>>>,
    }

    impl BotApi {
        fn said(&self) -> Vec<Value> {
            self.hits.lock().unwrap().iter().filter(|(method, _)| method == "sendMessage").map(|(_, body)| body.clone()).collect()
        }
        fn hear(&self, id: i64, from: i64, text: &str) {
            self.updates.lock().unwrap().push(json!({"update_id": id, "message": {"message_id": id, "date": 1_700_000_000, "text": text, "chat": {"id": from, "type": "private"}, "from": {"id": from, "first_name": "Una", "is_bot": false}}}));
        }
    }

    async fn read_request(stream: &mut TcpStream) -> Option<(String, Value)> {
        let mut data = Vec::new();
        let mut chunk = [0u8; 4096];
        let end = loop {
            let read = stream.read(&mut chunk).await.ok()?;
            if read == 0 {
                return None;
            }
            data.extend_from_slice(&chunk[..read]);
            if let Some(at) = data.windows(4).position(|window| window == b"\r\n\r\n") {
                break at + 4;
            }
        };
        let head = String::from_utf8_lossy(&data[..end]).into_owned();
        let mut lines = head.split("\r\n");
        let path = lines.next()?.split(' ').nth(1)?.to_owned();
        let length =
            lines.find_map(|line| line.to_lowercase().strip_prefix("content-length:").and_then(|value| value.trim().parse::<usize>().ok())).unwrap_or(0);
        while data.len() < end + length {
            let read = stream.read(&mut chunk).await.ok()?;
            if read == 0 {
                break;
            }
            data.extend_from_slice(&chunk[..read]);
        }
        let body = serde_json::from_slice(&data[end..(end + length).min(data.len())]).unwrap_or(Value::Null);
        Some((path, body))
    }

    async fn bot_api() -> BotApi {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a local port");
        let base = format!("http://{}", listener.local_addr().expect("an address"));
        let updates: Arc<Locked<Vec<Value>>> = Arc::default();
        let hits: Arc<Locked<Vec<(String, Value)>>> = Arc::default();
        let (queue, seen) = (updates.clone(), hits.clone());
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { return };
                let (queue, seen) = (queue.clone(), seen.clone());
                tokio::spawn(async move {
                    let Some((path, body)) = read_request(&mut stream).await else { return };
                    let method = path.rsplit('/').next().unwrap_or_default().to_owned();
                    seen.lock().unwrap().push((method.clone(), body));
                    let result = match method.as_str() {
                        "getMe" => json!({"id": 99, "username": "Botty"}),
                        "getUpdates" => {
                            let waiting: Vec<Value> = std::mem::take(&mut *queue.lock().unwrap());
                            if waiting.is_empty() {
                                tokio::time::sleep(Duration::from_millis(30)).await;
                            }
                            Value::Array(waiting)
                        }
                        "sendMessage" => json!({"message_id": 77}),
                        _ => json!(true),
                    };
                    let body = json!({"ok": true, "result": result}).to_string();
                    let reply =
                        format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = stream.write_all(reply.as_bytes()).await;
                });
            }
        });
        BotApi { base, updates, hits }
    }

    async fn until(what: &str, check: impl Fn() -> bool) {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(15) {
            if check() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("gave up waiting until {what}");
    }

    struct Rig {
        _dir: tempfile::TempDir,
        ws: Arc<Workspace>,
        manager: Arc<ChannelManager>,
        workflows: Arc<Workflows>,
        links: Arc<WorkflowChannels>,
        api: BotApi,
    }

    impl Rig {
        async fn new() -> Self {
            let api = bot_api().await;
            let dir = tempfile::tempdir().expect("a temporary folder");
            let ws = Workspace::open(Opening {
                dir: dir.path().join("data"),
                version: "test".into(),
                host: Arc::new(Headless::default()),
                scrub: None,
                closing: CancellationToken::new(),
            })
            .expect("a workspace");
            ws.put_engine(Arc::new(Quiet));
            ws.put_vault(Arc::new(MemoryVault::default()));
            ws.write().bots_mut().push(Bot { id: "bot_a".into(), name: "Alpha".into(), ..Bot::default() });
            let mut registry = Registry::default();
            let workflows = bk_workflows::install(&ws, &mut registry);
            let base = api.base.clone();
            let mut ports = Ports { workflows: Some(ChannelTrigger::port(&workflows)), ..Ports::default() };
            ports.adapters.push((
                "telegram".to_owned(),
                Arc::new(move |_connection, _node| {
                    Arc::new(Telegram::new(Options { api_base: base.clone(), poll_timeout_secs: 1, base_backoff_ms: 10, max_backoff_ms: 60 }))
                        as Arc<dyn Adapter>
                }),
            ));
            let manager = bk_channels::install(&ws, &mut registry, ports);
            let links = WorkflowChannels::install(&workflows, &ws, &manager);
            ws.set_registry(registry);
            Self { _dir: dir, ws, manager, workflows, links, api }
        }

        /// A Telegram connection that serves Una's direct messages and the group `G7`.
        async fn connect(&self) -> String {
            let policy =
                json!({"dm": "allowlist", "allowlist": [{"senderId": "5", "display": "Una"}], "groups": {"enabled": true, "channels": ["G7"], "mode": "all"}});
            let made = self
                .manager
                .add(&self.ws, &json!({"kind": "telegram", "label": "Team bot", "botId": "bot_a", "secrets": {"botToken": TOKEN}, "policy": policy}))
                .await
                .expect("a connection");
            made.text("id").expect("an id").to_owned()
        }

        async fn finish(self) {
            self.manager.stop_all(&self.ws).await;
        }
    }

    fn to(connection: &str, conversation: &str) -> Value {
        json!({"connectionId": connection, "conversationId": conversation})
    }

    fn first(results: &[Value]) -> (bool, &str) {
        (results[0].truthy("ok"), results[0].text("reason").unwrap_or_default())
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_message_on_a_channel_starts_a_workflow_whose_notification_goes_back_to_the_channel() {
        let rig = Rig::new().await;
        let connection = rig.connect().await;
        let workflow = |channels: Vec<Value>| {
            json!({"name": "Echo", "enabled": true, "nodes": [
                {"id": "t", "kind": "trigger", "triggerKind": "channel", "label": "Start", "config": {"channel": "telegram", "connection": connection}},
                {"id": "o", "kind": "output", "label": "o", "config": {"destination": "notification", "title": "Done", "template": "Heard: {{text}}", "channels": channels}},
            ], "edges": [{"id": "t-o", "from": "t", "to": "o"}]})
        };
        let refused = rig.workflows.create(&workflow(vec![to(&connection, "5"), to(&connection, "9")]), &Save::by("owner"), None).unwrap_err();
        assert!(refused.message().contains("isn't an approved conversation"), "{}", refused.message());
        assert!(rig.ws.read().docs(Docs::Workflows).is_empty(), "nothing is saved with a destination that is not served");
        let made = rig.workflows.create(&workflow(vec![to(&connection, "5")]), &Save::by("owner"), None).expect("a workflow");
        let saved = rig.ws.read().doc(Docs::Workflows, made.text("id").unwrap()).cloned().expect("it is kept");
        let kept = saved.at("nodes").as_array().unwrap()[1].at("config").list("channels").to_vec();
        assert_eq!(kept, vec![to(&connection, "5")]);

        rig.api.hear(10, 5, "hello");
        until("the notification arrives", || !rig.api.said().is_empty()).await;
        let said = rig.api.said();
        assert_eq!(said.len(), 1);
        assert_eq!(js::string(said[0].at("chat_id")), "5");
        assert!(said[0].text("text").unwrap().contains("Heard: hello"), "{said:?}");

        until("the run ends", || rig.ws.read().docs(Docs::WorkflowRuns).iter().all(|run| !matches!(run.text("status"), Some("running" | "queued")))).await;
        let runs = rig.ws.read().docs(Docs::WorkflowRuns).to_vec();
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert_eq!(runs[0].text("status"), Some("completed"), "{runs:?}");
        let results = runs[0].at("steps").at("o").list("channelNotifications").to_vec();
        assert_eq!(first(&results), (true, ""));
        rig.finish().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn what_the_connection_does_not_serve_is_refused_and_nothing_is_sent() {
        let rig = Rig::new().await;
        let connection = rig.connect().await;

        let stranger = rig.links.notify_workflow_step(&[to(&connection, "9")], "Done", "hi", "run-1").await;
        assert_eq!(first(&stranger), (false, "not_approved"));

        let heard = rig.links.notify_workflow_step(&[to(&connection, "5")], "Done", "hi", "run-1").await;
        assert_eq!(first(&heard), (true, ""));
        assert_eq!(rig.api.said().len(), 1);

        rig.manager.set_policy(&rig.ws, &json!(connection), &json!({"allowlist": []})).expect("a policy");
        let removed = rig.links.notify_workflow_step(&[to(&connection, "5")], "Done", "hi", "run-2").await;
        assert_eq!(first(&removed), (false, "not_approved"));
        assert_eq!(rig.api.said().len(), 1, "the second notification was not sent");
        assert!(!removed[0].to_string().contains(TOKEN));
        rig.finish().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_paused_connection_sends_nothing_and_says_so() {
        let rig = Rig::new().await;
        let connection = rig.connect().await;
        rig.manager.pause(&rig.ws, &json!(connection)).await.expect("paused");
        let results = rig.links.notify_workflow_step(&[to(&connection, "5")], "Done", "hi", "run-1").await;
        assert_eq!(first(&results), (false, "paused"));
        assert!(rig.api.said().is_empty());
        rig.finish().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_secrets_of_a_connection_never_leave_in_a_notification() {
        let rig = Rig::new().await;
        let connection = rig.connect().await;
        let results = rig.links.notify_workflow_step(&[to(&connection, "5")], "Token", &format!("the token is {TOKEN}"), "run-1").await;
        assert_eq!(first(&results), (true, ""));
        let said = rig.api.said();
        assert_eq!(said.len(), 1);
        assert!(!said[0].to_string().contains(TOKEN), "{said:?}");
        rig.finish().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_save_checks_the_destinations_in_the_state_it_holds_and_refuses_the_rest() {
        let rig = Rig::new().await;
        let connection = rig.connect().await;
        let kept = [to(&connection, "5"), to(&connection, "G7")];
        let check = |wanted: &[Value], keep: &[Value]| {
            // The state is held while it is checked, as a save holds it: asking for it again would panic.
            let state = rig.ws.read();
            rig.links.check_notify_targets(&state, wanted, keep).map_err(|error| error.message().to_owned())
        };

        assert_eq!(check(&kept, &[]), Ok(kept.to_vec()));
        let refused = check(&[to(&connection, "5"), to(&connection, "9")], &[]).unwrap_err();
        assert!(refused.starts_with("\"9\" isn't an approved conversation on Team bot."), "{refused}");
        assert_eq!(check(&[to(&connection, "9")], &[to(&connection, "9")]), Ok(vec![to(&connection, "9")]), "a saved one stays");
        assert_eq!(check(&[to("nope", "5")], &[]), Err("Unknown channel connection \"nope\".".to_owned()));

        // What changed is seen at once, with nothing to refresh.
        rig.manager.set_policy(&rig.ws, &json!(connection), &json!({"allowlist": []})).expect("a policy");
        assert!(check(&[to(&connection, "5")], &[]).is_err(), "what was removed is no longer saved");
        assert_eq!(check(&[to(&connection, "G7")], &[]), Ok(vec![to(&connection, "G7")]));
        rig.finish().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_routine_checks_and_describes_in_the_state_it_holds() {
        let rig = Rig::new().await;
        let connection = rig.connect().await;
        let targets = [to(&connection, "5"), to(&connection, "G7"), to(&connection, "404"), to("gone", "1")];
        let words = vec!["Team bot: Una", "Team bot: G7", "Team bot: 404", "gone: 1"];

        // With the state held here, asking for it again would panic.
        let hold = rig.ws.write();
        assert_eq!(rig.links.describe_in(&hold, &targets), words);
        assert_eq!(rig.links.describe_value_in(&hold, &json!(targets)), json!(words));
        assert_eq!(rig.links.check_value_in(&hold, &json!([to(&connection, "5")]), &Value::Null).expect("served"), json!([to(&connection, "5")]));
        let refused = rig.links.check_value_in(&hold, &json!([to(&connection, "9")]), &Value::Null).unwrap_err();
        assert!(refused.message().contains("isn't an approved conversation"), "{}", refused.message());
        assert_eq!(
            rig.links.check_value_in(&hold, &json!([to(&connection, "9")]), &json!([to(&connection, "9")])).expect("kept"),
            json!([to(&connection, "9")])
        );
        let listed = rig.links.destinations_in(&hold, &Value::Null);
        assert_eq!(listed.iter().filter_map(|row| row.text("display")).collect::<Vec<_>>(), vec!["Una", "G7"]);
        assert!(rig.links.can_notify());
        drop(hold);

        let unknown = rig.links.check_targets(&json!([to("nope", "5")]), &[]).unwrap_err();
        assert_eq!(unknown.message(), "Unknown channel connection \"nope\".");
        assert_eq!(rig.links.destinations(&json!(connection)).len(), 2);
        rig.finish().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn neither_side_keeps_the_other_alive_and_a_missing_side_does_not_pretend() {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let mut registry = Registry::default();
        let workflows = bk_workflows::install(&ws, &mut registry);
        let manager = bk_channels::install(&ws, &mut registry, Ports { workflows: Some(ChannelTrigger::port(&workflows)), ..Ports::default() });
        let links = WorkflowChannels::install(&workflows, &ws, &manager);
        let trigger = ChannelTrigger::new(&workflows);
        assert!(links.can_notify());

        // The registry and the workspace own the rest: once they go, the links and the trigger keep nothing.
        let (weak_ws, weak_manager, weak_workflows) = (Arc::downgrade(&ws), Arc::downgrade(&manager), Arc::downgrade(&workflows));
        drop((registry, workflows, manager, ws));
        assert!(weak_ws.upgrade().is_none(), "the links did not keep the workspace");
        assert!(weak_manager.upgrade().is_none(), "the links did not keep the manager");
        assert!(weak_workflows.upgrade().is_none(), "the trigger did not keep the workflows");
        trigger.on_channel_message(&json!({"channel": "telegram", "connection": "c", "text": "hi"}));
        assert!(!links.can_notify());
        let results = links.notify_workflow_step(&[to("c", "5")], "Done", "hi", "run-1").await;
        assert_eq!(first(&results), (false, "unavailable"));
        assert_eq!(results[0].text("connectionId"), Some("c"));
        assert_eq!(links.check_targets(&json!([to("c", "5")]), &[]).unwrap_err().message(), UNAVAILABLE);
        let gone_state = State::default();
        assert!(links.describe_in(&gone_state, &[to("c", "5")]).is_empty());
        assert_eq!(links.check_in(&gone_state, &json!([to("c", "5")]), &[]).unwrap_err().message(), UNAVAILABLE);
        assert!(links.destinations(&Value::Null).is_empty());
    }
}
