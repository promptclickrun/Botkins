//! Spaces: named pages of panels, private or shared. Follows `desktop/desktop/spaces.mjs` (the contract is `docs/spaces.md`).
//!
//! A space is a page that holds panels and cards. A person makes one and keeps it private or shares it. Today, Feed, Ideas
//! and Goals are spaces too: every person has those four, and they cannot be renamed or deleted. What is kept here is the
//! content: the records, which space a panel or a card is in, an app panel's saved state and its notes. Who may open a space
//! is the link's to keep (`team.spaces`) and to decide (`bk_team::space_rules::space_can`); without a link the rules that need
//! no record of sharing apply: a space is its maker's, and the computer's owner can open every space on it.
//!
//! A person is "owner" or a member's id, as everywhere a team is involved.

use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Instant,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_cards::{frames::Frames, unshadow::unshadow};
use bk_core::{
    Workspace,
    people::{Sender, member_can_spaces},
    rules,
};
use bk_routines::{
    cadence::text_field,
    cron,
    outside::{Outside, Spaces as PanelSpaces},
    panels::Panels,
};
use bk_state::{Chat, Docs, State};
use bk_team::{notify_targets::member_sees_bot, space_rules::space_can};
use parking_lot::Mutex;

use crate::{
    hooks::Hooks,
    panel_snapshot::{SnapshotFrames, panel_has_sqlite_frames},
    space_events::SpaceEventQueue,
};

/// The version of the contract.
pub const SPACES: &str = "spaces-v1";
/// A person who owns the computer.
pub const OWNER: &str = "owner";
/// The four spaces every person has: its key, its name and the kind of card it holds.
pub const BUILTIN: [(&str, &str, Option<&str>); 4] =
    [("today", "Today", None), ("feed", "Feed", Some("feed")), ("ideas", "Ideas", Some("idea")), ("goals", "Goals", Some("goal"))];
/// What a person may have.
pub mod limits {
    /// Spaces a person made.
    pub const SPACES: usize = 60;
    /// Panels in a space.
    pub const PANELS: usize = 40;
    /// Notes on a panel.
    pub const NOTES: usize = 50;
    /// Characters of a note.
    pub const NOTE: usize = 2000;
    /// Bytes of a panel's saved state.
    pub const STATE: usize = 64 * 1024;
    /// Keys of a panel's saved state.
    pub const KEYS: usize = 200;
    /// Characters of a label.
    pub const LABEL: usize = 80;
}
/// How a new panel may start: one more line for the bot beside the person's sentence.
pub const STARTS: [(&str, &str); 6] = [
    ("checklist", "Make it a checklist."),
    ("tracker", "Make it a tracker."),
    ("chart", "Make it a chart."),
    ("table", "Make it a table."),
    ("notes", "Make it a place for notes."),
    ("app", "Make it an app people use together."),
];
/// The most a link's copy may be once it is packed: 4 MiB, less what sealing adds.
pub const COPY_BYTES: usize = 4 * 1024 * 1024 - 28;

/// The host's own pace for what a person does in an app panel: `(kind, burst, every ms for one more, what is said)`.
const PACE: [(&str, f64, f64, &str); 4] = [
    ("state", 10.0, 1000.0, "Wait a moment before you change this panel again."),
    ("note", 5.0, 5000.0, "Wait a moment before you write another note."),
    ("dbQuery", 60.0, 100.0, "Wait a moment before querying this panel again."),
    ("dbExec", 10.0, 1000.0, "Wait a moment before you change this panel again."),
];

const BASE32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
const NO_SPACE: &str = "This space no longer exists.";

/// A new id: `s_` and ten characters.
pub fn new_id() -> String {
    let bytes: [u8; 10] = bk_base::random_bytes();
    let tail: String = bytes.iter().map(|byte| char::from(BASE32[usize::from(byte % 32)])).collect();
    format!("s_{tail}")
}

/// The person who made a space: the owner when it says none.
pub fn maker_of(space: &Value) -> String {
    match space.get("createdBy") {
        None | Some(Value::Null) => OWNER.to_owned(),
        Some(other) => js::string(other),
    }
}

fn record(name: &str, person: &str, builtin: Option<&str>, now: i64) -> Value {
    let mut out = json!({"id": new_id(), "name": name});
    if let Some(builtin) = builtin {
        out.put("builtin", builtin);
    }
    if person != OWNER {
        out.put("createdBy", person);
    }
    out.put("createdAt", now);
    out.put("updatedAt", now);
    out.put("rev", 1);
    out
}

pub(crate) fn board_of(state: &State) -> &[Value] {
    state.key("board").as_array().map(Vec::as_slice).unwrap_or_default()
}

pub(crate) fn board_mut(state: &mut State) -> &mut Vec<Value> {
    let held = state.key_mut("board");
    if !held.is_array() {
        *held = Value::Array(Vec::new());
    }
    held.as_array_mut().expect("made just above")
}

/// Brings a workspace from before spaces to one with them, and is safe to run at every start: the owner has the four
/// built-in spaces, every panel is in a space, and so is every card. What was on the one Today page goes to the owner's:
/// panels to Today, cards to Feed, Ideas or Goals by their kind.
pub fn migrate_spaces(state: &mut State) {
    // Only records count: an entry that is not one, from a file that was changed by hand, is dropped and not tripped over.
    state.docs_mut(Docs::Spaces).retain(|space| space.is_object() && space.text("id").is_some_and(|id| !id.is_empty()));
    let now = now_ms();
    let mut ids: Vec<String> = Vec::new();
    for (key, name, _) in BUILTIN {
        let found = state.docs(Docs::Spaces).iter().find(|item| item.text("builtin") == Some(key) && !json::truthy(item.at("createdBy"))).cloned();
        let space = match found {
            Some(space) => space,
            None => {
                let made = record(name, OWNER, Some(key), now);
                state.docs_mut(Docs::Spaces).push(made.clone());
                made
            }
        };
        ids.push(space.text("id").unwrap_or_default().to_owned());
    }
    let known: Vec<String> = state.docs(Docs::Spaces).iter().filter_map(|space| space.text("id").map(str::to_owned)).collect();
    let (today, feed, ideas, goals) = (&ids[0], &ids[1], &ids[2], &ids[3]);
    // A panel or a card whose space is gone goes to the owner's too: it is never left where nobody can find it.
    for panel in state.docs_mut(Docs::Panels) {
        if !panel.text("spaceId").is_some_and(|id| known.iter().any(|known| known == id)) {
            panel.put("spaceId", today.as_str());
        }
    }
    for card in board_mut(state) {
        if !card.text("spaceId").is_some_and(|id| known.iter().any(|known| known == id)) {
            let home = match card.text("kind") {
                Some("idea") => ideas,
                Some("goal") => goals,
                _ => feed,
            };
            card.put("spaceId", home.as_str());
        }
    }
}

