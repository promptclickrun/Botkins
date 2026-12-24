//! The two daily feed passes: `ideas-retire` quietly retires ideas that ran out or were done, and `feed-taste`
//! writes what the owner's votes say about their taste into `memory/<bot>/feed-taste.md`
//! (`createIdeasRetireUpkeepPass`, `createFeedTasteUpkeepPass` and what they call in `feed-upkeep.mjs`).
//!
//! Both are local: no model is asked. What they change goes through staging.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    sync::Arc,
};

use bk_base::{Json, Result, Value, js, json, time};
use bk_memory::{
    files::is_safe_path,
    guard::{is_bot_id, is_owner_only_chat, is_sensitive_text, scrub_text, truncate_utf8_bytes},
};
use bk_state::{Docs, Message, Rows, State};
use bk_tools::summary::locale_compare;
use fancy_regex::Regex;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

use crate::{
    jsre::re,
    links::FeedVotes,
    memory::{Env, with_copy, with_env},
    passes::{Cadence, Ctx, DueCtx, Fut, Pass},
    runner::Upkeep,
};

/// The file of the taste summary.
pub const FEED_TASTE_FILE: &str = "feed-taste.md";
/// How big it may be on disk, with its newline.
pub const FEED_TASTE_MAX_BYTES: usize = 1024;
const FEED_TASTE_CONTENT_MAX_BYTES: i64 = FEED_TASTE_MAX_BYTES as i64 - 1;

static KEYWORD: LazyLock<Regex> = LazyLock::new(|| re(r"[a-z][a-z0-9-]{3,24}", ""));
static ONLY_DIGITS: LazyLock<Regex> = LazyLock::new(|| re(r"^\d+$", ""));
static UPDATED_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^Updated:.*$", "m"));

const STOP_WORDS: &[&str] = &[
    "about", "after", "again", "already", "also", "been", "before", "being", "between", "check", "could", "daily", "draft", "every", "first", "from", "have",
    "here", "idea", "into", "just", "keep", "like", "make", "more", "most", "need", "next", "note", "notes", "only", "open", "other", "over", "plan", "post",
    "ready", "review", "same", "should", "some", "still", "such", "summary", "take", "than", "that", "their", "them", "then", "there", "these", "they", "this",
    "those", "through", "time", "today", "update", "very", "want", "week", "what", "when", "where", "which", "while", "with", "work", "would", "your",
];

/// What a downvote reason says in a sentence.
fn down_reason_label(key: &str) -> Option<&'static str> {
    Some(match key {
        "Not relevant" | "wrong_topic" => "off-topic cards",
        "Too frequent" | "too_noisy" => "noisy or repetitive posts",
        "Already knew" | "already_knew" => "things already known",
        "Wrong timing" | "not_now" => "poorly timed nudges",
        _ => return None,
    })
}

/// The bucket a downvote reason counts in.
fn reason_bucket(key: &str) -> Option<&'static str> {
    Some(match key {
        "Not relevant" | "wrong_topic" => "wrong_topic",
        "Too frequent" | "too_noisy" => "too_noisy",
        "Already knew" | "already_knew" => "already_knew",
        "Wrong timing" | "not_now" => "not_now",
        _ => return None,
    })
}

/// `personOf` of `feed-upkeep.mjs`: who a value names, the owner when it names nobody.
fn person_of(person: &Value) -> String {
    let named = match person {
        Value::String(text) => js::trim(text).to_owned(),
        Value::Object(_) if json::truthy(person.at("memberId")) => js::trim(&js::string(person.at("memberId"))).to_owned(),
        _ => String::new(),
    };
    if named.is_empty() { "owner".to_owned() } else { named }
}

/// What may stay of a taste text: no hidden characters, no secrets, no sensitive line, at most 1023 bytes.
pub fn normalize_feed_taste_text(text: &str) -> String {
    let flattened = text.replace("\r\n", "\n").replace('\r', "\n");
    let kept: Vec<String> =
        flattened.split('\n').map(|line| scrub_text(line, false, &[])).filter(|line| !line.is_empty() && !is_sensitive_text(line)).collect();
    truncate_utf8_bytes(js::trim(&kept.join("\n")), FEED_TASTE_CONTENT_MAX_BYTES)
}

