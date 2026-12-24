//! Preview builds: what is offered with the switch on and off, the copy of the data made before the
//! first one, and going back to stable. Releases are made up here; nothing reaches GitHub. Follows
//! test/preview-builds.test.mjs of the JavaScript host.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Value};
use bk_care::{
    moved,
    preview::{
        Files, Newest, discard_before_preview, is_javascript, is_preview, is_released, on_preview, preview_backup_path, preview_release, release_url,
        save_before_preview, way_back,
    },
    release::Release,
    updates::{AppUpdates, AutoChoice, InstallError, Kind, Restart, UpdateOptions, Updater},
    version::greater,
    web::{Web, WebFailure, WebRequest, WebResponse},
};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use serde_json::json;
use tokio::sync::Notify;

fn release(version: &str) -> Release {
    let assets = ["SHA256SUMS".to_owned(), format!("Botkins-{version}-arm64-mac.zip"), "latest-mac.yml".into()];
    Release { version: version.into(), assets: assets.into() }
}

/// A Mac app: its stable release, its previews, what it staged and restarted into.
struct Mac {
    stable: Mutex<String>,
    preview: Mutex<Result<Newest, String>>,
    asked: AtomicUsize,
    staged: Mutex<Vec<(String, bool)>>,
    restarts: Mutex<Vec<Restart>>,
    blocker: Mutex<Option<String>>,
    /// The download fails.
    breaks: Mutex<bool>,
    /// Holds a search for previews until it is told.
    gate: Mutex<Option<Arc<Notify>>>,
}

impl Mac {
    fn new(stable: &str, preview: &str) -> Arc<Self> {
        Arc::new(Self {
            stable: Mutex::new(stable.into()),
            preview: Mutex::new(Ok(Newest::Found(release(preview)))),
            asked: AtomicUsize::new(0),
            staged: Mutex::default(),
            restarts: Mutex::default(),
            blocker: Mutex::default(),
            breaks: Mutex::default(),
            gate: Mutex::default(),
        })
    }

    fn staged(&self) -> Vec<(String, bool)> {
        self.staged.lock().clone()
    }

    fn restarts(&self) -> Vec<(String, bool)> {
        self.restarts.lock().iter().map(|restart| (restart.version.clone(), restart.back)).collect()
    }
}

impl Updater for Mac {
    fn latest(&self) -> BoxFuture<Result<Release, String>> {
        let stable = release(&self.stable.lock());
        Box::pin(async move { Ok(stable) })
    }
    fn previews(&self, after: String, _files: Files) -> BoxFuture<Result<Newest, String>> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let (found, gate) = (self.preview.lock().clone(), self.gate.lock().clone());
        Box::pin(async move {
            if let Some(gate) = gate {
                gate.notified().await;
            }
            found.map(|found| match found {
                Newest::Found(release) if !greater(&release.version, &after).unwrap() => Newest::Nothing,
                found => found,
            })
        })
    }
    fn named(&self, version: String, _mac: bool) -> BoxFuture<Result<Release, String>> {
        let mut found = release(&version);
        found.assets.push(format!("botkins-desktop-{version}-arm64.tar.gz"));
        Box::pin(async move { Ok(found) })
    }
    fn stage(&self, version: &str, back: bool) -> BoxFuture<Result<(), InstallError>> {
        self.staged.lock().push((version.into(), back));
        let breaks = *self.breaks.lock();
        Box::pin(async move { if breaks { Err(InstallError::new("cut off")) } else { Ok(()) } })
    }
    fn restart(&self, restart: Restart) -> BoxFuture<Result<(), InstallError>> {
        self.restarts.lock().push(restart);
        Box::pin(async { Ok(()) })
    }
    fn install_blocker(&self) -> BoxFuture<Option<String>> {
        let blocker = self.blocker.lock().clone();
        Box::pin(async move { blocker })
    }
}

struct Switch(AtomicBool);

