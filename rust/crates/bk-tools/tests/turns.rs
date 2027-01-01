//! A turn's tools: how they are sorted, how the model is told of them, the three that find the rest, and
//! what a turn nobody watches may use. Cases follow desktop/test/tool-defer, botkins-defer-default,
//! universal-tool-loading and tool-policy tests.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::{Answer, Args, Automation, Begin, BoxFuture, Call, Caller, Headless, Opening, Registry, ServersReady, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::{Bot, Chat, Doc, Run, Step};
use bk_tools::ToolsFeature;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// What the fake tools did, in order, and how many ran at once.
#[derive(Default)]
struct Log {
    calls: Mutex<Vec<String>>,
    running: AtomicUsize,
    peak: AtomicUsize,
}

struct Lab(Arc<Log>);

const TOOLS: &[(&str, &str, &str)] = &[
    ("memory_read", "memory", "Read a memory by id, or list the most recent memories."),
    ("memory_save", "memory", "Save something to remember about the person."),
    ("wiki_search", "wiki", "Search the wiki for pages matching text."),
    ("wiki_read", "wiki", "Read a wiki page."),
    ("board_list", "board", "List the cards on the board."),
    ("routine_create", "routines", "Create a routine that runs on a schedule."),
    ("show_app", "apps", "Show an app in the chat."),
    ("payment_pay", "payments", "Pay a merchant."),
    ("mail_search", "mac", "Search the Mac's mail."),
    ("mail_send", "mac", "Send a mail."),
    ("linear__list_issues", "mcp:linear", "List issues in Linear for a team"),
];

impl ToolSource for Lab {
    fn tools(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> Vec<Tool> {
        TOOLS
            .iter()
            .map(|(name, family, description)| {
                let log = self.0.clone();
                let tool = Tool::new(*name, *description, json!({"type": "object", "properties": {"id": {"type": "string"}}}), move |used: Use| {
                    let log = log.clone();
                    let name = used.args.text("as").unwrap_or(name).to_owned();
                    async move {
                        let now = log.running.fetch_add(1, Ordering::SeqCst) + 1;
                        log.peak.fetch_max(now, Ordering::SeqCst);
                        log.calls.lock().push(format!("start {name}"));
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        log.calls.lock().push(format!("end {name}"));
                        log.running.fetch_sub(1, Ordering::SeqCst);
                        if let Some(max) = used.args.at("transient").as_u64() {
                            let times = log.calls.lock().iter().filter(|entry| **entry == format!("start {name}")).count();
                            if times <= max as usize {
                                return Err(bk_core::operations::transient_read("The service is busy.", Duration::from_millis(30)));
                            }
                        }
                        if used.args.yes("correct") {
                            let instructions = used.turn.instructions();
                            let _guard = instructions.order.lock().await;
                            instructions.advance();
                        }
                        if used.args.text("fail").is_some() {
                            return Err(bk_base::Error::new("It failed."));
                        }
                        Ok(Answer::Text(format!("{name} ran")))
                    }
                });
                tool.family(family)
            })
            .collect()
    }
}

struct World {
    ws: Arc<Workspace>,
    me: Arc<ToolsFeature>,
    log: Arc<Log>,
    _dir: tempfile::TempDir,
}

fn chat(fields: Value) -> Chat {
    let mut map: Map = json!({"id": "c1", "botId": "pip", "title": "Chat", "time": 1}).as_object().cloned().unwrap_or_default();
    map.extend(fields.as_object().cloned().unwrap_or_default());
    Chat::from_map(map)
}

fn world(chats: Vec<Chat>, runs: Vec<Run>) -> World {
    let dir = tempfile::tempdir().expect("a folder");
    let opening =
        Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let log = Arc::new(Log::default());
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        for chat in chats {
            state.push_chat(chat);
        }
        for run in runs {
            state.add_run(run);
        }
    }
    let mut registry = Registry::default();
    let me = bk_tools::install(&ws, &mut registry);
    registry.tools(Arc::new(Lab(log.clone())));
    ws.set_registry(registry);
    for feature in ws.every_feature() {
        feature.migrate(&mut ws.write());
        feature.start(&ws);
    }
    World { ws, me, log, _dir: dir }
}

fn run_of(fields: Value) -> Run {
    let mut map: Map = json!({"id": "r1", "chatId": "c1", "botId": "pip", "time": 10, "status": "Working"}).as_object().cloned().unwrap_or_default();
    map.extend(fields.as_object().cloned().unwrap_or_default());
    Run::from_map(map)
}

fn turn_of(world: &World, run: &str) -> Arc<Turn> {
    Turn::new(&world.ws, Begin { chat_id: "c1".into(), run_id: run.into(), bot_id: "pip".into(), ..Begin::default() })
}

/// What the engine collects: the fake tools of the turn.
fn candidates(world: &World, turn: &Arc<Turn>) -> Vec<Tool> {
    world.ws.registry().tool_sources().iter().flat_map(|source| source.tools(&world.ws, turn)).collect()
}

fn prepare(world: &World, turn: &Arc<Turn>) -> bk_core::PreparedTools {
    world.ws.policy().prepare(&world.ws, turn, "pip", candidates(world, turn), &ServersReady::default(), None)
}

fn names(tools: &[Tool]) -> Vec<&str> {
    tools.iter().map(|tool| tool.name.as_str()).collect()
}