/// The taste file of a bot, or nothing when it is not a plain file of the bot's own folder.
pub fn read_feed_taste(dir: &Path, bot_id: &str) -> String {
    if !is_bot_id(bot_id) {
        return String::new();
    }
    let file = dir.join("memory").join(bot_id).join(FEED_TASTE_FILE);
    if !is_safe_path(dir, &file, true) {
        return String::new();
    }
    let Ok(meta) = bk_base::os::lstat(&file) else { return String::new() };
    if !meta.is_file() || meta.len() > (FEED_TASTE_MAX_BYTES * 4) as u64 {
        return String::new();
    }
    if bk_base::os::MetadataExt::nlink(&meta) != 1 {
        return String::new();
    }
    let Ok(bytes) = fs::read(&file) else { return String::new() };
    truncate_utf8_bytes(js::trim(&String::from_utf8_lossy(&bytes)), FEED_TASTE_CONTENT_MAX_BYTES)
}

/// Whether the board item is in a space the owner made (`isOwnerBoardItem`).
fn is_owner_board_item(env: &Env, item: &Value) -> bool {
    let Some(space_id) = item.filled("spaceId") else { return true };
    let Some(space) = env.state.docs(Docs::Spaces).iter().find(|space| space.text("id") == Some(space_id)) else { return true };
    let by = if space.at("createdBy").is_null() { space.at("owner") } else { space.at("createdBy") };
    person_of(by) == "owner"
}

/// Whether the item sits in a space of the owner's alone (`privateBoardItem`).
pub fn private_board_item(links: &crate::links::Links, state: &State, item: &Value) -> bool {
    item.filled("spaceId").is_some_and(|space| links.spaces.is_private(state, space))
}

/// What marks a vote as one that was cast on this card as it is now (`voteKey`).
pub fn vote_key(item: &Value) -> String {
    let parts = json!([
        item.at("id").clone(),
        item.at("botId").clone(),
        item.at("spaceId").clone(),
        item.at("title").clone(),
        item.at("category").clone(),
        item.at("rating").clone(),
        item.at("reason").clone()
    ]);
    Sha256::digest(js::stringify(&parts).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Notes a vote for the hill climber when it may train: the owner's own, on a private card, with the pass on
/// (`recordBoardRating`). An edit of the card, a vote while the pass is off or a copy to another space breaks the receipt.
/// Called with the state held.
pub fn record_board_rating(upkeep: &Upkeep, state: &State, item: &Value, person: &str) {
    let Some(bot_id) = item.filled("botId") else { return };
    if person != "owner" || !upkeep.enabled_in(state, Some(bot_id), Some("feed-taste")) || !private_board_item(&upkeep.links, state, item) {
        return;
    }
    let epoch = upkeep.links.policy.epoch();
    let held = upkeep.links.hill.feed_votes(bot_id).filter(|votes| votes.epoch == epoch).map(|votes| votes.rows).unwrap_or_default();
    let mut rows: Vec<(String, String)> = held.into_iter().filter(|(id, _)| Some(id.as_str()) != item.text("id")).collect();
    if json::truthy(item.at("rating")) {
        rows.push((item.text("id").unwrap_or_default().to_owned(), vote_key(item)));
    }
    let skip = rows.len().saturating_sub(300);
    upkeep.links.hill.save_feed_votes(bot_id, FeedVotes { epoch, rows: rows.split_off(skip) });
}

fn extract_keywords(text: &str) -> Vec<String> {
    let cleaned = scrub_text(text, false, &[]);
    if cleaned.is_empty() || is_sensitive_text(&cleaned) {
        return Vec::new();
    }
    let lower = cleaned.to_lowercase();
    KEYWORD
        .find_iter(&lower)
        .flatten()
        .map(|found| found.as_str().to_owned())
        .filter(|word| !STOP_WORDS.contains(&word.as_str()) && !crate::jsre::test(&ONLY_DIGITS, word))
        .collect()
}

/// Counts of words or labels.
#[derive(Default)]
struct Counts(HashMap<String, usize>);

impl Counts {
    fn add(&mut self, key: &str) {
        *self.0.entry(key.to_owned()).or_insert(0) += 1;
    }

    fn get(&self, key: &str) -> usize {
        self.0.get(key).copied().unwrap_or(0)
    }

    fn has(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }

    fn drop_singles(&mut self) {
        self.0.retain(|_, count| *count >= 2);
    }

    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// The most frequent, ties by name (`topEntries`).
    fn top(&self, limit: usize) -> Vec<(&str, usize)> {
        let mut entries: Vec<(&str, usize)> = self.0.iter().map(|(key, count)| (key.as_str(), *count)).collect();
        entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| locale_compare(a.0, b.0)));
        entries.truncate(limit);
        entries
    }
}

