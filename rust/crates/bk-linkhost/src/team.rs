//! The team as the Link keeps it: roles, groups, members, invites and the people of each chat.
//!
//! The rules (who may do what, what a narrower role takes away) are in `bk-team`; this file keeps the
//! document in `link.json`, answers the owner's calls, publishes an invite's card on the relay and
//! keeps each invite's timer. Follows the team section of desktop/desktop/link/server.mjs and
//! desktop/desktop/team-ipc.mjs.

use std::{collections::HashMap, sync::Arc};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_core::{Call, OWNER, Registry};
use bk_link::crypto::{b64u, hkdf32, random, seal};
use bk_relay::net::Call as Request;
use bk_team::{
    JsonLookups, authorize,
    filter::{clean_avatar, private_proactive_chat},
    relay_key::{RelayKey, room_of},
    roles::{clean_group, clean_role, expanded_role, invite_link, invite_lookup, new_invite_code, normalize_code},
    team_events::{append_event, policy_state, record_changes},
    views::{MAX_CHAT_PEOPLE, chat_people, team_people},
    work::is_geofence_routine_chat,
};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::task::AbortHandle;

use crate::{
    devices::later,
    host::{LinkEvent, LinkHost},
};

const DENIED_REQUEST_MS: i64 = 24 * 60 * 60_000;
const INVITE_CARD_TIMEOUT: i64 = 15_000;
const LONGEST_TIMER_MS: i64 = 2_147_000_000;
const DAY_MS: i64 = 24 * 60 * 60_000;

/// What the team code remembers while the host runs.
#[derive(Default)]
pub(crate) struct TeamMemory {
    /// `policyState` as it was when it last changed: what a narrower role is measured against.
    pub(crate) previous_access: Mutex<Option<Value>>,
    /// Each live invite's timer, by its id.
    pub(crate) timers: Mutex<HashMap<String, AbortHandle>>,
    /// How many wrong codes each source tried, oldest first.
    pub(crate) join_tries: Mutex<indexmap::IndexMap<String, u32>>,
}

fn same(a: &Value, b: &Value) -> bool {
    js::stringify(a) == js::stringify(b)
}

// Only the dedicated owner call can change this grant. A concurrent save of an older team
// (a group edit or a change to a space, for example) must never restore a revoked grant.
fn preserve_enrollment(current: &Value, next: &mut Value) {
    if current.at("members") == next.at("members") {
        return;
    }
    for member in next.list_mut("members") {
        let allowed = member.text("id").and_then(|id| bk_base::json::by_id(current.list("members"), id)).is_some_and(|m| m.yes("canEnrollDevices"));
        member.set("canEnrollDevices", allowed.then_some(true));
    }
}

/// What the JavaScript throws as a plain `Error` is not one of its own sentences: a phone is told that it didn't work.
fn plain(error: Error) -> Error {
    Error::system(error.message().to_owned())
}

fn name_refusal(what: &str) -> Error {
    Error::new(format!("Give the {what} a name of up to 60 characters."))
}

/// A name as the team keeps it: trimmed, up to 60 characters, no control characters.
fn team_name(name: &Value, what: &str) -> Result<String> {
    let clean = name.as_str().map(js::trim).unwrap_or_default();
    if clean.is_empty() || js::len(clean) > 60 || clean.chars().any(|c| c < ' ' || c == '\u{7f}') {
        return Err(name_refusal(what));
    }
    Ok(clean.to_owned())
}

impl LinkHost {
    pub(crate) fn remember_access(&self) {
        *self.team_memory.previous_access.lock() = Some(policy_state(&self.store.team()));
    }

    /// A copy of the team to change, then give to [`set_team`](Self::set_team).
    pub fn team_value(&self) -> Value {
        (*self.store.team()).clone()
    }

    fn change_team<T>(&self, change: impl FnOnce(&mut Value) -> T) -> Result<T> {
        self.store.change(|data| change(Arc::make_mut(&mut data.team)))
    }

    /// Keeps a new team as the owner made it, and tells everyone who asks the workspace about it.
    pub fn set_team(&self, team: Value) -> Result<()> {
        self.set_team_as(team, OWNER)
    }

    /// Keeps a new team that `actor` ("owner" or a member's id) made.
    pub fn set_team_as(&self, mut team: Value, actor: &str) -> Result<()> {
        // The log's line is kept with the change it tells of: no device is sent the one without the other.
        let access = self.access_change(&team);
        if let Some((before, next)) = &access {
            record_changes(&mut team, before, next, actor);
        }
        self.set_team_quiet(team)?;
        self.tell_team(access);
        Ok(())
    }

    /// What `team` gives people that differs from what was last looked at: before, and now.
    fn access_change(&self, team: &Value) -> Option<(Value, Value)> {
        let next = policy_state(team);
        let before = self.team_memory.previous_access.lock().clone();
        before.filter(|before| !same(before, &next)).map(|before| (before, next))
    }

    /// Changes what one person set for themselves (`views[person]`: their order of bots and chats, their
    /// sections and pins), on the team as it is now, and tells every device.
    pub fn change_view(&self, person: &str, mut change: impl FnMut(&mut Map)) -> Result<()> {
        self.change_team(|team| bk_linkextras::change_view_in(team, person, &mut change))?;
        self.team_changed();
        Ok(())
    }

    /// Keeps a new team without telling anyone, for a caller that tells them itself once it can.
    pub(crate) fn set_team_quiet(&self, mut team: Value) -> Result<()> {
        self.store.change(|data| {
            preserve_enrollment(&data.team, &mut team);
            data.team = Arc::new(team);
        })
    }

    /// Keeps what a caller changed of the team it read (`base`), on the team as it is now. The JavaScript host changes the team in one
    /// turn, from reading it to keeping it; here another call may have changed it in between, and a whole team put back would undo that
    /// change. What is kept is every field of `next` that differs from `base`, and every field `next` dropped.
    pub(crate) fn set_team_from(&self, base: &Value, mut next: Value) -> Result<()> {
        self.store.commit(|data| {
            preserve_enrollment(&data.team, &mut next);
            if *data.team == *base {
                data.team = Arc::new(next);
                return Ok(());
            }
            let (Some(before), Some(after)) = (base.as_object(), next.as_object()) else {
                data.team = Arc::new(next);
                return Ok(());
            };
            let team = Arc::make_mut(&mut data.team);
            for (key, value) in after.iter().filter(|(key, value)| before.get(key.as_str()) != Some(*value)) {
                team.put(key, value.clone());
            }
            for key in before.keys().filter(|key| !after.contains_key(key.as_str())) {
                team.drop_field(key);
            }
            Ok(())
        })
    }

