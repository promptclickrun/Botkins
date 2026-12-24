//! The provider changing while the account is being asked: an answer that was begun before the change is never kept or given out, and
//! the next probe, of the account as it is now, is what the tool is offered by. Every wait is a barrier, so nothing here depends on time.

use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use bk_base::{Error, Result, Value, json};
use bk_claude::command::Env;
use bk_claude_artifacts::{Account, Availability, ClaudeArtifacts, Options, install};
use bk_core::{BoxFuture, Headless, Opening, Registry, Workspace};
use parking_lot::Mutex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// One answer of an account: it says when it was asked, waits to be let go, and then says what it is.
struct Step {
    entered: oneshot::Sender<()>,
    release: oneshot::Receiver<()>,
    status: Value,
}

/// What the test holds of a step: it waits for the account to be asked, and lets the answer go.
struct Gate {
    entered: oneshot::Receiver<()>,
    release: oneshot::Sender<()>,
}

impl Gate {
    async fn asked(&mut self) {
        (&mut self.entered).await.expect("the account was asked");
    }

    fn release(self) {
        self.release.send(()).expect("the answer was waiting");
    }
}

fn step(status: Value) -> (Step, Gate) {
    let (entered, entered_rx) = oneshot::channel();
    let (release_tx, release) = oneshot::channel();
    (Step { entered, release, status }, Gate { entered: entered_rx, release: release_tx })
}

/// A step that answers at once.
fn open(status: Value) -> Step {
    let (step, gate) = step(status);
    gate.release();
    step
}

fn plan(name: &str) -> Value {
    json!({ "installed": true, "connected": true, "plan": name })
}

fn signed_out() -> Value {
    json!({ "installed": true, "connected": false })
}

/// An account that answers its steps in order.
#[derive(Default)]
struct Scripted {
    steps: Mutex<VecDeque<Step>>,
    asked: AtomicUsize,
}

impl Scripted {
    fn queue(&self, step: Step) {
        self.steps.lock().push_back(step);
    }
}

struct Shared(Arc<Scripted>);

impl Account for Shared {
    fn locate(&self) -> BoxFuture<Result<Option<String>>> {
        Box::pin(async { Ok(Some("/fake/bin/claude".to_owned())) })
    }

    fn status(&self) -> BoxFuture<Result<Value>> {
        self.0.asked.fetch_add(1, Ordering::SeqCst);
        let step = self.0.steps.lock().pop_front();
        Box::pin(async move {
            let Some(step) = step else { return Err(Error::new("no scripted answer")) };
            let _ = step.entered.send(());
            let _ = step.release.await;
            Ok(step.status)
        })
    }

    fn metered(&self) -> bool {
        false
    }

    fn environment(&self) -> BoxFuture<Env> {
        Box::pin(async { Env::new() })
    }
}

