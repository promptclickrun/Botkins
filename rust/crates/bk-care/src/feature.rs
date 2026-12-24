//! The host's care for itself as a feature of the workspace: the calls for updates, usage and
//! diagnostics, feedback and pruning, and the timers behind them (the parts of runtime.mjs that
//! start the perf monitor, the stall watch, the sentinel, the automatic prune and the update checks).
//!
//! Every timer here exists only while it has something to do: the automatic prune while its
//! preference is on, the update checks on an installed copy that can update, the disk watch while a
//! folder has a current problem, the telemetry timer while events wait. The heartbeat of the
//! monitors ([`Beat`]) is one task, and runs only while one of them listens.

use std::{sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Result, Value, refuse};
use bk_core::{BoxFuture, Event, Feature, Listening, Registry, Workspace};
use parking_lot::Mutex;
use serde_json::json;
use tokio::task::JoinHandle;

use crate::{
    beat::Beat,
    disk::{self, DiskHealth, Problem},
    feedback::Feedback,
    perf::PerfMonitor,
    prune::{AutoPrune, Extra, Keeps, Pruner},
    release::RELEASE_PAGE,
    schedule::{Checks, Power, Schedule, schedule_update_checks},
    sentinel::Sentinel,
    stall::{self, STALL_LOG_MS, StallWatch, start_stall_watch},
    telemetry::{TELEMETRY_CAPABILITY, Telemetry, Watching},
    tools::UpdateTools,
    updates::{AppUpdates, AutoChoice},
};

/// What the app tells the link and the phone it can do ("app-update-v1" and the like).
pub const APP_UPDATE: &str = "app-update-v1";
pub const WORKSPACE_PRUNE: &str = "workspace-prune";
/// The window and the phone are told the answer to an install this long after it is asked, so the
/// answer is on its way before the app goes down.
const REPLY: Duration = Duration::from_millis(1500);
/// How long the telemetry queue is given to leave when the host stops.
const CLOSE: Duration = Duration::from_millis(1500);
/// How often a folder with a problem is looked at for room again.
const ROOM_EVERY: Duration = Duration::from_secs(60);
/// The calls that are counted as the use of a place in the app ("feature.used"), and the place.
pub const FEATURE_CALLS: [(&str, &str); 10] = [
    ("send", "chat_sent"),
    ("createChat", "chat_created"),
    ("addBot", "bot_created"),
    ("createRoutine", "routine_created"),
    ("runRoutine", "routine_run"),
    ("saveWikiPage", "wiki_edited"),
    ("startLiveVoice", "voice_live"),
    ("startPhonePairing", "phone_paired"),
    ("exportChatText", "export_used"),
    ("createTeamInvite", "team_invite"),
];

/// Says one thing to the owner as a reminder notice: `(key, title, body)`.
pub type Notice = Arc<dyn Fn(&Arc<Workspace>, &str, &str, &str) + Send + Sync>;

/// What the host puts together before it starts: each part is built where its platform is known.
pub struct Parts {
    /// The update service. A copy that can't look for updates has none.
    pub updates: Option<Arc<AppUpdates>>,
    pub telemetry: Arc<Telemetry>,
    pub feedback: Arc<Feedback>,
    /// What else keeps a run from being pruned.
    pub keeps: Arc<dyn Keeps>,
    /// The read-only look over the workspace. A trial run has none.
    pub sentinel: Option<Arc<Sentinel>>,
    pub disk: Arc<DiskHealth>,
    pub power: Option<Arc<dyn Power>>,
    /// The owner's reminder notice (a full disk is said there once).
    pub notice: Option<Notice>,
    /// The counts of automation (`workspaceStats` shows them with the sizes).
    pub automation: Option<Arc<dyn Fn() -> Value + Send + Sync>>,
    /// A trial run (its own data folder) never looks for updates.
    pub trial: bool,
    pub schedule: Schedule,
    /// Where lines for the local log go (the stall watch, the slow work).
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

#[derive(Default)]
struct Running {
    checks: Option<Checks>,
    stall: Option<StallWatch>,
    watching: Option<Watching>,
    turns: Option<Listening>,
    disk_notices: Option<Box<dyn FnOnce() + Send>>,
    disk_watch: Option<JoinHandle<()>>,
    runtime: Option<tokio::runtime::Handle>,
}

/// The feature. Its pieces are public for whoever else needs one (the link wants the feedback and
/// the update service, the disk writers want the disk health).
pub struct CareFeature {
    pub updates: Option<Arc<AppUpdates>>,
    pub telemetry: Arc<Telemetry>,
    pub feedback: Arc<Feedback>,
    pub pruner: Arc<Pruner>,
    pub auto_prune: Arc<AutoPrune>,
    pub sentinel: Option<Arc<Sentinel>>,
    pub disk: Arc<DiskHealth>,
    pub perf: Arc<PerfMonitor>,
    pub beat: Beat,
    parts: Parts,
    running: Mutex<Running>,
}

/// The choice to install updates by itself, kept in the settings (`settings.autoInstallUpdates`).
pub struct SavedAuto {
    ws: Arc<Workspace>,
}

impl SavedAuto {
    pub fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new(Self { ws: ws.clone() })
    }
}

