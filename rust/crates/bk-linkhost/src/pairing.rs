//! What the Link decides when a phone knows the pairing code, or asks to join the team.
//!
//! The edge (`bk-gate`) does the key agreement and opens the sealed box, so a key or a code is never
//! seen here beyond the invite's own code, which opens the box of a join request. What this file gets
//! is what was inside the box; what it gives is what goes into the sealed answer.
//!
//! Follows `pair`, `join`, `approve` and `deny` of desktop/desktop/link/server.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_core::OWNER;
use bk_link::crypto::{b64u, unb64u};
use bk_linkextras::clean_presence_key;
use bk_team::{roles::new_invite_code, team_events::append_event};

use crate::{
    host::{LinkEvent, LinkHost},
    store::{NewDevice, device_kind, person_name, push_device},
};

/// Pending requests the team holds at most, so a stranger with an invite can't fill the owner's list.
pub const JOIN_PENDING_MAX: usize = 50;
/// Wrong codes one source may try before it is told to wait.
pub const JOIN_TRIES_PER_SOURCE: u32 = 8;
/// Sources whose tries are remembered; the oldest are forgotten first.
const MAX_SOURCES: usize = 256;

/// What the Link refuses, in the words the edge answers with: an HTTP status and a short code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub code: &'static str,
}

const fn refused(status: u16, code: &'static str) -> Refusal {
    Refusal { status, code }
}

/// What came of keeping a new join request.
enum Kept {
    Made,
    /// Somebody with the same key asked first: this is their request.
    Already(Value),
    Closed,
    Full,
}

/// What the edge gives of a join request: the sealed box, and a way to open it under an invite's code.
///
/// The edge has already agreed a key with the phone's public key (32 bytes) and answers 400 `bad_key`
/// itself when that fails. The box is opened under `hkdf(shared, code, "botkins-join-v1")` with the
/// aad `"join:" + serverId`, so each live invite is one try.
pub trait JoinBox {
    /// The phone's public key, base64url of its 32 bytes.
    fn public_key(&self) -> &str;
    /// What the box holds when it opens under this invite code: `{ name, person?, platform, kind, presenceKey? }`.
    fn open(&self, code: &str) -> Option<Value>;
}

/// The answer to a join request: seal `answer` under `hkdf(shared, code, "botkins-join-v1")` with the aad
/// `"joined:" + serverId`. The code is the invite's, and goes nowhere else.
#[derive(Clone, Debug, PartialEq)]
pub struct Joined {
    pub code: String,
    pub answer: Value,
}

fn plain_text(value: &Value, usual: &str, most: usize) -> String {
    let text = if bk_base::json::truthy(value) { js::string(value) } else { usual.to_owned() };
    let cleaned: String = text.chars().map(|c| if c < ' ' || c == '\u{7f}' { ' ' } else { c }).collect();
    js::head(js::trim(&cleaned), most).to_owned()
}

/// A device as a window or an owner's phone hears of it: never a key.
fn visible(device: &Map) -> Value {
    let mut shown = device.clone();
    for key in ["publicKey", "presenceKey", "profile"] {
        shown.drop_field(key);
    }
    Value::Object(shown)
}