/// A change to a space or to anything in it: its time and its count go up.
pub fn touch(state: &mut State, space_id: &str, now: i64) {
    let Some(space) = state.doc_mut(Docs::Spaces, space_id) else { return };
    space.put("updatedAt", now);
    let rev = js::to_number(space.at("rev"));
    space.put("rev", json::number(if rev.is_nan() { 1.0 } else { rev + 1.0 }));
}

/// A person's four built-in spaces, made when they are not there: `{today, feed, ideas, goals}`, each a record. Safe to repeat.
pub fn ensure(state: &mut State, person: &str) -> Value {
    let mut out = Map::new();
    for (key, name, _) in BUILTIN {
        let found = state.docs(Docs::Spaces).iter().find(|space| space.text("builtin") == Some(key) && maker_of(space) == person).cloned();
        let space = found.unwrap_or_else(|| {
            let made = record(name, person, Some(key), now_ms());
            state.docs_mut(Docs::Spaces).push(made.clone());
            made
        });
        out.insert(key.to_owned(), space);
    }
    Value::Object(out)
}

/// The person's built-in space that holds cards of a kind ("feed", "idea", "goal").
pub fn for_cards(state: &mut State, team: &Value, person: &str, kind: &str) -> Result<Value> {
    // Someone who is no longer on the team gets no spaces made for them.
    if person != OWNER && !team.list("members").iter().any(|member| member.text("id") == Some(person)) {
        refuse!("That person is no longer on the team.");
    }
    let key = BUILTIN.iter().find(|(_, _, held)| *held == Some(kind)).map_or("feed", |(key, _, _)| *key);
    Ok(ensure(state, person).at(key).clone())
}

/// What a space's content shows of a person's rights: `own`, `edit`, `view` or nothing, as a rank.
fn rank(can: Option<&str>) -> usize {
    match can {
        None => 0,
        Some("view") => 1,
        Some("edit") => 2,
        _ => 3,
    }
}

/// A page's own words, as one line of plain text.
pub(crate) fn plain(value: &str, max: usize) -> String {
    let spaced: String =
        value.chars().map(|c| if matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}' | '\u{85}' | '\u{2028}' | '\u{2029}') { '\u{0}' } else { c }).collect();
    // A run of such characters is one space.
    let mut out = String::new();
    let mut gap = false;
    for c in spaced.chars() {
        if c == '\u{0}' {
            gap = true;
            continue;
        }
        if gap {
            out.push(' ');
            gap = false;
        }
        out.push(c);
    }
    if gap {
        out.push(' ');
    }
    js::head(js::trim(&out), max).to_owned()
}

/// The rules of who may do what with a space. They are the part of the spaces that other crates ask for
/// ([`bk_routines::outside::Spaces`]).
#[derive(Clone)]
pub struct Rules {
    ws: Weak<Workspace>,
    link: bool,
    hooks: Arc<dyn Hooks>,
}

impl Rules {
    fn team(&self) -> Arc<Value> {
        self.ws.upgrade().map_or_else(|| Arc::new(Value::Null), |ws| ws.team())
    }

    /// What a person may do with a space: "own", "edit", "view" or nothing. With a link it decides (what it keeps about sharing);
    /// without, the maker and the computer's owner own a space and the owner's built-in spaces are every member's to change.
    pub fn can(&self, space: &Value, person: &str) -> Option<&'static str> {
        if self.link {
            return space_can(&self.team(), Some(space), person, false);
        }
        if person == OWNER || maker_of(space) == person {
            return Some("own");
        }
        (json::truthy(space.at("builtin")) && maker_of(space) == OWNER).then_some("edit")
    }

    /// What several people may all do with a space: the least of what each may.
    pub fn can_all(&self, space: &Value, people: &[String]) -> Option<&'static str> {
        let mut least: Option<&'static str> = Some("own");
        for person in people {
            let can = self.can(space, person);
            if rank(can) < rank(least) {
                least = can;
            }
        }
        least
    }

    /// The spaces every one of these people can open.
    pub fn open_for(&self, state: &State, people: &[String]) -> Vec<Value> {
        state.docs(Docs::Spaces).iter().filter(|space| self.can_all(space, people).is_some()).cloned().collect()
    }

    /// One of those spaces, by its id or its name (a bot names a space either way). Another person's built-in is found by id only.
    pub fn find_for(&self, state: &State, reference: &str, people: &[String]) -> Result<Value> {
        let wanted = js::trim(reference).to_owned();
        let open = self.open_for(state, people);
        let lower = wanted.to_lowercase();
        let named = |space: &&Value| space.text("name").is_some_and(|name| name.to_lowercase() == lower);
        let found = open
            .iter()
            .find(|item| item.text("id") == Some(wanted.as_str()))
            .or_else(|| open.iter().filter(named).find(|item| !json::truthy(item.at("builtin")) || people.contains(&maker_of(item))))
            .or_else(|| open.iter().find(named));
        // A space these people can't open is not there for them: the same words as for one that doesn't exist.
        found.cloned().ok_or_else(|| Error::new(format!("No space named {}. Use space_list to see the spaces.", js::quoted(js::head(&wanted, 60)))))
    }

    /// Refuses unless the person may: "open" a space, "change" it, or "own" it. A space they can't open is, for them, one that
    /// doesn't exist.
    pub fn need(&self, space: &Value, person: &str, level: &str) -> Result<&'static str> {
        let Some(can) = self.can(space, person) else { refuse!("{NO_SPACE}") };
        // The link's own sentences for the same refusals, word for word.
        if level == "change" && can == "view" {
            refuse!("You can look at this space, not change it.");
        }
        if level == "own" && can != "own" {
            refuse!("Only the person who made this space can do that.");
        }
        Ok(can)
    }

    /// The name the team has for a person, for a panel's last line and for notes: `{id, name}`.
    pub fn named(&self, person: &str) -> Value {
        let team = self.team();
        let name = |list: &str| team.list(list).iter().find(|item| item.text("id") == Some(person)).map(|item| item.at("name"));
        let found = [name("people"), name("members")].into_iter().flatten().find(|value| !value.is_null());
        let name = match found.and_then(Value::as_str) {
            Some(name) if !name.is_empty() => name,
            _ if person == OWNER => "Owner",
            _ => "A member",
        };
        json!({"id": person, "name": name})
    }

    /// Whether a member's role shows them a bot. The owner sees every bot.
    pub fn sees(&self, person: &str, bot: &str) -> bool {
        person == OWNER || member_sees_bot(Some(&Value::from(person)), Some(&self.team()), Some(&Value::from(bot)))
    }

    /// Whether a member's role lets them see spaces at all.
    pub(crate) fn member_may(&self, person: &str, action: &str) -> bool {
        person == OWNER || member_can_spaces(&self.team(), person, action)
    }
}

