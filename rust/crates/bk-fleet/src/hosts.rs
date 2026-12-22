//! Other computers' Botkins that this app is paired to, and using one of them from this window. It
//! follows `desktop/desktop/remotehosts.mjs` (and `desktop/link/CONTRACT.md`, "desktop as a client").
//!
//! This app is then a client like a paired phone: it holds a credential of its own for each host,
//! follows the host's state, and sends the window's calls there. Nothing of the host's is copied into
//! this computer's own workspace.
//!
//!   - `pair`    a code from the host with its address, or the pairing link the host shows;
//!   - `use`     makes one host the one the window shows, or none (this computer); the choice is kept;
//!   - `forget`  unpairs: the host is told, and the credential is deleted here.
//!
//! The credential (the link's [`Pairing`], which holds this app's secret key) is kept wrapped by
//! [`Protect`] in `file`, in the JS's own shape, so a file either program wrote the other reads.
//!
//! It needs a tokio runtime (clients, timers and the calls that are not waited for run on it), and it
//! calls `changed`, `on_event` and the listeners from tasks of that runtime, never with its own lock held.
//! The calls themselves are in [`crate::host_call`].

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Weak};

use bk_base::json::{Map, Value, json, truthy};
use bk_base::{Error, Result, js, now_ms};
use bk_linkclient::client::{LinkClient, LinkOptions, LinkRoute, LinkState, WakeReason};
use bk_linkclient::enroll::{JoinAttempt, JoinKeys, JoinTarget};
use bk_linkclient::error::{ErrorCode, LinkError};
use bk_linkclient::keys::Pairing;
use bk_linkclient::peer::{LinkTransport, PeerOptions};
use bk_linkclient::socket::{RelayFetch, RelaySettings};
use bk_linkclient::wire::Fetch;
use futures_util::future::{BoxFuture, Shared};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::pieces::Pooled;
use crate::remote_live::{Listener, Unsub};
use crate::view::{HOST_RENAME, WATCHED, snapshot_of, text60};

/// Keeps a credential wrapped (the system keychain's key in the installed app). `None` of it keeps
/// them as they are, in a trial run's own folder.
pub trait Protect: Send + Sync {
    /// The text, wrapped.
    fn wrap(&self, text: &str) -> String;
    /// What was wrapped, or `None` when it can't be opened.
    fn unwrap(&self, wrapped: &str) -> Option<String>;
}

/// What a bot's voice is read as (`link/voice.mjs`; `bk_voice::rules` has them).
pub trait VoiceRules: Send + Sync {
    /// `cleanBotVoice(voice)`: a bot's voice as saved, or nothing.
    fn clean_bot_voice(&self, voice: &Value) -> Option<Value>;
    /// `effectiveTts(shared, own).provider`.
    fn tts_provider(&self, shared: &Value, own: Option<&Value>) -> Value;
}

/// How this app lists itself on a host.
#[derive(Clone, Debug, Default)]
pub struct Device {
    /// The computer's name.
    pub name: String,
    /// `darwin`, `win32`, `linux`: this process's own when none.
    pub platform: Option<String>,
}

/// What `RemoteHosts` stands on.
pub struct HostsOptions {
    /// Where the paired hosts are kept.
    pub file: Option<PathBuf>,
    /// Wraps the credentials, or `None` to keep them as they are.
    pub protect: Option<Arc<dyn Protect>>,
    /// Whether profile-obtained keys may be kept in the file (needs `protect`).
    pub persist_profile_keys: bool,
    /// The plain transport the link uses.
    pub fetch: Arc<dyn Fetch>,
    /// The relay's settings when this app can reach hosts through the relay's socket.
    pub relay: Option<RelaySettings>,
    /// The peer path, off unless the program has a WebRTC connector.
    pub peer: PeerOptions,
    /// As the host will list this app.
    pub device: Device,
    /// Called when what the window shows changed: a host's state, or which host is in use.
    pub changed: Arc<dyn Fn() + Send + Sync>,
    /// Called with a notification when another computer has news.
    pub on_event: Arc<dyn Fn(Value) + Send + Sync>,
    /// A line for the log.
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    /// Whether this computer's own dictation works (`localDevice().stt`).
    pub local_stt: Arc<dyn Fn() -> bool + Send + Sync>,
    /// How voices are read.
    pub voice: Arc<dyn VoiceRules>,
}

impl HostsOptions {
    /// Plain options over `fetch`: nothing kept, no relay, no peer, nobody told.
    pub fn new(fetch: Arc<dyn Fetch>, voice: Arc<dyn VoiceRules>) -> Self {
        Self {
            file: None,
            protect: None,
            persist_profile_keys: true,
            fetch,
            relay: None,
            peer: PeerOptions { enabled: false, ..PeerOptions::default() },
            device: Device::default(),
            changed: Arc::new(|| {}),
            on_event: Arc::new(|_| {}),
            log: Arc::new(|_| {}),
            local_stt: Arc::new(|| false),
            voice,
        }
    }
}

/// A paired computer.
#[derive(Clone, Debug)]
pub(crate) struct Host {
    pub id: String,
    pub name: String,
    pub team: String,
    pub member: bool,
    pub profile_bound: bool,
    pub added_at: Value,
    pub pairing: Pairing,
}

/// One connection to a host: the one in use, or one of the unified view's pool.
pub(crate) struct Slot {
    pub host_id: String,
    pub serial: u64,
    pub client: Arc<LinkClient>,
    pub transport: Arc<dyn Fetch>,
    pub parts: Map,
    /// When each part last changed, by a count of this connection's own.
    pub stamps: HashMap<String, u64>,
    pub changes: u64,
    pub state: &'static str,
    pub route: Option<LinkRoute>,
    pub kind: Option<LinkTransport>,
    pub watching: Vec<String>,
    pub initialized: bool,
    /// Goes up each time the host sends its `voice` part again.
    pub voice_serial: u64,
}

pub(crate) struct Join {
    pub id: String,
    pub attempt: JoinAttempt,
    pub team: String,
    pub created_at: Value,
    pub request_id: Option<String>,
}

pub(crate) struct Paused {
    pub id: String,
    pub host_id: String,
    pub cancel: CancellationToken,
}

pub(crate) struct Viewer {
    pub host_id: String,
    pub id: String,
    pub serial: u64,
    pub client: Arc<LinkClient>,
    pub tab: bool,
    pub tab_id: Option<String>,
    pub cancel: CancellationToken,
}

pub(crate) type Stopping = Shared<BoxFuture<'static, ()>>;

