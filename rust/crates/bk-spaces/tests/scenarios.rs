//! Replays the scenarios of tests/golden/scenarios.json on the Rust spaces and the Rust board, and compares every step with what the
//! JavaScript did (tests/generate.mjs runs them on a real JavaScript Workspace, tests/scenario-js.mjs; the steps are in
//! tests/scenarios.mjs). A step is a call of a window or a device, a bot's panel, a tool of a turn, a file another part leaves. What it
//! answered, how it failed and what the workspace holds afterwards (spaces, panels, the board, the feed briefs, the chats about
//! spaces, what was sent to the engine, the folders of goals) must be the same, with ids and times normalised.

use std::{collections::HashMap, path::Path, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_cards::frames::{CreateOptions, Frames, UpdateOptions, frame_fields};
use bk_cards::{a2ui_host::A2ui, seams::Seams};
use bk_core::{Args, Begin, Call, Caller, Device, Headless, Opening, Registry, Tool, Turn, Use, Workspace};
use bk_spaces::{
    Spaces,
    board::{PostOpts, is_showing},
    install,
    space_events::SpaceEventQueue,
    spaces as sp,
};
use bk_state::{Bot, Chat, Docs, Run};
use engine::Scripted;
use regex::Regex;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

/// A model client that only writes down what it is sent (the spaces start chats and say the first words; no model answers them).
mod engine {
    use bk_base::{Map, Result, Value, json};
    use bk_core::{Engine, Sent, Workspace};
    use parking_lot::Mutex;
    use std::sync::Arc;

    #[derive(Default)]
    pub struct Scripted {
        pub sent: Mutex<Vec<Value>>,
    }

    impl Engine for Scripted {
        fn send(&self, _ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
            self.sent.lock().push(json!({"chat": chat, "text": text, "options": Value::Object(options)}));
            Ok(Sent::default())
        }
    }
}

// ── Names: ids, times and folders told apart from their values ─────────────────────────────────

struct Names {
    known: HashMap<String, String>,
    order: Vec<String>,
    count: usize,
    dir: String,
    uuid: Regex,
    space: Regex,
    goal: Regex,
    iso: Regex,
    millis: Regex,
    stamp: Regex,
    cut: Regex,
}

impl Names {
    fn new(dir: &str) -> Self {
        let pattern = |text: &str| Regex::new(text).expect("a pattern");
        Self {
            known: HashMap::new(),
            order: Vec::new(),
            count: 0,
            dir: dir.into(),
            uuid: pattern("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"),
            space: pattern("(?-u:\\b)([sn])_[a-z2-7]{10}(?-u:\\b)"),
            goal: pattern("(?-u:\\b)gol_[0-9A-Z]{26}(?-u:\\b)"),
            iso: pattern(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z"),
            millis: pattern("(?-u:\\b)[0-9]{13}(?-u:\\b)"),
            stamp: pattern(r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2} UTC|snapshot-[0-9]{4}-[0-9]{2}-[0-9]{2}"),
            cut: pattern("[0-9a-f]{8}-[0-9a-f-]*$"),
        }
    }

    fn name(&mut self, id: &str, as_: &str) {
        if !self.known.contains_key(id) {
            self.order.push(id.into());
        }
        self.known.insert(id.into(), as_.into());
    }

    fn named(&mut self, id: &str) -> String {
        if !self.known.contains_key(id) {
            self.count += 1;
            let name = format!("#{}", self.count);
            self.name(id, &name);
        }
        self.known[id].clone()
    }

    fn text(&mut self, value: &str) -> String {
        let mut text = if self.dir.is_empty() { value.to_owned() } else { value.replace(&self.dir, "<data>") };
        for pattern in [self.uuid.clone(), self.space.clone(), self.goal.clone()] {
            text = pattern.replace_all(&text, |found: &regex::Captures| self.named(&found[0])).into_owned();
        }
        text = self.iso.replace_all(&text, "<iso>").into_owned();
        text = self.millis.replace_all(&text, "T").into_owned();
        // The time a copy says it was made, to the minute, and the day in its name.
        text = self.stamp.replace_all(&text, "<stamp>").into_owned();
        // A title cut at 80 characters can end in the first part of an id.
        if let Some(cut) = self.cut.find(&text).map(|found| (found.start(), found.as_str().to_owned())) {
            let id = self.order.iter().find(|known| known.starts_with(&cut.1)).cloned();
            if let Some(id) = id {
                let name = self.known[&id].clone();
                text = format!("{}{name}", &text[..cut.0]);
            }
        }
        text
    }

    fn norm(&mut self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(self.text(text)),
            Value::Number(number) => match number.as_f64() {
                Some(f) if f > 1e12 && f < 1e14 => Value::String("T".into()),
                _ => value.clone(),
            },
            Value::Array(items) => Value::Array(items.iter().map(|item| self.norm(item)).collect()),
            Value::Object(map) => {
                let mut out = Map::new();
                for (key, item) in map {
                    let key = self.text(key);
                    let item = self.norm(item);
                    out.insert(key, item);
                }
                Value::Object(out)
            }
            other => other.clone(),
        }
    }
}

// ── The world a scenario runs in ───────────────────────────────────────────────────────────────

struct World {
    dir: TempDir,
    ws: Arc<Workspace>,
    registry: Registry,
    spaces: Arc<Spaces>,
    engine: Arc<Scripted>,
    names: Names,
    aliases: HashMap<String, String>,
    turns: HashMap<String, (Arc<Turn>, Vec<Tool>)>,
    alias_pattern: Regex,
}

fn starter_bots() -> Vec<Bot> {
    [
        ("pip", "Pip", "Everyday helper", "Help the user plan, write and think clearly.", "idle", "orbit"),
        ("scout", "Scout", "Research partner", "Help investigate questions. Distinguish evidence from inference.", "searching", "ripple"),
        ("patch", "Patch", "Coding companion", "Help write and explain maintainable software.", "coding", "clover"),
    ]
    .iter()
    .map(|(id, name, role, instructions, face, head)| {
        let mut bot = Bot {
            id: (*id).into(),
            name: (*name).into(),
            role: Some((*role).into()),
            instructions: Some((*instructions).into()),
            hidden: Some(false),
            ..Bot::default()
        };
        bot.extra.insert("face".into(), (*face).into());
        bot.extra.insert("look".into(), json!({"head": *head, "palette": "original"}));
        bot.extra.insert("access".into(), json!({"all": false, "projects": []}));
        bot
    })
    .collect()
}

/// A long text, a text of several parts and a time, as the steps of tests/scenarios.mjs write them.
fn expand(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(expand).collect()),
        Value::Object(map) => {
            if let Some(Value::Array(parts)) = map.get("$repeat") {
                let text = parts.first().and_then(Value::as_str).unwrap_or_default();
                return Value::String(text.repeat(parts.get(1).and_then(Value::as_u64).unwrap_or(0) as usize));
            }
            if let Some(Value::Array(parts)) = map.get("$join") {
                return Value::String(
                    parts
                        .iter()
                        .map(|part| match expand(part) {
                            Value::String(text) => text,
                            other => other.to_string(),
                        })
                        .collect(),
                );
            }
            if let Some(offset) = map.get("$now").and_then(Value::as_i64) {
                return Value::from(bk_base::now_ms() + offset);
            }
            Value::Object(map.iter().map(|(key, item)| (key.clone(), expand(item))).collect())
        }
        other => other.clone(),
    }
}

