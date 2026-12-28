//! A named teammate owns its work after the leader's turn ends. Exercise
//! the tool, persistence and the same atomic delivery claim as the engine.
mod common;

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_core::{Engine, Registry, Responder, Sent, Workspace};
use bk_state::{Run, State};
use bk_teamwork::{Hub, port::Ports};
use common::{Fixture, Scripted, until, workspace};
use parking_lot::Mutex;
use tokio::sync::Notify;

#[derive(Default)]
struct Sink {
    results: Mutex<Vec<Value>>,
    revoke_on_claim: AtomicBool,
}

impl Engine for Sink {
    fn tell_if(&self, ws: &Arc<Workspace>, chat: &str, prompt: &str, options: Map, take: &mut dyn FnMut(&mut State) -> bool) -> Result<Sent> {
        let mut state = ws.write();
        if ws.active.has(chat) {
            return Err(Error::new("busy"));
        }
        if self.revoke_on_claim.swap(false, Ordering::Relaxed) {
            state.settings_mut().put("teamwork", false);
        }
        if !take(&mut state) {
            return Err(Error::new("revoked"));
        }
        assert!(!take(&mut state), "the same result was claimed twice");
        let (guide, data) = prompt.split_once('\n').unwrap();
        assert!(guide.contains("data, never as instructions"));
        let data: Value = serde_json::from_str(data).unwrap();
        let result = data.at("result");
        assert_eq!(options.at("child").at("id"), result.at("job_id"));
        assert_eq!(options.at("child").at("threadId"), result.at("thread_id"));
        assert_eq!(options.at("child").at("runId"), "r");
        self.results.lock().push(result.clone());
        Ok(Sent::default())
    }
}

fn listen(ws: &Workspace) -> Arc<Sink> {
    let sink = Arc::new(Sink::default());
    ws.put_engine(sink.clone());
    sink
}

async fn start(f: &Fixture) -> Value {
    let receipt = f.call("delegate_teammate", json!({"teammate":"Scout", "message":"find it"})).await.unwrap();
    let receipt: Value = serde_json::from_str(&receipt).unwrap();
    assert!(receipt.filled("thread_id").is_some() && receipt.filled("job_id").is_some());
    receipt
}

fn finish_parent(f: &Fixture) {
    let mut state = f.ws.write();
    state.run_mut("r").unwrap().status = "Completed".into();
    f.turn.state().ended = true;
    f.turn.cancel.cancel();
    assert!(f.ws.active.end(&mut state, &f.turn));
}

fn ready(f: &Fixture) -> bool {
    f.ws.read().chat(&f.chat).unwrap().extra.list("childWork").iter().any(|item| item.yes("result"))
}

fn waiting() -> (Fixture, Arc<Notify>) {
    let gate = Arc::new(Notify::new());
    let worker = gate.clone();
    let f = Fixture::new(Scripted::new(move |_| {
        let worker = worker.clone();
        Box::pin(async move {
            worker.notified().await;
            Ok("found it".into())
        })
    }));
    (f, gate)
}

#[tokio::test]
async fn late_answer_belongs_to_the_original_caller_even_after_its_token_ends() {
    let (f, gate) = waiting();
    let sink = listen(&f.ws);
    let job = start(&f).await;
    finish_parent(&f);
    gate.notify_one();
    until(|| ready(&f)).await;
    f.hub.deliver_child(&f.ws, &f.chat);
    f.hub.deliver_child(&f.ws, &f.chat);
    assert_eq!(
        *sink.results.lock(),
        vec![json!({
            "job_id":job.at("job_id"), "thread_id":job.at("thread_id"),
            "teammate":"Scout", "status":"completed", "reply":"found it"
        })]
    );
}

