//! Native desktop computer use through the accessibility driver.
//!
//! Off by default (`settings.computerUse` is not true). Owner chats only. The driver starts at the first call and ends when computer use
//! is turned off, the model changes, the person takes over, or the host stops. A control is named by a token that is valid for one
//! observation; before every action the window is read again and the token must still be the same control in the same window. A secure
//! field is never typed into, read or described: the person fills it through the vault.
//!
//! Follows `ComputerUse` in computer-use.mjs (the tools it gives are in [`crate::tools`]).

use std::{
    collections::HashMap,
    sync::{
        Arc, Weak,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Map, Result, Value, js, json, now_ms};
use bk_core::{BoxFuture, Workspace};
use indexmap::IndexMap;
use parking_lot::Mutex;
use regex::Regex;
use tokio::{sync::Notify, time::Instant};

use crate::{
    Abort, Neighbours, Signal,
    act::{NON_REMEMBERED, build_driver_act_args, is_keyboard, summarize_action, validate_act_args},
    driver::{Bundled, CUA_DRIVER_LICENSE, Driver},
    neighbours::{Frame, Granted},
    node_display::NodeView,
    sequence::{NOT_SENT, is_named, validate_step, verify_outcome},
    tasks::ComputerTasks,
    tree::{
        Image, Node, Reply, SecretField, Taken, collect_nodes, driver_window_id, filter_computer_apps, front_window, image_to_jpeg, name_secret_fields,
        normalize_apps_args, normalize_role, redact_secure_fields, secure_frames, snapshot_token, strip_image_fields, take_secret_fields, taken, tells_windows,
        with_windows,
    },
};

/// How many controls are remembered between observations.
const MAX_TRACKED_TOKENS: usize = 1000;
/// How long a secure field that was clicked stays remembered as the focused one.
const FOCUSED_SECURE_TTL_MS: i64 = 5 * 60_000;
/// How long the read an input was checked against may stand for the one right before it, when nobody was asked in between.
const READ_STAYS_FRESH: Duration = Duration::from_secs(2);
/// How many observed windows are remembered, for the steps that name their controls.
const MAX_TRACKED_WINDOWS: usize = 100;
/// Said where the driver saw that the app didn't take a value. The text can stand in the field all the same.
const NOT_TAKEN: &str = "The app didn't take the value. The field may still show it, so observe the window before you try again.";
/// Said of a fill that nothing confirms.
const UNPROVEN: &str = "The value was sent to the field, but nothing shows that the app took it. Observe the window before you submit or go on.";

/// What the person's last observation of a control showed, kept to know it again.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Observed {
    pub secure: bool,
    /// Whether a saved value may go into it: it is secure, and on a Mac the driver's rows say so, not only the text.
    pub proven: bool,
    /// Whether it is a password field in a web page of a Mac's window.
    pub web: bool,
    /// The address of that page.
    pub page: Option<String>,
    pub role: Option<String>,
    /// Its label. A password field's is kept only to know the field again, and is not said.
    pub title: Option<String>,
    /// The app's own name for it.
    pub id: Option<String>,
    /// How many controls there were in all.
    pub among: usize,
    /// Whether it was the only one of its kind: no other had its role, its name and its label.
    pub only: bool,
    pub app: Option<String>,
    pub window_title: Option<String>,
    pub window_id: Option<String>,
}

/// What two controls that are alike have in common: the role, whether it is a secure field, the app's own name and the label.
type Kind<'a> = (String, bool, Option<&'a str>, Option<&'a str>);

fn kind_of(node: &Node) -> Kind<'_> {
    (normalize_role(node.role.as_deref()), node.secure, node.id.as_deref(), node.title.as_deref())
}

/// A secure field that was seen focused or clicked.
#[derive(Clone, Debug)]
struct FocusedSecure {
    token: String,
    at: i64,
}

/// What an approval was given for: the window the action goes to, and what it may do there. Everything is read again right before the
/// input.
#[derive(Clone)]
pub struct Binding {
    pub app: Option<String>,
    pub window_title: Option<String>,
    /// A step of a sequence.
    pub step: bool,
    /// Ends when the person pauses or takes over, or the settings change: an old approval can't outlive that.
    pub generation: Signal,
    /// The focused control a token-less keyboard action was approved for.
    pub focused: Option<String>,
    pub meta: Option<Observed>,
    /// What was read to check the action, and when.
    read: Option<(Reads, Instant)>,
}

/// What an action is checked against: its window, and for a step that names its control the dialogs open over it.
#[derive(Clone, Debug)]
struct Reads {
    window: Inspected,
    dialogs: Vec<Inspected>,
}

/// A window read again.
#[derive(Clone, Debug)]
pub struct Inspected {
    pub app: Option<String>,
    pub window_title: Option<String>,
    pub window_id: Option<String>,
    pub snapshot_id: Option<String>,
    pub ui_tree_revision: Option<i64>,
    pub nodes: Vec<Node>,
    pub data_pid: f64,
    pub data_window_id: Option<String>,
    /// Whether the driver read all of the window, as far as it can tell.
    pub complete: bool,
    /// The dialogs of their own that are open over the window.
    pub dialogs: Vec<String>,
    /// Where each password field is in the window's picture, when a picture was read.
    pub secure_frames: Vec<Option<[f64; 4]>>,
    /// The password fields of a Mac's window, by token. `None` elsewhere, and where the driver gave rows and no text.
    pub secrets: Option<HashMap<String, SecretField>>,
}

impl Inspected {
    fn secret(&self, token: &str) -> Option<&SecretField> {
        self.secrets.as_ref()?.get(token)
    }

    /// Whether a saved value may go into this control.
    fn proves(&self, node: &Node) -> bool {
        node.secure && (self.secrets.is_none() || self.secret(&node.token).is_some())
    }

    /// The one password field of the same page with the same name, wherever it is. To look at, never to write into.
    fn only_like(&self, field: &SecretField) -> Option<&SecretField> {
        field.name.as_ref()?;
        let mut like = self.secrets.as_ref()?.values().filter(|one| one.web && one.name == field.name && one.page == field.page);
        like.next().filter(|_| like.next().is_none())
    }
}

/// A window read again with the control an action is for.
#[derive(Clone, Debug)]
pub struct Verified {
    pub fresh: Inspected,
    pub target: Option<Node>,
    pub resolved_token: Option<String>,
}

/// Whose work it is, for what is shown of it.
#[derive(Clone, Debug, Default)]
pub struct Who {
    pub bot_id: Option<String>,
    pub bot_name: Option<String>,
}

/// What a call to `act` needs besides the action.
#[derive(Clone, Default)]
pub struct Context {
    pub who: Who,
    /// Refuses when the turn is no longer active; asked right before input.
    pub active: Option<Arc<dyn Fn() -> Result<()> + Send + Sync>>,
    /// No approval card was shown for this input, so the read it was checked against may stand.
    pub unasked: bool,
}

struct Inner {
    /// Public observations only, never overwritten by internal validation.
    observed: IndexMap<String, Observed>,
    /// The app and title of each observed window, by PID and window id.
    windows: IndexMap<(i64, String), (Option<String>, Option<String>)>,
    focused_secure: HashMap<String, FocusedSecure>,
    generation: Abort,
    draining: bool,
    pause_version: u64,
}

/// What a person's computer is told to do, in the apps, by the driver.
pub struct ComputerUse {
    me: Weak<Self>,
    ws: Weak<Workspace>,
    pub neighbours: Neighbours,
    pub driver: Arc<dyn Driver>,
    resolve: Box<dyn Fn() -> Option<Bundled> + Send + Sync>,
    /// "darwin", "linux" or "win32".
    pub platform: String,
    /// The environment of a session that is not this process's own.
    pub env: Option<HashMap<String, String>>,
    inner: Mutex<Inner>,
    pending: AtomicUsize,
    settled: Notify,
    /// The routed task: one at a time, with the computer model.
    pub sessions: ComputerTasks,
    /// The view a paired computer has of this display.
    paired: Mutex<Weak<NodeView>>,
}

/// Counts a call that is under way, so a takeover can wait for it.
struct Pending(Arc<ComputerUse>);

impl Drop for Pending {
    fn drop(&mut self) {
        self.0.pending.fetch_sub(1, Ordering::SeqCst);
        self.0.settled.notify_waiters();
    }
}

fn nonempty(value: &Value) -> Option<String> {
    if value.is_null() {
        return None;
    }
    let text = js::string(value);
    (!js::trim(&text).is_empty()).then_some(text)
}

fn string_of(value: &Value, key: &str) -> Option<String> {
    value.text(key).map(str::to_owned)
}

