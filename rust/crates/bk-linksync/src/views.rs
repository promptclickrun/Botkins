//! What one person may see of the parts.
//!
//! The owner's device with admin mode on is sent the parts as they are. Every other one is sent a
//! cut of them, made by the rules of `bk-team` and kept for all devices of the same person. A cut is
//! made again when a part it depends on changed. While a reply is written only the live part is.
//!
//! Follows `viewParts` in desktop/desktop/link/server.mjs.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use bk_base::{Json, JsonMut, Map, Value, js};
use bk_core::OWNER;
use bk_linkextras::{ChatRow, ChatRows, Part, light_run};
use bk_team::filter::{Extra, filter_parts, owner_approval_chats, owner_parts};
use indexmap::IndexMap;

use crate::{
    parts::Parts,
    side::{Principal, Side},
    summaries::quiet_live,
};

/// How a session looks at the parts.
#[derive(Clone, Debug)]
pub struct Look<'a> {
    pub principal: &'a Principal,
    /// The chats it watches, and those whose thoughts it follows.
    pub watching: &'a [String],
    pub reasoning_watch: &'a [String],
    /// It is sent whether there is text, and the text itself apart from that, or not at all.
    pub quiet: bool,
    /// It follows thoughts apart from the run they belong to.
    pub reasoning: bool,
    /// It is sent short steps.
    pub light: bool,
}

/// A cut of the parts, with versions of its own.
#[derive(Default)]
pub struct View {
    stamp: String,
    live_rev: u64,
    waiting: Vec<String>,
    pub parts: IndexMap<String, Arc<Part>>,
    /// The chats a small device is sent text of. Nothing for the others, which are sent it of every
    /// chat they see.
    pub texts: Option<HashSet<String>>,
}

/// The cuts that are kept, by whose they are.
#[derive(Default)]
pub struct Views {
    held: HashMap<String, View>,
}

/// While a run is followed with its thoughts apart, they aren't sent again with it.
pub fn compact_run(run: &Value, light: bool) -> Value {
    if run.text("status") != Some("Working") {
        return run.clone();
    }
    let mut shown = if light { light_run(run) } else { run.clone() };
    let thoughts = !shown.list("reasoning").is_empty();
    if let Some(run) = shown.as_object_mut() {
        run.shift_remove("reasoning");
        if thoughts {
            run.insert("hasReasoning".into(), true.into());
        }
    }
    shown
}

impl Parts {
    /// The names of the parts a session follows, in order.
    pub fn names(&self, watching: &[String]) -> Vec<String> {
        let of_all = self.held.keys().filter(|name| *name != "quietLive" && !["chat:", "run:", "context:"].iter().any(|prefix| name.starts_with(prefix)));
        of_all.cloned().chain(watching.iter().flat_map(|id| ["chat:", "run:", "context:"].map(|prefix| format!("{prefix}{id}")))).collect()
    }

    /// The value of a part of the owner's.
    pub fn value(&self, name: &str) -> Value {
        self.values.get(name).or_else(|| self.watched.get(name)).cloned().unwrap_or_default()
    }
}

impl Views {
    pub fn forget(&mut self, device: &str) {
        self.held.remove(&format!("device:{device}"));
    }

    /// The parts a small device follows: a gadget, or a browser extension.
    pub fn small(&mut self, parts: &mut Parts, side: &dyn Side, device: &str) -> Option<&View> {
        let small = side.small_view(device, &|name| parts.value(name))?;
        let view = self.held.entry(format!("device:{device}")).or_default();
        let names: HashSet<&str> = small.parts.iter().map(|part| part.name).collect();
        view.parts.retain(|name, _| names.contains(name.as_str()));
        view.texts = Some(small.texts.into_iter().collect());
        for part in small.parts {
            // Of a part that holds a secret only what tells one from another stays: its text is made
            // each time it is sent.
            let mark = part.secret.clone().unwrap_or_else(|| js::stringify(&part.value));
            let key = format!("{}#", part.name);
            let same = view.parts.get(&key).is_some_and(|held| *held.json == *mark);
            let version = if same { view.parts[&key].version } else { parts.next_version() };
            view.parts.insert(part.name.to_owned(), Arc::new(Part::new(version, js::stringify(&part.value))));
            view.parts.insert(key, Arc::new(Part::new(version, mark)));
        }
        Some(view)
    }

    /// Lets go of what was only made to be sent once.
    pub fn drop_secrets(&mut self, device: &str) {
        if let Some(view) = self.held.get_mut(&format!("device:{device}")) {
            view.parts.retain(|name, _| name.ends_with('#'));
        }
    }

