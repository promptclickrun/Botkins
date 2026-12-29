//! The feature as the host puts it in: the calls, what the apps are shown, and what a turn gets of the servers.

mod support;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use bk_base::{Json, Map, Value, json};
use bk_core::{Args, Begin, Call, Caller, Headless, Opening, PluginSession, Registry, Servers, Turn, Use, Workspace};
use bk_mcp::{
    credentials::Memory,
    feature::{McpFeature, Options, install_with},
    hooks::{Hooks, Permissive},
    hub::{IDLE_MS, Prepare},
    names::Fault,
    upstream::always_alive,
};
use bk_state::Bot;
use support::{
    http::{Config, start},
    scripted::{Mode, Script},
};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

/// The example program that plays the server. Cargo puts it in `examples` beside its other results, some folders above
/// this test: how many depends on its version.
fn example() -> PathBuf {
    let here = std::env::current_exe().expect("the test's own path");
    let name = format!("examples/scripted_server{}", std::env::consts::EXE_SUFFIX);
    here.ancestors().map(|folder| folder.join(&name)).find(|path| path.exists()).expect("build the example first: cargo test -p bk-mcp builds it")
}

struct Deferred;

impl Hooks for Deferred {
    fn deferred_loading(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> bool {
        true
    }
}

struct World {
    ws: Arc<Workspace>,
    registry: Registry,
    feature: Arc<McpFeature>,
    _dir: TempDir,
}

impl World {
    fn new(hooks: Arc<dyn Hooks>) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        ws.write().bots_mut().push(Bot { id: "bot".into(), name: "Bot".into(), ..Bot::default() });
        let mut registry = Registry::default();
        let feature = install_with(&ws, &mut registry, Options { hooks, credentials: Some(Memory::new()), ..Options::default() });
        Self { ws, registry, feature, _dir: dir }
    }

    async fn call(&self, method: &str, args: Vec<Value>) -> bk_base::Result<Value> {
        let call = Call { ws: self.ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
        match self.registry.dispatch(call) {
            Some(answer) => answer.await,
            None => panic!("no call {method}"),
        }
    }

    fn turn(&self) -> Arc<Turn> {
        Turn::new(&self.ws, Begin { chat_id: "chat".into(), run_id: "run".into(), bot_id: "bot".into(), ..Begin::default() })
    }

    fn active_turn(&self) -> Arc<Turn> {
        self.ws.write().add_chat(bk_state::Chat { id: "chat".into(), bot_id: "bot".into(), ..Default::default() });
        self.ws.write().add_run(bk_state::Run { id: "run".into(), chat_id: "chat".into(), status: "Working".into(), ..Default::default() });
        self.turn()
    }

    async fn add(&self, name: &str, mode: &str, many: usize) -> String {
        let data = json!({ "name": name, "type": "stdio", "command": example().to_string_lossy(), "args": [mode, many.to_string()], "bots": "all" });
        let id = self.call("saveMcpServer", vec![data]).await.expect("saved");
        id.as_str().expect("an id").to_owned()
    }
}

#[tokio::test]
async fn a_saved_server_is_shown_without_its_secrets_and_tested() {
    let world = World::new(Arc::new(Permissive));
    let data = json!({ "name": "scripted", "type": "stdio", "command": example().to_string_lossy(), "args": ["legacy", "0"], "env": { "API_KEY": "sk-made-up-secret-value" }, "bots": "all" });
    let id = world.call("saveMcpServer", vec![data]).await.expect("saved");
    let id = id.as_str().expect("an id").to_owned();
    let shown = world.feature.integrations.public_servers(None);
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0]["env"], json!(["API_KEY"]));
    assert!(!shown[0].to_string().contains("sk-made-up-secret-value"));
    let stored = world.ws.read().key("mcpServers").to_string();
    assert!(!stored.contains("sk-made-up-secret-value"), "the secret is in the vault, not the state");
    let answer = world.call("testMcpServer", vec![json!(id)]).await.expect("tested");
    assert_eq!(answer["status"], "connected");
    assert_eq!(answer["tools"].as_array().map(Vec::len), Some(4));
    // The rows are kept from the test: what a turn serves.
    assert!(world.feature.hub.catalog.has(&id));
    world.feature.hub.close().await;
}