    /// Writes down what the team's work lost when a role narrowed: one line for each kind of work that was stopped.
    pub fn audit_work(&self, counts: bk_team::revocation::Counts) {
        for (action, count) in [("stopped", counts.stopped), ("discarded", counts.discarded), ("paused", counts.paused), ("cancelled", counts.cancelled)] {
            if count > 0 {
                self.audit("system", action, Some(Value::from(count.to_string())));
            }
        }
    }

    /// The team changed: what it means for access is looked at, logged and told, and every device is sent the new team.
    pub fn team_changed(&self) {
        self.team_changed_by(OWNER);
    }

    /// [`team_changed`](Self::team_changed) for a change `actor` made.
    pub fn team_changed_by(&self, actor: &str) {
        let access = self.access_change(&self.store.team());
        if let Some((before, next)) = &access
            && let Err(error) = self.change_team(|team| record_changes(team, before, next, actor))
        {
            tracing::warn!("the team's log could not be kept: {error}");
        }
        self.tell_team(access);
    }

    /// Tells everyone of a team that is kept, and of what it changed for people's access.
    fn tell_team(&self, access: Option<(Value, Value)>) {
        if let Some((before, after)) = access {
            *self.team_memory.previous_access.lock() = Some(after.clone());
            self.emit(&LinkEvent::TeamAccess { before, after });
        }
        self.bump_team_rev();
        self.share_team();
        self.changed();
        self.emit(&LinkEvent::Status);
    }

    /// Adds one line to the team's log: the owner's own record of who did what.
    pub fn audit(&self, actor: &str, action: &str, target: Option<Value>) {
        if let Err(error) = self.change_team(|team| append_event(team, actor, action, target)) {
            tracing::warn!("the team's log could not be kept: {error}");
            return;
        }
        self.bump_team_rev();
        self.changed();
        self.emit(&LinkEvent::Status);
    }

    /// Forgets requests that were decided more than a day ago.
    pub fn prune_team_requests(&self) {
        let now = now_ms();
        let keep = |request: &Value| match request.text("status") {
            Some("pending") => true,
            Some("denied") => now - request.whole("deniedAt").unwrap_or(0) < DENIED_REQUEST_MS,
            Some("approved") => now - request.whole("approvedAt").unwrap_or(0) < DENIED_REQUEST_MS,
            _ => false,
        };
        if self.store.team().list("requests").iter().all(keep) {
            return;
        }
        if let Err(error) = self.change_team(|team| team.list_mut("requests").retain(keep)) {
            tracing::warn!("the old join requests could not be dropped: {error}");
        }
    }

    /// The team as the owner's Team settings show it: people, roles, groups, members with their devices, invites with their
    /// links, and the requests that wait.
    pub fn team(&self) -> Value {
        self.prune_team_requests();
        let live = self.live_devices();
        let team = self.store.team();
        let (server_key, devices) = self.store.read(|data| (data.public_key.clone(), data.devices.clone()));
        let relay = self.relay_url();
        let mut out = Map::new();
        out.put("people", team_people(&team, Some(&self.owner_name().into())));
        out.put("name", team.at("name").clone());
        out.put("linkSharing", team.yes("linkSharing"));
        out.put("audit", team.at("audit").as_array().cloned().unwrap_or_default());
        out.put("roles", team.at("roles").clone());
        out.put("groups", team.at("groups").clone());
        let members: Vec<Value> = team
            .list("members")
            .iter()
            .map(|member| {
                let mut shown = member.as_object().cloned().unwrap_or_default();
                let held: Vec<Value> = devices
                    .iter()
                    .filter(|device| device.text("memberId") == member.text("id"))
                    .map(|device| {
                        let id = device.text("id").unwrap_or_default();
                        let mut entry = Map::new();
                        entry.put("id", id);
                        entry.put("name", device.at("name").clone());
                        if let Some(person) = device.filled("person") {
                            entry.put("person", person);
                        }
                        entry.put("kind", device.at("kind").clone());
                        entry.put("platform", device.at("platform").clone());
                        entry.put("connected", live.contains(id));
                        entry
                            .put("canNotify", device.text("kind") != Some("gadget") && self.neighbors().push_view(id).is_some_and(|view| view.yes("routines")));
                        Value::Object(entry)
                    })
                    .collect();
                shown.put("devices", held);
                Value::Object(shown)
            })
            .collect();
        out.put("members", members);
        let invites: Vec<Value> = team
            .list("invites")
            .iter()
            .map(|invite| {
                let mut shown = invite.as_object().cloned().unwrap_or_default();
                shown.put("link", invite_link(Some(invite.at("code")), &server_key, &relay));
                Value::Object(shown)
            })
            .collect();
        out.put("invites", invites);
        let requests: Vec<Value> = team
            .list("requests")
            .iter()
            .filter(|request| request.text("status") == Some("pending"))
            .map(|request| {
                let mut shown = Map::new();
                shown.put("id", request.at("id").clone());
                shown.put("name", request.at("name").clone());
                if let Some(person) = request.filled("person") {
                    shown.put("person", person);
                }
                shown.put("platform", request.at("platform").clone());
                shown.put("kind", request.at("kind").clone());
                shown.put("at", request.at("at").clone());
                shown.put("inviteId", request.at("inviteId").clone());
                Value::Object(shown)
            })
            .collect();
        out.put("requests", requests);
        Value::Object(out)
    }

    /// The team as a person is sent it: the owner's own, or a member's cut of it.
    pub fn team_part(&self, principal: &Value) -> Value {
        if principal.text("kind") == Some("owner") {
            return self.team();
        }
        let owner = Value::from(self.owner_name());
        let devices = Value::Array(self.member_devices(principal.text("memberId").unwrap_or_default()));
        bk_team::filter::team_part(&self.store.team(), false, principal, Some(&owner), Some(&devices))
    }