    /// The cut for a person's devices, made again as far as something changed. Nothing when the
    /// session is sent the parts as they are.
    pub fn cut(&mut self, parts: &mut Parts, side: &dyn Side, look: &Look<'_>) -> Option<&View> {
        let principal = look.principal;
        if principal.is_admin() && !look.reasoning {
            return None;
        }
        let person = match (principal.is_admin(), principal.member()) {
            (true, _) => "owner:admin".to_owned(),
            (_, None) => "owner".to_owned(),
            (_, Some(member)) => format!("member:{member}"),
        };
        let key = format!("{person}:{}:{}", if look.reasoning { "reasoning" } else { "legacy" }, if look.light { "light" } else { "full" });
        let stamp = format!("{}:{}:{}:{}", parts.rev, side.revision(), look.watching.join(","), look.reasoning_watch.join(","));
        let view = self.held.entry(key).or_default();
        if view.stamp == stamp && (look.quiet || view.live_rev == parts.live_rev) {
            return Some(view);
        }
        if principal.is_admin() {
            whole(view, parts, look, view.stamp == stamp);
            view.stamp = stamp;
            view.live_rev = parts.live_rev;
            return Some(view);
        }
        let mut waiting: Vec<String> = owner_approval_chats(parts.values.get("live")).into_iter().collect();
        waiting.sort();
        // Only text was added since: every other part is cut as it was. Unless the chats that wait
        // for the owner changed too, which both cuts list.
        let live_only = view.stamp == stamp && view.waiting == waiting;
        let team = side.team();
        let raw = raw(parts, principal, &team, &waiting, live_only);
        let values = cut(parts, side, &team, principal, &raw);
        let names = if live_only { vec!["live".to_owned()] } else { parts.names(look.watching) };
        // Before `live`, so that a full live part is always newer than its indicators.
        put(view, parts, "quietLive", js::stringify(&quiet_live(values.at("live"))));
        for name in names {
            // What the owner's cut leaves alone isn't looked at.
            if principal.is_owner() && raw.get(&name).is_none() && values.get(&name).is_none() {
                take(view, parts, &name);
                continue;
            }
            let Some(value) = values.get(&name) else {
                view.parts.shift_remove(&name);
                continue;
            };
            if name == "chats"
                && let Some(rows) = rows(parts, &raw, value, principal.is_owner())
            {
                let text = rows.whole();
                if view.parts.get(&name).is_none_or(|held| *held.json != *text) {
                    let version = parts.next_version();
                    view.parts.insert(name, Arc::new(Part::of_chats(version, text, Arc::new(rows))));
                }
                continue;
            }
            let whole = value.as_bool() == Some(true) && raw.at(&name).as_bool() == Some(true);
            let is_run = name.starts_with("run:");
            let text: Arc<str> = if is_run && look.reasoning {
                let run = if whole { parts.watched.get(&name).unwrap_or(&Value::Null) } else { value };
                js::stringify(&compact_run(run, look.light)).into()
            } else if whole || *value == *raw.at(&name) {
                // What the cut leaves alone is sent as the text there is.
                match parts.held.get(&name) {
                    Some(part) => part.json.clone(),
                    None => js::stringify(value).into(),
                }
            } else {
                js::stringify(value).into()
            };
            put_text(view, parts, &name, text);
        }
        let there: HashSet<&String> = parts.held.keys().collect();
        view.parts.retain(|name, _| there.contains(name));
        view.stamp = stamp;
        view.waiting = waiting;
        view.live_rev = parts.live_rev;
        Some(view)
    }
}

/// The parts as they are, for a device of the owner's with admin mode on that follows thoughts apart from their run: only
/// the runs that work are told in another way.
fn whole(view: &mut View, parts: &mut Parts, look: &Look<'_>, live_only: bool) {
    let names = if live_only { vec!["live".to_owned()] } else { parts.names(look.watching) };
    // Before `live`, so that a full live part is always newer than its indicators.
    take(view, parts, "quietLive");
    for name in names {
        match parts.watched.get(&name).filter(|_| name.starts_with("run:")) {
            Some(run) => {
                let text = js::stringify(&compact_run(run, look.light));
                put(view, parts, &name, text);
            }
            None => take(view, parts, &name),
        }
    }
    let there: HashSet<&String> = parts.held.keys().collect();
    view.parts.retain(|name, _| there.contains(name));
}

/// Takes a part as it is.
fn take(view: &mut View, parts: &mut Parts, name: &str) {
    let Some(part) = parts.held.get(name).cloned() else {
        view.parts.shift_remove(name);
        return;
    };
    if view.parts.get(name).is_some_and(|held| same(&held.json, &part.json)) {
        return;
    }
    let version = parts.next_version();
    view.parts.insert(name.to_owned(), Arc::new(part.again(version)));
}

fn same(a: &Arc<str>, b: &Arc<str>) -> bool {
    Arc::ptr_eq(a, b) || a == b
}

