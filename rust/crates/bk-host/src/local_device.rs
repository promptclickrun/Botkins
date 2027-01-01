//! Desktop enrollment and local permission for attended Calendar additions.
//! Bot selections live only for the current authenticated session.

mod calendar;
use calendar::{Calendar, SCOPE};
use std::{
    collections::BTreeSet,
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, Result, Value, json, refuse};
use bk_core::{Call, Event, Registry, Workspace, ai_sharing};
use bk_fleet::{
    host_call::{BoundHost, DeviceContext},
    remote_dialogs::Bound,
};
use parking_lot::Mutex;

use crate::link::Linked;

const ENROLL: &str = "link.device.enrollment";
const CHANGED: &str = "This connection changed. Check this computer again.";

#[derive(Clone, Default)]
struct Choice {
    host: String,
    selection: u64,
    session: String,
    member: Option<String>,
    bots: BTreeSet<String>,
    paused: bool,
}

impl Choice {
    fn matches(&self, live: &DeviceContext) -> bool {
        live.calendar && self.member == live.member && self.session == live.session && self.bots.iter().all(|id| live.bots.contains_key(id))
    }

    // The desktop accepts only Calendar creation, or an empty list to revoke it.
    fn edit(&mut self, bot: &str, request: &Value) -> Result<bool> {
        let Some(scopes) = request.at("scopes").as_array().filter(|_| !bot.is_empty()) else {
            refuse!("Choose a bot to manage Calendar requests.");
        };
        match scopes.as_slice() {
            [] if self.bots.remove(bot) => Ok(true),
            [scope] if scope == SCOPE && !self.paused && self.bots.insert(bot.into()) => Ok(false),
            _ => refuse!("Review this bot’s Calendar access again."),
        }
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
    ws: Weak<Workspace>,
    state: Mutex<State>,
}

pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, links: &Arc<Linked>) {
    let device = Arc::new(LocalDevice { links: Arc::downgrade(links), ws: Arc::downgrade(ws), state: Mutex::default() });
    ws.services.put(device.clone());
    let weak = Arc::downgrade(&device);
    let _unsub = links.fleet.on_change(Arc::new(move || {
        if let Some(device) = weak.upgrade() {
            device.refresh();
        }
    }));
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

fn selected(links: &Linked, host: &str, selection: u64) -> Result<Value> {
    let fleet = &links.fleet;
    fleet.in_use()?.filter(|row| row.text("id") == Some(host) && !fleet.is_unified() && fleet.selection() == selection).ok_or_else(|| Error::new(CHANGED))
}

impl LocalDevice {
    fn indicator(&self, choice: Option<&Choice>) -> bool {
        self.ws
            .upgrade()
            .is_some_and(|ws| ws.host.window_send("local-device-sharing", choice.map_or(Value::Null, |c| json!({"hostId":c.host, "selection":c.selection}))))
    }

    fn end(&self, state: &mut State, pause: bool) {
        state.revision += 1;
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

    fn refresh(self: &Arc<Self>) {
        let mut state = self.state.lock();
        let Some(choice) = &state.choice else { return };
        let Some(links) = self.links.upgrade().filter(|links| links.fleet.selection() == choice.selection) else {
            return self.end(&mut state, false);
        };
        let live = links.fleet.bind().ok().and_then(|host| host.device_context(state.calendar.as_ref().map(Calendar::id)));
        if !live.as_ref().is_some_and(|live| choice.matches(live)) {
            return self.end(&mut state, false);
        }
        if let (Some(calendar), Some(live)) = (&mut state.calendar, live) {
            calendar.receive(self, live);
        }
    }

    fn pause_if_current(&self, revision: u64) {
        let mut state = self.state.lock();
        if state.revision == revision && state.choice.as_ref().is_some_and(|choice| !choice.paused) {
            self.end(&mut state, true);
        }
    }

    async fn run(self: &Arc<Self>, call: &Call) -> Result<Value> {
        let request = call.args.at(0);
        let links = self.links.upgrade().ok_or_else(|| Error::new(CHANGED))?;
        let op = request.text("op").unwrap_or_default();
        let host = request.filled("hostId").ok_or_else(|| Error::new(CHANGED))?;
        let selection = request.at("selection").as_u64().ok_or_else(|| Error::new(CHANGED))?;
        let current = selected(&links, host, selection)?;
        let online = current.text("state") == Some("online");
        let bot = request.filled("botId").unwrap_or_default();
        let permission = op == "requestCalendar";
        let bound = links.fleet.bind()?;
        let (revision, previous, draft, reduced) = {
            let mut state = self.state.lock();
            if bound.host_id() != host || links.fleet.selection() != selection {
                refuse!("{CHANGED}");
            }
            // Even paused choices expire on an account or session change.
            if state.choice.as_ref().is_some_and(|c| !bound.device_context(None).is_some_and(|live| c.matches(&live))) {
                self.end(&mut state, false);
            }
            let previous = state.choice.clone().filter(|c| c.host == host && c.selection == selection);
            if (permission || matches!(op, "share" | "resume")) && request.at("revision").as_u64() != Some(state.revision) {
                refuse!("{CHANGED}");
            }
            let mut draft = previous.clone().unwrap_or_else(|| Choice { host: host.into(), selection, ..Default::default() });
            let mut reduced = false;
            match op {
                "enroll" if previous.is_some() => refuse!("Already enrolled."),
                "resume" if !draft.paused => refuse!("Choose who may request Calendar additions again."),
                "pause" | "disconnect" => self.end(&mut state, op == "pause"),
                "requestCalendar" if !request.yes("confirmed") => refuse!("Confirm this change locally first."),
                "requestCalendar" | "resume" | "enroll" => state.revision += 1,
                "share" => {
                    reduced = draft.edit(bot, request)?;
                    if !reduced && !online {
                        refuse!("{CHANGED}");
                    }
                    state.revision += 1;
                    // Invalidate outstanding requests before making any network calls.
                    if reduced {
                        state.calendar = None;
                        state.choice = (!draft.bots.is_empty()).then(|| draft.clone());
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
        let selection = draft.selection;
        let registration = if online {
            let action = if matches!(op, "enroll" | "disconnect") { op } else { "status" };
            bound.call(ENROLL, vec![json!(action)]).await?
        } else {
            json!({"allowed":false,"enrolled":previous.is_some() && op != "disconnect","member":member})
        };
        let enrolled = registration.yes("allowed") && registration.yes("enrolled") && registration.at("member") == member;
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
        let review = can_calendar && !ai;
        let available = if can_calendar { vec![SCOPE] } else { Vec::new() };
        let starting = op == "resume" || (op == "share" && !draft.paused && !draft.bots.is_empty() && online);
        let mut calendar = None;
        if starting {
            let live = context.as_ref().ok_or_else(|| Error::new(CHANGED))?;
            if !ai
                || !online
                || !can_calendar
                || previous.as_ref().is_some_and(|held| !held.matches(live))
                || draft.bots.iter().any(|id| !live.bots.contains_key(id))
            {
                refuse!("Check the current connection, bot access and Calendar permissions.");
            }
            if bk_mac::calendar::status() != "granted" {
                refuse!("Allow Calendar event creation on this Mac first.");
            }
            let bots: Vec<_> = draft.bots.iter().map(String::as_str).collect();
            calendar = Some(Calendar::offer(bound.clone(), &bots).await?);
            draft.paused = false;
            draft.member.clone_from(&live.member);
            draft.session.clone_from(&live.session);
        }
        let mut state = self.state.lock();
        if revision != state.revision || !bound.still() || links.fleet.selection() != selection {
            refuse!("{CHANGED}");
        }
        if starting {
            if !bound.device_context(None).is_some_and(|live| draft.matches(&live)) || !ai_allowed(&call.ws) {
                refuse!("{CHANGED}");
            }
            state.calendar = calendar;
            state.choice = Some(draft);
            if !self.indicator(state.choice.as_ref()) {
                self.end(&mut state, false);
                refuse!("Reopen the desktop app to allow Calendar requests.");
            }
        } else if state.choice.is_some() {
            if !enrolled || !online || !ai {
                self.end(&mut state, false);
            } else if state.calendar.is_some() && (!can_calendar || bk_mac::calendar::status() != "granted") {
                self.end(&mut state, true);
            }
        }
        let grants: Vec<_> = state.choice.iter().flat_map(|held| &held.bots).map(|id| json!({"botId":id,"scopes":[SCOPE]})).collect();
        let eligible: Vec<_> = context.iter().flat_map(|live| live.bots.keys()).collect();
        let reason = if !online {
            Some("Reconnect to update this device’s enrollment.")
        } else if review {
            Some("Review AI sharing on this computer.")
        } else {
            None
        };
        let calendar_reason = if review {
            Some("Review AI sharing first.")
        } else if enrolled && context.is_none() {
            Some("Check your current team role and signed-in connection.")
        } else {
            None
        };
        Ok(json!({
            "revision": state.revision, "allowed":registration.yes("allowed"), "enrolled":registration.yes("enrolled"), "member":registration.yes("member"),
            "available":available, "thisMac":cfg!(target_os="macos"), "sharing":state.calendar.is_some(), "paused":state.choice.as_ref().is_some_and(|c| c.paused),
            "grants":grants,"eligibleBots":eligible,"calendarAccess":bk_mac::calendar::status(),"calendarReason":calendar_reason,
            "reason":reason, "nextStep":review.then_some("aiSharing"),
        }))
    }
}
