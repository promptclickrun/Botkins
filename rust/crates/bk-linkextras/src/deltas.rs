//! What a long run and a long chat are sent as after the first time: only the rows that changed.
//! Follows `run-step-delta.mjs` (and `lightRun` of `parts.mjs`, which it needs).
//!
//! A part is one authorized, versioned JSON text. Every session remembers only the snapshot it was
//! sent; two phones with the same view and the same base share the decoded projection and the wire
//! patch. A patch is sent when it is smaller than the whole, else the whole is. The caches live and
//! die with the part, and a session's snapshot is dropped by [`remember_chat_page_base`] when it
//! holds more than it may.

use std::sync::{Arc, LazyLock, OnceLock, Weak};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js};
use indexmap::IndexMap;
use parking_lot::Mutex;
use regex::Regex;

use crate::util::{deep_equal, object};

/// Chat pages a session keeps to diff against.
pub const MAX_CHAT_PAGE_BASES: usize = 12;
/// The most bytes of them.
pub const MAX_CHAT_PAGE_BASE_BYTES: usize = 2 * 1024 * 1024;
/// The longest input or output a light step keeps. Longer ones are fetched when the step is opened.
pub const LIGHT_STEP_TEXT: usize = 400;

type Rows = IndexMap<String, Value>;

/// Rows by id, or none when a row has no id or two have the same.
fn rows_by_id(values: Option<&[Value]>) -> Option<Rows> {
    index_rows(values?.iter().cloned())
}

fn index_rows(values: impl IntoIterator<Item = Value>) -> Option<Rows> {
    let mut rows = Rows::new();
    for row in values {
        let id = row.at("id").as_str().filter(|id| !id.is_empty())?;
        if rows.insert(id.to_owned(), row).is_some() {
            return None;
        }
    }
    Some(rows)
}

/// What a session was last sent, to diff the next part against.
#[derive(Debug)]
pub struct Snapshot {
    /// The part's version.
    pub version: i64,
    /// Its size, for the bound a session's memory keeps.
    pub bytes: usize,
    baseline: Baseline,
}

impl Snapshot {
    /// The same snapshot said to weigh `bytes`: for tests of what a session keeps.
    #[doc(hidden)]
    pub fn with_bytes(other: &Snapshot, bytes: usize) -> Snapshot {
        Snapshot { version: other.version, bytes, baseline: Baseline::Rows(Rows::new()) }
    }
}

/// One chat's row as text: whole, and without its context, which a session with "chat-row-deltas" reads apart.
#[derive(Clone, Debug)]
pub struct ChatRow {
    pub whole: Arc<str>,
    lean: Arc<str>,
}

impl ChatRow {
    pub fn of(row: &Value) -> Self {
        let whole: Arc<str> = js::stringify(row).into();
        let lean = match row.as_object().filter(|fields| fields.contains_key("context")) {
            Some(fields) => {
                let mut fields = fields.clone();
                fields.shift_remove("context");
                js::stringify(&Value::Object(fields)).into()
            }
            None => whole.clone(),
        };
        Self { whole, lean }
    }
}

/// The rows of all chats, by id and in order. A workspace can have thousands, of which one changed: the text of the others
/// is shared from one set to the next, and nothing is read back from it.
#[derive(Debug, Default)]
pub struct ChatRows {
    rows: IndexMap<String, ChatRow>,
}

impl ChatRows {
    /// None when two rows have the same id, or one has none: such a part is told as a whole.
    pub fn new(rows: impl IntoIterator<Item = (String, ChatRow)>) -> Option<Self> {
        let mut held = IndexMap::new();
        for (id, row) in rows {
            if id.is_empty() || held.insert(id, row).is_some() {
                return None;
            }
        }
        Some(Self { rows: held })
    }

    pub fn get(&self, id: &str) -> Option<&ChatRow> {
        self.rows.get(id)
    }