impl AutoChoice for Switch {
    fn get(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
    fn set(&self, on: bool) {
        self.0.store(on, Ordering::SeqCst);
    }
}

type Saved = Arc<Mutex<Vec<(String, String)>>>;

struct Rig {
    mac: Arc<Mac>,
    updates: Arc<AppUpdates>,
    switch: Arc<Switch>,
    saved: Saved,
}

fn rig(current: &str, on: bool, mac: Arc<Mac>, change: impl FnOnce(&mut UpdateOptions)) -> Rig {
    let (switch, saved) = (Arc::new(Switch(AtomicBool::new(on))), Saved::default());
    let mut options = UpdateOptions::new(current, "arm64");
    options.mac = true;
    options.preview = Some(switch.clone());
    options.opens_back_to = None;
    let (save, looked) = (saved.clone(), saved.clone());
    options.backup = Some(Arc::new(move |from, to| {
        save.lock().push((from, to));
        Box::pin(async { Ok(PathBuf::from("/data/before-preview/x")) })
    }));
    options.backup_path = Some(Arc::new(move || (!looked.lock().is_empty()).then(|| "/data/before-preview/x".to_owned())));
    change(&mut options);
    Rig { updates: AppUpdates::new(mac.clone(), options), mac, switch, saved }
}

async fn settle() {
    for _ in 0..60 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn off_is_todays_behaviour_and_turning_it_on_looks_at_once_and_offers_the_preview() {
    let rig = rig("0.18.0", false, Mac::new("0.18.0", "0.18.1-preview.1"), |_| {});
    let updates = &rig.updates;
    updates.check().await.unwrap();
    let current = json!({"status": "current", "current": "0.18.0", "latest": "0.18.0", "canInstall": false, "preview": false});
    assert_eq!(updates.status(), current);
    assert_eq!(rig.mac.asked.load(Ordering::SeqCst), 0, "off, the previews are never asked about");
    assert_eq!(updates.set_preview(&json!(true)).unwrap().text("status"), Some("checking"), "turning it on checks right away");
    settle().await;
    let offered =
        json!({"status": "available", "current": "0.18.0", "latest": "0.18.1-preview.1", "canInstall": true, "latestIsPreview": true, "preview": true});
    assert_eq!(updates.status(), offered);
    assert!(!updates.set_preview(&json!(false)).unwrap().yes("canInstall"), "switched off, the preview is off the table at once");
    settle().await;
    assert_eq!(updates.status(), current);
    updates.install(None, false).await.unwrap();
    assert!(rig.mac.staged().is_empty());
    assert_eq!(updates.set_preview(&json!("yes")).unwrap_err().message(), "Say on or off.");
    let plain = self::rig("0.18.0", false, Mac::new("0.18.0", "0.18.1-preview.1"), |options| options.preview = None).updates;
    assert!(plain.status().get("preview").is_none() && plain.status().get("backup").is_none());
    assert_eq!(plain.set_preview(&json!(true)).unwrap_err().message(), "This copy of Botkins doesn't take preview builds.");
}

#[tokio::test(start_paused = true)]
async fn a_later_stable_release_replaces_a_preview() {
    let rig = rig("0.18.1-preview.1", true, Mac::new("0.18.1", "0.18.1-preview.2"), |_| {});
    let state = rig.updates.check().await.unwrap();
    assert_eq!((state.text("status"), state.text("latest")), (Some("available"), Some("0.18.1")));
    rig.updates.install(None, false).await.unwrap();
    settle().await;
    assert_eq!(rig.mac.restarts(), [("0.18.1".to_owned(), false)]);
    assert!(rig.saved.lock().is_empty(), "stable is no first preview");
}

#[tokio::test(start_paused = true)]
async fn a_switch_turned_while_looking_is_answered_for() {
    let mac = Mac::new("0.18.0", "0.18.1-preview.1");
    let gate = Arc::new(Notify::new());
    *mac.gate.lock() = Some(gate.clone());
    let rig = rig("0.18.0", true, mac, |_| {});
    let looking = tokio::spawn({
        let updates = rig.updates.clone();
        async move { updates.check().await }
    });
    settle().await;
    rig.updates.set_preview(&json!(false)).unwrap();
    gate.notify_one();
    looking.await.unwrap().unwrap();
    let state = rig.updates.status();
    assert_eq!((state.text("status"), state.text("latest")), (Some("current"), Some("0.18.0")));
}

#[tokio::test(start_paused = true)]
async fn a_preview_that_cannot_be_read_or_has_no_build_leaves_stable_on_offer_with_one_quiet_line() {
    let mac = Mac::new("0.18.2", "0.18.3-preview.1");
    *mac.preview.lock() = Ok(Newest::Missing("0.18.3-preview.1".into()));
    let missing = rig("0.18.0", true, mac, |_| {});
    missing.updates.check().await.unwrap();
    let state = missing.updates.status();
    assert_eq!((state.text("status"), state.text("latest"), state.yes("canInstall"), state.text("message")), (Some("available"), Some("0.18.2"), true, None));
    assert_eq!(state.text("previewNote"), Some("Preview 0.18.3-preview.1 has no build for this computer yet, so it stays on stable."));
    let mac = Mac::new("0.18.0", "0.18.1-preview.1");
    *mac.preview.lock() = Err("HTTP 503".into());
    let down = rig("0.18.0", true, mac, |_| {});
    down.updates.check().await.unwrap();
    let state = down.updates.status();
    assert_eq!(
        (state.text("status"), state.text("previewNote")),
        (Some("current"), Some("Couldn't check for preview builds, so only stable releases are shown."))
    );
}

#[tokio::test(start_paused = true)]
async fn the_data_is_copied_before_the_first_preview_goes_on_and_with_no_copy_there_is_no_preview() {
    let first = rig("0.18.0", true, Mac::new("0.18.0", "0.18.1-preview.1"), |_| {});
    first.updates.install(None, false).await.unwrap();
    settle().await;
    assert_eq!(*first.saved.lock(), [("0.18.0".to_owned(), "0.18.1-preview.1".to_owned())]);
    assert_eq!(first.mac.staged(), [("0.18.1-preview.1".to_owned(), false)]);
    assert_eq!(first.mac.restarts(), [("0.18.1-preview.1".to_owned(), false)]);
    assert_eq!(first.updates.status().text("backup"), Some("/data/before-preview/x"), "and it is said where");
    let full = rig("0.18.0", true, Mac::new("0.18.0", "0.18.1-preview.1"), |options| {
        options.backup = Some(Arc::new(|_, _| Box::pin(async { Err(Error::new("The disk is full.")) })));
    });
    let refused = full.updates.install(None, false).await.unwrap_err();
    assert_eq!(refused.message(), "Botkins couldn't save a copy of your data first, so the preview wasn't installed: The disk is full.");
    assert!(full.mac.staged().is_empty());
    assert_eq!(full.updates.status().text("message"), Some(refused.message()), "the window says so too");
    // From one preview to the next, the copy from before the first stays the one.
    let next = rig("0.18.1-preview.1", true, Mac::new("0.18.0", "0.18.1-preview.2"), |_| {});
    next.updates.install(None, false).await.unwrap();
    assert!(next.saved.lock().is_empty());
    assert_eq!(next.mac.staged(), [("0.18.1-preview.2".to_owned(), false)]);
}

#[tokio::test]
async fn a_preview_that_does_not_go_on_leaves_no_copy_behind() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("window.json"), "{}").unwrap();
    let data = dir.path().to_owned();
    let mac = Mac::new("0.18.0", "0.18.1-preview.1");
    *mac.breaks.lock() = true;
    let rig = rig("0.18.0", true, mac, |options| {
        let (save, look) = (data.clone(), data.clone());
        options.backup = Some(Arc::new(move |from, to| {
            let saved = save_before_preview(&save, &[], &from, &to);
            Box::pin(async move { saved })
        }));
        options.backup_path = Some(Arc::new(move || preview_backup_path(&look)));
    });
    for _ in 0..3 {
        rig.updates.install(None, false).await.unwrap_err();
        assert_eq!(names(&data.join("before-preview")), Vec::<String>::new(), "an install that keeps failing leaves nothing");
    }
    *rig.mac.breaks.lock() = false;
    rig.updates.install(None, false).await.unwrap();
    assert_eq!(names(&data.join("before-preview")).len(), 2, "the copy and its record");
}

