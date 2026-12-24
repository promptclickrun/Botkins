//! What the dashboard draws: the whole screen as lines of text, from what the service last said (`cli/tui/view.mjs`).
//! Nothing here reads a key or writes to a terminal (`app` does), so a test draws a screen of any size from a state of its
//! own and reads it.
//!
//! A text's width is its length in UTF-16 units without its colours, as the JavaScript screen counts it.

use bk_base::{Value, js};

use super::{
    menu::{Line, cell_of},
    state::{Data, Level, Menu, State, TABS, View},
};
use crate::{
    jsv::{self, field, get, items, show, yes},
    output::{ago, duration, strip_vt},
    text::shown_text,
};

/// What each tab's keys do, for the line at the bottom and the help.
pub const KEYS: [(&str, &[(&str, &str)]); 6] = [
    ("Overview", &[("R", "relay on/off"), ("p", "pair a phone")]),
    ("Devices", &[("p", "pair a phone"), ("r", "rename"), ("s", "set person"), ("x", "unpair")]),
    ("Bots", &[("a", "add"), ("e", "edit"), ("m", "model"), ("c", "chat"), ("x", "remove")]),
    ("Chats", &[("enter", "read"), ("c", "reply"), ("S", "stop")]),
    ("Routines", &[("r", "run now"), ("space", "pause/resume")]),
    ("Logs", &[("f", "follow on/off"), ("↑↓ PgUp PgDn", "scroll")]),
];
pub const GLOBAL_KEYS: [(&str, &str); 4] = [("←→ or 1-6", "tabs"), ("↑↓", "select"), ("?", "help"), ("q", "quit")];

const AREAS_KEYS: [(&str, &str); 4] = [("enter", "open"), ("↑↓", "select"), ("esc", "back"), ("q", "quit")];
const STATE_KEYS: [(&str, &str); 6] = [("enter", "commands"), ("↑↓", "select"), ("r", "reload"), ("tab", "commands"), ("esc", "back"), ("q", "quit")];
const COMMANDS_KEYS: [(&str, &str); 5] = [("enter", "pick"), ("↑↓", "select"), ("tab", "state"), ("esc", "back"), ("q", "quit")];
const COMMAND_KEYS: [(&str, &str); 4] = [("enter", "run"), ("←→", "move"), ("^U", "clear"), ("esc", "back")];

/// The key list of the commands screen as it is now.
pub fn menu_keys(menu: &Menu) -> &'static [(&'static str, &'static str)] {
    match (menu.level, menu.view) {
        (Level::Areas, _) => &AREAS_KEYS,
        (Level::Area, View::Commands) => &COMMANDS_KEYS,
        (Level::Area, View::State) => &STATE_KEYS,
        (Level::Command, _) => &COMMAND_KEYS,
    }
}

/// Colours: styles for a terminal that shows them, and the text as it is for one that does not.
#[derive(Clone, Copy)]
pub struct Colors {
    pub on: bool,
}

impl Colors {
    fn style(&self, code: &str, text: &str) -> String {
        if self.on { format!("\u{1b}[{code}m{text}\u{1b}[0m") } else { text.to_owned() }
    }
    pub fn bold(&self, text: &str) -> String {
        self.style("1", text)
    }
    pub fn dim(&self, text: &str) -> String {
        self.style("2", text)
    }
    pub fn invert(&self, text: &str) -> String {
        self.style("7", text)
    }
    pub fn green(&self, text: &str) -> String {
        self.style("32", text)
    }
    pub fn red(&self, text: &str) -> String {
        self.style("31", text)
    }
    pub fn yellow(&self, text: &str) -> String {
        self.style("33", text)
    }
    pub fn cyan(&self, text: &str) -> String {
        self.style("36", text)
    }
}

/// How many columns a text takes, without its colours.
pub fn width(text: &str) -> i64 {
    js::len(&strip_vt(text)) as i64
}

/// A text cut to fit, with … when something was cut, or padded with spaces to the width. Colours are dropped from a cut text.
pub fn fit(text: &str, columns: i64) -> String {
    let mut value = String::with_capacity(text.len());
    let mut inside = false;
    for c in text.chars() {
        if matches!(c, '\r' | '\n' | '\t') {
            if !inside {
                value.push(' ');
            }
            inside = true;
        } else {
            value.push(c);
            inside = false;
        }
    }
    if columns <= 0 {
        return String::new();
    }
    let wide = width(&value);
    if wide <= columns {
        return value + &" ".repeat((columns - wide) as usize);
    }
    let bare = strip_vt(&value);
    js::head(&bare, (columns - 1).max(0) as usize).to_owned() + "…"
}

