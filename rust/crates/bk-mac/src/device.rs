//! The table of tools that run on a paired phone ("device access") and how the tools of a bot reach
//! the Link (`desktop/desktop/link/device.mjs`).
//!
//! A person switches sources on in the phone app (Tools › Device access): Alarms, Calendar,
//! Reminders, Apple Home, Contacts, Health, Location, Photos, Apple Music, Mail and Messages, each
//! off, read, or read and interact.
//!
//! The Link is the host's, and so are the asks a phone answers, the switches and the timers of a
//! call: this crate lists the tools ([`device_tools`]) and asks the Link through [`DeviceLink`].

use std::sync::LazyLock;

use bk_base::{Json, JsonMut, Map, Result, Value};
use bk_core::BoxFuture;
use tokio_util::sync::CancellationToken;

use crate::home::HOME_ACTIONS;

/// The sources a phone may share.
pub const DEVICE_SOURCES: [&str; 11] = ["alarms", "calendar", "reminders", "homekit", "contacts", "health", "location", "photos", "music", "mail", "messages"];
pub const DEVICE_LEVELS: [&str; 3] = ["off", "read", "interact"];

/// One phone tool as the Link lists it: its source, the level it needs, and what a bot is told.
/// `hands` marks a tool the person finishes on the phone, which only works while the app is open
/// there.
#[derive(Clone, Debug)]
pub struct DeviceTool {
    pub name: String,
    pub source: String,
    pub level: String,
    pub hands: bool,
    /// The phone sends a file back.
    pub file: bool,
    /// The argument whose file travels to the phone, which is told only its name.
    pub send: Option<String>,
    pub description: String,
    pub parameters: Value,
}

static TOOLS: LazyLock<Vec<DeviceTool>> = LazyLock::new(|| {
    let table: Vec<Value> = serde_json::from_str(include_str!("device_tools.json")).unwrap_or_default();
    table
        .iter()
        .map(|tool| DeviceTool {
            name: tool.text("name").unwrap_or_default().to_owned(),
            source: tool.text("source").unwrap_or_default().to_owned(),
            level: tool.text("level").unwrap_or_default().to_owned(),
            hands: tool.yes("hands"),
            file: tool.yes("file"),
            send: tool.text("send").map(str::to_owned),
            description: tool.text("description").unwrap_or_default().to_owned(),
            parameters: tool.at("parameters").clone(),
        })
        .collect()
});

/// Every phone tool.
pub fn device_tools() -> &'static [DeviceTool] {
    &TOOLS
}

fn tool_named(name: &str) -> Option<&'static DeviceTool> {
    TOOLS.iter().find(|tool| tool.name == name)
}

/// Whether a tool belongs to the alarms.
pub fn is_alarm_tool(name: &str) -> bool {
    tool_named(name).is_some_and(|tool| tool.source == "alarms")
}

fn apple_source(source: &str) -> bool {
    source == "reminders" || source == "homekit"
}

/// Whether a tool is one of Apple's private ones (Reminders or Apple Home).
pub fn is_apple_device_tool(name: &str) -> bool {
    tool_named(name).is_some_and(|tool| apple_source(&tool.source))
}

/// The switches a phone may send: known sources and levels only. Mail and Messages have nothing to
/// read. Location's Always (interact) stays on the phone, so the computer keeps read.
pub fn clean_sources(sources: &Value) -> Map {
    let mut clean = Map::new();
    for source in DEVICE_SOURCES {
        let mut level = sources.text(source).filter(|level| DEVICE_LEVELS.contains(level)).unwrap_or("off");
        if source == "location" && level == "interact" {
            level = "read";
        }
        if (source == "mail" || source == "messages") && level == "read" {
            level = "off";
        }
        if level != "off" {
            clean.put(source, level);
        }
    }
    clean
}

/// What a call to a phone tool knows of who makes it.
#[derive(Clone, Debug, Default)]
pub struct CallOptions {
    /// Host-only calendar scope, pinned device and original request time.
    /// Never take these from the model's tool arguments.
    pub agenda: Option<Value>,
    pub bot_id: Option<String>,
    pub chat_id: Option<String>,
    /// A person is watching the chat.
    pub attended: bool,
    /// "owner" or a member's id; the owner when not given.
    pub person: Option<String>,
    /// Ends when the turn is stopped.
    pub cancel: Option<CancellationToken>,
}

/// How the tools a bot has reach the phones. The host's Link implements it.
pub trait DeviceLink: Send + Sync {
    /// The tools some phone of `person` allows now, for this bot.
    fn tools(&self, bot_id: Option<&str>, person: &str) -> Vec<Value>;
    fn call(&self, name: &str, args: Value, options: CallOptions) -> BoxFuture<Result<Value>>;
}

/// The scalar writes a phone takes for Apple Home, for the words of a tool's schema.
pub fn home_actions() -> &'static [&'static str] {
    &HOME_ACTIONS
}
