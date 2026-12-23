//! A steer behind a long command: the engine moves the command to the background, the model reads the steer at once, and
//! the command's result still comes in the same turn. The JavaScript host's tests of the same are in
//! `desktop/test/background-turn.test.mjs`.

#![allow(clippy::result_large_err)]

mod support;

use std::time::Duration;

use bk_next::{failure::Outcome, workspace::testing::Seen};
use bk_proto::session::call;
use serde_json::{Value, json};
use support::*;
use tokio::{task::JoinHandle, time::sleep};

const CHAT: &str = "chat-1";
const TURN: &str = "turn-1";

/// A turn on the scripted engine that goes on until the test ends it.
struct Turn {
    rig: Rig,
    sending: JoinHandle<Outcome<Value>>,
}

impl Turn {
    async fn new() -> Turn {
        Turn::with(|_| {}).await
    }

    async fn with(adjust: impl FnOnce(&mut bk_proto::session::Spec)) -> Turn {
        let rig = Rig::new().await;
        let mut spec = rig.spec(CHAT);
        adjust(&mut spec);
        rig.open_spec(spec).await;
        rig.fake.script(vec![Step::Sleep(30), Step::Delivered, Step::Event("session.execution.started", json!({}))]);
        // The test says itself what an interrupt brings.
        rig.fake.on_interrupt(vec![]);
        let host = rig.host.clone();
        let sending = tokio::spawn(async move {
            let params = json!({"sessionId": CHAT, "turn": TURN, "message": {"prompt": "Run the tests."}});
            bk_next::dispatch(&host, call::SEND, params, tokio_util::sync::CancellationToken::new()).await
        });
        eventually("the message went out", || !rig.fake.requests_to("POST", "/prompt").is_empty()).await;
        sleep(Duration::from_millis(100)).await;
        Turn { rig, sending }
    }

    fn emit(&self, kind: &str, mut data: Value) {
        data["sessionID"] = json!("ses_1");
        self.rig.fake.emit(&format!("session.{kind}"), data);
    }

    fn run(&self, id: &str, name: &str) {
        self.emit("tool.input.started", json!({"id": id, "name": name}));
        self.emit("tool.called", json!({"id": id, "name": name, "input": {"command": "npm test"}}));
        if name == "shell" {
            self.emit("tool.progress", json!({"id": id, "metadata": {"shellID": format!("sh-{id}")}}));
        }
    }

    fn moved(&self, id: &str) {
        self.emit("tool.success", json!({"id": id, "content": [], "metadata": {"status": "running", "shellID": format!("sh-{id}")}}));
    }

    fn enqueue(&self, id: &str) {
        let note = json!({"payload": {"metadata": {"source": "shell", "shellID": format!("sh-{id}"), "state": "completed"}, "text": format!("Command finished: sh-{id}")}});
        self.emit("inbox.enqueued", json!({"inboxID": format!("note-{id}"), "item": note}));
    }

    fn deliver(&self, id: &str) {
        self.emit("inbox.delivered", json!({"inboxID": format!("note-{id}")}));
    }

    /// The model reads the steers in the order they were sent.
    fn read(&self, steer: usize) {
        self.emit("inbox.delivered", json!({"inboxID": format!("ibx_{}", 2 + steer)}));
    }

    fn says(&self, words: &str) {
        for step in text(words) {
            if let Step::Event(kind, data) = step {
                self.emit(kind.trim_start_matches("session."), data);
            }
        }
    }

    fn finish(&self) {
        self.emit("execution.succeeded", json!({}));
    }

    async fn steer(&self) {
        let taken = self.rig.call(call::STEER, json!({"sessionId": CHAT, "message": {"prompt": "Use the short report"}})).await;
        assert_eq!(taken.expect("steered"), json!(true));
    }

    /// What the engine was asked beside messages: moves, ended commands and interrupts.
    fn asked(&self) -> Vec<String> {
        let requests = self.rig.fake.requests();
        let last = |path: &str| path.rsplit('/').next().unwrap_or_default().to_owned();
        requests
            .iter()
            .filter_map(|request| match request.method.as_str() {
                "POST" if request.path.ends_with("/background") || request.path.ends_with("/interrupt") => Some(last(&request.path)),
                "DELETE" if request.path.starts_with("/api/shell/") => Some(format!("delete {}", last(&request.path))),
                _ => None,
            })
            .collect()
    }

    fn moves(&self) -> usize {
        self.asked().iter().filter(|asked| *asked == "background").count()
    }