impl AutoChoice for SavedAuto {
    fn get(&self) -> bool {
        self.ws.read().settings().at("autoInstallUpdates") == &Value::Bool(true)
    }

    fn set(&self, on: bool) {
        self.ws.write().settings_mut().put("autoInstallUpdates", on);
    }
}

/// The "Preview builds" switch, kept in the settings (`settings.previewBuilds`, only there while on).
pub struct SavedPreview {
    ws: Arc<Workspace>,
}

impl SavedPreview {
    pub fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new(Self { ws: ws.clone() })
    }
}

impl AutoChoice for SavedPreview {
    fn get(&self) -> bool {
        self.ws.read().settings().at("previewBuilds") == &Value::Bool(true)
    }

    fn set(&self, on: bool) {
        let mut state = self.ws.write();
        if on {
            state.settings_mut().put("previewBuilds", true);
        } else {
            state.settings_mut().drop_field("previewBuilds");
        }
    }
}

/// True when no turn is under way and nothing is closing: the moment an install the host starts by
/// itself may go ahead.
pub fn idle(ws: &Workspace) -> bool {
    !ws.is_closing() && ws.active.is_empty()
}

impl CareFeature {
    /// Which place in the app a call counts as using (`telemetry.feature`), if it is one.
    pub fn feature_of(method: &str) -> Option<&'static str> {
        FEATURE_CALLS.iter().find(|(call, _)| *call == method).map(|(_, feature)| *feature)
    }

    /// Counts the use of a place when `method` is one. The host's dispatcher calls it for every call.
    pub fn used(&self, method: &str) {
        if let Some(feature) = Self::feature_of(method) {
            self.telemetry.feature(feature);
        }
    }

    /// What the link says this computer can do, for what is here.
    pub fn capabilities(&self) -> Vec<&'static str> {
        let mut names = Vec::new();
        if self.updates.is_some() {
            names.push(APP_UPDATE);
        }
        names.push(TELEMETRY_CAPABILITY);
        names.push(WORKSPACE_PRUNE);
        names
    }

    /// What `botkins doctor` and `botkins status` show: the runtime's stalls, the work that waits,
    /// the sentinel's last pass and the folders that couldn't be written to.
    pub fn health(&self, ws: &Workspace) -> Value {
        json!({
            "eventLoop": self.perf.health(),
            "agentWork": ws.work.status(),
            "sentinel": self.sentinel.as_ref().map(|sentinel| sentinel.status()),
            "disk": self.disk.problems(),
        })
    }

    fn watch_disk(self: &Arc<Self>) {
        let mut running = self.running.lock();
        if running.disk_watch.as_ref().is_some_and(|task| !task.is_finished()) {
            return;
        }
        let Some(runtime) = running.runtime.clone() else { return };
        let this = self.clone();
        running.disk_watch = Some(runtime.spawn(async move {
            // Looks again only while a problem is current, and lets a folder go once it has room.
            loop {
                tokio::time::sleep(ROOM_EVERY).await;
                this.disk.room_again(disk::ROOM_AGAIN);
                if !this.disk.has_current() {
                    return;
                }
            }
        }));
    }
}

