//! Botkins profiles: a cloud account bound to the owner or to a member, whose devices then enroll
//! without a pairing code, and are refused again once the account says they are gone.
//!
//! The network is behind [`bk_relay::net::Net`]. A profile ticket and its status key stay on this host:
//! they are in nothing that is logged or answered. Follows the profile section of
//! desktop/desktop/link/server.mjs.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_link::crypto::b64u;
use bk_relay::net::Call as Request;
use indexmap::IndexMap;
use parking_lot::Mutex;
use tokio::sync::OnceCell;

use crate::{
    host::{LinkEvent, LinkHost},
    pairing::Refusal,
    store::{NewDevice, profile_binding, profile_text},
};

/// The profile service, which holds the accounts.
pub const PROFILE_ORIGIN: &str = "https://profile.botkins.app";

/// Where the profile service is. A debug build can be given a stand-in for it (`BOTKINS_PROFILE_ORIGIN`).
pub fn origin() -> String {
    let given = cfg!(debug_assertions).then(|| std::env::var("BOTKINS_PROFILE_ORIGIN").ok()).flatten();
    given.unwrap_or_else(|| PROFILE_ORIGIN.to_owned())
}
const STATUS_CACHE_MS: i64 = 60_000;
const MAX_CACHE: usize = 64;
const MAX_TEXT: usize = 1024;
const REQUEST_TIMEOUT_MS: i64 = 10_000;
const MAX_REVOKED: usize = 64;

/// What is kept of the profile service's answers while the host runs.
#[derive(Default)]
pub(crate) struct ProfileMemory {
    /// status key → whether the account says the device is active, and when that was asked.
    status: Mutex<IndexMap<String, (bool, i64)>>,
    /// Questions on their way, so a burst of the same question is one request.
    pending: Mutex<HashMap<String, Arc<OnceCell<Result<bool>>>>>,
}

/// Why an enrollment is refused: the edge's own words, or a sentence for the person.
#[derive(Clone, Debug, PartialEq)]
pub enum Rejected {
    Refused(Refusal),
    Failed(Error),
}

impl From<Error> for Rejected {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

const fn denied() -> Rejected {
    Rejected::Refused(Refusal { status: 403, code: "profile_denied" })
}

fn principal_of(member: Option<&str>) -> Value {
    match member {
        Some(member) => json!({"kind": "member", "memberId": member}),
        None => json!({"kind": "owner"}),
    }
}

/// What the profile service said of a redeemed ticket: `{ profileId, deviceId, name, statusKey }`.
fn proof_of(value: &Value) -> Result<Value> {
    let invalid = || Error::new("The profile service returned an invalid answer.");
    if !value.is_object() {
        return Err(invalid());
    }
    let field = |key: &str, most: usize| profile_text(value.at(key), most).ok_or_else(invalid);
    Ok(
        json!({"profileId": field("profileId", MAX_TEXT)?, "deviceId": field("deviceId", MAX_TEXT)?, "name": field("name", 60)?, "statusKey": field("statusKey", MAX_TEXT)?}),
    )
}

impl LinkHost {
    /// The binding of the owner, or of the member `principal` names.
    pub fn profile_binding(&self, principal: &Value) -> Option<Value> {
        self.store
            .read(|data| match principal.text("kind") {
                Some("member") => Some(data.profiles.at("members").at(principal.text("memberId").unwrap_or_default()).clone()),
                _ => Some(data.profiles.at("owner").clone()),
            })
            .filter(|binding| !binding.is_null())
    }

    /// The public descriptor shared by a bound owner or member profile and its Link enrollment.
    pub fn profile_descriptor(&self, principal: &Value) -> Result<Value> {
        let bound = self.profile_binding(principal).filter(|binding| !binding.truthy("revoked"));
        if bound.is_none() {
            refuse!("Bind this computer to your Botkins profile first.");
        }
        let (server_id, server_key) = self.store.read(|data| (data.server_id.clone(), data.public_key.clone()));
        let mut descriptor = json!({"serverId": server_id, "serverKey": server_key, "name": self.store.name(), "hosts": self.hosts()});
        if principal.text("kind") == Some("member") {
            descriptor.put("member", true);
        }
        Ok(descriptor)
    }

