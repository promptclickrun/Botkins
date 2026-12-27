//! The runner of upkeep: the switches, the battery guard, the passes and their locks, the state
//! file with its cursors, and the one timer for the soonest thing to do (`Upkeep` of `upkeep.mjs`).

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
};

use bk_base::{Error, Json, Result, Value, time::now_ms};
use bk_core::{Event, Listening, Workspace};
use bk_memory::guard::OWNER_SCOPE;
use bk_state::{Bot, State};
use parking_lot::{Mutex, RwLock};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    clock,
    links::Links,
    passes::Pass,
    staging::{Cx, Gate, locks::Locks},
};

mod background;
mod model;
mod quiet;
mod record;
mod run;
mod schedule;
mod state;
mod view;

pub use background::prepare_upkeep_tools;
pub use model::{Answer, ModelAsk};
pub use quiet::Activity;
pub(crate) use quiet::bot_written;
pub use record::{BackgroundRun, Failure, Label, normalize_run_model, served_run_model};
pub use run::{RunOptions, outcome_value};
pub use state::SavedState;

/// The model asks of a pass are capped at this much input.
/// The order the workspace registers its own passes in (`workspace.mjs`), which is the order they are listed in.
const PASS_ORDER: [&str; 10] =
    ["ideas-retire", "feed-taste", "voice-digest", "skills-review", "dream", "goal-study", "consolidate", "bank-curate", "people", "domains"];

pub const UPKEEP_MAX_INPUT_TOKENS: i64 = 24_000;
/// And this much output.
pub const UPKEEP_MAX_OUTPUT_TOKENS: i64 = 4_000;
/// How long a pass may take (`RETRO_TIMEOUT_MS`).
pub const UPKEEP_TIMEOUT_MS: i64 = 15 * 60_000;
/// A chat is quiet when nobody wrote for this long (`LIVE_CHAT`).
pub const QUIET_DEBOUNCE_MS: i64 = 30 * 60_000;
pub const QUIET_OWNER_MESSAGES: usize = 6;
pub const QUIET_OWNER_CHARS: usize = 2_000;
pub const QUIET_MAX_RUNS_PER_DAY: i64 = 6;
pub const QUIET_MIN_SPACING_MS: i64 = 20 * 60_000;
pub const QUIET_RESTART_MAX_AGE_MS: i64 = 24 * 60 * 60_000;
/// Passes that are due but held (on battery, busy) are looked at again after this long.
pub const RETRY_MS: i64 = 60_000;
const BATTERY_CACHE_MS: i64 = 30_000;

/// What the host can change about the runner.
#[derive(Clone)]
pub struct Options {
    /// The clock, for tests.
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    /// Whether the computer is on battery, when the host knows better than the system files do.
    pub battery: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    pub quiet_debounce_ms: i64,
    pub quiet_min_spacing_ms: i64,
    pub busy_wait_timeout_ms: i64,
    pub busy_poll_ms: u64,
    /// Whether the runner arms its own timer. Tests that call `tick` by hand turn it off.
    pub timer: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            now: None,
            battery: None,
            quiet_debounce_ms: QUIET_DEBOUNCE_MS,
            quiet_min_spacing_ms: QUIET_MIN_SPACING_MS,
            busy_wait_timeout_ms: 5 * 60_000,
            busy_poll_ms: 250,
            timer: true,
        }
    }
}

/// A pass that is running now.
#[derive(Clone)]
pub struct Active {
    pub pass_id: String,
    pub bot_id: Option<String>,
    pub started_at: i64,
    pub trigger: String,
    pub cancel: CancellationToken,
}

/// Something that waits for its time.
#[derive(Clone, Debug)]
pub(crate) struct Debounced {
    pub due: i64,
    pub pass_id: String,
    pub bot_id: Option<String>,
    pub window: Option<String>,
}

