//! Chats and runs as a device is sent them: rows for lists, a page of a chat, the run it works on.
//!
//! What a device never needs to know stays here: paths on the computer, what a session would be
//! resumed with, where a message was written.
//!
//! Follows desktop/desktop/link/parts.mjs.

use std::collections::HashMap;

use bk_base::{Json, JsonMut, Map, Value, js, json};
use bk_core::{Workspace, rules};
use bk_engine::{TurnEngine, is_shown};
use bk_state::{Chat, Doc, Message, Run, State};
use bk_talk::{
    activity::without_reactions,
    activity_model::format_feed_work,
    time_location::{is_location_tool_name, redact_location_step_input, redact_location_step_output},
};
use bk_team::work::{sanitize_message_for_member, without_widget_cards};

const PREVIEW: usize = 160;
const STEP_TEXT: usize = 4000;
pub const CHAT_PAGE: usize = 60;
/// How many runs the list of them holds.
pub const RUN_LIST: usize = 80;

fn clip(text: &str, most: usize) -> String {
    if js::len(text) > most { format!("{}…", js::head(text, most)) } else { text.to_owned() }
}

fn number(value: Option<f64>) -> Option<Value> {
    value.filter(|number| number.is_finite()).map(bk_base::json::number)
}

/// A job's facts: never a path on the computer.
fn job(job: &Value) -> Value {
    let mut shown = Map::new();
    shown.set("where", Some(job.at("where").clone()).filter(|value| !value.is_null()));
    shown.set("state", Some(job.at("state").clone()).filter(|value| !value.is_null()));
    for key in ["branch", "base"] {
        shown.set(key, job.filled(key));
    }
    shown.set("baseSha", job.filled("baseSha").map(|sha| js::head(sha, 7)));
    shown.set("setup", Some(job.at("setup").clone()).filter(bk_base::json::truthy));
    shown.set("setupError", job.filled("setupError").map(|error| clip(error, 600)));
    shown.set("mergedSha", job.filled("mergedSha"));
    shown.set("carryFailed", job.truthy("carryFailed").then_some(true));
    shown.set("createdAt", Some(job.at("createdAt").clone()).filter(|value| !value.is_null()));
    Value::Object(shown)
}

/// Whether a list shows this message as the last of its chat.
fn is_last_word(message: &Message) -> bool {
    !bk_talk::silent_reply::is_silent_message(message) && !message.extra.truthy("receipt") && !message.extra.truthy("answer")
}

/// The bounded list preview shared with the local window.
pub fn last_word(message: &Message) -> Value {
    let mut last = json!({"role": message.role, "text": clip(js::trim(message.words()), PREVIEW)});
    last.set("time", message.time.filter(|time| *time != 0));
    last.set("botId", message.bot_id.as_deref().filter(|id| !id.is_empty()));
    for key in ["from", "author"] {
        last.set(key, Some(message.extra.at(key).clone()).filter(bk_base::json::truthy));
    }
    let handoff = message.extra.at("handoffFrom");
    if handoff.text("via") == Some("thread") {
        last.put("handoffFrom", json!({"kind": "bot", "via": "thread", "name": handoff.at("name"), "botId": handoff.at("botId")}));
    }
    if message.interim == Some(true) {
        last.put("interim", true);
        last.set("runId", message.run_id.as_deref());
    }
    last
}

