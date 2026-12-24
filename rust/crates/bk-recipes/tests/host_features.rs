//! The recipes and the widgets as the host meets them: what they register, the `recipe_library` tool in
//! a live turn, the call that saves a widget, and a design that waits for its place.

mod common;

use std::sync::Arc;

use bk_base::{Json, Result, Value};
use bk_core::{Answer, Args, Begin, Call, Caller, Headless, Opening, Registry, Tool, Turn, Use, Workspace};
use bk_recipes::{
    feature::install,
    widget::{
        home::{self, Plain},
        review::{Refused, review_widget},
    },
    workflow::RecipeWorkflows,
};
use bk_routines::{outside::Alone, routines::Routines};
use bk_state::{Bot, Chat, Run};
use serde_json::json;
use tokio_util::sync::CancellationToken;

struct NoFlows;

impl RecipeWorkflows for NoFlows {}

struct Setup {
    ws: Arc<Workspace>,
    registry: Registry,
    home: Arc<home::HomeWidgets>,
    _routines: Arc<Routines>,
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
    install(&ws, &mut registry, Arc::new(NoFlows)).expect("the recipes install");
    let home = home::install(&ws, &mut registry, Arc::new(Plain));
    let routines = Routines::new(Arc::new(Alone));
    home.attach(routines.clone());
    Setup { ws, registry, home, _routines: routines, _dir: dir }
}

fn turn(setup: &Setup) -> Arc<Turn> {
    let turn = Turn::new(&setup.ws, Begin { chat_id: "chat-main".into(), run_id: "run-1".into(), bot_id: "bot-alfie".into(), ..Begin::default() });
    setup.ws.active.begin(&mut setup.ws.write(), &turn);
    turn
}

fn tools_of(setup: &Setup, turn: &Arc<Turn>) -> Vec<Tool> {
    setup.registry.tool_sources().iter().flat_map(|source| source.tools(&setup.ws, turn)).collect()
}

async fn use_tool(setup: &Setup, turn: &Arc<Turn>, tool: &Tool, args: Value) -> Result<Answer> {
    tool.run(Use { ws: setup.ws.clone(), turn: turn.clone(), call_id: "call-1".into(), args, cancel: CancellationToken::new() }).await
}

fn text_of(answer: &Answer) -> String {
    match answer {
        Answer::Text(text) => text.clone(),
        Answer::Json(value) | Answer::Whole(value) => value.to_string(),
    }
}

#[test]
fn every_call_is_registered() {
    let setup = setup();
    for method in [
        "market.recipeList",
        "market.recipePreview",
        "market.recipeInstall",
        "market.recipeUninstall",
        "market.recipeDraftPreview",
        "market.recipeDraftInstall",
        "market.recipeDraftExport",
        "chat.confirmRecipeWorkflow",
        "chat.saveWidget",
    ] {
        assert!(setup.registry.has(method), "{method} is registered");
    }
}

#[tokio::test]
async fn the_library_tool_lists_gets_and_refuses() {
    let setup = setup();
    let turn = turn(&setup);
    let tools = tools_of(&setup, &turn);
    let tool = tools.iter().find(|tool| tool.name == "recipe_library").expect("the library tool");
    let listed: Value = serde_json::from_str(&text_of(&use_tool(&setup, &turn, tool, json!({ "op": "list" })).await.expect("a list"))).expect("JSON");
    assert!(listed.whole("count").is_some_and(|count| count > 0), "the built-in recipes are listed");
    let first = listed.list("recipes")[0].text("id").expect("an id").to_owned();
    let got: Value =
        serde_json::from_str(&text_of(&use_tool(&setup, &turn, tool, json!({ "op": "get", "id": first })).await.expect("a recipe"))).expect("JSON");
    assert_eq!(got.at("recipe").text("id"), Some(first.as_str()));
    let missing = use_tool(&setup, &turn, tool, json!({ "op": "get", "id": "nobody/nothing" })).await.expect_err("no such recipe");
    assert_eq!(missing.message(), "Recipe \"nobody/nothing\" not found.");
    let empty = use_tool(&setup, &turn, tool, json!({ "op": "get" })).await.expect_err("an id is needed");
    assert_eq!(empty.message(), "recipe_library op \"get\" requires a non-empty \"id\".");
    let unknown = use_tool(&setup, &turn, tool, json!({ "op": "bake" })).await.expect_err("no such op");
    assert_eq!(unknown.message(), "Unknown recipe_library op \"bake\". Expected list, get, design, import, save or publish.");
}

