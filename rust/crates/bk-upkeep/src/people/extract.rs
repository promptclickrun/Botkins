//! What the `people` pass reads: the owner's own words and the daily notes, and the people and groups it
//! finds in them (`collectOwnerInputs`, `extractCandidatesFromText` of `upkeep-people.mjs`).

use std::{collections::HashMap, sync::LazyLock};

use bk_base::{Json, Result, Value, js, json};
use bk_memory::{
    access::{build_forgotten_suppression_index, is_daily_entry_suppressed},
    files::{list_memory_bot_ids, read_all_bank_entries, read_bot_daily_entries},
    guard::{ENTRY_MAX, SENSITIVE_CONFIDENCE_MIN, is_bot_id, is_child_relation, is_owner_only_chat},
    people::{has_colliding_slug, is_record_in_bot_scope, visible_entries_for_bot},
    val::is_live_entry,
};
use fancy_regex::Regex;

use crate::{
    jsre::{re, test},
    memory::{Env, owner_lines, owner_typed},
    runner::bot_written,
};

const RELATION_WORDS: &str = "spouse|partner|wife|husband|fiance|fiancee|child|kid|son|daughter|toddler|baby|mother|mom|mama|father|dad|papa|parent|sibling|brother|sister|grandma|grandpa|grandmother|grandfather|aunt|uncle|cousin|in-law|friend|best friend|close friend|mentor|manager|boss|cofounder|co-founder|teammate|colleague|coworker|direct report|assistant|doctor|therapist|coach|neighbor|client|vendor";

static MY_RELATION: LazyLock<Regex> =
    LazyLock::new(|| re(&format!(r"\b(?:[Mm]y|[Oo]ur)\s+({RELATION_WORDS})\s+([A-Z][a-zA-Z'’-]{{1,28}}(?:\s+[A-Z][a-zA-Z'’-]{{1,28}})?)\b"), ""));
static IS_MY_RELATION: LazyLock<Regex> =
    LazyLock::new(|| re(&format!(r"\b([A-Z][a-zA-Z'’-]{{1,28}}(?:\s+[A-Z][a-zA-Z'’-]{{1,28}})?)\s+is\s+(?:my|our)\s+({RELATION_WORDS})\b"), ""));
static ALIAS_PAREN: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b([A-Z][a-zA-Z'’-]{1,28}(?:\s+[A-Z][a-zA-Z'’-]{1,28})?)\s*\((?:aka|a\.k\.a\.|also\s+called|nickname|nicknamed|called)\s+([A-Za-z][a-zA-Z'’-]{1,28}(?:\s+[A-Za-z][a-zA-Z'’-]{1,28})?)\)",
        "i",
    )
});
static GOES_BY: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r#"\b([A-Z][a-zA-Z'’-]{1,28}(?:\s+[A-Z][a-zA-Z'’-]{1,28})?)\s+(?:also\s+)?(?:goes\s+by|is\s+also\s+called|prefers\s+to\s+be\s+called)\s+["'“]?([A-Za-z][a-zA-Z'’-]{1,28})["'”]?\b"#,
        "",
    )
});
static GROUP: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(?:[Mm]y|[Oo]ur|[Tt]he)\s+(book club|running club|study group|design team|engineering team|product team|ops team|team|group|club|band|crew|committee|family)\s+(?:called\s+|named\s+)?([A-Z][A-Za-z0-9'’-]*(?:\s+[A-Z][A-Za-z0-9'’-]*){0,3})\b",
        "",
    )
});
static NAMED_GROUP_SUFFIX: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b([A-Z][A-Za-z0-9'’-]*(?:\s+[A-Z][A-Za-z0-9'’-]*){0,2})\s+(team|club|group|crew|committee|guild)\b", ""));
static SENTENCE_BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"(?<=[.!?])\s+|\n+", ""));
static SPACES: LazyLock<Regex> = LazyLock::new(|| re(r"\s+", ""));
static NEWLINES: LazyLock<Regex> = LazyLock::new(|| re(r"\r\n?", ""));

const STOP_NAMES: &[&str] = &[
    "i",
    "me",
    "my",
    "we",
    "our",
    "you",
    "your",
    "he",
    "she",
    "they",
    "it",
    "the",
    "a",
    "an",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
    "today",
    "tomorrow",
    "yesterday",
    "botkins",
    "assistant",
    "owner",
    "user",
];

/// Whether a lower-cased name is one that never names anybody.
pub(crate) fn is_stop_name(name: &str) -> bool {
    STOP_NAMES.contains(&name)
}