#[tokio::test(start_paused = true)]
async fn installing_by_itself_takes_a_preview_only_while_the_switch_is_on() {
    let auto = || Some(Arc::new(Switch(AtomicBool::new(true))) as Arc<dyn AutoChoice>);
    let on = rig("0.18.0", true, Mac::new("0.18.0", "0.18.1-preview.1"), |options| options.auto = auto());
    on.updates.check().await.unwrap();
    settle().await;
    assert_eq!((on.saved.lock().len(), on.mac.restarts()), (1, vec![("0.18.1-preview.1".to_owned(), false)]));
    let off = rig("0.18.0", false, Mac::new("0.18.0", "0.18.1-preview.1"), |options| options.auto = auto());
    off.updates.check().await.unwrap();
    tokio::time::advance(Duration::from_secs(60)).await;
    settle().await;
    assert!(off.mac.restarts().is_empty());

    // Switched off between the start of the install and the restart: the preview isn't installed.
    let gate = Arc::new(Notify::new());
    let held = gate.clone();
    let late = rig("0.18.0", true, Mac::new("0.18.0", "0.18.1-preview.1"), |options| options.auto = auto());
    let waits: BoxFuture<()> = Box::pin(async move { held.notified().await });
    late.updates.install(Some(waits), true).await.unwrap();
    late.switch.set(false);
    gate.notify_one();
    settle().await;
    assert!(late.mac.restarts().is_empty());
    assert_eq!((late.updates.status().text("status"), late.updates.status().text("latest")), (Some("current"), Some("0.18.0")));
}

#[tokio::test(start_paused = true)]
async fn off_on_a_preview_keeps_it_and_offers_the_latest_stable_release_with_a_warning() {
    let rig = rig("0.18.1-preview.1", false, Mac::new("0.18.0", "0.18.1-preview.1"), |_| {});
    let updates = &rig.updates;
    updates.check().await.unwrap();
    let state = updates.status();
    assert_eq!((state.text("status"), state.yes("canInstall")), (Some("current"), false), "nothing goes back by itself");
    let back = state.at("back");
    assert_eq!((back.text("version"), back.yes("canInstall"), back.text("message")), (Some("0.18.0"), true, None));
    assert_eq!(
        back.text("warning"),
        Some(
            "Botkins can't promise that 0.18.0 opens everything 0.18.1-preview.1 saved. Your data stays as it is now: the copy made before the preview is not restored."
        )
    );
    updates.install(None, false).await.unwrap();
    assert!(rig.mac.staged().is_empty(), "an install is not a way back");
    updates.set_preview(&json!(true)).unwrap();
    settle().await;
    assert!(updates.status().get("back").is_none(), "on, there is nothing to go back from");
    assert_eq!(updates.go_back(None).await.unwrap_err().message(), "There is no earlier release to go back to from here.");
    updates.set_preview(&json!(false)).unwrap();
    settle().await;
    let state = updates.go_back(None).await.unwrap();
    assert_eq!(state.text("status"), Some("restarting"));
    settle().await;
    assert_eq!((rig.mac.staged(), rig.mac.restarts()), (vec![("0.18.0".to_owned(), true)], vec![("0.18.0".to_owned(), true)]));
    assert!(rig.saved.lock().is_empty());

    let known = self::rig("0.18.1-preview.1", false, Mac::new("0.18.0", "0.18.1-preview.1"), |options| options.opens_back_to = Some("0.18.0".into()));
    known.updates.check().await.unwrap();
    assert!(known.updates.status().at("back").get("warning").is_none(), "known to open the data: nothing to warn of");
    let older = self::rig("0.18.1-preview.1", false, Mac::new("0.17.99", "0.18.1-preview.1"), |options| options.opens_back_to = Some("0.18.0".into()));
    older.updates.check().await.unwrap();
    assert!(older.updates.status().at("back").text("warning").is_some());
    let stable = self::rig("0.18.0", false, Mac::new("0.18.0", "0.18.1-preview.1"), |_| {});
    stable.updates.check().await.unwrap();
    assert_eq!(stable.updates.go_back(None).await.unwrap_err().message(), "There is no earlier release to go back to from here.");
}

