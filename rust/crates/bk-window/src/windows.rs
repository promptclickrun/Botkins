//! The window of the app, from the workspace's side: what it shows, what it asks, and which
//! computer each ask goes to. It follows `desktop/desktop/main.mjs` (`appSnapshot`, `push`, the
//! `ipcMain.handle` body, the `botkins-app://` pages) and `window-push.mjs`.
//!
//! [`Windows::run`] sends the state while a shell is attached and a window is visible, as patches on
//! what the shell holds (see [`crate::push`]); it makes nothing while no window is visible, and
//! nothing while nothing changed.

use std::{
    path::PathBuf,
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, Map, Result, Value, json, time::now_ms};
use bk_core::{Call, Caller, Following, Host, Registry, Workspace};
use bk_fleet::{
    LOCAL_HOST_ID, RemoteEntry, active_settings_host_id, compose_unified_desktop_state, host_call::Answer, parse_scoped_id, rescope_result, settings_view_for,
};
use bk_proto::shell::{BASE_GONE, Facts, Page, Patch, Seen};
use bk_state::{Docs, State};
use parking_lot::Mutex;
use tokio::sync::{Notify, watch};
use tokio_util::sync::CancellationToken;

use crate::{
    around::Parts,
    build::{Ctx, Local, remote_of},
    call::{Router, arg},
    fleet::Hosts,
    handlers,
    held::Held,
    push::{Pusher, Step},
    seams::{Fleet, Local as LocalCalls},
    unify::Unify,
};

/// The least time between two states sent to the shell.
const SPACING: Duration = Duration::from_millis(35);
/// The same while only a dock at rest is visible.
const RESTING: Duration = Duration::from_secs(2);

/// What the shell takes from the workspace.
#[async_trait]
pub trait Sink: Send + Sync {
    /// A change of the state. Answered when the shell has taken it; refused with [`BASE_GONE`] when it holds nothing to build on.
    async fn state(&self, patch: Patch) -> Result<()>;
    /// The page's own `changed-hot` message, which builds on the state sent last.
    async fn hot(&self, message: Value);
    /// What the shell needs to know for its own part. They are on the connection when this returns: the answer of a call
    /// that changed them goes after them.
    async fn facts(&self, facts: Facts);
}

/// Which computer the window shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Local,
    Using,
    Unified,
}

/// What a call or a file says when the computer it was meant for is no longer the one shown (main.mjs).
const COMPUTER_CHANGED: &str = "The paired computer changed.";
/// What a file says when it is not the one that was read so far (artifact-download.mjs).
const FILE_CHANGED: &str = "The file changed. Try again.";

/// This window's own choice of Admin mode, kept in `window.json` and off at first.
struct Admin {
    file: PathBuf,
    on: bool,
}

impl Admin {
    fn open(file: PathBuf) -> Self {
        let on = std::fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).is_some_and(|stored| stored.yes("adminMode"));
        Self { file, on }
    }

    fn set(&mut self, on: bool) -> Result<bool> {
        use std::io::Write as _;
        self.on = on;
        if let Some(folder) = self.file.parent() {
            std::fs::create_dir_all(folder)?;
        }
        let temporary = self.file.with_extension("json.tmp");
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&temporary)?;
        file.write_all(format!("{}\n", json!({ "adminMode": on })).as_bytes())?;
        drop(file);
        std::fs::rename(&temporary, &self.file)?;
        Ok(on)
    }
}

struct Core {
    local: Local,
    local_held: Held,
    other_held: Held,
    unify: Unify,
    pusher: Pusher,
    following: Following,
    mode: Mode,
    /// Whether `local` follows the workspace now (it doesn't while another computer is in use).
    local_live: bool,
    other_dirty: bool,
    signal: watch::Receiver<u64>,
    other_for: Option<(u64, u64)>,
    spaces_version: u64,
    /// The shell took none of the last states.
    untaken: bool,
}

impl Core {
    /// The state that is held, as a whole.
    fn whole(&mut self) -> Patch {
        self.pusher.whole(if self.mode == Mode::Local { &self.local_held } else { &self.other_held })
    }

    /// Lets go of all that is held: the next look makes it from nothing.
    fn forget(&mut self) {
        self.local_live = false;
        self.other_held = Held::default();
        self.other_dirty = true;
        self.other_for = None;
        self.spaces_version = 0;
    }
}

