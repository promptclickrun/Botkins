//! This computer's state as its window shows it: `workspace.snapshot()` with the owner's view of it
//! (`desktop/desktop/admin-view.mjs`, `chat-sections-ipc.mjs`) and what `appSnapshot` in
//! `desktop/desktop/main.mjs` adds to it.
//!
//! It is made in pieces, each with a version in [`Held`]. The workspace names what changed
//! ([`Marks`]); only a field whose source changed is made again, and of the chats and runs only the
//! ones that changed. A new word of a reply makes the live fields and the run that works, never the
//! chat it is in.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::{Marks, Workspace};
use bk_engine::{TurnEngine, is_shown, ready_to_show};
use bk_state::{Doc, Docs, List, State};

use crate::{around::Around, held::Held, seams::Fleet};

/// The steps of so many turns that changed are read while the state is held: most are in memory.
const FEW: usize = 4;
/// What the Link keeps for itself: the window has its own fields by these names.
const OF_LINK: [&str; 7] = ["meta", "team", "phones", "host", "asks", "credentials", "voice"];
/// The fields that the window makes itself: the Link's own view of the spaces, and no mentions of other people.
const OWN: [&str; 2] = ["spaces", "mentions"];
/// The state's own keys that the window is never given.
const HIDDEN_KEYS: [&str; 4] = ["feedBriefs", "newBotOff", "outgoingDispatches", "turnNamesPass"];
/// The live lists as the owner's cut takes them.
const LIVE: [&str; 8] = ["streams", "intents", "thinking", "speakers", "queued", "steerable", "typing", "compactions"];
/// The fields that go through the owner's cut while Admin mode is off.
const CUT: [&str; 5] = ["bots", "panels", "board", "proactive", "requests"];

/// What a build is made from.
pub(crate) struct Ctx<'a> {
    pub ws: &'a Arc<Workspace>,
    pub engine: &'a TurnEngine,
    pub around: &'a dyn Around,
    pub fleet: &'a dyn Fleet,
    /// This window's choice of Admin mode.
    pub admin: bool,
    /// Counts what the other computers told since the window began.
    pub signal: u64,
    /// None for the terminal's explicit snapshot, otherwise the window's current chat.
    pub window: Option<Option<String>>,
}

/// A chat as it was built, and what that was made from.
struct Built {
    /// The chat without its messages, with the Link's marks on it.
    core: Value,
    value: Arc<Value>,
}

/// Builds this computer's state, piece by piece.
#[derive(Default)]
pub(crate) struct Local {
    first: bool,
    chats: HashMap<String, Built>,
    order: Vec<String>,
    chat_at: HashMap<String, usize>,
    viewing: Option<String>,
    run_at: HashMap<String, usize>,
    working: HashSet<String>,
    detailed: HashSet<String>,
    run_dirty: HashSet<String>,
    visible: HashSet<String>,
    runs: HashMap<String, Arc<Value>>,
    run_order: Vec<String>,
    /// What the owner's cut takes, before it.
    raw: HashMap<String, Value>,
    external: HashMap<String, String>,
    busy: HashSet<String>,
    link_rev: Option<u64>,
    slow: Option<(u64, u64, bool, bool)>,
    /// The chats whose item the cut changed.
    adjusted: HashMap<String, Value>,
    held_admin: Option<bool>,
}

impl Local {
    pub(crate) fn new() -> Self {
        Self { first: true, ..Self::default() }
    }

    /// Forgets all of it: the window showed another computer meanwhile.
    pub(crate) fn reset(&mut self) {
        *self = Self::new();
    }

