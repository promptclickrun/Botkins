//! The Link as the workspace has it.

use std::sync::{
    Arc, OnceLock, Weak,
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, now_ms};
use bk_core::{BoxFuture, Device, OWNER, Workspace};
use bk_team::views::{avatar_of, person_of, team_people};
use parking_lot::Mutex;

use crate::{
    neighbors::{Alone, Neighbors},
    profile::ProfileMemory,
    spaces::SpaceMemory,
    store::LinkStore,
    team::TeamMemory,
};

/// What the process at the network's edge does for the workspace.
///
/// It is told everything it needs whenever that changes, keeps nothing on disk, and may end and
/// start again at any time.
pub trait Edge: Send + Sync {
    /// The identity, the devices, the name, the port, the switch or the relay changed: it takes all
    /// of it anew from the store.
    fn configure(&self) {}
    /// Opens the one pairing code, in place of an open one: `{ code, url, expiresAt }`.
    fn start_pairing(&self, _ttl_ms: Option<u64>) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("Phone access is still opening. Try again.")) })
    }
    fn cancel_pairing(&self) {}
    /// Starts listening, and answers once it works: phone access is saved as on only then.
    fn open(&self) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    /// Ends the sessions of a device. The next call it makes begins with a new one, if it still may.
    fn end_sessions(&self, _device: &str) {}
    fn status(&self) -> EdgeStatus {
        EdgeStatus::default()
    }
    /// When each device last called: [`EdgeStatus::live`] alone, without asking the system for the addresses.
    fn live(&self) -> Map {
        self.status().live
    }
}

/// An edge that isn't there.
pub struct NoEdge;
impl Edge for NoEdge {}

/// How the edge does now.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct EdgeStatus {
    pub listening: bool,
    pub port: u16,
    /// Where a phone can reach this computer, best first: `[{ address, … }]`, as `status().addresses`.
    pub addresses: Vec<Value>,
    /// `host:port`, as a pairing link and a new session name them.
    pub hosts: Vec<String>,
    /// The open pairing code: `{ code, url, expiresAt }`.
    pub pairing: Option<Value>,
    pub relay_connected: bool,
    /// Why the relay can't be used, for the person.
    pub relay_problem: Option<String>,
    /// The devices that have a session, by id, and when each was last heard.
    pub live: Map,
}

/// Who makes a call: the owner, or a member of the team.
#[derive(Clone, Debug, PartialEq)]
pub struct Principal {
    /// As the rules of `bk-team` read it: `{ kind: "owner", admin }` or `{ kind: "member",
    /// memberId, name, groupId }`.
    pub value: Value,
}

impl Principal {
    pub fn owner(admin: bool) -> Self {
        Self { value: json!({"kind": "owner", "admin": admin}) }
    }

    pub fn is_owner(&self) -> bool {
        self.value.text("kind") == Some("owner")
    }

    pub fn is_admin(&self) -> bool {
        self.is_owner() && self.value.yes("admin")
    }

    pub fn member(&self) -> Option<&str> {
        self.value.text("memberId").filter(|_| !self.is_owner())
    }

    /// "owner", or the member's id.
    pub fn person(&self) -> String {
        person_of(&self.value)
    }
}

/// What the window of this computer hears of, as the JavaScript host's `emit` says it.
#[derive(Clone, Debug, PartialEq)]
pub enum LinkEvent {
    /// Anything of `status()` may be different.
    Status,
    /// The owner named this computer from another device.
    Renamed(String),
    /// A device paired: `{ id, name, … }`, never a key.
    Paired(Value),
    /// Someone asks to join the team: `{ id, name, person?, platform, kind, at, inviteId }`.
    JoinRequest(Value),
    /// The relay was switched on or off.
    RelaySetting(bool),
    /// Roles or grants changed: the access state before and after (`policyState`). Work that a
    /// narrower role may no longer start is stopped by whoever listens (`bk_team::revocation`).
    TeamAccess { before: Value, after: Value },
}