impl PanelSpaces for Rules {
    fn of(&self, state: &State, panel: &Value) -> Value {
        panel.text("spaceId").and_then(|id| state.doc(Docs::Spaces, id)).cloned().unwrap_or_else(|| json!({}))
    }
    fn find(&self, state: &State, named: &str, people: &[String]) -> Result<Value> {
        self.find_for(state, named, people)
    }
    fn get(&self, state: &State, id: &str) -> Result<Value> {
        state.doc(Docs::Spaces, id).cloned().ok_or_else(|| Error::new(NO_SPACE))
    }
    fn open(&self, state: &State, people: &[String]) -> Vec<Value> {
        self.open_for(state, people)
    }
    fn can_all(&self, _state: &State, space: &Value, people: &[String]) -> Option<&'static str> {
        Rules::can_all(self, space, people)
    }
    fn can(&self, _state: &State, space: &Value, person: &str) -> Option<&'static str> {
        Rules::can(self, space, person)
    }
    fn today(&self, state: &mut State, person: &str) -> Value {
        ensure(state, person).at("today").clone()
    }
    fn maker(&self, space: &Value) -> String {
        maker_of(space)
    }
    fn sees_bot(&self, _state: &State, person: &str, bot: &str) -> bool {
        self.sees(person, bot)
    }
    fn touch(&self, state: &mut State, space: &str, at: i64) {
        touch(state, space, at);
    }
    fn for_cards(&self, state: &State, person: &str, kind: &str) -> Option<Value> {
        // The space a card goes to exists already for every person who is on the team; the state is only read here.
        let key = BUILTIN.iter().find(|(_, _, held)| *held == Some(kind)).map_or("feed", |(key, _, _)| *key);
        if person != OWNER && !self.team().list("members").iter().any(|member| member.text("id") == Some(person)) {
            return None;
        }
        state.docs(Docs::Spaces).iter().find(|space| space.text("builtin") == Some(key) && maker_of(space) == person).cloned()
    }
    fn rename_standalone(&self, state: &mut State, space: &str, panel: &str, title: &str) {
        let standalone = state.doc(Docs::Spaces, space).is_some_and(|held| held.truthy("standalone") && held.text("appId") == Some(panel));
        if standalone {
            if let Some(held) = state.doc_mut(Docs::Spaces, space) {
                held.put("name", title);
            }
            touch(state, space, now_ms());
        }
    }
    fn remove(&self, ws: &Arc<Workspace>, space: &str, person: &str) -> Result<()> {
        let chats = {
            let mut state = ws.write();
            remove_in(self, &mut state, space, person)?
        };
        self.hooks.space_removed(ws, space);
        delete_chats(&self.hooks, ws, chats);
        Ok(())
    }
}

/// What the hosts of a bare `Outside` need so that [`Panels`] can put a panel in a space.
struct OnlySpaces(Arc<Rules>);

impl Outside for OnlySpaces {
    fn spaces(&self) -> &dyn PanelSpaces {
        &*self.0
    }
}

/// The spaces of a workspace and the pace of what people do in them.
pub struct Spaces {
    pub(crate) ws: Weak<Workspace>,
    /// Who may do what.
    pub rules: Arc<Rules>,
    pub(crate) hooks: Arc<dyn Hooks>,
    pub(crate) feed_revision: std::sync::atomic::AtomicU64,
    pace: Mutex<HashMap<String, (f64, f64)>>,
    clock: Arc<dyn Fn() -> f64 + Send + Sync>,
    events: Mutex<SpaceEventQueue>,
    panels: Panels,
}

impl Spaces {
    /// The spaces of this workspace. `link` is whether the link decides who may open a space (`bk_team::space_rules`); without it
    /// only the maker and the owner of the computer do.
    pub fn new(ws: &Arc<Workspace>, hooks: Arc<dyn Hooks>, link: bool) -> Arc<Self> {
        let rules = Arc::new(Rules { ws: Arc::downgrade(ws), link, hooks: hooks.clone() });
        let start = Instant::now();
        Arc::new(Self {
            ws: Arc::downgrade(ws),
            panels: Panels::new(Arc::new(OnlySpaces(rules.clone()))),
            rules,
            hooks,
            feed_revision: std::sync::atomic::AtomicU64::new(0),
            pace: Mutex::new(HashMap::new()),
            clock: Arc::new(move || start.elapsed().as_secs_f64() * 1000.0),
            events: Mutex::new(SpaceEventQueue::default()),
        })
    }

    /// For tests: a clock (in milliseconds) that only goes forward, for the pace of what people do.
    pub fn with_clock(self: Arc<Self>, clock: impl Fn() -> f64 + Send + Sync + 'static) -> Arc<Self> {
        match Arc::try_unwrap(self) {
            Ok(mut me) => {
                me.clock = Arc::new(clock);
                Arc::new(me)
            }
            Err(shared) => shared,
        }
    }

    /// The panels of this workspace. What writes one is the tool of `bk-routines`, which a test of this crate drives through here.
    pub fn panels(&self) -> &Panels {
        &self.panels
    }

    /// The events that wait for a look of the link in the other container, the oldest `most` of them (all without a number).
    pub fn take_space_events(&self, most: Option<usize>) -> Vec<Value> {
        self.events.lock().take(most)
    }

    /// How often one person may change one panel's state or write a note on it: the host's own limit, for a client that has none,
    /// since each save writes the whole workspace. Ten changes at once, then one a second; five notes at once, then one every five seconds.
    pub fn paced(&self, kind: &str, person: &str, panel_id: &str) -> Result<()> {
        let Some((_, burst, every, wait)) = PACE.iter().find(|(name, ..)| *name == kind) else { return Ok(()) };
        let now = (self.clock)();
        let key = format!("{kind}:{person}:{panel_id}");
        let mut pace = self.pace.lock();
        let had = pace.get(&key).copied();
        let tokens = burst.min(had.map_or(*burst, |(tokens, at)| tokens + (now - at) / every));
        if tokens < 1.0 {
            refuse!("{wait}");
        }
        pace.insert(key, (tokens - 1.0, now));
        // What is full again says nothing: forgotten, so the list stays short.
        if pace.len() > 2000 {
            pace.retain(|name, (tokens, at)| {
                let (_, burst, every, _) = PACE.iter().find(|(kind, ..)| name.split(':').next() == Some(*kind)).copied().unwrap_or(("", 1.0, 1.0, ""));
                *tokens + (now - *at) / every < burst
            });
        }
        Ok(())
    }

    /// Says what a person did, for the alerts: the link picks who is told. What goes wrong with an alert never undoes what the person did.
    pub fn happened(&self, event: Value) {
        if !self.hooks.space_event(&event) {
            self.events.lock().add(event);
        }
    }

