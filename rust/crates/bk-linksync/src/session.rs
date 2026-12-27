//! One device's connection, as far as what it is sent goes: what it looks at, in which form, and
//! what it was given last.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use bk_base::{Json, Value, js};
use bk_linkextras::{MAX_CHAT_PAGE_BASE_BYTES, MAX_CHAT_PAGE_BASES, Snapshot, remember_chat_page_base};
use indexmap::IndexMap;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{pages::Transfer, text::Cursor};

/// The chats a device can look at at once.
pub const MAX_WATCH: usize = 4;
/// The `link.sync` calls a session may have waiting.
pub const MAX_WAITS: usize = 2;
/// A device that said what it looks at is taken to look for this long.
pub const MAX_WAIT_MS: i64 = 30_000;

const MAX_HAVE_KEYS: usize = 256;
const MAX_HAVE_KEY: usize = 160;
const MAX_ID: usize = 128;

/// What a session was last sent of a part whose changes alone it is sent.
pub(crate) type Held = Arc<Mutex<HashMap<String, Arc<Snapshot>>>>;
type Pages = Arc<Mutex<IndexMap<String, Arc<Snapshot>>>>;

/// One wait for news, or a follow.
pub(crate) struct Wait {
    pub id: u64,
    pub watching: Vec<String>,
    pub reasoning: Vec<String>,
    pub end: CancellationToken,
}

#[derive(Default)]
pub(crate) struct Watch {
    pub transfer: Option<Transfer>,
    pub watching: Vec<String>,
    /// A chat out of view whose page is kept warm.
    pub keep_page: Option<String>,
    /// The chats it wants text of, when it says so.
    pub text_watch: Option<HashSet<String>>,
    pub no_text: bool,
    /// Text comes in pieces, at the pace of the way it goes.
    pub chunks: bool,
    pub light: bool,
    /// It knows templates that bring more than a bot.
    pub new_templates: bool,
    pub reasoning_negotiated: bool,
    pub separate_thinking: bool,
    pub reasoning_watch: Vec<String>,
    /// The thoughts it was sent last, of each chat.
    pub reasoning_sent: HashMap<String, (i64, Arc<Value>)>,
    pub steps: Option<Held>,
    pub summaries: Option<Held>,
    pub rows: Option<Held>,
    pub tasks: Option<Held>,
    pub pages: Option<Pages>,

    pub last_news: Option<i64>,
    pub last_words: Option<i64>,
    pub last_progress: Option<i64>,
    /// Since when a thought waits for the end of its sentence.
    pub held_since: Option<i64>,
    pub watch_until: i64,
    /// The number that the device gave the last call that asked for news, and the last that began or
    /// ended a follow.
    pub sync_seq: u64,
    pub follow_seq: u64,
    /// How many calls for news were let in, and which of them was the last that began or ended a
    /// follow.
    pub admitted: u64,
    pub follow_admitted: u64,
    pub waits: Vec<Wait>,
    pub follow: Option<Wait>,

    pub last_stall: Option<i64>,
    pub last_bulk: Option<i64>,
    pub bulk_in_flight: u32,
}

pub struct Session {
    pub id: String,
    pub device: String,
    pub(crate) watch: Mutex<Watch>,
    pub(crate) over: CancellationToken,
}

impl Session {
    pub fn new(id: impl Into<String>, device: impl Into<String>) -> Arc<Self> {
        Arc::new(Self { id: id.into(), device: device.into(), watch: Mutex::default(), over: CancellationToken::new() })
    }

    /// Whether its steps come short, and so the earlier pages it asks for.
    pub fn is_light(&self) -> bool {
        self.watch.lock().light
    }
}

/// What one call asked, for as long as it waits. A later call of the same session can't change what
/// an older one was promised.
pub(crate) struct Asked {
    pub paged: bool,
    /// The version it holds of each part.
    pub known: IndexMap<String, i64>,
    pub watching: Vec<String>,
    /// Where it is in the text of each chat, when it is sent what was added alone.
    pub cursors: Option<HashMap<String, Cursor>>,
    pub steps: Option<Held>,
    pub summaries: Option<Held>,
    pub rows: Option<Held>,
    pub tasks: Option<Held>,
    pub pages: Option<Pages>,
    /// Runs that only went on are told at a pace of their own.
    pub paces_summaries: bool,
    /// The versions of parts that didn't change needn't be sent with text.
    pub reuses_versions: bool,
    /// A follow: what is sent counts as held.
    pub follows: bool,
}

