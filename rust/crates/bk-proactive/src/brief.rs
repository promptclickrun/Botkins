//! Waking routines for a changed Feed Brief and for a place the person arrived at or left.
//!
//! Follows `pickBriefTarget`, `queueBriefCheck` and `onGeofence` of `desktop/desktop/proactive.mjs`.

use std::sync::Arc;

use bk_base::{Json, JsonMut, Value, js, json, time};
use bk_core::Workspace;
use bk_memory::live::Live;
use bk_memory::preferences::{PREFERENCES_FILE, never_items, term_match};
use bk_memory::profile_files::read_profile;

use crate::agent::{Agent, OWNER, config};

impl Agent {
    /// One eligible routine of a person to make a fresh Feed post after a Feed Brief update: the chat id and its entry.
    pub fn pick_brief_target(&self, ws: &Workspace, person: &str) -> Option<(String, Value)> {
        self.pick_brief_target_in(ws, &ws.read(), person)
    }

    fn pick_brief_target_in(&self, ws: &Workspace, state: &bk_state::State, person: &str) -> Option<(String, Value)> {
        let who = if js::trim(person).is_empty() { OWNER } else { js::trim(person) };
        let mut fallback: Option<(String, Value)> = None;
        let bots: Vec<String> = state.settings().at("proactive").object("bots").map(|bots| bots.keys().cloned().collect()).unwrap_or_default();
        for bot in &bots {
            if !self.active(ws, state, bot, who) {
                continue;
            }
            let Some((chat, entry)) = self.routine(state, bot, who) else { continue };
            if !self.current(ws, state, chat, who, time::now_ms()) || ws.active.has(&chat.id) {
                continue;
            }
            let found = (chat.id.clone(), entry.clone());
            let settings = config(state, bot).unwrap_or(&Value::Null);
            if self.around.has_feed() && settings.texts("watch").contains(&"context") && (who != OWNER || settings.whole("sweepHours").unwrap_or(0) > 0) {
                return Some(found);
            }
            if entry.at("deliver").text("to") == Some("feed") || fallback.is_none() {
                fallback = Some(found);
            }
        }
        if fallback.is_some() {
            return fallback;
        }
        for chat in state.chats() {
            if ws.active.has(&chat.id) {
                continue;
            }
            for entry in chat.schedules.iter().flatten() {
                if !entry.truthy("routine")
                    || entry.truthy("proactive")
                    || entry.at("enabled").as_bool() == Some(false)
                    || entry.at("deliver").text("to") != Some("feed")
                {
                    continue;
                }
                let owner = entry.filled("createdBy").or(chat.created_by.as_deref()).unwrap_or(OWNER);
                if owner == who {
                    return Some((chat.id.clone(), entry.clone()));
                }
            }
        }
        None
    }

    /// Queues at most one fresh background check for a person when their Feed Brief changes. Cards are never rewritten, and
    /// edits made while a check is queued coalesce into one run. The check starts on the next turn of the runtime.
    pub fn queue_brief_check(self: &Arc<Self>, ws: &Arc<Workspace>, person: &str) -> bool {
        self.queue_brief_check_in(ws, &ws.read(), person)
    }

    pub fn queue_brief_check_in(self: &Arc<Self>, ws: &Arc<Workspace>, state: &bk_state::State, person: &str) -> bool {
        let who = if js::trim(person).is_empty() { OWNER.to_owned() } else { js::trim(person).to_owned() };
        if ws.is_closing() || self.pick_brief_target_in(ws, state, &who).is_none() {
            return false;
        }
        if !self.brief_queued.lock().insert(who.clone()) {
            return true;
        }
        let (agent, ws) = (self.clone(), ws.clone());
        let started = tokio::runtime::Handle::try_current().map(|runtime| {
            runtime.spawn(async move {
                if !ws.is_closing()
                    && let Some((chat, entry)) = agent.pick_brief_target(&ws, &who)
                {
                    agent.around.dispatch(&ws, &chat, &entry, "brief", json!({}));
                }
                agent.brief_queued.lock().remove(&who);
            })
        });
        if started.is_err() {
            self.brief_queued.lock().clear();
        }
        true
    }

    /// Routes a place transition the phone saw (`{label, event, at, receivedAt}`, never coordinates) as an owner-only signal,
    /// keeping the master switch, the quiet hours at the time the host received it, and each bot's "Never tell me about".
    pub fn on_geofence(&self, ws: &Arc<Workspace>, geofence: &Value) -> Value {
        if !self.master(&ws.read()) {
            return json!({"delivered": false, "reason": "master-off", "bots": []});
        }
        let received_at = geofence.whole("receivedAt").unwrap_or_else(time::now_ms);
        let (quiet, zone, bots) = {
            let state = ws.read();
            (
                state.settings().at("notifications").at("quietHours").clone(),
                self.zone(&state),
                state.bots().iter().map(|bot| bot.id.clone()).collect::<Vec<_>>(),
            )
        };
        if crate::hours::pause_reason(None, Some(&quiet), received_at, &zone) == Some("quiet_hours") {
            let state = ws.read();
            for bot in &bots {
                if self.active(ws, &state, bot, OWNER) {
                    self.skip_wake(ws, &state, bot, OWNER, "geofence", received_at, "quiet_hours");
                }
            }
            return json!({"delivered": false, "reason": "quiet-hours", "bots": []});
        }
        let (label, event) = (js::string(geofence.at("label")), js::string(geofence.at("event")));
        let candidate = json!({"title": format!("Place {event}: {label}"), "why": format!("geofence {event} {label}")});
        let registered = self.register_geofence(geofence, received_at);
        let (mut woken, mut skipped) = (Vec::<Value>::new(), Vec::<Value>::new());
        for bot in &bots {
            if !self.active(ws, &ws.read(), bot, OWNER) {
                continue;
            }
            let items = {
                let state = ws.read();
                read_profile(&Live::new(ws, &state), bot, PREFERENCES_FILE).map(|text| never_items(&text)).unwrap_or_default()
            };
            if let Some(item) = term_match(&items, &candidate) {
                skipped.push(json!({"botId": bot, "reason": "never-rule", "item": item}));
                continue;
            }
            let found = {
                let state = ws.read();
                self.routine(&state, bot, OWNER).map(|(chat, entry)| (chat.id.clone(), entry.clone()))
            };
            let Some((chat, entry)) = found else { continue };
            let state = ws.read();
            if !self.in_hours(&state, bot, received_at) {
                self.skip_wake(ws, &state, bot, OWNER, "geofence", received_at, "active_hours");
                skipped.push(json!({"botId": bot, "reason": "active-hours"}));
                continue;
            }
            if ws.active.has(&chat) || ws.is_closing() {
                self.skip_wake(ws, &state, bot, OWNER, "geofence", received_at, if ws.is_closing() { "closing" } else { "busy" });
                skipped.push(json!({"botId": bot, "reason": "busy"}));
                continue;
            }
            drop(state);
            let mut sent = geofence.clone();
            sent.put("eventId", registered.at("eventId").clone());
            sent.put("receivedAt", received_at);
            if self.around.dispatch(ws, &chat, &entry, "geofence", json!({"geofence": sent})) {
                woken.push(json!(bot));
            }
        }
        let mut out = json!({"delivered": !woken.is_empty(), "eventId": registered.at("eventId")});
        if woken.is_empty()
            && let Some(first) = skipped.first()
        {
            out.put("reason", first.at("reason").clone());
        }
        out.put("bots", woken);
        out.put("skipped", skipped);
        out
    }
}