    fn team(&self) -> Arc<Value> {
        self.ws.upgrade().map_or_else(|| Arc::new(Value::Null), |ws| ws.team())
    }

    pub(crate) fn space_of(state: &State, id: &str) -> Result<Value> {
        state.doc(Docs::Spaces, id).cloned().ok_or_else(|| Error::new(NO_SPACE))
    }

    pub(crate) fn panels_of(state: &State, space: &str) -> Vec<Value> {
        state.docs(Docs::Panels).iter().filter(|panel| panel.text("spaceId") == Some(space)).cloned().collect()
    }

    pub(crate) fn cards_of(state: &State, space: &str) -> Vec<Value> {
        board_of(state).iter().filter(|card| card.text("spaceId") == Some(space)).cloned().collect()
    }

    pub(crate) fn panel_of(state: &State, id: &str) -> Result<Value> {
        state.doc(Docs::Panels, id).cloned().ok_or_else(|| Error::new("Panel no longer exists"))
    }

    /// A new space, private until its maker shares it. Answers its id.
    pub fn create(&self, state: &mut State, data: &Value, person: &str) -> Result<String> {
        if state.docs(Docs::Spaces).iter().filter(|space| maker_of(space) == person).count() >= limits::SPACES {
            refuse!("You have {} spaces, which is the most a person has. Delete one first.", limits::SPACES);
        }
        let name = text_field(data.at("name"), 40, "name")?;
        let space = record(&name, person, None, now_ms());
        let id = space.text("id").unwrap_or_default().to_owned();
        state.docs_mut(Docs::Spaces).push(space);
        Ok(id)
    }

    /// A space's content for one person: `{id, rev, panels, cards}`. A member is sent a panel or a card only when their role shows
    /// them its bot, a hidden panel only when they may change the space, and no project, no chat they are not in, and no routine's
    /// prompt unless they may change the space.
    pub fn read(&self, ws: &Arc<Workspace>, state: &mut State, id: &str, person: &str) -> Result<Value> {
        let space = Self::space_of(state, id)?;
        let can = self.rules.need(&space, person, "open")?;
        if !self.rules.member_may(person, "view") {
            refuse!("{NO_SPACE}");
        }
        let change = can != "view";
        let frames = ws.services.get::<Frames>();
        let panels: Vec<Value> = Self::panels_of(state, id)
            .into_iter()
            .filter(|panel| self.rules.sees(person, panel.text("botId").unwrap_or_default()) && (can != "view" || !json::truthy(panel.at("hidden"))))
            .collect();
        let mut shown = Vec::new();
        for panel in panels {
            let meta = meta_of(state, frames.as_deref(), &panel);
            let mut view = panel.clone();
            view.drop_field("lastWriter");
            for (key, value) in meta {
                view.put(&key, value);
            }
            if person == OWNER {
                shown.push(view);
                continue;
            }
            let (chat_id, refresh_id, routine) = (view.at("chatId").clone(), view.at("refreshChatId").clone(), view.get("routine").cloned());
            for key in ["projectId", "chatId", "refreshChatId", "routine"] {
                view.drop_field(key);
            }
            let people = ws.people(state);
            let inside = |chat: &Value| chat.as_str().filter(|chat| !chat.is_empty()).is_some_and(|chat| people.in_chat(chat, person));
            if json::truthy(&chat_id) && inside(&chat_id) {
                view.put("chatId", chat_id);
            }
            if json::truthy(&refresh_id) && inside(&refresh_id) {
                view.put("refreshChatId", refresh_id);
            }
            match routine {
                Some(routine) if json::truthy(&routine) && !change => {
                    let mut kept = routine;
                    kept.drop_field("prompt");
                    view.put("routine", kept);
                }
                Some(routine) => view.put("routine", routine),
                None => {}
            }
            shown.push(view);
        }
        let cards: Vec<Value> = Self::cards_of(state, id).into_iter().filter(|card| self.rules.sees(person, card.text("botId").unwrap_or_default())).collect();
        let cards = crate::board::snapshot_items(ws.dir(), &cards);
        Ok(json!({"id": space.at("id"), "rev": space.at("rev"), "panels": shown, "cards": cards}))
    }

    /// Renames a space of the person.
    pub fn rename(&self, state: &mut State, id: &str, name: &Value, person: &str) -> Result<()> {
        let space = Self::space_of(state, id)?;
        self.rules.need(&space, person, "own")?;
        if json::truthy(space.at("builtin")) {
            refuse!("{} can't be renamed.", js::string(space.at("name")));
        }
        let name = text_field(name, 40, "name")?;
        if let Some(held) = state.doc_mut(Docs::Spaces, id) {
            held.put("name", name);
        }
        touch(state, id, now_ms());
        Ok(())
    }

    /// Deletes a space with its panels, their routines and their views. The ids of the refresh chats of its panels are given back:
    /// a chat is of no use without its panel.
    pub fn remove_state(&self, ws: &Arc<Workspace>, state: &mut State, id: &str, person: &str) -> Result<Vec<String>> {
        let chats = remove_in(&self.rules, state, id, person)?;
        let _ = ws;
        Ok(chats)
    }

    /// Deletes a space with its panels, their routines, their refresh chats and their views.
    pub async fn remove(&self, ws: &Arc<Workspace>, id: &str, person: &str) -> Result<()> {
        let chats = {
            let mut state = ws.write();
            self.remove_state(ws, &mut state, id, person)?
        };
        for chat in chats {
            // A chat that is gone already is no reason to stop.
            let _ = self.hooks.delete_chat(ws, &chat).await;
        }
        Ok(())
    }

    /// Attaches a space to a project, or with null takes it off. Projects are the owner's.
    pub fn set_project(&self, state: &mut State, id: &str, project_id: &Value, person: &str) -> Result<()> {
        let space = Self::space_of(state, id)?;
        if person != OWNER || maker_of(&space) != OWNER {
            refuse!("Only the owner's spaces go with a project.");
        }
        if project_id.is_null() {
            if let Some(held) = state.doc_mut(Docs::Spaces, id) {
                held.drop_field("projectId");
            }
        } else {
            if !state.docs(Docs::Projects).iter().any(|project| project.at("id") == project_id) {
                refuse!("This project no longer exists.");
            }
            if let Some(held) = state.doc_mut(Docs::Spaces, id) {
                held.put("projectId", project_id.clone());
            }
        }
        touch(state, id, now_ms());
        Ok(())
    }