    /// Makes the state again where something changed.
    pub(crate) fn update(&mut self, c: &Ctx<'_>, held: &mut Held, marks: &Marks) {
        let link_rev = c.around.revision();
        let link_changed = self.link_rev != Some(link_rev);
        self.link_rev = Some(link_rev);
        let admin_changed = self.held_admin != Some(c.admin);
        self.held_admin = Some(c.admin);
        let cuts = c.around.has_admin_mode() && !c.admin;
        // Whether a quiet turn is shown is in its steps, which are on disk for all but the last ones.
        let changed = &marks.state.runs;
        if self.first || changed.len() > FEW {
            ready_to_show(c.ws, |run| self.first || changed.contains(&run.id));
        }
        let mut cut_dirty = self.first || admin_changed || link_changed;
        let mut touched: Vec<String> = Vec::new();

        // Nobody waits for the fields, nor for thousands of chats the first time. What changes meanwhile is among the marks of
        // the next build.
        let before = c.ws.snapshot();
        self.fields(c, &before, marks, held, &mut cut_dirty, cuts, false);
        let first = self.first;
        let mut chats_and_runs = |state: &State| {
            self.fields(c, state, marks, held, &mut cut_dirty, cuts, true);
            let chats_changed = self.chats(c, state, marks, link_changed || self.first, held, &mut touched, &mut cut_dirty);
            let tail_changed = self.viewing.as_ref().map_or(!self.detailed.is_empty(), |id| touched.contains(id));
            (chats_changed, self.runs(c, state, marks, tail_changed))
        };
        let (chats_changed, runs_changed) = if first {
            chats_and_runs(&before)
        } else {
            // What a bot writes is in the window either as it is written or in the message it became, so both are taken at once.
            drop(before);
            chats_and_runs(&c.ws.read())
        };

        self.owner_view(c, held, cuts, cut_dirty, &touched, runs_changed || admin_changed, chats_changed || admin_changed);
        self.about(c, held, marks, link_changed);
        self.first = false;
    }

    /// Holds a field: the ones the owner's cut takes wait for it.
    fn put_field(&mut self, held: &mut Held, cut_dirty: &mut bool, cuts: bool, name: &str, value: Value) {
        if CUT.contains(&name) || LIVE.contains(&name) {
            if self.raw.get(name) != Some(&value) {
                self.raw.insert(name.to_owned(), value);
                *cut_dirty |= CUT.contains(&name);
            }
        } else if name == "reminders" && cuts && value.is_array() {
            // The reminders are for the Link to pass on: the window is shown only the owner's own.
            held.put(
                name,
                Value::Array(
                    value
                        .as_array()
                        .map(Vec::as_slice)
                        .unwrap_or_default()
                        .iter()
                        .filter(|reminder| reminder.text("person") == Some("owner"))
                        .cloned()
                        .collect(),
                ),
            );
        } else {
            held.put(name, value);
        }
    }

    /// The fields that features show and the state's own keys: those that change with every word of a turn, or all others.
    #[allow(clippy::too_many_arguments)]
    fn fields(&mut self, c: &Ctx<'_>, state: &State, marks: &Marks, held: &mut Held, cut_dirty: &mut bool, cuts: bool, live: bool) {
        let shown = c.ws.registry().shown();
        let typing = c.around.typing();
        let mine = shown.iter().filter(|field| field.from.iter().any(|from| bk_linksync::parts::LIVE.contains(from)) == live);
        for field in mine.filter(|field| !(OF_LINK.contains(&field.name) || OWN.contains(&field.name) || field.name == "typing" && typing.is_some())) {
            if self.first
                || field.from.iter().any(|from| marks.has(from))
                || (!CUT.contains(&field.name) && !LIVE.contains(&field.name) && held.field(field.name).is_none())
            {
                let made = (field.make)(c.ws, state);
                self.put_field(held, cut_dirty, cuts, field.name, made);
            }
        }
        if live {
            return;
        }
        if let Some(typing) = typing {
            self.put_field(held, cut_dirty, cuts, "typing", typing);
        }
        let mut names: Vec<&str> = vec!["bots", "settings"];
        names.extend(Docs::ALL.iter().map(|docs| docs.key()).filter(|name| !OWN.contains(name)));
        names.extend(state.keys().iter().map(|(name, _)| name).filter(|name| !HIDDEN_KEYS.contains(name) && !OF_LINK.contains(name) && !OWN.contains(name)));
        for name in names.into_iter().filter(|name| !shown.iter().any(|field| field.name == *name)) {
            if self.first || marks.has(name) || (held.field(name).is_none() && !self.raw.contains_key(name)) {
                self.put_field(held, cut_dirty, cuts, name, plain(state, name));
            }
        }
    }