/// A cell that was not given is empty.
fn text_of(value: Option<&Value>) -> String {
    jsv::cell(value)
}

struct Table<'a> {
    head: Option<Vec<String>>,
    selected: i64,
    height: Option<i64>,
    c: &'a Colors,
}

/// Rows as columns that share the width: the last column takes what is left.
fn columns(rows: &[Vec<String>], total: i64, table: Table) -> Vec<String> {
    let Table { head, selected, height, c } = table;
    if rows.is_empty() && head.is_none() {
        return Vec::new();
    }
    // Without colours the selected row cannot be inverted, so a mark in a gutter shows it.
    let gutter: i64 = if !c.on && selected >= 0 { 2 } else { 0 };
    let total = total - gutter;
    let all: Vec<&Vec<String>> = head.iter().chain(rows.iter()).collect();
    let count = all.iter().map(|row| row.len()).max().unwrap_or(0);
    let mut widths: Vec<i64> = Vec::new();
    let mut left = total;
    for column in 0..count {
        let wanted = all.iter().map(|row| row.get(column).map_or(0, |cell| width(cell))).max().unwrap_or(0) + 2;
        let given = if column == count - 1 { left } else { wanted.min((total / 2).max(6)).min(left) };
        widths.push(given.max(0));
        left -= widths[column];
    }
    // A cell that is cut leaves two columns of room before the next one.
    let line = |row: &Vec<String>| -> String {
        row.iter()
            .enumerate()
            .map(|(column, cell)| {
                if column + 1 < count && width(cell) > widths[column] - 2 && widths[column] > 3 {
                    fit(&fit(cell, widths[column] - 2), widths[column])
                } else {
                    fit(cell, widths[column])
                }
            })
            .collect::<String>()
    };
    let mut out: Vec<String> = Vec::new();
    if let Some(head) = &head {
        out.push(c.dim(&(" ".repeat(gutter as usize) + &line(head))));
    }
    // With a height, a long list shows the part that holds the selected row.
    let room = match height {
        Some(height) if height != 0 => (height - out.len() as i64).max(1),
        _ => rows.len() as i64,
    };
    let start = (rows.len() as i64 - room).min(selected - room / 2).max(0);
    for (index, row) in rows.iter().enumerate() {
        let index = index as i64;
        if index >= start && index < start + room {
            out.push(if index == selected {
                c.invert(&(if gutter > 0 { "> " } else { "" }.to_owned() + &line(row)))
            } else {
                " ".repeat(gutter as usize) + &line(row)
            });
        }
    }
    out
}

fn plain(rows: &[Vec<String>], total: i64, c: &Colors) -> Vec<String> {
    columns(rows, total, Table { head: None, selected: -1, height: None, c })
}

fn model_of(bot: &Value) -> String {
    match get(bot, "model").filter(|model| yes(Some(model))) {
        Some(model) => {
            format!("{}{}", if yes(get(model, "provider")) { format!("{}/", show(get(model, "provider"))) } else { String::new() }, show(get(model, "model")))
        }
        None => "default".to_owned(),
    }
}

fn run_status(status: Option<&Value>, c: &Colors) -> String {
    let text = show(status);
    match text.as_str() {
        "Completed" => c.green(&text),
        "Working" => c.cyan(&text),
        "Stopped" => c.dim(&text),
        _ => c.red(&text),
    }
}

fn log_line(entry: &Value, total: i64, c: &Colors) -> String {
    let time: String = show(get(entry, "time")).chars().skip(11).take(8).collect();
    let level = if get(entry, "level") == Some(&Value::from("error")) { c.red("error ") } else { String::new() };
    fit(&format!("{} {level}{}", c.dim(&time), show(get(entry, "text"))), total)
}