    /// Attaches a panel to a project, or with null takes it off.
    pub fn set_panel_project(&self, state: &mut State, panel_id: &str, project_id: &Value, person: &str) -> Result<()> {
        let panel = Self::panel_of(state, panel_id)?;
        if person != OWNER {
            refuse!("Only the owner attaches a panel to a project.");
        }
        if project_id.is_null() {
            if let Some(held) = state.doc_mut(Docs::Panels, panel_id) {
                held.drop_field("projectId");
            }
        } else {
            if !state.docs(Docs::Projects).iter().any(|project| project.at("id") == project_id) {
                refuse!("This project no longer exists.");
            }
            if let Some(held) = state.doc_mut(Docs::Panels, panel_id) {
                held.put("projectId", project_id.clone());
            }
        }
        touch(state, panel.text("spaceId").unwrap_or_default(), now_ms());
        Ok(())
    }

    /// A chat with a bot that is about a space: the person's own, with the space (and a panel) it was started from.
    fn chat_about(&self, state: &mut State, space: &str, bot: &str, person: &str, panel: Option<&str>) -> Result<String> {
        if !self.rules.sees(person, bot) {
            refuse!("Unknown bot");
        }
        rules::bot(state, bot)?;
        let now = now_ms();
        let mut chat = Chat {
            id: bk_base::uuid(),
            bot_id: bot.to_owned(),
            title: Some("New chat".to_owned()),
            time: now,
            created_at: Some(now),
            established: Some(false),
            ..Chat::default()
        };
        chat.space_id = Some(space.to_owned());
        if let Some(panel) = panel.filter(|panel| !panel.is_empty()) {
            chat.extra.insert("aboutPanelId".into(), panel.into());
        }
        if person != OWNER {
            chat.created_by = Some(person.to_owned());
        }
        let id = chat.id.clone();
        state.add_chat(chat);
        Ok(id)
    }

    /// Starts a chat with a bot, in a space, with the person's sentence for a new panel, as typing /today-panel does. `start` adds
    /// one line. `refresh` (`{cron, timezone}`) becomes the panel's routine, with the person's sentence as its prompt, when the bot
    /// first publishes from that chat. `projectId` is the new panel's project, kept with the chat in the same way. Answers `{chatId}`;
    /// the reply goes on in that chat. The message to send is given back with it.
    pub fn new_panel(&self, state: &mut State, data: &Value, person: &str) -> Result<(Value, String)> {
        let space_id = data.at("spaceId");
        let mut space = Self::space_of(state, space_id.as_str().unwrap_or_default())?;
        self.rules.need(&space, person, "change")?;
        let standalone = data.yes("standalone");
        if !standalone && json::truthy(space.at("standalone")) {
            refuse!("A Space holds one app. Create another Space instead.");
        }
        let prompt = text_field(data.at("prompt"), 4000, "prompt")?;
        let start = data.at("start");
        let start_line = if start.is_null() { None } else { STARTS.iter().find(|(key, _)| start.as_str() == Some(key)).map(|(_, line)| *line) };
        if !start.is_null() && start_line.is_none() {
            refuse!("Unknown way to start a panel.");
        }
        let id = space.text("id").unwrap_or_default().to_owned();
        if !standalone && Self::panels_of(state, &id).len() >= limits::PANELS {
            refuse!("{} has {} panels, which is the most a space holds.", js::string(space.at("name")), limits::PANELS);
        }
        let project_id = data.at("projectId");
        if !project_id.is_null() {
            if person != OWNER {
                refuse!("Only the owner attaches a panel to a project.");
            }
            // A project that is gone, and a bot that may not use it, are each refused in that check's own words.
            let bot = rules::bot(state, data.text("botId").unwrap_or_default())?.clone();
            let project = state.docs(Docs::Projects).iter().find(|project| project.at("id") == project_id).cloned();
            if let Some(refusal) = rules::project_refusal(state, &bot, project.as_ref()) {
                refuse!("{refusal}");
            }
        }
        let refresh = data.at("refresh");
        let mut routine = None;
        if !refresh.is_null() {
            let zone = if json::truthy(refresh.at("timezone")) { refresh.at("timezone").clone() } else { Value::from(bk_base::time::local_zone()) };
            cron::next_time(refresh.at("cron"), &zone, now_ms())?;
            routine = Some(json!({"cron": js::trim(&js::string(refresh.at("cron"))), "timezone": zone, "prompt": prompt}));
        }
        let bot_id = data.text("botId").unwrap_or_default().to_owned();
        if standalone {
            if !self.rules.sees(person, &bot_id) {
                refuse!("Unknown bot");
            }
            rules::bot(state, &bot_id)?;
            let mut made = record("New space", person, None, now_ms());
            made.put("standalone", true);
            if json::truthy(project_id) {
                made.put("projectId", project_id.clone());
            }
            state.docs_mut(Docs::Spaces).push(made.clone());
            space = made;
        }
        let space_key = space.text("id").unwrap_or_default().to_owned();
        let chat_id = self.chat_about(state, &space_key, &bot_id, person, None)?;
        if let Some(chat) = state.chat_mut(&chat_id) {
            if let Some(routine) = routine {
                chat.extra.insert("panelRoutine".into(), routine);
            }
            if !project_id.is_null() {
                chat.extra.insert("panelProject".into(), project_id.clone());
            }
        }
        let text = format!("/today-panel {prompt}{}", start_line.map_or_else(String::new, |line| format!(" {line}")));
        Ok((json!({"chatId": chat_id}), text))
    }

    /// Starts a chat with a bot about a space, or with `panelId` about one of its panels. Answers `{chatId}`, with the message to send.
    pub fn ask(&self, state: &mut State, data: &Value, person: &str) -> Result<(Value, String)> {
        let space = Self::space_of(state, data.text("spaceId").unwrap_or_default())?;
        // Asking a bot from a space is acting in it: for someone who may change it (the contract's "Who can do what").
        self.rules.need(&space, person, "change")?;
        let text = text_field(data.at("text"), 32000, "message")?;
        let panel = data.at("panelId");
        let space_key = space.text("id").unwrap_or_default().to_owned();
        if !panel.is_null() && Self::panel_of(state, panel.as_str().unwrap_or_default())?.text("spaceId") != Some(space_key.as_str()) {
            refuse!("Panel no longer exists");
        }
        let chat_id = self.chat_about(state, &space_key, data.text("botId").unwrap_or_default(), person, panel.as_str())?;
        Ok((json!({"chatId": chat_id}), text))
    }

    /// Sends the first message of a chat that [`Spaces::new_panel`] or [`Spaces::ask`] made. Its own failures are said in the chat;
    /// the call has done its part once the chat is there.
    pub fn send_first(&self, ws: &Arc<Workspace>, chat: &str, text: &str, person: &str) {
        let mut options = Map::new();
        if person != OWNER {
            options.insert("author".into(), self.member_author(person));
        }
        let _ = ws.engine().send(ws, chat, text, options);
    }

