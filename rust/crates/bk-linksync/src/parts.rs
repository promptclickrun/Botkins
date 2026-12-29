//! The parts of the workspace, each with a version, as an owner's device with admin mode on has
//! them. What other devices get is cut from these.
//!
//! A part is made again only when something it shows changed: the workspace says what did. While a
//! reply is written that is the reply's text and nothing else, however large the workspace is.
//!
//! Follows `baseParts` in desktop/desktop/link/parts.mjs and `rebuild` in server.mjs.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Json, JsonMut, Map, Value, js, json};
use bk_core::{Marks, OWNER, Workspace};
use bk_engine::{Beside, TurnEngine, ready_to_show};
use bk_linkextras::{ChatRow, ChatRows, Part};
use bk_state::{Chat, Doc, Docs, Run, State};
use bk_team::views;
use indexmap::IndexMap;

use crate::{
    inbox::Inbox,
    side::Side,
    summaries::{CHAT_PAGE, Looks, Page, RUN_LIST, chat_summary, made_run, page_ahead, quiet_live, run_summary},
    turns::{Moved, Turns},
};

/// What the state itself says, when no feature shows it in another way.
const PLAIN: [&str; 14] = [
    "bots",
    "sections",
    "templates",
    "panels",
    "tasks",
    "workflows",
    "workflowRuns",
    "projects",
    "board",
    "skills",
    "spaces",
    "channels",
    "improvement",
    "settings",
];

/// What the Link itself says. The window has a field of its own by some of these names.
const OF_LINK: [&str; 6] = ["meta", "team", "phones", "host", "asks", "credentials"];
/// The same, when no feature shows it.
const OF_LINK_ELSE: [&str; 2] = ["voice", "typing"];

/// The text of a reply that is being written, by where a device is in it.
#[derive(Clone, Debug, Default)]
pub struct Text {
    pub id: String,
    /// Opaque host identity of the stream, distinct from its text cursor.
    pub part: Option<(String, String)>,
    pub stream: String,
    pub thinking: String,
    /// The run it is the reply of, and the place of the last message that was cut from it.
    pub run: Option<String>,
    pub boundary: i64,
    /// The same without thoughts, for a device that doesn't show them in the reply.
    pub reply: Option<Box<Text>>,
    /// The same for a device that draws the thoughts from the reasoning it follows.
    pub projected: Option<Box<Text>>,
    /// Where those thoughts are: `{ run, botId? }`.
    pub preview: Option<Value>,
}

/// The thoughts of a working run: `{ run, items: [{ id, text, started, finished?, botId? }] }`.
#[derive(Clone, Debug)]
pub struct Reasoning {
    pub version: i64,
    pub snapshot: Arc<Value>,
}

/// How long the state may be held before the log says what for, as `bk_state` says at which place.
const LONG: Duration = Duration::from_millis(250);

/// The steps of so many turns that changed are read while the state is held: most are in memory.
const FEW: usize = 4;

/// The rows of so many chats are made at a time when everything is made for the first time: what is read for them stays in
/// memory until then.
const AT_ONCE: usize = 200;

/// What changes with every word of a turn. It is taken in the same moment as the open chats, so that what a bot writes is on a phone
/// either there or in the message it became, and never in both or in neither.
pub const LIVE: [&str; 2] = ["live", "stream"];

/// What the time went into while the state was held.
struct Spent {
    begun: Instant,
    last: Instant,
    on: Vec<(&'static str, Duration)>,
}

impl Spent {
    fn new() -> Self {
        let now = Instant::now();
        Self { begun: now, last: now, on: Vec::new() }
    }

    fn on(&mut self, what: &'static str) {
        let now = Instant::now();
        self.on.push((what, now - self.last));
        self.last = now;
    }

    /// The largest pieces, and the marks that asked for them. Names of fields and counts only.
    fn over(mut self, marks: &Marks, first: bool, all: usize) {
        let took = self.begun.elapsed();
        if took < LONG && !tracing::enabled!(tracing::Level::DEBUG) {
            return;
        }
        self.on.sort_by_key(|(_, took)| std::cmp::Reverse(*took));
        let pieces: Vec<String> = self.on.iter().take(4).map(|(what, took)| format!("{what} {} ms", took.as_millis())).collect();
        let why: Vec<&str> =
            if first { vec!["first"] } else { PLAIN.into_iter().chain(["chats", "runs", "live", "proactive"]).filter(|name| marks.has(name)).collect() };
        let said = format!("the parts took {} ms: {}; {all} chats, for {}", took.as_millis(), pieces.join(", "), why.join(", "));
        if took < LONG { tracing::debug!("{said}") } else { tracing::warn!("[slow] {said}") }
    }
}

/// The fields of the workspace the parts are made of, and when each changed last.
#[derive(Default)]
struct Fields {
    clock: u64,
    held: HashMap<&'static str, (u64, Value)>,
}

impl Fields {
    fn put(&mut self, name: &'static str, value: Value) {
        if self.held.get(name).is_some_and(|(_, held)| *held == value) {
            return;
        }
        self.clock += 1;
        self.held.insert(name, (self.clock, value));
    }