fn overview(state: &State, room: (i64, i64), c: &Colors, now: i64) -> Vec<String> {
    let Some(status) = &state.status else { return vec![c.dim("Asking the service…")] };
    let (w, h) = room;
    let link = get(status, "link").cloned().unwrap_or(Value::Null);
    let relay = get(status, "relay").cloned().unwrap_or(Value::Null);
    let relay_text = if !yes(get(&relay, "enabled")) {
        "off".to_owned()
    } else if yes(get(&relay, "connected")) {
        c.green("connected")
    } else {
        c.yellow("on, not connected")
    };
    let phone = if !yes(get(&link, "enabled")) {
        "off".to_owned()
    } else if yes(get(&link, "listening")) {
        format!("“{}” on port {}  {}", show(get(&link, "name")), show(get(&link, "port")), c.dim(&jsv::join(items(get(&link, "addresses")), ", ")))
    } else {
        c.red("on, not listening")
    };
    let row = |a: &str, b: String| vec![a.to_owned(), b];
    let mut rows: Vec<Vec<String>> = vec![
        row("Phone link", phone),
        row("Relay", relay_text),
        row(
            "Devices",
            format!(
                "{} paired, {} connected{}",
                show(get(&link, "devices")),
                show(get(&link, "connected")),
                if yes(get(&link, "pairing")) { "  (a pairing code is open)" } else { "" }
            ),
        ),
    ];
    if let Some(node) = get(status, "nodeHost").filter(|node| yes(get(node, "enabled"))) {
        let shared = items(get(node, "sharedProjects"));
        let last = match get(node, "lastCompleted").filter(|last| yes(Some(last))) {
            Some(last) => format!(
                "{} on {} · {} ({})  {}",
                show(get(last, "sourceBotName")),
                show(get(last, "sourceHostName")),
                show(get(last, "operation")),
                show(get(last, "resourceName")),
                c.dim(&ago(get(last, "at").unwrap_or(&Value::Null), now))
            ),
            None => c.dim("none yet"),
        };
        rows.push(row(
            "Node host",
            format!("“{}” · {}", show(get(node, "name")), if yes(get(node, "paused")) { c.yellow("Paused") } else { c.green("Online") }),
        ));
        rows.push(row(
            "Shared folders",
            if shared.is_empty() { c.dim("none") } else { shared.iter().map(|project| show(get(project, "name"))).collect::<Vec<_>>().join(", ") },
        ));
        rows.push(row("Last node job", last));
    }
    let workspace = get(status, "workspace").cloned().unwrap_or(Value::Null);
    rows.push(row(
        "Workspace",
        format!(
            "{} bots, {} chats, {} routines{}{}",
            show(get(&workspace, "bots")),
            show(get(&workspace, "chats")),
            show(get(&workspace, "routines")),
            if yes(get(&workspace, "working")) { format!(", {}", c.cyan(&format!("{} working", show(get(&workspace, "working"))))) } else { String::new() },
            if yes(get(&workspace, "waiting")) {
                format!(", {}", c.yellow(&format!("{} waiting for an answer", show(get(&workspace, "waiting")))))
            } else {
                String::new()
            }
        ),
    ));
    if yes(get(status, "unified")) {
        let hosts = items(get(status, "hosts"));
        let listed = if hosts.is_empty() {
            "local only".to_owned()
        } else {
            hosts
                .iter()
                .map(|host| {
                    let state = if get(host, "state") == Some(&Value::from("online")) {
                        c.green("online")
                    } else {
                        c.yellow(&if yes(get(host, "state")) { show(get(host, "state")) } else { "idle".to_owned() })
                    };
                    let waiting =
                        if yes(get(host, "requests")) { format!(", {}", c.yellow(&format!("{} waiting", show(get(host, "requests"))))) } else { String::new() };
                    format!("{} ({state}{waiting})", show(get(host, "name")))
                })
                .collect::<Vec<_>>()
                .join(", ")
        };
        rows.push(row("Unified view", format!("{} · {listed}", c.green("on"))));
    }
    let locked = yes(field(get(status, "vault"), "locked"));
    rows.push(row("Secrets", if locked { c.red("vault locked") } else { format!("wrapped by the {}", show(field(get(status, "secrets"), "where"))) }));
    rows.push(row("Memory", format!("{} MB", show(field(get(status, "memory"), "rssMb")))));
    rows.push(row("Data folder", show(get(status, "dataDir"))));
    let mut lines = plain(&rows, w, c);
    lines.push(String::new());
    lines.push(c.bold("Model providers"));
    let enabled: Vec<&Value> = state.providers.iter().filter(|entry| yes(get(entry, "enabled"))).collect();
    let provider_rows: Vec<Vec<String>> = enabled
        .iter()
        .map(|entry| {
            let condition = if !yes(get(entry, "installed")) {
                c.dim("not installed")
            } else if yes(get(entry, "connected")) {
                c.green("signed in")
            } else if yes(get(entry, "error")) {
                c.red("error")
            } else {
                c.yellow("signed out")
            };
            let account: Vec<String> = [get(entry, "account"), get(entry, "plan")].into_iter().filter(|part| yes(*part)).map(|part| show(part)).collect();
            vec![format!("  {}", show(get(entry, "name"))), condition, account.join(", ")]
        })
        .collect();
    lines.extend(plain(&provider_rows, w, c));
    if !enabled.iter().any(|entry| yes(get(entry, "connected"))) {
        lines.push(c.yellow("  No provider is signed in: run `botkins providers login <provider>`."));
    }
    lines.push(String::new());
    lines.push(c.bold("Latest runs"));
    if state.runs.is_empty() {
        lines.push(c.dim("  Nothing has run yet."));
    } else {
        let run_rows: Vec<Vec<String>> = state
            .runs
            .iter()
            .take(5)
            .map(|run| {
                vec![
                    format!("  {}", if get(run, "bot").is_some_and(|bot| !bot.is_null()) { show(get(run, "bot")) } else { String::new() }),
                    run_status(get(run, "status"), c),
                    text_of(get(run, "title")),
                    ago(get(run, "time").unwrap_or(&Value::Null), now),
                ]
            })
            .collect();
        lines.extend(plain(&run_rows, w, c));
    }
    lines.push(String::new());
    lines.push(c.bold("Log"));
    let keep = (h - lines.len() as i64 - 1).max(3) as usize;
    let from = state.logs.len().saturating_sub(keep);
    lines.extend(state.logs[from..].iter().map(|entry| log_line(entry, w, c)));
    lines
}

