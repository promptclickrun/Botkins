//! The cards as the host wires them: what `install` registers, the tools a turn is given and what they do, who may
//! use which call, and the artifact calls on a real workspace with temporary folders.

use std::sync::Arc;

use bk_base::{Json, Result, Value, json};
use bk_cards::install;
use bk_core::{Answer, Args, Begin, Call, Caller, Device, Headless, Opening, Registry, Tool, Turn, Use, Workspace};
use bk_state::{Bot, Chat, Run};
use tokio_util::sync::CancellationToken;

struct Setup {
    ws: Arc<Workspace>,
    registry: Registry,
    _dir: tempfile::TempDir,
}

fn setup() -> Setup {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "bot-alfie".into(), name: "Alfie".into(), ..Bot::default() });
        state.push_chat(Chat { id: "chat-main".into(), bot_id: "bot-alfie".into(), title: Some("Alfie".into()), time: 1, main: Some(true), ..Chat::default() });
        state.add_run(Run { id: "run-1".into(), chat_id: "chat-main".into(), status: "Working".into(), ..Run::default() });
    }
    let mut registry = Registry::default();
    install(&ws, &mut registry).expect("the cards install");
    Setup { ws, registry, _dir: dir }
}

fn call(setup: &Setup, method: &str, args: Vec<Value>, caller: Caller) -> Result<Value> {
    let call = Call { ws: setup.ws.clone(), method: method.into(), args: Args(args), caller, cancel: CancellationToken::new() };
    let work = setup.registry.dispatch(call).unwrap_or_else(|| panic!("{method} is registered"));
    tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime").block_on(work)
}

fn device(person: &str, kind: &str) -> Caller {
    Caller { person: person.into(), device: Some(Device { id: "device-1".into(), kind: kind.into() }) }
}

fn turn(setup: &Setup) -> Arc<Turn> {
    Turn::new(&setup.ws, Begin { chat_id: "chat-main".into(), run_id: "run-1".into(), bot_id: "bot-alfie".into(), ..Begin::default() })
}

fn tools_of(setup: &Setup, turn: &Arc<Turn>) -> Vec<Tool> {
    setup.registry.tool_sources().iter().flat_map(|source| source.tools(&setup.ws, turn)).collect()
}

fn use_tool(setup: &Setup, turn: &Arc<Turn>, tool: &Tool, args: Value) -> Result<Answer> {
    let used = Use { ws: setup.ws.clone(), turn: turn.clone(), call_id: "call-1".into(), args, cancel: CancellationToken::new() };
    tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime").block_on(tool.run(used))
}

fn text_of(answer: &Answer) -> String {
    match answer {
        Answer::Text(text) => text.clone(),
        Answer::Json(value) => value.to_string(),
        Answer::Whole(value) => value.to_string(),
    }
}

#[test]
fn install_registers_every_call_and_show() {
    let setup = setup();
    for method in [
        "chat.cardAction",
        "chat.a2uiAction",
        "chat.a2uiFunction",
        "chat.a2uiPatchData",
        "frameAnswer",
        "frameOpenLink",
        "openLink",
        "frames.page",
        "frames.chatFor",
        "sidePane",
        "artifacts.list",
        "artifacts.read",
        "artifacts.saveMarkdown",
        "artifacts.resolve",
        "artifacts.thumbnail",
        "inspectChatPaths",
        "openChatPath",
        "thumbnailChatPath",
        "previewChatPath",
        "linkPreview",
    ] {
        assert!(setup.registry.has(method), "{method} is registered");
    }
    assert!(setup.registry.shown().iter().any(|shown| shown.name == "artifacts"));
}

#[test]
fn a_turn_is_given_the_card_and_app_tools() {
    let setup = setup();
    let names: Vec<String> = tools_of(&setup, &turn(&setup)).into_iter().map(|tool| tool.name).collect();
    for name in ["render_ui", "a2ui_respond", "show_app", "update_app"] {
        assert!(names.iter().any(|have| have == name), "{name} is among {names:?}");
    }
}

#[test]
fn a_panel_refresh_has_no_card_tools() {
    let setup = setup();
    setup.ws.write().run_mut("run-1").expect("the run").panel_id = Some("panel-1".into());
    assert!(tools_of(&setup, &turn(&setup)).is_empty());
}

