//! Live typing indicators for shared chats ("chat-typing-v1"). Follows `typing.mjs`.
//!
//! Kept strictly in memory: a dropped connection or quiet device clears on its own after the
//! time to live, and nothing about draft text or keystrokes ever crosses the wire, only
//! `{ chatId, active }`. Tracked per `(chatId, sourceId)` (a device id, or "host" for the local
//! window) and aggregated per chat, deduped by person id, so two devices of one person show once.

use std::{collections::HashMap, sync::Arc, time::Duration};

use bk_base::{Map, Value, js, now_ms};
use indexmap::IndexMap;
use parking_lot::Mutex;
use tokio::task::JoinHandle;

use crate::util::object;

/// How long a typing heartbeat stays live without a refresh.
pub const TYPING_TTL_MS: i64 = 5_000;
/// How often expired entries are swept, so dropped clients disappear promptly.
pub const TYPING_SWEEP_MS: i64 = 1_000;

struct Entry {
    chat_id: String,
    person_id: String,
    source_id: String,
    until: i64,
    order: u64,
}

#[derive(Default)]
struct Held {
    /// By `(chat, source)`, in the order each was first seen.
    entries: IndexMap<(String, String), Entry>,
    seq: u64,
    timer: Option<JoinHandle<()>>,
    /// What the last report to the listener was made of: chat → people.
    last: Vec<(String, Vec<String>)>,
}

/// What a [`Typing`] is made with.
pub struct TypingOptions {
    /// Called whenever the visible typing map changes. Never while the map is held.
    pub changed: Arc<dyn Fn() + Send + Sync>,
    /// The clock, in milliseconds; tests replace it.
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub ttl_ms: i64,
    /// How often expired entries are swept; none when it is not above zero.
    pub sweep_ms: i64,
}

impl Default for TypingOptions {
    fn default() -> Self {
        Self { changed: Arc::new(|| {}), now: Arc::new(now_ms), ttl_ms: TYPING_TTL_MS, sweep_ms: TYPING_SWEEP_MS }
    }
}

/// Who is typing where.
pub struct Typing {
    inner: Arc<Inner>,
}

struct Inner {
    held: Mutex<Held>,
    options: TypingOptions,
}

type Report = Vec<(String, Vec<(String, u64)>)>;

impl Typing {
    pub fn new(options: TypingOptions) -> Self {
        Self { inner: Arc::new(Inner { held: Mutex::new(Held::default()), options }) }
    }

    /// Sets or clears typing for one device or window in one chat. True when what is shown changed.
    pub fn set(&self, chat_id: &str, person_id: &str, source_id: &str, typing: bool) -> bool {
        if chat_id.is_empty() || js::len(chat_id) > 200 || person_id.is_empty() || source_id.is_empty() {
            return false;
        }
        let inner = &self.inner;
        {
            let mut held = inner.held.lock();
            let key = (chat_id.to_owned(), source_id.to_owned());
            if typing {
                let until = (inner.options.now)() + inner.options.ttl_ms;
                let order = match held.entries.get(&key) {
                    Some(existing) => existing.order,
                    None => {
                        held.seq += 1;
                        held.seq
                    }
                };
                held.entries.insert(key, Entry { chat_id: chat_id.to_owned(), person_id: person_id.to_owned(), source_id: source_id.to_owned(), until, order });
                Inner::ensure_timer(inner, &mut held);
            } else {
                held.entries.shift_remove(&key);
                inner.maybe_stop_timer(&mut held);
            }
        }
        inner.notify_if_changed()
    }

    /// Clears every entry of a person in one chat (on send, or when they are removed from it).
    pub fn clear_person(&self, chat_id: &str, person_id: &str) -> bool {
        if chat_id.is_empty() || person_id.is_empty() {
            return false;
        }
        self.inner.remove_where(|entry| entry.chat_id == chat_id && entry.person_id == person_id)
    }

    /// Clears every entry of a deleted chat.
    pub fn clear_chat(&self, chat_id: &str) -> bool {
        !chat_id.is_empty() && self.inner.remove_where(|entry| entry.chat_id == chat_id)
    }

    /// Clears every entry of a device that disconnected or was unpaired.
    pub fn forget_source(&self, source_id: &str) -> bool {
        !source_id.is_empty() && self.inner.remove_where(|entry| entry.source_id == source_id)
    }

    /// Clears every entry of a member who was removed from the team.
    pub fn forget_person(&self, person_id: &str) -> bool {
        !person_id.is_empty() && self.inner.remove_where(|entry| entry.person_id == person_id)
    }