#[derive(Default)]
pub(crate) struct State {
    pub hosts: Vec<Host>,
    pub current: Option<String>,
    pub active: Option<Slot>,
    pub unified: bool,
    pub excluded: Vec<String>,
    pub pool: Vec<Slot>,
    pub paused: Vec<Paused>,
    pub joins: Vec<Join>,
    pub remembered: Option<String>,
    pub remembered_unified: bool,
    pub selection: u64,
    pub serial: u64,
    pub listeners: Vec<(u64, Listener)>,
    pub next_listener: u64,
    pub viewer: Option<Viewer>,
    pub stops: HashMap<String, (u64, Stopping)>,
    pub stop_serial: u64,
}

pub(crate) struct Inner {
    pub options: HostsOptions,
    pub state: Mutex<State>,
}

/// The paired computers, and the one (or all) in use. Cheap to clone.
#[derive(Clone)]
pub struct RemoteHosts {
    pub(crate) inner: Arc<Inner>,
}

/// What a followed computer has sent: its connection's state, its bots that aren't hidden (once it sent
/// its bots), whether its chats and its live state are here, and how many requests wait there.
#[derive(Clone, Copy, Debug)]
pub struct Followed {
    pub state: &'static str,
    pub bots: Option<usize>,
    pub chats: bool,
    pub live: bool,
    pub requests: usize,
}

/// What `pair` is given: the pairing link, or the address and the code typed.
#[derive(Clone, Debug, Default)]
pub struct PairInput {
    /// The pairing link a QR code holds.
    pub link: Option<String>,
    /// The other computer's address.
    pub address: Option<String>,
    /// The pairing code it shows.
    pub code: Option<String>,
    /// A name the person gives it.
    pub name: Option<String>,
}

/// What `adopt_pairing` is told besides the pairing.
#[derive(Clone, Debug, Default)]
pub struct Adopt {
    /// The name shown for the computer.
    pub name: Option<String>,
    /// A member's device of a team.
    pub member: bool,
    /// The team's name.
    pub team: Option<String>,
}

pub(crate) fn platform_of(device: &Device) -> String {
    device.platform.clone().unwrap_or_else(|| match std::env::consts::OS {
        "macos" => "darwin".to_owned(),
        "windows" => "win32".to_owned(),
        other => other.to_owned(),
    })
}

pub(crate) fn state_name(state: LinkState) -> &'static str {
    match state {
        LinkState::Connecting => "connecting",
        LinkState::Online => "online",
        LinkState::Offline => "offline",
        LinkState::Revoked => "revoked",
    }
}

fn get_text(value: &Value, path: &[&str]) -> String {
    let mut at = value;
    for key in path {
        match at.get(*key) {
            Some(next) => at = next,
            None => return String::new(),
        }
    }
    text60(at)
}

/// `parts.meta?.name`, the name the computer announced.
pub(crate) fn meta_name(parts: &Map) -> String {
    parts.get("meta").map_or_else(String::new, |meta| get_text(meta, &["name"]))
}

pub(crate) fn team_name_of(parts: &Map) -> String {
    parts.get("team").map_or_else(String::new, |team| get_text(team, &["team", "name"]))
}

pub(crate) fn capabilities_of(parts: &Map) -> Option<Vec<String>> {
    parts
        .get("meta")
        .and_then(|meta| meta.get("capabilities"))
        .and_then(Value::as_array)
        .map(|all| all.iter().filter_map(|cap| cap.as_str().map(str::to_owned)).collect())
}

fn plain_error(error: &LinkError) -> Error {
    Error::new(error.message.clone())
}

impl Slot {
    pub(crate) fn new(host_id: &str, serial: u64, client: Arc<LinkClient>, transport: Arc<dyn Fetch>) -> Self {
        Self {
            host_id: host_id.to_owned(),
            serial,
            client,
            transport,
            parts: Map::new(),
            stamps: HashMap::new(),
            changes: 0,
            state: "connecting",
            route: None,
            kind: None,
            watching: Vec::new(),
            initialized: false,
            voice_serial: 0,
        }
    }
}

impl State {
    pub fn host(&self, id: &str) -> Option<&Host> {
        self.hosts.iter().find(|host| host.id == id)
    }

    pub fn host_mut(&mut self, id: &str) -> Option<&mut Host> {
        self.hosts.iter_mut().find(|host| host.id == id)
    }

    pub fn included(&self) -> Vec<&Host> {
        self.hosts.iter().filter(|host| !self.excluded.contains(&host.id)).collect()
    }

    pub fn pool_slot(&self, id: &str) -> Option<&Slot> {
        self.pool.iter().find(|slot| slot.host_id == id)
    }

    /// The connection to a host, in the pool or in use.
    pub fn slot_of(&self, id: &str) -> Option<&Slot> {
        self.pool_slot(id).or_else(|| if self.current.as_deref() == Some(id) { self.active.as_ref() } else { None })
    }

    pub fn is_unified(&self) -> bool {
        self.unified && !self.included().is_empty()
    }
}

impl RemoteHosts {
    /// Reads the paired computers from `options.file`, if there is one that can be read.
    pub fn new(options: HostsOptions) -> Self {
        let mut state = State::default();
        let hosts = Self { inner: Arc::new(Inner { options, state: Mutex::new(State::default()) }) };
        if let Some(file) = hosts.inner.options.file.clone() {
            hosts.load(&file, &mut state);
        }
        *hosts.inner.state.lock() = state;
        hosts
    }

    pub(crate) fn weak(&self) -> Weak<Inner> {
        Arc::downgrade(&self.inner)
    }

    pub(crate) fn from_inner(inner: Arc<Inner>) -> Self {
        Self { inner }
    }

    fn persist_profile_keys(&self) -> bool {
        self.inner.options.persist_profile_keys && self.inner.options.protect.is_some()
    }