fn devices(state: &State, w: i64, c: &Colors, now: i64) -> Vec<String> {
    let list = state.devices.as_deref().unwrap_or(&[]);
    if list.is_empty() {
        return vec![c.dim("No device is paired. Press p to show a pairing code.")];
    }
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|device| {
            vec![
                text_of(get(device, "name")),
                text_of(get(device, "person")),
                text_of(get(device, "kind")),
                text_of(get(device, "platform")),
                if yes(get(device, "connected")) {
                    c.green("connected")
                } else {
                    format!("last seen {}", ago(get(device, "lastSeenAt").unwrap_or(&Value::Null), now))
                },
            ]
        })
        .collect();
    let head = ["NAME", "PERSON", "KIND", "PLATFORM", "STATE"].map(str::to_owned).to_vec();
    columns(&rows, w, Table { head: Some(head), selected: state.selected as i64, height: None, c })
}

fn bots(state: &State, w: i64, c: &Colors) -> Vec<String> {
    if state.bots.is_empty() {
        return vec![c.dim("There are no bots yet. Press a to add one.")];
    }
    let name = |bot: &Value| format!("{}{}", show(get(bot, "name")), if yes(get(bot, "working")) { c.cyan(" (working)") } else { String::new() });
    let unified = state.bots.iter().any(|bot| yes(get(bot, "hostName")));
    let selected = state.selected as i64;
    if unified {
        let rows: Vec<Vec<String>> = state
            .bots
            .iter()
            .map(|bot| vec![name(bot), text_of(get(bot, "hostName")), text_of(get(bot, "role")), model_of(bot), show(get(bot, "chats"))])
            .collect();
        let head = ["NAME", "HOST", "ROLE", "MODEL", "CHATS"].map(str::to_owned).to_vec();
        return columns(&rows, w, Table { head: Some(head), selected, height: None, c });
    }
    let rows: Vec<Vec<String>> = state.bots.iter().map(|bot| vec![name(bot), text_of(get(bot, "role")), model_of(bot), show(get(bot, "chats"))]).collect();
    let head = ["NAME", "ROLE", "MODEL", "CHATS"].map(str::to_owned).to_vec();
    columns(&rows, w, Table { head: Some(head), selected, height: None, c })
}