/// A feature with nothing in it but the account it asks; the clock stands still, so an answer kept is always fresh.
fn feature(account: Arc<dyn Account>, availability: Option<bk_claude_artifacts::feature::AvailabilityFn>) -> (Arc<ClaudeArtifacts>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("a folder");
    let opening =
        Opening { dir: dir.path().join("data"), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws: Arc<Workspace> = Workspace::open(opening).expect("a workspace");
    let mut options = Options::new(account);
    options.availability = availability;
    options.now = Arc::new(|| 1_800_000_000_000);
    let me = install(&ws, &mut Registry::default(), options);
    (me, dir)
}

#[tokio::test(flavor = "multi_thread")]
async fn an_old_account_that_answers_late_is_not_offered() {
    let account = Arc::new(Scripted::default());
    let (me, _dir) = feature(Arc::new(Shared(account.clone())), None);
    let (old, mut gate) = step(plan("Claude Max"));
    account.queue(old);
    // The retry that follows the change finds the person signed out.
    account.queue(open(signed_out()));

    let checking = tokio::spawn({
        let me = me.clone();
        async move { me.check_availability(false).await }
    });
    gate.asked().await;
    me.invalidate();
    gate.release();

    let found = checking.await.expect("the check ends");
    assert!(!found.available, "the old account's answer was given out: {found:?}");
    assert!(!found.signed_in);
    assert!(!me.is_available_sync(), "the old account's answer was kept");
    assert_eq!(account.asked.load(Ordering::SeqCst), 2, "one probe, and one more for the change");

    // The signed-out answer is fresh until the next account change.
    account.queue(open(plan("Claude Max")));
    assert!(!me.check_availability(false).await.available);
    assert_eq!(account.asked.load(Ordering::SeqCst), 2);
    me.invalidate();
    let fresh = me.check_availability(false).await;
    assert!(fresh.available);
    assert!(me.is_available_sync());
    assert_eq!(account.asked.load(Ordering::SeqCst), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fresh_probe_after_the_change_makes_the_tool_visible() {
    let account = Arc::new(Scripted::default());
    let (me, _dir) = feature(Arc::new(Shared(account.clone())), None);
    let (old, mut gate) = step(signed_out());
    account.queue(old);
    // The retry that follows the change finds the new account.
    account.queue(open(plan("Claude Pro")));

    let checking = tokio::spawn({
        let me = me.clone();
        async move { me.check_availability(false).await }
    });
    gate.asked().await;
    assert!(!me.is_available_sync());
    me.invalidate();
    gate.release();

    let found = checking.await.expect("the check ends");
    assert!(found.available && found.subscription, "the new account was not found: {found:?}");
    assert_eq!(found.plan.as_deref(), Some("Claude Pro"));
    assert!(me.is_available_sync());
    assert_eq!(account.asked.load(Ordering::SeqCst), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_that_comes_again_is_not_retried_without_end() {
    let account = Arc::new(Scripted::default());
    let (me, _dir) = feature(Arc::new(Shared(account.clone())), None);
    let (first, mut first_gate) = step(plan("Claude Max"));
    let (second, mut second_gate) = step(plan("Claude Max"));
    account.queue(first);
    account.queue(second);
    // Were a third probe made, it would be answered like the others; it must not be asked for.
    account.queue(open(plan("Claude Max")));

    let checking = tokio::spawn({
        let me = me.clone();
        async move { me.check_availability(false).await }
    });
    first_gate.asked().await;
    me.invalidate();
    first_gate.release();
    second_gate.asked().await;
    me.invalidate();
    second_gate.release();

    let found = checking.await.expect("the check ends");
    assert!(!found.available, "an answer made before the last change was given out: {found:?}");
    assert!(found.reason.is_some());
    assert!(!me.is_available_sync(), "an answer made before the last change was kept");
    assert_eq!(account.asked.load(Ordering::SeqCst), 2, "the account was asked more than twice");

    // The third answer is for the next check, which asks once and is not told of a change.
    let fresh = me.check_availability(false).await;
    assert!(fresh.available);
    assert!(me.is_available_sync());
    assert_eq!(account.asked.load(Ordering::SeqCst), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_the_caller_gave_late_is_not_kept_either() {
    /// What each look answers, and what it waits for first.
    type Answers = Arc<Mutex<VecDeque<(Availability, Option<oneshot::Receiver<()>>)>>>;
    let answers: Answers = Arc::default();
    let (entered_tx, entered_rx) = oneshot::channel();
    let (release_tx, release_rx) = oneshot::channel();
    let signed_in = |plan: &str| Availability {
        available: true,
        installed: true,
        signed_in: true,
        subscription: true,
        plan: Some(plan.to_owned()),
        ..Availability::default()
    };
    let entered = Arc::new(Mutex::new(Some(entered_tx)));
    {
        let mut queue = answers.lock();
        queue.push_back((signed_in("Claude Max"), Some(release_rx)));
        queue.push_back((Availability::no(true, "signed out"), None));
    }
    let asked: Arc<Mutex<Vec<bool>>> = Arc::default();
    let (held, seen) = (answers.clone(), asked.clone());
    let answer: bk_claude_artifacts::feature::AvailabilityFn = Arc::new(move |refresh| {
        seen.lock().push(refresh);
        let next = held.lock().pop_front();
        let entered = entered.lock().take();
        Box::pin(async move {
            let Some((value, release)) = next else { return Availability::no(false, "no scripted answer") };
            if let Some(entered) = entered {
                let _ = entered.send(());
            }
            if let Some(release) = release {
                let _ = release.await;
            }
            value
        })
    });
    let (me, _dir) = feature(Arc::new(Shared(Arc::default())), Some(answer));

    let checking = tokio::spawn({
        let me = me.clone();
        async move { me.check_availability(false).await }
    });
    entered_rx.await.expect("the caller was asked");
    me.invalidate();
    release_tx.send(()).expect("the answer was waiting");

    let found = checking.await.expect("the check ends");
    assert!(!found.available, "the old answer was given out: {found:?}");
    assert!(!me.is_available_sync(), "the old answer was kept");
    assert_eq!(*asked.lock(), vec![false, true], "the caller is asked once more, for the account as it is now");
}
