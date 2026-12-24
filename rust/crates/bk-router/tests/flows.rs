//! A routed turn from its routing to its end, over a scripted engine, workers and decision model: a Cascade that
//! passes, one that is mended and one that fails; reviewers that disagree; a worker that dies; the person who stops.
//!
//! The root's own work is what the test does itself: it writes into the folder the root would work in, and gives
//! the reply it would give.

mod common;

use std::{path::Path, sync::Arc};

use bk_base::{Json, Value, json};
use bk_core::Turn;
use bk_router::legs::ROUTER_DRAFT_FAILED;
use common::flow::{Flow, REQUEST, cascade_decision, critique_decision};

fn write(folder: &Path, name: &str, text: &str) {
    std::fs::write(folder.join(name), text).expect("a file");
}

fn read(folder: &Path, name: &str) -> Option<String> {
    std::fs::read_to_string(folder.join(name)).ok()
}

/// The routing of a Cascade, then the draft the root writes in its throwaway copy: the engine holds the draft back.
async fn drafted(flow: &Flow) -> Arc<Turn> {
    let turn = flow.route("run-1", REQUEST).await;
    let sandbox = Flow::sandbox(&turn).expect("the root drafts in a copy of the folder");
    assert!(sandbox.join("parser.txt").exists(), "the copy holds the folder as it is");
    write(&sandbox, "parser.txt", "first\nnested lists\n");
    write(&sandbox, "tests.txt", "a test\n");
    turn.state().more.insert("routerHold".into(), true.into());
    turn
}