    /// What was asked of the engine's inbox and of its running reply, in order.
    fn taken_back(&self) -> Vec<String> {
        let requests = self.rig.fake.requests();
        let last = |path: &str| path.rsplit('/').next().unwrap_or_default().to_owned();
        requests
            .iter()
            .filter_map(|request| match request.method.as_str() {
                "DELETE" if request.path.contains("/inbox/") => Some(format!("take back {}", last(&request.path))),
                "POST" if request.path.ends_with("/interrupt") => Some(last(&request.path)),
                _ => None,
            })
            .collect()
    }

    /// A message that is still on its way to the engine.
    async fn steer_on_its_way(&self) -> JoinHandle<Outcome<Value>> {
        self.rig.fake.hold_steers("steer");
        let host = self.rig.host.clone();
        let sent = self.rig.fake.requests_to("POST", "/prompt").len();
        let steering = tokio::spawn(async move {
            let params = json!({"sessionId": CHAT, "message": {"prompt": "Use the short report"}});
            bk_next::dispatch(&host, call::STEER, params, tokio_util::sync::CancellationToken::new()).await
        });
        eventually("the steer went out", || self.rig.fake.requests_to("POST", "/prompt").len() > sent).await;
        steering
    }

    async fn heard(&self) {
        sleep(Duration::from_millis(80)).await;
    }

    async fn ended(self) -> Outcome<Value> {
        tokio::time::timeout(Duration::from_secs(5), self.sending).await.expect("ended in time").expect("joined")
    }
}

#[tokio::test]
async fn a_steer_moves_a_running_command_and_asks_again_until_it_has_moved() {
    let turn = Turn::new().await;
    turn.run("a", "shell");
    turn.heard().await;
    assert_eq!(turn.asked(), Vec::<String>::new(), "nothing moves without a steer");
    turn.steer().await;
    eventually("a second request, as the first came too early", || turn.moves() == 2).await;
    turn.moved("a");
    turn.read(1);
    sleep(Duration::from_millis(500)).await;
    assert_eq!(turn.asked(), ["background", "background"]);
    turn.says("Noted.");
    turn.finish();
    turn.heard().await;
    assert!(!turn.sending.is_finished(), "the result is still owed");
    turn.enqueue("a");
    turn.deliver("a");
    turn.emit("execution.started", json!({}));
    turn.says("All passed.");
    turn.finish();
    let reply = turn.ended().await.expect("a reply");
    assert!(reply["text"].as_str().is_some_and(|text| text.ends_with("All passed.")), "{reply}");
}

#[tokio::test]
async fn a_steer_leaves_other_tools_alone_and_moves_a_command_that_starts_behind_it() {
    let turn = Turn::new().await;
    turn.run("edit", "edit");
    turn.heard().await;
    turn.steer().await;
    sleep(Duration::from_millis(250)).await;
    assert_eq!(turn.moves(), 0);
    // Approved only now.
    turn.run("b", "shell");
    eventually("the request", || turn.moves() > 0).await;
    turn.moved("b");
    turn.read(1);
    turn.heard().await;
    let before = turn.moves();
    turn.run("c", "shell");
    sleep(Duration::from_millis(400)).await;
    assert_eq!(turn.moves(), before, "a command that the model starts after reading the steer runs in the foreground");
}

#[tokio::test]
async fn a_failed_move_keeps_the_steer_and_leaves_the_command_alone() {
    let turn = Turn::new().await;
    turn.rig.fake.refuse("/background");
    turn.run("a", "shell");
    turn.heard().await;
    turn.steer().await;
    eventually("it asked again", || turn.moves() > 1).await;
    // The command ends by itself, and the model reads the steer then.
    turn.emit("tool.success", json!({"id": "a", "content": [], "metadata": {"status": "completed"}}));
    turn.read(1);
    turn.says("Read.");
    turn.finish();
    let reply = turn.ended().await.expect("a reply");
    assert!(reply["text"].as_str().is_some_and(|text| text.ends_with("Read.")), "{reply}");
}

