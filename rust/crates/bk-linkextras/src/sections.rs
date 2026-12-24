//! Sections on the Chats screen ("chat-sections-v1"). Follows `chat-sections.mjs` and, for the
//! window's snapshot, `desktop/desktop/chat-sections-ipc.mjs`.
//!
//! A section is a person's own way to group their chats: nobody else sees it, and it changes
//! nothing about a chat. So it is kept where each person's other marks on chats are, in the team
//! (`team.views[person].chatSections`), for the owner as for a member, and never reaches the app.
//!
//! Every method takes the person first: "owner", or a member's id.

use std::sync::Arc;

use bk_base::{Json, Map, Result, Value, js};
use bk_core::{Workspace, people::chat_card};
use bk_methods::access::failure;
use bk_state::{Chat, Message, Rows};
use bk_team::{
    silent_reply::is_silent_message,
    views::{CHAT_SECTION_LIMITS, chat_sections_of, in_chat},
};
use parking_lot::Mutex;

use crate::{
    Link,
    util::{has_control, lower, object, random_id},
};

const GONE: &str = "This section no longer exists.";

/// A section's rule for the chats it takes in by itself.
fn filter_values(values: Option<&Value>, label: &str, max_count: usize, max_length: usize, ignore_case: bool) -> Result<Vec<String>> {
    let Some(values) = values else { return Ok(Vec::new()) };
    let items = match values.as_array() {
        Some(items) if items.len() <= max_count => items,
        _ => return Err(failure(&format!("Choose up to {max_count} {label}."))),
    };
    let mut unique: Vec<(String, String)> = Vec::new();
    for value in items {
        let text = value.as_str().map(js::trim).unwrap_or_default();
        if text.is_empty() || js::len(text) > max_length || has_control(text) {
            return Err(failure(&format!("Invalid section {label}.")));
        }
        let key = if ignore_case { lower(text) } else { text.to_owned() };
        if !unique.iter().any(|(held, _)| *held == key) {
            unique.push((key, text.to_owned()));
        }
    }
    Ok(unique.into_iter().map(|(_, text)| text).collect())
}

/// What `filters` of a call come to: `{ keywords?, botIds? }`, or nothing when no rule is left.
/// `None` is a filters argument that was left out.
pub fn clean_filters(input: Option<&Value>) -> Result<Option<Value>> {
    let empty = Value::Object(Map::new());
    let input = input.unwrap_or(&empty);
    if !input.is_object() {
        return Err(failure("Invalid section filters."));
    }
    let keywords = filter_values(input.get("keywords"), "keywords", 40, 160, true)?;
    let bot_ids = filter_values(input.get("botIds"), "agents", 200, 256, false)?;
    if keywords.is_empty() && bot_ids.is_empty() {
        return Ok(None);
    }
    let mut out = Map::new();
    if !keywords.is_empty() {
        out.insert("keywords".into(), keywords.into());
    }
    if !bot_ids.is_empty() {
        out.insert("botIds".into(), bot_ids.into());
    }
    Ok(Some(Value::Object(out)))
}

/// A chat the way the rules of sections read it, with what is needed to match it.
pub struct Candidate {
    pub card: Value,
    pub id: String,
    pub title: String,
    pub bot_id: String,
    pub bot_ids: Vec<String>,
    /// Shares its rows with the chat: reading them takes nothing from the state.
    pub messages: Rows<Message>,
}

impl Candidate {
    pub fn of(chat: &Chat) -> Self {
        Self {
            card: chat_card(chat),
            id: chat.id.clone(),
            title: chat.title.clone().unwrap_or_default(),
            bot_id: chat.bot_id.clone(),
            bot_ids: chat.bot_ids.clone().unwrap_or_default(),
            messages: chat.messages.clone(),
        }
    }
}

/// The text of a message that a keyword may find: what a person said, and what a bot said that
/// wasn't kept silent.
fn visible_text(message: &Message) -> &str {
    let silent = message.role == "assistant" && is_silent_message(&bk_base::json!({"role": message.role, "text": message.text}));
    if message.role == "user" || (message.role == "assistant" && !silent) { message.words() } else { "" }
}

/// One person's rule for taking chats in.
struct Rule {
    person: String,
    id: String,
    bot_ids: Vec<String>,
    terms: Vec<String>,
}