/// The window of the app.
pub struct Windows {
    pub(crate) ws: Arc<Workspace>,
    pub(crate) router: Arc<Router>,
    pub(crate) parts: Parts,
    pub(crate) host: Arc<dyn Host>,
    pub(crate) hosts: Arc<dyn Fleet>,
    core: tokio::sync::Mutex<Core>,
    seen: watch::Sender<Seen>,
    nudge: Notify,
    admin: Mutex<Admin>,
    sink: Mutex<Option<Arc<dyn Sink>>>,
    /// How many shells came so far. The last one has the window.
    shells: AtomicU64,
    /// Held while they go out, so that who waits for them knows they are on their way.
    sent_facts: tokio::sync::Mutex<Option<Facts>>,
    spaces: Mutex<Value>,
}

/// A shell that has the window. When it goes, in whatever way, nobody sees the window any more.
struct Attached<'a> {
    windows: &'a Windows,
    number: u64,
}

impl Drop for Attached<'_> {
    fn drop(&mut self) {
        let mut held = self.windows.sink.lock();
        if self.windows.shells.load(Ordering::Acquire) == self.number {
            *held = None;
        }
        drop(held);
        self.windows.ws.store().look_again();
    }
}

/// This computer, for the router: its calls go to the workspace as the person at the window.
struct ThisComputer {
    ws: Arc<Workspace>,
    windows: std::sync::OnceLock<Weak<Windows>>,
    around: Arc<dyn crate::around::Around>,
    host: Arc<dyn Host>,
}

#[async_trait]
impl LocalCalls for ThisComputer {
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Answer> {
        // The window's own Admin mode (main.mjs). The workspace's call of this name is a paired device's, for itself,
        // so this one is not registered beside it.
        if name == "link.team.setAdminMode" {
            let windows = self.windows.get().and_then(Weak::upgrade).ok_or_else(|| Error::new("The window is gone."))?;
            if !self.around.has_admin_mode() {
                return Err(Error::new("Admin mode needs a newer phone link than this copy of Botkins has."));
            }
            return Ok(Answer::Value(Value::Bool(windows.set_admin_mode(arg(&args, 0).as_bool() == Some(true))?)));
        }
        let args = bk_methods::device_call::as_person(name, &args)?;
        let call = Call { ws: self.ws.clone(), method: name.into(), args: bk_core::Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
        Ok(Answer::Value(self.ws.call(call).await?))
    }

    fn spaces(&self) -> Value {
        self.windows.get().and_then(Weak::upgrade).map_or(Value::Null, |windows| windows.spaces.lock().clone())
    }

    fn settings(&self) -> Value {
        self.ws.read().settings().clone()
    }

    fn server_id(&self) -> Option<String> {
        self.around.server_id()
    }

    fn peer_to_peer(&self, on: bool) {
        self.host.peer_to_peer(on);
    }

    fn tell(&self, channel: &str, value: Value) {
        self.host.window_send(channel, value);
    }
}

/// Gives the window to the workspace: its calls are registered, and it is made ready to be shown.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, parts: Parts) -> Result<Arc<Windows>> {
    let host = ws.host.clone();
    let hosts: Arc<dyn Fleet> = Arc::new(Hosts(parts.fleet.clone()));
    let this = Arc::new(ThisComputer { ws: ws.clone(), windows: std::sync::OnceLock::new(), around: parts.around.clone(), host: host.clone() });
    let router = Router::new(hosts.clone(), this.clone(), host.clone())?;
    let (seen, _) = watch::channel(Seen::default());
    let core = Core {
        local: Local::new(),
        local_held: Held::default(),
        other_held: Held::default(),
        unify: Unify::default(),
        // By the clock, so that they are higher than those of any workspace before it.
        pusher: Pusher::after(u64::try_from(now_ms()).unwrap_or(0)),
        following: ws.notices.follow(),
        mode: Mode::Local,
        local_live: true,
        other_dirty: true,
        signal: parts.signal.watch(),
        other_for: None,
        spaces_version: 0,
        untaken: false,
    };
    let windows = Arc::new(Windows {
        ws: ws.clone(),
        router,
        parts,
        host,
        hosts,
        core: tokio::sync::Mutex::new(core),
        seen,
        nudge: Notify::new(),
        admin: Mutex::new(Admin::open(ws.dir().join("window.json"))),
        sink: Mutex::new(None),
        shells: AtomicU64::new(0),
        sent_facts: tokio::sync::Mutex::new(None),
        spaces: Mutex::new(Value::Null),
    });
    let _ = this.windows.set(Arc::downgrade(&windows));
    // A call in another computer's chat has its microphone here, so the person's "Don't allow" here ends it too.
    let calls = Arc::downgrade(&windows);
    ws.events.on(move |ws, event| {
        if let bk_core::Event::Told { name: "settings", .. } = event
            && ws.require_ai_sharing().is_err()
            && let Some(windows) = calls.upgrade()
        {
            windows.router.live.end_all(bk_core::ai_sharing::AI_OFF_HERE);
        }
    });
    handlers::register(registry, Arc::downgrade(&windows));
    Ok(windows)
}