    fn list<'a>(texts: impl Iterator<Item = &'a Arc<str>> + Clone) -> String {
        let mut out = String::with_capacity(2 + texts.clone().map(|text| text.len() + 1).sum::<usize>());
        out.push('[');
        for (at, text) in texts.enumerate() {
            if at > 0 {
                out.push(',');
            }
            out.push_str(text);
        }
        out.push(']');
        out
    }

    /// The part "chats" as text.
    pub fn whole(&self) -> String {
        Self::list(self.rows.values().map(|row| &row.whole))
    }

    fn lean(&self) -> String {
        Self::list(self.rows.values().map(|row| &row.lean))
    }

    /// What `rows_delta` and `patch_of` say, from the texts. None when nothing changed.
    fn patch(&self, before: &Self, base: Option<i64>) -> Option<String> {
        let same = |a: &Arc<str>, b: &Arc<str>| Arc::ptr_eq(a, b) || a == b;
        let changed = |(id, row): &(&String, &ChatRow)| !before.rows.get(*id).is_some_and(|held| same(&held.lean, &row.lean));
        let set: Vec<&Arc<str>> = self.rows.iter().filter(changed).map(|(_, row)| &row.lean).collect();
        let ids = |ids: &[&String]| js::stringify(&ids.iter().map(|id| Value::from(id.as_str())).collect::<Vec<_>>().into());
        let removed: Vec<&String> = before.rows.keys().filter(|id| !self.rows.contains_key(*id)).collect();
        let kept = before.rows.keys().filter(|id| self.rows.contains_key(*id));
        let resulting = kept.chain(self.rows.keys().filter(|id| !before.rows.contains_key(*id)));
        let reordered = !resulting.eq(self.rows.keys());
        if set.is_empty() && removed.is_empty() && !reordered {
            return None;
        }
        let mut out = format!("{{\"patch\":\"chats\",\"base\":{}", base.map_or_else(|| "null".to_owned(), |base| base.to_string()));
        if !set.is_empty() {
            out.push_str(",\"set\":");
            out.push_str(&Self::list(set.into_iter()));
        }
        if !removed.is_empty() {
            out.push_str(",\"remove\":");
            out.push_str(&ids(&removed));
        }
        if reordered {
            out.push_str(",\"order\":");
            out.push_str(&ids(&self.rows.keys().collect::<Vec<_>>()));
        }
        out.push('}');
        Some(out)
    }
}

#[derive(Debug)]
enum Baseline {
    Rows(Rows),
    Chats(Arc<ChatRows>),
    Steps { id: String, metadata: Value, rows: Rows },
    Page(Box<Page>),
}

#[derive(Debug)]
struct Page {
    id: String,
    active_fork: Option<Value>,
    layout: Option<Value>,
    from: i64,
    total: i64,
    messages: Vec<Value>,
    runs: Rows,
    todos: Option<Value>,
    pane: Option<Value>,
}

/// The rows to set, take away and put in order.
#[derive(Default)]
struct RowsDelta {
    set: Vec<Value>,
    remove: Vec<String>,
    order: Option<Vec<String>>,
}

impl RowsDelta {
    fn is_empty(&self) -> bool {
        self.set.is_empty() && self.remove.is_empty() && self.order.is_none()
    }

    fn put(&self, out: &mut Map) {
        if !self.set.is_empty() {
            out.insert("set".into(), self.set.clone().into());
        }
        if !self.remove.is_empty() {
            out.insert("remove".into(), self.remove.iter().cloned().map(Value::from).collect::<Vec<_>>().into());
        }
        if let Some(order) = &self.order {
            out.insert("order".into(), order.iter().cloned().map(Value::from).collect::<Vec<_>>().into());
        }
    }
}

/// Keeps the existing order on regular appends and edits. Sends an explicit order only for insertions or moves.
fn rows_delta(previous: &Rows, next: &Rows) -> RowsDelta {
    let mut delta = RowsDelta::default();
    let mut resulting: Vec<&str> = Vec::new();
    for id in previous.keys() {
        if next.contains_key(id) {
            resulting.push(id);
        } else {
            delta.remove.push(id.clone());
        }
    }
    for (id, row) in next {
        if !previous.get(id).is_some_and(|before| deep_equal(before, row)) {
            delta.set.push(row.clone());
        }
        if !previous.contains_key(id) {
            resulting.push(id);
        }
    }
    let reordered = next.keys().enumerate().any(|(index, id)| resulting.get(index) != Some(&id.as_str()));
    if reordered {
        delta.order = Some(next.keys().cloned().collect());
    }
    delta
}