/// Sections of every person, kept in the team.
pub struct Sections {
    ws: Arc<Workspace>,
    link: Arc<dyn Link>,
    /// Held from reading a person's sections to keeping them, so that two devices at once lose nothing.
    changing: Mutex<()>,
}

impl Sections {
    pub fn new(ws: &Arc<Workspace>, link: Arc<dyn Link>) -> Self {
        Self { ws: ws.clone(), link, changing: Mutex::new(()) }
    }

    fn team(&self) -> Arc<Value> {
        self.link.team(&self.ws)
    }

    /// A person's sections in their order, and which of their chats is in which: `{ list, of }`.
    pub fn held(&self, person: &str) -> (Vec<Value>, Map) {
        chat_sections_of(&self.team(), person)
    }

    /// The same as the JSON the window and the apps read.
    pub fn view(&self, person: &str) -> Value {
        let (list, of) = self.held(person);
        object([("list", Value::Array(list)), ("of", Value::Object(of))])
    }

    fn save(&self, person: &str, held: Value) -> Result<()> {
        self.link.change_view(&self.ws, person, &mut |view| {
            view.insert("chatSections".into(), held.clone());
        })
    }

    /// A name as it is kept, or a failure that says what a name may be. Another section of the
    /// person may not have it already.
    fn name(list: &[Value], value: Option<&Value>, except: Option<&str>) -> Result<String> {
        let name = value.and_then(Value::as_str).map(js::trim).unwrap_or_default();
        if name.is_empty() || js::len(name) > CHAT_SECTION_LIMITS.1 || has_control(name) {
            return Err(failure(&format!("Give the section a name of up to {} characters.", CHAT_SECTION_LIMITS.1)));
        }
        let taken =
            list.iter().any(|section| Some(section.text("id").unwrap_or_default()) != except && lower(section.text("name").unwrap_or_default()) == lower(name));
        if taken {
            return Err(failure("You already have a section with that name."));
        }
        Ok(name.to_owned())
    }

    /// A new section at the end of the person's list. Answers its id.
    pub fn add(&self, person: &str, name: Option<&Value>, filters: Option<&Value>, chat_id: Option<&Value>) -> Result<Value> {
        let _changing = self.changing.lock();
        let (list, of) = self.held(person);
        if list.len() >= CHAT_SECTION_LIMITS.0 {
            return Err(failure(&format!("You have {} sections. Delete one first.", CHAT_SECTION_LIMITS.0)));
        }
        let id = format!("cs_{}", random_id::<8>());
        let name = Self::name(&list, name, None)?;
        let filters = clean_filters(filters)?;
        let mut section = Map::new();
        section.insert("id".into(), id.clone().into());
        section.insert("name".into(), name.into());
        if let Some(filters) = filters {
            section.insert("filters".into(), filters);
        }
        let mut of = of;
        if let Some(chat_id) = chat_id.filter(|value| !value.is_null()) {
            self.check_chat(person, chat_id)?;
            of.insert(chat_id.as_str().unwrap_or_default().to_owned(), id.clone().into());
        }
        let mut list = list;
        list.push(Value::Object(section));
        self.save(person, object([("list", Value::Array(list)), ("of", Value::Object(of))]))?;
        Ok(id.into())
    }

    /// Renames a section and, when `filters` is given, replaces its rule.
    pub fn rename(&self, person: &str, id: Option<&Value>, name: Option<&Value>, filters: Option<&Value>) -> Result<Value> {
        let _changing = self.changing.lock();
        let (list, of) = self.held(person);
        let id = id.and_then(Value::as_str);
        if !list.iter().any(|section| section.text("id") == id && id.is_some()) {
            return Err(failure(GONE));
        }
        let name = Self::name(&list, name, id)?;
        let mut next = Vec::with_capacity(list.len());
        for section in list {
            if section.text("id") != id {
                next.push(section);
                continue;
            }
            let mut section = section.as_object().cloned().unwrap_or_default();
            section.insert("name".into(), name.clone().into());
            if filters.is_some() {
                match clean_filters(filters)? {
                    Some(filters) => {
                        section.insert("filters".into(), filters);
                    }
                    None => {
                        section.shift_remove("filters");
                    }
                }
            }
            next.push(Value::Object(section));
        }
        self.save(person, object([("list", Value::Array(next)), ("of", Value::Object(of))]))?;
        Ok(Value::Null)
    }

