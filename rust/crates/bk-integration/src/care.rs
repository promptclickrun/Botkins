//! How the host looks after itself, put together from what this host has (`runtime.mjs`, `telemetry.mjs` and the
//! feedback of `link/server.mjs`): the update service, usage and diagnostics, the health watches, pruning and the
//! bug report, as [`bk_care::feature::install`] wants them.
//!
//! Only what is the host's own is built here: the telemetry object over the workspace's folder, the real disk
//! checks, the sentinel, the feedback with the clip rules of `bk-linkextras`, and what keeps a run from being
//! pruned (the Inbox's turns that wait for an outside agent). What belongs to the program around the host stays
//! behind [`Ports`]: the update service that stages and restarts, the relay's identity, the wake from sleep, the
//! reminder notice and the network. A trial run (its own data folder, the tests) sends no telemetry, looks for no
//! update, runs no sentinel and reaches no network, whatever the ports hold.
//!
//! Nothing here starts a timer: the feature's own start does, and each timer exists only while it has work.

use std::sync::{Arc, Weak};

use bk_base::{Error, Value, now_ms};
use bk_care::{
    disk::DiskHealth,
    feature::{self, CareFeature, FEATURE_CALLS, Notice, Parts},
    feedback::{Clips, Feedback, Relay},
    preview::{preview_backup_path, save_before_preview},
    prune::Keeps,
    schedule::{Power, Schedule},
    sentinel::{Limits, Sentinel},
    telemetry::{Env, ProcessEnv, Source, Telemetry, TelemetryOptions},
    updates::{AppUpdates, UpdateOptions, Updater},
    web::{Net, Web, WebFailure, WebRequest, WebResponse},
};
use bk_core::{AroundCalls, BoxFuture, Call, Registry, Workspace};
use bk_inbox::{delivery::Delivery, install::Hub};
use bk_linkextras::{CLIP_LIMITS, inspect_clip, strip_clip};
use bk_routines::reminders::Reminders;

use crate::import_sources::Scans;

pub type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// What the program around the host supplies. Each is left out when this copy has none, and the care says so
/// (a copy without an update service answers "doesn't look for updates"; one without a relay can't send feedback).
#[derive(Default)]
pub struct Ports {
    /// Stages the signed download and restarts into it (and what only the OS knows: a blocked bundle, a systemd
    /// unit). Without one, updates are not offered.
    pub updater: Option<Arc<dyn Updater>>,
    /// This computer's identity toward the relay. Without one, feedback can't be sent.
    pub relay: Option<Arc<dyn Relay>>,
    /// The computer waking from sleep, for the update checks.
    pub power: Option<Arc<dyn Power>>,
    /// Says one thing to the owner as a reminder notice (see [`reminder_notice`]).
    pub notice: Option<Notice>,
    /// The counts of automation `workspaceStats` shows with the sizes.
    pub automation: Option<Arc<dyn Fn() -> Value + Send + Sync>>,
    /// The host's `telemetry.enabled`, when it has one.
    pub telemetry_config: Option<Arc<dyn Fn() -> Option<bool> + Send + Sync>>,
    /// The environment telemetry and feedback clips read. The process's own when left out.
    pub env: Option<Arc<dyn Env>>,
    /// The network of telemetry and feedback. [`Net`] when left out, and never in a trial run.
    pub web: Option<Arc<dyn Web>>,
    /// The kernel's release, which telemetry sends as the OS version. Read from `/proc` on Linux when left out.
    pub os_release: Option<String>,
    /// Where lines for the local log go. `tracing` when left out.
    pub log: Option<Log>,
    /// The waits of the update checks. The defaults when left out.
    pub schedule: Option<Schedule>,
}

/// The owner's reminder notice, over the reminders the routines installed (a full disk is said once there).
pub fn reminder_notice(reminders: Arc<Reminders>) -> Notice {
    Arc::new(move |ws: &Arc<Workspace>, key: &str, title: &str, body: &str| {
        reminders.notice(ws, key, title, body, now_ms());
    })
}

/// What the Inbox keeps waiting counts as work that a prune must leave alone.
struct InboxKeeps(Arc<Delivery>);

impl Keeps for InboxKeeps {
    fn waiting_turns(&self, state: &bk_state::State) -> Vec<String> {
        self.0.waiting_turns(state)
    }
}

/// A network that is not there: a trial run asks nobody anything.
struct NoNet;

