//! Whole checks in a real workspace with a scripted model: the routine is made, a wake reserves a check, the model proposes,
//! and the check posts, stays silent or ends without a word.

use std::sync::{Arc, Mutex};

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::{Headless, Opening, Proactive, Workspace};
use bk_proactive::check::SourceWindow;
use bk_proactive::outside::Around;
use bk_proactive::util::Fut;
use bk_proactive::verifier::{PassCall, PassReply, PassRequest, Upkeep, remember_read};
use bk_proactive::{Links, Proactively, install_with};
use bk_state::{Chat, Doc, Message, Run, State};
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

/// Script the reviewer's classifications independently of the proposing session. A missing
/// classification, malformed reply or unsupported premise must never select the alert.
#[derive(Default)]
struct Reviewer {
    packets: Mutex<Vec<Value>>,
    answers: Mutex<Vec<&'static str>>,
}

impl Upkeep for Reviewer {
    fn can_audit_delivery(&self, _: &str) -> Option<bool> {
        Some(true)
    }
    fn resolve_model<'a>(&'a self, _: &'a str, _: &'a Value) -> Fut<'a, bk_base::Result<Option<Value>>> {
        Box::pin(async { Ok(Some(json!({"id":"fixture"}))) })
    }
    fn run_pass<'a>(&'a self, _: &'a PassCall<'a>, request: &'a PassRequest) -> Fut<'a, bk_base::Result<PassReply>> {
        Box::pin(async move {
            let packet: Value = serde_json::from_str(&request.prompt).unwrap();
            self.packets.lock().unwrap().push(packet.clone());
            let mut answers = self.answers.lock().unwrap();
            let mut verdicts = vec![];
            for c in packet.list("candidates") {
                let id = &c["refs"][0];
                let fact = packet.list("evidence").iter().find(|fact| &fact["id"] == id).unwrap();
                let answer = match answers.remove(0) {
                    "timeout" => return Err(bk_base::Error::coded("ETIMEDOUT", "timeout")),
                    "checkout" => checkout_attention(&packet["context"], &fact["result"]),
                    answer => answer,
                };
                let claims = c["fields"]
                    .as_object()
                    .unwrap()
                    .keys()
                    .map(|key| {
                        let quote = if fact["result"].is_string() { &fact["result"] } else { &fact["result"][key] };
                        let verdict = if answer == "unsupported" { "unsupported" } else { "supported" };
                        json!({"field":key,"text":"$field","evidenceId":id,"quote":quote,"verdict":verdict})
                    })
                    .collect::<Vec<_>>();
                let mut verdict = json!({"id":c["id"],"sources":[{"id":id,"record":[]}],"claims":claims});
                if answer != "missing" {
                    verdict.put("attention", answer);
                }
                verdicts.push(verdict);
            }
            Ok(PassReply { text: Some(json!({"verdicts":verdicts}).to_string()), stop_reason: None })
        })
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    me: Arc<Proactively>,
    reviewer: Arc<Reviewer>,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().expect("a folder");
    let opening =
        Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let mut registry = bk_core::Registry::default();
    let reviewer = Arc::new(Reviewer::default());
    let links = Links { around: Arc::new(Routines), upkeep: reviewer.clone(), ..Links::default() };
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
    Fixture { _dir: dir, ws, me, reviewer }
}

/// Use an authorized quiet turn, so the proposal's citation survives the host's evidence refresh.
fn passport(f: &Fixture) -> (Value, String) {
    let now = bk_base::time::now_ms();
    let at = now - 3_600_000;
    let request = Message::new("user", "Remind me to renew the passport before 3 January.", at);
    f.ws.write().push_chat(Chat { id: "travel".into(), bot_id: "b1".into(), time: at, messages: vec![request].into(), ..Default::default() });
    f.reviewer.answers.lock().unwrap().push("requested");
    let check = f.me.agent.wake(&f.ws, "b1", "manual", now, "owner", &json!({})).expect("a check");
    let id = check["evidence"][0].text("id").unwrap().to_owned();
    (check, id)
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
    start_run(f, check, "run-1")
}