#[tokio::test]
async fn a_name_that_is_taken_and_a_server_that_is_gone_are_refused() {
    let world = World::new(Arc::new(Permissive));
    world.add("one", "legacy", 0).await;
    let again = world.call("saveMcpServer", vec![json!({ "name": "ONE", "type": "stdio", "command": "x", "bots": "all" })]).await.expect_err("taken");
    assert_eq!(again.message(), "Another MCP server is already named ONE.");
    let gone = world.call("removeMcpServer", vec![json!("nope")]).await.expect_err("gone");
    assert_eq!(gone.message(), "This MCP server no longer exists.");
    world.feature.hub.close().await;
}

#[tokio::test]
async fn the_prepared_tool_holds_the_approved_servers_live_definition() {
    let world = World::new(Arc::new(Deferred));
    let id = world.add("scripted", "legacy", 0).await;
    let turn = world.turn();
    let ready = world.feature.for_turn(&world.ws, &turn, "bot", &Map::new(), &PluginSession::default()).await.unwrap();
    world.ws.write().add_run(bk_state::Run { id: "run".into(), chat_id: "chat".into(), bot_id: Some("bot".into()), ..Default::default() });
    let apps = world.ws.get::<dyn bk_tools::services::McpApps>().unwrap();
    {
        let _state = world.ws.read();
        assert_eq!(apps.known_tools(&id).unwrap().len(), 4);
    }
    assert_eq!(apps.search_status(&world.ws, &turn, "bot").len(), 1);
    let used =
        || Use { ws: world.ws.clone(), turn: turn.clone(), call_id: "batch".into(), args: json!({"password":"test-value"}), cancel: turn.cancel.child_token() };
    let tool = |name: &str| ready.tools.iter().find(|t| t.name == name).unwrap();
    assert!(tool("scripted__echo").prepare(used()).is_none());
    let prepare = || tool("scripted__change").prepare(used()).unwrap();
    let refused = prepare().await.unwrap();
    assert!(refused.permission && refused.binding.is_some());
    assert!(!refused.request.to_string().contains("test-value"));
    assert!((refused.finish)(json!({"allow":false})).await.is_err());
    let permitted = prepare().await.unwrap();
    assert_eq!((permitted.finish)(json!({"allow":true})).await.unwrap(), bk_core::Answer::Text("changed".into()));
    let stale = tool("scripted__change").prepare(Use { args: json!({"password":"another-test-value"}), ..used() }).unwrap().await.unwrap();
    (stale.validate.as_ref().unwrap())().unwrap();
    world.call("removeMcpServer", vec![json!(id)]).await.unwrap();
    assert!((stale.validate.as_ref().unwrap())().is_err());
    assert!((stale.finish)(json!({"allow":true})).await.is_err());
    world.feature.hub.close().await;
}

