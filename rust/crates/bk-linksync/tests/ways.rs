//! A follow and the way it is sent on: it ends with the way, though nobody says that they stopped
//! waiting, and while the way takes nothing the follow does no work.

mod common;

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::json;
use bk_core::BoxFuture;
use bk_linksync::{
    inbox::Inbox,
    sync::{Asking, LinkSync, Push, Via},
};
use common::{
    Desk,
    host::{Host, says, start},
};
use parking_lot::Mutex;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

const QUIET: &str = r#"{"epoch":"e","v":null,"parts":{}}"#;

/// A way that can be full for good, and that says when it is gone. It counts what it is asked.
#[derive(Default)]
struct Way {
    full: AtomicBool,
    gone: CancellationToken,
    /// How often the follow looked whether another piece can go.
    looks: AtomicUsize,
    /// How often it set itself to wait for that.
    waits: AtomicUsize,
    sent: Mutex<Vec<String>>,
}

impl Way {
    fn full() -> Arc<Self> {
        let way = Self::default();
        way.full.store(true, Ordering::SeqCst);
        Arc::new(way)
    }

    fn asked(&self) -> (usize, usize) {
        (self.looks.load(Ordering::SeqCst), self.waits.load(Ordering::SeqCst))
    }

    fn pieces(&self) -> usize {
        self.sent.lock().len()
    }
}

impl Push for Way {
    fn is_ready(&self) -> bool {
        self.looks.fetch_add(1, Ordering::SeqCst);
        !self.full.load(Ordering::SeqCst)
    }

    fn ready(&self) -> BoxFuture<()> {
        self.waits.fetch_add(1, Ordering::SeqCst);
        Box::pin(std::future::pending())
    }

    fn closed(&self) -> BoxFuture<()> {
        let gone = self.gone.clone();
        Box::pin(async move { gone.cancelled().await })
    }

    fn send(&self, text: String, _news: bool) {
        self.sent.lock().push(text);
    }

    fn pressure(&self) -> f64 {
        0.0
    }
}

struct Rig {
    host: Host,
    sync: Arc<LinkSync>,
    _folder: tempfile::TempDir,
}

fn rig() -> Rig {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["a"], |_, _| says("Fine."));
    let inbox = Inbox::load(host.ws.store()).unwrap();
    let sync = LinkSync::new(host.ws.clone(), host.engine.clone(), Arc::new(Desk::default()), "e".into(), inbox);
    tokio::spawn(sync.clone().run());
    Rig { host, sync, _folder: folder }
}

impl Rig {
    /// A follow of a session of its own. Whoever asked never says that they left.
    fn follow(&self, session: &str, way: &Arc<Way>) -> JoinHandle<String> {
        let session = self.sync.session(session, "phone");
        let asking = Asking { session, seq: Some(1), via: Via::Direct, gone: CancellationToken::new() };
        let request = json!({
            "epoch": "e", "have": {}, "watch": ["a"], "wait": 0, "text": "chunks",
            "chatSummaries": "delta", "chatPages": "delta", "runSummaries": "delta", "runSteps": "delta",
        });
        let (sync, way) = (self.sync.clone(), way.clone());
        tokio::spawn(async move { sync.follow(asking, &request, &*way).await.unwrap() })
    }

    fn rename(&self, title: &str) {
        self.host.ws.write().chat_mut("a").unwrap().title = Some(title.into());
    }
}

/// Waits, in the test's own time, for what takes no time of anybody's.
async fn until(what: &str, mut fits: impl FnMut() -> bool) {
    for _ in 0..2_000 {
        if fits() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    panic!("{what}: not in time");
}

/// The follow ends now, without any time going by, and says nothing.
async fn ends_at_once(follow: JoinHandle<String>) {
    let answer = tokio::time::timeout(Duration::from_millis(1), follow).await.expect("the follow ended at once").unwrap();
    assert_eq!(answer, QUIET);
}

#[tokio::test(start_paused = true)]
async fn a_follow_ends_quietly_as_soon_as_its_way_is_gone() {
    let rig = rig();
    // One whose way takes nothing any more, and one that is up to date and waits for news.
    let (full, idle) = (Way::full(), Arc::new(Way::default()));
    let held = rig.follow("one", &full);
    let waiting = rig.follow("two", &idle);
    until("both follows are set", || rig.sync.waiting() == 2 && full.asked() == (1, 1) && idle.pieces() == 1).await;

    full.gone.cancel();
    ends_at_once(held).await;
    assert_eq!(full.pieces(), 0, "nothing is piled on a way that takes nothing");
    assert_eq!(rig.sync.waiting(), 1);
    assert!(!waiting.is_finished(), "the other way is not gone");

    idle.gone.cancel();
    ends_at_once(waiting).await;
    assert_eq!(idle.pieces(), 1);
    assert_eq!(rig.sync.waiting(), 0);

    // One whose way is already gone when it comes does not wait at all.
    let late = Way::full();
    late.gone.cancel();
    let follow = rig.follow("three", &late);
    let answer = tokio::time::timeout(Duration::from_secs(1), follow).await.expect("the follow ended").unwrap();
    assert_eq!((answer.as_str(), late.pieces(), rig.sync.waiting()), (QUIET, 0, 0));
}

#[tokio::test(start_paused = true)]
async fn a_follow_on_a_way_that_takes_nothing_does_no_work_until_its_life_is_over() {
    let rig = rig();
    let way = Way::full();
    let follow = rig.follow("one", &way);
    until("the follow is set", || rig.sync.waiting() == 1 && way.asked() == (1, 1)).await;

    // Eleven times over nearly the four minutes of its life, something changes.
    let begun = tokio::time::Instant::now();
    for at in 0..11 {
        rig.rename(&format!("title {at}"));
        tokio::time::sleep(Duration::from_secs(21)).await;
    }
    assert!(begun.elapsed() < Duration::from_secs(4 * 60));
    assert!(!follow.is_finished());
    assert_eq!(way.asked(), (1, 1), "it does not look again while it waits for the way");
    assert_eq!(way.pieces(), 0);

    tokio::time::sleep(Duration::from_secs(10)).await;
    let answer = tokio::time::timeout(Duration::from_secs(1), follow).await.expect("the follow's life is over").unwrap();
    assert_eq!((answer.as_str(), way.asked(), way.pieces(), rig.sync.waiting()), (QUIET, (1, 1), 0, 0));
}