/// The feature as the workspace hears it.
struct Care(Arc<CareFeature>);

impl Feature for Care {
    fn start(&self, ws: &Arc<Workspace>) {
        let this = self.0.clone();
        let mut running = this.running.lock();
        running.runtime = Some(tokio::runtime::Handle::current());
        // What goes wrong in this process, and how the runtime is doing.
        running.watching = Some(this.telemetry.watch(&this.beat));
        this.perf.start(&this.beat);
        let weak = Arc::downgrade(ws);
        let describe: stall::Describe = Arc::new(move || match weak.upgrade() {
            Some(ws) => stall::describe_workspace(&ws, bk_base::now_ms()),
            None => stall::Context::default(),
        });
        running.stall = Some(start_stall_watch(&this.beat, STALL_LOG_MS, describe, this.parts.log.clone()));
        this.telemetry.record("host.started", json!({}), None);
        this.telemetry.record("app.opened", json!({"coldStart": true}), None);
        let telemetry = this.telemetry.clone();
        running.turns = Some(ws.events.on(move |ws, event| {
            if let Event::Turn { chat, run } = event {
                let (chat, run) = {
                    let state = ws.read();
                    (state.chat(chat).cloned(), state.run(run).cloned())
                };
                if let Some(run) = run {
                    telemetry.turn(chat.as_ref(), &run);
                }
            }
        }));
        if let Some(sentinel) = &this.sentinel {
            sentinel.start();
        }
        // A full disk is said once to the owner, and watched for room again while it lasts.
        let (watcher, notice, owner) = (this.clone(), this.parts.notice.clone(), ws.clone());
        let stop = this.disk.on_problem(move |problem: &Problem| {
            if let Some(notice) = &notice {
                let title = if problem.code == "EIO" { "A disk reported an error" } else { "A disk is full" };
                notice(&owner, &format!("disk:{}:{}", problem.folder, problem.first_at), title, &disk::describe(problem));
            }
            watcher.watch_disk();
        });
        running.disk_notices = Some(stop);
        this.auto_prune.refresh();
        this.auto_prune.listen();
        if ws.host.packaged()
            && !this.parts.trial
            && let Some(updates) = &this.updates
        {
            running.checks = Some(schedule_update_checks(updates, this.parts.power.as_deref(), this.parts.schedule.clone()));
        }
    }

    fn stop(&self, ws: &Arc<Workspace>) -> BoxFuture<()> {
        let (this, ws) = (self.0.clone(), ws.clone());
        Box::pin(async move {
            {
                let mut running = this.running.lock();
                if let Some(stop) = running.disk_notices.take() {
                    stop();
                }
                if let Some(task) = running.disk_watch.take() {
                    task.abort();
                }
                if let Some(turns) = running.turns.take() {
                    ws.events.off(turns);
                }
                running.checks = None;
                running.stall = None;
                running.watching = None;
            }
            this.perf.stop();
            this.auto_prune.stop();
            if let Some(sentinel) = &this.sentinel {
                sentinel.stop();
            }
            if let Some(updates) = &this.updates {
                updates.stop_auto();
            }
            this.telemetry.close(CLOSE).await;
        })
    }
}

fn updating(updates: &Option<Arc<AppUpdates>>) -> Result<Arc<AppUpdates>> {
    match updates {
        Some(updates) => Ok(updates.clone()),
        None => refuse!("This copy of Botkins doesn't look for updates."),
    }
}

