//! Choosing, pairing, renaming and forgetting computers, and joining a team: the lifecycle half of
//! `RemoteHosts` (`desktop/desktop/remotehosts.mjs`: `use`, `stop`, `pair`, `rename`, `forget`, `once`
//! and the team-join steps). The state they work on is in [`crate::hosts`].

use std::sync::Arc;
use std::time::Duration;

use bk_base::json::{Map, Value, json};
use bk_base::{Error, Result, js, now_ms};
use bk_linkclient::client::{LinkClient, WakeReason};
use bk_linkclient::enroll::{self, JoinResult, JoinTarget};
use bk_linkclient::error::{ErrorCode, LinkError};
use bk_linkclient::keys::{PairDevice, Pairing};
use bk_linkclient::pairing::{self, PairTarget};
use bk_linkclient::wire::Fetch;
use futures_util::future::FutureExt;
use regex::Regex;

use crate::hosts::{Host, Join, PairInput, RemoteHosts, Slot, State, Stopping, platform_of, state_name};
use crate::view::{HOST_RENAME, WATCHED, snapshot_of, text60};

/// What to do, outside the lock, once a connection has been taken out of the state.
pub(crate) struct StopActions {
    pub client: Option<Arc<LinkClient>>,
    pub transport: Option<Arc<dyn Fetch>>,
    pub stopping: Option<Stopping>,
}

fn said_error(error: &LinkError) -> Error {
    Error::new(error.message.clone())
}

fn unreached() -> &'static str {
    "The other computer couldn't be reached. Check the address, and that both are on the same network."
}

impl RemoteHosts {
    /// Takes the connection in use out of the state and ends the screen viewer; the caller finishes with
    /// [`finish_stop`](Self::finish_stop) once it has let go of the lock.
    pub(crate) fn stop_state(&self, state: &mut State) -> StopActions {
        let active = state.active.take();
        if active.is_some() {
            state.selection += 1;
        }
        let stopping = self.stop_screen_state(state, active.as_ref().map(|slot| slot.host_id.clone()).or_else(|| state.current.clone()));
        StopActions { client: active.as_ref().map(|slot| slot.client.clone()), transport: active.map(|slot| slot.transport), stopping }
    }

    /// Stops the client and rests its transport, after the screen viewer has said goodbye if there was one.
    pub(crate) fn finish_stop(&self, actions: StopActions) {
        let StopActions { client, transport, stopping } = actions;
        let end = move || {
            if let Some(client) = client {
                client.stop();
            }
            if let Some(transport) = transport {
                transport.rest(true);
            }
        };
        match stopping {
            Some(stopping) => {
                tokio::spawn(async move {
                    stopping.await;
                    end();
                });
            }
            None => end(),
        }
    }

    /// Stops the computer in use.
    pub fn stop(&self) {
        let actions = self.stop_state(&mut self.inner.state.lock());
        self.finish_stop(actions);
    }

    /// End only this window's viewer. A later viewer on the same paired device waits for the old stop.
    pub(crate) fn stop_screen_state(&self, state: &mut State, current: Option<String>) -> Option<Stopping> {
        let Some(viewer) = state.viewer.take() else { return current.and_then(|id| state.stops.get(&id).map(|(_, stopping)| stopping.clone())) };
        viewer.cancel.cancel();
        let previous = state.stops.get(&viewer.host_id).map(|(_, stopping)| stopping.clone());
        let (client, tab_id) = (viewer.client.clone(), viewer.tab_id.clone());
        let stopping: Stopping = async move {
            if let Some(previous) = previous {
                previous.await;
            }
            let said = async {
                match tab_id {
                    Some(tab) => client.call("link.screen.tab", vec![json!("stop"), json!({ "id": tab })]).await,
                    None => client.call("link.screen.stop", vec![]).await,
                }
            };
            let _ = tokio::time::timeout(Duration::from_secs(5), said).await;
        }
        .boxed()
        .shared();
        state.stop_serial += 1;
        let serial = state.stop_serial;
        state.stops.insert(viewer.host_id.clone(), (serial, stopping.clone()));
        let (inner, host_id, waiting) = (self.weak(), viewer.host_id, stopping.clone());
        tokio::spawn(async move {
            waiting.await;
            if let Some(inner) = inner.upgrade() {
                let mut state = inner.state.lock();
                if state.stops.get(&host_id).is_some_and(|(held, _)| *held == serial) {
                    state.stops.remove(&host_id);
                }
            }
        });
        Some(stopping)
    }