fn plausible(raw: &str) -> bool {
    let text = js::trim(raw);
    if js::len(text) < 2 || js::len(text) > 60 {
        return false;
    }
    let words: Vec<&str> = SPACES.split(text).flatten().collect();
    words.len() <= 3 && !words.iter().all(|word| is_stop_name(&word.to_lowercase()))
}

/// The sentences of a text that are long enough to hold a fact.
pub(crate) fn split_sentences(text: &str) -> Vec<String> {
    let text = NEWLINES.replace_all(text, "\n");
    let mut out = Vec::new();
    let mut from = 0;
    let mut pieces: Vec<&str> = Vec::new();
    for found in SENTENCE_BREAK.find_iter(&text).flatten() {
        pieces.push(&text[from..found.start()]);
        from = found.end();
    }
    pieces.push(&text[from..]);
    for piece in pieces {
        let sentence = js::trim(&SPACES.replace_all(piece, " ")).to_owned();
        if (6..=ENTRY_MAX).contains(&js::len(&sentence)) {
            out.push(sentence);
        }
    }
    out
}

/// What a text says of a person or a group.
#[derive(Clone, Debug, Default)]
pub(crate) struct Candidate {
    pub entity_type: &'static str,
    pub slug: Option<String>,
    pub name: String,
    pub relation: String,
    pub is_child: bool,
    pub aliases: Vec<String>,
    pub fact: String,
    pub explicit_relation: bool,
}

/// A name the owner already has a page for, and the page.
#[derive(Clone)]
pub(crate) struct Known {
    pub entity_type: &'static str,
    pub slug: String,
    pub record: Value,
}

/// Names a bot may see, in the order they were found. The first record of a name keeps it.
#[derive(Default)]
pub(crate) struct Lookup {
    order: Vec<(String, Known)>,
    seen: HashMap<String, usize>,
}

impl Lookup {
    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }
}

/// Where the entries of a page are kept while a pass works.
pub(crate) type Pages = HashMap<String, Vec<Value>>;

fn page_key(entity_type: &str, slug: &str) -> String {
    format!("{entity_type}:{slug}")
}

/// The entries of a page, read once.
pub(crate) fn load<'p>(env: &Env, pages: &'p mut Pages, entity_type: &str, slug: &str) -> Result<&'p mut Vec<Value>> {
    let key = page_key(entity_type, slug);
    if !pages.contains_key(&key) {
        let entries = bk_memory::people::read_entity_entries(&env.dir(), entity_type, slug).map_err(bk_base::Error::new)?;
        pages.insert(key.clone(), entries);
    }
    Ok(pages.get_mut(&key).unwrap_or_else(|| unreachable!("it was just put in")))
}

/// Whether a bot may see a page of the index.
pub(crate) fn can_see(env: &Env, pages: &mut Pages, bot_id: &str, entity_type: &str, record: &Value, all_rows: &[Value]) -> Result<bool> {
    let slug = record.text("slug").unwrap_or_default();
    let colliding = has_colliding_slug(all_rows, slug);
    if colliding && !is_record_in_bot_scope(env.ground, bot_id, entity_type, record, all_rows, "bot").map_err(bk_base::Error::new)? {
        return Ok(false);
    }
    let entries = load(env, pages, entity_type, slug)?.clone();
    Ok(visible_entries_for_bot(env.ground, bot_id, entity_type, Some(record), &entries, "bot", colliding).map_err(bk_base::Error::new)?.visible)
}

/// The people and groups a bot may see, by every name they have.
pub(crate) fn known_lookup(env: &Env, pages: &mut Pages, bot_id: &str, people: &[Value], groups: &[Value]) -> Result<Lookup> {
    let mut lookup = Lookup::default();
    for (entity_type, rows) in [("person", people), ("group", groups)] {
        for record in rows {
            if !can_see(env, pages, bot_id, entity_type, record, rows)? {
                continue;
            }
            let names = std::iter::once(record.at("name")).chain(record.list("aliases")).filter_map(Value::as_str).filter(|name| js::len(js::trim(name)) >= 2);
            for name in names {
                let key = js::trim(name).to_lowercase();
                if is_stop_name(&key) || lookup.seen.contains_key(&key) {
                    continue;
                }
                lookup.seen.insert(key.clone(), lookup.order.len());
                lookup.order.push((key, Known { entity_type, slug: record.text("slug").unwrap_or_default().to_owned(), record: record.clone() }));
            }
        }
    }
    Ok(lookup)
}