impl Asked {
    pub fn page_base(&self, name: &str) -> Option<Arc<Snapshot>> {
        self.pages.as_ref()?.lock().get(name).cloned()
    }

    pub fn keep_page(&self, name: &str, snapshot: Option<&Arc<Snapshot>>) {
        if let Some(pages) = &self.pages {
            remember_chat_page_base(&mut pages.lock(), name, snapshot, MAX_CHAT_PAGE_BASES, MAX_CHAT_PAGE_BASE_BYTES);
        }
    }
}

fn named(value: &Value) -> impl Iterator<Item = &str> {
    value.as_array().into_iter().flatten().take(MAX_WATCH).filter_map(Value::as_str)
}

fn is_id(id: &str) -> bool {
    !id.is_empty() && js::len(id) <= MAX_ID
}

/// Where the device says it is in the text of the chats it watches. Nothing when any of it can't be
/// so: it is then sent whole texts.
fn cursors(value: &Value, watching: &[String]) -> Option<HashMap<String, Cursor>> {
    let held = value.as_object()?;
    if held.len() > MAX_WATCH || !watching.iter().all(|id| is_id(id)) {
        return None;
    }
    let place = |value: &Value| js::integer(value).and_then(|place| usize::try_from(place).ok());
    let one = |(chat, cursor): (&String, &Value)| {
        let known = watching.contains(chat) && is_id(cursor.text("id")?);
        known.then_some((
            chat.clone(),
            Cursor { id: cursor.text("id")?.to_owned(), stream: place(cursor.at("stream"))?, thinking: place(cursor.at("thinking"))? },
        ))
    };
    held.iter().map(one).collect()
}

/// The chats whose thoughts it follows apart from their run. Nothing when it doesn't.
fn reasoning_watch(value: &Value) -> Option<Vec<String>> {
    let ids = value.as_array().filter(|ids| ids.len() <= MAX_WATCH)?;
    let mut watch: Vec<String> = Vec::new();
    for id in ids {
        let id = id.as_str().filter(|id| is_id(id))?;
        if !watch.iter().any(|held| held == id) {
            watch.push(id.to_owned());
        }
    }
    Some(watch)
}

/// The versions it says it holds, as far as they can be true.
fn acknowledged(value: &Value, latest: i64) -> IndexMap<String, i64> {
    let Some(have) = value.as_object().filter(|have| have.len() <= MAX_HAVE_KEYS) else { return IndexMap::new() };
    let real = have.iter().filter(|(name, _)| !name.is_empty() && js::len(name) <= MAX_HAVE_KEY);
    real.filter_map(|(name, version)| Some((name.clone(), js::integer(version).filter(|version| (0..=latest).contains(version))?))).collect()
}

/// Keeps what is held of a kind while it is asked for by its changes, and begins it anew after.
fn negotiate<T: Default>(held: &mut Option<Arc<Mutex<T>>>, wanted: bool) -> Option<Arc<Mutex<T>>> {
    if !wanted {
        *held = None;
    } else if held.is_none() {
        *held = Some(Arc::default());
    }
    held.clone()
}

/// What changes in how a session looks makes some parts to be built that weren't.
pub(crate) struct Taken {
    pub asked: Asked,
    pub changes_parts: bool,
    /// It doesn't show or keep warm a chat any more that it did.
    pub looks_away: bool,
}

/// The place of a call for news among those of its session, by when it was let in.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Place {
    pub number: u64,
    pub exclusive: bool,
}