async fn call(world: &World, method: &str, args: Vec<Value>) -> Result<Value, String> {
    let call = Call { ws: world.ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
    world.ws.call(call).await.map_err(|error| error.message().to_owned())
}

async fn run_tool(world: &World, turn: &Arc<Turn>, tools: &[Tool], name: &str, args: Value) -> Result<Answer, String> {
    let tool = tools.iter().find(|tool| tool.name == name).unwrap_or_else(|| panic!("{name} is not in the list"));
    let used = Use { ws: world.ws.clone(), turn: turn.clone(), call_id: "call-1".into(), args, cancel: CancellationToken::new() };
    tool.run(used).await.map_err(|error| error.message().to_owned())
}

fn json_of(answer: Answer) -> Value {
    match answer {
        Answer::Json(value) | Answer::Whole(value) => value,
        Answer::Text(text) => Value::String(text),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fresh_turn_loads_the_core_tools_and_finds_the_rest_on_demand() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    assert_eq!(prepared.mode, "bridge");
    assert_eq!(names(&prepared.always), ["memory_read", "memory_save", "wiki_search", "wiki_read"]);
    assert_eq!(names(&prepared.deferred), ["board_list", "routine_create", "show_app", "mail_search", "mail_send", "linear__list_issues"]);
    // payments is off until the person turns it on
    assert!(!names(&prepared.always).contains(&"payment_pay") && !names(&prepared.deferred).contains(&"payment_pay"));
    assert_eq!(names(&prepared.exposed), ["memory_read", "memory_save", "wiki_search", "wiki_read", "tool_search", "tool_get", "tool_call"]);
    assert!(prepared.deferred_line.starts_with("More tools, found on demand: "), "{}", prepared.deferred_line);
    assert!(prepared.deferred_line.ends_with("Use tool_search, then tool_get or tool_call."));
    assert!(prepared.deferred_line.contains("MCP servers: linear") || prepared.deferred_line.contains("MCP servers: Linear"), "{}", prepared.deferred_line);
}

#[tokio::test(flavor = "multi_thread")]
async fn coding_keeps_questions_and_delegation_direct_and_opens_other_schemas_by_name() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    turn.state().more.put("route", json!({"runner": "botkins", "coding": true, "choice": {"provider": "openai-api"}}));
    let mut tools = candidates(&world, &turn);
    let schema = json!({"type": "object", "properties": {"layout": {"type": "object", "description": "x".repeat(8192)}}});
    for (name, family) in [("ask_person", "core"), ("subagent_run", "teamwork"), ("render_ui", "a2ui")] {
        let parameters = if name == "render_ui" { schema.clone() } else { json!({"type": "object"}) };
        let description = if name == "render_ui" { "Show an interactive checklist in chat." } else { name };
        tools.push(Tool::new(name, description, parameters, |used| async move { Ok(Answer::Json(used.args)) }).family(family));
    }
    let prepared = world.ws.policy().prepare(&world.ws, &turn, "pip", tools, &ServersReady::default(), None);
    assert_eq!(names(&prepared.exposed), ["ask_person", "memory_read", "memory_save", "subagent_run", "tool_search", "tool_get", "tool_call"]);
    assert!(!prepared.deferred_line.contains("memory_read"));
    assert!(prepared.deferred_line.contains("render_ui"));
    assert!(!prepared.deferred_line.contains("payment_pay"));
    let found = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_search", json!({"query": "interactive checklist"})).await.expect("found"));
    assert_eq!(found.at("results")[0].at("name"), "render_ui");
    let found = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_search", json!({"query": "wiki page"})).await.expect("found"));
    assert!(found.list("results").iter().any(|item| item["name"] == "wiki_read"));
    let got = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_get", json!({"name": "render_ui"})).await.expect("schema"));
    assert_eq!(got.at("parameters"), &schema);
    let args = json!({"name": "render_ui", "args": {"layout": {"id": "abc"}}});
    let ran = run_tool(&world, &turn, &prepared.exposed, "tool_call", args.clone()).await.expect("ran");
    assert_eq!(json_of(ran), *args.at("args"));
    let scope = || world.ws.policy().authority_for(&world.ws, &world.ws.read(), &turn);
    let before = scope();
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("a2ui"), json!("off")]).await.expect("revoked");
    assert_ne!(before, scope(), "turn-local reuse also loses its grant");
    assert!(run_tool(&world, &turn, &prepared.exposed, "tool_call", args).await.expect_err("blocked").contains("off"));
    assert!(run_tool(&world, &turn, &prepared.exposed, "tool_get", json!({"name":"render_ui"})).await.expect_err("revoked schema").contains("off"));
    let found = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_search", json!({"query":"*","family":"a2ui"})).await.expect("searched"));
    assert_eq!(found["family_total"], 0);
    assert_eq!(found["results"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn compact_defaults_are_limited_to_botkins_with_deferred_loading() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    for (runner, coding, loading, choice, compact) in [
        ("grok", true, "auto", json!({"provider": "grok"}), false),
        ("botkins", true, "auto", json!({"provider": "codex"}), true),
        ("botkins", true, "auto", json!({"source": "botkins-chatgpt"}), true),
        ("botkins", true, "auto", json!({"provider": " ", "source": "botkins-codex"}), true),
        ("botkins", true, "auto", json!({}), false),
        ("botkins", false, "auto", json!({"provider": "openai-api"}), true),
        ("botkins", true, "deferred", json!({"provider": "openai-api"}), true),
        ("botkins", false, "deferred", json!({"provider": "chatgpt"}), true),
        ("botkins", true, "always", json!({"provider": "openai-api"}), false),
    ] {
        turn.state().more.put("route", json!({"runner": runner, "coding": coding, "choice": choice}));
        world.ws.write().settings_mut().put("toolLoading", loading);
        let prepared = prepare(&world, &turn);
        if compact {
            assert_eq!(names(&prepared.always), ["memory_read", "memory_save"]);
            assert!(prepared.deferred_line.contains("wiki_read"));
        } else {
            assert_eq!(names(&prepared.always), ["memory_read", "memory_save", "wiki_search", "wiki_read"]);
        }
        assert_eq!(prepared.mode == "all", loading == "always");
    }
    world.ws.write().settings_mut().put("toolLoading", "auto");
    turn.state().more.put("pluginProfile", json!(["memory_read", "wiki_search"]));
    let prepared = prepare(&world, &turn);
    assert_eq!(prepared.mode, "all");
    assert_eq!(names(&prepared.exposed), ["memory_read", "wiki_search"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn coding_respects_explicit_preferences_and_preserves_a_resumed_sessions_loading() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    turn.state().more.put("route", json!({"runner": "botkins", "coding": true, "choice": {"provider": "openai-api"}}));
    call(&world, "setHostToolPolicy", vec![json!("wiki"), json!("always")]).await.expect("host choice");
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("memory_read"), json!("always")]).await.expect("tool choice");
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("wiki_search"), json!("off")]).await.expect("off");
    let fresh = prepare(&world, &turn);
    assert_eq!(names(&fresh.always), ["memory_read", "memory_save", "wiki_read"]);
    assert!(!fresh.deferred_line.contains("wiki_search"));
    let mut loading = bk_core::Loading::default();
    loading.kept.put("memory_save", "deferred");
    loading.kept.put("wiki_read", "deferred");
    loading.kept.put("wiki_search", "always");
    let resumed = world.ws.policy().prepare(&world.ws, &turn, "pip", candidates(&world, &turn), &ServersReady::default(), Some(&loading));
    assert_eq!(names(&resumed.always), ["memory_read"]);
    assert!(names(&resumed.deferred).contains(&"memory_save"));
    assert!(names(&resumed.deferred).contains(&"wiki_read"));
    assert!(!names(&resumed.deferred).contains(&"wiki_search"));
}