#[derive(Default)]
pub(crate) struct Timers {
    /// Chat id to when it is quiet.
    pub quiet: HashMap<String, i64>,
    /// `pass:scope` to what to run.
    pub debounced: HashMap<String, Debounced>,
    pub last_tick: i64,
    /// `pass:scope` to when a cadence pass was asked and had nothing to do.
    pub not_due: HashMap<String, i64>,
}

/// The runner.
pub struct Upkeep {
    pub(crate) ws: Weak<Workspace>,
    pub(crate) links: Links,
    pub(crate) locks: Locks,
    pub(crate) options: Options,
    passes: RwLock<Vec<Arc<dyn Pass>>>,
    pub(crate) running_bots: Mutex<HashSet<String>>,
    pub(crate) active: Mutex<Vec<(String, Active)>>,
    /// Runs whose prompt went out and that haven't been saved, for a close.
    sent: Mutex<Vec<Arc<BackgroundRun>>>,
    pub(crate) waiting: Mutex<HashMap<u64, CancellationToken>>,
    pub(crate) next_ticket: std::sync::atomic::AtomicU64,
    pub(crate) timers: Mutex<Timers>,
    pub(crate) wake: Notify,
    pub(crate) closed: AtomicBool,
    pub(crate) pumping: AtomicBool,
    pub(crate) ticking: AtomicBool,
    battery: Mutex<(i64, bool)>,
    pub(crate) file: PathBuf,
    pub(crate) saved: Mutex<SavedState>,
    pub(crate) listening: Mutex<Option<Listening>>,
    pub(crate) closing: CancellationToken,
}

impl Upkeep {
    /// A runner for this workspace. It listens for finished turns; `start` arms the timer.
    pub fn new(ws: &Arc<Workspace>, links: Links, options: Options) -> Arc<Self> {
        let file = ws.dir().join("upkeep").join("state.json");
        let me = Arc::new(Self {
            ws: Arc::downgrade(ws),
            links,
            locks: Locks::new(),
            options,
            passes: RwLock::new(Vec::new()),
            running_bots: Mutex::default(),
            active: Mutex::default(),
            sent: Mutex::default(),
            waiting: Mutex::default(),
            next_ticket: std::sync::atomic::AtomicU64::new(0),
            timers: Mutex::default(),
            wake: Notify::new(),
            closed: AtomicBool::new(false),
            pumping: AtomicBool::new(false),
            ticking: AtomicBool::new(false),
            battery: Mutex::new((0, false)),
            saved: Mutex::new(state::load(&file)),
            file,
            listening: Mutex::new(None),
            closing: CancellationToken::new(),
        });
        let weak = Arc::downgrade(&me);
        let listening = ws.events.on(move |ws, event| {
            let Some(me) = weak.upgrade() else { return };
            match event {
                Event::Turn { chat, run } if !me.links.policy.enabled() => me.turn_over(ws, chat, run),
                // With consent tracking, the worker persists admission after the turn ends.
                Event::Told { name: "learning.turnRecorded", about } if me.links.policy.enabled() => {
                    if let Some(chat) = about.filled("chat") {
                        me.on_turn(chat);
                    }
                }
                _ => {}
            }
        });
        *me.listening.lock() = Some(listening);
        me
    }

