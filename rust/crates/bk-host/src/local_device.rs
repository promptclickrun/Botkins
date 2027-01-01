//! Desktop-only consent. Link knows that this pairing enrolled. The actual switch, bot,
//! grants and pending jobs live here only until the window's host or the pairing changes.

mod calendar;
use calendar::{Calendar, SCOPE};
use std::{
    collections::BTreeMap,
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, Result, Value, json, refuse};
use bk_core::{Args, Call, Event, Registry, Workspace, ai_sharing};
use bk_fleet::{
    host_call::{BoundHost, DeviceContext},
    remote_dialogs::Bound,
};
use bk_mac::mac::MacTools;
use bk_node::{host::NodeHost, sharing::Consent};
use bk_teamwork::peers::{Peers, pin_for};
use parking_lot::Mutex;

use crate::link::Linked;

const ENROLL: &str = "link.device.enrollment";
const CHANGED: &str = "This connection changed. Check this computer again.";
type Step = (&'static str, &'static str);
const PROFILE: Step = ("profile", "Sign in to the same owner profile on both computers.");
const HOST_PROFILE: Step = ("profile", "The host couldn’t verify this computer. Check both networks and confirm the computers use the same owner profile.");
const RETRY: Step = ("retry", "The profile service couldn’t verify the connection. Check your network and try again.");

#[derive(Clone, Default)]
struct Choice {
    host: String,
    selection: u64,
    session: String,
    member: Option<String>,
    grants: BTreeMap<String, Vec<String>>,
    paused: bool,
}

impl Choice {
    fn has(&self, bot: &str, scope: &str) -> bool {
        self.grants.get(bot).is_some_and(|scopes| scopes.iter().any(|s| s == scope))
    }

    fn peers(&self, bot: &str) -> Vec<String> {
        self.grants.get(bot).into_iter().flatten().filter(|s| s.as_str() != SCOPE).cloned().collect()
    }

    fn calendars(&self) -> Vec<&str> {
        self.grants.keys().filter(|bot| self.has(bot, SCOPE)).map(String::as_str).collect()
    }

    fn matches(&self, live: &DeviceContext) -> bool {
        self.member == live.member && self.session == live.session && self.grants.keys().all(|id| live.bots.contains_key(id))
    }

    fn edit(&mut self, bot: &str, scopes: Vec<&str>) -> Result<bool> {
        let mut add = 0;
        let mut next = Vec::new();
        for scope in scopes {
            if !matches!(scope, "screen" | "input" | "notify" | "imessage" | SCOPE) || next.iter().any(|s| s == scope) {
                refuse!("Choose the tools to share.");
            }
            if !self.has(bot, scope) {
                add += 1;
            }
            next.push(scope.to_owned());
        }
        let old = self.grants.get(bot).map_or(0, Vec::len);
        if bot.is_empty()
            || (add > 0 && (self.paused || add != 1 || next.len() != old + 1))
            || (next.iter().any(|s| s == "input") && !next.iter().any(|s| s == "screen"))
        {
            refuse!("Review this bot’s tools again before sharing.");
        }
        if next.is_empty() {
            self.grants.remove(bot);
        } else {
            self.grants.insert(bot.into(), next);
        }
        Ok(add == 0)
    }
}

#[derive(Default)]
struct State {
    revision: u64,
    choice: Option<Choice>,
    calendar: Option<Calendar>,
}

pub(crate) struct LocalDevice {
    links: Weak<Linked>,
    node: Arc<NodeHost>,
    mac: Arc<MacTools>,
    state: Mutex<State>,
}

pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, links: &Arc<Linked>, node: &Arc<NodeHost>, mac: &Arc<MacTools>) {
    let device = Arc::new(LocalDevice { links: Arc::downgrade(links), node: node.clone(), mac: mac.clone(), state: Mutex::default() });
    ws.services.put(device.clone());
    let weak = Arc::downgrade(&device);
    let _unsub = links.fleet.on_change(Arc::new(move || {
        if let Some(device) = weak.upgrade() {
            device.refresh();
        }
    }));
    let weak = Arc::downgrade(&device);
    links.on_phones(move || {
        if let Some(device) = weak.upgrade() {
            device.schedule_refresh();
        }
    });
    let weak = Arc::downgrade(&device);
    ws.events.on(move |ws, event| {
        if let Event::Told { name: "settings", .. } = event
            && !ai_allowed(ws)
            && let Some(device) = weak.upgrade()
        {
            device.stop();
        }
    });
    registry.call("localDevice", move |call: Call| {
        let device = device.clone();
        async move {
            if !call.caller.is_local() || !call.caller.is_owner() || call.ws.host.headless() {
                refuse!("Use this computer’s main window.");
            }
            device.run(&call).await
        }
    });
}