#[tokio::test(start_paused = true)]
async fn a_copy_that_cannot_go_back_by_itself_says_why_and_opens_the_releases_page() {
    let mac = Mac::new("0.18.0", "0.18.1-preview.1");
    *mac.blocker.lock() = Some("Move Botkins.app to Applications.".into());
    let back = rig("0.18.1-preview.1", false, mac, |_| {});
    back.updates.check().await.unwrap();
    assert_eq!(back.updates.status().at("back").text("message"), Some("Move Botkins.app to Applications."));
    assert_eq!(back.updates.go_back(None).await.unwrap_err().message(), "Move Botkins.app to Applications.");
    assert_eq!(back.updates.release_page(true).await.unwrap(), "https://github.com/promptclickrun/Botkins/releases/latest");
    let by_hand = rig("0.18.1-preview.1", false, Mac::new("0.18.0", "0.18.1-preview.1"), |options| options.mac = false);
    let refused = by_hand.updates.go_back(None).await.unwrap_err();
    assert_eq!(refused.message(), "This copy can't go back by itself. Download Botkins 0.18.0 from GitHub Releases.");
}

#[tokio::test(start_paused = true)]
async fn a_copy_that_installs_by_hand_gets_the_data_copied_when_its_previews_page_is_opened() {
    let mac = Mac::new("0.18.0", "0.18.1-preview.1");
    *mac.blocker.lock() = Some("Move Botkins.app to Applications.".into());
    let rig = rig("0.18.0", true, mac, |_| {});
    rig.updates.check().await.unwrap();
    assert_eq!(rig.updates.release_page(false).await.unwrap(), "https://github.com/promptclickrun/Botkins/releases/tag/v0.18.1-preview.1");
    assert_eq!(rig.saved.lock().len(), 1);
}

/// A Linux tarball's app, whose own updater may be too old for a preview.
struct Linux(AtomicBool, Mutex<Vec<Option<Kind>>>);

impl Updater for Linux {
    fn latest(&self) -> BoxFuture<Result<Release, String>> {
        Box::pin(async { Ok(Release { version: "0.18.0".into(), assets: vec!["botkins-desktop-0.18.0.tar.gz".into()] }) })
    }
    fn previews(&self, _after: String, files: Files) -> BoxFuture<Result<Newest, String>> {
        assert_eq!(files("0.18.1-preview.1"), [["botkins-desktop-0.18.1-preview.1.tar.gz", "SHA256SUMS", "SHA256SUMS.asc"]]);
        let assets = files("0.18.1-preview.1").concat();
        Box::pin(async { Ok(Newest::Found(Release { version: "0.18.1-preview.1".into(), assets })) })
    }
    fn restart(&self, _restart: Restart) -> BoxFuture<Result<(), InstallError>> {
        Box::pin(async { Ok(()) })
    }
    fn linux_unit_available(&self, kind: Option<Kind>) -> BoxFuture<bool> {
        self.1.lock().push(kind);
        let there = kind.is_none() || self.0.load(Ordering::SeqCst);
        Box::pin(async move { there })
    }
}

#[tokio::test(start_paused = true)]
async fn an_older_updater_on_linux_takes_no_preview_and_says_what_it_needs() {
    let linux = Arc::new(Linux(AtomicBool::new(false), Mutex::default()));
    let make = |current: &str, on: bool| {
        let mut options = UpdateOptions::new(current, "x64");
        options.linux = true;
        options.preview = Some(Arc::new(Switch(AtomicBool::new(on))));
        options.preview_unit_missing = Some("Previews need the newer updater.".into());
        AppUpdates::new(linux.clone(), options)
    };
    let state = make("0.18.0", true).check().await.unwrap();
    assert_eq!(
        (state.text("latest"), state.yes("canInstall"), state.text("message")),
        (Some("0.18.1-preview.1"), false, Some("Previews need the newer updater."))
    );
    // Off, an update to stable needs no newer one.
    assert!(make("0.17.99", false).check().await.unwrap().yes("canInstall"));
    let state = make("0.18.1-preview.1", false).check().await.unwrap();
    assert_eq!((state.at("back").yes("canInstall"), state.at("back").text("message")), (false, Some("Previews need the newer updater.")));
    linux.0.store(true, Ordering::SeqCst);
    assert!(make("0.18.0", true).check().await.unwrap().yes("canInstall"));
    assert!(make("0.18.1-preview.1", false).check().await.unwrap().at("back").yes("canInstall"));
    assert_eq!(*linux.1.lock(), [Some(Kind::Preview), None, Some(Kind::Preview), Some(Kind::Back), Some(Kind::Preview), Some(Kind::Preview), Some(Kind::Back)]);
}

