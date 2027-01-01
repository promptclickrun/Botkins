//! The paired devices, the computer's name, phone access, the relay's switches and the screen's level,
//! as the owner's phone, the Link's own calls and the window's Settings › Phone see them.
//!
//! Follows `status`, `hostView`, `devices`, `renameDevice`, `setDevicePerson`, `revokeDevice`,
//! `removeDevice`, the relay and screen setters of desktop/desktop/link/server.mjs, and
//! desktop/desktop/phonepage.mjs.

use std::{collections::HashSet, future::Future, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_core::{Call, Registry};
use bk_linkextras::qr_path;
use bk_relay::{feature::Seams, relay::wire::clean_relay_url};
use bk_team::relay_key::room_of;

use crate::{
    host::{LinkEvent, LinkHost, Opening},
    neighbors::DesktopRoute,
    store::SCREEN_MODES,
};

const NOT_PAIRED: &str = "That device is no longer paired.";
const OWNER_ONLY: &str = "Only a paired owner phone or computer can pair a new device.";
const MANAGED: &str = "Phone access is managed by the installed Botkins app on this computer.";

/// Runs something in the background when a runtime is there, and drops it when none is.
pub(crate) fn later(work: impl Future<Output = ()> + Send + 'static) {
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(work);
    }
}

fn control_char(text: &str) -> bool {
    text.chars().any(|c| c < ' ' || c == '\u{7f}')
}

/// Whether a device counts as connected: `heard` is when it last called.
pub fn is_live(heard: &Value) -> bool {
    const LIVE_MS: i64 = 90_000;
    bk_base::json::whole(heard).is_some_and(|heard| now_ms() - heard < LIVE_MS)
}

impl LinkHost {
    // ── what is on ──────────────────────────────────────────────────────────────────────────────

    /// Whether phone access is switched on, and can be.
    pub fn enabled(&self) -> bool {
        self.store.read(|data| data.enabled && data.locked.is_none())
    }

    /// The devices that have a session that was used in the last minute and a half.
    pub fn live_devices(&self) -> HashSet<String> {
        self.edge().live().iter().filter(|(_, heard)| is_live(heard)).map(|(id, _)| id.clone()).collect()
    }

    /// Whether a device may be told on its phone: it is not a gadget or a browser and asked for routines.
    fn can_notify(&self, device: &Map) -> bool {
        !matches!(device.text("kind"), Some("gadget" | "browser"))
            && self.neighbors().push_view(device.text("id").unwrap_or_default()).is_some_and(|view| view.yes("routines"))
    }

    /// `host:port` of each way in this computer is reached, and the relay's entry last when it is on.
    pub fn hosts(&self) -> Vec<String> {
        let mut found = self.edge().status().hosts;
        if let Some(relay) = self.relay_entry() {
            found.push(relay);
        }
        found
    }

    // ── the relay ───────────────────────────────────────────────────────────────────────────────

    /// The relay as it applies now: its address, or nothing when phone access or the relay is off, or its address is bad.
    pub fn relay_settings(&self) -> Option<String> {
        let (on, url) = self.store.read(|data| (data.enabled && data.locked.is_none() && data.relay.enabled, data.relay.url.clone()));
        if on && self.goes_away() { clean_relay_url(&url).ok() } else { None }
    }

    /// The relay address to show: the one in use, or the saved one as it stands.
    pub fn relay_url(&self) -> String {
        let saved = self.store.read(|data| data.relay.url.clone());
        clean_relay_url(&saved).unwrap_or(saved)
    }

    /// The relay's entry in [`hosts`](Self::hosts): `relay!<room>@<relay's host>`.
    pub fn relay_entry(&self) -> Option<String> {
        let url = self.relay_settings()?;
        let host = url::Url::parse(&url)
            .ok()
            .and_then(|url| url.host_str().map(|host| url.port().map_or_else(|| host.to_owned(), |port| format!("{host}:{port}"))))?;
        Some(format!("relay!{}@{host}", room_of(&self.store.relay_key().public_key)))
    }

    /// Ends every session. A phone learns the relay's entry only from a session's answer, so when the entry appears, goes or
    /// changes, connected phones open a new session and learn it at once.
    pub fn end_all_sessions(&self) {
        let ids: Vec<String> = self.store.read(|data| data.devices.iter().filter_map(|device| device.text("id").map(str::to_owned)).collect());
        for id in ids {
            self.edge().end_sessions(&id);
        }
    }

