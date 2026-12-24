//! The Link's half of the app's spaces: how each is shared, each person's list, who is looking, the
//! copies on the relay and the alerts (`desktop/desktop/link/server.mjs`: `this.spaces`,
//! `this.spaceLinks`, `this.spaceAlerts`, `spaceContent` and the `link.spaces.*` calls).
//!
//! The rules are `bk_team::spaces`, `space_links` and `space_alerts`; the app is `bk_spaces`, found in
//! the workspace's services. What is here gives those rules a host to run against: the team of the
//! store, the relay's key, the paired devices and the push service.
//!
//! A rule runs with the memory of spaces locked, so what it tells the rest of the host (a changed
//! team, a changed list) is held back until it has let go. A listener may then ask for a person's
//! spaces without waiting for itself.

use std::collections::{HashMap, HashSet};
use std::ops::Deref;
use std::sync::{Arc, Mutex as StdMutex, MutexGuard, PoisonError};
use std::task::{Context, Poll, Waker};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, random_bytes};
use bk_core::{OWNER, Registry, Workspace};
use bk_relay::{
    feature::SpaceEvents,
    space::{AlertsDriver, LinksDriver, fetch},
};
use bk_state::State;
use bk_team::{
    roles::{has_action, role_of_member},
    space_alerts::AlertsHost,
    space_links::{LinkRelay, LinksHost, Request, SpaceLinks, Timing},
    space_rules::{SpaceContext, panel_view, seen_items_of, space_can, spaces_view_of},
    spaces::{Relay, Spaces, SpacesHost, share_id_of},
    views::team_people,
};
use parking_lot::Mutex;
use tokio::task::AbortHandle;

use crate::{
    devices::later,
    host::{LinkHost, Principal},
};