    /// Calls the profile service, keeping its opaque ticket and status key on this host only.
    async fn profile_request(&self, path: &str, body: &Value) -> Result<Value> {
        let net = self.net().ok_or_else(|| Error::new("The profile service can't be reached right now."))?;
        let call = Request {
            method: "POST",
            url: format!("{}/v1/{path}", origin()),
            headers: vec![("content-type".into(), "application/json".into())],
            body: Some(js::stringify(body).into_bytes()),
            timeout_ms: REQUEST_TIMEOUT_MS,
        };
        let Ok(answer) = net.send(call).await else { refuse!("The profile service can't be reached right now.") };
        let value = serde_json::from_slice::<Value>(&answer.body).unwrap_or_else(|_| json!({}));
        if !(200..300).contains(&answer.status) {
            refuse!("The profile service refused this request.");
        }
        Ok(value)
    }

    async fn redeem_profile(&self, ticket: &Value, purpose: &str, public_key: Option<&str>) -> Result<Value> {
        let Some(ticket) = profile_text(ticket, MAX_TEXT) else { refuse!("That profile ticket is invalid.") };
        let (server_id, server_key) = self.store.read(|data| (data.server_id.clone(), data.public_key.clone()));
        let mut body = json!({"ticket": ticket, "purpose": purpose, "serverId": server_id, "serverKey": server_key});
        if purpose == "connect" {
            body.set("publicKey", public_key);
        }
        proof_of(&self.profile_request("proofs/redeem", &body).await?)
    }

    /// Whether the account still says this profile device is active. The answer is kept for a minute. An error is "can't tell
    /// right now", never "inactive": callers must not unpair on it.
    pub async fn profile_active(&self, status_key: &str) -> Result<bool> {
        if profile_text(&Value::from(status_key), MAX_TEXT).is_none() {
            return Ok(false);
        }
        let now = now_ms();
        if let Some((active, checked)) = self.profile_memory.status.lock().get(status_key).copied()
            && now - checked < STATUS_CACHE_MS
        {
            return Ok(active);
        }
        let cell = {
            let mut pending = self.profile_memory.pending.lock();
            match pending.get(status_key) {
                Some(cell) => cell.clone(),
                None => {
                    // Do not let a burst of distinct revoked or forged keys grow in-flight state without bound.
                    if pending.len() >= MAX_CACHE {
                        refuse!("The profile service is busy right now.");
                    }
                    let cell = Arc::new(OnceCell::new());
                    pending.insert(status_key.to_owned(), cell.clone());
                    cell
                }
            }
        };
        let answer = cell
            .get_or_init(|| async {
                let value = self.profile_request("devices/status", &json!({"statusKey": status_key})).await?;
                let active = value.yes("active");
                let mut kept = self.profile_memory.status.lock();
                kept.shift_remove(status_key);
                kept.insert(status_key.to_owned(), (active, now_ms()));
                while kept.len() > MAX_CACHE {
                    kept.shift_remove_index(0);
                }
                Ok(active)
            })
            .await
            .clone();
        let mut pending = self.profile_memory.pending.lock();
        if pending.get(status_key).is_some_and(|held| Arc::ptr_eq(held, &cell)) {
            pending.remove(status_key);
        }
        answer
    }

