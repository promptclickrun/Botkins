//! What the window is sent when something changed. It follows `desktop/desktop/window-push.mjs`.
//!
//! The window gets two kinds of message. A change of anything but the live parts is a [`Patch`] on
//! the state the shell holds: the shell makes the whole state of it. While a bot streams, the state
//! changes with every word, and almost all of it is the live reply, its thinking and its steps: then
//! the window is sent only those, as the page's own `changed-hot` message (`src/hotState.ts`), with
//! the number of the state it builds on. Reply and thinking text carry a UTF-16 cursor and a suffix,
//! or replace from zero; a running turn's steps go one by one, and its thinking as small patches.
//!
//! The JavaScript decides what changed by writing the state as text, a short form of it on each push
//! and the whole of it now and then. Here every piece of the state has a version
//! ([`Held`](crate::held::Held)), so it is known at once, at no cost, which pieces differ from what
//! was sent. The messages are the same.

use bk_base::{Json, Map, Value, js, json};
use bk_proto::shell::Patch;
use std::sync::Arc;

use crate::{
    held::{Held, LISTS},
    ser,
};

/// The top-level fields of the state that change with every word of a reply.
pub const HOT_FIELDS: [&str; 10] = ["streams", "thinking", "intents", "speakers", "emotes", "steerable", "queued", "requests", "typing", "compactions"];
const BODY_FIELDS: [&str; 2] = ["streams", "thinking"];

fn is_body(name: &str) -> bool {
    BODY_FIELDS.contains(&name)
}

fn is_working(run: &Value) -> bool {
    run.text("status") == Some("Working")
}

/// Whether a bot streams: the state has a reply that is being written.
pub fn is_streaming(held: &Held) -> bool {
    held.value("streams").as_object().is_some_and(|streams| !streams.is_empty())
}

/// A running turn's fields but its steps.
fn rest_of(run: &Value) -> Value {
    let mut rest = run.as_object().cloned().unwrap_or_default();
    rest.shift_remove("steps");
    Value::Object(rest)
}

/// A running turn's fields but its steps and its thinking (`reasoning`), which grows like a reply.
fn bare_of(run: &Value) -> Value {
    let mut rest = run.as_object().cloned().unwrap_or_default();
    rest.shift_remove("steps");
    rest.shift_remove("reasoning");
    Value::Object(rest)
}

/// A thinking block's text, and what is not its text.
fn thought_parts(entry: &Value) -> (Option<&str>, Map) {
    let mut meta = entry.as_object().cloned().unwrap_or_default();
    meta.shift_remove("text");
    (entry.get("text").and_then(Value::as_str), meta)
}

/// How a running turn's thinking changed since `before`, as small patches the window applies
/// (`src/hotState.ts`, `mergeRun`): `{ at, from, add }` when a block's text grew, `{ at, entry }` for
/// a new or otherwise changed block. `Some(None)` when nothing changed; `None` when blocks went away
/// or moved, and the run's fields are sent whole.
pub fn thought_patches(before: Option<&Vec<Value>>, after: Option<&Vec<Value>>) -> Option<Option<Vec<Value>>> {
    let (Some(before), Some(after)) = (before, after) else { return if before.is_none() && after.is_none() { Some(None) } else { None } };
    if after.len() < before.len() {
        return None;
    }
    let mut patches = Vec::new();
    for (at, entry) in after.iter().enumerate() {
        let patch = |fields: Vec<(&str, Value)>| {
            let mut out = Map::new();
            out.insert("at".into(), at.into());
            for (key, value) in fields {
                out.insert(key.into(), value);
            }
            Value::Object(out)
        };
        let Some(was) = before.get(at) else {
            patches.push(patch(vec![("entry", entry.clone())]));
            continue;
        };
        let (now_body, now_meta) = thought_parts(entry);
        let (was_body, was_meta) = thought_parts(was);
        match (now_body, was_body) {
            (Some(now), Some(was)) if now_meta == was_meta => {
                if now == was {
                    continue;
                }
                if now.starts_with(was) {
                    patches.push(patch(vec![("from", js::len(was).into()), ("add", js::slice(now, js::len(was), js::len(now)).into())]));
                } else {
                    patches.push(patch(vec![("entry", entry.clone())]));
                }
            }
            _ => patches.push(patch(vec![("entry", entry.clone())])),
        }
    }
    Some(if patches.is_empty() { None } else { Some(patches) })
}