    /// The team as the app may know it, for an app that runs apart from the Link: enough for `spaceCan`, `chatPeople`, `inChat`
    /// and a role check, and nothing more. Never a key, an invite's code, a device or a person's own view.
    pub fn team_for_app(&self) -> Value {
        let team = self.store.team();
        let members: Vec<Value> = team
            .list("members")
            .iter()
            .map(|member| {
                let mut shown = Map::new();
                shown.put("id", member.at("id").clone());
                shown.put("name", member.at("name").clone());
                if member.has("groupId") {
                    shown.put("groupId", member.at("groupId").clone());
                }
                Value::Object(shown)
            })
            .collect();
        let spaces: Map = team
            .at("spaces")
            .as_object()
            .into_iter()
            .flatten()
            .map(|(id, entry)| {
                let mut shown = Map::new();
                if entry.has("access") {
                    shown.put("access", entry.at("access").clone());
                }
                shown.put("grants", if entry.at("grants").is_null() { json!([]) } else { entry.at("grants").clone() });
                if entry.has("teamCan") {
                    shown.put("teamCan", entry.at("teamCan").clone());
                }
                (id.clone(), Value::Object(shown))
            })
            .collect();
        json!({
            "name": team.at("name"),
            "owner": self.owner_name(),
            "roles": if team.at("roles").is_null() { json!([]) } else { team.at("roles").clone() },
            "groups": if team.at("groups").is_null() { json!([]) } else { team.at("groups").clone() },
            "members": members,
            "chats": if team.at("chats").is_null() { json!({}) } else { team.at("chats").clone() },
            "spaces": spaces,
        })
    }

    /// Context for routine notification target discovery, validation and resolution ("routine-notify-targets-v1"). It is
    /// asked for while the workspace state is held, so only the link's own store is read; the team is the workspace's.
    pub fn notify_targets_context(&self) -> Value {
        let devices: Vec<Value> = self
            .store
            .read(|data| data.devices.clone())
            .iter()
            .map(|device| {
                let mut shown = Map::new();
                shown.put("id", device.at("id").clone());
                shown.put("name", device.at("name").clone());
                shown.put("kind", device.at("kind").clone());
                shown.put("platform", device.at("platform").clone());
                if let Some(member) = device.filled("memberId") {
                    shown.put("memberId", member);
                }
                let notify = !matches!(device.text("kind"), Some("gadget" | "browser"))
                    && self.store.push(device.text("id").unwrap_or_default()).is_some_and(|record| record.at("prefs").yes("routines"));
                shown.put("canNotify", notify);
                Value::Object(shown)
            })
            .collect();
        let (name, profiles) = (self.store.name(), self.store.read(|data| data.profiles.clone()));
        json!({
            "devices": devices,
            "host": {"name": if name.is_empty() { "This computer".to_owned() } else { name }, "platform": bk_core::platform(), "headless": self.neighbors().headless(), "profileLinked": !profiles.at("owner").is_null()},
            "profiles": profiles,
            "ownerName": self.owner_name(),
        })
    }

    // ── a person's own picture ──────────────────────────────────────────────────────────────────

    /// Sets or clears one person's own picture ("people-avatars-v1"): "owner" or a member's id, as the caller is. The picture is
    /// checked here whoever sends it. Answers `{ avatar }`, or `{}` when there is none.
    pub fn set_avatar(&self, person: &str, image: &Value) -> Result<Value> {
        let avatar = clean_avatar(Some(image))?;
        let team = self.team_value();
        if person != OWNER && !team.list("members").iter().any(|member| member.text("id") == Some(person)) {
            refuse!("That team membership is no longer available.");
        }
        let mut next = team.clone();
        let before = team.at("avatars").text(person).map(str::to_owned);
        let avatars = next.object_mut("avatars");
        avatars.shift_remove(person);
        if let Some(avatar) = &avatar {
            avatars.put(person, avatar.as_str());
        }
        // An unchanged picture is not saved or sent again.
        if before != avatar {
            self.set_team(next)?;
        }
        Ok(avatar.map_or_else(|| json!({}), |avatar| json!({"avatar": avatar})))
    }

    // ── roles and groups ────────────────────────────────────────────────────────────────────────

    pub fn save_role(&self, role: &Value) -> Result<Value> {
        // A v1 client only knows the original six scopes. Preserve newer restrictions on edits.
        let clean = clean_role(role).map_err(plain)?;
        let team = self.team_value();
        let previous = team.list("roles").iter().find(|item| item.at("id") == role.at("id"));
        let clean = expanded_role(&clean, previous);
        let mut next = team.clone();
        let roles = next.list_mut("roles");
        roles.retain(|item| item.at("id") != clean.at("id"));
        roles.push(clean);
        self.set_team(next)?;
        Ok(self.team())
    }

    pub fn delete_role(&self, id: &Value) -> Result<Value> {
        let team = self.team_value();
        if !team.list("roles").iter().any(|role| role.at("id") == id) {
            refuse!("That role no longer exists.");
        }
        if team.list("groups").iter().any(|group| group.at("roleId") == id) {
            refuse!("Move every group off this role before deleting it.");
        }
        let mut next = team.clone();
        next.list_mut("roles").retain(|role| role.at("id") != id);
        self.set_team(next)?;
        Ok(self.team())
    }

    pub fn save_group(&self, group: &Value) -> Result<Value> {
        let clean = clean_group(group).map_err(plain)?;
        let team = self.team_value();
        if !team.list("roles").iter().any(|role| role.at("id") == clean.at("roleId")) {
            refuse!("Choose a role that still exists.");
        }
        let mut next = team.clone();
        let groups = next.list_mut("groups");
        groups.retain(|item| item.at("id") != clean.at("id"));
        groups.push(clean);
        self.set_team(next)?;
        Ok(self.team())
    }