#[tokio::test]
async fn the_library_tool_refuses_a_turn_that_is_over() {
    let setup = setup();
    let turn = turn(&setup);
    let tools = tools_of(&setup, &turn);
    let tool = tools.iter().find(|tool| tool.name == "recipe_library").expect("the library tool");
    turn.cancel.cancel();
    turn.state().stopped = true;
    let refused = use_tool(&setup, &turn, tool, json!({ "op": "list" })).await.expect_err("a stopped turn");
    assert_eq!(refused.message(), "This turn is no longer active");
}

#[tokio::test]
async fn a_widget_is_saved_through_its_call_and_only_by_the_owner() {
    let setup = setup();
    let widget = json!({
        "id": "w1", "chatId": "chat-main", "title": "Steps", "size": "small", "style": "ink", "showNotes": true, "showJoin": false, "everyMinutes": 0, "revision": 0,
        "kind": "metric", "items": [{ "label": "Steps", "value": 10 }], "updatedAt": 1,
    });
    {
        let mut state = setup.ws.write();
        let run = state.run_mut("run-1").expect("a run");
        run.extra.insert("cards".into(), json!([{ "id": "w1", "replies": [], "widget": widget, "title": "Steps", "blocks": [] }]));
    }
    let request = json!({ "title": "Steps", "size": "small", "style": "ink", "showNotes": true, "showJoin": false, "everyMinutes": 0, "revision": 0 });
    let call = |args: Vec<Value>| Call {
        ws: setup.ws.clone(),
        method: "chat.saveWidget".into(),
        args: Args(args),
        caller: Caller { person: "owner".into(), device: None },
        cancel: CancellationToken::new(),
    };
    let member = setup
        .registry
        .dispatch(call(vec![json!("chat-main"), json!("w1"), request.clone(), json!("member-1")]))
        .expect("registered")
        .await
        .expect_err("a member");
    assert_eq!(member.message(), "Save a widget in your own private chat.");
    let saved = setup.registry.dispatch(call(vec![json!("chat-main"), json!("w1"), request])).expect("registered").await.expect("saved");
    assert_eq!(saved, json!({ "id": "w1", "title": "Steps" }));
    let views = bk_routines::outside::Widgets::views(&*setup.home, &setup.ws.read());
    assert_eq!(views.as_array().map(Vec::len), Some(1), "the saved widget is shown");
    assert!(views[0].number("revision").is_some_and(|revision| revision > 0.0));
}

fn layout() -> Value {
    let face = json!({ "type": "VStack", "padding": 12, "children": [{ "type": "Text", "text": "{{label}}" }] });
    json!({ "small": face, "medium": face, "large": face })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_review_draws_three_sheets_and_the_queue_is_bounded() {
    let scrub = |text: &str| text.to_owned();
    let data = json!({ "label": "Steps" });
    let reviewed = review_widget(&scrub, &layout(), &data, true).await.expect("a good design");
    assert_eq!(reviewed.images.len(), 3, "one sheet for each appearance");
    let bad = json!({ "small": { "type": "VStack", "padding": 12, "background": "#808080", "children": [{ "type": "Text", "text": "Low", "foreground": "#777777" }] }, "medium": { "type": "VStack", "children": [{ "type": "Text", "text": "x" }] }, "large": { "type": "VStack", "children": [{ "type": "Text", "text": "x" }] } });
    match review_widget(&scrub, &bad, &json!({}), true).await {
        Err(Refused::Proof(proof)) => assert_eq!(proof.content().len(), 4, "the reason, and a sheet for each appearance"),
        other => panic!("expected a refusal with pictures, got {other:?}"),
    }
    // Two draw at once and sixteen wait: the rest are told to try again.
    let design = layout();
    let attempts = (0..30).map(|_| review_widget(&scrub, &design, &data, false));
    let results = futures_util_join(attempts).await;
    let refused =
        results.iter().filter(|result| result.as_ref().is_err_and(|refused| refused.message().starts_with("Several widget drawings are in progress"))).count();
    assert_eq!(refused, 12, "30 asked, 2 drawing and 16 waiting");
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 18);
}