fn tree(root: &Path) -> Value {
    fn walk(path: &Path, rel: &str, out: &mut Map) {
        let Ok(read) = std::fs::read_dir(path) else { return };
        let mut names: Vec<String> = read.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in names {
            let full = path.join(&name);
            let item = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if full.is_dir() {
                walk(&full, &item, out);
            } else if let Ok(text) = std::fs::read_to_string(&full) {
                out.insert(item, text.into());
            }
        }
    }
    let mut out = Map::new();
    walk(root, "", &mut out);
    Value::Object(out)
}

/// The names of the files under a folder (not what they hold, and not the log files of a database that is open), folder by folder.
fn file_names(root: &Path) -> Value {
    fn walk(path: &Path, rel: &str, out: &mut Vec<Value>) {
        let Ok(read) = std::fs::read_dir(path) else { return };
        let mut names: Vec<String> = read.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in names {
            let item = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if path.join(&name).is_dir() {
                walk(&path.join(&name), &item, out);
            } else if !name.ends_with("-wal") && !name.ends_with("-shm") {
                out.push(item.into());
            }
        }
    }
    let mut out = Vec::new();
    walk(root, "", &mut out);
    Value::Array(out)
}

/// The files of the frames, named by the order the frames were made in (not by their random ids) and sorted.
fn frame_files(root: &Path, frames: &Value) -> Value {
    let mut names: Vec<String> = file_names(root)
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|name| {
            frames
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .fold(name.to_owned(), |named, (index, frame)| named.replace(frame.text("id").unwrap_or("-"), &format!("f{index}")))
        })
        .collect();
    names.sort();
    Value::from(names)
}

