//! What the Link keeps on disk: this computer's identity, the devices paired with it, what each of
//! them set up, and the team.
//!
//! One JSON file (`link.json`), written whole and readable by the person alone. It is the
//! JavaScript host's own file, in both directions. The two private keys in it are wrapped by the
//! host's key store.
//!
//! Follows desktop/desktop/link/store.mjs.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_credentials::keystore::KeyStore;
use bk_link::crypto::{KeyPair, b64u, random_vec, unb64u};
use bk_relay::{push::DEFAULT_RELAY_URL, relay::wire::new_relay_key};
use bk_team::{filter::clean_avatars, relay_key::RelayKey, roles};
use parking_lot::Mutex;
use regex::Regex;
use zeroize::Zeroizing;

pub const DEFAULT_PORT: u16 = 47610;
/// What phones may do with this computer's screen: nothing, watch it, or watch and use it.
pub const SCREEN_MODES: [&str; 3] = ["off", "view", "control"];
pub const MAX_OWNER_DEVICES: usize = 20;
pub const MAX_MEMBER_DEVICES: usize = 60;
const MAX_PROFILE_BINDINGS: usize = 64;
const MAX_PROFILE_REVOKED: usize = 64;
/// A device's last call is written down at most this often.
const TOUCH_MS: i64 = 60_000;

/// The relay as it is set: whether it is on, where it is, and the key that names this host there.
#[derive(Clone)]
pub struct Relay {
    pub enabled: bool,
    pub url: String,
    pub key: Option<RelayKey>,
}

/// Everything in the file.
#[derive(Clone)]
pub struct LinkData {
    pub server_id: String,
    pub public_key: String,
    private_key: Zeroizing<Vec<u8>>,
    pub port: u16,
    pub enabled: bool,
    /// The name the person gave this computer, or nothing.
    pub name: String,
    pub devices: Vec<Map>,
    pub looks: Value,
    /// What bots wore before their retired characters were replaced, when a JavaScript host noted it. Nothing draws it.
    pub old_looks: Option<Value>,
    pub screen: String,
    /// Which phone set the screen's level last, from afar.
    pub screen_set_by: Option<Value>,
    pub relay: Relay,
    /// By device: where its notifications go, and what bots may use on it.
    pub push: Map,
    pub sources: Map,
    pub profiles: Value,
    pub team: Arc<Value>,
    /// Why the file can't be used. It is left as it is then, and the Link stays off.
    pub locked: Option<String>,
}

impl LinkData {
    pub fn device(&self, id: &str) -> Option<&Map> {
        self.devices.iter().find(|device| device.text("id") == Some(id))
    }

    fn device_mut(&mut self, id: &str) -> Option<&mut Map> {
        self.devices.iter_mut().find(|device| device.text("id") == Some(id))
    }

    /// The name phones show for this computer.
    pub fn shown_name(&self) -> String {
        if !self.name.is_empty() {
            return self.name.clone();
        }
        let own = hostname::get().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let own = if own.to_lowercase().ends_with(".local") { own[..own.len() - ".local".len()].to_owned() } else { own };
        if own.is_empty() { "Computer".into() } else { own }
    }

    fn fresh(relay_enabled: bool) -> Self {
        let keys = KeyPair::generate().expect("the system gives random bytes");
        Self {
            server_id: new_id(12),
            public_key: b64u(&keys.public),
            private_key: Zeroizing::new(keys.secret_bytes().to_vec()),
            port: DEFAULT_PORT,
            enabled: false,
            name: String::new(),
            devices: Vec::new(),
            looks: json!({}),
            old_looks: None,
            screen: "off".into(),
            screen_set_by: None,
            relay: Relay { enabled: relay_enabled, url: DEFAULT_RELAY_URL.into(), key: None },
            push: Map::new(),
            sources: Map::new(),
            profiles: json!({"owner": null, "members": {}}),
            team: Arc::new(roles::default_team()),
            locked: None,
        }
    }
}