/// Polls every future in order until all are done.
async fn futures_util_join<F: std::future::Future>(futures: impl IntoIterator<Item = F>) -> Vec<F::Output> {
    let handles: Vec<_> = futures.into_iter().map(Box::pin).collect();
    let mut pending: Vec<_> = handles.into_iter().map(|future| (future, None)).collect();
    std::future::poll_fn(|cx| {
        let mut all = true;
        for (future, done) in pending.iter_mut() {
            if done.is_none() {
                match future.as_mut().poll(cx) {
                    std::task::Poll::Ready(value) => *done = Some(value),
                    std::task::Poll::Pending => all = false,
                }
            }
        }
        if all { std::task::Poll::Ready(()) } else { std::task::Poll::Pending }
    })
    .await;
    pending.into_iter().filter_map(|(_, done)| done).collect()
}

/// A saved widget that refreshes every hour, its routine, and the run of one refresh.
fn refreshing(setup: &Setup) -> Arc<Turn> {
    let widget = json!({
        "id": "w1", "chatId": "chat-main", "title": "Steps", "size": "small", "style": "ink", "showNotes": true, "showJoin": false, "everyMinutes": 60, "revision": 7,
        "kind": "metric", "items": [{ "label": "Steps", "value": 10 }], "updatedAt": 1, "source": "Health", "readTool": "mcp__health__steps", "refresh": "Read the steps",
    });
    let mut state = setup.ws.write();
    state
        .run_mut("run-1")
        .expect("a run")
        .extra
        .insert("cards".into(), json!([{ "id": "w1", "replies": [], "widget": widget, "title": "Steps", "blocks": [] }]));
    let routine: Chat = serde_json::from_value(json!({
        "id": "routine", "botId": "bot-alfie", "title": "Routine · Widget: Steps", "time": 1, "messages": [],
        "schedules": [{ "id": 1, "routine": true, "enabled": true, "widgetId": "w1", "name": "Widget: Steps", "prompt": "Refresh" }],
    }))
    .expect("a chat");
    state.push_chat(routine);
    let run: Run = serde_json::from_value(
        json!({ "id": "run-2", "chatId": "routine", "status": "Working", "time": 1, "widgetId": "w1", "widgetRevision": 7, "scheduleId": 1 }),
    )
    .expect("a run");
    state.add_run(run);
    let turn = Turn::new(&setup.ws, Begin { chat_id: "routine".into(), run_id: "run-2".into(), bot_id: "bot-alfie".into(), ..Begin::default() });
    setup.ws.active.begin(&mut state, &turn);
    turn
}

fn read_tool(answer: Answer, read_only: bool) -> Tool {
    let tool = Tool::new("health__steps", "Today's steps.", json!({ "type": "object", "properties": {} }), move |_used: Use| {
        let answer = answer.clone();
        async move { Ok(answer) }
    });
    if read_only { tool.reads() } else { tool }
}