impl World {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let engine = Arc::new(Scripted::default());
        ws.put_engine(engine.clone());
        // No team yet, as the JavaScript test workspace has none: a copy of a space is then from "Owner".
        ws.set_team(Value::Null);
        let mut registry = Registry::default();
        ws.services.put(Arc::new(Frames::new(ws.dir())));
        ws.services.put(Arc::new(A2ui::new(Seams::default())));
        let spaces = install(&ws, &mut registry);
        ws.write().bots_mut().extend(starter_bots());
        let mut world = Self {
            names: Names::new(&ws.dir().to_string_lossy()),
            dir,
            ws,
            registry,
            spaces,
            engine,
            aliases: HashMap::new(),
            turns: HashMap::new(),
            alias_pattern: Regex::new(r"\{([A-Za-z][A-Za-z0-9_.]*)\}").expect("a pattern"),
        };
        for builtin in ["today", "feed", "ideas", "goals"] {
            let made = sp::ensure(&mut world.ws.write(), "owner");
            let id = made.at(builtin).text("id").unwrap_or_default().to_owned();
            world.alias(builtin, &id);
        }
        world
    }

    fn alias(&mut self, name: &str, id: &str) {
        self.aliases.insert(name.into(), id.into());
        self.names.name(id, name);
    }

    fn sub(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(
                self.alias_pattern
                    .replace_all(text, |found: &regex::Captures| self.aliases.get(&found[1]).cloned().unwrap_or_else(|| found[0].to_owned()))
                    .into_owned(),
            ),
            Value::Array(items) => Value::Array(items.iter().map(|item| self.sub(item)).collect()),
            Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), self.sub(item))).collect()),
            other => other.clone(),
        }
    }

    fn arg(&self, value: &Value) -> Value {
        self.sub(&expand(value))
    }

    fn alias_of(&self, name: &str) -> String {
        self.aliases.get(name).cloned().unwrap_or_else(|| name.to_owned())
    }

    /// One look at everything a step can change, in the order the apps read it.
    fn look(&self) -> Value {
        let state = self.ws.read();
        let chats: Map = state
            .chats()
            .iter()
            .map(|chat| {
                let mut out = Map::new();
                out.insert("botId".into(), chat.bot_id.clone().into());
                if let Some(title) = &chat.title {
                    out.insert("title".into(), title.clone().into());
                }
                if let Some(by) = &chat.created_by {
                    out.insert("createdBy".into(), by.clone().into());
                }
                if let Some(space) = &chat.space_id {
                    out.insert("spaceId".into(), space.clone().into());
                }
                for key in ["aboutPanelId", "panelRoutine", "panelProject"] {
                    if let Some(value) = chat.extra.get(key).filter(|value| !value.is_null()) {
                        out.insert(key.into(), value.clone());
                    }
                }
                out.insert("messages".into(), chat.messages.len().into());
                (chat.id.clone(), Value::Object(out))
            })
            .collect();
        json!({
            "spaces": state.docs(Docs::Spaces).to_vec(),
            "panels": state.docs(Docs::Panels).to_vec(),
            "board": if state.key("board").is_null() { json!([]) } else { state.key("board").clone() },
            "feedBriefs": if state.key("feedBriefs").is_null() { json!({}) } else { state.key("feedBriefs").clone() },
            "chats": Value::Object(chats),
            "sent": self.engine.sent.lock().clone(),
            "frames": if state.key("frames").is_null() { json!([]) } else { state.key("frames").clone() },
            "frameFiles": frame_files(&self.ws.dir().join("frames"), state.key("frames")),
            "goals": tree(&self.ws.dir().join("goals")),
            "revision": self.spaces.feed_brief_revision(),
        })
    }

    fn caller(person: Option<&str>) -> Caller {
        match person {
            None => Caller::local(),
            Some(person) => Caller { person: person.into(), device: Some(Device { id: "d1".into(), kind: "phone".into() }) },
        }
    }

    async fn call(&self, op: &Value) -> Result<Value> {
        let name = op.text("name").unwrap_or_default();
        let args = self.arg(op.at("args")).as_array().cloned().unwrap_or_default();
        let ws = &self.ws;
        match name {
            "board.post" => {
                let mut state = ws.write();
                let card = self.spaces.post(
                    ws,
                    &mut state,
                    args[0].as_str().unwrap_or_default(),
                    &args[1],
                    args.get(2).and_then(Value::as_str),
                    &PostOpts::from_extra(&json!({})),
                )?;
                Ok(card.at("id").clone())
            }
            "board.update" => {
                let mut state = ws.write();
                self.spaces.update_card(
                    ws,
                    &mut state,
                    args[0].as_str().unwrap_or_default(),
                    args[1].as_str().unwrap_or_default(),
                    &args[2],
                    &PostOpts::from_extra(&json!({})),
                )
            }
            "board.list" => {
                let state = ws.read();
                Ok(Value::Array(self.spaces.list_cards(&state, args[0].as_str().unwrap_or_default(), args.get(1).and_then(Value::as_str), None)))
            }
            "board.removeBot" => {
                let mut state = ws.write();
                self.spaces.remove_bot_cards(ws, &mut state, args[0].as_str().unwrap_or_default())?;
                Ok(Value::Null)
            }
            "spaces.context" => {
                let state = ws.read();
                let chat = state.chat(args[0].as_str().unwrap_or_default()).cloned().ok_or_else(|| Error::new("no chat"))?;
                Ok(self.spaces.context(ws, &state, &chat).into())
            }
            "link.ensure" => Ok(self.spaces.builtin_ids(&mut ws.write(), args[0].as_str().unwrap_or_default())),
            "link.snapshot" => {
                let state = ws.read();
                let id = args[0].as_str().unwrap_or_default();
                if !state.docs(Docs::Spaces).iter().any(|space| space.text("id") == Some(id)) {
                    return Ok(Value::Null);
                }
                let options = args.get(1).cloned().unwrap_or(Value::Null);
                let limit = options.number("limit").map_or(sp::COPY_BYTES, |limit| limit as usize);
                self.spaces.snapshot(ws, &state, id, options.text("from"), limit)
            }
            "link.release" => {
                self.spaces.member_removed(&mut ws.write(), args[0].as_str().unwrap_or_default());
                Ok(Value::Null)
            }
            "link.part" => Ok(self.spaces.part(&ws.read())),
            _ => {
                let call =
                    Call { ws: ws.clone(), method: name.into(), args: Args(args), caller: Self::caller(op.text("person")), cancel: CancellationToken::new() };
                let Some(answer) = self.registry.dispatch(call) else { return Err(Error::new(format!("no call {name}"))) };
                answer.await
            }
        }
    }

    fn seed(&self, op: &Value) {
        let mut state = self.ws.write();
        for (key, value) in self.arg(op.at("set")).as_object().into_iter().flatten() {
            let items = value.as_array().cloned();
            match (key.as_str(), items) {
                ("projects", Some(items)) => *state.docs_mut(Docs::Projects) = items,
                ("spaces", Some(items)) => *state.docs_mut(Docs::Spaces) = items,
                ("panels", Some(items)) => *state.docs_mut(Docs::Panels) = items,
                _ => *state.key_mut(key) = value.clone(),
            }
        }
    }

    async fn perform(&mut self, op: &Value) -> Result<Option<Value>> {
        match op.text("op").unwrap_or_default() {
            "call" => {
                let answer = self.call(op).await?;
                Ok(Some(answer))
            }
            "seed" => {
                self.seed(op);
                Ok(None)
            }
            "team" => {
                self.ws.set_team(self.arg(op.at("team")));
                Ok(None)
            }
            "ensure" => {
                let person = op.text("person").unwrap_or_default().to_owned();
                let made = sp::ensure(&mut self.ws.write(), &person);
                for builtin in ["today", "feed", "ideas", "goals"] {
                    let id = made.at(builtin).text("id").unwrap_or_default().to_owned();
                    self.alias(&format!("{person}.{builtin}"), &id);
                }
                Ok(None)
            }
            "chat" => {
                let id = bk_base::uuid();
                let chat = Chat {
                    id: id.clone(),
                    bot_id: op.text("bot").unwrap_or_default().into(),
                    title: Some(op.text("title").unwrap_or("New chat").into()),
                    time: bk_base::now_ms(),
                    created_by: op.text("createdBy").map(str::to_owned),
                    ..Chat::default()
                };
                self.ws.write().add_chat(chat);
                Ok(Some(id.into()))
            }
            "panel" => {
                // A panel as `Panels.write` leaves it, without the checks of what a bot sends (the same as tests/scenario-js.mjs).
                let args = self.arg(op.at("args"));
                let bot = op.text("bot").unwrap_or_default().to_owned();
                let id = bk_base::uuid();
                let result = {
                    let mut state = self.ws.write();
                    let space_id = args.text("space").map_or_else(|| self.alias_of("today"), str::to_owned);
                    let space = state
                        .docs(Docs::Spaces)
                        .iter()
                        .find(|space| space.text("id") == Some(space_id.as_str()))
                        .cloned()
                        .ok_or_else(|| Error::new("This space no longer exists."))?;
                    let frames = self.ws.services.get::<Frames>().ok_or_else(|| Error::new("no frames"))?;
                    let title = args.text("title").unwrap_or_default().to_owned();
                    let mut blocks = Vec::new();
                    for block in args.list("blocks") {
                        if block.text("type") != Some("html") {
                            blocks.push(block.clone());
                            continue;
                        }
                        let data = block.get("data");
                        let fields = frame_fields(block.at("html"), data)?;
                        let options =
                            CreateOptions { sqlite: block.yes("sqlite") || args.yes("sqlite"), versioned: true, title: Some(title.clone()), revision: Some(1) };
                        let frame = frames.create(&mut state, &format!("panel:{id}"), Some(&bot), &fields, &options)?;
                        let mut made = json!({"type": "html", "height": 320, "frame": frame});
                        if block.yes("sqlite") {
                            made.put("sqlite", true);
                        }
                        blocks.push(made);
                    }
                    let now = bk_base::now_ms();
                    let mut panel = json!({
                        "id": id, "key": args.at("key").clone(), "botId": bot, "chatId": self.alias_of(op.text("chat").unwrap_or_default()), "spaceId": space_id,
                        "size": "wide", "hidden": false, "revision": 1, "routine": null, "title": title, "updatedAt": now,
                    });
                    if let Some(by) = op.text("createdBy") {
                        panel.put("createdBy", by);
                    }
                    if blocks.iter().any(|block| block.text("type") == Some("html")) {
                        panel.put("frameRev", 1);
                    }
                    panel.put("blocks", Value::Array(blocks));
                    if args.has("state") {
                        panel.put("state", args.at("state").clone());
                        panel.put("stateRev", 1);
                    }
                    if !args.list("asks").is_empty() {
                        panel.put("asks", args.at("asks").clone());
                    }
                    state.docs_mut(Docs::Panels).push(panel);
                    sp::touch(&mut state, &space_id, now);
                    json!({"key": args.at("key").clone(), "revision": 1, "title": args.at("title").clone(), "space": space.at("name").clone()})
                };
                if let Some(name) = op.text("as") {
                    self.alias(name, &id);
                }
                Ok(Some(result))
            }
            "panelUpdate" => {
                // A new build of a panel's page: the same frame, a new version (panels.mjs `storeFrames`).
                let panel_id = self.alias_of(op.text("panel").unwrap_or_default());
                let mut state = self.ws.write();
                let panel =
                    state.docs(Docs::Panels).iter().find(|panel| panel.text("id") == Some(panel_id.as_str())).cloned().ok_or_else(|| Error::new("no panel"))?;
                let frame = panel
                    .list("blocks")
                    .iter()
                    .find(|block| block.text("type") == Some("html"))
                    .and_then(|block| block.text("frame").map(str::to_owned))
                    .ok_or_else(|| Error::new("no page"))?;
                let frames = self.ws.services.get::<Frames>().ok_or_else(|| Error::new("no frames"))?;
                let html = self.arg(op.at("html"));
                let data = self.arg(op.at("data"));
                let fields = frame_fields(&html, Some(&data))?;
                let title = op.text("title").unwrap_or_default().to_owned();
                let revision = panel.number("revision").unwrap_or(0.0) as i64;
                let options = UpdateOptions {
                    sqlite: op.yes("sqlite"),
                    title: Some(title.clone()),
                    revision: Some(revision + 1),
                    previous_title: panel.text("title").map(str::to_owned),
                    previous_revision: Some(revision),
                };
                frames.update(&mut state, &frame, &fields, &options)?;
                let now = bk_base::now_ms();
                if let Some(held) = state.docs_mut(Docs::Panels).iter_mut().find(|item| item.text("id") == Some(panel_id.as_str())) {
                    held.put("title", title);
                    held.put("revision", revision + 1);
                    held.put("frameRev", panel.number("frameRev").unwrap_or(0.0) as i64 + 1);
                    held.put("updatedAt", now);
                }
                sp::touch(&mut state, panel.text("spaceId").unwrap_or_default(), now);
                Ok(None)
            }
            "file" => {
                let path = self.ws.dir().join(self.arg(op.at("path")).as_str().unwrap_or_default());
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent).map_err(|error| Error::new(error.to_string()))?;
                }
                let text = self.arg(op.at("text"));
                std::fs::write(&path, text.as_str().unwrap_or_default()).map_err(|error| Error::new(error.to_string()))?;
                Ok(None)
            }
            "message" => {
                let chat = self.alias_of(op.text("chat").unwrap_or_default());
                let mut state = self.ws.write();
                if let Some(held) = state.chat_mut(&chat) {
                    held.messages.push(bk_state::Message {
                        role: op.text("role").unwrap_or("user").into(),
                        text: op.text("text").map(str::to_owned),
                        time: Some(bk_base::now_ms()),
                        ..bk_state::Message::default()
                    });
                }
                Ok(None)
            }
            "migrate" => {
                sp::migrate_spaces(&mut self.ws.write());
                Ok(None)
            }
            "turn" => {
                let chat = self.alias_of(op.text("chat").unwrap_or_default());
                let bot = op.text("bot").unwrap_or_default().to_owned();
                let name = op.text("as").unwrap_or_default().to_owned();
                let run_id = format!("r-{name}");
                let turn = Turn::new(&self.ws, Begin { chat_id: chat.clone(), run_id: run_id.clone(), bot_id: bot.clone(), ..Begin::default() });
                {
                    let mut state = self.ws.write();
                    state.add_run(Run { id: run_id, chat_id: chat, bot_id: Some(bot), time: bk_base::now_ms(), status: "Working".into(), ..Run::default() });
                    if !self.ws.active.begin(&mut state, &turn) {
                        return Err(Error::new("the chat is busy"));
                    }
                }
                let tools: Vec<Tool> = self.registry.tool_sources().iter().flat_map(|source| source.tools(&self.ws, &turn)).collect();
                self.turns.insert(name, (turn, tools));
                Ok(None)
            }
            "endTurn" => {
                let (turn, _) = &self.turns[op.text("turn").unwrap_or_default()];
                if op.yes("stop") {
                    turn.state().stopped = true;
                } else {
                    self.ws.active.end(&mut self.ws.write(), turn);
                    turn.state().ended = true;
                }
                Ok(None)
            }
            "tool" => {
                let (turn, tools) = &self.turns[op.text("turn").unwrap_or_default()];
                if op.yes("names") {
                    return Ok(Some(Value::Array(tools.iter().map(|tool| Value::from(tool.name.clone())).collect())));
                }
                let name = op.text("name").unwrap_or_default();
                let Some(tool) = tools.iter().find(|tool| tool.name == name) else { return Err(Error::new(format!("no tool {name}"))) };
                let used =
                    Use { ws: self.ws.clone(), turn: turn.clone(), call_id: "c".into(), args: self.arg(op.at("args")), cancel: CancellationToken::new() };
                match tool.run(used).await? {
                    bk_core::Answer::Json(value) | bk_core::Answer::Whole(value) => Ok(Some(value)),
                    bk_core::Answer::Text(text) => Ok(Some(serde_json::from_str(&text).unwrap_or(Value::String(text)))),
                }
            }
            "look" => Ok(None),
            other => Err(Error::new(format!("no op {other}"))),
        }
    }

    /// One step as the trace of the JavaScript tells it: `{ s, answer?, error?, look? }`.
    async fn step(&mut self, op: &Value) -> Value {
        let mut out = Map::new();
        let mut label = op.text("op").unwrap_or_default().to_owned();
        if let Some(name) = op.text("name") {
            label.push(' ');
            label.push_str(name);
        }
        if let Some(note) = op.text("note") {
            label.push_str(&format!(" ({note})"));
        }
        out.insert("s".into(), label.into());
        match self.perform(op).await {
            Err(error) => {
                let message = self.names.text(&error.to_string());
                out.insert("error".into(), message.into());
            }
            Ok(Some(answer)) if !answer.is_null() => {
                if let Some(name) = op.text("as") {
                    let id = match &answer {
                        Value::String(id) => Some(id.clone()),
                        Value::Object(_) => answer.text("id").or_else(|| answer.text("chatId")).map(str::to_owned),
                        _ => None,
                    };
                    if let Some(id) = id {
                        self.alias(name, &id);
                    }
                }
                let normal = self.names.norm(&answer);
                out.insert("answer".into(), normal);
            }
            Ok(_) => {}
        }
        // What the step started in the background (a chat taken away, a first message) is done before the workspace is looked at.
        // A note after another is a newer one, as in the recording.
        let pause = if op.text("name") == Some("goalNoteSave") { 20 } else { 5 };
        tokio::time::sleep(std::time::Duration::from_millis(pause)).await;
        if op.text("op") == Some("look") || op.yes("look") {
            let look = self.look();
            let normal = self.names.norm(&look);
            out.insert("look".into(), normal);
        }
        Value::Object(out)
    }
}