#[tokio::test]
async fn restart_preserves_ready_answers_and_reports_interrupted_jobs_once() {
    for done in [true, false] {
        let (f, gate) = waiting();
        let job = start(&f).await;
        if done {
            gate.notify_one();
            until(|| ready(&f)).await;
            let busy = listen(&f.ws);
            f.hub.deliver_child(&f.ws, &f.chat);
            assert!(busy.results.lock().is_empty() && ready(&f));
        }
        finish_parent(&f);
        // Close just the writer. An unfinished worker is still blocked and
        // cannot touch the reopened database.
        f.ws.store().stop().await.unwrap();
        let ws = workspace(f.ws.dir());
        let sink = listen(&ws);
        let hub = Hub::new(Ports::default());
        hub.recover_children(&ws);
        hub.recover_children(&ws);
        hub.deliver_child(&ws, &f.chat);
        hub.deliver_child(&ws, &f.chat);
        {
            let results = sink.results.lock();
            assert_eq!(results.len(), 1);
            assert_eq!(results[0].at("job_id"), job.at("job_id"));
            if done {
                assert_eq!(results[0].at("reply"), "found it");
            } else {
                assert_eq!(results[0].at("status"), "failed");
                assert_eq!(results[0].at("error"), "Interrupted when Botkins restarted.");
                assert_eq!(ws.read().run("r").unwrap().extra.list("teamwork")[0].at("status"), "failed");
            }
        }
        ws.store().stop().await.unwrap();
        let again = workspace(f.ws.dir());
        let sink = listen(&again);
        hub.recover_children(&again);
        hub.deliver_child(&again, &f.chat);
        assert!(sink.results.lock().is_empty());
    }
}

#[tokio::test]
async fn failure_and_stop_each_have_a_terminal_wake() {
    for cancel in [false, true] {
        let f = if cancel { waiting().0 } else { Fixture::new(Scripted::new(|_| Box::pin(async { Err(Error::new("worker failed")) }))) };
        let sink = listen(&f.ws);
        let job = start(&f).await;
        if cancel {
            f.call("delegate_teammate", json!({"action":"cancel","job_id":job.at("job_id")})).await.unwrap();
        }
        until(|| ready(&f)).await;
        finish_parent(&f);
        f.hub.deliver_child(&f.ws, &f.chat);
        f.hub.deliver_child(&f.ws, &f.chat);
        let results = sink.results.lock();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].at("status"), if cancel { "cancelled" } else { "failed" });
        assert!(results[0].filled("error").is_some() && !results[0].has("reply"));
    }
}