#[tokio::test]
async fn a_refresh_turn_may_publish_only_after_a_read_that_returned_data() {
    let setup = setup();
    let turn = refreshing(&setup);
    let publish = bk_routines::outside::Widgets::tools(&*setup.home, &setup.ws, &turn);
    assert_eq!(publish.len(), 1, "a refresh turn has the tool that publishes");
    let given = |answer: Answer, read_only: bool| setup.home.refresh_tools(&setup.ws, &turn, &[read_tool(answer, read_only), publish[0].clone()]);

    let refused = given(Answer::Json(json!({ "steps": 5 })), false).err().expect("a tool that is not known to only read");
    assert_eq!(refused.message(), "This widget needs a connected read-only tool with Background Sync enabled.");
    let refused = setup.home.refresh_tools(&setup.ws, &turn, &[publish[0].clone()]).err().expect("no read tool");
    assert_eq!(refused.message(), "This widget needs a connected read-only tool with Background Sync enabled.");

    // Publishing before any read is refused.
    let items = json!({ "items": [{ "label": "Steps", "value": 99 }] });
    let early = use_tool(&setup, &turn, &publish[0], items.clone()).await.expect_err("nothing was read");
    assert_eq!(early.message(), "Read the source first and publish once per active refresh.");

    // A read that failed or said nothing does not count.
    for failed in [
        Answer::Whole(json!({ "isError": true, "content": [{ "type": "text", "text": "nope" }] })),
        Answer::Text("null".into()),
        Answer::Text("Done.".into()),
        Answer::Json(json!({ "success": false })),
        Answer::Text(String::new()),
    ] {
        let tools = given(failed, true).expect("the read tool is offered");
        let error = use_tool(&setup, &turn, &tools[0], json!({})).await.expect_err("a read without data");
        assert_eq!(error.message(), "The widget source did not return data.");
        assert!(use_tool(&setup, &turn, &publish[0], items.clone()).await.is_err(), "still nothing read");
    }

    // A read that returned data does.
    let tools = given(Answer::Whole(json!({ "content": [{ "type": "text", "text": "{\"steps\": 5}" }] })), true).expect("offered");
    use_tool(&setup, &turn, &tools[0], json!({})).await.expect("read");
    let done = use_tool(&setup, &turn, &publish[0], items.clone()).await.expect("published");
    assert_eq!(text_of(&done), "{\"updated\":true}");
    let again = use_tool(&setup, &turn, &publish[0], items).await.expect_err("once per refresh");
    assert_eq!(again.message(), "Read the source first and publish once per active refresh.");
    let state = setup.ws.read();
    let widget = setup.home.widget(&state, "w1").expect("the widget");
    assert_eq!(widget.at("items"), &json!([{ "label": "Steps", "value": 99 }]));
    assert_eq!(widget.at("stale"), &json!(false));
    assert!(state.run("run-2").is_some_and(|run| run.extra.truthy("widgetUpdated")));
}

#[tokio::test]
async fn a_refresh_that_ends_without_publishing_leaves_the_widget_stale() {
    let setup = setup();
    let turn = refreshing(&setup);
    setup.ws.tell(bk_core::Event::Turn { chat: "routine".into(), run: turn.run_id.clone() });
    let state = setup.ws.read();
    assert_eq!(setup.home.widget(&state, "w1").map(|widget| widget.at("stale").clone()), Some(json!(true)));
}

#[tokio::test]
async fn a_refresh_that_published_is_not_stale_and_an_old_one_never_marks_a_newer_widget() {
    let setup = setup();
    let turn = refreshing(&setup);
    setup.ws.write().run_mut("run-2").expect("a run").extra.insert("widgetUpdated".into(), json!(true));
    setup.ws.tell(bk_core::Event::Turn { chat: "routine".into(), run: turn.run_id.clone() });
    assert_eq!(setup.home.widget(&setup.ws.read(), "w1").map(|widget| widget.at("stale").clone()), Some(json!(null)));
    setup.ws.write().run_mut("run-2").expect("a run").extra.insert("widgetUpdated".into(), json!(false));
    setup.ws.write().run_mut("run-2").expect("a run").extra.insert("widgetRevision".into(), json!(6));
    setup.ws.tell(bk_core::Event::Turn { chat: "routine".into(), run: turn.run_id.clone() });
    assert_eq!(setup.home.widget(&setup.ws.read(), "w1").map(|widget| widget.at("stale").clone()), Some(json!(null)));
}

#[tokio::test]
async fn the_marketplace_names_this_computer_as_a_paired_phone_does() {
    let setup = setup();
    let recipes = install(&setup.ws, &mut Registry::default(), Arc::new(NoFlows)).expect("the recipes install");
    // Until the Link has said, the data folder stands for it.
    assert_eq!(recipes.market().host_id(), setup.ws.dir().to_string_lossy());
    recipes.names_computer(|| "server-1".into());
    assert_eq!(recipes.market().host_id(), "server-1");
}