// ── Comparing ──────────────────────────────────────────────────────────────────────────────────

/// A value as the JavaScript would write it: whole floats are integers, and the objects' fields in any order.
fn canon(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(f) if number.is_f64() && f.fract() == 0.0 && f.abs() < 1e15 => Value::from(f as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(canon).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|key| (key.clone(), canon(&map[key]))).collect())
        }
        other => other.clone(),
    }
}

fn short(value: &Value) -> String {
    let text = value.to_string();
    if text.chars().count() > 500 { format!("{}…", text.chars().take(500).collect::<String>()) } else { text }
}

fn differences(path: &str, expected: &Value, got: &Value, out: &mut Vec<String>) {
    match (expected, got) {
        (Value::Object(a), Value::Object(b)) => {
            for (key, value) in a {
                match b.get(key) {
                    Some(other) => differences(&format!("{path}.{key}"), value, other, out),
                    None => out.push(format!("{path}.{key}: expected {} but it is missing", short(value))),
                }
            }
            for (key, value) in b {
                if !a.contains_key(key) {
                    out.push(format!("{path}.{key}: not expected, got {}", short(value)));
                }
            }
        }
        (Value::Array(a), Value::Array(b)) if a.len() == b.len() => {
            for (index, (x, y)) in a.iter().zip(b).enumerate() {
                differences(&format!("{path}[{index}]"), x, y, out);
            }
        }
        _ if canon(expected) == canon(got) => {}
        _ => out.push(format!("{path}: expected {} but got {}", short(expected), short(got))),
    }
}