    /// Changes the relay settings, saves them and applies them at once. `enabled` turns it on or off; `url` is its address
    /// (https only, or http for this computer itself).
    pub fn set_relay(self: &Arc<Self>, enabled: Option<bool>, url: Option<&Value>) -> Result<()> {
        let before = self.relay_entry();
        let url = match url {
            Some(url) => Some(clean_relay_url(&js::string(url))?),
            None => None,
        };
        self.store.change(|data| {
            if let Some(enabled) = enabled {
                data.relay.enabled = enabled;
            }
            if let Some(url) = url {
                data.relay.url = url;
            }
        })?;
        self.neighbors().apply_relay();
        self.sync_invites_later();
        // Switched off: the copies of spaces shared by link leave the relay. Back on: they are put out again.
        self.sync_space_links();
        if self.relay_entry() != before {
            self.end_all_sessions();
        }
        if let Some(enabled) = enabled {
            self.emit(&LinkEvent::RelaySetting(enabled));
        }
        self.changed();
        self.emit(&LinkEvent::Status);
        Ok(())
    }

    /// A new relay key, and so a new room. The old socket closes, the new entry is in [`hosts`](Self::hosts) at once, and the
    /// key is saved. Answers the new room.
    pub fn reset_relay(self: &Arc<Self>) -> String {
        let old = self.store.read(|data| data.relay.key.clone()).map(|key| bk_team::relay_key::key_value(&key));
        let key = self.store.reset_relay_key();
        self.neighbors().apply_relay();
        self.sync_invites_later();
        // A link's id belongs to the key: every link is a new one, and the old copies are taken back with the old key.
        self.rekey_space_links(old.as_ref());
        self.end_all_sessions();
        self.changed();
        self.emit(&LinkEvent::Status);
        room_of(&key.public_key)
    }

    // ── what the window shows ───────────────────────────────────────────────────────────────────

    /// This computer's phone access: the devices, the open code, the relay and the screen's level. The window's own page and
    /// an owner's device are shown it (`hostView` leaves out what belongs to the page's own computer).
    pub fn status(&self) -> Value {
        let edge = self.edge().status();
        let live = self.live_devices();
        let (enabled, locked, port, server_id, devices, level, set_by, name) = self.store.read(|data| {
            (
                data.enabled && data.locked.is_none(),
                data.locked.is_some(),
                data.port,
                data.server_id.clone(),
                data.devices.clone(),
                data.screen.clone(),
                data.screen_set_by.clone(),
                data.shown_name(),
            )
        });
        let mut out = Map::new();
        out.put("enabled", enabled);
        if locked {
            out.put("locked", true);
        }
        out.put("listening", edge.listening);
        out.put("port", if edge.listening && edge.port > 0 { edge.port } else { port });
        out.put("name", name);
        out.put("serverId", server_id);
        out.put("addresses", if edge.listening { edge.addresses.clone() } else { Vec::new() });
        let shown: Vec<Value> = devices
            .iter()
            .map(|device| {
                let mut shown = device.clone();
                shown.drop_field("publicKey");
                shown.drop_field("profile");
                shown.put("connected", live.contains(device.text("id").unwrap_or_default()));
                shown.put("canNotify", self.can_notify(device));
                Value::Object(shown)
            })
            .collect();
        out.put("devices", shown);
        out.put(
            "pairing",
            edge.pairing
                .as_ref()
                .map_or(Value::Null, |pairing| json!({"code": pairing.at("code"), "expiresAt": pairing.at("expiresAt"), "url": pairing.at("url")})),
        );
        let mut relay = json!({"enabled": self.relay_settings().is_some(), "connected": edge.relay_connected, "url": self.relay_url()});
        if edge.relay_problem.as_deref() == Some("taken") {
            relay.put("problem", "taken");
        }
        out.put("relay", relay);
        out.put("peer", self.neighbors().peer_status());
        // The phones that get notifications, and what each allows bots to use.
        out.put("push", self.neighbors().push_status());
        let sources: Map = devices.iter().filter_map(|device| device.text("id")).map(|id| (id.to_owned(), self.store.sources(id))).collect();
        out.put("sources", sources);
        let mut screen = json!({"mode": level});
        screen.set("setBy", set_by);
        let viewers: Vec<Value> = self
            .neighbors()
            .screen_viewers()
            .into_iter()
            .map(|viewer| {
                let name = self
                    .store
                    .device(viewer.text("deviceId").unwrap_or_default())
                    .and_then(|device| device.text("name").map(str::to_owned))
                    .unwrap_or_else(|| "Phone".into());
                json!({"deviceId": viewer.at("deviceId"), "name": name, "since": viewer.at("since")})
            })
            .collect();
        screen.put("viewers", viewers);
        out.put("screen", screen);
        Value::Object(out)
    }