    /// The chats, each made again only when it changed. Gives whether the list of them did.
    #[allow(clippy::too_many_arguments)]
    fn chats(&mut self, c: &Ctx<'_>, state: &State, marks: &Marks, all_link: bool, held: &mut Held, touched: &mut Vec<String>, cut_dirty: &mut bool) -> bool {
        let all = self.first || all_link || marks.has("bots") || marks.has("settings");
        let mut lists = marks.state.chat_list || self.first;
        let mut wanted: HashSet<String> = marks.state.chats.iter().cloned().collect();
        let viewing = c.window.clone().flatten();
        let switched = self.viewing != viewing;
        if switched {
            wanted.extend(self.viewing.take());
            wanted.extend(viewing.iter().cloned());
            self.viewing = viewing;
        }
        wanted.extend(c.around.moved(c.ws, state, marks, self.first));
        if self.first || marks.has("tasks") {
            let external: HashMap<String, String> = c.ws.tasks().external_requests(state).into_iter().collect();
            wanted.extend(self.external.keys().chain(external.keys()).filter(|id| self.external.get(*id) != external.get(*id)).cloned());
            self.external = external;
        }
        if marks.has("live") {
            // A chat whose turn is over by now is looked at once more.
            let busy: HashSet<String> = c.ws.active.all().into_iter().map(|turn| turn.chat_id.clone()).collect();
            wanted.extend(busy.iter().cloned());
            wanted.extend(std::mem::replace(&mut self.busy, busy));
        }
        lists |= is_ahead(state.chats(), &self.chat_at, &wanted, |chat| &chat.id);
        if !(all || lists || !wanted.is_empty()) {
            return false;
        }
        if lists {
            self.chat_at = state.chats().iter().enumerate().map(|(at, chat)| (chat.id.clone(), at)).collect();
        }
        let invites = c.around.invites();
        let mut cores: Vec<(usize, Value)> = Vec::new();
        let indices: Vec<usize> =
            if all || lists { (0..state.chats().len()).collect() } else { wanted.iter().filter_map(|id| self.chat_at.get(id).copied()).collect() };
        for at in indices {
            let chat = &state.chats()[at];
            let id = &chat.id;
            if !(all || wanted.contains(id) || (lists && !self.chats.contains_key(id))) {
                continue;
            }
            let mut shown = c.engine.chat_shown(c.ws, state, chat);
            shown.set("externalTaskRequestId", self.external.get(id).cloned());
            if let Some(actions) = c.around.inbox_actions(state, chat) {
                shown.put("inboxActions", actions);
            }
            if let Some(invited) = invites.get(id).filter(|invited| !invited.is_empty()) {
                shown.put("invited", invited.clone());
            }
            cores.push((at, Value::Object(shown)));
        }
        // The owner's sections, and the ones whose rules match each chat.
        let looked: Vec<Value> = cores.iter().map(|(_, core)| core.clone()).collect();
        let sections = c.around.sections(state, &looked);
        let marked = match &sections {
            Some(sections) => bk_team::views::with_chat_sections(&looked, &sections.of, Some(&sections.matched)),
            None => looked,
        };
        for ((at, _), core) in cores.into_iter().zip(marked) {
            let chat = &state.chats()[at];
            let id = chat.id.clone();
            // A chat whose messages did not change and whose core is the same is as it was.
            let same = !all && !switched && !marks.state.chats.contains(&id) && self.chats.get(&id).is_some_and(|built| built.core == core);
            if same {
                continue;
            }
            let mut value = core.as_object().cloned().unwrap_or_default();
            if c.window.is_some() {
                let open = self.viewing.as_ref() == Some(&id);
                let total = chat.messages.len();
                let previous = self.chats.get(&id).map(|old| old.value.at("loaded"));
                let old_from = previous.and_then(|p| p.at("from").as_u64()).unwrap_or_default() as usize;
                let invalidate = marks.state.messages_from.get(&id).is_some_and(|at| *at < old_from);
                let revision = previous.and_then(|p| p.at("revision").as_u64()).unwrap_or_default() + u64::from(invalidate);
                let messages = if open {
                    crate::history::page(chat, total, crate::history::TAIL)
                } else {
                    chat.messages.last().map(bk_linksync::summaries::last_word).into_iter().collect()
                };
                value.put("loaded", json!({"from": total - messages.len(), "total": total, "open": open, "local": true, "revision": revision}));
                value.put("count", total);
                value.put("messages", messages);
            } else {
                value.put("messages", Value::Array(chat.messages.iter().map(|message| Value::Object(Doc::to_map(message))).collect::<Vec<_>>()));
            }
            *cut_dirty |= self.chats.get(&id).is_none_or(|built| !same_access(&built.core, &core)) || self.adjusted.contains_key(&id);
            self.chats.insert(id.clone(), Built { core, value: Arc::new(Value::Object(value)) });
            touched.push(id);
        }
        if let Some(sections) = sections {
            held.put("chatSections", sections.list);
        }
        if lists {
            let there: HashSet<&str> = state.chats().iter().map(|chat| chat.id.as_str()).collect();
            self.chats.retain(|id, _| there.contains(id.as_str()));
            self.order = state.chats().iter().map(|chat| chat.id.clone()).collect();
        }
        *cut_dirty |= lists;
        lists
    }