/// Someone who hears of what the window of this computer hears of.
type Hearer = Arc<dyn Fn(&LinkEvent) + Send + Sync>;

/// The Link of a workspace.
pub struct LinkHost {
    ws: Weak<Workspace>,
    pub store: LinkStore,
    edge: OnceLock<Arc<dyn Edge>>,
    neighbors: OnceLock<Arc<dyn Neighbors>>,
    net: OnceLock<Arc<dyn bk_relay::net::Net>>,
    /// Called when anything a device shows changed outside of the state.
    changed: Mutex<Vec<Arc<dyn Fn() + Send + Sync>>>,
    hearing: Mutex<Vec<Hearer>>,
    /// Goes up whenever the team changes, for whoever keeps a copy of what it was.
    team_rev: AtomicU64,
    /// Whatever is saved, this host does not use the relay.
    away: AtomicBool,
    /// How many are turning phone access on right now.
    opening: AtomicUsize,
    pub(crate) team_memory: TeamMemory,
    pub(crate) profile_memory: ProfileMemory,
    pub(crate) space_memory: SpaceMemory,
}

/// Phone access while it is being turned on. It listens before it is saved as on, and whoever keeps the listener as
/// the settings say would turn it off again in between. When this is over, however it ended, that is looked at anew.
pub(crate) struct Opening<'a>(&'a LinkHost);

impl<'a> Opening<'a> {
    pub(crate) fn begin(host: &'a LinkHost) -> Self {
        host.opening.fetch_add(1, Ordering::SeqCst);
        Self(host)
    }
}

impl Drop for Opening<'_> {
    fn drop(&mut self) {
        self.0.opening.fetch_sub(1, Ordering::SeqCst);
        self.0.edge().configure();
    }
}

impl LinkHost {
    pub fn new(ws: &Arc<Workspace>, store: LinkStore) -> Arc<Self> {
        let me = Arc::new(Self {
            ws: Arc::downgrade(ws),
            store,
            edge: OnceLock::new(),
            neighbors: OnceLock::new(),
            net: OnceLock::new(),
            changed: Mutex::default(),
            hearing: Mutex::default(),
            team_rev: AtomicU64::new(0),
            away: AtomicBool::new(true),
            opening: AtomicUsize::new(0),
            team_memory: TeamMemory::default(),
            profile_memory: ProfileMemory::default(),
            space_memory: SpaceMemory::default(),
        });
        me.remember_access();
        me.share_team();
        me
    }