/// A new random id as base64url. One that starts with "-" is drawn again: a command line reads such
/// a word as an option.
pub fn new_id(bytes: usize) -> String {
    loop {
        let id = b64u(&random_vec(bytes).expect("the system gives random bytes"));
        if !id.starts_with('-') {
            return id;
        }
    }
}

fn clean(text: &str) -> String {
    static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new("[\u{0}-\u{1f}\u{7f}]").expect("a fixed pattern"));
    CONTROL.replace_all(text, " ").into_owned()
}

/// The kind a device says it is, else the kind its platform makes it. A phone when nothing says
/// otherwise.
pub fn device_kind(kind: Option<&str>, platform: &str) -> &'static str {
    const COMPUTERS: [&str; 7] = ["darwin", "macos", "mac", "win32", "windows", "linux", "desktop"];
    match kind {
        Some("phone") => "phone",
        Some("desktop") => "desktop",
        Some("gadget") => "gadget",
        Some("browser") => "browser",
        _ if COMPUTERS.contains(&platform.to_lowercase().as_str()) => "desktop",
        _ => "phone",
    }
}

fn device_name(name: &str, kind: &str) -> String {
    let usual = match kind {
        "desktop" => "Computer",
        "gadget" => "Gadget",
        "browser" => "Browser",
        _ => "Phone",
    };
    let cleaned = clean(if name.is_empty() { usual } else { name });
    let name = js::head(js::trim(&cleaned), 60);
    if name.is_empty() { usual.into() } else { name.into() }
}

/// The name of the person a device belongs to, or nothing when that is no name.
pub fn person_name(value: &Value) -> Option<String> {
    let cleaned = clean(value.as_str()?);
    Some(js::trim(js::head(js::trim(&cleaned), 60)).to_owned()).filter(|name| !name.is_empty())
}

/// Who set the screen's level from a phone: `{ deviceId, name, at }`.
fn set_by(value: &Value) -> Option<Value> {
    let (device, at) = (value.filled("deviceId")?, value.at("at").as_f64()?);
    let name = value.at("name");
    let name = if name.is_null() { "Phone".into() } else { js::string(name) };
    Some(json!({"deviceId": js::head(device, 40), "name": js::head(&name, 60), "at": bk_base::json::number(at)}))
}

pub(crate) fn profile_text(value: &Value, most: usize) -> Option<&str> {
    let plain = |text: &&str| !text.is_empty() && js::len(text) <= most && !text.chars().any(|c| c < ' ' || c == '\u{7f}');
    value.as_str().filter(plain)
}

/// A profile a person bound: `{ profileId, deviceId, name, statusKey, revoked?, revokedDeviceIds? }`.
pub fn profile_binding(value: &Value) -> Option<Value> {
    let field = |key: &str, most: usize| profile_text(value.at(key), most);
    let mut binding =
        json!({"profileId": field("profileId", 300)?, "deviceId": field("deviceId", 300)?, "name": field("name", 60)?, "statusKey": field("statusKey", 1024)?});
    if value.yes("revoked") {
        binding.put("revoked", true);
    }
    let mut revoked: Vec<&str> = Vec::new();
    let named: Vec<&str> = value.list("revokedDeviceIds").iter().filter_map(|id| profile_text(id, 300)).collect();
    for id in &named[named.len().saturating_sub(MAX_PROFILE_REVOKED)..] {
        if !revoked.contains(id) {
            revoked.push(id);
        }
    }
    if !revoked.is_empty() {
        binding.put("revokedDeviceIds", revoked);
    }
    Some(binding)
}

fn profiles(value: &Value) -> Value {
    let members = value.at("members").as_object().into_iter().flatten().take(MAX_PROFILE_BINDINGS);
    let members: Map =
        members.filter_map(|(id, binding)| Some((profile_text(&Value::from(id.as_str()), 200)?.to_owned(), profile_binding(binding)?))).collect();
    json!({"owner": profile_binding(value.at("owner")), "members": members})
}