// ── two lanes ───────────────────────────────────────────────────────────────────────────────────

#[test]
fn a_version_is_on_the_preview_lane_while_it_is_ahead_of_the_latest_release() {
    assert!(on_preview("0.18.3", "0.18.2") && !on_preview("0.18.3", "0.18.3") && !on_preview("0.18.3", "0.18.4"));
    assert!(on_preview("0.18.2-preview.1", "0.18.2"), "one with a preview's own name always is");
    assert!(!on_preview("nonsense", "0.18.2"));
    for version in ["0.18.3", "0.18.3-preview.2", "10.0.0"] {
        assert!(is_released(version), "{version}");
    }
    for version in ["v0.18.3", " 0.18.3", "0.18.3+a", "0.18.3-rc.1", "0.18", "", "0.18.03"] {
        assert!(!is_released(version), "{version}");
    }
    for version in ["0.17.99", "0.18.0", "0.18.1-preview.2", "0.18.1", "0.18.2"] {
        assert!(is_javascript(version), "{version}");
    }
    for version in ["0.18.2-preview.1", "0.18.2-preview.2", "0.18.3", "1.0.0", "", "x"] {
        assert!(!is_javascript(version), "{version}");
    }
    assert!(greater("0.18.2", "0.18.2-preview.10").unwrap() && greater("0.18.2-preview.10", "0.18.2-preview.2").unwrap(), "the old names still sort");
}

#[test]
fn the_way_back_goes_to_the_latest_release_or_to_the_last_one_of_the_javascript_host() {
    let back = |current: &str, stable: &str, opens: Option<&str>| way_back(current, stable, opens);
    let known = Some("0.18.0");
    assert_eq!(back("0.18.3", "0.18.2", known).as_deref(), Some("0.18.2"), "before it is promoted");
    assert_eq!(back("0.18.3", "0.18.3", known).as_deref(), Some("0.18.2"), "and after");
    assert_eq!(back("0.18.4", "0.18.3", known).as_deref(), Some("0.18.3"), "from a later preview");
    assert_eq!(back("0.18.4", "0.18.4", known).as_deref(), Some("0.18.2"));
    assert_eq!(back("0.18.4", "0.18.4", Some("0.18.3")), None, "once that release can't open the data");
    assert_eq!(back("0.18.4", "0.18.4", None), None, "nor when nobody knows");
    assert_eq!(back("0.18.4", "0.18.3", None).as_deref(), Some("0.18.3"), "the latest release can always be asked for");
    for current in ["0.18.2", "0.18.1", "0.18.2-preview.1", "x"] {
        assert_eq!(back(current, "0.18.2", known), None, "{current}");
    }
}

#[test]
fn a_release_that_is_not_the_latest_is_opened_on_its_own_page() {
    let page = |name: &str| format!("https://github.com/promptclickrun/Botkins/releases/{name}");
    assert_eq!(release_url(Some("0.18.3"), Some("0.18.2")), page("tag/v0.18.3"));
    assert_eq!(release_url(Some("0.18.2"), Some("0.18.3")), page("tag/v0.18.2"));
    assert_eq!(release_url(Some("0.18.3"), Some("0.18.3")), page("latest"));
    assert_eq!(release_url(None, Some("0.18.3")), page("latest"));
}

/// GitHub's feed, or its API when the feed doesn't come, and what every release holds.
struct GitHub {
    feed: Option<Vec<&'static str>>,
    api: Option<Value>,
}

impl Web for GitHub {
    fn send(&self, request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        let answer = |status: u16, body: String| WebResponse { status, headers: Default::default(), body: body.into_bytes() };
        let refused = || answer(403, String::new());
        let found = if request.url.ends_with("/releases.atom") {
            self.feed.as_ref().map_or_else(refused, |tags| {
                let links: String = tags.iter().map(|tag| format!("<link href=\"https://github.com/promptclickrun/Botkins/releases/tag/v{tag}\"/>")).collect();
                answer(200, format!("<feed>{links}</feed>"))
            })
        } else if request.url.starts_with("https://api.github.com/") {
            self.api.as_ref().map_or_else(refused, |list| answer(200, list.to_string()))
        } else {
            let version = request.url.split("/download/v").nth(1).and_then(|rest| rest.split('/').next()).unwrap_or_default().to_owned();
            answer(200, format!("{}  botkins-terminal-{version}-linux-x64.tar.gz\n", "a".repeat(64)))
        };
        Box::pin(async move { Ok(found) })
    }
}

fn terminal() -> Files {
    Arc::new(|version| vec![vec![format!("botkins-terminal-{version}-linux-x64.tar.gz"), "SHA256SUMS".into(), "SHA256SUMS.asc".into()]])
}