    pub fn ws(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    /// Whether phone access is being turned on: it may listen already, with nothing saved yet.
    pub fn is_opening(&self) -> bool {
        self.opening.load(Ordering::SeqCst) > 0
    }

    /// Keeps this host off the relay, whatever is saved: a trial run is not to meet anybody there.
    pub fn stay_off_the_relay(&self) {
        self.away.store(false, Ordering::Relaxed);
    }

    /// Whether this host may use the relay at all.
    pub(crate) fn goes_away(&self) -> bool {
        self.away.load(Ordering::Relaxed)
    }

    /// Puts in the process at the edge. Once.
    pub fn set_edge(&self, edge: Arc<dyn Edge>) {
        let _ = self.edge.set(edge);
    }

    pub fn edge(&self) -> &dyn Edge {
        self.edge.get().map_or(&NoEdge, |edge| &**edge)
    }

    /// Puts in the rest of the host. Once.
    pub fn set_neighbors(&self, neighbors: Arc<dyn Neighbors>) {
        let _ = self.neighbors.set(neighbors);
    }

    /// Puts in how requests reach the relay and the services. Once.
    pub fn set_net(&self, net: Arc<dyn bk_relay::net::Net>) {
        let _ = self.net.set(net);
    }

    pub fn net(&self) -> Option<Arc<dyn bk_relay::net::Net>> {
        self.net.get().cloned()
    }

    pub fn neighbors(&self) -> &dyn Neighbors {
        self.neighbors.get().map_or(&Alone, |neighbors| &**neighbors)
    }

    /// Hears of what the window of this computer hears of.
    pub fn on_event(&self, hear: Arc<dyn Fn(&LinkEvent) + Send + Sync>) {
        self.hearing.lock().push(hear);
    }

    /// Anything of the status may be different.
    pub fn status_changed(&self) {
        self.emit(&LinkEvent::Status);
    }

    pub fn emit(&self, event: &LinkEvent) {
        let hearing = self.hearing.lock().clone();
        for hear in hearing {
            hear(event);
        }
    }

    /// How many times the team changed since this host started.
    pub fn team_rev(&self) -> u64 {
        self.team_rev.load(Ordering::Relaxed)
    }

    pub(crate) fn bump_team_rev(&self) {
        self.team_rev.fetch_add(1, Ordering::Relaxed);
    }

    /// Hears of every change of what devices show that isn't in the state.
    pub fn on_change(&self, hear: Arc<dyn Fn() + Send + Sync>) {
        self.changed.lock().push(hear);
    }

    pub fn changed(&self) {
        self.share_team();
        let hearing = self.changed.lock().clone();
        for hear in hearing {
            hear();
        }
    }

    // ── the team ────────────────────────────────────────────────────────────────────────────────

    /// The workspace asks about people through its own copy, which also names them: the owner by
    /// their profile, a device of theirs or this computer, whichever has a name for them.
    pub(crate) fn share_team(&self) {
        let Some(ws) = self.ws.upgrade() else { return };
        let mut team = (*self.store.team()).clone();
        let people = team_people(&team, Some(&self.owner_name().into()));
        team.put("people", people);
        if *ws.team() != team {
            ws.set_team(team);
        }
    }

    /// The owner's name: from their profile, from a device of theirs, or this computer's.
    pub fn owner_name(&self) -> String {
        self.store.read(|data| {
            let profile = data.profiles.at("owner").filled("name").map(str::to_owned);
            let device =
                || data.devices.iter().filter(|device| device.filled("memberId").is_none()).find_map(|device| device.filled("person")).map(str::to_owned);
            profile.or_else(device).unwrap_or_else(|| data.shown_name())
        })
    }

    pub fn owner_avatar(&self) -> Option<String> {
        avatar_of(&self.store.team(), OWNER)
    }

    // ── devices ─────────────────────────────────────────────────────────────────────────────────

    /// Whose device it is. Nothing when it isn't paired, or its member left the team: it gets
    /// nothing then, and never the owner's rights.
    pub fn principal(&self, device: &str) -> Option<Principal> {
        let (device, team) = self.store.read(|data| Some((data.device(device)?.clone(), data.team.clone())))?;
        let Some(id) = device.filled("memberId") else { return Some(Principal::owner(device.yes("admin"))) };
        let member = bk_base::json::by_id(team.list("members"), id)?;
        let mut value = json!({"kind": "member", "memberId": id, "name": member.text("name").unwrap_or_default()});
        value.set("groupId", Some(member.at("groupId").clone()).filter(|group| !group.is_null()));
        Some(Principal { value })
    }

    /// The device as calls name it.
    pub fn device(&self, id: &str) -> Option<Device> {
        self.store.read(|data| data.device(id).map(|device| Device { id: id.to_owned(), kind: device.text("kind").unwrap_or("phone").to_owned() }))
    }

    /// Whether a device has a session that was used in the last minute and a half.
    pub fn is_live(&self, device: &str) -> bool {
        const LIVE_MS: i64 = 90_000;
        self.edge().live().whole(device).is_some_and(|heard| now_ms() - heard < LIVE_MS)
    }

    /// Forgets a device: its sessions end, and what it set up goes with it.
    pub fn remove_device(&self, id: &str) -> Result<bool> {
        self.forget_device(id, false)
    }
}