async fn replay(scenario: &Value) -> (usize, Vec<String>) {
    let mut world = World::new();
    let name = scenario.text("name").unwrap_or_default().to_owned();
    let (mut steps, mut failures) = (0, Vec::new());
    let expected = scenario.at("trace").at("steps").as_array().cloned().unwrap_or_default();
    for (index, (op, want)) in scenario.at("steps").as_array().cloned().unwrap_or_default().iter().zip(&expected).enumerate() {
        let got = world.step(op).await;
        steps += 1;
        let mut found = Vec::new();
        differences(
            "",
            &json!({"answer": want.at("answer").clone(), "error": want.at("error").clone(), "look": want.at("look").clone()}),
            &json!({"answer": got.at("answer").clone(), "error": got.at("error").clone(), "look": got.at("look").clone()}),
            &mut found,
        );
        for line in found {
            failures.push(format!("{name} #{index} {}{line}", want.text("s").unwrap_or_default()));
        }
        // What follows a difference rests on it: only the first step that differs is told.
        if !failures.is_empty() && std::env::var("SCENARIO_ALL_STEPS").is_err() {
            break;
        }
    }
    if failures.is_empty() {
        let look = world.look();
        let normal = world.names.norm(&look);
        let mut found = Vec::new();
        differences("", scenario.at("trace").at("final"), &normal, &mut found);
        failures.extend(found.into_iter().map(|line| format!("{name} final {line}")));
    }
    drop(world.dir);
    (steps, failures)
}