/// What the window holds, to make the next small message from: the text of each reply, the version
/// of each field, and the running turns as they were told.
#[derive(Default)]
struct Told {
    /// The number of the state the window holds. Hot messages build on it.
    seq: u64,
    streaming: bool,
    streams: Option<Map>,
    thinking: Option<Map>,
    fields: Vec<(&'static str, u64)>,
    runs: Vec<(String, Value)>,
}

impl Told {
    fn of(held: &Held, seq: u64) -> Self {
        let texts = |name: &str| held.value(name).as_object().cloned();
        Self {
            seq,
            streaming: is_streaming(held),
            streams: texts("streams"),
            thinking: texts("thinking"),
            fields: HOT_FIELDS.iter().filter(|name| !is_body(name)).map(|name| (*name, held.field(name).map_or(0, |entry| entry.version))).collect(),
            runs: working_runs(held),
        }
    }

    fn run(&mut self, id: &str) -> Option<&mut Value> {
        self.runs.iter_mut().find(|(known, _)| known == id).map(|(_, value)| value)
    }
}

fn working_runs(held: &Held) -> Vec<(String, Value)> {
    held.list("runs").map(|runs| runs.working().map(|(id, entry)| (id.to_owned(), (*entry.value).clone())).collect()).unwrap_or_default()
}

/// What a step of the pusher gives.
#[derive(Debug)]
pub enum Step {
    /// Nothing changed that the window shows.
    Nothing,
    /// The state changed: the shell makes the whole state of this.
    State(Patch),
    /// Only the live parts moved: the page's `changed-hot` message.
    Hot(Value),
}

/// Makes what the window is sent. It holds what the shell holds, and nothing else of the state.
#[derive(Default)]
pub struct Pusher {
    /// The last number given. It counts states and hot messages alike.
    seq: u64,
    /// The version of the state that the shell holds. None: it holds nothing to build on.
    sent: Option<u64>,
    /// The names of the fields the shell holds.
    sent_fields: Vec<String>,
    told: Told,
    /// Only the open tail, shared with Held. All other chats have just a preview.
    tail: Option<Arc<Value>>,
}

impl Pusher {
    /// Its numbers go on from this one. A page takes no state with a lower number than the one it
    /// has, and it outlives a workspace that is started again.
    pub fn after(seq: u64) -> Self {
        Self { seq, ..Self::default() }
    }

    /// The shell holds nothing to build on from now on: the next state is a whole one.
    pub fn forget(&mut self) {
        self.sent = None;
        self.sent_fields.clear();
        self.told = Told::default();
        self.tail = None;
    }

    /// Whether the shell holds a state.
    pub fn is_known(&self) -> bool {
        self.sent.is_some()
    }

    /// The state as a whole, for a window that asked: it is now the base.
    pub fn whole(&mut self, held: &Held) -> Patch {
        self.make(held, true)
    }

    /// The change since the last state, or the whole of it when there is none to build on.
    fn make(&mut self, held: &Held, whole: bool) -> Patch {
        self.seq += 1;
        let base = if whole || self.sent.is_none() { 0 } else { self.told.seq };
        let since = if base == 0 { 0 } else { self.sent.unwrap_or(0) };
        let mut patch = Patch { seq: self.seq, base, ..Patch::default() };
        let mut names = Vec::new();
        for (name, entry) in held.fields().filter(|(name, _)| !LISTS.contains(&name.as_str())) {
            names.push(name.clone());
            if entry.version > since {
                patch.set.insert(name.clone(), (*entry.value).clone());
            }
        }
        patch.gone = self.sent_fields.iter().filter(|name| base != 0 && !names.contains(name) && !LISTS.contains(&name.as_str())).cloned().collect();
        for name in LISTS {
            let Some(items) = held.list(name) else {
                if self.sent_fields.iter().any(|sent| sent == name) && base != 0 {
                    patch.gone.push(name.to_owned());
                }
                continue;
            };
            names.push(name.to_owned());
            let ordered = base == 0 || items.order_version > since || !self.sent_fields.iter().any(|sent| sent == name);
            if name == "chats" && (base == 0 || self.tail.as_ref().is_some_and(|row| row.text("id").is_none_or(|id| items.get(id).is_none()))) {
                self.tail = None;
            }
            let mut changed = Vec::new();
            for (id, entry) in items.changed(since) {
                if name == "chats" && entry.value.at("loaded").yes("open") {
                    changed.push(tail_patch(self.tail.as_deref(), &entry.value));
                    self.tail = Some(entry.value.clone());
                } else {
                    if name == "chats" && self.tail.as_ref().is_some_and(|row| row.text("id") == Some(id)) {
                        self.tail = None;
                    }
                    changed.push((*entry.value).clone());
                }
            }
            if ordered || !changed.is_empty() {
                let mut list = Map::new();
                if ordered {
                    list.insert("order".into(), json!(items.order));
                }
                list.insert("items".into(), Value::Array(changed));
                patch.lists.insert(name.to_owned(), Value::Object(list));
            }
        }
        self.sent = Some(held.clock());
        self.sent_fields = names;
        self.told = Told::of(held, self.seq);
        patch
    }

