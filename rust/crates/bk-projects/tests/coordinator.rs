//! A project's coordinator, its Brief, its thread status and its tools (desktop/test/project-coordinator.test.mjs).

mod common;

use bk_base::{Json, JsonMut, Value, json};
use bk_core::ToolSource;
use common::World;

async fn project_with(world: &World) -> (String, String) {
    let id = world.call("createProject", vec![json!({ "name": "Launch" })]).await.unwrap().as_str().unwrap().to_owned();
    let chat = world.call("projectChat", vec![id.as_str().into()]).await.unwrap().as_str().unwrap().to_owned();
    (id, chat)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_coordinator_needs_a_bot_that_can_use_the_project() {
    let world = World::new(&[("b1", "Nova"), ("b2", "Orbit")]);
    let (id, _) = project_with(&world).await;
    let set = world.call("setProjectCoordinator", vec![id.as_str().into(), json!({ "botId": "b1" })]).await.unwrap();
    assert_eq!(set, json!({ "botId": "b1" }));
    world.ws.write().settings_mut().put("access", json!({ "allBots": false }));
    let error = world.refused("setProjectCoordinator", vec![id.as_str().into(), json!({ "botId": "b2" })]).await;
    assert!(error.contains("access"), "{error}");
    let error = world.refused("setProjectCoordinator", vec![id.as_str().into(), json!({ "botId": "nobody" })]).await;
    assert!(!error.is_empty());
    world.call("setProjectCoordinator", vec![id.as_str().into(), Value::Null]).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_brief_is_kept_cut_and_cleared() {
    let world = World::new(&[("b1", "Nova")]);
    let (id, _) = project_with(&world).await;
    let empty = world.call("projectBrief", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(empty.text("text").unwrap_or_default(), "");
    let set = world.call("setProjectBrief", vec![id.as_str().into(), "  Goals: ship.\n".into()]).await.unwrap();
    assert_eq!(set.text("text"), Some("Goals: ship."));
    assert_eq!(set.text("updatedBy"), Some("person"));
    let again = world.call("projectBrief", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(again.text("text"), Some("Goals: ship."));
    let error = world.refused("setProjectBrief", vec![id.as_str().into(), "x".repeat(20_001).into()]).await;
    assert!(error.contains("20,000") || error.contains("20000"), "{error}");
    let cleared = world.call("setProjectBrief", vec![id.as_str().into(), "".into()]).await.unwrap();
    assert_eq!(cleared.text("text").unwrap_or_default(), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_coordinators_tools_are_for_the_coordinator_in_its_project_chat() {
    let world = World::new(&[("b1", "Nova"), ("b2", "Orbit")]);
    let (id, chat) = project_with(&world).await;
    world.call("setProjectCoordinator", vec![id.as_str().into(), json!({ "botId": "b1" })]).await.unwrap();
    let source = world.feature.coordinator.clone();
    let lead = world.turn(&chat, "b1", Some("go"));
    let names = world.tool_names(&*source, &lead);
    assert!(["thread_start", "brief_update", "thread_status"].iter().all(|name| names.iter().any(|have| have == name)), "{names:?}");
    let tools = source.tools(&world.ws, &lead);
    let status: Value = serde_json::from_str(&world.run_tool(&tools, &lead, "thread_status", json!({})).await.unwrap()).unwrap();
    assert!(status.is_object() || status.is_array(), "{status}");
    let updated: Value = serde_json::from_str(&world.run_tool(&tools, &lead, "brief_update", json!({ "text": "New brief" })).await.unwrap()).unwrap();
    assert_eq!(updated.at("updated"), &json!(true));
    assert_eq!(world.call("projectBrief", vec![id.as_str().into()]).await.unwrap().text("text"), Some("New brief"));
    for _ in 0..4 {
        world.run_tool(&tools, &lead, "brief_update", json!({ "text": "Again" })).await.unwrap();
    }
    let error = world.run_tool(&tools, &lead, "brief_update", json!({ "text": "Too often" })).await.unwrap_err();
    assert_eq!(error.to_string(), "Update the Brief at most 5 times per reply.");
    let error = world.run_tool(&tools, &lead, "thread_start", json!({ "bot": "Ghost", "prompt": "do it" })).await.unwrap_err();
    assert_eq!(error.to_string(), "No bot is called “Ghost”.");
    // Another bot in the project chat, and the coordinator outside it, have none of them.
    world.finish(&lead);
    let other = world.turn(&chat, "b2", Some("hi"));
    assert!(world.tool_names(&*source, &other).is_empty());
    world.finish(&other);
    let elsewhere = world.chat_of("b1");
    let loose = world.turn(&elsewhere, "b1", Some("hi"));
    assert!(world.tool_names(&*source, &loose).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_engine_asks_the_feature_for_the_role_its_wake_and_its_note() {
    use bk_core::Projects;
    let world = World::new(&[("b1", "Nova"), ("b2", "Orbit")]);
    let (id, chat) = project_with(&world).await;
    world.call("setProjectCoordinator", vec![id.as_str().into(), json!({ "botId": "b1", "thinking": "high" })]).await.unwrap();
    let state = world.ws.read();
    let project = state.doc(bk_state::Docs::Projects, &id).unwrap().clone();
    assert_eq!(world.feature.coordinator(&state, &project).as_deref(), Some("b1"));
    let (chat_row, nova, orbit) = (state.chat(&chat).unwrap().clone(), state.bot("b1").unwrap().clone(), state.bot("b2").unwrap().clone());
    assert!(world.feature.instructions(&state, &nova, &chat_row).contains("Brief"), "the coordinator is told its role");
    assert_eq!(world.feature.instructions(&state, &orbit, &chat_row), "", "another bot is not");
    assert!(!world.feature.wake_note().is_empty());
    assert!(world.feature.matches_wake(&state, &chat_row, "b1", None), "nothing unseen is all of the same origin");
    assert!(!world.feature.is_busy(&chat));
    assert!(world.feature.model_for(&state, Some(&project), "b2", None).is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_started_as_a_chat_posts_a_card_in_the_project_chat() {
    let world = World::new(&[("b1", "Nova"), ("b2", "Orbit")]);
    let (id, chat) = project_with(&world).await;
    world.call("setProjectCoordinator", vec![id.as_str().into(), json!({ "botId": "b1" })]).await.unwrap();
    let started =
        world.call("startProjectThread", vec![id.as_str().into(), json!({ "botId": "b2", "prompt": "Research competitors", "where": "chat" })]).await.unwrap();
    assert!(started.truthy("chatId") || started.truthy("id"), "{started}");
    let status = world.call("projectThreadStatus", vec![id.as_str().into()]).await.unwrap();
    assert!(status.to_string().contains("Research competitors") || status.to_string().contains("b2"), "{status}");
    let state = world.ws.read();
    assert!(state.chat(&chat).unwrap().messages.iter().any(|message| message.extra.truthy("projectCard")), "a card for the thread is in the project chat");
    drop(state);
    assert!(world.engine.sent.lock().iter().any(|sent| sent.text.contains("Research competitors")), "the bot was sent the prompt");
}
