//! A message added to a reply under way, and the words of the old reply around it.
//!
//! The harness says that it took the message in answer to a call. What the model still said before it read the message
//! comes with the events, before that answer or after it.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_proto::session::{call, tell};
use common::{Host, Play, pairs, says, start};
use tokio::sync::Semaphore;

const OLD: [&str; 4] = ["Considering ", "red ", "or ", "blue "];

fn delta(text: &str) -> (&'static str, Value) {
    ("assistant.message_delta", json!({"deltaContent": text}))
}

/// The model has the message now. `cut`: the reply before it was cut off for it.
fn read(cut: bool) -> (&'static str, Value) {
    ("user.message", json!({"delivery": "steering", "interrupted": cut}))
}

struct Reply {
    host: Host,
    gate: Arc<Semaphore>,
    sent: bk_core::Sent,
    turn: String,
    _folder: tempfile::TempDir,
}

/// A chat whose reply has begun with these events.
async fn begun(events: Vec<(&'static str, Value)>, last: &str) -> Reply {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let last = last.to_owned();
    let opening: String = events.iter().filter_map(|(_, data)| data.text("deltaContent")).collect();
    let play = move |_: &str, _: &str| -> Play { says(last.clone()).after(events.clone()).when(&held).steerable() };
    let host = start(folder.path(), &["c"], play);
    let sent = host.send("c", "Choose red or blue.");
    // The fixture announces STEERABLE before it sends the opening words. A steer
    // at that instant would precede the very reply these cases are interrupting.
    host.until("the opening words arrived and the turn takes messages", |host| {
        host.ws.active.get("c").is_some_and(|turn| {
            let state = turn.state();
            state.steer.is_some() && state.live.stream == opening
        })
    })
    .await;
    let turn = host.harness.called(call::SEND)[0].text("turn").unwrap().to_owned();
    Reply { host, gate, sent, turn, _folder: folder }
}

impl Reply {
    async fn hears(&self, events: impl IntoIterator<Item = (&'static str, Value)>) {
        for (kind, data) in events {
            self.host.engine.heard(&self.host.ws, tell::EVENT, json!({"sessionId": "c", "turn": self.turn, "type": kind, "data": data})).await;
        }
    }

    /// Adds a message and waits until it is in the chat.
    async fn add(&self, text: &str) {
        self.host.send_with("c", text, json!({"delivery": "steer"}));
        self.is_added(text).await;
    }

    async fn is_added(&self, text: &str) {
        self.host.until("it was added", |host| host.said("c").iter().any(|(_, said)| said == text)).await;
    }

    fn live(&self) -> String {
        self.host.shown("streams").text("c").unwrap_or_default().to_owned()
    }

    /// The chat once the reply is over.
    async fn ends(self) -> Vec<(String, String)> {
        self.gate.add_permits(1);
        self.sent.finished().await.unwrap();
        self.host.quiet().await;
        self.host.said("c")
    }
}

/// However late the harness's answer or the old reply's words are, the chat reads the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_words_of_a_reply_that_was_cut_off_never_begin_the_next_one() {
    let mut order = OLD.map(delta).to_vec();
    order.extend([read(true), delta("Gre"), delta("en.")]);
    // The answer to the call comes behind so many of these events.
    for at in 1..=order.len() {
        let reply = begun(vec![order[0].clone()], "Green.").await;
        let answer = reply.host.harness.hold_steers();
        reply.host.send_with("c", "Choose green.", json!({"delivery": "steer"}));
        reply.host.until("the harness was asked", |host| !host.harness.called(call::STEER).is_empty()).await;
        reply.hears(order[1..at].to_vec()).await;
        answer.add_permits(1);
        reply.is_added("Choose green.").await;
        reply.hears(order[at..].to_vec()).await;
        assert_eq!(reply.live(), "Green.", "answered behind {at}");
        let expected = pairs(&[("user", "Choose red or blue."), ("assistant", "Considering red or blue"), ("user", "Choose green."), ("assistant", "Green.")]);
        assert_eq!(reply.ends().await, expected, "answered behind {at}");
    }
}

/// A reply that isn't cut off goes on under the message, where the person saw it. The answer to the message is its own.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reply_that_goes_on_past_a_message_is_not_part_of_the_answer_to_it() {
    let reply = begun(vec![delta(OLD[0])], "Considering red or blue \n\nGreen.").await;
    reply.add("Choose green.").await;
    reply.hears([delta(OLD[1]), delta(OLD[2]), delta(OLD[3])]).await;
    assert_eq!(reply.live(), "red or blue ");
    reply.hears([read(false), delta("\n\n"), delta("Green.")]).await;
    let expected = pairs(&[
        ("user", "Choose red or blue."),
        ("assistant", "Considering"),
        ("user", "Choose green."),
        ("assistant", "red or blue"),
        ("assistant", "Green."),
    ]);
    assert_eq!(reply.ends().await, expected);
}