    pub fn delete_group(&self, id: &Value, move_to: &Value) -> Result<Value> {
        let mut team = self.team_value();
        if id.as_str() == Some("g_everyone") || !team.list("groups").iter().any(|item| item.at("id") == id) {
            refuse!("That group can't be deleted.");
        }
        let moves = |value: &Value| value.at("groupId") == id;
        let waiting = |request: &Value| moves(request) && request.text("status") == Some("pending");
        let any = team.list("members").iter().any(moves) || team.list("invites").iter().any(moves) || team.list("requests").iter().any(waiting);
        if any {
            if !team.list("groups").iter().any(|item| item.at("id") == move_to && item.at("id") != id) {
                refuse!("Choose a group to move these members to.");
            }
            for member in team.list_mut("members").iter_mut().filter(|member| moves(member)) {
                member.put("groupId", move_to.clone());
            }
            for invite in team.list_mut("invites").iter_mut().filter(|invite| moves(invite)) {
                invite.put("groupId", move_to.clone());
            }
            for request in team.list_mut("requests").iter_mut().filter(|request| waiting(request)) {
                request.put("groupId", move_to.clone());
            }
        }
        team.list_mut("groups").retain(|item| item.at("id") != id);
        self.set_team(team)?;
        Ok(self.team())
    }

    // ── invites ─────────────────────────────────────────────────────────────────────────────────

    /// Whether an invite can still be used: not revoked, not expired and not used up.
    pub fn live_invite(&self, invite: &Value) -> bool {
        !invite.truthy("revoked")
            && invite.number("expiresAt").unwrap_or(0.0) > now_ms() as f64
            && invite.number("uses").unwrap_or(0.0) < invite.number("maxUses").unwrap_or(0.0)
    }

    /// Whether anyone could join now: a hello says so, and says no more.
    pub fn has_live_invite(&self) -> bool {
        self.store.team().list("invites").iter().any(|invite| self.live_invite(invite))
    }

    /// The invite that a code the person typed names, if it is live.
    pub fn find_invite(&self, value: &Value) -> Option<Value> {
        let code = normalize_code(Some(value));
        self.store.team().list("invites").iter().find(|invite| invite.text("code") == Some(code.as_str()) && self.live_invite(invite)).cloned()
    }

    fn invite_by_id(&self, id: &str) -> Option<Value> {
        self.store.team().list("invites").iter().find(|invite| invite.text("id") == Some(id)).cloned()
    }

    fn change_invite(&self, id: &str, change: impl FnOnce(&mut Value)) -> Result<()> {
        self.change_team(|team| {
            if let Some(invite) = team.list_mut("invites").iter_mut().find(|invite| invite.text("id") == Some(id)) {
                change(invite);
            }
        })
    }

    /// An invite's card was put on the relay or taken off it: what is kept of that is only a note, so a write that fails is logged.
    fn note_invite(&self, id: &str, change: impl FnOnce(&mut Value)) {
        if let Err(error) = self.change_invite(id, change) {
            tracing::warn!("the invite's card could not be noted: {error}");
        }
    }

    pub(crate) fn stop_invite_timer(&self, id: &str) {
        if let Some(timer) = self.team_memory.timers.lock().remove(id) {
            timer.abort();
        }
    }

    /// A new invite: `{ groupId, days, maxUses }` with 1, 7 or 30 days and 1, 5 or 25 uses. Answers the invite with its link.
    pub async fn create_invite(self: &Arc<Self>, options: &Value) -> Result<Value> {
        if options.is_null() {
            return Err(Error::system("Cannot destructure 'undefined' or 'null'."));
        }
        let given = |key: &str, usual: Value| if options.has(key) { options.at(key).clone() } else { usual };
        let (group, days, uses) = (given("groupId", "g_everyone".into()), given("days", 7.into()), given("maxUses", 1.into()));
        let one_of = |value: &Value, allowed: [f64; 3]| value.as_f64().is_some_and(|number| allowed.contains(&number));
        if !one_of(&days, [1.0, 7.0, 30.0]) || !one_of(&uses, [1.0, 5.0, 25.0]) {
            refuse!("Choose 1, 7 or 30 days and 1, 5 or 25 uses.");
        }
        let team = self.team_value();
        if !team.list("groups").iter().any(|item| item.at("id") == &group) {
            refuse!("Choose a group that still exists.");
        }
        let code = loop {
            let code = new_invite_code();
            if !team.list("invites").iter().any(|invite| invite.text("code") == Some(code.as_str())) {
                break code;
            }
        };
        let now = now_ms();
        let id = format!("i_{}", new_invite_code());
        let invite = json!({"id": id, "code": code, "groupId": group, "createdAt": now, "expiresAt": now + days.as_i64().unwrap_or(7) * DAY_MS, "maxUses": uses, "uses": 0, "published": false});
        self.change_team(|team| team.list_mut("invites").push(invite.clone()))?;
        self.audit(OWNER, "Created invite", Some(group));
        self.schedule_invite(&id);
        // Whether there is an invitation is something anybody on the network may know.
        self.edge().configure();
        self.changed();
        self.publish_invite(&id).await;
        self.emit(&LinkEvent::Status);
        let mut shown = self.invite_by_id(&id).unwrap_or(invite);
        let link = invite_link(Some(shown.at("code")), &self.store.read(|data| data.public_key.clone()), &self.relay_url());
        shown.put("link", link);
        Ok(shown)
    }

    pub async fn revoke_invite(&self, id: &Value) -> Result<Value> {
        let Some(invite) = id.as_str().and_then(|id| self.invite_by_id(id)) else { refuse!("That invite no longer exists.") };
        let id = invite.text("id").unwrap_or_default().to_owned();
        let published = invite.yes("published");
        self.change_invite(&id, |invite| {
            invite.put("revoked", true);
            invite.put("published", false);
        })?;
        self.change_team(|team| append_event(team, OWNER, "Revoked invite", Some(invite.at("groupId").clone())))?;
        self.stop_invite_timer(&id);
        self.edge().configure();
        if published {
            self.delete_invite_card(&invite).await;
        }
        self.team_changed();
        Ok(self.team())
    }

    fn card_headers(key: &RelayKey, time: i64, signature: String) -> Vec<(String, String)> {
        vec![("x-botkins-key".into(), key.public_key.clone()), ("x-botkins-time".into(), time.to_string()), ("x-botkins-sig".into(), signature)]
    }

    /// Puts the invite's card on the relay, sealed under its own code: whoever has the code can read where this computer is.
    /// Answers whether it is there.
    pub async fn publish_invite(&self, id: &str) -> bool {
        let Some(invite) = self.invite_by_id(id) else { return false };
        if !self.live_invite(&invite) || self.relay_settings().is_none() {
            self.note_invite(id, |invite| invite.put("published", false));
            return false;
        }
        let published = self.put_card(&invite).await;
        self.note_invite(id, |invite| invite.put("published", published));
        self.changed();
        published
    }