    /// Removes expired entries and tells the listener when the visible map changed.
    pub fn sweep(&self) -> bool {
        self.inner.sweep()
    }

    /// The current unexpired typing map keyed by chat id, deduped by person id, with display names.
    /// A person without a name is "Owner" or "Member".
    pub fn snapshot(&self, names: &HashMap<String, String>) -> Value {
        let report = {
            let inner = &self.inner;
            let mut held = inner.held.lock();
            let now = (inner.options.now)();
            held.entries.retain(|_, entry| entry.until > now);
            let report = Inner::report(&held, now);
            inner.maybe_stop_timer(&mut held);
            report
        };
        let mut out = Map::new();
        for (chat, people) in report {
            let list = people
                .into_iter()
                .map(|(id, _)| {
                    let name =
                        names.get(&id).filter(|name| !name.is_empty()).cloned().unwrap_or_else(|| if id == "owner" { "Owner".into() } else { "Member".into() });
                    object([("id", id.into()), ("name", name.into())])
                })
                .collect();
            out.insert(chat, Value::Array(list));
        }
        Value::Object(out)
    }

    /// The people typing now, by chat, each named by their id.
    pub fn raw_ids(&self) -> Value {
        let held = self.inner.held.lock();
        raw(&Inner::report(&held, (self.inner.options.now)()))
    }

    /// Stops the timer and forgets everything.
    pub fn dispose(&self) {
        let mut held = self.inner.held.lock();
        if let Some(timer) = held.timer.take() {
            timer.abort();
        }
        held.entries.clear();
    }
}

fn raw(report: &Report) -> Value {
    let mut out = Map::new();
    for (chat, people) in report {
        out.insert(chat.clone(), Value::Array(people.iter().map(|(id, _)| object([("id", id.clone().into()), ("name", id.clone().into())])).collect()));
    }
    Value::Object(out)
}

impl Inner {
    /// The live entries by chat, each chat's people in the order of their first heartbeat.
    fn report(held: &Held, now: i64) -> Report {
        let mut by_chat: IndexMap<&str, IndexMap<&str, u64>> = IndexMap::new();
        for entry in held.entries.values().filter(|entry| entry.until > now) {
            let people = by_chat.entry(&entry.chat_id).or_default();
            let order = people.entry(&entry.person_id).or_insert(entry.order);
            *order = (*order).min(entry.order);
        }
        by_chat
            .into_iter()
            .map(|(chat, people)| {
                let mut people: Vec<(String, u64)> = people.into_iter().map(|(id, order)| (id.to_owned(), order)).collect();
                people.sort_by_key(|(_, order)| *order);
                (chat.to_owned(), people)
            })
            .collect()
    }

    fn remove_where(&self, fits: impl Fn(&Entry) -> bool) -> bool {
        {
            let mut held = self.held.lock();
            let before = held.entries.len();
            held.entries.retain(|_, entry| !fits(entry));
            if held.entries.len() == before {
                return false;
            }
            self.maybe_stop_timer(&mut held);
        }
        self.notify_if_changed()
    }

    fn sweep(&self) -> bool {
        {
            let mut held = self.held.lock();
            let now = (self.options.now)();
            held.entries.retain(|_, entry| entry.until > now);
            self.maybe_stop_timer(&mut held);
        }
        self.notify_if_changed()
    }

    fn notify_if_changed(&self) -> bool {
        {
            let mut held = self.held.lock();
            let after: Vec<(String, Vec<String>)> =
                Self::report(&held, (self.options.now)()).into_iter().map(|(chat, people)| (chat, people.into_iter().map(|(id, _)| id).collect())).collect();
            if same(&held.last, &after) {
                return false;
            }
            held.last = after;
        }
        (self.options.changed)();
        true
    }

    fn ensure_timer(inner: &Arc<Self>, held: &mut Held) {
        if held.timer.is_some() || inner.options.sweep_ms <= 0 {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let weak = Arc::downgrade(inner);
        let every = Duration::from_millis(inner.options.sweep_ms.unsigned_abs());
        held.timer = Some(runtime.spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                let Some(inner) = weak.upgrade() else { break };
                inner.sweep();
            }
        }));
    }

    fn maybe_stop_timer(&self, held: &mut Held) {
        if held.entries.is_empty()
            && let Some(timer) = held.timer.take()
        {
            timer.abort();
        }
    }
}

/// Whether two reports show the same people in the same places (`sameSnapshot`).
fn same(a: &[(String, Vec<String>)], b: &[(String, Vec<String>)]) -> bool {
    a.len() == b.len() && a.iter().all(|(chat, people)| b.iter().find(|(other, _)| other == chat).is_some_and(|(_, other)| other == people))
}