/// The owner's own chats with a bot, and the posts that may be talked about in them.
#[derive(Default)]
struct Talk {
    items: HashSet<String>,
    chats: Vec<Rows<Message>>,
}

impl Talk {
    /// The posts of a bot that were talked about.
    fn look(upkeep: &Arc<Upkeep>, bot_id: &str) -> Result<HashSet<String>> {
        Ok(with_env(upkeep, |env| Ok(Self::of(env, bot_id)))?.discussed())
    }

    fn of(env: &Env, bot_id: &str) -> Self {
        // With a policy only votes count.
        if env.policy_on() {
            return Self::default();
        }
        let board = env.state.key("board").as_array().map(Vec::as_slice).unwrap_or_default();
        let items: HashSet<String> = board
            .iter()
            .filter(|item| item.text("botId") == Some(bot_id) && is_owner_board_item(env, item))
            .filter_map(|item| item.text("id"))
            .map(str::to_owned)
            .collect();
        if items.is_empty() {
            return Self::default();
        }
        let chats = env.state.chats().iter().filter(|chat| chat.bot_id == bot_id && chat.bot_ids.is_none() && is_owner_only_chat(env.ground, chat));
        Self { items, chats: chats.map(|chat| chat.messages.clone()).collect() }
    }

    /// The ids of the posts the owner talked about in chats only they read. It goes through all that was ever said in these chats,
    /// so the state must not be held.
    fn discussed(&self) -> HashSet<String> {
        let mut discussed = HashSet::new();
        for messages in &self.chats {
            // The daily due check also runs after a restart. Never put the history
            // into the live cache to answer it, and stop once every id is known.
            for (_, message) in messages.scan_from(0) {
                if let Some(mentions) = message.field("mentions").as_array() {
                    for mention in mentions {
                        if mention.text("kind") == Some("board")
                            && let Some(id) = mention.text("id").filter(|id| self.items.contains(*id))
                        {
                            discussed.insert(id.to_owned());
                        }
                    }
                }
                if let Some(text) = message.text.as_deref().filter(|text| !text.is_empty()) {
                    for id in &self.items {
                        if text.contains(id.as_str()) {
                            discussed.insert(id.clone());
                        }
                    }
                }
                if discussed.len() == self.items.len() {
                    return discussed;
                }
            }
        }
        discussed
    }
}