#[tokio::test(flavor = "multi_thread")]
async fn loading_always_lists_every_allowed_tool_without_the_bridge() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    world.ws.write().settings_mut().put("toolLoading", "always");
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    assert_eq!(prepared.mode, "all");
    assert_eq!(prepared.exposed.len(), 10, "everything but payment_pay");
    assert!(prepared.deferred_line.is_empty());
    assert!(!names(&prepared.exposed).contains(&"tool_search"));
    assert_eq!(world.ws.policy().loading(&world.ws.read()), "always");
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_to_find_means_nothing_to_bridge() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    for (target, setting) in [("board", "off"), ("routines", "off"), ("apps", "off"), ("mac", "off"), ("mcp:linear", "off")] {
        call(&world, "setBotToolPolicy", vec![json!("pip"), json!(target), json!(setting)]).await.expect("the policy is set");
    }
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    assert_eq!(prepared.mode, "all");
    assert_eq!(names(&prepared.exposed), ["memory_read", "memory_save", "wiki_search", "wiki_read"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bots_own_choices_move_a_tool_between_the_lists() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    for (target, setting) in [("memory_read", "off"), ("routine_create", "always"), ("wiki", "deferred")] {
        call(&world, "setBotToolPolicy", vec![json!("pip"), json!(target), json!(setting)]).await.expect("the policy is set");
    }
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    assert_eq!(names(&prepared.always), ["memory_save", "routine_create"]);
    assert!(names(&prepared.deferred).contains(&"wiki_search") && names(&prepared.deferred).contains(&"wiki_read"));
    assert!(!names(&prepared.exposed).contains(&"memory_read"));
    assert_eq!(world.ws.policy().of(&world.ws, &world.ws.read(), &turn, "pip", "memory_read", None), "off");
    assert_eq!(world.ws.policy().of(&world.ws, &world.ws.read(), &turn, "pip", "routine_create", None), "always");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_routine_turn_has_what_its_earlier_runs_used_and_nothing_a_routine_may_not() {
    let mut earlier = run_of(json!({"id": "r0", "scheduleId": "s1", "time": 5, "status": "Done"}));
    earlier.steps.push(Step { id: "st1".into(), name: Some("board_list".into()), ..Step::default() });
    earlier.steps.push(Step { id: "st2".into(), name: Some("tool_search".into()), ..Step::default() });
    earlier.steps.push(Step { id: "st3".into(), name: Some("wiki_read".into()), ..Step::default() });
    let routine = chat(json!({"schedules": [{"id": "s1", "routine": true, "name": "Daily", "enabled": true}]}));
    let world = world(vec![routine], vec![run_of(json!({"scheduleId": "s1"})), earlier]);
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    assert!(names(&prepared.always).contains(&"board_list"), "pinned: {:?}", names(&prepared.always));
    assert!(!names(&prepared.always).contains(&"tool_search"));
    // It saves nothing and sets no routines.
    let all: Vec<&str> = names(&prepared.always).into_iter().chain(names(&prepared.deferred)).collect();
    assert!(!all.contains(&"memory_save") && !all.contains(&"routine_create"), "{all:?}");
    turn.state().more.put("route", json!({"runner": "botkins", "coding": true, "choice": {"provider": "openai-api"}}));
    let coding = prepare(&world, &turn);
    assert!(names(&coding.always).contains(&"wiki_read"), "prior uses stay pinned");
    assert!(names(&coding.deferred).contains(&"wiki_search"));
    let state = world.ws.read();
    for &(name, family, _) in TOOLS {
        let allowed = matches!(world.ws.policy().of(&world.ws, &state, &turn, "pip", name, Some(family)), "always" | "deferred");
        assert_eq!(coding.always.iter().chain(&coding.deferred).any(|tool| tool.name == name), allowed, "{name}");
    }
    assert_eq!(world.ws.policy().of(&world.ws, &state, &turn, "pip", "routine_create", None), "denied");
    assert_eq!(world.ws.policy().of(&world.ws, &state, &turn, "pip", "memory_save", None), "denied");
    assert_eq!(world.ws.policy().of(&world.ws, &state, &turn, "pip", "wiki_read", None), "always");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_helper_reads_records_and_a_peers_turn_shows_nothing() {
    let world = world(
        vec![chat(json!({"id": "h1", "helper": true})), chat(json!({"id": "d1", "hostDispatch": true}))],
        vec![run_of(json!({"id": "rh", "chatId": "h1"})), run_of(json!({"id": "rd", "chatId": "d1"}))],
    );
    let helper = Turn::new(&world.ws, Begin { chat_id: "h1".into(), run_id: "rh".into(), bot_id: "pip".into(), ..Begin::default() });
    let dispatched = Turn::new(&world.ws, Begin { chat_id: "d1".into(), run_id: "rd".into(), bot_id: "pip".into(), ..Begin::default() });
    let state = world.ws.read();
    let policy = world.ws.policy();
    assert_eq!(policy.of(&world.ws, &state, &helper, "pip", "wiki_read", None), "always");
    assert_eq!(policy.of(&world.ws, &state, &helper, "pip", "routine_create", None), "denied");
    assert_eq!(policy.of(&world.ws, &state, &helper, "pip", "memory_read", None), "denied");
    assert_eq!(policy.of(&world.ws, &state, &dispatched, "pip", "show_app", None), "denied");
    assert_eq!(policy.of(&world.ws, &state, &dispatched, "pip", "payment_pay", None), "denied");
}

/// The owner is alone in it, and still what a bot knows of them stays out: a channel is shared by its nature.
#[tokio::test(flavor = "multi_thread")]
async fn a_channel_has_no_tool_for_what_a_bot_knows_of_the_person() {
    let kinds = [json!({"topicChannel": {"purpose": ""}, "botIds": ["pip"]}), json!({"inTopicChannel": true}), json!({"projectChat": true})];
    for kind in kinds {
        let world = world(vec![chat(kind.clone())], vec![run_of(json!({}))]);
        let turn = turn_of(&world, "r1");
        let state = world.ws.read();
        let of = |tool: &str| world.ws.policy().of(&world.ws, &state, &turn, "pip", tool, None);
        for tool in ["memory_read", "memory_save", "profile_read", "orchestration_rules", "orchestration_rule_set", "people_read"] {
            assert_eq!(of(tool), "denied", "{tool} in {kind}");
        }
        // Where the person is, is asked of their own device in each turn. The rest is there as elsewhere.
        for tool in ["resolve_location", "wiki_search", "board_list"] {
            assert_ne!(of(tool), "denied", "{tool} in {kind}");
        }
    }
    let plain = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&plain, "r1");
    assert_ne!(plain.ws.policy().of(&plain.ws, &plain.ws.read(), &turn, "pip", "orchestration_rules", None), "denied");
}

#[tokio::test(flavor = "multi_thread")]
async fn background_sync_and_connector_scopes_only_narrow() {
    let routine = chat(json!({"schedules": [{"id": "s1", "routine": true, "name": "Daily", "enabled": true}]}));
    let world = world(vec![routine, chat(json!({"id": "c2"}))], vec![run_of(json!({"scheduleId": "s1"})), run_of(json!({"id": "r2", "chatId": "c2"}))]);
    let routine_turn = turn_of(&world, "r1");
    let plain = Turn::new(&world.ws, Begin { chat_id: "c2".into(), run_id: "r2".into(), bot_id: "pip".into(), ..Begin::default() });
    let of = |turn: &Arc<Turn>, tool: &str| world.ws.policy().of(&world.ws, &world.ws.read(), turn, "pip", tool, None);
    world.ws.write().settings_mut().put("macTools", json!({"mail":"read","imessage":"read"}));
    assert_eq!(of(&routine_turn, "mail_search"), "denied", "background reads start off");
    let remote = |setting: &str| {
        world.ws.call(Call {
            ws: world.ws.clone(),
            method: "setBackgroundSync".into(),
            args: Args(vec![json!("mac"), json!("mail"), json!(setting)]),
            caller: Caller { person: "owner".into(), device: Some(bk_core::Device { id: "remote".into(), kind: "desktop".into() }) },
            cancel: CancellationToken::new(),
        })
    };
    assert!(remote("allow").await.is_err());
    assert_eq!(of(&routine_turn, "mail_search"), "denied");
    call(&world, "setBackgroundSync", vec![json!("mac"), json!("mail"), json!("allow")]).await.expect("local opt-in");
    assert_eq!(of(&routine_turn, "mail_search"), "deferred");
    remote("deny").await.expect("a paired owner can still stop access");
    assert_eq!(of(&routine_turn, "mail_search"), "denied", "a background turn");
    assert_eq!(of(&plain, "mail_search"), "deferred", "a chat the person is in");
    call(&world, "setRoutineToolScope", vec![json!("s1"), json!("wiki"), json!("read")]).await.expect("set");
    assert_eq!(of(&routine_turn, "wiki_read"), "always", "a read under a read scope");
    call(&world, "setRoutineToolScope", vec![json!("s1"), json!("board"), json!("off")]).await.expect("set");
    assert_eq!(of(&routine_turn, "board_list"), "off");
    assert_eq!(of(&plain, "board_list"), "deferred");
}

#[tokio::test(flavor = "multi_thread")]
async fn tool_search_finds_deferred_tools_and_counts_them() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    let found = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_search", json!({"query": "routine schedule"})).await.expect("a result"));
    assert_eq!(found.at("results")[0].at("name"), "routine_create");
    assert_eq!(found.at("results")[0].at("family"), "routines");
    assert_eq!(found.at("total_deferred"), 6);
    assert_eq!(found.at("family_total"), 6);
    let listed = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_search", json!({"query": "*", "family": "Mac"})).await.expect("a result"));
    let listed_names: Vec<&str> = listed.at("results").as_array().into_iter().flatten().filter_map(|hit| hit.text("name")).collect();
    assert_eq!(listed_names, ["mail_search", "mail_send"]);
    assert_eq!(listed.at("family_total"), 2);
    assert_eq!(listed.at("total_deferred"), 6);
    let none = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_search", json!({"query": "zzzzqqq"})).await.expect("a result"));
    assert_eq!(none.at("results"), &json!([]));
    assert!(none.at("unavailable").is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn tool_get_gives_the_definition_and_refuses_what_the_turn_may_not_use() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("mail_send"), json!("off")]).await.expect("set");
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    let got = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_get", json!({"name": "routine_create"})).await.expect("a definition"));
    assert_eq!(got.at("name"), "routine_create");
    assert_eq!(got.at("description"), "Create a routine that runs on a schedule.");
    let prefixed =
        json_of(run_tool(&world, &turn, &prepared.exposed, "tool_get", json!({"name": "mcp__botkins__routine_create"})).await.expect("the bare name"));
    assert_eq!(prefixed.at("name"), "routine_create");
    let errors = [
        (json!({}), "Tool name is required."),
        (json!({"name": "tool_call"}), "tool_call cannot be invoked recursively through tool_call."),
        (json!({"name": "mail_send"}), "Tool \"mail_send\" is not allowed in this turn (off)."),
        (json!({"name": "payment_pay"}), "Tool \"payment_pay\" is not allowed in this turn (off)."),
        (json!({"name": "made_up_tool"}), "Tool \"made_up_tool\" is not available in this turn."),
    ];
    for (args, message) in errors {
        assert_eq!(run_tool(&world, &turn, &prepared.exposed, "tool_get", args.clone()).await.err().as_deref(), Some(message), "{args}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn tool_call_runs_one_tool_with_the_turns_checks() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    let ran = run_tool(&world, &turn, &prepared.exposed, "tool_call", json!({"name": "board_list", "args": {}})).await.expect("it ran");
    assert_eq!(ran, Answer::Text("board_list ran".into()));
    let usage = world.me.tools.tool_usage("pip");
    assert_eq!(usage.at("board_list").at("count"), 1, "a deferred call counts as a use");
    let errors = [
        (json!({}), "Provide either { name, args } or { calls: [{ name, args }] }."),
        (json!({"name": "board_list", "args": [1]}), "Arguments for \"board_list\" must be a JSON object."),
        (json!({"name": "board_list", "args": "x"}), "Arguments for \"board_list\" must be a JSON object."),
        (json!({"name": "tool_search"}), "tool_search cannot be invoked recursively through tool_call."),
        (json!({"name": "payment_pay"}), "Tool \"payment_pay\" is not allowed in this turn (off)."),
        (json!({"name": "board_list", "args": {"fail": "yes"}}), "It failed."),
        (json!({"calls": []}), "calls must contain at least one tool call."),
    ];
    for (args, message) in errors {
        assert_eq!(run_tool(&world, &turn, &prepared.exposed, "tool_call", args.clone()).await.err().as_deref(), Some(message), "{args}");
    }
    let eleven: Vec<Value> = (0..11).map(|_| json!({"name": "board_list"})).collect();
    assert_eq!(
        run_tool(&world, &turn, &prepared.exposed, "tool_call", json!({"calls": eleven})).await.err().as_deref(),
        Some("At most 10 tool calls are allowed in one batch.")
    );
    turn.state().stopped = true;
    assert_eq!(run_tool(&world, &turn, &prepared.exposed, "tool_call", json!({"name": "board_list"})).await.err().as_deref(), Some("Stopped by the user."));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_batch_runs_adjacent_reads_together_and_each_write_alone_in_order() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("wiki"), json!("deferred")]).await.expect("set");
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    let calls: Vec<Value> =
        ["wiki_search", "wiki_read", "board_list", "routine_create", "wiki_read", "payment_pay", "made_up"].iter().map(|name| json!({"name": name})).collect();
    let answer = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_call", json!({"calls": calls})).await.expect("a result"));
    let results = answer.at("results").as_array().expect("results");
    let summary: Vec<(String, bool)> = results.iter().map(|result| (js_name(result), result.at("ok") == true)).collect();
    assert_eq!(
        summary,
        [
            ("wiki_search", true),
            ("wiki_read", true),
            ("board_list", true),
            ("routine_create", true),
            ("wiki_read", true),
            ("payment_pay", false),
            ("made_up", false)
        ]
        .map(|(name, ok)| (name.to_owned(), ok))
    );
    assert_eq!(results[5].at("error"), "Tool \"payment_pay\" is not allowed in this turn (off).");
    assert_eq!(results[6].at("error"), "Tool \"made_up\" is not available in this turn.");
    assert_eq!(results[0].at("result"), "wiki_search ran");
    let log = world.log.calls.lock().clone();
    // The first three are verified reads: together. The write waits for them, the read after it for the write.
    let position = |entry: &str| log.iter().position(|item| item == entry).unwrap_or_else(|| panic!("{entry} in {log:?}"));
    assert!(position("start board_list") < position("end wiki_search"), "{log:?}");
    assert!(position("end board_list") < position("start routine_create"));
    assert!(position("end routine_create") < log.iter().rposition(|item| item == "start wiki_read").expect("the later read"));
    assert!(world.log.peak.load(Ordering::SeqCst) >= 3);
}