fn chats(state: &State, room: (i64, i64), c: &Colors) -> Vec<String> {
    let (w, h) = room;
    if let Some(reading) = &state.reading {
        let mut lines = vec![c.bold(&reading.title) + &c.dim("  (esc to go back, c to reply)"), String::new()];
        let mut body: Vec<String> = Vec::new();
        let bot = reading.bot.clone().unwrap_or_else(|| "bot".to_owned());
        for message in &reading.messages {
            let user = get(message, "role") == Some(&Value::from("user"));
            let agent = get(message, "from").filter(|from| user && yes(Some(from)));
            let who = match agent {
                Some(agent) => {
                    let name = shown_text(&if get(agent, "name").is_some_and(|name| !name.is_null()) { show(get(agent, "name")) } else { String::new() });
                    let name = if name.is_empty() { "Agent".to_owned() } else { name };
                    c.yellow(&format!("{name}{}", if get(agent, "kind") == Some(&Value::from("bot")) { " (bot)" } else { " (external agent)" }))
                }
                None => fit(&if user { c.cyan("you") } else { c.green(&bot) }, 4),
            };
            let text = if get(message, "text").is_some_and(|text| !text.is_null()) { show(get(message, "text")) } else { String::new() };
            for (index, part) in text.split('\n').enumerate() {
                body.push(format!("{}{part}", if index > 0 { "     ".to_owned() } else { format!("{who} ") }));
            }
            body.push(String::new());
        }
        if reading.working {
            body.push(format!("{}  {}", c.green(&bot), if reading.stream.is_empty() { c.dim("working…") } else { reading.stream.clone() }));
        }
        let wrapped: Vec<String> = body.iter().flat_map(|line| wrap(line, w)).collect();
        let keep = (h - 2).max(1) as usize;
        lines.extend(wrapped[wrapped.len().saturating_sub(keep)..].iter().cloned());
        return lines;
    }
    if state.chats.is_empty() {
        return vec![c.dim("There are no chats yet. Start one from the Bots tab (c), or with `botkins chat <bot>`.")];
    }
    let selected = state.selected as i64;
    let unified = state.chats.iter().any(|chat| yes(get(chat, "hostName")));
    let title = |chat: &Value| text_of(get(chat, "title"));
    if unified {
        let rows: Vec<Vec<String>> = state
            .chats
            .iter()
            .map(|chat| {
                let flag = if yes(get(chat, "waiting")) {
                    c.yellow("approval")
                } else if yes(get(chat, "working")) {
                    c.cyan("working")
                } else {
                    String::new()
                };
                vec![title(chat), text_of(get(chat, "hostName")), text_of(get(chat, "bot")), show(get(chat, "messages")), flag]
            })
            .collect();
        let head = ["CHAT", "HOST", "BOT", "MESSAGES", ""].map(str::to_owned).to_vec();
        return columns(&rows, w, Table { head: Some(head), selected, height: None, c });
    }
    let rows: Vec<Vec<String>> = state
        .chats
        .iter()
        .map(|chat| {
            vec![title(chat), text_of(get(chat, "bot")), show(get(chat, "messages")), if yes(get(chat, "working")) { c.cyan("working") } else { String::new() }]
        })
        .collect();
    let head = ["CHAT", "BOT", "MESSAGES", ""].map(str::to_owned).to_vec();
    columns(&rows, w, Table { head: Some(head), selected, height: None, c })
}

fn routines(state: &State, w: i64, c: &Colors, now: i64) -> Vec<String> {
    if state.routines.is_empty() {
        return vec![c.dim("There are no routines. A bot makes one when you ask it to do something on a schedule.")];
    }
    let rows: Vec<Vec<String>> = state
        .routines
        .iter()
        .map(|entry| {
            let condition = if yes(get(entry, "running")) {
                c.cyan("running")
            } else if yes(get(entry, "finished")) {
                "finished".to_owned()
            } else if yes(get(entry, "enabled")) {
                c.green("on")
            } else {
                c.yellow("paused")
            };
            vec![
                text_of(get(entry, "name")),
                text_of(get(entry, "bot")),
                text_of(get(entry, "cadence")),
                condition,
                if yes(get(entry, "nextRun")) { ago(get(entry, "nextRun").unwrap_or(&Value::Null), now) } else { String::new() },
            ]
        })
        .collect();
    let head = ["ROUTINE", "BOT", "WHEN", "STATE", "NEXT RUN"].map(str::to_owned).to_vec();
    columns(&rows, w, Table { head: Some(head), selected: state.selected as i64, height: None, c })
}