/// A summary of the owner's taste of at most 1 KiB, from their votes and what they talked about. No line of a chat is kept
/// and nothing sensitive stays (`buildFeedTasteSummary`).
fn build_feed_taste_summary(env: &Env, bot_id: &str, now: i64, discussed: &HashSet<String>) -> String {
    let strict = env.policy_on();
    if strict && !env.links.policy.allows(env.state, bot_id) {
        return String::new();
    }
    let votes = if strict { env.links.hill.feed_votes(bot_id) } else { None };
    let keys: HashSet<String> = match (&votes, strict) {
        (Some(votes), true) if votes.epoch == env.links.policy.epoch() => votes.rows.iter().map(|(_, key)| key.clone()).collect(),
        (_, true) => return String::new(),
        _ => HashSet::new(),
    };
    let board = env.state.key("board").as_array().map(Vec::as_slice).unwrap_or_default();
    let items: Vec<&Value> = board
        .iter()
        .filter(|item| {
            item.text("botId") == Some(bot_id)
                && if strict { private_board_item(env.links, env.state, item) && keys.contains(&vote_key(item)) } else { is_owner_board_item(env, item) }
        })
        .collect();
    // One can be gone from the board since.
    let discussed: HashSet<&str> = items.iter().filter_map(|item| item.text("id")).filter(|id| discussed.contains(*id)).collect();

    let (mut up_count, mut down_count, mut acted_count) = (0usize, 0usize, 0usize);
    let (mut up_topics, mut down_topics, mut up_categories, mut down_categories, mut down_reasons) =
        (Counts::default(), Counts::default(), Counts::default(), Counts::default(), Counts::default());
    let (mut discussed_categories, mut discussed_topics) = (Counts::default(), Counts::default());

    for item in items {
        let category = item.at("category");
        let cat = match category.as_str() {
            Some(text) if !js::trim(text).is_empty() && !is_sensitive_text(text) => js::head(&scrub_text(text, false, &[]), 32).to_owned(),
            _ => String::new(),
        };
        let title_keywords = extract_keywords(item.text("title").unwrap_or_default());
        match item.text("rating") {
            Some("up") => {
                up_count += 1;
                if !cat.is_empty() {
                    up_categories.add(&cat);
                }
                title_keywords.iter().for_each(|word| up_topics.add(word));
            }
            Some("down") => {
                down_count += 1;
                if !cat.is_empty() {
                    down_categories.add(&cat);
                }
                title_keywords.iter().for_each(|word| down_topics.add(word));
                if let Some(bucket) = item.filled("reason").and_then(reason_bucket) {
                    down_reasons.add(bucket);
                }
            }
            _ => {}
        }
        if !strict && (item.text("answer") == Some("yes") || item.at("alert").text("chosen") == Some("take")) {
            acted_count += 1;
        }
        if item.text("id").is_some_and(|id| discussed.contains(id)) && item.text("rating") != Some("down") {
            if !cat.is_empty() {
                discussed_categories.add(&cat);
            }
            title_keywords.iter().for_each(|word| discussed_topics.add(word));
        }
    }

    if up_count + down_count + acted_count + discussed.len() == 0 {
        return String::new();
    }
    if strict {
        // A one-off negative is not a new standing rule.
        for counts in [&mut up_topics, &mut down_topics, &mut up_categories, &mut down_categories, &mut down_reasons] {
            counts.drop_singles();
        }
        if up_topics.is_empty() && down_topics.is_empty() && up_categories.is_empty() && down_categories.is_empty() && down_reasons.is_empty() {
            return String::new();
        }
    }

    let mut lines = vec![
        "# Feed Taste".to_owned(),
        format!("Updated: {}", js::head(&time::iso(now), 10)),
        format!("Signals: {up_count} up, {down_count} down, {acted_count} acted, {} discussed.", discussed.len()),
    ];

    let mut tone: Vec<&str> = Vec::new();
    if down_reasons.get("too_noisy") > 0 {
        tone.push("keep posts brief and lower frequency");
    }
    if down_reasons.get("already_knew") > 0 {
        tone.push("focus on non-obvious updates rather than repeats");
    }
    if down_reasons.get("not_now") > 0 {
        tone.push("wait for actionable timing before surfacing");
    }
    if up_count > down_count && acted_count > 0 {
        tone.push("concrete next steps earn engagement");
    }
    if !tone.is_empty() {
        lines.push("## Tone".into());
        lines.push(format!("- {}.", tone.join("; ")));
    }

    let prefer_cats: Vec<&str> = up_categories.top(4).into_iter().map(|(key, _)| key).collect();
    let prefer_topics: Vec<&str> = up_topics.top(6).into_iter().filter(|(key, _)| !down_topics.has(key)).map(|(key, _)| key).collect();
    let mut discussed_labels: Vec<&str> = discussed_categories.top(3).into_iter().map(|(key, _)| key).collect();
    discussed_labels.extend(discussed_topics.top(4).into_iter().filter(|(key, _)| !down_topics.has(key)).map(|(key, _)| key));
    discussed_labels.truncate(4);
    if !prefer_cats.is_empty() || !prefer_topics.is_empty() || !discussed_labels.is_empty() {
        lines.push("## More of".into());
        if !prefer_cats.is_empty() {
            lines.push(format!("- Categories: {}", prefer_cats.join(", ")));
        }
        if !prefer_topics.is_empty() {
            lines.push(format!("- Topics: {}", prefer_topics.join(", ")));
        }
        if !discussed_labels.is_empty() {
            lines.push(format!("- Often discussed: {}", discussed_labels.join(", ")));
        }
    }

    let avoid_cats: Vec<&str> =
        down_categories.top(4).into_iter().filter(|(key, _)| down_categories.get(key) > up_categories.get(key)).map(|(key, _)| key).collect();
    let avoid_topics: Vec<&str> = down_topics.top(6).into_iter().filter(|(key, _)| down_topics.get(key) > up_topics.get(key)).map(|(key, _)| key).collect();
    let top_reasons: Vec<String> =
        down_reasons.top(3).into_iter().map(|(key, count)| format!("{} ({count})", down_reason_label(key).unwrap_or("undefined"))).collect();
    if !avoid_cats.is_empty() || !avoid_topics.is_empty() || !top_reasons.is_empty() {
        lines.push("## Less of".into());
        if !avoid_cats.is_empty() {
            lines.push(format!("- Categories: {}", avoid_cats.join(", ")));
        }
        if !avoid_topics.is_empty() {
            lines.push(format!("- Topics: {}", avoid_topics.join(", ")));
        }
        if !top_reasons.is_empty() {
            lines.push(format!("- Downvote reasons: {}", top_reasons.join(", ")));
        }
    }
    normalize_feed_taste_text(&lines.join("\n"))
}