    /// End only this window's viewer.
    pub fn stop_screen(&self) {
        let current = self.inner.state.lock().current.clone();
        let _ = self.stop_screen_state(&mut self.inner.state.lock(), current);
    }

    /// Shows a host in the window (its id), or this computer (`None`).
    pub fn use_host(&self, id: Option<&str>) -> Result<Option<Value>> {
        // A computer that can't be used now changes nothing of what the window shows.
        let host = id.filter(|id| !id.is_empty()).map(|id| self.find(id)).transpose()?;
        let was_unified = {
            let mut state = self.inner.state.lock();
            // What was in use before a credential didn't open is no longer the person's choice.
            state.resting_current = None;
            std::mem::take(&mut state.unified)
        };
        if was_unified {
            self.stop_pool();
        }
        let Some(host) = host else {
            let actions = {
                let mut state = self.inner.state.lock();
                let actions = self.stop_state(&mut state);
                state.current = None;
                self.save(&mut state);
                actions
            };
            self.finish_stop(actions);
            self.changed();
            return Ok(None);
        };
        let waking = {
            let state = self.inner.state.lock();
            if state.current.as_deref() == Some(&host.id) { state.active.as_ref().map(|slot| (slot.state != "online", slot.client.clone())) } else { None }
        };
        if let Some((offline, client)) = waking {
            // Choosing the computer in use again while it can't be reached is Try again: it is looked
            // for at once, at every address, also one where a different computer answered before.
            if offline {
                client.wake(Some(WakeReason::Network));
            }
            return self.in_use();
        }
        let (actions, serial) = {
            let mut state = self.inner.state.lock();
            let actions = self.stop_state(&mut state);
            state.selection += 1;
            state.current = Some(host.id.clone());
            self.save(&mut state);
            state.serial += 1;
            (actions, state.serial)
        };
        self.finish_stop(actions);
        let transport = self.transport();
        let client = match self.client_for(&host, false, None, serial, transport.clone()) {
            Ok(client) => client,
            Err(error) => {
                self.inner.state.lock().current = None;
                return Err(error);
            }
        };
        {
            let mut state = self.inner.state.lock();
            let mut slot = Slot::new(&host.id, serial, client.clone(), transport);
            slot.state = state_name(bk_linkclient::client::LinkState::Connecting);
            state.active = Some(slot);
        }
        client.start(false);
        self.changed();
        self.in_use()
    }

    /// The chats the window is looking at: the host sends their messages and their running turn.
    pub fn watch(&self, chat_ids: &[Value]) {
        if self.is_unified() {
            return self.watch_unified(chat_ids);
        }
        let mut next: Vec<String> = Vec::new();
        for id in chat_ids {
            if let Some(id) = id.as_str().filter(|id| !id.is_empty())
                && !next.iter().any(|held| held == id)
            {
                next.push(id.to_owned());
            }
        }
        next.truncate(WATCHED);
        let client = {
            let mut state = self.inner.state.lock();
            let Some(slot) = state.active.as_mut() else { return };
            if slot.watching == next {
                return;
            }
            slot.watching = next.clone();
            slot.client.clone()
        };
        client.watch(&next, None, None);
    }

    /// The computer in use's state as the window reads it. `own` is this computer's own settings.
    pub fn snapshot(&self, own: &Value) -> Value {
        let parts = self.inner.state.lock().active.as_ref().map(|slot| slot.parts.clone()).unwrap_or_default();
        snapshot_of(&Value::Object(parts), own)
    }

    /// Ends the earlier connection to a host that is about to be replaced: the one in use, and its place in the pool.
    pub(crate) fn retire(&self, id: &str, in_use: bool) {
        let (actions, pooled) = {
            let mut state = self.inner.state.lock();
            let actions = in_use.then(|| self.stop_state(&mut state));
            if in_use {
                state.current = None;
            }
            let at = state.pool.iter().position(|slot| slot.host_id == id);
            (actions, at.map(|at| state.pool.remove(at)))
        };
        if let Some(actions) = actions {
            self.finish_stop(actions);
        }
        if let Some(slot) = pooled {
            slot.client.stop();
        }
    }