    fn load(&self, file: &std::path::Path, state: &mut State) {
        // No host paired yet, or a file that can't be read: the person pairs again.
        let Some(saved) = std::fs::read_to_string(file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) else { return };
        for entry in saved.get("hosts").and_then(Value::as_array).into_iter().flatten() {
            // Profile connections are account-bound credentials. A host without a usable vault may still
            // use one for this process, but must never resurrect a profile private key from the plaintext file.
            if entry.get("profileBound") == Some(&Value::Bool(true)) && !self.persist_profile_keys() {
                continue;
            }
            let Some(pairing) = self.open(entry.get("pairing")).and_then(|value| serde_json::from_value::<Pairing>(value).ok()) else { continue };
            if pairing.server_id.is_empty() || pairing.secret_key.is_empty() {
                continue;
            }
            let name = [text60(entry.get("name").unwrap_or(&Value::Null)), text60(&json!(pairing.name))]
                .into_iter()
                .find(|name| !name.is_empty())
                .unwrap_or_else(|| "Computer".into());
            let added = entry.get("addedAt").map(js::to_number).filter(|number| *number != 0.0 && !number.is_nan());
            state.hosts.push(Host {
                id: pairing.server_id.clone(),
                name,
                team: text60(entry.get("team").unwrap_or(&Value::Null)),
                member: pairing.member == Some(true),
                profile_bound: entry.get("profileBound") == Some(&Value::Bool(true)),
                added_at: added.map_or_else(|| json!(now_ms()), number_value),
                pairing,
            });
        }
        for entry in saved.get("joins").and_then(Value::as_array).into_iter().flatten() {
            let Some(attempt) = self.open(entry.get("attempt")).and_then(|value| attempt_of(&value)) else { continue };
            let id = [text60(entry.get("id").unwrap_or(&Value::Null)), attempt.keys.public_key.clone(), attempt.target.code.clone()]
                .into_iter()
                .find(|id| !id.is_empty())
                .unwrap_or_default();
            let team = [text60(entry.get("team").unwrap_or(&Value::Null)), attempt.target.name.clone().map_or_else(String::new, |name| text60(&json!(name)))]
                .into_iter()
                .find(|team| !team.is_empty())
                .unwrap_or_else(|| "the team".into());
            let created = entry.get("createdAt").map(js::to_number).filter(|number| *number != 0.0 && !number.is_nan());
            let request_id = text60(entry.get("requestId").unwrap_or(&Value::Null));
            state.joins.retain(|held| held.id != id);
            state.joins.push(Join {
                id,
                attempt,
                team,
                created_at: created.map_or_else(|| json!(now_ms()), number_value),
                request_id: (!request_id.is_empty()).then_some(request_id),
            });
        }
        for id in saved.get("excludedHosts").and_then(Value::as_array).into_iter().flatten() {
            if let Some(id) = id.as_str().filter(|id| !id.is_empty())
                && !state.excluded.iter().any(|held| held == id)
            {
                state.excluded.push(id.to_owned());
            }
        }
        state.remembered_unified = saved.get("unified") == Some(&Value::Bool(true));
        if let Some(current) = saved.get("current").and_then(Value::as_str)
            && state.hosts.iter().any(|host| host.id == current)
        {
            state.remembered = Some(current.to_owned());
        }
    }

    fn seal(&self, text: &str) -> Value {
        match &self.inner.options.protect {
            Some(protect) => json!({ "wrapped": protect.wrap(text) }),
            None => json!({ "plain": text }),
        }
    }

    fn open(&self, kept: Option<&Value>) -> Option<Value> {
        let kept = kept?;
        let protect = &self.inner.options.protect;
        // A credential that can't be read is the same as none.
        if let (Some(wrapped), Some(protect)) = (kept.get("wrapped").and_then(Value::as_str).filter(|text| !text.is_empty()), protect)
            && !wrapped.is_empty()
        {
            return serde_json::from_str(&protect.unwrap(wrapped)?).ok();
        }
        if let (Some(plain), None) = (kept.get("plain").and_then(Value::as_str).filter(|text| !text.is_empty()), protect) {
            return serde_json::from_str(plain).ok();
        }
        None
    }

    /// Writes the file: the paired computers, the one in use, and the waiting joins.
    pub(crate) fn save(&self, state: &State) {
        let Some(file) = &self.inner.options.file else { return };
        if let Some(parent) = file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        // `current` is the host in use (its id, which is no secret), or null for this computer.
        let current = state.current.as_ref().filter(|id| state.host(id).is_some());
        let mut out = Map::new();
        out.insert("current".into(), current.map_or(Value::Null, |id| json!(id)));
        out.insert("unified".into(), Value::Bool(state.unified));
        let excluded: Vec<&String> = state.excluded.iter().filter(|id| state.host(id).is_some()).collect();
        if !excluded.is_empty() {
            out.insert("excludedHosts".into(), json!(excluded));
        }
        // Profile-obtained private keys stay in memory when there is no protected store.
        let hosts: Vec<Value> = state
            .hosts
            .iter()
            .filter(|host| !host.profile_bound || self.persist_profile_keys())
            .map(|host| {
                let mut item = Map::new();
                item.insert("name".into(), json!(host.name));
                item.insert("addedAt".into(), host.added_at.clone());
                if !host.team.is_empty() {
                    item.insert("team".into(), json!(host.team));
                }
                if host.profile_bound {
                    item.insert("profileBound".into(), Value::Bool(true));
                }
                item.insert("pairing".into(), self.seal(&serde_json::to_string(&host.pairing).unwrap_or_default()));
                Value::Object(item)
            })
            .collect();
        out.insert("hosts".into(), Value::Array(hosts));
        let joins: Vec<Value> = state
            .joins
            .iter()
            .map(|entry| {
                let mut item = Map::new();
                item.insert("id".into(), json!(entry.id));
                item.insert("team".into(), json!(entry.team));
                item.insert("createdAt".into(), entry.created_at.clone());
                if let Some(request) = &entry.request_id {
                    item.insert("requestId".into(), json!(request));
                }
                item.insert("attempt".into(), self.seal(&serde_json::to_string(&attempt_json(&entry.attempt)).unwrap_or_default()));
                Value::Object(item)
            })
            .collect();
        out.insert("joins".into(), Value::Array(joins));
        write_private(file, &js::stringify_indented(&Value::Object(out), 2));
    }

    /// Tells the window, then everyone who listens, that what it shows changed.
    pub(crate) fn changed(&self) {
        (self.inner.options.changed)();
        let listeners: Vec<Listener> = self.inner.state.lock().listeners.iter().map(|(_, listener)| listener.clone()).collect();
        for listener in listeners {
            listener();
        }
    }

    /// Calls `listener` whenever the state of the computer in use changes; gives back a way to stop.
    pub fn on_change(&self, listener: Listener) -> Unsub {
        let id = {
            let mut state = self.inner.state.lock();
            state.next_listener += 1;
            let id = state.next_listener;
            state.listeners.push((id, listener));
            id
        };
        let inner = self.weak();
        Box::new(move || {
            if let Some(inner) = inner.upgrade() {
                inner.state.lock().listeners.retain(|(held, _)| *held != id);
            }
        })
    }

    /// Goes up whenever what the window shows changes to another computer, another connection to it, or
    /// the unified view: an action a person began in one view is refused in another.
    pub fn selection(&self) -> u64 {
        self.inner.state.lock().selection
    }

    /// The link's fetch: the plain one, and through the relay when this app can reach it.
    pub fn transport(&self) -> Arc<dyn Fetch> {
        match &self.inner.options.relay {
            Some(settings) => Arc::new(RelayFetch::new(self.inner.options.fetch.clone(), *settings)),
            None => self.inner.options.fetch.clone(),
        }
    }

    /// The paired computer, or the sentence that it no longer is.
    pub(crate) fn find(&self, id: &str) -> Result<Host> {
        self.inner.state.lock().host(id).cloned().ok_or_else(|| Error::new("That computer is no longer paired."))
    }