    /// Binds a cloud profile to the person already authenticated by a Link session (`caller` is that session's device, when
    /// there is one; the window's own owner binding has none).
    pub async fn bind_profile(&self, principal: &Value, proof: &Value, caller: Option<&str>) -> Result<Value> {
        if !self.profile_active(proof.text("statusKey").unwrap_or_default()).await? {
            refuse!("That Botkins profile device is no longer active.");
        }
        // The round trip took time: membership and the existing binding are checked again right before the write, so a removed
        // member cannot keep their place by racing a bind.
        let member = (principal.text("kind") == Some("member")).then(|| principal.text("memberId").unwrap_or_default().to_owned());
        if let Some(member) = &member
            && !self.store.team().list("members").iter().any(|held| held.text("id") == Some(member))
        {
            refuse!("That team membership is no longer available.");
        }
        let current = self.profile_binding(principal);
        let all: Vec<Value> = self.store.read(|data| {
            let members = data.profiles.at("members").as_object().into_iter().flat_map(|members| members.values().cloned());
            std::iter::once(data.profiles.at("owner").clone()).chain(members).filter(|binding| !binding.is_null()).collect()
        });
        if all.iter().any(|binding| binding.at("profileId") == proof.at("profileId") && Some(binding) != current.as_ref()) {
            refuse!("That Botkins profile is already bound to another person on this computer.");
        }
        if current.as_ref().is_some_and(|current| current.truthy("revoked")) {
            refuse!("This profile binding was revoked on this computer.");
        }
        if current.as_ref().is_some_and(|current| current.at("profileId") != proof.at("profileId")) {
            refuse!("This person already has a different Botkins profile bound.");
        }
        let mut changed = false;
        if let Some(device) = caller {
            let still = self.principal(device);
            let same_person = still.as_ref().is_some_and(|still| {
                still.value.text("kind") == principal.text("kind") && (member.is_none() || still.value.text("memberId") == member.as_deref())
            });
            if self.store.device(device).is_none() || !same_person {
                refuse!("This device is no longer on the team.");
            }
            // An explicitly bound legacy connection becomes subject to the same profile status key; untouched QR and team
            // pairings stay legacy-trusted until this call is made.
            changed = self.store.device(device).is_some_and(|held| held.at("profile") != proof);
            if changed {
                self.store.change_device(device, |held| held.put("profile", proof.clone()))?;
            }
        }
        let mut binding = proof.clone();
        if let Some(current) =
            current.as_ref().filter(|current| current.at("profileId") == proof.at("profileId") && !current.list("revokedDeviceIds").is_empty())
        {
            binding.put("revokedDeviceIds", current.at("revokedDeviceIds").clone());
        }
        // A binding that is what it was tells nobody: whoever hears of it may bind in turn, and two hosts that are paired with
        // each other would never come to rest.
        let named =
            |member: &String| self.store.team().list("members").iter().any(|held| held.text("id") == Some(member) && held.at("name") == proof.at("name"));
        changed |= current.as_ref() != Some(&binding) || member.as_ref().is_some_and(|member| !named(member));
        if !changed {
            return self.profile_descriptor(principal);
        }
        match &member {
            Some(member) => {
                // The account's verified name is the member's host-facing display name. Their id (and so their chats, views and
                // permissions) stays the same.
                self.store.rename_member(member, proof.at("name"))?;
                self.store.change(|data| data.profiles.object_mut("members").put(member, binding))?;
                self.share_team();
            }
            None => self.store.change(|data| data.profiles.put("owner", binding))?,
        }
        self.changed();
        self.emit(&LinkEvent::Status);
        self.profile_descriptor(principal)
    }

    /// The window's own owner binds a profile: no Link session is involved.
    pub async fn bind_owner_profile(&self, ticket: &Value) -> Result<Value> {
        let proof = self.redeem_profile(ticket, "bind", None).await?;
        self.bind_profile(&principal_of(None), &proof, None).await
    }

    /// Binds on a session's behalf (`link.profile.bind`).
    pub async fn bind_profile_for(&self, principal: &Value, ticket: &Value, caller: Option<&str>) -> Result<Value> {
        let proof = self.redeem_profile(ticket, "bind", None).await?;
        self.bind_profile(principal, &proof, caller).await
    }

    /// Removes one person's current grant on this host, and only the profile-backed devices that came with it.
    pub fn unbind_profile(&self, principal: &Value, expected: &Value) -> Result<Value> {
        let Some(expected) = profile_text(expected, MAX_TEXT) else { refuse!("That profile id is invalid.") };
        let member = (principal.text("kind") == Some("member")).then(|| principal.text("memberId").unwrap_or_default().to_owned());
        let held = self.profile_binding(principal).is_some_and(|current| current.text("profileId") == Some(expected));
        if !held {
            refuse!("That profile is not bound to this person on this computer.");
        }
        self.store.change(|data| match &member {
            Some(member) => {
                data.profiles.object_mut("members").shift_remove(member.as_str());
            }
            None => data.profiles.put("owner", Value::Null),
        })?;
        let belongs = |device: &Map| match &member {
            Some(member) => device.text("memberId") == Some(member),
            None => device.filled("memberId").is_none(),
        };
        let gone: Vec<String> = self.store.read(|data| {
            data.devices
                .iter()
                .filter(|device| belongs(device) && device.at("profile").text("profileId") == Some(expected))
                .filter_map(|device| device.text("id").map(str::to_owned))
                .collect()
        });
        for id in gone {
            self.forget_device(&id, true)?;
        }
        self.changed();
        self.emit(&LinkEvent::Status);
        Ok(json!({"unbound": true, "profileId": expected}))
    }

    /// The window's own owner unbinds; the expected id keeps a newer grant from being cleared by a race.
    pub fn unbind_owner_profile(&self, expected: &Value) -> Result<Value> {
        self.unbind_profile(&principal_of(None), expected)
    }

