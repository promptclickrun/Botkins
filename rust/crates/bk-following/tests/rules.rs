//! What a script of answers can't show: that Following up costs nothing while it is off, how the calls are registered, what the host's clock
//! is told, and that a check never holds it up.

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Map, Value, json::json, now_ms};
use bk_core::{Args, Call, Caller, Feature, Headless, Opening, Registry, Workspace};
use bk_following::{Following, Options, install, matters::FIELD};
use bk_proactive::{
    util::Fut,
    verifier::{PassCall, PassReply, PassRequest, Upkeep},
};
use bk_state::{Bot, Chat, Doc, Message};
use parking_lot::Mutex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// A model that answers when the test lets it.
#[derive(Default)]
struct Held(Mutex<Vec<oneshot::Sender<String>>>);

impl Upkeep for Held {
    fn resolve_model<'a>(&'a self, _bot_id: &'a str, _pass: &'a Value) -> Fut<'a, Result<Option<Value>, bk_base::Error>> {
        Box::pin(async { Ok(Some(json!({"id": "fake"}))) })
    }

    fn run_pass<'a>(&'a self, _call: &'a PassCall<'a>, _request: &'a PassRequest) -> Fut<'a, Result<PassReply, bk_base::Error>> {
        let (release, held) = oneshot::channel();
        self.0.lock().push(release);
        Box::pin(async move { Ok(PassReply { text: held.await.ok(), stop_reason: None }) })
    }
}