#[tokio::test]
async fn an_accepted_correction_preserves_an_inflight_read_and_skips_queued_batch_writes() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("wiki"), json!("deferred")]).await.expect("set");
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    let calls = json!({"calls": [
        {"name": "wiki_read", "args": {"correct":true}},
        {"name": "routine_create"},
        {"name": "routine_create"}
    ]});
    let answer = json_of(turn.instructions().snapshot().scope(run_tool(&world, &turn, &prepared.exposed, "tool_call", calls)).await.expect("results"));
    let results = answer.list("results");
    assert_eq!(results.len(), 3);
    assert_eq!(results[0].at("result"), "wiki_read ran");
    for skipped in &results[1..] {
        assert_eq!(skipped.at("ok"), false);
        assert_eq!(skipped.at("error"), "Skipped because the request changed.");
    }
    assert_eq!(*world.log.calls.lock(), ["start wiki_read", "end wiki_read"]);
}

fn js_name(result: &Value) -> String {
    result.text("name").unwrap_or_default().to_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn at_most_four_reads_run_at_once() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("wiki"), json!("deferred")]).await.expect("set");
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("memory_read"), json!("deferred")]).await.expect("set");
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    let calls: Vec<Value> = (0..10).map(|index| json!({"name": if index % 2 == 0 { "wiki_search" } else { "memory_read" }})).collect();
    let answer = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_call", json!({"calls": calls})).await.expect("a result"));
    assert_eq!(answer.at("results").as_array().map(Vec::len), Some(10));
    assert_eq!(world.log.peak.load(Ordering::SeqCst), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tool_a_turn_was_given_is_checked_again_when_it_runs() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    assert_eq!(run_tool(&world, &turn, &prepared.exposed, "memory_read", json!({})).await, Ok(Answer::Text("memory_read ran".into())));
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("memory"), json!("off")]).await.expect("set");
    assert_eq!(
        run_tool(&world, &turn, &prepared.exposed, "memory_read", json!({})).await.err().as_deref(),
        Some("Tool \"memory_read\" is turned off for this bot.")
    );
    // The refused call still counted as a use: the usage wrapper is the outer one.
    assert_eq!(world.me.tools.tool_usage("pip").at("memory_read").at("count"), 2);
    assert_eq!(world.log.calls.lock().len(), 2, "only the first call ran the tool");
}