    /// `{memberId, name}` of a member, for the line a message shows.
    pub fn member_author(&self, member: &str) -> Value {
        let team = self.team();
        let name = team
            .list("members")
            .iter()
            .find(|item| item.text("id") == Some(member))
            .and_then(|item| item.text("name"))
            .filter(|name| !name.is_empty())
            .unwrap_or("A member");
        json!({"memberId": member, "name": name})
    }

    /// What a bot is told in a chat that is about a space: its name, and its panels' titles and keys.
    pub fn context(&self, ws: &Arc<Workspace>, state: &State, chat: &Chat) -> String {
        let Some(space) = chat.space_id.as_deref().and_then(|id| state.doc(Docs::Spaces, id)) else { return String::new() };
        let people = ws.people(state).turn(chat, &Sender::default()).people;
        if self.rules.can_all(space, &people).is_none() {
            return String::new();
        }
        // Not the panels of a bot that the role of one of the chat's people hides, as `read` leaves them out.
        let space_id = space.text("id").unwrap_or_default();
        let panels: Vec<Value> = Self::panels_of(state, space_id)
            .into_iter()
            .filter(|panel| !json::truthy(panel.at("hidden")) && people.iter().all(|person| self.rules.sees(person, panel.text("botId").unwrap_or_default())))
            .collect();
        let about_id = chat.extra.text("aboutPanelId").filter(|id| !id.is_empty());
        let about = about_id.and_then(|id| panels.iter().find(|panel| panel.text("id") == Some(id)));
        let bot =
            |panel: &Value| state.bots().iter().find(|item| Some(item.id.as_str()) == panel.text("botId")).map_or("a bot".to_owned(), |bot| bot.name.clone());
        let mut out = format!("\nThis chat was started from the space {}", js::quoted(space.text("name").unwrap_or_default()));
        out.push_str(if json::truthy(space.at("standalone")) {
            ". Publish a single app here with today_publish. Reuse its key and revision on updates."
        } else {
            " (a page of panels). What you publish here goes to that space."
        });
        if panels.is_empty() {
            out.push_str(" It has no panels yet.");
        } else {
            let list: Vec<String> = panels
                .iter()
                .take(40)
                .map(|panel| format!("{} (key {}, by {})", js::quoted(&js::string(panel.at("title"))), js::string(panel.at("key")), bot(panel)))
                .collect();
            out.push_str(&format!(" Its panels: {}. Read your own with today_list.", list.join("; ")));
        }
        if let Some(about) = about {
            out.push_str(&format!(
                " The person is asking about the panel {} (key {}).",
                js::quoted(&js::string(about.at("title"))),
                js::string(about.at("key"))
            ));
        }
        out
    }

    /// Puts a panel in a space, before one of its panels or at its end. Leaving a space needs to own it or to be the person the
    /// panel was made for; entering one needs to be able to change it. `data` is `{spaceId, before?, standalone?}`.
    pub fn move_panel(&self, state: &mut State, panel_id: &str, data: &Value, person: &str) -> Result<Value> {
        let panel = Self::panel_of(state, panel_id)?;
        let from = Self::space_of(state, panel.text("spaceId").unwrap_or_default())?;
        let bot = panel.text("botId").unwrap_or_default();
        if data.yes("standalone") {
            self.rules.need(&from, person, "own")?;
            if from.text("id") != data.text("spaceId") || !self.rules.sees(person, bot) {
                refuse!("This app moved. Open it again from Spaces.");
            }
            let from_id = from.text("id").unwrap_or_default().to_owned();
            if json::truthy(from.at("standalone")) {
                return Ok(json!({"id": from_id}));
            }
            let project = if json::truthy(panel.at("projectId")) { panel.at("projectId").clone() } else { from.at("projectId").clone() };
            let mut app = record(&js::string(panel.at("title")), &maker_of(&from), None, now_ms());
            app.put("standalone", true);
            app.put("appId", panel.at("id").clone());
            app.put("sourceId", from_id.as_str());
            if json::truthy(&project) {
                app.put("projectId", project);
            }
            let app_id = app.text("id").unwrap_or_default().to_owned();
            state.docs_mut(Docs::Spaces).push(app);
            if let Some(held) = state.doc_mut(Docs::Panels, panel_id) {
                held.put("spaceId", app_id.as_str());
            }
            touch(state, &from_id, now_ms());
            return Ok(json!({"id": app_id}));
        }
        let to = Self::space_of(state, data.text("spaceId").unwrap_or_default())?;
        self.rules.need(&to, person, "change")?;
        if from.text("id") == to.text("id") {
            self.rules.need(&from, person, "change")?;
        } else if self.rules.need(&from, person, "open")? != "own" && maker_text(&panel, "createdBy") != person {
            refuse!("Only the person who made {}, or the one this panel was made for, can move it out.", js::string(from.at("name")));
        }
        let before = data.at("before").as_str().filter(|before| !before.is_empty());
        self.panels.move_to(state, panel_id, to.text("id").unwrap_or_default(), before)?;
        Ok(Value::Null)
    }

    /// The spaces as the link needs them to make each person's list: each record with what it holds (`{id, botId, updatedAt, by?}`
    /// for every panel and open card; `by` is the person whose change is the newest, for a panel).
    pub fn part(&self, state: &State) -> Value {
        let spaces = state.docs(Docs::Spaces).iter().map(|space| {
            let id = space.text("id").unwrap_or_default();
            let panels = Self::panels_of(state, id);
            let apps: Vec<Value> = panels
                .iter()
                .map(|panel| {
                    let mut app = Map::new();
                    for key in ["id", "botId", "title", "key", "hidden"] {
                        if let Some(value) = panel.get(key) {
                            app.insert(key.to_owned(), value.clone());
                        }
                    }
                    let kind = panel
                        .list("blocks")
                        .first()
                        .and_then(|block| block.get("type"))
                        .filter(|kind| !kind.is_null())
                        .cloned()
                        .unwrap_or_else(|| Value::from("app"));
                    app.insert("kind".into(), kind);
                    if let Some(value) = panel.get("updatedAt") {
                        app.insert("updatedAt".into(), value.clone());
                    }
                    if let Some(by) = changed_by(panel) {
                        app.insert("by".into(), by);
                    }
                    Value::Object(app)
                })
                .collect();
            let mut items: Vec<Value> = panels
                .iter()
                .filter(|panel| !json::truthy(panel.at("hidden")))
                .map(|panel| {
                    let updated = if panel.at("updatedAt").is_null() { json!(0) } else { panel.at("updatedAt").clone() };
                    let mut item = json!({"id": panel.at("id"), "botId": panel.at("botId"), "updatedAt": updated});
                    if let Some(by) = changed_by(panel) {
                        item.put("by", by);
                    }
                    item
                })
                .collect();
            for card in Self::cards_of(state, id).iter().filter(|card| card.text("status") == Some("open")) {
                let updated = [card.at("updatedAt"), card.at("createdAt")].into_iter().find(|value| !value.is_null()).cloned().unwrap_or_else(|| json!(0));
                let mut item = json!({"id": card.at("id"), "botId": card.at("botId"), "updatedAt": updated});
                if let Some(by) = card.text("by") {
                    item.put("by", by);
                }
                items.push(item);
            }
            let mut out = space.clone();
            out.put("apps", apps);
            out.put("items", items);
            out
        });
        Value::Array(spaces.collect())
    }