impl LinkHost {
    /// A phone that knew the pairing code becomes a device (the edge checked the code, counted wrong tries and closed
    /// the code after enough of them). `hello` is what its sealed box held: `{ name, platform, kind, person, presenceKey }`.
    /// `public_key` is the phone's key, 32 bytes; an earlier entry with the same key is replaced. `direct`: the request came
    /// straight over HTTP or through this server's own relay, which is the only way a phone's presence key is kept.
    ///
    /// Answers what goes into the sealed reply (aad `"paired:" + serverId`): `{ device, serverId, name, hosts }`. The device
    /// is never the member of a team: a pairing code is the owner's.
    pub fn paired(&self, hello: &Value, public_key: &[u8], direct: bool) -> Result<Value> {
        let key = b64u(public_key);
        let old: Vec<String> = self.store.read(|data| {
            data.devices
                .iter()
                .filter(|device| device.text("publicKey") == Some(key.as_str()))
                .filter_map(|device| device.text("id").map(str::to_owned))
                .collect()
        });
        for id in old {
            self.forget_device(&id, false)?;
        }
        let falsy_to_empty = |field: &str| if bk_base::json::truthy(hello.at(field)) { js::string(hello.at(field)) } else { String::new() };
        let device = self
            .store
            .add_device(NewDevice {
                name: falsy_to_empty("name"),
                platform: falsy_to_empty("platform"),
                kind: hello.text("kind").map(str::to_owned),
                public_key: key,
                presence_key: direct.then(|| clean_presence_key(hello.at("presenceKey")).map(str::to_owned)).flatten(),
                member_id: None,
                person: hello.at("person").clone(),
                profile: Value::Null,
            })
            .map_err(|error| Error::system(error.message()))?;
        self.edge().cancel_pairing();
        self.edge().configure();
        // The list of paired devices is part of what phones are sent: it has one more now.
        self.changed();
        self.emit(&LinkEvent::Paired(visible(&device)));
        self.emit(&LinkEvent::Status);
        let (server_id, name) = (self.store.read(|data| data.server_id.clone()), self.store.name());
        Ok(json!({"device": device.at("id"), "serverId": server_id, "name": name, "hosts": self.hosts()}))
    }

    /// A phone with a team invite's code asks to join. `source` is who asks (an address, or the relay's tag for the sender),
    /// `direct` as for [`paired`](Self::paired). Wrong codes are counted for the source; one that used its tries is told to wait.
    ///
    /// Answers `Joined`: what goes into the sealed reply, and the invite's code that seals it. A request that already exists
    /// (the same key) is answered again with where it stands: `{ status: "pending", requestId, team: { name } }`,
    /// `{ status: "denied" }` or `{ status: "approved", device, serverId, name, hosts }`.
    pub fn join(&self, message: &dyn JoinBox, source: &str, direct: bool) -> std::result::Result<Joined, Refusal> {
        self.prune_team_requests();
        let public_key = message.public_key();
        let owner =
            self.store.read(|data| data.devices.iter().any(|device| device.filled("memberId").is_none() && device.text("publicKey") == Some(public_key)));
        if owner {
            return Err(refused(409, "join_owner"));
        }
        let team = self.store.team();
        let existing = team.list("requests").iter().find(|request| request.text("publicKey") == Some(public_key)).cloned();
        let request = match existing {
            Some(request) => {
                let code = request.text("code").unwrap_or_default();
                if message.open(code).is_none() {
                    return Err(refused(403, "join_closed"));
                }
                request
            }
            None => self.new_join_request(message, source, direct)?,
        };
        let server_id = self.store.read(|data| data.server_id.clone());
        let code = request.text("code").unwrap_or_default().to_owned();
        let answer = match request.text("status") {
            Some("denied") => json!({"status": "denied"}),
            Some("approved") => {
                json!({"status": "approved", "device": request.at("deviceId"), "serverId": server_id, "name": self.store.name(), "hosts": self.hosts()})
            }
            _ => json!({"status": "pending", "requestId": request.at("id"), "team": {"name": self.store.team().at("name")}}),
        };
        Ok(Joined { code, answer })
    }