    /// Refuses unless `asking` is an owner's own phone or computer: not a gadget, a browser or a member's device, and not
    /// while the file can't be used. `None` is this computer's own window.
    pub fn assert_trusted_owner_device(&self, asking: Option<&str>) -> Result<()> {
        if self.store.read(|data| data.locked.is_some()) {
            refuse!("{MANAGED}");
        }
        let Some(asking) = asking else { return Ok(()) };
        match self.store.device(asking) {
            Some(device) if device.filled("memberId").is_none() && !matches!(device.text("kind"), Some("gadget" | "browser")) => Ok(()),
            _ => Err(Error::new(OWNER_ONLY)),
        }
    }

    /// This computer's phone access as an owner's own device is shown it ("owner-host-v1"): what its Settings › Phones
    /// page shows, less what belongs to that page's own computer. No key, no notification address, no relay room.
    pub fn host_view(&self, asking: Option<&str>) -> Result<Value> {
        self.assert_trusted_owner_device(asking)?;
        let mut rest = self.status();
        rest.drop_field("serverId");
        let relay = rest.at("relay").clone();
        let push = rest.at("push").clone();
        rest.drop_field("relay");
        rest.drop_field("push");
        let devices: Vec<Value> = rest
            .list("devices")
            .iter()
            .map(|device| {
                let mut shown = device.as_object().cloned().unwrap_or_default();
                shown.drop_field("presenceKey");
                shown.drop_field("admin");
                if shown.text("kind") == Some("gadget") {
                    let stored = self.store.device(shown.text("id").unwrap_or_default()).unwrap_or_default();
                    shown.put("gadget", self.neighbors().gadget_view(&stored));
                }
                if asking.is_some() && shown.text("id") == asking {
                    shown.put("current", true);
                }
                Value::Object(shown)
            })
            .collect();
        let pairing = match rest.at("pairing") {
            Value::Null => Value::Null,
            pairing => {
                let url = pairing.text("url").unwrap_or_default();
                json!({"code": pairing.at("code"), "expiresAt": pairing.at("expiresAt"), "url": url, "qr": qr_of(url)})
            }
        };
        rest.put("devices", devices);
        rest.put("pairing", pairing);
        rest.put(
            "push",
            push.as_array().map_or_else(Vec::new, |list| {
                list.iter().map(|item| json!({"deviceId": item.at("deviceId"), "name": item.at("name"), "prefs": item.at("prefs")})).collect()
            }),
        );
        let mut shown = json!({"enabled": relay.yes("enabled"), "connected": relay.yes("connected")});
        if relay.text("problem") == Some("taken") {
            shown.put("problem", "taken");
        }
        rest.put("relay", shown);
        rest.put("canSetPerson", true);
        rest.put("gadgetSettings", true);
        if self.neighbors().headless() {
            rest.put("headless", true);
        }
        Ok(rest)
    }

    /// The paired devices as a client is told of them: never a key or a notification address. `asking` marks the one that asks.
    pub fn devices(&self, asking: Option<&str>) -> Value {
        let live = self.live_devices();
        let devices = self.store.read(|data| data.devices.clone());
        Value::Array(
            devices
                .iter()
                .map(|device| {
                    let id = device.text("id").unwrap_or_default();
                    let mut shown = Map::new();
                    shown.put("id", id);
                    shown.put("name", device.at("name").clone());
                    if let Some(person) = device.filled("person") {
                        shown.put("person", person);
                    }
                    shown.put("platform", device.at("platform").clone());
                    shown.put("kind", device.at("kind").clone());
                    // A gadget's board and firmware, as it said them, and the bot it talks with.
                    if device.text("kind") == Some("gadget") {
                        shown.put("gadget", self.neighbors().gadget_view(device));
                    }
                    shown.put("createdAt", device.at("createdAt").clone());
                    shown.put("lastSeenAt", device.at("lastSeenAt").clone());
                    shown.put("connected", live.contains(id));
                    shown.put("canNotify", self.can_notify(device));
                    if asking == Some(id) {
                        shown.put("current", true);
                    }
                    Value::Object(shown)
                })
                .collect(),
        )
    }

