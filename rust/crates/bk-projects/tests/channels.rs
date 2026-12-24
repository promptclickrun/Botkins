//! Channels that hold shared work: the cases of `desktop/test/channel-work.test.mjs` that this crate answers. The
//! ones about the apps' own reading of a channel are the apps', and who may call what is tested with the team.

mod common;

use std::sync::Arc;

use bk_base::{Json, JsonMut, Result, Value, json};
use bk_core::{Feature, Opening, Workspace, rules};
use bk_projects::{
    channel_work,
    others::{Conversations, Others},
    projects,
};
use bk_state::Docs;
use common::World;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// The engine's part of a channel: it edits a topic channel, and remembers who was taken out of a project's.
#[derive(Default)]
struct Rooms {
    left: Mutex<Vec<(String, Vec<String>)>>,
}

impl Conversations for Rooms {
    fn update_topic_channel(&self, ws: &Arc<Workspace>, chat: &str, bots: &Value, title: &Value, purpose: &Value) -> Result<()> {
        let mut state = ws.write();
        let held = state.chat_mut(chat).expect("the channel");
        let ids: Vec<String> = bots.as_array().expect("bots").iter().filter_map(Value::as_str).map(str::to_owned).collect();
        held.bot_id.clone_from(&ids[0]);
        held.bot_ids = Some(ids);
        held.title = title.as_str().map(str::to_owned);
        held.extra.insert("topicChannel".into(), json!({ "purpose": purpose }));
        rules::channel_synced(&mut state, chat);
        Ok(())
    }

    fn members_left(&self, _ws: &Arc<Workspace>, chat: &str, bots: &[String], _records: Vec<(Value, String)>) {
        self.left.lock().push((chat.to_owned(), bots.to_vec()));
    }
}

const BOTS: [(&str, &str); 3] = [("a", "Nova"), ("b", "Orbit"), ("c", "Pip")];

fn world() -> (World, Arc<Rooms>) {
    let rooms = Arc::new(Rooms::default());
    (World::with(&BOTS, Others { conversations: rooms.clone(), ..Others::default() }), rooms)
}

/// A topic channel with these bots, the first of them the Lead.
fn topic(world: &World, bots: &[&str], title: &str, purpose: &str) -> String {
    let mut chat = projects::new_chat(bots[0], title, bk_base::now_ms());
    chat.bot_ids = Some(bots.iter().map(|id| (*id).to_owned()).collect());
    chat.extra.insert("topicChannel".into(), json!({ "purpose": purpose }));
    let id = chat.id.clone();
    world.ws.write().add_chat(chat);
    id
}

fn project(world: &World, id: &str) -> Value {
    world.ws.read().doc(Docs::Projects, id).cloned().expect("the project")
}

async fn call(world: &World, name: &str, args: Vec<Value>) -> Value {
    world.call(name, args).await.unwrap_or_else(|error| panic!("{name}: {error}"))
}

async fn named(world: &World, name: &str) -> String {
    call(world, "createProject", vec![json!({ "name": name })]).await.as_str().expect("an id").to_owned()
}

fn view(world: &World, reference: &str) -> Value {
    channel_work::view(&world.ws.read(), reference).expect("a channel")
}

fn sorted(list: &Value) -> Vec<String> {
    let mut ids: Vec<String> = list.as_array().expect("a list").iter().filter_map(Value::as_str).map(str::to_owned).collect();
    ids.sort();
    ids
}