impl Held {
    async fn release(&self, reply: Value) {
        for _ in 0..100 {
            if let Some(release) = self.0.lock().pop() {
                release.send(reply.to_string()).expect("the check waits");
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("no check is waiting for the model");
    }
}

struct Rig {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    following: Arc<Following>,
    model: Arc<Held>,
}

fn rig(enabled: bool, saved: Option<Value>) -> Rig {
    let dir = tempfile::tempdir().expect("a folder");
    let opening =
        Opening { dir: dir.path().into(), version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot::from_map(Map::from_iter([("id".into(), "pip".into()), ("name".into(), "Pip".into())])));
        let mut chat = Chat::from_map(Map::from_iter([("id".into(), "c1".into()), ("botId".into(), "pip".into())]));
        chat.messages.push(Message::new("user", "Where is my refund?", 1000));
        state.push_chat(chat);
        if let Some(saved) = saved {
            *state.key_mut(FIELD) = saved;
        }
    }
    let model = Arc::new(Held::default());
    let mut registry = Registry::default();
    let following = install(&ws, &mut registry, Options { enabled: Some(enabled), upkeep: model.clone(), exclusions: None, keep: Default::default() });
    ws.set_registry(registry);
    Rig { _dir: dir, ws, following, model }
}

async fn call(ws: &Arc<Workspace>, method: &str, input: Value) -> Value {
    let call = Call { ws: ws.clone(), method: method.into(), args: Args(vec![input]), caller: Caller::local(), cancel: CancellationToken::new() };
    ws.call(call).await.expect("an answer")
}

fn host_id(ws: &Workspace) -> String {
    ws.read().key(FIELD).text("hostId").unwrap_or_default().to_owned()
}

fn track(ws: &Workspace, key: &str, next_check_at: i64) -> Value {
    json!({
        "version": 1, "hostId": host_id(ws), "idempotencyKey": key, "expectedRevision": 0, "type": "track", "botId": "pip",
        "sourceId": "chat:c1:1000", "title": "Refund", "next": "Check the statement", "nextCheckAt": next_check_at,
    })
}

#[tokio::test]
async fn off_reads_and_writes_nothing_and_starts_nothing() {
    // Whatever is saved, even rows this host would drop, is left exactly as it is.
    let saved = json!({"version": 1, "hostId": "host-kept", "matters": [{"nonsense": true}], "anything": [1, 2, 3]});
    let rig = rig(false, Some(saved.clone()));
    let unsupported = json!({"version": 1, "status": "unsupported"});
    assert_eq!(call(&rig.ws, "improvementRead", json!({"version": 1})).await, unsupported);
    assert_eq!(call(&rig.ws, "improvementMutate", track(&rig.ws, "k", now_ms())).await, unsupported);
    assert!(!rig.following.enabled());
    assert_eq!(rig.ws.read().key(FIELD), &saved);
    assert!(rig.ws.registry().shown().iter().all(|shown| shown.name != "improvement"));
    assert!(rig.ws.registry().tool_sources().is_empty());
    assert_eq!(rig.following.next_job(), None);
    assert!(rig.following.start_due(i64::MAX).is_empty());
    assert_eq!(rig.following.with_store(&rig.ws, |_, _| ()), None);
}

#[tokio::test]
async fn on_shows_the_owner_the_rows_and_tells_the_clock_only_of_changes() {
    let rig = rig(true, None);
    let told = Arc::new(AtomicUsize::new(0));
    let count = told.clone();
    rig.following.on_schedule(move || {
        count.fetch_add(1, Ordering::SeqCst);
    });
    // The id is kept from the start, before any row, so a change queued offline still reaches this host.
    assert!(host_id(&rig.ws).starts_with("host-"));
    assert_eq!(rig.following.next_job(), None, "nothing to check: no timer");
    let later = now_ms() + 3_600_000;
    let applied = call(&rig.ws, "improvementMutate", track(&rig.ws, "k-1", later)).await;
    assert_eq!(applied.text("status"), Some("applied"));
    assert_eq!(told.load(Ordering::SeqCst), 1);
    assert_eq!(rig.following.next_job(), Some(later));
    let refused = call(&rig.ws, "improvementMutate", track(&rig.ws, "k-2", later)).await;
    assert_eq!(refused.text("status"), Some("conflict"));
    assert_eq!(told.load(Ordering::SeqCst), 1);
    let part = rig.ws.registry().shown().iter().find(|shown| shown.name == "improvement").map(|shown| (shown.make)(&rig.ws, &rig.ws.read()));
    assert_eq!(part.expect("shown").list("following").len(), 1);
}

#[tokio::test]
async fn a_row_links_to_a_goal_the_owner_can_open() {
    let rig = rig(true, None);
    let mut registry = Registry::default();
    let spaces = bk_spaces::install(&rig.ws, &mut registry);
    let goal = spaces.create_goal(&mut rig.ws.write(), &json!({"title": "Get the refund", "botId": "pip"}), "owner").expect("a goal");
    let applied = call(&rig.ws, "improvementMutate", track(&rig.ws, "k-1", now_ms() + 3_600_000)).await;
    let link = |goal_id: &Value, key: &str| json!({"version": 1, "hostId": host_id(&rig.ws), "idempotencyKey": key, "expectedRevision": 1, "type": "linkGoal", "matterId": applied.at("targetId"), "goalId": goal_id});
    let refused = call(&rig.ws, "improvementMutate", link(&json!("no-such-goal"), "k-2")).await;
    assert_eq!(refused.text("status"), Some("forbidden"));
    let linked = call(&rig.ws, "improvementMutate", link(goal.at("id"), "k-3")).await;
    assert_eq!(linked.text("status"), Some("applied"), "{linked}");
    assert_eq!(rig.ws.read().key(FIELD).list("matters")[0].at("projection").at("goalId"), goal.at("id"));
}

#[tokio::test]
async fn a_check_never_holds_the_clock_and_an_overdue_one_waits_its_turn() {
    let rig = rig(true, None);
    let told = Arc::new(AtomicUsize::new(0));
    let count = told.clone();
    rig.following.on_schedule(move || {
        count.fetch_add(1, Ordering::SeqCst);
    });
    let due = now_ms() - 1;
    call(&rig.ws, "improvementMutate", track(&rig.ws, "k-1", due)).await;
    // Overdue, but never sooner than the JavaScript host's clock would look again.
    assert!(rig.following.next_job().is_some_and(|at| at >= now_ms() + 4_000 && at <= now_ms() + 5_000));
    // Starting returns at once, with the model still to answer; the watch is taken, so there is nothing else to wait for.
    let started = rig.following.start_due(now_ms());
    assert_eq!(started.len(), 1);
    assert_eq!(rig.following.next_job(), None);
    assert!(rig.following.start_due(now_ms()).is_empty(), "one check of a watch at a time");
    rig.model.release(json!({"status": "unchanged"})).await;
    for run in started {
        tokio::time::timeout(Duration::from_secs(5), run).await.expect("ends").expect("no panic");
    }
    // The commit and the end of the check each tell the clock, which finds the next check a day on.
    assert_eq!(told.load(Ordering::SeqCst), 3);
    assert!(rig.following.next_job().is_some_and(|at| at > now_ms() + 80_000_000));
}

#[tokio::test]
async fn a_host_that_stops_lets_go_of_a_running_check_and_commits_nothing() {
    let rig = rig(true, None);
    call(&rig.ws, "improvementMutate", track(&rig.ws, "k-1", now_ms() - 1)).await;
    let before = rig.ws.read().key(FIELD).clone();
    let started = rig.following.start_due(now_ms());
    for _ in 0..100 {
        tokio::task::yield_now().await;
    }
    rig.ws.closing().cancel();
    rig.following.stop(&rig.ws).await;
    rig.model.release(json!({"status": "resolved"})).await;
    for run in started {
        tokio::time::timeout(Duration::from_secs(5), run).await.expect("ends").expect("no panic");
    }
    assert_eq!(rig.ws.read().key(FIELD), &before);
    assert_eq!(rig.ws.read().chat("c1").map(|chat| chat.messages.len()), Some(1));
}