    /// A profile's device enrolls without a pairing code. `request` is what its sealed box held (`{ publicKey, ticket, device }`),
    /// `public_key` the phone's key as text, `key` its 32 bytes; the edge opened the box under `hkdf(shared, serverId,
    /// "botkins/profile/v1")` and answers 400 `bad_key` or `bad_profile` itself when the key or the box is not what it expects.
    ///
    /// Answers what goes into the sealed reply (aad `"profile-ok:" + serverId`): `{ serverId, serverKey, device, name, hosts,
    /// member? }`.
    pub async fn enroll_profile(&self, request: &Value, public_key: &str, key: &[u8]) -> std::result::Result<Value, Rejected> {
        let well_formed = request.is_object()
            && request.text("publicKey") == Some(public_key)
            && profile_text(request.at("ticket"), MAX_TEXT).is_some()
            && request.at("device").is_object();
        if !well_formed {
            return Err(denied());
        }
        let proof = self.redeem_profile(request.at("ticket"), "connect", Some(public_key)).await?;
        let (owner, members) =
            self.store.read(|data| (data.profiles.at("owner").clone(), data.profiles.at("members").as_object().cloned().unwrap_or_default()));
        let id = proof.at("profileId");
        let entry = if owner.at("profileId") == id {
            Some((owner, None))
        } else {
            members.iter().find(|(_, binding)| binding.at("profileId") == id).map(|(member, binding)| (binding.clone(), Some(member.clone())))
        };
        // The bind proof's status key proves the account device at bind time. It is not the authority for later enrollments: an
        // account may revoke that seed device while another active device continues to enroll against this binding.
        let Some((binding, member)) = entry.filter(|(binding, _)| !binding.truthy("revoked")) else { return Err(denied()) };
        let on_team = |member: &str| self.store.team().list("members").iter().any(|held| held.text("id") == Some(member));
        if member.as_deref().is_some_and(|member| !on_team(member)) {
            return Err(denied());
        }
        // Fail closed: no cloud status, no enrollment.
        if !self.profile_active(proof.text("statusKey").unwrap_or_default()).await.unwrap_or(false) {
            return Err(denied());
        }
        // The account's word and the person's place are looked at again after the status request: a binding or membership change
        // may have raced the round trip.
        let current = self.profile_binding(&principal_of(member.as_deref()));
        let revoked_here = current.as_ref().is_some_and(|current| current.list("revokedDeviceIds").contains(proof.at("deviceId")));
        let racing = current.as_ref().is_none_or(|current| current.truthy("revoked") || current.at("profileId") != proof.at("profileId"));
        if racing || revoked_here || member.as_deref().is_some_and(|member| !on_team(member)) {
            return Err(denied());
        }
        drop(binding);
        // Enrolling the same account device again replaces only that device's local install. A different account device on this
        // host stays connected.
        let again: Vec<String> = self.store.read(|data| {
            data.devices
                .iter()
                .filter(|device| {
                    device.at("profile").text("profileId") == proof.text("profileId")
                        && device.at("profile").text("deviceId") == proof.text("deviceId")
                        && device.filled("memberId") == member.as_deref()
                })
                .filter_map(|device| device.text("id").map(str::to_owned))
                .collect()
        });
        for id in again {
            self.forget_device(&id, true)?;
        }
        let supplied = request.at("device");
        let kind = match supplied.text("kind") {
            Some("desktop") => "desktop",
            Some("browser") if member.is_none() => "browser",
            _ => "phone",
        };
        let device = self
            .store
            .add_device(NewDevice {
                name: if supplied.truthy("name") { js::string(supplied.at("name")) } else { String::new() },
                platform: if supplied.truthy("platform") { js::string(supplied.at("platform")) } else { String::new() },
                kind: Some(kind.to_owned()),
                public_key: b64u(key),
                presence_key: None,
                member_id: member.clone(),
                person: Value::Null,
                profile: proof.clone(),
            })
            .map_err(|error| Error::system(error.message()))?;
        self.edge().configure();
        self.changed();
        let mut visible = device.clone();
        for field in ["publicKey", "profile", "presenceKey"] {
            visible.drop_field(field);
        }
        self.emit(&LinkEvent::Paired(Value::Object(visible)));
        self.emit(&LinkEvent::Status);
        let (server_id, server_key) = self.store.read(|data| (data.server_id.clone(), data.public_key.clone()));
        let mut answer = json!({"serverId": server_id, "serverKey": server_key, "device": device.at("id"), "name": self.store.name(), "hosts": self.hosts()});
        if member.is_some() {
            answer.put("member", true);
        }
        Ok(answer)
    }