    pub(crate) fn workspace(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("The workspace is closed."))
    }

    pub fn now(&self) -> i64 {
        self.options.now.as_ref().map_or_else(now_ms, |now| now())
    }

    /// Hold the same scopes as an upkeep pass while a learning change is reviewed and promoted.
    pub async fn lock(&self, scopes: &[String]) -> Vec<tokio::sync::OwnedMutexGuard<()>> {
        self.locks.take(scopes).await
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn running_for(&self, pass: &str, bot: &str) -> bool {
        self.active.lock().iter().any(|(_, run)| run.pass_id == pass && run.bot_id.as_deref() == Some(bot))
    }

    /// The person's time zone for the day, the Proactive one first.
    pub fn time_zone(&self, state: &State) -> String {
        let setting = state.settings().at("timezones").text("home").filter(|zone| !zone.is_empty()).map(str::to_owned);
        setting.unwrap_or_else(bk_base::time::local_zone)
    }

    /// Whether a bot's memory lives on this computer.
    pub fn is_local_bot(&self, bot: &Bot, host_id: &str) -> bool {
        let truthy = |key: &str| bk_base::json::truthy(&bot.field(key));
        if truthy("hidden") || truthy("archived") || truthy("remoteHostId") || truthy("movedToHostId") {
            return false;
        }
        !(bot.field("botHostId").as_str().is_some_and(|id| !id.is_empty() && !host_id.is_empty() && id != host_id))
    }

    fn host_id(&self) -> String {
        // Nothing sets a host id in the JavaScript host, so there is none to tell bots apart by.
        String::new()
    }

    pub fn local_bots<'a>(&self, state: &'a State) -> Vec<&'a Bot> {
        let host = self.host_id();
        state.bots().iter().filter(|bot| self.is_local_bot(bot, &host)).collect()
    }

    // ── switches ────────────────────────────────────────────────────────────────────────────────

    pub fn global_enabled(&self, state: &State) -> bool {
        let settings = state.settings();
        let learning = if self.links.policy.enabled() { self.links.policy.host_allows() } else { settings.at("selfImprovement") != &Value::Bool(false) };
        learning && settings.at("upkeep") != &Value::Bool(false)
    }

    pub fn bot_enabled(&self, state: &State, bot_id: &str) -> bool {
        if bot_id.is_empty() {
            return true;
        }
        let Some(bot) = state.bot(bot_id) else { return false };
        if !self.is_local_bot(bot, &self.host_id()) {
            return false;
        }
        if self.links.policy.enabled() && !self.links.policy.allows(state, bot_id) {
            return false;
        }
        let learning = bot.field("learning");
        learning.at("on") != &Value::Bool(false) && learning.at("upkeep") != &Value::Bool(false)
    }

    pub fn pass_enabled_for(&self, state: &State, bot_id: Option<&str>, pass_id: Option<&str>) -> bool {
        let (Some(bot_id), Some(pass_id)) = (bot_id.filter(|id| !id.is_empty()), pass_id.filter(|id| !id.is_empty())) else { return true };
        let Some(bot) = state.bot(bot_id) else { return false };
        bot.field("learning").at("passes").at(pass_id) != &Value::Bool(false)
    }

    /// Upkeep is on globally, for the bot, and for the pass when one is named.
    pub fn enabled_in(&self, state: &State, bot_id: Option<&str>, pass_id: Option<&str>) -> bool {
        if !self.global_enabled(state) {
            return false;
        }
        let bot_id = bot_id.filter(|id| !id.is_empty());
        if let Some(bot) = bot_id
            && !self.bot_enabled(state, bot)
        {
            return false;
        }
        !(bot_id.is_some() && pass_id.is_some() && !self.pass_enabled_for(state, bot_id, pass_id))
    }

    /// [`Upkeep::enabled_in`] for a caller that holds no state.
    pub fn enabled_for(&self, bot_id: Option<&str>, pass_id: Option<&str>) -> bool {
        self.workspace().is_ok_and(|ws| self.enabled_in(&ws.read(), bot_id, pass_id))
    }

    /// Proactive's citation check is part of delivery, not consent to a scheduled pass: only the explicit switches count.
    pub fn can_audit_delivery(&self, state: &State, bot_id: &str) -> bool {
        let id = "proactive-verification";
        if !self.links.policy.enabled() {
            return self.enabled_in(state, Some(bot_id), Some(id));
        }
        let Some(bot) = state.bot(bot_id) else { return false };
        self.is_local_bot(bot, &self.host_id())
            && state.settings().at("upkeep") != &Value::Bool(false)
            && bot.field("learning").at("upkeep") != &Value::Bool(false)
            && self.pass_enabled_for(state, Some(bot_id), Some(id))
    }

    /// A run keeps going only while the grant it started under holds.
    pub fn allowed(&self, epoch: i64, bot_id: Option<&str>, pass_id: &str) -> bool {
        !self.links.policy.enabled() || (epoch == self.links.policy.epoch() && self.enabled_for(bot_id, Some(pass_id)))
    }

    // ── battery ─────────────────────────────────────────────────────────────────────────────────

    /// Whether the computer is on battery. What the host says wins; else the system's answer, kept for 30 seconds.
    pub fn is_on_battery(&self) -> bool {
        if let Some(detect) = &self.options.battery {
            return detect();
        }
        let now = self.now();
        let mut cached = self.battery.lock();
        if now - cached.0 < BATTERY_CACHE_MS {
            return cached.1;
        }
        let value = clock::on_battery(std::env::consts::OS, std::path::Path::new("/sys/class/power_supply"), clock::pmset);
        *cached = (now, value);
        value
    }

    // ── passes ──────────────────────────────────────────────────────────────────────────────────

    /// Adds a pass, or replaces the one with its id.
    pub fn register_pass(&self, pass: Arc<dyn Pass>) -> Result<()> {
        let id = pass.id();
        let sound = !id.is_empty()
            && id.len() <= 64
            && id.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
        if !sound {
            return Err(Error::new("Upkeep pass id must be lowercase alphanumeric/hyphens."));
        }
        if pass.scopes().is_empty() {
            return Err(Error::new("Upkeep pass must declare scopes: ('bot' | 'owner')[]."));
        }
        let mut passes = self.passes.write();
        passes.retain(|held| held.id() != pass.id());
        // The passes are listed in the order the host registers them; one that is not named stays after those that are.
        let rank = |id: &str| PASS_ORDER.iter().position(|named| *named == id).unwrap_or(PASS_ORDER.len());
        let at = passes.iter().position(|held| rank(held.id()) > rank(pass.id())).unwrap_or(passes.len());
        passes.insert(at, pass);
        drop(passes);
        self.poke();
        Ok(())
    }

    pub fn unregister_pass(&self, pass_id: &str) {
        self.passes.write().retain(|held| held.id() != pass_id);
    }

    pub fn passes(&self) -> Vec<Arc<dyn Pass>> {
        self.passes.read().clone()
    }

    pub(crate) fn pass(&self, id: &str) -> Option<Arc<dyn Pass>> {
        self.passes.read().iter().find(|pass| pass.id() == id).cloned()
    }

    /// Whether a bot is doing something that upkeep must wait for.
    pub fn is_bot_busy(&self, ws: &Workspace, bot_id: &str) -> bool {
        if bot_id.is_empty() {
            return false;
        }
        if self.running_bots.lock().contains(bot_id) || self.links.hill.retro_running(bot_id) {
            return true;
        }
        let state = ws.read();
        ws.active.all().iter().any(|turn| {
            turn.run(&state, |run| run.bot_id.as_deref() == Some(bot_id) || state.chat(&run.chat_id).is_some_and(|chat| chat.bot_id == bot_id)).unwrap_or(false)
        })
    }

    /// Wakes the timer, because something it waits for changed (a switch, a pass, a chat).
    pub fn poke(&self) {
        self.wake.notify_one();
    }

    /// The staging checks, with this runner's switches.
    pub(crate) fn cx<'a>(&'a self, ws: &'a Workspace, host_key: &'a str) -> Cx<'a> {
        Cx { ws, links: &self.links, gate: self, host_key }
    }
}

impl Gate for Upkeep {
    fn enabled_for(&self, state: &State, bot_id: Option<&str>, pass_id: Option<&str>) -> bool {
        self.enabled_in(state, bot_id, pass_id)
    }
}

/// The owner's scope name, for the callers of this module.
pub const OWNER: &str = OWNER_SCOPE;