fn render_card(id: &str) -> Value {
    json!({
        "version": "1.0",
        "createSurface": {
            "surfaceId": id,
            "sendDataModel": true,
            "components": [
                {"id": "root", "component": "Column", "children": ["t"]},
                {"id": "t", "component": "Text", "text": "Hello"},
            ],
            "dataModel": {},
        },
    })
}

#[test]
fn render_ui_shows_a_card_in_the_run_and_refuses_a_turn_that_stopped() {
    let setup = setup();
    let turn = turn(&setup);
    assert!(setup.ws.active.begin(&mut setup.ws.write(), &turn));
    let tools = tools_of(&setup, &turn);
    let render = tools.iter().find(|tool| tool.name == "render_ui").expect("render_ui");
    let both = use_tool(&setup, &turn, render, json!({"messages": [], "recipe": "x"})).expect_err("both");
    assert_eq!(both.message(), "render_ui accepts either \"messages\" or \"recipe\" (never both).");
    let neither = use_tool(&setup, &turn, render, json!({})).expect_err("neither");
    assert_eq!(neither.message(), "render_ui requires either \"messages\" or \"recipe\" + \"dataModel\".");
    let recipe = use_tool(&setup, &turn, render, json!({"recipe": "x", "dataModel": {}})).expect_err("no recipes here");
    assert_eq!(recipe.message(), "Recipe Library is unavailable in this turn.");

    let shown = use_tool(&setup, &turn, render, json!({"messages": [render_card("hello")]})).expect("the card is shown");
    assert!(text_of(&shown).contains("hello"), "{}", text_of(&shown));
    let state = setup.ws.read();
    let surfaces = state.run("run-1").expect("the run").extra.get("a2uiSurfaces").cloned().unwrap_or(Value::Null);
    assert_eq!(surfaces.as_array().map(Vec::len), Some(1), "{surfaces}");
    drop(state);

    assert!(setup.ws.active.end(&mut setup.ws.write(), &turn));
    let stopped = use_tool(&setup, &turn, render, json!({"messages": [render_card("again")]})).expect_err("stopped");
    assert_eq!(stopped.message(), "This turn is no longer active");
}

#[test]
fn the_guide_in_the_tool_text_is_the_one_the_javascript_wrote() {
    let setup = setup();
    let turn = turn(&setup);
    let tools = tools_of(&setup, &turn);
    let dump: Value = serde_json::from_str(include_str!("../data/a2ui-tools.json")).expect("the dump");
    for name in ["render_ui", "a2ui_respond"] {
        let tool = tools.iter().find(|tool| tool.name == name).expect(name);
        assert_eq!(Value::from(tool.description.as_str()), *dump.at(name).at("description"), "{name}");
        assert_eq!(&tool.parameters, dump.at(name).at("parameters"), "{name}");
    }
}

#[test]
fn only_the_owner_uses_some_calls() {
    let setup = setup();
    let member = device("member-1", "phone");
    let refused = call(&setup, "chat.cardAction", vec![json!("chat-main"), json!("s"), json!("a2ui"), json!({})], member.clone()).expect_err("a member");
    assert_eq!(refused.message(), "Only the owner can use this card action.");

    let wallet = json!({"name": "payment_wallet", "surfaceId": "s"});
    let phone = call(&setup, "chat.a2uiAction", vec![json!("chat-main"), wallet.clone()], member.clone()).expect_err("a member");
    assert_eq!(phone.message(), "Only the owner can review Wallet purchases from a phone or computer.");
    // The owner's own phone is let through to the card itself, which has no such surface.
    let owner = call(&setup, "chat.a2uiAction", vec![json!("chat-main"), wallet.clone()], device("owner", "phone")).expect_err("no such card");
    assert_ne!(owner.message(), "Only the owner can review Wallet purchases from a phone or computer.");
    let browser = call(&setup, "chat.a2uiAction", vec![json!("chat-main"), wallet], device("owner", "browser")).expect_err("a browser");
    assert_eq!(browser.message(), "Only the owner can review Wallet purchases from a phone or computer.");

    let save = call(&setup, "artifacts.saveMarkdown", vec![json!("x")], member).expect_err("a member");
    assert_eq!(save.message(), "Only the owner can save Markdown from a phone or computer.");
    let save = call(&setup, "artifacts.saveMarkdown", vec![json!("x")], device("owner", "gadget")).expect_err("a gadget");
    assert_eq!(save.message(), "Only the owner can save Markdown from a phone or computer.");
}