/// The rows of the chats somebody may see. A row the cut leaves as it is keeps the text there is.
fn rows(parts: &Parts, raw: &Value, cut: &Value, owner: bool) -> Option<ChatRows> {
    let held = parts.held.get("chats")?.chats()?;
    let before: HashMap<&str, &Value> = raw.list("chats").iter().filter_map(|row| Some((row.text("id")?, row))).collect();
    let row = |row: &Value| {
        let id = row.text("id").unwrap_or_default();
        // A row the owner's cut was only told the outline of is one it left as it is.
        let left = before.get(id).is_some_and(|before| if owner { before.has(OUTLINE) } else { *before == row });
        let text = held.get(id).filter(|_| left).cloned().unwrap_or_else(|| ChatRow::of(row));
        (id.to_owned(), text)
    };
    ChatRows::new(cut.as_array()?.iter().map(row))
}

fn put(view: &mut View, parts: &mut Parts, name: &str, text: String) {
    put_text(view, parts, name, text.into());
}

fn put_text(view: &mut View, parts: &mut Parts, name: &str, text: Arc<str>) {
    if view.parts.get(name).is_some_and(|held| same(&held.json, &text)) {
        return;
    }
    let version = parts.next_version();
    view.parts.insert(name.to_owned(), Arc::new(Part::new(version, text)));
}

/// What the owner's cut reads and changes. Every other part it leaves as it is.
const OWNERS: [&str; 10] = ["live", "chats", "runs", "childWork", "panels", "projectPanels", "board", "bots", "proactive", "meta"];
/// Marks the row of a chat of which only so much is given as the owner's cut needs, because it keeps the row.
const OUTLINE: &str = "\u{0}outline";

/// The chats for the owner's cut. A row it keeps, which is nearly every one, is given in outline: copying thousands of rows
/// a few times is what a change of one would cost otherwise.
fn outlined(chats: &Value, team: &Value) -> Value {
    let row = |row: &Value| {
        if !bk_team::views::in_chat(team, row, OWNER) {
            return row.clone();
        }
        let mut out = Map::new();
        for key in ["id", "botId", "botIds"] {
            out.set(key, row.get(key).cloned());
        }
        // It is the owner's own to the rules, whoever made it.
        out.insert(OUTLINE.into(), true.into());
        Value::Object(out)
    };
    chats.as_array().into_iter().flatten().map(row).collect()
}

/// The parts as the rules read them. An owner's pages stay whole, and stand as `true`, unless an
/// approval can show another person's alerts in them.
fn raw(parts: &Parts, principal: &Principal, team: &Value, waiting: &[String], live_only: bool) -> Value {
    let owner = principal.is_owner();
    let part = |name: &str| {
        let value = parts.values.get(name)?;
        let shared = owner && name == "chats" && parts.held.get("chats").is_some_and(|part| part.chats().is_some());
        Some((name.to_owned(), if shared { outlined(value, team) } else { value.clone() }))
    };
    if live_only {
        // What the cut of the live part looks at.
        return Value::Object(["live", "chats"].into_iter().filter_map(part).collect());
    }
    let mut raw: Map = if owner { OWNERS.into_iter().filter_map(part).collect() } else { parts.values.clone() };
    for (name, value) in &parts.watched {
        let whole = principal.is_owner() && (name.starts_with("run:") || name.strip_prefix("chat:").is_some_and(|id| !waiting.iter().any(|chat| chat == id)));
        raw.insert(name.clone(), if whole { true.into() } else { value.clone() });
    }
    Value::Object(raw)
}

fn cut(parts: &Parts, side: &dyn Side, team: &Value, principal: &Principal, raw: &Value) -> Value {
    let records = parts.space_records();
    let person = principal.person();
    let mut values = Value::Null;
    match principal.member() {
        None => side.with_extra(records, person, &mut |extra| values = owner_parts(raw, team, extra)),
        Some(member) => {
            let devices = side.member_devices(member);
            let matches = parts.section_matches.get(member);
            side.with_extra(records, person, &mut |extra| {
                let extra = Extra {
                    spaces: extra.spaces,
                    names: extra.names,
                    here: extra.here,
                    link_of: extra.link_of,
                    leaving: extra.leaving,
                    section_matches: matches,
                    member_devices: Some(&devices),
                };
                values = filter_parts(raw, &principal.value, team, &extra);
            });
            // An empty part is sent when something is taken away: a missing one would leave what the
            // device holds from before.
            if let Some(out) = values.as_object_mut() {
                for name in ["projects", "tasks"] {
                    if out.get(name).is_none_or(Value::is_null) {
                        out.insert(name.into(), Value::Array(Vec::new()));
                    }
                }
                if bk_base::json::truthy(raw.at("voice")) && !out.get("voice").is_some_and(bk_base::json::truthy) {
                    out.insert("voice".into(), Value::Null);
                }
            }
        }
    }
    values
}