fn golden() -> Vec<Value> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden/scenarios.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_rust_spaces_do_what_the_javascript_spaces_did() {
    let scenarios = golden();
    assert!(!scenarios.is_empty(), "the golden file has scenarios");
    let only = std::env::var("SCENARIO").ok();
    let (mut steps, mut failures) = (0, Vec::new());
    let places = Arc::new(tokio::sync::Semaphore::new(4));
    let mut running = tokio::task::JoinSet::new();
    for scenario in scenarios.iter().filter(|scenario| only.as_deref().is_none_or(|only| scenario.text("name") == Some(only))) {
        let (scenario, places) = (scenario.clone(), places.clone());
        running.spawn(async move {
            let _place = places.acquire().await.expect("a place");
            replay(&scenario).await
        });
    }
    while let Some(done) = running.join_next().await {
        let (count, found) = done.expect("a replay");
        steps += count;
        failures.extend(found);
    }
    failures.sort();
    eprintln!("{} scenarios, {steps} steps compared", scenarios.len());
    assert!(failures.is_empty(), "{} differences:\n{}", failures.len(), failures.iter().take(40).cloned().collect::<Vec<_>>().join("\n"));
}

// ── The tests of desktop/test/board.test.mjs and headless-space-events.test.mjs, as they were written ──

fn post(world: &World, bot: &str, card: Value) -> Result<Value> {
    world.spaces.post(&world.ws, &mut world.ws.write(), bot, &card, None, &PostOpts::from_extra(&json!({})))
}

fn item_of(world: &World, id: &str) -> Value {
    bk_spaces::board::item(&world.ws.read(), id).expect("the item")
}