fn ai_allowed(ws: &Workspace) -> bool {
    ws.read().settings().text(ai_sharing::SETTING) == Some("allow")
}

fn accepts(status: &Value) -> bool {
    status.yes("allowed") && status.yes("enrolled") && status.no("member")
}

fn selected(links: &Linked, host: &str, selection: u64) -> Result<Value> {
    let fleet = &links.fleet;
    fleet.in_use()?.filter(|row| row.text("id") == Some(host) && !fleet.is_unified() && fleet.selection() == selection).ok_or_else(|| Error::new(CHANGED))
}

impl LocalDevice {
    fn indicator(&self, choice: Option<&Choice>) -> bool {
        self.node
            .workspace()
            .is_ok_and(|ws| ws.host.window_send("local-device-sharing", choice.map_or(Value::Null, |c| json!({"hostId":c.host, "selection":c.selection}))))
    }

    fn end(&self, state: &mut State, pause: bool) {
        state.revision += 1;
        self.node.stop_sharing();
        state.calendar = None;
        if !pause {
            state.choice = None;
        }
        if let Some(held) = &mut state.choice {
            held.paused = true;
        }
        self.indicator(None);
    }

    pub(crate) fn stop(&self) {
        self.end(&mut self.state.lock(), false);
    }

    pub(crate) fn schedule_refresh(self: Arc<Self>) {
        // Profile and listener notifications can run while their own locks are held.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                self.refresh();
            });
        } else {
            self.stop();
        }
    }

    fn refresh(self: &Arc<Self>) {
        let mut state = self.state.lock();
        let Some(choice) = &state.choice else { return };
        let Some(links) = self.links.upgrade().filter(|links| links.fleet.selection() == choice.selection) else {
            return self.end(&mut state, false);
        };
        if choice.paused && choice.member.is_none() {
            return;
        }
        let live = links.fleet.bind().ok().and_then(|host| host.device_context(state.calendar.as_ref().map(Calendar::id)));
        if !live.as_ref().is_some_and(|live| choice.matches(live)) {
            // The owner can review and resume after a disconnect. A team grant does
            // not carry over to a new member session, even with the same pairing.
            let keep = choice.member.is_none() && live.is_none();
            return self.end(&mut state, keep);
        }
        if self.node.has_session() && !self.node.sharing() {
            return self.end(&mut state, true);
        }
        if let (Some(calendar), Some(live)) = (&mut state.calendar, live) {
            calendar.receive(self, live);
        }
    }

    fn available(&self) -> Vec<&'static str> {
        let mut scopes = Vec::new();
        let adapters = self.node.adapters();
        if adapters.screen.is_some() {
            scopes.push("screen");
            if adapters.injector.is_some() {
                scopes.push("input");
            }
        }
        if self.node.workspace().is_ok_and(|ws| ws.host.can_notify()) {
            scopes.push("notify");
        }
        if self.mac.available()
            && self.mac.find_imsg().is_some()
            && adapters.messages.as_ref().is_some_and(|m| m.available())
            && self.node.with(|data| data.mode != "deny")
        {
            scopes.push("imessage");
        }
        scopes
    }

    async fn ready(&self, screen: bool, input: bool, messages: bool) -> Result<()> {
        let ws = self.node.workspace()?;
        if !ai_allowed(&ws) {
            refuse!("{}", ai_sharing::AI_OFF_ERROR);
        }
        if self.mac.available() {
            if screen || input {
                let permissions = ws.host.screen_permissions().await?;
                if !permissions.yes("screenRecording") || (input && !permissions.yes("accessibility")) {
                    refuse!("Check Screen Recording and Accessibility on this Mac.");
                }
            }
            if messages && self.node.with(|data| data.mode == "deny") {
                refuse!("Node exec policy denies iMessage channel operations.");
            }
            if messages && (self.mac.find_imsg().is_none() || !self.mac.full_disk()) {
                refuse!("Check the imsg helper and Full Disk Access on this Mac.");
            }
        }
        if screen || input {
            let computer = self.node.adapters().live.as_ref().ok_or_else(|| Error::new("Screen sharing is unavailable."))?;
            bk_computer::tasks::check_computer_privacy(&ws, &computer.neighbours)?;
            computer.gate().check()?;
        }
        Ok(())
    }

    fn pause_if_current(&self, revision: u64) {
        let mut state = self.state.lock();
        if state.revision == revision && state.choice.as_ref().is_some_and(|choice| !choice.paused) {
            self.end(&mut state, true);
        }
    }

    fn next_step(&self, links: &Linked) -> Result<Option<Step>> {
        Ok(if self.node.enabled() {
            Some(("node", "This computer already runs as a node. Manage its permissions in Node host."))
        } else if !ai_allowed(self.node.workspace()?.as_ref()) {
            Some(("aiSharing", "Review what your AI providers can receive before sharing tools."))
        } else if links.profile.manager.profile_id().is_none() {
            Some(PROFILE)
        } else if links.profile.manager.local_disconnected() {
            Some(("profile", "This computer is disconnected. Choose Connect to profile in your profile settings."))
        } else if links.host.store.read(|data| data.locked.is_some()) {
            Some(("locked", "Open the installed Botkins app to manage Phone access on this computer."))
        } else if !links.host.enabled() {
            Some(("phone", "Phone access lets your host connect back to this computer. No phone is required."))
        } else if !links.host.edge().status().listening {
            Some(("retry", "Phone access is on, but this computer isn’t listening. Check the local network and try again."))
        } else if !links.peers().available() {
            Some(("profile", "This computer hasn’t connected to the owner profile yet. Check your profile or try again."))
        } else {
            None
        })
    }

    // Verify the forward pin here and ask the host to check the return path. A working
    // desktop Link session alone says nothing about the host's ability to reach this Mac.
    async fn route(links: &Linked, bound: &BoundHost, host: &str) -> std::result::Result<(String, String), Step> {
        let remote = links.fleet.profile_descriptor(host).map_err(|_| HOST_PROFILE)?;
        let key = remote.filled("serverKey").ok_or(HOST_PROFILE)?;
        let profile = links.profile.manager.profile_id().ok_or(PROFILE)?;
        let (pin, reverse) = links.host.store.read(|data| {
            let local = (data.server_id.as_str(), data.public_key.as_str());
            (pin_for(&profile, local, (host, key)), pin_for(&profile, (host, key), local))
        });
        let peers = links.peers().hosts(true).await.map_err(|e| if bk_teamwork::peers::is_offline(&e) { RETRY } else { HOST_PROFILE })?;
        if !peers.iter().any(|peer| peer.server_id == host && peer.pin.as_deref() == Some(&pin)) {
            return Err(HOST_PROFILE);
        }
        let result = bound
            .call(ENROLL, vec![json!("route"), json!(reverse)])
            .await
            .map_err(|_| ("retry", "The host didn’t answer the connection check. Reconnect or update Botkins on the host."))?;
        match result.text("route") {
            Some("ready") => Ok((profile, pin)),
            Some("profile") => Err(HOST_PROFILE),
            Some("unreachable") => {
                let edge = links.host.edge().status();
                Err(if !links.host.store.read(|data| data.relay.enabled) {
                    ("relay", "Your host can’t reach this computer directly. Use the encrypted relay if they’re on different networks.")
                } else if edge.relay_problem.as_deref() == Some("taken") {
                    ("retry", "Another computer is using this relay connection. Review Use away from home in this computer’s Phone settings.")
                } else if !edge.relay_connected {
                    ("retry", "The host can’t reach this computer and its relay is offline. Check your network and try again.")
                } else {
                    ("retry", "The host couldn’t reach this computer, even with the relay connected. Check both connections and try again.")
                })
            }
            _ => Err(RETRY),
        }
    }

    async fn consent(
        self: &Arc<Self>,
        links: &Arc<Linked>,
        bound: Arc<BoundHost>,
        bot_id: &str,
        scopes: Vec<String>,
        session: String,
        verified: (String, String),
    ) -> Result<Consent> {
        if self.node.enabled() {
            refuse!("This computer already runs as a node. Manage its permissions in Node host.");
        }
        let available = self.available();
        if scopes.is_empty() || scopes.iter().any(|s| !available.contains(&s.as_str())) || !bound.sharing_with(bot_id) {
            refuse!("Choose an available bot and tools on this computer.");
        }
        let has = |scope: &str| scopes.iter().any(|s| s == scope);
        self.ready(has("screen"), has("input"), has("imessage")).await?;
        let (profile, pin) = verified;
        let (paired, bot, live) = (bound.clone(), bot_id.to_owned(), Arc::downgrade(links));
        let expected = session.clone();
        let connected = Arc::new(move || {
            paired.sharing_with(&bot)
                && paired.device_context(None).is_some_and(|live| live.session == expected)
                && live.upgrade().is_some_and(|links| links.peers().available() && links.profile.manager.profile_id().as_deref() == Some(&profile))
        });
        let local = Arc::downgrade(self);
        let check = Arc::new(move |operation: String| -> bk_core::BoxFuture<Result<()>> {
            let (local, bound, session) = (local.clone(), bound.clone(), session.clone());
            Box::pin(async move {
                let device = local.upgrade().ok_or_else(|| Error::new(CHANGED))?;
                let checked = async {
                    let status = bound.call(ENROLL, vec![json!("status")]).await?;
                    if !accepts(&status) || !bound.still() {
                        refuse!("{CHANGED}");
                    }
                    device.ready(operation.starts_with("screen."), operation == "screen.input", operation.starts_with("channel.imessage.")).await
                }
                .await;
                if checked.is_err() {
                    let mut state = device.state.lock();
                    if state.choice.as_ref().is_some_and(|choice| choice.session == session && !choice.paused) {
                        device.end(&mut state, true);
                    }
                }
                checked
            })
        });
        Ok(Consent { pin, bot: bot_id.to_owned(), scopes, connected, check })
    }

    async fn run(self: &Arc<Self>, call: &Call) -> Result<Value> {
        let request = call.args.at(0);
        let links = self.links.upgrade().ok_or_else(|| Error::new(CHANGED))?;
        let op = request.text("op").unwrap_or_default();
        let host = request.filled("hostId").ok_or_else(|| Error::new(CHANGED))?;
        let selection = request.at("selection").as_u64().ok_or_else(|| Error::new(CHANGED))?;
        let current = selected(&links, host, selection)?;
        let online = current.text("state") == Some("online");
        let configure = matches!(op, "enablePhone" | "enableRelay");
        let bot = request.filled("botId").unwrap_or_default();
        let permission = op == "requestCalendar";
        let bound = links.fleet.bind()?;
        let (revision, previous, draft, reduced) = {
            let mut state = self.state.lock();
            if bound.host_id() != host || links.fleet.selection() != selection {
                refuse!("{CHANGED}");
            }
            // Pausing does not extend a team grant across an authenticated session change.
            if state.choice.as_ref().is_some_and(|c| c.member.is_some() && !bound.device_context(None).is_some_and(|live| c.matches(&live))) {
                self.end(&mut state, false);
            }
            let previous = state.choice.clone().filter(|c| c.host == host && c.selection == selection);
            if (configure || permission || matches!(op, "share" | "resume")) && request.at("revision").as_u64() != Some(state.revision) {
                refuse!("{CHANGED}");
            }
            let mut draft = previous.clone().unwrap_or_else(|| Choice { host: host.into(), selection, ..Default::default() });
            let mut reduced = false;
            match op {
                "enroll" if previous.is_some() => refuse!("Already enrolled."),
                "resume" if !draft.paused => refuse!("Choose the tools to share again."),
                "pause" | "disconnect" => self.end(&mut state, op == "pause"),
                "enablePhone" | "enableRelay" | "requestCalendar" if !request.yes("confirmed") => refuse!("Confirm this change locally first."),
                "enablePhone" | "enableRelay" if self.node.has_session() => refuse!("Pause device sharing first."),
                "enablePhone" | "enableRelay" | "requestCalendar" | "resume" | "enroll" => state.revision += 1,
                "share" => {
                    let scopes = request.texts("scopes");
                    if request.at("scopes").as_array().is_none_or(|items| items.len() != scopes.len() || items.len() > 5) {
                        refuse!("Choose the tools to share.");
                    }
                    reduced = draft.edit(bot, scopes)?;
                    if !reduced && !online {
                        refuse!("{CHANGED}");
                    }
                    state.revision += 1;
                    // Revocation takes effect before network work, including when offline.
                    if reduced {
                        if let Some(old) = &previous {
                            if old.peers(bot) != draft.peers(bot) {
                                self.node.stop_bot(bot);
                            }
                            if old.calendars() != draft.calendars() {
                                state.calendar = None;
                            }
                        }
                        state.choice = (!draft.grants.is_empty()).then(|| draft.clone());
                        if state.choice.is_none() {
                            self.indicator(None);
                        }
                    }
                }
                "status" => {}
                _ => refuse!("Unknown device action."),
            }
            (state.revision, previous, draft, reduced)
        };
        // A failure after narrowing must never restore a tool that was just removed.
        let result = self.finish(call, &links, bound, revision, previous, draft, online, current.yes("member")).await;
        if result.is_err() && (reduced || op == "status") {
            self.pause_if_current(revision);
        }
        if result.is_ok() && matches!(op, "share" | "resume") {
            self.refresh();
        }
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn finish(
        self: &Arc<Self>,
        call: &Call,
        links: &Arc<Linked>,
        bound: Arc<BoundHost>,
        revision: u64,
        previous: Option<Choice>,
        mut draft: Choice,
        online: bool,
        member: bool,
    ) -> Result<Value> {
        let request = call.args.at(0);
        let op = request.text("op").unwrap_or_default();
        let configure = matches!(op, "enablePhone" | "enableRelay");
        let selection = draft.selection;
        let registration = if online {
            let action = if matches!(op, "enroll" | "disconnect") { op } else { "status" };
            bound.call(ENROLL, vec![json!(action)]).await?
        } else {
            json!({"allowed":false,"enrolled":previous.is_some() && op != "disconnect","member":member})
        };
        let enrolled = registration.yes("allowed") && registration.yes("enrolled") && registration.at("member") == member;
        let owner = enrolled && !member;
        let context = bound.device_context(None).filter(|live| enrolled && live.member.is_some() == member);
        let calendar_access = bk_mac::calendar::status();
        let can_calendar = calendar_access != "unavailable" && context.as_ref().is_some_and(|live| live.calendar);
        let ai = ai_allowed(&call.ws);
        if op == "requestCalendar" {
            if !can_calendar || !ai || links.fleet.selection() != selection || self.state.lock().revision != revision {
                refuse!("{CHANGED}");
            }
            bk_mac::calendar::request().await?;
        }
        if configure {
            // Only after a local confirmation. Reuse the local setting and its normal
            // profile hooks. Never route the switch to the selected host or start pairing.
            let method = if op == "enablePhone" { "setPhoneLink" } else { "setPhoneRelay" };
            let step = self.next_step(links)?.map(|(id, _)| id);
            let applicable = if op == "enablePhone" { step == Some("phone") } else { step.is_none() && !links.host.store.read(|data| data.relay.enabled) };
            if !owner || !applicable || !bound.still() || links.fleet.selection() != selection || self.state.lock().revision != revision {
                refuse!("{CHANGED}");
            }
            call.ws
                .call(Call {
                    ws: call.ws.clone(),
                    method: method.into(),
                    args: Args(vec![json!(true)]),
                    caller: call.caller.clone(),
                    cancel: call.cancel.clone(),
                })
                .await?;
        }
        let mut step = if owner {
            self.next_step(links)?
        } else if enrolled && !ai {
            Some(("aiSharing", "Review AI sharing on this computer."))
        } else {
            None
        };
        let mut available = if owner { self.available() } else { Vec::new() };
        if can_calendar {
            available.push(SCOPE);
        }
        let starting = op == "resume" || (op == "share" && !draft.paused && !draft.grants.is_empty() && online);
        let old = previous.as_ref().filter(|c| !c.paused);
        let changed = |bot: &str| old.is_none_or(|c| c.peers(bot) != draft.peers(bot));
        let peers: Vec<_> = draft.grants.keys().filter(|bot| changed(bot) && !draft.peers(bot).is_empty()).cloned().collect();
        let has_peer = draft.grants.values().flatten().any(|scope| scope != SCOPE);
        let check = configure || op == "enroll" || (op == "status" && request.yes("checkRoute")) || starting && !peers.is_empty();
        let mut verified = None;
        if owner && check && step.is_none() {
            match tokio::time::timeout(std::time::Duration::from_secs(12), Self::route(links, &bound, &draft.host)).await {
                Ok(Ok(pair)) => verified = Some(pair),
                Ok(Err(problem)) => step = Some(problem),
                Err(_) => step = Some(("retry", "The connection check timed out. Check your network and try again.")),
            }
        }
        let mut consent = Vec::new();
        let mut calendar = None;
        let calendars = draft.calendars();
        if starting {
            let live = context.as_ref().ok_or_else(|| Error::new(CHANGED))?;
            if !ai
                || !online
                || previous.as_ref().is_some_and(|held| (!held.paused || held.member.is_some()) && !held.matches(live))
                || draft.grants.keys().any(|id| !live.bots.contains_key(id))
                || draft.grants.values().flatten().any(|s| !available.contains(&s.as_str()))
            {
                refuse!("Check the current profile, bot access and available tools.");
            }
            for bot in peers {
                let pair = verified.clone().ok_or_else(|| Error::new(step.unwrap_or(RETRY).1))?;
                consent.push(self.consent(links, bound.clone(), &bot, draft.peers(&bot), live.session.clone(), pair).await?);
            }
            if !calendars.is_empty() {
                if bk_mac::calendar::status() != "granted" {
                    refuse!("Allow Calendar event creation on this Mac first.");
                }
                if old.is_none_or(|c| c.calendars() != calendars) {
                    calendar = Some(Calendar::offer(bound.clone(), &calendars).await?);
                }
            }
            draft.paused = false;
            draft.member.clone_from(&live.member);
            draft.session.clone_from(&live.session);
        }
        let readiness = if op == "status" && online && old.is_some() {
            let has = |scope: &str| draft.grants.values().flatten().any(|s| s == scope);
            self.ready(has("screen"), has("input"), has("imessage")).await.err()
        } else {
            None
        };
        let mut state = self.state.lock();
        if revision != state.revision || !bound.still() || links.fleet.selection() != selection {
            refuse!("{CHANGED}");
        }
        if starting {
            if !bound.device_context(None).is_some_and(|live| draft.matches(&live)) || !ai_allowed(&call.ws) {
                refuse!("{CHANGED}");
            }
            for item in consent {
                if let Err(error) = self.node.start_sharing(item) {
                    self.end(&mut state, true);
                    return Err(error);
                }
            }
            if calendar.is_some() {
                state.calendar = calendar;
            }
            state.choice = Some(draft);
            if !self.indicator(state.choice.as_ref()) {
                self.end(&mut state, false);
                refuse!("Reopen the desktop app to share this computer.");
            }
        } else if state.choice.is_some() && op != "pause" {
            if !enrolled && (online || member) {
                self.end(&mut state, false);
            } else if old.is_some()
                && (!online
                    || readiness.is_some()
                    || (has_peer && (step.is_some() || !self.node.sharing()))
                    || (state.calendar.is_some() && (!can_calendar || bk_mac::calendar::status() != "granted")))
            {
                self.end(&mut state, true);
            }
        }
        let grants: Vec<_> = state.choice.iter().flat_map(|held| &held.grants).map(|(id, scopes)| json!({"botId":id,"scopes":scopes})).collect();
        let eligible: Vec<_> = context.iter().flat_map(|live| live.bots.keys()).collect();
        let reason = if let Some(error) = &readiness {
            Some(error.message())
        } else if !online {
            Some("Reconnect to update this device’s enrollment.")
        } else {
            step.map(|(_, reason)| reason)
        };
        let calendar_reason = if !ai {
            Some("Review AI sharing first.")
        } else if enrolled && context.is_none() {
            Some("Check your current team role and signed-in connection.")
        } else {
            None
        };
        Ok(json!({
            "revision": state.revision, "allowed":registration.yes("allowed"), "enrolled":registration.yes("enrolled"), "member":registration.yes("member"),
            "available":available, "sharing":state.choice.as_ref().is_some_and(|c| !c.paused), "paused":state.choice.as_ref().is_some_and(|c| c.paused),
            "grants":grants,"eligibleBots":eligible,"calendarAccess":bk_mac::calendar::status(),"calendarReason":calendar_reason,
            "reason":reason, "nextStep":step.map(|(id, _)| id), "routeReady":verified.is_some(),
        }))
    }
}