fn captures_of<'t>(regex: &Regex, text: &'t str) -> Vec<Vec<&'t str>> {
    regex.captures_iter(text).flatten().map(|caps| (1..caps.len()).map(|at| caps.get(at).map_or("", |group| group.as_str())).collect()).collect()
}

/// The people, groups and aliases a text states, and the known ones it mentions.
pub(crate) fn extract_candidates(text: &str, known: &Lookup) -> Vec<Candidate> {
    // Each explicit form above needs at least one of these literals. Known
    // names can appear on their own, so they always get the full check.
    static EXPLICIT: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"[Mm]y|[Oo]ur|\(|goes|called|team|club|group|crew|committee|guild|band|family").unwrap());
    if known.is_empty() && !EXPLICIT.is_match(text) {
        return Vec::new();
    }
    let mut extracted = Vec::new();
    for sentence in split_sentences(text) {
        let mut explicit = false;
        for found in captures_of(&MY_RELATION, &sentence) {
            let (relation, name) = (js::trim(found[0]).to_lowercase(), js::trim(found[1]).to_owned());
            if !plausible(&name) {
                continue;
            }
            explicit = true;
            extracted.push(Candidate {
                entity_type: "person",
                is_child: is_child_relation(Some(&relation), false),
                name,
                relation,
                fact: sentence.clone(),
                explicit_relation: true,
                ..Candidate::default()
            });
        }
        for found in captures_of(&IS_MY_RELATION, &sentence) {
            let (name, relation) = (js::trim(found[0]).to_owned(), js::trim(found[1]).to_lowercase());
            if !plausible(&name) {
                continue;
            }
            explicit = true;
            extracted.push(Candidate {
                entity_type: "person",
                is_child: is_child_relation(Some(&relation), false),
                name,
                relation,
                fact: sentence.clone(),
                explicit_relation: true,
                ..Candidate::default()
            });
        }
        for regex in [&*ALIAS_PAREN, &*GOES_BY] {
            for found in captures_of(regex, &sentence) {
                let (name, alias) = (js::trim(found[0]).to_owned(), js::trim(found[1]).to_owned());
                if !plausible(&name) || !plausible(&alias) || name.to_lowercase() == alias.to_lowercase() {
                    continue;
                }
                explicit = true;
                extracted.push(Candidate { entity_type: "person", name, aliases: vec![alias], fact: sentence.clone(), ..Candidate::default() });
            }
        }
        for found in captures_of(&GROUP, &sentence) {
            let (kind, name) = (js::trim(found[0]).to_lowercase(), js::trim(found[1]).to_owned());
            if !plausible(&name) {
                continue;
            }
            explicit = true;
            extracted.push(Candidate { entity_type: "group", name, relation: kind, fact: sentence.clone(), explicit_relation: true, ..Candidate::default() });
        }
        for found in captures_of(&NAMED_GROUP_SUFFIX, &sentence) {
            let (prefix, suffix) = (js::trim(found[0]).to_owned(), js::trim(found[1]).to_lowercase());
            if !plausible(&prefix) || is_stop_name(&prefix.to_lowercase()) {
                continue;
            }
            explicit = true;
            extracted.push(Candidate {
                entity_type: "group",
                name: format!("{prefix} {suffix}"),
                relation: suffix,
                aliases: vec![prefix],
                fact: sentence.clone(),
                explicit_relation: true,
                ..Candidate::default()
            });
        }
        if !explicit && !known.is_empty() {
            for (token, info) in &known.order {
                let pattern = format!("(?<![a-zA-Z0-9]){}(?![a-zA-Z0-9])", fancy_regex::escape(token));
                if !test(&re(&pattern, "i"), &sentence) {
                    continue;
                }
                extracted.push(Candidate {
                    entity_type: info.entity_type,
                    slug: Some(info.slug.clone()),
                    name: info.record.text("name").unwrap_or_default().to_owned(),
                    relation: match info.record.at("relation") {
                        Value::Null => String::new(),
                        other => js::string(other),
                    },
                    is_child: bk_base::json::truthy(info.record.at("isChild")),
                    fact: if js::len(&sentence) >= 12 { sentence.clone() } else { String::new() },
                    ..Candidate::default()
                });
            }
        }
    }
    extracted
}

/// Where a sentence came from.
#[derive(Clone)]
pub(crate) struct Input {
    pub chat: bool,
    pub bot_id: String,
    pub time: i64,
    pub text: String,
    pub source: Value,
    pub daily: Option<Value>,
    pub explicit_owner: bool,
}