/// The team as it is used, whatever an older file left out.
fn team(saved: &Value) -> Value {
    let base = roles::default_team();
    if !saved.is_object() {
        return base;
    }
    let list = |key: &str| if saved.at(key).is_array() { saved.at(key).clone() } else { base.at(key).clone() };
    let object = |key: &str| if saved.at(key).is_object() { saved.at(key).clone() } else { json!({}) };
    let mut team = Map::new();
    let name = saved.text("name").map(js::trim).filter(|name| !name.is_empty());
    team.put("name", name.map_or(base.at("name").clone(), |name| js::head(name, 60).into()));
    let roles = saved.at("roles").as_array().map(|list| list.iter().map(|role| roles::expanded_role(role, None)).collect::<Vec<_>>());
    team.put("roles", roles.map_or(base.at("roles").clone(), Value::from));
    team.put("groups", list("groups"));
    if let Some(audit) = saved.at("audit").as_array() {
        team.put("audit", audit.iter().take(500).cloned().collect::<Vec<_>>());
    }
    for key in ["members", "invites", "requests"] {
        team.put(key, Value::from(saved.at(key).as_array().cloned().unwrap_or_default()));
    }
    for key in ["chats", "views", "spaces"] {
        team.put(key, object(key));
    }
    team.put("spaceCopies", Value::from(saved.at("spaceCopies").as_array().cloned().unwrap_or_default()));
    team.put("linkSharing", saved.yes("linkSharing"));
    team.put("avatars", Value::Object(clean_avatars(Some(saved.at("avatars")))));
    if saved.yes("spacesMoved") {
        team.put("spacesMoved", true);
    }
    if let Some(day) = saved.at("spaceDigest").text("day") {
        team.put("spaceDigest", json!({"day": js::head(day, 10), "at": bk_base::json::number(saved.at("spaceDigest").number("at").unwrap_or(0.0))}));
    }
    Value::Object(team)
}

/// A device to add.
#[derive(Clone, Debug, Default)]
pub struct NewDevice {
    pub name: String,
    pub platform: String,
    pub kind: Option<String>,
    /// base64url.
    pub public_key: String,
    /// The phone's second key, with which it confirms that it is the person: only of a phone that
    /// paired straight with this computer.
    pub presence_key: Option<String>,
    pub member_id: Option<String>,
    pub person: Value,
    pub profile: Value,
}

/// Adds a device to what is kept, when there is room for it. The one place a device is made, so that a change that adds
/// a device and a member can do both at once.
pub(crate) fn push_device(data: &mut LinkData, new: NewDevice) -> Result<Map> {
    let member = new.member_id.filter(|id| !id.is_empty());
    let count = data.devices.iter().filter(|device| device.filled("memberId").is_some() == member.is_some()).count();
    if count >= if member.is_some() { MAX_MEMBER_DEVICES } else { MAX_OWNER_DEVICES } {
        refuse!("{}", if member.is_some() { "Too many member devices. Remove one first." } else { "Too many paired owner devices. Remove one first." });
    }
    // A gadget or a browser extension is the owner's. A member's device that calls itself
    // one is a phone, with a member's cut of everything.
    let kind = match new.kind.as_deref() {
        Some("gadget" | "browser") if member.is_some() => "phone",
        kind => device_kind(kind, &new.platform),
    };
    let now = now_ms();
    let mut device = Map::new();
    device.put("id", new_id(9));
    device.put("name", device_name(&new.name, kind));
    device.set("person", person_name(&new.person));
    device.put("platform", js::head(&new.platform, 20));
    device.put("kind", kind);
    device.put("publicKey", new.public_key);
    device.set("memberId", member);
    device.set("presenceKey", new.presence_key);
    device.set("profile", profile_binding(&new.profile));
    device.put("createdAt", now);
    device.put("lastSeenAt", now);
    data.devices.push(device.clone());
    Ok(device)
}

pub struct LinkStore {
    file: PathBuf,
    keys: Option<Arc<dyn KeyStore>>,
    data: Mutex<LinkData>,
    /// Where the write can be made to fail, in tests.
    steps: Arc<dyn Steps>,
    /// Held while the file is written, so that the last change is the one that stays.
    writing: Mutex<()>,
}