/// One thing a computer driver did: the driver, what it did, its answer, and for whom.
type Did = (String, String, Option<Value>, Value);

/// What the computer drivers did, as the workspace was told of it.
#[derive(Default)]
struct Counts(Mutex<Vec<Did>>);

impl Automation for Counts {
    fn called(&self, driver: &str, name: &str, _args: &Value, answer: Option<&Value>, _ms: u64, who: &Value) {
        self.0.lock().push((driver.into(), name.into(), answer.cloned(), who.clone()));
    }
    fn observed(self: Arc<Self>, _name: String, _args: Value, answer: Value, _who: Value) -> BoxFuture<Value> {
        Box::pin(async move { answer })
    }
    fn paused(&self, _reason: &str) {}
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_drivers_call_is_counted_and_no_other() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let counts = Arc::new(Counts::default());
    world.ws.services.put::<dyn Automation>(counts.clone());
    world.ws.write().settings_mut().put("toolLoading", "always");
    let turn = turn_of(&world, "r1");
    let driver = Tool::new("computer_apps", "List running apps.", json!({"type": "object"}), |_| async { Ok(Answer::Text(r#"{"ok":true}"#.into())) });
    let mut all = candidates(&world, &turn);
    all.push(driver.family("computerUse"));
    let prepared = world.ws.policy().prepare(&world.ws, &turn, "pip", all, &ServersReady::default(), None);
    run_tool(&world, &turn, &prepared.exposed, "computer_apps", json!({})).await.expect("it ran");
    run_tool(&world, &turn, &prepared.exposed, "board_list", json!({})).await.expect("it ran");
    let who = json!({"botId": "pip", "chatId": "c1"});
    assert_eq!(*counts.0.lock(), [("computer".to_owned(), "computer_apps".to_owned(), Some(json!({"ok": true})), who)]);
}

/// A controlled workspace catalog. Use the shipped A2UI definition, the real
/// bridge, and small stand-ins for the other defaults. Native file and shell
/// tools are added independently by the harness, outside this measurement.
#[tokio::test(flavor = "multi_thread")]
async fn compact_catalog_preserves_full_schemas_and_stable_discovery() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    let mut tools = candidates(&world, &turn);
    for name in [
        "memory_search",
        "memory_forget",
        "memory_explain",
        "people_read",
        "proactive_rule",
        "proactive_trace",
        "note_list",
        "note_add",
        "note_resolve",
        "session_search",
        "how_to_botkins",
        "ask_user",
        "ask_person",
        "react",
        "emote",
        "render_card",
        "side_pane_show",
        "delegate_teammate",
        "subagent_run",
        "task_create",
        "task_list",
    ] {
        let family = bk_tools::families::family_for_tool(Some(name), None, None);
        tools.push(Tool::new(name, name, json!({"type":"object","properties":{}}), |used| async move { Ok(Answer::Json(used.args)) }).about("family", family));
    }
    let cards: Value = serde_json::from_str(include_str!("../../bk-cards/data/a2ui-tools.json")).unwrap();
    let card = &cards["render_ui"];
    let mut ui =
        Tool::new("render_ui", card.text("description").unwrap(), card["parameters"].clone(), |used| async move { Ok(Answer::Json(used.args)) }).family("a2ui");
    for key in ["shortDescription", "fullDescription", "fullParameters", "inputExamples"] {
        ui = ui.about(key, card[key].clone());
    }
    tools.push(ui);
    let list = |tools| world.ws.policy().prepare(&world.ws, &turn, "pip", tools, &ServersReady::default(), None);
    // Without a resolved Botkins route, the original default list is used.
    let before = list(tools.clone());
    turn.state().more.put("route", json!({"runner":"botkins","coding":true,"choice":{"provider":"codex"}}));
    let after = list(tools.clone());
    tools.reverse();
    let again = list(tools);
    assert_eq!(names(&after.exposed), names(&again.exposed));
    assert_eq!(after.deferred_line, again.deferred_line);
    assert_eq!(
        names(&after.exposed),
        [
            "ask_person",
            "ask_user",
            "delegate_teammate",
            "emote",
            "memory_read",
            "memory_save",
            "memory_search",
            "react",
            "subagent_run",
            "tool_search",
            "tool_get",
            "tool_call"
        ]
    );
    assert_eq!(before.always.len() + before.deferred.len(), after.always.len() + after.deferred.len());
    // bk-gateway's tool_schema estimate sums the serialized UTF-16 lengths
    // of the tool objects and rounds characters / 4. Not provider usage.
    let estimate = |cards: &[Tool]| {
        let chars = cards
            .iter()
            .map(|tool| {
                bk_base::js::len(&bk_base::js::stringify(&json!({
                    "type":"function", "name":format!("botkins_{}",tool.name), "description":tool.description,"parameters":tool.parameters,"strict":false
                })))
            })
            .sum::<usize>();
        (cards.len(), chars, (chars + 2) / 4)
    };
    let prior = estimate(&before.exposed);
    let current = estimate(&after.exposed);
    eprintln!("Workspace cards, characters, estimated schema tokens: {prior:?} -> {current:?}");
    assert_eq!((prior.0, current.0), (29, 12));
    assert!(current.1 * 2 < prior.1);
    let keywords = json!({"query":"render_ui"});
    let found = json_of(run_tool(&world, &turn, &after.exposed, "tool_search", keywords).await.unwrap());
    assert_eq!(found["results"][0]["name"], "render_ui");
    let details = json_of(run_tool(&world, &turn, &after.exposed, "tool_get", json!({"name":"render_ui"})).await.unwrap());
    assert_eq!(details["description"], card["fullDescription"]);
    assert_eq!(details["parameters"], card["fullParameters"]);
    assert_eq!(details["input_examples"], card["inputExamples"]);
}

#[test]
fn teammate_delivery_modes_share_the_existing_restrictions() {
    use bk_tools::families::{family_for_tool, resolve_bot_tool_setting};
    for (tool, other) in [("ask_teammate", "delegate_teammate"), ("delegate_teammate", "ask_teammate")] {
        let family = family_for_tool(Some(tool), None, None);
        assert_eq!(family, "teamwork");
        let choice = |settings: Value| resolve_bot_tool_setting(&settings, tool, &family, None).setting;
        assert_eq!(choice(json!({})), "always");
        assert_eq!(choice(json!({"tools":{(other):"deferred"}})), "deferred");
        assert_eq!(choice(json!({"tools":{(other):"off",(tool):"always"}})), "off");
        assert_eq!(choice(json!({"families":{"teamwork":"off"}})), "off");
    }
}

#[tokio::test]
async fn instructions_and_search_can_only_describe_the_current_tools() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("wiki"), json!("deferred")]).await.expect("set");
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    let hint = || world.ws.policy().suggest(&world.ws, &turn, &prepared.deferred, "Search the wiki for headlines.");
    assert_eq!(hint().unwrap()["name"], "wiki_search");
    let search = || run_tool(&world, &turn, &prepared.exposed, "tool_search", json!({"query":"search","family":"wiki"}));
    let entries = json_of(search().await.expect("match"));
    assert_eq!(entries.at("results")[0].at("name"), "wiki_search");
    assert_eq!(entries.at("results")[0]["definition"].is_object(), bk_base::experiments::enabled("rich-search"));
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("wiki"), json!("off")]).await.expect("revoke");
    assert_eq!(hint(), None);
    let entries = json_of(search().await.expect("empty"));
    assert_eq!(entries.at("results"), &json!([]));
    assert_eq!(entries.at("family_total"), 0);
}