    /// Makes the fields again that changed: those that are [`LIVE`] and what waits for the person, or all others.
    fn refresh(&mut self, ws: &Arc<Workspace>, state: &State, marks: &Marks, spent: &mut Spent, live: bool) {
        let shown = ws.registry().shown();
        // What waits is marked with who asked while the state is held, so it has to be there by then.
        let now = |field: &bk_core::Shown| field.name == "requests" || field.from.iter().any(|from| LIVE.contains(from));
        for field in shown.iter().filter(|field| !OF_LINK.contains(&field.name) && now(field) == live) {
            if !self.held.contains_key(field.name) || field.from.iter().any(|from| marks.has(from)) {
                self.put(field.name, (field.make)(ws, state));
                spent.on(field.name);
            }
        }
        if live {
            return;
        }
        for name in PLAIN.into_iter().filter(|name| !shown.iter().any(|field| field.name == *name)) {
            if !self.held.contains_key(name) || marks.has(name) {
                self.put(name, plain(state, name));
                spent.on(name);
            }
        }
    }

    fn value(&self, name: &str) -> &Value {
        self.held.get(name).map_or(&Value::Null, |(_, value)| value)
    }

    /// When one of these changed last.
    fn changed(&self, names: &[&str]) -> u64 {
        names.iter().filter_map(|name| self.held.get(name)).map(|(at, _)| *at).max().unwrap_or(0)
    }

    fn list(&self, name: &str) -> Value {
        Some(self.value(name).clone()).filter(Value::is_array).unwrap_or_else(|| json!([]))
    }
}

fn plain(state: &State, name: &str) -> Value {
    let docs = [Docs::Projects, Docs::Spaces, Docs::Panels, Docs::Tasks, Docs::Workflows, Docs::WorkflowRuns].into_iter().find(|docs| docs.key() == name);
    match (name, docs) {
        ("bots", _) => state.bots().iter().map(|bot| Value::Object(bot.to_map())).collect(),
        (_, Some(docs)) => state.docs(docs).to_vec().into(),
        ("settings", _) => state.settings().clone(),
        _ => state.key(name).clone(),
    }
}

/// The chats that work for a request of an outside agent, with that request.
fn external_requests(ws: &Workspace, state: &State) -> HashMap<String, String> {
    ws.tasks().external_requests(state).into_iter().collect()
}

/// What is shown of a chat that is looked at: as it is, or still to be made when the state is free.
enum Look {
    Made(Value),
    Page(Option<Page>),
    Run(Option<Box<Run>>),
}

/// What the row of a chat is made of. What its cards ask can hang on messages far back, which are on disk.
struct TakenChat {
    chat: Chat,
    kept: Option<Value>,
    runs: Vec<Run>,
    /// Its messages changed, so what their cards ask is looked at again.
    look: bool,
}

/// The chats that are being worked in.
fn busy_chats(ws: &Workspace) -> HashSet<String> {
    ws.active.all().into_iter().map(|turn| turn.chat_id.clone()).collect()
}

/// A run of the list, with its row when that is as it was.
enum ListedRun {
    Same(String, Value),
    New(Box<Run>),
}

impl Look {
    fn made(self, build: &Build<'_>) -> Value {
        match self {
            Self::Made(value) => value,
            Self::Page(page) => page.map_or(Value::Null, |page| page.made(build.engine, build.ws)),
            Self::Run(run) => run.map_or(Value::Null, |run| made_run(build.engine, build.ws, &run)),
        }
    }
}

/// The runs of a page by id, without the ones that changed since it was made.
fn unchanged(page: Option<Value>, changed: &BTreeSet<String>) -> HashMap<String, Value> {
    let runs = page.and_then(|mut page| page.as_object_mut()?.shift_remove("runs"));
    let Some(Value::Array(runs)) = runs else { return HashMap::new() };
    runs.into_iter().filter_map(|run| Some((run.text("id")?.to_owned(), run))).filter(|(id, _)| !changed.contains(id)).collect()
}

/// What of a chat's row is not the chat's own: who was invited, and the owner's sections and pins.
#[derive(Clone, Debug, Default, PartialEq)]
struct Aside {
    invited: Vec<Value>,
    section: Option<Value>,
    matched: Option<Value>,
    pins: Option<Value>,
}

/// What a build is made from.
pub struct Build<'a> {
    pub ws: &'a Arc<Workspace>,
    pub engine: &'a TurnEngine,
    pub side: &'a dyn Side,
    /// What changed since the last one.
    pub marks: Marks,
    /// The chats that are looked at, those whose thoughts are followed, and those whose page alone
    /// is kept.
    pub watching: HashSet<String>,
    pub reasoning: HashSet<String>,
    pub pages: HashSet<String>,
}

pub struct Parts {
    pub epoch: String,
    pub version: i64,
    /// Goes up when a part changes, but for the text of replies, which only `live_rev` counts.
    pub rev: u64,
    pub live_rev: u64,
    /// The parts in order, as text.
    pub held: IndexMap<String, Arc<Part>>,
    /// The values of those that every device follows.
    pub values: Map,
    /// The values of those about a chat that is looked at: `chat:<id>`, `run:<id>`, `context:<id>`.
    pub watched: BTreeMap<String, Value>,
    pub texts: HashMap<String, Text>,
    pub reasoning: HashMap<String, Reasoning>,
    pub section_matches: Arc<Value>,
    fields: Fields,
    /// When each part was made, by the clock of the fields, and the Link's revision then.
    made: HashMap<&'static str, u64>,
    side_rev: Option<u64>,
    inbox: Inbox,
    chats: HashMap<String, Value>,
    chats_changed: bool,
    /// The chats whose own row changed since the list was made.
    touched: HashSet<String>,
    /// The text of each chat's row in the list, and what went into it beside the chat's own.
    rows: HashMap<String, (Aside, ChatRow)>,
    turns: Turns,
    /// The chats that had a turn when the turns last did something.
    busy: HashSet<String>,
    /// What the run of each chat that is looked at showed beside what is saved of it.
    beside: HashMap<String, Beside>,
    external: HashMap<String, String>,
    /// What bots ask of a person, with who has to answer it.
    requests: Value,
    runs: HashMap<String, Value>,
    first: bool,
}