    async fn put_card(&self, invite: &Value) -> bool {
        let Some(net) = self.net() else { return false };
        let key = self.store.relay_key();
        let room = room_of(&key.public_key);
        let lookup = invite_lookup(Some(invite.at("code")));
        let code = invite.text("code").unwrap_or_default();
        let card_key = hkdf32(code.as_bytes(), b"botkins-invite-card-v1", &lookup);
        let (server_id, server_key) = self.store.read(|data| (data.server_id.clone(), data.public_key.clone()));
        let value = js::stringify(
            &json!({"v": 1, "serverId": server_id, "serverKey": server_key, "name": self.store.team().at("name"), "room": room, "hosts": self.hosts()}),
        );
        let Ok(nonce) = random::<12>() else { return false };
        let mut sealed = nonce.to_vec();
        sealed.extend(seal(&card_key, &nonce, value.as_bytes(), ""));
        let card = b64u(&sealed);
        let hash = URL_SAFE_NO_PAD.encode(Sha256::digest(card.as_bytes()));
        let time = now_ms().div_euclid(1000);
        let expires = invite.at("expiresAt").clone();
        let Some(signature) = key.sign(&format!("botkins-relay-invite-v1:{room}:{lookup}:{}:{hash}:{time}", js::string(&expires))) else { return false };
        let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
        headers.extend(Self::card_headers(&key, time, signature));
        let body = js::stringify(&json!({"card": card, "expiresAt": expires}));
        let call = Request {
            method: "PUT",
            url: format!("{}/v1/invites/{lookup}", self.relay_url().trim_end_matches('/')),
            headers,
            body: Some(body.into_bytes()),
            timeout_ms: INVITE_CARD_TIMEOUT,
        };
        net.send(call).await.is_ok_and(|answer| answer.status == 204)
    }

    /// Takes an invite's card off the relay. Answers whether it is gone.
    pub async fn delete_invite_card(&self, invite: &Value) -> bool {
        let Some(key) = self.store.read(|data| data.relay.key.clone()).filter(RelayKey::is_valid) else { return false };
        let Some(net) = self.net() else { return false };
        let room = room_of(&key.public_key);
        let lookup = invite_lookup(Some(invite.at("code")));
        let time = now_ms().div_euclid(1000);
        let Some(signature) = key.sign(&format!("botkins-relay-invite-del-v1:{room}:{lookup}:{time}")) else { return false };
        let call = Request {
            method: "DELETE",
            url: format!("{}/v1/invites/{lookup}", self.relay_url().trim_end_matches('/')),
            headers: Self::card_headers(&key, time, signature),
            body: None,
            timeout_ms: INVITE_CARD_TIMEOUT,
        };
        net.send(call).await.is_ok_and(|answer| answer.status == 204)
    }

