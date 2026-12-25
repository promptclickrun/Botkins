//! Feed, Ideas and Goals: what bots post to Today, and how the person answers. Follows `desktop/desktop/board.mjs`
//! (the tools are in [`crate::tools`]).
//!
//! A card is a record under `board` in the state, newest first. A goal also has a folder of files
//! ([`crate::goal_workspaces`]). Everything here is called while the state is held, by whoever has it.

use std::{collections::HashSet, path::Path, sync::atomic::Ordering};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, now_ms, refuse, time, uuid};
use bk_core::{Workspace, rules};
use bk_memory::{
    guard::{self, SourceRules},
    live::Live,
};
use bk_routines::cadence::text_field;
use bk_state::{Docs, State};

use crate::{
    goal_workspaces as goals,
    hooks::IDEA_DEFAULT_TTL_MS,
    spaces::{OWNER, Spaces, board_mut, board_of, for_cards, maker_of, touch},
};

/// The kinds of card.
pub const BOARD_KINDS: [&str; 3] = ["feed", "idea", "goal"];
/// What a goal is about.
pub const GOAL_CATEGORIES: [&str; 7] = ["health", "relationships", "finance", "career", "interests", "productivity", "other"];
/// Why a person votes a card down.
pub const DOWN_REASONS: [&str; 4] = ["Not relevant", "Too frequent", "Already knew", "Wrong timing"];
/// Open cards per bot and kind in one space; the oldest open card is cleared past this.
const OPEN_LIMIT: usize = 60;
const PRECISE: &str = "Precise location (coordinates, street/home addresses, or live location) is not allowed on Feed, Idea, or Goal cards.";
const NO_ITEM: &str = "This item no longer exists.";

/// The person a value stands for: the owner for anything that is not a name or a member.
pub fn person_of(person: &Value) -> String {
    match person {
        Value::String(text) if !js::trim(text).is_empty() => js::trim(text).to_owned(),
        Value::Object(fields) if json::truthy(person.at("memberId")) => {
            let id = js::string(fields.get("memberId").unwrap_or(&Value::Null));
            if js::trim(&id).is_empty() { OWNER.to_owned() } else { js::trim(&id).to_owned() }
        }
        _ => OWNER.to_owned(),
    }
}

fn optional_text(value: &Value, max: usize, name: &str) -> Result<String> {
    match value {
        Value::Null => Ok(String::new()),
        Value::String(text) if text.is_empty() => Ok(String::new()),
        Value::String(text) if js::len(text) <= max => Ok(js::trim(text).to_owned()),
        _ => Err(Error::new(format!("Invalid {name}"))),
    }
}

fn optional_timestamp(value: &Value, name: &str) -> Result<Option<f64>> {
    let stamp = match value {
        Value::Null => return Ok(None),
        Value::String(text) if text.is_empty() => return Ok(None),
        Value::Number(_) => js::to_number(value),
        Value::String(text) => {
            let trimmed = js::trim(text);
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            } else {
                time::parse(trimmed).map_or(f64::NAN, |ms| ms as f64)
            }
        }
        _ => refuse!("Invalid {name}"),
    };
    if !stamp.is_finite() || stamp <= 0.0 || stamp.abs() > 8.64e15 {
        refuse!("Invalid {name}");
    }
    Ok(Some(stamp.floor()))
}

/// `decodeURIComponent` of a text with its plus signs as spaces, or the text itself when that fails.
fn safe_decode_uri(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let spaced = text.replace('+', " ");
    let bytes = spaced.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let digits = spaced.get(at + 1..at + 3).and_then(|pair| u8::from_str_radix(pair, 16).ok());
            let Some(byte) = digits else { return text.to_owned() };
            out.push(byte);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_owned())
}

fn links(value: &Value) -> Result<Vec<Value>> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(list) = value.as_array().filter(|list| list.len() <= 5) else { refuse!("Use up to five links.") };
    let mut out = Vec::new();
    for link in list {
        let raw = text_field(link.at("url"), 2000, "link")?;
        let Ok(url) = url::Url::parse(&raw) else { refuse!("Invalid URL") };
        if !matches!(url.scheme(), "http" | "https") {
            refuse!("Links must use http or https.");
        }
        let given = optional_text(link.at("title"), 200, "link title")?;
        let title = if given.is_empty() { url.host_str().unwrap_or_default().to_owned() } else { given };
        let href = url.as_str().to_owned();
        let search = url.query().filter(|query| !query.is_empty()).map(|query| format!("?{query}")).unwrap_or_default();
        let hash = url.fragment().filter(|fragment| !fragment.is_empty()).map(|fragment| format!("#{fragment}")).unwrap_or_default();
        let path = format!("{}{hash}", url.path());
        if [title.as_str(), href.as_str(), &safe_decode_uri(&href), &safe_decode_uri(&search), &safe_decode_uri(&path)]
            .iter()
            .any(|text| guard::is_precise_location_text(text))
        {
            refuse!("Precise location (coordinates, street/home addresses, or live location) is not allowed in card links.");
        }
        out.push(json!({"url": href, "title": title}));
    }
    Ok(out)
}

fn category(kind: &str, value: &Value) -> Result<Option<String>> {
    if kind != "goal" {
        return Ok(None);
    }
    if value.is_null() {
        return Ok(Some("other".to_owned()));
    }
    match value.as_str().filter(|text| GOAL_CATEGORIES.contains(text)) {
        Some(text) => Ok(Some(text.to_owned())),
        None => Err(Error::new(format!("Use one of these goal categories: {}", GOAL_CATEGORIES.join(", ")))),
    }
}

