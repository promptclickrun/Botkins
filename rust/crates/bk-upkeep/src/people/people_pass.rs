//! `people`, hourly: the people and groups the owner speaks of, with the facts said of them, staged as
//! pages and an index (`createPeopleUpkeepPass`). The index the prompt reads is only rebuilt at night,
//! unless a child's privacy was tightened.

use std::collections::{HashMap, HashSet};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_memory::{
    files::{make_ulid, new_person_id, read_erase_key_if_present},
    guard::{
        ENTRY_MAX, GuardOptions, OWNER_SCOPE, SENSITIVE_CONFIDENCE_MIN, caps, continuity_guard, detect_sensitive_kind, is_child_relation,
        normalize_continuity_text,
    },
    people::{compute_closeness, has_colliding_slug, read_entity_index, serialize_entity_index, slugify_name, store_name},
    tier::{collect_erased_hashes, matches_erased_text},
    val::is_live_entry,
};

use super::extract::{Candidate, Input, Lookup, Pages, can_see, daily_inputs, extract_candidates, known_lookup, load, owner_page, split_sentences};
use crate::{
    memory::{Env, Past, owner_lines, with_copy},
    passes::{Cadence, Ctx, DueCtx, Fut, Pass},
    staging::promote::Outcome,
};

const MAX_NEW_CANDIDATES_PER_RUN: usize = 30;

/// The pass that keeps the people graph.
pub struct People;

impl Pass for People {
    fn id(&self) -> &str {
        "people"
    }

    fn scopes(&self) -> &[&'static str] {
        &["owner"]
    }

    fn cadence(&self) -> Cadence {
        Cadence::Hourly
    }

    fn uses_model(&self) -> bool {
        false
    }

    fn due<'a>(&'a self, due: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(is_due(due.upkeep, due.last_run_at))
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let since = if ctx.force { 0 } else { ctx.last_run_at };
            let review = Review::new(&ctx.upkeep, since)?;
            with_copy(&ctx.upkeep, |env| plan(env, &review, ctx.now))
        })
    }

    fn on_promoted<'a>(&'a self, ctx: &'a Ctx, _promoted: &'a Outcome, change_set: &'a Value) -> Fut<'a, Result<()>> {
        Box::pin(async move {
            // Routine additions do not rebuild the index the prompt reads (the cache stays warm by day); tightened privacy does, at once.
            if !bk_base::json::truthy(change_set.at("privacyTightened")) {
                return Ok(());
            }
            ctx.upkeep.links.neighbours.rebuild_people_derived(&[]);
            let _ = with_copy(&ctx.upkeep, |env| {
                // Erasing holds the state from its first file to its last.
                let ws = ctx.upkeep.workspace()?;
                bk_memory::recall::rebuild_memory_fts_index_beside(env.ground, || drop(ws.read()));
                Ok(())
            });
            ctx.upkeep.links.neighbours.stale_all();
            Ok(())
        })
    }
}

struct Review {
    since: i64,
    saved: HashMap<String, std::ops::Range<usize>>,
}

impl Review {
    fn new(upkeep: &crate::runner::Upkeep, since: i64) -> Result<Self> {
        let saved = if since > 0 { upkeep.workspace()?.store().user_messages_after(since)? } else { HashMap::new() };
        Ok(Self { since, saved })
    }

    fn range(&self, chat: &bk_state::Chat) -> std::ops::Range<usize> {
        if self.since <= 0 {
            return 0..chat.messages.len();
        }
        let mut span = self.saved.get(&chat.id).cloned().unwrap_or(chat.messages.len()..0);
        // The writer can be a batch behind the live state.
        for (at, message) in chat.messages.loaded() {
            if message.role == "user" && message.time.is_some_and(|time| time > self.since) {
                span.start = span.start.min(at);
                span.end = span.end.max(at + 1);
            }
        }
        span.end = span.end.min(chat.messages.len());
        span
    }
}

