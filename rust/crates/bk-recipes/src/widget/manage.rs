//! The `manage_widget` tool: what the widget editor does, when the person asks a bot for it. It lists
//! the saved widgets, saves a draft, changes a widget, updates it now or removes it. Every change goes
//! through [`HomeWidgets::save`], so the rules, the limits and the routine are the editor's. It is
//! offered where a bot may design a widget, and nowhere else.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, refuse};
use bk_core::{Answer, OWNER, Tool, Use, Workspace};
use bk_routines::routines::Routines;
use bk_state::State;
use bk_talk::time_location::{local_time_text, resolve_time_zone};
use serde_json::json;

use crate::widget::{
    given,
    home::{HomeWidgets, private},
    render::Mode,
};

const ACTIONS: [&str; 5] = ["list", "save", "update", "refresh", "remove"];
const SIZES: [&str; 5] = ["small", "medium", "large", "extraLarge", "tall"];
/// How often a widget updates: the word a bot uses, and the editor's minutes.
const UPDATES: [(&str, i64); 6] = [("off", 0), ("30m", 30), ("hourly", 60), ("3h", 180), ("6h", 360), ("daily", 1440)];
/// The settings a bot can change.
const SETTINGS: [&str; 3] = ["title", "size", "updates"];

const DESCRIPTION: &str = "List, save, update, refresh or remove your Home Screen widgets, when the person asks. \
Never save a widget, turn on its updates or remove it on your own. \
save: the draft shown last in this chat, or the one with id. update: change title, size or updates; what you leave out stays. \
refresh: run one update now. remove: forget the widget and stop its updates. \
Updates need a widget drawn with source, readTool and refresh. They use this bot's model allowance. \
Adding a saved widget to the Home Screen is the person's own step on their phone.";

fn parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": { "type": "string", "enum": ACTIONS },
            "id": { "type": "string", "description": "The widget's id, from list or save. Leave it out of save for the draft shown last." },
            "title": { "type": "string", "description": "For save and update: up to 60 characters." },
            "size": { "type": "string", "enum": SIZES, "description": "For save and update: the size the preview shows." },
            "updates": { "type": "string", "enum": UPDATES.map(|(word, _)| word), "description": "For save and update: how often it updates." },
        },
        "required": ["action"],
        "additionalProperties": false,
    })
}

/// The size a person chose: the iPad sizes are kept beside one that older apps know.
fn size(widget: &Value) -> &Value {
    [widget.at("tabletSize"), widget.at("size")].into_iter().find(|size| !size.is_null()).unwrap_or(&Value::Null)
}

/// What the editor would send for this widget: its settings as they are, with the ones a bot gave.
fn request(widget: &Value, args: &Map) -> Result<Value> {
    let every = match given(args, "updates") {
        None => widget.at("everyMinutes").clone(),
        Some(word) => match UPDATES.iter().find(|(known, _)| word.as_str() == Some(known)) {
            Some((_, minutes)) => json!(minutes),
            None => refuse!("Choose updates: {}.", UPDATES.map(|(word, _)| word).join(", ")),
        },
    };
    let mut request = json!({ "title": given(args, "title").unwrap_or(widget.at("title")), "size": given(args, "size").unwrap_or(size(widget)) });
    for key in ["style", "showNotes", "showJoin", "revision"] {
        request.put(key, widget.at(key).clone());
    }
    request.put("everyMinutes", every);
    Ok(request)
}

/// The widget that `save` means: the one with this id, or the one shown last in the chat.
fn draft(state: &State, chat: &str, id: Option<&str>) -> Result<Value> {
    // The state lists the newest run first; a run lists its newest card last.
    let cards = state.runs().iter().filter(|run| run.chat_id == chat).flat_map(|run| run.extra.list("cards").iter().rev());
    let mut widgets = cards.map(|card| card.at("widget")).filter(|widget| widget.text("chatId") == Some(chat));
    let Some(widget) = widgets.find(|widget| id.is_none_or(|id| widget.text("id") == Some(id))) else {
        refuse!("There is no such widget draft in this chat. Show one with render_widget first.");
    };
    if widget.truthy("revision") {
        refuse!("“{}” is saved already. To change it, use update with id {}.", js::string(widget.at("title")), js::string(widget.at("id")));
    }
    Ok(widget.clone())
}

impl HomeWidgets {
    pub(super) fn manage_tool(self: Arc<Self>) -> Tool {
        Tool::new("manage_widget", DESCRIPTION, parameters(), move |used| {
            let this = self.clone();
            async move { this.manage(&used).map(Answer::Json) }
        })
        .family("panels")
    }