fn linked_routine_ids(value: &Value) -> Result<Vec<String>> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(list) = value.as_array().filter(|list| list.len() <= 24) else { refuse!("Use up to 24 linked routines.") };
    let mut out: Vec<String> = Vec::new();
    for raw in list {
        let id = text_field(raw, 120, "linkedRoutineId")?;
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

/// The next local midnight after `now`, for Not today.
pub fn next_midnight(now: i64) -> i64 {
    let here = time::in_zone(now, None);
    let start = here.date().tomorrow().ok().and_then(|day| day.to_zoned(here.time_zone().clone()).ok());
    start.map_or(now + 24 * 60 * 60 * 1000, |start| start.timestamp().as_millisecond())
}

/// Whether an item shows on Today: open, and not put away for today.
pub fn is_showing(item: &Value, now: i64) -> bool {
    item.text("status") == Some("open") && js::to_number(item.at("snoozedUntil")).partial_cmp(&(now as f64)) != Some(std::cmp::Ordering::Greater)
}

fn stamp(value: f64) -> Value {
    json::number(value)
}

/// What the caller says of a post besides the card: who it is for, and the addresses its run fetched.
#[derive(Default, Clone)]
pub struct PostOpts {
    /// The person the card is for; the maker of its space otherwise.
    pub person: Option<String>,
    /// Whether that person is a member; whether they are not the owner otherwise.
    pub is_member: Option<bool>,
    /// The web addresses the run fetched, which a source may keep.
    pub fetched_urls: HashSet<String>,
    /// When several people are in the turn, a source may only name a chat that all of them can read.
    pub all_in_chat: Option<Vec<String>>,
}

impl PostOpts {
    /// From the `extra` that a routine's delivery hands over: `{fetchedUrls, person, isMember}`.
    pub fn from_extra(extra: &Value) -> Self {
        Self {
            person: extra.filled("person").map(str::to_owned),
            is_member: extra.flag("isMember"),
            fetched_urls: extra.list("fetchedUrls").iter().filter_map(|url| url.as_str().map(str::to_owned)).collect(),
            all_in_chat: None,
        }
    }
}

/// An item of the board by its id.
pub fn item(state: &State, id: &str) -> Result<Value> {
    board_of(state).iter().find(|item| item.text("id") == Some(id)).cloned().ok_or_else(|| Error::new(NO_ITEM))
}

/// Puts an item back in the board by its id, when it is still there.
fn keep(state: &mut State, item: &Value) {
    if let Some(held) = board_mut(state).iter_mut().find(|held| held.at("id") == item.at("id")) {
        *held = item.clone();
    }
}

/// Enriches board items for snapshots without changing the board or making folders: a goal shows its latest letter and the
/// number of its subgoals.
pub fn snapshot_items(dir: &Path, items: &[Value]) -> Vec<Value> {
    let mut counts: Vec<(String, usize)> = Vec::new();
    for item in items {
        if item.text("kind") == Some("goal") && truthy(item.at("parentGoalId")) {
            let parent = js::string(item.at("parentGoalId"));
            match counts.iter_mut().find(|(id, _)| *id == parent) {
                Some((_, count)) => *count += 1,
                None => counts.push((parent, 1)),
            }
        }
    }
    items
        .iter()
        .map(|item| {
            if item.text("kind") != Some("goal") {
                return item.clone();
            }
            let id = item.text("id").unwrap_or_default();
            let brief = if goals::goal_folder_exists(dir, id) { goals::get_goal_letter_summary(dir, id, None).ok().flatten() } else { None };
            let count = counts.iter().find(|(parent, _)| parent == id).map_or(0, |(_, count)| *count);
            if brief.is_none() && count == 0 {
                return item.clone();
            }
            let mut out = item.clone();
            if let Some(brief) = brief {
                out.put("latestBrief", brief);
            }
            if count > 0 {
                out.put("subgoalCount", count);
            }
            out
        })
        .collect()
}

/// Takes the folders of goals away.
pub fn cleanup_goal_ids(dir: &Path, ids: &[String]) -> Result<()> {
    for id in ids {
        goals::delete_goal_workspace(dir, id)?;
        goals::delete_goal_letter_read_state(dir, id)?;
    }
    Ok(())
}

/// Checks that a goal can be a parent: a top-level goal in the same space.
fn validate_parent_goal(state: &State, parent: &Value, space_id: &str, own: Option<&str>) -> Result<Value> {
    let id = text_field(parent, 120, "parentGoalId")?;
    if own == Some(id.as_str()) {
        refuse!("A goal cannot be its own parent.");
    }
    let found = board_of(state).iter().find(|item| item.text("id") == Some(id.as_str()));
    let Some(found) = found.filter(|item| item.text("kind") == Some("goal")) else { refuse!("Parent goal not found.") };
    if found.text("spaceId") != Some(space_id) {
        refuse!("Subgoals must belong to the same space as their parent goal.");
    }
    if truthy(found.at("parentGoalId")) {
        refuse!("Goals can only nest one level deep. Choose a top-level goal as the parent.");
    }
    Ok(found.clone())
}

fn space_person(state: &State, space_id: &str) -> String {
    state.doc(Docs::Spaces, space_id).map_or_else(|| OWNER.to_owned(), |space| person_of(space.at("createdBy")))
}

fn clean_provenance(ws: &Workspace, state: &State, raw: &Value, space_id: &str, opts: &PostOpts) -> Option<Value> {
    let person = opts.person.clone().unwrap_or_else(|| space_person(state, space_id));
    let is_member = opts.is_member.unwrap_or(person != OWNER);
    let people = ws.people(state);
    let can_access = |chat: &str| match &opts.all_in_chat {
        Some(all) => all.iter().all(|each| people.in_chat(chat, each)),
        None => people.in_chat(chat, &person),
    };
    guard::sanitize_provenance(
        raw,
        &SourceRules { fetched_urls: opts.fetched_urls.clone(), is_member, can_access_chat: Some(&can_access), secrets: Vec::new() },
    )
}

/// What a person's Feed Brief says: `{text, updatedAt}`.
pub fn get_feed_brief(state: &State, person: &str) -> Value {
    let entry = state.key("feedBriefs").at(person);
    let text = entry.text("text").unwrap_or_default();
    let updated = entry.number("updatedAt").filter(|at| at.is_finite()).map_or(Value::Null, stamp);
    json!({"text": text, "updatedAt": updated})
}

impl Spaces {
    /// A person's Feed Brief; the revision counts the changes of all.
    pub fn feed_brief_revision(&self) -> u64 {
        self.feed_revision.load(Ordering::Relaxed)
    }

    /// Sets one person's plain-text Feed Brief. Text that changed queues one background Feed check without rewriting cards; the same text
    /// queues nothing.
    pub fn set_feed_brief(&self, ws: &std::sync::Arc<Workspace>, state: &mut State, text: &Value, person: &str) -> Result<Value> {
        let Some(text) = text.as_str() else { refuse!("Feed Brief must be plain text.") };
        let who = person_of(&Value::from(person));
        let prev = get_feed_brief(state, &who);
        let next = guard::sanitize_feed_brief_text(text, &[]);
        if prev.text("text") == Some(next.as_str()) {
            return Ok(
                json!({"text": prev.at("text"), "updatedAt": prev.at("updatedAt"), "changed": false, "queued": false, "message": "Feed Brief is unchanged."}),
            );
        }
        let now = now_ms();
        let briefs = state.key_mut("feedBriefs");
        if !briefs.is_object() {
            *briefs = json!({});
        }
        briefs.put(&who, json!({"text": next, "updatedAt": now}));
        self.feed_revision.fetch_add(1, Ordering::Relaxed);
        let queued = self.hooks.queue_brief_check(ws, state, &who);
        let message = if queued {
            "Feed Brief saved. A background check is queued."
        } else {
            "Feed Brief saved. No active Feed bot is available to queue a fresh post right now."
        };
        Ok(json!({"text": next, "updatedAt": now, "changed": true, "queued": queued, "message": message}))
    }

    /// A card a bot posts, for a person's Feed, Ideas or Goals (`spaceId`; the owner's when left out). Answers the card as it is kept.
    pub fn post(&self, ws: &Workspace, state: &mut State, bot_id: &str, card: &Value, space_id: Option<&str>, opts: &PostOpts) -> Result<Value> {
        rules::bot(state, bot_id)?;
        let Some(kind) = card.text("kind").filter(|kind| BOARD_KINDS.contains(kind)) else { refuse!("Use feed, idea or goal.") };
        let now = now_ms();
        let space_id = match space_id {
            Some(id) => id.to_owned(),
            None => for_cards(state, &self.rules_team(), OWNER, kind)?.text("id").unwrap_or_default().to_owned(),
        };
        if state.doc(Docs::Spaces, &space_id).is_some_and(|space| truthy(space.at("standalone"))) {
            refuse!("A Space holds one app. Use a board for this item.");
        }
        let deadline = optional_timestamp(card.at("deadlineAt"), "deadlineAt")?;
        let expires =
            if kind == "idea" { Some(optional_timestamp(card.at("expiresAt"), "expiresAt")?.unwrap_or((now + IDEA_DEFAULT_TTL_MS) as f64)) } else { None };
        let linked_task = if kind == "idea" { optional_text(card.at("linkedTaskId"), 120, "linkedTaskId")? } else { String::new() };
        let linked_event = if kind == "idea" { optional_timestamp(card.at("linkedEventAt"), "linkedEventAt")? } else { None };
        let provenance = if (kind == "feed" || kind == "idea") && !card.at("provenance").is_null() {
            clean_provenance(ws, state, card.at("provenance"), &space_id, opts)
        } else {
            None
        };
        let mut parent = None;
        let given_parent = card.at("parentGoalId");
        if !given_parent.is_null() && given_parent.as_str() != Some("") {
            if kind != "goal" {
                refuse!("Only goals can have a parentGoalId.");
            }
            parent = Some(validate_parent_goal(state, given_parent, &space_id, None)?);
        }
        let routines = if kind == "goal" && card.has("linkedRoutineIds") { linked_routine_ids(card.at("linkedRoutineIds"))? } else { Vec::new() };
        let resolved = if kind == "goal" {
            let given = if card.at("category").is_null() { parent.as_ref().map_or(&Value::Null, |parent| parent.at("category")) } else { card.at("category") };
            category(kind, given)?
        } else {
            None
        };
        let title = text_field(card.at("title"), 120, "title")?;
        let body = optional_text(card.at("body"), 4000, "body")?;
        if guard::is_precise_location_text(&title) || guard::is_precise_location_text(&body) {
            refuse!("{PRECISE}");
        }
        let mut item =
            json!({"id": uuid(), "botId": bot_id, "kind": kind, "spaceId": space_id, "title": title, "body": body, "links": links(card.at("links"))?});
        if kind == "goal" {
            item.set("category", resolved);
        }
        if let Some(parent) = &parent {
            item.put("parentGoalId", parent.at("id").clone());
        }
        if !routines.is_empty() {
            item.put("linkedRoutineIds", routines);
        }
        // The routine that posted it, shown beside the bot's name.
        if truthy(card.at("source")) {
            item.put("source", text_field(card.at("source"), 80, "source")?);
        }
        if let Some(deadline) = deadline {
            item.put("deadlineAt", stamp(deadline));
        }
        if let Some(expires) = expires {
            item.put("expiresAt", stamp(expires));
        }
        if !linked_task.is_empty() {
            item.put("linkedTaskId", linked_task);
        }
        if let Some(event) = linked_event {
            item.put("linkedEventAt", stamp(event));
        }
        if let Some(provenance) = provenance {
            item.put("provenance", provenance);
        }
        item.put("status", "open");
        item.put("read", false);
        item.put("createdAt", now);
        item.put("updatedAt", now);
        let items = board_mut(state);
        items.insert(0, item.clone());
        // Old open items roll off within one space: what a bot posts for one person never clears another person's.
        let open: Vec<usize> = (0..items.len())
            .filter(|at| {
                let held = &items[*at];
                held.text("botId") == Some(bot_id)
                    && held.text("kind") == Some(kind)
                    && held.text("spaceId") == Some(space_id.as_str())
                    && held.text("status") == Some("open")
            })
            .collect();
        for at in open.into_iter().skip(OPEN_LIMIT) {
            items[at].put("status", "cleared");
            items[at].put("updatedAt", now);
        }
        // Finished items are history; keep the newest 300 per bot.
        let finished: Vec<usize> =
            (0..items.len()).filter(|at| items[*at].text("botId") == Some(bot_id) && items[*at].text("status") != Some("open")).collect();
        if finished.len() > 300 {
            let drop: HashSet<usize> = finished.into_iter().skip(300).collect();
            let mut at = 0;
            items.retain(|_| {
                at += 1;
                !drop.contains(&(at - 1))
            });
        }
        touch(state, &space_id, now);
        Ok(item)
    }

    /// A bot's own items with the person's answers, so it can learn what helps. `space_ids`, when given, are the spaces it may look in.
    pub fn list_cards(&self, state: &State, bot_id: &str, kind: Option<&str>, space_ids: Option<&HashSet<String>>) -> Vec<Value> {
        board_of(state)
            .iter()
            .filter(|item| {
                item.text("botId") == Some(bot_id)
                    && kind.is_none_or(|kind| kind.is_empty() || item.text("kind") == Some(kind))
                    && space_ids.is_none_or(|ids| item.text("spaceId").is_some_and(|id| ids.contains(id)))
            })
            .take(80)
            .map(|item| {
                let mut out = Map::new();
                for key in ["id", "kind", "title", "status", "answer", "rating", "reason", "category", "read"] {
                    if let Some(value) = item.get(key) {
                        out.insert(key.to_owned(), value.clone());
                    }
                }
                for key in ["deadlineAt", "expiresAt"] {
                    if let Some(value) = item.get(key) {
                        out.insert(key.to_owned(), value.clone());
                    }
                }
                if truthy(item.at("parentGoalId")) {
                    out.insert("parentGoalId".into(), item.at("parentGoalId").clone());
                }
                if !item.list("linkedRoutineIds").is_empty() {
                    out.insert("linkedRoutineIds".into(), item.at("linkedRoutineIds").clone());
                }
                for key in ["progressCount", "lastProgressAt"] {
                    if item.number(key).is_some_and(f64::is_finite) {
                        out.insert(key.to_owned(), item.at(key).clone());
                    }
                }
                let created = item.number("createdAt").unwrap_or(0.0);
                out.insert("posted".into(), time::iso(created as i64).into());
                Value::Object(out)
            })
            .collect()
    }

    /// A bot's edits to its own item: wording, links, category, deadline, provenance or status. Answers `{id, title, status}`.
    pub fn update_card(&self, ws: &Workspace, state: &mut State, bot_id: &str, id: &str, patch: &Value, opts: &PostOpts) -> Result<Value> {
        let mut item = item(state, id)?;
        if item.text("botId") != Some(bot_id) {
            refuse!("You can only change your own items.");
        }
        // An item that is refused half way keeps what was changed before, as the JavaScript's does.
        let done = self.apply_patch(ws, state, &mut item, patch, opts);
        keep(state, &item);
        done?;
        let now = now_ms();
        item.put("updatedAt", now);
        // The bot's change is the newest: news to everyone.
        item.drop_field("by");
        keep(state, &item);
        touch(state, item.text("spaceId").unwrap_or_default(), now);
        Ok(json!({"id": item.at("id"), "title": item.at("title"), "status": item.at("status")}))
    }

    fn apply_patch(&self, ws: &Workspace, state: &State, item: &mut Value, patch: &Value, opts: &PostOpts) -> Result<()> {
        let kind = item.text("kind").unwrap_or_default().to_owned();
        if let Some(title) = patch.get("title") {
            let next = text_field(title, 120, "title")?;
            if guard::is_precise_location_text(&next) {
                refuse!("{PRECISE}");
            }
            item.put("title", next);
        }
        if let Some(body) = patch.get("body") {
            let next = optional_text(body, 4000, "body")?;
            if guard::is_precise_location_text(&next) {
                refuse!("{PRECISE}");
            }
            item.put("body", next);
        }
        if let Some(raw) = patch.get("links") {
            item.put("links", links(raw)?);
        }
        if let Some(raw) = patch.get("category") {
            item.set("category", category(&kind, raw)?);
        }
        if let Some(parent) = patch.get("parentGoalId").filter(|_| kind == "goal") {
            if parent.is_null() || parent.as_str() == Some("") {
                item.drop_field("parentGoalId");
            } else {
                let own = item.text("id").unwrap_or_default().to_owned();
                if board_of(state).iter().any(|other| other.text("kind") == Some("goal") && other.text("parentGoalId") == Some(own.as_str())) {
                    refuse!("A goal with subgoals cannot become a subgoal.");
                }
                let found = validate_parent_goal(state, parent, item.text("spaceId").unwrap_or_default(), Some(&own))?;
                item.put("parentGoalId", found.at("id").clone());
            }
        }
        if let Some(raw) = patch.get("linkedRoutineIds").filter(|_| kind == "goal") {
            let next = linked_routine_ids(raw)?;
            if next.is_empty() {
                item.drop_field("linkedRoutineIds");
            } else {
                item.put("linkedRoutineIds", next);
            }
        }
        if let Some(raw) = patch.get("deadlineAt") {
            if raw.is_null() || raw.as_str() == Some("") {
                item.drop_field("deadlineAt");
            } else {
                item.set("deadlineAt", optional_timestamp(raw, "deadlineAt")?.map(stamp));
            }
        }
        if let Some(raw) = patch.get("expiresAt").filter(|_| kind == "idea") {
            if raw.is_null() || raw.as_str() == Some("") {
                item.drop_field("expiresAt");
            } else {
                item.set("expiresAt", optional_timestamp(raw, "expiresAt")?.map(stamp));
            }
        }
        if let Some(raw) = patch.get("linkedTaskId").filter(|_| kind == "idea") {
            let next = optional_text(raw, 120, "linkedTaskId")?;
            if next.is_empty() {
                item.drop_field("linkedTaskId");
            } else {
                item.put("linkedTaskId", next);
                item.drop_field("autoRetirePaused");
            }
        }
        if let Some(raw) = patch.get("linkedEventAt").filter(|_| kind == "idea") {
            if raw.is_null() || raw.as_str() == Some("") {
                item.drop_field("linkedEventAt");
            } else {
                item.set("linkedEventAt", optional_timestamp(raw, "linkedEventAt")?.map(stamp));
                item.drop_field("autoRetirePaused");
            }
        }
        if let Some(raw) = patch.get("provenance").filter(|_| kind == "feed" || kind == "idea") {
            if raw.is_null() {
                item.drop_field("provenance");
            } else {
                match clean_provenance(ws, state, raw, item.text("spaceId").unwrap_or_default(), opts) {
                    Some(clean) => item.put("provenance", clean),
                    None => item.drop_field("provenance"),
                }
            }
        }
        if let Some(raw) = patch.get("status") {
            let Some(status) = raw.as_str().filter(|status| ["open", "done", "cleared", "retired"].contains(status)) else {
                refuse!("Use open, done, cleared or retired.")
            };
            item.put("status", status);
            if status == "open" {
                item.drop_field("retiredAt");
                item.drop_field("retiredReason");
            }
        }
        Ok(())
    }

    /// The person's answers from Today. Answers the new item's id for "goal". `person` made the change: it is not news to them.
    /// Marking an item read or unread is no change to it at all, so it never makes the space look changed to anyone.
    pub fn act(&self, ws: &Workspace, state: &mut State, id: &str, action: &str, value: &Value, person: Option<&str>) -> Result<Option<String>> {
        let mut item = item(state, id)?;
        let now = now_ms();
        let mut created: Option<String> = None;
        match action {
            "read" | "unread" => item.put("read", action == "read"),
            "clear" => item.put("status", "cleared"),
            "done" => item.put("status", "done"),
            "reopen" => {
                if item.text("status") == Some("retired") {
                    self.hooks.returning(state, id, now, person)?.make(state)?;
                    return Ok(None);
                }
                item.put("status", "open");
                item.drop_field("snoozedUntil");
            }
            "yes" => {
                if item.text("kind") != Some("idea") {
                    refuse!("Only ideas take Let's do it.");
                }
                // A learned skill offered to every bot becomes a shared skill with the person's yes, and only then. The
                // call that leads here shares it first, while the state is not held.
                if truthy(item.at("promote")) && person.is_some_and(|person| !person.is_empty() && person != OWNER) {
                    refuse!("Only the owner shares a skill with every bot.");
                }
                item.put("answer", "yes");
                item.put("status", "done");
            }
            "goal" => {
                if item.text("kind") != Some("idea") {
                    refuse!("Only ideas become goals.");
                }
                item.put("answer", "goal");
                item.put("status", "done");
                keep(state, &item);
                // The goal goes to the Goals of the person whose Ideas the idea was in.
                let maker = state.doc(Docs::Spaces, item.text("spaceId").unwrap_or_default()).map_or_else(|| OWNER.to_owned(), maker_of);
                let target = for_cards(state, &self.rules_team(), &maker, "goal")?.text("id").unwrap_or_default().to_owned();
                let category = value.as_str().filter(|text| GOAL_CATEGORIES.contains(text)).unwrap_or("other");
                let card = json!({"kind": "goal", "title": item.at("title"), "body": item.at("body"), "links": item.at("links"), "category": category});
                let mut goal = self.post(ws, state, item.text("botId").unwrap_or_default(), &card, Some(&target), &PostOpts::default())?;
                goal.put("read", true);
                keep(state, &goal);
                created = goal.text("id").map(str::to_owned);
            }
            "notToday" => {
                if item.text("kind") != Some("goal") {
                    refuse!("Only goals take Not today.");
                }
                item.put("snoozedUntil", next_midnight(now));
            }
            "up" => {
                if item.text("rating") == Some("up") {
                    item.drop_field("rating");
                } else {
                    item.put("rating", "up");
                }
                item.drop_field("reason");
            }
            "down" => {
                if !value.is_null() && !value.as_str().is_some_and(|reason| DOWN_REASONS.contains(&reason)) {
                    refuse!("Unknown reason");
                }
                item.put("rating", "down");
                item.set("reason", value.as_str());
                if item.text("kind") == Some("feed") {
                    item.put("status", "cleared");
                }
            }
            "delete" => {
                let mut drop: Vec<String> = vec![id.to_owned()];
                if item.text("kind") == Some("goal") {
                    for sub in board_of(state) {
                        if sub.text("kind") == Some("goal") && sub.text("parentGoalId") == Some(id) {
                            drop.push(sub.text("id").unwrap_or_default().to_owned());
                        }
                    }
                }
                board_mut(state).retain(|held| !held.text("id").is_some_and(|held| drop.iter().any(|gone| gone == held)));
                if item.text("kind") == Some("goal") {
                    cleanup_goal_ids(ws.dir(), &drop)?;
                }
            }
            _ => refuse!("Unknown board action"),
        }
        let who = person.unwrap_or(OWNER);
        if action == "up" || action == "down" {
            let learning = self.hooks.learning_enabled();
            if learning {
                self.hooks.record_board_rating(state, &item, who);
            }
            if truthy(item.at("proactiveRunId")) && (!learning || self.hooks.private_board_item(state, &item)) {
                self.hooks.proactive_feedback(
                    ws,
                    state,
                    item.text("botId").unwrap_or_default(),
                    &js::string(item.at("proactiveRunId")),
                    who,
                    item.at("rating"),
                );
            }
        }
        if truthy(item.at("proactiveRunId")) && ["done", "clear", "reopen", "down"].contains(&action) {
            self.hooks.proactive_action(
                item.text("botId").unwrap_or_default(),
                who,
                &js::string(item.at("proactiveRunId")),
                item.text("status").unwrap_or_default(),
            );
        }
        if action != "read" && action != "unread" {
            item.put("updatedAt", now);
            match person.filter(|person| !person.is_empty()) {
                Some(person) => item.put("by", person),
                None => item.drop_field("by"),
            }
        }
        keep(state, &item);
        touch(state, item.text("spaceId").unwrap_or_default(), now);
        Ok(created)
    }

    /// A bot is gone: its cards, and the subgoals of its goals, go with it.
    pub fn remove_bot_cards(&self, ws: &Workspace, state: &mut State, bot_id: &str) -> Result<()> {
        let items = board_of(state);
        let owned: HashSet<&str> =
            items.iter().filter(|item| item.text("botId") == Some(bot_id) && item.text("kind") == Some("goal")).filter_map(|item| item.text("id")).collect();
        let drop: Vec<(String, String, bool)> = items
            .iter()
            .filter(|item| {
                item.text("botId") == Some(bot_id)
                    || (item.text("kind") == Some("goal") && item.text("parentGoalId").is_some_and(|parent| owned.contains(parent)))
            })
            .map(|item| {
                (item.text("id").unwrap_or_default().to_owned(), item.text("spaceId").unwrap_or_default().to_owned(), item.text("kind") == Some("goal"))
            })
            .collect();
        let now = now_ms();
        let mut touched: Vec<&str> = Vec::new();
        for (_, space, _) in &drop {
            if !touched.contains(&space.as_str()) {
                touched.push(space);
            }
        }
        for space in touched {
            touch(state, space, now);
        }
        board_mut(state).retain(|item| !drop.iter().any(|(id, ..)| item.text("id") == Some(id.as_str())));
        let removed: Vec<String> = drop.into_iter().filter(|(_, _, goal)| *goal).map(|(id, ..)| id).collect();
        cleanup_goal_ids(ws.dir(), &removed)
    }

    /// Resolves and authorizes a goal for `person`: its item, its space and the maker of its space.
    pub fn goal_item(&self, state: &State, goal_id: &str, person: &str, write: bool, owner_only: bool) -> Result<(Value, Value, String)> {
        let item = item(state, goal_id)?;
        if item.text("kind") != Some("goal") {
            refuse!("This board item is not a goal.");
        }
        if !self.rules.sees(person, item.text("botId").unwrap_or_default()) {
            refuse!("You don't have access to this goal's bot.");
        }
        let space = state.doc(Docs::Spaces, item.text("spaceId").unwrap_or_default()).cloned().unwrap_or_else(|| json!({}));
        let maker = maker_of(&space);
        if owner_only && (person != OWNER || maker != OWNER) {
            refuse!("Only the host owner can access owner goal workspaces.");
        }
        let can = self.rules.can(&space, person);
        if can.is_none() || (write && !matches!(can, Some("own" | "edit"))) {
            refuse!("You don't have permission to {} this goal.", if write { "change" } else { "open" });
        }
        Ok((item, space, maker))
    }

    /// A goal, or a level-1 subgoal, made on behalf of a person (the window, the link, the command line).
    pub fn create_goal(&self, state: &mut State, data: &Value, person: &str) -> Result<Value> {
        let space_id;
        let mut bot = data.get("botId").filter(|bot| !bot.is_null()).cloned();
        let ws = self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
        if truthy(data.at("parentGoalId")) {
            let (parent, ..) = self.goal_item(state, &js::string(data.at("parentGoalId")), person, true, false)?;
            if truthy(data.at("spaceId")) && data.at("spaceId") != parent.at("spaceId") {
                refuse!("Subgoals must belong to the same space as their parent goal.");
            }
            space_id = parent.text("spaceId").unwrap_or_default().to_owned();
            bot = bot.or_else(|| parent.get("botId").cloned());
        } else {
            let space = if truthy(data.at("spaceId")) {
                state.doc(Docs::Spaces, &js::string(data.at("spaceId"))).cloned().ok_or_else(|| Error::new("This space no longer exists."))?
            } else {
                for_cards(state, &self.rules_team(), person, "goal")?
            };
            if !matches!(self.rules.can(&space, person), Some("own" | "edit")) {
                refuse!("You don't have permission to add goals to {}.", js::string(space.at("name")));
            }
            space_id = space.text("id").unwrap_or_default().to_owned();
            if bot.is_none() && space.text("builtin") == Some("goals") && maker_of(&space) == person {
                let watching = self.hooks.watching_bots(state, person);
                let watchers: Vec<&bk_state::Bot> = state
                    .bots()
                    .iter()
                    .filter(|candidate| candidate.created_by.as_deref().unwrap_or(OWNER) == person && watching.contains(&candidate.id))
                    .collect();
                if watchers.len() == 1 {
                    bot = Some(Value::from(watchers[0].id.clone()));
                }
            }
            if bot.is_none() {
                bot = state.bots().iter().find(|candidate| self.rules.sees(person, &candidate.id)).map(|candidate| Value::from(candidate.id.clone()));
            }
        }
        let Some(bot) = bot.filter(truthy) else { refuse!("No bot is available for this goal.") };
        let bot = js::string(&bot);
        if !self.rules.sees(person, &bot) {
            refuse!("That bot isn't available to your team role.");
        }
        let mut card = json!({"kind": "goal"});
        for key in ["title", "body", "links", "category", "deadlineAt", "parentGoalId", "linkedRoutineIds"] {
            if let Some(value) = data.get(key) {
                card.put(key, value.clone());
            }
        }
        let opts = PostOpts { person: Some(person.to_owned()), is_member: Some(person != OWNER), fetched_urls: HashSet::new(), all_in_chat: None };
        let mut item = self.post(&ws, state, &bot, &card, Some(&space_id), &opts)?;
        item.put("read", true);
        if !person.is_empty() {
            item.put("by", person);
        }
        keep(state, &item);
        Ok(item)
    }

    /// A goal's board record, its level-1 subgoals and its folder, which is not made on disk by reading.
    pub fn read_goal(&self, ws: &Workspace, state: &State, goal_id: &str, person: &str, opts: &Value) -> Result<Value> {
        let (item, ..) = self.goal_item(state, goal_id, person, false, opts.at("ownerOnly") == &Value::Bool(true))?;
        let id = item.text("id").unwrap_or_default().to_owned();
        let subgoals: Vec<Value> = board_of(state)
            .iter()
            .filter(|sub| {
                sub.text("kind") == Some("goal")
                    && sub.text("parentGoalId") == Some(id.as_str())
                    && sub.text("spaceId") == item.text("spaceId")
                    && self.rules.sees(person, sub.text("botId").unwrap_or_default())
            })
            .map(|sub| {
                let mut out = Map::new();
                for key in ["id", "botId", "spaceId", "parentGoalId", "title", "body", "status", "category"] {
                    if let Some(value) = sub.get(key) {
                        out.insert(key.to_owned(), value.clone());
                    }
                }
                out.insert("progressCount".into(), if sub.at("progressCount").is_null() { json!(0) } else { sub.at("progressCount").clone() });
                for key in ["lastProgressAt", "snoozedUntil"] {
                    out.insert(key.to_owned(), sub.at(key).clone());
                }
                for key in ["createdAt", "updatedAt"] {
                    if let Some(value) = sub.get(key) {
                        out.insert(key.to_owned(), value.clone());
                    }
                }
                Value::Object(out)
            })
            .collect();
        let read = workspace_read(opts);
        let workspace = goals::read_goal_workspace(ws.dir(), &id, &read, None)?;
        let latest = if workspace.yes("exists") { goals::get_goal_letter_summary(ws.dir(), &id, None)? } else { None };
        let mut goal = item.clone();
        if let Some(latest) = &latest {
            goal.put("latestBrief", latest.clone());
        }
        if !subgoals.is_empty() {
            goal.put("subgoalCount", subgoals.len());
        }
        let mut out = json!({"goal": goal, "subgoals": subgoals, "latestBrief": latest});
        if let Value::Object(fields) = workspace {
            for (key, value) in fields {
                out.put(&key, value);
            }
        }
        Ok(out)
    }

    /// Appends a progress line to a goal and updates the counts on its card.
    pub fn add_goal_progress(&self, ws: &Workspace, state: &mut State, goal_id: &str, input: &Value, person: &str) -> Result<Value> {
        let (mut item, ..) = self.goal_item(state, goal_id, person, true, input.at("ownerOnly") == &Value::Bool(true))?;
        let id = item.text("id").unwrap_or_default().to_owned();
        let bot = input
            .get("botId")
            .filter(|bot| !bot.is_null())
            .cloned()
            .or_else(|| input.list("bots").first().filter(|bot| bot.is_string()).cloned())
            .or_else(|| item.get("botId").cloned());
        let entry_now = [input.at("observedAt"), input.at("now")]
            .into_iter()
            .find(|value| js::to_number(value).is_finite() && value.is_number())
            .map_or_else(now_ms, |value| js::to_number(value) as i64);
        let bot_text = bot.as_ref().map(js::string);
        let by =
            input.get("by").filter(|by| !by.is_null()).map(js::string).unwrap_or_else(|| if person == OWNER { "owner".to_owned() } else { "bot".to_owned() });
        let text = match input.get("text") {
            None | Some(Value::Null) => String::new(),
            Some(text) => js::string(text),
        };
        let mut progress = goals::ProgressInput::new(&text);
        progress.bot_id = bot_text.as_deref();
        progress.source = input.get("source").filter(|source| !source.is_null()).cloned();
        progress.by = &by;
        progress.confidence = input.number("confidence");
        progress.sensitivity = input.at("sensitivity").clone();
        progress.tags = input.list("tags").to_vec();
        progress.allow_tool_source = input.at("allowToolSource") != &Value::Bool(false);
        let result = {
            let ground = Live::new(ws, state);
            goals::append_goal_progress(ws.dir(), &id, &progress, Some(&ground), entry_now)?
        };
        let now = now_ms();
        item.put("progressCount", result.at("progressCount").clone());
        item.put("lastProgressAt", result.at("lastProgressAt").clone());
        item.put("updatedAt", now);
        if !person.is_empty() && input.text("by") == Some("owner") {
            item.put("by", person);
        } else {
            item.drop_field("by");
        }
        keep(state, &item);
        touch(state, item.text("spaceId").unwrap_or_default(), now);
        Ok(json!({"goalId": id, "entry": result.at("entry"), "progressCount": result.at("progressCount"), "lastProgressAt": result.at("lastProgressAt")}))
    }

    /// Writes a goal's `GOAL.md`.
    pub fn update_goal_doc(&self, ws: &Workspace, state: &mut State, goal_id: &str, text: &str, person: &str) -> Result<Value> {
        let (mut item, ..) = self.goal_item(state, goal_id, person, true, false)?;
        let id = item.text("id").unwrap_or_default().to_owned();
        let saved = goals::write_goal_md(ws.dir(), &id, text, &[])?;
        let now = now_ms();
        item.put("updatedAt", now);
        keep(state, &item);
        touch(state, item.text("spaceId").unwrap_or_default(), now);
        Ok(json!({"goalId": id, "bytes": saved.at("bytes"), "updatedAt": now}))
    }

    /// Writes a note inside a goal's `notes/`.
    pub fn save_goal_note(&self, ws: &Workspace, state: &mut State, goal_id: &str, rel_path: &str, text: &str, person: &str) -> Result<Value> {
        let (mut item, ..) = self.goal_item(state, goal_id, person, true, false)?;
        let id = item.text("id").unwrap_or_default().to_owned();
        let saved = goals::write_goal_note(ws.dir(), &id, rel_path, text, &[])?;
        let now = now_ms();
        item.put("updatedAt", now);
        keep(state, &item);
        touch(state, item.text("spaceId").unwrap_or_default(), now);
        let mut out = json!({"goalId": id});
        if let Value::Object(fields) = saved {
            for (key, value) in fields {
                out.put(&key, value);
            }
        }
        out.put("updatedAt", now);
        Ok(out)
    }

    /// The Goal Briefing Letters of a goal, with the read state.
    pub fn list_goal_briefs(&self, ws: &Workspace, state: &State, goal_id: &str, person: &str, opts: &Value) -> Result<Value> {
        let (item, ..) = self.goal_item(state, goal_id, person, false, false)?;
        let content = [opts.at("includeContent"), opts.at("includeText")].into_iter().find(|value| !value.is_null()).is_some_and(truthy);
        let mut options = goals::BriefList { include_content: content, ..goals::BriefList::default() };
        if let Some(limit) = opts.get("limit") {
            options.limit = js::to_number(limit);
        }
        options.include_archived = truthy(opts.at("includeArchived"));
        goals::list_goal_briefs(ws.dir(), item.text("id").unwrap_or_default(), &options, None)
    }

    /// One letter by its date.
    pub fn read_goal_brief(&self, ws: &Workspace, state: &State, goal_id: &str, date: &str, person: &str) -> Result<Value> {
        let (item, ..) = self.goal_item(state, goal_id, person, false, false)?;
        Ok(goals::read_goal_brief(ws.dir(), item.text("id").unwrap_or_default(), date, None)?.unwrap_or(Value::Null))
    }

    /// Marks a letter read or unread and tells the connected apps.
    pub fn mark_goal_letter_read(&self, ws: &Workspace, state: &State, goal_id: &str, date: &str, read: bool, person: &str) -> Result<Value> {
        let (item, _, maker) = self.goal_item(state, goal_id, person, false, false)?;
        if maker == OWNER && person != OWNER {
            refuse!("Only the host owner can mark owner goal letters read.");
        }
        let id = item.text("id").unwrap_or_default();
        if goals::read_goal_brief(ws.dir(), id, date, None)?.is_none() {
            refuse!("Goal briefing letter not found.");
        }
        let result = goals::mark_goal_letter_read(ws.dir(), id, date, read, now_ms())?;
        ws.mark("board");
        Ok(result)
    }

    /// The goal leads a bot inferred (or every bot's), the owner's alone.
    pub fn list_goal_leads(&self, ws: &Workspace, state: &State, bot_id: Option<&str>, person: &str, include_resolved: bool) -> Result<Vec<Value>> {
        if person != OWNER {
            refuse!("Goal leads are private to the host owner.");
        }
        let ids: Vec<String> = match bot_id.filter(|id| !id.is_empty()) {
            Some(id) => vec![rules::bot(state, id)?.id.clone()],
            None => state.bots().iter().map(|bot| bot.id.clone()).collect(),
        };
        let mut out = Vec::new();
        for id in ids {
            out.extend(goals::read_goal_leads(ws.dir(), &id, include_resolved, now_ms())?);
        }
        Ok(if include_resolved { out } else { out.into_iter().filter(|lead| matches!(lead.text("leadState"), Some("pending" | "offered"))).collect() })
    }

    /// Turns a goal lead into a goal or dismisses it, the owner's alone. Answers `{lead, goal?}`.
    #[allow(clippy::too_many_arguments)] // the JS handler takes these eight; they stay one call each
    pub fn respond_goal_lead(
        &self,
        ws: &Workspace,
        state: &mut State,
        bot_id: &str,
        lead_id: &str,
        decision: &str,
        data: &Value,
        person: &str,
    ) -> Result<Value> {
        if person != OWNER {
            refuse!("Goal leads are private to the host owner.");
        }
        if decision != "convert" && decision != "dismiss" {
            refuse!("Use convert or dismiss.");
        }
        rules::bot(state, bot_id)?;
        let now = now_ms();
        let leads = goals::read_goal_leads(ws.dir(), bot_id, false, now)?;
        let Some(target) = leads.iter().find(|lead| lead.text("id") == Some(lead_id)).cloned() else { refuse!("Goal lead not found.") };
        let mut created: Option<Value> = None;
        if decision == "convert" {
            let (space_id, parent) = if truthy(data.at("parentGoalId")) {
                let (parent, ..) = self.goal_item(state, &js::string(data.at("parentGoalId")), OWNER, true, true)?;
                (parent.text("spaceId").unwrap_or_default().to_owned(), Some(parent.at("id").clone()))
            } else {
                (for_cards(state, &self.rules_team(), OWNER, "goal")?.text("id").unwrap_or_default().to_owned(), None)
            };
            let title = if truthy(data.at("title")) {
                data.at("title").clone()
            } else if truthy(target.at("title")) {
                target.at("title").clone()
            } else {
                Value::from(js::head(target.text("text").unwrap_or_default(), 120))
            };
            let body = match data.get("body").filter(|body| !body.is_null()) {
                Some(body) => body.clone(),
                None => target.get("rationale").filter(|body| !body.is_null()).cloned().unwrap_or_else(|| Value::from("")),
            };
            let category = [data.at("category"), target.at("category")]
                .into_iter()
                .find_map(|value| value.as_str().filter(|text| GOAL_CATEGORIES.contains(text)))
                .unwrap_or("other");
            let mut card = json!({"kind": "goal", "title": title, "body": body, "category": category});
            if let Some(parent) = parent {
                card.put("parentGoalId", parent);
            }
            let opts = PostOpts { person: Some(OWNER.to_owned()), is_member: Some(false), fetched_urls: HashSet::new(), all_in_chat: None };
            let mut goal = self.post(ws, state, bot_id, &card, Some(&space_id), &opts)?;
            goal.put("read", true);
            keep(state, &goal);
            created = Some(goal);
        }
        let outcome = if decision == "convert" { "converted" } else { "dismissed" };
        let updated = goals::resolve_goal_lead(ws.dir(), bot_id, lead_id, outcome, created.as_ref().and_then(|goal| goal.text("id")), now_ms(), "owner")?;
        ws.mark("board");
        let mut out = json!({"lead": updated});
        if let Some(goal) = created {
            out.put("goal", goal);
        }
        Ok(out)
    }

    pub(crate) fn rules_team(&self) -> Value {
        (*self.ws.upgrade().map_or_else(|| std::sync::Arc::new(Value::Null), |ws| ws.team())).clone()
    }
}

/// How much of a goal's folder a call asks for: what it names, and the defaults for the rest.
fn workspace_read(opts: &Value) -> goals::WorkspaceRead {
    let mut read = goals::WorkspaceRead::default();
    let number = |value: &Value| js::to_number(value);
    if let Some(limit) = opts.get("progressLimit") {
        read.progress_limit = number(limit);
    }
    if let Some(limit) = [opts.at("briefLimit"), opts.at("briefsLimit")].into_iter().find(|value| !value.is_null()) {
        read.brief_limit = number(limit);
    }
    if let Some(content) = [opts.at("includeBriefContent"), opts.at("includeBriefText")].into_iter().find(|value| !value.is_null()) {
        read.include_brief_content = truthy(content);
    }
    if let Some(archived) = opts.get("includeArchivedBriefs") {
        read.include_archived_briefs = truthy(archived);
    }
    if let Some(limit) = opts.get("notesLimit") {
        read.notes_limit = number(limit);
    }
    if let Some(content) = opts.get("includeNoteContent") {
        read.include_note_content = truthy(content);
    }
    if let Some(limit) = opts.get("filesLimit") {
        read.files_limit = number(limit);
    }
    read
}