impl Windows {
    /// One call of a page, to the computer it was meant for. `from` is the window it came from.
    pub async fn call(&self, from: &str, name: &str, args: Vec<Value>, cancel: &CancellationToken) -> Result<Answer> {
        let answer = self.router.call(from, name, args, cancel).await;
        // The shell applies its shortcuts from the facts when this answer comes, so they go first.
        if name == "setPreferences" {
            let sink = self.sink.lock().clone();
            if let Some(sink) = sink {
                self.send_facts(&sink).await;
            }
        }
        answer
    }

    /// How the windows stand now.
    pub fn seen(&self, seen: Seen) {
        let focus_changed = self.seen.send_if_modified(|held| {
            let changed = *held != seen;
            let focus = held.focused != seen.focused;
            *held = seen;
            changed && focus
        });
        self.nudge.notify_one();
        // A screen that nobody can see is not watched, and neither is a chat.
        if !seen.visible || seen.resting {
            self.parts.fleet.stop_screen();
            self.ws.store().look_again();
        }
        if focus_changed {
            self.tell_watching();
        }
    }

    /// The chat the page says it shows.
    pub fn viewing(&self) -> Option<String> {
        self.router.viewing()
    }

    /// Only a connected, visible desktop can keep a local transcript warm.
    pub fn visible_chat(&self) -> Option<String> {
        let looks = {
            let seen = self.seen.borrow();
            seen.visible && !seen.resting
        };
        if looks && self.sink.lock().is_some() { self.viewing() } else { None }
    }

    /// What the shell needs to know for its own part.
    pub fn facts(&self) -> Facts {
        // The computers are asked while the state is free: they are held for as long as taking in what one of them sent
        // takes, and who waited for them with the state would keep every change waiting that long.
        let selection = json!(self.hosts.selection());
        let state = self.ws.read();
        let settings = state.settings();
        Facts {
            version: self.ws.version().to_owned(),
            appearance: settings.at("appearance").clone(),
            background: settings.at("background").clone(),
            quick_chat: settings.at("quickChat").clone(),
            hold_dictate: settings.at("holdDictate").clone(),
            dock: settings.at("dock").clone(),
            busy: has_work(&self.ws, &state),
            selection,
        }
    }

    /// Tells that the window's view changed from the outside (a choice made in a call).
    pub(crate) fn push(&self) {
        self.nudge.notify_one();
    }

    pub(crate) fn admin_mode(&self) -> bool {
        self.admin.lock().on
    }

    pub(crate) fn set_admin_mode(&self, on: bool) -> Result<bool> {
        let now = self.admin.lock().set(on)?;
        self.push();
        Ok(now)
    }

    /// Tells the other computer(s) in use whether this window is in front, and with which chat, so that they don't ping
    /// a phone for a reply the person is reading here.
    pub(crate) fn tell_watching(&self) {
        let front = self.seen.borrow().focused;
        let viewing = self.router.viewing();
        let fleet = self.parts.fleet.clone();
        if fleet.is_unified() {
            fleet.presence_unified(front, viewing.as_deref());
        } else if fleet.in_use().ok().flatten().is_some() {
            let args = vec![Value::Bool(front), viewing.map_or(Value::Null, Value::String)];
            tokio::spawn(async move {
                let _ = fleet.call("link.push.presence", args).await;
            });
        }
    }

    /// Follows the chat that is on screen on the computers in use.
    pub(crate) fn watch_viewing(&self) {
        let chats: Vec<Value> = self.router.viewing().into_iter().map(Value::String).collect();
        if self.parts.fleet.is_unified() {
            self.parts.fleet.watch_unified(&chats);
        } else if self.parts.fleet.in_use().ok().flatten().is_some() {
            self.parts.fleet.watch(&chats);
        }
    }