#[tokio::test]
async fn a_topic_channel_grows_into_a_project_once_keeps_its_conversation_and_goes_back() {
    let (world, _) = world();
    let chat = topic(&world, &["a", "b"], "Launch", "Plan the launch");
    world.ws.write().chat_mut(&chat).expect("the channel").messages.push(bk_state::Message {
        role: "user".into(),
        text: Some("Hello".into()),
        ..bk_state::Message::default()
    });
    let id = call(&world, "channelWork.grow", vec![json!(chat)]).await;
    let id = id.as_str().expect("an id");
    assert_eq!(call(&world, "channelWork.grow", vec![json!(chat)]).await, json!(id));
    assert_eq!(call(&world, "channelWork.grow", vec![json!(id)]).await, json!(id));
    assert_eq!(call(&world, "projectChat", vec![json!(id)]).await, json!(chat), "the project's conversation is the channel's");
    assert!(!world.ws.read().chats().iter().any(|held| held.extra.truthy("projectChat")));
    call(&world, "channelWork.update", vec![json!(chat), json!({ "title": "Launch day", "purpose": "Ship" })]).await;
    assert_eq!(project(&world, id).at("name"), &json!("Launch day"));
    assert_eq!(project(&world, id).at("description"), &json!("Ship"));
    call(&world, "removeProject", vec![json!(id)]).await;
    let held = world.chat(&chat);
    assert!(held.at("projectId").is_null());
    assert_eq!(held.at("topicChannel"), &json!({ "purpose": "Ship" }));
    assert_eq!(world.ws.read().chat(&chat).expect("the channel").messages.get(0).expect("the message").text.as_deref(), Some("Hello"));
    assert_eq!(view(&world, &chat).text("title"), Some("Launch day"));
}

#[tokio::test]
async fn deleting_the_conversation_keeps_what_the_channel_holds() {
    let (world, _) = world();
    let chat = topic(&world, &["a"], "Launch", "");
    call(&world, "channelWork.saveGoal", vec![json!(chat), json!({ "text": "Ship" })]).await;
    let id = channel_work::project_of(&world.ws.read(), &chat).expect("a channel").expect("a project");
    {
        let mut state = world.ws.write();
        Feature::chats_go(&*world.feature, &world.ws, &mut state, std::slice::from_ref(&chat));
        state.remove_chat(&chat);
    }
    assert_eq!(project(&world, &id).list("goals").len(), 1);
    assert!(project(&world, &id).at("channel").at("chatId").is_null());
    assert_ne!(call(&world, "projectChat", vec![json!(id)]).await, json!(chat));
}

