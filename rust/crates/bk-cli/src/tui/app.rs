//! The dashboard (`botkins tui`): what the service is doing, on one screen, driven by the keyboard (`cli/tui/app.mjs`).
//!
//! It is a client of the control socket like every other command: it asks the service for what it shows and for what a key does,
//! and never opens the data folder itself. The screen is drawn by [`render`](super::view::render) from one [`State`]; this
//! file keeps that state up to date and turns keys into calls.
//!
//! The six tabs and their one-key edits are what the dashboard had first. The commands screen (the `:` key) is the way in to
//! everything else: it lists the areas of the command line from the command tree, shows an area's state by running its list
//! command with --json, and runs a command that the person writes as a line of text. The command is the real one, run as it
//! would be from the shell: the dashboard never adds a flag to it and never answers a question of it.
//!
//! Work that waits for the service (a call, a question to the person) runs on a thread of its own, so a key is never held up.
//! The state is behind one lock that is never held across a call.

use std::{
    sync::{
        Arc, Condvar, Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use bk_base::{Value, js, json};

use super::{
    menu::{Key, Leaf, areas_of, edit_line, leaves_of, list_of, rows_of, split_line, start_line},
    state::{Data, Last, Level, Menu, Overlay, Prompt, Reading, State, TABS, View},
    view::render,
};
use crate::{
    context::Client,
    datefmt,
    jsv::{get, number, show, yes},
    output::CliError,
    tree::Node,
};

const MAX_LOGS: usize = 2000;
const CSI: &str = "\u{1b}[";

/// What a command run with no terminal printed.
pub struct ReadResult {
    pub exit: i32,
    pub out: String,
    pub err: String,
}

/// Runs a command with no terminal and keeps what it prints (for a list).
pub type ReadFn = Arc<dyn Fn(&[String]) -> ReadResult + Send + Sync>;
/// Runs a command on the person's terminal, which the dashboard has left until the command ends. Its exit code.
pub type ExecFn = Arc<dyn Fn(&[String]) -> i32 + Send + Sync>;

/// Where the screen is written.
pub type Writer = Box<dyn FnMut(&str) + Send>;
/// Columns and rows of the screen.
pub type Size = Box<dyn Fn() -> (usize, usize) + Send + Sync>;
/// The time now, in milliseconds.
pub type Clock = Box<dyn Fn() -> i64 + Send + Sync>;

/// What the dashboard is made of.
pub struct Options {
    pub client: Arc<dyn Client>,
    /// The terminal.
    pub write: Writer,
    /// Columns and rows now.
    pub size: Size,
    /// False for a terminal without colours.
    pub colors: bool,
    /// The clock, in milliseconds.
    pub now: Clock,
    /// The command tree.
    pub commands: Vec<(&'static str, Node)>,
    pub read: Option<ReadFn>,
    pub exec: Option<ExecFn>,
}

struct Inner {
    client: Arc<dyn Client>,
    state: Mutex<State>,
    write: Mutex<Writer>,
    size: Size,
    colors: bool,
    now: Clock,
    commands: Vec<(&'static str, Node)>,
    read: Option<ReadFn>,
    exec: Option<ExecFn>,
    running: AtomicBool,
    /// What the screen showed last, so a screen that has not changed is not written again.
    last: Mutex<String>,
    revision: Mutex<Value>,
    log_cursor: Mutex<Value>,
    menus: AtomicU64,
    busy: (Mutex<usize>, Condvar),
}

/// The dashboard: cheap to clone, every clone is the same dashboard.
#[derive(Clone)]
pub struct App {
    inner: Arc<Inner>,
}

/// What a key leaves to be done once the state is free again.
enum Later {
    LoadArea,
    RunLine,
    Action(&'static str),
    Read(Value),
}

fn hold<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn failure(error: CliError) -> String {
    error.message
}

fn clamp(value: i64, count: usize) -> usize {
    value.min(count as i64 - 1).max(0) as usize
}

impl App {
    pub fn new(options: Options) -> Self {
        let Options { client, write, size, colors, now, commands, read, exec } = options;
        Self {
            inner: Arc::new(Inner {
                client,
                state: Mutex::new(State::new()),
                write: Mutex::new(write),
                size,
                colors,
                now,
                commands,
                read,
                exec,
                running: AtomicBool::new(false),
                last: Mutex::new(String::new()),
                revision: Mutex::new(json!(0)),
                log_cursor: Mutex::new(json!(0)),
                menus: AtomicU64::new(0),
                busy: (Mutex::new(0), Condvar::new()),
            }),
        }
    }

    fn running(&self) -> bool {
        self.inner.running.load(Ordering::SeqCst)
    }

    /// The state, for a test to read or set.
    pub fn with_state<R>(&self, work: impl FnOnce(&mut State) -> R) -> R {
        work(&mut hold(&self.inner.state))
    }

    /// The screen as lines.
    pub fn frame(&self) -> Vec<String> {
        let state = hold(&self.inner.state);
        render(&state, (self.inner.size)(), self.inner.colors, (self.inner.now)())
    }

    /// Writes the screen when it changed.
    pub fn draw(&self) {
        if !self.running() {
            return;
        }
        let text = {
            let state = hold(&self.inner.state);
            if state.away {
                return;
            }
            render(&state, (self.inner.size)(), self.inner.colors, (self.inner.now)()).join("\r\n")
        };
        let mut last = hold(&self.inner.last);
        if *last == text {
            return;
        }
        last.clone_from(&text);
        // Home, then the whole screen: no flicker, because every line is as wide as the terminal.
        (hold(&self.inner.write))(&format!("{CSI}H{text}"));
    }

    /// Forgets what was drawn, so the next draw writes the whole screen.
    pub fn forget(&self) {
        hold(&self.inner.last).clear();
    }

    fn say(&self, message: String) {
        {
            let mut state = hold(&self.inner.state);
            state.message = message;
            state.error.clear();
        }
        self.draw();
    }

    fn fail(&self, error: String) {
        {
            let mut state = hold(&self.inner.state);
            state.error = error;
            state.message.clear();
        }
        self.draw();
    }

    /// Runs work on a thread, and counts it until it ends (for a test to wait for).
    fn track(&self, work: impl FnOnce(&App) + Send + 'static) {
        struct Done(Arc<Inner>);
        impl Drop for Done {
            fn drop(&mut self) {
                let mut count = hold(&self.0.busy.0);
                *count = count.saturating_sub(1);
                self.0.busy.1.notify_all();
            }
        }
        *hold(&self.inner.busy.0) += 1;
        let app = self.clone();
        std::thread::spawn(move || {
            let _done = Done(app.inner.clone());
            work(&app);
        });
    }

    /// Waits until nothing a key started is still on its way (for a test).
    pub fn idle(&self) {
        let mut count = hold(&self.inner.busy.0);
        while *count > 0 {
            count = self.inner.busy.1.wait(count).unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    fn call(&self, method: &str, args: Vec<Value>) -> Result<Value, String> {
        self.inner.client.call(method, &args).map_err(failure)
    }

    /// Everything the screen shows, asked for at once.
    pub fn refresh(&self) {
        let asks: [(&str, Vec<Value>); 7] = [
            ("status", vec![]),
            ("providers.list", vec![]),
            ("devices.list", vec![]),
            ("bots.list", vec![]),
            ("chat.list", vec![]),
            ("routines.list", vec![]),
            ("runs.list", vec![json!(10)]),
        ];
        let results: Vec<Result<Value, CliError>> = std::thread::scope(|scope| {
            let handles: Vec<_> = asks.iter().map(|(method, args)| scope.spawn(|| self.inner.client.call(method, args))).collect();
            handles.into_iter().map(|handle| handle.join().unwrap_or_else(|_| Err(CliError::new("A call to the service failed.")))).collect()
        });
        let mut values: Vec<Value> = Vec::new();
        let mut problem: Option<CliError> = None;
        for result in results {
            match result {
                Ok(value) => values.push(value),
                Err(error) => {
                    problem.get_or_insert(error);
                }
            }
        }
        {
            let mut state = hold(&self.inner.state);
            match problem {
                Some(error) if error.is("NOT_RUNNING") => {
                    state.offline = true;
                    state.status = None;
                }
                Some(error) => state.error = error.message,
                None => {
                    let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
                    let mut values = values.into_iter();
                    let status = values.next().unwrap_or(Value::Null);
                    let providers = list(&values.next().unwrap_or(Value::Null));
                    let devices = list(&values.next().unwrap_or(Value::Null));
                    let bots = list(&values.next().unwrap_or(Value::Null));
                    let mut chats = list(&values.next().unwrap_or(Value::Null));
                    let routines = list(&values.next().unwrap_or(Value::Null));
                    let runs = list(&values.next().unwrap_or(Value::Null));
                    // A phone that appeared while a pairing code is on screen: the code did its work.
                    if state.overlay.as_ref().is_some_and(|overlay| overlay.kind == "pair")
                        && let Some(known) = state.devices.as_ref().filter(|known| devices.len() > known.len())
                    {
                        let added = devices.iter().find(|device| !known.iter().any(|old| get(old, "id") == get(device, "id")));
                        let name = added
                            .and_then(|device| get(device, "name"))
                            .filter(|name| !name.is_null())
                            .map_or_else(|| "a device".to_owned(), |name| show(Some(name)));
                        state.overlay = None;
                        state.message = format!("Paired: {name}");
                    }
                    chats.reverse();
                    state.status = Some(status);
                    state.providers = providers;
                    state.devices = Some(devices);
                    state.bots = bots;
                    state.chats = chats;
                    state.routines = routines;
                    state.runs = runs;
                    state.offline = false;
                    state.selected = clamp(state.selected as i64, state.list().len());
                }
            }
        }
        self.draw();
    }

    /// The chat being read, kept up to date while its bot is writing.
    fn follow(&self, chat_id: Value) {
        let mut seen: Option<Value> = None;
        loop {
            let after = {
                let state = hold(&self.inner.state);
                match &state.reading {
                    Some(reading) if self.running() && reading.chat_id == chat_id => (number(Some(&reading.count)).max(f64::MIN) - 30.0).max(0.0),
                    _ => return,
                }
            };
            let after = if after.is_nan() { 0.0 } else { after };
            let mut options = json!({ "after": bk_base::json::number(after), "wait": seen.is_some() });
            if let (Some(seen), Some(map)) = (&seen, options.as_object_mut()) {
                map.insert("seen".to_owned(), seen.clone());
            }
            match self.inner.client.call("chat.read", &[chat_id.clone(), options]) {
                Ok(view) => {
                    {
                        let mut state = hold(&self.inner.state);
                        let Some(reading) = state.reading.as_mut().filter(|reading| reading.chat_id == chat_id) else { return };
                        seen = get(&view, "seen").cloned();
                        let messages = get(&view, "messages").and_then(Value::as_array).cloned().unwrap_or_default();
                        reading.messages = messages[messages.len().saturating_sub(30)..].to_vec();
                        reading.working = yes(get(&view, "working"));
                        reading.stream = get(&view, "stream").and_then(Value::as_str).unwrap_or("").to_owned();
                        reading.count = get(&view, "count").cloned().unwrap_or(Value::Null);
                    }
                    self.draw();
                }
                Err(_) => std::thread::sleep(Duration::from_millis(1500)),
            }
        }
    }

    fn read_chat(&self, id: Value, title: String, bot: Option<String>, count: Value) {
        {
            let mut state = hold(&self.inner.state);
            state.reading = Some(Reading { chat_id: id.clone(), title, bot, messages: Vec::new(), working: false, stream: String::new(), count });
        }
        self.draw();
        // Not one of the things a key waits for: it goes on for as long as the chat is on screen.
        let app = self.clone();
        std::thread::spawn(move || app.follow(id));
    }

    /// Opens the chat of a row of the Chats tab.
    fn read_row(&self, chat: &Value) {
        let bot = get(chat, "bot").and_then(Value::as_str).map(str::to_owned);
        self.read_chat(get(chat, "id").cloned().unwrap_or(Value::Null), show(get(chat, "title")), bot, get(chat, "messages").cloned().unwrap_or(Value::Null));
    }

    /// A question at the bottom of the screen. What was typed, or None for esc.
    fn ask(&self, question: &str, value: &str) -> Option<String> {
        let (reply, answer) = mpsc::channel();
        hold(&self.inner.state).prompt = Some(Prompt { question: question.to_owned(), value: value.to_owned(), reply });
        self.draw();
        answer.recv().unwrap_or(None)
    }

    fn confirm(&self, question: &str) -> bool {
        let answer = self.ask(&format!("{question} (y/n)"), "").unwrap_or_default();
        let answer = js::trim(&answer).to_lowercase();
        answer == "y" || answer == "yes"
    }

    fn chosen(&self) -> Option<Value> {
        hold(&self.inner.state).chosen().cloned()
    }

    /// What each key does. Each is one call to the service, then a look at what changed.
    fn action(&self, name: &str) -> Result<(), String> {
        let text = |value: &Value, key: &str| crate::jsv::cell(get(value, key));
        let id = |value: &Value| get(value, "id").cloned().unwrap_or(Value::Null);
        match name {
            "pair" => {
                let pairing = self.call("pair.start", vec![])?;
                let expires = datefmt::time(datefmt::millis(get(&pairing, "expiresAt")));
                let mut lines: Vec<String> = show(get(&pairing, "qr")).split('\n').map(str::to_owned).collect();
                lines.extend([
                    String::new(),
                    format!("Code   {}", show(get(&pairing, "code"))),
                    format!("Link   {}", show(get(&pairing, "url"))),
                    String::new(),
                    format!("Scan the code with Botkins on the phone, or type the address and the code. It works once, until {expires}."),
                    "Waiting for the phone… (esc closes this; the code stays open)".to_owned(),
                ]);
                hold(&self.inner.state).overlay = Some(Overlay { kind: "pair".to_owned(), lines });
            }
            "relay" => {
                let enabled = {
                    let state = hold(&self.inner.state);
                    let Some(status) = &state.status else { return Err("Cannot read properties of null (reading 'relay')".to_owned()) };
                    yes(crate::jsv::field(get(status, "relay"), "enabled"))
                };
                let relay = self.call("relay.set", vec![json!(!enabled)])?;
                self.say(format!("The relay is {}", if yes(get(&relay, "enabled")) { "on." } else { "off." }));
            }
            "rename" => {
                let Some(device) = self.chosen() else { return Ok(()) };
                let name = self.ask(&format!("New name for {}:", show(get(&device, "name"))), &text(&device, "name"));
                if let Some(name) = name.filter(|name| !js::trim(name).is_empty()) {
                    let renamed = self.call("devices.rename", vec![id(&device), json!(js::trim(&name))])?;
                    self.say(format!("Renamed to {}.", show(get(&renamed, "name"))));
                }
            }
            "person" => {
                let Some(device) = self.chosen() else { return Ok(()) };
                let Some(person) = self.ask(&format!("Who uses {}?", show(get(&device, "name"))), &text(&device, "person")) else { return Ok(()) };
                let set = self.call("devices.setPerson", vec![id(&device), json!(js::trim(&person))])?;
                let name = show(get(&device, "name"));
                self.say(if yes(get(&set, "person")) { format!("{name} is {}'s.", js::trim(&person)) } else { format!("{name} has no person's name.") });
            }
            "unpair" => {
                let Some(device) = self.chosen() else { return Ok(()) };
                if self.confirm(&format!("Unpair {}?", show(get(&device, "name")))) {
                    let gone = self.call("devices.remove", vec![id(&device)])?;
                    self.say(format!("Unpaired {}.", show(get(&gone, "name"))));
                }
            }
            "addBot" => {
                let Some(name) = self.ask("Name of the new bot:", "").filter(|name| !js::trim(name).is_empty()) else { return Ok(()) };
                let Some(role) = self.ask("Its role, in a few words:", "Assistant") else { return Ok(()) };
                let role = if js::trim(&role).is_empty() { "Assistant" } else { js::trim(&role) };
                let added = self.call("bots.add", vec![json!({ "name": js::trim(&name), "role": role })])?;
                self.say(format!("Added {}.", show(get(&added, "name"))));
            }
            "editBot" => {
                let Some(bot) = self.chosen() else { return Ok(()) };
                let Some(name) = self.ask("Name:", &text(&bot, "name")) else { return Ok(()) };
                let Some(role) = self.ask("Role:", &text(&bot, "role")) else { return Ok(()) };
                let Some(instructions) = self.ask("Instructions:", &text(&bot, "instructions")) else { return Ok(()) };
                let saved = self.call("bots.edit", vec![id(&bot), json!({ "name": name, "role": role, "instructions": instructions })])?;
                self.say(format!("Saved {}.", show(get(&saved, "name"))));
            }
            "model" => {
                let Some(bot) = self.chosen() else { return Ok(()) };
                let models = self.call("models", vec![])?;
                let models = models.as_array().cloned().unwrap_or_default();
                let refs: Vec<Value> = models.iter().take(6).map(|model| get(model, "ref").cloned().unwrap_or(Value::Null)).collect();
                let listed = crate::jsv::join(&refs, ", ");
                let current = match get(&bot, "model").filter(|model| yes(Some(model))) {
                    Some(model) => format!(
                        "{}{}",
                        if yes(get(model, "provider")) { format!("{}/", show(get(model, "provider"))) } else { String::new() },
                        show(get(model, "model"))
                    ),
                    None => String::new(),
                };
                let question = format!(
                    "Model for {} ({}{}; empty for the default):",
                    show(get(&bot, "name")),
                    if listed.is_empty() { "no provider is signed in".to_owned() } else { listed },
                    if models.len() > 6 { ", …" } else { "" }
                );
                if let Some(chosen) = self.ask(&question, &current) {
                    let saved = self.call("bots.edit", vec![id(&bot), json!({ "model": js::trim(&chosen) })])?;
                    self.say(format!("Saved {}.", show(get(&saved, "name"))));
                }
            }
            "removeBot" => {
                let Some(bot) = self.chosen() else { return Ok(()) };
                if self.confirm(&format!("Remove {} with its chats, routines and memory?", show(get(&bot, "name")))) {
                    let gone = self.call("bots.remove", vec![id(&bot)])?;
                    self.say(format!("Removed {}.", show(get(&gone, "name"))));
                }
            }
            "chatWith" => {
                let Some(bot) = self.chosen() else { return Ok(()) };
                let Some(message) = self.ask(&format!("Message for {}:", show(get(&bot, "name"))), "").filter(|message| !js::trim(message).is_empty()) else {
                    return Ok(());
                };
                let message = js::trim(&message).to_owned();
                let main = self.call("chat.main", vec![id(&bot)])?;
                let chat_id = get(&main, "chatId").cloned().unwrap_or(Value::Null);
                // A person typing in the screen is the yes to a script command.
                self.call("chat.send", vec![chat_id.clone(), json!(message), json!({ "agreed": true })])?;
                {
                    let mut state = hold(&self.inner.state);
                    state.tab = "Chats".to_owned();
                    state.selected = 0;
                }
                self.read_chat(chat_id, js::head(&message, 60).to_owned(), get(&bot, "name").and_then(Value::as_str).map(str::to_owned), json!(0));
            }
            "reply" => {
                let (chat_id, bot, row) = {
                    let state = hold(&self.inner.state);
                    match &state.reading {
                        Some(reading) => (reading.chat_id.clone(), reading.bot.clone(), None),
                        None => match state.chosen() {
                            Some(chat) => (
                                get(chat, "id").cloned().unwrap_or(Value::Null),
                                get(chat, "bot").and_then(Value::as_str).map(str::to_owned),
                                Some(chat.clone()),
                            ),
                            None => return Ok(()),
                        },
                    }
                };
                let question = format!("Message{}:", bot.as_ref().filter(|bot| !bot.is_empty()).map_or(String::new(), |bot| format!(" for {bot}")));
                let Some(message) = self.ask(&question, "").filter(|message| !js::trim(message).is_empty()) else { return Ok(()) };
                self.call("chat.send", vec![chat_id, json!(js::trim(&message)), json!({ "agreed": true })])?;
                let reading = hold(&self.inner.state).reading.is_some();
                if !reading && let Some(chat) = self.chosen().or(row) {
                    self.read_row(&chat);
                }
            }
            "stopChat" => {
                let target = {
                    let state = hold(&self.inner.state);
                    state.reading.as_ref().map(|reading| reading.chat_id.clone()).or_else(|| state.chosen().and_then(|chat| get(chat, "id").cloned()))
                };
                if let Some(chat) = target.filter(|chat| yes(Some(chat))) {
                    self.call("chat.stop", vec![chat])?;
                }
            }
            "runRoutine" => {
                let Some(routine) = self.chosen() else { return Ok(()) };
                let ran = self.call("routines.run", vec![id(&routine)])?;
                self.say(format!("{} is running.", show(get(&ran, "name"))));
            }
            "toggleRoutine" => {
                let Some(routine) = self.chosen() else { return Ok(()) };
                let on = yes(get(&routine, "enabled"));
                let changed = self.call(if on { "routines.pause" } else { "routines.resume" }, vec![id(&routine)])?;
                self.say(format!("{}{}", show(get(&changed, "name")), if on { " is paused." } else { " is on." }));
            }
            _ => {}
        }
        Ok(())
    }

    /// Runs the action of a key on a thread, then looks at what changed.
    fn run(&self, name: &'static str) {
        self.track(move |app| match app.action(name) {
            Ok(()) => app.refresh(),
            Err(error) => {
                app.fail(error);
                app.refresh();
            }
        });
    }

    // ---- The commands screen.

    fn open_menu(&self, state: &mut State) {
        let id = self.inner.menus.fetch_add(1, Ordering::SeqCst) + 1;
        state.menu = Some(Menu {
            id,
            level: Level::Areas,
            areas: areas_of(&self.inner.commands),
            selected: 0,
            view: View::State,
            row: 0,
            picked: 0,
            word: String::new(),
            leaves: Vec::new(),
            list: None,
            data: None,
            chosen: None,
            last: None,
            leaf: None,
            line: Default::default(),
        });
    }

    /// The state of the open area: what its list command says, read by running that command with --json.
    fn load_area_now(&self) {
        let Some(read) = self.inner.read.clone() else { return };
        let (id, word, path) = {
            let mut state = hold(&self.inner.state);
            let Some(menu) = state.menu.as_mut().filter(|menu| menu.level != Level::Areas) else { return };
            let Some(list) = menu.list else { return };
            if menu.data.is_none() {
                menu.data = Some(Data::Loading);
            }
            (menu.id, menu.word.clone(), menu.leaves[list].path.clone())
        };
        self.draw();
        let mut words = path;
        words.push("--json".to_owned());
        let result = read(&words);
        let value = serde_json::from_str::<Value>(&result.out).ok();
        let data = if result.exit != 0 {
            let said = value
                .as_ref()
                .and_then(|value| crate::jsv::at(value, &["error", "message"]))
                .filter(|message| !message.is_null())
                .map(|message| show(Some(message)));
            Data::Error(said.unwrap_or_else(|| {
                if js::trim(&result.err).is_empty() { format!("The command ended with exit code {}.", result.exit) } else { js::trim(&result.err).to_owned() }
            }))
        } else if let Some(value) = value {
            Data::Rows(rows_of(&value, (self.inner.now)()))
        } else {
            Data::Error("The command printed nothing that can be shown here. Run it with its own line.".to_owned())
        };
        {
            let mut state = hold(&self.inner.state);
            let Some(menu) = state.menu.as_mut().filter(|menu| menu.id == id && menu.word == word) else { return };
            if let Data::Rows(rows) = &data {
                menu.row = clamp(menu.row as i64, rows.rows.len().max(1));
            } else {
                menu.row = clamp(menu.row as i64, 1);
            }
            menu.data = Some(data);
        }
        self.draw();
    }

    fn load_area(&self) {
        self.track(|app| app.load_area_now());
    }

    fn open_area(&self, state: &mut State, at: usize) -> Option<Later> {
        let menu = state.menu.as_mut()?;
        let area = menu.areas.get(at)?.clone();
        let leaves = leaves_of(&area);
        menu.level = Level::Area;
        menu.word = area.word.clone();
        menu.list = list_of(&leaves);
        menu.leaves = leaves;
        menu.data = None;
        menu.view = View::State;
        menu.row = 0;
        menu.picked = 0;
        menu.chosen = None;
        menu.last = None;
        // An area that is one command (`status`) goes straight to its line.
        if area.node.run.is_some() {
            if let Some(leaf) = menu.leaves.first().cloned() {
                Self::open_command(menu, leaf);
            }
            return None;
        }
        if menu.list.is_none() {
            menu.view = View::Commands;
        }
        Some(Later::LoadArea)
    }

    fn open_command(menu: &mut Menu, leaf: Leaf) {
        // The row that the person picked in the state list gives its name to the line.
        let text = start_line(&leaf, menu.chosen.as_ref());
        menu.line.cursor = text.chars().count();
        menu.line.text = text;
        menu.leaf = Some(leaf);
        menu.level = Level::Command;
        menu.last = None;
    }

    /// Runs the line. The dashboard leaves its screen; the command has the terminal until it ends. The dashboard is away
    /// before this returns, so that whoever reads the keys stops before the command can ask for one.
    fn run_line(&self) {
        let parsed = {
            let state = hold(&self.inner.state);
            let Some(menu) = &state.menu else { return };
            split_line(&menu.line.text)
        };
        let words = match parsed {
            Ok(words) => words,
            Err(error) => return self.fail(error.to_owned()),
        };
        if words[0] == "tui" {
            return self.fail("The dashboard is open already.".to_owned());
        }
        let Some(exec) = self.inner.exec.clone() else { return self.fail("This dashboard cannot run a command.".to_owned()) };
        hold(&self.inner.state).away = true;
        self.track(move |app| {
            let code = exec(&words);
            hold(&app.inner.state).away = false;
            app.forget();
            {
                let mut state = hold(&app.inner.state);
                if let Some(menu) = state.menu.as_mut() {
                    let shown: Vec<String> = words
                        .iter()
                        .map(|word| {
                            if !word.is_empty() && word.chars().all(super::menu::is_plain) { word.clone() } else { js::stringify(&Value::from(word.as_str())) }
                        })
                        .collect();
                    menu.last = Some(Last { words: shown.join(" "), exit: code });
                }
            }
            app.draw();
            // What the command changed shows in the state again.
            app.refresh();
            app.load_area_now();
        });
    }

    /// Whether a command has the terminal, so that the dashboard reads no key.
    pub fn is_away(&self) -> bool {
        hold(&self.inner.state).away
    }

    /// One key on the commands screen.
    fn menu_key(&self, state: &mut State, key: &Key) -> Option<Later> {
        let up: i64 = if key.is("up") {
            -1
        } else if key.is("down") {
            1
        } else {
            0
        };
        let enter = key.is_enter();
        let level = state.menu.as_ref()?.level;
        if level == Level::Command {
            let menu = state.menu.as_mut()?;
            if enter {
                return Some(Later::RunLine);
            }
            edit_line(&mut menu.line, key);
            return None;
        }
        if level == Level::Areas {
            let menu = state.menu.as_mut()?;
            menu.selected = clamp(menu.selected as i64 + up, menu.areas.len());
            let at = menu.selected;
            return if enter { self.open_area(state, at) } else { None };
        }
        let menu = state.menu.as_mut()?;
        if key.is("tab") || key.is("left") || key.is("right") {
            if menu.list.is_some() {
                menu.view = if menu.view == View::State { View::Commands } else { View::State };
                menu.chosen = None;
            }
        } else if menu.view == View::State {
            let count = match &menu.data {
                Some(Data::Rows(data)) => data.rows.len(),
                _ => 0,
            };
            menu.row = clamp(menu.row as i64 + up, count);
            if enter && count > 0 {
                menu.view = View::Commands;
                if let Some(Data::Rows(data)) = &menu.data {
                    menu.chosen = data.rows.get(menu.row).cloned();
                }
            } else if key.ch == Some('r') {
                return Some(Later::LoadArea);
            }
        } else {
            menu.picked = clamp(menu.picked as i64 + up, menu.leaves.len());
            if enter && let Some(leaf) = menu.leaves.get(menu.picked).cloned() {
                Self::open_command(menu, leaf);
            }
        }
        None
    }

    /// Esc: one step back.
    fn menu_back(state: &mut State) {
        let Some(menu) = state.menu.as_mut() else { return };
        match menu.level {
            // An area that is one command has no screen of its own to go back to.
            Level::Command => menu.level = if menu.leaves.len() == 1 && menu.leaves[0].path.len() == 1 { Level::Areas } else { Level::Area },
            Level::Area => menu.level = Level::Areas,
            Level::Areas => state.menu = None,
        }
    }

    /// One key. True when the dashboard should close.
    pub fn key(&self, key: Key) -> bool {
        if key.ctrl && key.is("c") {
            return true;
        }
        let mut later: Option<Later> = None;
        {
            let mut state = hold(&self.inner.state);
            // A question being answered takes every key.
            if let Some(prompt) = state.prompt.as_mut() {
                if key.is_enter() {
                    if let Some(prompt) = state.prompt.take() {
                        let _ = prompt.reply.send(Some(prompt.value));
                    }
                } else if key.is("escape") {
                    if let Some(prompt) = state.prompt.take() {
                        let _ = prompt.reply.send(None);
                    }
                } else if key.is("backspace") {
                    prompt.value.pop();
                } else if key.ctrl && key.is("u") {
                    prompt.value.clear();
                } else if let Some(ch) = key.ch.filter(|ch| *ch >= ' ' && !key.ctrl) {
                    prompt.value.push(ch);
                }
                drop(state);
                self.draw();
                return false;
            }
            state.message.clear();
            state.error.clear();
            if key.is("escape") {
                if state.help {
                    state.help = false;
                } else if state.overlay.is_some() {
                    state.overlay = None;
                } else if state.menu.is_some() {
                    Self::menu_back(&mut state);
                } else if state.reading.is_some() {
                    state.reading = None;
                }
                drop(state);
                self.draw();
                return false;
            }
            if state.help || state.overlay.is_some() {
                // Any other key closes what is on top.
                state.help = false;
                state.overlay = None;
                drop(state);
                self.draw();
                return false;
            }
            if state.menu.is_some() {
                // In a line being written, `q` and `?` are letters.
                if state.menu.as_ref().is_some_and(|menu| menu.level != Level::Command) {
                    if key.ch == Some('q') {
                        return true;
                    }
                    if key.ch == Some('?') {
                        state.help = true;
                        drop(state);
                        self.draw();
                        return false;
                    }
                }
                later = self.menu_key(&mut state, &key);
            } else if key.ch == Some('q') {
                return true;
            } else if key.ch == Some(':') {
                self.open_menu(&mut state);
            } else if key.ch == Some('?') {
                state.help = true;
            } else if let Some(tab) = key.ch.filter(|ch| ('1'..='6').contains(ch)).and_then(|ch| ch.to_digit(10)) {
                state.tab = TABS[tab as usize - 1].to_owned();
                state.selected = 0;
                state.reading = None;
            } else if key.is("right") || key.is("tab") || key.is("left") {
                let here = TABS.iter().position(|tab| *tab == state.tab).unwrap_or(0);
                let next = if key.is("left") { (here + TABS.len() - 1) % TABS.len() } else { (here + 1) % TABS.len() };
                state.tab = TABS[next].to_owned();
                state.selected = 0;
                state.reading = None;
            } else if state.tab == "Logs" {
                let page = ((self.inner.size)().1 as i64 - 8).max(1);
                let step = match key.name.as_deref() {
                    Some("up") => Some(1),
                    Some("down") => Some(-1),
                    Some("pageup") => Some(page),
                    Some("pagedown") => Some(-page),
                    _ => None,
                };
                if key.ch == Some('f') {
                    state.follow = !state.follow;
                    state.scroll = 0;
                } else if let Some(step) = step {
                    state.follow = false;
                    let most = state.logs.len().saturating_sub(page as usize) as i64;
                    state.scroll = (state.scroll as i64 + step).min(most).max(0) as usize;
                }
            } else if key.is("up") {
                state.selected = state.selected.saturating_sub(1);
            } else if key.is("down") {
                state.selected = (state.selected + 1).min(state.list().len().saturating_sub(1));
            } else if key.is_enter() && state.tab == "Chats" && state.reading.is_none() && state.chosen().is_some() {
                later = state.chosen().cloned().map(Later::Read);
            } else {
                let name = if key.is("space") { Some("space".to_owned()) } else { key.ch.map(|ch| ch.to_string()) };
                let action = name.and_then(|name| binding(&state.tab, &name));
                if let Some(action) = action {
                    later = Some(Later::Action(action));
                }
            }
        }
        match later {
            Some(Later::LoadArea) => self.load_area(),
            Some(Later::RunLine) => self.run_line(),
            Some(Later::Action(name)) => {
                self.run(name);
                return false;
            }
            Some(Later::Read(chat)) => self.read_row(&chat),
            None => {}
        }
        self.draw();
        false
    }

    fn watch(&self) {
        while self.running() {
            let revision = hold(&self.inner.revision).clone();
            match self.inner.client.call("events.wait", &[revision]) {
                Ok(next) => {
                    *hold(&self.inner.revision) = get(&next, "revision").cloned().unwrap_or(Value::Null);
                    if self.running() {
                        self.refresh();
                    }
                    // A change from anywhere (a phone, a bot, a command) shows in the open area too.
                    let open = {
                        let state = hold(&self.inner.state);
                        !state.away && state.menu.as_ref().is_some_and(|menu| menu.level == Level::Area)
                    };
                    if self.running() && open {
                        self.load_area_now();
                    }
                }
                Err(_) => {
                    if self.running() {
                        let started = Instant::now();
                        self.refresh();
                        std::thread::sleep(Duration::from_secs(2).saturating_sub(started.elapsed()));
                    }
                }
            }
        }
    }

    fn tail(&self) {
        while self.running() {
            let cursor = hold(&self.inner.log_cursor).clone();
            let options = if yes(Some(&cursor)) { json!({ "after": cursor, "wait": true }) } else { json!({ "tail": 200 }) };
            match self.inner.client.call("logs.read", &[options]) {
                Ok(read) => {
                    if let Some(next) = get(&read, "next").filter(|next| yes(Some(next))) {
                        *hold(&self.inner.log_cursor) = next.clone();
                    }
                    let entries = get(&read, "entries").and_then(Value::as_array).cloned().unwrap_or_default();
                    if !entries.is_empty() {
                        {
                            let mut state = hold(&self.inner.state);
                            state.logs.extend(entries);
                            let over = state.logs.len().saturating_sub(MAX_LOGS);
                            state.logs.drain(..over);
                        }
                        self.draw();
                    }
                }
                Err(_) => {
                    *hold(&self.inner.log_cursor) = json!(0);
                    std::thread::sleep(Duration::from_secs(2));
                }
            }
        }
    }

    /// Starts asking the service, and keeps the screen up to date until [`stop`](Self::stop).
    pub fn start(&self) {
        self.inner.running.store(true, Ordering::SeqCst);
        self.refresh();
        let app = self.clone();
        std::thread::spawn(move || app.watch());
        let app = self.clone();
        std::thread::spawn(move || app.tail());
        // The clock moves the "running for" and "ago" texts.
        let app = self.clone();
        std::thread::spawn(move || {
            while app.running() {
                for _ in 0..50 {
                    std::thread::sleep(Duration::from_millis(100));
                    if !app.running() {
                        return;
                    }
                }
                app.refresh();
            }
        });
    }

    pub fn stop(&self) {
        self.inner.running.store(false, Ordering::SeqCst);
        let mut state = hold(&self.inner.state);
        state.reading = None;
        if let Some(prompt) = state.prompt.take() {
            let _ = prompt.reply.send(None);
        }
    }
}

/// The action a character does on a tab.
fn binding(tab: &str, key: &str) -> Option<&'static str> {
    let table: &[(&str, &'static str)] = match tab {
        "Overview" => &[("R", "relay"), ("p", "pair")],
        "Devices" => &[("p", "pair"), ("r", "rename"), ("s", "person"), ("x", "unpair")],
        "Bots" => &[("a", "addBot"), ("e", "editBot"), ("m", "model"), ("c", "chatWith"), ("x", "removeBot")],
        "Chats" => &[("c", "reply"), ("S", "stopChat")],
        "Routines" => &[("r", "runRoutine"), ("space", "toggleRoutine")],
        _ => &[],
    };
    table.iter().find(|(name, _)| *name == key).map(|(_, action)| *action)
}