    /// Goes back to the host that was in use when the app was last closed, if it is still paired.
    /// Called once when the app starts. Says what is in use, or `None` for this computer.
    pub fn resume(&self) -> Result<Option<Value>> {
        let (want_unified, id) = {
            let mut state = self.inner.state.lock();
            let taken = (state.remembered_unified, state.remembered.take());
            state.remembered_unified = false;
            taken
        };
        if want_unified {
            self.set_unified(true);
            return Ok(None);
        }
        let usable = {
            let state = self.inner.state.lock();
            id.filter(|id| state.current.is_none() && state.host(id).is_some())
        };
        match usable {
            Some(id) => self.use_host(Some(&id)),
            None => self.in_use(),
        }
    }

    /// Whether the person has opted to operate all bots in one unified view.
    pub fn unified_enabled(&self) -> bool {
        self.inner.state.lock().unified
    }

    /// Ids of the paired hosts currently included in the unified view.
    pub fn included_hosts(&self) -> Vec<String> {
        self.inner.state.lock().included().iter().map(|host| host.id.clone()).collect()
    }

    /// True when unified multi-host mode is active with at least one included remote host.
    pub fn is_unified(&self) -> bool {
        self.inner.state.lock().is_unified()
    }

    /// Turns unified multi-host view on or off and reconciles live connections.
    pub fn set_unified(&self, enabled: bool) -> bool {
        let mut stopping = None;
        {
            let mut state = self.inner.state.lock();
            if enabled == state.unified {
                drop(state);
                if enabled {
                    self.sync_pool();
                }
                return enabled;
            }
            state.unified = enabled;
            state.selection += 1;
            if enabled {
                stopping = Some(self.stop_state(&mut state));
                state.current = None;
            }
        }
        if let Some(actions) = stopping {
            self.finish_stop(actions);
        }
        if enabled {
            self.sync_pool();
        } else {
            self.stop_pool();
        }
        self.save(&self.inner.state.lock());
        self.changed();
        enabled
    }

    /// Includes or excludes one paired host from the unified view.
    pub fn set_host_included(&self, id: &str, included: bool) -> Result<bool> {
        let host = self.find(id)?;
        let unified = {
            let mut state = self.inner.state.lock();
            if included {
                state.excluded.retain(|held| *held != host.id);
            } else if !state.excluded.contains(&host.id) {
                state.excluded.push(host.id.clone());
            }
            state.unified
        };
        if unified {
            self.sync_pool();
        }
        self.save(&self.inner.state.lock());
        self.changed();
        Ok(!self.inner.state.lock().excluded.contains(&host.id))
    }

    /// A client of a host with the callbacks that fill `slot`, wherever the slot lives.
    pub(crate) fn client_for(
        &self,
        host: &Host,
        pooled: bool,
        hedge_offset_ms: Option<u64>,
        serial: u64,
        transport: Arc<dyn Fetch>,
    ) -> Result<Arc<LinkClient>> {
        let id = host.id.clone();
        let (inner, for_parts) = (self.weak(), self.weak());
        let parts_id = id.clone();
        let on_parts: Arc<dyn Fn(Map, Option<bk_linkclient::client::SyncBatchInfo>) -> std::result::Result<(), String> + Send + Sync> =
            Arc::new(move |parts, _| {
                if let Some(inner) = for_parts.upgrade() {
                    RemoteHosts::from_inner(inner).on_parts(&parts_id, pooled, serial, parts);
                }
                Ok(())
            });
        let state_id = id.clone();
        let for_state = inner.clone();
        let on_state: Arc<dyn Fn(LinkState) + Send + Sync> = Arc::new(move |state| {
            if let Some(inner) = for_state.upgrade() {
                let hosts = RemoteHosts::from_inner(inner);
                if hosts.with_slot(&state_id, pooled, serial, |slot| slot.state = state_name(state)).is_some() {
                    hosts.changed();
                }
            }
        });
        let (hosts_id, for_hosts) = (id.clone(), inner.clone());
        let on_hosts: Arc<dyn Fn(Vec<String>) + Send + Sync> = Arc::new(move |hosts| {
            // The host said where it can be reached now: remembered for the next start.
            if let Some(inner) = for_hosts.upgrade() {
                let me = RemoteHosts::from_inner(inner);
                if me.with_slot(&hosts_id, pooled, serial, |_| ()).is_some() {
                    let mut state = me.inner.state.lock();
                    if let Some(host) = state.host_mut(&hosts_id) {
                        host.pairing.hosts = hosts;
                    }
                    me.save(&state);
                }
            }
        });
        let (route_id, for_route) = (id.clone(), inner.clone());
        let on_route: Arc<dyn Fn(Option<LinkRoute>) + Send + Sync> = Arc::new(move |route| {
            if let Some(inner) = for_route.upgrade() {
                let me = RemoteHosts::from_inner(inner);
                if me.with_slot(&route_id, pooled, serial, |slot| slot.route = route).is_some() {
                    me.changed();
                }
            }
        });
        let (kind_id, for_kind) = (id, inner);
        let on_transport: Arc<dyn Fn(Option<LinkTransport>) + Send + Sync> = Arc::new(move |kind| {
            if let Some(inner) = for_kind.upgrade() {
                let me = RemoteHosts::from_inner(inner);
                if me.with_slot(&kind_id, pooled, serial, |slot| slot.kind = kind).is_some() {
                    me.changed();
                }
            }
        });
        let mut options = LinkOptions::new(transport, on_parts, on_state);
        options.on_hosts = Some(on_hosts);
        options.on_route = Some(on_route);
        options.on_transport = Some(on_transport);
        options.peer = self.inner.options.peer.clone();
        options.hedge_offset_ms = hedge_offset_ms;
        LinkClient::new(host.pairing.clone(), options).map(Arc::new).map_err(|error| plain_error(&error))
    }

    /// Runs `change` on the connection the callback belongs to, if it is still that one.
    pub(crate) fn with_slot<R>(&self, host_id: &str, pooled: bool, serial: u64, change: impl FnOnce(&mut Slot) -> R) -> Option<R> {
        let mut state = self.inner.state.lock();
        let slot =
            if pooled { state.pool.iter_mut().find(|slot| slot.host_id == host_id) } else { state.active.as_mut().filter(|slot| slot.host_id == host_id) };
        slot.filter(|slot| slot.serial == serial).map(change)
    }