    /// The non-gadget paired devices of one member, for their `team.me.devices` view.
    pub fn member_devices(&self, member: &str) -> Vec<Value> {
        let live = self.live_devices();
        let devices = self.store.read(|data| data.devices.clone());
        devices
            .iter()
            .filter(|device| device.text("memberId") == Some(member) && device.text("kind") != Some("gadget"))
            .map(|device| {
                let id = device.text("id").unwrap_or_default();
                let notify = self.neighbors().push_view(id).is_some_and(|view| view.yes("routines"));
                json!({"id": id, "name": device.at("name"), "kind": device.at("kind"), "platform": device.at("platform"), "connected": live.contains(id), "canNotify": notify})
            })
            .collect()
    }

    // ── changing a device ───────────────────────────────────────────────────────────────────────

    fn known_device(&self, id: &Value) -> Result<String> {
        match id.as_str() {
            Some(id) if self.store.device(id).is_some() => Ok(id.to_owned()),
            _ => Err(Error::new(NOT_PAIRED)),
        }
    }

    /// A paired device under another name, as a client asks it. Answers the list.
    pub fn rename_device(&self, id: &Value, name: &Value, asking: Option<&str>) -> Result<Value> {
        let id = self.known_device(id)?;
        let Some(name) = name.as_str().filter(|name| !js::trim(name).is_empty() && js::len(name) <= 200) else { refuse!("Give the device a name.") };
        self.store.rename_device(&id, &Value::from(name))?;
        self.changed();
        self.emit(&LinkEvent::Status);
        Ok(self.devices(asking))
    }

    /// Names the person a paired device belongs to ("Jordan"); its `name` stays the device's. A member's device names the member.
    pub fn set_device_person(&self, id: &Value, person: &Value, asking: Option<&str>) -> Result<Value> {
        let id = match id.as_str().and_then(|id| self.store.device(id).map(|device| (id.to_owned(), device))) {
            Some(found) => found,
            None => refuse!("{NOT_PAIRED}"),
        };
        let named = person.as_str().is_some_and(|text| crate::store::person_name(person).is_some() && js::len(text) <= 200);
        if !named {
            refuse!("Give the person a name.");
        }
        self.store.set_person(&id.0, person)?;
        self.changed();
        if id.1.filled("memberId").is_some() {
            self.team_changed();
        }
        self.emit(&LinkEvent::Status);
        Ok(self.devices(asking))
    }

    /// A client removes a paired device: another one, or itself (the same as unpairing). The others are not touched. Answers
    /// the devices that are left.
    pub fn revoke_device(&self, id: &Value, asking: Option<&str>) -> Result<Value> {
        let id = self.known_device(id)?;
        // The answer is made first: a device that removes itself has no session to be answered on afterwards.
        let left: Vec<Value> =
            self.devices(asking).as_array().cloned().unwrap_or_default().into_iter().filter(|device| device.text("id") != Some(id.as_str())).collect();
        self.forget_device(&id, false)?;
        self.changed();
        Ok(Value::Array(left))
    }

    /// Forgets a device: its sessions end, and what it set up goes with it. `keep_profile_binding` leaves the profile's
    /// grant as it is (the profile itself removed the device).
    pub fn forget_device(&self, id: &str, keep_profile_binding: bool) -> Result<bool> {
        let device = self.store.device(id);
        let removed = self.store.remove_device(id);
        // Its sessions end at once, whether or not the removal could be kept: a device that was told to go must not stay in.
        self.edge().end_sessions(id);
        let removed = removed?;
        if removed
            && let Some(device) = &device
            && device.has("profile")
            && !device.at("profile").is_null()
            && !keep_profile_binding
        {
            self.tombstone_profile_device(device);
        }
        self.neighbors().forget_device(id);
        if removed {
            if let Ok(ws) = self.ws() {
                ws.tell(bk_core::Event::Told { name: "device.removed", about: json!({"deviceId": id}) });
            }
            self.edge().configure();
            self.share_team();
            self.changed();
            self.emit(&LinkEvent::Status);
        }
        Ok(removed)
    }

    /// A phone asks to be forgotten: answered first, then it goes. A member who leaves from their last device leaves the team.
    pub fn unpair(self: &Arc<Self>, device: &str) {
        let member = self.store.device(device).and_then(|device| device.filled("memberId").map(str::to_owned));
        if let Err(error) = self.forget_device(device, false) {
            tracing::warn!("link: {error}");
            return;
        }
        let Some(member) = member else { return };
        let (has_device, on_team) = self.store.read(|data| {
            (
                data.devices.iter().any(|held| held.text("memberId") == Some(&member)),
                data.team.list("members").iter().any(|held| held.text("id") == Some(&member)),
            )
        });
        if !has_device
            && on_team
            && let Err(error) = self.remove_member(&member)
        {
            tracing::warn!("link: {error}");
        }
    }