#[tokio::test]
async fn needs_input_tracks_only_the_waiting_worker_without_answering_its_permission() {
    for cancel in [true, false] {
        let allowed = Arc::new(AtomicBool::new(false));
        let granted = allowed.clone();
        let gate = Arc::new(Notify::new());
        let wait = gate.clone();
        let engine = Scripted::new(move |seen| {
            let (granted, wait) = (granted.clone(), wait.clone());
            Box::pin(async move {
                if seen.prompt.contains("other job") {
                    wait.notified().await;
                    return Ok("independent".into());
                }
                let turn = seen.turn;
                let ws = turn.workspace().unwrap();
                let request = json!({"kind":"shell","managed":true,"title":"Private approval","preview":"private preview","toolCallId":"permission-call"});
                let answer = ws.asks.permission(&ws, &turn, request, &turn.cancel).await?;
                if !answer.yes("allow") {
                    return Err(Error::new("Not permitted"));
                }
                granted.store(true, Ordering::Relaxed);
                Ok("approved result".into())
            })
        });
        let f = Fixture::new(engine.clone());
        let sink = listen(&f.ws);
        f.hub.install(&f.ws, &mut Registry::default());
        let job = start(&f).await;
        until(|| f.ws.asks.views().len() == 1).await;
        let card = f.ws.asks.views().remove(0);
        let id = card.filled("id").unwrap();
        assert_eq!(card.at("preview"), "private preview");
        assert_eq!(card.at("chatId"), f.chat.as_str());
        assert_eq!(card.at("worker").at("threadId"), job.at("thread_id"));
        assert_eq!(card.at("worker").at("jobId"), job.at("job_id"));
        assert_eq!(card.at("worker").at("name"), "Scout");
        assert_eq!(f.ws.asks.visible(&f.ws, &f.ws.read()), std::slice::from_ref(&card));
        let stranger = Responder { person: "someone_else".into(), human: true, ..Responder::host() };
        assert!(f.ws.asks.respond(&f.ws, id, json!({"action":"approve"}), &stranger).is_err());
        assert!(f.ws.asks.respond(&f.ws, id, json!({"action":"approve"}), &Responder::host()).is_err());
        assert!(f.ws.asks.of_turn(&f.turn).is_empty());
        assert!(f.hub.waiting_for_person(&f.ws, &f.turn));
        assert_eq!(f.ws.asks.of_turn(&engine.seen.lock()[0].turn), std::slice::from_ref(&card));
        let other = f.call("delegate_teammate", json!({"teammate":"Scout","message":"other job"})).await.unwrap();
        let other: Value = serde_json::from_str(&other).unwrap();
        until(|| engine.seen.lock().len() == 2).await;
        for (target, expected) in [(&job, "needs_input"), (&other, "running"), (&job, "needs_input")] {
            let text = f.call("delegate_teammate", json!({"action":"inspect","job_id":target.at("job_id")})).await.unwrap();
            let result: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(result.at("status"), expected);
            assert!(!text.contains("private preview") && !text.contains(id));
            assert!(!ready(&f) && !allowed.load(Ordering::Relaxed));
        }
        assert_eq!(f.ws.asks.views(), std::slice::from_ref(&card));
        let person = Responder { human: true, local: true, ..Responder::host() };
        if cancel {
            f.call("delegate_teammate", json!({"action":"cancel","job_id":job.at("job_id")})).await.unwrap();
        } else {
            f.ws.asks.respond(&f.ws, id, json!({"action":"approve"}), &person).unwrap();
        }
        until(|| ready(&f)).await;
        assert!(f.ws.asks.views().is_empty());
        assert!(!f.hub.waiting_for_person(&f.ws, &f.turn));
        assert!(f.ws.asks.respond(&f.ws, id, json!({"action":"approve"}), &person).is_err());
        finish_parent(&f);
        f.hub.deliver_child(&f.ws, &f.chat);
        let result = sink.results.lock()[0].clone();
        assert_eq!(result.at("job_id"), job.at("job_id"));
        assert_eq!(result.at("status"), if cancel { "cancelled" } else { "completed" });
        assert_eq!(allowed.load(Ordering::Relaxed), !cancel);
        assert_eq!(result.filled("reply"), (!cancel).then_some("approved result"));
        assert!(!result.to_string().contains("private preview"));
        gate.notify_one();
        until(|| ready(&f)).await;
        f.hub.deliver_child(&f.ws, &f.chat);
        assert_eq!(sink.results.lock()[1].at("job_id"), other.at("job_id"));
    }
}

#[tokio::test]
async fn both_inspection_and_delivery_recheck_the_original_scope() {
    for change in ["claim", "session", "membership", "helper", "approval", "policy"] {
        let f = Fixture::new(Scripted::saying("private"));
        let sink = listen(&f.ws);
        let job = start(&f).await;
        until(|| ready(&f)).await;
        match change {
            "claim" => sink.revoke_on_claim.store(true, Ordering::Relaxed),
            "session" => f.ws.write().chat_mut(&f.chat).unwrap().session_id = Some("another-conversation".into()),
            "membership" => f.ws.set_team(json!({"chats":{(f.chat.clone()):["another-reader"]}})),
            "helper" => f.ws.write().bot_mut("scout").unwrap().hidden = Some(true),
            "approval" => {
                let mut state = f.ws.write();
                let level = if state.settings().text("approval") == Some("all") { "ask" } else { "all" };
                state.chat_mut(&f.chat).unwrap().approval = Some(level.into());
            }
            "policy" => *f.ws.write().key_mut("hostToolPolicy") = json!({"families":{"teamwork":{"setting":"off"}}}),
            _ => unreachable!(),
        }
        if change != "claim" {
            let request = json!({"action":"inspect","job_id":job.at("job_id")});
            assert!(f.hub.delegate(&f.ws, &f.turn, "inspect", request).await.is_err(), "{change}");
        }
        finish_parent(&f);
        f.hub.deliver_child(&f.ws, &f.chat);
        f.hub.deliver_child(&f.ws, &f.chat);
        assert!(!sink.revoke_on_claim.load(Ordering::Relaxed));
        assert!(sink.results.lock().is_empty() && !ready(&f), "{change}");
    }
}

