//! What a check reads of a long history: a chat of a hundred thousand messages is read from its end alone, and ten thousand
//! runs are cut down to the few the signals can raise, with the signals the same as from all of them.

use std::collections::HashSet;
use std::sync::Arc;

use bk_base::{Json, JsonMut, Value, json};
use bk_core::{Headless, Opening, Workspace};
use bk_proactive::check::{Check, signal_runs};
use bk_proactive::context::{READ_OF_A_RUN, Sources, current_context, personal_evidence, said_lately};
use bk_proactive::learning::signal_pointer;
use bk_proactive::outside::{Alone, Around};
use bk_proactive::signals::{Scope, signals};
use bk_proactive::{Links, Proactively, install_with};
use bk_state::{Bot, Chat, Doc, List, Message, Run, State};
use tokio_util::sync::CancellationToken;

const MESSAGES: usize = 100_000;
const RUNS: usize = 10_000;
const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

fn open(dir: &std::path::Path) -> Arc<Workspace> {
    let opening = Opening { dir: dir.into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    Workspace::open(opening).expect("a workspace")
}

fn run(fields: Value) -> Run {
    Run::from_map(fields.as_object().cloned().unwrap_or_default())
}

/// The runs of the history: many that finished long ago, and the few that matter.
fn runs(now: i64) -> Vec<Run> {
    let old = now - 10 * DAY;
    let mut out: Vec<Run> = (0..RUNS - 12)
        .map(|at| run(json!({"id": format!("old-{at}"), "chatId": "main", "botId": "b1", "time": old, "finished": old + 1000, "status": "Completed"})))
        .collect();
    out.extend([
        run(json!({"id": "fresh-fail", "chatId": "main", "time": now - 2 * HOUR, "finished": now - HOUR, "status": "Failed", "scheduleId": "s1",
            "title": "Water report", "detail": "No reply from the service"})),
        run(json!({"id": "fresh-stop", "chatId": "other", "time": now - 3 * HOUR, "finished": now - 2 * HOUR, "status": "Completed", "stoppedOpen": true,
            "plan": {"open": ["a", "b"], "done": ["c"]}, "title": "Tidy up"})),
        run(json!({"id": "passed", "chatId": "main", "time": now - 5 * HOUR, "finished": now - 4 * HOUR, "status": "Completed", "stoppedOpen": true,
            "plan": {"open": ["a"]}, "title": "Passed"})),
        run(json!({"id": "after", "chatId": "main", "time": now - 3 * HOUR, "finished": now - 3 * HOUR + 1000, "status": "Completed"})),
        run(json!({"id": "old-fail", "chatId": "third", "time": old, "finished": old + 1000, "status": "Needs you", "taskId": "t1", "title": "Old task"})),
        run(json!({"id": "old-stopped", "chatId": "fourth", "time": old, "finished": old + 1000, "status": "Completed", "stoppedOpen": true,
            "plan": {"open": ["a", "b", "c"]}, "title": "Wanted again"})),
        run(json!({"id": "old-stopped-2", "chatId": "fifth", "time": old, "finished": old + 1000, "status": "Completed", "stoppedOpen": true,
            "plan": {"open": ["a"]}, "title": "Superseded"})),
        run(json!({"id": "newer-than-old-stopped-2", "chatId": "fifth", "time": old + 2000, "finished": old + 3000, "status": "Completed"})),
        run(json!({"id": "u-run-a", "chatId": "main", "time": old, "finished": old + 1000, "status": "Completed"})),
        run(json!({"id": "u-run-b", "chatId": "main", "time": old, "finished": old + 1000, "status": "Completed"})),
        run(json!({"id": "unfinished", "chatId": "main", "time": now - 6 * DAY, "status": "Working", "stoppedOpen": true, "plan": {"open": 2}})),
        run(json!({"id": "no-time-at-all", "chatId": "main", "time": 0, "status": "Failed", "scheduleId": "s1"})),
    ]);
    out
}

fn chat(id: &str, messages: Vec<Message>) -> Chat {
    Chat { id: id.into(), bot_id: "b1".into(), messages: messages.into(), ..Chat::default() }
}

/// A long conversation, the person's turns even and the bot's odd, of which only the last two exchanges are tied to runs.
fn history(now: i64) -> Vec<Message> {
    (0..MESSAGES)
        .map(|at| {
            let mut message = Message::new(if at % 2 == 0 { "user" } else { "assistant" }, format!("message {at}"), now - 3 * HOUR - (MESSAGES - at) as i64);
            if at >= MESSAGES - 4 {
                message.run_id = Some(if at < MESSAGES - 2 { "u-run-a" } else { "u-run-b" }.into());
            }
            message
        })
        .collect()
}

/// A workspace saved with a long history and reopened, so that none of it is in memory.
async fn deferred(now: i64) -> (tempfile::TempDir, Arc<Workspace>) {
    let dir = tempfile::tempdir().expect("a folder");
    {
        let ws = open(dir.path());
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot::from_map(json!({"id": "b1", "name": "Scout", "role": "Looks out"}).as_object().cloned().unwrap_or_default()));
            state.push_chat(chat("main", history(now)));
            for other in ["other", "third", "fourth", "fifth"] {
                state.push_chat(chat(other, vec![Message::new("user", "hello", now - 9 * DAY)]));
            }
            for run in runs(now) {
                state.add_run(run);
            }
        }
        ws.store().stop().await.expect("saved");
    }
    let ws = open(dir.path());
    {
        let state = ws.read();
        let held = state.chat("main").map(|chat| (chat.messages.len(), chat.messages.in_memory()));
        assert!(matches!(held, Some((MESSAGES, small)) if small < 100), "{held:?}");
        assert_eq!(state.runs().len(), RUNS);
    }
    (dir, ws)
}