fn patch_of(kind: &str, base: Option<i64>, run: Option<&str>, metadata: Option<&Value>, delta: &RowsDelta) -> Value {
    let mut out = Map::new();
    out.insert("patch".into(), kind.into());
    out.insert("base".into(), base.map_or(Value::Null, Value::from));
    if let Some(run) = run {
        out.insert("run".into(), run.into());
    }
    if let Some(metadata) = metadata {
        out.insert("metadata".into(), metadata.clone());
    }
    delta.put(&mut out);
    Value::Object(out)
}

fn step_baseline(run: &Value) -> Option<Baseline> {
    let id = run.at("id").as_str()?;
    if run.at("status") != "Working" {
        return None;
    }
    let mut metadata = run.as_object()?.clone();
    let steps = metadata.shift_remove("steps");
    let rows = rows_by_id(steps.as_ref().and_then(Value::as_array).map(Vec::as_slice))?;
    Some(Baseline::Steps { id: id.to_owned(), metadata: Value::Object(metadata), rows })
}

fn page_baseline(page: &Value) -> Option<Baseline> {
    let object = page.as_object()?;
    let id = page.at("id").as_str()?;
    let (messages, runs) = (page.at("messages").as_array()?, page.at("runs").as_array()?);
    let whole = |key: &str| {
        object.get(key).and_then(Value::as_f64).filter(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).map(|number| number as i64)
    };
    let (from, total) = (whole("from")?, whole("total")?);
    if from < 0 || total < 0 || from + messages.len() as i64 != total {
        return None;
    }
    let runs = rows_by_id(Some(runs))?;
    let own = |key: &str| object.get(key).cloned();
    Some(Baseline::Page(Box::new(Page {
        id: id.to_owned(),
        active_fork: own("activeFork"),
        layout: own("layout"),
        from,
        total,
        messages: messages.clone(),
        runs,
        todos: own("todos"),
        pane: own("pane"),
    })))
}

fn same_option(a: &Option<Value>, b: &Option<Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => deep_equal(a, b),
        _ => false,
    }
}

fn page_delta(previous: &Page, next: &Page, base: Option<i64>) -> Option<PageDelta> {
    if previous.id != next.id || !same_option(&previous.active_fork, &next.active_fork) || !same_option(&previous.layout, &next.layout) {
        return None;
    }
    if next.from < previous.from || next.total < previous.total {
        return None;
    }
    let previous_end = previous.from + previous.messages.len() as i64;
    if next.from > previous_end {
        return None;
    }
    let (mut set, mut append) = (Vec::new(), Vec::new());
    for (index, message) in next.messages.iter().enumerate() {
        let at = next.from + index as i64;
        if at < previous_end {
            if !previous.messages.get((at - previous.from) as usize).is_some_and(|before| deep_equal(before, message)) {
                set.push(object([("at", at.into()), ("message", message.clone())]));
            }
        } else {
            append.push(message.clone());
        }
    }
    let runs = rows_delta(&previous.runs, &next.runs);
    let todos_changed = !same_option(&previous.todos, &next.todos);
    let pane_changed = !same_option(&previous.pane, &next.pane);
    if next.from == previous.from && next.total == previous.total && set.is_empty() && append.is_empty() && runs.is_empty() && !todos_changed && !pane_changed {
        return Some(PageDelta::Empty);
    }
    let mut out = Map::new();
    out.insert("patch".into(), "chat".into());
    out.insert("base".into(), base.map_or(Value::Null, Value::from));
    out.insert("from".into(), next.from.into());
    out.insert("total".into(), next.total.into());
    if !set.is_empty() {
        out.insert("set".into(), set.into());
    }
    if !append.is_empty() {
        out.insert("append".into(), append.into());
    }
    if !runs.is_empty() {
        let mut inner = Map::new();
        runs.put(&mut inner);
        out.insert("runs".into(), Value::Object(inner));
    }
    if todos_changed {
        out.insert("todos".into(), next.todos.clone().unwrap_or(Value::Null));
    }
    if pane_changed {
        out.insert("pane".into(), next.pane.clone().unwrap_or(Value::Null));
    }
    Some(PageDelta::Patch(Value::Object(out)))
}

enum PageDelta {
    Empty,
    Patch(Value),
}

// ----- light runs -----

static KEEPS_TEXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^(ask_user|ask_person|ask)$").expect("a fixed pattern"));
static SHELL_TOOL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^(bash|powershell|shell|terminal|run_command)$").expect("a fixed pattern"));