    /// What the window is sent now that something may have changed. `visible` is whether a window
    /// shows anything: when none does, the shell forgets the state and nothing is made.
    pub fn step(&mut self, held: &Held, visible: bool) -> Step {
        if !visible {
            self.forget();
            return Step::Nothing;
        }
        let Some(sent) = self.sent else { return Step::State(self.make(held, true)) };
        if held.clock() == sent {
            return Step::Nothing;
        }
        if !self.told.streaming || !is_streaming(held) || self.still_changed(held, sent) {
            return Step::State(self.make(held, false));
        }
        match self.hot(held) {
            Some(Some(message)) => Step::Hot(message),
            Some(None) => Step::Nothing,
            None => Step::State(self.make(held, false)),
        }
    }

    /// The shell refused the state: it holds nothing to build on.
    pub fn refused(&mut self) {
        self.forget();
    }

    /// Whether anything but the live parts differs from what the shell holds: the shape of the
    /// state, which replies are written, which turns work, and every other field and item.
    fn still_changed(&self, held: &Held, sent: u64) -> bool {
        let stream_ids = |value: &Value| value.as_object().map(|map| map.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
        let told_streams = self.told.streams.as_ref().map(|map| map.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
        if stream_ids(held.value("streams")) != told_streams {
            return true;
        }
        if held.fields().any(|(name, entry)| entry.version > sent && !HOT_FIELDS.contains(&name.as_str()) && !LISTS.contains(&name.as_str())) {
            return true;
        }
        if self.sent_fields.iter().any(|name| !LISTS.contains(&name.as_str()) && held.field(name).is_none() && !HOT_FIELDS.contains(&name.as_str())) {
            return true;
        }
        for name in LISTS {
            let Some(items) = held.list(name) else { continue };
            if items.order_version > sent {
                return true;
            }
            for (id, entry) in items.changed(sent) {
                // A turn that worked and still does is live; any other item that changed is not.
                let live = name == "runs" && is_working(&entry.value) && self.told.runs.iter().any(|(known, _)| known == id);
                if !live {
                    return true;
                }
            }
        }
        // A turn that worked and doesn't, or one that began.
        held.list("runs").is_some_and(|items| items.working().map(|(id, _)| id).ne(self.told.runs.iter().map(|(id, _)| id.as_str())))
    }

    /// The message for what changed since the last one. `None`: the whole state is needed.
    /// `Some(None)`: nothing changed that the window shows.
    fn hot(&mut self, held: &Held) -> Option<Option<Value>> {
        let mut fields = Map::new();
        let mut appends = Vec::new();
        for name in BODY_FIELDS {
            let next = held.value(name).as_object();
            let before = if name == "streams" { &mut self.told.streams } else { &mut self.told.thinking };
            if before.is_none() && next.is_none() {
                continue;
            }
            let replaced = match (before.as_ref(), next) {
                (Some(before), Some(next)) => before.len() != next.len() || next.keys().any(|id| !before.contains_key(id)),
                _ => true,
            };
            if replaced {
                fields.insert(name.into(), next.map_or(Value::Null, |next| Value::Object(next.clone())));
                *before = next.cloned();
                continue;
            }
            let (Some(before), Some(next)) = (before.as_mut(), next) else { continue };
            for (chat, body) in next {
                let (Some(body), Some(previous)) = (body.as_str(), before.get(chat).and_then(Value::as_str)) else {
                    if before.get(chat) != Some(body) {
                        // Not text: replace from zero as a whole value.
                        fields.insert(name.into(), Value::Object(next.clone()));
                        *before = next.clone();
                        break;
                    }
                    continue;
                };
                if previous == body {
                    continue;
                }
                let from = if body.starts_with(previous) { js::len(previous) } else { 0 };
                let mut append = Map::new();
                append.insert("name".into(), name.into());
                append.insert("chat".into(), chat.clone().into());
                append.insert("from".into(), from.into());
                append.insert("add".into(), js::slice(body, from, js::len(body)).into());
                appends.push(Value::Object(append));
                before.insert(chat.clone(), Value::String(body.to_owned()));
            }
        }
        for (name, version) in &mut self.told.fields {
            let now = held.field(name).map_or(0, |entry| entry.version);
            if now == *version {
                continue;
            }
            fields.insert((*name).into(), held.field(name).map_or(Value::Null, |entry| (*entry.value).clone()));
            *version = now;
        }
        let mut runs = Vec::new();
        let working = held.list("runs").map(|items| items.working().collect::<Vec<_>>()).unwrap_or_default();
        for (id, entry) in working {
            let before = self.told.run(id)?;
            if *before == *entry.value {
                continue;
            }
            if let Some(patch) = run_patch(id, before, &entry.value) {
                runs.push(patch);
            }
            *before = (*entry.value).clone();
        }
        if fields.is_empty() && appends.is_empty() && runs.is_empty() {
            return Some(None);
        }
        self.seq += 1;
        let mut message = Map::new();
        message.insert("base".into(), self.told.seq.into());
        message.insert("seq".into(), self.seq.into());
        if !fields.is_empty() {
            message.insert("fields".into(), Value::Object(fields));
        }
        if !appends.is_empty() {
            message.insert("appends".into(), Value::Array(appends));
        }
        if !runs.is_empty() {
            message.insert("runs".into(), Value::Array(runs));
        }
        Some(Some(Value::Object(message)))
    }
}

/// How a running turn differs from what the window was told: its fields, its thinking, the order of
/// its steps and the steps that changed. Nothing when none did.
fn run_patch(id: &str, before: &Value, run: &Value) -> Option<Value> {
    let mut patch = Map::new();
    patch.insert("id".into(), id.into());
    let rest_same = bare_of(before) == bare_of(run);
    let reasoning = |value: &Value| value.get("reasoning").and_then(Value::as_array).cloned();
    let (was, now) = (reasoning(before), reasoning(run));
    let thoughts = if rest_same { thought_patches(was.as_ref(), now.as_ref()) } else { None };
    match thoughts {
        None => {
            patch.insert("rest".into(), rest_of(run));
        }
        Some(Some(thoughts)) => {
            patch.insert("reasoning".into(), Value::Array(thoughts));
        }
        Some(None) => {}
    }
    let ids = |value: &Value| value.get("steps").and_then(Value::as_array).map(|steps| steps.iter().map(|step| step.at("id").clone()).collect::<Vec<_>>());
    let (was_order, order) = (ids(before), ids(run));
    if was_order != order {
        patch.insert("order".into(), order.map_or(Value::Null, Value::Array));
    }
    let steps = run.get("steps").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let known = before.get("steps").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let changed: Vec<Value> = steps.iter().filter(|step| !known.iter().any(|old| old.at("id") == step.at("id") && old == *step)).cloned().collect();
    if !changed.is_empty() {
        patch.insert("steps".into(), Value::Array(changed));
    }
    (patch.len() > 1).then_some(Value::Object(patch))
}

/// The bytes a state's patch writes, counted as the shell reads them.
pub fn patch_size(patch: &Patch) -> usize {
    ser::text(&serde_json::to_value(patch).unwrap_or(Value::Null)).len()
}

/// Compare the two bounded tails by absolute index, never by position in the tail.
fn tail_patch(previous: Option<&Value>, next: &Value) -> Value {
    let Some(prev) = previous.filter(|row| row.get("id") == next.get("id") && row.get("activeFork") == next.get("activeFork")) else {
        return next.clone();
    };
    let start = |row: &Value| row.at("loaded").at("from").as_u64().unwrap_or_default() as usize;
    let old = start(prev);
    let from = start(next);
    let mut fields: Map =
        next.as_object().into_iter().flatten().filter(|(key, _)| *key != "messages").map(|(name, value)| (name.clone(), value.clone())).collect();
    let edits = next.list("messages").iter().enumerate().filter_map(|(i, message)| {
        let at = from + i;
        (at.checked_sub(old).and_then(|index| prev.list("messages").get(index)) != Some(message)).then(|| json!({"at": at, "message": message}))
    });
    fields.insert("edits".into(), Value::Array(edits.collect()));
    Value::Object(fields)
}