#[tokio::test]
async fn recovery_is_specific_to_a_transient_read_and_never_resubmits_an_uncertain_write() {
    if !bk_base::experiments::enabled("operations") {
        return;
    }
    use bk_core::operations::State;
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("wiki"), json!("deferred")]).await.expect("defer");
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    let run = |args| run_tool(&world, &turn, &prepared.exposed, "tool_call", args);
    let batch = json_of(
        run(json!({"calls":[
            {"name":"wiki_read","args":{"as":"covered"}},
            {"name":"wiki_search","args":{"as":"last","transient":1}},
            {"name":"wiki_search","args":{"as":"permanent","fail":"temporary timeout"}},
            {"name":"wiki_read","args":{"as":"throttled","transient":10}},
            {"name":"mail_send","args":{"as":"send","transient":1}}
        ]}))
        .await
        .unwrap(),
    );
    assert_eq!(batch["results"].as_array().unwrap().iter().map(|v| v["ok"] == true).collect::<Vec<_>>(), [true, true, false, false, false]);
    let repeat = run(json!({"name":"mail_send","args":{"transient":1,"as":"send"}})).await;
    assert!(repeat.unwrap_err().contains("already have taken effect"));
    let calls = world.log.calls.lock().clone();
    let count = |name: &str| calls.iter().filter(|entry| **entry == format!("start {name}")).count();
    assert_eq!([count("covered"), count("last"), count("permanent"), count("throttled"), count("send")], [1, 2, 1, 3, 1]);
    let records = turn.instructions().operations.records();
    assert_eq!(records[0].state, State::Partial);
    assert_eq!(records.iter().filter(|r| r.parent == Some(0)).count(), 5);
    assert!(records.iter().any(|r| r.state == State::Complete && r.attempts == 2));
    assert!(records.iter().any(|r| r.state == State::Transient && r.attempts == 3));
    assert!(records.iter().any(|r| r.state == State::UnknownEffect && r.attempts == 1));
}