fn set(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

fn allowed(env: &Env, bot_id: &str) -> bool {
    let mut local = env.ground.bots().iter().filter(|bot| !set(&bot.field("remote")) && is_bot_id(&bot.id)).peekable();
    (local.peek().is_none() || local.any(|bot| bot.id == bot_id)) && (!env.policy_on() || env.upkeep.enabled_in(env.state, Some(bot_id), Some("people")))
}

/// One page, from the back until the previous pass. Return the exclusive
/// end of the next page, or zero. The visitor cannot retain a transcript.
pub(crate) fn owner_page(env: &Env, chat: &bk_state::Chat, range: std::ops::Range<usize>, since: i64, mut visit: impl FnMut(usize, i64, &str)) -> usize {
    if !is_owner_only_chat(env.ground, chat) {
        return 0;
    }
    if ["taskId", "scheduleId", "panelId", "workflowId", "temporary", "helper", "subagent", "hostDispatch", "channel"].iter().any(|key| set(&chat.field(key))) {
        return 0;
    }
    let bot_id = chat.bot_id.as_str();
    if !is_bot_id(bot_id) || !allowed(env, bot_id) {
        return 0;
    }
    let reviewable = env.links.hill.review_filter(env.state, bot_id);

    let end = range.end.min(chat.messages.len());
    let start = end.saturating_sub(128).max(range.start).min(end);
    let rows = chat.messages.read_window(start, end);
    for (offset, row) in rows.iter().enumerate().rev() {
        let message = row.as_ref();
        let index = start + offset;
        if message.role != "user" || !reviewable(chat, message) {
            continue;
        }
        if ["automatic", "proactiveRunId", "proactive", "scheduled"].iter().any(|key| set(&message.field(key))) {
            continue;
        }
        if message.extra.at("author").filled("memberId").is_some_and(|member| member != "owner") {
            continue;
        }
        let other = |key: &str, allowed: &[&str]| {
            let value = message.field(key);
            set(&value) && !value.as_str().is_some_and(|text| allowed.contains(&text))
        };
        if other("sender", &["owner", "local", "me"]) || other("from", &["owner"]) {
            continue;
        }
        let time = message.time.unwrap_or(0);
        if time <= 0 || (since > 0 && time <= since) {
            continue;
        }
        let missing;
        let run = match message.run_id.as_deref().and_then(|id| env.ground.run(id)) {
            Some(run) => run,
            None => {
                missing = bk_state::Run { id: message.run_id.clone().unwrap_or_else(|| "msg".into()), ..Default::default() };
                &missing
            }
        };
        if bot_written(chat, run, message, false).is_some() || !owner_typed(message) {
            continue;
        }
        let text = owner_lines(message.text.as_deref().unwrap_or_default()).join("\n");
        if text.is_empty() {
            continue;
        }

        visit(index, time, &text);
    }
    start
}

pub(crate) fn daily_inputs(env: &Env, since: i64) -> Vec<Input> {
    let mut inputs = Vec::new();
    let all_bank = read_all_bank_entries(&env.dir());
    let policy = env.policy_on();

    for bot_id in list_memory_bot_ids(&env.dir()) {
        if !allowed(env, &bot_id) {
            continue;
        }
        let suppression = build_forgotten_suppression_index(&all_bank, &bot_id, Some(env.ground));
        for entry in read_bot_daily_entries(&env.dir(), &bot_id, None, None) {
            if policy && entry.number("learningEpoch") != Some(env.links.policy.epoch() as f64) {
                continue;
            }
            if !is_live_entry(&entry) || is_daily_entry_suppressed(&entry, Some(&suppression)) {
                continue;
            }
            let stamp = ["observedAt", "createdAt"].iter().find_map(|key| entry.get(key).filter(|value| !value.is_null())).map_or(0.0, js::to_number);
            if !stamp.is_finite() || stamp <= 0.0 || (since > 0 && stamp <= since as f64) {
                continue;
            }
            inputs.push(Input {
                chat: false,
                bot_id: bot_id.clone(),
                time: stamp as i64,
                text: entry.text("text").unwrap_or_default().to_owned(),
                source: json!({"type": "derived", "from": [entry.at("id").clone()]}),
                explicit_owner: entry.number("confidence").is_some_and(|confidence| confidence >= SENSITIVE_CONFIDENCE_MIN)
                    && entry.at("source").text("type") == Some("chat"),
                daily: Some(entry),
            });
        }
    }
    inputs.sort_by_key(|input| input.time);
    inputs
}
