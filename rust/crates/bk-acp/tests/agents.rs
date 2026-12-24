//! A conversation on one of the programs, against a stand-in that speaks the protocol: the events a
//! chat gets, permission, Botkins' tools, stop, resume and a program that dies.
// The stand-in is started through a shell script.
#![cfg(unix)]
#![allow(clippy::result_large_err)]

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_acp::{AgentOptions, ProviderOptions, agents, providers};
use bk_next::{
    agents::{AgentSession, Agents, Desk},
    bridge::{Bridge, BridgeCall, ToolHandler},
    failure::{Outcome, PROVIDER_EXIT},
    workspace::testing::{Scripted, Seen},
};
use bk_plans::cli::{Login, Machine};
use bk_proto::session::{Send as SendParams, Sent, Spec, ToolAnswer};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Calls(OnceLock<Weak<Agents>>);

impl ToolHandler for Calls {
    fn call(&self, call: BridgeCall, cancel: CancellationToken) -> bk_ipc::BoxFuture<ToolAnswer> {
        let session = self.0.get().and_then(Weak::upgrade).and_then(|agents| agents.of_bridge(&call.endpoint));
        Box::pin(async move {
            match session {
                Some(session) => session.bridge_call(call, cancel).await,
                None => ToolAnswer { content: vec![json!({"type": "text", "text": "gone"})], is_error: true },
            }
        })
    }
}

/// The folders of one test: the stand-in's state, Botkins' data, and the command that starts it.
struct Place {
    _dir: tempfile::TempDir,
    root: PathBuf,
}

fn on_path(program: &str) -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|folder| folder.join(program))
        .find(|file| file.is_file())
        .expect("node is needed for this test")
}

impl Place {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("state")).unwrap();
        let standin = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/standin.mjs");
        let script = root.join("grok");
        std::fs::write(&script, format!("#!/bin/sh\nexec '{}' '{}' \"$@\"\n", on_path("node").display(), standin.display())).unwrap();
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        Self { _dir: dir, root }
    }

    fn machine(&self) -> Machine {
        let home = self.root.to_string_lossy().into_owned();
        let env: BTreeMap<String, String> = [
            ("PATH", "/usr/bin:/bin"),
            ("HOME", home.as_str()),
            ("STANDIN_HOME", &self.root.join("state").to_string_lossy()),
            ("BOTKINS_GROK_BINARY", &self.root.join("grok").to_string_lossy()),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
        Machine { env, home, platform: bk_core::platform().to_owned(), system_dirs: Some(Vec::new()), login: Some(Login::default()) }
    }

    /// What the stand-in heard with this method.
    fn heard(&self, method: &str) -> Vec<Value> {
        self.seen().into_iter().filter(|entry| entry["method"] == method).collect()
    }

    fn seen(&self) -> Vec<Value> {
        let text = std::fs::read_to_string(self.root.join("state/seen.jsonl")).unwrap_or_default();
        text.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }

    fn mark(&self, name: &str) {
        std::fs::write(self.root.join("state").join(name), "").unwrap();
    }
}

/// The harness's side of it, as one run of Botkins has it.
struct Rig {
    agents: Arc<Agents>,
    workspace: Arc<Scripted>,
    bridge: Arc<Bridge>,
    data: PathBuf,
}

async fn rig(place: &Place) -> Rig {
    let data = place.root.join("data");
    let list = agents(AgentOptions { data_dir: data.clone(), version: "test".into(), machine: place.machine() });
    let calls = Arc::new(Calls::default());
    let bridge = Arc::new(Bridge::start(calls.clone()).await.unwrap());
    let agents = Arc::new(Agents::new(list));
    calls.0.set(Arc::downgrade(&agents)).unwrap();
    Rig { agents, workspace: Scripted::new(), bridge, data }
}

fn spec(place: &Place, extra: Value) -> Spec {
    let mut spec = json!({
        "sessionId": "chat-1",
        "botId": "bot-1",
        "folder": place.root.to_string_lossy(),
        "model": {"provider": "grok", "model": "standin-1"},
        "instructions": "You are Pip.",
        "tools": [{"name": "board_add", "description": "Adds a card", "parameters": {"type": "object", "properties": {"title": {"type": "string"}}}}],
    });
    for (key, value) in extra.as_object().unwrap() {
        spec[key] = value.clone();
    }
    serde_json::from_value(spec).unwrap()
}