#[tokio::test]
async fn a_plain_release_ahead_of_the_latest_is_found_with_the_feed_and_with_the_api() {
    let newest = |web: GitHub, after: &'static str| async move {
        match preview_release(&web, None, after, &terminal()).await {
            Ok(Newest::Found(release)) => Ok(Some(release.version)),
            Ok(_) => Ok(None),
            Err(_) => Err(()),
        }
    };
    let listed = || vec!["0.18.3", "0.18.2", "0.18.2-preview.1", "0.18.1"];
    let feed = || GitHub { feed: Some(listed()), api: None };
    assert_eq!(newest(feed(), "0.18.2").await, Ok(Some("0.18.3".into())));
    assert_eq!(newest(feed(), "0.18.3").await, Ok(None), "promoted, or installed: there is nothing newer");
    assert_eq!(newest(feed(), "0.18.1").await, Ok(Some("0.18.3".into())), "the newest, not the next");
    // The API says which ones are previews. A draft, or one that was promoted just now, is not one of them.
    let one = |version: &str, prerelease: bool, draft: bool| {
        let assets = [format!("botkins-terminal-{version}-linux-x64.tar.gz"), "SHA256SUMS".into(), "SHA256SUMS.asc".into()];
        json!({"tag_name": format!("v{version}"), "prerelease": prerelease, "draft": draft, "assets": assets.map(|name| json!({"name": name}))})
    };
    let api = |list: Value| GitHub { feed: None, api: Some(list) };
    assert_eq!(newest(api(json!([one("0.18.4", true, true), one("0.18.3", true, false)])), "0.18.2").await, Ok(Some("0.18.3".into())));
    assert_eq!(newest(api(json!([one("0.18.3", false, false)])), "0.18.2").await, Ok(None));
    assert_eq!(newest(GitHub { feed: None, api: None }, "0.18.2").await, Err(()), "neither answers: nothing is made up");
}

#[tokio::test(start_paused = true)]
async fn a_plain_preview_is_offered_only_with_the_switch_on_and_promotion_installs_nothing_again() {
    let off = rig("0.18.2", false, Mac::new("0.18.2", "0.18.3"), |_| {});
    off.updates.check().await.unwrap();
    let state = off.updates.status();
    assert_eq!((state.text("status"), state.text("latest"), state.get("latestIsPreview")), (Some("current"), Some("0.18.2"), None));
    assert_eq!(off.mac.asked.load(Ordering::SeqCst), 0);

    let on = rig("0.18.3", true, Mac::new("0.18.3", "0.18.4"), |options| options.auto = Some(Arc::new(Switch(AtomicBool::new(true)))));
    on.updates.check().await.unwrap();
    settle().await;
    assert_eq!(on.mac.restarts(), [("0.18.4".to_owned(), false)], "installing by itself takes it too");
    assert_eq!(*on.saved.lock(), [("0.18.3".to_owned(), "0.18.4".to_owned())], "and the data is copied first");
    assert_eq!(on.mac.restarts.lock()[0].kind, Some(Kind::Preview));

    // It is installed now, then the next one comes, and then it is promoted.
    let there = rig("0.18.4", true, Mac::new("0.18.3", "0.18.4"), |options| options.auto = Some(Arc::new(Switch(AtomicBool::new(true)))));
    there.updates.check().await.unwrap();
    let state = there.updates.status();
    assert_eq!((state.text("status"), state.yes("currentIsPreview"), state.get("back")), (Some("current"), true, None));
    *there.mac.stable.lock() = "0.18.4".into();
    there.updates.check().await.unwrap();
    settle().await;
    let state = there.updates.status();
    assert_eq!((state.text("status"), state.text("latest"), state.get("currentIsPreview")), (Some("current"), Some("0.18.4"), None));
    assert!(there.mac.staged().is_empty() && there.mac.restarts().is_empty(), "the same files: nothing is installed again");
    *there.mac.stable.lock() = "0.18.5".into();
    there.updates.install(None, false).await.unwrap();
    settle().await;
    assert_eq!(
        there.mac.restarts.lock()[0],
        Restart { unasked: false, version: "0.18.5".into(), back: false, kind: None },
        "the plain updater takes a stable one"
    );
    assert!(there.saved.lock().is_empty());
}

#[tokio::test(start_paused = true)]
async fn when_previews_cannot_be_asked_about_a_preview_stays_where_it_is() {
    let mac = Mac::new("0.18.2", "0.18.4");
    *mac.preview.lock() = Err("HTTP 403".into());
    let rig = rig("0.18.3", true, mac, |_| {});
    rig.updates.check().await.unwrap();
    let state = rig.updates.status();
    assert_eq!((state.text("status"), state.get("back")), (Some("current"), None));
    assert_eq!(state.text("previewNote"), Some("Couldn't check for preview builds, so only stable releases are shown."));
}

/// Data that came from the JavaScript host's 0.18.2, as this host's first start notes it.
fn moved_data() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(moved::RECORD), r#"{"from":"0.18.2","to":"0.18.3","copy":"saved","opened":true}"#).unwrap();
    dir
}