/// Whether a step is a shell command running in the background (`isBackgroundStep` of `activity-steps.mjs`).
pub fn is_background_step(step: &Value) -> bool {
    if step.truthy("background") {
        return true;
    }
    let name = js::string(step.at("name"));
    if !step.truthy("input") || step.truthy("source") || !SHELL_TOOL.is_match(&name) {
        return false;
    }
    let Some(args) = step.at("input").as_str().and_then(|input| serde_json::from_str::<Value>(input).ok()) else { return false };
    args.at("run_in_background").as_bool() == Some(true) || args.at("mode") == "async" || args.at("detach").as_bool() == Some(true)
}

/// A run's helpers without a subagent's own conversation ("worker-message-v1").
fn lean_agents(run: &Value) -> Option<Value> {
    let agents = run.at("agents").as_array()?;
    if !agents.iter().any(|agent| agent.truthy("spec") || agent.truthy("messages") || agent.truthy("queued")) {
        return None;
    }
    let lean = agents
        .iter()
        .map(|agent| {
            let mut agent = agent.clone();
            if let Some(fields) = agent.as_object_mut() {
                for key in ["spec", "messages", "queued", "held"] {
                    fields.shift_remove(key);
                }
            }
            agent
        })
        .collect::<Vec<_>>();
    Some(Value::Array(lean))
}

fn long(text: &Value) -> bool {
    text.as_str().is_some_and(|text| js::len(text) > LIGHT_STEP_TEXT)
}

fn light_step(step: &Value, helpers: &[&str]) -> Value {
    let name = match step.at("name") {
        Value::Null => String::new(),
        other => js::string(other),
    };
    let id = step.at("id");
    if (!long(step.at("input")) && !long(step.at("output"))) || KEEPS_TEXT.is_match(&name) || id.as_str().is_some_and(|id| helpers.contains(&id)) {
        return step.clone();
    }
    let mut rest = step.as_object().cloned().unwrap_or_default();
    let input = rest.shift_remove("input");
    let output = rest.shift_remove("output");
    if input.as_ref().is_some_and(long) && is_background_step(step) {
        rest.insert("background".into(), true.into());
    }
    if let Some(input) = input.filter(|input| !long(input)) {
        rest.insert("input".into(), input);
    }
    if let Some(output) = output.filter(|output| !long(output)) {
        rest.insert("output".into(), output);
    }
    rest.insert("more".into(), true.into());
    Value::Object(rest)
}

/// A run for a client that asked for light steps ("step-details-v1"): a step's input and output stay
/// only when they are short, when the chat itself reads them (a question), or when the step started
/// a helper. Any other step says `more: true` instead, and the client asks for it with `link.step`.
pub fn light_run(run: &Value) -> Value {
    let Some(fields) = run.as_object() else { return run.clone() };
    let lean = lean_agents(run);
    if !run.at("steps").is_array() {
        return match lean {
            Some(agents) => {
                let mut out = fields.clone();
                out.insert("agents".into(), agents);
                Value::Object(out)
            }
            None => run.clone(),
        };
    }
    let helpers: Vec<&str> = run.list("agents").iter().filter_map(|agent| agent.at("id").as_str()).collect();
    let mut out = fields.clone();
    if let Some(agents) = lean {
        out.insert("agents".into(), agents);
    }
    out.insert("steps".into(), run.list("steps").iter().map(|step| light_step(step, &helpers)).collect::<Vec<_>>().into());
    if let Some(teamwork) = run.at("teamwork").as_array() {
        let asks = teamwork
            .iter()
            .map(|ask| {
                let mut ask = ask.clone();
                if let Some(steps) = ask.at("steps").as_array().filter(|_| ask.truthy("steps")) {
                    let light: Vec<Value> = steps.iter().map(|step| light_step(step, &helpers)).collect();
                    ask.put("steps", light);
                }
                ask
            })
            .collect::<Vec<_>>();
        out.insert("teamwork".into(), asks.into());
    }
    Value::Object(out)
}

/// A chat's page, or a chat's run part, with light steps.
pub fn light_part(part: &Value) -> Value {
    if !bk_base::json::truthy(part) {
        return part.clone();
    }
    match part.at("runs").as_array() {
        Some(runs) => {
            let mut out = part.as_object().cloned().unwrap_or_default();
            out.insert("runs".into(), runs.iter().map(light_run).collect::<Vec<_>>().into());
            Value::Object(out)
        }
        None => light_run(part),
    }
}