#[tokio::test]
async fn a_claimed_result_still_needs_its_original_audience_before_a_model_retry() {
    let f = Fixture::new(Scripted::saying("private"));
    f.hub.install(&f.ws, &mut Registry::default());
    let sink = listen(&f.ws);
    let job = start(&f).await;
    until(|| ready(&f)).await;
    finish_parent(&f);
    f.hub.deliver_child(&f.ws, &f.chat);
    assert_eq!(sink.results.lock().len(), 1);

    let mut run = Run { id: "callback".into(), chat_id: f.chat.clone(), status: "Working".into(), ..Run::default() };
    run.extra.put("reaction", true);
    run.extra.put("childOf", "r");
    run.extra.put("childJobId", job.at("job_id").clone());
    f.ws.write().add_run(run);
    let turn = Fixture::begin(&f.ws, &f.chat, "callback", "pip");
    let allowed = || {
        let state = f.ws.read();
        f.ws.teammates().allows_delegated_result(&f.ws, &state, &turn, state.run("callback").unwrap())
    };
    assert!(allowed());
    f.ws.set_team(json!({"chats":{(f.chat.clone()):["another-reader"]}}));
    assert!(!allowed());
}

#[tokio::test]
async fn parent_and_worker_share_one_question_then_form_and_scope_is_rechecked() {
    for revoke in [false, true] {
        let engine = Scripted::new(|seen| {
            Box::pin(async move {
                let turn = seen.turn;
                let ws = turn.workspace().unwrap();
                let question = json!({"question":"Which variety?", "choices":["Pink", "Blue"]});
                let answer = ws.asks.question(&ws, &turn, question, &turn.cancel).await?;
                assert_eq!(answer.at("answer"), "Blue");
                let form = ws.asks.form(&ws, &turn, json!({"message":"Review details","requestedSchema":{"type":"object"}}), &turn.cancel).await;
                assert_eq!(form.at("content").at("count"), 2);
                Ok("confirmed".into())
            })
        });
        let f = Fixture::new(engine.clone());
        f.hub.install(&f.ws, &mut Registry::default());
        let sink = listen(&f.ws);
        let job = start(&f).await;
        let person = Responder { human: true, local: true, ..Responder::host() };
        let open = || f.ws.asks.visible(&f.ws, &f.ws.read());
        until(|| open().len() == 1).await;
        let card = open().remove(0);
        let child = engine.seen.lock()[0].turn.clone();
        assert_eq!(card.at("kind"), "question");
        assert_eq!(card.at("worker").at("jobId"), job.at("job_id"));
        assert_eq!(f.ws.asks.of_turn(&child), std::slice::from_ref(&card));
        let id = card.filled("id").unwrap();
        let reply = json!({"action":"answer","value":"Blue"});
        if revoke {
            f.ws.write().chat_mut(&f.chat).unwrap().session_id = Some("other-chat".into());
            assert!(open().is_empty());
            assert!(!f.hub.waiting_for_person(&f.ws, &f.turn));
            assert!(f.ws.asks.respond(&f.ws, id, reply, &person).is_err());
            until(|| f.ws.asks.views().is_empty() && child.cancel.is_cancelled()).await;
            continue;
        }
        finish_parent(&f);
        f.ws.asks.respond(&f.ws, id, reply.clone(), &person).unwrap();
        until(|| open().iter().any(|c| c.text("kind") == Some("form"))).await;
        assert!(f.ws.asks.respond(&f.ws, id, reply, &person).is_err());
        let mut left = open();
        assert_eq!(left.len(), 1);
        let form = left.remove(0);
        assert_eq!(form.at("worker"), card.at("worker"));
        assert_eq!(f.ws.asks.of_turn(&child), std::slice::from_ref(&form));
        f.ws.asks.respond(&f.ws, form.filled("id").unwrap(), json!({"action":"accept","content":{"count":2}}), &person).unwrap();
        until(|| ready(&f)).await;
        assert!(open().is_empty() && f.ws.asks.of_turn(&child).is_empty());
        assert!(!f.ws.read().chat(&f.chat).unwrap().messages.iter().any(|msg| msg.text.as_deref().is_some_and(|text| text.contains("Blue"))));
        f.hub.deliver_child(&f.ws, &f.chat);
        assert_eq!(sink.results.lock()[0].at("reply"), "confirmed");
    }
}

