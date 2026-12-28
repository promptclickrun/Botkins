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
