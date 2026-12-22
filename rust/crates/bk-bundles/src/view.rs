//! What a move reads of the workspace while it holds the state: the bot's memory, profile files, chats, panels, plugins and
//! project folders, as `node-convert.mjs` reads them from `ws`.

use std::path::Path;

use bk_base::{Json, Map, Value, js, json};
use bk_core::Workspace;
use bk_memory::{
    ground::Alone,
    live::{Effects, Live},
    memory::Memory,
    profile_files::{PROFILE_FILES, read_profile},
};
use bk_plugins::feature::PluginFeature;
use bk_state::{Chat, Docs, Message, State};

use crate::{hooks::Hooks, skills::Switches};

/// The workspace with the state it holds for the moment, and what is around it.
pub struct View<'a> {
    pub ws: &'a Workspace,
    pub state: &'a State,
    pub hooks: &'a dyn Hooks,
}

impl<'a> View<'a> {
    pub fn new(ws: &'a Workspace, state: &'a State, hooks: &'a dyn Hooks) -> Self {
        Self { ws, state, hooks }
    }

    pub fn dir(&self) -> &Path {
        self.ws.dir()
    }

    /// The memory file of a bot, read as the app reads it (and made whole from older kinds when it is not yet).
    pub fn memory(&self, bot: &str) -> String {
        let live = Live::new(self.ws, self.state);
        let effects = Effects::new(&Alone);
        Memory::new(&live, &effects).read(bot).unwrap_or_default()
    }

    /// The profile files a bot has with text in them, by file name.
    pub fn profile_map(&self, bot: &str) -> Map {
        let live = Live::new(self.ws, self.state);
        let mut out = Map::new();
        for file in PROFILE_FILES {
            if let Ok(text) = read_profile(&live, bot, file)
                && !text.is_empty()
            {
                out.insert(file.to_owned(), Value::String(text));
            }
        }
        out
    }

    /// The chats a bot owns: its own, not the groups it is in.
    pub fn owned_chats(&self, bot: &str) -> Vec<&'a Chat> {
        self.state.chats().iter().filter(|chat| chat.bot_id == bot && !bk_core::rules::is_group(chat)).collect()
    }

    pub fn bot_panels(&self, bot: &str) -> Vec<Value> {
        self.state.docs(Docs::Panels).iter().filter(|panel| panel.text("botId") == Some(bot)).cloned().collect()
    }

    /// The frame records that belong to the bot, its panels or its chats.
    pub fn frame_entries(&self, bot: &str, panels: &[Value], chats: &[&Chat]) -> Vec<Value> {
        bk_cards::frames::Frames::all(self.state)
            .iter()
            .filter(|entry| {
                let owner = entry.text("owner").unwrap_or_default();
                entry.text("botId") == Some(bot)
                    || panels.iter().any(|panel| owner == format!("panel:{}", js::string(panel.at("id"))))
                    || chats.iter().any(|chat| owner == format!("chat:{}", chat.id))
            })
            .cloned()
            .collect()
    }

    /// The rows of the plugins, when there are plugins.
    pub fn plugin_records(&self) -> Vec<Value> {
        self.ws.get::<PluginFeature>().map(|plugins| plugins.plugins().records()).unwrap_or_default()
    }

    /// The plugins that are on for a bot.
    pub fn bot_plugins(&self, bot: &str) -> Vec<Value> {
        self.plugin_records()
            .into_iter()
            .filter(|row| row.yes("enabled") && (row.text("bots") == Some("all") || row.list("bots").iter().any(|id| id.as_str() == Some(bot))))
            .collect()
    }

    /// The switches that say which bot has which skill.
    pub fn switches(&self) -> Switches {
        Switches::of(self.state)
    }

    /// The projects a bot's chats, panels and access name, with whether this computer shares each one.
    pub fn project_refs(&self, bot: &str, chats: &[&Chat], panels: &[Value], shared: &[String]) -> Vec<Value> {
        let mut ids: Vec<String> = Vec::new();
        let mut add = |id: &str| {
            if !id.is_empty() && !ids.iter().any(|held| held == id) {
                ids.push(id.to_owned());
            }
        };
        for chat in chats {
            if let Some(id) = chat.project_id.as_deref() {
                add(id);
            }
        }
        for panel in panels {
            if let Some(id) = panel.text("projectId") {
                add(id);
            }
        }
        for id in self.state.key("access").at("bots").at(bot).list("projects") {
            if let Some(id) = id.as_str() {
                add(id);
            }
        }
        let projects = self.state.docs(Docs::Projects);
        ids.iter()
            .filter_map(|id| projects.iter().find(|project| project.text("id") == Some(id.as_str())))
            .map(|project| {
                let id = project.text("id").unwrap_or_default();
                json!({
                    "id": project.at("id").clone(),
                    "name": project.at("name").clone(),
                    "description": if project.at("description").is_null() { json!("") } else { project.at("description").clone() },
                    "color": if project.at("color").is_null() { json!("") } else { project.at("color").clone() },
                    "folder": if project.at("folder").is_null() { json!("") } else { project.at("folder").clone() },
                    "sharedOnSource": shared.iter().any(|held| held == id),
                })
            })
            .collect()
    }
}

/// The messages of a chat and of the forks it saved.
pub fn all_messages(chat: &Chat) -> Vec<Value> {
    let mut out: Vec<Value> = chat.messages.iter().map(message_value).collect();
    if let Some(forks) = chat.extra.get("savedForks").and_then(Value::as_object) {
        let mut entries: Vec<(&String, &Value)> = forks.iter().filter(|(_, fork)| fork.is_object() && fork.at("messages").is_array()).collect();
        entries.sort_by(|a, b| bk_convert::text::locale_compare(a.0, b.0));
        for (_, fork) in entries {
            out.extend(fork.list("messages").iter().cloned());
        }
    }
    out
}

fn message_value(message: &Message) -> Value {
    Value::Object(bk_state::Doc::to_map(message))
}

/// A message that points at a card or a check the bot made on its own.
pub fn has_proactive_card_ref(message: &Value) -> bool {
    json::truthy(message.at("proactiveRunId")) || message.at("alert").is_object() || message.at("alert").is_array()
}
