//! What the watcher notices in the app's state, and who is told: a look at the state, the new requests, reminders, mentions and tasks,
//! the runs that start, go on and end, and the notifications that are sent outside the app's own events.
//!
//! Follows `look`, `on*`, `wake`, `teamJoin`, `updateAvailable`, `goalLetter`, `test`, `fixEnv` and `dropToken` in mobile/link-host/push.mjs.

use std::collections::{HashMap, HashSet};

use bk_base::{Error, Json, Map, Result, Value, js, json::truthy};
use bk_team::{
    notify_targets::{self, Context},
    proactive_rules::proactive_sees,
    silent_reply::is_silent,
    task_factory::{inbox_waits, wait_title},
    task_roles::TaskContext,
};

use super::build::{ActivityOptions, AlertOptions, activity_for, is_creator_reviewed_worker_run};
use super::{ACTIVITY_GAP_MS, ACTIVITY_LINGER_MS, ACTIVITY_STALE_S, ACTIVITY_TYPE, Held, Item, Last, Push, PushHost, Stamp, UNSEEN_FINISH_MS, person_of};
use crate::cards::{ALL_CARD, BOT_NAME_MAX, ask_detail, default_look};
use crate::text::{TEXT, banner_line, clip_text_of, coerce};

/// A notification that reports a version to a phone, and what it needs to be marked seen when the relay has taken it.
#[derive(Clone, Debug)]
pub struct Update {
    /// The sealed alert.
    pub item: Item,
    pub(crate) device_id: String,
    pub(crate) token: Value,
    pub(crate) version: String,
    pub(crate) sending: String,
}

/// A value as JavaScript's `String(value)` writes it, when it may be absent.
fn word(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

/// A key for a value that identifies something: what a JavaScript `Map` would tell apart.
fn key_of(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::stringify)
}

/// The first line of what a person wrote, as a banner carries it.
fn line_of(value: Option<&Value>) -> String {
    banner_line(&value.map_or_else(String::new, coerce), TEXT)
}

fn present_value(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// An object made from the fields that have a value, in this order.
fn fields(pairs: Vec<(&str, Option<Value>)>) -> Value {
    let mut out = Map::new();
    for (name, value) in pairs {
        if let Some(value) = value {
            out.insert(name.to_owned(), value);
        }
    }
    Value::Object(out)
}

fn cut(text: &str, max: usize) -> String {
    js::head(text, max).to_owned()
}

fn first_truthy<'a>(values: &[Option<&'a Value>]) -> Option<&'a Value> {
    values.iter().copied().flatten().find(|value| truthy(value))
}

/// The person a device is for: its member, or the owner.
fn who(device: &Value) -> String {
    person_of(device)
}

fn same(left: Option<&Value>, right: Option<&Value>) -> bool {
    left == right
}

/// The newest reply of a run in a chat: not the person's, not written on the way, not silent.
fn reply_of<'a>(chat: Option<&'a Value>, run: &Value) -> Option<&'a Value> {
    chat?.list("messages").iter().rev().find(|message| {
        same(message.get("runId"), run.get("id")) && message.text("role") != Some("user") && !message.truthy("interim") && !is_silent(message.get("text"))
    })
}