#[tokio::test]
async fn stop_ends_a_moved_command_and_interrupts_only_after_its_receipt() {
    for idle in [true, false] {
        let turn = Turn::new().await;
        turn.run("a", "shell");
        turn.heard().await;
        turn.steer().await;
        eventually("the move", || turn.moves() > 0).await;
        turn.moved("a");
        turn.read(1);
        if idle {
            turn.finish();
        }
        turn.heard().await;
        let before = turn.asked().len();
        let since = || turn.asked().split_off(before);
        turn.rig.call(call::ABORT, json!({"sessionId": CHAT})).await.expect("aborted");
        eventually("the command is ended", || !since().is_empty()).await;
        turn.enqueue("a");
        turn.heard().await;
        // An idle session starts again on the receipt. A busy one can be interrupted at once.
        assert_eq!(since(), if idle { vec!["delete sh-a"] } else { vec!["delete sh-a", "interrupt"] });
        turn.deliver("a");
        eventually("the interrupt", || since().len() == 2).await;
        assert_eq!(since(), ["delete sh-a", "interrupt"]);
        // It ends the reply that was going on, or the one that the receipt started.
        turn.emit("execution.interrupted", json!({"reason": "user"}));
        turn.ended().await.expect("a stopped turn is not a failure");
    }
}

#[tokio::test]
async fn a_turn_that_fails_leaves_no_moved_command_running_and_no_reply_behind_it() {
    let turn = Turn::new().await;
    turn.run("a", "shell");
    turn.heard().await;
    turn.steer().await;
    eventually("the move", || turn.moves() > 0).await;
    turn.moved("a");
    turn.read(1);
    turn.heard().await;
    let before = turn.asked().len();
    turn.emit("execution.failed", json!({"error": {"message": "The model is unavailable."}}));
    let since = || turn.asked().split_off(before);
    eventually("the command is ended", || !since().is_empty()).await;
    assert_eq!(since(), ["delete sh-a"]);
    // Its end wakes the session: the reply that starts then is ended as well.
    turn.enqueue("a");
    turn.deliver("a");
    eventually("the interrupt", || since().len() == 2).await;
    assert_eq!(since(), ["delete sh-a", "interrupt"]);
    turn.ended().await.expect_err("the failure is told");
}

/// Reaching the engine behind the interrupt, the message would start a reply that nobody follows or can stop.
#[tokio::test]
async fn stop_waits_for_a_message_on_its_way_and_takes_it_back_before_the_interrupt() {
    let turn = Turn::new().await;
    let steering = turn.steer_on_its_way().await;
    turn.rig.call(call::ABORT, json!({"sessionId": CHAT})).await.expect("aborted");
    turn.heard().await;
    assert_eq!(turn.taken_back(), Vec::<String>::new(), "the engine is not interrupted ahead of the message");
    turn.rig.fake.open_gate("steer");
    eventually("the interrupt", || turn.taken_back().len() == 2).await;
    assert_eq!(turn.taken_back(), ["take back ibx_3", "interrupt"]);
    steering.await.expect("joined").expect("steered");
    turn.emit("execution.interrupted", json!({"reason": "user"}));
    turn.ended().await.expect("a stopped turn is not a failure");
}

/// The engine can take longer than Stop waits. What arrives after the turn is taken back, or ended if it was read.
#[tokio::test]
async fn a_message_that_arrives_after_its_turn_starts_nothing() {
    for read in [false, true] {
        let turn = Turn::new().await;
        let steering = turn.steer_on_its_way().await;
        turn.emit("execution.failed", json!({"error": {"message": "The model is unavailable."}}));
        eventually("the turn is over", || turn.sending.is_finished()).await;
        let before = turn.taken_back().len();
        if read {
            turn.rig.fake.refuse_missing("/inbox/ibx_3");
        }
        turn.rig.fake.open_gate("steer");
        let taken = steering.await.expect("joined").expect("no failure");
        let since = turn.taken_back().split_off(before);
        if read {
            assert_eq!(since, ["take back ibx_3", "interrupt"]);
            assert_eq!(taken, json!(true), "it was read");
        } else {
            assert_eq!(since, ["take back ibx_3"]);
            assert_eq!(taken, json!(false), "it waits for the next turn");
        }
    }
}

/// A turn that fails before it read a message takes the message back: the idle engine would go on with it.
#[tokio::test]
async fn a_turn_that_fails_takes_back_what_it_did_not_read() {
    let turn = Turn::new().await;
    turn.steer().await;
    turn.emit("execution.failed", json!({"error": {"message": "The model is unavailable."}}));
    eventually("the turn is over", || turn.sending.is_finished()).await;
    assert_eq!(turn.taken_back(), ["take back ibx_3"]);
}