// ----- parts -----

/// A part as the link holds it: a version and its JSON text, with what is made of it kept.
pub struct Part {
    /// Its version.
    pub version: i64,
    /// Its JSON text.
    pub json: Arc<str>,
    light: OnceLock<Arc<str>>,
    rows: OnceLock<Delivery>,
    chat_rows: OnceLock<Delivery>,
    page_light: OnceLock<Delivery>,
    page_full: OnceLock<Delivery>,
    other: OnceLock<Arc<Part>>,
    /// The rows it is made of, when it is the list of chats.
    chats: Option<Arc<ChatRows>>,
}

impl Part {
    /// The list of chats, with its rows.
    pub fn of_chats(version: i64, json: impl Into<Arc<str>>, rows: Arc<ChatRows>) -> Self {
        Self { chats: Some(rows), ..Self::new(version, json) }
    }

    /// The same text under another version: somebody's own cut that takes this part as it is.
    pub fn again(&self, version: i64) -> Self {
        Self { chats: self.chats.clone(), ..Self::new(version, self.json.clone()) }
    }

    pub fn chats(&self) -> Option<&Arc<ChatRows>> {
        self.chats.as_ref()
    }

    pub fn new(version: i64, json: impl Into<Arc<str>>) -> Self {
        Self {
            version,
            json: json.into(),
            light: OnceLock::new(),
            rows: OnceLock::new(),
            chat_rows: OnceLock::new(),
            page_light: OnceLock::new(),
            page_full: OnceLock::new(),
            other: OnceLock::new(),
            chats: None,
        }
    }

    /// The form of this part that an older app is sent, with a version of its own. Made once.
    pub fn other(&self, make: impl FnOnce(&Part) -> Part) -> Arc<Part> {
        self.other.get_or_init(|| Arc::new(make(self))).clone()
    }

    fn parse(&self) -> Result<Value> {
        serde_json::from_str(&self.json).map_err(|error| Error::new(format!("part {} isn't JSON: {error}", self.version)))
    }

    /// The part as light steps, as text. Made once.
    pub fn light(&self) -> Result<Arc<str>> {
        if let Some(light) = self.light.get() {
            return Ok(light.clone());
        }
        let text: Arc<str> = js::stringify(&light_part(&self.parse()?)).into();
        Ok(self.light.get_or_init(|| text).clone())
    }
}

/// What the whole of a part is, made once for all sessions, and the patches made against it.
struct Delivery {
    full: Arc<str>,
    snapshot: Option<Arc<Snapshot>>,
    /// By the snapshot a session holds; a snapshot that was let go takes its patch with it.
    patches: Mutex<Vec<(Weak<Snapshot>, Delivered)>>,
}

/// What to send a session: the text (none when nothing changed), the snapshot to remember with it, and
/// whether a run only went on.
#[derive(Clone, Debug)]
pub struct Delivered {
    pub json: Option<Arc<str>>,
    pub snapshot: Option<Arc<Snapshot>>,
    /// A change of running runs alone: not news in its own right.
    pub progress: bool,
}

impl Delivery {
    fn new(full: Arc<str>, baseline: Option<Baseline>, version: i64) -> Self {
        let bytes = full.len();
        Self { full, snapshot: baseline.map(|baseline| Arc::new(Snapshot { version, bytes, baseline })), patches: Mutex::new(Vec::new()) }
    }