    /// Puts a host last in the list, and goes on with it if it was in use.
    pub(crate) fn insert_host(&self, host: Host, in_use: bool) {
        let id = host.id.clone();
        let unified = {
            let mut state = self.inner.state.lock();
            state.hosts.retain(|held| held.id != id);
            state.hosts.push(host);
            self.save(&mut state);
            state.unified
        };
        if in_use {
            let _ = self.use_host(Some(&id));
        } else if unified {
            self.sync_pool();
        }
    }

    fn device(&self, name: Option<&str>) -> PairDevice {
        let options = &self.inner.options;
        let given = name.map(|name| text60(&json!(name))).unwrap_or_default();
        let name = [given, text60(&json!(options.device.name))].into_iter().find(|name| !name.is_empty()).unwrap_or_else(|| "Computer".into());
        PairDevice { name, platform: platform_of(&options.device), kind: Some("desktop".into()), ..PairDevice::default() }
    }

    /// Pairs with a host: `link` is the pairing link its QR code holds, or `address` and `code` are what the
    /// person typed. Pairing again with a host replaces this app's earlier entry for it.
    pub async fn pair(&self, input: &PairInput) -> Result<Value> {
        let link = input.link.as_deref().map(js::trim).filter(|link| !link.is_empty());
        let target = match link {
            Some(link) => pairing::parse_pairing_url(link).ok_or_else(|| Error::new("That isn't a Botkins pairing link."))?,
            None => {
                let host = pairing::normalize_host_default(input.address.as_deref().unwrap_or(""))
                    .ok_or_else(|| Error::new("Enter the other computer's address, such as 192.168.1.20."))?;
                if text60(&json!(input.code.as_deref().unwrap_or(""))).is_empty() {
                    return Err(Error::new("Enter the pairing code the other computer shows."));
                }
                PairTarget { hosts: vec![host], code: input.code.clone().unwrap_or_default(), ..PairTarget::default() }
            }
        };
        let device = self.device(input.name.as_deref());
        let transport = self.transport();
        let mut attempt = 1;
        let paired = loop {
            match enroll::pair(&*transport, &target, &device).await {
                Ok(paired) => break Ok(paired),
                // A computer that is busy can be slow to answer the first time: asked again, twice at most.
                // Nothing reached it, so no try of the code was used.
                Err(error) if matches!(error.code, ErrorCode::Offline | ErrorCode::NotFound) && attempt < 3 => attempt += 1,
                Err(error) => break Err(error),
            }
        };
        transport.rest(true);
        let paired = paired.map_err(|error| {
            Error::new(match error.code {
                ErrorCode::Code => "That code isn't right. Check it on the other computer.".to_owned(),
                ErrorCode::Closed => "That code is no longer open. Start pairing again on the other computer.".to_owned(),
                ErrorCode::Protocol => "The two apps are different versions. Update Botkins on both computers.".to_owned(),
                ErrorCode::Offline | ErrorCode::NotFound => unreached().to_owned(),
                _ => error.message.clone(),
            })
        })?;
        self.settle_pairing(paired, &target).await
    }

    async fn settle_pairing(&self, paired: Pairing, target: &PairTarget) -> Result<Value> {
        // Paired with this host before: the name the person gave it here is kept.
        let (earlier, current) = {
            let state = self.inner.state.lock();
            (state.host(&paired.server_id).cloned(), state.current.clone())
        };
        let name = [
            earlier.as_ref().map(|host| host.name.clone()).unwrap_or_default(),
            text60(&json!(paired.name)),
            target.name.as_deref().map_or_else(String::new, |name| text60(&json!(name))),
        ]
        .into_iter()
        .find(|name| !name.is_empty())
        .unwrap_or_else(|| "Computer".into());
        let entry = Host {
            id: paired.server_id.clone(),
            name,
            team: String::new(),
            member: paired.member == Some(true),
            profile_bound: false,
            added_at: json!(now_ms()),
            pairing: paired.clone(),
        };
        // Pairing again with the host in use: the window goes on with the new credential.
        let in_use = current.as_deref() == Some(&entry.id);
        self.retire(&entry.id, in_use);
        // The host is told to drop this app's earlier entry, so it lists this app once.
        if let Some(earlier) = &earlier
            && earlier.pairing.device_id != paired.device_id
        {
            self.once(&paired, "link.devices.remove", vec![json!(earlier.pairing.device_id)]).await;
        }
        let result = json!({ "id": entry.id, "name": entry.name });
        self.insert_host(entry, in_use);
        self.changed();
        Ok(result)
    }