#[tokio::test]
async fn a_direct_read_rechecks_a_revoked_grant_before_retrying() {
    if !bk_base::experiments::enabled("operations") {
        return;
    }
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    let prepared = prepare(&world, &turn);
    let work = run_tool(&world, &turn, &prepared.exposed, "memory_read", json!({"transient":2}));
    let revoke = async {
        while world.log.calls.lock().is_empty() {
            tokio::task::yield_now().await;
        }
        call(&world, "setBotToolPolicy", vec![json!("pip"), json!("memory"), json!("off")]).await.unwrap()
    };
    let (answer, _) = tokio::join!(work, revoke);
    assert!(answer.unwrap_err().contains("turned off"));
    assert_eq!(world.log.calls.lock().len(), 2);
}

#[tokio::test]
async fn stop_or_a_correction_cancels_backoff_and_never_opens_a_new_call() {
    if !bk_base::experiments::enabled("operations") {
        return;
    }
    for stop in [false, true] {
        let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
        let turn = turn_of(&world, "r1");
        let prepared = prepare(&world, &turn);
        let work = run_tool(&world, &turn, &prepared.exposed, "memory_read", json!({"transient":2}));
        let interrupt = async {
            while world.log.calls.lock().len() < 2 {
                tokio::task::yield_now().await;
            }
            if stop {
                turn.cancel.cancel();
            } else {
                let instructions = turn.instructions();
                let _order = instructions.order.lock().await;
                instructions.advance();
            }
        };
        let (answer, ()) = tokio::join!(work, interrupt);
        assert!(answer.is_err());
        assert_eq!(world.log.calls.lock().len(), 2);
    }
}