    /// The whole text, or the patch `make` gives when that is the smaller. `make` answers none when no
    /// patch can be made (a different run or chat) and `Empty` when nothing changed.
    fn deliver(&self, previous: Option<&Arc<Snapshot>>, acknowledged: Option<i64>, make: impl FnOnce(&Snapshot, &Snapshot) -> Made) -> Delivered {
        let whole = || Delivered { json: Some(self.full.clone()), snapshot: self.snapshot.clone(), progress: false };
        let (Some(snapshot), Some(previous)) = (&self.snapshot, previous) else { return whole() };
        if Some(previous.version) != acknowledged {
            return whole();
        }
        let mut patches = self.patches.lock();
        patches.retain(|(held, _)| held.strong_count() > 0);
        if let Some((_, delivered)) = patches.iter().find(|(held, _)| std::ptr::eq(held.as_ptr(), Arc::as_ptr(previous))) {
            return delivered.clone();
        }
        let delivered = match make(previous, snapshot) {
            Made::Empty => Delivered { json: None, snapshot: self.snapshot.clone(), progress: false },
            Made::None => whole(),
            Made::Patch { text, progress } => {
                let patch: Arc<str> = text.into();
                Delivered { json: Some(if patch.len() < self.full.len() { patch } else { self.full.clone() }), snapshot: self.snapshot.clone(), progress }
            }
        };
        patches.push((Arc::downgrade(previous), delivered.clone()));
        delivered
    }
}

enum Made {
    None,
    Empty,
    Patch { text: String, progress: bool },
}

fn rows_of(baseline: &Baseline) -> Option<&Rows> {
    match baseline {
        Baseline::Rows(rows) => Some(rows),
        _ => None,
    }
}

/// The `chats` part for a client with "chat-summary-deltas-v1": rows without `context`, and after the
/// first whole list only the rows that changed since the version the client acknowledged. `json` is
/// none when no row changed (only a context did): the part is then not sent, and the client moves
/// its base to the new version.
pub fn chat_rows_for(part: &Part, previous: Option<&Arc<Snapshot>>, acknowledged: Option<i64>) -> Result<Delivered> {
    if let (None, Some(rows)) = (part.chat_rows.get(), &part.chats) {
        let _ = part.chat_rows.set(Delivery::new(rows.lean().into(), Some(Baseline::Chats(rows.clone())), part.version));
    }
    if part.chat_rows.get().is_none() {
        let rows = part.parse()?;
        let lean = match rows {
            Value::Array(list) => Value::Array(
                list.into_iter()
                    .map(|row| match row {
                        Value::Object(mut fields) if fields.contains_key("context") => {
                            fields.shift_remove("context");
                            Value::Object(fields)
                        }
                        other => other,
                    })
                    .collect(),
            ),
            other => other,
        };
        let baseline = rows_by_id(lean.as_array().map(Vec::as_slice)).map(Baseline::Rows);
        let _ = part.chat_rows.set(Delivery::new(js::stringify(&lean).into(), baseline, part.version));
    }
    let delivery = part.chat_rows.get().ok_or_else(|| Error::new("no delivery"))?;
    Ok(delivery.deliver(previous, acknowledged, |before, now| {
        if let (Baseline::Chats(before), Baseline::Chats(now)) = (&before.baseline, &now.baseline) {
            return now.patch(before, acknowledged).map_or(Made::Empty, |text| Made::Patch { text, progress: false });
        }
        let (Some(before), Some(now)) = (rows_of(&before.baseline), rows_of(&now.baseline)) else { return Made::None };
        let delta = rows_delta(before, now);
        if delta.is_empty() { Made::Empty } else { Made::Patch { text: js::stringify(&patch_of("chats", acknowledged, None, None, &delta)), progress: false } }
    }))
}

/// Complete tasks in their authorized order. Unlike chat summaries these lose no fields.
/// Missing or duplicate IDs disable patches, so a task can never silently disappear.
pub fn task_rows_for(part: &Part, previous: Option<&Arc<Snapshot>>, acknowledged: Option<i64>) -> Delivered {
    let delivery = part.rows.get_or_init(|| {
        // A deeply nested result may exceed the parser's limits. It can still travel verbatim.
        let baseline = serde_json::from_str::<Vec<Value>>(&part.json).ok().and_then(index_rows).map(Baseline::Rows);
        Delivery::new(part.json.clone(), baseline, part.version)
    });
    delivery.deliver(previous, acknowledged, |before, now| {
        let (Some(before), Some(now)) = (rows_of(&before.baseline), rows_of(&now.baseline)) else { return Made::None };
        let delta = rows_delta(before, now);
        Made::Patch { text: js::stringify(&patch_of("tasks", acknowledged, None, None, &delta)), progress: false }
    })
}