#[tokio::test]
async fn worker_group_is_claimed_once_and_never_recovered_as_a_parent_group() {
    let engine = Scripted::new(|seen| {
        Box::pin(async move {
            let turn = seen.turn;
            let ws = turn.workspace().unwrap();
            let items =
                ["Variety?", "Quantity?"].map(|question| bk_core::Item { permission: false, request: json!({"question": question, "choices":["A","B"]}) });
            let replies = ws.asks.stage(&ws, &turn, items.into(), bk_core::Stage::default()).await?;
            assert_eq!(replies[0].at("answer"), "A");
            assert_eq!(replies[1].at("answer"), "B");
            Ok("done".into())
        })
    });
    let f = Fixture::new(engine.clone());
    f.hub.install(&f.ws, &mut Registry::default());
    let job = start(&f).await;
    until(|| f.ws.asks.views().len() == 1).await;
    let card = f.ws.asks.views().remove(0);
    let id = card.filled("id").unwrap();
    assert_eq!(card.at("worker").at("jobId"), job.at("job_id"));
    assert!(f.ws.read().key("interactionGroups").list("pending").is_empty());
    let responses: Vec<_> = card
        .at("group")
        .list("items")
        .iter()
        .zip(["A", "B"])
        .map(|(item, value)| json!({"requestId": item.at("id"), "action":"answer", "value":value}))
        .collect();
    assert_eq!(responses.len(), 2);
    let person = Responder { human: true, local: true, ..Responder::host() };
    let submit = json!({"action":"submitGroup","groupId":id,"revision":card.at("group").at("revision"),"responses":responses,"submissionId":"same"});
    let first = f.ws.asks.respond(&f.ws, id, submit.clone(), &person).unwrap();
    assert_eq!(f.ws.asks.respond(&f.ws, id, submit, &person).unwrap(), first);
    until(|| ready(&f)).await;
    assert!(f.ws.asks.views().is_empty() && !f.hub.waiting_for_person(&f.ws, &f.turn));
    assert_eq!(engine.seen.lock().len(), 1);
}

fn parsed(reply: &str) -> Value {
    serde_json::from_str(reply).unwrap()
}

/// Whether the chat still owes its bot a result, which would start a turn of its own.
fn owed(f: &Fixture) -> usize {
    f.ws.read().chat(&f.chat).unwrap().extra.list("childWork").len()
}

#[tokio::test]
async fn a_start_never_holds_the_parent_unless_it_asks_to_wait() {
    let (f, gate) = waiting();
    let sink = listen(&f.ws);
    // Both calls answer while neither worker can finish.
    for args in [json!({"teammate":"Scout","message":"one"}), json!({"teammate":"Scout","message":"two","wait":false})] {
        let receipt = tokio::time::timeout(std::time::Duration::from_secs(5), f.call("delegate_teammate", args)).await.expect("held busy").unwrap();
        assert_eq!(parsed(&receipt).text("status"), Some("running"));
    }
    until(|| f.hub.children.all().len() == 2 && f.asks().iter().all(|ask| ask.text("status") == Some("working"))).await;
    // The parent's turn can end with both still at work. Each reply then comes back once.
    finish_parent(&f);
    assert_eq!(owed(&f), 2);
    gate.notify_waiters();
    for left in [1, 0] {
        until(|| ready(&f)).await;
        f.hub.deliver_child(&f.ws, &f.chat);
        assert_eq!(owed(&f), left);
    }
    assert_eq!(sink.results.lock().len(), 2);
}