impl LinkStore {
    /// Opens the Link's folder. `keys` wraps the private keys; without it they are kept as they are.
    pub fn open(dir: &Path, keys: Option<Arc<dyn KeyStore>>) -> Self {
        Self::open_with(dir, keys, Arc::new(Whole))
    }

    /// [`open`](Self::open) with a say in each step of a write: a test makes one of them fail.
    pub fn open_with(dir: &Path, keys: Option<Arc<dyn KeyStore>>, steps: Arc<dyn Steps>) -> Self {
        let file = dir.join("link.json");
        let (data, old) = load(&file, keys.as_deref());
        let store = Self { file, keys, data: Mutex::new(data), steps, writing: Mutex::default() };
        if old && let Err(error) = store.change(|_| ()) {
            tracing::warn!("the Link's file could not be updated: {error}");
        }
        store
    }

    /// Looks at what is kept.
    pub fn read<T>(&self, look: impl FnOnce(&LinkData) -> T) -> T {
        look(&self.data.lock())
    }

    /// Changes what is kept, and writes it. The change is made on a copy and the new file is written whole before the copy takes
    /// the place of what is kept, so a write that fails leaves memory as the disk is, and the caller is told. One change at a time:
    /// what `work` looks at is what its change is made on.
    pub fn change<T>(&self, work: impl FnOnce(&mut LinkData) -> T) -> Result<T> {
        self.commit(|data| Ok(work(data)))
    }

    /// [`change`](Self::change) for a change that checks what it changes, and may refuse: then nothing is written or kept.
    pub fn commit<T>(&self, work: impl FnOnce(&mut LinkData) -> Result<T>) -> Result<T> {
        self.apply(|data| work(data).map(|made| (made, true)))
    }

    /// [`commit`](Self::commit) where `work` says whether anything changed: nothing is written when it didn't.
    fn apply<T>(&self, work: impl FnOnce(&mut LinkData) -> Result<(T, bool)>) -> Result<T> {
        let _one = self.writing.lock();
        let mut next = self.data.lock().clone();
        let (made, changed) = work(&mut next)?;
        // A store that couldn't open its key never overwrites the file it failed to read.
        if changed && next.locked.is_none() {
            let body = self.body(&next)?;
            write(&self.file, &body, &*self.steps).map_err(|error| Error::system(format!("the Link's file could not be written: {error}")))?;
        }
        *self.data.lock() = next;
        Ok(made)
    }

    pub fn team(&self) -> Arc<Value> {
        self.data.lock().team.clone()
    }

    pub fn device(&self, id: &str) -> Option<Map> {
        self.data.lock().device(id).cloned()
    }

    pub fn name(&self) -> String {
        self.data.lock().shown_name()
    }

    /// This computer's own key pair. Only the process that talks to phones is given it.
    pub fn identity(&self) -> KeyPair {
        let secret: [u8; 32] = self.data.lock().private_key.as_slice().try_into().expect("a key has 32 bytes");
        KeyPair::from_secret(secret)
    }

    /// The relay key pair, made the first time it is needed. Only its public half is ever shown.
    pub fn relay_key(&self) -> RelayKey {
        if let Some(key) = self.data.lock().relay.key.clone() {
            return key;
        }
        self.reset_relay_key()
    }

    /// A new relay key, so a new room.
    pub fn reset_relay_key(&self) -> RelayKey {
        let key = new_relay_key();
        if let Err(error) = self.change(|data| data.relay.key = Some(key.clone())) {
            tracing::warn!("the relay key could not be kept: {error}");
        }
        key
    }

    pub fn add_device(&self, new: NewDevice) -> Result<Map> {
        self.commit(|data| push_device(data, new))
    }