    fn on_parts(&self, host_id: &str, pooled: bool, serial: u64, parts: Map) {
        let mut adopt = false;
        let saved = self.inner.state.lock().host(host_id).map(|host| host.name.clone()).unwrap_or_default();
        // What the person is told of is found while the parts are held: a computer can say megabytes, many times a second.
        let events = self.with_slot(host_id, pooled, serial, |slot| {
            adopt = parts.contains_key("meta");
            let mut replaced: HashMap<&str, Value> = HashMap::new();
            for (name, value) in parts {
                if name == "voice" {
                    slot.voice_serial += 1;
                }
                slot.changes += 1;
                slot.stamps.insert(name.clone(), slot.changes);
                let watched = ["live", "runs"].into_iter().find(|watched| **watched == *name);
                let old = if value.is_null() {
                    slot.stamps.remove(&name);
                    slot.parts.shift_remove(&name)
                } else {
                    slot.parts.insert(name, value)
                };
                if let Some(watched) = watched {
                    replaced.insert(watched, old.unwrap_or_default());
                }
            }
            if !slot.initialized {
                slot.initialized = ["bots", "chats", "live"].iter().any(|part| slot.parts.contains_key(*part));
                return Vec::new();
            }
            let prev = crate::route::Replaced { live: replaced.get("live"), runs: replaced.get("runs") };
            let name = [meta_name(&slot.parts), saved.clone()].into_iter().find(|name| !name.is_empty()).unwrap_or_default();
            crate::route::remote_notifications(prev, &slot.parts, host_id, &name)
        });
        let Some(events) = events else { return };
        if adopt {
            self.adopt_name(host_id);
        }
        for event in events {
            (self.inner.options.on_event)(event);
        }
        self.changed();
    }

    /// The owner's computer announced a new name (`meta.name`): remembered, so lists show it while it is offline too.
    fn adopt_name(&self, host_id: &str) {
        let mut state = self.inner.state.lock();
        let announced = state.slot_of(host_id).map(|slot| (meta_name(&slot.parts), capabilities_of(&slot.parts).unwrap_or_default()));
        let Some((announced, capabilities)) = announced else { return };
        let Some(host) = state.host_mut(host_id) else { return };
        if host.member || announced.is_empty() || announced == host.name || !capabilities.iter().any(|cap| cap == HOST_RENAME) {
            return;
        }
        host.name = announced;
        self.save(&state);
    }

    /// Opens/closes pooled connections to match all included hosts when unified mode is on.
    pub fn sync_pool(&self) {
        if !self.inner.state.lock().unified {
            self.stop_pool();
            return;
        }
        let (gone, wake): (Vec<Slot>, Vec<Arc<LinkClient>>) = {
            let mut state = self.inner.state.lock();
            let wanted: Vec<String> = state.included().iter().map(|host| host.id.clone()).collect();
            let (keep, gone): (Vec<Slot>, Vec<Slot>) = std::mem::take(&mut state.pool).into_iter().partition(|slot| wanted.contains(&slot.host_id));
            let wake = keep.iter().filter(|slot| slot.state != "online" && slot.state != "connecting").map(|slot| slot.client.clone()).collect();
            state.pool = keep;
            (gone, wake)
        };
        for slot in gone {
            slot.client.stop();
            slot.transport.rest(true);
        }
        for client in wake {
            client.wake(Some(WakeReason::Network));
        }
        let hosts: Vec<Host> = {
            let state = self.inner.state.lock();
            state.included().into_iter().filter(|host| state.pool_slot(&host.id).is_none()).cloned().collect()
        };
        for host in hosts {
            let transport = self.transport();
            let (serial, size) = {
                let mut state = self.inner.state.lock();
                state.serial += 1;
                (state.serial, state.pool.len() as u64)
            };
            match self.client_for(&host, true, Some((size * 40).min(250)), serial, transport.clone()) {
                Ok(client) => {
                    self.inner.state.lock().pool.push(Slot::new(&host.id, serial, client.clone(), transport));
                    client.start(false);
                }
                Err(error) => (self.inner.options.log)(&format!("{} can't be followed: {error}", host.name)),
            }
        }
    }

    /// Stops every pooled connection.
    pub fn stop_pool(&self) {
        let pool = std::mem::take(&mut self.inner.state.lock().pool);
        for slot in pool {
            slot.client.stop();
            slot.transport.rest(true);
        }
    }

    /// Stops the computer in use and the pool.
    pub fn stop_all(&self) {
        self.stop();
        self.stop_pool();
    }

    /// A stale retry from a removed computer must not interrupt its peers.
    pub fn retry_host(&self, id: Option<&str>) {
        let Some(id) = id.filter(|id| !id.is_empty()) else { return self.wake() };
        let client = {
            let state = self.inner.state.lock();
            if state.unified {
                state.pool_slot(id).map(|slot| slot.client.clone())
            } else if state.current.as_deref() == Some(id) {
                state.active.as_ref().map(|slot| slot.client.clone())
            } else {
                None
            }
        };
        if let Some(client) = client {
            client.wake(Some(WakeReason::Retry));
        }
    }

    /// Wakes the connections: the computer in use, or the whole pool.
    pub fn wake(&self) {
        let clients: Vec<Arc<LinkClient>> = {
            let state = self.inner.state.lock();
            if state.unified {
                state.pool.iter().map(|slot| slot.client.clone()).collect()
            } else {
                state.active.iter().map(|slot| slot.client.clone()).collect()
            }
        };
        for client in clients {
            client.wake(None);
        }
    }

    /// Per-host snapshots and metadata for unified composition: `{ host, snapshot }` by host.
    pub fn unified_entries(&self, own: &Value) -> Vec<(Value, Value)> {
        let state = self.inner.state.lock();
        let mut entries = Vec::new();
        // (A copy of all of it: for a command line's question, not for a window. See `look_at_pooled`.)
        for host in state.included() {
            let Some(slot) = state.pool_slot(&host.id) else { continue };
            let name = [meta_name(&slot.parts), host.name.clone()].into_iter().find(|name| !name.is_empty()).unwrap_or_default();
            let team = [team_name_of(&slot.parts), host.team.clone()].into_iter().find(|team| !team.is_empty()).unwrap_or_default();
            let mut item = Map::new();
            item.insert("id".into(), json!(host.id));
            item.insert("name".into(), json!(name));
            item.insert("state".into(), json!(slot.state));
            item.insert("route".into(), slot.route.map_or(Value::Null, |route| json!(route.name())));
            if let Some(kind) = slot.kind {
                item.insert("transport".into(), json!(kind.name()));
            }
            item.insert("version".into(), slot.parts.get("meta").and_then(|meta| meta.get("version")).cloned().unwrap_or(Value::Null));
            item.insert(
                "capabilities".into(),
                slot.parts.get("meta").and_then(|meta| meta.get("capabilities")).filter(|caps| !caps.is_null()).cloned().unwrap_or(json!([])),
            );
            if host.member {
                item.insert("member".into(), Value::Bool(true));
            }
            if !team.is_empty() {
                item.insert("team".into(), json!(team));
            }
            entries.push((Value::Object(item), snapshot_of(&Value::Object(slot.parts.clone()), own)));
        }
        entries
    }