    /// Sends the state while a shell is attached. Ends with the workspace.
    pub async fn run(self: &Arc<Self>, sink: Arc<dyn Sink>) {
        let _attached = self.attach(sink.clone());
        *self.sent_facts.lock().await = None;
        let mut changes = self.ws.notices.changes();
        let mut signal = self.parts.signal.watch();
        let mut seen = self.seen.subscribe();
        let closing = self.ws.closing().clone();
        loop {
            self.send_facts(&sink).await;
            self.flush(&sink).await;
            let last = tokio::time::Instant::now();
            tokio::select! {
                () = closing.cancelled() => break,
                result = changes.changed() => if result.is_err() { break },
                _ = signal.changed() => {},
                result = seen.changed() => if result.is_err() { break },
                () = self.nudge.notified() => {},
            }
            // What changes in the meantime goes together with it.
            tokio::time::sleep_until(last + SPACING).await;
            while self.seen.borrow().resting && last.elapsed() < RESTING {
                tokio::select! {
                    () = closing.cancelled() => return,
                    () = tokio::time::sleep_until(last + RESTING) => {},
                    // It opened, or a window came: they hear it at once.
                    () = self.nudge.notified() => {},
                }
            }
        }
    }

    fn attach(&self, sink: Arc<dyn Sink>) -> Attached<'_> {
        let mut held = self.sink.lock();
        let number = self.shells.fetch_add(1, Ordering::AcqRel) + 1;
        *held = Some(sink);
        Attached { windows: self, number }
    }

    async fn send_facts(&self, sink: &Arc<dyn Sink>) {
        let mut sent = self.sent_facts.lock().await;
        let facts = self.facts();
        if sent.as_ref() != Some(&facts) {
            sink.facts(facts.clone()).await;
            *sent = Some(facts);
        }
    }

    /// The state again, whether something changed or not: a page begins. Gives the number it was sent as.
    pub async fn whole(&self) -> Result<u64> {
        // The page that begins has no screen open, whatever the one before it had.
        self.parts.fleet.stop_screen();
        let Some(sink) = self.sink.lock().clone() else { return Err(Error::new("No window is attached.")) };
        // The page's later calls name the computer shown by what the facts say of it.
        self.send_facts(&sink).await;
        let mut core = self.core.lock().await;
        self.refresh(&mut core);
        let patch = core.whole();
        self.deliver(&mut core, &sink, Step::State(patch)).await
    }

    /// Makes what changed and sends it.
    async fn flush(&self, sink: &Arc<dyn Sink>) {
        let mut core = self.core.lock().await;
        if !self.seen.borrow().visible {
            // Nothing is made while no window is visible: the shell forgets what it holds.
            core.pusher.forget();
            return;
        }
        self.refresh(&mut core);
        let step = {
            let Core { pusher, local_held, other_held, mode, .. } = &mut *core;
            pusher.step(if *mode == Mode::Local { local_held } else { other_held }, true)
        };
        let _ = self.deliver(&mut core, sink, step).await;
    }

    /// Sends a step. A change that the shell refuses is sent as the whole state instead. A whole one that it refuses is made
    /// again from nothing, once: what is held here was wrong. After that it is not sent again before something changes. Gives
    /// the number of the state sent.
    async fn deliver(&self, core: &mut Core, sink: &Arc<dyn Sink>, step: Step) -> Result<u64> {
        let mut patch = match step {
            Step::Nothing => return Ok(0),
            Step::Hot(message) => {
                sink.hot(message).await;
                return Ok(0);
            }
            Step::State(patch) => patch,
        };
        let mut anew = false;
        loop {
            let (seq, whole) = (patch.seq, patch.base == 0);
            let error = match sink.state(patch).await {
                Ok(()) => {
                    core.untaken = false;
                    return Ok(seq);
                }
                Err(error) => error,
            };
            core.pusher.refused();
            if error.code() != Some(BASE_GONE) || anew {
                // Said once, not with every word of a reply.
                if !std::mem::replace(&mut core.untaken, true) {
                    tracing::warn!("The window's state was not taken: {error}");
                }
                return Err(error);
            }
            if whole {
                tracing::warn!("The window's whole state was refused, so it is made again: {error}");
                anew = true;
                core.forget();
                self.refresh(core);
            }
            patch = core.whole();
        }
    }

    /// Brings the state held up to date with the workspace and the other computers.
    fn refresh(&self, core: &mut Core) {
        let using = self.hosts.in_use();
        let mode = if self.hosts.is_unified() {
            Mode::Unified
        } else if using.is_some() {
            Mode::Using
        } else {
            Mode::Local
        };
        if mode != core.mode {
            core.mode = mode;
            core.pusher.forget();
            core.unify = Unify::default();
            core.other_dirty = true;
            core.other_for = None;
        }
        let marks = self.ws.notices.take_all(&mut core.following);
        let signal = *core.signal.borrow_and_update();
        let admin = self.admin_mode();
        let ctx =
            Ctx { ws: &self.ws, engine: &self.parts.engine, around: &*self.parts.around, fleet: &*self.hosts, admin, signal, window: Some(self.viewing()) };
        if mode == Mode::Using {
            core.local_live = false;
            let key = (signal, core.other_held.clock());
            if core.other_dirty || marks.has("settings") || marks.has("profile") || core.other_for.is_none_or(|(held, _)| held != signal) {
                let own = self.ws.read().settings().clone();
                let mut value = self.hosts.snapshot(&own);
                let hosts = self.hosts.hosts();
                if let Value::Object(fields) = &mut value {
                    fields.insert("phones".into(), json!({ "revision": self.parts.around.phones_revision() }));
                    let mut remote = remote_of(&ctx, hosts.clone());
                    remote["using"] = using.clone().unwrap_or(Value::Null);
                    fields.insert("remote".into(), remote);
                    if let Some(profile) = self.parts.around.profile(self.existing(&hosts)) {
                        fields.insert("profile".into(), profile);
                    }
                }
                core.other_held.take(&value);
                core.other_dirty = false;
            }
            core.other_for = Some((key.0, 0));
        } else {
            if !core.local_live {
                core.local.reset();
                core.local_held = Held::default();
                core.unify = Unify::default();
                core.local_live = true;
            }
            let before = core.local_held.clock();
            let Core { local, local_held, .. } = core;
            local.update(&ctx, local_held, &marks);
            // Picking another computer for Settings changes neither workspace.
            // Publish that choice even when both clocks are still, so the page
            // dismisses any confirmation which belonged to the previous computer.
            if mode == Mode::Unified
                && (core.other_dirty
                    || marks.has("profile")
                    || core.local_held.clock() != before
                    || core.other_for.is_none_or(|(held, _)| held != signal)
                    || core.other_held.field("remote").and_then(|field| field.value.text("settingsHost")) != Some(self.router.settings_host().as_str()))
            {
                self.unify(&ctx, core);
                core.other_dirty = false;
                core.other_for = Some((signal, 0));
            }
        }
        let held = if core.mode == Mode::Local { &core.local_held } else { &core.other_held };
        if let Some(entry) = held.field("spaces").filter(|entry| entry.version != core.spaces_version) {
            *self.spaces.lock() = (*entry.value).clone();
            core.spaces_version = entry.version;
        }
    }

    fn existing(&self, hosts: &[Value]) -> bool {
        let state = self.ws.read();
        !state.bots().is_empty() || !state.chats().is_empty() || state.key("nodeHost").yes("enabled") || !hosts.is_empty()
    }

    /// Brings the state of all the included computers up to date.
    fn unify(&self, ctx: &Ctx<'_>, core: &mut Core) {
        let own = ctx.ws.read().settings().clone();
        let chosen = self.router.settings_host();
        let mut shown = None;
        self.hosts.look_at_pooled(&mut |remotes| {
            let rows: Vec<Value> = remotes.iter().map(|remote| json!({ "host": { "id": remote.id } })).collect();
            let host = active_settings_host_id(Some(&chosen), &rows);
            let view = remotes.iter().find(|remote| remote.id == host).and_then(|remote| {
                let snapshot = remote.snapshot(&["settings", "team", "meta", "mcp", "plugins", "skills", "revs", "phones", "proactive"], &own);
                settings_view_for(&host, &[json!({ "host": remote.full_row(), "snapshot": snapshot })])
            });
            shown = Some((host, view));
        });
        let Some((settings_host, view)) = shown else {
            let value = self.unified(ctx, core.local_held.to_value());
            core.other_held.take(&value);
            return;
        };
        // Asked for between two looks: while the computers are looked at, nothing else can ask for them.
        let count = |name: &str| core.local_held.value(name).as_array().map_or(0, Vec::len);
        let revision = core.local_held.value("providers").at("revision").as_i64().unwrap_or(0);
        let mut mine = self.of_all(ctx, (count("bots"), count("requests"), revision), settings_host, view);
        let name = ctx.around.local_name();
        let Core { unify, local_held, other_held, .. } = core;
        self.hosts.look_at_pooled(&mut |remotes| unify.update(other_held, local_held, &name, &own, remotes, std::mem::take(&mut mine)));
        #[cfg(debug_assertions)]
        if std::env::var_os("BOTKINS_CHECK_VIEW").is_some() {
            self.check(ctx, core);
        }
    }

    /// Says where the pieces differ from the whole made from nothing (a debug build, when it is asked to).
    #[cfg(debug_assertions)]
    fn check(&self, ctx: &Ctx<'_>, core: &Core) {
        fn differ(here: &Value, whole: &Value, path: &str, found: &mut Vec<String>) {
            match (here, whole) {
                (Value::Object(a), Value::Object(b)) => {
                    for key in a.keys().chain(b.keys().filter(|key| !a.contains_key(*key))) {
                        differ(a.get(key).unwrap_or(&Value::Null), b.get(key).unwrap_or(&Value::Null), &format!("{path}.{key}"), found);
                    }
                }
                (Value::Array(a), Value::Array(b)) if a.len() == b.len() => a.iter().zip(b).for_each(|(a, b)| differ(a, b, &format!("{path}[]"), found)),
                _ if here == whole => {}
                _ => found.push(path.to_owned()),
            }
        }
        let mut found = Vec::new();
        differ(&core.other_held.to_value(), &self.unified(ctx, core.local_held.to_value()), "", &mut found);
        found.dedup();
        if !found.is_empty() {
            tracing::error!("the merged view differs from the whole at {}", found.iter().take(8).cloned().collect::<Vec<_>>().join(", "));
        }
    }

    /// All the included computers as one state (`appSnapshot` with `unified`), made from nothing.
    fn unified(&self, ctx: &Ctx<'_>, local: Value) -> Value {
        let own = ctx.ws.read().settings().clone();
        let entries = self.hosts.unified_entries(&own);
        let name = ctx.around.local_name();
        let remotes: Vec<RemoteEntry> = entries.iter().map(|(host, snapshot)| RemoteEntry { host: host.clone(), snapshot: snapshot.clone() }).collect();
        let mut value = compose_unified_desktop_state(&local, &name, &remotes);
        // The rows of the view carry the computer as `host.id`.
        let rows: Vec<Value> = entries.into_iter().map(|(host, snapshot)| json!({ "host": host, "snapshot": snapshot })).collect();
        let settings_host = active_settings_host_id(Some(&self.router.settings_host()), &rows);
        let view = settings_view_for(&settings_host, &rows);
        let counts = (local.list("bots").len(), local.list("requests").len(), local.at("providers").at("revision").as_i64().unwrap_or(0));
        if let Value::Object(fields) = &mut value {
            for (field, held) in self.of_all(ctx, counts, settings_host, view) {
                fields.insert(field.into(), held);
            }
        }
        value
    }

    /// What this computer's window says of all of them: `team`, `phones`, `remote` and `profile`. `counts` are this
    /// computer's bots, requests and the revision of its providers.
    fn of_all(&self, ctx: &Ctx<'_>, counts: (usize, usize, i64), settings_host: String, view: Option<Value>) -> Vec<(&'static str, Value)> {
        self.router.set_settings_host(&settings_host);
        let name = ctx.around.local_name();
        let hosts = self.hosts.hosts();
        let mut unified_hosts = vec![json!({
            "id": LOCAL_HOST_ID,
            "name": name,
            "state": "online",
            "local": true,
            "bots": counts.0,
            "requests": counts.1,
            "providersRevision": counts.2,
        })];
        unified_hosts.extend(self.hosts.unified_status());
        let mut remote = Map::new();
        remote.insert("using".into(), Value::Null);
        remote.insert("unified".into(), true.into());
        remote.insert("unifiedEnabled".into(), true.into());
        remote.insert("localName".into(), name.into());
        if let Some(server) = ctx.around.server_id().filter(|id| !id.is_empty()) {
            remote.insert("localServerId".into(), server.into());
        }
        remote.insert("settingsHost".into(), settings_host.into());
        if let Some(view) = view {
            remote.insert("settingsView".into(), view);
        }
        remote.insert("unifiedHosts".into(), unified_hosts.into());
        remote.insert("hosts".into(), hosts.clone().into());
        remote.insert("selection".into(), json!(self.hosts.selection()));
        let mut fields = vec![("phones", json!({ "revision": ctx.around.phones_revision() })), ("remote", Value::Object(remote))];
        fields.extend(ctx.around.team().map(|team| ("team", team)));
        fields.extend(ctx.around.profile(self.existing(&hosts)).map(|profile| ("profile", profile)));
        fields
    }

    /// This computer's whole state as `runtime.handlers.snapshot` gives it: as an owner with Admin mode on sees it, the
    /// requests of an outside agent marked. It is made from nothing each time: its callers are the terminal host's status
    /// and its command line, not a window.
    pub(crate) fn snapshot(&self) -> Value {
        let mut local = Local::new();
        let mut held = Held::default();
        let marks = bk_core::Marks::default();
        let ctx = Ctx { ws: &self.ws, engine: &self.parts.engine, around: &*self.parts.around, fleet: &*self.hosts, admin: true, signal: 0, window: None };
        local.update(&ctx, &mut held, &marks);
        for name in ["adminMode", "remote", "profile", "typing"] {
            held.drop_field(name);
        }
        // Who was named lately is told to the phones. The window doesn't show it, but who asks for all of it has it.
        if let Some(field) = self.ws.registry().shown().iter().find(|field| field.name == "mentions") {
            held.put("mentions", (field.make)(&self.ws, &self.ws.read()));
        }
        match self.parts.around.spaces(None) {
            Some(spaces) => {
                held.put("spaces", spaces);
            }
            None => {
                held.drop_field("spaces");
            }
        }
        let mut state = held.to_value();
        if let Some(requests) = state.get("requests").and_then(Value::as_array).filter(|requests| !requests.is_empty()).cloned() {
            let marked: Vec<Value> = requests
                .into_iter()
                .map(|mut request| {
                    if self.parts.around.external(&self.ws, &request)
                        && let Value::Object(fields) = &mut request
                    {
                        fields.insert("external".into(), true.into());
                    }
                    request
                })
                .collect();
            state["requests"] = Value::Array(marked);
        }
        state
    }

    // ── the pages of the window ──────────────────────────────────────────────────────────────────

    /// The page of a custom view (`botkins-app://frame-<id>/`), of whichever computer it is on.
    pub async fn frame(&self, id: &str) -> Result<Page> {
        let page = |html: String| Page { html, csp: bk_cards::frames::FRAME_CSP.to_owned() };
        let fleet = &self.parts.fleet;
        if fleet.in_use().ok().flatten().is_some() {
            let selection = fleet.selection();
            let answer = fleet.call("link.frame.page", vec![id.into()]).await?.into_json();
            if fleet.selection() != selection {
                return Err(Error::new(COMPUTER_CHANGED));
            }
            return Ok(page(self.parts.pages.guarded_frame(answer.text("html").unwrap_or_default(), answer.at("data"))));
        }
        match self.parts.pages.frame(&self.ws, id) {
            Ok(html) => Ok(page(html)),
            Err(error) if !fleet.is_unified() => Err(error),
            Err(_) => {
                for host in self.hosts.online_hosts() {
                    if let Ok(answer) = fleet.call_host(&host, "link.frame.page", vec![id.into()]).await {
                        let answer = answer.into_json();
                        return Ok(page(self.parts.pages.guarded_frame(answer.text("html").unwrap_or_default(), answer.at("data"))));
                    }
                }
                Err(Error::new("Not found"))
            }
        }
    }

    /// The page of an MCP App's view, with the rules it is shown under.
    pub fn view(&self, id: &str) -> Result<Page> {
        self.parts.pages.view(&self.ws, id)
    }

    /// Whether that view may reach this address.
    pub fn reaches(&self, id: &str, url: &str) -> bool {
        self.parts.pages.reaches(&self.ws, id, url)
    }

    /// What a file is, for a window that plays, copies or shares it: `{ name, mime, size, version }`, and `path` when it
    /// is on this computer. With `path` it is a file of this computer by its name. `selection` is the computer the page
    /// showed when it asked ([`Facts::selection`]).
    pub async fn file(&self, id: &str, path: Option<&str>, selection: &Value) -> Result<Value> {
        let selection = self.selected(selection)?;
        if let Some(path) = path {
            if self.hosts.in_use().is_some() {
                return Err(Error::new("Choose an artifact on the paired computer."));
            }
            return self.parts.pages.file(&self.ws, id, Some(path));
        }
        match self.file_source(id) {
            (None, raw) => match self.parts.pages.file(&self.ws, &raw, None) {
                Err(error) if self.hosts.is_unified() => {
                    // An id from before the computers were shown as one: whichever has it.
                    let found = self.find_remote(&raw).await;
                    self.still_shown(selection)?;
                    found.map(|(_, read)| about_file(&read)).ok_or(error)
                }
                found => found,
            },
            (Some(host), raw) => {
                let read = self.read_remote(&host, &raw, 0, 1).await;
                self.still_shown(selection)?;
                Ok(about_file(&read?))
            }
        }
    }

    /// A piece of a file, as its bytes. Refused when the file changed since `version`, or when the computer it is on is
    /// not the one that was shown (`selection`).
    pub async fn file_part(&self, id: &str, path: Option<&str>, version: &Value, offset: u64, length: u64, selection: &Value) -> Result<Vec<u8>> {
        let selection = self.selected(selection)?;
        if path.is_some() {
            if self.hosts.in_use().is_some() {
                return Err(Error::new("Choose an artifact on the paired computer."));
            }
            return self.parts.pages.file_part(&self.ws, id, path, version, offset, length);
        }
        let read = match self.file_source(id) {
            (None, raw) => match self.parts.pages.file_part(&self.ws, &raw, None, version, offset, length) {
                Err(error) if self.hosts.is_unified() => {
                    let Some((host, _)) = self.find_remote(&raw).await else { return Err(error) };
                    self.read_remote(&host, &raw, offset, length).await
                }
                part => return part,
            },
            (Some(host), raw) => self.read_remote(&host, &raw, offset, length).await,
        };
        // The person may have switched while the other computer answered.
        self.still_shown(selection)?;
        let read = read?;
        if read.at("artifact").at("version") != version || read.whole("offset").is_some_and(|read| u64::try_from(read) != Ok(offset)) {
            return Err(Error::new(FILE_CHANGED));
        }
        Ok(bk_fleet::lenient_base64(read.text("data").unwrap_or_default()))
    }

    /// The computer shown now, refused when the page asked while another one was.
    fn selected(&self, selection: &Value) -> Result<u64> {
        let now = self.hosts.selection();
        if !selection.is_null() && selection.as_u64() != Some(now) {
            return Err(Error::new(COMPUTER_CHANGED));
        }
        Ok(now)
    }

    fn still_shown(&self, selection: u64) -> Result<()> {
        if self.hosts.selection() != selection {
            return Err(Error::new(COMPUTER_CHANGED));
        }
        Ok(())
    }

    /// Where a file is: `None` on this computer, else the computer, and its id there.
    fn file_source(&self, id: &str) -> (Option<String>, String) {
        if let Some(using) = self.hosts.in_use() {
            return (Some(using.text("id").unwrap_or_default().to_owned()), id.to_owned());
        }
        if self.hosts.is_unified()
            && let Some(scoped) = parse_scoped_id(id)
        {
            return (Some(scoped.host_id), scoped.raw_id);
        }
        (None, id.to_owned())
    }

    /// The first computer of the unified view that has this file, with what it said of it.
    async fn find_remote(&self, id: &str) -> Option<(String, Value)> {
        for host in self.hosts.online_hosts() {
            if let Ok(read) = self.read_remote(&host, id, 0, 1).await {
                return Some((host, read));
            }
        }
        None
    }

    async fn read_remote(&self, host: &str, id: &str, offset: u64, length: u64) -> Result<Value> {
        let call = vec![id.into(), json!({ "offset": offset, "length": length })];
        let current = self.hosts.in_use().and_then(|using| using.text("id").map(str::to_owned));
        if current.as_deref() == Some(host) {
            return Ok(self.hosts.call("artifacts.read", call).await?.into_json());
        }
        Ok(self.hosts.call_host(host, "artifacts.read", call).await?.into_json())
    }

    /// A bot's HTML app for a window of its own.
    pub fn app(&self, id: &str) -> Result<Value> {
        self.parts.pages.app(&self.ws, id)
    }
}

/// Whether there is work to do with the window closed (`keepInBackground` of main.mjs): a turn, a panel's routine, or a
/// chat's schedule that will run.
fn has_work(ws: &Workspace, state: &State) -> bool {
    let scheduled = |entry: &Value| entry.at("enabled") != &Value::Bool(false) && !entry.at("nextAt").is_null();
    !ws.active.all().is_empty()
        || state.docs(Docs::Panels).iter().any(|panel| bk_base::json::truthy(panel.at("routine").at("enabled")))
        || state.chats().iter().any(|chat| chat.schedules.iter().flatten().any(scheduled))
}

/// What another computer's file is. Where it lies there is never a path of this computer.
fn about_file(read: &Value) -> Value {
    let artifact = read.at("artifact");
    let about: Map = ["name", "mime", "size", "version"].into_iter().filter_map(|key| artifact.get(key).map(|value| (key.to_owned(), value.clone()))).collect();
    Value::Object(about)
}

/// Another computer's answer, with its ids marked as its own.
pub(crate) fn rescoped(name: &str, host: &str, answer: &Value) -> Value {
    rescope_result(name, host, answer)
}