    /// Waits for an invite to run out and then takes its card off the relay. Only a live invite has a timer.
    pub fn schedule_invite(self: &Arc<Self>, id: &str) {
        self.stop_invite_timer(id);
        let Some(invite) = self.invite_by_id(id) else { return };
        if !self.live_invite(&invite) {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let left = (invite.whole("expiresAt").unwrap_or(0) - now_ms()).clamp(0, LONGEST_TIMER_MS);
        let (host, id) = (Arc::downgrade(self), id.to_owned());
        let held = id.clone();
        let task = runtime.spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(left as u64)).await;
            let Some(host) = host.upgrade() else { return };
            let Some(invite) = host.invite_by_id(&id) else { return };
            if invite.whole("expiresAt").unwrap_or(0) > now_ms() {
                return host.schedule_invite(&id);
            }
            host.team_memory.timers.lock().remove(&id);
            host.note_invite(&id, |invite| invite.put("published", false));
            host.delete_invite_card(&invite).await;
            host.team_changed();
        });
        self.team_memory.timers.lock().insert(held, task.abort_handle());
    }

    /// Looks at every invite again: its timer, and whether its card is on the relay (the relay was switched, or the team renamed).
    pub async fn sync_invites(self: &Arc<Self>) {
        let ids: Vec<String> = self.store.team().list("invites").iter().filter_map(|invite| invite.text("id").map(str::to_owned)).collect();
        for id in ids {
            self.schedule_invite(&id);
            let Some(invite) = self.invite_by_id(&id) else { continue };
            if self.live_invite(&invite) && self.relay_settings().is_some() {
                self.publish_invite(&id).await;
            } else if invite.yes("published") {
                self.note_invite(&id, |invite| invite.put("published", false));
                self.delete_invite_card(&invite).await;
            }
        }
        if let Err(error) = self.store.change(|_| ()) {
            tracing::warn!("the invites could not be kept: {error}");
        }
    }

    /// [`sync_invites`](Self::sync_invites), in the background.
    pub fn sync_invites_later(self: &Arc<Self>) {
        let host = self.clone();
        later(async move { host.sync_invites().await });
    }

    /// Ends every invite's timer: the host stops.
    pub fn stop_invite_timers(&self) {
        for (_, timer) in self.team_memory.timers.lock().drain() {
            timer.abort();
        }
    }

    // ── members ─────────────────────────────────────────────────────────────────────────────────

    /// Grant or revoke enrollment without changing the member's role, pairing or any other person's devices.
    fn set_device_enrollment(&self, call: &Call) -> Result<Value> {
        if !call.caller.is_owner() {
            refuse!("Only the owner can do that.");
        }
        let (Some(id), Some(allowed)) = (call.args.at(0).as_str().filter(|id| !id.is_empty()), call.args.at(1).as_bool()) else {
            refuse!("Choose a member and turn device enrollment on or off.");
        };
        self.store.commit(|data| {
            // Check the live pairing under the same lock as the grant. A device may have left
            // the team or lost its owner pairing since the Link authorized this call.
            if let Some(caller) = &call.caller.device
                && !data.device(&caller.id).is_some_and(|device| !device.has("memberId") && matches!(device.text("kind"), Some("phone" | "desktop")))
            {
                refuse!("Only the owner's phone or computer can do that.");
            }
            if let Some(server) = call.args.0.get(2)
                && server.as_str() != Some(&data.server_id)
            {
                refuse!("The selected computer changed. Choose the member again.");
            }
            let team = Arc::make_mut(&mut data.team);
            let Some(member) = team.list_mut("members").iter_mut().find(|member| member.text("id") == Some(id)) else {
                refuse!("That member is no longer on the team.");
            };
            let changed = member.yes("canEnrollDevices") != allowed;
            member.set("canEnrollDevices", allowed.then_some(true));
            if !allowed {
                for device in data.devices.iter_mut().filter(|device| device.text("memberId") == Some(id)) {
                    device.drop_field("desktopEnrollment");
                }
            }
            if changed {
                let action = if allowed { "Allowed device enrollment" } else { "Revoked device enrollment" };
                append_event(team, OWNER, action, Some(id.into()));
            }
            Ok(())
        })?;
        self.team_changed();
        Ok(self.team())
    }

    pub fn move_member(&self, member: &Value, group: &Value) -> Result<Value> {
        let team = self.team_value();
        let Some(id) = team.list("members").iter().find(|item| item.at("id") == member).and_then(|item| item.text("id")).map(str::to_owned) else {
            refuse!("That member is no longer on the team.")
        };
        if !team.list("groups").iter().any(|item| item.at("id") == group) {
            refuse!("Choose a group that still exists.");
        }
        self.change_team(|team| {
            if let Some(held) = team.list_mut("members").iter_mut().find(|item| item.text("id") == Some(&id)) {
                held.put("groupId", group.clone());
            }
        })?;
        self.team_changed();
        Ok(self.team())
    }

    /// The owner renames a member ("member-rename-v1"). The member and each of their devices take the name, and every session
    /// is told at once.
    pub fn rename_member(&self, member: &Value, name: &Value) -> Result<Value> {
        let clean = team_name(name, "member")?;
        let renamed = match member.as_str() {
            Some(member) => self.store.rename_member(member, &Value::from(clean.as_str()))?,
            None => false,
        };
        if !renamed {
            refuse!("That member is no longer on the team.");
        }
        self.changed();
        self.team_changed();
        Ok(self.team())
    }

    pub fn rename_team(self: &Arc<Self>, name: &Value) -> Result<Value> {
        let clean = team_name(name, "team")?;
        let mut team = self.team_value();
        team.put("name", clean);
        self.set_team(team)?;
        self.sync_invites_later();
        Ok(self.team())
    }

    /// Removes a member: their devices and sessions end, what they were typing stops, their invitations, their own view and
    /// picture go, their grants on spaces go and the spaces they made pass to the owner as private. Their waiting requests and
    /// work stop through `TeamAccess` (`bk_team::revocation`).
    pub fn remove_member(&self, member: &str) -> Result<Value> {
        if !self.store.team().list("members").iter().any(|item| item.text("id") == Some(member)) {
            refuse!("That member is no longer on the team.");
        }
        let devices: Vec<String> = self.store.read(|data| {
            data.devices.iter().filter(|device| device.text("memberId") == Some(member)).filter_map(|device| device.text("id").map(str::to_owned)).collect()
        });
        // Every device of theirs loses its sessions at once, even when a removal can't be kept: the first failure is told after.
        let mut failed = None;
        for id in devices {
            if let Err(error) = self.forget_device(&id, false) {
                failed.get_or_insert(error);
            }
        }
        if let Some(error) = failed {
            return Err(error);
        }
        self.drop_member_profile(member);
        // Their invitations and their own view go with them.
        self.neighbors().forget_typing_person(member);
        let team = self.team_value();
        let chats: Map = team
            .at("chats")
            .as_object()
            .into_iter()
            .flatten()
            .map(|(id, invited)| {
                (
                    id.clone(),
                    Value::from(invited.as_array().into_iter().flatten().filter(|person| person.as_str() != Some(member)).cloned().collect::<Vec<_>>()),
                )
            })
            .filter(|(_, invited)| invited.as_array().is_some_and(|list| !list.is_empty()))
            .collect();
        let without = |key: &str| {
            let mut held = team.at(key).as_object().cloned().unwrap_or_default();
            held.shift_remove(member);
            held
        };
        let (views, avatars) = (without("views"), without("avatars"));
        // Their grants on spaces go; the spaces they made pass to the owner and become private.
        let mut next = self.spaces_without_member(&team, member);
        let members: Vec<Value> = next.list("members").iter().filter(|item| item.text("id") != Some(member)).cloned().collect();
        next.put("members", members);
        next.put("chats", chats);
        next.put("views", views);
        next.put("avatars", avatars);
        self.set_team(next)?;
        self.sync_space_links();
        Ok(self.team())
    }

    // ── people in a chat, and each member's own view ("team-people-v1") ─────────────────────────

    /// The chat as the rules read it: its fields, without its messages.
    pub fn chat_of(&self, chat_id: &str) -> Option<Value> {
        if chat_id.is_empty() {
            return None;
        }
        let ws = self.ws().ok()?;
        let state = ws.read();
        state.chat(chat_id).and_then(|chat| serde_json::to_value(chat).ok())
    }

    /// The ids of every chat there is.
    pub fn chat_ids(&self) -> Vec<String> {
        self.ws().map(|ws| ws.read().chats().iter().map(|chat| chat.id.clone()).collect()).unwrap_or_default()
    }

    /// Whether any message of the chat is one a bot told its person alone (a proactive alert).
    fn holds_alerts(&self, chat_id: &str) -> bool {
        let Ok(ws) = self.ws() else { return false };
        let messages = ws.read().chat(chat_id).map(|chat| chat.messages.clone());
        messages.is_some_and(|messages| {
            messages.iter().any(|message| serde_json::to_value(message).is_ok_and(|message| message.truthy("alert") || message.truthy("proactiveRunId")))
        })
    }

    /// Who started a chat and who was invited. An unknown chat is the owner's, with nobody invited. `{ createdBy, invited }`.
    pub fn chat_people(&self, chat_id: &str) -> Value {
        let people = chat_people(&self.store.team(), &self.chat_of(chat_id).unwrap_or_else(|| json!({"id": chat_id})));
        json!({"createdBy": people.created_by, "invited": people.invited})
    }

    /// Chat id → invited person ids, for the local window's snapshot.
    pub fn chat_invites(&self) -> Value {
        let team = self.store.team();
        Value::Object(
            team.at("chats")
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(_, list)| list.as_array().is_some_and(|list| !list.is_empty()))
                .map(|(id, list)| (id.clone(), list.clone()))
                .collect(),
        )
    }

    /// Whether a person ("owner" or a member's id) is in a chat. A chat that isn't known is the owner's.
    pub fn in_chat(&self, chat_id: &str, person: &str) -> bool {
        match self.chat_of(chat_id) {
            Some(chat) => bk_team::authorize::member_in_chat(&self.store.team(), &chat, person),
            None => person == OWNER,
        }
    }

    /// Whether a chat's replies and questions are the owner's to hear of: the owner started it or was invited.
    pub fn notifies_owner(&self, chat_id: &str) -> bool {
        self.in_chat(chat_id, OWNER)
    }

    /// Invites a person to a chat. Answers who is invited. `actor` is who asked.
    pub fn invite_to_chat(&self, chat_id: &Value, person: &Value, actor: &str) -> Result<Value> {
        let team = self.team_value();
        let chat_id = chat_id.as_str().unwrap_or_default();
        let Some(chat) = self.chat_of(chat_id) else { refuse!("That chat is no longer available.") };
        if chat.truthy("hostDispatch") {
            refuse!("A cross-host Teamwork chat is private to the owner.");
        }
        if chat.truthy("main") {
            refuse!("Main chat stays private. Invite people to a new chat instead.");
        }
        if private_proactive_chat(&chat) || self.holds_alerts(chat_id) {
            refuse!("This chat holds one person's alerts and can't be shared.");
        }
        if is_geofence_routine_chat(&chat) {
            refuse!("Geofence routine chats stay private to the owner.");
        }
        let is_owner = person.as_str() == Some(OWNER);
        if !is_owner && !team.list("members").iter().any(|member| member.at("id") == person) {
            refuse!("That person is no longer on the team.");
        }
        let people = chat_people(&team, &chat);
        if people.created_by == *person || people.invited.contains(person) {
            return Ok(Value::Array(people.invited));
        }
        // Isolated work only supports direct chats: such a person would isolate the whole channel, and
        // keep its others from replying.
        let isolated = || person.as_str().and_then(|person| bk_team::roles::role_of_member(&team, person)).is_some_and(|role| role.truthy("isolated"));
        if chat.truthy("topicChannel") && !is_owner && isolated() {
            refuse!("This person can only join direct chats. Start a separate chat with them.");
        }
        // An invite never widens a role: the person's role has to allow the chat's bot.
        if !is_owner && !self.may_use_bot_of(&team, &chat, person) {
            refuse!("That person's role can't use this chat's bot. Change their role in Team settings first.");
        }
        if people.invited.len() + 1 >= MAX_CHAT_PEOPLE {
            refuse!("A chat holds up to {MAX_CHAT_PEOPLE} people.");
        }
        // Chats that are gone leave the list when it is next changed.
        let known: std::collections::HashSet<String> = self.chat_ids().into_iter().collect();
        let mut chats: Map =
            team.at("chats").as_object().into_iter().flatten().filter(|(id, _)| known.contains(*id)).map(|(id, list)| (id.clone(), list.clone())).collect();
        let mut invited = people.invited;
        invited.push(person.clone());
        chats.put(chat_id, invited.clone());
        let mut next = team;
        next.put("chats", chats);
        self.set_team_as(next, actor)?;
        Ok(Value::Array(invited))
    }

    /// Whether the person's role lets them use the chat's bot (`authorize` of `link.messages` as if they started it).
    fn may_use_bot_of(&self, team: &Value, chat: &Value, person: &Value) -> bool {
        let member = team.list("members").iter().find(|member| member.at("id") == person);
        let mut principal = json!({"kind": "member", "memberId": person, "name": member.map_or(Value::from(""), |member| member.at("name").clone())});
        if let Some(group) = member.filter(|member| member.has("groupId")) {
            principal.put("groupId", group.at("groupId").clone());
        }
        let mut chat = chat.clone();
        chat.put("createdBy", person.clone());
        let bots: Vec<Value> = match self.ws() {
            Ok(ws) => {
                let state = ws.read();
                let wanted: Vec<&str> = chat.text("botId").into_iter().chain(chat.texts("botIds")).collect();
                state.bots().iter().filter(|bot| wanted.contains(&bot.id.as_str())).filter_map(|bot| serde_json::to_value(bot).ok()).collect()
            }
            Err(_) => Vec::new(),
        };
        let chat_id = chat.at("id").clone();
        let lookups = JsonLookups::new(json!({"chat": [chat], "bot": bots}));
        authorize(&principal, team, "link.messages", &[chat_id, json!(0)], &lookups).is_empty()
    }

    /// Takes a person out of a chat. Answers who is still invited. Their card on their phones ends with their place in it.
    pub fn remove_from_chat(&self, chat_id: &Value, person: &Value, actor: &str) -> Result<Value> {
        let id = js::string(chat_id);
        let who = js::string(person);
        self.neighbors().clear_typing(&id, Some(&who));
        let team = self.team_value();
        let invited: Vec<Value> = team.at("chats").at(&id).as_array().into_iter().flatten().filter(|held| held != &person).cloned().collect();
        let mut rest: Map = team.at("chats").as_object().cloned().unwrap_or_default();
        rest.shift_remove(&id);
        if !invited.is_empty() {
            rest.put(&id, invited.clone());
        }
        let mut next = team;
        next.put("chats", rest);
        self.set_team_as(next, actor)?;
        let theirs: Vec<String> = self.store.read(|data| {
            data.devices
                .iter()
                .filter(|device| device.filled("memberId").unwrap_or(OWNER) == who)
                .filter_map(|device| device.text("id").map(str::to_owned))
                .collect()
        });
        for device in theirs {
            if self.store.push(&device).is_some_and(|push| push.at("activities").has(&id)) {
                self.neighbors().end_activity(&device, &id);
            }
        }
        Ok(Value::Array(invited))
    }

    /// A chat was deleted: its invitations and everyone's marks on it go.
    pub fn remove_chat_people(&self, chat_id: &str) -> Result<()> {
        self.neighbors().clear_typing(chat_id, None);
        let team = self.team_value();
        let mut next = team.clone();
        next.object_mut("chats").shift_remove(chat_id);
        let views: Map = team
            .at("views")
            .as_object()
            .into_iter()
            .flatten()
            .map(|(member, held)| {
                let mut view = held.clone();
                // The section a person put it in goes with it.
                if view.at("chatSections").at("of").has(chat_id) {
                    view.object_mut("chatSections").object_mut("of").shift_remove(chat_id);
                }
                if view.at("messagePins").has(chat_id) {
                    let pins = view.object_mut("messagePins");
                    pins.shift_remove(chat_id);
                    if pins.is_empty() {
                        view.drop_field("messagePins");
                    }
                }
                if view.at("chats").has(chat_id) {
                    view.object_mut("chats").shift_remove(chat_id);
                }
                (member.clone(), view)
            })
            .collect();
        next.put("views", views);
        self.set_team_quiet(next)
    }
}

