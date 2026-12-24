//! The unified view, made piece by piece.
//!
//! [`compose_unified_desktop_state`] makes all of it from everything that each computer said. While a
//! bot works on another computer that would be done many times a second, with thousands of chats that
//! are the same each time. Here a field is made again only when what it is made from changed, and a
//! chat or a run only when it is another one. Each piece comes from the same functions as the whole,
//! given just that piece, so that it says what the whole would say.

use std::collections::{HashMap, HashSet, hash_map::DefaultHasher};
use std::hash::{Hash, Hasher};
use std::sync::Arc;

use bk_base::json::{self, Json, Map, Value};

use crate::ids::LOCAL_HOST_ID;
use crate::js::{by_difference, number_of, sort_by_js};
use crate::scope::{RemoteEntry, RemoteMeta, compose_unified_desktop_state, scope_remote_snapshot, tag_local_snapshot};
use crate::view::snapshot_of;

/// A followed computer as it is held now.
pub struct Pooled<'a> {
    pub id: &'a str,
    /// The name it says, or else the one it was paired under.
    pub name: String,
    pub team: String,
    /// Whether this person is a member there, not its owner.
    pub member: bool,
    pub state: &'static str,
    pub route: Option<&'static str>,
    pub transport: Option<&'static str>,
    /// Which connection this is. Another one begins from nothing.
    pub serial: u64,
    pub parts: &'a Map,
    /// When each part last changed.
    pub stamps: &'a HashMap<String, u64>,
}

impl Pooled<'_> {
    /// The computer's row, as far as the merge reads it.
    pub fn row(&self) -> Value {
        let mut row = Map::new();
        row.insert("id".into(), self.id.into());
        row.insert("name".into(), self.name.as_str().into());
        row.insert("state".into(), self.state.into());
        if self.member {
            row.insert("member".into(), true.into());
        }
        if !self.team.is_empty() {
            row.insert("team".into(), self.team.as_str().into());
        }
        Value::Object(row)
    }

    /// Its row with what a client of it asks for too, as `unified_entries` gives it.
    pub fn full_row(&self) -> Value {
        let meta = self.parts.at("meta");
        let mut row = self.row().as_object().cloned().unwrap_or_default();
        row.insert("route".into(), self.route.map_or(Value::Null, Value::from));
        if let Some(transport) = self.transport {
            row.insert("transport".into(), transport.into());
        }
        row.insert("version".into(), meta.at("version").clone());
        row.insert("capabilities".into(), if meta.at("capabilities").is_null() { Value::Array(Vec::new()) } else { meta.at("capabilities").clone() });
        Value::Object(row)
    }

    /// Its state as a window reads it, of these parts only.
    pub fn snapshot(&self, names: &[&str], own: &Value) -> Value {
        let parts: Map = names.iter().filter_map(|name| Some(((*name).to_owned(), self.parts.get(*name)?.clone()))).collect();
        snapshot_of(&Value::Object(parts), own)
    }

    fn meta(&self) -> RemoteMeta<'_> {
        RemoteMeta { host_id: self.id, host_name: &self.name, member: self.member, team: &self.team }
    }

    /// Which computer this is, as every scoped thing of it says.
    fn identity(&self, hasher: &mut DefaultHasher) {
        (self.id, &self.name, &self.team, self.member, self.serial).hash(hasher);
    }

    /// When these parts last changed, as one number.
    fn stamped(&self, wanted: impl Fn(&str) -> bool) -> u64 {
        let one = |(name, stamp): (&String, &u64)| {
            let mut hasher = DefaultHasher::new();
            (name, stamp).hash(&mut hasher);
            hasher.finish()
        };
        // In any order: a map has none.
        self.stamps.iter().filter(|(name, _)| wanted(name)).map(one).fold(0, u64::wrapping_add)
    }
}

