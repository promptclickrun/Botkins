//! What the dashboard knows: one value that the screen is drawn from, and that keys and answers from the service change.

use std::sync::mpsc::Sender;

use bk_base::Value;

use super::menu::{Area, Leaf, Line, Rows};

/// The tabs, in the order of the keys 1 to 6.
pub const TABS: [&str; 6] = ["Overview", "Devices", "Bots", "Chats", "Routines", "Logs"];

/// A question at the bottom of the screen.
pub struct Prompt {
    pub question: String,
    pub value: String,
    /// What was typed, or None for esc.
    pub reply: Sender<Option<String>>,
}

/// Lines that cover the tab (a pairing code).
pub struct Overlay {
    pub kind: String,
    pub lines: Vec<String>,
}

/// The chat being read.
pub struct Reading {
    pub chat_id: Value,
    pub title: String,
    pub bot: Option<String>,
    pub messages: Vec<Value>,
    pub working: bool,
    pub stream: String,
    pub count: Value,
}

/// How deep the commands screen is.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Level {
    Areas,
    Area,
    Command,
}

/// Which half of an area is shown.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum View {
    State,
    Commands,
}

/// What an area's list command said.
pub enum Data {
    Loading,
    Error(String),
    Rows(Rows),
}

/// The command that ran last from the line.
pub struct Last {
    pub words: String,
    pub exit: i32,
}

/// The commands screen.
pub struct Menu {
    /// Tells this open screen from the next one, for an answer that comes late.
    pub id: u64,
    pub level: Level,
    pub areas: Vec<Area>,
    pub selected: usize,
    pub view: View,
    pub row: usize,
    pub picked: usize,
    pub word: String,
    pub leaves: Vec<Leaf>,
    /// The place among the leaves of the command that lists the area.
    pub list: Option<usize>,
    pub data: Option<Data>,
    pub chosen: Option<Value>,
    pub last: Option<Last>,
    pub leaf: Option<Leaf>,
    pub line: Line,
}

/// Everything the screen shows.
pub struct State {
    pub tab: String,
    pub selected: usize,
    pub logs: Vec<Value>,
    pub follow: bool,
    pub scroll: usize,
    pub status: Option<Value>,
    pub providers: Vec<Value>,
    pub devices: Option<Vec<Value>>,
    pub bots: Vec<Value>,
    pub chats: Vec<Value>,
    pub routines: Vec<Value>,
    pub runs: Vec<Value>,
    pub offline: bool,
    pub reading: Option<Reading>,
    pub message: String,
    pub error: String,
    pub prompt: Option<Prompt>,
    pub overlay: Option<Overlay>,
    pub help: bool,
    pub menu: Option<Menu>,
    /// A command has the terminal: nothing is drawn.
    pub away: bool,
}

impl State {
    pub fn new() -> Self {
        Self {
            tab: TABS[0].to_owned(),
            selected: 0,
            logs: Vec::new(),
            follow: true,
            scroll: 0,
            status: None,
            providers: Vec::new(),
            devices: None,
            bots: Vec::new(),
            chats: Vec::new(),
            routines: Vec::new(),
            runs: Vec::new(),
            offline: false,
            reading: None,
            message: String::new(),
            error: String::new(),
            prompt: None,
            overlay: None,
            help: false,
            menu: None,
            away: false,
        }
    }

    /// The list the selection moves in, on this tab.
    pub fn list(&self) -> &[Value] {
        match self.tab.as_str() {
            "Devices" => self.devices.as_deref().unwrap_or(&[]),
            "Bots" => &self.bots,
            "Chats" => &self.chats,
            "Routines" => &self.routines,
            _ => &[],
        }
    }

    /// The row the selection is on.
    pub fn chosen(&self) -> Option<&Value> {
        self.list().get(self.selected)
    }
}

impl Default for State {
    fn default() -> Self {
        Self::new()
    }
}