/// What of a chat is in memory: its first and last place, and how many rows.
fn in_memory(ws: &Workspace, id: &str) -> (usize, usize, usize) {
    let state = ws.read();
    let loaded: Vec<usize> = state.chat(id).expect("the chat").messages.loaded().map(|(at, _)| at).collect();
    (loaded.iter().copied().min().unwrap_or(usize::MAX), loaded.iter().copied().max().unwrap_or(0), loaded.len())
}

fn everything(runs: &List<Run>) -> Vec<Value> {
    runs.iter().map(|run| Value::Object(Doc::to_map(run))).collect()
}

fn keys(list: &[Value]) -> Vec<String> {
    list.iter().map(|signal| signal.text("key").unwrap_or_default().to_owned()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_hundred_thousand_messages_are_read_from_their_end_alone() {
    let now = bk_base::time::now_ms();
    let (_dir, ws) = deferred(now).await;
    let facts = {
        let state = ws.read();
        let from = Sources { ws: &ws, state: &state, around: &Alone };
        personal_evidence(&from, "b1", "owner", false, now)
    };
    let chat_facts: Vec<(&str, i64)> = facts
        .iter()
        .filter(|fact| fact.text("kind") == Some("chat") && fact.at("source").text("chatId") == Some("main"))
        .map(|fact| (fact.text("text").unwrap_or_default(), fact.at("source").whole("message").unwrap_or(-1)))
        .collect();
    assert_eq!(
        chat_facts,
        [("Person: message 99996 / Earlier bot reply: message 99997", 99_996), ("Person: message 99998 / Earlier bot reply: message 99999", 99_998)]
    );
    let (first, last, held) = in_memory(&ws, "main");
    // The tail is in memory, and of the earlier rows the one page that holds the last 24.
    assert!(first >= MESSAGES - 24 - 128 && last == MESSAGES - 1 && held <= 6 + 128, "{first}..{last}, {held} rows");
    // A conversation still going keeps its own turn: it is left whole and only the end of it is read.
    let facts = {
        let state = ws.read();
        let from = Sources { ws: &ws, state: &state, around: &Alone };
        personal_evidence(&from, "b1", "owner", true, now)
    };
    assert!(facts.iter().any(|fact| fact.text("text") == Some("Person: message 99998 / Earlier bot reply: message 99999")));
    // A copy with the little that is read of a turn gives the same.
    let copy = ws.store().copy(&READ_OF_A_RUN);
    assert_eq!(current_context(&Sources { ws: &ws, state: &copy, around: &Alone }, "b1", "owner", now), facts);
    assert!(in_memory(&ws, "main").0 >= MESSAGES - 24 - 128);
}

/// The newest things a person said are the beginning of all of them, also when some are left out or said twice.
#[tokio::test(flavor = "multi_thread")]
async fn what_was_said_lately_is_the_beginning_of_everything() {
    let now = bk_base::time::now_ms();
    let dir = tempfile::tempdir().expect("a folder");
    let ws = open(dir.path());
    {
        let mut state = ws.write();
        for chat in 0..30i64 {
            // Every third repeats itself, every fifth says exactly where somebody is, and every seventh is a bot's alone.
            let text = |at: i64| match chat {
                _ if chat % 3 == 0 => "The same again".to_owned(),
                _ if chat % 5 == 0 => format!("I am at 52.52{at}01, 13.40495 now"),
                _ => format!("Chat {chat}, message {at}"),
            };
            let role = |at: i64| if chat % 7 != 0 && at % 2 == 0 { "user" } else { "assistant" };
            let messages: Vec<Message> = (0..8).map(|at| Message::new(role(at), text(at), now - (chat + 1) * 3_600_000 + at)).collect();
            state.push_chat(Chat { id: format!("c{chat}"), bot_id: "b1".into(), time: now - chat, messages: messages.into(), ..Chat::default() });
        }
    }
    let state = ws.read();
    let from = Sources { ws: &ws, state: &state, around: &Alone };
    let all: Vec<String> = current_context(&from, "b1", "owner", now)
        .iter()
        .filter(|fact| fact.text("kind") == Some("chat"))
        .filter_map(|fact| fact.text("text").map(str::to_owned))
        .collect();
    assert!((20..50).contains(&all.len()) && all[0] == "Chat 1, message 4", "{all:?}");
    for most in [1, 2, 3, 10, 24, 500] {
        assert_eq!(said_lately(&from, "b1", "owner", now, most), all[..most.min(all.len())], "{most}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn ten_thousand_runs_give_the_signals_of_all_of_them() {
    let now = bk_base::time::now_ms();
    let all = runs(now);
    assert_eq!(all.len(), RUNS);
    let state = {
        let mut state = State::default();
        for run in all.iter().rev().cloned() {
            state.add_run(run);
        }
        state
    };
    assert_eq!(state.runs().len(), RUNS);
    let every = |_: &Value| true;
    let scope = Scope { run: &every, task: &every, request: &every };
    let pointer = |entity: &str, id: &str| signal_pointer(&json!({"signalMeta": {"entity": entity, "runId": id}}));
    type Case<'a> = (&'a str, HashSet<String>, Vec<String>, Vec<&'a str>);
    let cases: Vec<Case> = vec![
        ("nothing asked for", HashSet::new(), vec![], vec!["run:fresh-fail", "stopped:fresh-stop"]),
        ("a key kept", HashSet::from(["run:old-fail".to_owned()]), vec![], vec!["run:fresh-fail", "run:old-fail", "stopped:fresh-stop"]),
        (
            "runs to look at again",
            HashSet::new(),
            vec![pointer("turn", "old-stopped"), pointer("turn", "old-stopped-2"), pointer("turn", "no-such-run")],
            vec!["run:fresh-fail", "stopped:fresh-stop", "stopped:old-stopped"],
        ),
        (
            "both",
            HashSet::from(["stopped:old-stopped-2".to_owned(), "run:old-fail".to_owned()]),
            vec![pointer("turn", "old-stopped")],
            vec!["run:fresh-fail", "run:old-fail", "stopped:fresh-stop", "stopped:old-stopped"],
        ),
    ];
    for (name, keep, revisiting, want) in cases {
        let full = signals(&everything(state.runs()), &[], &[], &["runs"], now, &scope, &keep, &revisiting);
        let cut = signal_runs(&state, now, &keep, &revisiting);
        let few = signals(&cut, &[], &[], &["runs"], now, &scope, &keep, &revisiting);
        let mut got = keys(&few);
        got.sort();
        assert_eq!(got, want, "{name}");
        assert_eq!(few, full, "{name}");
        assert!(cut.len() <= 20, "{name}: {} of {RUNS} runs were kept", cut.len());
    }
}

/// A host that finds the conversation of a routine, as a real one does.
struct Routines;

impl Around for Routines {
    fn routine_create(&self, state: &mut State, fields: &Value, now: i64, created_by: Option<&str>) -> bk_base::Result<String> {
        let entry = json!({"id": "s1", "routine": true, "name": fields.at("name"), "cron": fields.at("cadence").at("cron"), "timezone": fields.at("timezone"),
            "deliver": fields.at("deliver"), "enabled": true, "nextAt": now + 60_000});
        let mut chat = json!({"id": "routine-1", "botId": fields.at("botId"), "title": fields.at("name"), "messages": [], "schedules": [entry]});
        if let Some(person) = created_by {
            chat.as_object_mut().map(|chat| chat.insert("createdBy".into(), person.into()));
        }
        state.push_chat(Chat::from_map(chat.as_object().cloned().unwrap_or_default()));
        Ok("routine-1".into())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wake_and_a_refresh_read_neither_all_the_messages_nor_all_the_runs() {
    let now = bk_base::time::now_ms();
    let (_dir, ws) = deferred(now).await;
    let mut registry = bk_core::Registry::default();
    let me: Arc<Proactively> = install_with(&ws, &mut registry, Links { around: Arc::new(Routines), ..Links::default() });
    {
        let mut guard = ws.write();
        let state: &mut State = &mut guard;
        let config = json!({"enabled": true, "setUp": true, "every": 30, "watch": ["context", "runs"], "people": {"owner": {"on": true}}});
        state.settings_mut().put("proactive", json!({"enabled": true, "bots": {"b1": config}}));
        me.agent.sync(&ws, state, now);
    }
    #[cfg(debug_assertions)]
    let reads = (ws.store().message_page_reads(), ws.store().message_page_reads_held());
    let check = me.agent.wake(&ws, "b1", "manual", now, "owner", &json!({})).expect("a check");
    #[cfg(debug_assertions)]
    {
        assert!(ws.store().message_page_reads() > reads.0, "what was said came from disk");
        assert_eq!(ws.store().message_page_reads_held(), reads.1, "everyone waited while it was read");
    }
    let evidence = check.list("evidence");
    let ids = |kind: &str| -> Vec<&str> { evidence.iter().filter(|fact| fact.text("kind") == Some(kind)).filter_map(|fact| fact.text("text")).collect() };
    let chats = ids("chat");
    assert!(chats.contains(&"Person: message 99998 / Earlier bot reply: message 99999"), "{evidence:?}");
    let signals: Vec<&str> = ids("signal");
    assert!(signals.iter().any(|text| text.contains("Water report")) && signals.iter().any(|text| text.contains("Tidy up")), "{signals:?}");
    assert!(!signals.iter().any(|text| text.contains("Wanted again") || text.contains("Passed")), "{signals:?}");
    let (first, _, held) = in_memory(&ws, "main");
    assert!(first >= MESSAGES - 24 - 128 && held <= 6 + 128, "a wake read {held} messages from {first}");

    let mut check = Check::new(check);
    let kept = {
        let mut guard = ws.write();
        let state: &mut State = &mut guard;
        me.agent.refresh_evidence(&ws, state, "b1", &mut check)
    };
    assert!(kept, "nothing was dropped: {:?}", check.v.list("evidence"));
    let (first, _, held) = in_memory(&ws, "main");
    assert!(first >= MESSAGES - 24 - 128 && held <= 6 + 128, "a refresh read {held} messages from {first}");
}