/// Fields that are made together, and what of a computer is behind them.
pub struct Group {
    pub fields: &'static [&'static str],
    parts: &'static [&'static str],
    /// Whether this computer's own settings are behind them too.
    own: bool,
    /// Whether it matters if a computer is online.
    online: bool,
}

const fn list(fields: &'static [&'static str], parts: &'static [&'static str]) -> Group {
    Group { fields, parts, own: false, online: false }
}

/// Every field of the merged state that other computers have a share in, but `chats` and `runs`.
pub const GROUPS: [Group; 18] = [
    Group { own: true, ..list(&["bots"], &["bots", "settings"]) },
    list(&["sections"], &["sections"]),
    list(&["chatSections"], &["chatSections"]),
    list(&["requests", "streams", "thinking", "intents", "speakers", "emotes", "compactions", "typing", "queued", "steerable"], &["live"]),
    list(&["childWork"], &["childWork"]),
    list(&["tasks"], &["tasks"]),
    list(&["workflows"], &["workflows"]),
    list(&["workflowRuns"], &["workflowRuns"]),
    list(&["channels"], &["channels"]),
    list(&["projects"], &["projects"]),
    list(&["panels"], &["panels"]),
    list(&["board"], &["board"]),
    list(&["templates"], &["templates"]),
    list(&["proactive"], &["proactive"]),
    Group { online: true, ..list(&["spaces"], &["spaces"]) },
    list(&["artifacts"], &["revs"]),
    Group { own: true, ..list(&["inboxMembers", "modelPickerHosts"], &["team", "settings"]) },
    // A private store belongs to one computer, not to every chat in this view.
    list(&["improvement"], &[]),
];

impl Group {
    /// A number for all that the fields are made from. `local` is when this computer's own share of them last changed, and `own` when
    /// its settings did.
    pub fn made_from(&self, local: &[u64], local_name: &str, own: u64, remotes: &[Pooled<'_>]) -> u64 {
        let mut hasher = DefaultHasher::new();
        (local, local_name, self.own.then_some(own)).hash(&mut hasher);
        for remote in remotes {
            remote.identity(&mut hasher);
            (self.online.then_some(remote.state), remote.stamped(|name| self.parts.contains(&name))).hash(&mut hasher);
        }
        hasher.finish()
    }

    /// The fields as the whole would have them. `local` holds this computer's own share of them, under the same names.
    pub fn make(&self, local: Map, local_name: &str, own: &Value, remotes: &[Pooled<'_>]) -> Vec<(&'static str, Value)> {
        let entries: Vec<RemoteEntry> = remotes.iter().map(|remote| RemoteEntry { host: remote.row(), snapshot: remote.snapshot(self.parts, own) }).collect();
        let mut made = match compose_unified_desktop_state(&Value::Object(local), local_name, &entries) {
            Value::Object(made) => made,
            _ => Map::new(),
        };
        self.fields.iter().filter_map(|field| Some((*field, made.remove(*field)?))).collect()
    }
}

/// A chat or a run in the merged list.
#[derive(Clone)]
pub struct Row {
    /// Its id in the merged list.
    pub id: String,
    pub value: Arc<Value>,
    /// What the list is ordered by, the newest first.
    at: f64,
}

struct Made {
    /// What the computer said, to tell whether it says something else now.
    said: Value,
    /// When what else goes into it last changed.
    stamp: u64,
    row: Row,
}

/// Which of the two long lists.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum List {
    Chats,
    Runs,
}

impl List {
    pub fn name(self) -> &'static str {
        match self {
            Self::Chats => "chats",
            Self::Runs => "runs",
        }
    }

