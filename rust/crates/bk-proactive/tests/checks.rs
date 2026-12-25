//! Whole checks in a real workspace with a scripted model: the routine is made, a wake reserves a check, the model proposes,
//! and the check posts, stays silent or ends without a word.

use std::sync::{Arc, Mutex};

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::{Headless, Opening, Proactive, Workspace};
use bk_proactive::outside::Around;
use bk_proactive::{Links, Proactively, install_with};
use bk_state::{Chat, Doc, Run, State};
use tokio_util::sync::CancellationToken;

/// A host with routines: it makes the chat of a routine with its one schedule.
struct Routines;

impl Around for Routines {
    fn routine_create(&self, state: &mut State, fields: &Value, now: i64, created_by: Option<&str>) -> bk_base::Result<String> {
        let id = format!("routine-{}", state.chats().len() + 1);
        let entry = json!({"id": "s1", "routine": true, "name": fields.at("name"), "cron": fields.at("cadence").at("cron"), "timezone": fields.at("timezone"),
            "deliver": fields.at("deliver"), "enabled": true, "nextAt": now + 60_000});
        let mut chat = json!({"id": id, "botId": fields.at("botId"), "title": fields.at("name"), "messages": [], "schedules": [entry]});
        if let Some(person) = created_by {
            chat.put("createdBy", person);
        }
        state.push_chat(Chat::from_map(chat.as_object().cloned().unwrap_or_default()));
        Ok(id)
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    me: Arc<Proactively>,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().expect("a folder");
    let opening =
        Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let mut registry = bk_core::Registry::default();
    let links = Links { around: Arc::new(Routines), ..Links::default() };
    let me = install_with(&ws, &mut registry, links);
    {
        let mut guard = ws.write();
        let state: &mut State = &mut guard;
        let bot = json!({"id": "b1", "name": "Scout", "role": "Looks out", "instructions": "Be brief."});
        state.bots_mut().push(bk_state::Bot::from_map(bot.as_object().cloned().unwrap_or_default()));
        let config = json!({"enabled": true, "setUp": true, "every": 30, "watch": ["context"], "people": {"owner": {"on": true}}});
        let settings = state.settings_mut();
        settings.put("proactive", json!({"enabled": true, "bots": {"b1": config}}));
    }
    Fixture { _dir: dir, ws, me }
}

fn scripted(replies: Vec<&str>) -> (bk_core::AskSession, Arc<Mutex<Vec<String>>>) {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let queue = Arc::new(Mutex::new(replies.into_iter().map(str::to_owned).collect::<Vec<_>>()));
    let seen = asked.clone();
    let ask: bk_core::AskSession = Arc::new(move |prompt| {
        seen.lock().expect("lock").push(prompt);
        let reply = {
            let mut queue = queue.lock().expect("lock");
            if queue.is_empty() { "[SILENT]".to_owned() } else { queue.remove(0) }
        };
        Box::pin(async move { Ok(reply) })
    });
    (ask, asked)
}

/// Starts a check run the way a routine would: the check reserved on the run, and a live turn for it.
fn start(f: &Fixture, check: &Value) -> (Arc<bk_core::Turn>, String) {
    let chat = f.ws.read().chats().first().map(|chat| chat.id.clone()).expect("the routine chat");
    let run_id = "run-1".to_owned();
    {
        let mut guard = f.ws.write();
        let run = json!({"id": run_id, "chatId": chat, "botId": "b1", "time": 1, "status": "Working", "proactive": true,
            "recovery": {"proactiveCheck": check}});
        guard.add_run(Run::from_map(run.as_object().cloned().unwrap_or_default()));
    }
    let begin = bk_core::Begin { chat_id: chat.clone(), run_id: run_id.clone(), bot_id: "b1".into(), ..bk_core::Begin::default() };
    let turn = bk_core::Turn::new(&f.ws, begin);
    assert!(f.ws.active.begin(&mut f.ws.write(), &turn));
    (turn, chat)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_routine_is_made_and_wakes_once_for_the_owner() {
    let f = fixture();
    let now = bk_base::time::now_ms();
    {
        let mut guard = f.ws.write();
        let state: &mut State = &mut guard;
        f.me.agent.sync(&f.ws, state, now);
    }
    let state = f.ws.read();
    let (chat, entry) = f.me.agent.routine(&state, "b1", "owner").expect("a routine");
    assert_eq!(entry.text("name"), Some("Scout looks out for you"));
    assert!(chat.id.starts_with("routine-"));
    assert_eq!(entry.text("cron"), Some("*/30 * * * *"));
    assert_eq!(entry.at("deliver").text("to"), Some("chat"));
    assert!(f.me.agent.owns(&state, chat).is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_model_that_stays_silent_ends_the_check_without_a_word() {
    let f = fixture();
    {
        let mut guard = f.ws.write();
        let state: &mut State = &mut guard;
        f.me.agent.sync(&f.ws, state, bk_base::time::now_ms());
    }
    let check = f.me.agent.wake(&f.ws, "b1", "manual", bk_base::time::now_ms(), "owner", &json!({})).expect("a check");
    assert_eq!(check.text("person"), Some("owner"));
    let (turn, _) = start(&f, &check);
    let (ask, asked) = scripted(vec!["[SILENT]"]);
    let posted = Proactive::check(&*f.me, &f.ws, &turn, ask).await.expect("a check ends");
    assert_eq!(posted, None);
    let prompts = asked.lock().expect("lock");
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("Return only JSON"), "{}", prompts[0]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_that_is_no_proposal_gets_one_more_try() {
    let f = fixture();
    {
        let mut guard = f.ws.write();
        let state: &mut State = &mut guard;
        f.me.agent.sync(&f.ws, state, bk_base::time::now_ms());
    }
    let check = f.me.agent.wake(&f.ws, "b1", "manual", bk_base::time::now_ms(), "owner", &json!({})).expect("a check");
    let (turn, _) = start(&f, &check);
    let (ask, asked) = scripted(vec!["{\"tool\":\"read\",\"args\":{}}", "[SILENT]"]);
    let posted = Proactive::check(&*f.me, &f.ws, &turn, ask).await.expect("a check ends");
    assert_eq!(posted, None);
    let prompts = asked.lock().expect("lock");
    assert_eq!(prompts.len(), 2);
    assert!(prompts[1].starts_with("Your reply was incomplete."), "{}", prompts[1]);
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_posted_when_the_master_switch_goes_off_during_the_check() {
    let f = fixture();
    {
        let mut guard = f.ws.write();
        let state: &mut State = &mut guard;
        f.me.agent.sync(&f.ws, state, bk_base::time::now_ms());
    }
    let check = f.me.agent.wake(&f.ws, "b1", "manual", bk_base::time::now_ms(), "owner", &json!({})).expect("a check");
    let (turn, _) = start(&f, &check);
    let ws = f.ws.clone();
    let ask: bk_core::AskSession = Arc::new(move |_prompt| {
        let ws = ws.clone();
        Box::pin(async move {
            let mut guard = ws.write();
            let settings = guard.settings_mut();
            settings.put("proactive", json!({"enabled": false, "bots": {}}));
            Ok("{\"candidates\":[{\"notify\":true,\"method\":\"x\",\"factKey\":\"k\",\"refs\":[],\"title\":\"Hello\",\"why\":\"Because\"}]}".to_owned())
        })
    });
    let posted = Proactive::check(&*f.me, &f.ws, &turn, ask).await;
    assert!(matches!(posted, Ok(None)), "{posted:?}");
}

#[test]
fn only_the_owner_and_a_person_who_is_on_wake_a_bot() {
    let f = fixture();
    let _ = Map::new();
    let state = f.ws.read();
    assert!(f.me.agent.active(&f.ws, &state, "b1", "owner"));
    assert!(!f.me.agent.active(&f.ws, &state, "b1", "someone"));
    assert!(!f.me.agent.active(&f.ws, &state, "nobody", "owner"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_useful_proposal_is_posted_once_and_leaves_a_trace() {
    let f = fixture();
    {
        let mut guard = f.ws.write();
        let state: &mut State = &mut guard;
        f.me.agent.sync(&f.ws, state, bk_base::time::now_ms());
    }
    let mut check = f.me.agent.wake(&f.ws, "b1", "manual", bk_base::time::now_ms(), "owner", &json!({})).expect("a check");
    let fact = bk_proactive::context::fact("task", "t1", "Renew the passport before 3 January.", None, None);
    let id = fact.text("id").unwrap_or_default().to_owned();
    check.put("evidence", json!([fact]));
    let (turn, chat) = start(&f, &check);
    let packet = json!({"candidates": [{"notify": true, "method": "passport", "factKey": id, "refs": [id], "title": "Passport runs out soon",
        "why": "Renew the passport before 3 January.", "rationale": "A deadline is close.", "next": "Book an appointment."}]});
    let (ask, _) = scripted(vec![&packet.to_string()]);
    let posted = Proactive::check(&*f.me, &f.ws, &turn, ask).await.expect("a check ends");
    let text = posted.expect("a post");
    assert!(text.contains("Passport runs out soon"), "{text}");
    // The engine settles the run, then tells the agent: that writes the log entry of the check.
    {
        let mut guard = f.ws.write();
        let run = guard.run_mut("run-1").expect("the run");
        run.status = "Completed".into();
        run.extra.insert("delivery".into(), json!({"chatId": chat, "at": 1}));
    }
    f.ws.tell(bk_core::Event::Told { name: "proactive.turn", about: json!({"chatId": chat, "runId": "run-1", "proactiveCheck": check}) });
    let gate = f.ws.read().key("proactive").at("bots").at("b1").at("people").at("owner").clone();
    assert_eq!(gate.list("log").len(), 1, "{gate}");
    // In a debug build it says so when the trace is written with the state held.
    assert_eq!(whose(&f), ["run-1"]);
}

/// The runs of the traces of the bot, or why it wasn't woken.
fn whose(f: &Fixture) -> Vec<String> {
    let name = |trace: &Value| trace.filled("runId").or_else(|| trace.list("filters").first()?.text("name")).unwrap_or_default().to_owned();
    f.me.traces("b1", &json!({"limit": 100})).iter().map(name).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wake_that_is_skipped_says_why_once() {
    let f = fixture();
    let wake = || f.me.agent.wake(&f.ws, "b1", "signal", bk_base::time::now_ms(), "owner", &json!({}));
    f.ws.write().settings_mut()["proactive"]["enabled"] = json!(false);
    assert_eq!((wake(), wake()), (None, None));
    assert_eq!(whose(&f), ["inactive"]);
    f.me.agent.skip_wake(&f.ws, "b1", "owner", "scheduled", bk_base::time::now_ms(), "busy");
    f.me.agent.skip_wake(&f.ws, "b1", "someone", "scheduled", bk_base::time::now_ms(), "closing");
    assert_eq!(whose(&f).len(), 2);
}

/// Writes one trace of the bot, as [`Proactively`] does when nobody has the state.
fn trace(f: &Fixture, run: &str) {
    let entry = json!({"runId": run, "wakeReason": "sweep", "outcome": "silent"});
    let store = bk_proactive::traces::Store { dir: f.ws.dir(), known: &|_| true };
    bk_proactive::traces::append_trace(&store, "b1", &entry, bk_base::time::now_ms()).expect("a trace");
}

/// Everybody reads the whole file and writes it again.
#[test]
fn checks_that_end_at_the_same_moment_all_leave_their_trace() {
    let f = fixture();
    std::thread::scope(|scope| {
        for bot in 0..8 {
            let f = &f;
            scope.spawn(move || (0..5).for_each(|at| trace(f, &format!("r{bot}-{at}"))));
        }
    });
    let mut all = whose(&f);
    all.sort();
    all.dedup();
    assert_eq!(all.len(), 40, "{all:?}");
}

#[test]
fn a_trace_written_while_its_bot_is_deleted_goes_with_it() {
    let f = fixture();
    trace(&f, "r1");
    // So many that the next one takes its time.
    let folder = f.ws.dir().join("memory/b1");
    let line = std::fs::read_to_string(folder.join("traces.jsonl")).expect("a trace");
    let many: String = (0..1_000_000 / line.len()).map(|at| line.replace("r1", &format!("r{at}"))).take_while(|line| !line.is_empty()).collect();
    std::fs::write(folder.join("traces.jsonl"), &many[..many.floor_char_boundary(1_000_000)]).expect("written");
    let (ws, me) = (f.ws.clone(), f.me.clone());
    let skip = std::thread::spawn(move || me.agent.skip_wake(&ws, "b1", "owner", "scheduled", bk_base::time::now_ms(), "busy"));
    std::thread::sleep(std::time::Duration::from_millis(30));
    assert!(!skip.is_finished(), "it was written before the bot was deleted");
    {
        let mut state = f.ws.write();
        std::fs::remove_dir_all(&folder).expect("removed");
        state.bots_mut().retain(|bot| bot.id != "b1");
    }
    skip.join().expect("no panic");
    assert!(!folder.exists(), "the bot is gone, and its trace is back");
}

/// Before an alert goes out, everything the person said lately is looked through once more. That can be thousands of conversations,
/// and everyone waits while the state is held.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread")]
async fn a_decision_reads_old_conversations_while_the_state_is_free() {
    let f = fixture();
    {
        let mut guard = f.ws.write();
        let state: &mut State = &mut guard;
        f.me.agent.sync(&f.ws, state, bk_base::time::now_ms());
        for at in 0..50i64 {
            let said = |n: i64| bk_state::Message::new("user", format!("Talk {at}, {n}"), 1_700_000_000_000 - at);
            let messages: Vec<bk_state::Message> = (0..40).map(said).collect();
            state.push_chat(Chat { id: format!("talk-{at}"), bot_id: "b1".into(), messages: messages.into(), ..Chat::default() });
        }
    }
    let mut check = f.me.agent.wake(&f.ws, "b1", "manual", bk_base::time::now_ms(), "owner", &json!({})).expect("a check");
    let fact = bk_proactive::context::fact("task", "t1", "Renew the passport before 3 January.", None, None);
    let id = fact.text("id").unwrap_or_default().to_owned();
    check.put("evidence", json!([fact]));
    let (turn, _) = start(&f, &check);
    let packet = json!({"candidates": [{"notify": true, "method": "passport", "factKey": id, "refs": [id], "title": "Passport runs out soon",
        "why": "Renew the passport before 3 January.", "rationale": "A deadline is close.", "next": "Book an appointment."}]});
    let (ask, _) = scripted(vec![&packet.to_string()]);
    f.ws.store().flush().await.expect("written");
    f.ws.store().rest(&std::collections::HashSet::new());
    let (all, held) = (f.ws.store().message_page_reads(), f.ws.store().message_page_reads_held());
    let posted = Proactive::check(&*f.me, &f.ws, &turn, ask).await.expect("a check ends");
    assert!(posted.is_some_and(|text| text.contains("Passport runs out soon")));
    assert!(f.ws.store().message_page_reads() - all >= 50, "every conversation is looked through");
    assert_eq!(f.ws.store().message_page_reads_held(), held, "everyone waited meanwhile");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_check_the_restart_cut_off_after_its_reply_never_posts_twice() {
    let f = fixture();
    {
        let mut guard = f.ws.write();
        let state: &mut State = &mut guard;
        f.me.agent.sync(&f.ws, state, bk_base::time::now_ms());
    }
    let check = f.me.agent.wake(&f.ws, "b1", "manual", bk_base::time::now_ms(), "owner", &json!({})).expect("a check");
    let (_, chat) = start(&f, &check);
    {
        let mut guard = f.ws.write();
        let run = guard.run_mut("run-1").expect("the run");
        run.extra.insert("delivery".into(), json!({"chatId": chat, "at": 1}));
    }
    let begin = bk_core::Begin { chat_id: chat, run_id: "run-1".into(), bot_id: "b1".into(), recovering: true, ..bk_core::Begin::default() };
    let turn = bk_core::Turn::new(&f.ws, begin);
    let (ask, asked) = scripted(vec!["{\"candidates\":[]}"]);
    let posted = Proactive::check(&*f.me, &f.ws, &turn, ask).await.expect("a check ends");
    assert_eq!(posted, None);
    assert!(asked.lock().expect("lock").is_empty(), "the model was asked again");
}

#[test]
fn a_place_does_nothing_while_the_computer_switch_is_off() {
    let f = fixture();
    {
        let mut guard = f.ws.write();
        guard.settings_mut().put("proactive", json!({"enabled": false, "bots": {}}));
    }
    let answer = f.me.agent.on_geofence(&f.ws, &json!({"label": "Home", "event": "enter", "at": 1}));
    assert_eq!(answer, json!({"delivered": false, "reason": "master-off", "bots": []}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_search_of_the_traces_finds_a_check_by_the_words_of_the_card_it_became() {
    let f = fixture();
    let now = bk_base::time::now_ms();
    {
        let mut guard = f.ws.write();
        let state: &mut State = &mut guard;
        *state.key_mut("board") = json!([{"id": "card-1", "botId": "b1", "title": "Frost tonight", "summary": "Cover the lemons", "proactiveRunId": "r1"}]);
        let chat = json!({"id": "c1", "botId": "b1", "title": "House"});
        state.push_chat(Chat::from_map(chat.as_object().cloned().unwrap_or_default()));
        let message = json!({"role": "assistant", "text": "The boiler needs a service\nCall on Monday.", "proactiveRunId": "r2"});
        let message = bk_state::Message::from_map(message.as_object().cloned().unwrap_or_default());
        state.chat_mut("c1").expect("the chat").messages.push(message);
    }
    {
        let store = bk_proactive::traces::Store { dir: f.ws.dir(), known: &|_| true };
        for (run, delivery) in [("r1", json!({"to": "feed", "itemId": "card-1"})), ("r2", json!({"to": "chat", "chatId": "c1"}))] {
            let entry = json!({"runId": run, "wakeReason": "sweep", "outcome": "alerted", "delivery": delivery});
            bk_proactive::traces::append_trace(&store, "b1", &entry, now).expect("a trace");
        }
    }
    let found = |words: &str| {
        let traces = f.me.traces("b1", &json!({"query": words}));
        traces.iter().filter_map(|trace| trace.text("runId").map(str::to_owned)).collect::<Vec<_>>()
    };
    assert_eq!(found("lemons frost"), ["r1"]);
    assert_eq!(found("boiler"), ["r2"]);
    // Only the first line of the message is the card.
    assert!(found("monday").is_empty());
}

/// Matters as the learner asks after them: one delivery, answered.
struct Answered;

impl Around for Answered {
    fn learning_policy(&self) -> Option<i64> {
        Some(3)
    }

    fn hill_climber_enabled(&self, _state: &State, _bot: &str) -> bool {
        true
    }

    fn matter_delivery(&self, run: &str, _bot: &str) -> Option<Option<(Value, Value)>> {
        let delivery = json!({"deliveryId": "r1", "botId": "b1", "person": "owner", "hostId": "h", "matterId": "m1", "sourceRevision": "s2"});
        let resolution = json!({"deliveryId": "r1", "matterId": "m1", "sourceRevision": "s2", "outcome": "handled", "resolutionId": "x1"});
        let matter = json!({"hostId": "h", "person": "owner", "botId": "b1", "matterId": "m1", "lastDeliveryId": "r1", "resolution": resolution});
        Some((run == "r1").then_some((delivery, matter)))
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_example_takes_what_became_of_its_matter_and_of_the_reply_to_it() {
    let dir = tempfile::tempdir().expect("a folder");
    let opening =
        Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let me = install_with(&ws, &mut bk_core::Registry::default(), Links { around: Arc::new(Answered), ..Links::default() });
    let mut guard = ws.write();
    let state: &mut State = &mut guard;
    for id in ["c1", "c2"] {
        let chat = json!({"id": id, "botId": "b1"});
        state.push_chat(Chat::from_map(chat.as_object().cloned().unwrap_or_default()));
    }
    let asked = json!({"role": "user", "text": "Please do.", "runId": "run-2"});
    state.chat_mut("c2").expect("the chat").messages.push(bk_state::Message::from_map(asked.as_object().cloned().unwrap_or_default()));
    let gate = json!({"alerts": [{"runId": "r1", "chatId": "c1", "followThrough": "c2"}], "learning": {"history": [{"runId": "r1", "epoch": 3}]}});
    *state.key_mut("proactive") = json!({"bots": {"b1": {"people": {"owner": gate}}}});

    let row = |state: &State| state.key("proactive").at("bots").at("b1").at("people").at("owner").at("learning").list("history")[0].clone();
    me.agent.link_reply(state, "b1", "r1");
    let learnt = row(state);
    assert_eq!(learnt.text("matterKey"), Some(bk_proactive::learning::digest(r#"["h","owner","b1","m1"]"#).as_str()));
    assert_eq!(learnt.text("response"), Some("handled"));
    assert!(learnt.text("sourceKey").is_some() && learnt.text("responseKey").is_some());
    assert_eq!(learnt.text("outcome"), None);

    me.agent.follow_through(state, "c2", "run-2", "Completed");
    assert_eq!(row(state).text("outcome"), Some("reply-completed"));
    assert_eq!(state.key("proactive").at("bots").at("b1").at("people").at("owner").list("alerts")[0].text("result"), Some("Completed"));
}
