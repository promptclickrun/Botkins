//! A live voice call that starts while the bot works (`desktop/test/voice-mid-turn.test.mjs`), against the
//! real turns: the busy setting, the queue and the transcript, with a scripted model. The rules alone are
//! tested in `bk-voice`.

mod common;

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::BoxFuture;
use bk_voice::{
    desk::{Desk, DeskOptions, Said},
    net::{Body, Http, Request, Response, Unreachable},
    voice::{Options, Voice},
};
use common::{Host, says, start_on};
use parking_lot::Mutex;
use tokio::sync::Semaphore;

/// The voice's provider: it gives out a session, and keeps what it was asked.
#[derive(Default)]
struct Provider(Mutex<Vec<Request>>);

impl Http for Provider {
    fn send(&self, request: Request) -> BoxFuture<Result<Response, Unreachable>> {
        self.0.lock().push(request);
        let body = br#"{"value":"ek_1","expires_at":1700000600}"#.to_vec();
        Box::pin(async move { Ok(Response { status: 200, headers: BTreeMap::new(), body, complete: true }) })
    }
}

/// The window: what it was told to say.
#[derive(Default)]
struct Window(Mutex<Vec<Value>>);

struct Shown(Arc<Window>);

impl bk_core::Host for Shown {
    fn window_send(&self, channel: &str, value: Value) -> bool {
        if channel == "live-voice" && value.text("type") == Some("say") {
            self.0.0.lock().push(value);
        }
        true
    }
}

/// Ada works on "Count the seedlings", and then a call may start.
struct Call {
    _folder: tempfile::TempDir,
    host: Host,
    desk: Arc<Desk>,
    provider: Arc<Provider>,
    window: Arc<Window>,
    /// One permit lets one turn answer.
    gate: Arc<Semaphore>,
}

struct Model {
    steers: bool,
    busy: Option<&'static str>,
}

const TAKES_WORDS: Model = Model { steers: true, busy: None };

async fn mid_turn(model: Model) -> Call {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let window = Arc::new(Window::default());
    let held = gate.clone();
    let steers = model.steers;
    let host = start_on(folder.path(), Arc::new(Shown(window.clone())), &["c"], move |_, prompt| {
        let play = says(if prompt.contains("red") { "Nine red ones." } else { "There are **42**." }).when(&held);
        if steers { play.steerable() } else { play }
    });
    if let Some(busy) = model.busy {
        host.ws.write().settings_mut().put("chatDisplay", json!({"busyDelivery": busy}));
    }
    let provider = Arc::new(Provider::default());
    let voice = Voice::new(Options::new(folder.path().join("voice"), provider.clone()));
    voice.set(&json!({"live": {"provider": "openai"}})).unwrap();
    voice.set_key(&json!("openai"), &json!("sk-test-mid-turn")).unwrap();
    let options = DeskOptions { voice, ws: Arc::downgrade(&host.ws), platform: "darwin", shell: None, notes: None, handoff: Some(Duration::from_secs(10)) };
    let desk = Desk::new(options);
    host.send("c", "Count the seedlings");
    host.until("the turn", |host| host.harness.prompts().len() == 1 && host.ws.active.get("c").is_some_and(|turn| !steers || turn.state().steer.is_some()))
        .await;
    Call { _folder: folder, host, desk, provider, window, gate }
}

impl Call {
    async fn start(&self) -> String {
        self.desk.start_live("c", None).await.unwrap().text("id").unwrap().to_owned()
    }

    /// The instructions the newest session was set up with.
    fn instructions(&self) -> String {
        let sent = self.provider.0.lock().last().cloned().unwrap();
        let Body::Text(body) = sent.body else { panic!("a text body") };
        let body: Value = serde_json::from_str(&body).unwrap();
        body.at("session").text("instructions").unwrap().to_owned()
    }

    async fn tool(&self, id: &str, name: &str, args: Value) -> String {
        self.desk.live_tool(id, name, &args).await.unwrap()
    }

    async fn ask(&self, id: &str, request: &str) -> String {
        self.tool(id, "ask_bot", json!({"request": request})).await
    }

    fn told(&self) -> Vec<String> {
        self.window.0.lock().iter().map(|told| told.text("text").unwrap().to_owned()).collect()
    }

    async fn until_told(&self, count: usize) {
        self.host.until("it is told", |_| self.window.0.lock().len() >= count).await;
    }

    /// What the person is shown to have said.
    fn spoken(&self) -> Vec<String> {
        self.host.said("c").into_iter().filter(|(role, _)| role == "user").map(|(_, text)| text).collect()
    }