    /// A number for all that the merged list is made from. `local` is when this computer's own list last changed.
    pub fn made_from(self, local: u64, local_name: &str, remotes: &[Pooled<'_>]) -> u64 {
        let mut hasher = DefaultHasher::new();
        (local, local_name).hash(&mut hasher);
        for remote in remotes {
            remote.identity(&mut hasher);
            remote.stamped(|name| self.has(name)).hash(&mut hasher);
        }
        hasher.finish()
    }

    fn at(self, row: &Value) -> f64 {
        number_of(row, if self == Self::Chats { &["updated", "created"] } else { &["time"] })
    }

    fn row(self, value: Value) -> Row {
        Row { id: value.text("id").unwrap_or_default().to_owned(), at: self.at(&value), value: Arc::new(value) }
    }

    /// The parts it is made from.
    fn has(self, part: &str) -> bool {
        part == "chats"
            || part.starts_with("chat:")
            || if self == Self::Chats { part.starts_with("context:") } else { part == "runs" || part.starts_with("run:") }
    }

    fn of(self, snapshot: Value) -> Option<Value> {
        let Value::Object(mut fields) = snapshot else { return None };
        match fields.remove(self.name())? {
            Value::Array(mut rows) if !rows.is_empty() => Some(rows.swap_remove(0)),
            _ => None,
        }
    }
}

/// One of the long lists as it was last made.
#[derive(Default)]
pub struct Rows {
    local: HashMap<String, (u64, Row)>,
    local_name: String,
    remotes: HashMap<String, OfOne>,
}

/// One computer's share.
#[derive(Default)]
struct OfOne {
    identity: u64,
    stamp: u64,
    made: HashMap<String, Made>,
    rows: Vec<Row>,
}

impl Rows {
    /// The merged list, the newest first. `local` is this computer's own, each with its id and the number of its last change.
    pub fn merge<'a>(&mut self, list: List, local: impl Iterator<Item = (&'a str, u64, &'a Value)>, local_name: &str, remotes: &[Pooled<'_>]) -> Vec<Row> {
        if self.local_name != local_name {
            self.local.clear();
            local_name.clone_into(&mut self.local_name);
        }
        let mut all: Vec<Row> = Vec::new();
        let mut kept: HashMap<String, (u64, Row)> = HashMap::with_capacity(self.local.len());
        for (id, version, value) in local {
            let row = match self.local.remove(id) {
                Some((held, row)) if held == version => row,
                _ => {
                    let mut one = Map::new();
                    one.insert(list.name().into(), Value::Array(vec![value.clone()]));
                    let Some(tagged) = list.of(tag_local_snapshot(&Value::Object(one), local_name, LOCAL_HOST_ID)) else { continue };
                    list.row(tagged)
                }
            };
            all.push(row.clone());
            kept.insert(id.to_owned(), (version, row));
        }
        self.local = kept;
        let here: HashSet<&str> = remotes.iter().map(|remote| remote.id).collect();
        self.remotes.retain(|id, _| here.contains(id.as_str()));
        for remote in remotes {
            let share = self.remotes.entry(remote.id.to_owned()).or_default();
            share.update(list, remote);
            all.extend(share.rows.iter().cloned());
        }
        let mut order: Vec<(f64, usize)> = all.iter().enumerate().map(|(index, row)| (row.at, index)).collect();
        sort_by_js(&mut order, |a, b| by_difference(b.0 - a.0));
        let mut rows: Vec<Option<Row>> = all.into_iter().map(Some).collect();
        order.into_iter().filter_map(|(_, index)| rows[index].take()).collect()
    }
}

impl OfOne {
    fn update(&mut self, list: List, remote: &Pooled<'_>) {
        let mut hasher = DefaultHasher::new();
        remote.identity(&mut hasher);
        let (identity, stamp) = (hasher.finish(), remote.stamped(|name| list.has(name)));
        if self.identity != identity {
            *self = Self { identity, ..Self::default() };
        } else if self.stamp == stamp {
            return;
        }
        self.stamp = stamp;
        let mut old = std::mem::take(&mut self.made);
        self.rows.clear();
        match list {
            List::Chats => self.chats(remote, &mut old),
            List::Runs => self.runs(remote, &mut old),
        }
    }

