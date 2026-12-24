//! Calls for news that overtake each other: the device numbers its calls, and a call that was late
//! to come must change nothing of what a later one made. The late one is held where it can be held
//! (while the Link's own side makes a person's spaces ready), so that the order is the test's.

mod common;

use std::{
    collections::VecDeque,
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Value, json};
use bk_core::BoxFuture;
use bk_linksync::{
    inbox::Inbox,
    session::Session,
    side::{Principal, Side},
    sync::{Asking, LinkSync, Via},
};
use common::{
    Desk, Wire,
    host::{Host, says, start},
};
use parking_lot::Mutex;
use tokio::{sync::Semaphore, sync::watch, task::JoinHandle};
use tokio_util::sync::CancellationToken;

const QUIET: &str = r#"{"epoch":"e","v":null,"parts":{}}"#;

/// A place where one call stops until the test lets it go.
#[derive(Clone)]
struct Barrier {
    reached: Arc<Semaphore>,
    open: Arc<Semaphore>,
}

impl Barrier {
    fn new() -> Self {
        Self { reached: Arc::new(Semaphore::new(0)), open: Arc::new(Semaphore::new(0)) }
    }

    /// The call is there.
    async fn reached(&self) {
        tokio::time::timeout(Duration::from_secs(10), self.reached.acquire()).await.expect("a call reached the barrier").unwrap().forget();
    }

    fn open(&self) {
        self.open.add_permits(1);
    }
}

/// The Link's side as the other tests have it, with a barrier in the call that every call for news
/// makes before it looks.
struct Barred {
    desk: Arc<Desk>,
    barriers: Mutex<VecDeque<Barrier>>,
}

impl Side for Barred {
    fn spaces_seen(&self, _records: &[Value]) {}

    fn principal(&self, device: &str) -> Option<Principal> {
        self.desk.principal(device)
    }

    fn device_kind(&self, device: &str) -> Option<String> {
        self.desk.device_kind(device)
    }

    fn team(&self) -> Arc<Value> {
        self.desk.team()
    }

    fn revision(&self) -> u64 {
        self.desk.revision()
    }

    fn changes(&self) -> watch::Receiver<u64> {
        self.desk.changes()
    }

    fn part(&self, name: &str) -> Value {
        self.desk.part(name)
    }

    fn ready_spaces(&self, _person: &str) -> BoxFuture<()> {
        let barrier = self.barriers.lock().pop_front();
        Box::pin(async move {
            if let Some(barrier) = barrier {
                barrier.reached.add_permits(1);
                barrier.open.acquire().await.unwrap().forget();
            }
        })
    }
}

struct Rig {
    host: Host,
    side: Arc<Barred>,
    sync: Arc<LinkSync>,
    session: Arc<Session>,
    _folder: tempfile::TempDir,
}

fn rig() -> Rig {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["a", "b"], |_, _| says("Fine."));
    let side = Arc::new(Barred { desk: Arc::new(Desk::default()), barriers: Mutex::default() });
    let inbox = Inbox::load(host.ws.store()).unwrap();
    let sync = LinkSync::new(host.ws.clone(), host.engine.clone(), side.clone(), "e".into(), inbox);
    tokio::spawn(sync.clone().run());
    let session = sync.session("session-phone", "phone");
    Rig { host, side, sync, session, _folder: folder }
}

fn request(watch: &[&str], wait: i64, light: bool) -> Value {
    let mut request = json!({
        "epoch": "e", "have": {}, "watch": watch, "wait": wait, "text": "chunks",
        "chatSummaries": "delta", "chatPages": "delta", "runSummaries": "delta", "runSteps": "delta",
    });
    if light {
        request["steps"] = "light".into();
    }
    request
}

/// The request of a device that holds these versions.
fn holding(mut request: Value, have: &Value) -> Value {
    request["have"] = have.clone();
    request
}

impl Rig {
    /// A first look, as a device makes it: what it holds when it has everything of these chats.
    async fn prime(&self, seq: u64, watch: &[&str]) -> Value {
        let answer = self.sync.sync(self.asking(seq), &request(watch, 0, false)).await.unwrap();
        serde_json::from_str::<Value>(&answer).unwrap()["v"].clone()
    }

    /// The next call that gets to the barrier stops there.
    fn hold_next(&self) -> Barrier {
        let barrier = Barrier::new();
        self.side.barriers.lock().push_back(barrier.clone());
        barrier
    }

    fn asking(&self, seq: u64) -> Asking {
        Asking { session: self.session.clone(), seq: Some(seq), via: Via::Direct, gone: CancellationToken::new() }
    }

    fn follow(&self, seq: u64, request: Value, wire: &Arc<Wire>) -> JoinHandle<String> {
        let (sync, asking, wire) = (self.sync.clone(), self.asking(seq), wire.clone());
        tokio::spawn(async move { sync.follow(asking, &request, &*wire).await.unwrap() })
    }