    /// The copy of a space that a link opens (`SpaceSnapshot`): every panel that is not hidden and every open card, with the page
    /// of each custom view in it. When a member made the space, only what that member's role shows them. It holds no id of the host,
    /// of a chat, a bot, a panel or a project, no routine's prompt, no note, no last line and no person's name but `from`. A copy that
    /// would be too large leaves out the largest pages first, and says so on those panels. `limit` is the most it may be once packed.
    pub fn snapshot(&self, ws: &Arc<Workspace>, state: &State, id: &str, from: Option<&str>, limit: usize) -> Result<Value> {
        let space = Self::space_of(state, id)?;
        let maker = maker_of(&space);
        let frames = ws.services.get::<Frames>();
        let bot = |bot_id: &Value| {
            let found = state.bots().iter().find(|item| Some(item.id.as_str()) == bot_id.as_str());
            json!({"name": found.map_or("", |bot| bot.name.as_str()), "look": found.map_or(Value::Null, |bot| bot.extra.get("look").cloned().unwrap_or(Value::Null))})
        };
        let mut panels: Vec<Value> = Vec::new();
        for panel in Self::panels_of(state, id)
            .iter()
            .filter(|panel| !json::truthy(panel.at("hidden")) && self.rules.sees(&maker, panel.text("botId").unwrap_or_default()))
        {
            let mut blocks = Vec::new();
            for block in panel.list("blocks") {
                if block.text("type") != Some("html") {
                    blocks.push(block.clone());
                    continue;
                }
                let frame = block.text("frame").unwrap_or_default();
                let mut out = json!({"type": "html", "height": block.at("height").clone()});
                if let Some(frames) = frames.as_deref() {
                    out.put("page", unshadow(&frames.html(state, frame).unwrap_or_default()));
                    let data = frames.data(state, frame).unwrap_or(Value::Null);
                    if !data.is_null() {
                        out.put("data", data);
                    }
                }
                blocks.push(out);
            }
            let size = panel.text("size").filter(|size| matches!(*size, "small" | "wide" | "tall")).unwrap_or("wide");
            let mut out = json!({
                "title": panel.at("title"),
                "size": size,
                "bot": bot(panel.at("botId")),
                "updatedAt": if panel.at("updatedAt").is_null() { json!(0) } else { panel.at("updatedAt").clone() },
                "blocks": blocks,
            });
            if json::truthy(panel.at("state")) {
                out.put("state", panel.at("state").clone());
            }
            panels.push(out);
        }
        let cards: Vec<Value> = Self::cards_of(state, id)
            .iter()
            .filter(|card| card.text("status") == Some("open") && self.rules.sees(&maker, card.text("botId").unwrap_or_default()))
            .map(|card| {
                let links: Vec<Value> = card.list("links").iter().filter_map(|link| if link.is_string() { Some(link.clone()) } else { link.get("url").filter(|url| url.is_string()).cloned() }).collect();
                let mut out = json!({"kind": card.at("kind"), "title": card.at("title"), "body": if card.at("body").is_null() { Value::from("") } else { card.at("body").clone() }, "links": links});
                if json::truthy(card.at("category")) {
                    out.put("category", card.at("category").clone());
                }
                out.put("bot", bot(card.at("botId")));
                out.put("createdAt", if card.at("createdAt").is_null() { json!(0) } else { card.at("createdAt").clone() });
                out
            })
            .collect();
        let named_from = match from.filter(|from| !from.is_empty()) {
            Some(from) => from.to_owned(),
            None => {
                let team = self.team();
                match team.text("name").filter(|name| !name.is_empty()) {
                    Some(name) => name.to_owned(),
                    None => js::string(self.rules.named(OWNER).at("name")),
                }
            }
        };
        let kind = match space.text("builtin") {
            Some(builtin) if builtin != "today" => builtin,
            _ => "panels",
        };
        let mut copy =
            json!({"v": 1, "name": space.at("name"), "from": named_from, "kind": kind, "updatedAt": space.at("updatedAt"), "panels": [], "cards": []});
        // Packed as it will be sent. Over the limit, the largest page goes, then the next, until it fits. Each page is measured once,
        // by itself; the whole copy is packed again only to check a cut that should fit, not at every step.
        copy.put("panels", panels);
        copy.put("cards", cards);
        let mut packed = packed_size(&copy);
        if packed <= limit {
            return Ok(copy);
        }
        // First the pages of custom views.
        let mut pieces = Vec::new();
        for (at, panel) in copy.list("panels").iter().enumerate() {
            for (place, block) in panel.list("blocks").iter().enumerate() {
                if block.text("type") == Some("html") {
                    pieces.push((packed_size(block.at("page")), at, place));
                }
            }
        }
        let mut gone: Vec<(usize, usize)> = Vec::new();
        cut(&mut copy, &mut packed, limit, pieces, |copy, (_, at, place)| {
            let shift = gone.iter().filter(|(panel, was)| panel == at && was < place).count();
            gone.push((*at, *place));
            if let Some(panel) = copy.get_mut("panels").and_then(|panels| panels.get_mut(*at)) {
                if let Some(blocks) = panel.get_mut("blocks").and_then(Value::as_array_mut) {
                    blocks.remove(place - shift);
                }
                panel.put("left", "size");
            }
        });
        // Then all of a panel but its title: its other blocks and what people saved in it.
        let pieces: Vec<(usize, usize, usize)> = copy
            .list("panels")
            .iter()
            .enumerate()
            .map(|(at, panel)| (packed_size(&json!([panel.at("blocks"), panel.get("state").cloned().unwrap_or(Value::Null)])), at, 0))
            .collect();
        cut(&mut copy, &mut packed, limit, pieces, |copy, (_, at, _)| {
            if let Some(panel) = copy.get_mut("panels").and_then(|panels| panels.get_mut(*at)) {
                panel.put("blocks", Value::Array(Vec::new()));
                panel.drop_field("state");
                panel.put("left", "size");
            }
        });
        // Then cards, the largest first. A copy that is still too large is not given: it is never sent over its limit.
        let pieces: Vec<(usize, usize, usize)> = copy.list("cards").iter().enumerate().map(|(at, card)| (packed_size(card), at, 0)).collect();
        let mut taken: Vec<usize> = Vec::new();
        cut(&mut copy, &mut packed, limit, pieces, |copy, (_, at, _)| {
            let shift = taken.iter().filter(|was| *was < at).count();
            taken.push(*at);
            if let Some(cards) = copy.get_mut("cards").and_then(Value::as_array_mut) {
                cards.remove(at - shift);
            }
        });
        if packed > limit {
            refuse!("This space is too large to share by link.");
        }
        Ok(copy)
    }
}