/// [`build_feed_taste_summary`] for a host that holds no state.
pub fn feed_taste_summary(upkeep: &std::sync::Arc<Upkeep>, bot_id: &str, now: i64) -> Result<String> {
    let discussed = Talk::look(upkeep, bot_id)?;
    with_copy(upkeep, |env| Ok(build_feed_taste_summary(env, bot_id, now, &discussed)))
}

// ── ideas-retire ──────────────────────────────────────────────────────────────────────────────────

/// Why an open idea is retired now, if it is (`retirementReason`).
fn retirement_reason(env: &Env, item: &Value, now: i64) -> Option<&'static str> {
    if item.text("kind") != Some("idea") || item.text("status") != Some("open") {
        return None;
    }
    let finite = |key: &str| item.at(key).as_f64().filter(|number| number.is_finite());
    if finite("expiresAt").is_some_and(|at| at <= now as f64) {
        return Some("expired");
    }
    if json::truthy(item.at("autoRetirePaused")) {
        return None;
    }
    if json::truthy(item.at("linkedTaskId"))
        && let Some(task) = env.state.docs(Docs::Tasks).iter().find(|task| task.at("id") == item.at("linkedTaskId"))
    {
        let status = if task.at("status").is_null() { String::new() } else { js::string(task.at("status")).to_lowercase() };
        match status.as_str() {
            "done" => return Some("task_done"),
            "archived" | "cancelled" | "canceled" => return Some("task_cancelled"),
            _ => {}
        }
    }
    if finite("linkedEventAt").is_some_and(|at| at <= now as f64) {
        return Some("event_passed");
    }
    None
}

/// The open ideas of a bot in the owner's spaces that are to be retired, with why.
fn retirable<'a>(env: &'a Env, bot_id: &str, now: i64) -> Vec<(&'a Value, &'static str)> {
    let board = env.state.key("board").as_array().map(Vec::as_slice).unwrap_or_default();
    board
        .iter()
        .filter(|item| item.text("botId") == Some(bot_id) && is_owner_board_item(env, item))
        .filter_map(|item| Some((item, retirement_reason(env, item, now)?)))
        .collect()
}

/// Retires ideas that expired or whose task or event is over.
pub struct IdeasRetire;