fn the_caller(call: &Call) -> String {
    call.caller.person.clone()
}

/// Registers the owner's team calls (`link.team.*`) and the window's own (`team-ipc.mjs`).
pub(crate) fn install(host: &Arc<LinkHost>, registry: &mut Registry) {
    let h = host.clone();
    registry.answer("link.team.get", move |_| Ok(h.team()));
    let h = host.clone();
    registry.answer("link.team.saveRole", move |call| h.save_role(call.args.at(0)));
    let h = host.clone();
    registry.answer("link.team.deleteRole", move |call| h.delete_role(call.args.at(0)));
    let h = host.clone();
    registry.answer("link.team.saveGroup", move |call| h.save_group(call.args.at(0)));
    let h = host.clone();
    registry.answer("link.team.deleteGroup", move |call| h.delete_group(call.args.at(0), call.args.at(1)));
    let h = host.clone();
    registry.call("link.team.createInvite", move |call| {
        let h = h.clone();
        async move { h.create_invite(options_of(&call)).await }
    });
    let h = host.clone();
    registry.call("link.team.revokeInvite", move |call| {
        let h = h.clone();
        async move { h.revoke_invite(call.args.at(0)).await }
    });
    let h = host.clone();
    registry.call("link.team.approve", move |call| {
        let h = h.clone();
        async move { h.approve(call.args.at(0), call.args.at(1)).await }
    });
    let h = host.clone();
    registry.answer("link.team.deny", move |call| h.deny(call.args.at(0)));
    let h = host.clone();
    registry.answer("link.team.moveMember", move |call| h.move_member(call.args.at(0), call.args.at(1)));
    let h = host.clone();
    registry.answer("link.team.removeMember", move |call| h.remove_member(&text_or_none(call.args.at(0))));
    let h = host.clone();
    registry.answer("link.team.rename", move |call| h.rename_team(call.args.at(0)));
    let h = host.clone();
    registry.answer("link.team.renameMember", move |call| h.rename_member(call.args.at(0), call.args.at(1)));
    let h = host.clone();
    registry.answer("link.team.setDeviceEnrollment", move |call| h.set_device_enrollment(call));
    let h = host.clone();
    registry.answer("link.team.inviteToChat", move |call| h.invite_to_chat(call.args.at(0), call.args.at(1), &the_caller(call)));
    let h = host.clone();
    registry.answer("link.team.removeFromChat", move |call| h.remove_from_chat(call.args.at(0), call.args.at(1), &the_caller(call)));
    // The window's own: the owner's Team settings, and the people of a chat.
    let h = host.clone();
    registry.answer("team", move |_| Ok(h.team()));
    let h = host.clone();
    registry.answer("saveTeamRole", move |call| h.save_role(call.args.at(0)));
    let h = host.clone();
    registry.answer("deleteTeamRole", move |call| h.delete_role(call.args.at(0)));
    let h = host.clone();
    registry.answer("saveTeamGroup", move |call| h.save_group(call.args.at(0)));
    let h = host.clone();
    registry.answer("deleteTeamGroup", move |call| h.delete_group(call.args.at(0), call.args.at(1)));
    let h = host.clone();
    registry.call("createTeamInvite", move |call| {
        let h = h.clone();
        async move { h.create_invite(options_of(&call)).await }
    });
    let h = host.clone();
    registry.call("revokeTeamInvite", move |call| {
        let h = h.clone();
        async move { h.revoke_invite(call.args.at(0)).await }
    });
    let h = host.clone();
    registry.call("approveTeamRequest", move |call| {
        let h = h.clone();
        async move { h.approve(call.args.at(0), call.args.at(1)).await }
    });
    let h = host.clone();
    registry.answer("denyTeamRequest", move |call| h.deny(call.args.at(0)));
    let h = host.clone();
    registry.answer("moveTeamMember", move |call| h.move_member(call.args.at(0), call.args.at(1)));
    let h = host.clone();
    registry.answer("removeTeamMember", move |call| h.remove_member(&text_or_none(call.args.at(0))));
    let h = host.clone();
    registry.answer("renameTeam", move |call| h.rename_team(call.args.at(0)));
    let h = host.clone();
    registry.answer("renameTeamMember", move |call| h.rename_member(call.args.at(0), call.args.at(1)));
    let h = host.clone();
    registry.answer("chatPeople", move |call| Ok(h.chat_people(&call.args.string(0))));
    let h = host.clone();
    registry.answer("inviteToChat", move |call| h.invite_to_chat(&Value::from(call.args.string(0)), &Value::from(call.args.string(1)), OWNER));
    let h = host.clone();
    registry.answer("removeFromChat", move |call| h.remove_from_chat(&Value::from(call.args.string(0)), &Value::from(call.args.string(1)), OWNER));
    let h = host.clone();
    registry.answer("setMyAvatar", move |call| {
        if call.caller.device.as_ref().is_some_and(|device| device.kind == "gadget") {
            refuse!("A gadget has no picture of its own.");
        }
        if call.args.0.len() > 1 {
            refuse!("Choose one picture.");
        }
        h.set_avatar(&call.caller.person, call.args.at(0))
    });
}

/// The options a call gives, when it gives any: `null` is a mistake that is no sentence, nothing is `{}`.
fn options_of(call: &Call) -> &Value {
    static NOTHING: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| json!({}));
    match call.args.0.first() {
        None => &NOTHING,
        Some(value) => value,
    }
}

/// An id as the calls read it; what is no text names nobody.
fn text_or_none(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}