    // ── this computer ───────────────────────────────────────────────────────────────────────────

    /// Gives this computer a name (empty goes back to the system's).
    pub fn set_name(&self, name: &Value) -> Result<()> {
        let text = if name.is_null() { String::new() } else { js::string(name) };
        let text = js::head(js::trim(&text), 60).to_owned();
        self.store.change(|data| data.name = text)?;
        self.named();
        Ok(())
    }

    /// Names this computer as long as nobody has.
    pub fn suggest_name(&self, name: &str) -> Result<()> {
        let text = js::head(js::trim(name), 60).to_owned();
        let taken = self.store.change(|data| {
            let free = data.name.is_empty();
            if free {
                data.name = text;
            }
            free
        })?;
        if taken {
            self.named();
        }
        Ok(())
    }

    fn named(&self) {
        self.changed();
        self.emit(&LinkEvent::Status);
    }

    /// A new name for this computer, from the owner on another device. Answers `{ name }`.
    pub fn rename_host(&self, name: &Value) -> Result<Value> {
        let clean = name.as_str().map(js::trim).unwrap_or_default();
        if clean.is_empty() || js::len(clean) > 60 || control_char(clean) {
            refuse!("Give the computer a name of up to 60 characters.");
        }
        if self.store.read(|data| data.locked.is_some()) {
            refuse!("This computer's name can't be changed right now.");
        }
        if self.store.read(|data| data.name != clean) {
            self.set_name(&Value::from(clean))?;
            self.emit(&LinkEvent::Renamed(clean.to_owned()));
            self.neighbors().renamed(clean);
        }
        Ok(json!({"name": self.store.name()}))
    }

    /// What phones may do with the screen: "off", "view" or "control". Set on the computer itself, it carries no phone's name.
    pub fn set_screen_mode(&self, mode: &str) -> Result<()> {
        if !SCREEN_MODES.contains(&mode) {
            refuse!("The screen can be off, view or control.");
        }
        self.apply_screen(mode, None)
    }

    /// Sets the level and who set it (`by`: a phone, on a headless host; none: this computer). Every open ticket ends.
    pub fn apply_screen(&self, mode: &str, by: Option<Value>) -> Result<()> {
        self.store.change(|data| {
            data.screen = mode.to_owned();
            data.screen_set_by = by;
        })?;
        self.neighbors().screen_mode_changed();
        self.changed();
        self.emit(&LinkEvent::Status);
        Ok(())
    }

    /// Admin mode for one owner device. Answers what it is now.
    pub fn set_admin_mode(&self, device: &str, on: &Value) -> Result<bool> {
        let on = on == &Value::Bool(true);
        if !self.store.set_admin(device, on)? {
            refuse!("Only the owner's own devices have Admin mode.");
        }
        self.team_changed();
        Ok(on)
    }

    /// Switches phone access on or off. On: the edge listens first, and it is saved as on only once that worked.
    pub async fn set_enabled(self: &Arc<Self>, on: bool) -> Result<()> {
        if self.store.read(|data| data.locked.is_some()) {
            refuse!("This computer's phone link can't be opened here.");
        }
        if on {
            let _opening = Opening::begin(self);
            self.edge().open().await?;
            self.store.change(|data| data.enabled = true)?;
        } else {
            self.store.change(|data| data.enabled = false)?;
            self.cancel_pairing();
        }
        self.edge().configure();
        self.neighbors().apply_relay();
        self.sync_invites_later();
        self.sync_space_links();
        self.emit(&LinkEvent::Status);
        Ok(())
    }

    // ── pairing, from the owner's device and the window ─────────────────────────────────────────

    /// Opens a pairing code for a few minutes, or for as long as is asked. Only one is open at a time. Answers
    /// `{ code, expiresAt, url }`.
    pub async fn start_pairing(&self, minutes: Option<i64>) -> Result<Value> {
        if !self.edge().status().listening {
            refuse!("Turn on phone access first.");
        }
        let ttl = minutes.filter(|minutes| *minutes > 0).map(|minutes| minutes.unsigned_abs() * 60_000);
        let pairing = self.edge().start_pairing(ttl).await?;
        self.emit(&LinkEvent::Status);
        Ok(json!({"code": pairing.at("code"), "expiresAt": pairing.at("expiresAt"), "url": pairing.at("url")}))
    }

    pub fn cancel_pairing(&self) {
        if self.edge().status().pairing.is_some() {
            self.edge().cancel_pairing();
            self.emit(&LinkEvent::Status);
        }
    }