fn start_run(f: &Fixture, check: &Value, run_id: &str) -> (Arc<bk_core::Turn>, String) {
    let chat = f.ws.read().chats().first().map(|chat| chat.id.clone()).expect("the routine chat");
    let run_id = run_id.to_owned();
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
    let (check, id) = passport(&f);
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
    let (check, id) = passport(&f);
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

#[tokio::test]
async fn uncited_text_cannot_create_an_alert_or_a_receipt() {
    let f = fixture();
    let now = bk_base::time::now_ms();
    f.me.agent.sync(&f.ws, &mut f.ws.write(), now);
    let wake = f.me.agent.wake(&f.ws, "b1", "manual", now, "owner", &json!({})).unwrap();
    let (turn, _) = start(&f, &wake);
    let (ask, _) = scripted(vec!["Approval is pending"]);
    assert!(f.ws.proactive().check(&f.ws, &turn, ask).await.unwrap().is_none());
    let decision = f.me.check_for_delivery("run-1").unwrap();
    assert_eq!(decision["trace"]["candidates"][0]["detailCode"], "uncited_claim");
    assert!(decision["choice"].is_null() && decision["receiptKeys"].is_null());
}

const SOURCE: &str = "live-aaaaaaaaaaaaaaaaaaaa";

/// Offer one synthetic current record to the actual proactive session. The separate reviewer's
/// answer can disagree with the proposing session's priority and requested notification.
async fn proposals(f: &Fixture, proposals: Value, record: Value, answers: Vec<&'static str>) -> Option<String> {
    let now = bk_base::time::now_ms();
    {
        let mut s = f.ws.write();
        s.settings_mut()["proactive"]["bots"]["b1"]["sweepHours"] = json!(3);
        f.me.agent.sync(&f.ws, &mut s, now);
    }
    let wake = f.me.agent.wake(&f.ws, "b1", "scheduled", now, "owner", &json!({})).unwrap();
    assert!(wake.list("evidence").is_empty());
    let (turn, _) = start(f, &wake);
    check_with_record(f, &turn, proposals, record, answers).await
}

async fn check_with_record(f: &Fixture, turn: &Arc<bk_core::Turn>, proposals: Value, record: Value, answers: Vec<&'static str>) -> Option<String> {
    let now = bk_base::time::now_ms();
    f.reviewer.answers.lock().unwrap().extend(answers);
    let current = turn.clone();
    let ask: bk_core::AskSession = Arc::new(move |_| {
        let (current, record) = (current.clone(), record.clone());
        let text = json!({"candidates":proposals}).to_string();
        Box::pin(async move {
            SourceWindow::with(&current, |check| {
                assert!(remember_read(&mut check.reads, SOURCE, &json!({"connector":"test","operation":"read"}), &record));
                check.v.put("live", json!([{"id":SOURCE,"kind":"live","key":"fixture","tool":"read","at":now}]));
            })
            .unwrap();
            Ok(text)
        })
    });
    f.ws.proactive().check(&f.ws, turn, ask).await.unwrap()
}

#[tokio::test]
async fn active_outcomes_can_quiet_repeats_without_hiding_a_new_problem() {
    for (prior, repeat, change) in [
        ("Smoke test is running", "Start the smoke test", "Smoke test is stuck"),
        ("Install verified", "Install the package", "Package rolled back"),
        ("Build explained", "Build under review", "Build rejected"),
        ("Availability acknowledged", "Limited availability", "New conflicting booking"),
        ("Submission confirmed", "Awaiting external review", "Signature required"),
    ] {
        let f = fixture();
        let now = bk_base::time::now_ms();
        // The routine is made first, just as in the other checks.
        f.me.agent.sync(&f.ws, &mut f.ws.write(), now);
        let mut request = Message::new("user", "Please check", now - 13 * 60_000);
        let mut reply = Message::new("assistant", prior, now - 9 * 60_000);
        request.run_id = Some("task".into());
        reply.run_id = Some("task".into());
        {
            let mut s = f.ws.write();
            s.push_chat(Chat { id: "mine".into(), bot_id: "b1".into(), time: now, messages: vec![request, reply].into(), ..Default::default() });
            s.add_run(Run { id: "task".into(), chat_id: "mine".into(), status: "Completed".into(), finished: Some(now - 8 * 60_000), ..Default::default() });
            s.push_chat(Chat {
                id: "other".into(),
                bot_id: "b1".into(),
                created_by: Some("member".into()),
                time: now,
                messages: vec![Message::new("user", "other person's private text", now)].into(),
                ..Default::default()
            });
        }
        let batch = json!([{"title":repeat,"refs":[SOURCE],"pending":true},{"title":change,"refs":[SOURCE]}]);
        let posted = proposals(&f, batch, json!({"title":format!("{repeat}. {change}")}), vec!["quiet", "blocker"]).await;
        assert_eq!(posted.as_deref(), Some(change));
        let packets = f.reviewer.packets.lock().unwrap();
        assert!(packets[0]["context"]["personal"].to_string().contains(prior));
        assert_eq!(packets[0]["context"]["personal"][0]["replyAt"], bk_base::time::iso(now - 9 * 60_000));
        assert!(!packets[0].to_string().contains("other person's private text"));
        assert!(!packets[0]["evidence"].to_string().contains(prior));
        let d = f.me.check_for_delivery("run-1").unwrap();
        assert_eq!(d["trace"]["candidates"][0]["reason"], "no_action_due");
        assert!(!d.to_string().contains(prior));
    }
}

#[tokio::test]
async fn only_verified_future_deadlines_can_outrank_actionable_proposals() {
    let due = bk_base::time::iso(bk_base::time::now_ms() + 600_000);
    for (quote, expected) in [(&due[..], "Sign today"), ("Batch ready", "New batch")] {
        let f = fixture();
        let batch = json!([{"title":"Bad premise","refs":[SOURCE]},
            {"title":"New batch","refs":[SOURCE]},
            {"title":"Sign today","refs":[SOURCE],"deadlineAt":due}]);
        let got = proposals(&f, batch, json!({"title":"Batch ready","deadline":quote}), vec!["unsupported", "change", "deadline"]).await;
        assert_eq!(got.as_deref(), Some(expected));
        assert_eq!(f.me.check_for_delivery("run-1").unwrap()["trace"]["candidates"][0]["status"], "rejected");
    }
}

#[tokio::test]
async fn a_missing_or_failed_review_cannot_authorize_a_post() {
    for answer in ["quiet", "timeout", "missing", "unsupported"] {
        let f = fixture();
        let batch = json!([{"title":"Still waiting","refs":[SOURCE],"timeSensitive":true,"attention":"blocker"}]);
        assert!(proposals(&f, batch, json!({"title":"Still waiting"}), vec![answer]).await.is_none());
        let check = f.me.check_for_delivery("run-1").unwrap();
        assert_eq!(check.truthy("deferred"), answer == "timeout");
        assert!(check["choice"].is_null());
    }
}

#[tokio::test]
async fn final_authorization_observes_a_receipt_or_a_resolution_after_verification() {
    for receipt in [false, true] {
        let f = fixture();
        let batch = json!([{"title":"Job failed","refs":[SOURCE]}]);
        assert!(proposals(&f, batch, json!({"title":"Job failed"}), vec!["blocker"]).await.is_some());
        let mut state = f.ws.write();
        let check = f.me.check_for_delivery("run-1").unwrap();
        if receipt {
            let keys = check.texts("receiptKeys").into_iter().map(str::to_owned).collect::<Vec<_>>();
            f.me.agent.receipt(&mut state, "b1", "owner", &keys, bk_base::time::now_ms());
        } else {
            let msg = Message::new("user", "Handled", bk_base::time::now_ms());
            state.push_chat(Chat { id: "resolution".into(), bot_id: "b1".into(), messages: vec![msg].into(), ..Default::default() });
        }
        assert!(!f.me.agent.authorize_delivery(&f.ws, &mut state, "b1", "owner", "run-1"));
        let check = f.me.check_for_delivery("run-1").unwrap();
        assert!(check["choice"].is_null());
        assert_eq!(check.truthy("deferred"), !receipt);
    }
}

#[tokio::test]
async fn a_verified_cutoff_on_a_known_record_can_interrupt_once() {
    let due = bk_base::time::iso(bk_base::time::now_ms() + 600_000);
    let record = json!({"title":"Action needed", "deadline":due});
    let mut keys = vec![];
    for reason in ["change", "deadline", "deadline"] {
        let f = fixture();
        f.me.agent.receipt(&mut f.ws.write(), "b1", "owner", &keys, bk_base::time::now_ms());
        let mut batch = json!([{"title":"Action needed","refs":[SOURCE]}]);
        if reason == "deadline" {
            batch[0].put("deadlineAt", due.clone());
        }
        let answers = if keys.len() == 1 {
            // Even before the first alert reaches history, its receipt rules it out of the batch.
            batch.as_array_mut().unwrap().insert(0, json!({"title":"Earlier update","refs":[SOURCE]}));
            vec!["blocker", reason]
        } else {
            vec![reason]
        };
        let got = proposals(&f, batch, record.clone(), answers).await;
        if keys.len() == 1 {
            let check = f.me.check_for_delivery("run-1").unwrap();
            assert_eq!(check["trace"]["candidates"][0]["status"], "deduped");
            assert_eq!(check["trace"]["candidates"][1]["status"], "selected");
        }
        if keys.len() == 2 {
            assert!(got.is_none(), "a repeated cutoff was posted again");
        } else {
            assert!(got.is_some());
            keys.push(f.me.check_for_delivery("run-1").unwrap().texts("receiptKeys")[0].to_owned());
        }
    }
}

/// Only the matching user report and merchant confirmation quiet the scripted reviewer.
/// Deliberately flag every cancellation, leaving repeat suppression to the host.
fn checkout_attention(context: &Value, order: &Value) -> &'static str {
    let id = order.text("orderId").unwrap();
    let report = format!("I completed {id} through another assistant.");
    let history = context.list("personal");
    if order["status"] == "confirmed" && history.iter().any(|row| row.text("text") == Some(&report)) { "quiet" } else { "blocker" }
}