fn logs(state: &State, room: (i64, i64), c: &Colors) -> Vec<String> {
    let (w, h) = room;
    if state.logs.is_empty() {
        return vec![c.dim("The log is empty.")];
    }
    let length = state.logs.len() as i64;
    let end = if !state.follow { h.max(length - state.scroll as i64) } else { length };
    let from = (end - h).max(0).min(length) as usize;
    let to = end.clamp(0, length) as usize;
    state.logs[from..to.max(from)].iter().map(|entry| log_line(entry, w, c)).collect()
}

/// The commands screen: the areas of the command line, one area with its state and its commands, one command with its line.
fn menu_lines(menu: &Menu, room: (i64, i64), c: &Colors, now: i64) -> Vec<String> {
    let (w, h) = room;
    if menu.level == Level::Areas {
        let rows: Vec<Vec<String>> = menu.areas.iter().map(|area| vec![area.word.clone(), area.summary.clone()]).collect();
        let mut lines = vec![c.bold("Commands") + &c.dim("  each area of the command line; enter opens one")];
        lines.extend(columns(&rows, w, Table { head: None, selected: menu.selected as i64, height: Some(h - 1), c }));
        return lines;
    }
    let Some(area) = menu.areas.iter().find(|entry| entry.word == menu.word) else { return Vec::new() };
    let head = format!("{}  {}", c.bold(&area.word), area.summary);
    if menu.level == Level::Area {
        let list = menu.list.map(|at| &menu.leaves[at]);
        let state_name = format!("State{}", list.map_or(String::new(), |leaf| format!(" (botkins {})", leaf.path.join(" "))));
        let views: String = [(state_name, View::State), ("Commands".to_owned(), View::Commands)]
            .iter()
            .map(|(name, view)| if menu.view == *view { c.invert(&if c.on { format!(" {name} ") } else { format!("[{name}]") }) } else { format!(" {name} ") })
            .collect();
        let top = vec![head, views];
        let height = h - top.len() as i64;
        if menu.view == View::Commands {
            let rows: Vec<Vec<String>> = menu.leaves.iter().map(|leaf| vec![leaf.name.clone(), leaf.summary.clone()]).collect();
            let mut lines = top;
            lines.extend(columns(&rows, w, Table { head: None, selected: menu.picked as i64, height: Some(height), c }));
            return lines;
        }
        let mut lines = top;
        if list.is_none() {
            lines.push(c.dim("This area has no list of its own. Press tab to see its commands."));
            return lines;
        }
        let data = match &menu.data {
            None | Some(Data::Loading) => {
                lines.push(c.dim("Asking the service…"));
                return lines;
            }
            Some(Data::Error(error)) => {
                lines.push(c.red(&shown_text(error)));
                return lines;
            }
            Some(Data::Rows(data)) => data,
        };
        let extras: Vec<String> =
            data.extras.iter().map(|(key, text)| format!("{}{text}", c.dim(&if key.is_empty() { String::new() } else { format!("{key}  ") }))).collect();
        if data.rows.is_empty() {
            lines.extend(extras);
            lines.push(c.dim("Nothing is here yet."));
            return lines;
        }
        // As many columns as fit: each is as wide as its longest cell, up to 28, and the last takes the rest.
        let mut shown: Vec<&String> = Vec::new();
        let mut used = 0i64;
        for key in &data.keys {
            let longest = data.rows.iter().map(|row| js::len(&cell_of(key, get(row, key), now)) as i64).max().unwrap_or(0);
            let wide = 28.min((key.len() as i64).max(longest)) + 2;
            if !shown.is_empty() && used + wide > w - 2 {
                break;
            }
            shown.push(key);
            used += wide;
        }
        let rows: Vec<Vec<String>> = data.rows.iter().map(|row| shown.iter().map(|key| cell_of(key, get(row, key), now)).collect()).collect();
        let head = shown.iter().map(|key| key.to_uppercase()).collect();
        lines.extend(extras.iter().cloned());
        lines.extend(columns(&rows, w, Table { head: Some(head), selected: menu.row as i64, height: Some(height - extras.len() as i64), c }));
        return lines;
    }
    command_lines(menu, room, c)
}