    /// Holds a row: the one there was, when it was made from the same.
    fn hold(&mut self, old: &mut HashMap<String, Made>, key: String, said: &Value, stamp: u64, make: impl FnOnce() -> Option<Row>) {
        let made = match old.remove(&key) {
            Some(made) if made.stamp == stamp && made.said == *said => made,
            _ => {
                let Some(row) = make() else { return };
                Made { said: said.clone(), stamp, row }
            }
        };
        self.rows.push(made.row.clone());
        self.made.insert(key, made);
    }

    fn chats(&mut self, remote: &Pooled<'_>, old: &mut HashMap<String, Made>) {
        // The few chats whose pages and context came too.
        let with_more: HashSet<&str> = remote.parts.keys().filter_map(|name| name.strip_prefix("chat:").or_else(|| name.strip_prefix("context:"))).collect();
        for summary in remote.parts.list("chats") {
            let id = if summary.has("id") { bk_base::js::string(summary.at("id")) } else { "undefined".to_owned() };
            let names = if with_more.contains(id.as_str()) { vec![format!("chat:{id}"), format!("context:{id}")] } else { Vec::new() };
            let stamp = if names.is_empty() { 0 } else { remote.stamped(|name| names.iter().any(|more| more == name)) };
            self.hold(old, id, summary, stamp, || {
                let mut parts = Map::new();
                parts.insert("chats".into(), Value::Array(vec![summary.clone()]));
                for name in &names {
                    if let Some(part) = remote.parts.get(name) {
                        parts.insert(name.clone(), part.clone());
                    }
                }
                Some(List::Chats.row(List::Chats.of(scope_remote_snapshot(&snapshot_of(&Value::Object(parts), &Value::Null), &remote.meta()))?))
            });
        }
    }

    fn runs(&mut self, remote: &Pooled<'_>, old: &mut HashMap<String, Made>) {
        // A run in a page of its chat, or the one that works now, says more than its row in the list. It takes that row's place.
        let with_more: HashSet<&str> = remote.parts.keys().filter_map(|name| name.strip_prefix("chat:").or_else(|| name.strip_prefix("run:"))).collect();
        let key_of = |run: &Value| if run.has("id") { run.at("id").to_string() } else { "\u{0}undefined".to_owned() };
        let mut more: Vec<(String, &Value)> = Vec::new();
        let mut place: HashMap<String, usize> = HashMap::new();
        let mut set = |run| {
            let key = key_of(run);
            match place.get(&key) {
                Some(at) => more[*at].1 = run,
                None => {
                    place.insert(key.clone(), more.len());
                    more.push((key, run));
                }
            }
        };
        if !with_more.is_empty() {
            for summary in remote.parts.list("chats") {
                let id = if summary.has("id") { bk_base::js::string(summary.at("id")) } else { "undefined".to_owned() };
                if !with_more.contains(id.as_str()) {
                    continue;
                }
                remote.parts.at(&format!("chat:{id}")).list("runs").iter().for_each(&mut set);
                let working = remote.parts.at(&format!("run:{id}"));
                if json::truthy(working.at("id")) {
                    set(working);
                }
            }
        }
        let mut listed: HashSet<String> = HashSet::new();
        let mut rows: Vec<(String, &Value)> = Vec::new();
        for run in remote.parts.list("runs") {
            let key = key_of(run);
            rows.push((key.clone(), place.get(&key).map_or(run, |at| more[*at].1)));
            listed.insert(key);
        }
        rows.extend(more.iter().filter(|(key, _)| !listed.contains(key)).cloned());
        for (key, run) in rows {
            self.hold(old, key, run, 0, || {
                let mut one = Map::new();
                one.insert("runs".into(), Value::Array(vec![run.clone()]));
                Some(List::Runs.row(List::Runs.of(scope_remote_snapshot(&Value::Object(one), &remote.meta()))?))
            });
        }
    }
}