impl Parts {
    /// `inbox` holds the cards of all messages on disk ([`Inbox::load`]).
    pub fn new(epoch: String, inbox: Inbox) -> Self {
        Self {
            epoch,
            version: 0,
            rev: 0,
            live_rev: 0,
            held: IndexMap::new(),
            values: Map::new(),
            watched: BTreeMap::new(),
            texts: HashMap::new(),
            reasoning: HashMap::new(),
            section_matches: Arc::new(json!({})),
            fields: Fields::default(),
            made: HashMap::new(),
            side_rev: None,
            inbox,
            chats: HashMap::new(),
            chats_changed: false,
            touched: HashSet::new(),
            rows: HashMap::new(),
            turns: Turns::default(),
            busy: HashSet::new(),
            beside: HashMap::new(),
            external: HashMap::new(),
            requests: json!([]),
            runs: HashMap::new(),
            first: true,
        }
    }

    pub fn next_version(&mut self) -> i64 {
        self.version += 1;
        self.version
    }

    /// Whether a build has made what a device that watches these chats needs.
    pub fn has(&self, watching: &[String], reasoning: &[String]) -> bool {
        !self.first && watching.iter().all(|id| self.held.contains_key(&format!("run:{id}"))) && reasoning.iter().all(|id| self.reasoning.contains_key(id))
    }

    /// The app's own list of spaces, when it has any.
    pub fn space_records(&self) -> Option<&[Value]> {
        self.fields.value("spaces").as_array().map(Vec::as_slice)
    }

    /// Keeps a part when its text differs from what is held.
    fn put(&mut self, name: &str, value: &Value) {
        let text = js::stringify(value);
        if self.held.get(name).is_some_and(|held| *held.json == *text) {
            return;
        }
        let version = self.next_version();
        self.held.insert(name.to_owned(), Arc::new(Part::new(version, text)));
        if name == "live" {
            self.live_rev += 1;
        } else {
            self.rev += 1;
        }
    }

    fn take_away(&mut self, name: &str) {
        self.values.shift_remove(name);
        if self.held.shift_remove(name).is_some() {
            self.rev += 1;
        }
    }

    /// Makes everything again that changed.
    pub fn build(&mut self, build: &Build<'_>) {
        // What was marked until now is seen as the first look is taken.
        let begun = self.first.then(|| self.begin(build));
        let build = begun.as_ref().unwrap_or(build);
        // What the Link itself keeps is asked before the state is held.
        let side_rev = build.side.revision();
        let side_changed = self.side_rev != Some(side_rev);
        self.side_rev = Some(side_rev);
        let chats_touched = self.first || build.marks.has("chats");
        let any = self.first || build.marks.state.chat_list;
        let touched = (!any).then_some(&build.marks.state.chats);
        let matches = (side_changed || chats_touched).then(|| build.side.section_matches(touched));
        let team = build.side.team();
        let of_side: Map = if side_changed {
            let shown = |name: &str| build.ws.registry().shown().iter().any(|field| field.name == name);
            let of_link = OF_LINK.into_iter().chain(OF_LINK_ELSE.into_iter().filter(|name| !shown(name)));
            of_link.map(|name| (name.to_owned(), build.side.part(name))).collect()
        } else {
            Map::new()
        };

        self.read_ahead(build);
        let external = (!self.first && build.marks.has("tasks")).then(|| external_requests(build.ws, &build.ws.snapshot()));
        let (moved, busy, mut watched, state) = {
            let state = build.ws.read();
            let mut spent = Spent::new();
            let before = self.fields.changed(&["requests"]);
            self.fields.refresh(build.ws, &state, &build.marks, &mut spent, true);
            // Access to an open worker request can change without a new ask or answer.
            if self.first || build.marks.has("asks") || before != self.fields.changed(&["requests"]) {
                self.mark_requests(build.ws);
            }
            let moved = self.turns.follow(build.ws, &state, &build.marks, false);
            spent.on("turns");
            let busy = busy_chats(build.ws);
            let watched = self.build_watched(build, &state, &moved);
            spent.on("open chats");
            spent.over(&build.marks, self.first, state.chats().len());
            (moved, busy, watched, state.snapshot())
        };
        // The state is free. The other fields, the lists of all chats and turns, what has thousands of steps, and messages far back
        // are made now, of the state as it was then.
        self.fields.refresh(build.ws, &state, &build.marks, &mut Spent::new(), false);
        let chats = self.pick_chats(build, &state, &moved, external, busy);
        let runs = self.pick_runs(build, &state, &moved);
        drop(state);
        self.build_chats(build, chats);
        // The chat's context apart from its row: it changes with every request to the model.
        for id in build.watching.iter().chain(&build.reasoning) {
            let context = self.chats.get(id).map(|row| row.at("context").clone()).unwrap_or_default();
            watched.insert(format!("context:{id}"), Look::Made(context));
        }
        if let Some(runs) = runs {
            self.build_runs(runs);
        }
        let watched: BTreeMap<String, Value> = watched.into_iter().map(|(name, look)| (name, look.made(build))).collect();
        self.first = false;

        for (name, value) in of_side {
            self.fields.put(leaked(&name), value);
        }
        if let Some(matches) = matches {
            self.build_matches(matches);
        }
        self.build_base(build, &team, side_changed);
        self.build_texts(build, &watched);
        for (name, value) in &watched {
            self.put(name, value);
        }
        // Chats that nobody looks at any more.
        let gone: Vec<String> = self.watched.keys().filter(|name| !watched.contains_key(*name)).cloned().collect();
        for name in gone {
            if self.held.shift_remove(&name).is_some() {
                self.rev += 1;
            }
        }
        self.watched = watched;
    }