impl Rig {
    async fn open(&self, spec: Spec) -> Arc<dyn AgentSession> {
        let id = spec.session_id.clone();
        let agent = self.agents.of(&spec.model).await.expect("an agent for the model");
        let desk = Desk { workspace: self.workspace.clone(), bridge: self.bridge.clone(), data_dir: self.data.clone(), compute: None };
        self.agents.open(&agent, spec, desk).await.unwrap();
        self.agents.session(&id).unwrap()
    }

    fn said(&self) -> String {
        self.workspace.events("assistant.message_delta").iter().filter_map(|told| told.data["deltaContent"].as_str()).collect()
    }

    async fn stop(self) {
        self.agents.stop().await;
    }
}

async fn send(session: &Arc<dyn AgentSession>, prompt: &str) -> Outcome<Sent> {
    let message = json!({"prompt": prompt}).as_object().cloned().unwrap();
    let params = SendParams { session_id: session.id().to_owned(), turn: "run-1".into(), message, timeout_ms: None };
    tokio::time::timeout(Duration::from_secs(60), session.send(params, CancellationToken::new())).await.expect("the turn ends")
}

#[tokio::test]
async fn a_turn_streams_and_resumes_after_a_restart() {
    let place = Place::new();
    let first = rig(&place).await;
    let session = first.open(spec(&place, json!({}))).await;
    assert_eq!(session.opened().harness, "grok");
    let sent = send(&session, "one").await.unwrap();
    assert_eq!(sent.text, "Hello one");
    assert_eq!(first.said(), "Hello one");
    let kinds = first.workspace.kinds();
    for kind in ["user.message", "assistant.reasoning_delta", "session.usage_info", "session.todos_changed", "assistant.usage"] {
        assert!(kinds.iter().any(|seen| seen == kind), "{kind} in {kinds:?}");
    }
    assert_eq!(
        first.workspace.events("assistant.usage")[0].data,
        json!({"inputTokens": 8, "outputTokens": 3, "cacheReadTokens": 4, "cacheWriteTokens": 0, "model": "standin-1"})
    );
    assert_eq!(session.todos()["rows"][0]["title"], "answer");

    // The program was offered no files and no terminal, and HOME stays the host's.
    let hello = place.heard("initialize").pop().unwrap();
    assert_eq!(hello["params"]["clientCapabilities"], json!({"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false}));
    assert_eq!(hello["env"]["HOME"], json!(place.root.to_string_lossy()));
    let made = place.heard("session/new").pop().unwrap();
    let server = &made["params"]["mcpServers"][0];
    assert_eq!((server["type"].as_str(), server["name"].as_str()), (Some("http"), Some("botkins")));
    let words = |prompt: &Value| prompt["params"]["prompt"][0]["text"].as_str().unwrap().to_owned();
    assert_eq!(words(&place.heard("session/prompt")[0]), "<instructions>\nYou are Pip.\n</instructions>\n\none");

    // The next turn of the same run goes on in the program's session, and isn't told the instructions again.
    first.agents.close("chat-1", false).await;
    let again = first
        .open(spec(&place, json!({"established": true, "hasReplies": true, "model": {"provider": "grok", "model": "standin-2", "reasoningEffort": "high"}})))
        .await;
    send(&again, "two").await.unwrap();
    assert_eq!(words(&place.heard("session/prompt")[1]), "two");
    assert_eq!(place.heard("session/new").len(), 1);
    assert_eq!(place.heard("session/set_model")[0]["params"]["modelId"], "standin-2");
    assert_eq!(place.heard("session/set_config_option")[0]["params"]["value"], "high");
    first.stop().await;

    // After a restart the conversation is loaded; what the program tells of it again is not this turn.
    let second = rig(&place).await;
    let session = second.open(spec(&place, json!({"established": true, "hasReplies": true}))).await;
    assert_eq!(send(&session, "three").await.unwrap().text, "Hello three");
    assert_eq!(place.heard("session/load")[0]["params"]["sessionId"], "s-1");
    assert_eq!(second.said(), "Hello three");
    second.stop().await;

    // A conversation the program lost goes on in a new one, with what was said before.
    place.mark("lost");
    let third = rig(&place).await;
    third.workspace.history.lock().unwrap().extend([json!({"role": "user", "text": "remember figs"}), json!({"role": "assistant", "text": "Figs."})]);
    let session = third.open(spec(&place, json!({"established": true, "hasReplies": true}))).await;
    send(&session, "four").await.unwrap();
    let told = words(place.heard("session/prompt").last().unwrap());
    assert!(told.contains("You are Pip.") && told.contains("remember figs") && told.ends_with("four"), "{told}");
    third.stop().await;
}

#[tokio::test]
async fn calls_are_asked_about_and_saved_before_they_act() {
    let place = Place::new();
    let rig = rig(&place).await;
    let session = rig.open(spec(&place, json!({}))).await;

    assert_eq!(send(&session, "tool").await.unwrap().text, "did it");
    let log = rig.workspace.log();
    let card = log.iter().find_map(|seen| if let Seen::Permission(card) = seen { Some(card.clone()) } else { None }).unwrap();
    assert_eq!((card["kind"].as_str(), card["toolName"].as_str(), card["preview"].as_str()), (Some("shell"), Some("shell"), Some("touch x")));
    assert_eq!(card["remember"], json!(["this exact request", "shell", "touch x"]));
    assert!(log.iter().any(|seen| matches!(seen, Seen::Started { call, name } if call == "c1" && name == "shell")));
    assert_eq!(rig.workspace.events("tool.execution_start")[0].data["arguments"], json!({"command": "touch x"}));
    assert_eq!(rig.workspace.events("tool.execution_complete")[0].data["success"], true);

    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow": false})));
    assert_eq!(send(&session, "tool").await.unwrap().text, "did not");
    let answers: Vec<Value> = place.seen().into_iter().filter_map(|entry| entry.get("permission").cloned()).collect();
    assert_eq!(answers.iter().map(|answer| answer["optionId"].as_str()).collect::<Vec<_>>(), [Some("yes"), Some("no")]);

    // A workspace that can't be told of the call doesn't let it act.
    *rig.workspace.on_permission.lock().unwrap() = None;
    *rig.workspace.gone.lock().unwrap() = true;
    assert_eq!(send(&session, "tool").await.unwrap().text, "did not");
    *rig.workspace.gone.lock().unwrap() = false;

    // Botkins' own tool goes through the bridge, with no card.
    let cards = || rig.workspace.log().iter().filter(|seen| matches!(seen, Seen::Permission(_))).count();
    let before = cards();
    assert_eq!(send(&session, "board").await.unwrap().text, "board said ok");
    assert_eq!(cards(), before);
    assert!(rig.workspace.log().iter().any(|seen| matches!(seen, Seen::Tool { name, args } if name == "board_add" && args == &json!({"title": "milk"}))));
    assert!(place.seen().iter().any(|entry| entry["tools"] == json!(["board_add"])));

    // A program that acts without asking: the call is saved when it reports it.
    send(&session, "acting").await.unwrap();
    assert!(rig.workspace.log().iter().any(|seen| matches!(seen, Seen::Started { call, .. } if call == "c3")));
    rig.stop().await;
}

#[tokio::test]
async fn stop_ends_a_turn_even_when_the_program_does_not_listen() {
    let place = Place::new();
    let rig = rig(&place).await;
    let session = rig.open(spec(&place, json!({}))).await;
    for word in ["wait", "deaf"] {
        let asked = place.heard("session/prompt").len();
        let running = tokio::spawn({
            let session = session.clone();
            async move { send(&session, word).await }
        });
        tokio::time::timeout(Duration::from_secs(30), async {
            while place.heard("session/prompt").len() == asked {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the program gets the message");
        tokio::time::sleep(Duration::from_millis(100)).await;
        session.abort();
        let sent = running.await.unwrap().unwrap();
        assert!(sent.text.ends_with("working"), "{word}: {}", sent.text);
    }
    assert_eq!(place.heard("session/cancel").len(), 2);
    // The one that didn't listen was ended; the next turn starts another.
    assert_eq!(send(&session, "after").await.unwrap().text, "Hello after");
    assert!(place.heard("initialize").len() >= 2);
    rig.stop().await;
}

#[tokio::test]
async fn a_program_that_dies_ends_the_turn_and_names_the_call() {
    let place = Place::new();
    let rig = rig(&place).await;
    let session = rig.open(spec(&place, json!({}))).await;
    let failure = send(&session, "crash").await.unwrap_err();
    assert_eq!(failure.code.as_deref(), Some(PROVIDER_EXIT));
    assert!(failure.message.contains("Grok stopped while it was running shell") && failure.message.contains("standin fell over"), "{}", failure.message);
    // The call stays open: the workspace sees it, and doesn't send the message again by itself.
    assert!(rig.workspace.events("tool.execution_complete").is_empty());
    assert_eq!(place.heard("session/prompt").len(), 1);
    rig.stop().await;
}

#[tokio::test]
async fn a_session_that_is_thrown_away_leaves_the_chats_own_as_it_was() {
    let place = Place::new();
    let rig = rig(&place).await;
    let chat = rig.open(spec(&place, json!({}))).await;
    send(&chat, "one").await.unwrap();
    rig.agents.close("chat-1", false).await;

    // As the host asks for a summary: a session of its own on the same program, with no tools.
    let apart =
        json!({"sessionId": "compact-1", "botId": null, "temporary": true, "sourcesOnly": true, "unattended": true, "tools": [], "instructions": "Summarize."});
    let apart = rig.open(spec(&place, apart)).await;
    assert_eq!(send(&apart, "two").await.unwrap().text, "Hello two");
    rig.agents.close("compact-1", true).await;
    let closed: Vec<Value> = place.heard("session/close").iter().map(|call| call["params"]["sessionId"].clone()).collect();
    assert_eq!(closed, [json!("s-2")]);
    assert_eq!(place.heard("initialize").len(), 1, "the same program served it");

    let chat = rig.open(spec(&place, json!({"established": true, "hasReplies": true}))).await;
    send(&chat, "three").await.unwrap();
    assert_eq!(place.heard("session/prompt")[2]["params"]["sessionId"], "s-1");
    rig.stop().await;
}

#[tokio::test]
async fn each_bot_and_member_folder_has_its_own_process() {
    let place = Place::new();
    let rig = rig(&place).await;
    let owner = rig.open(spec(&place, json!({}))).await;
    send(&owner, "one").await.unwrap();
    let member = json!({"sessionId": "chat-2", "shellHome": {"HOME": "/members/ada", "XDG_CONFIG_HOME": "/members/ada/.config"}});
    let member = rig.open(spec(&place, member)).await;
    send(&member, "two").await.unwrap();
    let started = place.heard("initialize");
    assert_eq!(started.len(), 2);
    assert_ne!(started[0]["pid"], started[1]["pid"]);
    assert_eq!(started[1]["env"]["XDG_CONFIG_HOME"], "/members/ada/.config");
    assert_eq!(started[1]["env"]["HOME"], json!(place.root.to_string_lossy()));
    rig.stop().await;
}

#[tokio::test]
async fn the_account_and_models_say_what_to_do() {
    let place = Place::new();
    let provider = |machine: Machine| {
        providers(ProviderOptions { data_dir: place.root.join("data"), version: "test".into(), machine })
            .into_iter()
            .find(|provider| provider.id() == "grok")
            .unwrap()
    };
    let grok = provider(place.machine());
    assert!(!grok.default_enabled());
    assert_eq!(grok.status().await.unwrap(), json!({"installed": true, "version": "1.2.3", "connected": true, "signIn": null, "signOut": false}));
    let models = grok.models().await.unwrap();
    assert_eq!(models[0]["id"], "standin-1");
    assert_eq!(models[0]["recommended"], true);
    assert_eq!(models[0]["efforts"], json!(["low", "high"]));
    assert_eq!(models.len(), 2);

    place.mark("signed-out");
    let status = provider(place.machine()).status().await.unwrap();
    assert_eq!(status["connected"], false);
    assert_eq!(status["message"], "Grok isn't signed in. Run `grok login` in a terminal, then try again.");
    let rig = rig(&place).await;
    let session = rig.open(spec(&place, json!({}))).await;
    assert_eq!(send(&session, "one").await.unwrap_err().message, "Grok isn't signed in. Run `grok login` in a terminal, then try again.");
    rig.stop().await;

    let mut nothing = place.machine();
    nothing.env.remove("BOTKINS_GROK_BINARY");
    let status = provider(nothing).status().await.unwrap();
    assert_eq!(status["installed"], false);
    assert_eq!(status["message"], "Install Grok (the `grok` command) to use it here.");
}

/// The processes of the programs that were greeted, in order.
fn greeted(place: &Place) -> Vec<String> {
    place.heard("initialize").iter().map(|entry| entry["pid"].to_string()).collect()
}

async fn until_greeted(place: &Place, count: usize) {
    let heard = async {
        while greeted(place).len() < count {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(30), heard).await.expect("the program is started");
}

async fn ends(process: &str) {
    let gone = async {
        while std::process::Command::new("kill").args(["-0", process]).output().is_ok_and(|done| done.status.success()) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), gone).await.expect("the program that was starting is ended");
}

/// A spec of another conversation whose program is another one: a member's own home.
fn members(place: &Place, chat: &str, home: &str) -> Spec {
    spec(place, json!({"sessionId": chat, "shellHome": {"HOME": home}}))
}

#[tokio::test]
async fn a_program_slow_to_start_holds_up_only_its_own_chats() {
    let place = Place::new();
    let rig = rig(&place).await;
    place.mark("hangs");
    let slow = rig.open(members(&place, "chat-1", "/members/ada")).await;
    let starting = tokio::spawn({
        let slow = slow.clone();
        async move { slow.warm().await }
    });
    until_greeted(&place, 1).await;

    let other = rig.open(members(&place, "chat-2", "/members/bea")).await;
    let sent = tokio::time::timeout(Duration::from_secs(20), send(&other, "two")).await.expect("another program's chat answers");
    assert_eq!(sent.unwrap().text, "Hello two");

    tokio::time::timeout(Duration::from_secs(10), rig.agents.stop()).await.expect("stop returns");
    ends(&greeted(&place)[0]).await;
    assert!(tokio::time::timeout(Duration::from_secs(10), starting).await.expect("the wait ends").unwrap().is_err());
}

#[tokio::test]
async fn stopping_a_turn_while_its_program_starts_ends_the_program() {
    let place = Place::new();
    let rig = rig(&place).await;
    place.mark("hangs");
    let session = rig.open(spec(&place, json!({}))).await;
    let turn = tokio::spawn({
        let session = session.clone();
        async move { send(&session, "one").await }
    });
    until_greeted(&place, 1).await;
    session.abort();
    assert_eq!(turn.await.unwrap().unwrap().text, "");
    ends(&greeted(&place)[0]).await;
    // The next message starts another.
    assert_eq!(send(&session, "two").await.unwrap().text, "Hello two");
    rig.stop().await;
}

#[tokio::test]
async fn two_chats_of_one_bot_at_once_start_one_program() {
    let place = Place::new();
    let rig = rig(&place).await;
    place.mark("slow");
    let one = rig.open(members(&place, "chat-1", "/members/ada")).await;
    let two = rig.open(members(&place, "chat-2", "/members/ada")).await;
    let (first, second) = tokio::join!(send(&one, "one"), send(&two, "two"));
    assert_eq!((first.unwrap().text.as_str(), second.unwrap().text.as_str()), ("Hello one", "Hello two"));
    assert_eq!(greeted(&place).len(), 1);
    rig.stop().await;
}

#[tokio::test]
async fn a_start_that_failed_is_tried_again_by_the_next_chat() {
    let place = Place::new();
    let rig = rig(&place).await;
    place.mark("fails");
    let one = rig.open(spec(&place, json!({}))).await;
    let failure = send(&one, "one").await.unwrap_err();
    assert!(failure.message.contains("Grok couldn't start."), "{}", failure.message);
    let two = rig.open(spec(&place, json!({"sessionId": "chat-2"}))).await;
    assert_eq!(send(&two, "two").await.unwrap().text, "Hello two");
    assert_eq!(greeted(&place).len(), 2);
    rig.stop().await;
}