    /// Renames a paired computer. An owner's computer that names `host-rename-v1` takes the name itself, so
    /// every device and the profile directory show it; a team or an older computer keeps it here only.
    pub async fn rename(&self, id: &str, name: &Value) -> Result<Value> {
        let host = self.find(id)?;
        let clean = text60(name);
        if clean.is_empty() {
            return Err(Error::new("Give the computer a name."));
        }
        // (`text(name)` cuts to 60 units already, so the JS's check for a longer name never fires.)
        let mut synced = false;
        let mut new_name = None;
        if !host.member {
            let live = {
                let state = self.inner.state.lock();
                state.slot_of(id).map(|slot| (slot.client.clone(), crate::hosts::capabilities_of(&slot.parts)))
            };
            let renameable = live.as_ref().is_none_or(|(_, caps)| caps.as_ref().is_none_or(|caps| caps.iter().any(|cap| cap == HOST_RENAME)));
            if renameable {
                let (client, owned) = match &live {
                    Some((client, _)) => (client.clone(), false),
                    None => (self.lone_client(&host.pairing)?, true),
                };
                let answer = client.call("link.host.rename", vec![json!(clean)]).await;
                if owned {
                    client.stop();
                }
                match answer {
                    Ok(answer) => {
                        let named = text60(answer.get("name").unwrap_or(&Value::Null));
                        new_name = Some(if named.is_empty() { clean.clone() } else { named });
                        synced = true;
                    }
                    Err(error) => {
                        let current = self.find(id).map(|held| held.name).unwrap_or_else(|_| host.name.clone());
                        if error.code == ErrorCode::Offline {
                            return Err(Error::new(format!("{current} can't be reached right now. Try again when it is online.")));
                        }
                        let message = error.message.to_lowercase();
                        if !(message.contains("support that yet") || message.contains("can't be done from a phone")) {
                            return Err(said_error(&error));
                        }
                    }
                }
            }
        }
        let name = new_name.unwrap_or(clean);
        {
            let mut state = self.inner.state.lock();
            if let Some(held) = state.host_mut(id) {
                held.name = name.clone();
            }
            self.save(&mut state);
        }
        self.changed();
        Ok(json!({ "name": name, "synced": synced }))
    }

    /// Unpairs. The host is told when it can be reached; either way the credential is gone from here.
    pub async fn forget(&self, id: &str) -> Result<()> {
        if self.forget_resting(id) {
            self.changed();
            return Ok(());
        }
        let host = self.find(id)?;
        enum Where {
            Current(Option<Arc<LinkClient>>),
            Pooled(Arc<LinkClient>),
            Elsewhere,
        }
        let place = {
            let state = self.inner.state.lock();
            if state.current.as_deref() == Some(id) {
                Where::Current(state.active.as_ref().map(|slot| slot.client.clone()))
            } else if let Some(slot) = state.pool_slot(id) {
                Where::Pooled(slot.client.clone())
            } else {
                Where::Elsewhere
            }
        };
        match place {
            Where::Current(client) => {
                if let Some(client) = client {
                    let _ = client.call("link.unpair", vec![]).await;
                }
                let actions = {
                    let mut state = self.inner.state.lock();
                    let actions = self.stop_state(&mut state);
                    state.current = None;
                    actions
                };
                self.finish_stop(actions);
            }
            Where::Pooled(client) => {
                let _ = client.call("link.unpair", vec![]).await;
                client.stop();
                self.inner.state.lock().pool.retain(|slot| slot.host_id != id);
            }
            Where::Elsewhere => self.once(&host.pairing, "link.unpair", vec![]).await,
        }
        {
            let mut state = self.inner.state.lock();
            state.excluded.retain(|held| held != id);
            state.hosts.retain(|held| held.id != host.id);
            self.save(&mut state);
        }
        self.changed();
        Ok(())
    }

    /// One call to a host that isn't in use, given a few seconds. A host that can't be reached is left be.
    pub(crate) async fn once(&self, pairing: &Pairing, method: &str, args: Vec<Value>) {
        let Ok(client) = self.lone_client(pairing) else { return };
        let _ = tokio::time::timeout(Duration::from_secs(5), client.call(method, args)).await;
        client.stop();
    }