/// Each message ends what came before it, once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_of_two_messages_has_its_own_answer() {
    let reply = begun(vec![delta(OLD[0])], "Yellow.").await;
    reply.add("Choose green.").await;
    reply.add("No, yellow.").await;
    reply.hears([delta(OLD[1]), read(true), delta("Gre"), read(true), delta("Yellow.")]).await;
    let expected = pairs(&[
        ("user", "Choose red or blue."),
        ("assistant", "Considering red"),
        ("user", "Choose green."),
        ("user", "No, yellow."),
        ("assistant", "Gre"),
        ("assistant", "Yellow."),
    ]);
    assert_eq!(reply.ends().await, expected);

    // The second one goes out while the first isn't read yet. The answer to the first ends where the second is added, or
    // where the model has the second.
    let first = [delta(OLD[1]), read(true), delta("Gre")];
    let second = [read(true), delta("Yellow.")];
    for early in [true, false] {
        let reply = begun(vec![delta(OLD[0])], "Yellow.").await;
        reply.add("Choose green.").await;
        let answer = reply.host.harness.hold_steers();
        reply.host.send_with("c", "No, yellow.", json!({"delivery": "steer"}));
        reply.host.until("the harness was asked", |host| host.harness.called(call::STEER).len() == 2).await;
        reply.hears(first.clone()).await;
        if early {
            reply.hears(second.clone()).await;
        }
        answer.add_permits(1);
        reply.is_added("No, yellow.").await;
        if !early {
            reply.hears(second.clone()).await;
        }
        let expected = pairs(&[
            ("user", "Choose red or blue."),
            ("assistant", "Considering red"),
            ("user", "Choose green."),
            ("assistant", "Gre"),
            ("user", "No, yellow."),
            ("assistant", "Yellow."),
        ]);
        assert_eq!(reply.ends().await, expected, "early: {early}");
    }
}

/// Work between the message and its reading ends the text before it: late words are not put into that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn late_words_behind_a_tool_stay_behind_it() {
    let reply = begun(vec![delta(OLD[0])], "Green.").await;
    reply.add("Choose green.").await;
    let tool = json!({"toolCallId": "t1", "toolName": "shell", "arguments": {"command": "ls"}});
    let done = json!({"toolCallId": "t1", "success": true, "result": {"content": "a.txt"}});
    reply.hears([delta(OLD[1]), ("tool.execution_start", tool), ("tool.execution_complete", done), delta("One file"), read(true), delta("Green.")]).await;
    let expected = pairs(&[
        ("user", "Choose red or blue."),
        ("assistant", "Considering"),
        ("user", "Choose green."),
        ("assistant", "red"),
        ("assistant", "One file"),
        ("assistant", "Green."),
    ]);
    assert_eq!(reply.ends().await, expected);
}