#[tokio::test]
async fn checkout_completed_elsewhere_stays_quiet_then_each_cancelled_order_alerts_once() {
    let f = fixture();
    let now = bk_base::time::now_ms();
    {
        let mut state = f.ws.write();
        state.settings_mut()["proactive"]["bots"]["b1"]["sweepHours"] = json!(3);
        f.me.agent.sync(&f.ws, &mut state, now);
        let mut request = Message::new("user", "Start checkout A-101.", now - 600_000);
        let mut reply = Message::new("assistant", "Checkout A-101 is pending.", now - 540_000);
        request.run_id = Some("checkout".into());
        reply.run_id = Some("checkout".into());
        let done = Message::new("user", "I completed A-101 through another assistant.", now - 300_000);
        state.push_chat(Chat { id: "shop".into(), bot_id: "b1".into(), time: now, messages: vec![request, reply, done].into(), ..Default::default() });
        state.add_run(Run { id: "checkout".into(), chat_id: "shop".into(), status: "Completed".into(), finished: Some(now - 540_000), ..Default::default() });
    }
    // On both cancellations only the order ID changes. The merchant, price, wording and proposed fact key coincide.
    for (run_id, order, status, expected) in [
        ("confirmation", "A-101", "confirmed", "rejected"),
        ("cancel-a", "A-101", "cancelled", "selected"),
        ("retry-a", "A-101", "cancelled", "deduped"),
        ("cancel-b", "B-102", "cancelled", "selected"),
        ("retry-b", "B-102", "cancelled", "deduped"),
    ] {
        let wake = f.me.agent.wake(&f.ws, "b1", "manual", bk_base::time::now_ms(), "owner", &json!({})).unwrap();
        assert!(wake.list("evidence").is_empty());
        let (turn, chat) = start_run(&f, &wake, run_id);
        let confirmed = status == "confirmed";
        let title = if confirmed { "Place the order" } else { "Order cancelled. Choose a replacement." };
        let record = json!({"merchant":"Example Shop","amountCents":3200,"orderId":order,"status":status,
            "title":if confirmed { "Order A-101 confirmed" } else { title }});
        let batch = json!([{"title":title,"refs":[SOURCE],"pending":confirmed,"factKey":"example-shop-3200"}]);
        let posted = check_with_record(&f, &turn, batch, record, vec!["checkout"]).await;
        let check = f.me.check_for_delivery(run_id).unwrap();
        let candidate = &check["trace"]["candidates"][0];
        assert_eq!(candidate["status"], expected, "{run_id}");
        assert_eq!(posted.as_deref(), (expected == "selected").then_some(title), "{run_id}");
        if confirmed {
            assert_eq!(candidate["reason"], "no_action_due");
            assert!(check["receiptKeys"].is_null());
            assert!(f.reviewer.packets.lock().unwrap()[0]["context"]["personal"].to_string().contains("Checkout A-101 is pending."));
        }
        // Settle each run so the next check encounters the persisted receipts and alert history.
        {
            let mut state = f.ws.write();
            assert!(f.ws.active.end(&mut state, &turn));
            let run = state.run_mut(run_id).unwrap();
            run.status = "Completed".into();
            run.finished = Some(bk_base::time::now_ms());
            if posted.is_some() {
                assert!(f.me.agent.authorize_delivery(&f.ws, &mut state, "b1", "owner", run_id));
                state.run_mut(run_id).unwrap().extra.put("delivery", json!({"chatId":"shop"}));
            } else {
                run.extra.put("silent", true);
            }
        }
        f.ws.tell(bk_core::Event::Told { name: "proactive.turn", about: json!({"chatId":chat,"runId":run_id,"proactiveCheck":wake}) });
    }
    let state = f.ws.read();
    let gate = &state.key("proactive")["bots"]["b1"]["people"]["owner"];
    assert_eq!(gate["pings"], 2);
    assert_eq!(gate.list("alerts").iter().map(|alert| alert["runId"].clone()).collect::<Vec<_>>(), [json!("cancel-b"), json!("cancel-a")]);
}