    /// Opens a single-use pairing code from a trusted owner device ("device-pairing-v1").
    pub async fn start_remote_pairing(&self, asking: Option<&str>) -> Result<Value> {
        self.assert_trusted_owner_device(asking)?;
        let mut pairing = self.start_pairing(None).await?;
        let edge = self.edge().status();
        pairing.put("name", self.store.name());
        pairing.put("port", if edge.listening { edge.port } else { self.store.read(|data| data.port) });
        pairing.put("addresses", if edge.listening { edge.addresses } else { Vec::new() });
        pairing.put("relay", self.relay_settings().is_some());
        Ok(pairing)
    }

    /// Cancels an open pairing code from a trusted owner device.
    pub fn cancel_remote_pairing(&self, asking: Option<&str>) -> Result<Value> {
        self.assert_trusted_owner_device(asking)?;
        self.cancel_pairing();
        Ok(json!({"ok": true}))
    }

    // ── Settings › Phone ────────────────────────────────────────────────────────────────────────

    /// What Settings › Phone is shown. The pairing's QR code is a path the page draws in an `<svg>`. Nothing here is a key or
    /// names one: not the link's, and of the relay only whether it is on, whether the connection is up, and a problem the
    /// person can act on. `managed`: phone access is the headless host's to manage.
    pub fn phone_link(&self, managed: bool) -> Value {
        let mut rest = self.status();
        rest.drop_field("serverId");
        let relay = rest.at("relay").clone();
        rest.drop_field("relay");
        let caps = self.neighbors().capabilities();
        let gadget_settings = caps.iter().any(|name| name == "gadget-settings-v1");
        if gadget_settings {
            let devices: Vec<Value> = rest
                .list("devices")
                .iter()
                .map(|device| {
                    let mut shown = device.clone();
                    if shown.text("kind") == Some("gadget") {
                        let stored = self.store.device(shown.text("id").unwrap_or_default()).unwrap_or_default();
                        shown.put("gadget", self.neighbors().gadget_view(&stored));
                    }
                    shown
                })
                .collect();
            rest.put("devices", devices);
        }
        rest.put("canSetPerson", caps.iter().any(|name| name == "device-person-v1"));
        if gadget_settings {
            rest.put("gadgetSettings", true);
        }
        if managed {
            rest.put("managed", true);
        }
        let devices: Vec<Value> = rest.list("devices").to_vec();
        let screen = self.neighbors().screen_status(rest.at("screen"), &devices);
        rest.put("screen", screen);
        rest.put("nearby", self.neighbors().nearby());
        let mut shown = json!({"enabled": relay.yes("enabled"), "connected": relay.yes("connected")});
        if relay.text("problem") == Some("taken") {
            shown.put("problem", "taken");
        }
        rest.put("relay", shown);
        if let Some(pairing) = rest.at("pairing").as_object().cloned() {
            let mut pairing = pairing;
            let qr = qr_of(pairing.text("url").unwrap_or_default());
            pairing.put("qr", qr);
            rest.put("pairing", pairing);
        }
        rest
    }
}

/// The code's picture as the page draws it: `{ size, d }`.
fn qr_of(url: &str) -> Value {
    match qr_path(url, 3, "M") {
        Ok((size, d)) => json!({"size": size, "d": d}),
        Err(_) => Value::Null,
    }
}

/// Gives the relay's calls (`bk_relay::feature`) the rest of what they ask the host.
pub struct LinkSeams(pub Arc<LinkHost>);

impl Seams for LinkSeams {
    fn assert_trusted_owner_device(&self, device_id: &str) -> Result<()> {
        self.0.assert_trusted_owner_device(Some(device_id))
    }
    fn set_relay(&self, enabled: bool) -> Result<()> {
        self.0.set_relay(Some(enabled), None)
    }
    fn reset_relay(&self) -> Result<()> {
        self.0.reset_relay();
        Ok(())
    }
    fn host_view(&self, device_id: &str) -> Result<Value> {
        self.0.host_view(Some(device_id))
    }
}

fn asking(call: &Call) -> Option<&str> {
    call.caller.device.as_ref().map(|device| device.id.as_str())
}

fn the_device(call: &Call) -> Result<String> {
    asking(call).map(str::to_owned).ok_or_else(|| Error::new("This call comes from a paired device."))
}

/// A window handler's id or name, as `String(value)` makes it.
fn text_of(call: &Call, index: usize) -> String {
    call.args.string(index)
}