    /// The first time everything is looked at: all fields, all turns and the row of every chat. It is made of the state as it is
    /// now, and nobody waits for it. What changes meanwhile is among the marks of the next build.
    fn begin<'a>(&mut self, build: &Build<'a>) -> Build<'a> {
        let ws = build.ws;
        for field in ws.registry().shown().iter().filter(|field| !OF_LINK.contains(&field.name)) {
            if let Some(ready) = &field.ready {
                ready(ws);
            }
            let value = (field.make)(ws, &ws.snapshot());
            self.fields.put(field.name, value);
        }
        let state = ws.snapshot();
        self.external = external_requests(ws, &state);
        self.busy = busy_chats(ws);
        ready_to_show(ws, |_| true);
        self.turns.follow(ws, &state, &Marks::default(), true);
        // One that came meanwhile has its row made with the list.
        let chats: Vec<&Chat> = state.chats().iter().collect();
        for some in chats.chunks(AT_ONCE) {
            let mut taken = some.iter().map(|chat| self.take_chat(build, &state, chat)).collect::<Vec<_>>();
            self.take_cards(&state, &mut taken);
            self.build_chats(build, taken);
        }
        Build { marks: Marks::default(), watching: build.watching.clone(), reasoning: build.reasoning.clone(), pages: build.pages.clone(), ..*build }
    }

    // ── chats and runs ──────────────────────────────────────────────────────────────────────────

    /// What the next build looks at is on disk for a chat that is opened, and for turns that ended while nobody was here. It is
    /// read before the state is held.
    fn read_ahead(&self, build: &Build<'_>) {
        let chats = build.watching.iter().chain(&build.reasoning).chain(&build.pages);
        let changed = &build.marks.state;
        let opened: Vec<_> = chats.filter(|id| !self.watched.contains_key(&format!("chat:{id}"))).map(|id| (id.as_str(), None, CHAT_PAGE)).collect();
        if !opened.is_empty() {
            page_ahead(build.ws, &opened);
        }
        if changed.runs.len() > FEW {
            ready_to_show(build.ws, |run| changed.runs.contains(&run.id));
        }
    }

    /// The chats whose row is made again.
    fn pick_chats(
        &mut self,
        build: &Build<'_>,
        state: &State,
        moved: &Moved,
        external: Option<HashMap<String, String>>,
        busy: HashSet<String>,
    ) -> Vec<TakenChat> {
        let marks = &build.marks;
        let all = marks.has("bots") || marks.has("settings");
        let lists = marks.state.chat_list || self.first;
        let mut wanted: HashSet<String> = marks.state.chats.iter().chain(&moved.cards).cloned().collect();
        if let Some(external) = external {
            let differs = |id: &&String| self.external.get(*id) != external.get(*id);
            wanted.extend(self.external.keys().chain(external.keys()).filter(differs).cloned());
            self.external = external;
        }
        if marks.has("live") {
            // A chat whose turn is over by now is looked at once more.
            wanted.extend(busy.iter().cloned());
            wanted.extend(std::mem::replace(&mut self.busy, busy));
        }
        if !(all || lists || !wanted.is_empty()) {
            return Vec::new();
        }
        let mut taken = Vec::new();
        for chat in state.chats() {
            let id = &chat.id;
            let held = self.chats.get(id);
            let asked = wanted.contains(id) || (held.is_none() && (all || lists));
            // A bot or a setting that changed can only say another model of a chat. Making the row
            // anew reads messages, of which most are on disk.
            let other_model = |row: &Value| row.truthy("modelKept").then(|| row.at("model")) != build.engine.kept_model(state, chat).as_ref();
            let anew = asked || (all && held.is_some_and(other_model));
            if !anew {
                continue;
            }
            taken.push(self.take_chat(build, state, chat));
        }
        self.take_cards(state, &mut taken);
        if lists {
            let there: HashSet<&str> = state.chats().iter().map(|chat| &*chat.id).collect();
            let gone: Vec<String> = self.chats.keys().filter(|id| !there.contains(id.as_str())).cloned().collect();
            for id in gone {
                self.chats.remove(&id);
                self.rows.remove(&id);
                self.inbox.forget(&id);
            }
            let order: Vec<Value> = state.chats().iter().map(|chat| chat.id.clone().into()).collect();
            self.fields.put("chatOrder", order.into());
            self.chats_changed = true;
        }
        taken
    }

    fn take_chat(&self, build: &Build<'_>, state: &State, chat: &Chat) -> TakenChat {
        let look = self.first || build.marks.state.chats.contains(&chat.id);
        TakenChat { chat: TurnEngine::chat_taken(chat), kept: build.engine.kept_model(state, chat), runs: Vec::new(), look }
    }

    /// The turns of these chats that have cards.
    fn take_cards(&self, state: &State, taken: &mut [TakenChat]) {
        let mut runs = self.turns.with_cards(state, &taken.iter().map(|taken| taken.chat.id.clone()).collect());
        for taken in taken {
            taken.runs = runs.remove(&taken.chat.id).unwrap_or_default();
        }
    }

    /// Makes the rows of these chats. The state must not be held.
    fn build_chats(&mut self, build: &Build<'_>, taken: Vec<TakenChat>) {
        let mut read = HashMap::new();
        for TakenChat { chat, kept, runs, look } in taken {
            let there = chat.messages.in_memory();
            if look {
                self.inbox.look(&chat);
            }
            let mut shown = TurnEngine::chat_shown_with(build.ws, &chat, kept);
            shown.set("externalTaskRequestId", self.external.get(&chat.id).cloned());
            let row = chat_summary(&chat, &shown, self.inbox.rows(&chat, &runs, &self.turns));
            if chat.messages.in_memory() > there {
                read.insert(chat.id.clone(), chat.messages);
            }
            if self.chats.get(&chat.id) != Some(&row) {
                self.chats.insert(chat.id.clone(), row);
                self.touched.insert(chat.id);
                self.chats_changed = true;
            }
        }
        // A chat that works has its row made again and again: it isn't read each time.
        build.ws.store().keep_read(read);
    }

    /// The runs of the list, newest first, when it changed: each with its row, or still without
    /// one. A row counts the steps, which are on disk.
    fn pick_runs(&mut self, build: &Build<'_>, state: &State, moved: &Moved) -> Option<Vec<ListedRun>> {
        let changed = &build.marks.state.runs;
        if !(self.first || moved.list || changed.iter().any(|id| self.runs.contains_key(id))) {
            return None;
        }
        let listed = state.runs().iter().filter(|run| self.turns.is_shown(&run.id)).take(RUN_LIST);
        let picked = listed.map(|run| match self.runs.remove(&run.id) {
            Some(row) if !changed.contains(&run.id) => ListedRun::Same(run.id.clone(), row),
            _ => ListedRun::New(Box::new(run.clone())),
        });
        Some(picked.collect())
    }

    fn build_runs(&mut self, runs: Vec<ListedRun>) {
        let made = |run| match run {
            ListedRun::Same(id, row) => (id, row),
            ListedRun::New(run) => (run.id.clone(), run_summary(&run)),
        };
        let runs: Vec<(String, Value)> = runs.into_iter().map(made).collect();
        self.fields.put("runRows", runs.iter().map(|(_, row)| row.clone()).collect::<Vec<_>>().into());
        self.runs = runs.into_iter().collect();
    }

    /// The page, the run and the context of each chat that is looked at.
    fn build_watched(&mut self, build: &Build<'_>, state: &State, moved: &Moved) -> BTreeMap<String, Look> {
        let marks = &build.marks;
        let looks = Looks { ws: build.ws, state };
        let mut watched = BTreeMap::new();
        let mut beside = HashMap::new();
        let ids: HashSet<&String> = build.watching.iter().chain(&build.reasoning).collect();
        for id in ids.iter().copied().chain(&build.pages) {
            let name = format!("chat:{id}");
            let page = self.watched.remove(&name);
            // It came or went: a chat that is looked at can be deleted.
            let moved_itself = marks.state.chat_list && page.as_ref().is_some_and(|page| page.is_null() == state.chat(id).is_some());
            let touched = self.first || moved_itself || marks.state.chats.contains(id);
            // A page has the turns that are over, and of a group's others the list of steps.
            let is_group = || page.as_ref().is_some_and(|_| state.chat(id).is_some_and(bk_core::rules::is_group));
            let moved_run = moved.finished.contains(id) || (moved.chats.contains(id) && is_group());
            let same = !touched && !moved_run;
            let page = match page {
                Some(page) if same => Look::Made(page),
                // A run that is over is on the page as it is made again after a change of its own, and stays so until the next one.
                page => Look::Page(looks.page(id, None, CHAT_PAGE, false, unchanged(page, &marks.state.runs))),
            };
            watched.insert(name, page);
            if !ids.contains(id) {
                continue;
            }
            let name = format!("run:{id}");
            let now = build.engine.beside(build.ws, id);
            let same = !touched && !moved.chats.contains(id) && self.beside.get(id) == Some(&now);
            beside.insert(id.clone(), now);
            watched.insert(name.clone(), self.watched.remove(&name).filter(|_| same).map_or_else(|| Look::Run(looks.run(id).map(Box::new)), Look::Made));
        }
        self.beside = beside;
        // What wasn't taken over is compared when it is let go.
        for name in watched.keys() {
            self.watched.remove(name);
        }
        watched
    }

    fn build_matches(&mut self, matches: Arc<Value>) {
        let members = |matches: &Value| {
            let mut of_members = matches.as_object().cloned().unwrap_or_default();
            of_members.shift_remove(OWNER);
            of_members
        };
        // A member's match can change after an older message is edited, with the same row of the chat.
        if members(&matches) != members(&self.section_matches) {
            self.rev += 1;
        }
        if matches.at(OWNER) != self.section_matches.at(OWNER) {
            self.chats_changed = true;
        }
        self.section_matches = matches;
    }

    // ── what every device follows ───────────────────────────────────────────────────────────────

    fn build_base(&mut self, build: &Build<'_>, team: &Value, side_changed: bool) {
        type Make = fn(&Parts) -> Option<Value>;
        /// Each part, the fields it is made of, and how.
        const BASE: &[(&str, &[&str], Make)] = &[
            ("meta", &["meta"], |parts| Some(parts.fields.value("meta").clone())),
            ("settings", &["settings"], |parts| Some(settings(parts.fields.value("settings")))),
            ("proactive", &["proactive"], |parts| {
                Some(Some(parts.fields.value("proactive").clone()).filter(Value::is_object).unwrap_or_else(|| json!({"enabled": false, "bots": {}})))
            }),
            ("bots", &["bots"], |parts| Some(parts.fields.list("bots"))),
            ("sections", &["sections"], |parts| Some(parts.fields.list("sections"))),
            ("live", LIVE, |parts| Some(parts.live())),
            ("runs", &["runRows"], |parts| Some(parts.fields.list("runRows"))),
            ("childWork", &["childWork"], |parts| Some(parts.fields.value("childWork").clone()).filter(Value::is_array)),
            ("panels", &["panels", "spaces"], |parts| Some(parts.panels())),
            ("projectPanels", &["panels", "spaces"], |parts| parts.space_records().map(|_| parts.project_panels())),
            ("homeWidgets", &["homeWidgets"], |parts| Some(parts.fields.value("homeWidgets").clone()).filter(Value::is_array)),
            ("board", &["board", "spaces"], |parts| Some(parts.board())),
            ("improvement", &["improvement"], |parts| Some(parts.fields.value("improvement").clone()).filter(bk_base::json::truthy)),
            ("tasks", &["tasks"], |parts| Some(parts.fields.list("tasks"))),
            ("workflows", &["workflows"], |parts| Some(parts.fields.list("workflows"))),
            ("workflowRuns", &["workflowRuns"], |parts| Some(workflow_runs(parts.fields.value("workflowRuns")))),
            ("channels", &["channels"], |parts| Some(parts.fields.list("channels"))),
            ("projects", &["projects"], |parts| Some(parts.fields.list("projects"))),
            ("mcp", &["mcpServers"], |parts| Some(parts.fields.list("mcpServers"))),
            ("skills", &["skills"], |parts| {
                Some(
                    Some(parts.fields.value("skills").clone())
                        .filter(Value::is_object)
                        .unwrap_or_else(|| json!({"folders": [], "plugins": [], "disabled": []})),
                )
            }),
            ("templates", &["templates"], |parts| Some(parts.fields.list("templates"))),
            ("revs", &["wiki", "providers", "artifacts", "feedBriefRevision", "hooks"], |parts| Some(parts.revisions())),
            ("credentials", &["credentials"], |parts| Some(parts.fields.list("credentials"))),
            ("plugins", &["plugins"], |parts| parts.fields.value("plugins").as_array().map(|plugins| plugins.iter().map(plugin).collect())),
            ("host", &["host"], |parts| {
                Some(Some(parts.fields.value("host").clone()).filter(Value::is_object).unwrap_or_else(|| json!({"screen": "off", "relay": false})))
            }),
            ("team", &["team"], |parts| Some(parts.fields.value("team").clone())),
            ("phones", &["phones"], |parts| Some(Some(parts.fields.value("phones").clone()).filter(Value::is_object).unwrap_or_else(|| json!({})))),
            ("asks", &["asks"], |parts| Some(parts.fields.list("asks"))),
            ("voice", &["voice"], |parts| Some(parts.fields.value("voice").clone())),
        ];
        const LIVE: &[&str] = &["streams", "intents", "thinking", "speakers", "emotes", "queued", "requests", "steerable", "compactions", "typing"];
        for (name, from, make) in BASE {
            let changed = self.fields.changed(from);
            if self.made.get(name) == Some(&changed) {
                continue;
            }
            self.made.insert(name, changed);
            match make(self) {
                Some(value) => {
                    if *name == "live" {
                        // First, so that a full live part is always newer than its indicators.
                        self.put("quietLive", &quiet_live(&value));
                    }
                    self.put(name, &value);
                    self.values.insert((*name).to_owned(), value);
                }
                None => self.take_away(name),
            }
        }
        if self.chats_changed || side_changed {
            self.chats_changed = false;
            let (sections, of) = views::chat_sections_of(team, OWNER);
            self.build_rows(team, &of);
            let sections = Value::from(sections);
            self.put("chatSections", &sections);
            self.values.insert("chatSections".into(), sections);
        }
        let spaces = self.fields.changed(&["spaces"]);
        if side_changed || self.made.get("spaces") != Some(&spaces) {
            self.made.insert("spaces", spaces);
            if let Some(records) = self.space_records() {
                build.side.spaces_seen(records);
            }
            match self.space_records().map(|records| build.side.spaces_of(records, OWNER)) {
                Some(mine) => {
                    let mine = Value::from(mine);
                    self.put("spaces", &mine);
                    self.values.insert("spaces".into(), mine);
                }
                None => self.take_away("spaces"),
            }
        }
    }

    /// The rows of all chats, with who was invited and the owner's own sections and pins. There can be thousands, and what
    /// changes is one of them: only a row that something of changed is made again.
    fn build_rows(&mut self, team: &Value, sections: &Map) {
        let order = self.fields.value("chatOrder").as_array().cloned().unwrap_or_default();
        let (invited, pins) = (team.at("chats"), views::message_pins_map_of(team, OWNER));
        let matches = self.section_matches.clone();
        let matches = Some(matches.at(OWNER)).filter(|matches| matches.is_object());
        let touched = std::mem::take(&mut self.touched);
        let mut before: HashMap<String, Value> = match self.values.get_mut("chats").map(Value::take) {
            Some(Value::Array(rows)) => rows.into_iter().filter_map(|row| Some((row.text("id")?.to_owned(), row))).collect(),
            _ => HashMap::new(),
        };
        let mut values = Vec::with_capacity(order.len());
        let mut texts = Vec::with_capacity(order.len());
        for id in order.iter().filter_map(Value::as_str) {
            let Some(own) = self.chats.get(id) else { continue };
            let named = own.text("id").unwrap_or_default();
            let aside = Aside {
                invited: if own.truthy("main") { Vec::new() } else { invited.list(named).to_vec() },
                section: sections.get(named).cloned(),
                matched: matches.and_then(|matches| matches.get(named)).cloned(),
                pins: pins.get(named).cloned(),
            };
            if !touched.contains(id)
                && let Some((_, text)) = self.rows.get(id).filter(|(held, _)| *held == aside)
                && let Some(row) = before.remove(id)
            {
                texts.push((id.to_owned(), text.clone()));
                values.push(row);
                continue;
            }
            let mut row = own.clone();
            if !aside.invited.is_empty() {
                row.put("invited", aside.invited.clone());
            }
            let row = views::with_message_pins(&views::with_chat_sections(&[row], sections, matches), &pins).pop().unwrap_or_default();
            let text = ChatRow::of(&row);
            self.rows.insert(id.to_owned(), (aside, text.clone()));
            texts.push((id.to_owned(), text));
            values.push(row);
        }
        self.values.insert("chats".into(), Value::Array(values));
        let Some(rows) = ChatRows::new(texts) else {
            let all = self.values.at("chats").clone();
            return self.put("chats", &all);
        };
        let whole = rows.whole();
        if self.held.get("chats").is_some_and(|held| *held.json == *whole) {
            return;
        }
        let version = self.next_version();
        self.held.insert("chats".into(), Arc::new(Part::of_chats(version, whole, Arc::new(rows))));
        self.rev += 1;
    }

    /// A command line of elsewhere may follow a chat by its own message in it. It is told which
    /// permissions an outside agent asks for, to leave those to a person.
    fn mark_requests(&mut self, ws: &Workspace) {
        let mut requests = self.fields.list("requests");
        let Some(marked) = requests.as_array_mut() else { return };
        for request in marked.iter_mut().filter(|request| bk_core::people::asked_by_an_agent(ws, request)) {
            request.put("external", true);
        }
        self.requests = requests;
    }

    fn live(&self) -> Value {
        let map = |name: &str| Some(self.fields.value(name).clone()).filter(Value::is_object).unwrap_or_else(|| json!({}));
        let mut live = Map::new();
        for name in ["streams", "intents", "thinking", "speakers", "emotes", "queued"] {
            live.put(name, map(name));
        }
        live.put("requests", self.requests.clone());
        let active: Vec<Value> = live.at("streams").as_object().into_iter().flat_map(Map::keys).map(|id| id.clone().into()).collect();
        live.put("active", active);
        live.set("steerable", Some(self.fields.value("steerable").clone()).filter(Value::is_object));
        for name in ["typing", "compactions"] {
            live.set(name, Some(self.fields.value(name).clone()).filter(|value| value.as_object().is_some_and(|map| !map.is_empty())));
        }
        Value::Object(live)
    }

    /// The kind of each space, by its id.
    fn kinds(&self) -> Option<HashMap<&str, &Value>> {
        Some(self.space_records()?.iter().filter_map(|space| Some((space.text("id")?, space.at("builtin")))).collect())
    }

    /// Every Today's panels, for an app that doesn't know spaces. One that is in no space yet is the
    /// owner's to see.
    fn panels(&self) -> Value {
        let panels = self.fields.list("panels");
        let Some(kinds) = self.kinds() else { return panels };
        let today = |panel: &&Value| panel.filled("spaceId").is_none_or(|space| kinds.get(space).and_then(|kind| kind.as_str()) == Some("today"));
        panels.as_array().into_iter().flatten().filter(today).map(view_panel).collect()
    }

    /// Every panel of a project, wherever it is.
    fn project_panels(&self) -> Value {
        self.fields.value("panels").as_array().into_iter().flatten().filter(|panel| panel.truthy("projectId")).map(view_panel).collect()
    }

    fn board(&self) -> Value {
        let board = self.fields.list("board");
        let Some(kinds) = self.kinds() else { return board };
        let built_in = |item: &&Value| item.filled("spaceId").is_none_or(|space| kinds.get(space).is_some_and(|kind| bk_base::json::truthy(kind)));
        board.as_array().into_iter().flatten().filter(built_in).cloned().collect()
    }

    /// What tells an open page to ask again.
    fn revisions(&self) -> Value {
        let revision = |name: &str| self.fields.value(name).at("revision").clone();
        let or_none = |value: Value| if value.is_null() { json!(0) } else { value };
        let mut revs = json!({"wiki": or_none(revision("wiki")), "providers": or_none(revision("providers"))});
        revs.set("artifacts", Some(revision("artifacts")).filter(Value::is_number));
        revs.set("feedBrief", Some(self.fields.value("feedBriefRevision").clone()).filter(Value::is_number));
        revs.set("hooks", Some(revision("hooks")).filter(Value::is_number));
        revs
    }

    // ── texts ───────────────────────────────────────────────────────────────────────────────────

    /// Where the text of each reply that is looked at goes on, and where it began anew.
    fn build_texts(&mut self, build: &Build<'_>, watched: &BTreeMap<String, Value>) {
        let ids: HashSet<&String> = build.watching.iter().chain(&build.reasoning).collect();
        let mut texts = HashMap::new();
        for id in ids {
            let run = watched.get(&format!("run:{id}")).unwrap_or(&Value::Null);
            let page = watched.get(&format!("chat:{id}")).unwrap_or(&Value::Null);
            if build.reasoning.contains(id) {
                self.follow_reasoning(id, run);
            }
            let (streams, thinking) = (self.fields.value("streams"), self.fields.value("thinking"));
            if !streams.has(id) && !thinking.has(id) {
                continue;
            }
            let (stream, thinking) = (streams.text(id).unwrap_or_default().to_owned(), thinking.text(id).unwrap_or_default().to_owned());
            let run_id = run.text("id").map(str::to_owned);
            let interim = page.list("messages").iter().rposition(|message| message.truthy("interim"));
            let boundary = interim.map_or(-1, |at| page.whole("from").unwrap_or(0) + at as i64);
            // Only a watched, nonempty stream gets an identity. Scope is
            // checked again when selecting the visible text for this peer.
            let part = if stream.is_empty() {
                None
            } else {
                build.ws.active.get(id).filter(|turn| Some(&turn.run_id) == run_id.as_ref()).and_then(|turn| {
                    let held = turn.state();
                    let (answer, segment) = held.live.reply_identity(&stream)?;
                    Some((answer.to_owned(), segment.to_owned()))
                })
            };
            let before = self.texts.get(id).filter(|old| old.stream.is_empty() || old.part == part).cloned();
            let same = |text: &Text| text.run == run_id && text.boundary == boundary && stream.starts_with(&text.stream);
            let goes_on = before.as_ref().filter(|text| same(text) && thinking.starts_with(&text.thinking)).map(|text| text.id.clone());
            let reply_id = before
                .as_ref()
                .filter(|text| text.run == run_id && text.boundary == boundary)
                .and_then(|text| text.reply.as_deref())
                .filter(|reply| stream.starts_with(&reply.stream))
                .map(|reply| reply.id.clone());
            let mut text = Text {
                id: goes_on.unwrap_or_else(|| self.text_id()),
                part,
                stream: stream.clone(),
                thinking: thinking.clone(),
                run: run_id.clone(),
                boundary,
                ..Text::default()
            };
            // The reply has a place of its own for a device that shows no thoughts: a preview of
            // them that rolls on never sets the reply back.
            text.reply = Some(Box::new(Text { id: reply_id.unwrap_or_else(|| self.text_id()), stream: stream.clone(), ..Text::default() }));
            if let Some(preview) = self.preview(id, run, &thinking).filter(|_| build.reasoning.contains(id)) {
                let last = before.as_ref().and_then(|text| text.projected.as_deref());
                let same = last
                    .filter(|last| last.preview.as_ref() == Some(&preview) && last.boundary == boundary && stream.starts_with(&last.stream))
                    .map(|last| last.id.clone());
                text.projected =
                    Some(Box::new(Text { id: same.unwrap_or_else(|| self.text_id()), stream, boundary, preview: Some(preview), ..Text::default() }));
            }
            texts.insert(id.clone(), text);
        }
        self.texts = texts;
        self.reasoning.retain(|id, _| build.reasoning.contains(id));
    }

    fn text_id(&mut self) -> String {
        let version = self.next_version();
        format!("{}.{version}", self.epoch)
    }

    fn follow_reasoning(&mut self, id: &str, run: &Value) {
        let working = run.text("status") == Some("Working") && run.filled("id").is_some() && run.at("reasoning").is_array();
        let snapshot = if working {
            let items = run.list("reasoning").iter().map(|item| {
                let mut shown = json!({"id": item.at("id"), "text": item.at("text"), "started": item.at("started")});
                shown.set("finished", item.get("finished").cloned());
                shown.set("botId", item.filled("botId"));
                shown
            });
            json!({"run": run.at("id"), "items": items.collect::<Vec<_>>()})
        } else {
            Value::Null
        };
        if self.reasoning.get(id).is_none_or(|held| *held.snapshot != snapshot) {
            let version = self.next_version();
            self.reasoning.insert(id.to_owned(), Reasoning { version, snapshot: Arc::new(snapshot) });
        }
    }

    /// Where the device finds the thoughts it is shown in short, when it can draw them itself from
    /// what it follows.
    fn preview(&self, id: &str, run: &Value, thinking: &str) -> Option<Value> {
        let items = self.reasoning.get(id)?.snapshot.list("items").to_vec();
        if items.is_empty() {
            return None;
        }
        let speaker = self.fields.value("speakers").text(id).filter(|speaker| items.iter().any(|item| item.text("botId") == Some(speaker)));
        let thoughts: Vec<bk_talk::reasoning_preview::Thought<'_>> =
            items.iter().map(|item| bk_talk::reasoning_preview::Thought { text: item.text("text").unwrap_or_default(), bot_id: item.text("botId") }).collect();
        if bk_talk::reasoning_preview::reasoning_preview(&thoughts, speaker) != thinking {
            return None;
        }
        let mut preview = json!({"run": run.at("id")});
        preview.set("botId", speaker);
        Some(preview)
    }
}