#[tokio::test(start_paused = true)]
async fn whoever_came_from_the_javascript_host_can_go_back_to_its_last_release_by_name() {
    let data = moved_data();
    let auto = Arc::new(Switch(AtomicBool::new(true)));
    let make = |mac: bool, stable: &str, preview: bool| {
        let (folder, choice) = (data.path().to_owned(), auto.clone());
        rig("0.18.3", preview, Mac::new(stable, stable), |options| {
            (options.mac, options.linux) = (mac, !mac);
            options.data = Some(folder);
            options.opens_back_to = Some("0.18.0".into());
            options.auto = Some(choice);
        })
    };
    // Whether it is promoted or not, and with the switch on or off, there is one way back, to the same release.
    for (stable, preview) in [("0.18.2", false), ("0.18.2", true), ("0.18.3", false), ("0.18.3", true)] {
        let rig = make(true, stable, preview);
        rig.updates.check().await.unwrap();
        let state = rig.updates.status();
        assert_eq!(state.at("back"), &json!({"version": "0.18.2", "canInstall": true}), "{stable} {preview}");
        assert_eq!(rig.updates.release_page(true).await.unwrap().ends_with("latest"), stable == "0.18.2");
        rig.updates.go_back(None).await.unwrap();
        settle().await;
        assert_eq!((rig.mac.staged(), rig.mac.restarts()), (vec![("0.18.2".to_owned(), true)], vec![("0.18.2".to_owned(), true)]));
        assert_eq!(rig.mac.restarts.lock()[0].kind, Some(Kind::Back));
        assert!(auto.get(), "the Mac app of that release installs nothing by itself");
    }
    // On Linux that release would install 0.18.3 again by itself, so that is switched off, and said before.
    let linux = make(false, "0.18.3", false);
    linux.updates.check().await.unwrap();
    assert_eq!(
        linux.updates.status().at("back").text("warning"),
        Some("Your data stays as it is now. Botkins stops installing updates by itself, so that 0.18.2 stays.")
    );
    linux.updates.go_back(None).await.unwrap();
    settle().await;
    assert!(!auto.get());
    linux.updates.failed_install(&InstallError::new("no"));
    assert!(auto.get(), "it didn't go, so the choice is what it was");
    // A workspace that began with this host has nothing to go back to, and one of later data neither.
    let fresh = rig("0.18.3", false, Mac::new("0.18.3", "0.18.3"), |options| {
        options.data = Some(std::env::temp_dir().join("botkins-no-such-folder"));
        options.opens_back_to = Some("0.18.0".into());
    });
    fresh.updates.check().await.unwrap();
    assert!(fresh.updates.status().get("back").is_none());
    let folder = data.path().to_owned();
    let later = rig("0.18.9", false, Mac::new("0.18.9", "0.18.9"), |options| {
        options.data = Some(folder);
        options.opens_back_to = Some("0.18.3".into());
    });
    later.updates.check().await.unwrap();
    assert!(later.updates.status().get("back").is_none());
}

/// A host on Linux over `data`, as each start makes one, with `auto` as the choice that is kept in the data.
fn started(current: &str, data: &Path, auto: &Arc<Switch>) -> Rig {
    let (folder, choice) = (data.to_owned(), auto.clone());
    rig(current, false, Mac::new(current, current), |options| {
        (options.mac, options.linux) = (false, true);
        options.data = Some(folder);
        options.opens_back_to = Some("0.18.0".into());
        options.auto = Some(choice);
    })
}

/// The host of `version` opened the data: it writes its version into it.
fn had_by(data: &Path, version: &str) {
    let db = rusqlite::Connection::open(data.join("workspace.db")).unwrap();
    db.execute_batch("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)").unwrap();
    db.execute("INSERT OR REPLACE INTO kv VALUES ('__tool_catalog_version', ?)", [version]).unwrap();
}

/// Goes back from 0.18.4 to 0.18.2: the updater has the job, and the restart ends this host before it hears of it.
async fn left(auto: &Arc<Switch>) -> (tempfile::TempDir, Rig) {
    let data = moved_data();
    had_by(data.path(), "0.18.4");
    let host = started("0.18.4", data.path(), auto);
    host.updates.check().await.unwrap();
    host.updates.go_back(None).await.unwrap();
    settle().await;
    assert_eq!(host.mac.restarts(), [("0.18.2".to_owned(), true)]);
    assert!(!auto.get(), "off, so that 0.18.2 stays");
    (data, host)
}

/// As if going back had been asked for `minutes` ago.
fn ago(data: &Path, minutes: i64) {
    let file = data.join("went-back.json");
    let mut left: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    left["at"] = json!(left.at("at").as_i64().unwrap() - minutes * 60_000);
    std::fs::write(file, left.to_string()).unwrap();
}

#[tokio::test(start_paused = true)]
async fn whoever_went_back_keeps_automatic_updates_off() {
    let auto = Arc::new(Switch(AtomicBool::new(true)));
    let (data, _) = left(&auto).await;
    // 0.18.2 stayed. Weeks later the person updates by hand, and sees the choice as 0.18.2 showed it.
    had_by(data.path(), "0.18.2");
    ago(data.path(), 30 * 24 * 60);
    started("0.18.4", data.path(), &auto);
    assert!(!auto.get());
    had_by(data.path(), "0.18.4");
    started("0.18.4", data.path(), &auto);
    assert!(!auto.get(), "nor at the start after that");
}