/// A run's part (its steps; or, with `summaries`, the list of runs) for a session: whole, or the rows
/// that changed since the version the session acknowledged. All caches belong to one authorized,
/// versioned part.
pub fn run_rows_for(part: &Part, summaries: bool, previous: Option<&Arc<Snapshot>>, acknowledged: Option<i64>) -> Result<Delivered> {
    if part.rows.get().is_none() {
        let (full, value): (Arc<str>, Value) = if summaries {
            (part.json.clone(), part.parse()?)
        } else {
            let light = part.light()?;
            let value = serde_json::from_str(&light).map_err(|error| Error::new(error.to_string()))?;
            (light, value)
        };
        let baseline = if summaries { rows_by_id(value.as_array().map(Vec::as_slice)).map(Baseline::Rows) } else { step_baseline(&value) };
        let _ = part.rows.set(Delivery::new(full, baseline, part.version));
    }
    let delivery = part.rows.get().ok_or_else(|| Error::new("no delivery"))?;
    Ok(delivery.deliver(previous, acknowledged, |before, now| {
        if summaries {
            let (Some(before), Some(now)) = (rows_of(&before.baseline), rows_of(&now.baseline)) else { return Made::None };
            let delta = rows_delta(before, now);
            // Starting, ending, moving or losing access to a run is news in its own right.
            let progress = delta.remove.is_empty()
                && delta.order.is_none()
                && !delta.set.is_empty()
                && delta.set.iter().all(|row| {
                    row.at("status") == "Working" && before.get(row.at("id").as_str().unwrap_or_default()).is_some_and(|was| was.at("status") == "Working")
                });
            return Made::Patch { text: js::stringify(&patch_of("summaries", acknowledged, None, None, &delta)), progress };
        }
        let (Baseline::Steps { id: before_id, metadata: before_meta, rows: before_rows }, Baseline::Steps { id, metadata, rows }) =
            (&before.baseline, &now.baseline)
        else {
            return Made::None;
        };
        if before_id != id {
            return Made::None;
        }
        let delta = rows_delta(before_rows, rows);
        let changed = (!deep_equal(before_meta, metadata)).then_some(metadata);
        Made::Patch { text: js::stringify(&patch_of("steps", acknowledged, Some(id), changed, &delta)), progress: false }
    }))
}

/// One chat's page for a client with "chat-page-deltas-v1": diffs messages, finished runs, todos and
/// pane against the version the client acknowledged. `json` is none when nothing changed (a chat
/// that was let go of and watched again unchanged), so the client moves its baseline to the new
/// version with zero bytes sent.
pub fn chat_page_for(part: &Part, previous: Option<&Arc<Snapshot>>, acknowledged: Option<i64>, light: bool) -> Result<Delivered> {
    let slot = if light { &part.page_light } else { &part.page_full };
    if slot.get().is_none() {
        let (full, value): (Arc<str>, Value) = if light {
            let text = part.light()?;
            let value = serde_json::from_str(&text).map_err(|error| Error::new(error.to_string()))?;
            (text, value)
        } else {
            (part.json.clone(), part.parse()?)
        };
        let _ = slot.set(Delivery::new(full, page_baseline(&value), part.version));
    }
    let delivery = slot.get().ok_or_else(|| Error::new("no delivery"))?;
    Ok(delivery.deliver(previous, acknowledged, |before, now| {
        let (Baseline::Page(before), Baseline::Page(now)) = (&before.baseline, &now.baseline) else { return Made::None };
        match page_delta(before, now, acknowledged) {
            None => Made::None,
            Some(PageDelta::Empty) => Made::Empty,
            Some(PageDelta::Patch(patch)) => Made::Patch { text: js::stringify(&patch), progress: false },
        }
    }))
}

/// Keeps a bounded LRU of chat page baselines per session (by count and total serialized bytes).
pub fn remember_chat_page_base(
    bases: &mut IndexMap<String, Arc<Snapshot>>,
    name: &str,
    snapshot: Option<&Arc<Snapshot>>,
    max_entries: usize,
    max_bytes: usize,
) {
    bases.shift_remove(name);
    let Some(snapshot) = snapshot.filter(|snapshot| snapshot.bytes <= max_bytes) else { return };
    bases.insert(name.to_owned(), snapshot.clone());
    let mut total: usize = bases.values().map(|entry| entry.bytes).sum();
    while bases.len() > max_entries || total > max_bytes {
        let Some((_, oldest)) = bases.shift_remove_index(0) else { break };
        total -= oldest.bytes;
    }
}