#[tokio::test]
async fn bots_post_feed_items_ideas_and_goals_with_validated_fields() {
    let world = World::new();
    let feed =
        post(&world, "pip", json!({"kind": "feed", "title": " Rates fell ", "body": "Mortgage rates dropped.", "links": [{"url": "https://example.com/a"}]}))
            .expect("a card");
    assert_eq!(feed.text("title"), Some("Rates fell"));
    assert_eq!(feed.at("links"), &json!([{"url": "https://example.com/a", "title": "example.com"}]));
    assert_eq!((feed.text("status"), feed.yes("read")), (Some("open"), false));
    assert_eq!(post(&world, "pip", json!({"kind": "goal", "title": "Run 5k"})).expect("a goal").text("category"), Some("other"));
    assert_eq!(post(&world, "pip", json!({"kind": "goal", "title": "Save", "category": "finance"})).expect("a goal").text("category"), Some("finance"));
    assert_eq!(post(&world, "pip", json!({"kind": "idea", "title": "Try a walk"})).expect("an idea").get("category"), None);
    for (card, said) in [
        (json!({"kind": "note", "title": "x"}), "feed, idea or goal"),
        (json!({"kind": "feed", "title": ""}), "Invalid title"),
        (json!({"kind": "goal", "title": "x", "category": "chores"}), "goal categories"),
        (json!({"kind": "feed", "title": "x", "links": [{"url": "file:///etc/passwd"}]}), "http or https"),
    ] {
        let error = post(&world, "pip", card).expect_err("a refusal").to_string();
        assert!(error.contains(said), "{error} should say {said}");
    }
    assert!(post(&world, "nope", json!({"kind": "feed", "title": "x"})).expect_err("a refusal").to_string().contains("Unknown bot"));
    assert_eq!(world.ws.read().key("board").as_array().map(Vec::len), Some(4));
}

#[tokio::test]
async fn the_persons_answers_change_status_rating_and_snooze() {
    let world = World::new();
    let act = |id: &str, action: &str, value: Value| world.spaces.act(&world.ws, &mut world.ws.write(), id, action, &value, None);
    let feed = post(&world, "pip", json!({"kind": "feed", "title": "News"})).expect("a card");
    let feed_id = feed.text("id").expect("an id").to_owned();
    act(&feed_id, "read", Value::Null).expect("read");
    assert!(item_of(&world, &feed_id).yes("read"));
    act(&feed_id, "down", "Too frequent".into()).expect("down");
    let down = item_of(&world, &feed_id);
    assert_eq!((down.text("rating"), down.text("reason"), down.text("status")), (Some("down"), Some("Too frequent"), Some("cleared")));
    assert!(act(&feed_id, "down", "Boring".into()).expect_err("a refusal").to_string().contains("Unknown reason"));
    let idea = post(&world, "pip", json!({"kind": "idea", "title": "Learn piano", "body": "15 minutes a day"})).expect("an idea");
    let idea_id = idea.text("id").expect("an id").to_owned();
    let goal_id = act(&idea_id, "goal", "interests".into()).expect("goal").expect("a new id");
    let (idea, goal) = (item_of(&world, &idea_id), item_of(&world, &goal_id));
    assert_eq!((idea.text("answer"), idea.text("status")), (Some("goal"), Some("done")));
    assert_eq!(
        (goal.text("kind"), goal.text("title"), goal.text("category"), goal.text("body")),
        (Some("goal"), Some("Learn piano"), Some("interests"), Some("15 minutes a day"))
    );
    act(&goal_id, "notToday", Value::Null).expect("snooze");
    let goal = item_of(&world, &goal_id);
    let until = goal.number("snoozedUntil").expect("a time") as i64;
    assert_eq!(until, bk_spaces::board::next_midnight(bk_base::now_ms()));
    assert!(!is_showing(&goal, bk_base::now_ms()));
    assert!(is_showing(&goal, until), "a snoozed goal shows again tomorrow");
    act(&goal_id, "done", Value::Null).expect("done");
    assert!(!is_showing(&item_of(&world, &goal_id), until));
    act(&goal_id, "reopen", Value::Null).expect("reopen");
    assert!(is_showing(&item_of(&world, &goal_id), bk_base::now_ms()));
    let yes = post(&world, "pip", json!({"kind": "idea", "title": "Call mom"})).expect("an idea");
    let yes_id = yes.text("id").expect("an id").to_owned();
    act(&yes_id, "yes", Value::Null).expect("yes");
    let yes = item_of(&world, &yes_id);
    assert_eq!((yes.text("answer"), yes.text("status")), (Some("yes"), Some("done")));
    assert!(act(&goal_id, "yes", Value::Null).expect_err("a refusal").to_string().contains("Only ideas"));
    assert!(act(&yes_id, "notToday", Value::Null).expect_err("a refusal").to_string().contains("Only goals"));
    act(&yes_id, "delete", Value::Null).expect("delete");
    assert!(bk_spaces::board::item(&world.ws.read(), &yes_id).expect_err("gone").to_string().contains("no longer exists"));
}