    /// Whether a device that holds a profile may still call: its account says it is active. A device with no profile always may.
    /// An account that says no ends the device (its binding stays). When the service can't be asked, the device is refused for
    /// now and keeps its pairing: a timeout or a busy service is no revocation.
    pub async fn profile_device_allowed(&self, device: &str) -> std::result::Result<bool, Refusal> {
        let Some(stored) = self.store.device(device) else { return Ok(true) };
        let Some(status_key) = stored.at("profile").text("statusKey").map(str::to_owned) else { return Ok(true) };
        match self.profile_active(&status_key).await {
            Err(_) => Err(Refusal { status: 503, code: "profile_unavailable" }),
            Ok(false) => {
                if let Err(error) = self.forget_device(device, true) {
                    tracing::warn!("link: {error}");
                }
                Ok(false)
            }
            Ok(true) => Ok(true),
        }
    }

    /// Explicit local removal revokes only this account device for its bound person.
    pub(crate) fn tombstone_profile_device(&self, device: &Map) {
        let principal = principal_of(device.filled("memberId"));
        let (Some(binding), Some(profile)) = (self.profile_binding(&principal), device.get("profile").filter(|profile| !profile.is_null())) else { return };
        if binding.at("profileId") != profile.at("profileId") {
            return;
        }
        let mut revoked: Vec<Value> = Vec::new();
        for id in binding.list("revokedDeviceIds").iter().chain(std::iter::once(profile.at("deviceId"))) {
            if !revoked.contains(id) {
                revoked.push(id.clone());
            }
        }
        let revoked = revoked.split_off(revoked.len().saturating_sub(MAX_REVOKED));
        let mut next = binding;
        next.put("revokedDeviceIds", revoked);
        let next = profile_binding(&next).unwrap_or(next);
        let kept = self.store.change(|data| match device.filled("memberId") {
            Some(member) => data.profiles.object_mut("members").put(member, next),
            None => data.profiles.put("owner", next),
        });
        if let Err(error) = kept {
            tracing::warn!("the profile's list of removed devices could not be kept: {error}");
        }
    }

    /// A member left: their binding goes with them.
    pub(crate) fn drop_member_profile(&self, member: &str) {
        if self.store.read(|data| data.profiles.at("members").has(member)) {
            let kept = self.store.change(|data| {
                data.profiles.object_mut("members").shift_remove(member);
            });
            if let Err(error) = kept {
                tracing::warn!("a member's profile could not be dropped: {error}");
            }
        }
    }
}

/// Registers `link.profile.bind` and `link.profile.unbind`.
pub(crate) fn install(host: &Arc<LinkHost>, registry: &mut bk_core::Registry) {
    let kind_of = |host: &LinkHost, call: &bk_core::Call| {
        call.caller.device.as_ref().and_then(|device| host.store.device(&device.id)).and_then(|device| device.text("kind").map(str::to_owned))
    };
    let who = |host: &LinkHost, call: &bk_core::Call| match &call.caller.device {
        Some(device) => host.principal(&device.id).map(|principal| principal.value),
        None => Some(principal_of(None)),
    };
    let h = host.clone();
    registry.call("link.profile.bind", move |call| {
        let h = h.clone();
        async move {
            if kind_of(&h, &call).as_deref() == Some("gadget") {
                refuse!("A gadget cannot bind a profile.");
            }
            if call.args.0.len() != 1 || !call.args.at(0).is_string() {
                refuse!("That profile ticket is invalid.");
            }
            let Some(principal) = who(&h, &call) else { refuse!("This device is no longer on the team.") };
            h.bind_profile_for(&principal, call.args.at(0), call.caller.device.as_ref().map(|device| device.id.as_str())).await
        }
    });
    let h = host.clone();
    registry.answer("link.profile.unbind", move |call| {
        if kind_of(&h, call).as_deref() == Some("gadget") {
            refuse!("A gadget cannot unbind a profile.");
        }
        if call.args.0.len() != 1 || !call.args.at(0).is_string() {
            refuse!("That profile id is invalid.");
        }
        let Some(principal) = who(&h, call) else { refuse!("This device is no longer on the team.") };
        h.unbind_profile(&principal, call.args.at(0))
    });
}