impl ComputerUse {
    /// Makes it for a workspace. Nothing runs, and no driver starts, until a call needs it.
    pub fn new(
        ws: &Arc<Workspace>,
        neighbours: Neighbours,
        driver: Arc<dyn Driver>,
        resolve: impl Fn() -> Option<Bundled> + Send + Sync + 'static,
        platform: Option<&str>,
        env: Option<HashMap<String, String>>,
    ) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            ws: Arc::downgrade(ws),
            sessions: ComputerTasks::new(),
            paired: Mutex::default(),
            neighbours,
            driver,
            resolve: Box::new(resolve),
            platform: platform.map_or_else(|| bk_core::platform().to_owned(), str::to_owned),
            env,
            inner: Mutex::new(Inner {
                observed: IndexMap::new(),
                windows: IndexMap::new(),
                focused_secure: HashMap::new(),
                generation: Abort::new(),
                draining: false,
                pause_version: 0,
            }),
            pending: AtomicUsize::new(0),
            settled: Notify::new(),
        })
    }

    pub(crate) fn me(&self) -> Arc<Self> {
        self.me.upgrade().expect("held by the host while it runs")
    }

    pub fn workspace(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    /// A setting of the workspace.
    pub fn setting(&self, key: &str) -> Value {
        self.ws.upgrade().map(|ws| ws.read().settings().at(key).clone()).unwrap_or_default()
    }

    /// All settings of the workspace.
    pub fn settings(&self) -> Value {
        self.ws.upgrade().map(|ws| ws.read().settings().clone()).unwrap_or_default()
    }

    /// Whether the person turned computer use on.
    pub fn enabled(&self) -> bool {
        self.ws.upgrade().is_some_and(|ws| Self::enabled_in(ws.read().settings()))
    }

    /// The same, for who already has the state.
    pub fn enabled_in(settings: &Value) -> bool {
        settings.at("computerUse").as_bool() == Some(true)
    }

    pub(crate) fn set_paired_view(&self, view: &Arc<NodeView>) {
        *self.paired.lock() = Arc::downgrade(view);
    }

    fn paired_view(&self) -> Option<Arc<NodeView>> {
        self.paired.lock().upgrade().filter(|view| !view.is_closed())
    }

    /// Whether a paired computer sees and controls this display now.
    pub(crate) fn viewed(&self) -> bool {
        self.paired_view().is_some() || self.neighbours.remote.view_active()
    }

    /// Ends what paired computers do here: the open view and their jobs. Gives back when the view is closed.
    pub(crate) fn cancel_paired(&self) -> BoxFuture<()> {
        let view = self.paired_view();
        let jobs = self.neighbours.remote.cancel_jobs();
        Box::pin(async move {
            match view {
                Some(view) => {
                    tokio::join!(view.close(), jobs);
                }
                None => jobs.await,
            }
        })
    }

    /// Whether a call, an approval or a takeover is under way, or the gate is shut.
    pub fn controlling(&self) -> bool {
        let inner = self.inner.lock();
        self.pending.load(Ordering::SeqCst) > 0 || inner.draining || inner.generation.is_aborted()
    }

    /// The gate every call passes: shut while the person has paused or taken over.
    pub fn gate(&self) -> Signal {
        self.inner.lock().generation.signal()
    }

    /// Ends the task, the calls and approvals that are open, and forgets what was seen: the settings changed.
    pub fn cancel_sessions(&self) {
        self.sessions.cancel();
        // The paired computer's jobs are told to stop; nobody waits for them here.
        let cancelling = self.cancel_paired();
        tokio::spawn(cancelling);
        // An already-open tool or approval must not outlive a mode or model change, even if the owner flips it back again.
        let mut inner = self.inner.lock();
        if !inner.generation.is_aborted() {
            inner.generation.abort(Error::new("Computer-use settings changed. Start a new task."));
            inner.generation = Abort::new();
        }
        drop(inner);
        self.driver.stop();
        self.forget();
    }

    fn forget(&self) {
        let mut inner = self.inner.lock();
        inner.observed.clear();
        inner.windows.clear();
        inner.focused_secure.clear();
    }

    fn viewing(&self) -> bool {
        (self.neighbours.viewing)()
    }

    /// Takeover closes the gate at once. A resumed session cannot revive an old approval, a validation that was under way, a queued
    /// action or a fallback. Gives what to wait for until everything that was under way has ended.
    pub fn pause_and_drain(&self) -> BoxFuture<()> {
        let me = self.me();
        let paired = {
            let mut inner = self.inner.lock();
            inner.pause_version += 1;
            if inner.draining {
                None
            } else {
                inner.generation.abort(Error::new("Computer use paused for takeover."));
                inner.draining = true;
                Some(())
            }
        };
        let paired = paired.map(|()| {
            let cancelling = self.cancel_paired();
            self.driver.stop();
            let mut inner = self.inner.lock();
            inner.observed.clear();
            inner.windows.clear();
            drop(inner);
            cancelling
        });
        Box::pin(async move {
            if let Some(cancelling) = paired {
                cancelling.await;
            }
            me.wait_settled().await;
            me.driver.drain().await;
        })
    }

    async fn wait_settled(&self) {
        loop {
            let waiting = self.settled.notified();
            if self.pending.load(Ordering::SeqCst) == 0 {
                return;
            }
            waiting.await;
        }
    }

    /// Opens the gate again after a takeover, once everything that was under way has ended, unless the person paused again meanwhile.
    pub async fn resume(&self) {
        let (version, generation) = {
            let inner = self.inner.lock();
            if !inner.generation.is_aborted() {
                return;
            }
            (inner.pause_version, inner.generation.clone())
        };
        self.wait_settled().await;
        self.driver.drain().await;
        let mut inner = self.inner.lock();
        if inner.pause_version == version && inner.generation.signal().is_aborted() && generation.is_aborted() {
            inner.generation = Abort::new();
            inner.draining = false;
        }
    }

    fn track(&self) -> Pending {
        self.pending.fetch_add(1, Ordering::SeqCst);
        Pending(self.me())
    }

    /// Source-side operations of a paired computer share the takeover gate, even if this machine's own driver is off.
    pub async fn with_control<T, F, Fut>(&self, signal: Option<&Signal>, work: F) -> Result<T>
    where
        F: FnOnce(Signal) -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        let _pending = self.track();
        let combined = self.signal(signal)?;
        work(combined).await
    }

    /// The caller's own stop, together with the gate.
    pub fn signal(&self, signal: Option<&Signal>) -> Result<Signal> {
        let gate = self.gate();
        gate.check()?;
        match signal {
            Some(signal) => {
                signal.check()?;
                Ok(Signal::any(&[signal, &gate]))
            }
            None => Ok(gate),
        }
    }

    async fn call(&self, name: &str, args: Value, signal: Option<&Signal>) -> Result<crate::tree::Reply> {
        let signal = self.signal(signal)?;
        if !self.enabled() {
            return Err(Error::new("Computer use was turned off in Settings."));
        }
        if self.viewed() {
            return Err(Error::new("A paired live session owns this display."));
        }
        if json::truthy(&self.setting("realtimeComputerUse")) {
            return Err(Error::new("Standard control is parked during real-time computer use."));
        }
        let _pending = self.track();
        let reply = self.driver.call_tool(name, args, Some(&signal)).await?;
        signal.check()?;
        Ok(reply)
    }

    // ── what was seen ───────────────────────────────────────────────────────────────────────────────

    fn normalize_window_id(given: Option<&str>, data: &Value) -> Option<String> {
        if let Some(given) = given.filter(|given| !js::trim(given).is_empty()) {
            return Some(given.to_owned());
        }
        let found = [data.at("window_id"), data.at("windowId")].into_iter().find(|found| !found.is_null()).unwrap_or(&Value::Null);
        nonempty(found)
    }

    fn set_focused_secure(&self, pid: i64, window_id: Option<&str>, token: &str) {
        let key = format!("{pid}:{}", window_id.filter(|id| !js::trim(id).is_empty()).unwrap_or(""));
        self.inner.lock().focused_secure.insert(key, FocusedSecure { token: token.to_owned(), at: now_ms() });
    }

    fn clear_focused_secure(&self, pid: i64, window_id: Option<&str>) {
        let window = window_id.filter(|id| !js::trim(id).is_empty()).unwrap_or("");
        let mut inner = self.inner.lock();
        inner.focused_secure.remove(&format!("{pid}:{window}"));
        inner.focused_secure.remove(&format!("{pid}:"));
        if window.is_empty() {
            let prefix = format!("{pid}:");
            inner.focused_secure.retain(|key, _| !key.starts_with(&prefix));
        }
    }

    fn find_focused_secure(&self, pid: i64, window_id: Option<&str>) -> Option<String> {
        let now = now_ms();
        let inner = self.inner.lock();
        let fresh = |entry: Option<&FocusedSecure>| entry.filter(|entry| now - entry.at < FOCUSED_SECURE_TTL_MS).map(|entry| entry.token.clone());
        let wildcard = || fresh(inner.focused_secure.get(&format!("{pid}:")));
        if let Some(window) = window_id.filter(|id| !js::trim(id).is_empty()) {
            return fresh(inner.focused_secure.get(&format!("{pid}:{window}"))).or_else(wildcard);
        }
        if let Some(found) = wildcard() {
            return Some(found);
        }
        let prefix = format!("{pid}:");
        inner.focused_secure.iter().find_map(|(key, entry)| key.starts_with(&prefix).then(|| fresh(Some(entry))).flatten())
    }

    fn remember_observed(
        &self,
        pid: i64,
        window_id: Option<&str>,
        data: &Value,
        fields: Option<&[SecretField]>,
        filtered: bool,
        public_read: bool,
    ) -> Result<Inspected> {
        let app = string_of(data, "app").or_else(|| string_of(data, "app_name"));
        let window_title = string_of(data, "window_title").or_else(|| string_of(data, "title"));
        let resolved = Self::normalize_window_id(None, data);
        if !data.at("pid").is_null() && js::to_number(data.at("pid")) != pid as f64 {
            return Err(Error::new("Window PID changed. Observe again."));
        }
        if window_id.is_some() && window_id != resolved.as_deref() {
            return Err(Error::new("Window changed. Observe again."));
        }
        let snapshot_id = data.text("snapshot_id").map(js::trim).filter(|id| !id.is_empty()).map(str::to_owned);
        let secrets: Option<HashMap<String, SecretField>> = fields.map(|fields| {
            let snapshot = snapshot_id.as_deref().unwrap_or_default();
            fields.iter().map(|field| (format!("{snapshot}:{}", field.index), field.clone())).collect()
        });
        let ui_tree_revision = js::integer(data.at("ui_tree_revision"));
        let nodes = collect_nodes(data);
        let (mut saw_secure, mut saw_plain) = (false, false);
        let mut kinds: HashMap<Kind<'_>, usize> = HashMap::new();
        for node in nodes.iter().filter(|_| public_read) {
            *kinds.entry(kind_of(node)).or_default() += 1;
        }
        for node in &nodes {
            let key = format!("{pid}:{}", node.token);
            if public_read {
                let field = secrets.as_ref().and_then(|secrets| secrets.get(&node.token));
                let mut inner = self.inner.lock();
                inner.observed.shift_remove(&key);
                inner.observed.insert(
                    key,
                    Observed {
                        secure: node.secure,
                        proven: node.secure && (secrets.is_none() || field.is_some()),
                        web: field.is_some_and(|field| field.web),
                        page: field.and_then(|field| field.page.clone()),
                        role: node.role.clone(),
                        title: node.title.clone(),
                        id: node.id.clone(),
                        among: nodes.len(),
                        only: kinds.get(&kind_of(node)) == Some(&1),
                        app: app.clone(),
                        window_title: window_title.clone(),
                        window_id: resolved.clone(),
                    },
                );
                if inner.observed.len() > MAX_TRACKED_TOKENS {
                    inner.observed.shift_remove_index(0);
                }
            }
            if node.focused {
                if node.secure {
                    saw_secure = true;
                    self.set_focused_secure(pid, resolved.as_deref(), &node.token);
                } else {
                    saw_plain = true;
                }
            }
        }
        // Never clear on a filtered observation, nor when no plain control is positively focused.
        if !filtered && !saw_secure && saw_plain {
            self.clear_focused_secure(pid, resolved.as_deref());
        }
        let data_window_id = [data.at("window_id"), data.at("windowId")].into_iter().find(|found| !found.is_null()).map(js::string);
        if let Some(window) = resolved.clone().filter(|_| public_read) {
            let mut inner = self.inner.lock();
            inner.windows.shift_remove(&(pid, window.clone()));
            inner.windows.insert((pid, window), (app.clone(), window_title.clone()));
            if inner.windows.len() > MAX_TRACKED_WINDOWS {
                inner.windows.shift_remove_index(0);
            }
        }
        // A Mac's driver never claims a window's tree is complete: there only what it says went wrong counts.
        let complete = !data.yes("truncated")
            && !json::truthy(data.at("degraded"))
            && data.number("nodes_pending").is_none_or(|pending| pending <= 0.0)
            && (self.platform == "darwin" || !data.no("elements_complete"));
        let dialogs = data
            .list("dialogs")
            .iter()
            .filter(|dialog| dialog.at("transient_for").is_null() || Some(js::string(dialog.at("transient_for"))) == resolved)
            .filter_map(|dialog| Some(js::string(dialog.at("window_id"))).filter(|id| !dialog.at("window_id").is_null() && Some(id) != resolved.as_ref()))
            .collect();
        let secure_frames = secure_frames(data);
        let data_pid = js::to_number(data.at("pid"));
        Ok(Inspected {
            app,
            window_title,
            window_id: resolved,
            snapshot_id,
            ui_tree_revision,
            nodes,
            data_pid,
            data_window_id,
            complete,
            dialogs,
            secure_frames,
            secrets,
        })
    }

    fn lookup(&self, pid: i64, token: &str) -> Option<Observed> {
        self.inner.lock().observed.get(&format!("{pid}:{token}")).cloned()
    }

    /// The control a token names in a window read again, only when it is the same control: neither an unchanged index nor an unchanged
    /// revision proves identity. Its label or the app's own name for it does, when no other had the same as it was seen and none has it
    /// now: then it is found where it is now. (The first digit in a calculator takes a line away and moves every key by one.) One that
    /// had others like it, such as the "Delete" of each row of a list, and one without a name, can only be where it was, among as many
    /// as there were: the one "Delete" that is left may be another row's. A password field is the same only in a window with the title it
    /// had and in the same web page, for another page may ask for another password by the same name. One in a web page isn't found
    /// elsewhere by its label at all: a page can put another form in the place of the first and keep its title and address. (Only the
    /// app's own fields have to be: a web page's controls can be missing from the first read of a window, which has them made.)
    fn resolve_fresh_node(&self, pid: i64, requested: &str, fresh: &Inspected, cached: Option<&Observed>) -> Option<Node> {
        let looked = if cached.is_none() { self.lookup(pid, requested) } else { None };
        let cached = cached.or(looked.as_ref());
        let token = match (snapshot_token(requested), &fresh.snapshot_id, cached) {
            (Some((_, index)), Some(snapshot), Some(_)) => format!("{snapshot}:{index}"),
            _ => requested.to_owned(),
        };
        let there = fresh.nodes.iter().find(|node| node.token == token);
        let Some(cached) = cached else { return there.cloned() };
        if cached.window_id != fresh.window_id || cached.app != fresh.app {
            return None;
        }
        let same = |node: &&Node| {
            normalize_role(cached.role.as_deref()) == normalize_role(node.role.as_deref())
                && cached.secure == node.secure
                && cached.id == node.id
                && cached.title == node.title
                && (!node.secure
                    || (cached.window_title == fresh.window_title && cached.page == fresh.secret(&node.token).and_then(|field| field.page.clone())))
        };
        // A driver whose tokens are the controls' own names one control with each.
        if snapshot_token(requested).is_none() {
            return there.filter(same).cloned();
        }
        let named = cached.id.is_some() || (!cached.web && cached.title.as_deref().is_some_and(|title| !js::trim(title).is_empty()));
        let mut alike = fresh.nodes.iter().filter(same);
        match (alike.next(), alike.next()) {
            (Some(only), None) if named && cached.only => Some(only.clone()),
            _ => there.filter(same).filter(|_| cached.among == fresh.nodes.len()).cloned(),
        }
    }

    /// What the driver reads of a window, with its password fields where the text alone doesn't tell them from others: on a Mac.
    async fn read_window(&self, mut args: Map, signal: Option<&Signal>) -> Result<(Reply, Option<Vec<SecretField>>)> {
        let mac = self.platform == "darwin";
        if mac {
            args.insert("tree_format".into(), "both".into());
        }
        let mut reply = self.call("get_window_state", Value::Object(args), signal).await?;
        let fields = if mac { take_secret_fields(&mut reply.data) } else { None };
        Ok((reply, fields))
    }

    /// Reads a window again. Its picture is asked for only where the input goes by coordinates, and is dropped.
    async fn inspect(&self, pid: i64, window_id: Option<&str>, pictured: bool, signal: Option<&Signal>) -> Result<Inspected> {
        let window = self.window_to_read(pid, window_id.map(str::to_owned), signal).await;
        let window_id = window.as_deref();
        let mut args = Map::new();
        args.insert("pid".into(), pid.into());
        if let Some(wid) = driver_window_id(window.clone().map(Value::String).as_ref()) {
            args.insert("window_id".into(), wid);
        }
        args.insert("include_screenshot".into(), pictured.into());
        let (Reply { data, .. }, fields) = self.read_window(args, signal).await?;
        if js::to_number(data.at("pid")) != pid as f64 || Self::normalize_window_id(None, &data).is_none() {
            return Err(Error::new("Missing or changed PID or window ID."));
        }
        self.remember_observed(pid, window_id, &data, fields.as_deref(), false, false)
    }

    /// Checks a `native_fill` target right before the person is asked, in the window as it is now: a fill that would be refused after
    /// the approval is refused before it, and the bot looks again without asking twice.
    pub async fn resolve_secure_target(&self, target: &Value) -> Result<Value> {
        let found = self.resolve_cached_secure_target(target)?;
        let (pid, token) = (found.whole("pid").unwrap_or_default(), found.text("element_token").unwrap_or_default());
        let fresh = self
            .inspect(pid, found.text("window_id"), false, None)
            .await
            .map_err(|error| Error::new(format!("Refused native_fill: could not verify the target window state ({}). Observe again.", error.message())))?;
        if self.resolve_fresh_node(pid, token, &fresh, None).is_none_or(|node| !fresh.proves(&node)) {
            return Err(Error::new(
                "Refused native_fill: the window changed since it was observed. Call computer_observe again and use the field's new element_token. Nobody was asked and nothing was filled.",
            ));
        }
        Ok(found)
    }

    /// Checks a `native_fill` target against what was observed before a vault approval is asked. A title the model supplied is never trusted.
    pub fn resolve_cached_secure_target(&self, target: &Value) -> Result<Value> {
        if !self.enabled() {
            return Err(Error::new("Computer use is off on this computer. Turn it on in Settings › Bot access."));
        }
        let invalid = || Error::new("Invalid native secure field target.");
        if !target.is_object() {
            return Err(invalid());
        }
        let (Some(pid), Some(token)) = (target.whole("pid").filter(|pid| *pid >= 1), target.text("element_token").filter(|token| !js::trim(token).is_empty()))
        else {
            return Err(invalid());
        };
        let meta = self.lookup(pid, token).filter(|meta| meta.proven);
        let Some(meta) = meta else {
            return Err(Error::new(format!(
                "Refused native_fill: element \"{token}\" on PID {pid} is not a verified secure/password field in the observed window state. Call computer_observe first."
            )));
        };
        let given = target.at("window_id");
        if !given.is_null() && meta.window_id.as_deref().is_some_and(|window| js::string(given) != window) {
            return Err(Error::new(format!("Refused native_fill: element \"{token}\" does not belong to window \"{}\".", js::string(given))));
        }
        let window = if !given.is_null() || target.has("window_id") { Some(js::string(given)) } else { meta.window_id.clone() };
        let mut out = Map::new();
        out.insert("pid".into(), pid.into());
        out.insert("element_token".into(), token.into());
        if let Some(window) = window {
            out.insert("window_id".into(), window.into());
        }
        if let Some(app) = meta.app.filter(|app| !app.is_empty()) {
            out.insert("app".into(), app.into());
        }
        if let Some(title) = meta.window_title.filter(|title| !title.is_empty()) {
            out.insert("window_title".into(), title.into());
        }
        Ok(Value::Object(out))
    }

    /// Resolves the target before permission and again immediately before input. Binds a keyboard action without a token to the control
    /// that had the focus when it was approved.
    pub async fn verify_writable_target(&self, args: &Value, approved: Option<&Binding>, signal: Option<&Signal>) -> Result<Verified> {
        let reads = self.read_target(args, approved, signal).await?;
        self.check_target(args, approved, &reads, approved.is_some_and(|approved| approved.step))
    }

    /// Reads what an action is to be checked against.
    async fn read_target(&self, args: &Value, approved: Option<&Binding>, signal: Option<&Signal>) -> Result<Reads> {
        let action = args.text("action").unwrap_or_default();
        let pid = args.whole("pid").unwrap_or_default();
        let token = args.text("element_token");
        let cached = approved.and_then(|approved| approved.meta.clone()).or_else(|| token.and_then(|token| self.lookup(pid, token)));
        let window_id = if args.has("window_id") && !args.at("window_id").is_null() {
            Some(js::string(args.at("window_id")))
        } else {
            cached.as_ref().and_then(|cached| cached.window_id.clone())
        };
        // The driver places things only with a picture, and forgets the picture at every plain read: an input that goes by
        // coordinates needs one right before it.
        let pictured = action == "drag" || (token.is_none() && args.has("x") && args.has("y"));
        let unread = |_| Error::new(format!("Refused {action}: could not verify the target window state. Observe again."));
        let window = self.inspect(pid, window_id.as_deref(), pictured, signal).await.map_err(unread)?;
        let mut dialogs = Vec::new();
        if is_named(args) {
            for id in &window.dialogs {
                dialogs.push(self.inspect(pid, Some(id), false, signal).await.map_err(unread)?);
            }
        }
        Ok(Reads { window, dialogs })
    }

    /// The app and title a window had when it was last observed.
    fn observed_window(&self, pid: i64, window_id: &Value) -> Option<(Option<String>, Option<String>)> {
        self.inner.lock().windows.get(&(pid, js::string(window_id))).cloned()
    }

    /// A step that goes by no token goes into the window that was observed, or not at all.
    fn still_observed(&self, args: &Value, window: &Inspected) -> Result<()> {
        match self.observed_window(args.whole("pid").unwrap_or_default(), args.at("window_id")) {
            None => Err(Error::new("Observe the window first. A sequence needs an observed window.")),
            Some((app, title)) if app != window.app || title != window.window_title => Err(Error::new("The observed window changed. Observe again.")),
            Some(_) => Ok(()),
        }
    }

    /// The one control with the named role and label, in the window or a dialog over it.
    fn check_named(&self, args: &Value, approved: Option<&Binding>, reads: &Reads) -> Result<Verified> {
        let action = args.text("action").unwrap_or_default();
        let (role, label) = (args.text("role").unwrap_or_default(), args.text("label").unwrap_or_default());
        self.still_observed(args, &reads.window)?;
        let all = || std::iter::once(&reads.window).chain(&reads.dialogs);
        if all().any(|window| !window.complete) {
            return Err(Error::new("The window could not be read completely, so a control can't be found by its name. Observe again."));
        }
        let mut found = all().flat_map(|window| {
            window.nodes.iter().filter(|node| node.role.as_deref() == Some(role) && node.title.as_deref() == Some(label)).map(move |node| (window, node))
        });
        let Some((window, node)) = found.next() else { return Err(Error::new(format!("No {role} named \"{label}\" in this window."))) };
        let others = found.count();
        if others > 0 {
            return Err(Error::new(format!("{} {role} controls are named \"{label}\": name one by its element_token.", others + 1)));
        }
        if node.secure {
            let window_id = window.window_id.clone().unwrap_or_default();
            return Err(Error::new(format!(
                "Refused {action} on secure/password field \"{label}\". Never type secrets directly; call request_secure_input with operation: \"native_fill\" and target: {{ pid: {}, element_token: \"{}\", window_id: \"{window_id}\" }} so the person fills it through the Botkins vault.",
                args.whole("pid").unwrap_or_default(),
                node.token
            )));
        }
        if let Some(approved) = approved
            && (approved.app != window.app
                || approved.window_title != window.window_title
                || approved.meta.as_ref().is_some_and(|meta| meta.window_id != window.window_id))
        {
            return Err(Error::new("The approved window changed. Observe again."));
        }
        if is_keyboard(action)
            && (window.nodes.iter().any(|node| node.focused && node.secure)
                || self.find_focused_secure(args.whole("pid").unwrap_or_default(), window.window_id.as_deref()).is_some())
        {
            return Err(Error::new("Refused keyboard input while a secure/password field has focus."));
        }
        if node.enabled == Some(false) {
            return Err(Error::new("This control is disabled. Observe again."));
        }
        Ok(Verified { fresh: window.clone(), target: Some(node.clone()), resolved_token: Some(node.token.clone()) })
    }

    /// A drag of a sequence goes by coordinates: it is let through only where no password field can be under it.
    fn check_drag(&self, args: &Value, approved: Option<&Binding>, reads: &Reads) -> Result<Verified> {
        let window = &reads.window;
        self.still_observed(args, window)?;
        if approved.is_some_and(|approved| approved.app != window.app || approved.window_title != window.window_title) {
            return Err(Error::new("The approved window changed. Observe again."));
        }
        if !window.complete {
            return Err(Error::new("The window could not be read completely, so a drag can't be checked for password fields. Observe again."));
        }
        if !window.dialogs.is_empty() {
            return Err(Error::new("A dialog is open over this window. Observe again."));
        }
        let at = |key: &str| args.at(key).as_f64().unwrap_or_default();
        let (from, to) = ((at("x"), at("y")), (at("to_x"), at("to_y")));
        let secure = window.nodes.iter().filter(|node| node.secure).count();
        if window.secure_frames.len() < secure || window.secure_frames.iter().any(|frame| frame.is_none_or(|frame| crosses(from, to, frame))) {
            return Err(Error::new("Refused drag: it would cross a secure/password field, or the window doesn't say where its password field is."));
        }
        Ok(Verified { fresh: window.clone(), target: None, resolved_token: None })
    }

    /// Checks an action against what was read. A step that names its control or drags says that nothing was sent when it is refused.
    fn check_target(&self, args: &Value, approved: Option<&Binding>, reads: &Reads, step: bool) -> Result<Verified> {
        if step && is_named(args) {
            return self.check_named(args, approved, reads).map_err(not_sent);
        }
        if step && args.text("action") == Some("drag") {
            return self.check_drag(args, approved, reads).map_err(not_sent);
        }
        let action = args.text("action").unwrap_or_default();
        let keyboard = is_keyboard(action);
        let pid = args.whole("pid").unwrap_or_default();
        let token = args.text("element_token");
        let cached = approved.and_then(|approved| approved.meta.clone()).or_else(|| token.and_then(|token| self.lookup(pid, token)));
        let fresh = reads.window.clone();
        if approved.is_some_and(|approved| approved.app != fresh.app || approved.window_title != fresh.window_title) {
            return Err(Error::new("The approved window changed. Observe again."));
        }
        let effective_window = if args.has("window_id") { Some(js::string(args.at("window_id"))) } else { fresh.window_id.clone() };
        let said_token = args.at("element_token");
        let said_token = if args.has("element_token") { js::string(said_token) } else { "undefined".to_owned() };
        let window_part = |id: &Option<String>| id.as_deref().filter(|id| !id.is_empty()).map(|id| format!(", window_id: \"{id}\"")).unwrap_or_default();
        let requested = token.map(str::to_owned).or_else(|| approved.and_then(|approved| approved.focused.clone())).filter(|requested| !requested.is_empty());
        if let Some(requested) = requested {
            let Some(node) = self.resolve_fresh_node(pid, &requested, &fresh, cached.as_ref()) else {
                return Err(Error::new(format!(
                    "Refused {action}: element_token \"{said_token}\" could not be resolved in the current window state (unknown or stale token). Call computer_observe first."
                )));
            };
            if node.secure && (keyboard || approved.is_some_and(|approved| approved.step)) {
                return Err(Error::new(format!(
                    "Refused {action} on secure/password field \"{said_token}\" ({}). Never type secrets directly; call request_secure_input with operation: \"native_fill\" and target: {{ pid: {pid}, element_token: \"{}\"{} }} so the person fills it through the Botkins vault.",
                    node.role.as_deref().unwrap_or("AXSecureTextField"),
                    node.token,
                    window_part(&effective_window)
                )));
            }
            if approved.is_some_and(|approved| approved.focused.is_some()) && !node.focused {
                return Err(Error::new("Keyboard focus changed after approval."));
            }
            if keyboard && (fresh.nodes.iter().any(|node| node.focused && node.secure) || self.find_focused_secure(pid, effective_window.as_deref()).is_some())
            {
                return Err(Error::new("Refused keyboard input while a secure/password field has focus."));
            }
            if node.enabled == Some(false) {
                return Err(Error::new("This control is disabled. Observe again."));
            }
            let resolved = node.token.clone();
            return Ok(Verified { fresh, target: Some(node), resolved_token: Some(resolved) });
        }
        if !keyboard {
            return Ok(Verified { fresh, target: None, resolved_token: None });
        }
        // No token: fail closed when the focused control is secure, was clicked as secure, or can't be told.
        let focused: Vec<&Node> = fresh.nodes.iter().filter(|node| node.focused).collect();
        if let Some(secure) = focused.iter().find(|node| node.secure) {
            return Err(Error::new(format!(
                "Refused {action} because the focused field ({}) is a secure/password field. Call request_secure_input with operation: \"native_fill\" and target: {{ pid: {pid}, element_token: \"{}\"{} }}.",
                secure.token,
                secure.token,
                window_part(&effective_window)
            )));
        }
        if let Some(remembered) = self.find_focused_secure(pid, effective_window.as_deref()) {
            return Err(Error::new(format!(
                "Refused {action} because the focused field ({remembered}) is a secure/password field. Call request_secure_input with operation: \"native_fill\" and target: {{ pid: {pid}, element_token: \"{remembered}\"{} }}.",
                window_part(&effective_window)
            )));
        }
        if focused.len() != 1 {
            return Err(Error::new(format!(
                "Refused {action}: the focused element could not be resolved in the current window state. Pass a non-secure element_token from computer_observe, or use request_secure_input with operation: \"native_fill\" for password fields."
            )));
        }
        let only = focused[0].clone();
        let resolved = only.token.clone();
        Ok(Verified { fresh, target: Some(only), resolved_token: Some(resolved) })
    }

    /// Checks an action and its target before approval is asked, and binds the approval to the window it was given for.
    pub async fn preflight_act(&self, raw: &Value, signal: Option<&Signal>, step: bool) -> Result<(Value, Binding)> {
        let signal = self.signal(signal)?;
        let mut validated = validate_act_args(&if step { validate_step(raw)? } else { raw.clone() })?;
        let pid = validated.whole("pid").unwrap_or_default();
        let observed = validated.text("element_token").and_then(|token| self.lookup(pid, token));
        // A step that goes by name or by coordinates is checked against the window that was observed instead.
        let loose = step && (is_named(&validated) || validated.text("action") == Some("drag"));
        if step && !loose && observed.is_none() {
            return Err(Error::new("Observe the window first. A sequence needs observed accessibility tokens."));
        }
        let reads = match self.read_target(&validated, None, Some(&signal)).await {
            Ok(reads) => reads,
            Err(error) => {
                signal.check()?;
                return Err(if loose { not_sent(error) } else { error });
            }
        };
        let read_at = Instant::now();
        let fresh = self.check_target(&validated, None, &reads, step)?;
        signal.check()?;
        if step && observed.as_ref().is_some_and(|observed| observed.window_title != fresh.fresh.window_title) {
            return Err(Error::new("The observed window changed. Observe again."));
        }
        if step && fresh.target.as_ref().is_some_and(|target| target.secure) {
            return Err(Error::new("Use native_fill for secure/password fields, outside a sequence."));
        }
        // A named control may be in a dialog: the step stays with the window the sequence is for, and is looked up from it again.
        if !(step && is_named(&validated))
            && let Some(object) = validated.as_object_mut()
        {
            object.insert("window_id".into(), fresh.fresh.window_id.clone().map_or(Value::Null, Value::String));
        }
        let target = fresh.target.as_ref();
        let binding = Binding {
            app: fresh.fresh.app.clone(),
            window_title: fresh.fresh.window_title.clone(),
            step,
            generation: self.gate(),
            focused: if validated.text("element_token").is_none() && !loose { fresh.resolved_token.clone() } else { None },
            meta: target.map(|target| Observed {
                secure: target.secure,
                proven: fresh.fresh.proves(target),
                web: fresh.fresh.secret(&target.token).is_some_and(|field| field.web),
                page: fresh.fresh.secret(&target.token).and_then(|field| field.page.clone()),
                role: target.role.clone(),
                title: target.title.clone(),
                id: target.id.clone(),
                among: fresh.fresh.nodes.len(),
                only: fresh.fresh.nodes.iter().filter(|node| kind_of(node) == kind_of(target)).count() == 1,
                app: fresh.fresh.app.clone(),
                window_title: fresh.fresh.window_title.clone(),
                window_id: fresh.fresh.window_id.clone(),
            }),
            read: Some((reads, read_at)),
        };
        Ok((validated, binding))
    }

    fn emit(&self, marker: Map, image: Option<&Image>) {
        let frame = if self.viewing() { image.and_then(image_to_frame) } else { None };
        (self.neighbours.activity)(Value::Object(marker), frame);
    }

    /// The names of apps with windows: `{ apps, totalCount, omittedBackground }`.
    pub async fn apps(&self, args: Option<&Value>, signal: Option<&Signal>) -> Result<Value> {
        let normalized = normalize_apps_args(args)?;
        let mut data = self.call("list_apps", json!({}), signal).await?.data;
        if !tells_windows(&data)
            && let Ok(listed) = self.call("list_windows", json!({}), signal).await
        {
            with_windows(&mut data, &listed.data);
        }
        filter_computer_apps(&data, Some(&normalized))
    }

    /// The id of the window to read: the one that is named, or the app's front one. The driver takes none without it.
    async fn window_to_read(&self, pid: i64, named: Option<String>, signal: Option<&Signal>) -> Option<String> {
        if named.is_some() {
            return named;
        }
        let listed = self.call("list_windows", json!({"pid": pid}), signal).await.ok()?.data;
        front_window(&listed, pid).as_ref().map(js::string)
    }

    /// One window by its accessibility tree, with tokens for the actions.
    pub async fn observe(&self, args: &Value, who: &Who, signal: Option<&Signal>) -> Result<Value> {
        let Some(pid) = args.whole("pid").filter(|pid| *pid >= 1) else { return Err(Error::new("pid must be a positive integer.")) };
        let include_screenshot = args.yes("include_screenshot");
        let filtered = args.text("query").is_some_and(|query| !js::trim(query).is_empty());
        let window = if args.has("window_id") && !args.at("window_id").is_null() { Some(js::string(args.at("window_id"))) } else { None };
        let window = self.window_to_read(pid, window, signal).await;
        let mut call = Map::new();
        call.insert("pid".into(), pid.into());
        if let Some(wid) = driver_window_id(window.clone().map(Value::String).as_ref()) {
            call.insert("window_id".into(), wid);
        }
        if args.has("max_depth") {
            call.insert("max_depth".into(), args.at("max_depth").clone());
        }
        if args.has("query") {
            call.insert("query".into(), js::string(args.at("query")).into());
        }
        call.insert("include_screenshot".into(), (include_screenshot || self.viewing()).into());
        let (Reply { data: raw, image }, fields) = self.read_window(call, signal).await?;
        let meta = self.remember_observed(pid, window.as_deref(), &raw, fields.as_deref(), filtered, true)?;
        let mut data = redact_secure_fields(&raw);
        name_secret_fields(&mut data, fields.as_deref().unwrap_or_default());
        let mut marker = Map::new();
        marker.insert("botId".into(), who.bot_id.clone().map_or(Value::Null, Value::String));
        marker.insert("botName".into(), who.bot_name.clone().map_or(Value::Null, Value::String));
        marker.insert("action".into(), "observe".into());
        let named = meta.app.clone().unwrap_or_else(|| format!("PID {pid}"));
        marker.insert(
            "summary".into(),
            format!("Observed {named}{}", meta.window_title.as_deref().map(|title| format!(" — {title}")).unwrap_or_default()).into(),
        );
        if let Some(app) = &meta.app {
            marker.insert("app".into(), app.clone().into());
        }
        if let Some(title) = &meta.window_title {
            marker.insert("windowTitle".into(), title.clone().into());
        }
        marker.insert("deliveryMode".into(), "background".into());
        marker.insert("pointerUntouched".into(), true.into());
        self.emit(marker, image.as_ref());
        Ok(shown(data, image, include_screenshot))
    }

    /// The visible windows and the displays. A full desktop picture only when asked for or watched.
    pub async fn desktop(&self, args: &Value, who: &Who, signal: Option<&Signal>) -> Result<Value> {
        let include_screenshot = args.yes("include_screenshot");
        // get_desktop_state always captures pixels. Without an explicit screenshot or a live viewer, the overview is made from metadata.
        let (data, image) = if include_screenshot || self.viewing() {
            let reply = self.call("get_desktop_state", json!({}), signal).await?;
            (reply.data, reply.image)
        } else {
            let apps = self.apps(Some(&json!({"limit": 500})), signal).await?;
            let mut windows = Vec::new();
            for app in apps.list("apps") {
                for window in app.list("windows") {
                    if (window.is_object() || window.is_array()) && !window.no("visible") {
                        let mut entry = Map::new();
                        let pick = |keys: &[&str]| keys.iter().map(|key| window.at(key)).find(|found| !found.is_null()).cloned();
                        for (key, value) in [
                            ("pid", app.at("pid").clone().into()),
                            ("app", app.at("name").clone().into()),
                            ("window_id", pick(&["window_id", "id"])),
                            ("title", window.at("title").clone().into()),
                        ] {
                            let value: Option<Value> = value;
                            if let Some(value) = value.filter(|value| !value.is_null() || key == "pid" && app.has("pid")) {
                                entry.insert(key.into(), value);
                            }
                        }
                        windows.push(Value::Object(entry));
                    }
                }
            }
            let displays = match &self.neighbours.screen {
                Some(screen) => screen.displays().await.unwrap_or_default(),
                None => Vec::new(),
            };
            signal.map_or(Ok(()), Signal::check)?;
            (json!({"windows": windows, "displays": displays}), None)
        };
        let mut marker = Map::new();
        marker.insert("botId".into(), who.bot_id.clone().map_or(Value::Null, Value::String));
        marker.insert("botName".into(), who.bot_name.clone().map_or(Value::Null, Value::String));
        marker.insert("action".into(), "desktop".into());
        marker.insert("summary".into(), "Inspected desktop state".into());
        marker.insert("deliveryMode".into(), "background".into());
        marker.insert("pointerUntouched".into(), true.into());
        self.emit(marker, image.as_ref());
        Ok(shown(data, image, include_screenshot))
    }

    /// One action, after its approval: the window is read again, the control must be the same, and only then the driver is given the input.
    /// A sequence step reads the window back and says what changed.
    pub async fn act(&self, raw: &Value, binding: Option<&Binding>, context: &Context, signal: Option<&Signal>) -> Result<Value> {
        let signal = self.signal(signal)?;
        let args = validate_act_args(raw)?;
        if let Some(binding) = binding {
            binding.generation.check()?;
        }
        let step = binding.is_some_and(|binding| binding.step);
        let named = step && is_named(&args);
        // A person who was asked took their time, and the window may have changed meanwhile. Nobody else did.
        let kept = binding
            .filter(|_| context.unasked)
            .and_then(|binding| binding.read.as_ref())
            .filter(|(_, at)| at.elapsed() < READ_STAYS_FRESH)
            .map(|(reads, _)| reads.clone());
        let reads = match kept {
            Some(reads) => reads,
            None => match self.read_target(&args, binding, Some(&signal)).await {
                Ok(reads) => reads,
                Err(error) => {
                    signal.check()?;
                    return Err(if named || (step && args.text("action") == Some("drag")) { not_sent(error) } else { error });
                }
            },
        };
        let verified = self.check_target(&args, binding, &reads, step)?;
        let effective = verified.resolved_token.clone();
        let wid = driver_window_id(verified.fresh.window_id.clone().map(Value::String).as_ref());
        let mut driver_args = build_driver_act_args(&args, effective.as_deref(), wid.as_ref());
        if let Some(revision) = verified.fresh.ui_tree_revision
            && let Some(object) = driver_args.as_object_mut()
        {
            object.insert("ui_tree_revision".into(), revision.into());
        }
        let action = args.text("action").unwrap_or_default().to_owned();
        let check = || context.active.as_ref().map_or(Ok(()), |active| active());
        check()?;
        let reply = self.call(&action, driver_args, Some(&signal)).await.map_err(|error| {
            if step || NON_REMEMBERED.contains(&action.as_str()) { Error::new("Native input failed. Observe before retrying.") } else { error }
        })?;
        let (data, image) = (reply.data, reply.image);
        let pid = args.whole("pid").unwrap_or_default();
        // Clicking a secure field marks it focused at once, so a following type without a token is refused.
        if matches!(action.as_str(), "click" | "double_click" | "right_click")
            && args.has("element_token")
            && verified.target.as_ref().is_some_and(|target| target.secure)
        {
            let window = if args.has("window_id") { Some(js::string(args.at("window_id"))) } else { verified.fresh.window_id.clone() };
            let window = Self::normalize_window_id(window.as_deref(), &data);
            self.set_focused_secure(pid, window.as_deref(), args.text("element_token").unwrap_or_default());
        }
        let foreground = data.text("delivery_mode") == Some("foreground") || data.yes("used_foreground") || args.text("delivery_mode") == Some("foreground");
        let delivery = if foreground { "foreground" } else { "background" };
        let mut marker = Map::new();
        marker.insert("botId".into(), context.who.bot_id.clone().map_or(Value::Null, Value::String));
        marker.insert("botName".into(), context.who.bot_name.clone().map_or(Value::Null, Value::String));
        marker.insert("action".into(), action.clone().into());
        marker.insert("summary".into(), summarize_action(&args).into());
        if let Some(app) = verified.fresh.app.clone().or_else(|| string_of(&data, "app")) {
            marker.insert("app".into(), app.into());
        }
        if let Some(title) = verified.fresh.window_title.clone().or_else(|| string_of(&data, "window_title")) {
            marker.insert("windowTitle".into(), title.into());
        }
        marker.insert("deliveryMode".into(), delivery.into());
        marker.insert("pointerUntouched".into(), (delivery == "background").into());
        if !args.at("x").is_null() && args.has("x") && !args.at("y").is_null() && args.has("y") {
            marker.insert("point".into(), json!({"x": args.at("x"), "y": args.at("y")}));
        }
        self.emit(marker, image.as_ref());
        let took = if action == "set_value" { taken(&data) } else { Taken::Yes };
        let Some(binding) = binding.filter(|binding| binding.step) else {
            if took == Taken::No {
                return Err(Error::new(NOT_TAKEN));
            }
            return Ok(redact_secure_fields(&strip_image_fields(&data)));
        };
        // A driver's acknowledgement only proves delivery. Never replay an input to get evidence: read back the same window, without pixels.
        let expect = args.at("expect").clone();
        let failed = |reason: &str| json!({"outcome": expect, "verified": false, "changes": [], "reason": reason});
        if delivery != "background"
            || took == Taken::No
            || data.no("ok")
            || data.at("effect").no("delivered")
            || json::truthy(data.at("escalation").at("suggested"))
            || (!data.at("pid").is_null() && js::to_number(data.at("pid")) != pid as f64)
            || (!data.at("window_id").is_null() && Some(js::string(data.at("window_id"))) != verified.fresh.window_id)
        {
            return Ok(failed("delivery_uncertain"));
        }
        check()?;
        // Where the input went: for a named control that may be a dialog over the window the sequence is for.
        let window = if named { verified.fresh.window_id.clone() } else { args.has("window_id").then(|| js::string(args.at("window_id"))) };
        let after = match self.inspect(pid, window.as_deref(), false, Some(&signal)).await {
            Ok(after) => after,
            Err(_) => {
                signal.check()?;
                // A press that only had to arrive may close the dialog it is in: the window under it must still be there, the same.
                let under = js::string(args.at("window_id"));
                if named && expect.as_str() == Some("delivered") && verified.fresh.window_id.as_deref() != Some(under.as_str()) {
                    let under = self.inspect(pid, Some(&under), false, Some(&signal)).await;
                    signal.check()?;
                    if under.is_ok_and(|under| self.still_observed(&args, &under).is_ok()) {
                        return Ok(json!({"outcome": expect, "verified": true, "changes": []}));
                    }
                }
                return Ok(failed("window_unavailable"));
            }
        };
        check()?;
        if after.app != verified.fresh.app || after.window_title != verified.fresh.window_title {
            return Ok(failed("window_changed"));
        }
        let current = effective.as_deref().and_then(|token| self.resolve_fresh_node(pid, token, &after, binding.meta.as_ref()));
        let target = verified.target.clone().unwrap_or_default();
        let mut outcome = verify_outcome(&args, &verified.fresh.nodes, &after.nodes, &target, current.as_ref());
        // The driver knows that this field shows a value back whether or not the app took it: the next step waits for a look.
        if took == Taken::Unproven
            && data.text("committed").is_some()
            && let Some(outcome) = outcome.as_object_mut()
        {
            outcome.insert("verified".into(), false.into());
            outcome.insert("reason".into(), "value_unproven".into());
        }
        Ok(outcome)
    }

    /// Vault-backed fill of a secure field (`native_fill`). The window is read again right before the value is set; it fails closed unless
    /// the token still names a secure control in the same window; a platform that can't set it in the background gets one foreground try;
    /// the secret is taken out of every message, and never goes to the screen stream. `applied` is true only where the driver saw the
    /// app take the value; "unproven" says that the bot has to look first.
    pub async fn secure_set_value(&self, target: &Value, value: &str, allow_foreground_fallback: bool, who: &Who, signal: Option<&Signal>) -> Result<Value> {
        let signal = self.signal(signal)?;
        if !self.enabled() {
            return Err(Error::new("Computer use is off on this computer. Turn it on in Settings › Bot access."));
        }
        let (Some(pid), Some(token)) = (target.whole("pid").filter(|pid| *pid >= 1), target.text("element_token").filter(|token| !js::trim(token).is_empty()))
        else {
            return Err(Error::new("Invalid native secure field target."));
        };
        if value.is_empty() {
            return Err(Error::new("Missing secure value."));
        }
        let window = target.has("window_id").then(|| js::string(target.at("window_id")));
        // A field with a limit keeps the beginning of a value, and a driver says what it reads back.
        let scrub = |text: &str| {
            let text = text.split(value).collect::<Vec<_>>().join("[REDACTED]");
            match text.to_ascii_lowercase().find("reads back").or_else(|| text.to_ascii_lowercase().find("read back")) {
                Some(at) => format!("{}reads back something else.", &text[..at]),
                None => text,
            }
        };
        let mismatch = |message: String| Error::coded("native_target_mismatch", scrub(&message));
        let verify = || async {
            let fresh = match self.inspect(pid, window.as_deref(), false, Some(&signal)).await {
                Ok(fresh) => fresh,
                Err(error) => {
                    let said = if error.message().is_empty() { "window check failed" } else { error.message() };
                    return Err(mismatch(format!("Refused native_fill: could not verify target window state ({said}). Nothing was filled.")));
                }
            };
            if fresh.data_pid != pid as f64 {
                return Err(mismatch(format!(
                    "Refused native_fill: window PID ({}) did not match approved PID ({pid}). Nothing was filled.",
                    js::number(fresh.data_pid)
                )));
            }
            if let (Some(given), Some(seen)) = (&window, &fresh.data_window_id)
                && given != seen
            {
                return Err(mismatch("Refused native_fill: window changed after approval. Nothing was filled.".into()));
            }
            let node = self.resolve_fresh_node(pid, token, &fresh, None).filter(|node| fresh.proves(node));
            let Some(node) = node else {
                return Err(mismatch(format!(
                    "Refused native_fill: element \"{token}\" no longer resolves to a secure/password field in the approved window. Nothing was filled."
                )));
            };
            Ok((fresh, node))
        };
        let set = |node: &Node, window: Option<Value>, value: &str, mode: &str| {
            let mut args = Map::new();
            args.insert("pid".into(), pid.into());
            if let Some(window) = window {
                args.insert("window_id".into(), window);
            }
            args.insert("element_token".into(), node.token.clone().into());
            args.insert("value".into(), value.into());
            args.insert("delivery_mode".into(), mode.into());
            Value::Object(args)
        };
        let safe = |error: Error| {
            let said = if error.message().is_empty() { "native_fill failed." } else { error.message() };
            match error.code() {
                Some(code) => Error::coded(code, scrub(said)),
                None => Error::new(scrub(said)),
            }
        };
        let window_value = |fresh: &Inspected| driver_window_id(window.clone().or_else(|| fresh.window_id.clone()).map(Value::String).as_ref());
        let (mut fresh, mut node) = verify().await?;
        let mut mode = "background";
        // A web page on a Mac isn't told of a value that is set: the text stands in the field, and the page goes on as if it were empty.
        // It hears of keys. The value itself is never sent as keys: they go to whatever has the focus when they arrive, and that can change
        // between two of them. So the value is set on the field itself with a letter more, and the one key that tells the page takes that
        // letter away again. The window isn't read in between: a token stands for the very field until the next read, so nothing else gets
        // the letter's place, and the letter doesn't stay when the page changes around the field.
        let mut typed = None;
        let is_count = |shown: usize, more: usize| [value.chars().count(), js::len(value)].iter().any(|count| shown == count + more);
        // A field drops line breaks, and a page may put back an old text: where either could pass for the letter that went, no page is told.
        if let Some(field) = fresh.secret(&node.token).filter(|field| field.web && !is_count(field.shown, 1) && !value.contains(['\r', '\n'])).cloned() {
            let (at, to) = (window_value(&fresh), node.clone());
            let sent = self.call("set_value", set(&to, at.clone(), &format!("{value}x"), mode), Some(&signal)).await.map_err(safe)?;
            let mut pressed = true;
            for key in ["end", "delete"] {
                let mut args = set(&to, at.clone(), "", mode);
                if let Some(args) = args.as_object_mut() {
                    args.shift_remove("value");
                    args.insert("key".into(), key.into());
                }
                pressed = pressed && self.call("press_key", args, Some(&signal)).await.is_ok();
            }
            if pressed {
                // A key takes a moment to arrive. Nothing is set again while it may still be on its way.
                let (mut told, mut there) = (0, None);
                for _ in 0..15 {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    signal.check()?;
                    let Ok(now) = self.inspect(pid, window.as_deref(), false, Some(&signal)).await else { continue };
                    let same = self.resolve_fresh_node(pid, token, &now, None).filter(|node| now.proves(node));
                    // What the page shows once it heard may have moved the field. That is no matter for a look at it.
                    let shown = same.as_ref().and_then(|node| now.secret(&node.token)).or_else(|| now.only_like(&field)).map(|field| field.shown);
                    told = if shown.is_some_and(|shown| is_count(shown, 0)) { told + 1 } else { 0 };
                    there = same.map(|node| (now, node));
                    if told == 2 {
                        break;
                    }
                }
                typed = match there {
                    _ if told == 2 => Some((sent.data, Taken::Yes)),
                    Some(now) => {
                        (fresh, node) = now;
                        None
                    }
                    // The page went on, or has something else there: that isn't written into.
                    None => Some((sent.data, Taken::Unproven)),
                };
            }
        }
        let first = match typed {
            Some((data, took)) => Ok((data, took)),
            None => self.call("set_value", set(&node, window_value(&fresh), value, mode), Some(&signal)).await.map(|reply| {
                let took = taken(&reply.data);
                (reply.data, took)
            }),
        };
        let (data, took) = match first {
            Ok(done) => done,
            Err(error) => {
                if !allow_foreground_fallback || !background_unsupported(error.message()) || self.driver.one_way("set_value") {
                    return Err(safe(error));
                }
                // Background set_value is unsupported on this platform or toolkit (X11 AT-SPI). Read the control again, then try the foreground.
                (fresh, node) = verify().await?;
                mode = "foreground";
                match self.call("set_value", set(&node, window_value(&fresh), value, mode), Some(&signal)).await {
                    Ok(reply) => {
                        let took = taken(&reply.data);
                        (reply.data, took)
                    }
                    Err(retry) => return Err(safe(retry)),
                }
            }
        };
        if took == Taken::No {
            return Err(Error::new(NOT_TAKEN));
        }
        // Never the value, never a picture, in what the screen stream shows.
        let mut marker = Map::new();
        marker.insert("botId".into(), who.bot_id.clone().map_or(Value::Null, Value::String));
        marker.insert("botName".into(), who.bot_name.clone().map_or(Value::Null, Value::String));
        marker.insert("action".into(), "secure_fill".into());
        let app = fresh.app.clone().unwrap_or_else(|| format!("PID {pid}"));
        let summary = if took == Taken::Yes {
            format!("Filled a secure field in {app} from the vault")
        } else {
            format!("Sent a value from the vault to a secure field in {app}")
        };
        marker.insert("summary".into(), summary.into());
        if let Some(app) = &fresh.app {
            marker.insert("app".into(), app.clone().into());
        }
        if let Some(title) = &fresh.window_title {
            marker.insert("windowTitle".into(), title.clone().into());
        }
        marker.insert("deliveryMode".into(), mode.into());
        marker.insert("pointerUntouched".into(), (mode == "background").into());
        self.emit(marker, None);
        let mut out = Map::new();
        if took == Taken::Yes {
            out.insert("applied".into(), true.into());
        } else {
            out.insert("applied".into(), "unproven".into());
            out.insert("message".into(), UNPROVEN.into());
        }
        out.insert("deliveryMode".into(), mode.into());
        if let Some(delivered) = data.at("effect").flag("delivered") {
            out.insert("effect".into(), json!({"delivered": delivered}));
        }
        Ok(Value::Object(out))
    }

    // ── status ──────────────────────────────────────────────────────────────────────────────────────

    /// The state of computer use on this computer, for Settings: the driver, the permissions, and what is limited.
    pub async fn status(&self) -> Value {
        let found = (self.resolve)();
        let bundled = found.is_some();
        let enabled = self.enabled();
        let mut out = Map::new();
        out.insert("enabled".into(), enabled.into());
        out.insert("bundled".into(), bundled.into());
        out.insert("binarySource".into(), found.as_ref().map_or(Value::Null, |found| found.source.into()));
        out.insert("version".into(), found.as_ref().and_then(|found| found.version.clone()).map_or(Value::Null, Value::String));
        out.insert("license".into(), CUA_DRIVER_LICENSE.into());
        out.insert("platform".into(), self.platform.clone().into());
        match self.platform.as_str() {
            "darwin" => {
                let (mut accessibility, mut recording, mut checked_with) = (false, false, "electron");
                // The bundled driver runs embedded in Botkins' process tree, so the system answers its permission checks with Botkins' own
                // grants. `cua-driver permissions status` is never asked: outside embedded mode it starts a standalone app with other grants.
                let screen = self.neighbours.screen.as_ref();
                let mut granted = screen.and_then(|screen| screen.granted());
                if granted.is_none()
                    && let Some(asked) = screen.and_then(|screen| screen.permissions())
                {
                    granted =
                        asked.await.ok().map(|said| Granted { accessibility: said.flag("accessibility"), screen_recording: said.flag("screenRecording") });
                }
                if let Some(granted) = granted {
                    accessibility = granted.accessibility.unwrap_or(false);
                    recording = granted.screen_recording.unwrap_or(false);
                } else if bundled && enabled && !json::truthy(&self.setting("realtimeComputerUse")) {
                    // No window (the terminal host): the embedded driver is asked, read-only and with no prompt.
                    if let Ok(reply) = self.driver.call_tool("check_permissions", json!({"prompt": false}), None).await {
                        if let Some(yes) = reply.data.flag("accessibility") {
                            accessibility = yes;
                        }
                        if let Some(yes) = reply.data.flag("screen_recording") {
                            recording = yes;
                        }
                        checked_with = "cua-driver";
                    }
                }
                out.insert("supported".into(), true.into());
                out.insert("session".into(), "macos".into());
                out.insert("ready".into(), (bundled && accessibility && recording).into());
                out.insert("checkedWith".into(), checked_with.into());
                out.insert("permissions".into(), json!({"accessibility": accessibility, "screenRecording": recording}));
                out.insert("notes".into(), json!(["Botkins uses Accessibility to read app UI elements and send background clicks/keys, and Screen Recording to observe windows and stream live views to your phone."]));
            }
            "linux" => {
                let var = |name: &str| {
                    match &self.env {
                        Some(env) => env.get(name).cloned(),
                        None => std::env::var(name).ok(),
                    }
                    .filter(|value| !value.is_empty())
                };
                let session = var("XDG_SESSION_TYPE")
                    .or_else(|| var("WAYLAND_DISPLAY").map(|_| "wayland".to_owned()))
                    .or_else(|| var("DISPLAY").map(|_| "x11".to_owned()))
                    .unwrap_or_else(|| "headless".to_owned())
                    .to_lowercase();
                let (wayland, headless) = (session == "wayland", session == "headless");
                out.insert("supported".into(), (!headless).into());
                out.insert("session".into(), session.into());
                out.insert("limited".into(), (wayland || headless).into());
                out.insert("ready".into(), (bundled && !headless).into());
                out.insert("permissions".into(), json!({"accessibility": !headless, "screenRecording": !headless}));
                let note = if wayland {
                    "Wayland session detected: compositor isolation limits background input and window inspection for native Wayland apps. XWayland apps work best; use browser tools or node commands when available."
                } else if headless {
                    "No graphical display (DISPLAY / WAYLAND_DISPLAY) was detected in this session."
                } else {
                    "X11 session detected: native desktop observation and input run directly inside your active display."
                };
                out.insert("notes".into(), json!([note]));
            }
            "win32" => {
                out.insert("supported".into(), true.into());
                out.insert("session".into(), "windows".into());
                out.insert("ready".into(), bundled.into());
                out.insert("permissions".into(), json!({"accessibility": true, "screenRecording": true}));
                out.insert("notes".into(), json!(["Windows UI Automation works inside your signed-in desktop session. Administrator (UAC-elevated) windows cannot be controlled from a standard-privilege session."]));
            }
            other => {
                out.insert("supported".into(), false.into());
                out.insert("session".into(), other.into());
                out.insert("ready".into(), false.into());
                out.insert("permissions".into(), json!({"accessibility": false, "screenRecording": false}));
                out.insert("notes".into(), json!(["Native computer use is not supported on this operating system."]));
            }
        }
        Value::Object(out)
    }

    /// Asks the system for a permission (macOS only), then reads the state again.
    pub async fn request_permission(&self, kind: &Value) -> Result<Value> {
        let Some(kind) = kind.as_str().filter(|kind| *kind == "accessibility" || *kind == "screenRecording") else {
            return Err(Error::new("Permission kind must be \"accessibility\" or \"screenRecording\"."));
        };
        if self.platform != "darwin" {
            return Ok(self.status().await);
        }
        if let Some(asked) = self.neighbours.screen.as_ref().and_then(|screen| screen.request(kind)) {
            let _ = asked.await;
        }
        // A running process keeps the grants it started with. The driver stops, so the next call starts one under the new grants.
        self.driver.stop();
        Ok(self.status().await)
    }

    /// Ends everything: the task, the gate, the driver. The host is stopping.
    pub fn close(&self) {
        self.sessions.cancel();
        self.inner.lock().generation.stop();
        self.driver.close();
        self.forget();
    }
}