fn lock<T>(mutex: &StdMutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What the Link keeps of spaces in memory.
pub struct SpaceMemory {
    /// Who is looking where, and the rest of `bk_team::spaces::Spaces`' own memory.
    spaces: Arc<StdMutex<Spaces>>,
    links: Mutex<Option<LinksDriver>>,
    alerts: Mutex<Option<Arc<dyn SpaceEvents>>>,
    sweeping: Mutex<Option<AbortHandle>>,
    /// The sealed copies are put out only with this: the network of the host.
    mark: Mutex<String>,
}

impl Default for SpaceMemory {
    fn default() -> Self {
        Self {
            spaces: Arc::new(StdMutex::new(Spaces::default())),
            links: Mutex::new(None),
            alerts: Mutex::new(None),
            sweeping: Mutex::new(None),
            mark: Mutex::new(String::new()),
        }
    }
}

/// The host the rules of spaces run against. `L` is the Link, borrowed for one call, or an `Arc` of it for the
/// publisher and the alerts, which live on.
pub(crate) struct Host<L> {
    link: L,
    /// Set for a host that lives on: what it changes is told at once, from a task of its own.
    owned: Option<Arc<LinkHost>>,
    team_changed: bool,
    changed: bool,
    /// The first change of the team that could not be kept: the call that made it is told.
    failed: Option<Error>,
    /// The team as the rules last read it, so that what they change is put on the team as it is when they are done.
    read: parking_lot::Mutex<Option<Value>>,
}

impl<L: Deref<Target = LinkHost>> Host<L> {
    fn borrowed(link: L) -> Self {
        Self { link, owned: None, team_changed: false, changed: false, failed: None, read: parking_lot::Mutex::new(None) }
    }

    fn ws(&self) -> Option<Arc<Workspace>> {
        self.link.ws().ok()
    }

    /// Tells the rest of the host what the rules changed. Called once the memory of spaces is let go.
    fn flush(&mut self) {
        if std::mem::take(&mut self.team_changed) {
            self.link.team_changed();
        }
        if std::mem::take(&mut self.changed) {
            self.link.changed();
        }
    }

    fn tell(&mut self, team: bool) {
        match &self.owned {
            Some(link) => {
                let link = link.clone();
                later(async move {
                    if team {
                        link.team_changed();
                    } else {
                        link.changed();
                    }
                });
            }
            None if team => self.team_changed = true,
            None => self.changed = true,
        }
    }

    fn records_of(&self) -> Option<Vec<Value>> {
        let ws = self.ws()?;
        let app = ws.services.get::<bk_spaces::Spaces>()?;
        let state = ws.read();
        app.part(&state).as_array().cloned()
    }
}

impl<L: Deref<Target = LinkHost> + Send> SpacesHost for Host<L> {
    fn records(&self) -> Option<Vec<Value>> {
        self.records_of()
    }

    fn team(&self) -> Value {
        let team = self.link.team_value();
        *self.read.lock() = Some(team.clone());
        team
    }

    fn set_team(&mut self, team: Value) {
        let read = self.read.lock().take();
        let kept = match read {
            Some(read) => self.link.set_team_from(&read, team),
            None => self.link.set_team_quiet(team),
        };
        match kept {
            Ok(()) => self.tell(true),
            Err(error) => self.failed = Some(error),
        }
    }

    fn names(&self) -> HashMap<String, String> {
        let owner = Value::from(self.link.owner_name());
        team_people(&self.link.team_value(), Some(&owner))
            .iter()
            .filter_map(|person| Some((person.text("id")?.to_owned(), person.text("name")?.to_owned())))
            .collect()
    }

    fn relay(&self) -> Relay {
        Relay {
            on: self.link.relay_settings().is_some(),
            base: self.link.relay_url(),
            public_key: self.link.store.read(|data| data.relay.key.as_ref().map(|key| key.public_key.clone())),
        }
    }

    fn changed(&mut self) {
        self.tell(false);
    }

    fn server_id(&self) -> Option<String> {
        Some(self.link.store.read(|data| data.server_id.clone()))
    }

    fn leaving(&self) -> HashSet<String> {
        SpaceLinks::leaving(&self.link.team_value())
    }

    fn on_share(&mut self, _space_id: &str) {
        self.link.sync_space_links();
    }

    async fn ensure(&mut self, person: &str) -> Result<()> {
        let Some(ws) = self.ws() else { return Err(Error::new("Botkins is closing")) };
        bk_spaces::spaces::ensure(&mut ws.write(), person);
        Ok(())
    }

    fn release(&mut self, member_id: &str) {
        let Some(ws) = self.ws() else { return };
        if let Some(app) = ws.services.get::<bk_spaces::Spaces>() {
            app.member_removed(&mut ws.write(), member_id);
        }
        ws.servers().forget_person(member_id);
    }

    fn has_ensure(&self) -> bool {
        self.ws().is_some_and(|ws| ws.services.get::<bk_spaces::Spaces>().is_some())
    }
}

impl<L: Deref<Target = LinkHost> + Send + Sync> LinksHost for Host<L> {
    fn team(&self) -> Value {
        SpacesHost::team(self)
    }

    fn set_team(&mut self, team: Value) {
        SpacesHost::set_team(self, team);
    }

    fn records(&self) -> Option<Vec<Value>> {
        self.records_of()
    }

    fn relay(&self) -> LinkRelay {
        let on = self.link.relay_settings().is_some();
        let key = if on { Some(self.link.store.relay_key()) } else { self.link.store.read(|data| data.relay.key.clone()) };
        LinkRelay { on, base: self.link.relay_url(), key }
    }

    async fn snapshot(&mut self, id: &str) -> Result<Option<Value>> {
        let Some(ws) = self.ws() else { return Ok(None) };
        let Some(app) = ws.services.get::<bk_spaces::Spaces>() else { return Ok(None) };
        let copy = app.snapshot(&ws, &ws.read(), id, None, bk_spaces::spaces::COPY_BYTES)?;
        Ok(Some(copy))
    }

    fn new_share(&mut self) -> Value {
        let salt = URL_SAFE_NO_PAD.encode(random_bytes::<16>());
        let key = self.link.store.relay_key().public_key;
        json!({
            "id": share_id_of(Some(&key), &salt),
            "salt": salt,
            "key": URL_SAFE_NO_PAD.encode(random_bytes::<32>()),
            "createdAt": now_ms(),
        })
    }

    async fn fetch(&mut self, request: Request) -> Option<u16> {
        let net = self.link.net()?;
        fetch(net.as_ref(), request).await
    }

    fn log(&mut self, line: &str) {
        tracing::debug!(target: "bk_linkhost::spaces", "{line}");
    }
}

impl<L: Deref<Target = LinkHost> + Send + Sync> AlertsHost for Host<L> {
    fn devices(&self) -> Vec<Value> {
        self.link.store.read(|data| data.devices.iter().cloned().map(Value::Object).collect())
    }

    fn shown(&self, spaces: &Spaces, device: &Value) -> Vec<Value> {
        let member = device.text("memberId");
        spaces.for_person(self, member.unwrap_or(OWNER), member.is_none() && !device.yes("admin"))
    }

    fn title(&self, item_id: &str) -> Option<String> {
        let ws = self.ws()?;
        let state = ws.read();
        item_of(&state, item_id).and_then(|item| item.text("title").map(str::to_owned))
    }

    fn item_bot(&self, item_id: &str) -> Option<String> {
        let ws = self.ws()?;
        let state = ws.read();
        item_of(&state, item_id).and_then(|item| item.text("botId").map(str::to_owned))
    }

    fn knows_item_bots(&self) -> bool {
        true
    }

    fn wants(&self, device: &Value, bot_id: Option<&str>) -> bool {
        self.link.neighbors().push_wants(device, "spaces", bot_id)
    }

    fn previews(&self, device: &Value) -> bool {
        let id = device.text("id").unwrap_or_default();
        self.link.store.push(id).is_none_or(|record| record.at("prefs").at("previews") != &Value::Bool(false))
    }

    fn send(&mut self, device: &Value, content: Value) -> bool {
        self.link.neighbors().push_notify(device.text("id").unwrap_or_default(), content)
    }
}

/// A panel or a card of the app, by its id.
fn item_of(state: &State, id: &str) -> Option<Value> {
    ["panels", "board"].iter().find_map(|key| state.key(key).as_array()?.iter().find(|item| item.text("id") == Some(id)).cloned())
}

/// A future that is already done, run to its end. The app's `ensure` makes the spaces at once and waits for nothing.
fn done<T>(future: impl Future<Output = T>) -> Option<T> {
    let mut future = std::pin::pin!(future);
    match future.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => Some(value),
        Poll::Pending => None,
    }
}

