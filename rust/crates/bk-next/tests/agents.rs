//! An agent that runs a conversation itself, behind the same calls as the engine.

mod support;

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use async_trait::async_trait;
use bk_next::{
    agents::{Agent, AgentSession, Agents, Desk},
    bridge::BridgeCall,
    failure::Outcome,
};
use bk_proto::session::{Opened, Send as SendParams, Sent, Spec, ToolAnswer, call};
use serde_json::{Map, Value, json};
use support::*;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Log(Mutex<Vec<String>>);

impl Log {
    fn note(&self, line: String) {
        self.0.lock().unwrap().push(line);
    }
    fn take(&self) -> Vec<String> {
        std::mem::take(&mut self.0.lock().unwrap())
    }
}

/// An agent of a provider, for its models with this sign-in ("key" or none).
struct Own {
    provider: &'static str,
    log: Arc<Log>,
    signed_in_with: Mutex<Option<&'static str>>,
}

impl Own {
    fn new(provider: &'static str, log: &Arc<Log>) -> Arc<Self> {
        Arc::new(Self { provider, log: log.clone(), signed_in_with: Mutex::new(Some("key")) })
    }
}

struct Talk {
    id: String,
    log: Arc<Log>,
    working: AtomicBool,
}

#[async_trait]
impl Agent for Own {
    fn id(&self) -> &str {
        self.provider
    }
    async fn runs(&self, model: &Map<String, Value>) -> bool {
        model.get("provider") == Some(&json!(self.provider)) && self.signed_in_with.lock().unwrap().is_some()
    }
    async fn open(&self, spec: Spec, _desk: Desk) -> Outcome<Arc<dyn AgentSession>> {
        self.log.note(format!("open {}", spec.session_id));
        Ok(Arc::new(Talk { id: spec.session_id, log: self.log.clone(), working: AtomicBool::new(false) }))
    }
    async fn delete(&self, id: &str) {
        self.log.note(format!("delete {id}"));
    }
    async fn stop(&self) {
        self.log.note("stop".into());
    }
}

#[async_trait]
impl AgentSession for Talk {
    fn id(&self) -> &str {
        &self.id
    }
    fn bridge_name(&self) -> &str {
        "own"
    }
    fn opened(&self) -> Opened {
        Opened { native_history: false, resumed: false, harness: "botkins".into(), model: json!({"model": "grok-code"}), added: None }
    }
    fn is_working(&self) -> bool {
        self.working.load(Ordering::SeqCst)
    }
    async fn send(&self, params: SendParams, cancel: CancellationToken) -> Outcome<Sent> {
        if params.message.get("prompt") == Some(&json!("wait")) {
            self.working.store(true, Ordering::SeqCst);
            cancel.cancelled().await;
            self.working.store(false, Ordering::SeqCst);
        }
        Ok(Sent { text: "said".into(), stop_reason: None })
    }
    fn abort(&self) {
        self.log.note(format!("abort {}", self.id));
    }
    async fn close(&self, discard: bool) {
        self.log.note(format!("close {} {discard}", self.id));
    }
    async fn bridge_call(&self, _call: BridgeCall, _cancel: CancellationToken) -> ToolAnswer {
        ToolAnswer::default()
    }
    async fn switch_model(&self, model: Map<String, Value>) -> Outcome<()> {
        self.log.note(format!("switch {}", model["model"].as_str().unwrap_or_default()));
        Ok(())
    }
    async fn inventory(&self, _tools: Option<Value>) -> Outcome<Value> {
        Ok(json!({"commands": []}))
    }
}