impl Watch {
    /// Lets a call in, when no later one was there first: the device numbers its calls. A call ends
    /// the follow before it, and an exclusive call every wait as well.
    /// Paged polls and follows are exclusive since they own the session's only transfer slot.
    pub fn admit(&mut self, seq: Option<u64>, exclusive: bool) -> Option<Place> {
        if let Some(seq) = seq {
            if seq < (if exclusive { self.sync_seq } else { self.follow_seq }) {
                return None;
            }
            if exclusive {
                self.follow_seq = seq;
            }
            self.sync_seq = self.sync_seq.max(seq);
        }
        self.transfer = None;
        self.admitted += 1;
        if let Some(follow) = self.follow.take() {
            follow.end.cancel();
        }
        if exclusive {
            self.follow_admitted = self.admitted;
            for wait in self.waits.drain(..) {
                wait.end.cancel();
            }
        }
        Some(Place { number: self.admitted, exclusive })
    }

    /// Whether a later call took this one's place. It may change nothing of the session then, also
    /// when it only gets to run now.
    pub fn is_over(&self, place: Place) -> bool {
        (if place.exclusive { self.admitted } else { self.follow_admitted }) > place.number
    }

    /// Reads what a `link.sync` or `link.follow` asks. `small` is a gadget's or a browser
    /// extension's: no steps, and no thoughts.
    pub fn take(&mut self, request: &Value, small: bool, follows: bool, epoch: &str, latest: i64, now: i64) -> Taken {
        let watching: Vec<String> = request.at("watch").as_array().into_iter().flatten().filter_map(Value::as_str).take(MAX_WATCH).map(str::to_owned).collect();
        let kept = request.text("keepPage").filter(|page| self.watching.iter().any(|id| id == page) || self.keep_page.as_deref() == Some(page));
        let mut changes_parts = kept != self.keep_page.as_deref();
        let mut looks_away = changes_parts || self.watching.iter().any(|id| !watching.contains(id));
        self.keep_page = kept.map(str::to_owned);
        self.watching.clone_from(&watching);
        self.text_watch = request.at("textWatch").is_array().then(|| named(request.at("textWatch")).map(str::to_owned).collect());
        self.no_text = request.no("text");
        self.chunks = request.text("text") == Some("chunks");

        let cursors = cursors(request.at("appends"), &watching);
        let reasoning = if small { None } else { reasoning_watch(request.at("reasoningWatch")) };
        let reasoning = reasoning.filter(|_| request.get("appends").is_none() || cursors.is_some());
        self.reasoning_negotiated = reasoning.is_some();
        self.separate_thinking = self.reasoning_negotiated && request.yes("separateThinking");
        let before = std::mem::replace(&mut self.reasoning_watch, reasoning.unwrap_or_default());
        for id in before.iter().filter(|id| !self.reasoning_watch.contains(id)) {
            self.reasoning_sent.remove(id);
            changes_parts = true;
            looks_away = true;
        }

        // One form for a session: it is named on every call, and the versions it holds are of it.
        self.new_templates = request.at("templateVersion").as_f64() == Some(2.0);
        let light = !small && request.text("steps") == Some("light");
        if self.light != light {
            self.pages = None;
        }
        self.light = light;
        let delta = |name: &str| !small && request.text(name) == Some("delta");
        let steps = negotiate(&mut self.steps, light && delta("runSteps"));
        if let Some(steps) = &steps {
            let looked_at = |name: &String| name.strip_prefix("run:").is_some_and(|id| watching.iter().chain(&self.reasoning_watch).any(|chat| chat == id));
            steps.lock().retain(|name, _| looked_at(name));
        }
        let summaries = negotiate(&mut self.summaries, delta("runSummaries"));
        let rows = negotiate(&mut self.rows, delta("chatSummaries"));
        let paged = !small && request.yes("pages");
        let tasks = negotiate(&mut self.tasks, paged && delta("taskRows"));
        let pages = negotiate(&mut self.pages, delta("chatPages"));
        self.watch_until = now + MAX_WAIT_MS;

        let same_epoch = request.text("epoch") == Some(epoch);
        let have = request.at("have");
        let known = if same_epoch { acknowledged(have, latest) } else { IndexMap::new() };
        let reuses_versions =
            same_epoch && cursors.is_some() && request.yes("reuseTextVersions") && have.as_object().is_some_and(|have| have.len() == known.len());
        let cursors = cursors.map(|cursors| if same_epoch { cursors } else { HashMap::new() });
        let waits = follows || js::to_number(request.get("wait").unwrap_or(&Value::Null)) > 0.0;
        Taken {
            asked: Asked { paged, tasks, known, watching, cursors, steps, summaries, rows, pages, paces_summaries: waits, reuses_versions, follows },
            changes_parts,
            looks_away,
        }
    }