#[tokio::test]
async fn a_data_folder_with_channels_opens_again_with_what_they_hold() {
    let (world, _) = world();
    let chat = topic(&world, &["a"], "Launch", "Plan");
    call(&world, "channelWork.saveGoal", vec![json!(chat), json!({ "text": "Ship" })]).await;
    let id = channel_work::project_of(&world.ws.read(), &chat).expect("a channel").expect("a project");
    let before = project(&world, &id);
    world.ws.store().settle().await;
    let again = Workspace::open(Opening {
        dir: world.dir().join("data"),
        version: "test".into(),
        host: Arc::new(bk_core::Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let state = again.read();
    let held = state.doc(Docs::Projects, &id).expect("the project");
    for field in ["name", "channel", "goals", "channelHistory"] {
        assert_eq!(held.at(field), before.at(field), "{field}");
    }
    assert_eq!(state.chat(&chat).expect("the channel").extra.at("topicChannel").at("purpose"), &json!("Plan"));
}

#[tokio::test]
async fn a_lead_is_only_replaced_by_choice_in_both_kinds_of_channel() {
    let (world, _) = world();
    let chat = topic(&world, &["a", "b", "c"], "Launch", "");
    let site = named(&world, "Site").await;
    call(&world, "channelWork.update", vec![json!(site), json!({ "botIds": ["a", "b", "c"], "leadId": "a" })]).await;
    for reference in [&chat, &site] {
        let without = world.refused("channelWork.update", vec![json!(reference), json!({ "botIds": ["b", "c"] })]).await;
        assert!(without.contains("Choose a new Lead before you remove Nova"), "{without}");
        let still = world.refused("channelWork.update", vec![json!(reference), json!({ "botIds": ["b", "c"], "leadId": "a" })]).await;
        assert!(still.contains("Choose a new Lead"), "{still}");
        let empty = world.refused("channelWork.update", vec![json!(reference), json!({ "botIds": [] })]).await;
        assert!(empty.contains("at least one bot"), "{empty}");
        assert!(channel_work::leads(&world.ws.read(), "a").is_some(), "the Lead of a channel can't be deleted");
        assert_eq!(view(&world, reference).text("leadId"), Some("a"));
        let now = call(&world, "channelWork.update", vec![json!(reference), json!({ "botIds": ["b", "c"], "leadId": "c" })]).await;
        assert_eq!(now.text("leadId"), Some("c"));
        assert_eq!(sorted(now.at("botIds")), ["b", "c"]);
        assert_eq!(view(&world, reference).text("leadId"), Some("c"));
    }
    assert_eq!(channel_work::leads(&world.ws.read(), "a"), None);
}

#[tokio::test]
async fn a_bot_taken_out_of_a_projects_channel_no_longer_answers_there() {
    let (world, rooms) = world();
    let site = named(&world, "Site").await;
    call(&world, "channelWork.update", vec![json!(site), json!({ "botIds": ["a", "b"], "leadId": "a" })]).await;
    let chat = call(&world, "projectChat", vec![json!(site)]).await;
    let chat = chat.as_str().expect("a chat");
    projects::project_agent(&mut world.ws.write(), chat, "b").expect("a member");
    call(&world, "channelWork.update", vec![json!(site), json!({ "botIds": ["a"] })]).await;
    assert!(world.chat(chat).at("members").at("b").is_null());
    assert_eq!(*rooms.left.lock(), [(chat.to_owned(), vec!["b".to_owned()])]);
    let refused = projects::project_agent(&mut world.ws.write(), chat, "b").expect_err("no longer a member");
    assert!(refused.message().contains("isn't in this channel"), "{refused}");
}

#[tokio::test]
async fn growing_gives_only_the_channels_bots_access_to_its_new_project() {
    let (world, _) = world();
    world.ws.write().settings_mut().put("access", json!({ "allBots": false }));
    let chat = topic(&world, &["a"], "Launch", "");
    let id = call(&world, "channelWork.grow", vec![json!(chat)]).await;
    {
        let state = world.ws.read();
        assert_eq!(state.bot("a").expect("Nova").extra.at("access").at("projects"), &json!([id]));
        assert!(!state.bot("b").expect("Orbit").extra.at("access").texts("projects").contains(&id.as_str().expect("an id")));
    }
    let private = named(&world, "Private").await;
    let refused = world.refused("channelWork.update", vec![json!(private), json!({ "botIds": ["b"] })]).await;
    assert!(refused.to_lowercase().contains("access"), "an existing project's access is the owner's to give: {refused}");
}

#[tokio::test]
async fn a_first_edit_of_a_projects_bots_is_no_conflict_however_an_app_worked_them_out() {
    let (world, _) = world();
    let site = named(&world, "Site").await;
    for bot in ["a", "b"] {
        let mut chat = projects::new_chat(bot, "Thread", bk_base::now_ms());
        chat.project_id = Some(site.clone());
        world.ws.write().add_chat(chat);
    }
    let base = json!({ "botIds": ["b"], "leadId": "b" });
    let now = call(&world, "channelWork.update", vec![json!(site), json!({ "botIds": ["b", "c"], "leadId": "b" }), base]).await;
    assert!(now.at("conflict").is_null(), "{now}");
    assert_eq!(sorted(now.at("botIds")), ["b", "c"]);
    assert_eq!(now.text("leadId"), Some("b"));
    let same = call(&world, "channelWork.update", vec![json!(site), json!({ "botIds": ["b"] }), json!({ "botIds": ["c", "b"] })]).await;
    assert!(same.at("conflict").is_null(), "the order says nothing: {same}");
    let other = call(&world, "channelWork.update", vec![json!(site), json!({ "botIds": ["b", "a"] }), json!({ "botIds": ["c", "b"] })]).await;
    assert!(other.at("conflict").is_object(), "once chosen, someone else's choice counts: {other}");
}

#[tokio::test]
async fn two_people_editing_the_second_is_told_and_history_puts_either_back() {
    let (world, _) = world();
    let chat = topic(&world, &["a"], "Launch", "Plan");
    let nova = json!({ "kind": "bot", "id": "a", "name": "Nova" });
    let goal = world.feature.channels.save_goal(&world.ws, &chat, &json!({ "text": "Ship" }), nova.clone()).expect("a goal");
    assert_eq!(goal.at("author"), &nova);
    let at = goal.at("updatedAt").as_i64().expect("a time");
    let first = call(&world, "channelWork.saveGoal", vec![json!(chat), json!({ "id": goal.at("id"), "text": "Ship on Monday", "base": at })]).await;
    assert_eq!(first.at("author").text("name"), Some("Nova"), "who wrote it stays");
    assert_eq!(first.at("updatedBy").text("kind"), Some("person"));
    let second = call(&world, "channelWork.saveGoal", vec![json!(chat), json!({ "id": goal.at("id"), "text": "Ship on Friday", "base": at - 1 })]).await;
    assert_eq!(second.at("conflict").at("current").text("text"), Some("Ship on Monday"));
    let id = channel_work::project_of(&world.ws.read(), &chat).expect("a channel").expect("a project");
    assert_eq!(project(&world, &id).list("goals")[0].text("text"), Some("Ship on Monday"));

    let brief = call(&world, "channelWork.saveBrief", vec![json!(chat), json!("One"), Value::Null]).await;
    call(&world, "channelWork.saveBrief", vec![json!(chat), json!("Two"), brief.at("updatedAt").clone()]).await;
    let late = call(&world, "channelWork.saveBrief", vec![json!(chat), json!("Three"), brief.at("updatedAt").clone()]).await;
    assert_eq!(late.at("conflict").at("current").text("text"), Some("Two"));
    let over = call(&world, "channelWork.saveBrief", vec![json!(chat), json!("Three"), Value::Null]).await;
    assert_eq!(over.at("conflict").at("current").text("text"), Some("Two"), "a Brief someone wrote first isn't written over");

    let base = json!({ "title": "Launch", "purpose": "Plan" });
    call(&world, "channelWork.update", vec![json!(chat), json!({ "title": "Launch day" }), base.clone()]).await;
    let taken = call(&world, "channelWork.update", vec![json!(chat), json!({ "title": "Liftoff" }), base.clone()]).await;
    assert_eq!(taken.at("conflict").at("current").text("title"), Some("Launch day"));
    let other = call(&world, "channelWork.update", vec![json!(chat), json!({ "purpose": "Go" }), base]).await;
    assert_eq!(other.text("title"), Some("Launch day"), "a different field isn't a conflict: {other}");

    let history = call(&world, "channelWork.history", vec![json!(chat)]).await;
    let found = |test: &dyn Fn(&Value) -> bool| history.as_array().expect("a list").iter().find(|entry| test(entry)).expect("an entry").at("id").clone();
    let two = found(&|entry| entry.text("what") == Some("brief") && entry.text("after") == Some("Two"));
    call(&world, "channelWork.restore", vec![json!(chat), two]).await;
    assert_eq!(project(&world, &id).at("brief").text("text"), Some("One"));
    let title = found(&|entry| entry.text("what") == Some("details") && entry.at("after").has("title"));
    call(&world, "channelWork.restore", vec![json!(chat), title]).await;
    assert_eq!(view(&world, &chat).text("title"), Some("Launch"));
    let now = project(&world, &id).list("goals")[0].clone();
    call(&world, "channelWork.removeGoal", vec![json!(chat), now.at("id").clone(), now.at("updatedAt").clone()]).await;
    let history = call(&world, "channelWork.history", vec![json!(chat)]).await;
    let gone = history.as_array().expect("a list").iter().find(|entry| entry.text("what") == Some("goal") && entry.at("after").is_null()).expect("an entry");
    let back = call(&world, "channelWork.restore", vec![json!(chat), gone.at("id").clone()]).await;
    assert_eq!((back.at("id"), back.text("text"), back.at("author").text("name")), (goal.at("id"), Some("Ship on Monday"), Some("Nova")));
    let shown = world.registry.shown().iter().find(|shown| shown.name == "projects").expect("the projects");
    let shown = (shown.make)(&world.ws, &world.ws.read());
    assert!(!shown[0].has("channelHistory"), "the history is read on its own, not with every snapshot");
}

#[tokio::test]
async fn the_goal_tools_are_a_channels_and_no_catalog_lists_them() {
    let (world, _) = world();
    let chat = topic(&world, &["a"], "Garden", "The shed");
    let turn = world.turn(&chat, "a", None);
    let given = || -> Vec<String> {
        let sources = world.registry.tool_sources();
        let tools = sources.iter().flat_map(|source| source.tools(&world.ws, &turn));
        tools.map(|tool| tool.name).filter(|name| name.starts_with("channel_goal")).collect()
    };
    assert_eq!(given(), ["channel_goals", "channel_goal"]);
    // As the JavaScript: a search finds them as tools of the turn, never in the catalog's index.
    turn.state().more.put("catalog", true);
    assert!(given().is_empty());
}