/// What the tool answers: the data, and the picture only when it was asked for.
fn shown(data: Value, image: Option<Image>, include_screenshot: bool) -> Value {
    if !include_screenshot {
        return strip_image_fields(&data);
    }
    let mut out = data.as_object().cloned().unwrap_or_default();
    if let Some(image) = image.filter(|_| !json::truthy(data.at("screenshot_base64"))) {
        out.insert("screenshot".into(), json!({"mimeType": image.mime_type, "data": image.data}));
    }
    Value::Object(out)
}

fn not_sent(error: Error) -> Error {
    Error::new(format!("{}{NOT_SENT}", error.message()))
}

/// Whether the straight line from `from` to `to` touches the rectangle `[left, top, width, height]`.
fn crosses(from: (f64, f64), to: (f64, f64), [left, top, width, height]: [f64; 4]) -> bool {
    // The part of the line, from 0 to 1, that is inside each pair of edges.
    let (mut enter, mut leave) = (0.0_f64, 1.0_f64);
    for (start, delta, low, high) in [(from.0, to.0 - from.0, left, left + width), (from.1, to.1 - from.1, top, top + height)] {
        if delta == 0.0 {
            if start < low || start > high {
                return false;
            }
            continue;
        }
        let (a, b) = ((low - start) / delta, (high - start) / delta);
        enter = enter.max(a.min(b));
        leave = leave.min(a.max(b));
    }
    enter <= leave
}

fn image_to_frame(image: &Image) -> Option<Frame> {
    image_to_jpeg(image).map(|jpeg| Frame { jpeg, width: image.width.clone(), height: image.height.clone() })
}

/// Whether the driver said background delivery isn't possible here.
fn background_unsupported(message: &str) -> bool {
    use std::sync::LazyLock;
    const S: &str = r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
    const DOT: &str = r"[^\n\r\x{2028}\x{2029}]";
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(
            r"background[{S}]+delivery{DOT}*not[{S}]+supported|background{DOT}*not[{S}]+supported|requires?[{S}]+foreground|delivery_mode{DOT}*foreground"
        ))
        .expect("a fixed pattern")
    });
    PATTERN.is_match(&message.to_ascii_lowercase())
}