    /// Lets the oldest waits go, so that one more fits.
    pub fn make_room(&mut self) {
        while self.waits.len() >= MAX_WAITS {
            self.waits.remove(0).end.cancel();
        }
    }

    pub fn end_all(&mut self) {
        self.transfer = None;
        for wait in self.waits.drain(..).chain(self.follow.take()) {
            wait.end.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    fn take(watch: &mut Watch, request: Value) -> Taken {
        watch.take(&request, false, false, "e", 100, 0)
    }

    #[test]
    fn a_page_is_kept_of_a_chat_that_was_looked_at_and_of_no_other() {
        let mut watch = Watch::default();
        take(&mut watch, json!({"watch": ["a"], "keepPage": "b"}));
        assert_eq!(watch.keep_page, None);
        assert!(take(&mut watch, json!({"watch": [], "keepPage": "a"})).changes_parts);
        assert_eq!(watch.keep_page.as_deref(), Some("a"));
        assert!(!take(&mut watch, json!({"watch": [], "keepPage": "a"})).changes_parts);
        take(&mut watch, json!({"watch": []}));
        take(&mut watch, json!({"watch": [], "keepPage": "a"}));
        assert_eq!(watch.keep_page, None);
    }

    #[test]
    fn what_a_device_says_it_holds_is_believed_only_as_far_as_it_can_be_true() {
        let mut watch = Watch::default();
        let long = "x".repeat(161);
        let asked = take(&mut watch, json!({"epoch": "e", "have": {"bots": 3, "chats": 101, "runs": -1, "live": 1.5, long: 2, "": 1}})).asked;
        assert_eq!(asked.known.into_iter().collect::<Vec<_>>(), [("bots".to_owned(), 3)]);
        assert!(take(&mut watch, json!({"epoch": "another", "have": {"bots": 3}})).asked.known.is_empty());
        let many: Value = (0..257).map(|at| (format!("p{at}"), json!(1))).collect::<bk_base::Map>().into();
        assert!(take(&mut watch, json!({"epoch": "e", "have": many})).asked.known.is_empty());
    }

    #[test]
    fn places_in_a_text_that_cant_be_so_are_given_up_together() {
        let mut watch = Watch::default();
        let cursor = json!({"id": "t", "stream": 1, "thinking": 0});
        assert!(take(&mut watch, json!({"epoch": "e", "watch": ["a"], "appends": {"a": cursor}})).asked.cursors.is_some_and(|held| held.len() == 1));
        for bad in
            [json!({"b": cursor}), json!({"a": {"id": "", "stream": 0, "thinking": 0}}), json!({"a": {"id": "t", "stream": -1, "thinking": 0}}), json!([])]
        {
            let taken = take(&mut watch, json!({"epoch": "e", "watch": ["a"], "appends": bad, "reasoningWatch": ["a"]}));
            assert!(taken.asked.cursors.is_none() && !watch.reasoning_negotiated);
        }
        // From another run of the host nothing is held, but the way of asking is the same.
        assert_eq!(take(&mut watch, json!({"epoch": "old", "watch": ["a"], "appends": {"a": cursor}})).asked.cursors, Some(HashMap::new()));
    }

    #[test]
    fn a_wait_keeps_what_it_was_promised_when_the_session_changes_its_mind() {
        let mut watch = Watch::default();
        let first = take(&mut watch, json!({"chatSummaries": "delta"})).asked;
        assert!(take(&mut watch, json!({})).asked.rows.is_none() && watch.rows.is_none());
        assert!(first.rows.is_some());
        let again = take(&mut watch, json!({"chatSummaries": "delta"})).asked;
        assert!(!Arc::ptr_eq(first.rows.as_ref().unwrap(), again.rows.as_ref().unwrap()));
    }
}