    /// A saved widget of a private chat that this bot has with the owner.
    fn own<'a>(&self, ws: &Workspace, state: &'a State, bot: &str, id: &str) -> Option<&'a Value> {
        let widget = self.widget(state, id)?;
        let chat = state.chat(widget.text("chatId")?)?;
        (chat.bot_id == bot && private(&ws.people(state), chat)).then_some(widget)
    }

    /// The time zone of the person in this chat, as their routines have it.
    fn person_zone(&self, state: &State, chat: &str) -> String {
        let said = state.chat(chat).and_then(|chat| {
            let theirs = chat.messages.iter().rev().filter(|message| message.role == "user");
            theirs.filter_map(|message| message.extra.text("tz")).find(|zone| !js::trim(zone).is_empty())
        });
        let host = self.zone.clone().unwrap_or_else(bk_base::time::local_zone);
        resolve_time_zone(&said.map_or(Value::Null, Value::from), state.settings(), Some(&host)).zone
    }

    /// The routine that updates a widget: its chat and its entry.
    fn routine_of(state: &State, bot: &str, id: &str) -> Option<(String, Value)> {
        Routines::list(state, Some(bot)).into_iter().find(|(_, entry)| entry.text("widgetId") == Some(id))
    }

    /// A saved widget as a bot reads it: never its layout, its data or how it is refreshed.
    fn row(&self, state: &State, bot: &str, zone: &str, widget: &Value) -> Value {
        let every = widget.number("everyMinutes").unwrap_or_default() as i64;
        let updated = widget.number("updatedAt").unwrap_or_default() as i64;
        let time = |ms: i64| local_time_text(zone, ms);
        let mut row = json!({ "id": widget.at("id"), "title": widget.at("title"), "size": size(widget) });
        if widget.truthy("source") {
            row.put("source", widget.at("source").clone());
        }
        row.put("updates", UPDATES.iter().find(|(_, minutes)| *minutes == every).map_or("off", |(word, _)| word));
        if every > 0
            && let Some((_, entry)) = Self::routine_of(state, bot, widget.text("id").unwrap_or_default())
            && let Some(next) = entry.number("nextAt").filter(|_| entry.truthy("enabled"))
        {
            row.put("nextRun", time(next as i64));
        }
        row.put("lastUpdate", time(updated).filter(|_| updated > 0));
        // The apps' own rule (`widgetStale`): the host said so, or an update is two periods late.
        row.put("outOfDate", widget.truthy("stale") || updated <= 0 || (every > 0 && (self.now)() >= updated + 120_000 * every));
        row
    }

    fn manage(self: &Arc<Self>, used: &Use) -> Result<Value> {
        let (ws, turn) = (&used.ws, &used.turn);
        Self::require_active(ws, turn)?;
        // The chat may have been shared since the tool was offered.
        if !matches!(self.mode(ws, turn), Some(Mode::Design)) {
            refuse!("Manage widgets in the owner's own private chat.");
        }
        let args = used.args.as_object().cloned().unwrap_or_default();
        let action = used.args.text("action").unwrap_or_default();
        let id = used.args.text("id").filter(|id| !id.is_empty());
        let bot = turn.speaking();
        let changes = SETTINGS.iter().any(|key| given(&args, key).is_some());
        if changes && !matches!(action, "save" | "update") {
            refuse!("Give title, size and updates only with save or update.");
        }
        // The widget an action is about, as it is now: the bot never has to know its revision.
        let saved = || -> Result<Value> {
            let Some(id) = id else { refuse!("Give the widget's id from list.") };
            let state = ws.read();
            self.own(ws, &state, &bot, id).cloned().ok_or_else(|| Error::new("You have no saved widget with this id. Use list to see yours."))
        };
        let write = |widget: &Value, request: &Value| -> Result<Value> {
            self.save(ws, widget.text("chatId").unwrap_or_default(), widget.text("id").unwrap_or_default(), request, OWNER)
        };
        let settled = |widget: &Value| -> Value {
            let state = ws.read();
            let now = self.widget(&state, widget.text("id").unwrap_or_default()).unwrap_or(widget);
            self.row(&state, &bot, &self.person_zone(&state, &turn.chat_id), now)
        };
        match action {
            "list" => {
                let state = ws.read();
                let zone = self.person_zone(&state, &turn.chat_id);
                let ids = self.saved(&state);
                let mine = ids.iter().filter_map(|(id, _)| self.own(ws, &state, &bot, id));
                Ok(json!({ "widgets": mine.map(|widget| self.row(&state, &bot, &zone, widget)).collect::<Vec<_>>() }))
            }
            "save" => {
                let widget = draft(&ws.read(), &turn.chat_id, id)?;
                write(&widget, &request(&widget, &args)?)?;
                Ok(json!({ "saved": settled(&widget), "next": "The person adds it to the Home Screen on their phone. home-screen-widget has the steps." }))
            }
            "update" => {
                if !changes {
                    refuse!("Give the title, size or updates to change.");
                }
                let widget = saved()?;
                write(&widget, &request(&widget, &args)?)?;
                Ok(json!({ "updated": settled(&widget) }))
            }
            "refresh" => {
                let widget = saved()?;
                let title = js::string(widget.at("title"));
                let routine = Self::routine_of(&ws.read(), &bot, widget.text("id").unwrap_or_default());
                let Some((chat, _)) = routine.filter(|_| widget.truthy("everyMinutes")) else {
                    refuse!("Updates are off for “{title}”, so there is nothing to run. Turn them on first if the person wants that.");
                };
                let routines = self.attached().ok_or_else(|| Error::new("Widgets are not ready yet."))?;
                routines.run_now(ws, &chat)?;
                Ok(json!({ "started": title, "next": "The update runs by itself. list shows a new lastUpdate when it is done." }))
            }
            "remove" => {
                let widget = saved()?;
                let done = write(&widget, &json!({ "remove": true, "revision": widget.at("revision") }))?;
                Ok(json!({ "removed": done.at("title"), "next": "A copy on the Home Screen stays until the person removes it there." }))
            }
            _ => refuse!("Choose an action: {}.", ACTIONS.join(", ")),
        }
    }
}