    /// The section goes. Its chats stay in the person's list, in no section.
    pub fn remove(&self, person: &str, id: Option<&Value>) -> Result<Value> {
        let _changing = self.changing.lock();
        let (list, of) = self.held(person);
        let id = id.and_then(Value::as_str);
        if !list.iter().any(|section| section.text("id") == id && id.is_some()) {
            return Ok(Value::Null);
        }
        let list: Vec<Value> = list.into_iter().filter(|section| section.text("id") != id).collect();
        let of: Map = of.into_iter().filter(|(_, section)| section.as_str() != id).collect();
        self.save(person, object([("list", Value::Array(list)), ("of", Value::Object(of))]))?;
        Ok(Value::Null)
    }

    /// The person's order. Ids they do not have are dropped, and sections not named keep their place
    /// after the named ones.
    pub fn order(&self, person: &str, ids: Option<&Value>) -> Result<Value> {
        let _changing = self.changing.lock();
        let (list, of) = self.held(person);
        let mut named: Vec<Value> = Vec::new();
        let mut seen: Vec<&str> = Vec::new();
        for id in ids.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if seen.contains(&id) {
                continue;
            }
            seen.push(id);
            if let Some(section) = list.iter().find(|section| section.text("id") == Some(id)) {
                named.push(section.clone());
            }
        }
        let rest: Vec<Value> = list.iter().filter(|section| !named.contains(section)).cloned().collect();
        named.extend(rest);
        self.save(person, object([("list", Value::Array(named)), ("of", Value::Object(of))]))?;
        Ok(Value::Null)
    }

    fn check_chat(&self, person: &str, chat_id: &Value) -> Result<()> {
        let team = self.team();
        let found = chat_id.as_str().and_then(|id| self.ws.read().chat(id).map(chat_card));
        match found {
            Some(card) if in_chat(&team, &card, person) => Ok(()),
            _ => Err(failure("This chat no longer exists.")),
        }
    }

    /// Puts one of the person's chats in a section, or in none (`null`).
    pub fn set(&self, person: &str, chat_id: Option<&Value>, section_id: Option<&Value>) -> Result<Value> {
        let _changing = self.changing.lock();
        let (list, mut of) = self.held(person);
        self.check_chat(person, chat_id.unwrap_or(&Value::Null))?;
        let chat_id = chat_id.and_then(Value::as_str).unwrap_or_default();
        of.shift_remove(chat_id);
        if let Some(section_id) = section_id.filter(|value| !value.is_null()) {
            if !list.iter().any(|section| section.at("id") == section_id) {
                return Err(failure(GONE));
            }
            of.insert(chat_id.to_owned(), section_id.clone());
        }
        self.save(person, object([("list", Value::Array(list)), ("of", Value::Object(of))]))?;
        Ok(Value::Null)
    }

    /// The rules of every person that take chats in by themselves, from the team as it is kept.
    fn rules(team: &Value) -> Vec<Rule> {
        let mut rules = Vec::new();
        for (person, view) in team.at("views").as_object().into_iter().flatten() {
            let Some(list) = view.at("chatSections").at("list").as_array() else { continue };
            for section in list {
                let filters = section.at("filters");
                let keywords: Vec<String> = filters.texts("keywords").into_iter().map(str::to_owned).collect();
                let bot_ids: Vec<String> = filters.texts("botIds").into_iter().map(str::to_owned).collect();
                if keywords.is_empty() && bot_ids.is_empty() {
                    continue;
                }
                let terms = keywords.iter().map(|word| lower(word)).collect();
                rules.push(Rule { person: person.clone(), id: section.text("id").unwrap_or_default().to_owned(), bot_ids, terms });
            }
        }
        rules
    }

    /// Whether any person's sections take chats in by themselves. Without that nothing is matched, and
    /// no chat has to be read.
    pub fn take_chats_in(team: &Value) -> bool {
        let filled = |filters: &Value, key: &str| filters.at(key).as_array().is_some_and(|list| !list.is_empty());
        let rule = |section: &Value| filled(section.at("filters"), "keywords") || filled(section.at("filters"), "botIds");
        team.at("views").as_object().into_iter().flatten().any(|(_, view)| view.at("chatSections").list("list").iter().any(rule))
    }

    /// Automatic matches for each person's rules: person → chat id → section ids. Only the matching
    /// ids are sent to a phone.
    pub fn matches(&self, chats: &[Candidate]) -> Map {
        let team = self.team();
        let rules = Self::rules(&team);
        let mut people = Map::new();
        if rules.is_empty() {
            return people;
        }
        for chat in chats {
            let title = lower(&chat.title);
            for rule in &rules {
                if rule.person != "owner" && !in_chat(&team, &chat.card, &rule.person) {
                    continue;
                }
                if !rule.bot_ids.is_empty() && !rule.bot_ids.iter().any(|bot| *bot == chat.bot_id || chat.bot_ids.contains(bot)) {
                    continue;
                }
                if !rule.terms.is_empty() && !rule.terms.iter().any(|term| title.contains(term.as_str())) {
                    // Newest first: a keyword is likelier in what was said lately, and the search ends at the first hit.
                    let found = chat.messages.iter().rev().any(|message| {
                        let text = lower(visible_text(message));
                        rule.terms.iter().any(|term| text.contains(term.as_str()))
                    });
                    if !found {
                        continue;
                    }
                }
                let by_chat = people.entry(rule.person.clone()).or_insert_with(|| Value::Object(Map::new()));
                let Some(by_chat) = by_chat.as_object_mut() else { continue };
                let sections = by_chat.entry(chat.id.clone()).or_insert_with(|| Value::Array(Vec::new()));
                if let Some(sections) = sections.as_array_mut() {
                    sections.push(rule.id.clone().into());
                }
            }
        }
        people
    }

    /// The candidates of every chat the workspace holds now.
    pub fn candidates(&self) -> Vec<Candidate> {
        self.ws.read().chats().iter().map(Candidate::of).collect()
    }

    /// The window's snapshot with the owner's chat sections: the list in their order, and each chat
    /// with the section it is in (left out for a chat in none).
    pub fn with_owner_sections(&self, state: Value) -> Value {
        let candidates = self.candidates();
        self.with_owner_sections_for(state, &candidates)
    }

    /// The owner's sections in their order, as the window lists them (`chatSections` of its snapshot).
    pub fn owner_list(&self) -> Value {
        self.with_owner_sections_for(Value::Object(Map::new()), &[]).at("chatSections").clone()
    }

    /// [`with_owner_sections`](Self::with_owner_sections) for a caller that holds the state already and
    /// gives the candidates of its chats ([`Candidate::of`]), so the state is not asked for again.
    pub fn with_owner_sections_for(&self, mut state: Value, candidates: &[Candidate]) -> Value {
        let (list, of) = self.held("owner");
        let list: Vec<Value> = list
            .iter()
            .map(|section| {
                let mut out = Map::new();
                out.insert("id".into(), section.at("id").clone());
                out.insert("name".into(), section.at("name").clone());
                if section.truthy("filters") {
                    out.insert("filters".into(), section.at("filters").clone());
                }
                Value::Object(out)
            })
            .collect();
        let matched = self.matches(candidates);
        let matched = matched.get("owner").cloned().unwrap_or_else(|| Value::Object(Map::new()));
        let chats: Vec<Value> = state
            .at("chats")
            .as_array()
            .map(|chats| {
                chats
                    .iter()
                    .map(|chat| {
                        let id = chat.text("id").unwrap_or_default();
                        let filed = of.contains_key(id);
                        let matches = matched.at(id).as_array().filter(|matches| !matches.is_empty());
                        if !chat.has("sectionId") && !chat.has("matchedSectionIds") && !filed && matches.is_none() {
                            return chat.clone();
                        }
                        let mut rest = chat.as_object().cloned().unwrap_or_default();
                        rest.shift_remove("sectionId");
                        rest.shift_remove("matchedSectionIds");
                        if filed {
                            rest.insert("sectionId".into(), of[id].clone());
                        }
                        if let Some(matches) = matches {
                            rest.insert("matchedSectionIds".into(), Value::Array(matches.clone()));
                        }
                        Value::Object(rest)
                    })
                    .collect()
            })
            .unwrap_or_default();
        if let Some(object) = state.as_object_mut() {
            object.insert("chatSections".into(), Value::Array(list));
            object.insert("chats".into(), Value::Array(chats));
        }
        state
    }
}