fn reply_of(flow: &Flow) -> Vec<String> {
    flow.script.asked.lock().iter().map(|asked| asked.purpose.clone()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cascade_that_passes_is_applied_and_leaves_nothing_behind() {
    let flow = Flow::new("balanced", cascade_decision()).await;
    let turn = drafted(&flow).await;
    let record = flow.record("run-1");
    assert_eq!(record.text("pattern"), Some("cascade"));
    assert_eq!(record.at("plan"), &json!({"pattern": "cascade", "done": false}), "the engine sees a stub, never the worktree");
    flow.script.replies.lock().push_back(Ok("SCORE: 4\nThe nested lists are handled and tested.".into()));
    let (session, asked) = Flow::session(&[]);
    let said = flow.router.after_turn(&flow.ws, &turn, "I reworked the parser.".into(), session).await.expect("a reply");
    assert_eq!(said, "I reworked the parser.");
    assert!(asked.lock().is_empty(), "an accepted draft asks the root nothing more");
    assert!(turn.state().more.at("routerHold") != &Value::Bool(true), "the draft is shown now");
    assert_eq!(read(&flow.repo, "parser.txt").as_deref(), Some("first\nnested lists\n"), "the accepted work is in the person's folder");
    assert_eq!(read(&flow.repo, "tests.txt").as_deref(), Some("a test\n"));
    assert_eq!(reply_of(&flow).len(), 1, "one question, to the judge");

    flow.router.end_turn(&flow.ws, &turn).await;
    assert!(flow.leftovers().is_empty(), "{:?}", flow.leftovers());
    assert!(turn.state().more.get("routerSandbox").is_none());
    let record = flow.record("run-1");
    assert!(record.at("plan").is_null(), "{record}");
    let steps = flow.ws.read().run("run-1").map(|run| run.extra.list("route").to_vec()).unwrap_or_default();
    let kinds: Vec<_> = steps.iter().map(|step| format!("{}:{}", step.text("kind").unwrap_or_default(), step.text("status").unwrap_or_default())).collect();
    assert_eq!(kinds, ["decision:done", "judge:accepted"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cascade_that_fails_review_is_mended_by_a_stronger_model_in_the_same_copy() {
    let flow = Flow::new("balanced", cascade_decision()).await;
    let turn = drafted(&flow).await;
    flow.script.replies.lock().push_back(Ok("SCORE: 2\nThe empty list is not handled.".into()));
    *flow.drafts.work.lock() = Some(Box::new(|folder| write(folder, "parser.txt", "first\nnested lists\nempty lists\n")));
    flow.drafts.results.lock().push_back(Ok(json!({"status": "Done", "id": "w1", "reply": "I handled the empty list too."})));
    let (session, _) = Flow::session(&[]);
    let said = flow.router.after_turn(&flow.ws, &turn, "I reworked the parser.".into(), session).await.expect("a reply");
    assert_eq!(said, "I handled the empty list too.", "the draft is never shown: the repair's reply is the one reply");
    assert_ne!(turn.state().more.at("routerHold"), &Value::Bool(true));
    let worker = flow.drafts.asked.lock().first().cloned().expect("the repair ran");
    assert_eq!(worker.model_override.as_ref().map(|model| model.at("model").clone()), Some(json!("strong")));
    assert!(!worker.readonly, "a repair may write in its copy");
    assert!(worker.body.contains("The empty list is not handled."), "the judge's notes reach the repair: {}", worker.body);
    assert_eq!(read(&flow.repo, "parser.txt").as_deref(), Some("first\nnested lists\nempty lists\n"));
    let record = flow.record("run-1");
    assert_eq!(record.at("replaced"), &Value::Bool(true));
    let workers: Vec<_> = record.list("workers").iter().map(|worker| (worker.text("role").unwrap_or_default().to_owned(), worker.at("ok").clone())).collect();
    assert_eq!(workers.len(), 2, "the judge and the repair: {workers:?}");
    assert_eq!(workers[0], ("judge".to_owned(), Value::Bool(true)));
    assert_eq!(workers[1].1, Value::Bool(true));
    // The engine puts the reply in the chat, and the turn ends.
    let mut reply = bk_state::Message::new("assistant", said, 5_000_001);
    reply.run_id = Some("run-1".into());
    flow.ws.write().chat_mut(&flow.chat).expect("the chat").messages.push(reply);
    flow.router.end_turn(&flow.ws, &turn).await;
    assert!(flow.leftovers().is_empty());
    let told = flow.ws.read().chat(&flow.chat).and_then(|chat| chat.extra.text("routerCatchUp").map(str::to_owned)).unwrap_or_default();
    assert!(told.contains("I handled the empty list too."), "the chat's own session is told what the turn did: {told}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_worker_that_dies_leaves_the_draft_unseen_and_the_folder_untouched() {
    for dies in [
        Err(bk_base::Error::new("The worker's session ended.")),
        Ok(json!({"status": "Error", "error": "It crashed."})),
        Ok(json!({"status": "Done", "reply": ""})),
    ] {
        let flow = Flow::new("balanced", cascade_decision()).await;
        let turn = drafted(&flow).await;
        flow.script.replies.lock().push_back(Ok("SCORE: 1\nIt does not work.".into()));
        flow.drafts.results.lock().push_back(dies);
        let (session, _) = Flow::session(&[]);
        let said = flow.router.after_turn(&flow.ws, &turn, "I reworked the parser.".into(), session).await.expect("a reply");
        assert_eq!(said, ROUTER_DRAFT_FAILED);
        assert_ne!(turn.state().more.at("routerHold"), &Value::Bool(true), "the hold is let go, or the person never sees the notice");
        assert_eq!(read(&flow.repo, "parser.txt").as_deref(), Some("first\n"), "nothing was changed");
        assert!(read(&flow.repo, "tests.txt").is_none());
        flow.router.end_turn(&flow.ws, &turn).await;
        assert!(flow.leftovers().is_empty());
        assert!(!flow.record("run-1").at("failed").is_null(), "the trace says it failed: {}", flow.record("run-1"));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reviewers_who_disagree_send_only_what_one_found_back_to_the_root() {
    let flow = Flow::new("ultra", critique_decision()).await;
    let turn = flow.route("run-1", REQUEST).await;
    let record = flow.record("run-1");
    assert_eq!(record.text("pattern"), Some("critique"), "{record}");
    // The root works in the person's own folder.
    write(&flow.repo, "parser.txt", "first\nnested lists\n");
    flow.script.replies.lock().push_back(Ok("No problems.".into()));
    flow.script.replies.lock().push_back(Ok("The empty list is not handled.".into()));
    let (session, asked) = Flow::session(&["I handled the empty list after review."]);
    let said = flow.router.after_turn(&flow.ws, &turn, "I reworked the parser.".into(), session).await.expect("a reply");
    assert_eq!(said, "I handled the empty list after review.");
    let prompts = asked.lock().clone();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("The empty list is not handled."));
    assert!(!prompts[0].contains("No problems"), "a critic who found nothing is not quoted: {}", prompts[0]);
    let critics = flow.script.asked.lock().iter().filter(|asked| asked.purpose.starts_with("router-critic")).count();
    assert_eq!(critics, 2);
    flow.router.end_turn(&flow.ws, &turn).await;
    assert!(flow.leftovers().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reviewers_who_find_nothing_leave_the_reply_alone() {
    let flow = Flow::new("ultra", critique_decision()).await;
    let turn = flow.route("run-1", REQUEST).await;
    write(&flow.repo, "parser.txt", "first\nnested lists\n");
    flow.script.replies.lock().push_back(Ok("No problems.".into()));
    flow.script.replies.lock().push_back(Ok("No problems.".into()));
    let (session, asked) = Flow::session(&[]);
    let said = flow.router.after_turn(&flow.ws, &turn, "I reworked the parser.".into(), session).await.expect("a reply");
    assert_eq!(said, "I reworked the parser.");
    assert!(asked.lock().is_empty());
    flow.router.end_turn(&flow.ws, &turn).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_person_who_stops_while_the_judge_reads_leaves_nothing_behind() {
    let flow = Flow::new("balanced", cascade_decision()).await;
    let turn = drafted(&flow).await;
    let stopping = turn.clone();
    *flow.script.on_ask.lock() = Some(Box::new(move || {
        stopping.state().stopped = true;
        stopping.cancel.cancel();
    }));
    flow.script.replies.lock().push_back(Ok("SCORE: 5\nPerfect.".into()));
    let (session, _) = Flow::session(&[]);
    let said = flow.router.after_turn(&flow.ws, &turn, "I reworked the parser.".into(), session).await.expect("a reply");
    assert_eq!(said, "I reworked the parser.", "a stopped turn says what it had");
    assert_eq!(read(&flow.repo, "parser.txt").as_deref(), Some("first\n"), "a stopped Cascade applies nothing");
    assert!(read(&flow.repo, "tests.txt").is_none());
    assert!(flow.drafts.asked.lock().is_empty(), "no worker starts after the stop");
    flow.router.end_turn(&flow.ws, &turn).await;
    assert!(flow.leftovers().is_empty(), "{:?}", flow.leftovers());
    assert!(turn.state().more.get("routerSandbox").is_none());
    assert!(flow.record("run-1").at("plan").is_null());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_person_who_stops_before_the_reply_leaves_nothing_behind() {
    let flow = Flow::new("balanced", cascade_decision()).await;
    let turn = drafted(&flow).await;
    turn.state().stopped = true;
    turn.cancel.cancel();
    let (session, _) = Flow::session(&[]);
    let said = flow.router.after_turn(&flow.ws, &turn, "half".into(), session).await.expect("a reply");
    assert_eq!(said, "half");
    assert!(flow.script.asked.lock().is_empty(), "no one is asked after the stop");
    flow.router.end_turn(&flow.ws, &turn).await;
    assert!(flow.leftovers().is_empty());
    assert_eq!(read(&flow.repo, "parser.txt").as_deref(), Some("first\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_short_follow_up_keeps_the_plan_and_asks_no_decision_model() {
    let flow = Flow::new("balanced", common::flow::decision("balanced", 0.1)).await;
    let first = flow.route("run-1", REQUEST).await;
    assert_eq!(flow.decisions.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(flow.record("run-1").text("pattern"), Some("single"), "{}", flow.record("run-1"));
    flow.router.end_turn(&flow.ws, &first).await;
    {
        let mut state = flow.ws.write();
        flow.ws.active.end(&mut state, &first);
    }
    let second = flow.route("run-2", "thanks").await;
    assert_eq!(flow.decisions.load(std::sync::atomic::Ordering::SeqCst), 1, "no second question");
    let record = flow.record("run-2");
    assert_eq!(record.text("rule"), Some("keep-plan"), "{record}");
    assert_eq!(record.at("parent").text("model"), Some("root"));
    flow.router.end_turn(&flow.ws, &second).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_decision_that_cannot_be_read_leaves_the_turn_on_its_sticky_model_and_says_why() {
    let flow = Flow::new("balanced", json!({"nothing": "useful"})).await;
    let turn = flow.route("run-1", REQUEST).await;
    let record = flow.record("run-1");
    assert_eq!(record.text("pattern"), Some("single"));
    assert_eq!(record.at("parent").text("model"), Some("root"), "{record}");
    assert_eq!(record.text("fallback"), Some("decision-malformed"), "{record}");
    flow.router.end_turn(&flow.ws, &turn).await;
}