    // ---- joining a team ----

    fn team_join_error(error: &LinkError, name: &str) -> Error {
        match error.code {
            ErrorCode::JoinClosed => Error::new("This invite has expired or was used."),
            ErrorCode::Offline | ErrorCode::NotFound => Error::new(format!("Can't reach {name} right now. Try again when the owner's computer is on.")),
            _ => said_error(error),
        }
    }

    /// Finds a team invite card from a code or Botkins join link.
    pub async fn find_team_invite(&self, value: &str) -> Result<Value> {
        let input = js::trim(value);
        let target = pairing::parse_join_url(input);
        let code = target.as_ref().map_or_else(|| pairing::normalize_code(input), |(code, _)| code.clone());
        let relay_base = target.as_ref().and_then(|_| {
            let https = Regex::new(r"(?i)^https:").ok()?.is_match(input);
            https.then(|| url::Url::parse(input).ok().map(|url| url.origin().ascii_serialization())).flatten()
        });
        let found = enroll::find_invite(&*self.transport(), &code, relay_base.as_deref(), target.as_ref().map(|(_, key)| key.as_str()))
            .await
            .map_err(|error| Self::team_join_error(&error, "this team"))?;
        Ok(json!({
            "code": found.code, "hosts": found.hosts, "serverKey": found.server_key, "serverId": found.server_id,
            "name": found.name, "room": found.room, "relayBase": found.relay_base,
        }))
    }

    /// The join requests that wait for an owner's answer.
    pub fn team_joins(&self) -> Vec<Value> {
        self.inner.state.lock().joins.iter().map(|entry| Self::join_json(entry, None)).collect()
    }

    fn join_json(entry: &Join, status: Option<&str>) -> Value {
        let mut item = Map::new();
        item.insert("id".into(), json!(entry.id));
        item.insert("team".into(), json!(entry.team));
        item.insert("status".into(), json!(status.unwrap_or("pending")));
        item.insert("createdAt".into(), entry.created_at.clone());
        if let Some(request) = &entry.request_id {
            item.insert("requestId".into(), json!(request));
        }
        Value::Object(item)
    }

    fn team_join_view(&self, id: &str) -> Value {
        match self.inner.state.lock().joins.iter().find(|entry| entry.id == id) {
            Some(entry) => Self::join_json(entry, None),
            None => json!({ "id": id, "team": "the team", "status": "pending" }),
        }
    }

    /// Asks to join the team of an invite `target` (what `find_team_invite` gave).
    pub async fn start_team_join(&self, target: &Value, device_name: Option<&str>) -> Result<Value> {
        let name = [text60(target.get("name").unwrap_or(&Value::Null))].into_iter().find(|name| !name.is_empty()).unwrap_or_else(|| "the team".into());
        let join = JoinTarget {
            code: target.get("code").and_then(Value::as_str).unwrap_or_default().to_owned(),
            hosts: target
                .get("hosts")
                .and_then(Value::as_array)
                .map(|hosts| hosts.iter().filter_map(|host| host.as_str().map(str::to_owned)).collect())
                .unwrap_or_default(),
            server_key: target.get("serverKey").and_then(Value::as_str).unwrap_or_default().to_owned(),
            server_id: target.get("serverId").and_then(Value::as_str).map(str::to_owned),
            name: target.get("name").and_then(Value::as_str).map(str::to_owned),
        };
        let (result, attempt) =
            enroll::start_join(&*self.transport(), &join, &self.device(device_name)).await.map_err(|error| Self::team_join_error(&error, &name))?;
        let id = [text60(&json!(attempt.keys.public_key)), pairing::normalize_code(&join.code)].into_iter().find(|id| !id.is_empty()).unwrap_or_default();
        if let JoinResult::Pending { request_id, team } = &result {
            let team_name = [text60(team.get("name").unwrap_or(&Value::Null))].into_iter().find(|team| !team.is_empty()).unwrap_or_else(|| name.clone());
            {
                let mut state = self.inner.state.lock();
                let entry = Join { id: id.clone(), attempt, team: team_name, created_at: json!(now_ms()), request_id: Some(request_id.clone()) };
                match state.joins.iter_mut().find(|held| held.id == id) {
                    Some(held) => *held = entry,
                    None => state.joins.push(entry),
                }
                self.save(&mut state);
            }
            self.changed();
            let mut view = self.team_join_view(&id);
            if let Some(view) = view.as_object_mut() {
                view.insert("status".into(), json!("pending"));
            }
            return Ok(view);
        }
        Ok(self.finish_team_join(&id, &name, &result))
    }