#[tokio::test]
async fn the_model_says_whether_an_agent_or_the_engine_answers() {
    let log = Arc::new(Log::default());
    let rig = Rig::with(|options| options.agents = Agents::new(vec![Own::new("grok", &log)])).await;
    let mut spec = rig.spec("chat");
    spec.model = json!({"provider": "grok", "model": "grok-code"}).as_object().unwrap().clone();

    let opened = rig.call(call::OPEN, json!({"spec": spec})).await.unwrap();
    assert_eq!((&opened["harness"], &opened["model"]["model"]), (&json!("botkins"), &json!("grok-code")));
    assert!(rig.fake.session_ids().is_empty(), "the engine has no part in it");
    assert_eq!(rig.send("chat", "run", "hi").await.unwrap().text, "said");
    // What an agent doesn't have, it says; what it needn't have is quiet.
    assert!(rig.call(call::COMPACT, json!({"sessionId": "chat"})).await.unwrap_err().message.contains("doesn't support"));
    assert_eq!(rig.call(call::STEER, json!({"sessionId": "chat", "message": {"prompt": "more"}})).await.unwrap(), json!(false));
    assert_eq!(rig.call(call::TODOS, json!({"sessionId": "chat"})).await.unwrap(), Value::Null);
    assert_eq!(log.take(), ["open chat"]);

    // While it works, the same chat can't be opened with another model. Afterwards it can, and the agent lets go of it.
    let (host, cancel) = (rig.host.clone(), CancellationToken::new());
    let stop = cancel.clone();
    let turn = tokio::spawn(async move {
        let params = json!({"sessionId": "chat", "turn": "run", "message": {"prompt": "wait"}});
        bk_next::serve::dispatch(&host, call::SEND, params, stop).await
    });
    eventually("the turn", || rig.host.agents.busy() == 1).await;
    assert_eq!(rig.host.status().await.busy, 1);
    assert!(rig.call(call::OPEN, json!({"spec": rig.spec("chat")})).await.unwrap_err().message.contains("already working"));
    cancel.cancel();
    turn.await.unwrap().unwrap();
    rig.open("chat").await;
    assert_eq!((log.take(), rig.host.agents.session("chat").is_none()), (vec!["close chat false".to_owned()], true));
    assert!(rig.host.session("chat").is_some());

    // And back: the engine's session goes, the agent's comes.
    rig.call(call::OPEN, json!({"spec": spec})).await.unwrap();
    assert!(rig.host.session("chat").is_none());
    rig.call(call::DELETE, json!({"sessionId": "chat"})).await.unwrap();
    assert_eq!(log.take(), ["open chat", "close chat true", "delete chat"]);
    rig.call(call::OPEN, json!({"spec": spec})).await.unwrap();
    rig.host.shutdown().await;
    assert_eq!(log.take(), ["open chat", "abort chat", "stop"]);
}

#[tokio::test]
async fn a_model_of_another_side_changes_nothing_until_the_next_message() {
    let log = Arc::new(Log::default());
    let codex = Own::new("codex", &log);
    let agents: Vec<Arc<dyn Agent>> = vec![Own::new("grok", &log), codex.clone()];
    let rig = Rig::with(|options| options.agents = Agents::new(agents)).await;
    let model = |provider: &str, model: &str| json!({"provider": provider, "model": model});
    let open = async |provider: &str, name: &str| {
        let mut spec = rig.spec("chat");
        spec.model = model(provider, name).as_object().unwrap().clone();
        rig.call(call::OPEN, json!({"spec": spec})).await.unwrap()
    };
    let switch = async |to: Value| rig.call(call::SWITCH_MODEL, json!({"sessionId": "chat", "model": to})).await.unwrap();

    // The engine's chat gets an agent's model: the engine is not asked for it.
    rig.open("chat").await;
    let asked = rig.fake.requests().len();
    switch(model("grok", "grok-code")).await;
    assert_eq!((rig.fake.requests().len(), rig.host.session("chat").is_some()), (asked, true));

    // The agent's chat: another model of its own reaches it, one of the engine or of another agent doesn't.
    open("grok", "grok-code").await;
    switch(model("grok", "grok-mini")).await;
    switch(model("chatgpt", "m1")).await;
    switch(model("codex", "gpt")).await;
    assert_eq!(log.take(), ["open chat", "switch grok-mini"]);

    // The same provider with another kind of sign-in is another side too, in both directions.
    open("codex", "gpt").await;
    log.take();
    *codex.signed_in_with.lock().unwrap() = None;
    switch(model("codex", "gpt-mini")).await;
    assert!(log.take().is_empty());
    rig.open("chat").await;
    assert_eq!(log.take(), ["close chat false"]);
    *codex.signed_in_with.lock().unwrap() = Some("key");
    let asked = rig.fake.requests().len();
    switch(model("codex", "gpt")).await;
    assert_eq!((rig.fake.requests().len(), log.take().is_empty()), (asked, true));
}