#[tokio::test]
async fn a_turn_gets_the_tools_of_a_server_and_runs_one() {
    let world = World::new(Arc::new(Deferred));
    let id = world.add("scripted", "legacy", 0).await;
    let turn = world.turn();
    let ready = world.feature.for_turn(&world.ws, &turn, "bot", &Map::new(), &PluginSession::default()).await.expect("servers");
    assert_eq!(ready.routed, vec!["scripted".to_owned()]);
    let names: Vec<&str> = ready.tools.iter().map(|tool| tool.name.as_str()).collect();
    assert_eq!(names, ["scripted__echo", "scripted__slow", "scripted__die", "scripted__change"]);
    let echo = &ready.tools[0];
    assert_eq!(echo.family, Some("mcp:scripted"));
    assert_eq!(echo.read_only, Some(true));
    assert!(echo.description.ends_with(" (scripted)"));
    let answer =
        echo.run(Use { ws: world.ws.clone(), turn: turn.clone(), call_id: "1".into(), args: json!({"text": "hello"}), cancel: CancellationToken::new() }).await;
    assert_eq!(format!("{:?}", answer.expect("answered")), r#"Text("hello")"#);
    assert_eq!(world.feature.hub.open_count(), 1);
    assert!(world.feature.hub.timer_running());
    // Idle for long enough: the connection closes, the rows stay, and the next call connects again.
    world.feature.hub.sweep(bk_base::now_ms() + IDLE_MS + 1000);
    tokio::time::timeout(Duration::from_secs(5), async {
        while world.feature.hub.open_count() > 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("closed");
    assert!(world.feature.hub.catalog.has(&id));
    let again = echo
        .run(Use { ws: world.ws.clone(), turn: turn.clone(), call_id: "2".into(), args: json!({"text": "back"}), cancel: CancellationToken::new() })
        .await
        .expect("answered");
    assert_eq!(format!("{again:?}"), r#"Text("back")"#);
    world.feature.hub.close().await;
    assert!(
        !world.feature.hub.timer_running()
            || tokio::time::timeout(Duration::from_secs(2), async {
                while world.feature.hub.timer_running() {
                    tokio::time::sleep(Duration::from_millis(10)).await
                }
            })
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn a_server_with_thousands_of_tools_is_listed_and_served() {
    let world = World::new(Arc::new(Deferred));
    world.add("many", "legacy", 2500).await;
    let ready = world.feature.for_turn(&world.ws, &world.turn(), "bot", &Map::new(), &PluginSession::default()).await.expect("servers");
    assert_eq!(ready.tools.len(), 2504);
    world.feature.hub.close().await;
}

#[tokio::test]
async fn a_server_that_asks_to_sign_in_is_told_so() {
    let server = start(Config {
        script: Arc::new(Script { mode: Mode::Legacy, many: 0 }),
        events: false,
        session: false,
        token: Some("Bearer made-up".into()),
        sse: false,
    })
    .await;
    let world = World::new(Arc::new(Permissive));
    let data = json!({ "name": "remote", "type": "http", "url": server.url("/mcp"), "bots": "all" });
    let id = world.call("saveMcpServer", vec![data]).await.expect("saved");
    let tested = world.call("testMcpServer", vec![id]).await.expect("tested");
    assert_eq!(tested["status"], "needs-auth");
    world.feature.hub.close().await;
}

#[tokio::test]
async fn removing_a_server_forgets_its_rows_and_closes_its_connection() {
    let world = World::new(Arc::new(Deferred));
    let id = world.add("scripted", "legacy", 0).await;
    let turn = world.turn();
    let ready = world.feature.for_turn(&world.ws, &turn, "bot", &Map::new(), &PluginSession::default()).await.expect("servers");
    ready.tools[0]
        .run(Use { ws: world.ws.clone(), turn, call_id: "1".into(), args: json!({"text": "x"}), cancel: CancellationToken::new() })
        .await
        .expect("answered");
    assert_eq!(world.feature.hub.open_count(), 1);
    world.call("removeMcpServer", vec![json!(id)]).await.expect("removed");
    assert!(!world.feature.hub.catalog.has(&id));
    tokio::time::timeout(Duration::from_secs(5), async {
        while world.feature.hub.open_count() > 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("closed");
    assert!(world.ws.read().key("mcpServers").as_array().is_some_and(Vec::is_empty));
    world.feature.hub.close().await;
}

#[tokio::test]
async fn a_program_that_dies_under_a_call_is_told_as_an_unknown_outcome() {
    let world = World::new(Arc::new(Permissive));
    let id = world.add("scripted", "legacy", 0).await;
    // A test lists the tools, as the apps do before a turn.
    world.call("testMcpServer", vec![json!(id)]).await.expect("tested");
    let ready = world.feature.hub.prepare("bot", Prepare { route_all: true, ..Prepare::new("") }).await;
    let (server, tools) = ready.values().next().expect("the server is listed");
    let die = tools.iter().find(|tool| tool.text("name") == Some("die")).expect("a tool");
    let commit = world.feature.hub.commit_guard(server, false);
    let failed = world.feature.hub.call(server, die, &json!({}), Some("run"), &always_alive(), &commit, None).await;
    // The call may have changed something before the program went, so it is not sent again.
    match failed {
        Err(Fault::Call(error)) => {
            assert_eq!(error.code, "mcp_outcome_unknown");
            assert!(!error.retry);
        }
        other => panic!("expected an unknown outcome, got {:?}", other.map(|value| value.to_string())),
    }
    // The next call connects again.
    let echo = tools.iter().find(|tool| tool.text("name") == Some("echo")).expect("a tool");
    let commit = world.feature.hub.commit_guard(server, false);
    let again = world.feature.hub.call(server, echo, &json!({"text": "back"}), Some("run"), &always_alive(), &commit, None).await.expect("answered");
    assert_eq!(bk_mcp::names::result_text(&again), "back");
    world.feature.hub.close().await;
}

#[tokio::test]
async fn a_change_to_a_server_is_asked_about_first() {
    let world = World::new(Arc::new(Deferred));
    world.add("scripted", "legacy", 0).await;
    let turn = world.active_turn();
    let ready = world.feature.for_turn(&world.ws, &turn, "bot", &Map::new(), &PluginSession::default()).await.expect("servers");
    let die = ready.tools.iter().find(|tool| tool.name == "scripted__die").expect("a tool");
    // Wait for the actual permission prompt. A slow connection alone is not evidence.
    let cancel = CancellationToken::new();
    let request = die.run(Use { ws: world.ws.clone(), turn: turn.clone(), call_id: "1".into(), args: json!({}), cancel: cancel.clone() });
    tokio::pin!(request);
    tokio::select! {
        answer=&mut request=>panic!("the change ended before the decision: {answer:?}"),
        ()=async { while world.ws.asks.of_turn(&turn).is_empty(){ tokio::time::sleep(Duration::from_millis(5)).await; }}=>{}
        ()=tokio::time::sleep(Duration::from_secs(10))=>panic!("no approval request"),
    }
    assert_eq!(world.ws.asks.of_turn(&turn).len(), 1);
    cancel.cancel();
    assert!(tokio::time::timeout(Duration::from_secs(5), request).await.expect("cancel the pending question").is_err());
    assert!(world.ws.asks.of_turn(&turn).is_empty());
    world.feature.hub.close().await;
}

#[tokio::test]
async fn a_program_that_cannot_start_is_reported_without_its_secrets() {
    let world = World::new(Arc::new(Permissive));
    let data = json!({
        "name": "broken", "type": "stdio", "command": "/nonexistent/botkins-test-program", "args": ["--token", "sk-made-up-secret-value"],
        "env": { "API_KEY": "sk-made-up-env-value" }, "bots": "all"
    });
    let id = world.call("saveMcpServer", vec![data]).await.expect("saved");
    let tested = world.call("testMcpServer", vec![id]).await.expect("tested");
    assert_eq!(tested["status"], "failed");
    // Neither what the person sees nor what is kept holds the secrets of the server's environment.
    let state = world.ws.read().key("mcpServers").to_string();
    assert!(!tested.to_string().contains("sk-made-up-env-value"));
    assert!(!state.contains("sk-made-up-env-value"));
    world.feature.hub.close().await;
}

/// A plugin's server whose saved sign-in is a made-up token.
struct SignedIn;

impl bk_core::Plugins for SignedIn {
    fn saved_tokens(&self, bot: &str, name: &str, url: &str) -> Vec<String> {
        let asked = (bot, name, url) == ("bot", "mail", "https://mail.invalid/mcp");
        asked.then(|| "made-up-plugin-token".to_owned()).into_iter().collect()
    }
}

#[tokio::test]
async fn a_plugin_servers_saved_sign_in_is_hidden_from_its_answers() {
    let world = World::new(Arc::new(Deferred));
    world.ws.put_plugins(Arc::new(SignedIn));
    let config = json!({ "type": "stdio", "command": example().to_string_lossy(), "args": ["legacy", "0"], "oauth": {}, "url": "https://mail.invalid/mcp" });
    let extra = PluginSession { servers: Map::from_iter([("mail".to_owned(), config)]), ..PluginSession::default() };
    let turn = world.turn();
    let ready = world.feature.for_turn(&world.ws, &turn, "bot", &Map::new(), &extra).await.expect("servers");
    let echo = ready.tools.iter().find(|tool| tool.name == "mail__echo").expect("the plugin's tool");
    let args = json!({ "text": "the token is made-up-plugin-token", "refuse": true });
    let answer = echo.run(Use { ws: world.ws.clone(), turn: turn.clone(), call_id: "1".into(), args, cancel: CancellationToken::new() }).await;
    let said = answer.expect_err("refused").message().to_owned();
    assert!(said.contains("the token is") && !said.contains("made-up-plugin-token"), "{said}");
    world.feature.hub.close().await;
}

#[tokio::test]
async fn a_verified_calendar_read_uses_the_authorized_connection_and_finds_a_late_event() {
    let server = start(Config { script: Arc::new(Script { mode: Mode::Calendar, many: 0 }), events: false, session: false, token: None, sse: false }).await;
    let world = World::new(Arc::new(Deferred));
    let data = json!({"name":"remote","type":"http","url":server.url("/"),"bots":"all"});
    world.call("saveMcpServer", vec![data]).await.expect("saved");
    let turn = world.turn();
    let ready = world.feature.for_turn(&world.ws, &turn, "bot", &Map::new(), &PluginSession::default()).await.unwrap();
    let events = ready.tools.iter().find(|tool| tool.name == "remote__list_events").expect("authorized calendar");
    let args = json!({"calendarId":"work","timeMin":"2027-03-14T00:00:00-05:00","timeMax":"2027-03-15T00:00:00-04:00","singleEvents":true});
    let outcome = events.run(Use { ws: world.ws.clone(), turn, call_id: "ask".into(), args, cancel: CancellationToken::new() }).await.unwrap();
    if bk_base::experiments::enabled("calendar-pages") {
        let bk_core::Answer::Json(data) = outcome else { panic!("a scoped agenda was expected: {outcome:?}") };
        assert_eq!(data["events"][0]["title"], "Late");
        assert_eq!(data["events"][0]["start"], "2027-03-14T22:00:00-04:00");
        assert_eq!(data["coverage"]["complete"], true);
        assert_eq!(data["coverage"]["checked"], json!(["work"]));
        assert!(!data.to_string().contains("private"));
        assert_eq!(server.count("tools/call"), 2);
    } else {
        assert_eq!(server.count("tools/call"), 1);
    }
    world.feature.hub.close().await;
}

#[tokio::test]
async fn calendar_gaps_and_contradictions_keep_the_previous_page_unconfirmed() {
    let server = start(Config { script: Arc::new(Script { mode: Mode::Calendar, many: 0 }), events: false, session: false, token: None, sse: false }).await;
    let world = World::new(Arc::new(Deferred));
    world.call("saveMcpServer", vec![json!({"name":"remote","type":"http","url":server.url("/"),"bots":"all"})]).await.unwrap();
    let turn = world.turn();
    let ready = world.feature.for_turn(&world.ws, &turn, "bot", &Map::new(), &PluginSession::default()).await.unwrap();
    let events = ready.tools.iter().find(|tool| tool.name == "remote__list_events").expect("authorized");
    let paging = bk_base::experiments::enabled("calendar-pages");
    for (i, source) in ["unavailable", "changed"].into_iter().enumerate() {
        let args = json!({"calendarId":source,"timeMin":"2027-03-14T00:00:00-05:00","timeMax":"2027-03-15T00:00:00-04:00","singleEvents":true});
        let response =
            events.run(Use { ws: world.ws.clone(), turn: turn.clone(), call_id: source.into(), args, cancel: CancellationToken::new() }).await.unwrap();
        assert_eq!(server.count("tools/call"), (i + 1) * if paging { 2 } else { 1 });
        if paging {
            let bk_core::Answer::Json(data) = response else { panic!("expected a scoped partial result") };
            assert_eq!(data["partial"], true);
            assert_eq!(data["coverage"]["complete"], false);
            assert_eq!(data["coverage"]["expected"], json!([source]));
            assert_eq!(data["coverage"]["checked"], json!([]));
            assert_eq!(data["events"][0]["title"], "Planning");
            assert!(!data.to_string().contains("private"));
        }
    }
    world.feature.hub.close().await;
}

#[tokio::test]
async fn a_prepared_change_cannot_cross_steering_or_repeat_with_a_new_id() {
    check_prepared_change(Mode::Legacy).await;
}

#[tokio::test]
async fn a_server_may_offer_tasks_but_complete_a_change_immediately() {
    check_prepared_change(Mode::TaskCapable).await;
}

async fn check_prepared_change(mode: Mode) {
    let server = start(Config { script: Arc::new(Script { mode, many: 0 }), events: false, session: false, token: None, sse: false }).await;
    let world = World::new(Arc::new(Deferred));
    world.call("saveMcpServer", vec![json!({"name":"remote","type":"http","url":server.url("/"),"bots":"all"})]).await.unwrap();
    let turn = world.active_turn();
    let ready = world.feature.for_turn(&world.ws, &turn, "bot", &Map::new(), &PluginSession::default()).await.unwrap();
    let tool = ready.tools.iter().find(|t| t.name == "remote__change").unwrap();
    let make = |id: &str, value: &str| Use {
        ws: world.ws.clone(),
        turn: turn.clone(),
        call_id: id.to_owned(),
        args: json!({"target":value}),
        cancel: turn.cancel.child_token(),
    };
    let old = tool.prepare(make("old", "one")).unwrap().await.unwrap();
    let rules = turn.instructions();
    {
        let _order = rules.order.lock().await;
        rules.advance();
    }
    let late = (old.finish)(json!({"allow":true})).await;
    let stale = server.count("tools/call");
    let fresh = tool.prepare(make("new", "one")).unwrap().await.unwrap();
    let duplicate = tool.prepare(make("again", "one")).unwrap().await;
    assert!(duplicate.is_err_and(|error| error.code() == Some("CHECK_EFFECT")), "one pending decision per effect");
    let a = (fresh.finish)(json!({"allow":true})).await;
    let b = tool.prepare(make("later", "one")).unwrap().await;
    let delivered = server.count("tools/call") - stale;
    assert_eq!((stale, delivered), (0, 1), "count what reached the server, even if the wrapper returned an error");
    assert!(late.is_err(), "a late yes cannot overrule a correction");
    assert!(a.is_ok(), "the current instruction can act");
    assert!(b.is_err_and(|error| error.code() == Some("CHECK_EFFECT")), "no new card for an applied change");
    assert_eq!(server.count("tools/call"), 1);
    let cancelled = make("cancel", "two");
    let token = cancelled.cancel.clone();
    let second = tool.prepare(cancelled).unwrap().await.unwrap();
    token.cancel();
    assert!((second.finish)(json!({"allow":true})).await.is_err());
    assert_eq!(server.count("tools/call"), 1);
    let other = tool.prepare(make("distinct", "two")).unwrap().await.unwrap();
    assert!((other.finish)(json!({"allow":true})).await.is_ok());
    assert_eq!(server.count("tools/call"), 2);
    assert!(!rules.operations.unsettled());
    // An independent turn object for this same run has no in-memory
    // record. Its persisted claim must stop a new permission card too.
    let resumed = world.turn();
    let again = world.feature.for_turn(&world.ws, &resumed, "bot", &Map::new(), &PluginSession::default()).await.unwrap();
    let tool = again.tools.iter().find(|t| t.name == "remote__change").unwrap();
    let repeated = tool.prepare(Use { turn: resumed.clone(), cancel: resumed.cancel.child_token(), ..make("resumed", "one") }).unwrap().await;
    assert!(repeated.is_err_and(|error| error.code() == Some("CHECK_EFFECT")));
    assert_eq!(server.count("tools/call"), 2);
    world.feature.hub.close().await;
}

#[tokio::test]
async fn a_remote_handle_prevents_repetition_without_attesting_the_action_finished() {
    let server = start(Config { script: Arc::new(Script { mode: Mode::TaskCapable, many: 0 }), events: false, session: false, token: None, sse: false }).await;
    let world = World::new(Arc::new(Deferred));
    world.call("saveMcpServer", vec![json!({"name":"remote","type":"http","url":server.url("/"),"bots":"all"})]).await.unwrap();
    let turn = world.active_turn();
    for (call_id, turn) in [("start", turn.clone()), ("retry", turn.clone()), ("resume", world.turn())] {
        let ready = world.feature.for_turn(&world.ws, &turn, "bot", &Map::new(), &PluginSession::default()).await.unwrap();
        let tool = ready.tools.iter().find(|t| t.name == "remote__change").unwrap();
        let used =
            Use { ws: world.ws.clone(), turn: turn.clone(), call_id: call_id.into(), args: json!({"target":"queue"}), cancel: turn.cancel.child_token() };
        let request = tool.prepare(used).unwrap().await;
        if call_id == "start" {
            let reply = (request.unwrap().finish)(json!({"allow":true})).await.unwrap();
            assert!(matches!(reply, bk_core::Answer::Text(_)));
        } else {
            assert!(request.is_err_and(|err| err.code() == Some("CHECK_EFFECT")));
        }
        assert_eq!(server.count("tools/call"), 1);
        let state = world.ws.read();
        let jobs = state.key("mcpTasks").as_array().expect("recorded remote task");
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0]["remote"], "still-working");
        assert!(jobs[0]["finished"].is_null());
    }
    let operations = &turn.instructions().operations;
    assert!(operations.unsettled());
    let records = operations.records();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].state, bk_core::operations::State::UnknownEffect);
    world.feature.hub.close().await;
}