#[test]
fn a_link_that_is_not_a_web_page_is_not_opened() {
    let setup = setup();
    let error = call(&setup, "openLink", vec![json!("file:///etc/hosts")], Caller::local()).expect_err("a file link");
    assert_eq!(error.message(), "Unsupported link");
    let error = call(&setup, "openLink", vec![json!("not a link")], Caller::local()).expect_err("no link");
    assert_eq!(error.message(), "Invalid URL");
}

#[test]
fn a_view_answer_must_say_something_and_never_be_a_command() {
    let setup = setup();
    let empty = call(&setup, "frameAnswer", vec![json!("frame-1"), json!("   ")], Caller::local()).expect_err("empty");
    assert_eq!(empty.message(), "Send a non-empty answer.");
    let command = call(&setup, "frameAnswer", vec![json!("frame-1"), json!("  /clear")], Caller::local()).expect_err("a command");
    assert_eq!(command.message(), "An answer can't start with a slash command.");
}

#[test]
fn chat_paths_are_checked_twenty_at_a_time() {
    let setup = setup();
    let many: Vec<Value> = (0..21).map(|n| json!(format!("/nowhere/{n}"))).collect();
    let error = call(&setup, "inspectChatPaths", vec![Value::Array(many)], Caller::local()).expect_err("too many");
    assert_eq!(error.message(), "Check up to 20 paths.");
    let some = call(&setup, "inspectChatPaths", vec![json!(["/nowhere/at/all", 3])], Caller::local()).expect("two answers");
    assert_eq!(some, json!([null, null]));
}

#[test]
fn artifacts_list_what_a_bot_wrote_in_its_folder() {
    let setup = setup();
    let unfiltered = call(&setup, "artifacts.list", vec![json!({})], Caller::local()).expect_err("no bot named");
    assert_eq!(unfiltered.message(), "Choose a bot and a valid filter.");
    let listed = call(&setup, "artifacts.list", vec![json!({"botId": "bot-alfie"})], Caller::local()).expect("a list");
    assert!(listed.is_object(), "{listed}");
    let missing = call(&setup, "artifacts.read", vec![json!("no-such-artifact")], Caller::local());
    assert!(missing.is_err(), "{missing:?}");
}

#[test]
fn a_local_display_can_fill_an_omitted_catalog_before_any_side_effect() {
    let setup = setup();
    let turn = turn(&setup);
    assert!(setup.ws.active.begin(&mut setup.ws.write(), &turn));
    let tools = tools_of(&setup, &turn);
    let render = tools.iter().find(|tool| tool.name == "render_ui").unwrap();
    let request = |args: Value| use_tool(&setup, &turn, render, args);
    let mut frame = render_card("weather");
    frame["createSurface"].as_object_mut().unwrap().remove("sendDataModel");
    frame["createSurface"]["components"] = json!([
        {"id":"root","component":"Column","children":["toggle"]},
        {"id":"toggle","component":"Collapsible","label":"Show low","child":"item"},
        {"id":"item","component":"Text","text":"Low 2°C"}
    ]);
    let mut explicit = frame.clone();
    explicit["createSurface"]["catalogId"] = bk_a2ui::consts::A2UI_BASIC_CATALOG_ID.into();
    assert!(request(json!({"messages":[explicit]})).is_err());
    let mut invalid = frame.clone();
    invalid["createSurface"]["components"][1]["variant"] = "unsupported".into();
    assert!(request(json!({"messages":[invalid]})).is_err());
    let mut remote = frame.clone();
    remote["createSurface"]["components"][2] = json!({"id":"item","component":"Button","labelTemplate":"Save","action":{"event":{"name":"save"}}});
    assert!(request(json!({"messages":[remote]})).is_err());
    let attempt = request(json!({"messages":[frame]}));
    if !bk_base::experiments::enabled("card-catalog") {
        assert!(attempt.is_err());
        return;
    }
    attempt.expect("an explicit local expansion can be rendered");
    let state = setup.ws.read();
    let shown = &state.run("run-1").unwrap().extra["a2uiSurfaces"];
    assert_eq!(shown.as_array().map(Vec::len), Some(1));
    assert_eq!(shown[0]["surfaceId"], "weather");
    assert_eq!(shown[0]["catalogId"], bk_a2ui::consts::A2UI_BOTKINS_CATALOG_ID);
}
