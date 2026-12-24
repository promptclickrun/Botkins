//! What imsg can do on a Mac is asked once at a time and kept for a while (ported from the cache
//! test of `desktop/test/imsg-capabilities.test.mjs`; the parsing and the probe are replayed from
//! the JavaScript in `golden_pure`). imsg is a stand-in: nothing is started.

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

use bk_mac::imsg::{StatusCache, parse_status};

const BRIDGE: &str = r#"{"typing_indicators":true,"sip":"disabled","helper_version":"0.21.1","advanced_features":true,"bridge_version":2,"basic_features":true,"version":"0.21.1"}"#;

fn cache(ttl: i64) -> (Arc<StatusCache>, Arc<AtomicUsize>, Arc<AtomicI64>) {
    let asked = Arc::new(AtomicUsize::new(0));
    let now = Arc::new(AtomicI64::new(1));
    let (counted, clock) = (asked.clone(), now.clone());
    let cache = StatusCache::with(
        move || {
            counted.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                tokio::task::yield_now().await;
                parse_status(BRIDGE)
            })
        },
        ttl,
        move || clock.load(Ordering::SeqCst),
    );
    (cache, asked, now)
}

#[tokio::test]
async fn the_first_look_answers_at_once_and_two_askers_share_one_question() {
    let (cache, asked, _) = cache(100);
    assert_eq!(cache.get().tier, "basic", "before imsg has been asked");
    let (a, b) = tokio::join!(cache.refresh(), cache.refresh());
    assert_eq!((a.tier, b.tier), ("advanced", "advanced"));
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    assert_eq!(cache.get().tier, "advanced");
}

#[tokio::test]
async fn an_old_status_is_asked_again_behind_the_one_that_is_given() {
    let (cache, asked, now) = cache(100);
    cache.refresh().await;
    assert!(!cache.is_stale());
    now.store(500, Ordering::SeqCst);
    assert!(cache.is_stale());
    assert_eq!(cache.peek().tier, "advanced", "the last one is given at once");
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(asked.load(Ordering::SeqCst), 2);
    assert!(!cache.is_stale());
}

#[tokio::test]
async fn a_fresh_status_is_not_asked_again() {
    let (cache, asked, _) = cache(100);
    cache.refresh().await;
    cache.peek();
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}