    fn steered(&self) -> Vec<String> {
        self.host.harness.called(bk_proto::session::call::STEER).iter().map(|steer| steer.at("message").text("prompt").unwrap().to_owned()).collect()
    }

    fn statuses(&self) -> Vec<String> {
        self.host.ws.read().runs().iter().filter(|run| run.chat_id == "c").map(|run| run.status.clone()).collect()
    }

    /// Lets the turn answer and waits for all to end.
    async fn answer(&self) {
        self.gate.add_permits(1);
        self.host.quiet().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_started_mid_turn_knows_the_work_answers_how_it_goes_without_a_turn_and_says_the_result_once() {
    let call = mid_turn(TAKES_WORDS).await;
    let id = call.start().await;
    let about = "Ada is working on this request: \"Count the seedlings\"";
    assert!(call.instructions().contains(&format!("When this call began: {about}")), "{}", call.instructions());
    assert!(call.tool(&id, "bot_status", json!({})).await.contains(about));
    assert!(call.ask(&id, "How is it going?").await.contains(about));
    assert_eq!(call.host.harness.prompts().len(), 1);
    assert!(call.steered().is_empty());
    assert_eq!(call.spoken(), ["Count the seedlings"], "a question about progress is not a message");

    call.answer().await;
    call.until_told(1).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let told = call.told();
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0].contains("finished the work that was under way.") && told[0].ends_with("There are 42."), "{told:?}");
    let run = call.host.ws.read().runs().iter().find(|run| run.chat_id == "c").unwrap().id.clone();
    assert_eq!(call.window.0.lock()[0].text("runId"), Some(run.as_str()));
    // The voice reads it: the written reply stays the only one.
    let said = Said { role: "assistant", item: Some("o1"), replace: false, started: false, run_id: Some(&run) };
    call.desk.heard(&id, "Forty two seedlings.", true, said).await;
    let replies: Vec<_> = call.host.said("c").into_iter().filter(|(role, _)| role == "assistant").collect();
    assert_eq!(replies, common::pairs(&[("assistant", "There are **42**.")]));
    call.desk.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn steer_a_correction_goes_into_the_running_turn_and_the_voice_is_told_it_was_taken() {
    let call = mid_turn(TAKES_WORDS).await;
    let id = call.start().await;
    let said = Said { role: "user", item: Some("u1"), replace: false, started: false, run_id: None };
    call.desk.heard(&id, "Only count the red ones", true, said).await;
    let answer = call.ask(&id, "Only count the red ones").await;
    assert!(answer.contains("took that in now, as part of the work under way"), "{answer}");
    let steered = call.steered();
    assert!(steered.len() == 1 && steered[0].contains("Only count the red ones"), "{steered:?}");
    assert_eq!(call.statuses(), ["Working"], "nothing was stopped");
    assert_eq!(call.spoken(), ["Count the seedlings", "Only count the red ones"], "once, in order");
    call.answer().await;
    call.until_told(1).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(call.told().len(), 1, "{:?}", call.told());
    call.desk.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn queue_a_correction_waits_the_voice_says_so_and_both_answers_are_said_in_order() {
    let call = mid_turn(Model { steers: true, busy: Some("queue") }).await;
    let id = call.start().await;
    let answer = call.ask(&id, "Only count the red ones").await;
    assert!(answer.starts_with("That waits its turn"), "{answer}");
    assert!(call.steered().is_empty());
    assert!(call.tool(&id, "bot_status", json!({})).await.contains("One message waits for its turn."));
    call.gate.add_permits(1);
    call.host.until("the next turn", |host| host.harness.prompts().len() == 2).await;
    call.answer().await;
    call.until_told(2).await;
    let told = call.told();
    assert!(told[0].ends_with("There are 42."), "{told:?}");
    assert!(told[1].contains("has now answered the request from a moment ago.") && told[1].ends_with("Nine red ones."), "{told:?}");
    assert_eq!(call.spoken(), ["Count the seedlings", "Only count the red ones"]);
    call.desk.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn interrupt_the_turn_is_stopped_and_the_new_words_are_worked_on() {
    let call = mid_turn(Model { steers: true, busy: Some("interrupt") }).await;
    let id = call.start().await;
    let answer = tokio::spawn({
        let (desk, id) = (call.desk.clone(), id.clone());
        async move { desk.live_tool(&id, "ask_bot", &json!({"request": "Only count the red ones"})).await }
    });
    call.host.until("the new turn", |host| host.harness.prompts().len() == 2).await;
    assert_eq!(call.statuses().iter().filter(|status| *status == "Stopped").count(), 1);
    call.gate.add_permits(1);
    assert_eq!(answer.await.unwrap().unwrap(), "Nine red ones.");
    assert!(!call.told().iter().any(|told| told.contains("Nine")), "said once: {:?}", call.told());
    call.desk.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_model_that_cant_take_a_message_mid_turn_leaves_it_waiting_and_the_voice_says_so() {
    let call = mid_turn(Model { steers: false, busy: None }).await;
    let id = call.start().await;
    let answer = call.ask(&id, "Only count the red ones").await;
    assert!(answer.starts_with("That waits its turn"), "{answer}");
    assert_eq!(bk_core::queued(&call.host.ws.read(), "c").len(), 1);
    call.desk.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phones_chatgpt_voice_goes_by_the_phones_own_busy_setting_not_the_computers() {
    let call = mid_turn(Model { steers: true, busy: Some("steer") }).await;
    assert!(call.desk.note_session("live-1", &json!("c"), None, Some("queue"), false).await);
    let answer = call.ask("live-1", "Only count the red ones").await;
    assert!(answer.starts_with("That waits its turn"), "{answer}");
    assert!(call.steered().is_empty());
    call.desk.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn hanging_up_mid_turn_stops_nothing_and_a_new_call_follows_the_same_turn() {
    let call = mid_turn(TAKES_WORDS).await;
    let first = call.start().await;
    call.desk.end_live(&first).await;
    assert!(call.host.ws.active.has("c"));
    assert_eq!(call.statuses(), ["Working"]);
    let second = call.start().await;
    assert!(call.instructions().contains("When this call began: ") && call.instructions().contains("Count the seedlings"));
    call.answer().await;
    call.until_told(1).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(call.told().len(), 1, "by the call that is open, once: {:?}", call.told());
    assert_eq!(call.window.0.lock()[0].text("sessionId"), Some(second.as_str()));
    // With no call open, nothing listens.
    call.desk.end_live(&second).await;
    call.host.send("c", "And the cabbages");
    call.answer().await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(call.told().len(), 1);
    call.desk.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_members_call_hears_of_the_owners_approval_without_its_words_and_cant_stop_the_turn() {
    let call = mid_turn(Model { steers: true, busy: Some("interrupt") }).await;
    let mut team = bk_team::roles::default_team();
    let watcher = json!({"id": "r_watch", "name": "Watcher", "perms": {"agents": ["view", "chat"], "chats": ["view", "create"]}, "bots": "all"});
    team.put("roles", json!([watcher]));
    team.put("groups", json!([{"id": "g_watch", "name": "Watchers", "roleId": "r_watch"}]));
    team.put("members", json!([{"id": "ana", "name": "Ana", "groupId": "g_watch"}]));
    call.host.ws.set_team(team);
    call.host.ws.write().chat_mut("c").unwrap().created_by = Some("ana".into());
    let mut view = Map::new();
    for (key, value) in [("chatId", "c"), ("kind", "permission"), ("title", "Pay 12 dollars")] {
        view.insert(key.to_owned(), json!(value));
    }
    call.host.ws.asks.guest_ask(&call.host.ws, view);
    let author = json!({"memberId": "ana", "name": "Ana"}).as_object().cloned();
    assert!(call.desk.note_session("codex-9", &json!("c"), author, None, false).await);
    let status = call.tool("codex-9", "bot_status", json!({})).await;
    assert!(status.contains("waiting for the owner's approval") && !status.contains("12 dollars"), "{status}");
    let stopped = call.tool("codex-9", "stop_bot", json!({})).await;
    assert!(stopped.contains("wasn't stopped"), "{stopped}");
    // Words that would interrupt wait instead.
    call.ask("codex-9", "Only count the red ones").await;
    assert_eq!(bk_core::queued(&call.host.ws.read(), "c").len(), 1);
    assert_eq!(call.statuses(), ["Working"]);
    // Left the chat: the call hears nothing more of it.
    call.host.ws.write().chat_mut("c").unwrap().created_by = Some("owner".into());
    let refused = call.desk.live_tool("codex-9", "bot_status", &json!({})).await.unwrap_err();
    assert!(refused.message().contains("no longer shared"), "{}", refused.message());
    call.desk.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_bot_ends_the_turn_as_the_stop_button_does() {
    let call = mid_turn(TAKES_WORDS).await;
    let id = call.start().await;
    let answer = call.tool(&id, "stop_bot", json!({})).await;
    assert!(answer.ends_with("stopped."), "{answer}");
    call.host.quiet().await;
    assert_eq!(call.statuses(), ["Stopped"]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(call.told().is_empty(), "{:?}", call.told());
    call.desk.close().await;
}