/// This check only needs one match. It looks at a copy, as the pass itself
/// does, and the actual pass checks access again.
async fn is_due(upkeep: &std::sync::Arc<crate::runner::Upkeep>, since: i64) -> Result<bool> {
    let review = Review::new(upkeep, since)?;
    let past = Past::of(upkeep)?;
    let (chats, people, groups) = past.env(upkeep, |env| {
        let chats: Vec<_> = env.state.chats().iter().map(|chat| (chat.id.clone(), review.range(chat))).collect();
        (chats, read_entity_index(&env.dir(), "person"), read_entity_index(&env.dir(), "group"))
    });
    let mut pages = Pages::new();
    let mut by_bot: HashMap<String, Lookup> = HashMap::new();
    let mut mentions = |bot: &str, text: &str| -> Result<bool> {
        if !by_bot.contains_key(bot) {
            let known = past.env(upkeep, |env| known_lookup(env, &mut pages, bot, &people, &groups))?;
            by_bot.insert(bot.to_owned(), known);
        }
        Ok(!extract_candidates(text, &by_bot[bot]).is_empty())
    };
    for (id, mut range) in chats {
        while !range.is_empty() {
            if upkeep.is_closed() {
                return Ok(false);
            }
            let mut words = Vec::new();
            let Some((bot, next)) = past.env(upkeep, |env| {
                let chat = env.state.chat(&id)?;
                let next = owner_page(env, chat, range.clone(), since, |_, _, text| words.push(text.to_owned()));
                Some((chat.bot_id.clone(), next))
            }) else {
                break;
            };
            for text in words {
                if mentions(&bot, &text)? {
                    return Ok(true);
                }
            }
            range.end = next;
            tokio::task::yield_now().await;
        }
    }
    for input in past.env(upkeep, |env| daily_inputs(env, since)) {
        if mentions(&input.bot_id, &input.text)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn index_of(entity_type: &str) -> usize {
    usize::from(entity_type == "group")
}

/// A sentence of the owner's that a sensitive daily note already holds.
#[derive(Clone)]
struct SensitiveDaily {
    confidence: f64,
    high_evidence: bool,
    daily_id: Option<String>,
}

struct Plan<'a, 'e> {
    env: &'a Env<'e>,
    now: i64,
    indexes: [Vec<Value>; 2],
    dirty: [bool; 2],
    pages: Pages,
    pending_append: Ordered,
    pending_patch: Ordered,
    privacy_tightened: bool,
    updated_entities: usize,
    known_entry_ids: HashSet<String>,
}

/// Lists by key that keep the order the keys were first put in.
#[derive(Default)]
struct Ordered {
    keys: Vec<String>,
    lists: HashMap<String, Vec<Value>>,
}

impl Ordered {
    fn push(&mut self, key: &str, value: Value) {
        if !self.lists.contains_key(key) {
            self.keys.push(key.to_owned());
        }
        self.lists.entry(key.to_owned()).or_default().push(value);
    }

    fn get(&self, key: &str) -> Option<&Vec<Value>> {
        self.lists.get(key)
    }

    fn replace(&mut self, key: &str, list: Vec<Value>) {
        if list.is_empty() {
            self.lists.remove(key);
            self.keys.retain(|held| held != key);
        } else {
            self.lists.insert(key.to_owned(), list);
        }
    }
}

/// `newGroupId`.
fn new_group_id(now: i64) -> String {
    format!("grp_{}", make_ulid(now))
}

fn number_of(value: &Value) -> f64 {
    js::to_number(value)
}

fn rec_bots(rec: &Value) -> Vec<String> {
    rec.list("bots").iter().filter_map(|bot| bot.as_str().map(str::to_owned)).collect()
}

fn dedupe(values: impl IntoIterator<Item = Value>) -> Vec<Value> {
    let mut seen = HashSet::new();
    values.into_iter().filter(|value| seen.insert(js::stringify(value))).collect()
}

impl Plan<'_, '_> {
    fn key(entity_type: &str, slug: &str) -> String {
        format!("{entity_type}:{slug}")
    }

    fn rows(&self, entity_type: &str) -> &Vec<Value> {
        &self.indexes[index_of(entity_type)]
    }

    fn entries(&mut self, entity_type: &str, slug: &str) -> Result<&mut Vec<Value>> {
        load(self.env, &mut self.pages, entity_type, slug)
    }

    fn add_append(&mut self, entity_type: &str, slug: &str, entry: Value) -> Result<()> {
        self.pending_append.push(&Self::key(entity_type, slug), entry.clone());
        self.entries(entity_type, slug)?.push(entry);
        Ok(())
    }

    /// Sets fields on an entry of a page, and on the same entry when it is waiting to be appended: they are one entry.
    fn assign(&mut self, entity_type: &str, slug: &str, id: &str, set: &Value) -> Result<()> {
        let fields = set.as_object().cloned().unwrap_or_default();
        if let Some(existing) = self.entries(entity_type, slug)?.iter_mut().find(|entry| entry.text("id") == Some(id)) {
            for (key, value) in &fields {
                existing.put(key, value.clone());
            }
        }
        let key = Self::key(entity_type, slug);
        let mut waiting = self.pending_append.get(&key).cloned().unwrap_or_default();
        for entry in waiting.iter_mut().filter(|entry| entry.text("id") == Some(id)) {
            for (field, value) in &fields {
                entry.put(field, value.clone());
            }
        }
        if !waiting.is_empty() {
            self.pending_append.replace(&key, waiting);
        }
        Ok(())
    }

    fn add_patch(&mut self, entity_type: &str, slug: &str, id: &str, set: Value) -> Result<()> {
        self.pending_patch.push(&Self::key(entity_type, slug), json!({"id": id, "set": set.clone()}));
        self.assign(entity_type, slug, id, &set)
    }

    /// Whether an entry of a page that several index rows share belongs to this row.
    fn belongs(&self, entity_type: &str, row: usize, entry: &Value) -> bool {
        let rows = self.rows(entity_type);
        let rec = &rows[row];
        let slug = rec.text("slug").unwrap_or_default();
        if !has_colliding_slug(rows, slug) {
            return true;
        }
        let own_bots: HashSet<String> = rec_bots(rec).into_iter().collect();
        let other_bots: HashSet<String> =
            rows.iter().enumerate().filter(|(at, other)| *at != row && other.text("slug") == Some(slug)).flat_map(|(_, other)| rec_bots(other)).collect();
        let eb: Vec<&str> = entry.list("bots").iter().filter_map(Value::as_str).collect();
        eb.iter().any(|bot| own_bots.contains(*bot)) && !eb.iter().all(|bot| other_bots.contains(*bot))
    }

    fn guard(&self, candidate: &Value, forbid_sensitive: bool, with_ids: bool) -> bool {
        let known = |id: &str| self.known_entry_ids.contains(id);
        let options = GuardOptions {
            ground: Some(self.env.ground),
            forbid_sensitive,
            known_entry_ids: with_ids.then_some(&known as &dyn Fn(&str) -> bool),
            ..GuardOptions::default()
        };
        continuity_guard(candidate, &options).is_ok()
    }

    fn clear_summary(rec: &mut Value) {
        for key in ["summary", "summaryBy", "summaryBots"] {
            rec.drop_field(key);
        }
    }

    /// A person that is a child: older live entries become sensitive, the ones that are not firm are retired, and the summary goes.
    fn tighten_child_entries(&mut self, row: usize, anchor: Option<&str>, item: Option<&Input>) -> Result<()> {
        let rec = self.indexes[0][row].clone();
        if !bk_base::json::truthy(rec.at("isChild")) {
            return Ok(());
        }
        let slug = rec.text("slug").unwrap_or_default().to_owned();
        let mut changed = false;
        if ["summary", "summaryBy", "summaryBots"].iter().any(|key| bk_base::json::truthy(rec.at(key))) {
            Self::clear_summary(&mut self.indexes[0][row]);
            self.dirty[0] = true;
            changed = true;
        }
        let entries = self.entries("person", &slug)?.clone();
        let pre_child: Vec<Value> = entries
            .iter()
            .filter(|entry| {
                is_live_entry(entry)
                    && self.belongs("person", row, entry)
                    && entry.text("id") != anchor
                    && (entry.text("sensitivity") != Some("sensitive") || number_of(entry.at("confidence")) < SENSITIVE_CONFIDENCE_MIN)
            })
            .cloned()
            .collect();
        if !pre_child.is_empty() {
            let mut retire_target: Option<String> = anchor.map(str::to_owned);
            let needs_retire = pre_child.iter().any(|entry| number_of(entry.at("confidence")) < SENSITIVE_CONFIDENCE_MIN);
            if needs_retire && retire_target.is_none() {
                let existing_high = self.entries("person", &slug)?.clone().into_iter().find(|entry| {
                    is_live_entry(entry)
                        && self.belongs("person", row, entry)
                        && entry.text("sensitivity") == Some("sensitive")
                        && number_of(entry.at("confidence")) >= SENSITIVE_CONFIDENCE_MIN
                });
                if let Some(high) = existing_high {
                    retire_target = high.text("id").map(str::to_owned);
                } else if let Some(item) = item {
                    let name = rec.text("name").unwrap_or_default();
                    let relation = rec.filled("relation").unwrap_or("child");
                    let anchor_entry = json!({
                        "v": 1,
                        "id": new_person_id(self.now),
                        "kind": "person",
                        "text": format!("{name} is the owner's {relation}."),
                        "confidence": SENSITIVE_CONFIDENCE_MIN,
                        "sensitivity": "sensitive",
                        "source": item.source.clone(),
                        "by": "upkeep:people",
                        "bots": [item.bot_id.as_str()],
                        "createdAt": self.now,
                        "observedAt": item.time,
                        "updatedAt": self.now,
                        "subject": {"type": "person", "slug": slug.as_str()},
                    });
                    if self.guard(&anchor_entry, false, true) {
                        let id = anchor_entry.text("id").map(str::to_owned);
                        self.add_append("person", &slug, anchor_entry)?;
                        retire_target = id;
                    }
                }
            }
            for entry in &pre_child {
                let id = entry.text("id").unwrap_or_default();
                if number_of(entry.at("confidence")) >= SENSITIVE_CONFIDENCE_MIN {
                    if entry.text("sensitivity") != Some("sensitive") {
                        self.add_patch("person", &slug, id, json!({"sensitivity": "sensitive", "updatedAt": self.now}))?;
                        changed = true;
                    }
                } else if let Some(target) = &retire_target {
                    self.add_patch("person", &slug, id, json!({"sensitivity": "sensitive", "supersededBy": target.as_str(), "updatedAt": self.now}))?;
                    changed = true;
                }
            }
        }
        if changed {
            self.privacy_tightened = true;
        }
        Ok(())
    }

    fn can_auto_merge(&mut self, entity_type: &str, bot_id: &str, canonical: usize, duplicate: usize) -> Result<bool> {
        let (canon, dup) = (self.rows(entity_type)[canonical].clone(), self.rows(entity_type)[duplicate].clone());
        if canon.text("slug") == dup.text("slug") {
            return Ok(false);
        }
        let rows = self.rows(entity_type).clone();
        if has_colliding_slug(&rows, canon.text("slug").unwrap_or_default()) || has_colliding_slug(&rows, dup.text("slug").unwrap_or_default()) {
            return Ok(false);
        }
        if !can_see(self.env, &mut self.pages, bot_id, entity_type, &canon, &rows)? || !can_see(self.env, &mut self.pages, bot_id, entity_type, &dup, &rows)? {
            return Ok(false);
        }
        // Only a duplicate whose live entries are this bot's alone: upkeep never takes over another bot's page.
        let entries = self.entries(entity_type, dup.text("slug").unwrap_or_default())?.clone();
        Ok(rec_bots(&dup).iter().all(|bot| bot == bot_id)
            && entries
                .iter()
                .all(|entry| !is_live_entry(entry) || (entry.at("bots").is_array() && entry.list("bots").iter().all(|bot| bot.as_str() == Some(bot_id)))))
    }

    /// Takes a duplicate page into the canonical one. Gives the row that went, so the caller can follow its own rows.
    fn merge(&mut self, entity_type: &str, bot_id: &str, canonical: usize, duplicate: usize, item: &Input) -> Result<Option<usize>> {
        if !self.can_auto_merge(entity_type, bot_id, canonical, duplicate)? {
            return Ok(None);
        }
        let idx = index_of(entity_type);
        let (canon_slug, dup_slug) = (
            self.indexes[idx][canonical].text("slug").unwrap_or_default().to_owned(),
            self.indexes[idx][duplicate].text("slug").unwrap_or_default().to_owned(),
        );
        let was_child = bk_base::json::truthy(self.indexes[idx][canonical].at("isChild"));
        let dup_entries = self.entries(entity_type, &dup_slug)?.clone();
        let canon_entries = self.entries(entity_type, &canon_slug)?.clone();
        let mut canon_norms: HashMap<String, Value> = HashMap::new();
        for entry in &canon_entries {
            if is_live_entry(entry) {
                canon_norms.insert(normalize_continuity_text(entry.text("text").unwrap_or_default()), entry.clone());
            }
        }
        for source in &dup_entries {
            if !is_live_entry(source) {
                continue;
            }
            let norm = normalize_continuity_text(source.text("text").unwrap_or_default());
            let dup = canon_norms.get(&norm).filter(|dup| dup.at("sensitivity") == source.at("sensitivity")).cloned();
            let source_id = source.text("id").unwrap_or_default().to_owned();
            if let Some(dup) = dup {
                let held: Vec<Value> = dup.list("bots").to_vec();
                let merged = dedupe(held.iter().cloned().chain(source.list("bots").iter().cloned()));
                if merged.len() != held.len() {
                    self.add_patch(entity_type, &canon_slug, dup.text("id").unwrap_or_default(), json!({"bots": merged, "updatedAt": self.now}))?;
                }
                self.add_patch(entity_type, &dup_slug, &source_id, json!({"supersededBy": dup.at("id").clone(), "updatedAt": self.now}))?;
            } else {
                let mut migrated = source.clone();
                let new_id = if entity_type == "group" { new_group_id(self.now) } else { new_person_id(self.now) };
                migrated.put("id", new_id.as_str());
                migrated.put("subject", json!({"type": entity_type, "slug": canon_slug.as_str()}));
                migrated.put("supersedes", json!([source_id.as_str()]));
                migrated.put("updatedAt", self.now);
                migrated.drop_field("supersededBy");
                migrated.drop_field("tombstone");
                self.add_append(entity_type, &canon_slug, migrated.clone())?;
                self.add_patch(entity_type, &dup_slug, &source_id, json!({"supersededBy": new_id.as_str(), "updatedAt": self.now}))?;
                canon_norms.insert(norm, migrated);
            }
        }
        let duplicate_rec = self.indexes[idx][duplicate].clone();
        let mut canonical_rec = self.indexes[idx][canonical].clone();
        let mut known_aliases: HashSet<String> = canonical_rec.list("aliases").iter().filter_map(Value::as_str).map(str::to_lowercase).collect();
        let canon_name_lower = canonical_rec.text("name").unwrap_or_default().to_lowercase();
        let names = std::iter::once(duplicate_rec.at("name")).chain(duplicate_rec.list("aliases"));
        for alias in names {
            let clean = if alias.is_null() { String::new() } else { js::trim(&js::string(alias)).to_owned() };
            let lower = clean.to_lowercase();
            if clean.is_empty() || lower == canon_name_lower || known_aliases.contains(&lower) {
                continue;
            }
            if !self.guard(&Value::String(clean.clone()), false, false) {
                continue;
            }
            let mut aliases: Vec<Value> = canonical_rec.list("aliases").to_vec();
            aliases.push(clean.into());
            aliases.truncate(24);
            canonical_rec.put("aliases", aliases);
            known_aliases.insert(lower);
        }
        if !bk_base::json::truthy(canonical_rec.at("relation")) && bk_base::json::truthy(duplicate_rec.at("relation")) {
            canonical_rec.put("relation", duplicate_rec.at("relation").clone());
        }
        self.indexes[idx][canonical] = canonical_rec.clone();
        if entity_type == "person"
            && (bk_base::json::truthy(canonical_rec.at("isChild"))
                || bk_base::json::truthy(duplicate_rec.at("isChild"))
                || is_child_relation(canonical_rec.text("relation"), false))
        {
            self.indexes[0][canonical].put("isChild", true);
            if !was_child {
                self.privacy_tightened = true;
            }
            self.tighten_child_entries(canonical, None, Some(item))?;
        }
        let mut canonical_rec = self.indexes[idx][canonical].clone();
        let last_seen = number_of(canonical_rec.at("lastSeen")).max(number_of(duplicate_rec.at("lastSeen"))).max(self.now as f64);
        canonical_rec.put("lastSeen", last_seen as i64);
        let mut mentions: Vec<f64> =
            dedupe(canonical_rec.list("mentions").iter().chain(duplicate_rec.list("mentions")).cloned()).iter().map(number_of).collect();
        mentions.sort_by(f64::total_cmp);
        let keep_from = mentions.len().saturating_sub(64);
        let mentions: Vec<Value> = mentions[keep_from..].iter().map(|at| (*at as i64).into()).collect();
        let count = (mentions.len() as f64).max(number_of(canonical_rec.at("mentionCount")) + number_of(duplicate_rec.at("mentionCount")));
        canonical_rec.put("mentions", mentions);
        canonical_rec.put("mentionCount", count as i64);
        canonical_rec.put("bots", dedupe(canonical_rec.list("bots").iter().chain(duplicate_rec.list("bots")).cloned()));
        canonical_rec.put("updatedAt", self.now);
        self.indexes[idx][canonical] = canonical_rec;
        let slug = dup_slug;
        let removed = self.indexes[idx].iter().position(|row| row.text("slug") == Some(slug.as_str()));
        self.indexes[idx].retain(|row| row.text("slug") != Some(slug.as_str()));
        self.dirty[idx] = true;
        self.updated_entities += 1;
        Ok(removed)
    }

    /// The rows of the index a name or slug stands for, which this bot may see.
    fn find_matches(&mut self, entity_type: &str, bot_id: &str, slug: Option<&str>, name: &str, aliases: &[String]) -> Result<Vec<usize>> {
        let idx = index_of(entity_type);
        let mut hits: Vec<usize> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut try_push = |plan: &mut Self, at: usize| -> Result<()> {
            let rec = plan.indexes[idx][at].clone();
            let key = format!("{}\0{}", rec.text("slug").unwrap_or_default(), rec_bots(&rec).join(","));
            if seen.contains(&key) || !can_see(plan.env, &mut plan.pages, bot_id, entity_type, &rec, &plan.indexes[idx])? {
                return Ok(());
            }
            seen.insert(key);
            hits.push(at);
            Ok(())
        };
        if let Some(slug) = slug.filter(|slug| !slug.is_empty()) {
            for at in 0..self.indexes[idx].len() {
                if self.indexes[idx][at].text("slug") == Some(slug) {
                    try_push(self, at)?;
                }
            }
        }
        let needles: HashSet<String> = std::iter::once(name)
            .chain(aliases.iter().map(String::as_str))
            .map(|value| js::trim(value).to_lowercase())
            .filter(|value| !value.is_empty())
            .collect();
        for at in 0..self.indexes[idx].len() {
            let rec = &self.indexes[idx][at];
            let hit = needles.contains(rec.text("slug").unwrap_or_default())
                || needles.contains(&rec.text("name").unwrap_or_default().to_lowercase())
                || rec.list("aliases").iter().filter_map(Value::as_str).any(|alias| needles.contains(&alias.to_lowercase()));
            if hit {
                try_push(self, at)?;
            }
        }
        Ok(hits)
    }
}

fn sort_rows(rows: &mut [Value], now: i64) {
    rows.sort_by(|a, b| {
        compute_closeness(b, now)
            .partial_cmp(&compute_closeness(a, now))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.text("slug").unwrap_or_default().cmp(b.text("slug").unwrap_or_default()))
    });
}

/// Which index rows were removed or moved: every index above a removed one comes down by one.
fn follow(removed: usize, tracked: &mut [usize]) {
    for at in tracked {
        if *at > removed {
            *at -= 1;
        }
    }
}

fn plan(env: &Env, review: &Review, now: i64) -> Result<Option<Value>> {
    let since = review.since;
    // Keep just the order, not a second copy of the owner's conversations.
    // Equal timestamps retain chat order, then message order, then daily notes.
    let daily = daily_inputs(env, since);
    let chats = env.ground.chats();
    let mut order = Vec::new();
    for (at, chat) in chats.iter().enumerate() {
        let mut range = review.range(chat);
        while !range.is_empty() {
            range.end = owner_page(env, chat, range.clone(), since, |index, time, _| order.push((time, at, index)));
        }
    }
    order.extend(daily.iter().enumerate().map(|(at, note)| (note.time, chats.len(), at)));
    order.sort_unstable();
    if order.is_empty() {
        return Ok(None);
    }
    let host_key = read_erase_key_if_present(&env.dir());
    let fallback_key = env.ground.host_id().to_owned();
    let erased = collect_erased_hashes(&env.dir(), &host_key, &fallback_key);
    let read = |kind: &str| read_entity_index(&env.dir(), kind);
    let mut plan = Plan {
        env,
        now,
        indexes: [read("person"), read("group")],
        dirty: [false; 2],
        pages: Pages::new(),
        pending_append: Ordered::default(),
        pending_patch: Ordered::default(),
        privacy_tightened: false,
        updated_entities: 0,
        known_entry_ids: HashSet::new(),
    };
    let mut added_facts = 0usize;

    // Sensitive daily notes, by bot and sentence, so a chat sentence and its labelled note become one fact at the strictest label.
    let mut sensitive_daily: HashMap<String, HashMap<String, SensitiveDaily>> = HashMap::new();
    for item in &daily {
        if let Some(id) = item.daily.as_ref().and_then(|daily| daily.text("id")) {
            plan.known_entry_ids.insert(id.to_owned());
        }
        let Some(daily) = item.daily.as_ref().filter(|daily| !item.chat && daily.text("sensitivity") == Some("sensitive")) else { continue };
        let confidence = number_of(daily.at("confidence"));
        let high = confidence >= SENSITIVE_CONFIDENCE_MIN && (daily.at("source").text("type") == Some("chat") || daily.text("by") == Some("owner"));
        let by_norm = sensitive_daily.entry(item.bot_id.clone()).or_default();
        for sentence in std::iter::once(item.text.clone()).chain(split_sentences(&item.text)) {
            let norm = normalize_continuity_text(&sentence);
            if norm.is_empty() {
                continue;
            }
            if by_norm.get(&norm).is_none_or(|prev| confidence > prev.confidence) {
                by_norm.insert(
                    norm,
                    SensitiveDaily {
                        confidence: if confidence.is_finite() { confidence } else { 0.0 },
                        high_evidence: high,
                        daily_id: daily.text("id").map(str::to_owned),
                    },
                );
            }
        }
    }

    let mut cached = (usize::MAX, 0usize, Vec::new());
    for (time, at, index) in order {
        if added_facts >= MAX_NEW_CANDIDATES_PER_RUN {
            break;
        }
        let prompt;
        let item = if let Some(chat) = chats.get(at) {
            if cached.0 != at || !(cached.1..cached.1 + cached.2.len()).contains(&index) {
                cached = (at, index, chat.messages.read_window(index, index + 128));
            }
            let Some(message) = cached.2.get(index - cached.1) else {
                continue;
            };
            let bot_id = &chat.bot_id;
            prompt = Input {
                chat: true,
                bot_id: bot_id.clone(),
                time,
                text: owner_lines(message.text.as_deref().unwrap_or_default()).join("\n"),
                source: json!({"type":"chat","chatId":chat.id.as_str(),"message":index,"messageTime":time,"botId":bot_id}),
                daily: None,
                explicit_owner: true,
            };
            &prompt
        } else {
            &daily[index]
        };
        let known = known_lookup(env, &mut plan.pages, &item.bot_id, &plan.indexes[0], &plan.indexes[1])?;
        for cand in extract_candidates(&item.text, &known) {
            if added_facts >= MAX_NEW_CANDIDATES_PER_RUN {
                break;
            }
            handle(&mut plan, &erased, (&host_key, &fallback_key), &sensitive_daily, item, &cand, &mut added_facts)?;
        }
    }

    // Closer records first.
    for rows in &mut plan.indexes {
        if rows.len() >= 2 {
            sort_rows(rows, now);
        }
    }

    let mut targets = Vec::new();
    let mut touched: Vec<String> = plan.pending_append.keys.clone();
    for key in &plan.pending_patch.keys {
        if !touched.contains(key) {
            touched.push(key.clone());
        }
    }
    for key in touched {
        let append = plan.pending_append.get(&key).cloned().unwrap_or_default();
        let patch = plan.pending_patch.get(&key).cloned().unwrap_or_default();
        if append.is_empty() && patch.is_empty() {
            continue;
        }
        let (entity_type, slug) = key.split_once(':').unwrap_or((key.as_str(), ""));
        let path = format!("memory/{OWNER_SCOPE}/{}/{slug}.jsonl", store_name(entity_type));
        if patch.is_empty() {
            targets.push(json!({"path": path, "op": "jsonl-append", "ops": {"append": append}}));
        } else {
            let mut ops = json!({});
            if !append.is_empty() {
                ops.put("append", append);
            }
            ops.put("patch", patch);
            targets.push(json!({"path": path, "op": "jsonl-patch", "ops": ops}));
        }
    }
    for (at, entity_type) in ["person", "group"].into_iter().enumerate() {
        if !plan.dirty[at] {
            continue;
        }
        let (_, content) = serialize_entity_index(&plan.indexes[at], entity_type).map_err(Error::new)?;
        targets.push(json!({"path": format!("memory/{OWNER_SCOPE}/{}/index.json", store_name(entity_type)), "op": "replace", "content": content}));
    }
    if targets.is_empty() {
        return Ok(None);
    }
    let (facts, updates) = (plan.updated_entities, if plan.updated_entities == 1 { "" } else { "s" });
    Ok(Some(json!({
        "summary": format!("Updated people graph ({added_facts} fact{}, {facts} update{updates}).", if added_facts == 1 { "" } else { "s" }),
        "targets": targets,
        "privacyTightened": plan.privacy_tightened,
    })))
}

/// One candidate of one sentence, as the loop body of the pass does.
#[allow(clippy::too_many_arguments)]
fn handle(
    plan: &mut Plan,
    erased: &HashSet<String>,
    keys: (&str, &str),
    sensitive_daily: &HashMap<String, HashMap<String, SensitiveDaily>>,
    item: &Input,
    cand: &Candidate,
    added_facts: &mut usize,
) -> Result<()> {
    let env = plan.env;
    let now = plan.now;
    let entity_type = if cand.entity_type == "group" { "group" } else { "person" };
    let idx = index_of(entity_type);
    let max_entities = if entity_type == "group" { caps::GROUPS_COUNT } else { caps::PEOPLE_COUNT };
    let mut matches = plan.find_matches(entity_type, &item.bot_id, cand.slug.as_deref(), &cand.name, &cand.aliases)?;
    // Another bot's page is neither widened nor given new aliases.
    if env.policy_on() && matches.iter().any(|at| rec_bots(&plan.indexes[idx][*at]) != [item.bot_id.clone()]) {
        return Ok(());
    }
    if matches.len() > 1 {
        let rows = &plan.indexes[idx];
        matches.sort_by(|a, b| {
            compute_closeness(&rows[*b], now)
                .partial_cmp(&compute_closeness(&rows[*a], now))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| rows[*a].text("slug").unwrap_or_default().cmp(rows[*b].text("slug").unwrap_or_default()))
        });
    }
    let mut rec: Option<usize> = matches.first().copied();

    let fact_text = js::head(js::trim(&cand.fact), ENTRY_MAX).to_owned();
    let fact_norm = if fact_text.is_empty() { String::new() } else { normalize_continuity_text(&fact_text) };
    if !fact_text.is_empty() && matches_erased_text(&fact_text, erased, keys.0, keys.1) {
        return Ok(());
    }
    let matched_daily = if fact_norm.is_empty() { None } else { sensitive_daily.get(&item.bot_id).and_then(|by_norm| by_norm.get(&fact_norm)).cloned() };
    let source_sensitive = item.daily.as_ref().is_some_and(|daily| daily.text("sensitivity") == Some("sensitive")) || matched_daily.is_some();
    let rec_value = rec.map(|at| plan.indexes[idx][at].clone());
    let prospective_child = entity_type == "person"
        && (rec_value.as_ref().is_some_and(|rec| bk_base::json::truthy(rec.at("isChild")))
            || cand.is_child
            || is_child_relation(
                Some(if cand.relation.is_empty() { rec_value.as_ref().and_then(|rec| rec.text("relation")).unwrap_or_default() } else { &cand.relation }),
                false,
            ));

    let detected_sensitive = if fact_text.is_empty() {
        source_sensitive || prospective_child
    } else {
        let mut meta = json!({});
        if prospective_child || source_sensitive {
            meta.put("sensitivity", "sensitive");
        }
        if prospective_child {
            meta.put("sensitiveKind", "children");
        }
        detect_sensitive_kind(&fact_text, &meta).sensitive
    };
    let is_sensitive = source_sensitive || prospective_child || detected_sensitive;
    let entry_sensitivity = if is_sensitive { "sensitive" } else { "normal" };

    let mut entry_confidence = if cand.explicit_relation { 0.85 } else { 0.8 };
    let mut fact_allowed = !fact_text.is_empty();
    if is_sensitive {
        let daily_conf = item.daily.as_ref().map_or(f64::NAN, |daily| number_of(daily.at("confidence")));
        let daily_high = (!item.chat
            && daily_conf >= SENSITIVE_CONFIDENCE_MIN
            && item.daily.as_ref().is_some_and(|daily| daily.at("source").text("type") == Some("chat") || daily.text("by") == Some("owner")))
            || matched_daily.as_ref().is_some_and(|daily| daily.high_evidence);
        let best = (if !item.chat && !daily_conf.is_nan() { daily_conf } else { 0.0 }).max(matched_daily.as_ref().map_or(0.0, |daily| daily.confidence));
        let chat_high = item.chat && item.explicit_owner && cand.explicit_relation && matched_daily.as_ref().is_none_or(|daily| daily.high_evidence);
        entry_confidence = if daily_high {
            best.min(1.0)
        } else if chat_high {
            0.9
        } else {
            0.75
        };
        if entry_confidence < SENSITIVE_CONFIDENCE_MIN {
            fact_allowed = false;
        }
    }

    // A matching normal duplicate is upgraded or retired when sensitive evidence arrives.
    let mut handled_duplicate = false;
    if let (true, Some(at), false) = (is_sensitive, rec, fact_norm.is_empty()) {
        let slug = plan.indexes[idx][at].text("slug").unwrap_or_default().to_owned();
        if plan.indexes[idx][at].text("summary").is_some_and(|summary| normalize_continuity_text(summary) == fact_norm) {
            Plan::clear_summary(&mut plan.indexes[idx][at]);
            plan.dirty[idx] = true;
            plan.privacy_tightened = true;
        }
        let entries = plan.entries(entity_type, &slug)?.clone();
        let matching: Vec<Value> = entries
            .into_iter()
            .filter(|entry| {
                is_live_entry(entry)
                    && plan.belongs(entity_type, at, entry)
                    && normalize_continuity_text(entry.text("text").unwrap_or_default()) == fact_norm
                    && entry.list("bots").iter().any(|bot| bot.as_str() == Some(item.bot_id.as_str()))
            })
            .collect();
        for existing in matching {
            let id = existing.text("id").unwrap_or_default().to_owned();
            if existing.text("sensitivity") == Some("sensitive") {
                handled_duplicate = true;
                continue;
            }
            let pending =
                plan.pending_append.get(&Plan::key(entity_type, &slug)).is_some_and(|list| list.iter().any(|entry| entry.text("id") == Some(id.as_str())));
            if pending {
                if fact_allowed {
                    let confidence = number_of(existing.at("confidence")).max(entry_confidence);
                    plan.assign(entity_type, &slug, &id, &json!({"sensitivity": "sensitive", "confidence": confidence, "updatedAt": now}))?;
                    handled_duplicate = true;
                } else {
                    let key = Plan::key(entity_type, &slug);
                    let list: Vec<Value> =
                        plan.pending_append.get(&key).cloned().unwrap_or_default().into_iter().filter(|entry| entry.text("id") != Some(id.as_str())).collect();
                    plan.pending_append.replace(&key, list);
                    plan.pages.get_mut(&key).into_iter().for_each(|loaded| loaded.retain(|entry| entry.text("id") != Some(id.as_str())));
                }
            } else if fact_allowed {
                let confidence = number_of(existing.at("confidence")).max(entry_confidence);
                plan.add_patch(entity_type, &slug, &id, json!({"sensitivity": "sensitive", "confidence": confidence, "updatedAt": now}))?;
                handled_duplicate = true;
                plan.privacy_tightened = true;
            } else {
                let retire_ref = item
                    .daily
                    .as_ref()
                    .and_then(|daily| daily.text("id").map(str::to_owned))
                    .or_else(|| matched_daily.as_ref().and_then(|daily| daily.daily_id.clone()))
                    .unwrap_or_else(|| if entity_type == "group" { new_group_id(now) } else { new_person_id(now) });
                // The retired row stays marked sensitive, so a bot that did not write it cannot read it through `memory_explain`.
                plan.add_patch(entity_type, &slug, &id, json!({"sensitivity": "sensitive", "supersededBy": retire_ref, "updatedAt": now}))?;
                plan.privacy_tightened = true;
            }
        }
    }

    // Refused sensitive evidence neither merges nor creates nor changes the public metadata.
    if is_sensitive && !fact_allowed {
        return Ok(());
    }

    let was_child = rec.is_some_and(|at| bk_base::json::truthy(plan.indexes[idx][at].at("isChild")));
    let child_tightening = entity_type == "person"
        && rec.is_some_and(|at| {
            !was_child && (cand.is_child || is_child_relation(Some(&cand.relation), false) || is_child_relation(plan.indexes[idx][at].text("relation"), false))
        });
    let mut became_child = false;

    if !is_sensitive
        && matches.len() > 1
        && let Some(canonical) = rec
    {
        let mut tracked: Vec<usize> = std::iter::once(canonical).chain(matches.iter().skip(1).copied()).collect();
        for mi in 1..tracked.len() {
            let removed = plan.merge(entity_type, &item.bot_id, tracked[0], tracked[mi], item)?;
            if let Some(removed) = removed {
                follow(removed, &mut tracked);
            }
        }
        rec = Some(tracked[0]);
    }

    let row = match rec {
        None => {
            if plan.indexes[idx].len() >= max_entities || !plan.guard(&Value::String(cand.name.clone()), false, false) {
                return Ok(());
            }
            let base = slugify_name(&Value::String(cand.name.clone()));
            let mut slug = base.clone();
            let mut suffix = 2;
            while plan.indexes[idx].iter().any(|row| row.text("slug") == Some(slug.as_str())) {
                slug = format!("{}-{suffix}", js::head(&base, 76));
                suffix += 1;
            }
            let is_child = entity_type == "person" && is_child_relation(Some(&cand.relation), cand.is_child);
            let relation = if is_sensitive {
                if is_child { (if cand.relation.is_empty() { "child" } else { cand.relation.as_str() }).to_owned() } else { String::new() }
            } else {
                cand.relation.clone()
            };
            let safe_aliases: Vec<Value> = if is_sensitive {
                Vec::new()
            } else {
                cand.aliases
                    .iter()
                    .filter(|alias| alias.to_lowercase() != cand.name.to_lowercase() && plan.guard(&Value::String((*alias).clone()), false, false))
                    .map(|alias| alias.clone().into())
                    .collect()
            };
            let mut fresh = json!({"slug": slug.as_str(), "name": cand.name.as_str(), "aliases": safe_aliases, "relation": relation});
            if is_child {
                fresh.put("isChild", true);
            }
            for (key, value) in [
                ("lastSeen", json!(item.time)),
                ("mentions", json!([item.time])),
                ("mentionCount", json!(1)),
                ("bots", json!([item.bot_id.as_str()])),
                ("createdAt", json!(item.time)),
                ("updatedAt", json!(now)),
            ] {
                fresh.put(key, value);
            }
            plan.indexes[idx].push(fresh);
            plan.dirty[idx] = true;
            plan.updated_entities += 1;
            plan.indexes[idx].len() - 1
        }
        Some(at) if is_sensitive => {
            // Sensitive evidence on a page that exists never adds aliases, a relation that is not a child's, or a contributor to what
            // others see. A child's page may only get tighter.
            let bot = item.bot_id.as_str();
            let has_bot = plan.indexes[idx][at].list("bots").iter().any(|held| held.as_str() == Some(bot));
            if child_tightening {
                let rec = &mut plan.indexes[idx][at];
                if !cand.relation.is_empty() && is_child_relation(Some(&cand.relation), false) {
                    rec.put("relation", cand.relation.as_str());
                }
                rec.put("isChild", true);
                Plan::clear_summary(rec);
                if !has_bot {
                    let mut bots: Vec<Value> = rec.list("bots").to_vec();
                    bots.push(bot.into());
                    rec.put("bots", bots);
                }
                plan.dirty[idx] = true;
                became_child = true;
                plan.privacy_tightened = true;
            } else if bk_base::json::truthy(plan.indexes[idx][at].at("isChild")) && !has_bot {
                let rec = &mut plan.indexes[idx][at];
                let mut bots: Vec<Value> = rec.list("bots").to_vec();
                bots.push(bot.into());
                rec.put("bots", bots);
                plan.dirty[idx] = true;
            }
            at
        }
        Some(at) => {
            let rec = &mut plan.indexes[idx][at];
            let mut known: HashSet<String> = rec.list("aliases").iter().filter_map(Value::as_str).map(str::to_lowercase).collect();
            let name_lower = rec.text("name").unwrap_or_default().to_lowercase();
            let names: Vec<String> = cand.aliases.iter().cloned().chain((!cand.name.is_empty()).then(|| cand.name.clone())).collect();
            let mut dirty = false;
            for alias in names {
                let clean = js::trim(&alias).to_owned();
                let lower = clean.to_lowercase();
                if clean.is_empty() || lower == name_lower || known.contains(&lower) {
                    continue;
                }
                if !continuity_guard(&Value::String(clean.clone()), &GuardOptions { ground: Some(env.ground), ..GuardOptions::default() }).is_ok() {
                    continue;
                }
                let mut aliases: Vec<Value> = rec.list("aliases").to_vec();
                aliases.push(clean.into());
                aliases.truncate(24);
                rec.put("aliases", aliases);
                known.insert(lower);
                dirty = true;
            }
            if !cand.relation.is_empty() && !bk_base::json::truthy(rec.at("relation")) {
                rec.put("relation", cand.relation.as_str());
                dirty = true;
            }
            let time = item.time as f64;
            if !rec.list("mentions").iter().any(|held| number_of(held) == time) {
                let mut mentions: Vec<f64> = rec.list("mentions").iter().map(number_of).chain(std::iter::once(time)).collect();
                mentions.sort_by(f64::total_cmp);
                let from = mentions.len().saturating_sub(64);
                let mentions: Vec<Value> = mentions[from..].iter().map(|at| (*at as i64).into()).collect();
                let count = (mentions.len() as f64).max(number_of(rec.at("mentionCount")) + 1.0);
                let last = number_of(rec.at("lastSeen")).max(time);
                rec.put("mentions", mentions);
                rec.put("mentionCount", count as i64);
                rec.put("lastSeen", last as i64);
                rec.put("updatedAt", now);
                dirty = true;
                plan.updated_entities += 1;
            }
            if !rec.list("bots").iter().any(|held| held.as_str() == Some(item.bot_id.as_str())) {
                let mut bots: Vec<Value> = rec.list("bots").to_vec();
                bots.push(item.bot_id.as_str().into());
                rec.put("bots", bots);
                dirty = true;
            }
            if dirty {
                plan.dirty[idx] = true;
            }
            at
        }
    };

    let mut appended_child_entry: Option<String> = None;
    if fact_allowed && !handled_duplicate {
        let slug = plan.indexes[idx][row].text("slug").unwrap_or_default().to_owned();
        let current = plan.entries(entity_type, &slug)?.clone();
        let exists = current.iter().any(|entry| {
            is_live_entry(entry)
                && plan.belongs(entity_type, row, entry)
                && normalize_continuity_text(entry.text("text").unwrap_or_default()) == fact_norm
                && entry.list("bots").iter().any(|bot| bot.as_str() == Some(item.bot_id.as_str()))
        });
        if !exists {
            let source = match &matched_daily {
                Some(daily) if is_sensitive && item.chat && daily.high_evidence && !item.explicit_owner => {
                    json!({"type": "derived", "from": [daily.daily_id.clone()]})
                }
                _ => item.source.clone(),
            };
            let entry = json!({
                "v": 1,
                "id": if entity_type == "group" { new_group_id(now) } else { new_person_id(now) },
                "kind": entity_type,
                "text": fact_text.as_str(),
                "confidence": entry_confidence,
                "sensitivity": entry_sensitivity,
                "source": source,
                "by": "upkeep:people",
                "bots": [item.bot_id.as_str()],
                "createdAt": now,
                "observedAt": item.time,
                "updatedAt": now,
                "subject": {"type": entity_type, "slug": slug.as_str()},
            });
            if plan.guard(&entry, false, true) {
                let id = entry.text("id").map(str::to_owned);
                plan.add_append(entity_type, &slug, entry)?;
                *added_facts += 1;
                if bk_base::json::truthy(plan.indexes[idx][row].at("isChild")) {
                    appended_child_entry = id;
                }
            }
        }
    }

    // A person made a child by hourly upkeep: older entries are retired at once and the prompt's index is rebuilt after the promote.
    if entity_type == "person" && (became_child || bk_base::json::truthy(plan.indexes[0][row].at("isChild"))) {
        plan.tighten_child_entries(row, appended_child_entry.as_deref(), Some(item))?;
    }
    Ok(())
}