    /// The runs that are shown, each made again only when it changed or while it works.
    fn runs(&mut self, c: &Ctx<'_>, state: &State, marks: &Marks, tail_changed: bool) -> bool {
        let mut reorder = self.first || marks.state.run_list;
        let mut wanted: HashSet<_> = marks.state.runs.iter().cloned().collect();
        // The open transcript draws work inline. Only the few turns named by its tail
        // need step bodies, and they return to summaries when the person switches chat.
        if tail_changed {
            let detailed = self
                .viewing
                .as_ref()
                .and_then(|id| self.chats.get(id))
                .into_iter()
                .flat_map(|chat| chat.value.list("messages").iter().rev())
                .filter_map(|message| message.text("runId").map(str::to_owned))
                .collect();
            wanted.extend(self.detailed.symmetric_difference(&detailed).cloned());
            self.detailed = detailed;
        }
        if marks.has("live") || marks.has("stream") {
            wanted.extend(self.working.iter().cloned());
        }
        reorder |= is_ahead(state.runs(), &self.run_at, &wanted, |run| &run.id);
        if reorder {
            self.run_at = state.runs().iter().enumerate().map(|(at, run)| (run.id.clone(), at)).collect();
            self.runs.retain(|id, _| self.run_at.contains_key(id));
            self.working.retain(|id| self.run_at.contains_key(id));
            wanted.extend(self.run_at.keys().filter(|id| !self.runs.contains_key(*id)).cloned());
        }
        for id in wanted {
            let Some(run) = self.run_at.get(&id).and_then(|at| state.runs().get(*at)) else { continue };
            if run.is_working() {
                self.working.insert(id.clone());
            } else {
                self.working.remove(&id);
            }
            if !is_shown(c.ws, run) {
                reorder |= self.runs.remove(&id).is_some();
                continue;
            }
            let value = if c.window.is_none()
                || run.is_working()
                || (self.detailed.contains(&id) && self.viewing.as_ref() == Some(&run.chat_id) && run.steps.len() <= 64)
            {
                c.engine.run_shown(c.ws, run)
            } else {
                crate::history::summary(run)
            };
            reorder |= self.runs.get(&id).is_none_or(|old| old.get("chatId") != value.get("chatId"));
            self.runs.insert(id.clone(), Arc::new(value));
            self.run_dirty.insert(id);
        }
        if reorder {
            self.run_order = state.runs().iter().filter(|run| self.runs.contains_key(&run.id)).map(|run| run.id.clone()).collect();
        }
        reorder
    }

