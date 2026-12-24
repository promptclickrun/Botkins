//! What only the inside can tell: the one timer of the importer runs while something is kept and not otherwise, and what is kept ends by
//! the clock it was given.

use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};

use bk_base::json::json;
use bk_core::{Headless, Opening, Registry, Workspace};
use bk_state::Bot;
use bk_upkeep::{links::Links, runner::Upkeep};
use tokio_util::sync::CancellationToken;

use crate::importer::{Importer, Options};

const UP: &str = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c01";
const T0: i64 = 1_700_000_000_000;

fn importer(dir: &std::path::Path, ttl_ms: i64) -> (Arc<Workspace>, Arc<Importer>, Arc<AtomicI64>) {
    let ws = Workspace::open(Opening {
        dir: dir.to_path_buf(),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    ws.write().bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
    let memory = bk_memory::install(&ws, &mut Registry::default());
    let clock = Arc::new(AtomicI64::new(T0));
    let tick = clock.clone();
    let options = Options { now: Some(Arc::new(move || tick.load(Ordering::SeqCst))), ttl_ms, ..Options::default() };
    let upkeep = Upkeep::new(&ws, Links::default(), bk_upkeep::runner::Options { timer: false, ..Default::default() });
    (ws.clone(), Importer::new(&ws, memory, upkeep, options), clock)
}

fn chunk(importer: &Importer, id: &str, last: bool) {
    let chunk = json!({"uploadId": id, "name": "a.zip", "offset": 0, "data": "AAAA", "last": last});
    importer.upload_chunk(Some("pip"), &chunk).expect("a chunk");
}

#[tokio::test]
async fn no_timer_runs_while_nothing_is_kept() {
    let dir = tempfile::tempdir().expect("a folder");
    let (_ws, importer, _clock) = importer(dir.path(), 60_000);
    assert!(importer.inner.lock().timer.is_none(), "an idle importer has no timer");
    importer.arm();
    assert!(importer.inner.lock().timer.is_none());

    chunk(&importer, UP, true);
    let due = importer.inner.lock().timer.as_ref().map(|(due, _)| *due);
    assert_eq!(due, Some(T0 + 60_000 + 1), "one timer, for the time the upload runs out");

    importer.cancel(Some("pip"), &json!(UP)).expect("cancelled");
    assert!(importer.inner.lock().timer.is_none(), "with nothing kept the timer is gone");
}

#[tokio::test]
async fn one_timer_serves_everything_that_is_kept() {
    let dir = tempfile::tempdir().expect("a folder");
    let (_ws, importer, clock) = importer(dir.path(), 60_000);
    chunk(&importer, UP, true);
    clock.store(T0 + 10_000, Ordering::SeqCst);
    chunk(&importer, "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c02", true);
    let due = importer.inner.lock().timer.as_ref().map(|(due, _)| *due);
    assert_eq!(due, Some(T0 + 60_000 + 1), "the soonest of the two, not one timer for each");
}

#[tokio::test]
async fn what_is_kept_ends_when_the_clock_says_so_and_the_timer_ends_with_it() {
    let dir = tempfile::tempdir().expect("a folder");
    let (_ws, importer, clock) = importer(dir.path(), 60_000);
    chunk(&importer, UP, true);
    let file = dir.path().join("memory-imports/uploads").join(format!("{UP}.zip"));
    assert!(file.exists());

    clock.store(T0 + 59_000, Ordering::SeqCst);
    importer.sweep_expired();
    assert!(file.exists(), "not yet");
    assert!(importer.inner.lock().timer.is_some());

    clock.store(T0 + 61_000, Ordering::SeqCst);
    importer.sweep_expired();
    assert!(!file.exists(), "it ran out");
    assert!(importer.inner.lock().uploads.is_empty());
    assert!(importer.inner.lock().timer.is_none(), "and nothing is left to wait for");
}

#[tokio::test]
async fn a_closed_importer_arms_nothing() {
    let dir = tempfile::tempdir().expect("a folder");
    let (_ws, importer, _clock) = importer(dir.path(), 60_000);
    chunk(&importer, UP, false);
    importer.close().await;
    assert!(importer.inner.lock().timer.is_none());
    importer.arm();
    assert!(importer.inner.lock().timer.is_none());
    assert!(!dir.path().join("memory-imports/uploads").join(format!("{UP}.zip")).exists());
}