async fn enrollment(host: &LinkHost, call: &Call) -> Result<Value> {
    let Some(id) = asking(call) else { refuse!("Enroll from the paired desktop app.") };
    let args = call.args.0.as_slice();
    let management = match args {
        [Value::String(op), Value::String(server)] if op == "list" => Some((server, None)),
        [Value::String(op), Value::String(server), Value::String(target)] if op == "revoke" => Some((server, Some(target.as_str()))),
        _ => None,
    };
    if let Some((server, revoke)) = management {
        let (mut desktops, changed) = host.store.own_desktops(id, &call.caller.person, server, revoke)?;
        if let Some(target) = revoke.filter(|_| changed) {
            // Cancel pending requests and invalidate session-bound approvals. Keep the pairing.
            host.edge().end_sessions(target);
            host.changed();
            host.emit(&LinkEvent::Status);
        }
        let live = host.live_devices();
        for row in &mut desktops {
            let device = row.text("id").unwrap_or_default();
            let connected = live.contains(device);
            if connected && row.yes("enrolled") && row.text("platform") == Some("darwin") {
                let bots = host.neighbors().desktop_calendar_bots(device, &call.caller.person);
                row.put("calendarBots", json!(bots));
            }
            row.put("connected", connected);
        }
        return Ok(Value::Array(desktops));
    }
    if let [Value::String(op), Value::String(pin)] = args
        && op == "route"
    {
        let check = || -> Result<()> {
            let status = host.store.desktop_enrollment(id, &call.caller.person, "status")?;
            if !call.caller.is_owner() || status.yes("member") || !status.yes("enrolled") {
                refuse!("Check the connection from an enrolled owner desktop.");
            }
            Ok(())
        };
        check()?;
        if pin.len() != 64 || !pin.bytes().all(|b| b.is_ascii_hexdigit()) {
            refuse!("Choose a paired computer.");
        }
        let route =
            tokio::time::timeout(std::time::Duration::from_secs(7), host.neighbors().desktop_route(pin.clone())).await.unwrap_or(DesktopRoute::Unreachable);
        check()?;
        return Ok(json!({"route":route}));
    }
    let [Value::String(op)] = args else { refuse!("Choose status, enroll or disconnect.") };
    let status = host.store.desktop_enrollment(id, &call.caller.person, op)?;
    if op != "status" {
        host.changed();
        host.emit(&LinkEvent::Status);
    }
    Ok(status)
}