    /// The computers of the unified view as they are held, for a view that is made piece by piece ([`crate::pieces`]).
    /// Nothing is copied. What `look` does holds up what they say, so it should be short.
    pub fn look_at_pooled<R>(&self, look: impl FnOnce(&[Pooled<'_>]) -> R) -> R {
        let state = self.inner.state.lock();
        let pooled: Vec<Pooled<'_>> = state
            .included()
            .into_iter()
            .filter_map(|host| {
                let slot = state.pool_slot(&host.id)?;
                let or = |said: String, saved: &str| if said.is_empty() { saved.to_owned() } else { said };
                Some(Pooled {
                    id: &host.id,
                    name: or(meta_name(&slot.parts), &host.name),
                    team: or(team_name_of(&slot.parts), &host.team),
                    member: host.member,
                    state: slot.state,
                    route: slot.route.map(LinkRoute::name),
                    transport: slot.kind.map(|kind| kind.name()),
                    serial: slot.serial,
                    parts: &slot.parts,
                    stamps: &slot.stamps,
                })
            })
            .collect();
        look(&pooled)
    }

    /// The settings a computer of the unified view sent, over nothing of this computer's own.
    pub fn settings_of(&self, id: &str) -> Option<Value> {
        let state = self.inner.state.lock();
        state.included().into_iter().find(|host| host.id == id)?;
        let settings = state.pool_slot(id)?.parts.get("settings").cloned();
        let parts: Map = settings.map(|settings| ("settings".to_owned(), settings)).into_iter().collect();
        Some(crate::view::window_preferences(&Value::Object(parts), &json!({})))
    }

    /// What a computer that is followed (in the unified view, or the one in use) has sent so far. The command
    /// line waits for it, and counts its bots and requests, without copying its whole state.
    pub fn followed(&self, id: &str) -> Option<Followed> {
        let state = self.inner.state.lock();
        let slot = if state.unified { state.pool_slot(id) } else { state.active.as_ref().filter(|_| state.current.as_deref() == Some(id)) }?;
        let list = |key: &str| slot.parts.get(key).and_then(Value::as_array);
        Some(Followed {
            state: slot.state,
            bots: list("bots").map(|bots| bots.iter().filter(|bot| !bot.get("hidden").is_some_and(truthy)).count()),
            chats: list("chats").is_some(),
            live: slot.parts.get("live").is_some_and(|live| !live.is_null()),
            requests: slot.parts.get("live").and_then(|live| live.get("requests")).and_then(Value::as_array).map_or(0, Vec::len),
        })
    }

    /// Live status rows for every remote host currently in the unified view.
    pub fn unified_hosts_status(&self) -> Vec<Value> {
        let state = self.inner.state.lock();
        state
            .included()
            .into_iter()
            .map(|host| {
                let slot = state.pool_slot(&host.id);
                let empty = Map::new();
                let parts = slot.map_or(&empty, |slot| &slot.parts);
                let team = [team_name_of(parts), host.team.clone()].into_iter().find(|team| !team.is_empty()).unwrap_or_default();
                let name = [meta_name(parts), host.name.clone()].into_iter().find(|name| !name.is_empty()).unwrap_or_default();
                let mut item = Map::new();
                item.insert("id".into(), json!(host.id));
                item.insert("name".into(), json!(name));
                item.insert("state".into(), json!(slot.map_or("idle", |slot| slot.state)));
                item.insert("route".into(), slot.and_then(|slot| slot.route).map_or(Value::Null, |route| json!(route.name())));
                if let Some(kind) = slot.and_then(|slot| slot.kind) {
                    item.insert("transport".into(), json!(kind.name()));
                }
                item.insert("version".into(), parts.get("meta").and_then(|meta| meta.get("version")).cloned().unwrap_or(Value::Null));
                item.insert(
                    "capabilities".into(),
                    parts.get("meta").and_then(|meta| meta.get("capabilities")).filter(|caps| !caps.is_null()).cloned().unwrap_or(json!([])),
                );
                let bots =
                    parts.get("bots").and_then(Value::as_array).map_or(0, |bots| bots.iter().filter(|bot| !bot.get("hidden").is_some_and(truthy)).count());
                item.insert("bots".into(), json!(bots));
                let requests = parts.get("live").and_then(|live| live.get("requests")).and_then(Value::as_array).map_or(0, Vec::len);
                item.insert("requests".into(), json!(requests));
                // Its own model lists' revision: a window keeps each computer's models apart.
                item.insert(
                    "providersRevision".into(),
                    parts.get("revs").and_then(|revs| revs.get("providers")).filter(|rev| !rev.is_null()).cloned().unwrap_or(json!(0)),
                );
                if !host.member
                    && let Some(revision) = parts.get("settings").and_then(|settings| settings.get("learningRevision"))
                {
                    item.insert("learningRevision".into(), revision.clone());
                }
                if host.member {
                    item.insert("member".into(), Value::Bool(true));
                }
                if !team.is_empty() {
                    item.insert("team".into(), json!(team));
                }
                Value::Object(item)
            })
            .collect()
    }

    /// Partitions watched scoped chat ids across all pooled remote hosts.
    pub fn watch_unified(&self, chat_ids: &[Value]) {
        let mut by_host: Vec<(String, Vec<String>)> = Vec::new();
        for id in chat_ids {
            let Some(id) = id.as_str() else { continue };
            let Some((host_id, raw)) = crate::ids::parse_scoped_id(id).map(|parsed| (parsed.host_id, parsed.raw_id)) else { continue };
            let at = match by_host.iter().position(|(held, _)| *held == host_id) {
                Some(at) => at,
                None => {
                    by_host.push((host_id, Vec::new()));
                    by_host.len() - 1
                }
            };
            if !by_host[at].1.contains(&raw) && by_host[at].1.len() < WATCHED {
                by_host[at].1.push(raw);
            }
        }
        let mut moves = Vec::new();
        {
            let mut state = self.inner.state.lock();
            for slot in &mut state.pool {
                let next = by_host.iter().find(|(held, _)| *held == slot.host_id).map(|(_, list)| list.clone()).unwrap_or_default();
                if next != slot.watching {
                    slot.watching = next.clone();
                    moves.push((slot.client.clone(), next));
                }
            }
        }
        for (client, next) in moves {
            client.watch(&next, None, None);
        }
    }

    /// Ensures one remote chat is in that host's watch list (up to the limit), without dropping other hosts' watches.
    pub fn follow_chat(&self, host_id: &str, raw_id: &str) {
        if host_id.is_empty() || raw_id.is_empty() {
            return;
        }
        let moved = {
            let mut state = self.inner.state.lock();
            let slot = if state.is_unified() {
                state.pool.iter_mut().find(|slot| slot.host_id == host_id)
            } else if state.current.as_deref() == Some(host_id) {
                state.active.as_mut()
            } else {
                None
            };
            slot.filter(|slot| !slot.watching.iter().any(|held| held == raw_id)).map(|slot| {
                let mut next = vec![raw_id.to_owned()];
                next.extend(slot.watching.iter().cloned());
                next.truncate(WATCHED);
                slot.watching = next.clone();
                (slot.client.clone(), next)
            })
        };
        if let Some((client, next)) = moved {
            client.watch(&next, None, None);
        }
    }

    /// Tells every online pooled host whether the window is focused and if its chat is on screen.
    pub fn presence_unified(&self, front: bool, viewing_chat: Option<&str>) {
        let parsed = viewing_chat.and_then(crate::ids::parse_scoped_id);
        let online: Vec<(String, Arc<LinkClient>)> =
            self.inner.state.lock().pool.iter().filter(|slot| slot.state == "online").map(|slot| (slot.host_id.clone(), slot.client.clone())).collect();
        for (host_id, client) in online {
            let chat = parsed.as_ref().filter(|parsed| parsed.host_id == host_id).map(|parsed| json!(parsed.raw_id));
            tokio::spawn(async move {
                let _ = client.call("link.push.presence", vec![json!(front), chat.unwrap_or(Value::Null)]).await;
            });
        }
    }

    /// What Settings and the switcher show. Nothing of a credential is in it.
    pub fn list(&self) -> Vec<Value> {
        let state = self.inner.state.lock();
        state
            .hosts
            .iter()
            .map(|host| {
                let active = state.slot_of(&host.id);
                let empty = Map::new();
                let team = active.map(|slot| team_name_of(&slot.parts)).filter(|team| !team.is_empty()).unwrap_or_else(|| host.team.clone());
                let mut item = Map::new();
                item.insert("id".into(), json!(host.id));
                if let Some(paused) = state.paused.iter().find(|upload| upload.host_id == host.id) {
                    item.insert("pausedUpload".into(), json!(paused.id));
                }
                item.insert("name".into(), json!(host.name));
                item.insert("addedAt".into(), host.added_at.clone());
                if host.member {
                    item.insert("member".into(), Value::Bool(true));
                }
                if !team.is_empty() {
                    item.insert("team".into(), json!(team));
                }
                item.insert("current".into(), Value::Bool(!state.unified && state.current.as_deref() == Some(&host.id)));
                item.insert("included".into(), Value::Bool(!state.excluded.contains(&host.id)));
                if let Some(slot) = active {
                    let parts = &slot.parts;
                    item.insert("state".into(), json!(slot.state));
                    item.insert("route".into(), slot.route.map_or(Value::Null, |route| json!(route.name())));
                    if let Some(kind) = slot.kind {
                        item.insert("transport".into(), json!(kind.name()));
                    }
                    if let Some(version) = parts.get("meta").and_then(|meta| meta.get("version")) {
                        item.insert("version".into(), version.clone());
                    }
                    item.insert(
                        "capabilities".into(),
                        parts.get("meta").and_then(|meta| meta.get("capabilities")).filter(|caps| !caps.is_null()).cloned().unwrap_or(json!([])),
                    );
                }
                let _ = empty;
                Value::Object(item)
            })
            .collect()
    }

    /// Stops an upload that waits for the computer to come back.
    pub fn cancel_paused_upload(&self, id: &str) {
        let cancel = self.inner.state.lock().paused.iter().find(|upload| upload.id == id).map(|upload| upload.cancel.clone());
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
    }

    /// Public descriptor used by the profile directory; no client secret is returned.
    pub fn profile_descriptor(&self, id: &str) -> Result<Value> {
        let host = self.find(id)?;
        let mut item = Map::new();
        item.insert("serverId".into(), json!(host.id));
        item.insert("serverKey".into(), json!(host.pairing.server_key));
        item.insert("name".into(), json!(host.name));
        item.insert("hosts".into(), json!(host.pairing.hosts));
        if host.member {
            item.insert("member".into(), Value::Bool(true));
        }
        Ok(Value::Object(item))
    }

    /// A client for one call to a host that is not followed, which is stopped when the call ends.
    pub(crate) fn lone_client(&self, pairing: &Pairing) -> Result<Arc<LinkClient>> {
        let on_parts: Arc<dyn Fn(Map, Option<bk_linkclient::client::SyncBatchInfo>) -> std::result::Result<(), String> + Send + Sync> = Arc::new(|_, _| Ok(()));
        let options = LinkOptions::new(self.transport(), on_parts, Arc::new(|_| {}));
        LinkClient::new(pairing.clone(), options).map(Arc::new).map_err(|error| plain_error(&error))
    }

    /// One call to a host on a client of its own, with what a person is told when it goes wrong.
    async fn lone_call(&self, host: &Host, method: &str, args: Vec<Value>) -> Result<Value> {
        let client = self.lone_client(&host.pairing)?;
        let answer = client.call(method, args).await;
        client.stop();
        answer.map_err(
            |error| if error.code == ErrorCode::Offline { Error::new(format!("{} can't be reached right now.", host.name)) } else { plain_error(&error) },
        )
    }

    /// Binds an already paired host to the signed-in profile, even when it is not in use.
    pub async fn bind_profile(&self, id: &str, ticket: Value) -> Result<Value> {
        let host = self.find(id)?;
        let descriptor = self.lone_call(&host, "link.profile.bind", vec![ticket]).await?;
        {
            let mut state = self.inner.state.lock();
            if let Some(held) = state.host_mut(id) {
                held.profile_bound = true;
            }
            self.save(&state);
        }
        self.changed();
        Ok(descriptor)
    }

    /// Removes this installation's profile principal from an already paired host.
    pub async fn unbind_profile(&self, id: &str, profile_id: Value) -> Result<()> {
        let host = self.find(id)?;
        self.lone_call(&host, "link.profile.unbind", vec![profile_id]).await?;
        {
            let mut state = self.inner.state.lock();
            if let Some(held) = state.host_mut(id) {
                held.profile_bound = false;
            }
            self.save(&state);
        }
        self.changed();
        Ok(())
    }

    /// Stores a pairing returned by the profile directory's sealed connection flow.
    pub fn adopt_pairing(&self, pairing: Pairing, adopt: &Adopt) -> Result<Value> {
        if pairing.server_id.is_empty() || pairing.server_key.is_empty() || pairing.secret_key.is_empty() {
            return Err(Error::new("That profile computer returned an invalid pairing."));
        }
        let (earlier, current) = {
            let state = self.inner.state.lock();
            (state.host(&pairing.server_id).cloned(), state.current.clone())
        };
        let name = [
            earlier.as_ref().map(|host| host.name.clone()).unwrap_or_default(),
            adopt.name.as_deref().map_or_else(String::new, |name| text60(&json!(name))),
            text60(&json!(pairing.name)),
        ]
        .into_iter()
        .find(|name| !name.is_empty())
        .unwrap_or_else(|| "Computer".into());
        let host = Host {
            id: pairing.server_id.clone(),
            name,
            team: adopt.team.as_deref().map_or_else(String::new, |team| text60(&json!(team))),
            member: adopt.member,
            profile_bound: true,
            added_at: earlier.as_ref().map_or_else(|| json!(now_ms()), |host| host.added_at.clone()),
            pairing,
        };
        let in_use = current.as_deref() == Some(&host.id);
        self.replace_host(host.clone(), in_use);
        self.changed();
        let mut out = Map::new();
        out.insert("id".into(), json!(host.id));
        out.insert("name".into(), json!(host.name));
        if host.member {
            out.insert("member".into(), Value::Bool(true));
        }
        Ok(Value::Object(out))
    }

    /// Puts a host in the list in place of its earlier entry (moving it last), going on with it if it was in use.
    fn replace_host(&self, host: Host, in_use: bool) {
        self.retire(&host.id, in_use);
        self.insert_host(host, in_use);
    }

    /// Drops credentials obtained through the profile directory on account loss. Manual pairings remain.
    pub fn drop_profile_bound(&self) -> usize {
        let mut stopping = None;
        let removed = {
            let mut state = self.inner.state.lock();
            let removed: Vec<String> = state.hosts.iter().filter(|host| host.profile_bound).map(|host| host.id.clone()).collect();
            if removed.is_empty() {
                return 0;
            }
            if state.current.as_ref().is_some_and(|current| removed.contains(current)) {
                stopping = Some(self.stop_state(&mut state));
                state.current = None;
            }
            if state.remembered.as_ref().is_some_and(|id| removed.contains(id)) {
                state.remembered = None;
            }
            state.hosts.retain(|host| !host.profile_bound);
            removed.len()
        };
        if let Some(actions) = stopping {
            self.finish_stop(actions);
        }
        if self.inner.state.lock().unified {
            self.sync_pool();
        }
        self.save(&self.inner.state.lock());
        self.changed();
        removed
    }

    /// The host in use as the window names it, or `None` for this computer.
    pub fn in_use(&self) -> Result<Option<Value>> {
        let state = self.inner.state.lock();
        let Some(current) = &state.current else { return Ok(None) };
        let host = state.host(current).ok_or_else(|| Error::new("That computer is no longer paired."))?;
        let empty = Map::new();
        let (parts, slot_state, route, kind) =
            state.active.as_ref().map_or((&empty, "idle", None, None), |slot| (&slot.parts, slot.state, slot.route, slot.kind));
        let name = [meta_name(parts), host.name.clone()].into_iter().find(|name| !name.is_empty()).unwrap_or_default();
        let team = [team_name_of(parts), host.team.clone()].into_iter().find(|team| !team.is_empty()).unwrap_or_default();
        let mut item = Map::new();
        item.insert("id".into(), json!(host.id));
        item.insert("name".into(), json!(name));
        item.insert("state".into(), json!(slot_state));
        item.insert("route".into(), route.map_or(Value::Null, |route| json!(route.name())));
        if let Some(kind) = kind {
            item.insert("transport".into(), json!(kind.name()));
        }
        item.insert("version".into(), parts.get("meta").and_then(|meta| meta.get("version")).cloned().unwrap_or(Value::Null));
        item.insert(
            "capabilities".into(),
            parts.get("meta").and_then(|meta| meta.get("capabilities")).filter(|caps| !caps.is_null()).cloned().unwrap_or(json!([])),
        );
        if host.member {
            item.insert("member".into(), Value::Bool(true));
        }
        if !team.is_empty() {
            item.insert("team".into(), json!(team));
        }
        Ok(Some(Value::Object(item)))
    }
}

/// `Number(x)` as JSON: whole numbers are written whole.
fn number_value(number: f64) -> Value {
    if number.fract() == 0.0 && number.abs() < 9e15 { json!(number as i64) } else { json!(number) }
}

/// A file only this user can read, as `writeFileSync(file, text, { mode: 0o600 })` makes it.
fn write_private(file: &std::path::Path, text: &str) {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    if let Ok(mut out) = options.open(file) {
        let _ = out.write_all(text.as_bytes());
    }
}

/// A join attempt as JSON, in the shape the JS keeps it.
pub(crate) fn attempt_json(attempt: &JoinAttempt) -> Value {
    let mut target = Map::new();
    target.insert("code".into(), json!(attempt.target.code));
    target.insert("hosts".into(), json!(attempt.target.hosts));
    target.insert("serverKey".into(), json!(attempt.target.server_key));
    if let Some(id) = &attempt.target.server_id {
        target.insert("serverId".into(), json!(id));
    }
    if let Some(name) = &attempt.target.name {
        target.insert("name".into(), json!(name));
    }
    let mut out = Map::new();
    out.insert("target".into(), Value::Object(target));
    out.insert("device".into(), serde_json::to_value(&attempt.device).unwrap_or(Value::Null));
    out.insert("keys".into(), json!({ "publicKey": attempt.keys.public_key, "secretKey": attempt.keys.secret_key }));
    if let Some(id) = &attempt.server_id {
        out.insert("serverId".into(), json!(id));
    }
    Value::Object(out)
}

/// A join attempt from the JSON the JS kept, when it has the keys and the code.
pub(crate) fn attempt_of(value: &Value) -> Option<JoinAttempt> {
    let text = |at: &Value, key: &str| at.get(key).and_then(Value::as_str).map(str::to_owned);
    let secret = value.get("keys").and_then(|keys| text(keys, "secretKey")).filter(|secret| !secret.is_empty())?;
    let code = value.get("target").and_then(|target| text(target, "code")).filter(|code| !code.is_empty())?;
    let target = value.get("target")?;
    Some(JoinAttempt {
        target: JoinTarget {
            code,
            hosts: target
                .get("hosts")
                .and_then(Value::as_array)
                .map(|hosts| hosts.iter().filter_map(|host| host.as_str().map(str::to_owned)).collect())
                .unwrap_or_default(),
            server_key: text(target, "serverKey").unwrap_or_default(),
            server_id: text(target, "serverId"),
            name: text(target, "name"),
        },
        device: value.get("device").and_then(|device| serde_json::from_value(device.clone()).ok()).unwrap_or_default(),
        keys: JoinKeys { public_key: value.get("keys").and_then(|keys| text(keys, "publicKey")).unwrap_or_default(), secret_key: secret },
        server_id: text(value, "serverId"),
    })
}