    /// Only a phone paired to this person may list or revoke their own desktop registrations.
    /// Recheck both identities and the host under the same lock as the change.
    pub(crate) fn own_desktops(&self, phone: &str, person: &str, server: &str, revoke: Option<&str>) -> Result<(Vec<Value>, bool)> {
        let member = (person != bk_core::OWNER).then_some(person);
        let own = |device: &Map| device.text("kind") == Some("desktop") && device.filled("memberId") == member;
        let verify = |data: &LinkData| -> Result<()> {
            if data.server_id != server
                || data.locked.is_some()
                || !data.device(phone).is_some_and(|d| d.text("kind") == Some("phone") && d.filled("memberId") == member)
                || member.is_some_and(|me| roles::role_of_member(&data.team, me).is_none())
            {
                refuse!("Reconnect your phone to the selected computer.");
            }
            Ok(())
        };
        let list = |data: &LinkData| -> Vec<Value> {
            let allowed = member.is_none_or(|me| roles::can_enroll_devices(&data.team, me));
            data.devices
                .iter()
                .filter(|row| own(row))
                .map(|row| {
                    let mut shown = json!({"id":row.at("id"),"name":row.at("name"),"platform":row.at("platform"),
                    "enrolled":allowed && row.yes("desktopEnrollment")});
                    if let Some(at) = row.at("lastSeenAt").as_i64() {
                        shown.put("lastSeenAt", at);
                    }
                    shown
                })
                .collect()
        };
        let Some(target) = revoke else {
            return self.read(|data| {
                verify(data)?;
                Ok((list(data), false))
            });
        };
        self.apply(|data| {
            verify(data)?;
            let Some(row) = data.device_mut(target).filter(|row| own(row)) else {
                refuse!("Choose one of your paired desktops.");
            };
            let changed = row.yes("desktopEnrollment");
            row.drop_field("desktopEnrollment");
            Ok(((list(data), changed), changed))
        })
    }

    /// Register only the paired desktop that made the call. This flag never grants access
    /// to tools. Check the current membership and the device together, including on retries.
    pub(crate) fn desktop_enrollment(&self, id: &str, person: &str, op: &str) -> Result<Value> {
        let check = |data: &LinkData| -> Result<_> {
            let Some(device) = data.device(id).filter(|device| device.text("kind") == Some("desktop")) else {
                refuse!("Enroll from the paired desktop app.");
            };
            let member = device.filled("memberId");
            if member.unwrap_or(bk_core::OWNER) != person || member.is_some_and(|id| roles::role_of_member(&data.team, id).is_none()) {
                refuse!("This device is no longer on the team.");
            }
            let allowed = member.is_none_or(|id| roles::can_enroll_devices(&data.team, id));
            Ok((allowed, member.is_some(), device.yes("desktopEnrollment")))
        };
        let status = |allowed: bool, member: bool, enrolled: bool| json!({"allowed": allowed, "member": member, "enrolled": allowed && enrolled});
        if op == "status" {
            let (allowed, member, enrolled) = self.read(check)?;
            return Ok(status(allowed, member, enrolled));
        }
        self.apply(|data| {
            let (allowed, member, before) = check(data)?;
            let enroll = match op {
                "enroll" if !allowed => refuse!("Ask the owner to allow device enrollment for your account."),
                "enroll" => true,
                "disconnect" => false,
                _ => refuse!("Choose status, enroll or disconnect."),
            };
            if let Some(device) = data.device_mut(id) {
                device.set("desktopEnrollment", enroll.then_some(true));
            }
            Ok((status(allowed, member, enroll), before != enroll))
        })
    }

    /// Changes one device. False when there is no such device.
    pub fn change_device(&self, id: &str, change: impl FnOnce(&mut Map)) -> Result<bool> {
        self.apply(|data| {
            let Some(device) = data.device_mut(id) else { return Ok((false, false)) };
            let before = device.clone();
            change(device);
            let changed = *device != before;
            Ok((true, changed))
        })
    }

    pub fn rename_device(&self, id: &str, name: &Value) -> Result<bool> {
        if self.device(id).is_none() {
            return Ok(false);
        }
        let Some(name) = name.as_str().filter(|name| !js::trim(name).is_empty()) else { refuse!("Give the device a name.") };
        self.change_device(id, |device| {
            let kind = device.text("kind").unwrap_or("phone").to_owned();
            device.put("name", device_name(name, &kind));
        })
    }