    fn new_join_request(&self, message: &dyn JoinBox, source: &str, direct: bool) -> std::result::Result<Value, Refusal> {
        let tries = || self.team_memory.join_tries.lock().get(source).copied().unwrap_or(0);
        if tries() >= JOIN_TRIES_PER_SOURCE {
            return Err(refused(429, "join_wait"));
        }
        let team = self.store.team();
        let found = team
            .list("invites")
            .iter()
            .filter(|invite| self.live_invite(invite))
            .find_map(|invite| message.open(invite.text("code").unwrap_or_default()).map(|hello| (invite.clone(), hello)));
        let Some((invite, hello)) = found else {
            let used = tries() + 1;
            let mut held = self.team_memory.join_tries.lock();
            held.insert(source.to_owned(), used);
            if held.len() > MAX_SOURCES {
                held.shift_remove_index(0);
            }
            return Err(if used >= JOIN_TRIES_PER_SOURCE { refused(429, "join_wait") } else { refused(403, "join_closed") });
        };
        let at = now_ms();
        let mut request = Map::new();
        request.put("id", format!("q_{}", new_invite_code()));
        request.put("status", "pending");
        request.put("publicKey", message.public_key());
        request.put("code", invite.at("code").clone());
        let name = plain_text(hello.at("name"), "Team member", 60);
        request.put("name", if name.is_empty() { "Team member".to_owned() } else { name });
        if let Some(person) = person_name(hello.at("person")) {
            request.put("person", person);
        }
        request.put("platform", js::head(&plain_text_keep(hello.at("platform")), 20));
        request.put("kind", device_kind(hello.text("kind"), &plain_text_keep(hello.at("platform"))));
        request.put("presenceKey", if direct { clean_presence_key(hello.at("presenceKey")).map_or(Value::Null, Value::from) } else { Value::Null });
        request.put("groupId", invite.at("groupId").clone());
        request.put("inviteId", invite.at("id").clone());
        request.put("at", at);
        let request = Value::Object(request);
        // What was looked at is looked at again as the request is kept, so two joins at once of one key make one request, and an
        // invite that ran out or was taken back a moment ago lets nobody in.
        let kept = self
            .store
            .commit(|data| {
                let team = Arc::make_mut(&mut data.team);
                if let Some(held) = team.list("requests").iter().find(|held| held.text("publicKey") == request.text("publicKey")) {
                    return Ok(Kept::Already(held.clone()));
                }
                let live = team.list("invites").iter().find(|held| held.at("id") == invite.at("id")).is_some_and(|held| self.live_invite(held));
                if !live {
                    return Ok(Kept::Closed);
                }
                if team.list("requests").iter().filter(|item| item.text("status") == Some("pending")).count() >= JOIN_PENDING_MAX {
                    return Ok(Kept::Full);
                }
                team.list_mut("requests").push(request.clone());
                Ok(Kept::Made)
            })
            .map_err(|error| {
                tracing::warn!("a join request could not be kept: {error}");
                refused(500, "join_failed")
            })?;
        match kept {
            Kept::Made => {}
            Kept::Already(held) => return Ok(held),
            Kept::Closed => return Err(refused(403, "join_closed")),
            Kept::Full => return Err(refused(429, "join_wait")),
        }
        self.team_memory.join_tries.lock().shift_remove(source);
        self.team_changed();
        // What the window and the owner's phones hear: never the request's key or the invite's code.
        let mut told = Map::new();
        for key in ["id", "name", "person", "platform", "kind", "at", "inviteId"] {
            if request.has(key) {
                told.put(key, request.at(key).clone());
            }
        }
        let told = Value::Object(told);
        self.emit(&LinkEvent::JoinRequest(told.clone()));
        self.neighbors().team_join(&told);
        Ok(request)
    }