impl Web for NoNet {
    fn send(&self, _request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        Box::pin(async { Err("ENOTFOUND".to_owned()) })
    }
}

/// The clip rules of the link: stripped of names, times and places, and measured.
struct LinkClips;

impl Clips for LinkClips {
    fn strip(&self, bytes: &[u8]) -> Option<Vec<u8>> {
        strip_clip(bytes).ok()
    }

    fn seconds(&self, bytes: &[u8]) -> Option<f64> {
        inspect_clip(bytes, &CLIP_LIMITS).ok().map(|clip| clip.seconds)
    }
}

/// Counts the use of a place in the app for telemetry (`telemetry.feature`), as the calls are made. It holds the
/// care weakly, so it keeps nothing alive and does nothing once the care is gone.
struct Observe(Weak<CareFeature>);

impl AroundCalls for Observe {
    fn wants(&self, method: &str) -> bool {
        FEATURE_CALLS.iter().any(|(call, _)| *call == method)
    }

    fn before(&self, call: &Call) -> BoxFuture<()> {
        if let Some(care) = self.0.upgrade() {
            care.used(&call.method);
        }
        Box::pin(async {})
    }
}

fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
}

fn kernel_release() -> String {
    std::fs::read_to_string("/proc/sys/kernel/osrelease").map(|text| text.trim().to_owned()).unwrap_or_default()
}

/// Puts the care in the host: its calls and tools, its timers (they begin when the workspace starts) and the
/// count of calls for telemetry. Once, before the registry is fixed. `hub` is the Inbox of this workspace, whose
/// turns that wait for an outside agent are kept from a prune.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, trial: bool, hub: Arc<Hub>, ports: Ports) -> Arc<CareFeature> {
    let Ports { updater, relay, power, notice, automation, telemetry_config, env, web, os_release, log, schedule } = ports;
    let env: Arc<dyn Env> = env.unwrap_or_else(|| Arc::new(ProcessEnv));
    let web: Arc<dyn Web> = if trial { Arc::new(NoNet) } else { web.unwrap_or_else(|| Arc::new(Net::new())) };
    let host = ws.host.clone();
    let telemetry = Telemetry::new(TelemetryOptions {
        data_dir: ws.dir().to_owned(),
        source: if host.headless() { Source::Host } else { Source::Desktop },
        version: ws.version().to_owned(),
        channel: (if host.packaged() { "release" } else { "dev" }).to_owned(),
        env: env.clone(),
        config: telemetry_config.unwrap_or_else(|| Arc::new(|| None)),
        web: web.clone(),
        trial,
        platform: bk_core::platform().to_owned(),
        os_release: os_release.unwrap_or_else(kernel_release),
        arch: arch().to_owned(),
    });
    if bk_base::experiments::enabled("trace") {
        let consent = Arc::downgrade(&telemetry);
        ws.services
            .put(Arc::new(bk_core::OutcomeDiagnostics(Box::new(move || consent.upgrade().is_some_and(|telemetry| telemetry.status()["enabled"] == true)))));
    }
    let feedback = Arc::new(Feedback::new(relay, web, Arc::new(LinkClips), &telemetry, host, env));
    // A trial run looks for no update, however the program around it is set up.
    let updates = updater.filter(|updater| !trial || updater.in_trial()).map(|updater| {
        let mut options = UpdateOptions::new(ws.version(), arch());
        options.mac = bk_core::platform() == "darwin";
        options.linux = bk_core::platform() == "linux";
        options.auto = Some(feature::SavedAuto::new(ws));
        options.preview = Some(feature::SavedPreview::new(ws));
        // The copy of the data made before the first preview. What is on screen now is in it.
        let (dir, saved) = (ws.dir().to_owned(), Arc::downgrade(ws));
        options.backup = Some(Arc::new(move |from, to| {
            let (dir, ws) = (dir.clone(), saved.upgrade());
            Box::pin(async move {
                if let Some(ws) = ws {
                    ws.store().flush().await?;
                }
                let copied = tokio::task::spawn_blocking(move || save_before_preview(&dir, &[], &from, &to)).await;
                copied.unwrap_or_else(|error| Err(Error::system(error.to_string())))
            })
        }));
        let dir = ws.dir().to_owned();
        options.backup_path = Some(Arc::new(move || preview_backup_path(&dir)));
        options.data = Some(ws.dir().to_owned());
        // An install the host starts by itself waits until no turn is under way, nor a memory import's read, whatever does the installing.
        let held = Arc::downgrade(ws);
        let scanning = |ws: &Workspace| ws.services.get::<Scans>().is_some_and(|scans| !scans.none());
        options.idle = Some(Arc::new(move || held.upgrade().is_some_and(|ws| feature::idle(&ws) && !scanning(&ws))));
        updater.configure(&mut options);
        // Made before the workspace starts, which writes this version into the data: it asks which version had the data last.
        AppUpdates::new(updater, options)
    });
    let care = feature::install(
        ws,
        registry,
        Parts {
            updates,
            telemetry,
            feedback,
            keeps: Arc::new(InboxKeeps(hub.delivery.clone())),
            sentinel: (!trial).then(|| Sentinel::new(ws.dir(), None, Limits::default())),
            disk: Arc::new(DiskHealth::default()),
            power,
            notice,
            automation,
            trial,
            schedule: schedule.unwrap_or_default(),
            // "[stall]" and "[slow]" say what held the host up. A service keeps warnings only, and there it is wanted most.
            log: log.unwrap_or_else(|| Arc::new(|line: &str| if line.starts_with('[') { tracing::warn!("{line}") } else { tracing::info!("{line}") })),
        },
    );
    ws.around_calls(Arc::new(Observe(Arc::downgrade(&care))));
    care
}