/// The call of the app does in two steps what `act` does in one.
#[tokio::test]
async fn a_retired_idea_is_opened_again_by_the_call_and_stays_open() {
    let world = World::new();
    let idea = post(&world, "pip", json!({"kind": "idea", "title": "Learn piano"})).expect("an idea");
    let id = idea.text("id").expect("an id").to_owned();
    let reopen = json!({"op": "call", "name": "boardAct", "args": [id, "reopen"]});
    let retire = || {
        let mut state = world.ws.write();
        let card =
            state.key_mut("board").as_array_mut().and_then(|cards| cards.iter_mut().find(|card| card.text("id") == Some(id.as_str()))).expect("the card");
        card.put("status", "retired");
        card.put("retiredReason", "event_passed");
        card.put("expiresAt", 1);
    };
    retire();
    assert_eq!(world.call(&reopen).await.expect("opened"), Value::Null);
    let open = item_of(&world, &id);
    assert_eq!((open.text("status"), open.has("retiredReason"), open.truthy("autoRetirePaused")), (Some("open"), false, true));
    assert!(open.number("expiresAt").is_some_and(|at| at as i64 > bk_base::now_ms()), "it isn't retired again on the next day");
    // One that isn't retired is opened as ever.
    world.spaces.act(&world.ws, &mut world.ws.write(), &id, "done", &Value::Null, None).expect("done");
    world.call(&reopen).await.expect("opened");
    assert_eq!(item_of(&world, &id).text("status"), Some("open"));
    // And one that is retired in between still comes back.
    retire();
    world.spaces.act(&world.ws, &mut world.ws.write(), &id, "reopen", &Value::Null, None).expect("opened");
    assert_eq!(item_of(&world, &id).text("status"), Some("open"));
}

#[tokio::test]
async fn bots_list_and_update_only_their_own_items_and_old_open_items_roll_off() {
    let world = World::new();
    let mine = post(&world, "pip", json!({"kind": "feed", "title": "Mine"})).expect("a card");
    let theirs = post(&world, "scout", json!({"kind": "feed", "title": "Theirs"})).expect("a card");
    let (mine_id, theirs_id) = (mine.text("id").expect("an id").to_owned(), theirs.text("id").expect("an id").to_owned());
    world.spaces.act(&world.ws, &mut world.ws.write(), &mine_id, "up", &Value::Null, None).expect("up");
    let listed = world.spaces.list_cards(&world.ws.read(), "pip", None, None);
    assert_eq!(
        listed.iter().map(|card| (card.text("title").unwrap_or_default().to_owned(), card.text("rating").map(str::to_owned))).collect::<Vec<_>>(),
        vec![("Mine".to_owned(), Some("up".to_owned()))]
    );
    let opts = PostOpts::from_extra(&json!({}));
    let hijack = world.spaces.update_card(&world.ws, &mut world.ws.write(), "pip", &theirs_id, &json!({"title": "Hijack"}), &opts);
    assert!(hijack.expect_err("a refusal").to_string().contains("your own items"));
    world
        .spaces
        .update_card(&world.ws, &mut world.ws.write(), "pip", &mine_id, &json!({"title": "Mine, revised", "status": "done"}), &opts)
        .expect("an update");
    let mine = item_of(&world, &mine_id);
    assert_eq!((mine.text("title"), mine.text("status")), (Some("Mine, revised"), Some("done")));
    for index in 0..61 {
        post(&world, "pip", json!({"kind": "idea", "title": format!("Idea {index}")})).expect("an idea");
    }
    let state = world.ws.read();
    let board = state.key("board").as_array().cloned().unwrap_or_default();
    let open =
        board.iter().filter(|card| card.text("botId") == Some("pip") && card.text("kind") == Some("idea") && card.text("status") == Some("open")).count();
    assert_eq!(open, 60);
    assert_eq!(board.iter().find(|card| card.text("title") == Some("Idea 0")).and_then(|card| card.text("status")), Some("cleared"));
}

#[tokio::test]
async fn board_tools_act_for_the_calling_bot_only_during_its_live_turn() {
    let mut world = World::new();
    if let Some(id) = world.perform(&json!({"op": "chat", "bot": "pip", "as": "c1"})).await.expect("a chat") {
        world.alias("c1", id.as_str().unwrap_or_default());
    }
    world.perform(&json!({"op": "turn", "chat": "c1", "bot": "pip", "as": "t1"})).await.expect("a turn");
    let posted = world
        .perform(&json!({"op": "tool", "turn": "t1", "name": "board_post", "args": {"kind": "goal", "title": "Sleep by 11", "category": "health"}}))
        .await
        .expect("a post")
        .expect("an answer");
    assert_eq!(item_of(&world, posted.text("posted").expect("an id")).text("botId"), Some("pip"));
    let listed = world.perform(&json!({"op": "tool", "turn": "t1", "name": "board_list", "args": {"kind": "goal"}})).await.expect("a list").expect("an answer");
    assert_eq!(listed.at("0").text("title").or_else(|| listed[0].text("title")), Some("Sleep by 11"));
    world.perform(&json!({"op": "endTurn", "turn": "t1", "stop": true})).await.expect("a stop");
    let late = world.perform(&json!({"op": "tool", "turn": "t1", "name": "board_post", "args": {"kind": "feed", "title": "Late"}})).await;
    assert!(late.expect_err("a refusal").to_string().contains("no longer active"));
}

#[test]
fn the_queue_of_space_events_keeps_the_newest_fifty_and_a_look_takes_twenty() {
    use bk_spaces::space_events::{LOOK_LIMIT, QUEUE_LIMIT};
    assert_eq!((QUEUE_LIMIT, LOOK_LIMIT), (50, 20));
    let mut queue = SpaceEventQueue::default();
    for n in 0..QUEUE_LIMIT + 10 {
        queue.add(json!({"spaceId": "s_one", "label": format!("Change {n}")}));
    }
    let taken = queue.take(None);
    assert_eq!(taken.len(), QUEUE_LIMIT);
    assert_eq!((taken[0].text("label"), taken.last().and_then(|event| event.text("label"))), (Some("Change 10"), Some("Change 59")), "the oldest were dropped");
    assert!(queue.take(None).is_empty(), "taken once");
}