/// Takes pieces away, the largest first, until the copy fits. What a piece weighs alone is close to what the copy loses without it, so
/// the whole copy is packed again only when the estimate says it fits, or at the last piece.
fn cut(copy: &mut Value, packed: &mut usize, limit: usize, mut pieces: Vec<(usize, usize, usize)>, mut take: impl FnMut(&mut Value, &(usize, usize, usize))) {
    pieces.sort_by_key(|(bytes, ..)| std::cmp::Reverse(*bytes));
    let mut estimate = *packed as i64;
    for (index, piece) in pieces.iter().enumerate() {
        if *packed <= limit {
            break;
        }
        take(copy, piece);
        estimate -= piece.0 as i64;
        if estimate <= limit as i64 || index == pieces.len() - 1 {
            *packed = packed_size(copy);
            estimate = *packed as i64;
        }
    }
}

pub(crate) fn maker_text(panel: &Value, key: &str) -> String {
    match panel.get(key) {
        None | Some(Value::Null) => OWNER.to_owned(),
        Some(other) => js::string(other),
    }
}

/// The person whose change is the newest of a panel, as long as a bot has not published since (a publish moves `updatedAt` past `last.at`).
fn changed_by(panel: &Value) -> Option<Value> {
    let last = panel.at("last");
    let by = last.at("by");
    if !json::truthy(by) {
        return None;
    }
    let at = js::to_number(last.at("at"));
    let updated = if panel.at("updatedAt").is_null() { f64::NAN } else { js::to_number(panel.at("updatedAt")) };
    // `last.at >= updatedAt` is false when the panel has never been published (undefined) in JavaScript.
    (at >= updated).then(|| by.clone())
}

fn packed_size(value: &Value) -> usize {
    use std::io::Write as _;
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    let _ = encoder.write_all(js::stringify(value).as_bytes());
    encoder.finish().map_or(0, |packed| packed.len())
}

/// The data of a panel's html views and its versions: `{sqlite?, liveVersion?, versionCount?}`, or nothing when it has none.
fn meta_of(state: &mut State, frames: Option<&Frames>, panel: &Value) -> Vec<(String, Value)> {
    let Some(frames) = frames else { return Vec::new() };
    let Some(first) = panel.list("blocks").iter().find(|block| block.text("type") == Some("html") && block.text("frame").is_some()) else { return Vec::new() };
    let Ok(primary) = frames.list_versions(state, first.text("frame").unwrap_or_default()) else { return Vec::new() };
    let view = FrameView { frames, state };
    let mut out = Vec::new();
    if panel_has_sqlite_frames(panel, Some(&view)) {
        out.push(("sqlite".to_owned(), Value::Bool(true)));
    }
    if !primary.at("liveVersion").is_null() {
        out.push(("liveVersion".to_owned(), primary.at("liveVersion").clone()));
    }
    if !primary.list("versions").is_empty() {
        out.push(("versionCount".to_owned(), Value::from(primary.list("versions").len())));
    }
    out
}

/// A panel's pages and databases, as a snapshot reads them.
pub(crate) struct FrameView<'a> {
    frames: &'a Frames,
    state: &'a State,
}

impl<'a> FrameView<'a> {
    pub(crate) fn new(frames: &'a Frames, state: &'a State) -> Self {
        Self { frames, state }
    }
}

impl SnapshotFrames for FrameView<'_> {
    fn html(&self, frame: &str) -> Result<String> {
        self.frames.html(self.state, frame)
    }
    fn data(&self, frame: &str) -> Result<Value> {
        self.frames.data(self.state, frame)
    }
    fn has_sqlite(&self, frame: &str) -> bool {
        self.frames.has_sqlite(self.state, frame)
    }
    fn static_tables(&self, frame: &str) -> Result<Map> {
        self.frames.sqlite.read_static_tables(frame, 20, 250, 512 * 1024)
    }
}

/// Deletes a space and what is in it; the ids of the refresh chats of its panels are given back.
fn remove_in(rules: &Rules, state: &mut State, id: &str, person: &str) -> Result<Vec<String>> {
    let space = state.doc(Docs::Spaces, id).cloned().ok_or_else(|| Error::new(NO_SPACE))?;
    rules.need(&space, person, "own")?;
    if json::truthy(space.at("builtin")) {
        refuse!("{} can't be deleted.", js::string(space.at("name")));
    }
    let panels: Vec<Value> = state.docs(Docs::Panels).iter().filter(|panel| panel.text("spaceId") == Some(id)).cloned().collect();
    let frames = rules.ws.upgrade().and_then(|ws| ws.services.get::<Frames>());
    if let Some(frames) = frames {
        for panel in &panels {
            frames.remove_owner(state, &format!("panel:{}", js::string(panel.at("id"))), &[]);
        }
    }
    state.docs_mut(Docs::Panels).retain(|panel| panel.text("spaceId") != Some(id));
    let removed_goals: Vec<String> = board_of(state)
        .iter()
        .filter(|card| card.text("spaceId") == Some(id) && card.text("kind") == Some("goal"))
        .filter_map(|card| card.text("id").map(str::to_owned))
        .collect();
    board_mut(state).retain(|card| card.text("spaceId") != Some(id));
    if let Some(ws) = rules.ws.upgrade() {
        crate::board::cleanup_goal_ids(ws.dir(), &removed_goals)?;
        rules.hooks.clear_space_tool_scopes(state, id);
    }
    state.docs_mut(Docs::Spaces).retain(|item| item.text("id") != Some(id));
    state.change_chats(|chat| chat.space_id.as_deref() == Some(id), |chat| chat.space_id = None);
    Ok(panels.iter().filter_map(|panel| panel.text("refreshChatId").map(str::to_owned)).collect())
}

/// Deletes chats after the state was let go. A chat that is gone already is no reason to stop.
fn delete_chats(hooks: &Arc<dyn Hooks>, ws: &Arc<Workspace>, chats: Vec<String>) {
    if chats.is_empty() {
        return;
    }
    let (hooks, ws) = (hooks.clone(), ws.clone());
    let work = async move {
        for chat in chats {
            let _ = hooks.delete_chat(&ws, &chat).await;
        }
    };
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(work);
    }
}