    /// The owner lets a request in: a member is made with their device, and the invite counts a use. `group` is the group to
    /// put them in (the request's own when none is given).
    ///
    /// What is looked at and what is changed is one change of `link.json`: the request is checked while it is made, so two
    /// approvals of it, or two requests for the last use of an invite, make one member with one device and count one use. The
    /// edge, the log and the window are told only when it is written.
    pub async fn approve(self: &Arc<Self>, request_id: &Value, group: &Value) -> Result<Value> {
        let member_id = format!("m_{}", new_invite_code());
        let made = self.store.commit(|data| {
            let team = data.team.clone();
            let Some(request) = team.list("requests").iter().find(|item| item.at("id") == request_id && item.text("status") == Some("pending")).cloned() else {
                refuse!("That join request is no longer pending.")
            };
            let chosen = if group.is_null() { request.at("groupId").clone() } else { group.clone() };
            if !team.list("groups").iter().any(|item| item.at("id") == &chosen) {
                refuse!("Choose a group that still exists.");
            }
            let invite = team.list("invites").iter().find(|item| item.at("id") == request.at("inviteId")).cloned();
            let uses = |invite: &Value| invite.number("uses").unwrap_or(0.0);
            if invite.as_ref().is_some_and(|invite| uses(invite) >= invite.number("maxUses").unwrap_or(0.0)) {
                refuse!("That invite has already been used up.");
            }
            let name = if request.truthy("person") { request.at("person").clone() } else { request.at("name").clone() };
            let public_key = unb64u(request.text("publicKey").unwrap_or_default()).map_err(|_| Error::system("damaged"))?;
            let device = push_device(
                data,
                NewDevice {
                    name: request.text("name").unwrap_or_default().to_owned(),
                    platform: request.text("platform").unwrap_or_default().to_owned(),
                    kind: request.text("kind").map(str::to_owned),
                    public_key: b64u(&public_key),
                    presence_key: request.filled("presenceKey").map(str::to_owned),
                    member_id: Some(member_id.clone()),
                    person: request.at("person").clone(),
                    profile: Value::Null,
                },
            )
            .map_err(|error| Error::system(error.message()))?;
            let member = json!({"id": member_id, "name": name, "groupId": chosen, "joinedAt": now_ms(), "deviceIds": [device.at("id")]});
            let used_up = invite.as_ref().is_some_and(|invite| uses(invite) + 1.0 >= invite.number("maxUses").unwrap_or(0.0));
            let team = Arc::make_mut(&mut data.team);
            team.list_mut("members").push(member.clone());
            append_event(team, OWNER, "Approved join request", Some(member.at("name").clone()));
            if let Some(held) = team.list_mut("requests").iter_mut().find(|item| item.at("id") == request_id) {
                held.put("status", "approved");
                held.put("approvedAt", now_ms());
                held.put("memberId", member.at("id").clone());
                held.put("deviceId", device.at("id").clone());
            }
            if let Some(held) = team.list_mut("invites").iter_mut().find(|item| Some(item.at("id")) == invite.as_ref().map(|invite| invite.at("id"))) {
                held.put("uses", bk_base::json::number(uses(held) + 1.0));
                if used_up {
                    held.put("published", false);
                }
            }
            Ok((used_up, invite))
        })?;
        let (used_up, invite) = made;
        if used_up && let Some(invite) = &invite {
            if invite.yes("published") {
                self.delete_invite_card(invite).await;
            }
            self.stop_invite_timer(invite.text("id").unwrap_or_default());
        }
        self.edge().configure();
        self.team_changed();
        Ok(self.team())
    }

    /// The owner turns a request down. The phone is told so when it asks again.
    pub fn deny(&self, request_id: &Value) -> Result<Value> {
        self.store.commit(|data| {
            let team = Arc::make_mut(&mut data.team);
            if !team.list("requests").iter().any(|item| item.at("id") == request_id && item.text("status") == Some("pending")) {
                refuse!("That join request is no longer pending.");
            }
            append_event(team, OWNER, "Declined join request", None);
            if let Some(held) = team.list_mut("requests").iter_mut().find(|item| item.at("id") == request_id) {
                held.put("status", "denied");
                held.put("deniedAt", now_ms());
            }
            Ok(())
        })?;
        self.team_changed();
        Ok(self.team())
    }
}

/// `String(value || "")`.
fn plain_text_keep(value: &Value) -> String {
    if bk_base::json::truthy(value) { js::string(value) } else { String::new() }
}