    // Only a membership change can alter which completed runs appear. The team cut keeps
    // exactly the runs whose chat survived it (bk_team::filter::owner_parts).
    #[allow(clippy::too_many_arguments)]
    fn owner_view(&mut self, c: &Ctx<'_>, held: &mut Held, cuts: bool, dirty: bool, touched: &[String], mut run_list: bool, chat_list: bool) {
        let mut writes: Vec<String> = touched.to_vec();
        let mut fields: HashMap<String, Value> = if cuts && !dirty {
            LIVE.iter()
                .filter_map(|&name| {
                    let mut field = self.raw.get(name)?.clone();
                    field.as_object_mut()?.retain(|chat, _| self.visible.contains(chat));
                    Some((name.to_string(), field))
                })
                .collect()
        } else {
            self.raw.clone()
        };
        let mut chats = None;
        if cuts && dirty {
            let stubs: Vec<Value> = self.order.iter().filter_map(|id| self.chats.get(id)).map(|built| built.core.clone()).collect();
            let mut live = Map::new();
            for name in LIVE.into_iter().filter(|name| fields.get(*name).is_some_and(Value::is_object)) {
                live.put(name, fields[name].clone());
            }
            live.put("requests", fields.get("requests").cloned().unwrap_or_else(|| json!([])));
            let active: Vec<Value> =
                fields.get("streams").and_then(Value::as_object).map(|streams| streams.keys().map(|key| json!(key)).collect()).unwrap_or_default();
            live.put("active", active);
            let mut parts = Map::new();
            parts.put("chats", stubs.clone());
            parts.put("runs", json!([]));
            for name in ["bots", "panels", "board"] {
                parts.put(name, fields.get(name).cloned().unwrap_or_else(|| json!([])));
            }
            parts.put("live", Value::Object(live));
            if let Some(proactive) = fields.get("proactive") {
                parts.put("proactive", proactive.clone());
            }
            match c.around.cut(&Value::Object(parts)) {
                Ok(cut) => {
                    let listed = cut.list("chats");
                    chats = Some(listed.iter().filter_map(|chat| chat.text("id").map(str::to_owned)).collect::<Vec<_>>());
                    // A chat the cut changed shows it: what it took away, and what it set.
                    let before: HashMap<&str, &Value> = stubs.iter().filter_map(|stub| Some((stub.text("id")?, stub))).collect();
                    let mut adjusted = HashMap::new();
                    for kept in listed {
                        let Some(id) = kept.text("id") else { continue };
                        if let (Some(stub), Some(built)) = (before.get(id), self.chats.get(id))
                            && **stub != *kept
                        {
                            adjusted.insert(id.to_owned(), adjust(&built.value, stub, kept));
                        }
                    }
                    writes.extend(adjusted.keys().chain(self.adjusted.keys()).cloned());
                    self.adjusted = adjusted;
                    for name in ["bots", "panels", "board"] {
                        fields.insert(name.into(), cut.at(name).clone());
                    }
                    for name in LIVE.into_iter().filter(|name| cut.at("live").at(name).is_object()) {
                        fields.insert(name.into(), cut.at("live").at(name).clone());
                    }
                    fields.insert("requests".into(), cut.at("live").at("requests").clone());
                    if cut.has("proactive") {
                        fields.insert("proactive".into(), cut.at("proactive").clone());
                    }
                }
                Err(error) => {
                    // What was shown last stays: the uncut lists are never shown.
                    tracing::warn!("The owner's view could not be cut: {error}");
                    self.held_admin = None;
                    return;
                }
            }
        } else if !cuts && (self.first || chat_list) {
            chats = Some(self.order.clone());
            writes.extend(self.adjusted.drain().map(|(id, _)| id));
        }
        if let Some(order) = &chats {
            let allowed: HashSet<_> = order.iter().cloned().collect();
            writes.extend(allowed.difference(&self.visible).cloned());
            run_list |= self.visible != allowed;
            self.visible = allowed;
        }
        for (name, value) in fields {
            held.put(&name, value);
        }
        for id in writes.into_iter().filter(|id| self.visible.contains(id)) {
            let Some(built) = self.chats.get(&id) else { continue };
            held.put_item("chats", &id, self.adjusted.get(&id).cloned().unwrap_or_else(|| (*built.value).clone()));
        }
        if let Some(order) = chats {
            held.set_order("chats", order);
        }
        let allowed = |row: &Value| !cuts || row.text("chatId").is_some_and(|chat| self.visible.contains(chat));
        if run_list {
            let mut order = Vec::new();
            for id in &self.run_order {
                let row = &self.runs[id];
                if allowed(row) {
                    order.push(id.clone());
                    if held.list("runs").and_then(|list| list.get(id)).is_none() {
                        self.run_dirty.insert(id.clone());
                    }
                }
            }
            held.set_order("runs", order);
        }
        for id in self.run_dirty.drain() {
            if let Some(row) = self.runs.get(&id).filter(|row| allowed(row)) {
                held.put_item("runs", &id, (**row).clone());
            }
        }
    }
    /// What the window adds: the team, the phones, the profile, which computers there are.
    fn about(&mut self, c: &Ctx<'_>, held: &mut Held, marks: &Marks, link_changed: bool) {
        let existing = {
            let state = c.ws.read();
            let node = state.key("nodeHost");
            !state.bots().is_empty() || !state.chats().is_empty() || node.yes("enabled")
        };
        let hosts = c.fleet.hosts();
        let key = (c.around.revision(), c.signal, existing || !hosts.is_empty(), c.admin);
        let slow = self.slow != Some(key) || link_changed || marks.has("settings") || marks.has("profile");
        self.slow = Some(key);
        if slow {
            match c.around.team() {
                Some(team) => {
                    held.put("team", team);
                }
                None => {
                    held.drop_field("team");
                }
            }
            match c.around.profile(existing || !hosts.is_empty()) {
                Some(profile) => {
                    held.put("profile", profile);
                }
                None => {
                    held.drop_field("profile");
                }
            }
            if c.around.has_admin_mode() {
                held.put("adminMode", Value::Bool(c.admin));
            } else {
                held.drop_field("adminMode");
            }
            match c.around.spaces(c.around.has_admin_mode().then_some(c.admin)) {
                Some(spaces) => {
                    held.put("spaces", spaces);
                }
                None => {
                    held.drop_field("spaces");
                }
            }
        }
        held.put("phones", json!({ "revision": c.around.phones_revision() }));
        held.put("remote", remote_of(c, hosts));
    }
}