    fn finish_team_join(&self, id: &str, name: &str, result: &JoinResult) -> Value {
        let (entry_team, earlier) = {
            let state = self.inner.state.lock();
            (state.joins.iter().find(|entry| entry.id == id).map(|entry| entry.team.clone()), None::<Host>)
        };
        let _ = earlier;
        let team = [entry_team.unwrap_or_default(), text60(&json!(name))].into_iter().find(|team| !team.is_empty()).unwrap_or_else(|| "the team".into());
        match result {
            JoinResult::Approved(paired) => {
                let mut paired = (**paired).clone();
                paired.member = Some(true);
                let result = {
                    let mut state = self.inner.state.lock();
                    state.joins.retain(|entry| entry.id != id);
                    let earlier = state.host(&paired.server_id).cloned();
                    let host = Host {
                        id: paired.server_id.clone(),
                        name: [earlier.as_ref().map(|host| host.name.clone()).unwrap_or_default(), text60(&json!(paired.name)), team.clone()]
                            .into_iter()
                            .find(|name| !name.is_empty())
                            .unwrap_or_default(),
                        team: team.clone(),
                        member: true,
                        profile_bound: false,
                        added_at: earlier.as_ref().map_or_else(|| json!(now_ms()), |host| host.added_at.clone()),
                        pairing: paired.clone(),
                    };
                    let reply = json!({ "id": host.id, "team": team, "status": "approved" });
                    state.hosts.retain(|held| held.id != paired.server_id);
                    state.hosts.push(host);
                    self.save(&mut state);
                    reply
                };
                self.changed();
                result
            }
            JoinResult::Denied => {
                {
                    let mut state = self.inner.state.lock();
                    state.joins.retain(|entry| entry.id != id);
                    self.save(&mut state);
                }
                self.changed();
                json!({ "id": id, "team": team, "status": "denied" })
            }
            JoinResult::Pending { .. } => json!({ "id": id, "team": team, "status": "pending" }),
        }
    }

    /// Asks again whether the owner has answered a join request.
    pub async fn check_team_join(&self, id: &str) -> Result<Value> {
        let (attempt, team) = {
            let state = self.inner.state.lock();
            let entry = state.joins.iter().find(|entry| entry.id == id).ok_or_else(|| Error::new("That join request is no longer waiting."))?;
            (entry.attempt.clone(), entry.team.clone())
        };
        match enroll::check_join(&*self.transport(), &attempt).await {
            Ok(JoinResult::Pending { request_id, team: said }) => {
                {
                    let mut state = self.inner.state.lock();
                    if let Some(entry) = state.joins.iter_mut().find(|entry| entry.id == id) {
                        if !request_id.is_empty() {
                            entry.request_id = Some(request_id);
                        }
                        let named = text60(said.get("name").unwrap_or(&Value::Null));
                        if !named.is_empty() {
                            entry.team = named;
                        }
                    }
                    self.save(&mut state);
                }
                Ok(self.team_join_view(id))
            }
            Ok(result) => Ok(self.finish_team_join(id, &team, &result)),
            Err(error) if error.code == ErrorCode::JoinClosed => {
                {
                    let mut state = self.inner.state.lock();
                    state.joins.retain(|entry| entry.id != id);
                    self.save(&mut state);
                }
                self.changed();
                Ok(json!({ "id": id, "team": team, "status": "closed" }))
            }
            Err(error) if matches!(error.code, ErrorCode::Offline | ErrorCode::NotFound) => {
                let mut view = self.team_join_view(id);
                if let Some(view) = view.as_object_mut() {
                    view.insert("status".into(), json!("offline"));
                }
                Ok(view)
            }
            Err(error) => Err(Self::team_join_error(&error, &team)),
        }
    }

    /// Gives up a join request.
    pub fn cancel_team_join(&self, id: &str) {
        let removed = {
            let mut state = self.inner.state.lock();
            let before = state.joins.len();
            state.joins.retain(|entry| entry.id != id);
            let removed = state.joins.len() != before;
            if removed {
                self.save(&mut state);
            }
            removed
        };
        if removed {
            self.changed();
        }
    }
}