/// Lets the alerts hear of a space's note or change.
struct Hears(Arc<LinkHost>);

impl SpaceEvents for Hears {
    fn space_event(&self, event: &Value) -> usize {
        self.0.space_event(event)
    }
}

impl LinkHost {
    /// Runs a rule of spaces with the memory of spaces locked, and tells what it changed once that is let go.
    /// Runs a rule that changes nothing that is kept (a person's list, who may do what).
    fn reading<R>(&self, work: impl FnOnce(&mut Spaces, &mut Host<&LinkHost>) -> R) -> R {
        let mut host = Host::borrowed(self);
        let out = work(&mut lock(&self.space_memory.spaces), &mut host);
        host.flush();
        out
    }

    /// A change of the team that could not be kept is an error of the call.
    fn with_spaces<R>(&self, work: impl FnOnce(&mut Spaces, &mut Host<&LinkHost>) -> R) -> Result<R> {
        let mut host = Host::borrowed(self);
        let out = work(&mut lock(&self.space_memory.spaces), &mut host);
        host.flush();
        match host.failed.take() {
            Some(error) => Err(error),
            None => Ok(out),
        }
    }

    /// Starts the publisher of link copies and the alerts. Needs a running runtime; call it once, after the edge and the net are in.
    pub fn start_spaces(self: &Arc<Self>) {
        let memory = &self.space_memory;
        if memory.links.lock().is_some() {
            return;
        }
        let owned = |link: &Arc<LinkHost>| Host {
            link: link.clone(),
            owned: Some(link.clone()),
            team_changed: false,
            changed: false,
            failed: None,
            read: parking_lot::Mutex::new(None),
        };
        *memory.links.lock() = Some(LinksDriver::start(SpaceLinks::new(Timing::default(), Box::new(now_ms)), owned(self)));
        let alerts = AlertsDriver::start(owned(self), memory.spaces.clone());
        *memory.alerts.lock() = Some(Arc::new(alerts));
    }

    /// Stops the publisher, the alerts and the timer of who is here.
    pub fn stop_spaces(&self) {
        let memory = &self.space_memory;
        if let Some(links) = memory.links.lock().take() {
            links.stop();
        }
        memory.alerts.lock().take();
        if let Some(sweep) = memory.sweeping.lock().take() {
            sweep.abort();
        }
    }