#[tokio::test]
async fn only_unambiguous_noninteractive_reads_are_advertised_for_scheduling() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let policy = world.ws.policy();
    let read = Tool::new("board_list", "List rows", json!({}), |_| async { Ok(Answer::Json(Value::Null)) }).family("board").reads();
    assert!(policy.independent_read(&read));
    for alone in [
        read.clone().asks(),
        read.clone().writes(),
        read.clone().about("annotations", json!({"destructiveHint":true})),
        read.clone().about("sourceMeta", json!({"readOnly":false})),
        read.clone().about("interactionScope", "connector"),
        read.clone().about("mcpServer", "external"),
        read.clone().about("annotations", json!({"readOnlyHint":true})).about("sourceMeta", json!({"readOnly":false})),
        read.clone().about("family", "mcp:mail").about("annotations", json!({"readOnlyHint":true})),
        read.clone().preparing(|_| async { unreachable!() }),
    ] {
        assert!(!policy.independent_read(&alone));
    }
    for name in ["tool_call", "execute", "update_plan", "service__COMPOSIO_MULTI_EXECUTE_TOOL", "ask_person"] {
        let mut alone = read.clone();
        alone.name = name.into();
        assert!(!policy.independent_read(&alone), "{name}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn optional_project_catalog_keeps_questions_direct_and_serves_the_original_schema_on_demand() {
    let world = world(vec![chat(json!({}))], vec![run_of(json!({}))]);
    let turn = turn_of(&world, "r1");
    turn.state().more.put("route", json!({"runner":"botkins", "hosted":true, "coding":true, "choice":{"provider":"codex"}}));
    let mut tools = candidates(&world, &turn);
    let schema = json!({"type":"object","properties":{"task":{"type":"string","description":"Use the full request."}},"required":["task"]});
    let extra = ["subagent_run", "react", "emote"];
    for name in ["ask_person", "memory_search"].into_iter().chain(extra) {
        let family = bk_tools::families::family_for_tool(Some(name), None, None);
        tools.push(Tool::new(name, name, schema.clone(), |used| async move { Ok(Answer::Json(used.args)) }).about("family", family));
    }
    let list = |tools, loading| world.ws.policy().prepare(&world.ws, &turn, "pip", tools, &ServersReady::default(), loading);
    let prepared = list(tools.clone(), None);
    let trial = bk_base::experiments::enabled("project-tools");
    for name in ["ask_person", "memory_read", "memory_search"] {
        assert!(names(&prepared.exposed).contains(&name), "{name}");
    }
    for name in extra.into_iter().chain(["memory_save"]) {
        assert_eq!(names(&prepared.exposed).contains(&name), !trial, "{name}");
        assert_eq!(prepared.deferred_line.contains(name), trial, "{name}");
    }
    tools.reverse();
    let again = list(tools.clone(), None);
    assert_eq!(names(&prepared.exposed), names(&again.exposed));
    assert_eq!(prepared.deferred_line, again.deferred_line);
    let mut loading = bk_core::Loading::default();
    loading.kept.put("memory_save", "always");
    assert!(names(&list(tools.clone(), Some(&loading)).always).contains(&"memory_save"));
    let mut servers = ServersReady::default();
    servers.tools.push(tools.iter().find(|t| t.name == "memory_save").unwrap().clone());
    let served = world.ws.policy().prepare(&world.ws, &turn, "pip", tools.clone(), &servers, None);
    assert!(names(&served.exposed).contains(&"memory_save"));
    call(&world, "setBotToolPolicy", vec![json!("pip"), json!("memory_save"), json!("always")]).await.unwrap();
    assert!(names(&list(tools.clone(), None).always).contains(&"memory_save"));
    if trial {
        let get = json!({"name":"subagent_run"});
        let got = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_get", get.clone()).await.unwrap());
        assert_eq!(got["parameters"], schema);
        let args = json!({"name":"subagent_run", "args":{"task":"Inspect the fixture."}});
        let answer = json_of(run_tool(&world, &turn, &prepared.exposed, "tool_call", args.clone()).await.unwrap());
        assert_eq!(answer, args["args"]);
        call(&world, "setBotToolPolicy", vec![json!("pip"), json!("subagents"), json!("off")]).await.unwrap();
        assert!(run_tool(&world, &turn, &prepared.exposed, "tool_call", args).await.is_err());
        assert!(run_tool(&world, &turn, &prepared.exposed, "tool_get", get).await.is_err());
        assert!(!list(tools, None).deferred_line.contains("subagent_run"));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn optional_project_catalog_keeps_other_modes_and_automation_unchanged() {
    for (fields, coding, code_mode, unattended) in [
        (json!({}), false, false, false),
        (json!({}), true, true, false),
        (json!({}), true, false, true),
        (json!({"scheduleId":"s"}), true, false, false),
        (json!({"taskId":"t"}), true, false, false),
        (json!({"planTurn":{"id":"review"}}), true, false, false),
    ] {
        let world = world(vec![chat(json!({}))], vec![run_of(fields)]);
        let turn = turn_of(&world, "r1");
        world.ws.write().settings_mut().put("codeMode", code_mode);
        turn.state().more.put("unattended", unattended);
        turn.state().more.put("route", json!({"runner":"botkins","coding":coding,"choice":{"provider":"codex"}}));
        let previous = prepare(&world, &turn);
        turn.state().more.put("route", json!({"runner":"botkins","hosted":true,"coding":coding,"choice":{"provider":"codex"}}));
        let retained = prepare(&world, &turn);
        assert_eq!(names(&previous.exposed), names(&retained.exposed));
        assert_eq!(previous.deferred_line, retained.deferred_line);
    }
}