/// The names of the Link's own parts, as the fields are named.
fn leaked(name: &str) -> &'static str {
    match name {
        "meta" => "meta",
        "team" => "team",
        "phones" => "phones",
        "host" => "host",
        "asks" => "asks",
        "voice" => "voice",
        "credentials" => "credentials",
        _ => "typing",
    }
}

/// Older apps know the engines by other names.
fn settings(settings: &Value) -> Value {
    let mut shown = Some(settings.clone()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    match settings.text("harnessEngine") {
        Some("botkins") => shown.put("harnessEngine", "next"),
        Some("legacy") => shown.put("harnessEngine", "standard"),
        _ => {}
    }
    shown
}

/// Recent history has a limit. Work that still needs an answer has none.
fn workflow_runs(runs: &Value) -> Value {
    let kept = |(at, run): &(usize, &Value)| *at < RUN_LIST || (run.text("status") == Some("waiting_approval") && run.truthy("pendingApproval"));
    runs.as_array().into_iter().flatten().enumerate().filter(kept).map(|(_, run)| run.clone()).collect()
}

/// A plugin without the value of any of its secret fields.
fn plugin(plugin: &Value) -> Value {
    let mut shown = plugin.clone();
    if plugin.at("config").is_array() {
        for field in shown.list_mut("config").iter_mut().filter(|field| field.truthy("secret")) {
            field.drop_field("value");
        }
    }
    shown
}

fn view_panel(panel: &Value) -> Value {
    bk_team::space_rules::panel_view(panel, false, &|_| true, true)
}