#[cfg(test)]
mod tests {
    use std::{
        collections::BTreeMap,
        sync::atomic::{AtomicUsize, Ordering},
    };

    use bk_base::{Json, Result, json};
    use bk_care::{
        release::Release,
        telemetry::MapEnv,
        updates::{InstallError, Restart},
    };
    use bk_core::{Args, Caller, Headless, Opening};
    use bk_inbox::{delivery::Admission, install::Options, todos::TaskMaker};
    use bk_memory_import::sources::{Scan, Sources};
    use bk_state::State;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::import_sources::ImportSources;

    struct Refuse;

    impl Admission for Refuse {
        fn send(&self, _: &Arc<Workspace>, _: &str, _: &str, _: bk_base::Map, _: Value) -> Result<bk_core::Sent> {
            Err(bk_base::Error::new("not in this test"))
        }
    }

    impl TaskMaker for Refuse {
        fn make(&self, _: &mut State, _: &str, _: &str) -> Result<String> {
            Err(bk_base::Error::new("not in this test"))
        }
    }

    /// Counts what is asked of the network and answers nothing.
    #[derive(Default)]
    struct Counting(AtomicUsize);

    impl Web for Counting {
        fn send(&self, _request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err("ENOTFOUND".to_owned()) })
        }
    }

    #[derive(Default)]
    struct Service(AtomicUsize);

    impl Updater for Service {
        fn latest(&self) -> BoxFuture<std::result::Result<Release, String>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err("no".to_owned()) })
        }

        fn restart(&self, _restart: Restart) -> BoxFuture<std::result::Result<(), InstallError>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(InstallError::new("no")) })
        }
    }

    struct Key;

    impl Relay for Key {
        fn public_key(&self) -> String {
            "key".into()
        }

        fn sign(&self, _message: &str) -> String {
            "signature".into()
        }

        fn url(&self) -> String {
            "https://relay.invalid".into()
        }
    }

    struct World {
        ws: Arc<Workspace>,
        care: Arc<CareFeature>,
        web: Arc<Counting>,
        service: Arc<Service>,
        _dir: tempfile::TempDir,
    }

    fn world(trial: bool) -> World {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "1.2.3".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let mut registry = Registry::default();
        let hub = Hub::install(
            &ws,
            &mut registry,
            Options { admission: Arc::new(Refuse), tasks: Arc::new(Refuse), purchases: None, runtime: tokio::runtime::Handle::current() },
        );
        let (web, service) = (Arc::new(Counting::default()), Arc::new(Service::default()));
        let care = install(
            &ws,
            &mut registry,
            trial,
            hub,
            Ports {
                updater: Some(service.clone()),
                relay: Some(Arc::new(Key)),
                env: Some(Arc::new(MapEnv(BTreeMap::new()))),
                web: Some(web.clone()),
                os_release: Some("25.1.0".into()),
                log: Some(Arc::new(|_: &str| {})),
                ..Ports::default()
            },
        );
        ws.set_registry(registry);
        World { ws, care, web, service, _dir: dir }
    }

    impl World {
        async fn call(&self, method: &str, args: Vec<Value>) -> Result<Value> {
            self.ws.call(Call { ws: self.ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }).await
        }
    }

    fn report() -> Value {
        json!({"kind": "bug", "title": "It stops", "body": "It stops when I open it."})
    }

    #[tokio::test]
    async fn the_calls_are_registered_and_the_use_of_a_place_is_counted_as_it_is_called() {
        let world = world(false);
        for method in [
            "appUpdateStatus",
            "checkAppUpdate",
            "installAppUpdate",
            "setAppUpdateAuto",
            "setAppUpdatePreview",
            "goBackAppUpdate",
            "dismissAppUpdateCopy",
            "openAppRelease",
            "appInfo",
            "telemetryStatus",
            "setTelemetry",
            "sendFeedback",
            "workspaceStats",
            "workspacePrune",
        ] {
            assert!(world.ws.registry().has(method), "{method}");
        }
        assert!(world.care.capabilities().contains(&"app-update-v1"));
        assert_eq!(world.care.telemetry.waiting().0, 0);
        // The call isn't answered here (there is no chat engine), and is counted all the same, as the JS wrapper does.
        assert!(world.call("send", vec![]).await.is_err());
        assert_eq!(world.care.telemetry.waiting().0, 1);
        world.call("workspaceStats", vec![]).await.unwrap();
        assert_eq!(world.care.telemetry.waiting().0, 1, "only the calls that name a place count");
        // Off is off at once: what waited is dropped and nothing more is kept.
        world.call("setTelemetry", vec![json!(false)]).await.unwrap();
        assert!(world.call("createChat", vec![]).await.is_err());
        assert_eq!(world.care.telemetry.waiting().0, 0);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(world.web.0.load(Ordering::SeqCst), 0, "nothing is sent while the first batch waits for its minute");
    }

    #[tokio::test]
    async fn the_observer_wants_only_the_calls_that_name_a_place_and_ends_with_the_care() {
        let world = world(false);
        let observer = Observe(Arc::downgrade(&world.care));
        assert!(observer.wants("createRoutine") && observer.wants("startPhonePairing"));
        assert!(!observer.wants("workspacePrune") && !observer.wants("telemetryStatus"));
        let ends = Observe(Weak::new());
        let call = Call { ws: world.ws.clone(), method: "send".into(), args: Args(vec![]), caller: Caller::local(), cancel: CancellationToken::new() };
        ends.before(&call).await;
        assert_eq!(world.care.telemetry.waiting().0, 0, "a care that is gone counts nothing");
    }

    #[tokio::test]
    async fn a_trial_run_sends_nothing_looks_for_no_update_and_reaches_no_network() {
        let world = world(true);
        assert!(world.care.updates.is_none() && world.care.sentinel.is_none());
        assert!(!world.care.capabilities().contains(&"app-update-v1"));
        assert_eq!(world.call("appUpdateStatus", vec![]).await.unwrap_err().message(), "This copy of Botkins doesn't look for updates.");
        assert!(world.call("checkAppUpdate", vec![]).await.is_err());
        assert!(world.call("installAppUpdate", vec![]).await.is_err());
        assert_eq!(world.service.0.load(Ordering::SeqCst), 0, "the update service is never asked");
        // Telemetry keeps its ids and its switch but records nothing.
        assert!(world.call("send", vec![]).await.is_err());
        assert_eq!(world.care.telemetry.waiting().0, 0);
        assert_eq!(world.call("telemetryStatus", vec![]).await.unwrap().at("trial"), &json!(true));
        // A report is signed and handed to a network that is not there.
        let failed = world.call("sendFeedback", vec![report()]).await.unwrap_err();
        assert_eq!(failed.message(), "The report couldn't be sent. Check this computer's connection and try again.");
        assert_eq!(world.web.0.load(Ordering::SeqCst), 0, "the injected network is not reached either");
    }

    #[tokio::test]
    async fn a_clip_is_refused_unless_the_person_turned_clips_on() {
        let world = world(false);
        let mut clipped = report();
        clipped["publicClip"] = json!({"publish": true, "base64": "AAAA", "confirmedHash": "0".repeat(64)});
        // Only the paired device API accepts clips. The window deliberately
        // copies the report text and omits any supplied media.
        let refused = world.care.feedback.from_device(&clipped, false).await.unwrap_err();
        assert_eq!(refused.message(), "Review the clip before publishing it.");
        let member = world.care.feedback.from_device(&clipped, true).await.unwrap_err();
        assert_eq!(member.message(), "Only the owner can publish a clip.");
        assert_eq!(world.web.0.load(Ordering::SeqCst), 0, "nothing is sent for a clip nobody turned on");
    }

    /// An update service with a newer release, which only counts the restarts.
    #[derive(Default)]
    struct Newer(AtomicUsize);

    impl Updater for Newer {
        fn latest(&self) -> BoxFuture<std::result::Result<Release, String>> {
            let mac = |arch: &str| format!("Botkins-9.9.9-{arch}-mac.zip");
            let assets = vec![mac("universal"), "latest-mac.yml".into(), "botkins-desktop-9.9.9.tar.gz".into(), "botkins-desktop-9.9.9-arm64.tar.gz".into()];
            Box::pin(async move { Ok(Release { version: "9.9.9".into(), assets }) })
        }

        fn restart(&self, _restart: Restart) -> BoxFuture<std::result::Result<(), InstallError>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }

        // A Windows copy never installs by itself (as `updates.mjs` has it), so it says here that it is a copy that can:
        // the waiting is the same on every system.
        fn configure(&self, options: &mut UpdateOptions) {
            (options.mac, options.linux) = (true, false);
        }
    }

    #[tokio::test]
    async fn an_install_the_host_starts_itself_waits_for_the_turn_that_is_running() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "1.2.3".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let mut registry = Registry::default();
        let options = Options { admission: Arc::new(Refuse), tasks: Arc::new(Refuse), purchases: None, runtime: tokio::runtime::Handle::current() };
        let hub = Hub::install(&ws, &mut registry, options);
        let service = Arc::new(Newer::default());
        let ports = Ports { updater: Some(service.clone()), env: Some(Arc::new(MapEnv(BTreeMap::new()))), ..Ports::default() };
        let care = install(&ws, &mut registry, false, hub, ports);
        let tools = bk_tools::install(&ws, &mut registry).tools.clone();
        ws.set_registry(registry);
        let sources = ImportSources::new(&ws, &tools, None, None);
        let turn = bk_core::Turn::new(
            &ws,
            bk_core::Begin {
                chat_id: "chat".into(),
                run_id: "run".into(),
                bot_id: "bot".into(),
                sender: Default::default(),
                recovering: false,
                child_id: None,
                view: None,
                own_run: None,
                cancel: None,
            },
        );
        assert!(ws.active.begin(&mut ws.write(), &turn));
        let updates = care.updates.clone().unwrap();
        updates.set_auto(&json!(true)).unwrap();
        updates.check().await.unwrap();
        let a_moment = std::time::Duration::from_millis(100);
        tokio::time::sleep(a_moment).await;
        assert_eq!(service.0.load(Ordering::SeqCst), 0, "a running turn is not cut short");
        let scan = Scan { run_id: "import-scan-a".into(), chat_id: "import-scan-a".into(), stopped: Arc::default(), ended: Arc::default() };
        let reading = sources.begin(&scan);
        assert!(ws.active.end(&mut ws.write(), &turn));
        // The service looks again every few seconds; asking it to now keeps the test short.
        updates.stop_auto();
        updates.auto_install();
        tokio::time::sleep(a_moment).await;
        assert_eq!(service.0.load(Ordering::SeqCst), 0, "nor is a memory import's read");
        drop(reading);
        updates.stop_auto();
        updates.auto_install();
        tokio::time::sleep(a_moment).await;
        assert_eq!(service.0.load(Ordering::SeqCst), 1, "installed once nothing runs");
        updates.stop_auto();
    }

    #[tokio::test]
    async fn a_copy_without_a_relay_cannot_send_feedback() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "1.2.3".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let mut registry = Registry::default();
        let options = Options { admission: Arc::new(Refuse), tasks: Arc::new(Refuse), purchases: None, runtime: tokio::runtime::Handle::current() };
        let hub = Hub::install(&ws, &mut registry, options);
        let web = Arc::new(Counting::default());
        install(&ws, &mut registry, false, hub, Ports { env: Some(Arc::new(MapEnv(BTreeMap::new()))), web: Some(web.clone()), ..Ports::default() });
        ws.set_registry(registry);
        let call =
            Call { ws: ws.clone(), method: "sendFeedback".into(), args: Args(vec![report()]), caller: Caller::local(), cancel: CancellationToken::new() };
        assert_eq!(ws.call(call).await.unwrap_err().message(), "Feedback isn't available on this computer.");
        assert_eq!(web.0.load(Ordering::SeqCst), 0);
    }
}