    /// Admin mode for one of the owner's devices: whether it is shown every member's spaces, bots
    /// and chats. Never a member's device.
    pub fn set_admin(&self, id: &str, on: bool) -> Result<bool> {
        if self.device(id).is_none_or(|device| device.filled("memberId").is_some()) {
            return Ok(false);
        }
        self.change_device(id, |device| device.set("admin", on.then_some(true)))
    }

    /// Names the person a device belongs to. A member's device names the member, and with them all
    /// of their devices.
    pub fn set_person(&self, id: &str, person: &Value) -> Result<bool> {
        let Some(device) = self.device(id) else { return Ok(false) };
        let Some(who) = person_name(person) else { refuse!("Give the person a name.") };
        self.change(|data| {
            if let Some(member) = device.filled("memberId") {
                name_member(data, member, &who);
            }
            if let Some(device) = data.device_mut(id) {
                device.put("person", who);
            }
        })?;
        Ok(true)
    }

    /// The owner names a member, and with them all of their devices. False when there is no such member.
    pub fn rename_member(&self, member: &str, name: &Value) -> Result<bool> {
        let Some(who) = person_name(name) else { refuse!("Give the person a name.") };
        if bk_base::json::by_id(self.team().list("members"), member).is_none() {
            return Ok(false);
        }
        self.change(|data| name_member(data, member, &who))?;
        Ok(true)
    }

    /// Forgets a device and what it set up.
    pub fn remove_device(&self, id: &str) -> Result<bool> {
        if self.device(id).is_none() {
            return Ok(false);
        }
        self.change(|data| {
            data.push.shift_remove(id);
            data.sources.shift_remove(id);
            data.devices.retain(|device| device.text("id") != Some(id));
            let named = data.team.list("members").iter().any(|member| member.list("deviceIds").iter().any(|held| held.as_str() == Some(id)));
            if named {
                let team = Arc::make_mut(&mut data.team);
                for member in team.list_mut("members") {
                    if member.at("deviceIds").is_array() {
                        member.list_mut("deviceIds").retain(|held| held.as_str() != Some(id));
                    }
                }
            }
        })?;
        Ok(true)
    }

    /// The device made a call.
    pub fn touch(&self, id: &str) {
        let now = now_ms();
        // A time of last use is not worth failing a call for: a write that fails is only logged.
        let touched = self.apply(|data| {
            let Some(device) = data.device_mut(id) else { return Ok(((), false)) };
            let stale = now - device.whole("lastSeenAt").unwrap_or(0) > TOUCH_MS;
            device.put("lastSeenAt", now);
            Ok(((), stale))
        });
        if let Err(error) = touched {
            tracing::warn!("{error}");
        }
    }

    /// Where a phone's notifications go and what it wants to hear.
    pub fn push(&self, device: &str) -> Option<Value> {
        self.data.lock().push.get(device).cloned()
    }

    /// Keeps a phone's notification record. False when nothing changed.
    pub fn set_push(&self, device: &str, record: Option<Value>) -> Result<bool> {
        self.keep(device, record, |data| &mut data.push)
    }

    /// What bots may use on a phone, by source.
    pub fn sources(&self, device: &str) -> Value {
        self.data.lock().sources.get(device).cloned().unwrap_or_else(|| json!({}))
    }

    pub fn set_sources(&self, device: &str, sources: Value) -> Result<bool> {
        self.keep(device, Some(sources), |data| &mut data.sources)
    }

    fn keep(&self, device: &str, record: Option<Value>, of: impl Fn(&mut LinkData) -> &mut Map) -> Result<bool> {
        self.apply(|data| {
            if data.device(device).is_none() || of(data).get(device) == record.as_ref() {
                return Ok((false, false));
            }
            of(data).set(device, record);
            Ok((true, true))
        })
    }

