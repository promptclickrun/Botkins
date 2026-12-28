//! The computer's own notifications: whether an event becomes one, what it says, and who hears about it first.
//!
//! [`decide`] is pure, so the rules can be read and tested without a desktop. [`Notifier`] connects it to what happens in the workspace and
//! to the notification the host shows. Follows desktop/desktop/notify.mjs.

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};

use bk_base::{Json, Map, Value, js, json, json::truthy, time};
use bk_team::notify_targets::{Context, Routing, resolve_routine_targets};
use bk_team::silent_reply::is_silent;

use crate::push::{allows_bot, is_creator_reviewed_worker_run};
use crate::text::window_line;

/// What a proactive alert's notification offers, where the system shows buttons on one.
pub const ALERT_ACTIONS: [(&str, &str); 2] = [("take", "Take care of it"), ("later", "Not now")];

/// What the person is told by "Send test".
pub const TEST_BODY: &str = "Notifications are on. Replies and routines will appear like this.";

fn minutes(text: &Value) -> f64 {
    let Some(text) = text.as_str() else { return f64::NAN };
    let mut parts = text.split(':').map(|part| js::to_number(&Value::String(part.to_owned())));
    let hours = parts.next().unwrap_or(f64::NAN);
    let minutes = parts.next().unwrap_or(f64::NAN);
    hours * 60.0 + minutes
}

/// Whether the moment falls in the quiet window. The start is inside, the end is not; equal times make an empty window.
pub fn in_quiet_hours(quiet: &Value, now_ms: i64, time_zone: Option<&str>) -> bool {
    if !truthy(quiet.at("enabled")) {
        return false;
    }
    let (from, to) = (minutes(quiet.at("from")), minutes(quiet.at("to")));
    // Equal times are an empty window; times that are not numbers fit nowhere.
    #[allow(clippy::float_cmp)]
    if from == to {
        return false;
    }
    let moment = time::in_zone(now_ms, time_zone);
    let now = f64::from(moment.hour()) * 60.0 + f64::from(moment.minute());
    if from < to { from <= now && now < to } else { now >= from || now < to }
}

/// The first line of a reply that says something, without Markdown markers, cut to `max` units.
pub fn first_line(text: &Value, max: usize) -> String {
    let text = match text {
        Value::Null => String::new(),
        other => js::string(other),
    };
    window_line(&text, max)
}

fn line(text: &Value) -> String {
    first_line(text, 140)
}

/// The title of a mention: who named the person.
pub fn mention_title(by: &Value) -> String {
    let who = by.as_str().map(js::trim).filter(|name| !name.is_empty()).unwrap_or("Someone");
    format!("{who} mentioned you in a chat")
}

fn defaults() -> Map {
    let Value::Object(map) = json!({
        "replies": true,
        "routines": true,
        "requests": true,
        "reminders": true,
        "goalLetters": false,
        "quietHours": {"enabled": false, "from": "22:00", "to": "07:00"},
        "bots": {"mode": "all", "ids": []},
        "mutedBots": [],
    }) else {
        return Map::new();
    };
    map
}

/// What `decide` is told besides the event.
#[derive(Default)]
pub struct Inputs<'a> {
    /// The app's settings.
    pub settings: Option<&'a Value>,
    /// Whether the window is in front.
    pub focused: bool,
    /// Now, in milliseconds.
    pub now_ms: i64,
    /// The zone the quiet hours are read in; the computer's when none is given.
    pub time_zone: Option<&'a str>,
    /// Whether the event is for this computer's owner.
    pub mine: bool,
    /// Where a routine's result goes, when the host already worked it out.
    pub resolved: Option<Routing>,
    /// The app's state, for what only it can tell (a worker whose reviewer speaks for it).
    pub state: Option<&'a Value>,
}

fn copy(out: &mut Map, name: &str, from: &Value, key: &str) {
    if from.has(key) {
        out.insert(name.to_owned(), from.at(key).clone());
    }
}

/// The first of these that is not null (the last one, whatever it is, when none is), or nothing when that is absent.
fn first_set(candidates: &[(&Value, &str)]) -> Option<Value> {
    let (last, rest) = candidates.split_last()?;
    for (holder, key) in rest {
        if !holder.at(key).is_null() {
            return Some(holder.at(key).clone());
        }
    }
    last.0.has(last.1).then(|| last.0.at(last.1).clone())
}