impl Pass for IdeasRetire {
    fn id(&self) -> &str {
        "ideas-retire"
    }

    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }

    fn cadence(&self) -> Cadence {
        Cadence::Daily
    }

    fn uses_model(&self) -> bool {
        false
    }

    fn due<'a>(&'a self, due: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async move {
            let Some(bot_id) = due.bot_id.filter(|id| !id.is_empty()) else { return Ok(false) };
            with_env(due.upkeep, |env| Ok(!retirable(env, bot_id, due.now).is_empty()))
        })
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let Some(bot_id) = ctx.bot_id.as_deref().filter(|id| !id.is_empty()) else { return Ok(None) };
            with_env(&ctx.upkeep, |env| {
                let ops: Vec<Value> = retirable(env, bot_id, ctx.now)
                    .into_iter()
                    .map(|(item, reason)| {
                        let mut op = json!({"kind": "board-retire", "id": item.at("id").clone()});
                        let expected = if item.at("updatedAt").is_null() { item.at("createdAt") } else { item.at("updatedAt") };
                        if !expected.is_null() {
                            op["expectedUpdatedAt"] = expected.clone();
                        }
                        op["patch"] = json!({"status": "retired", "retiredAt": ctx.now, "retiredReason": reason});
                        op
                    })
                    .collect();
                if ops.is_empty() {
                    return Ok(None);
                }
                let plural = if ops.len() == 1 { "" } else { "s" };
                Ok(Some(json!({"summary": format!("Retired {} idea{plural}", ops.len()), "workspaceOps": ops})))
            })
        })
    }
}

// ── feed-taste ────────────────────────────────────────────────────────────────────────────────────

/// Whether the new summary says nothing the file does not (`Updated:` aside).
fn same_taste(summary: &str, existing: &str) -> bool {
    let without_date = |text: &str| js::trim(&UPDATED_LINE.replace(text, "")).to_owned();
    js::trim(summary) == js::trim(existing) || (!existing.is_empty() && without_date(summary) == without_date(existing))
}

/// Writes the taste summary.
pub struct FeedTaste;

impl FeedTaste {
    fn change(upkeep: &Arc<Upkeep>, bot_id: &str, now: i64) -> Result<Option<String>> {
        let discussed = Talk::look(upkeep, bot_id)?;
        with_copy(upkeep, |env| {
            let summary = build_feed_taste_summary(env, bot_id, now, &discussed);
            let existing = read_feed_taste(&env.dir(), bot_id);
            Ok(if (summary.is_empty() && existing.is_empty()) || same_taste(&summary, &existing) { None } else { Some(summary) })
        })
    }
}

impl Pass for FeedTaste {
    fn id(&self) -> &str {
        "feed-taste"
    }

    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }

    fn cadence(&self) -> Cadence {
        Cadence::Daily
    }

    fn uses_model(&self) -> bool {
        false
    }

    fn due<'a>(&'a self, due: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async move {
            let Some(bot_id) = due.bot_id.filter(|id| is_bot_id(id)) else { return Ok(false) };
            Ok(Self::change(due.upkeep, bot_id, due.now)?.is_some())
        })
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let Some(bot_id) = ctx.bot_id.as_deref().filter(|id| is_bot_id(id)) else { return Ok(None) };
            let Some(summary) = Self::change(&ctx.upkeep, bot_id, ctx.now)? else { return Ok(None) };
            let content = if summary.is_empty() { String::new() } else { format!("{}\n", js::trim_end(&summary)) };
            let said = format!("Updated {FEED_TASTE_FILE} ({} B)", content.len());
            Ok(Some(json!({
                "summary": said.clone(),
                "targets": [{"path": format!("memory/{bot_id}/{FEED_TASTE_FILE}"), "op": "replace", "content": content, "summary": said}],
            })))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_taste_file_that_has_another_name_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        let memory = dir.path().join("memory").join("bot-1");
        std::fs::create_dir_all(&memory).unwrap();
        std::fs::write(memory.join(FEED_TASTE_FILE), "Short reads.").unwrap();
        assert_eq!(read_feed_taste(dir.path(), "bot-1"), "Short reads.");
        std::fs::hard_link(memory.join(FEED_TASTE_FILE), dir.path().join("elsewhere.md")).unwrap();
        assert_eq!(read_feed_taste(dir.path(), "bot-1"), "");
    }
}
