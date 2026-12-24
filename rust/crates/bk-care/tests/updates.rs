//! Updates: only a newer release is offered, only its own files install, nothing installs while a
//! reply is being written unless the person says so, and no timer runs while it has nothing to do.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value};
use bk_care::{
    release::Release,
    schedule::{Power, Schedule, schedule_update_checks},
    updates::{AppUpdates, AutoChoice, InstallError, Restart, UpdateOptions, Updater},
};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use serde_json::json;
use tokio::sync::oneshot;

struct Fake {
    latest: Mutex<Result<Release, String>>,
    asked: AtomicUsize,
    staged: Mutex<Vec<String>>,
    restarts: Mutex<Vec<bool>>,
    idle: AtomicBool,
    told: AtomicUsize,
}

impl Fake {
    fn with(version: &str, assets: &[&str]) -> Arc<Self> {
        Arc::new(Self {
            latest: Mutex::new(Ok(Release { version: version.into(), assets: assets.iter().map(|asset| (*asset).to_owned()).collect() })),
            asked: AtomicUsize::new(0),
            staged: Mutex::new(Vec::new()),
            restarts: Mutex::new(Vec::new()),
            idle: AtomicBool::new(true),
            told: AtomicUsize::new(0),
        })
    }

    fn mac(version: &str) -> Arc<Self> {
        Self::with(version, &[&format!("Botkins-{version}-arm64-mac.zip"), "latest-mac.yml"])
    }
}

impl Updater for Fake {
    fn latest(&self) -> BoxFuture<Result<Release, String>> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let answer = self.latest.lock().clone();
        Box::pin(async move { answer })
    }
    fn stage(&self, version: &str, _back: bool) -> BoxFuture<Result<(), InstallError>> {
        self.staged.lock().push(version.to_owned());
        Box::pin(async { Ok(()) })
    }
    fn restart(&self, restart: Restart) -> BoxFuture<Result<(), InstallError>> {
        self.restarts.lock().push(restart.unasked);
        Box::pin(async { Ok(()) })
    }
    fn notify(&self, _version: &str) {
        self.told.fetch_add(1, Ordering::SeqCst);
    }
    fn idle(&self) -> bool {
        self.idle.load(Ordering::SeqCst)
    }
}

struct Auto(AtomicBool);