#[tokio::test(start_paused = true)]
async fn a_going_back_that_fails_before_or_after_the_restart_leaves_automatic_updates_on() {
    // Before: the host still runs, and hears of it.
    let auto = Arc::new(Switch(AtomicBool::new(true)));
    let (data, host) = left(&auto).await;
    host.updates.failed_install(&InstallError::new("the job failed"));
    assert!(auto.get());
    // The person switches it off after that, which no start undoes.
    host.updates.set_auto(&json!(false)).unwrap();
    started("0.18.4", data.path(), &auto);
    assert!(!auto.get());

    // After: 0.18.2 had the data for a moment, didn't stay up, and the updater put 0.18.4 back.
    let auto = Arc::new(Switch(AtomicBool::new(true)));
    let (data, _) = left(&auto).await;
    had_by(data.path(), "0.18.2");
    started("0.18.4", data.path(), &auto);
    assert!(auto.get());
    // Once: what the person chooses from now on stays.
    auto.set(false);
    started("0.18.4", data.path(), &auto);
    assert!(!auto.get());

    // After: 0.18.2 never came as far as the data, and the computer was off until the next day.
    let auto = Arc::new(Switch(AtomicBool::new(true)));
    let (data, _) = left(&auto).await;
    ago(data.path(), 24 * 60);
    started("0.18.4", data.path(), &auto);
    assert!(auto.get());
}

#[tokio::test(start_paused = true)]
async fn automatic_updates_that_were_off_stay_off_however_going_back_ends() {
    let auto = Arc::new(Switch(AtomicBool::new(false)));
    // It went, it failed at once, and it failed after the restart, with and without 0.18.2 on the data.
    for (failed_at_once, had_last) in [(false, "0.18.2"), (true, "0.18.4"), (false, "0.18.4")] {
        let (data, host) = left(&auto).await;
        if failed_at_once {
            host.updates.failed_install(&InstallError::new("the job failed"));
        }
        had_by(data.path(), had_last);
        started("0.18.4", data.path(), &auto);
        assert!(!auto.get(), "{failed_at_once} {had_last}");
    }
}

// ── the copy ────────────────────────────────────────────────────────────────────────────────────

fn names(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

#[test]
fn the_copy_holds_the_database_as_it_stands_the_settings_and_the_config_and_fails_whole() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    std::fs::create_dir_all(data.join("link")).unwrap();
    let db = rusqlite::Connection::open(data.join("workspace.db")).unwrap();
    db.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1), (2)").unwrap();
    std::fs::write(data.join("window.json"), "{}").unwrap();
    std::fs::write(data.join("notes.txt"), "not a setting").unwrap();
    std::fs::write(data.join("link/link.json"), r#"{"enabled":true}"#).unwrap();
    std::fs::write(dir.path().join("config.json"), r#"{"name":"Studio"}"#).unwrap();
    assert_eq!(preview_backup_path(&data), None);
    let path = save_before_preview(&data, &[dir.path().join("config.json")], "0.18.0", "0.18.1-preview.1").unwrap();
    assert_eq!(path.parent().unwrap(), data.join("before-preview"));
    assert!(path.file_name().unwrap().to_string_lossy().starts_with("0.18.0-20"));
    assert_eq!(names(&path), ["config.json", "link.json", "window.json", "workspace.db"]);
    let copy = rusqlite::Connection::open(path.join("workspace.db")).unwrap();
    let count: i64 = copy.query_row("SELECT count(*) FROM t", [], |row| row.get(0)).unwrap();
    assert_eq!(count, 2, "what was still in the write-ahead log too");
    // Windows removes no file that is open, and the copy is removed further down.
    drop(copy);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&path.join("workspace.db")), mode(&path), mode(path.parent().unwrap())), (0o600, 0o700, 0o700));
    }
    let record: Value = serde_json::from_str(&std::fs::read_to_string(data.join("before-preview/latest.json")).unwrap()).unwrap();
    assert_eq!((record.text("path"), record.text("from"), record.text("to")), (path.to_str(), Some("0.18.0"), Some("0.18.1-preview.1")));
    assert_eq!(preview_backup_path(&data).as_deref(), path.to_str());
    // One file that can't be saved: no copy, and the last one stays the one that is named.
    std::fs::write(data.join("broken.db"), "not a database").unwrap();
    assert!(save_before_preview(&data, &[], "0.18.0", "0.18.1-preview.2").is_err());
    assert_eq!(names(&data.join("before-preview")).len(), 2, "the copy and its record");
    assert_eq!(preview_backup_path(&data).as_deref(), path.to_str());
    std::fs::remove_file(data.join("broken.db")).unwrap();
    // A copy whose preview never ran goes, and the one before it is named again. Only what this process made goes.
    std::thread::sleep(Duration::from_millis(5));
    let next = save_before_preview(&data, &[], "0.18.0", "0.18.1-preview.2").unwrap();
    assert_eq!(preview_backup_path(&data).as_deref(), next.to_str());
    discard_before_preview(&next).unwrap();
    assert!(!next.exists());
    assert_eq!(preview_backup_path(&data).as_deref(), path.to_str());
    discard_before_preview(&data).unwrap();
    assert!(data.join("workspace.db").exists());
    discard_before_preview(&path).unwrap();
    assert!(!data.join("before-preview/latest.json").exists(), "there was none before the first");
    let path = save_before_preview(&data, &[], "0.18.0", "0.18.1-preview.1").unwrap();
    std::fs::remove_dir_all(&path).unwrap();
    assert_eq!(preview_backup_path(&data), None, "a copy that was taken away is not named");
    assert!(is_preview("0.18.1-preview.1"));
}