/// A wait for work already started is a boundary with no new tool step. Assert what
/// the clients receive, including the persisted roles that Host::said leaves out.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_and_its_addendum_survive_a_wait_after_a_clarification() {
    let case: Value = serde_json::from_str(include_str!("../../../../contracts/answer-delivery.json")).unwrap();
    let rows = case.list("messages");
    let part = |i: usize| {
        let text = rows[i + 3].text("text").unwrap();
        let length = case["replyLengths"][i].as_u64().unwrap() as usize;
        format!("{text}{}", ".".repeat(length - text.len()))
    };
    let (proposal, note) = (part(0), part(1));
    let reply = begun(vec![delta(rows[1].text("text").unwrap())], &note).await;
    reply.add(rows[2].text("text").unwrap()).await;
    let snapshot = ("assistant.message", json!({"messageId":"note","content":note}));
    reply
        .hears([
            read(true),
            ("tool.execution_start", json!({"toolCallId":"read-plan","toolName":"read","arguments":{"filePath":"plan.md"}})),
            ("tool.execution_complete", json!({"toolCallId":"read-plan","success":true,"result":{"content":"Plan"}})),
            ("assistant.message_delta", json!({"messageId":"proposal","deltaContent":proposal})),
            ("session.background_wait", json!({"count":1})),
            ("session.background_resumed", json!({})),
            ("assistant.message_delta", json!({"messageId":"note","deltaContent":note})),
            snapshot.clone(),
            snapshot,
            ("assistant.message", json!({"messageId":"proposal","content":proposal})),
        ])
        .await;
    assert_eq!(reply.live(), note);
    reply.gate.add_permits(1);
    reply.sent.finished().await.unwrap();
    reply.host.quiet().await;
    assert_eq!(reply.host.harness.called(call::SEND).len(), 1);
    reply.host.ws.store().flush().await.unwrap();
    let check = |host: &Host| {
        let state = host.ws.read();
        let chat = state.chat("c").unwrap();
        let messages = &chat.messages;
        assert_eq!(messages.len(), rows.len());
        for (i, expected) in rows.iter().enumerate() {
            let m = messages.get(i).unwrap();
            assert_eq!(m.role, expected["role"]);
            assert_eq!(m.interim, expected["interim"].as_bool(), "interim at {i}");
        }
        let first = messages.get(3).unwrap();
        assert_eq!(first.words(), proposal);
        let last = messages.get(4).unwrap();
        assert_eq!(last.words(), note);
        assert!(first.extra.filled("answerGroup").is_some());
        assert_eq!(first.extra.get("answerGroup"), last.extra.get("answerGroup"));
        assert_eq!(bk_core::rules::run_answer(chat, first.run_id.as_deref().unwrap()).unwrap().text, format!("{proposal}\n\n{note}"));
    };
    check(&reply.host);
    let saved = tempfile::tempdir().unwrap();
    common::cut_off(&reply.host, saved.path());
    check(&common::open(saved.path(), &common::Scripted::new(|_, _| unreachable!())));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn explicit_progress_stays_in_work_after_a_wait() {
    for final_text in ["Yes", "[SILENT]"] {
        let reply = begun(vec![delta(&"still working ".repeat(700))], final_text).await;
        reply.hears([("session.background_wait", json!({"phase":"commentary"})), ("session.background_resumed", json!({})), delta(final_text)]).await;
        reply.gate.add_permits(1);
        reply.sent.clone().finished().await.unwrap();
        reply.host.quiet().await;
        let run = reply.host.run(&reply.sent);
        assert_eq!(run.extra.yes("silent"), final_text == "[SILENT]");
        assert_eq!(run.extra.yes("noOutput"), final_text == "[SILENT]");
        let state = reply.host.ws.read();
        let messages = &state.chat("c").unwrap().messages;
        assert_eq!(messages.get(1).unwrap().interim, Some(true));
        assert_eq!(messages.len(), if final_text == "Yes" { 3 } else { 2 });
        if final_text == "Yes" {
            assert_eq!(messages.last().unwrap().words(), "Yes");
            assert_eq!(messages.last().unwrap().interim, None);
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_announced_wait_and_commentary_before_a_card_are_both_progress() {
    for (progress, events) in [
        (
            "Noted. I am waiting for the command to finish.",
            [("session.background_wait", json!({"count":1, "progress":true})), ("session.background_resumed", json!({}))],
        ),
        (
            "Drawing a card.",
            [
                ("tool.execution_start", json!({"toolName":"render_card","toolCallId":"card","arguments":{},"phase":"commentary"})),
                ("tool.execution_complete", json!({"toolCallId":"card","success":true,"result":{"content":"Shown"}})),
            ],
        ),
    ] {
        let reply = begun(vec![delta(progress)], "Received the result.").await;
        reply.hears(events).await;
        reply.hears([delta("Received the result.")]).await;
        reply.gate.add_permits(1);
        reply.sent.finished().await.unwrap();
        reply.host.quiet().await;
        let state = reply.host.ws.read();
        let messages = &state.chat("c").unwrap().messages;
        assert_eq!(messages.len(), 3);
        assert_eq!(messages.get(1).unwrap().interim, Some(true));
        assert_eq!(messages.last().unwrap().interim, None);
        assert_eq!(messages.last().unwrap().words(), "Received the result.");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_or_changing_the_request_while_waiting_never_promotes_the_draft() {
    for stopped in [true, false] {
        let reply = begun(vec![delta("Red.")], "Green.").await;
        reply.hears([("session.background_wait", json!({"phase":"final_answer"}))]).await;
        if stopped {
            reply.host.ws.engine().stop(&reply.host.ws, "c", bk_base::Map::new()).await.unwrap();
        } else {
            reply.add("Choose green.").await;
            reply.hears([read(true), delta("Green.")]).await;
            reply.gate.add_permits(1);
        }
        reply.sent.finished().await.unwrap();
        reply.host.quiet().await;
        let state = reply.host.ws.read();
        let messages = &state.chat("c").unwrap().messages;
        assert_eq!(messages.get(1).unwrap().interim, Some(true));
        assert!(messages.iter().all(|m| !m.extra.has("answerGroup")));
        if !stopped {
            assert_eq!(messages.last().unwrap().words(), "Green.");
            assert_eq!(messages.last().unwrap().interim, None);
        }
    }
}