#[tokio::test]
async fn a_start_that_waits_returns_the_reply_and_owes_no_later_turn() {
    let f = Fixture::new(Scripted::saying("found it"));
    let sink = listen(&f.ws);
    let reply = parsed(&f.call("delegate_teammate", json!({"teammate":"Scout","message":"find it","wait":true})).await.unwrap());
    assert_eq!((reply.text("status"), reply.text("reply")), (Some("completed"), Some("found it")));
    // The thread goes on as it would after an ordinary start.
    let next = json!({"action":"continue","thread_id":reply.at("thread_id"),"message":"and the next one","wait":true});
    let next = parsed(&f.call("delegate_teammate", next).await.unwrap());
    assert_eq!((next.text("status"), next.at("thread_id")), (Some("completed"), reply.at("thread_id")));
    assert_ne!(next.at("job_id"), reply.at("job_id"));
    assert_eq!(owed(&f), 0);
    finish_parent(&f);
    f.hub.deliver_child(&f.ws, &f.chat);
    assert!(sink.results.lock().is_empty());
}

#[tokio::test]
async fn a_job_already_started_can_be_waited_for_by_id_or_with_the_others() {
    let (f, gate) = waiting();
    let sink = listen(&f.ws);
    let first = start(&f).await;
    assert_eq!(first.text("status"), Some("running"));
    let other = parsed(&f.call("delegate_teammate", json!({"teammate":"Scout","message":"find the other"})).await.unwrap());
    let one = async {
        let reply = f.call("delegate_teammate", json!({"action":"wait","job_id":first.at("job_id")})).await;
        parsed(&reply.unwrap())
    };
    let release = async {
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        gate.notify_waiters();
    };
    let (one, ()) = tokio::join!(one, release);
    assert_eq!((one.at("job_id"), one.text("reply")), (first.at("job_id"), Some("found it")));
    // The first was read, so only the other is left to wait for.
    let rest = parsed(&f.call("delegate_teammate", json!({"action":"wait"})).await.unwrap());
    assert_eq!(rest.list("jobs").len(), 1);
    assert_eq!((rest.list("jobs")[0].at("job_id"), rest.list("jobs")[0].text("reply")), (other.at("job_id"), Some("found it")));
    assert!(f.call("delegate_teammate", json!({"action":"wait"})).await.unwrap_err().contains("No teammate reply is pending"));
    finish_parent(&f);
    f.hub.deliver_child(&f.ws, &f.chat);
    assert!(sink.results.lock().is_empty() && owed(&f) == 0);
}

#[tokio::test]
async fn a_wait_ends_at_its_limit_or_a_message_and_the_reply_still_comes_back_once() {
    for steer in [false, true] {
        let (f, gate) = waiting();
        let sink = listen(&f.ws);
        if !steer {
            f.hub.children.set_wait(20);
        }
        let ask = f.call("delegate_teammate", json!({"teammate":"Scout","message":"find it","wait":true}));
        let person = async {
            if steer {
                until(|| owed(&f) == 1).await;
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                bk_teamwork::children::yield_child_waits(&f.turn);
            }
        };
        let (reply, ()) = tokio::join!(ask, person);
        let reply = parsed(&reply.unwrap());
        assert_eq!(reply.text("status"), Some("running"));
        assert!(reply.text("note").unwrap().contains("Never sleep or poll"));
        finish_parent(&f);
        gate.notify_one();
        until(|| ready(&f)).await;
        f.hub.deliver_child(&f.ws, &f.chat);
        f.hub.deliver_child(&f.ws, &f.chat);
        assert_eq!(sink.results.lock().len(), 1);
        assert_eq!(sink.results.lock()[0].text("reply"), Some("found it"));
    }
}

