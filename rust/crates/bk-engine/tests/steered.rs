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
    begun_for("Choose red or blue.", events, last.into()).await
}

async fn begun_for(prompt: &str, events: Vec<(&'static str, Value)>, last: String) -> Reply {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let opening: String = events.iter().filter_map(|(_, data)| data.text("deltaContent")).collect();
    let play = move |_: &str, _: &str| -> Play { says(last.clone()).after(events.clone()).when(&held).steerable() };
    let host = start(folder.path(), &["c"], play);
    let sent = host.send("c", prompt);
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

/// The wait, rather than another call, cuts the proposal. Inspect persisted roles *before* a client
/// sees them. A repeated whole snapshot after the cut must not start a second copy of the proposal.
fn work(id: &str) -> [(&'static str, Value); 2] {
    [
        ("tool.execution_start", json!({"toolCallId":id,"toolName":"read","arguments":{"path":"options"}})),
        ("tool.execution_complete", json!({"toolCallId":id,"success":true,"result":{"content":"ok"}})),
    ]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wait_preserves_the_whole_terminal_answer_after_a_clarification_and_reload() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../contracts/answer-delivery.json")).unwrap();
    let part = |name: &str| {
        let text = fixture.text(name).unwrap_or(name);
        let len = fixture.whole(&format!("{name}Length")).unwrap_or(text.len() as i64) as usize;
        text.repeat(len.div_ceil(text.len()))[..len].to_owned()
    };
    for case in fixture.list("cases") {
        let first = part(case["parts"][0].as_str().unwrap());
        let last = part(case["parts"][1].as_str().unwrap());
        let expected: Vec<_> = case.list("visible").iter().map(|p| part(p.as_str().unwrap())).collect();
        let reply = begun_for(&part("request"), vec![delta(&part("progress"))], last.clone()).await;
        let ws = reply.host.ws.clone();
        let view = json!({"kind":"question","title":part("question"),"choices":[part("clarification")],"freeform":false});
        let ask = tokio::spawn(async move {
            ws.asks
                .request_as(
                    &ws,
                    "q1".into(),
                    bk_core::Asking {
                        chat: "c".into(),
                        bot: "ada".into(),
                        turn: ws.active.get("c"),
                        view: view.as_object().unwrap().clone(),
                        ..Default::default()
                    },
                )
                .await
        });
        reply.host.until("the question", |h| h.ws.asks.view("q1").is_some()).await;
        let ws = &reply.host.ws;
        let person = bk_core::Responder { human: true, local: true, ..bk_core::Responder::host() };
        ws.asks.respond(ws, "q1", json!({"action":"answer","value":part("clarification")}), &person).unwrap();
        assert_eq!(ask.await.unwrap()["value"], part("clarification"));
        reply.hears(work("checking")).await;
        let whole = json!({"messageId":"one","content":first,"phase":case["phase"]});
        reply
            .hears([
                ("assistant.message_delta", json!({"messageId":"one","deltaContent":first,"phase":case["phase"]})),
                ("assistant.message", whole.clone()),
                ("session.background_wait", json!({"count":1,"progressOnly":case["progressOnly"]})),
                ("session.background_resumed", json!({})),
                ("assistant.message", whole),
            ])
            .await;
        if case.yes("work") {
            reply.hears(work("later")).await;
        }
        reply.hears([("assistant.message", json!({"messageId":"two","content":last}))]).await;
        reply.gate.add_permits(1);
        reply.sent.clone().finished().await.unwrap();
        reply.host.quiet().await;
        assert_eq!(reply.host.harness.called(call::SEND).len(), 1);
        let check = |host: &Host| {
            let state = host.ws.read();
            let chat = state.chat("c").unwrap();
            let answers: Vec<_> = chat.messages.iter().filter(|m| m.role == "assistant" && m.interim != Some(true)).map(|m| m.words()).collect();
            assert_eq!(answers.iter().map(|s| s.len()).collect::<Vec<_>>(), expected.iter().map(String::len).collect::<Vec<_>>(), "{case}");
            assert_eq!(answers, expected);
            assert_eq!(chat.messages.iter().filter(|m| m.words() == first).count(), 1);
        };
        check(&reply.host);
        reply.host.ws.store().flush().await.unwrap();
        let Reply { host, _folder: saved, .. } = reply;
        drop(host);
        check(&common::open(saved.path(), &common::Scripted::new(|_, _| panic!("reload must not send"))));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn progress_between_final_items_preserves_both_parts_and_stays_out_of_the_handoff() {
    for wait in [false, true] {
        let r = begun(vec![], "Plan\n\nChecking.\n\nCost").await;
        for (id, text, phase) in [("first", "Plan", "final_answer"), ("work", "Checking.", "commentary"), ("last", "Cost", "final_answer")] {
            r.hears([
                ("assistant.message_delta", json!({"messageId":id,"deltaContent":text})),
                ("assistant.message_phase", json!({"messageId":id,"phase":phase})),
            ])
            .await;
            if wait && id == "first" {
                r.hears([("session.background_wait", json!({"count":1})), ("session.background_resumed", json!({}))]).await;
            }
        }
        r.gate.add_permits(1);
        r.sent.clone().finished().await.unwrap();
        r.host.quiet().await;
        assert_eq!(r.host.harness.called(call::SEND).len(), 1);
        let state = r.host.ws.read();
        let chat = state.chat("c").unwrap();
        let assistant: Vec<_> = chat.messages.iter().filter(|m| m.role == "assistant").collect();
        assert_eq!(
            assistant.iter().map(|m| (m.words(), m.interim == Some(true))).collect::<Vec<_>>(),
            [("Plan", false), ("Checking.", true), ("Cost", false)],
            "wait={wait}"
        );
        assert_eq!(assistant.last().unwrap().extra.whole("answerPartCount"), Some(2));
        let whole = bk_core::rules::complete_answer(chat, assistant[0].run_id.as_deref().unwrap()).unwrap();
        assert_eq!(whole.text(), "Plan\n\nCost");
        assert_eq!(whole.parts.len(), 2);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_complete_snapshot_can_mark_progress_without_a_separate_phase_event() {
    for final_note in [true, false] {
        let response = if final_note { "Plan\n\nChecking.\n\nCost" } else { "Plan\n\nChecking." };
        let r = begun(vec![], response).await;
        let plan = json!({"messageId":"plan","content":"Plan","phase":"final_answer"});
        let progress = json!({"messageId":"work","content":"Checking.","phase":"commentary"});
        let note = json!({"messageId":"note","content":"Cost","phase":"final_answer"});
        r.hears([
            ("assistant.message", plan.clone()),
            ("assistant.message", progress.clone()),
            ("assistant.message", plan),
            ("assistant.message", progress.clone()),
        ])
        .await;
        if final_note {
            r.hears([("assistant.message", note), ("assistant.message", progress)]).await;
        }
        r.gate.add_permits(1);
        r.sent.clone().finished().await.unwrap();
        r.host.quiet().await;
        assert_eq!(r.host.harness.called(call::SEND).len(), 1);
        let state = r.host.ws.read();
        let chat = state.chat("c").unwrap();
        assert_eq!(chat.messages.iter().filter(|m| m.interim == Some(true)).map(|m| m.words()).collect::<Vec<_>>(), ["Checking."]);
        let text = if final_note { "Plan\n\nCost" } else { "Plan" };
        assert_eq!(bk_core::rules::latest_reply(chat).as_deref(), Some(text));
    }
}

/// What the harness is actually asked matters as much as the saved revision.
/// Exercise both a user Retry after a failure and a reconnect after loss of transport.
async fn corrected_failure(disconnected: bool) -> (Host, tempfile::TempDir, String) {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let host = start(folder.path(), &["c"], move |_, _| {
        let error = if disconnected { bk_proto::RpcError::disconnected() } else { bk_proto::RpcError::coded("invalid_request", "This response failed.") };
        Play { error: Some(error), ..Play::default() }.when(&held).steerable()
    });
    let first = host.send("c", "Send a note about Tuesday.");
    host.until("the harness takes corrections", |host| host.ws.active.get("c").is_some_and(|turn| turn.state().steer.is_some())).await;
    for update in ["Make that Thursday.", "Draft only. Do not send."] {
        host.send_with("c", update, json!({"delivery": "steer"}));
        host.until("correction accepted", |host| host.said("c").iter().any(|(_, text)| text == update)).await;
    }
    host.harness.plays(|_, _| says("Here is the draft."));
    gate.add_permits(1);
    first.clone().finished().await.unwrap();
    host.quiet().await;
    let run = host.run(&first);
    assert_eq!(run.extra.at("instructionRevision"), &json!(2));
    assert_eq!(run.ending.as_deref() == Some("failed"), !disconnected);
    (host, folder, run.id)
}

fn assert_correction_reached_the_model(host: &Host) {
    let sent = host.harness.called(call::SEND);
    let input = sent.last().unwrap().at("message");
    let prompt = input.text("prompt").unwrap();
    let mut offset = 0;
    for update in ["Send a note about Tuesday.", "Make that Thursday.", "Draft only. Do not send."] {
        assert_eq!(prompt.matches(update).count(), 1, "missing or repeated instruction in {prompt:?}");
        offset += prompt[offset..].find(update).expect("original and both updates in order") + update.len();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn retry_keeps_the_corrections_with_the_original_request() {
    let (host, _folder, run) = corrected_failure(false).await;
    let retry = host.engine.retry(&host.ws, &run, false).unwrap();
    retry.clone().finished().await.unwrap();
    assert_eq!(host.run(&retry).extra.text("objectiveId"), Some(run.as_str()));
    assert_eq!(host.run(&retry).extra.at("instructionRevision"), &json!(2));
    let shown = host.engine.run_shown(&host.ws, &host.run(&retry));
    for key in ["objectiveId", "instructionRevision", "retriedRevision"] {
        assert!(!shown.has(key), "private retry marker {key} reached the client");
    }
    assert_eq!(host.harness.prompts().len(), 2);
    assert_correction_reached_the_model(&host);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_disconnected_turn_resumes_with_its_accepted_corrections_exactly_once() {
    let (host, _folder, _run) = corrected_failure(true).await;
    assert_eq!(host.harness.prompts().len(), 2);
    assert_correction_reached_the_model(&host);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_queued_retry_keeps_both_corrections_out_of_the_unrelated_turn() {
    let (host, _folder, run) = corrected_failure(false).await;
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    host.harness.plays(move |_, _| says("Ready").when(&held).steerable());
    let other = host.send("c", "Another request.");
    host.until("the other turn can be steered", |host| host.ws.active.get("c").is_some_and(|turn| turn.state().steer.is_some())).await;
    let again = host.engine.retry(&host.ws, &run, false).unwrap();
    assert!(again.queued);
    assert!(host.engine.retry(&host.ws, &run, false).is_err(), "one retry is already waiting");
    host.harness.plays(|_, _| says("Here is the draft."));
    gate.add_permits(1);
    other.finished().await.unwrap();
    host.quiet().await;
    assert_eq!(host.harness.called(call::STEER).len(), 2);
    assert_eq!(host.harness.prompts().len(), 3);
    assert_correction_reached_the_model(&host);
    let state = host.ws.read();
    let retried = state.runs().iter().find(|r| r.extra.text("objectiveId") == Some(&run)).unwrap();
    assert_eq!(retried.extra.at("instructionRevision"), &json!(2));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_retry_cannot_drop_a_correction_that_is_no_longer_available() {
    let (host, _folder, run) = corrected_failure(false).await;
    host.ws.write().run_mut(&run).unwrap().extra.insert("instructionRevision".into(), json!(3));
    assert!(host.engine.retry(&host.ws, &run, false).is_err());
    assert_eq!(host.harness.prompts().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_latest_attempt_supersedes_a_retry_from_an_older_revision() {
    let (host, _folder, run) = corrected_failure(false).await;
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    host.harness
        .plays(move |_, _| Play { error: Some(bk_proto::RpcError::coded("invalid_request", "Could not finish.")), ..Play::default() }.when(&held).steerable());
    let second = host.engine.retry(&host.ws, &run, false).unwrap();
    host.until("retry takes an update", |host| host.ws.active.get("c").is_some_and(|turn| turn.state().steer.is_some())).await;
    assert!(host.engine.retry(&host.ws, &run, false).is_err(), "the attempt is already running");
    host.send_with("c", "Change it to Friday.", json!({"delivery":"steer"}));
    host.until("new date accepted", |host| host.said("c").iter().any(|(_, text)| text == "Change it to Friday.")).await;
    gate.add_permits(1);
    second.clone().finished().await.unwrap();
    host.quiet().await;
    assert!(host.engine.retry(&host.ws, &run, false).is_err(), "the first attempt is stale");
    host.harness.plays(|_, _| says("Here is the draft."));
    let last = host.engine.retry(&host.ws, &host.run(&second).id, false).unwrap();
    last.clone().finished().await.unwrap();
    let latest = host.run(&last);
    assert_eq!(latest.extra.text("objectiveId"), Some(run.as_str()));
    assert_eq!(latest.extra.at("instructionRevision"), &json!(3));
    assert_eq!(host.harness.prompts().len(), 3);
    assert_correction_reached_the_model(&host);
    let prompts = host.harness.prompts();
    let prompt = prompts.last().unwrap();
    assert_eq!(prompt.matches("Change it to Friday.").count(), 1);
    assert!(prompt.find("Draft only.").unwrap() < prompt.find("Change it to Friday.").unwrap());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn retry_never_drops_a_missing_attachment_or_grants_a_guest_the_owners_voice() {
    let (host, folder, run) = corrected_failure(false).await;
    let path = folder.path().join("removed-draft.txt");
    {
        let mut state = host.ws.write();
        let msg = state.chat_mut("c").unwrap().messages.last_mut().unwrap();
        assert_eq!(msg.words(), "Draft only. Do not send.");
        msg.attachments = Some(vec![json!({"kind":"file","path":path})]);
    }
    assert!(host.engine.retry(&host.ws, &run, false).is_err(), "a required attachment is missing");
    {
        let mut state = host.ws.write();
        let msg = state.chat_mut("c").unwrap().messages.last_mut().unwrap();
        msg.attachments = None;
        msg.extra.insert("from".into(), json!({"kind":"guest","linkId":"team","id":"other"}));
    }
    assert!(host.engine.retry(&host.ws, &run, false).is_err(), "different sender");
    assert_eq!(host.harness.prompts().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn retry_preserves_the_source_of_a_team_update() {
    let (host, _folder, run) = corrected_failure(false).await;
    host.ws.write().chat_mut("c").unwrap().messages.get_mut(1).unwrap().extra.insert("from".into(), json!({"kind":"bot","via":"board","name":"Casey"}));
    let sent = host.engine.retry(&host.ws, &run, false).unwrap();
    sent.finished().await.unwrap();
    let prompts = host.harness.prompts();
    let last = prompts.last().unwrap();
    assert!(last.contains("Casey (bot)"));
    assert!(last.contains("> Make that Thursday."));
    assert_correction_reached_the_model(&host);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_submission_cannot_select_an_objective_or_invent_a_retry() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| says("Ready"));
    let run = host.send_with(
        "c",
        "New.",
        json!({
            "objectiveId":"01234567-1111-4222-8333-0123456789ab","instructionRevision":5,
            "retriedRevision":4,"retryOf":["old",5]
        }),
    );
    run.clone().finished().await.unwrap();
    let run = host.run(&run);
    for key in ["objectiveId", "instructionRevision", "retriedRevision", "retryOf"] {
        assert!(!run.extra.has(key), "submission set {key}");
    }
    assert!(!host.harness.prompts()[0].contains("This is a retry."));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unmarked_completed_item_cannot_be_relabelled_by_the_next_items_commentary() {
    for work_after in [false, true] {
        let r = begun(vec![], "Plan\n\nChecking.\n\nCost").await;
        r.hears([
            ("assistant.message_delta", json!({"messageId":"a","deltaContent":"Plan"})),
            ("assistant.message_boundary", json!({"messageId":"a"})),
            ("assistant.message_delta", json!({"deltaContent":"\n\n"})),
            ("assistant.message_delta", json!({"messageId":"b","deltaContent":"Check"})),
            // A repeated or delayed end of the first message cannot cut b.
            ("assistant.message_boundary", json!({"messageId":"a"})),
            ("assistant.message_delta", json!({"messageId":"b","deltaContent":"ing."})),
            ("assistant.message_phase", json!({"messageId":"b","phase":"commentary"})),
        ])
        .await;
        if work_after {
            r.hears(work("later")).await;
        }
        r.hears([
            ("assistant.message_delta", json!({"messageId":"c","deltaContent":"Cost"})),
            ("assistant.message_phase", json!({"messageId":"c","phase":"final_answer"})),
        ])
        .await;
        r.gate.add_permits(1);
        r.sent.clone().finished().await.unwrap();
        r.host.quiet().await;
        assert_eq!(r.host.harness.called(call::SEND).len(), 1);
        let state = r.host.ws.read();
        let chat = state.chat("c").unwrap();
        let rows: Vec<_> = chat.messages.iter().filter(|m| m.role == "assistant").collect();
        assert_eq!(rows.iter().map(|m| (m.words(), m.interim == Some(true))).collect::<Vec<_>>(), [("Plan", work_after), ("Checking.", true), ("Cost", false)]);
        let whole = bk_core::rules::complete_answer(chat, rows[0].run_id.as_deref().unwrap()).unwrap();
        assert_eq!(whole.text(), if work_after { "Cost" } else { "Plan\n\nCost" });
    }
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