    fn body(&self, data: &LinkData) -> Result<String> {
        let wrap = |secret: &str| match &self.keys {
            Some(keys) => keys.wrap(secret),
            None => Ok(secret.to_owned()),
        };
        let mut body = Map::new();
        body.put("version", 1);
        body.put("serverId", data.server_id.clone());
        body.put("publicKey", data.public_key.clone());
        body.put("privateKey", wrap(&b64u(&data.private_key))?);
        body.set("wrapped", self.keys.is_some().then_some(true));
        body.put("port", data.port);
        body.put("enabled", data.enabled);
        body.put("name", data.name.clone());
        body.put("devices", data.devices.iter().cloned().map(Value::Object).collect::<Vec<_>>());
        body.put("looks", data.looks.clone());
        body.set("oldLooks", data.old_looks.clone());
        body.put("screen", data.screen.clone());
        body.set("screenSetBy", data.screen_set_by.clone());
        body.put("push", Value::Object(data.push.clone()));
        body.put("sources", Value::Object(data.sources.clone()));
        body.put("profiles", profiles(&data.profiles));
        // A relay key that was replaced is kept to take a shared space's copy back, wrapped as the
        // one in use.
        let mut team = (*data.team).clone();
        if self.keys.is_some() {
            for copy in team.list_mut("spaceCopies").iter_mut().filter(|copy| copy.at("key").is_object()) {
                let secret = wrap(copy.at("key").text("privateKey").unwrap_or_default())?;
                copy.object_mut("key").put("privateKey", secret);
            }
        }
        body.put("team", team);
        let key = match &data.relay.key {
            Some(key) => json!({"publicKey": key.public_key, "privateKey": wrap(&key.private_key)?}),
            None => Value::Null,
        };
        body.put("relay", json!({"enabled": data.relay.enabled, "url": data.relay.url, "key": key}));
        let mut text = Vec::new();
        let mut writer = serde_json::Serializer::with_formatter(&mut text, serde_json::ser::PrettyFormatter::with_indent(b" "));
        serde::Serialize::serialize(&body, &mut writer)?;
        Ok(String::from_utf8(text).unwrap_or_default())
    }
}

/// A member and all of their devices take a name.
fn name_member(data: &mut LinkData, member: &str, who: &str) {
    let team = Arc::make_mut(&mut data.team);
    if let Some(member) = team.list_mut("members").iter_mut().find(|held| held.text("id") == Some(member)) {
        member.put("name", who);
    }
    for device in data.devices.iter_mut().filter(|device| device.text("memberId") == Some(member)) {
        device.put("person", who);
    }
}

/// The steps of a write, so that a test can make any one of them fail.
pub trait Steps: Send + Sync {
    /// Called before a step: "folder", "create", "write", "sync" or "rename". An error ends the write there.
    fn before(&self, step: &'static str) -> std::io::Result<()>;
}

/// Every step is made.
pub struct Whole;

impl Steps for Whole {
    fn before(&self, _step: &'static str) -> std::io::Result<()> {
        Ok(())
    }
}

/// Writes the new file beside the old one, makes sure it is on the disk, then puts it in the old one's place: the file is the old one
/// or the new one, never half of either.
fn write(file: &Path, body: &str, steps: &dyn Steps) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(folder) = file.parent() {
        steps.before("folder")?;
        std::fs::create_dir_all(folder)?;
    }
    let half = file.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let made = (|| {
        steps.before("create")?;
        let mut open = options.open(&half)?;
        steps.before("write")?;
        open.write_all(body.as_bytes())?;
        steps.before("sync")?;
        open.sync_all()?;
        drop(open);
        steps.before("rename")?;
        bk_base::os::rename(&half, file)
    })();
    if made.is_err() {
        let _ = std::fs::remove_file(&half);
    }
    made
}