/// One command: what it is, then the line to run, with the cursor in it.
fn command_lines(menu: &Menu, room: (i64, i64), c: &Colors) -> Vec<String> {
    let (w, h) = room;
    let (Some(leaf), line) = (&menu.leaf, &menu.line) else { return Vec::new() };
    let command = &leaf.node;
    let name = leaf.path.join(" ");
    let mut info: Vec<String> = vec![format!("{}  {}", c.bold(&format!("botkins {name}")), command.summary), String::new()];
    info.extend(wrap(&format!("Usage: {}", command.usage.map_or_else(|| format!("botkins {name}"), str::to_owned)), w));
    let asks = command.asks.is_some_and(|asks| !asks.is_empty()) || command.options.iter().any(|spec| spec.name == "yes");
    if asks {
        info.push(String::new());
        info.push(c.yellow("It asks first. Its question comes on this terminal, and you answer it."));
    }
    if !command.options.is_empty() {
        info.push(String::new());
        info.push(c.bold("Options"));
        for spec in &command.options {
            let takes = if spec.kind == crate::args::Kind::Text { format!(" <{}>", spec.value.unwrap_or("value")) } else { String::new() };
            info.extend(wrap(&format!("  --{}{takes}  {}", spec.name, spec.about), w));
        }
    }
    if let Some(details) = command.details {
        info.push(String::new());
        info.extend(details.split('\n').flat_map(|part| wrap(part, w)));
    }
    let rows = (h - 3).max(0) as usize;
    let mut out: Vec<String> = if info.len() > rows {
        let mut kept: Vec<String> = info[..rows.saturating_sub(1)].to_vec();
        kept.push(c.dim(&format!("… more with `botkins help {name}`")));
        kept
    } else {
        info
    };
    while out.len() < rows {
        out.push(String::new());
    }
    out.push(match &menu.last {
        Some(last) => c.dim(&format!("Last run: {} ended with exit code {}.", shown_text(&last.words), last.exit)),
        None => String::new(),
    });
    let prefix = "botkins ";
    let space = (w - prefix.len() as i64 - 1).max(5);
    out.push(format!("{}{}", c.bold(prefix), line_with_cursor(line, space, c)));
    out
}

/// The part of the line that holds the cursor, when the line is longer than the screen.
fn line_with_cursor(line: &Line, space: i64, c: &Colors) -> String {
    let chars: Vec<char> = line.text.chars().collect();
    let length = chars.len() as i64;
    let cursor = line.cursor as i64;
    let from = 0.max((cursor - space + 1).min(length - space + 1));
    let part: String = chars.iter().skip(from as usize).take(space as usize).collect();
    let text: Vec<char> = shown_text(&part).chars().collect();
    let at = (cursor - from).max(0) as usize;
    let before: String = text.iter().take(at).collect();
    let after: String = text.iter().skip(at + 1).collect();
    // With no colours, a bar marks the cursor.
    if c.on {
        let under = text.get(at).map_or(" ".to_owned(), |ch| ch.to_string());
        format!("{before}{}{after}", c.invert(&under))
    } else {
        let rest: String = text.iter().skip(at).collect();
        format!("{before}|{rest}")
    }
}

/// A long line as several, cut at spaces where it can be.
pub fn wrap(line: &str, total: i64) -> Vec<String> {
    if width(line) <= total || total < 8 {
        return vec![line.to_owned()];
    }
    let total = total as usize;
    let mut out: Vec<String> = Vec::new();
    let mut rest: Vec<u16> = strip_vt(line).encode_utf16().collect();
    while rest.len() > total {
        let mut at = rest[..=total.min(rest.len() - 1)].iter().rposition(|unit| *unit == u16::from(b' ')).map_or(-1, |at| at as i64);
        if (at as f64) < total as f64 / 2.0 {
            at = total as i64;
        }
        let at = at as usize;
        out.push(String::from_utf16_lossy(&rest[..at]));
        let tail = String::from_utf16_lossy(&rest[at..]);
        rest = format!("     {}", js::trim_start(&tail)).encode_utf16().collect();
    }
    out.push(String::from_utf16_lossy(&rest));
    out
}