/// Puts the care in the host: its calls, its tool for the bots, and its timers (they begin at `start`).
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, parts: Parts) -> Arc<CareFeature> {
    let pruner = Pruner::new(ws, parts.keeps.clone());
    let auto_prune = AutoPrune::new(ws, &pruner);
    let feature = Arc::new(CareFeature {
        updates: parts.updates.clone(),
        telemetry: parts.telemetry.clone(),
        feedback: parts.feedback.clone(),
        pruner: pruner.clone(),
        auto_prune,
        sentinel: parts.sentinel.clone(),
        disk: parts.disk.clone(),
        perf: PerfMonitor::new(Duration::from_secs(60)),
        beat: Beat::for_work(ws.work.activity()),
        parts,
        running: Mutex::new(Running::default()),
    });
    ws.add_feature(Arc::new(Care(feature.clone())));

    // Updates, for the window and for the owner's phones ("app-update-v1"). None takes a version, an
    // address or a channel: what is installed is the latest signed release (or preview), and nothing else.
    let updates = feature.updates.clone();
    {
        let updates = updates.clone();
        registry.answer("appUpdateStatus", move |_| Ok(updating(&updates)?.status()));
    }
    {
        let updates = updates.clone();
        registry.call("checkAppUpdate", move |_| {
            let updates = updates.clone();
            async move {
                let updates = updating(&updates)?;
                updates.check().await?;
                Ok(updates.status())
            }
        });
    }
    {
        let updates = updates.clone();
        registry.call("installAppUpdate", move |_| {
            let updates = updates.clone();
            async move {
                let updates = updating(&updates)?;
                // The restart waits a moment, so this answer is on its way to the window or the phone
                // that asked before the app goes down.
                updates.install(Some(Box::pin(tokio::time::sleep(REPLY))), false).await?;
                Ok(updates.status())
            }
        });
    }
    {
        let updates = updates.clone();
        registry.answer("setAppUpdateAuto", move |call| updating(&updates)?.set_auto(call.args.at(0)));
    }
    {
        // Preview builds, on or off (looks again right away).
        let updates = updates.clone();
        registry.answer("setAppUpdatePreview", move |call| updating(&updates)?.set_preview(call.args.at(0)));
    }
    {
        // To the earlier release that is offered.
        let updates = updates.clone();
        registry.call("goBackAppUpdate", move |_| {
            let updates = updates.clone();
            async move {
                let updates = updating(&updates)?;
                updates.go_back(Some(Box::pin(tokio::time::sleep(REPLY)))).await?;
                Ok(updates.status())
            }
        });
    }
    {
        // No copy of the data could be made, and the person doesn't need one.
        let updates = updates.clone();
        registry.answer("dismissAppUpdateCopy", move |_| updating(&updates)?.dismiss_copy());
    }
    {
        let updates = updates.clone();
        registry.call("openAppRelease", move |call| {
            let updates = updates.clone();
            async move {
                let page = match &updates {
                    // `true` is the page of the earlier release to go back to. No version is taken here either.
                    Some(updates) => updates.release_page(call.args.at(0) == &Value::Bool(true)).await?,
                    None => RELEASE_PAGE.to_owned(),
                };
                call.ws.host.open_external(&page).await?;
                Ok(Value::Null)
            }
        });
    }
    registry.answer("appInfo", |call| Ok(call.ws.host.info()));
    if let Some(updates) = &updates {
        registry.tools(UpdateTools::new(updates));
    }

    // Usage and diagnostics ("telemetry-v1"): the switch, and the Object and Device IDs About shows.
    let telemetry = feature.telemetry.clone();
    {
        let telemetry = telemetry.clone();
        registry.answer("telemetryStatus", move |_| Ok(telemetry.status()));
    }
    registry.answer("setTelemetry", move |call| {
        let by = if call.args.option_text(1, "by") == Some("phone") { "phone" } else { "here" };
        Ok(telemetry.set_enabled(call.args.at(0) == &Value::Bool(true), by))
    });

    // A bug report or feature request, signed by this computer's link.
    let feedback = feature.feedback.clone();
    registry.call("sendFeedback", move |call| {
        let feedback = feedback.clone();
        async move { feedback.from_window(call.args.at(0)).await }
    });

    // Storage statistics and pruning ("workspace-prune").
    let (stats, automation) = (pruner.clone(), feature.parts.automation.clone());
    registry.work("workspaceStats", move |_| {
        let mut stats = stats.stats();
        stats.put("automation", automation.as_ref().map_or_else(|| json!({}), |snapshot| snapshot()));
        Ok(stats)
    });
    registry.call("workspacePrune", move |call| {
        let pruner = pruner.clone();
        async move {
            let options = if call.args.at(0).is_null() { json!({}) } else { call.args.at(0).clone() };
            Ok(pruner.prune(Some(&options), Extra::asked()).await?.unwrap_or(Value::Null))
        }
    });
    feature
}