/// Whether a list is not the one its places (`at`) were noted from, as far as these items go. The changes are taken before the
/// state is looked at, so something can have come or gone in between that they don't tell of: then every place after it is
/// another item's.
fn is_ahead<T>(list: &List<T>, at: &HashMap<String, usize>, wanted: &HashSet<String>, id: impl Fn(&T) -> &String) -> bool {
    list.len() != at.len() || wanted.iter().any(|name| at.get(name).is_some_and(|at| list.get(*at).is_none_or(|item| id(item) != name)))
}

/// The `remote` field when this computer is the one shown.
pub(crate) fn remote_of(c: &Ctx<'_>, hosts: Vec<Value>) -> Value {
    let mut remote = Map::new();
    remote.put("using", Value::Null);
    remote.put("unified", false);
    remote.put("unifiedEnabled", c.fleet.unified_enabled());
    remote.put("localName", c.around.local_name());
    remote.set("localServerId", c.around.server_id().filter(|id| !id.is_empty()));
    remote.put("settingsHost", "local");
    remote.put("unifiedHosts", json!([]));
    remote.put("hosts", hosts);
    remote.put("selection", c.fleet.selection());
    Value::Object(remote)
}

fn plain(state: &State, name: &str) -> Value {
    let docs = Docs::ALL.into_iter().find(|docs| docs.key() == name);
    match (name, docs) {
        ("bots", _) => state.bots().iter().map(|bot| Value::Object(Doc::to_map(bot))).collect(),
        (_, Some(docs)) => state.docs(docs).to_vec().into(),
        ("settings", _) => state.settings().clone(),
        _ => state.key(name).clone(),
    }
}

/// A chat as the cut changed it: the stub's fields that are gone from `kept` are taken off the item, and the
/// ones that differ are set.
fn adjust(item: &Value, stub: &Value, kept: &Value) -> Value {
    let mut item = item.as_object().cloned().unwrap_or_default();
    for (key, was) in stub.as_object().into_iter().flatten() {
        match kept.get(key) {
            None => {
                item.shift_remove(key);
            }
            Some(now) if now != was => {
                item.insert(key.clone(), now.clone());
            }
            Some(_) => {}
        }
    }
    for (key, now) in kept.as_object().into_iter().flatten().filter(|(key, _)| stub.get(key.as_str()).is_none()) {
        item.insert(key.clone(), now.clone());
    }
    Value::Object(item)
}

fn same_access(before: &Value, after: &Value) -> bool {
    ["id", "botId", "botIds", "main", "createdBy", "hostDispatch", "invited"].iter().all(|key| before.get(key) == after.get(key))
}