/// The whole screen: exactly `height` lines, each exactly `width` columns (`width` is at least 20 and `height` at least 8).
pub fn render(state: &State, size: (usize, usize), colors: bool, now: i64) -> Vec<String> {
    let c = Colors { on: colors };
    let columns_wide = (size.0 as i64).max(20);
    let rows = (size.1 as i64).max(8);
    let title = match &state.status {
        Some(status) => format!(
            "{}  {}  {} {}  {} MB",
            c.bold(&format!("Botkins {}", show(get(status, "version")))),
            show(field(get(status, "link"), "name")),
            c.green("running"),
            duration(jsv::number(get(status, "uptimeSeconds")) as i64),
            show(field(get(status, "memory"), "rssMb"))
        ),
        None if state.offline => format!("{}  {}", c.bold("Botkins"), c.red("not running")),
        None => c.bold("Botkins"),
    };
    let mut tabs: String = TABS
        .iter()
        .enumerate()
        .map(|(index, name)| {
            let label = format!(" {} {name} ", index + 1);
            if *name == state.tab && state.menu.is_none() { c.invert(&label) } else { label }
        })
        .collect();
    tabs.push_str(&if state.menu.is_some() { c.invert(" : Commands ") } else { c.dim("  : commands") });
    let top = vec![fit(&title, columns_wide), fit(&tabs, columns_wide), c.dim(&"─".repeat(columns_wide as usize))];
    // The bottom: a question being answered, else what just happened, and the keys.
    let keys: Vec<(&str, &str)> = match &state.menu {
        Some(menu) => menu_keys(menu).to_vec(),
        None => KEYS.iter().find(|(tab, _)| *tab == state.tab).map(|(_, list)| list.to_vec()).unwrap_or_default().into_iter().chain(GLOBAL_KEYS).collect(),
    };
    let keys = keys.iter().map(|(key, what)| format!("{} {what}", c.bold(key))).collect::<Vec<_>>().join("  ");
    let note = if let Some(prompt) = &state.prompt {
        format!("{}{}", c.bold(&format!("{} ", prompt.question)), prompt.value) + &c.invert(" ")
    } else if !state.error.is_empty() {
        c.red(&state.error)
    } else if !state.message.is_empty() {
        c.green(&state.message)
    } else {
        String::new()
    };
    let bottom = vec![c.dim(&"─".repeat(columns_wide as usize)), fit(&note, columns_wide), fit(&keys, columns_wide)];
    let room = (columns_wide, rows - top.len() as i64 - bottom.len() as i64);
    let body: Vec<String> = if let (Some(menu), false) = (&state.menu, state.help) {
        menu_lines(menu, room, &c, now)
    } else if state.offline {
        vec![
            String::new(),
            "Botkins is not running on this data folder.".to_owned(),
            String::new(),
            "Start it with `botkins service start`, or `botkins serve` in another terminal.".to_owned(),
            c.dim("This screen comes back by itself when the service answers."),
        ]
    } else if state.help {
        // One line for each tab, so the whole list fits a small terminal.
        let mut lines = vec![c.bold("Keys"), String::new()];
        for (tab, list) in KEYS {
            lines.push(fit(tab, 11) + &list.iter().map(|(key, what)| format!("{} {what}", c.bold(key))).collect::<Vec<_>>().join("   "));
        }
        lines.push(String::new());
        let everywhere: Vec<(&str, &str)> =
            GLOBAL_KEYS.iter().copied().chain([(":", "commands: every command of the command line"), ("esc", "back, or cancel a question")]).collect();
        lines.push(fit("Everywhere", 11) + &everywhere.iter().map(|(key, what)| format!("{} {what}", c.bold(key))).collect::<Vec<_>>().join("   "));
        lines.iter().flat_map(|line| wrap(line, columns_wide)).collect()
    } else if let Some(overlay) = &state.overlay {
        overlay.lines.clone()
    } else {
        match state.tab.as_str() {
            "Overview" => overview(state, room, &c, now),
            "Devices" => devices(state, room.0, &c, now),
            "Bots" => bots(state, room.0, &c),
            "Chats" => chats(state, room, &c),
            "Routines" => routines(state, room.0, &c, now),
            _ => logs(state, room, &c),
        }
    };
    let mut shown: Vec<String> = body.iter().take(room.1.max(0) as usize).map(|line| fit(line, columns_wide)).collect();
    while (shown.len() as i64) < room.1 {
        shown.push(" ".repeat(columns_wide as usize));
    }
    top.into_iter().chain(shown).chain(bottom).collect()
}