    /// Who hears of a note or a change in a space: `{ spaceId, panelId?, by, kind, text?, label? }`. Answers how many alerts went.
    pub fn space_event(&self, event: &Value) -> usize {
        let alerts = self.space_memory.alerts.lock().clone();
        alerts.map_or(0, |alerts| alerts.space_event(event))
    }

    /// What gives `bk_relay`'s `link.spaceEvent` its listener. None before [`start_spaces`](Self::start_spaces).
    pub fn space_events(self: &Arc<Self>) -> Arc<dyn SpaceEvents> {
        Arc::new(Hears(self.clone()))
    }

    /// The publisher looks again: a space was shared or unshared, the relay was switched or a member left.
    pub fn sync_space_links(&self) {
        if let Some(links) = self.space_memory.links.lock().as_ref() {
            links.sync();
        }
    }

    /// The relay key was replaced: the copies out there were put with `old`.
    pub fn rekey_space_links(&self, old: Option<&Value>) {
        if let (Some(links), Some(old)) = (self.space_memory.links.lock().as_ref(), old) {
            links.rekey(old.clone());
        }
    }

    /// The part the app's spaces make of the sent parts changed: when a shared space's revision is new, its copy on the relay follows.
    /// Answers whether the publisher was asked.
    pub fn spaces_seen(&self, records: &[Value]) -> bool {
        let team = self.store.team();
        let shared: Vec<String> = team
            .at("spaces")
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(_, entry)| bk_base::json::truthy(entry.at("share")))
            .map(|(id, _)| {
                let rev = records.iter().find(|space| space.text("id") == Some(id.as_str())).map(|space| js::string(space.at("rev"))).unwrap_or_default();
                format!("{id}:{rev}")
            })
            .collect();
        let mark = shared.join(",");
        let mut held = self.space_memory.mark.lock();
        if *held == mark {
            return false;
        }
        *held = mark;
        drop(held);
        self.sync_space_links();
        true
    }

    /// A person's spaces as their device is sent them. `admin: false` is an owner's device with Admin mode off.
    pub fn spaces_for(&self, person: &str, admin: bool) -> Vec<Value> {
        self.reading(|spaces, host| spaces.for_person(host, person, person == OWNER && !admin))
    }

    /// What a person may do with a space of the app (its record): "own", "edit", "view" or nothing.
    pub fn space_can(&self, space: &Value, person: &str) -> Option<&'static str> {
        space_can(&self.team_value(), Some(space), person, false)
    }

    /// What a person may do with a space, by its id.
    pub fn space_can_id(&self, id: &str, person: &str) -> Option<&'static str> {
        self.reading(|spaces, host| spaces.can(host, id, person))
    }

    /// What goes with the app's list of spaces to make one person's view of it: names, who is here, links, the ones leaving.
    pub fn with_space_context<R>(&self, person: &str, part_only: bool, work: impl FnOnce(&SpaceContext) -> R) -> R {
        let host = Host::borrowed(self);
        let team = self.team_value();
        let role = if person == OWNER { None } else { role_of_member(&team, person).cloned() };
        let (names, leaving, server) = (host.names(), host.leaving(), host.server_id());
        let spaces = lock(&self.space_memory.spaces);
        let here = spaces.here();
        let link = |share: &Value| spaces.link_of(&host, share);
        work(&SpaceContext {
            role: role.as_ref(),
            names: Some(&names),
            here: Some(&here),
            link_of: Some(&link),
            leaving: Some(&leaving),
            part_only,
            server_id: server.as_deref(),
        })
    }

    /// A person's four built-in spaces exist before their device is first sent its parts. Safe to repeat.
    pub fn ensure_spaces(&self, person: &str) {
        self.reading(|spaces, host| {
            done(spaces.ensure(host, person));
        });
    }

    /// The first time an app with spaces is seen, the owner's built-in spaces are shared with the members.
    pub fn move_spaces_once(&self) -> Result<()> {
        self.with_spaces(|spaces, host| spaces.move_once(host))
    }

    /// Sets how a space is shared: `input` is `{ access?, grants?, teamCan?, link? }` as the window sends it.
    pub fn share_space(&self, person: &str, id: &str, input: &Value) -> Result<Value> {
        // A link's id belongs to the relay key, which is made when the first link is.
        if input.text("access") == Some("link") {
            self.store.relay_key();
        }
        self.with_spaces(|spaces, host| spaces.share(host, person, id, input))?
    }

    /// A new link for a shared space; the old one stops working.
    pub fn new_space_link(&self, person: &str, id: &str) -> Result<Value> {
        self.store.relay_key();
        self.with_spaces(|spaces, host| spaces.new_link(host, person, id))?
    }

    /// A person's own order and pins of their spaces.
    pub fn arrange_spaces(&self, person: &str, input: &Value) -> Result<()> {
        self.with_spaces(|spaces, host| spaces.arrange(host, person, input))
    }

    /// A person opened a space, or one of its items.
    pub fn seen_space(&self, person: &str, id: &str, item_id: Option<&Value>) -> Result<()> {
        self.with_spaces(|spaces, host| spaces.seen(host, person, id, item_id))?
    }

    /// A person's "Notify me" for a space.
    pub fn notify_space(&self, person: &str, id: &str, mode: &Value) -> Result<()> {
        self.with_spaces(|spaces, host| spaces.notify(host, person, id, mode))?
    }

    /// A person is looking at a space (and a panel) now, or at none.
    pub fn here_in_space(self: &Arc<Self>, person: &str, id: Option<&str>, panel_id: Option<&Value>) -> Result<()> {
        let wait = self.with_spaces(|spaces, host| spaces.looking_at(host, person, id, panel_id).map(|()| spaces.sweep()))??;
        if let Some(ms) = wait {
            self.forget_looking_in(ms);
        }
        Ok(())
    }

    /// Forgets who stopped looking, after `ms`, replacing any timer set before.
    fn forget_looking_in(self: &Arc<Self>, ms: i64) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let me = self.clone();
        let task = runtime.spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(ms.max(0) as u64)).await;
            let wait = me.reading(|spaces, host| {
                spaces.forget(host);
                spaces.sweep()
            });
            if let Some(ms) = wait {
                me.forget_looking_in(ms);
            }
        });
        if let Some(old) = self.space_memory.sweeping.lock().replace(task.abort_handle()) {
            old.abort();
        }
    }

    /// "Members may share by link": on or off.
    pub fn set_link_sharing(&self, on: &Value) -> Result<bool> {
        self.with_spaces(|spaces, host| spaces.set_link_sharing(host, on))
    }

    /// The app deleted a space: its sharing goes, and its link's copy leaves the relay.
    pub fn space_removed(&self, id: &str) -> Result<()> {
        self.with_spaces(|spaces, host| spaces.removed(host, id))
    }

    /// A panel moved out as a page of its own takes the permissions of the space it came from, once.
    pub fn inherit_space(&self, source: &str, id: &str) -> Result<()> {
        self.with_spaces(|spaces, host| spaces.inherit(host, source, id))
    }

    /// The team without a member's grants and without the sharing of the spaces they made. Their link copies are queued to leave.
    pub fn spaces_without_member(&self, team: &Value, member: &str) -> Value {
        self.reading(|spaces, host| spaces.without_member(host, team, member))
    }

    /// What the Link does after the app answered one of a person's `spaces.*` calls: a space they made starts pinned for them,
    /// a space that was deleted takes its sharing along, and a panel that became a page of its own takes the sharing of its space.
    pub fn space_call_done(&self, person: &str, method: &str, args: &[Value], answer: &Value) -> Result<()> {
        match method {
            "spaces.create" => {
                let Some(id) = answer.as_str().filter(|id| !id.is_empty()) else { return Ok(()) };
                let mine = self.spaces_for(person, true);
                let ids: Vec<Value> = mine.iter().map(|space| space.at("id").clone()).collect();
                let mut pinned: Vec<Value> = mine.iter().filter(|space| space.yes("pinned")).map(|space| space.at("id").clone()).collect();
                pinned.push(Value::from(id));
                self.arrange_spaces(person, &json!({"order": ids, "pinned": pinned}))
            }
            "spaces.remove" => self.space_removed(&args.first().map(js::string).unwrap_or_default()),
            "spaces.movePanel" => {
                let moved = args.get(1).unwrap_or(&Value::Null);
                if moved.at("standalone") == &Value::Bool(true)
                    && let Some(id) = answer.text("id").filter(|id| !id.is_empty())
                {
                    return self.inherit_space(&js::string(moved.at("spaceId")), id);
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// `spaces.read`'s answer for one person: panels as `PanelView`, and for a member only the panels and cards of bots their role
    /// sees. `seenAt` is when they last opened the space before this read.
    pub fn space_content(&self, principal: &Principal, answer: &Value, state: &State) -> Value {
        let Some(fields) = answer.as_object() else { return answer.clone() };
        let team = self.team_value();
        let person = principal.person();
        let member = !principal.is_owner();
        let role = if member { role_of_member(&team, &person).cloned() } else { None };
        let bots = role.as_ref().map(|role| role.at("bots").clone()).unwrap_or(Value::Null);
        let sees = |bot: Option<&str>| {
            !member || bots.as_str() == Some("all") || bots.as_array().is_some_and(|list| list.iter().any(|item| item.as_str() == bot && bot.is_some()))
        };
        let id = answer.text("id").unwrap_or_default();
        let space = state.key("spaces").as_array().and_then(|list| list.iter().find(|item| item.text("id") == Some(id)).cloned());
        let space = space.or_else(|| {
            let ws = self.ws().ok()?;
            let app = ws.services.get::<bk_spaces::Spaces>()?;
            app.part(state).as_array()?.iter().find(|item| item.text("id") == Some(id)).cloned()
        });
        let can = space_can(&team, space.as_ref(), &person, false);
        let may_change =
            matches!(can, Some("own" | "edit")) && (!member || has_action(role.as_ref().map_or(&Value::Null, |role| role.at("perms")), "today", "manage"));
        let in_chat = |chat_id: &Value| {
            let Some(chat) = chat_id.as_str().and_then(|id| state.chat(id)) else { return false };
            serde_json::to_value(chat).is_ok_and(|chat| bk_team::authorize::member_in_chat(&team, &chat, &person))
        };
        let view = spaces_view_of(&team, &person);
        let seen = view.seen.get(id).and_then(Value::as_f64).unwrap_or(0.0);
        let seen_at = if seen.fract() == 0.0 { Value::from(seen as i64) } else { Value::from(seen) };
        let kept = |key: &str, cut: &dyn Fn(&Value) -> Value| -> Value {
            Value::Array(answer.list(key).iter().filter(|item| sees(item.text("botId"))).map(cut).collect())
        };
        let mut out: Map = fields.clone();
        out.put("seenAt", seen_at);
        out.put("seenItems", Value::Object(seen_items_of(&view, answer)));
        out.put("panels", kept("panels", &|panel| panel_view(panel, member, &in_chat, may_change)));
        out.put("cards", kept("cards", &Value::clone));
        Value::Object(out)
    }
}

/// Puts the calls in the registry, under the JavaScript's names. The person is the one who calls.
pub(crate) fn install(host: &Arc<LinkHost>, registry: &mut Registry) {
    let me = host.clone();
    registry.answer("link.spaces.share", move |call| me.share_space(&call.caller.person, &call.args.string(0), call.args.at(1)));
    let me = host.clone();
    registry.answer("link.spaces.newLink", move |call| me.new_space_link(&call.caller.person, &call.args.string(0)));
    let me = host.clone();
    registry.answer("link.spaces.arrange", move |call| {
        me.arrange_spaces(&call.caller.person, call.args.at(0))?;
        Ok(Value::Null)
    });
    let me = host.clone();
    registry.answer("link.spaces.seen", move |call| {
        let item = call.args.at(1);
        me.seen_space(&call.caller.person, &call.args.string(0), Some(item).filter(|item| !item.is_null()))?;
        Ok(Value::Null)
    });
    let me = host.clone();
    registry.answer("link.spaces.notify", move |call| {
        me.notify_space(&call.caller.person, &call.args.string(0), call.args.at(1))?;
        Ok(Value::Null)
    });
    let me = host.clone();
    registry.answer("link.spaces.here", move |call| {
        let id = call.args.at(0).as_str().filter(|id| !id.is_empty());
        let panel = Some(call.args.at(1)).filter(|panel| !panel.is_null());
        me.here_in_space(&call.caller.person, id, panel)?;
        Ok(Value::Null)
    });
    let me = host.clone();
    registry.answer("link.team.setLinkSharing", move |call| Ok(Value::Bool(me.set_link_sharing(call.args.at(0))?)));
}