#[tokio::test]
async fn the_engine_hears_what_an_agent_said_in_its_absence_once() {
    let log = Arc::new(Log::default());
    let rig = Rig::with(|options| options.agents = Agents::new(vec![Own::new("grok", &log)])).await;
    let say = |entries: &[(&str, &str, i64)]| {
        let history = entries.iter().map(|(role, text, time)| json!({"role": role, "text": text, "time": time})).collect();
        *rig.workspace.history.lock().unwrap() = history;
    };
    let open = async |provider: &str| {
        let mut spec = rig.spec("chat");
        spec.model = json!({"provider": provider, "model": "m1"}).as_object().unwrap().clone();
        (spec.established, spec.has_replies) = (true, true);
        rig.call(call::OPEN, json!({"spec": spec})).await.unwrap();
    };
    let prompt = |n: usize| rig.fake.requests_to("POST", "/prompt")[n].body.to_string();

    let mut chat = vec![("user", "one", 1)];
    say(&chat);
    rig.fake.script(reply("first"));
    rig.open("chat").await;
    rig.send("chat", "t1", "one").await.unwrap();

    // The agent answers twice. What the engine heard is noted when it takes over, not later.
    chat.extend([("assistant", "first", 2), ("user", "two", 3)]);
    say(&chat);
    open("grok").await;
    chat.extend([("assistant", "the agent's answer", 4), ("user", "three", 5)]);
    say(&chat);
    open("grok").await;
    chat.extend([("assistant", "and another", 6), ("user", "four", 7)]);
    say(&chat);

    // Opened and left again without a message: nothing counts as told.
    open("chatgpt").await;
    rig.call(call::CLOSE, json!({"sessionId": "chat"})).await.unwrap();
    open("chatgpt").await;
    rig.fake.script(reply("fourth"));
    rig.send("chat", "t4", "four").await.unwrap();
    let told = prompt(1);
    assert!(told.contains("User: two\\n\\nAssistant: the agent's answer\\n\\nUser: three\\n\\nAssistant: and another"), "{told}");
    assert!(!told.contains("Assistant: first") && !told.contains("User: four"), "{told}");
    assert_eq!(rig.fake.requests_to("POST", "/api/session").len(), 1, "the engine's own session goes on");

    chat.extend([("assistant", "fourth", 8), ("user", "five", 9)]);
    say(&chat);
    open("chatgpt").await;
    rig.fake.script(reply("fifth"));
    rig.send("chat", "t5", "five").await.unwrap();
    assert!(!prompt(2).contains("said-meanwhile"), "told once");
}

/// An agent whose program never says whether it answers.
struct Stuck;

#[async_trait]
impl Agent for Stuck {
    fn id(&self) -> &str {
        "codex"
    }
    async fn runs(&self, _model: &Map<String, Value>) -> bool {
        std::future::pending().await
    }
    async fn open(&self, _spec: Spec, _desk: Desk) -> Outcome<Arc<dyn AgentSession>> {
        std::future::pending().await
    }
    async fn delete(&self, _id: &str) {}
    async fn stop(&self) {}
}

#[tokio::test(start_paused = true)]
async fn the_list_of_plans_does_not_wait_on_a_stuck_agent() {
    let agents = Agents::new(vec![Arc::new(Stuck)]);
    let before = json!([{"id": "codex", "name": "ChatGPT", "connected": false, "message": "Not signed in."}]);
    let listed = tokio::time::timeout(std::time::Duration::from_secs(16), agents.connected(before.clone())).await;
    assert_eq!(listed.expect("the list, within the fifteen seconds that a list of models has"), before);
}

#[tokio::test]
async fn warming_a_model_an_agent_owns_leaves_the_native_engine_asleep() {
    let log = Arc::new(Log::default());
    let codex = Own::new("codex", &log);
    let rig = Rig::with(|options| options.agents = Agents::new(vec![codex.clone()])).await;
    let hint = json!({"get":true,"model":{"provider":"codex","model":"gpt"},"folder":rig.folder()});
    rig.call(call::WARM, hint.clone()).await.unwrap();
    tokio::task::yield_now().await;
    assert!(rig.host.running().is_none());
    assert!(log.take().is_empty());
    *codex.signed_in_with.lock().unwrap() = None;
    rig.call(call::WARM, hint).await.unwrap();
    support::eventually("native fallback", || !rig.fake.requests_to("GET", "/api/location").is_empty()).await;
    assert!(rig.host.running().is_some());
}