/// Reads the file. Only one that isn't there is a new identity: one that can't be read is left as
/// it is, because a new identity written over it would strand every paired phone. The second part
/// says that it is from before teams, and is to be written once.
fn load(file: &Path, keys: Option<&dyn KeyStore>) -> (LinkData, bool) {
    let locked = |why: &str| (LinkData { locked: Some(why.into()), ..LinkData::fresh(false) }, false);
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return (LinkData::fresh(true), false),
        Err(_) => return locked("unreadable"),
    };
    let Ok(saved) = serde_json::from_str::<Value>(&text) else { return locked("unreadable") };
    if saved.whole("version") != Some(1) || ["serverId", "publicKey", "privateKey"].iter().any(|key| saved.filled(key).is_none()) {
        return locked("unreadable");
    }
    match read(&saved, keys) {
        Ok(data) => (data, !saved.has("team")),
        Err(error) => locked(error.message()),
    }
}

fn read(saved: &Value, keys: Option<&dyn KeyStore>) -> Result<LinkData> {
    let wrapped = saved.truthy("wrapped");
    let reveal = |secret: &str| -> Result<String> {
        match keys {
            Some(keys) if wrapped => {
                keys.unwrap(secret).map(|text| text.expose().to_owned()).ok_or_else(|| Error::new("This computer's keychain can't open the phone link's key."))
            }
            _ if wrapped => Err(Error::new("locked")),
            _ => Ok(secret.to_owned()),
        }
    };
    let private_key = Zeroizing::new(unb64u(&reveal(saved.text("privateKey").unwrap_or_default())?).map_err(|_| Error::new("damaged"))?);
    if private_key.len() != 32 {
        refuse!("damaged");
    }
    let known = |device: &&Value| device.filled("id").is_some() && device.filled("publicKey").is_some();
    let devices = saved.list("devices").iter().filter(known).filter_map(|device| {
        let mut device = device.as_object()?.clone();
        // One from before kinds were kept gets the kind its platform makes it.
        let kind = device_kind(device.text("kind"), device.filled("platform").unwrap_or_default());
        device.put("kind", kind);
        if device.filled("memberId").is_none() {
            device.shift_remove("memberId");
        }
        Some(device)
    });
    let object = |key: &str| saved.at(key).as_object().cloned().unwrap_or_default();
    let relay = saved.at("relay");
    let relay_key = relay.at("key").as_object().and_then(|key| {
        let secret = key.text("privateKey").map(reveal).transpose().ok().flatten()?;
        RelayKey::from_value(&json!({"publicKey": key.at("publicKey"), "privateKey": secret})).filter(RelayKey::is_valid)
    });
    // A key that can't be opened is dropped: the copy it is for ends by itself.
    let mut team = team(saved.at("team"));
    for copy in team.list_mut("spaceCopies").iter_mut().filter(|copy| copy.truthy("key")) {
        let key = copy.at("key").clone();
        let secret = key.text("privateKey").and_then(|secret| reveal(secret).ok()).unwrap_or_default();
        match RelayKey::from_value(&json!({"publicKey": key.at("publicKey"), "privateKey": secret})).filter(RelayKey::is_valid) {
            Some(opened) => copy.put("key", json!({"publicKey": opened.public_key, "privateKey": opened.private_key})),
            None => copy.drop_field("key"),
        }
    }
    Ok(LinkData {
        server_id: saved.text("serverId").unwrap_or_default().into(),
        public_key: saved.text("publicKey").unwrap_or_default().into(),
        private_key,
        port: saved.whole("port").and_then(|port| u16::try_from(port).ok()).filter(|port| *port > 0).unwrap_or(DEFAULT_PORT),
        enabled: saved.yes("enabled"),
        name: saved.text("name").unwrap_or_default().into(),
        devices: devices.collect(),
        looks: Value::Object(object("looks")),
        old_looks: Some(saved.at("oldLooks").clone()).filter(Value::is_object),
        screen: saved.text("screen").filter(|mode| SCREEN_MODES.contains(mode)).unwrap_or("off").into(),
        screen_set_by: set_by(saved.at("screenSetBy")),
        relay: Relay { enabled: relay.yes("enabled"), url: relay.filled("url").unwrap_or(DEFAULT_RELAY_URL).into(), key: relay_key },
        push: object("push"),
        sources: object("sources"),
        profiles: profiles(saved.at("profiles")),
        team: Arc::new(team),
        locked: None,
    })
}