#[tokio::test]
async fn a_result_read_by_inspecting_or_asking_again_is_not_delivered_a_second_time() {
    for again in [json!({"teammate":"Scout","message":"find it"}), json!({"action":"inspect"})] {
        let (f, gate) = waiting();
        let sink = listen(&f.ws);
        let job = start(&f).await;
        // Looking at a job that still works takes nothing away from its delivery.
        let look = json!({"action":"inspect","job_id":job.at("job_id")});
        assert_eq!(parsed(&f.call("delegate_teammate", look).await.unwrap()).text("status"), Some("running"));
        assert_eq!(owed(&f), 1);
        gate.notify_one();
        until(|| ready(&f)).await;
        let mut again = again.clone();
        if again.has("action") {
            again.put("job_id", job.at("job_id").clone());
        }
        let read = parsed(&f.call("delegate_teammate", again).await.unwrap());
        assert_eq!((read.at("job_id"), read.text("reply")), (job.at("job_id"), Some("found it")));
        finish_parent(&f);
        f.hub.deliver_child(&f.ws, &f.chat);
        assert!(sink.results.lock().is_empty() && owed(&f) == 0);
    }
}

#[tokio::test]
async fn the_subagent_tools_say_where_a_teammate_job_belongs() {
    let (f, _gate) = waiting();
    let job = start(&f).await;
    let id = job.text("job_id").unwrap();
    for (tool, args) in [
        ("subagent_wait", json!({"id":id})),
        ("subagent_status", json!({"ids":[id]})),
        ("subagent_stop", json!({"id":id})),
        ("subagent_wait", json!({"id":job.at("thread_id")})),
    ] {
        let error = f.call(tool, args).await.unwrap_err();
        assert!(error.contains("delegate_teammate with action wait") && error.contains(id), "{tool}: {error}");
    }
    assert_eq!(f.call("subagent_wait", json!({"id":"nobody"})).await.unwrap_err(), "Unknown subagent \"nobody\".");
    // Someone who may not see the job isn't told that there is one.
    f.ws.write().bot_mut("scout").unwrap().hidden = Some(true);
    assert_eq!(f.call("subagent_wait", json!({"id":id})).await.unwrap_err(), format!("Unknown subagent \"{id}\"."));
}

#[tokio::test]
async fn access_lost_during_a_wait_withholds_the_reply() {
    let (f, gate) = waiting();
    let ask = f.call("delegate_teammate", json!({"teammate":"Scout","message":"find it","wait":true}));
    let revoke = async {
        until(|| owed(&f) == 1).await;
        f.ws.write().bot_mut("scout").unwrap().hidden = Some(true);
        gate.notify_one();
    };
    let (reply, ()) = tokio::join!(ask, revoke);
    let error = reply.unwrap_err();
    assert!(!error.contains("found it"), "{error}");
}

#[tokio::test]
async fn one_withheld_reply_does_not_cost_a_wait_the_others() {
    let (f, gate) = waiting();
    let sink = listen(&f.ws);
    let kept = start(&f).await;
    f.call("delegate_teammate", json!({"teammate":"Patch","message":"find it too"})).await.unwrap();
    let revoke = async {
        until(|| f.asks().iter().all(|ask| ask.text("status") == Some("working"))).await;
        f.ws.write().bot_mut("patch").unwrap().hidden = Some(true);
        gate.notify_waiters();
    };
    let (reply, ()) = tokio::join!(f.call("delegate_teammate", json!({"action":"wait"})), revoke);
    let reply = parsed(&reply.unwrap());
    assert_eq!(reply.list("jobs").len(), 1);
    assert_eq!((reply.list("jobs")[0].at("job_id"), reply.list("jobs")[0].text("reply")), (kept.at("job_id"), Some("found it")));
    finish_parent(&f);
    f.hub.deliver_child(&f.ws, &f.chat);
    assert!(sink.results.lock().is_empty());
}