impl<H: PushHost> Push<H> {
    /// Compares the widgets with the last look. A routine stamps every successful read, including identical rows, so rows are compared only
    /// on refresh; unchanged scheduled data is renewed on the second interval, when the native widget would otherwise go stale.
    fn widget_changes(&mut self, widgets: &[Value]) -> Option<&'static str> {
        let before = self.widget_stamps.take();
        if before.as_ref().is_some_and(Vec::is_empty) && widgets.is_empty() {
            self.widget_stamps = before;
            return None;
        }
        let find = |list: &Option<Vec<(String, Stamp)>>, id: &str| {
            list.as_ref().and_then(|list| list.iter().find(|(key, _)| key == id).map(|(_, stamp)| stamp.clone()))
        };
        let mut next: Vec<(String, Stamp)> = Vec::new();
        let mut picker = before.as_ref().map(Vec::len) != Some(widgets.len());
        let mut content = false;
        for widget in widgets {
            let id = key_of(widget.get("id"));
            let old = find(&before, &id);
            let (revision, updated, stale, items) = (widget.at("revision"), widget.at("updatedAt"), widget.at("stale"), widget.at("items"));
            let stamp = if let Some(old) = old.filter(|old| &old.revision == revision && &old.updated_at == updated && &old.stale == stale) {
                old
            } else {
                let old = find(&before, &id);
                match &old {
                    None => picker = true,
                    Some(old) if &old.revision != revision => picker = true,
                    Some(old) => {
                        let every = js::to_number(widget.at("everyMinutes"));
                        if &old.stale != stale
                            || &old.items != items
                            || (!truthy(stale) && every > 0.0 && js::to_number(updated) - js::to_number(&old.fresh_at) >= every * 90_000.0)
                        {
                            content = true;
                        }
                    }
                }
                Stamp {
                    revision: revision.clone(),
                    stale: stale.clone(),
                    items: items.clone(),
                    updated_at: updated.clone(),
                    fresh_at: old.map_or_else(|| updated.clone(), |old| if old.fresh_at.is_null() { updated.clone() } else { old.fresh_at }),
                }
            };
            match next.iter_mut().find(|(key, _)| *key == id) {
                Some(slot) => slot.1 = stamp,
                None => next.push((id, stamp)),
            }
        }
        let first = before.is_none();
        if first || (!picker && !content) {
            self.widget_stamps = Some(next);
            return None;
        }
        // One wake covers every saved widget in the snapshot.
        for (_, stamp) in &mut next {
            stamp.fresh_at = stamp.updated_at.clone();
        }
        self.widget_stamps = Some(next);
        Some(if picker { "picker" } else { "content" })
    }

    /// Looks at the app's state and leaves what is to be told in the outbox.
    pub(crate) fn look(&mut self) {
        let targets: Vec<Value> = self.host.devices().into_iter().filter(|device| self.host.push(&coerce(device.at("id"))).is_some()).collect();
        let state = self.host.snapshot();
        // Never put the contents in a push. The normal authenticated sync rechecks access.
        if let Some(widgets) = self.widget_changes(state.list("homeWidgets")) {
            for device in &targets {
                let id = coerce(device.at("id"));
                if widgets == "content" && self.record_of(device).no("customWidget") {
                    continue;
                }
                if !device.truthy("memberId") && !matches!(device.text("kind"), Some("gadget" | "browser")) && self.front_of(&id).is_none() {
                    self.wake(&id, true);
                }
            }
        }
        let runs: Vec<&Value> = state.list("runs").iter().take(300).collect();
        // Every run in view and whether it was still working: a run is told about once when it starts and once when it ends, also when
        // it did both between two looks (but see UNSEEN_FINISH_MS).
        let mut known: HashMap<String, bool> = HashMap::new();
        for run in &runs {
            known.insert(key_of(run.get("id")), run.text("status") == Some("Working"));
        }
        let first = self.working.is_none();
        let before = self.working.clone().unwrap_or_default();
        let requests = state.list("requests");
        // The reminders the app sent in the last few minutes: each goes once, to the person it is for.
        let reminders: Vec<&Value> =
            state.list("reminders").iter().filter(|reminder| reminder.text("key").is_some() && reminder.text("person").is_some()).collect();
        let reminder_id = |reminder: &Value| format!("{} {}", coerce(reminder.at("person")), coerce(reminder.at("key")));
        // Human @mentions recorded in the last few minutes: each goes once to the mentioned person.
        let mentions: Vec<&Value> = state.list("mentions").iter().filter(|mention| mention.text("id").is_some() && mention.text("person").is_some()).collect();
        let mentioned_runs: HashSet<String> = mentions
            .iter()
            .filter(|mention| mention.filled("runId").is_some())
            .map(|mention| format!("{}:{}", coerce(mention.at("runId")), coerce(mention.at("person"))))
            .collect();
        let mut sends: Vec<Item> = Vec::new();
        // The chats whose turn ended at this look (chat id → bot id), for the card for all Botkins: it makes its sound for these. A turn the
        // person stopped themselves or a quiet delegated worker ends quietly.
        let mut ended: Vec<(String, Option<Value>)> = Vec::new();

        if !first && !targets.is_empty() {
            let chats: HashMap<String, &Value> = state.list("chats").iter().map(|chat| (key_of(chat.get("id")), chat)).collect();
            let bots: HashMap<String, &Value> = state.list("bots").iter().map(|bot| (key_of(bot.get("id")), bot)).collect();
            for request in requests {
                if !self.asked.contains(&key_of(request.get("id"))) {
                    self.on_request(&mut sends, &targets, request, &chats, &bots);
                }
            }
            for reminder in &reminders {
                if !self.reminded.contains(&reminder_id(reminder)) {
                    self.on_reminder(&mut sends, &targets, reminder, &chats);
                }
            }
            for mention in &mentions {
                if !self.mentioned.contains(&coerce(mention.at("id"))) {
                    self.on_mention(&mut sends, &targets, mention, &chats);
                }
            }
            for run in &runs {
                let working = run.text("status") == Some("Working");
                let was = before.get(&key_of(run.get("id"))).copied();
                let finished = [run.get("finished"), run.get("time")].into_iter().flatten().find(|value| !value.is_null());
                let stale = was.is_none() && !working && finished.map_or(0.0, js::to_number) < (self.now() - UNSEEN_FINISH_MS) as f64;
                if working && was.is_none() {
                    self.on_start(&mut sends, &targets, &state, run, &chats, &bots);
                } else if !working && was != Some(false) && !stale {
                    let chat = chats.get(&key_of(run.get("chatId"))).copied();
                    self.on_finish(&mut sends, &targets, &state, run, &chats, &bots, &mentioned_runs);
                    let finish_kind = self.kind_of(run, chat, Some(&state));
                    if run.text("status") != Some("Stopped") && !run.no("notify") && finish_kind.is_some() {
                        let bot = reply_of(chat, run)
                            .and_then(|reply| reply.get("botId"))
                            .filter(|id| !id.is_null())
                            .or_else(|| chat.and_then(|chat| chat.get("botId")).filter(|id| !id.is_null()));
                        let chat_id = coerce(run.at("chatId"));
                        let bot = bot.cloned();
                        match ended.iter_mut().find(|(key, _)| *key == chat_id) {
                            Some(slot) => slot.1 = bot,
                            None => ended.push((chat_id, bot)),
                        }
                    }
                } else if working {
                    // Turns still under way: their Live Activities follow along.
                    self.on_progress(&mut sends, &targets, &state, run);
                }
            }
        }
        // The cards for all Botkins and for each Botkin, also at the first look: a card left from before this computer started is brought
        // up to date, or ended when nothing is left on it.
        if !targets.is_empty() {
            self.cards(&mut sends, &targets, &state, &ended);
        }
        // Tasks that newly wait on a person: at the first look (and the first with a phone) only noted.
        if !targets.is_empty() {
            self.on_tasks(&mut sends, &targets, &state);
        }
        self.working = Some(known);
        self.asked = requests.iter().map(|request| key_of(request.get("id"))).collect();
        self.reminded = reminders.iter().map(|reminder| reminder_id(reminder)).collect();
        self.mentioned = mentions.iter().map(|mention| coerce(mention.at("id"))).collect();
        self.tell_later(sends);
    }

    /// Holds a notification for the card for all Botkins (`cards` decides at once whether the card makes its sound instead). False when the
    /// phone has no such card running.
    fn hold(&mut self, device_id: &str, record: &Value, chat_id: &Value, alert: &Item, kind: &'static str) -> bool {
        if record.text("cards") != Some("all") || !record.at("prefs").truthy("activities") || !record.at("activities").truthy(ALL_CARD) {
            return false;
        }
        let waiting = self.chimes.entry(device_id.to_owned()).or_default();
        let chat = coerce(chat_id);
        let held = Held { alert: alert.clone(), kind };
        match waiting.iter_mut().find(|(key, _)| *key == chat) {
            Some(slot) => slot.1 = held,
            None => waiting.push((chat, held)),
        }
        true
    }

    fn present_for(&self, device_id: &str, chat_id: Option<&Value>) -> bool {
        match chat_id {
            None => self.present(device_id, None),
            Some(chat) => chat.as_str().is_some_and(|chat| self.present(device_id, Some(chat))),
        }
    }

    fn on_request(&mut self, sends: &mut Vec<Item>, targets: &[Value], request: &Value, chats: &HashMap<String, &Value>, bots: &HashMap<String, &Value>) {
        let chat = chats.get(&key_of(request.get("chatId"))).copied();
        let bot_key = request.get("botId").filter(|id| !id.is_null()).or_else(|| chat.and_then(|chat| chat.get("botId")));
        let bot = bots.get(&key_of(bot_key)).copied();
        let name = if request.truthy("nodeJob") {
            if request.truthy("sourceBotName") && request.truthy("sourceHostName") {
                format!("{} on {}", coerce(request.at("sourceBotName")), coerce(request.at("sourceHostName")))
            } else if request.truthy("sourceBotName") {
                coerce(request.at("sourceBotName"))
            } else {
                "Node host".to_owned()
            }
        } else {
            bot.and_then(|bot| bot.get("name")).filter(|name| !name.is_null()).map_or_else(|| "A bot".to_owned(), js::string)
        };
        // A secure input is named as what it is: its answer is typed into a prompt of its own, never into the chat.
        let title = match request.text("kind") {
            Some("permission") => format!("{name} needs your approval"),
            Some("secure") => format!("{name} needs a secure input"),
            _ => format!("{name} has a question"),
        };
        let node_job = request.truthy("nodeJob");
        for device in targets {
            // A request only the owner can answer (an approval, a secure input) goes to the owner's devices whoever's chat it is: nobody
            // else can unblock the bot. Any other goes to the chat's people.
            if (request.truthy("dispatch") || request.truthy("review")) && device.text("kind") == Some("gadget") {
                continue;
            }
            let owner_only = request.truthy("ownerOnly") || matches!(request.text("kind"), Some("permission" | "secure"));
            if device.filled("memberId").is_some_and(|person| !bk_team::authorize::member_request(request, person)) {
                continue;
            }
            if if owner_only { device.truthy("memberId") } else { !self.may_see_chat(device, chat) } {
                continue;
            }
            let id = coerce(device.at("id"));
            if !self.wants(device, "requests", None) || (!node_job && self.present_for(&id, request.get("chatId"))) {
                continue;
            }
            let record = self.record_of(device);
            let previews = record.at("prefs").truthy("previews");
            let line = if previews && !crate::cards::private_worker(request) { line_of(request.get("title")) } else { String::new() };
            let text = if line.is_empty() { "Open Botkins to answer.".to_owned() } else { line };
            // What the notification's buttons are. With previews off they would show the bot's words, so the notification only opens the app.
            let content = fields(vec![
                ("t", Some(cut(&title, 80).into())),
                ("m", Some(text.into())),
                ("c", request.get("chatId").cloned()),
                ("k", Some("request".into())),
                ("r", request.get("id").cloned()),
                ("nj", node_job.then(|| true.into())),
                ("q", previews.then(|| ask_detail(request))),
            ]);
            let alert = self.alert(&id, &record, content, &AlertOptions { urgent: true, expiration: 300, collapse: None });
            // A phone with the card for all Botkins running hears of it from the card, which falls back to this notification when the card
            // doesn't show the request.
            if node_job || !self.hold(&id, &record, request.at("chatId"), &alert, "request") {
                sends.push(alert);
            }
        }
    }

    /// One plain reminder that something is left waiting on a person (the app decides when). It goes only to that person's own devices, by
    /// their own "A bot needs me" choice, and not to a phone that is showing that chat.
    fn on_reminder(&mut self, sends: &mut Vec<Item>, targets: &[Value], reminder: &Value, chats: &HashMap<String, &Value>) {
        let chat = chats.get(&key_of(reminder.get("chatId"))).copied();
        for device in targets {
            if chat.is_some_and(|chat| chat.truthy("hostDispatch")) && device.text("kind") == Some("gadget") {
                continue;
            }
            if reminder.text("person") != Some(who(device).as_str()) {
                continue;
            }
            // A request only the owner can answer is the owner's whoever's chat it is. Anything else is for the chat's people.
            if if reminder.truthy("ownerOnly") { device.truthy("memberId") } else { !self.may_see_chat(device, chat) } {
                continue;
            }
            let id = coerce(device.at("id"));
            if !self.wants(device, "requests", None) || self.present_for(&id, reminder.get("chatId")) {
                continue;
            }
            let record = self.record_of(device);
            let line = if record.at("prefs").truthy("previews") { line_of(reminder.get("body")) } else { String::new() };
            let text = if line.is_empty() { "Open Botkins to see it.".to_owned() } else { line };
            let title = reminder.get("title").filter(|title| !title.is_null()).map_or_else(|| "Botkins".to_owned(), js::string);
            let content = fields(vec![
                ("t", Some(cut(&title, 80).into())),
                ("m", Some(text.into())),
                ("c", reminder.get("chatId").cloned()),
                ("k", Some("reminder".into())),
                // For a request it names it, so a tap opens it.
                ("r", reminder.get("requestId").filter(|id| bk_base::json::truthy(id)).cloned()),
            ]);
            sends.push(self.alert(&id, &record, content, &AlertOptions { expiration: 3600, ..Default::default() }));
        }
    }

    /// A direct @mention of a person in a shared chat (from another person or a bot). Sent to that person's devices when they have reply
    /// notifications on and aren't actively viewing that chat.
    fn on_mention(&mut self, sends: &mut Vec<Item>, targets: &[Value], mention: &Value, chats: &HashMap<String, &Value>) {
        let chat = chats.get(&key_of(mention.get("chatId"))).copied();
        let watching = self.host.attention();
        let by = mention.text("by").map(js::trim).filter(|by| !by.is_empty()).unwrap_or("Someone");
        let title = cut(&format!("{by} mentioned you in a chat"), 80);
        for device in targets {
            let person = who(device);
            if mention.text("person") != Some(person.as_str()) || !self.may_see_chat(device, chat) {
                continue;
            }
            let id = coerce(device.at("id"));
            if !self.wants(device, "replies", None) || self.present_for(&id, mention.get("chatId")) {
                continue;
            }
            if person == "owner"
                && watching.as_ref().is_some_and(|watching| {
                    watching.focused && (watching.chat_id.is_none() || watching.chat_id.as_deref() == present_value(mention.get("chatId")))
                })
            {
                continue;
            }
            let record = self.record_of(device);
            let line = if record.at("prefs").truthy("previews") { line_of(mention.get("preview")) } else { String::new() };
            let text = if line.is_empty() { "Open Botkins to see it.".to_owned() } else { line };
            let content =
                fields(vec![("t", Some(title.clone().into())), ("m", Some(text.into())), ("c", mention.get("chatId").cloned()), ("k", Some("mention".into()))]);
            sends.push(self.alert(&id, &record, content, &AlertOptions { expiration: 900, ..Default::default() }));
        }
    }

    /// A task that newly waits on a person: a review or a pipeline gate they must pass, a task assigned to them, or (for a team member) one of
    /// theirs that is blocked. It goes to that person's own devices, by their "A bot needs me" choice, once per wait. The waits at the first
    /// look are only noted, so a restart tells nothing twice.
    fn on_tasks(&mut self, sends: &mut Vec<Item>, targets: &[Value], state: &Value) {
        let tasks: Vec<Value> = state.list("tasks").to_vec();
        let mut people: Vec<String> = Vec::new();
        for device in targets {
            let person = who(device);
            if !people.contains(&person) {
                people.push(person);
            }
        }
        if people.is_empty() {
            return;
        }
        let by_id: HashMap<String, &Value> = tasks.iter().map(|task| (key_of(task.get("id")), task)).collect();
        let projects: HashMap<String, &Value> = state.list("projects").iter().map(|project| (key_of(project.get("id")), project)).collect();
        let ancestor_epic = |task: &Value| -> Option<&Value> {
            let mut seen: HashSet<String> = HashSet::from([key_of(task.get("id"))]);
            let mut at = by_id.get(&key_of(task.get("parentId"))).copied();
            while let Some(parent) = at.filter(|parent| !seen.contains(&key_of(parent.get("id")))) {
                seen.insert(key_of(parent.get("id")));
                if parent.text("kind") == Some("epic") {
                    return Some(parent);
                }
                at = by_id.get(&key_of(parent.get("parentId"))).copied();
            }
            None
        };
        let opts = |task: &Value| TaskContext { epic: ancestor_epic(task), project: projects.get(&key_of(task.get("projectId"))).copied(), is_bot: None };
        let names: Vec<&str> = people.iter().map(String::as_str).collect();
        let now = inbox_waits(&tasks, &names, Some(&opts));
        let fresh: Vec<_> = match &self.waits {
            Some(known) => now.iter().filter(|wait| !known.contains(&wait.key)).collect(),
            None => Vec::new(),
        };
        let next: HashSet<String> = now.iter().map(|wait| wait.key.clone()).collect();
        for wait in fresh.into_iter().take(20) {
            let Some(task) = by_id.get(&key_of(wait.task_id.as_ref())).copied() else { continue };
            for device in targets {
                if device.text("kind") == Some("gadget") || who(device) != wait.person || !self.wants(device, "requests", None) {
                    continue;
                }
                let id = coerce(device.at("id"));
                if task.truthy("chatId") && self.present_for(&id, task.get("chatId")) {
                    continue;
                }
                let record = self.record_of(device);
                let title = cut(
                    &format!(
                        "{}: {}",
                        wait_title(wait.reason),
                        task.get("title").filter(|title| !title.is_null()).map_or_else(|| "a task".to_owned(), js::string)
                    ),
                    80,
                );
                let line = if record.at("prefs").truthy("previews") {
                    line_of(task.get(if wait.reason == "blocked" { "problem" } else { "result" }))
                } else {
                    String::new()
                };
                let text = if line.is_empty() { "Open Botkins to see it.".to_owned() } else { line };
                // `ti` opens the task; `c` is its chat, for a phone from before tasks had their own place.
                let content = fields(vec![
                    ("t", Some(title.into())),
                    ("m", Some(text.into())),
                    ("k", Some("task".into())),
                    ("ti", task.get("id").cloned()),
                    ("c", task.truthy("chatId").then(|| task.at("chatId").clone())),
                ]);
                sends.push(self.alert(
                    &id,
                    &record,
                    content,
                    &AlertOptions { expiration: 3600, collapse: Some(format!("task-{}", word(task.get("id")))), ..Default::default() },
                ));
            }
        }
        self.waits = Some(next);
    }

    /// Whether a channel chat's replies may notify paired phones (off by default per channel policy).
    pub(crate) fn channel_notifies(&self, chat: &Value, state: Option<&Value>) -> bool {
        let channel = chat.at("channel");
        if !truthy(channel) {
            return true;
        }
        if channel.truthy("remoteHostId") {
            return channel.yes("notifyPhone");
        }
        let held = state.map(|state| state.at("channels")).filter(|channels| !channels.is_null()).cloned();
        let channels = held.unwrap_or_else(|| self.host.snapshot().at("channels").clone());
        channels
            .as_array()
            .and_then(|channels| channels.iter().find(|conn| conn.truthy("id") && same(conn.get("id"), channel.get("connectionId"))))
            .is_some_and(|conn| conn.at("policy").yes("notifyPhone"))
    }

    /// Whether a run that finished is worth a notification, and of which kind (the desktop's own rules).
    pub(crate) fn kind_of(&self, run: &Value, chat: Option<&Value>, state: Option<&Value>) -> Option<&'static str> {
        let chat = chat.filter(|chat| !chat.is_null())?;
        if chat.truthy("temporary") || run.text("status") == Some("Stopped") || run.no("notify") {
            return None;
        }
        // A bot's own check that failed is in its Proactive log, not a notification.
        if run.truthy("proactive") && (run.text("status") != Some("Completed") || !run.truthy("delivery")) {
            return None;
        }
        // A run that published nothing has nothing to tell: a notification would show an earlier run's words. One that failed is still worth
        // a look.
        if run.text("status") == Some("Completed") && run.yes("noOutput") {
            return None;
        }
        let scheduled = !run.at("scheduleId").is_null() || run.text("trigger") == Some("scheduled");
        let failed = run.text("status") != Some("Completed");
        if run.truthy("panelId") {
            return (scheduled && failed).then_some("routines");
        }
        if scheduled {
            let entry = chat.list("schedules").iter().find(|schedule| same(schedule.get("id"), run.get("scheduleId")));
            if entry.is_some_and(|entry| entry.at("deliver").text("to") == Some("none")) || run.at("notifyTargets").text("mode") == Some("none") {
                return None;
            }
            if run.at("notifyTargets").text("mode") == Some("only") {
                return Some("routines");
            }
            // A routine the person made quiet says nothing, here or on the computer.
            return if entry.is_some_and(|entry| entry.no("notify")) { None } else { Some("routines") };
        }
        // One voice per delegated job: a worker turn in a task chat whose task is created and reviewed by a bot stays quiet; the reviewing
        // creator bot's reply notifies the person instead.
        let empty = Value::Null;
        if is_creator_reviewed_worker_run(run, chat, state.unwrap_or(&empty)) {
            return None;
        }
        if truthy(chat.at("channel")) && !self.channel_notifies(chat, state) {
            return None;
        }
        Some("replies")
    }

    #[allow(clippy::too_many_arguments)]
    fn on_finish(
        &mut self,
        sends: &mut Vec<Item>,
        targets: &[Value],
        state: &Value,
        run: &Value,
        chats: &HashMap<String, &Value>,
        bots: &HashMap<String, &Value>,
        mentioned_runs: &HashSet<String>,
    ) {
        let chat = chats.get(&key_of(run.get("chatId"))).copied();
        let kind = self.kind_of(run, chat, Some(state));
        let team = self.host.team();
        let devices = Value::Array(self.host.devices());
        let resolved = (kind == Some("routines") && !run.truthy("panelId") && !run.truthy("proactive")).then(|| {
            let context = Context { team: Some(&team), devices: Some(&devices), bot_id: chat.map(|chat| chat.at("botId")), ..Default::default() };
            notify_targets::resolve_routine_targets(Some(run), chat, None, &context)
        });
        // Text written on the way is not the reply.
        let reply = reply_of(chat, run);
        let bot_id = reply
            .and_then(|reply| reply.get("botId"))
            .filter(|id| !id.is_null())
            .or_else(|| chat.and_then(|chat| chat.get("botId")).filter(|id| !id.is_null()))
            .cloned()
            .unwrap_or(Value::Null);
        let bot = bots.get(&key_of(Some(&bot_id))).copied();
        let name = bot.and_then(|bot| bot.get("name")).filter(|name| !name.is_null()).map_or_else(|| "Botkins".to_owned(), js::string);
        let failed = run.text("status") != Some("Completed");
        let watching = self.host.attention();
        let delivery_chat = if run.at("delivery").truthy("chatId") { chats.get(&key_of(run.at("delivery").get("chatId"))).copied() } else { None };
        let chat_id = coerce(run.at("chatId"));
        for device in targets {
            let person = who(device);
            // A proactive alert is for the one person the bot looked out for, while they may still see that bot.
            if run.truthy("proactive") {
                let owner = Value::from("owner");
                let made_by = chat.and_then(|chat| chat.get("createdBy")).filter(|by| !by.is_null()).unwrap_or(&owner);
                let team_doc = self.host.team();
                let person_value = Value::from(person.clone());
                if chat.is_none() || made_by != &person_value || !proactive_sees(Some(&team_doc), Some(&person_value), chat.map(|chat| chat.at("botId"))) {
                    continue;
                }
            }
            let device_id = coerce(device.at("id"));
            let can_see_chat = self.may_see_chat(device, chat);
            let record = self.record_of(device);
            if can_see_chat {
                // The card is brought up to date whatever the notification choices are. It is not ended: it says "done" (or "stopped") with
                // how long the turn took, stays for a while, and a new turn in the chat takes it over. Only after that while without one is
                // it ended.
                let key = format!("{device_id}:{chat_id}");
                let activity = record.at("activities").filled(&chat_id).map(str::to_owned);
                if let Some(activity) = activity {
                    let done = activity_for(state, &chat_id, Some(run), record.at("prefs").truthy("previews"), self.now(), device.filled("memberId"));
                    let now = self.now();
                    self.sent.insert(key.clone(), Last { at: now, text: js::stringify(&done), over: Some(true), ..Default::default() });
                    let item = self.activity(
                        &record,
                        &activity,
                        "update",
                        &done,
                        &ActivityOptions { urgent: true, stale_in: Some(ACTIVITY_LINGER_MS / 1000 + 60), ..Default::default() },
                    );
                    sends.push(item);
                    self.stay(&key, true, &device_id, &chat_id);
                } else if record.at("prefs").truthy("activities") && self.started.has(&key) {
                    // A push started this chat's card, and the phone hasn't said where the card's updates go (the app was closed). The app is
                    // woken for a moment: it marks its card done itself and tells this computer the card's address for the next time.
                    self.started.remove(&key);
                    sends.push(Self::background(&record, 600, 1));
                }
            }
            let Some(kind) = kind else { continue };
            // If a bot @mentioned this person in this run, they already get "{Bot} mentioned you in a chat".
            if kind == "replies" && mentioned_runs.contains(&format!("{}:{person}", coerce(run.at("id")))) {
                continue;
            }
            let explicit = resolved.as_ref().filter(|resolved| resolved.explicit);
            let delivery_chat_id = run.at("delivery").get("chatId").filter(|id| truthy(id));
            let open_chat_id: Option<Value>;
            if let Some(resolved) = explicit {
                if resolved.silent || !resolved.device_ids.as_ref().is_some_and(|ids| ids.contains(&device_id)) {
                    continue;
                }
                if !self.wants(device, kind, Some(&bot_id)) {
                    continue;
                }
                open_chat_id = if delivery_chat_id.is_some() && self.may_see_chat(device, delivery_chat) {
                    delivery_chat_id.cloned()
                } else if can_see_chat {
                    run.get("chatId").cloned()
                } else {
                    None
                };
                if open_chat_id.as_ref().is_some_and(truthy) && self.present_for(&device_id, open_chat_id.as_ref()) {
                    continue;
                }
            } else {
                if !can_see_chat {
                    continue;
                }
                let shown = delivery_chat_id.map_or_else(|| run.get("chatId"), Some);
                if !self.wants(device, kind, Some(&bot_id)) || self.present_for(&device_id, shown) {
                    continue;
                }
                // An alert opens the chat a result was delivered to: it goes only to someone who is in that chat.
                if delivery_chat_id.is_some_and(|id| Some(id) != run.get("chatId")) && !self.may_see_chat(device, delivery_chat) {
                    continue;
                }
                // The person is reading this chat on the computer itself: a reply there needs no second ping.
                if kind == "replies"
                    && watching.as_ref().is_some_and(|watching| {
                        watching.focused && (watching.chat_id.is_none() || watching.chat_id.as_deref() == present_value(run.get("chatId")))
                    })
                {
                    continue;
                }
                open_chat_id = shown.cloned();
            }
            // A bot that looks out for the person speaks under its own name: never the name of the routine Botkins keeps for it.
            let chat_title = chat.map_or(&Value::Null, |chat| chat.at("title"));
            let title = if run.truthy("proactive") {
                name.clone()
            } else if kind == "routines" {
                if run.truthy("title") { js::string(run.at("title")) } else { name.clone() }
            } else if truthy(chat_title) && !is_new_chat(&js::string(chat_title)) {
                format!("{name} · {}", js::string(chat_title))
            } else {
                name.clone()
            };
            // What the alert offers: the phone's button asks the computer by these, and never holds the offer's words.
            let delivered: Option<&Value> = if run.truthy("proactive") && run.at("delivery").truthy("chatId") {
                chats
                    .get(&key_of(run.at("delivery").get("chatId")))
                    .and_then(|delivery| delivery.list("messages").iter().find(|message| same(message.get("proactiveRunId"), run.get("id"))))
            } else if run.truthy("proactive") && run.at("delivery").truthy("itemId") {
                state.list("board").iter().find(|item| same(item.get("id"), run.at("delivery").get("itemId")))
            } else {
                None
            };
            let offered = delivered.is_some_and(|delivered| delivered.at("alert").truthy("offer")) && chat.is_some_and(|chat| chat.truthy("botId"));
            let custom_message = if failed { None } else { resolved.as_ref().and_then(|resolved| resolved.message.clone()) };
            let said = if failed {
                let status = if run.text("status") == Some("Failed") { "Failed".to_owned() } else { word(run.get("status")) };
                let detail = if run.truthy("detail") { format!(": {}", line_of(run.get("detail"))) } else { String::new() };
                format!("{status}{detail}")
            } else {
                let line = match custom_message.as_deref().filter(|message| !message.is_empty()) {
                    Some(message) => banner_line(message, TEXT),
                    None => line_of(reply.and_then(|reply| reply.get("text"))),
                };
                if line.is_empty() { "Finished.".to_owned() } else { line }
            };
            let previews = record.at("prefs").truthy("previews");
            let text = if previews {
                said
            } else if failed {
                "A run needs a look.".to_owned()
            } else {
                "New message".to_owned()
            };
            // A routine that sends its result to a chat is opened there, where the person reads it. When an explicit routine target cannot
            // access either chat, `c` is left out rather than leaking it.
            let mut content = Map::new();
            content.insert("t".into(), cut(&title, 80).into());
            content.insert("m".into(), text.into());
            if let Some(open) = open_chat_id.as_ref().filter(|open| truthy(open)) {
                content.insert("c".into(), open.clone());
            }
            content.insert("k".into(), if kind == "routines" { "routine" } else { "reply" }.into());
            if offered {
                let mut offer = Map::new();
                offer.insert("b".into(), chat.map_or(Value::Null, |chat| chat.at("botId").clone()));
                if let Some(id) = run.get("id") {
                    offer.insert("r".into(), id.clone());
                }
                content.insert("a".into(), Value::Object(offer));
            }
            let alert = self.alert(&device_id, &record, Value::Object(content), &AlertOptions { expiration: 900, ..Default::default() });
            if !can_see_chat || !self.hold(&device_id, &record, run.at("chatId"), &alert, "finish") {
                sends.push(alert);
            }
        }
    }

    fn on_start(
        &mut self,
        sends: &mut Vec<Item>,
        targets: &[Value],
        state: &Value,
        run: &Value,
        chats: &HashMap<String, &Value>,
        bots: &HashMap<String, &Value>,
    ) {
        let chat = chats.get(&key_of(run.get("chatId"))).copied();
        // A turn the person started is worth a Live Activity; a scheduled one would only be noise.
        let Some(chat) = chat
            .filter(|chat| !chat.truthy("temporary") && !run.truthy("panelId") && run.at("scheduleId").is_null() && run.text("trigger") != Some("scheduled"))
        else {
            return;
        };
        let bot = bots.get(&key_of(chat.get("botId"))).copied();
        let chat_id = coerce(run.at("chatId"));
        for device in targets {
            if !self.may_see_chat(device, Some(chat)) {
                continue;
            }
            let device_id = coerce(device.at("id"));
            let record = self.record_of(device);
            // The card for all Botkins is started by the phone alone.
            match record.text("cards") {
                Some("all") => continue,
                Some("bots") => {
                    self.start_card(sends, device, &record, state, bot);
                    continue;
                }
                _ => {}
            }
            // A new turn takes the chat's card over: it is no longer waiting to be ended.
            let key = format!("{device_id}:{chat_id}");
            self.stay(&key, false, &device_id, &chat_id);
            if !record.at("prefs").truthy("activities") || !record.truthy("start") || record.at("activities").truthy(&chat_id) || self.present(&device_id, None)
            {
                continue;
            }
            self.started.add(key);
            let look = bot
                .and_then(|bot| bot.get("look"))
                .filter(|look| !look.is_null())
                .cloned()
                .or_else(|| bot.map(|bot| self.saved_look(bot.at("id"))).filter(|look| !look.is_null()))
                .unwrap_or_else(|| match bot.filter(|bot| bot.truthy("id")) {
                    Some(bot) => default_look(bot.at("id")),
                    None => Value::Object(Map::new()),
                });
            let name = bot.map(|bot| clip_text_of(bot.at("name"), BOT_NAME_MAX)).filter(|name| !name.is_empty()).unwrap_or_else(|| "Botkins".to_owned());
            let or = |name: &str, fallback: Value| if look.at(name).is_null() { fallback } else { look.at(name).clone() };
            let now = self.now();
            sends.push(Item::plain(fields(vec![
                ("token", Some(record.at("start").clone())),
                ("env", Some(record.at("env").clone())),
                ("type", Some("liveactivity".into())),
                ("priority", Some(10.into())),
                ("expiration", Some(120.into())),
                (
                    "payload",
                    Some(serde_json::json!({"aps": {
                        "timestamp": now.div_euclid(1000),
                        "event": "start",
                        "attributes-type": ACTIVITY_TYPE,
                        "attributes": {
                            "chatId": run.at("chatId"),
                            "botId": bot.and_then(|bot| bot.get("id")).filter(|id| !id.is_null()).cloned().unwrap_or_else(|| "".into()),
                            "botName": name,
                            "head": or("head", "".into()),
                            "palette": or("palette", "original".into()),
                            "eyes": or("eyes", "oval".into()),
                            "colors": or("colors", Value::Array(Vec::new())),
                        },
                        "content-state": activity_for(state, &chat_id, Some(run), record.at("prefs").truthy("previews"), now, device.filled("memberId")),
                        "stale-date": now.div_euclid(1000) + ACTIVITY_STALE_S,
                        "alert": {"title": name, "body": "Working on it"},
                    }})),
                ),
            ])));
        }
    }

    fn on_progress(&mut self, sends: &mut Vec<Item>, targets: &[Value], state: &Value, run: &Value) {
        let chat = state.list("chats").iter().find(|item| same(item.get("id"), run.get("chatId")));
        let chat_id = coerce(run.at("chatId"));
        for device in targets {
            if !self.may_see_chat(device, chat) {
                continue;
            }
            let device_id = coerce(device.at("id"));
            let record = self.record_of(device);
            let Some(token) = record.at("activities").filled(&chat_id).map(str::to_owned) else { continue };
            if !record.at("prefs").truthy("activities") {
                continue;
            }
            let next = activity_for(state, &chat_id, Some(run), record.at("prefs").truthy("previews"), self.now(), device.filled("memberId"));
            let key = format!("{device_id}:{chat_id}");
            let text = js::stringify(&next);
            let last = self.sent.get(&key);
            if last.is_some_and(|last| last.text == text) {
                continue;
            }
            // A card that said "done" and has a new turn to show changes at once, like one that needs the person.
            let urgent =
                next.text("phase") == Some("needs-you") || last.is_some_and(|last| last.phase.as_deref() == Some("needs-you") || last.over == Some(true));
            // The phone shows the app's own state while it is in front; Apple also limits how often an activity may change.
            let now = self.now();
            if !urgent {
                if self.present(&device_id, None) {
                    continue;
                }
                if let Some(at) = last.map(|last| last.at).filter(|at| now - at < ACTIVITY_GAP_MS) {
                    self.schedule_card_look(at + ACTIVITY_GAP_MS + 50, now);
                    continue;
                }
            }
            self.sent.insert(key, Last { at: now, text, phase: next.text("phase").map(str::to_owned), ..Default::default() });
            let item = self.activity(&record, &token, "update", &next, &ActivityOptions { urgent, ..Default::default() });
            sends.push(item);
        }
    }

    // ── Outside the app's own events ─────────────────────────────────────────────────────────────

    /// A push the phone doesn't show: it wakes the app for a moment, so it can answer a bot's question to the phone. False when the phone
    /// has no record.
    pub fn wake(&mut self, device_id: &str, widget_only: bool) -> bool {
        let Some(record) = self.host.push(device_id) else { return false };
        let item = Self::background(&record, 60, if widget_only { 2 } else { 1 });
        self.tell_later(vec![item]);
        true
    }

    /// One notification, sealed, outside the app's own events (a bot is waiting on the phone, or a test).
    pub fn notify(&mut self, device_id: &str, content: &Value, urgent: bool, expiration: i64, collapse: Option<&str>) -> bool {
        let Some(record) = self.host.push(device_id) else { return false };
        let item = self.alert(device_id, &record, content.clone(), &AlertOptions { urgent, expiration, collapse: collapse.map(str::to_owned) });
        self.tell_later(vec![item]);
        true
    }

    /// A join request is shown only to owner devices, never to member devices.
    pub fn team_join(&mut self, request: &Value) {
        let who = if request.truthy("person") { request.get("person") } else { request.get("name") };
        let content = fields(vec![
            ("t", Some(format!("{} wants to join your team", word(who)).into())),
            ("m", Some("Open Botkins to review this request.".into())),
            ("k", Some("team".into())),
            ("r", request.get("id").cloned()),
        ]);
        let mut sends = Vec::new();
        for device in self.host.devices() {
            if device.truthy("memberId") || !self.wants(&device, "requests", None) {
                continue;
            }
            let id = coerce(device.at("id"));
            if let Some(record) = self.host.push(&id) {
                sends.push(self.alert(&id, &record, content.clone(), &AlertOptions { urgent: true, expiration: 300, collapse: None }));
            }
        }
        self.tell_later(sends);
    }

    /// A newer Botkins is out for this computer. Each owner device whose notifications and `updates` choice are on gets one sealed alert for
    /// that version, titled with this computer's name; a member device never does. The alerts are left to the caller to send, one each: a
    /// phone has seen the version only once [`Push::update_sent`] says the relay took its alert.
    pub fn update_available(&mut self, version: &Value) -> Vec<Update> {
        let named = {
            let text = if version.is_null() { String::new() } else { js::string(version) };
            text.strip_prefix('v').unwrap_or(&text).to_owned()
        };
        if !Self::version_pattern().is_match(&named) {
            return Vec::new();
        }
        let name = self.host.name();
        let title = if name.is_empty() { "Botkins".to_owned() } else { name };
        let content = fields(vec![("t", Some(title.into())), ("m", Some(format!("Botkins {named} is available.").into())), ("k", Some("update".into()))]);
        let mut told = Vec::new();
        for device in self.host.devices() {
            if device.truthy("memberId") || !self.wants(&device, "updates", None) {
                continue;
            }
            let id = coerce(device.at("id"));
            let record = self.host.push(&id);
            let sending = format!("{id} {named}");
            let Some(record) = record.filter(|record| record.text("updateSeen") != Some(named.as_str()) && !self.updating.contains(&sending)) else { continue };
            let item = self.alert(&id, &record, content.clone(), &AlertOptions { expiration: 24 * 60 * 60, collapse: Some("update".into()), urgent: false });
            // Without a sealed body nothing is sent, so it isn't counted.
            if !truthy(item.body.at("payload").at("b")) {
                continue;
            }
            self.updating.insert(sending.clone());
            told.push(Update { item, device_id: id, token: record.at("token").clone(), version: named.clone(), sending });
        }
        told
    }

    /// The relay answered (or did not) for an alert from [`Push::update_available`]: with a 200 the phone has seen this version.
    pub fn update_sent(&mut self, update: &Update, status: Option<i64>) {
        self.updating.remove(&update.sending);
        if status != Some(200) {
            return;
        }
        if let Some(mut record) = self.host.push(&update.device_id).filter(|now| now.at("token") == &update.token) {
            record.fields_put("updateSeen", update.version.clone());
            self.host.set_push(&update.device_id, Some(record));
        }
    }

    /// Sends an opt-in notification when a new Goal Briefing Letter is written for an owner goal. How many it queued.
    pub fn goal_letter(&mut self, payload: &Value) -> usize {
        if !payload.truthy("goalId") || !payload.truthy("date") {
            return 0;
        }
        let title = line_of(Some(first_truthy(&[payload.get("goalTitle"), payload.get("title")]).unwrap_or(&Value::from("Goal Briefing Letter"))));
        let fallback = Value::from("A new Goal Briefing Letter is ready in Today > Goals.");
        let body = line_of(Some(first_truthy(&[payload.get("nextStep"), payload.get("preview"), payload.get("summary")]).unwrap_or(&fallback)));
        let content = fields(vec![
            ("t", Some(title.into())),
            ("m", Some(body.into())),
            ("k", Some("goal-letter".into())),
            ("g", Some(js::string(payload.at("goalId")).into())),
            ("d", Some(js::string(payload.at("date")).into())),
        ]);
        let collapse = format!("goal-letter:{}:{}", js::string(payload.at("goalId")), js::string(payload.at("date")));
        let mut sends = Vec::new();
        for device in self.host.devices() {
            if device.truthy("memberId") || !self.wants(&device, "goalLetters", payload.get("botId")) {
                continue;
            }
            let id = coerce(device.at("id"));
            if let Some(record) = self.host.push(&id) {
                sends.push(self.alert(
                    &id,
                    &record,
                    content.clone(),
                    &AlertOptions { expiration: 24 * 60 * 60, collapse: Some(collapse.clone()), urgent: false },
                ));
            }
        }
        let count = sends.len();
        self.tell_later(sends);
        count
    }

    /// The one notification a phone's settings send to test its link, or a plain error when notifications are off.
    pub fn test_item(&self, device_id: &str) -> Result<Item> {
        let Some(record) = self.host.push(device_id) else { return Err(Error::new("Turn notifications on first.")) };
        let content = fields(vec![
            ("t", Some("Botkins".into())),
            ("m", Some(format!("Notifications from {} work.", self.host.name()).into())),
            ("k", Some("test".into())),
        ]);
        Ok(self.alert(device_id, &record, content, &AlertOptions { expiration: 60, ..Default::default() }))
    }

    /// What a test send tells the person: nothing when the relay took it, else why not.
    pub fn test_verdict(results: &[Value]) -> Result<()> {
        let first = results.first();
        let status = first.and_then(|result| result.get("status")).and_then(Value::as_i64);
        if status == Some(200) {
            return Ok(());
        }
        let reason = first.and_then(|result| result.get("reason")).and_then(Value::as_str).filter(|reason| !reason.is_empty());
        if status == Some(410) || reason == Some("BadDeviceToken") {
            return Err(Error::new("Apple no longer knows this phone. Turn notifications off and on again."));
        }
        // Apple refused the relay's own key, not this phone: only whoever runs the relay can mend it.
        if let Some(reason) = reason.filter(|reason| {
            matches!(*reason, "TopicDisallowed" | "BadEnvironmentKeyInToken" | "BadEnvironmentKeyIdInToken" | "InvalidProviderToken" | "ExpiredProviderToken")
        }) {
            return Err(Error::new(format!("The relay's Apple push key can't send to Botkins ({reason}). The relay needs a key for this app.")));
        }
        Err(Error::new(match reason {
            Some(reason) => format!("The notification could not be sent ({reason})."),
            None => "The notification could not be sent.".to_owned(),
        }))
    }

    /// What the relay answered for a batch: a phone on the wrong Apple service is moved to the right one, and a token Apple no longer
    /// delivers to is forgotten.
    pub fn settle(&mut self, batch: &[Item], results: &[Value]) {
        for (index, result) in results.iter().enumerate() {
            let Some(item) = batch.get(index) else { continue };
            let token = item.body.text("token").unwrap_or_default();
            // The relay took it on Apple's other service: the phone named the wrong one. Remember the right one.
            if let Some(env) = result.text("env").filter(|env| matches!(*env, "production" | "sandbox"))
                && item.body.text("env") != Some(env)
            {
                self.fix_env(token, env);
            }
            let status = result.get("status").and_then(Value::as_i64);
            if status == Some(410) || (status == Some(400) && result.text("reason") == Some("BadDeviceToken")) {
                self.drop_token(token);
            } else if status != Some(200) {
                let reason = result.text("reason").filter(|reason| !reason.is_empty()).map(|reason| format!(" {reason}")).unwrap_or_default();
                self.say(&format!("push: Apple answered {}{reason}", result.get("status").map_or_else(|| "undefined".to_owned(), js::string)));
            }
        }
    }

    /// The phone that holds `token` is on `env`, whatever it said when it registered.
    fn fix_env(&mut self, token: &str, env: &str) {
        for device in self.host.devices() {
            let id = coerce(device.at("id"));
            let Some(mut record) = self.host.push(&id) else { continue };
            if record.text("env") == Some(env) {
                continue;
            }
            let holds = record.text("token") == Some(token)
                || record.text("start") == Some(token)
                || record.at("activities").as_object().is_some_and(|activities| activities.values().any(|held| held.as_str() == Some(token)));
            if holds {
                record.fields_put("env", env.to_owned());
                self.host.set_push(&id, Some(record));
            }
        }
    }

    /// Apple no longer delivers to this token: forget it wherever it is kept.
    fn drop_token(&mut self, token: &str) {
        for device in self.host.devices() {
            let id = coerce(device.at("id"));
            let Some(mut record) = self.host.push(&id) else { continue };
            if record.text("token") == Some(token) {
                self.host.set_push(&id, None);
            } else if record.text("start") == Some(token) {
                record.fields_drop("start");
                self.host.set_push(&id, Some(record));
            } else if let Some(chat) = record
                .at("activities")
                .as_object()
                .and_then(|activities| activities.iter().find(|(_, held)| held.as_str() == Some(token)).map(|(chat, _)| chat.clone()))
            {
                if let Some(activities) = record.get_mut("activities").and_then(Value::as_object_mut) {
                    activities.shift_remove(&chat);
                }
                self.host.set_push(&id, Some(record));
            }
        }
        self.host.changed();
    }
}

fn is_new_chat(title: &str) -> bool {
    title.eq_ignore_ascii_case("new chat")
}

/// Small changes to a record held as a value.
trait Record {
    fn fields_put(&mut self, name: &str, value: impl Into<Value>);
    fn fields_drop(&mut self, name: &str);
}

impl Record for Value {
    fn fields_put(&mut self, name: &str, value: impl Into<Value>) {
        if let Some(map) = self.as_object_mut() {
            map.insert(name.to_owned(), value.into());
        }
    }

    fn fields_drop(&mut self, name: &str) {
        if let Some(map) = self.as_object_mut() {
            map.shift_remove(name);
        }
    }
}