/// What the workspace needs to know when the host ends: which commands have no result yet, and what the others said.
#[tokio::test]
async fn a_command_in_the_background_is_told_as_open_until_the_engine_has_its_end() {
    let turn = Turn::new().await;
    let jobs = || {
        let about = |seen: &Seen| match seen {
            Seen::Event(told) if told.kind.starts_with("job.") || told.kind == "tool.execution_complete" => {
                let said = told.data.pointer("/result/content").and_then(Value::as_str).unwrap_or_default().to_owned();
                Some((told.kind.clone(), told.data["toolCallId"].as_str().unwrap_or_default().to_owned(), said))
            }
            _ => None,
        };
        turn.rig.workspace.log().iter().filter_map(about).collect::<Vec<_>>()
    };
    let told = |kind: &str, id: &str, said: &str| (kind.to_owned(), id.to_owned(), said.to_owned());
    turn.run("a", "shell");
    turn.heard().await;
    turn.steer().await;
    eventually("the move", || turn.moves() > 0).await;
    turn.moved("a");
    turn.read(1);
    turn.run("b", "shell");
    turn.moved("b");
    turn.heard().await;
    let open = ["a", "b"].map(|id| [told("job.left_running", id, ""), told("tool.execution_complete", id, "")]).concat();
    assert_eq!(jobs(), open, "each is open before its receipt is told");
    turn.enqueue("b");
    turn.heard().await;
    assert_eq!(jobs()[4..], [told("job.ended", "b", "Command finished: sh-b")]);
    turn.deliver("b");
    turn.enqueue("a");
    turn.deliver("a");
    turn.heard().await;
    assert_eq!(jobs()[5..], [told("job.ended", "a", "Command finished: sh-a")]);
    // A helper's command, and one whose end comes before its receipt.
    let helper = |kind: &str, data: Value| {
        let mut data = data;
        data["sessionID"] = json!("ses_2");
        turn.rig.fake.emit(&format!("session.{kind}"), data);
    };
    helper("created", json!({"parentID": "ses_1"}));
    helper("tool.called", json!({"id": "d", "name": "shell", "input": {"command": "npm test", "background": true}}));
    helper("tool.success", json!({"id": "d", "content": [], "metadata": {"status": "running", "shellID": "sh-d"}}));
    let note = json!({"payload": {"metadata": {"source": "shell", "shellID": "sh-d"}, "text": "Command finished: sh-d"}});
    helper("inbox.enqueued", json!({"inboxID": "note-d", "item": note}));
    turn.run("e", "shell");
    turn.enqueue("e");
    turn.moved("e");
    turn.heard().await;
    let of_helper = [told("job.left_running", "d", ""), told("tool.execution_complete", "d", ""), told("job.ended", "d", "Command finished: sh-d")];
    assert_eq!(jobs()[6..], [of_helper.to_vec(), vec![told("tool.execution_complete", "e", "")]].concat());
    // One that ends in time has its result with its call.
    turn.run("c", "shell");
    turn.emit("tool.success", json!({"id": "c", "content": [{"type": "text", "text": "Done."}], "metadata": {"status": "completed"}}));
    turn.heard().await;
    assert_eq!(jobs()[10..], [told("tool.execution_complete", "c", "Done.")]);
}

/// The person can still answer the card and the bot's question: a steer doesn't refuse them.
#[tokio::test]
async fn a_steer_keeps_open_approval_and_question_cards() {
    let turn = Turn::with(|spec| spec.approval = "ask".into()).await;
    let answered = tokio_util::sync::CancellationToken::new();
    *turn.rig.workspace.hold.lock().expect("lock") = Some(answered.clone());
    turn.rig.fake.emit("permission.asked", json!({"sessionID": "ses_1", "id": "perm_1", "action": "shell", "resources": ["npm test"]}));
    let field = json!({"key": "colour", "type": "string", "title": "Which colour?"});
    turn.rig.fake.emit("form.created", json!({"form": {"sessionID": "ses_1", "id": "form_1", "fields": [field]}}));
    let open = |card: fn(&Seen) -> bool| turn.rig.workspace.log().iter().any(card);
    eventually("both cards", || open(|seen| matches!(seen, Seen::Permission(_))) && open(|seen| matches!(seen, Seen::Question(_)))).await;
    turn.steer().await;
    turn.heard().await;
    let replies = |ends: &str| turn.rig.fake.requests_to("POST", ends);
    let decided = turn.rig.fake.requests().into_iter().filter(|request| request.path.contains("/permission/") || request.path.contains("/form/"));
    assert_eq!(decided.count(), 0, "the steer decided a card");
    answered.cancel();
    eventually("both answers", || !replies("/permission/perm_1/reply").is_empty() && !replies("/form/form_1/reply").is_empty()).await;
    assert_eq!(replies("/permission/perm_1/reply")[0].body["decision"], "once");
    assert_eq!(replies("/form/form_1/reply")[0].body["answer"]["colour"], "yes");
}