/// A chat without its messages: what lists and headers need. `shown` is the chat as the apps have
/// it, `waits` the rows of what waits in it.
pub fn chat_summary(chat: &Chat, shown: &Map, waits: Vec<Value>) -> Value {
    let mut row = Map::new();
    row.put("id", chat.id.clone());
    row.put("botId", chat.bot_id.clone());
    let keep = |row: &mut Map, key: &str| row.set(key, Some(shown.at(key).clone()).filter(bk_base::json::truthy));
    keep(&mut row, "botIds");
    if shown.truthy("topicChannel") {
        row.put("topicChannel", json!({"purpose": shown.at("topicChannel").at("purpose")}));
    }
    if shown.truthy("projectChat") {
        row.put("projectChat", true);
        keep(&mut row, "lastAgent");
    }
    row.set("hostDispatch", shown.truthy("hostDispatch").then_some(true));
    keep(&mut row, "externalTaskRequestId");
    keep(&mut row, "createdBy");
    row.set("title", chat.title.clone());
    row.put("time", chat.time);
    row.set("createdAt", chat.created_at);
    row.set("completedAt", number(shown.number("completedAt")));
    for (key, on) in [("pinned", chat.pinned), ("archived", chat.archived)] {
        row.set(key, (on == Some(true)).then_some(true));
    }
    // How far the person has seen the chat's updates ("chat-updates-v1").
    row.set("updatesSeenAt", number(shown.number("updatesSeenAt")));
    let unread = rules::is_unread(chat);
    row.set("unread", unread.then_some(true));
    row.set("unreadFor", (unread && rules::is_routine_chat(chat)).then_some("interrupted"));
    for key in ["projectId", "folder", "mode"] {
        keep(&mut row, key);
    }
    row.set("canGoal", shown.truthy("canGoal").then_some(true));
    keep(&mut row, "chatGoal");
    let plan = shown.at("acceptedPlan");
    if bk_base::json::truthy(plan) {
        let mut accepted = Map::new();
        for key in ["surfaceId", "revision", "status"] {
            accepted.set(key, Some(plan.at(key).clone()).filter(|value| !value.is_null()));
        }
        row.put("acceptedPlan", Value::Object(accepted));
    }
    if shown.truthy("job") {
        row.put("job", job(shown.at("job")));
    }
    // Who started a project thread: the person, or the project's coordinator.
    if shown.at("thread").truthy("by") {
        row.put("thread", json!({"by": if shown.at("thread").text("by") == Some("coordinator") { "coordinator" } else { "person" }}));
    }
    keep(&mut row, "panelId");
    let panes = shown.at("pane").list("panels").len();
    row.set("panes", (panes > 0).then_some(panes));
    keep(&mut row, "fastMode");
    keep(&mut row, "model");
    row.set("modelKept", shown.truthy("modelKept").then_some(true));
    if chat.is_main() {
        row.put("main", true);
        for key in ["activeFork", "forks"] {
            row.set(key, Some(shown.at(key).clone()).filter(|value| !value.is_null()));
        }
        row.put("canvasClear", shown.at("canvasClear").clone());
    }
    keep(&mut row, "forkedFrom");
    keep(&mut row, "context");
    row.set("schedules", chat.schedules.clone().filter(|schedules| !schedules.is_empty()));
    row.put("count", chat.messages.len());
    row.set("inboxActions", (!waits.is_empty()).then_some(waits));
    row.set("last", chat.messages.iter().rev().find(|message| is_last_word(message)).map(last_word));
    Value::Object(row)
}

/// A run's usage: only money that was really charged stays, and the rows of its requests stay here.
fn usage(run: &Value) -> Option<Value> {
    let used = run.at("usage");
    let mut shown = used.as_object()?.clone();
    shown.shift_remove("requests");
    shown.shift_remove("reportedCost");
    let model = run.at("model");
    let copilot = model.text("provider") == Some("copilot") || model.text("harness") == Some("copilot");
    let (cost, credits) = (used.number("cost").is_some(), used.number("aiCredits").is_some());
    // A legacy multiplier of Copilot's is no money. A plan or a local model charges nothing for a
    // turn. Before the kinds of billing were kept, a plan's turn could carry credits that were never
    // charged: only Copilot's own models have them.
    let multiplier = copilot && cost && !credits;
    let other_plan = !used.truthy("billing") && credits && model.filled("provider").is_some_and(|provider| provider != "copilot");
    let unbilled = matches!(used.text("billing"), Some("plan" | "local")) || other_plan;
    if multiplier || unbilled {
        shown.shift_remove("cost");
    }
    if unbilled {
        shown.shift_remove("aiCredits");
    }
    Some(Value::Object(shown))
}

/// A run as the list of runs has it.
pub fn run_summary(run: &Run) -> Value {
    let work = format_feed_work(&without_reactions(run));
    let mut row = Map::new();
    row.put("id", run.id.clone());
    row.put("chatId", run.chat_id.clone());
    row.set("forkId", run.extra.filled("forkId"));
    row.set("title", run.title.clone());
    row.put("time", run.time);
    row.put("status", run.status.clone());
    row.set("detail", run.detail.as_deref().filter(|detail| !detail.is_empty()).map(|detail| clip(detail, 400)));
    row.set("trigger", Some(run.extra.at("trigger").clone()).filter(bk_base::json::truthy));
    row.set("finished", run.finished.filter(|time| *time != 0));
    row.set("firstTokenMs", number(run.first_token_ms.filter(|ms| *ms >= 0.0)));
    row.set("summary", Some(work.summary).filter(|summary| !summary.is_empty()));
    row.set("stepKinds", Some(work.kinds).filter(|kinds| !kinds.is_empty()));
    row.set("stepCount", number(Some(work.step_count).filter(|count| *count > 0.0)));
    row.set("failedCount", number(Some(work.failed_count).filter(|count| *count > 0.0)));
    row.set("panelId", run.panel_id.as_deref().filter(|id| !id.is_empty()));
    row.set("scheduleId", Some(run.extra.at("scheduleId").clone()).filter(|id| !id.is_null()));
    row.set("notifyTargets", Some(run.extra.at("notifyTargets").clone()).filter(bk_base::json::truthy));
    let paid = json!({"usage": run.usage, "model": run.model});
    row.set("usage", usage(&paid));
    Value::Object(row)
}