    fn wait(&self, seq: u64, request: Value) -> JoinHandle<String> {
        let (sync, asking) = (self.sync.clone(), self.asking(seq));
        tokio::spawn(async move { sync.sync(asking, &request).await.unwrap() })
    }

    fn rename(&self, chat: &str, title: &str) {
        self.host.ws.write().chat_mut(chat).unwrap().title = Some(title.into());
    }

    /// Whether the chat's page was made for somebody who looks at it.
    fn page_made(&self, chat: &str) -> bool {
        !self.sync.part(&format!("chat:{chat}")).is_null()
    }
}

async fn until(what: &str, mut fits: impl FnMut() -> bool) {
    let begun = Instant::now();
    while !fits() {
        assert!(begun.elapsed() < Duration::from_secs(10), "{what}: not in time");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}

/// The answer of a call that ended: nothing, as a device reads it.
async fn ends_quietly(call: JoinHandle<String>) {
    let answer = tokio::time::timeout(Duration::from_secs(10), call).await.expect("the call ended").unwrap();
    assert_eq!(answer, QUIET);
}

/// The pieces of news that a way was sent.
fn news(wire: &Wire) -> Vec<Value> {
    wire.sent.lock().iter().filter(|(.., news)| *news).map(|(_, text, _)| serde_json::from_str(text).unwrap()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_old_follow_that_goes_on_late_changes_nothing_of_a_newer_one() {
    let rig = rig();
    let held = rig.hold_next();
    let (old, newer, third) = (Arc::new(Wire::default()), Arc::new(Wire::default()), Arc::new(Wire::default()));
    // The old one names the chat "a" and asks for light steps. It is let in first and stops.
    let first = rig.follow(1, request(&["a"], 0, true), &old);
    held.reached().await;

    let second = rig.follow(2, request(&["b"], 0, false), &newer);
    until("the newer follow is answered", || newer.count() == 1).await;
    assert_eq!(rig.sync.waiting(), 1);
    assert!(!rig.session.is_light());
    assert!(rig.page_made("b") && !rig.page_made("a"));

    // The old one goes on, finds that it is over, and ends without a trace.
    held.open();
    ends_quietly(first).await;
    assert!(old.sent.lock().is_empty(), "nothing was sent on its way");
    assert_eq!(rig.sync.waiting(), 1, "the newer follow is still kept");
    assert!(!second.is_finished());
    assert!(!rig.session.is_light(), "what the old one asked for is not what the session looks like");
    assert!(!rig.page_made("a"), "the chat it named is not looked at");

    // The newer one still gets what changes, and in the form it asked for.
    rig.rename("b", "Changed");
    until("the newer follow is told", || newer.count() == 2).await;
    let told = news(&newer);
    assert_eq!(told[1]["parts"]["chats"]["patch"], "chats", "only the row of the chat that changed: {}", told[1]);
    assert!(rig.page_made("b") && !rig.page_made("a"));

    // A third one takes its place, and that is all: the newer one ends quietly.
    let third_follow = rig.follow(3, request(&["b"], 0, false), &third);
    ends_quietly(second).await;
    until("the third follow is answered", || third.count() == 1).await;
    assert_eq!(rig.sync.waiting(), 1);
    assert_eq!(newer.count(), 2, "the one that ended is sent nothing more");

    // Ended by who asks it to stop, with its number.
    assert_eq!(rig.sync.unfollow(&rig.asking(4)), "null");
    ends_quietly(third_follow).await;
    assert_eq!(rig.sync.waiting(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_old_wait_that_goes_on_late_changes_nothing_of_a_follow_that_came_after_it() {
    let rig = rig();
    let held = rig.hold_next();
    let wire = Arc::new(Wire::default());
    let wait = rig.wait(1, request(&["a"], 20_000, true));
    held.reached().await;
    let follow = rig.follow(2, request(&["b"], 0, false), &wire);
    until("the follow is answered", || wire.count() == 1).await;
    assert_eq!(rig.sync.waiting(), 1);

    held.open();
    ends_quietly(wait).await;
    assert_eq!(rig.sync.waiting(), 1, "the wait did not come in beside the follow");
    assert!(!follow.is_finished());
    assert!(!rig.session.is_light() && !rig.page_made("a"));
    rig.rename("b", "Changed");
    until("the follow is told", || wire.count() == 2).await;

    assert_eq!(rig.sync.unfollow(&rig.asking(3)), "null");
    ends_quietly(follow).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wait_ends_the_follow_before_it_and_two_waits_may_overtake_each_other() {
    let rig = rig();
    let have = rig.prime(1, &["a"]).await;
    let wire = Arc::new(Wire::default());
    let follow = rig.follow(2, request(&["a"], 0, false), &wire);
    until("the follow is answered", || wire.count() == 1).await;

    // A call for news ends the follow before it.
    let held = rig.hold_next();
    let old = rig.wait(3, holding(request(&["a"], 20_000, false), &have));
    held.reached().await;
    ends_quietly(follow).await;
    assert_eq!(rig.sync.waiting(), 0);

    // Two waits are let in side by side, whichever of them is numbered higher.
    let newer = rig.wait(4, holding(request(&["a"], 20_000, false), &have));
    until("the newer wait waits", || rig.sync.waiting() == 1).await;
    held.open();
    until("both wait", || rig.sync.waiting() == 2).await;
    assert!(!old.is_finished() && !newer.is_finished());

    // A third makes room: the oldest of them ends, quietly.
    let third = rig.wait(5, holding(request(&["a"], 20_000, false), &have));
    ends_quietly(newer).await;
    until("two wait", || rig.sync.waiting() == 2).await;
    assert!(!old.is_finished() && !third.is_finished());

    // What changes is told to both, once.
    rig.rename("a", "Told");
    for call in [old, third] {
        let answer: Value = serde_json::from_str(&tokio::time::timeout(Duration::from_secs(10), call).await.expect("answered").unwrap()).unwrap();
        // The rows come whole, or as the one row that changed, by what each call was promised.
        let rows = &answer["parts"]["chats"];
        let rows = rows.get("set").unwrap_or(rows).as_array().unwrap_or_else(|| panic!("the rows of the chats: {answer}"));
        assert!(rows.iter().any(|row| row["id"] == "a" && row["title"] == "Told"), "{answer}");
    }
    until("nobody waits", || rig.sync.waiting() == 0).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_with_a_number_below_a_follow_is_refused_at_once_and_a_number_that_comes_again_is_let_in() {
    let rig = rig();
    let have = rig.prime(1, &["a"]).await;
    let (wire, again) = (Arc::new(Wire::default()), Arc::new(Wire::default()));
    let follow = rig.follow(5, request(&["a"], 0, false), &wire);
    until("the follow is answered", || wire.count() == 1).await;

    // Late: below the follow's number. Nothing waits and nothing ends.
    let late_wait = rig.wait(4, request(&["b"], 20_000, true));
    ends_quietly(late_wait).await;
    let late_follow = rig.follow(3, request(&["b"], 0, true), &Arc::new(Wire::default()));
    ends_quietly(late_follow).await;
    assert_eq!(rig.sync.unfollow(&rig.asking(2)), QUIET, "an unfollow that is late ends nothing");
    assert_eq!(rig.sync.waiting(), 1);
    assert!(!follow.is_finished() && !rig.session.is_light() && !rig.page_made("b"));

    // The same number again (a call that was sent twice): the later one takes the place.
    let repeated = rig.follow(5, request(&["a"], 0, false), &again);
    ends_quietly(follow).await;
    until("the repeated follow is answered", || again.count() == 1).await;
    assert_eq!(rig.sync.waiting(), 1);

    // A wait with the same number ends the follow, too, and waits in its place.
    let wait = rig.wait(5, holding(request(&["a"], 20_000, false), &have));
    ends_quietly(repeated).await;
    until("the wait waits", || rig.sync.waiting() == 1).await;
    assert!(!wait.is_finished());
    assert_eq!(rig.sync.unfollow(&rig.asking(6)), "null");
    ends_quietly(wait).await;
    assert_eq!(rig.sync.waiting(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn calls_that_come_after_the_session_ended_get_nothing_and_leave_nothing() {
    let rig = rig();
    let wire = Arc::new(Wire::default());
    // One that was let in and is held while the session ends, for each kind of call.
    let held = rig.hold_next();
    let follow = rig.follow(1, request(&["a"], 0, false), &wire);
    held.reached().await;
    let held_wait = rig.hold_next();
    let wait = rig.wait(2, request(&["a"], 20_000, true));
    held_wait.reached().await;
    let held_poll = rig.hold_next();
    let poll = rig.wait(3, request(&["a"], 0, true));
    held_poll.reached().await;

    rig.sync.end_session("session-phone");
    for barrier in [&held, &held_wait, &held_poll] {
        barrier.open();
    }
    ends_quietly(follow).await;
    ends_quietly(wait).await;
    ends_quietly(poll).await;
    assert!(wire.sent.lock().is_empty());
    assert_eq!(rig.sync.waiting(), 0);
    assert!(!rig.session.is_light() && !rig.page_made("a"), "the calls changed nothing of the ended session");

    // And the ones that come later on the same session.
    for (seq, call) in [(4, rig.wait(4, request(&["a"], 20_000, true))), (5, rig.wait(5, request(&["a"], 0, true)))] {
        let answer = tokio::time::timeout(Duration::from_secs(10), call).await.unwrap_or_else(|_| panic!("call {seq} ended")).unwrap();
        assert_eq!(answer, QUIET, "call {seq}");
    }
    ends_quietly(rig.follow(6, request(&["a"], 0, false), &wire)).await;
    assert_eq!(rig.sync.unfollow(&rig.asking(7)), "null");
    assert!(wire.sent.lock().is_empty());
    assert_eq!(rig.sync.waiting(), 0);
}