/// Registers the calls of paired devices and of Settings › Phone.
pub(crate) fn install(host: &Arc<LinkHost>, registry: &mut Registry, managed: bool) {
    let h = host.clone();
    registry.call("link.device.enrollment", move |call| {
        let h = h.clone();
        async move { enrollment(&h, &call).await }
    });
    let h = host.clone();
    registry.answer("link.devices.list", move |call| Ok(h.devices(asking(call))));
    let h = host.clone();
    registry.answer("link.devices.rename", move |call| h.rename_device(call.args.at(0), call.args.at(1), asking(call)));
    let h = host.clone();
    registry.answer("link.devices.setPerson", move |call| h.set_device_person(call.args.at(0), call.args.at(1), asking(call)));
    let h = host.clone();
    registry.answer("link.devices.remove", move |call| h.revoke_device(call.args.at(0), asking(call)));
    let h = host.clone();
    registry.call("link.devices.pairStart", move |call| {
        let h = h.clone();
        async move { h.start_remote_pairing(asking(&call)).await }
    });
    let h = host.clone();
    registry.answer("link.devices.pairCancel", move |call| h.cancel_remote_pairing(asking(call)));
    let h = host.clone();
    registry.answer("link.host.rename", move |call| h.rename_host(call.args.at(0)));
    let h = host.clone();
    registry.answer("link.host.status", move |call| h.host_view(asking(call)));
    // Turning the screen off from an owner's own computer or phone: taking access away is always one step. Turning it on is
    // not here: it widens what devices may do with this screen, so it stays with this computer's own window, or a phone's
    // presence-checked grant on a headless host.
    let h = host.clone();
    registry.answer("link.host.setScreen", move |call| {
        if call.args.at(0) != &json!("off") {
            if h.neighbors().headless() {
                refuse!("Turn the screen on from your phone, which confirms it is you.");
            }
            refuse!("Turn the screen on at {}. Turning it off works from here.", h.store.name());
        }
        h.assert_trusted_owner_device(asking(call))?;
        let by = asking(call).and_then(|id| h.store.device(id)).map(|device| json!({"deviceId": device.at("id"), "name": device.at("name"), "at": now_ms()}));
        h.apply_screen("off", by)?;
        h.host_view(asking(call))
    });
    let h = host.clone();
    registry.answer("link.team.setAdminMode", move |call| Ok(Value::Bool(h.set_admin_mode(&the_device(call)?, call.args.at(0))?)));
    // Answered first; the phone is forgotten right after.
    let h = host.clone();
    registry.answer("link.unpair", move |call| {
        let id = the_device(call)?;
        let h = h.clone();
        later(async move {
            tokio::task::yield_now().await;
            h.unpair(&id);
        });
        Ok(Value::Bool(true))
    });

    // The window's Settings › Phone. A phone makes none of these calls.
    let editable = move |managed: bool| -> Result<()> {
        if managed {
            refuse!("Manage phone access on the headless host.");
        }
        Ok(())
    };
    let h = host.clone();
    registry.answer("phoneLink", move |_| Ok(h.phone_link(managed)));
    let h = host.clone();
    registry.call("setPhoneLink", move |call| {
        let h = h.clone();
        async move {
            editable(managed)?;
            h.set_enabled(call.args.at(0) == &Value::Bool(true)).await?;
            Ok(h.phone_link(managed))
        }
    });
    let h = host.clone();
    registry.call("startPhonePairing", move |_| {
        let h = h.clone();
        async move {
            editable(managed)?;
            h.start_pairing(None).await?;
            Ok(h.phone_link(managed))
        }
    });
    let h = host.clone();
    registry.answer("cancelPhonePairing", move |_| {
        editable(managed)?;
        h.cancel_pairing();
        Ok(Value::Null)
    });
    let h = host.clone();
    registry.answer("removePhone", move |call| {
        editable(managed)?;
        h.forget_device(&text_of(call, 0), false)?;
        Ok(Value::Null)
    });
    let h = host.clone();
    registry.answer("renamePhone", move |call| {
        editable(managed)?;
        let name = if call.args.at(1).is_null() { String::new() } else { text_of(call, 1) };
        h.rename_device(&Value::from(text_of(call, 0)), &Value::from(name), None)?;
        Ok(Value::Null)
    });
    let h = host.clone();
    registry.answer("setPhonePerson", move |call| {
        editable(managed)?;
        h.set_device_person(call.args.at(0), call.args.at(1), None)?;
        Ok(Value::Null)
    });
    let h = host.clone();
    registry.answer("renamePhoneLinkComputer", move |call| {
        editable(managed)?;
        h.set_name(call.args.at(0))?;
        Ok(Value::Null)
    });
    let h = host.clone();
    registry.answer("configureGadget", move |call| {
        editable(managed)?;
        h.neighbors().configure_gadget(&text_of(call, 0), call.args.at(1))?;
        Ok(h.phone_link(managed))
    });
    let h = host.clone();
    registry.answer("gadgetWifi", move |call| {
        editable(managed)?;
        h.neighbors().gadget_wifi(&text_of(call, 0), call.args.at(1))?;
        Ok(h.phone_link(managed))
    });
    let h = host.clone();
    registry.answer("restartGadget", move |call| {
        editable(managed)?;
        h.neighbors().restart_gadget(&text_of(call, 0))?;
        Ok(h.phone_link(managed))
    });
    let h = host.clone();
    registry.answer("setPhoneScreen", move |call| {
        editable(managed)?;
        h.set_screen_mode(&text_of(call, 0))?;
        Ok(h.phone_link(managed))
    });
    let h = host.clone();
    registry.call("allowLocalNetwork", move |_| {
        let h = h.clone();
        async move {
            h.neighbors().allow_local_network().await?;
            Ok(h.phone_link(managed))
        }
    });
    let h = host.clone();
    registry.call("requestScreenPermission", move |call| {
        let h = h.clone();
        async move {
            h.neighbors().request_screen_permission(&text_of(&call, 0)).await?;
            Ok(h.phone_link(managed))
        }
    });
    // Away from home, on or off. It is saved and applies at once. Turning it on needs phone access on, because the relay
    // only runs then; turning it off is always allowed.
    let h = host.clone();
    registry.answer("setPhoneRelay", move |call| {
        editable(managed)?;
        let on = call.args.at(0) == &Value::Bool(true);
        if on && !h.enabled() {
            refuse!("Turn on phone access first.");
        }
        h.set_relay(Some(on), None)?;
        Ok(h.phone_link(managed))
    });
    let h = host.clone();
    registry.answer("resetPhoneRelay", move |_| {
        editable(managed)?;
        h.reset_relay();
        Ok(h.phone_link(managed))
    });
}