/// A step as a chat shows it: long text cut, and a place never told.
fn step(step: &Value) -> Value {
    let name = step.text("name").unwrap_or_default();
    if bk_linkextras::is_home_tool(name) {
        return bk_linkextras::home_receipt(step);
    }
    let mut shown = step.clone();
    if is_location_tool_name(name) {
        let hint = if step.text("status") == Some("Failed") { "error" } else { "ok" };
        let filled = |text: Value| Some(text).filter(bk_base::json::truthy);
        for (key, text) in
            [("input", redact_location_step_input(name, step.get("input"))), ("output", redact_location_step_output(name, step.get("output"), hint))]
        {
            shown.drop_field(key);
            shown.set(key, filled(text));
        }
        return shown;
    }
    if step.text("input").is_some_and(|input| js::len(input) > STEP_TEXT) && bk_linkextras::is_background_step(step) {
        shown.put("background", true);
    }
    for key in ["input", "output"] {
        if let Some(text) = step.filled(key).filter(|text| js::len(text) > STEP_TEXT) {
            shown.put(key, clip(text, STEP_TEXT));
        }
    }
    shown
}

/// A run as a chat shows it. A helper's own conversation is read when somebody opens the helper.
pub fn run_detail(run: &Value) -> Value {
    let mut shown = run.clone();
    if run.list("agents").iter().any(|agent| ["spec", "messages", "queued"].iter().any(|key| agent.truthy(key))) {
        for agent in shown.list_mut("agents") {
            for key in ["spec", "messages", "queued", "held"] {
                agent.drop_field(key);
            }
        }
    }
    if run.at("connects").is_array() {
        shown.put("connects", run.list("connects").iter().map(rules::connect_part).collect::<Vec<_>>());
    }
    if run.truthy("usage") {
        shown.set("usage", usage(run));
    }
    if run.at("steps").is_array() {
        shown.put("steps", run.list("steps").iter().map(step).collect::<Vec<_>>());
    }
    if run.truthy("teamwork") {
        for ask in shown.list_mut("teamwork").iter_mut().filter(|ask| ask.at("steps").is_array()) {
            let steps: Vec<Value> = ask.list("steps").iter().map(step).collect();
            ask.put("steps", steps);
        }
    }
    shown
}

fn message(message: &Message, for_member: bool) -> Value {
    let mut shown = Doc::to_map(message);
    for key in ["context", "location", "reactionCursors"] {
        shown.shift_remove(key);
    }
    let shown = Value::Object(shown);
    guest_authored(if for_member { sanitize_message_for_member(&shown) } else { shown })
}

/// A guest's message names its writer the way another person's does (`guestAuthored`). A message with no
/// author is the owner's, so a phone from before guests would show it as the owner's own.
fn guest_authored(mut message: Value) -> Value {
    let from = message.at("from");
    if from.text("kind") != Some("guest") {
        return message;
    }
    let said = |key| from.text(key).unwrap_or_default();
    let author = json!({"memberId": format!("guest:{}", said("id")), "name": format!("{} (guest)", said("name"))});
    if let Some(fields) = message.as_object_mut() {
        fields.insert("author".into(), author);
    }
    message
}

/// What a device looks at in a chat.
///
/// A turn can have thousands of steps with long texts, and to show it all of them are read and
/// copied. So the state is only held to pick the turns: they share their steps with it, and are
/// made into what a device is sent when it is free again ([`Page::made`], [`made_run`]).
pub struct Looks<'a> {
    pub ws: &'a Workspace,
    pub state: &'a State,
}

/// A page of a chat whose runs are still to be made.
pub struct Page {
    page: Map,
    runs: Vec<PageRun>,
    for_member: bool,
}

enum PageRun {
    /// As it was on the page before.
    Same(Value),
    New(Box<Run>),
}

impl Page {
    /// The whole page. The state must not be held.
    pub fn made(self, engine: &TurnEngine, ws: &Workspace) -> Value {
        let Self { mut page, runs, for_member } = self;
        let runs = runs.into_iter().map(|run| match run {
            PageRun::Same(run) => run,
            PageRun::New(run) => {
                let shown = engine.run_shown(ws, &run);
                run_detail(&if for_member { without_widget_cards(&shown) } else { shown })
            }
        });
        page.put("runs", runs.collect::<Vec<_>>());
        Value::Object(page)
    }
}