impl AutoChoice for Auto {
    fn get(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
    fn set(&self, on: bool) {
        self.0.store(on, Ordering::SeqCst);
    }
}

fn options(auto: Option<Arc<Auto>>) -> UpdateOptions {
    let mut options = UpdateOptions::new("1.0.0", "arm64");
    options.mac = true;
    options.auto = auto.map(|auto| auto as Arc<dyn AutoChoice>);
    options
}

async fn settle() {
    for _ in 0..40 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn only_a_newer_release_is_offered_and_it_is_told_once() {
    let fake = Fake::mac("1.1.0");
    let updates = AppUpdates::new(fake.clone(), options(None));
    let heard = Arc::new(Mutex::new(Vec::<String>::new()));
    let hear = heard.clone();
    let _off = updates.on_available(move |version| hear.lock().push(version.to_owned()));
    let state = updates.check().await.unwrap();
    assert_eq!((state.text("status"), state.text("latest"), state.yes("canInstall")), (Some("available"), Some("1.1.0"), true));
    updates.check().await.unwrap();
    assert_eq!(fake.told.load(Ordering::SeqCst), 1, "told once");
    assert_eq!(*heard.lock(), ["1.1.0"]);

    for same in ["1.0.0", "0.9.0"] {
        *fake.latest.lock() = Ok(Release { version: same.into(), assets: vec![format!("Botkins-{same}-arm64-mac.zip"), "latest-mac.yml".into()] });
        let state = updates.check().await.unwrap();
        assert_eq!((state.text("status"), state.yes("canInstall")), (Some("current"), false), "{same}");
    }
    *fake.latest.lock() = Ok(Release { version: "not-a-version".into(), assets: Vec::new() });
    assert_eq!(updates.check().await.unwrap_err().message(), "Invalid Version: not-a-version");
    assert_eq!(updates.state().text("status"), Some("error"));
}

#[tokio::test(start_paused = true)]
async fn files_that_are_not_the_releases_own_are_never_installed() {
    for assets in [
        &["Botkins-1.1.0-arm64-mac.zip"][..],
        &["latest-mac.yml"],
        &["Botkins-1.1.0-x64-mac.zip", "latest-mac.yml"],
        &["Botkins-1.2.0-arm64-mac.zip", "latest-mac.yml"],
        &[],
    ] {
        let fake = Fake::with("1.1.0", assets);
        let updates = AppUpdates::new(fake.clone(), options(None));
        let state = updates.check().await.unwrap();
        assert!(!state.yes("canInstall"), "{assets:?}");
        let refused = updates.install(None, false).await.unwrap_err();
        assert_eq!(refused.message(), "This release has no compatible in-app installer for this copy. Open GitHub Releases to see its downloads.");
        settle().await;
        assert!(fake.staged.lock().is_empty() && fake.restarts.lock().is_empty(), "{assets:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn an_install_asked_in_a_turn_waits_for_the_reply_to_be_written() {
    let fake = Fake::mac("1.1.0");
    let updates = AppUpdates::new(fake.clone(), options(None));
    let (reply_written, waiting) = oneshot::channel::<()>();
    let state = updates
        .install(
            Some(Box::pin(async move {
                let _ = waiting.await;
            })),
            false,
        )
        .await
        .unwrap();
    assert_eq!(state.text("status"), Some("restarting"));
    settle().await;
    assert_eq!(*fake.staged.lock(), ["1.1.0"], "staged at once");
    assert!(fake.restarts.lock().is_empty(), "not restarted while the reply is written");
    reply_written.send(()).unwrap();
    settle().await;
    assert_eq!(*fake.restarts.lock(), [false]);
    // Another ask while restarting shares the state and starts nothing.
    assert_eq!(updates.install(None, false).await.unwrap().text("status"), Some("restarting"));
    settle().await;
    assert_eq!(fake.restarts.lock().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn installing_by_itself_waits_until_idle_and_needs_no_timer_when_off() {
    let fake = Fake::mac("1.1.0");
    fake.idle.store(false, Ordering::SeqCst);
    let auto = Arc::new(Auto(AtomicBool::new(false)));
    let updates = AppUpdates::new(fake.clone(), options(Some(auto.clone())));
    updates.check().await.unwrap();
    assert!(!updates.has_timers(), "auto is off, so nothing waits");

    updates.set_auto(&json!(true)).unwrap();
    settle().await;
    assert!(updates.has_timers(), "waiting for no turn to run");
    tokio::time::advance(Duration::from_secs(30)).await;
    settle().await;
    assert!(fake.restarts.lock().is_empty(), "a turn is running, so it is not cut short");

    fake.idle.store(true, Ordering::SeqCst);
    tokio::time::advance(Duration::from_secs(5)).await;
    settle().await;
    assert_eq!(*fake.restarts.lock(), [true], "installed unasked");
    assert!(!updates.has_timers());

    assert!(updates.set_auto(&json!("yes")).unwrap_err().message().contains("Say on or off"));
    updates.set_auto(&json!(false)).unwrap();
    assert!(!updates.has_timers() && !auto.get());
    let bare = AppUpdates::new(Fake::mac("1.1.0"), options(None));
    assert_eq!(bare.set_auto(&json!(true)).unwrap_err().message(), "This computer doesn't install updates by itself. Install one when you choose to.");
}

#[tokio::test(start_paused = true)]
async fn a_release_that_was_put_back_is_not_installed_again_by_itself() {
    struct Back(Fake);
    impl Updater for Back {
        fn latest(&self) -> BoxFuture<Result<Release, String>> {
            self.0.latest()
        }
        fn restart(&self, restart: Restart) -> BoxFuture<Result<(), InstallError>> {
            self.0.restart(restart)
        }
        fn last(&self) -> Option<Value> {
            Some(json!({"ok": false, "back": true, "from": "1.0.0", "to": "1.1.0"}))
        }
    }
    let inner = Fake::mac("1.1.0");
    let back = Arc::new(Back(Fake {
        latest: Mutex::new(inner.latest.lock().clone()),
        asked: AtomicUsize::new(0),
        staged: Mutex::new(Vec::new()),
        restarts: Mutex::new(Vec::new()),
        idle: AtomicBool::new(true),
        told: AtomicUsize::new(0),
    }));
    let auto = Arc::new(Auto(AtomicBool::new(true)));
    let updates = AppUpdates::new(back.clone(), options(Some(auto)));
    updates.check().await.unwrap();
    tokio::time::advance(Duration::from_secs(60)).await;
    settle().await;
    assert!(back.0.restarts.lock().is_empty());
    assert!(!updates.has_timers());
}

struct Wake(Mutex<Option<Box<dyn Fn() + Send + Sync>>>);

impl Power for Wake {
    fn on_resume(&self, listener: Box<dyn Fn() + Send + Sync>) {
        *self.0.lock() = Some(listener);
    }
}

async fn run_for(seconds: u64) {
    for _ in 0..seconds {
        tokio::time::advance(Duration::from_secs(1)).await;
        settle().await;
    }
}

#[tokio::test(start_paused = true)]
async fn checks_come_at_start_every_fifteen_minutes_after_a_failure_and_on_waking() {
    let fake = Fake::mac("1.1.0");
    *fake.latest.lock() = Err("offline".into());
    let updates = AppUpdates::new(fake.clone(), options(None));
    let wake = Wake(Mutex::new(None));
    let checks = schedule_update_checks(&updates, Some(&wake), Schedule::default());
    settle().await;
    run_for(11).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 0);
    run_for(1).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 1, "the first check, 12 s after the start");
    run_for(60).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 2, "a failure is tried again after a minute");
    run_for(180).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 3, "and after three more");
    run_for(300).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 3, "then it waits for the next quarter hour");
    *fake.latest.lock() = Ok(Release { version: "1.1.0".into(), assets: vec!["Botkins-1.1.0-arm64-mac.zip".into(), "latest-mac.yml".into()] });
    run_for(900 - 12 - 60 - 180 - 300).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 4, "the periodic check");
    // Waking soon after a success asks nothing; waking later asks after a short pause.
    let wake_up = || (wake.0.lock().as_ref().expect("a listener"))();
    wake_up();
    run_for(10).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 4);
    run_for(150).await;
    wake_up();
    run_for(4).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 4);
    run_for(2).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 5);
    checks.stop();
    run_for(2000).await;
    assert_eq!(fake.asked.load(Ordering::SeqCst), 5, "stopped, so silent");
}