fn word(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

fn note(title: String, body: String) -> Map {
    let mut out = Map::new();
    out.insert("title".into(), Value::String(title));
    out.insert("body".into(), Value::String(body));
    out
}

/// What a click opens for an alert without a chat: `{ kind: "workflow" | "goal" | "todos", id? }`.
fn opens(out: &mut Map, kind: &str, id: &Value) {
    if truthy(id) {
        out.insert("item".into(), json!({"kind": kind, "id": id}));
    }
}

fn or(text: String, otherwise: &str) -> String {
    if text.is_empty() { otherwise.to_owned() } else { text }
}

/// Decides whether an event becomes a notification: `{title, body, chatId?, …}` or nothing.
///
/// The event is `{type: "turn", chat, run, bot, alert?}`, `{type: "request", request, bot}`, `{type: "reminder", reminder, bot}`,
/// `{type: "mention", mention}`, `{type: "joinRequest", request}`, `{type: "workflow.approval"|"workflow.notify", …}` or
/// `{type: "goal.letter", …}`.
pub fn decide(event: &Value, inputs: &Inputs) -> Option<Value> {
    let mut prefs = defaults();
    if let Some(saved) = inputs.settings.map(|settings| settings.at("notifications")).and_then(Value::as_object) {
        for (key, value) in saved {
            prefs.insert(key.clone(), value.clone());
        }
    }
    let mut prefs = Value::Object(prefs);
    let now = inputs.now_ms;
    let zone = inputs.time_zone;
    // A remote host can silence its own events, never override a desktop opt-out.
    let remote = event.at("remoteNotifications");
    if truthy(remote) {
        for category in ["requests", "replies", "routines"] {
            if remote.at(category) == &Value::Bool(false) {
                prefs[category] = Value::Bool(false);
            }
        }
        if in_quiet_hours(remote.at("quietHours"), now, zone) {
            return None;
        }
        if event.text("type") == Some("turn") && !allows_bot(remote, Some(event.at("remoteBotId"))) {
            return None;
        }
    }
    let on_now = |key: &str| truthy(prefs.at(key));
    if in_quiet_hours(prefs.at("quietHours"), now, zone) {
        return None;
    }
    let raw_name = match event.at("bot").at("name") {
        Value::Null => "Botkins".to_owned(),
        name => js::string(name),
    };
    let bot_name = if truthy(event.at("hostName")) { format!("{raw_name} ({})", js::string(event.at("hostName"))) } else { raw_name };
    let focused = inputs.focused;
    let kind = event.text("type").unwrap_or_default();
    match kind {
        "joinRequest" => {
            let request = event.at("request");
            if !on_now("requests") || focused {
                return None;
            }
            let who = if truthy(request.at("person")) { request.get("person") } else { request.get("name") };
            let mut out = note(format!("{} wants to join your team", word(who)), "Review the request in Settings › Team.".into());
            out.insert("settings".into(), "Team:Requests".into());
            Some(Value::Object(out))
        }
        "request" => {
            let request = event.at("request");
            let owners_to_answer = truthy(request.at("ownerOnly")) || matches!(request.text("kind"), Some("permission" | "secure"));
            // A question in a chat the owner is not one of the people of is for those people. A request only the owner can answer still alerts
            // the owner: nobody else can unblock the bot.
            if !inputs.mine && !owners_to_answer {
                return None;
            }
            let member_approval = truthy(request.at("askedBy")) && owners_to_answer;
            if !on_now("requests") || (focused && !member_approval) {
                return None;
            }
            let suffix = if truthy(request.at("group")) {
                " needs your response"
            } else if request.text("kind") == Some("permission") {
                " needs your approval"
            } else {
                " has a question"
            };
            let body = if request.text("kind") == Some("secure") {
                "Open Botkins for secure input.".to_owned()
            } else if crate::cards::private_worker(request) {
                "Open Botkins to respond.".to_owned()
            } else {
                or(line(request.at("title")), "Open Botkins to respond.")
            };
            let mut out = note(format!("{bot_name}{suffix}"), body);
            copy(&mut out, "chatId", request, "chatId");
            if truthy(request.at("id")) {
                out.insert("requestId".into(), request.at("id").clone());
            }
            Some(Value::Object(out))
        }
        "reminder" => {
            // One plain nudge for something left waiting. It is sent once, so the window being in front doesn't hold it back.
            if !inputs.mine || prefs.at("reminders") == &Value::Bool(false) {
                return None;
            }
            let reminder = event.at("reminder");
            let mut out = Map::new();
            copy(&mut out, "title", reminder, "title");
            copy(&mut out, "body", reminder, "body");
            copy(&mut out, "chatId", reminder, "chatId");
            for key in ["requestId", "item"] {
                if truthy(reminder.at(key)) {
                    out.insert(key.into(), reminder.at(key).clone());
                }
            }
            Some(Value::Object(out))
        }
        "mention" => {
            let mention = event.at("mention");
            if !inputs.mine || !on_now("replies") || focused || !truthy(mention.at("chatId")) {
                return None;
            }
            let mut out = note(mention_title(mention.at("by")), or(line(mention.at("preview")), "Open Botkins to see it."));
            out.insert("chatId".into(), mention.at("chatId").clone());
            Some(Value::Object(out))
        }
        "workflow.approval" => {
            if !on_now("requests") {
                return None;
            }
            let name = match event.at("workflow").at("name") {
                Value::Null => "Workflow".to_owned(),
                name => js::string(name),
            };
            let mut out = note(format!("Workflow approval · {name}"), or(line(event.at("message")), "Open Botkins to approve or reject."));
            opens(&mut out, "workflow", event.at("run").at("id"));
            Some(Value::Object(out))
        }
        "workflow.notify" => {
            if prefs.at("routines") == &Value::Bool(false) {
                return None;
            }
            let title =
                [event.at("title"), event.at("workflow").at("name")].into_iter().find(|value| truthy(value)).map_or_else(|| "Workflow".to_owned(), js::string);
            Some(Value::Object(note(title, or(line(event.at("body")), "Workflow notification."))))
        }
        "goal.letter" => {
            if prefs.at("goalLetters") != &Value::Bool(true) {
                return None;
            }
            let bot_id = [event.at("bot").at("id"), event.at("botId")].into_iter().find(|value| !value.is_null()).cloned().unwrap_or(Value::Null);
            if truthy(&bot_id) && !allows_bot(&prefs, Some(&bot_id)) {
                return None;
            }
            let title = if truthy(event.at("title")) { js::string(event.at("title")) } else { "Goal briefing".to_owned() };
            let date = if truthy(event.at("date")) { format!(" · {}", js::string(event.at("date"))) } else { String::new() };
            let preview = if truthy(event.at("preview")) { event.at("preview") } else { event.at("headline") };
            let mut out = note(format!("{title}{date}"), or(line(preview), "A new Goal Briefing Letter is ready."));
            opens(&mut out, "goal", event.at("goalId"));
            Some(Value::Object(out))
        }
        "turn" => turn(event, inputs, &prefs, &bot_name),
        _ => None,
    }
}

fn turn(event: &Value, inputs: &Inputs, prefs: &Value, bot_name: &str) -> Option<Value> {
    let on = |key: &str| truthy(prefs.at(key));
    let (chat, run) = (event.at("chat"), event.at("run"));
    if !truthy(run) || run.at("notify") == &Value::Bool(false) || matches!(run.text("status"), Some("Stopped" | "Working")) || truthy(chat.at("temporary")) {
        return None;
    }
    if let Some(state) = inputs.state.filter(|state| truthy(state))
        && is_creator_reviewed_worker_run(run, chat, state)
    {
        return None;
    }
    let reply = chat.list("messages").iter().rev().find(|message| {
        message.get("runId") == run.get("id") && message.text("role") != Some("user") && !truthy(message.at("interim")) && !is_silent(Some(message.at("text")))
    });
    let reply_text = reply.map_or(&Value::Null, |reply| reply.at("text"));
    let bot_id = [reply.map_or(&Value::Null, |reply| reply.at("botId")), event.at("bot").at("id"), chat.at("botId")]
        .into_iter()
        .find(|value| !value.is_null())
        .cloned()
        .unwrap_or(Value::Null);
    if truthy(&bot_id) && !allows_bot(prefs, Some(&bot_id)) {
        return None;
    }
    let status = run.text("status");
    let failed = status != Some("Completed");
    let routine = !run.at("scheduleId").is_null() || run.text("trigger") == Some("scheduled");
    if status == Some("Completed") && (truthy(run.at("silent")) || (routine && run.at("noOutput") == &Value::Bool(true))) {
        return None;
    }
    let schedule = if run.at("scheduleId").is_null() { None } else { chat.list("schedules").iter().find(|entry| entry.get("id") == run.get("scheduleId")) };
    // A no-output routine is deliberately silent even when its saved notify flag is old or absent.
    if schedule.is_some_and(|schedule| schedule.at("deliver").text("to") == Some("none")) {
        return None;
    }
    // A proactive check goes to the one person it looked out for, never to routine targets; set to deliver quietly, it puts the alert in their
    // chat and says nothing.
    if truthy(run.at("proactive")) && schedule.is_some_and(|schedule| schedule.at("notify") == &Value::Bool(false)) {
        return None;
    }
    let target = if routine && !truthy(run.at("panelId")) && !truthy(run.at("proactive")) {
        Some(inputs.resolved.clone().unwrap_or_else(|| resolve_routine_targets(Some(run), Some(chat), schedule, &Context::default())))
    } else {
        None
    };
    if truthy(run.at("panelId")) {
        // Panel refreshes are frequent and quiet; only a failed scheduled one needs the person.
        if !(inputs.mine && routine && failed && on("routines")) {
            return None;
        }
    } else if routine {
        if !on("routines") {
            return None;
        }
        match &target {
            Some(target) if target.explicit => {
                if target.silent || !target.host.unwrap_or(false) {
                    return None;
                }
            }
            _ if !inputs.mine => return None,
            _ => {}
        }
    } else if !inputs.mine || !on("replies") || inputs.focused {
        return None;
    }
    let chat_id = first_set(&[(run.at("delivery"), "chatId"), (chat, "id"), (run, "chatId")]);
    // A bot that looks out for the person speaks under its own name: the title is the bot's name alone and the text is the alert's first line. A
    // check that failed is in the bot's Proactive log, not a notification.
    if truthy(run.at("proactive")) {
        if failed || !truthy(run.at("delivery")) {
            return None;
        }
        let mut out = note(bot_name.to_owned(), or(line(reply_text), "Has something for you."));
        if let Some(id) = chat_id {
            out.insert("chatId".into(), id);
        }
        if truthy(event.at("alert")) && truthy(chat.at("botId")) {
            let mut alert = Map::new();
            alert.insert("botId".into(), chat.at("botId").clone());
            if let Some(extra) = event.at("alert").as_object() {
                for (key, value) in extra {
                    alert.insert(key.clone(), value.clone());
                }
            }
            out.insert("alert".into(), Value::Object(alert));
        }
        return Some(Value::Object(out));
    }
    let custom = if failed { None } else { target.as_ref().and_then(|target| target.message.clone()).filter(|message| !message.is_empty()) };
    let title = format!(
        "{bot_name} · {}",
        if routine { word(run.get("title")) } else { chat.text("title").filter(|title| !title.is_empty()).unwrap_or("Reply").to_owned() }
    );
    let body = if failed {
        let lead = if status == Some("Needs you") { "Failed: ".to_owned() } else { format!("{}: ", word(run.get("status"))) };
        format!("{lead}{}", or(line(run.at("detail")), "Open the chat for details."))
    } else {
        or(line(&custom.map_or_else(|| reply_text.clone(), Value::String)), "Finished.")
    };
    let mut out = note(title, body);
    if let Some(id) = chat_id {
        out.insert("chatId".into(), id);
    }
    Some(Value::Object(out))
}

/// What the notifier asks of the app around it.
pub trait Desk: Send + Sync {
    /// The app's state, as far as notifications read it: `settings`, `bots`, `tasks`, and the `board` a delivered alert is found in.
    fn state(&self) -> Value;
    /// One bot of it. Most of what is told asks for no more.
    fn bot(&self, id: &Value) -> Option<Value> {
        self.state().list("bots").iter().find(|bot| bot.at("id") == id).cloned()
    }
    /// One item of its `board`.
    fn board_item(&self, id: &Value) -> Option<Value> {
        self.state().list("board").iter().find(|item| item.at("id") == id).cloned()
    }
    /// Whether the window is in front.
    fn focused(&self) -> bool;
    /// Whether the notification is for this computer's owner: a chat's alerts go to its people only.
    fn notifies_owner(&self, _chat_id: &str) -> bool {
        true
    }
    /// Whether the check of a bot may speak to the person at all.
    fn proactive_eligible(&self, _person: &str, _bot_id: &Value) -> bool {
        true
    }
    /// Where a routine's result goes, worked out with the paired devices and the team.
    fn routine_targets(&self, _chat: &Value, _run: &Value) -> Option<Routing> {
        None
    }
    /// The chat as a document, with its messages from the last ones back, or none.
    fn chat(&self, chat_id: &str) -> Option<Value>;
    /// The run as a document, or none.
    fn run(&self, run_id: &str) -> Option<Value>;
    /// Whether the computer can show a notification.
    fn supported(&self) -> bool;
    /// Shows it: `{title, body, silent, actions?, opens?, alert?}`. False when it could not.
    fn show(&self, notification: Value) -> bool;
    /// Now, in milliseconds.
    fn now(&self) -> i64 {
        bk_base::now_ms()
    }
    /// The zone quiet hours are read in; the computer's own when none.
    fn time_zone(&self) -> Option<String> {
        None
    }
    /// A line for the log.
    fn log(&self, _line: &str) {}
}

/// Turns what happens in the workspace into notifications on the computer.
pub struct Notifier<D: Desk> {
    desk: Arc<D>,
    // Runs that already told the owner through an @mention skip the duplicate generic reply alert.
    mentioned: Mutex<(HashSet<String>, VecDeque<String>)>,
}

impl<D: Desk> Notifier<D> {
    /// A notifier for a desk.
    pub fn new(desk: Arc<D>) -> Self {
        Self { desk, mentioned: Mutex::default() }
    }

    fn bot(&self, id: &Value) -> Value {
        self.desk.bot(id).unwrap_or(Value::Null)
    }

    /// A turn ended: `chat` and `run` as documents.
    pub fn turn(&self, chat: Value, run: Value) {
        if let Some(id) = run.text("id") {
            let mut mentioned = self.mentioned.lock().unwrap_or_else(PoisonError::into_inner);
            if mentioned.0.remove(id) {
                mentioned.1.retain(|held| held != id);
                return;
            }
        }
        let mut event = json!({"type": "turn", "chat": chat, "run": run, "bot": self.bot(chat.at("botId"))});
        if truthy(run.at("proactive"))
            && let Some(alert) = self.alert_of(&run)
        {
            event["alert"] = alert;
        }
        self.consider(event);
    }

    /// What a delivered proactive alert carries, read where it was delivered: a chat message or a Feed card.
    fn alert_of(&self, run: &Value) -> Option<Value> {
        let delivery = run.at("delivery");
        let held = if truthy(delivery.at("chatId")) {
            let chat = self.desk.chat(delivery.text("chatId")?)?;
            chat.list("messages").iter().find(|message| message.get("proactiveRunId") == run.get("id")).cloned()
        } else {
            self.desk.board_item(delivery.at("itemId"))
        };
        held.map(|held| held.at("alert").clone()).filter(|alert| !alert.is_null())
    }

    /// A plain reminder is for one person. The computer's own notification is the owner's.
    pub fn reminder(&self, reminder: Value) {
        if reminder.text("person") == Some("owner") {
            let bot = self.bot(reminder.at("botId"));
            self.consider(json!({"type": "reminder", "reminder": reminder, "bot": bot}));
        }
    }

    /// Somebody named the owner in a chat.
    pub fn mention(&self, mention: Value) {
        if mention.text("person") != Some("owner") {
            return;
        }
        if let Some(run) = mention.text("runId").filter(|run| !run.is_empty()) {
            let mut mentioned = self.mentioned.lock().unwrap_or_else(PoisonError::into_inner);
            if mentioned.0.insert(run.to_owned()) {
                mentioned.1.push_back(run.to_owned());
            }
            if mentioned.0.len() > 100
                && let Some(oldest) = mentioned.1.pop_front()
            {
                mentioned.0.remove(&oldest);
            }
        }
        self.consider(json!({"type": "mention", "mention": mention}));
    }

    /// A bot asks the person something.
    pub fn request(&self, request: Value) {
        let bot = self.bot(request.at("botId"));
        self.consider(json!({"type": "request", "request": request, "bot": bot}));
    }

    /// A workflow waits for an approval (`kind` "workflow.approval") or has something to say ("workflow.notify").
    pub fn workflow(&self, kind: &str, payload: &Value) {
        let mut event = json!({"type": kind});
        if let Some(fields) = payload.as_object() {
            for (key, value) in fields {
                event[key.as_str()] = value.clone();
            }
        }
        self.consider(event);
    }

    /// A new Goal Briefing Letter.
    pub fn goal_letter(&self, payload: &Value) {
        let mut event = json!({"type": "goal.letter"});
        if let Some(fields) = payload.as_object() {
            for (key, value) in fields {
                event[key.as_str()] = value.clone();
            }
        }
        event["bot"] = self.bot(payload.at("botId"));
        self.consider(event);
    }

    /// Someone asks to join the team.
    pub fn join_request(&self, request: Value) {
        self.consider(json!({"type": "joinRequest", "request": request}));
    }

    /// Decides on one event and shows what comes of it.
    pub fn consider(&self, event: Value) {
        let from_remote = event.text("hostId").is_some_and(|host| !host.is_empty() && host != "local");
        let run = event.at("run");
        if !from_remote && truthy(run.at("proactive")) {
            let chat = event.at("chat");
            let person = chat.text("createdBy").unwrap_or("owner");
            if !truthy(chat) || !self.desk.proactive_eligible(person, chat.at("botId")) || person != "owner" {
                return;
            }
        }
        // A chat's alerts go to its people only: the computer's own are for its owner.
        let chat_id = match event.text("type") {
            Some("turn") => [event.at("chat").at("id"), run.at("chatId")].into_iter().find(|value| !value.is_null()),
            Some("reminder") => None,
            Some("mention") => Some(event.at("mention").at("chatId")),
            _ => Some(event.at("request").at("chatId")),
        };
        let mine = from_remote || chat_id.is_none_or(|id| !truthy(id)) || chat_id.and_then(Value::as_str).is_none_or(|id| self.desk.notifies_owner(id));
        let resolved = (!from_remote && event.text("type") == Some("turn")).then(|| self.desk.routine_targets(event.at("chat"), run)).flatten();
        let state = self.desk.state();
        let zone = self.desk.time_zone();
        let inputs = Inputs {
            settings: Some(state.at("settings")),
            focused: self.desk.focused(),
            now_ms: self.desk.now(),
            time_zone: zone.as_deref(),
            mine,
            resolved,
            state: (!from_remote).then_some(&state),
        };
        if let Some(note) = decide(&event, &inputs) {
            self.show(&note);
        }
    }

    /// Shows a notification: with its buttons where an alert offers something and the host can act on a choice.
    pub fn show(&self, note: &Value) -> bool {
        if !self.desk.supported() {
            return false;
        }
        let offers = truthy(note.at("alert").at("offer"));
        let mut out = Map::new();
        // A field the event did not have is not there, as it is not on the notification the person sees.
        for key in ["title", "body"] {
            if note.has(key) {
                out.insert(key.to_owned(), note.at(key).clone());
            }
        }
        out.insert("silent".into(), Value::Bool(false));
        if offers {
            out.insert(
                "actions".into(),
                Value::Array(ALERT_ACTIONS.iter().map(|(action, text)| json!({"type": "button", "action": action, "text": text})).collect()),
            );
        }
        let mut opens = Map::new();
        for key in ["chatId", "requestId", "settings", "item"] {
            if truthy(note.at(key)) {
                opens.insert(key.to_owned(), note.at(key).clone());
            }
        }
        if !opens.is_empty() {
            out.insert("opens".into(), Value::Object(opens));
        }
        if truthy(note.at("alert")) {
            out.insert("alert".into(), note.at("alert").clone());
        }
        self.desk.show(Value::Object(out))
    }

    /// Settings → Notifications → Send test. Ignores toggles and quiet hours so the person can see one.
    pub fn test(&self) -> bk_base::Result<()> {
        if !self.desk.supported() {
            return Err(bk_base::Error::new("Notifications aren't supported on this computer."));
        }
        self.show(&json!({"title": "Botkins", "body": TEST_BODY}));
        Ok(())
    }
}