/// The run [`Looks::run`] gave, as a device is sent it. The state must not be held.
pub fn made_run(engine: &TurnEngine, ws: &Workspace, run: &Run) -> Value {
    run_detail(&engine.run_shown(ws, run))
}

impl Looks<'_> {
    /// The runs of a chat that are shown, newest first.
    fn runs(&self, chat: &str) -> impl Iterator<Item = &Run> {
        self.state.runs().iter().filter(move |run| run.chat_id == chat && is_shown(self.ws, run))
    }

    /// A page of a chat's messages, with the finished runs they point to. `before` is the place of
    /// the first message that is there already. Nothing when there is no such chat. The runs in
    /// `same` are taken as they are: they were made before, and didn't change since.
    pub fn page(&self, id: &str, before: Option<usize>, limit: usize, for_member: bool, mut same: HashMap<String, Value>) -> Option<Page> {
        let chat = self.state.chat(id)?;
        let total = chat.messages.len();
        let end = before.unwrap_or(total).min(total);
        let from = end.saturating_sub(limit);
        let messages: Vec<Value> = chat.messages.range(from, end).map(|each| message(each, for_member)).collect();
        let mut page = Map::new();
        page.put("id", id);
        if chat.is_main() {
            page.set("activeFork", Some(chat.extra.at("activeFork").clone()).filter(|fork| !fork.is_null()));
        }
        page.put("from", from);
        page.put("total", total);
        // Goes up when a message was taken out: pages that are held by their places are stale then.
        page.set("layout", number(chat.extra.number("layout")));
        let named: Vec<&str> = messages.iter().filter_map(|message| message.filled("runId")).collect();
        let runs = self
            .runs(id)
            .filter(|run| !run.is_working() && named.contains(&&*run.id))
            .map(|run| same.remove(&run.id).map_or_else(|| PageRun::New(Box::new(run.clone())), PageRun::Same))
            .collect();
        page.put("messages", messages);
        // Its place: they are put there when they are made.
        page.put("runs", Value::Null);
        // Older group chats kept their list of steps on the run alone.
        let group = chat.bot_ids.as_ref().is_some_and(|bots| bots.len() > 1);
        let of_run = || self.runs(id).find(|run| run.extra.truthy("todos")).map(|run| run.extra.at("todos").clone()).filter(|_| group);
        let todos = Some(chat.extra.at("todos").clone()).filter(|todos| !todos.is_null()).or_else(of_run);
        page.set("todos", todos.filter(bk_base::json::truthy));
        page.set("pane", Some(chat.extra.at("pane").clone()).filter(|pane| pane.is_object() || pane.is_array()));
        Some(Page { page, runs, for_member })
    }

    /// The run a chat works on, or its latest one when that has no reply (a failure). Nothing when
    /// there is none.
    pub fn run(&self, id: &str) -> Option<Run> {
        let chat = self.state.chat(id)?;
        let fork = chat.extra.text("activeFork");
        let mut runs = self.runs(id).filter(|run| !chat.is_main() || run.extra.text("forkId") == fork).peekable();
        let newest = runs.peek().copied();
        let working = runs.find(|run| run.is_working());
        // Text that a bot wrote on the way is no reply.
        let answered = |run: &Run| {
            let reply = |message: &Message| message.role != "user" && message.interim != Some(true) && message.run_id.as_deref() == Some(&run.id);
            chat.messages.since(rules::place_since(chat, run.time)).any(reply)
        };
        working.or_else(|| newest.filter(|run| !answered(run))).cloned()
    }
}

/// Texts by chat, as a device that is sent no text is told of them: whether there is any.
pub fn quiet_live(live: &Value) -> Value {
    let mut quiet = live.clone();
    for key in ["streams", "thinking"] {
        let flags: Map = live.at(key).as_object().into_iter().flatten().map(|(id, text)| (id.clone(), Value::Bool(bk_base::json::truthy(text)))).collect();
        quiet.put(key, Value::Object(flags));
    }
    quiet
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_guests_message_is_never_shown_as_the_owners() {
        let guest = json!({"role": "user", "text": "Hi", "from": {"kind": "guest", "id": "g1", "linkId": "l", "name": "Maya"}});
        assert_eq!(guest_authored(guest).at("author"), &json!({"memberId": "guest:g1", "name": "Maya (guest)"}));
        let bot = json!({"role": "user", "text": "Hi", "from": {"kind": "bot", "botId": "b", "name": "Pip"}});
        assert_eq!(guest_authored(bot.clone()), bot);
    }
}
