//! What a suggestion is made of, how it is judged, and what the person's thumbs teach.
//!
//! Follows `proactive-learning.mjs`. A proactive skill is a reusable way to turn particular sources into a
//! suggestion; recipe labels are feedback data, never steps to run or permissions. Everything here is pure except
//! [`evaluate_suggestions`], which waits for the audit of the citations.

use std::collections::HashMap;
use std::sync::LazyLock;

use bk_base::{Error, Json, JsonMut, Map, Value, js, json};
use bk_memory::guard::{is_precise_location_text, is_sensitive_text, scrub_text};
use regex::Regex;

use crate::util::{num, same, unique};
use crate::verifier::{Reads, Verify, copies_record, verify_suggestions};

/// How a source reads in a recipe label.
fn source_words(source: &str) -> &str {
    match source {
        "goal" => "open goals",
        "memory" => "saved memory",
        "chat" => "past conversations",
        "signal" => "Botkins activity",
        "live" => "a connected source",
        other => other,
    }
}

const MIN_RATINGS: usize = 6;
const PROMOTION_MARGIN: f64 = 0.005;
/// Delivered suggestions kept. Quiet checks do not evict feedback.
pub const WINDOW: usize = 80;

/// A short fingerprint of a text (the first 20 hex digits of its SHA-256).
pub fn digest(text: &str) -> String {
    crate::util::digest(text)
}

/// The words of a text, lowercase, for comparing wording: letters and numbers only, one space between.
pub fn normalized(text: &str) -> String {
    static OTHER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]+").expect("a fixed pattern"));
    js::trim(&OTHER.replace_all(&text.to_lowercase(), " ")).to_owned()
}

fn probability(p: f64) -> f64 {
    p.clamp(0.02, 0.98)
}

/// Which occurrence of a due reminder it is, by key and time.
pub type Occurrence<'a> = dyn Fn(&str, &str) -> Option<Value> + Sync + 'a;
/// Remembers which records an alert rests on.
pub type Binder<'a> = dyn Fn(&[String], &[Value]) + Sync + 'a;

type Weights = Vec<(String, f64)>;

fn weights_of(value: &Value) -> Weights {
    value.as_object().map(|fields| fields.iter().map(|(name, weight)| (name.clone(), weight.as_f64().unwrap_or(0.0))).collect()).unwrap_or_default()
}

fn weight(weights: &Weights, name: &str) -> f64 {
    weights.iter().find(|(own, _)| own == name).map_or(0.0, |(_, weight)| *weight)
}

fn weights_value(weights: &Weights) -> Value {
    Value::Object(weights.iter().map(|(name, weight)| (name.clone(), num(*weight))).collect())
}

struct Row<'a> {
    features: Vec<&'a str>,
    up: bool,
}

fn loss(examples: &[Row], weights: &Weights) -> f64 {
    let sum = examples.iter().fold(0.0, |sum, row| {
        let prediction = row.features.iter().fold(0.5, |p, name| p + weight(weights, name) * 0.05);
        let miss = probability(prediction) - if row.up { 1.0 } else { 0.0 };
        sum + miss * miss
    });
    sum / examples.len() as f64
}

/// Coordinate hill climbing on mean squared prediction error. Takes the single best improving neighbour each step.
/// Validates the finished policy once on the newest third. Replays from the prior when votes change, so replacing
/// or removing a vote undoes its effect. Gives `{weights, evaluation}`.
pub fn fit_policy(history: &[Value], incumbent: &Value) -> Value {
    let rated: Vec<Row> = history
        .iter()
        .filter(|row| matches!(row.text("vote"), Some("up" | "down")))
        .map(|row| Row { features: row.list("features").iter().filter_map(Value::as_str).collect(), up: row.text("vote") == Some("up") })
        .collect();
    if rated.len() < MIN_RATINGS {
        return json!({"weights": {}, "evaluation": null});
    }
    let split = rated.len() * 2 / 3;
    let (training, validation) = rated.split_at(split);
    let mut axes: Vec<&str> = Vec::new();
    for row in training {
        for name in &row.features {
            if !axes.contains(name) {
                axes.push(name);
            }
        }
    }
    axes.retain(|name| training.iter().filter(|row| row.features.contains(name)).count() >= 2);
    let objective = |weights: &Weights| loss(training, weights) + 0.002 * weights.iter().fold(0.0, |sum, (_, n)| sum + n * n);
    let mut weights: Weights = Vec::new();
    let mut best = objective(&weights);
    loop {
        let mut next: Option<Weights> = None;
        for name in &axes {
            for delta in [-1.0, 1.0] {
                let n = weight(&weights, name) + delta;
                if n.abs() > 4.0 {
                    continue;
                }
                let mut candidate = weights.clone();
                match candidate.iter_mut().find(|(own, _)| own == name) {
                    Some(slot) => slot.1 = n,
                    None => candidate.push(((*name).to_owned(), n)),
                }
                let value = objective(&candidate);
                if value < best - 1e-6 {
                    best = value;
                    next = Some(candidate);
                }
            }
        }
        match next {
            Some(next) => weights = next,
            None => break,
        }
    }
    let incumbent = weights_of(incumbent);
    let baseline = loss(validation, &Vec::new());
    let challenger = loss(validation, &weights);
    let previous = loss(validation, &incumbent);
    let keep_previous = previous + PROMOTION_MARGIN < baseline;
    let promoted = challenger + PROMOTION_MARGIN < if keep_previous { previous } else { baseline };
    let chosen = if promoted {
        weights_value(&weights)
    } else if keep_previous {
        weights_value(&incumbent)
    } else {
        json!({})
    };
    json!({
        "weights": chosen,
        "evaluation": {"trained": training.len(), "tested": validation.len(), "baseline": num(baseline), "previous": num(previous), "challenger": num(challenger), "promoted": promoted},
    })
}

fn recipe_key(method: &Value, sources: &Value, steps: &Value) -> String {
    digest(&js::stringify(&json!([method, sources, steps])))
}

fn recipe_label(method: &str, sources: &[Value], steps: &[Value]) -> String {
    let mut label = method.to_owned();
    if !sources.is_empty() {
        let words: Vec<String> =
            sources.iter().map(|source| source.as_str().map_or_else(|| js::string(source), |source| source_words(source).to_owned())).collect();
        label += &format!(" from {}", words.join(" and "));
    }
    if !steps.is_empty() {
        label += &format!(" · {}", steps.iter().map(js::string).collect::<Vec<_>>().join(" → "));
    }
    label
}

/// Identical recipes merge across runs. Two independent votes with a two-vote lead promote or retire one. A
/// changed vote or an aging example can bring it back to trial.
pub fn skill_catalog(history: &[Value]) -> Vec<Value> {
    let mut recipes: Vec<(String, Map)> = Vec::new();
    for row in history {
        let method = row.at("method");
        if !bk_base::json::truthy(method) {
            continue;
        }
        let steps = if row.has("steps") && !row.at("steps").is_null() { row.at("steps").clone() } else { json!([]) };
        let key = recipe_key(method, row.at("sources"), &steps);
        let at = match recipes.iter().position(|(own, _)| *own == key) {
            Some(at) => at,
            None => {
                let label = recipe_label(method.as_str().unwrap_or_default(), row.list("sources"), steps.as_array().map_or(&[], Vec::as_slice));
                let mut recipe = Map::new();
                for (name, value) in [
                    ("key", json!(key)),
                    ("method", method.clone()),
                    ("sources", row.at("sources").clone()),
                    ("steps", steps.clone()),
                    ("label", json!(label)),
                    ("up", json!(0)),
                    ("down", json!(0)),
                ] {
                    recipe.insert(name.into(), value);
                }
                recipes.push((key.clone(), recipe));
                recipes.len() - 1
            }
        };
        if let Some(vote @ ("up" | "down")) = row.text("vote") {
            let count = recipes[at].1.get(vote).and_then(Value::as_i64).unwrap_or(0);
            recipes[at].1.insert(vote.into(), json!(count + 1));
        }
    }
    recipes
        .into_iter()
        .map(|(_, mut recipe)| {
            let (up, down) = (recipe.get("up").and_then(Value::as_i64).unwrap_or(0), recipe.get("down").and_then(Value::as_i64).unwrap_or(0));
            recipe.insert(
                "status".into(),
                json!(if up - down >= 2 {
                    "preferred"
                } else if down - up >= 2 {
                    "retired"
                } else {
                    "trial"
                }),
            );
            Value::Object(recipe)
        })
        .collect()
}

/// A text that fits the limit (in UTF-16 units, trimmed); empty when it is no text or is longer.
pub fn short_text(value: &Value, limit: usize) -> String {
    match value.as_str() {
        Some(text) if js::len(js::trim(text)) <= limit => js::trim(text).to_owned(),
        _ => String::new(),
    }
}

fn invalid_packet() -> Error {
    Error::coded("INVALID_PROACTIVE_PACKET", "The model didn't return a list of proactive suggestions. The next check can try again.")
}

/// Whether a text looks like a piece of a packet: braces, a fence, a list opening, or one of the packet's fields.
fn fragment(text: &str) -> bool {
    // JavaScript reads `\s` and the `i` flag its own way: whitespace is `js::is_space`, and only ASCII letters fold.
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"^[ \t\n\r\x0B\x0C\u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]*\[|["'](?:notify|prompt|candidates|offer|alternative|refs|action)["'][ \t\n\r\x0B\x0C\u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]*:"#).expect("a fixed pattern")
    });
    text.contains(['{', '}']) || text.contains("```") || PATTERN.is_match(&text.to_ascii_lowercase())
}

/// The proposals in a model's reply. Broken JSON can contain private action prompts or a decision to stay quiet, so
/// anything that looks like a piece of a packet is refused as a whole. Gives `{candidates, revisit?, notify?}`.
pub fn proposals_from(reply: &Value) -> Result<Value, Error> {
    let silent = |text: &str| js::trim(text).is_empty() || js::trim(text) == "[SILENT]";
    if reply.is_null() || reply.as_str().is_some_and(silent) {
        return Ok(json!({"candidates": []}));
    }
    let Some(text) = reply.as_str() else { return Err(invalid_packet()) };
    let Some(packet) = crate::model_json::parse_model_json(text, None) else {
        if fragment(text) {
            return Err(invalid_packet());
        }
        return Ok(json!({"candidates": [{"text": text}]}));
    };
    let (candidates, revisit, notify) = (packet.at("candidates"), packet.get("revisit"), packet.get("notify"));
    let list: Vec<Value> = match candidates {
        Value::Array(items) => items.clone(),
        Value::Null => vec![packet.clone()],
        other => vec![other.clone()],
    };
    let answer = |list: &[Value]| {
        let mut out = Map::new();
        out.insert("candidates".into(), Value::Array(list.to_vec()));
        if let Some(revisit) = revisit {
            out.insert("revisit".into(), revisit.clone());
        }
        Value::Object(out)
    };
    if notify == Some(&Value::Bool(false)) {
        let declined: Vec<Value> = list
            .iter()
            .map(|candidate| {
                let mut own = match candidate {
                    Value::String(text) => json!({"text": text}),
                    Value::Object(_) => candidate.clone(),
                    Value::Array(items) => Value::Object(items.iter().enumerate().map(|(at, item)| (at.to_string(), item.clone())).collect()),
                    _ => json!({}),
                };
                own.put("notify", false);
                own
            })
            .collect();
        let mut out = answer(&declined);
        out.put("notify", false);
        return Ok(out);
    }
    let bad_notify = |candidate: &Value| candidate.has("notify") && !candidate.at("notify").is_boolean();
    if bad_notify(&packet) || list.iter().any(bad_notify) {
        return Err(invalid_packet());
    }
    if list.iter().any(|candidate| candidate.as_str().is_some_and(|text| fragment(text) && js::trim(text) != "[SILENT]")) {
        return Err(invalid_packet());
    }
    let mut malformed: Vec<&Value> = Vec::new();
    for candidate in &list {
        if candidate.flag("notify") == Some(false) {
            continue;
        }
        let (title, ..) = display_fields(candidate, None);
        if title == "[SILENT]" {
            continue;
        }
        if !title.is_empty() {
            return Ok(answer(&list));
        }
        malformed.push(candidate);
    }
    let notify_on = notify.is_some_and(bk_base::json::truthy);
    if malformed.is_empty() && (!list.is_empty() || !notify_on) {
        return Ok(answer(&list));
    }
    let (title, why, next) = display_fields(&packet, None);
    if title == "[SILENT]" {
        return Ok(answer(&list));
    }
    if !title.is_empty() && ![&title, &why, &next].iter().any(|text| fragment(text)) {
        // Carry source restrictions through recovery, never the declined rows' text or actions.
        let mut refs: Vec<Value> = proposal_refs(&packet);
        for row in &malformed {
            refs.extend(proposal_refs(row));
            if let Some(hint) = normalize_verification(row)
                .and_then(|verified| verified.get("evidenceId").cloned())
                .filter(|hint| hint.as_str().is_some_and(|text| !text.is_empty()))
            {
                refs.push(hint);
            }
        }
        let mut own = packet.clone();
        own.put("refs", Value::Array(unique(refs)));
        let mut all = list.clone();
        all.push(own);
        return Ok(answer(&all));
    }
    Err(invalid_packet())
}

/// The sources a proposal cites, as a list.
pub fn proposal_refs(proposal: &Value) -> Vec<Value> {
    match proposal.at("refs") {
        Value::Null => Vec::new(),
        Value::Array(items) => items.clone(),
        other => vec![other.clone()],
    }
}

/// What the person would read of a proposal: a title, the reason and the next step, cut to their sizes. `clean`
/// scrubs each text before it is cut.
pub fn display_fields(proposal: &Value, clean: Option<&dyn Fn(&str) -> String>) -> (String, String, String) {
    let text = |values: &[&Value]| {
        let found = values.iter().find_map(|value| value.as_str().filter(|text| !js::trim(text).is_empty())).map(js::trim).unwrap_or_default();
        clean.map_or_else(|| found.to_owned(), |clean| clean(found))
    };
    let heading = text(&[proposal.at("title")]);
    let body = text(&[proposal.at("why"), proposal.at("body"), proposal.at("text"), proposal.at("message"), proposal]);
    let full = if !heading.is_empty() {
        heading.clone()
    } else if !body.is_empty() {
        body.clone()
    } else {
        text(&[proposal.at("next")])
    };
    let line = match full.find('\n') {
        Some(at) => full[..at].strip_suffix('\r').unwrap_or(&full[..at]),
        None => full.as_str(),
    };
    let title = js::trim(js::head(line, 120)).to_owned();
    let rest = js::trim(js::slice(&full, js::len(&title), js::len(&full))).to_owned();
    let joined: Vec<&str> = [rest.as_str(), if heading.is_empty() { "" } else { body.as_str() }].into_iter().filter(|part| !part.is_empty()).collect();
    let why = js::head(&joined.join("\n"), 600).to_owned();
    let next = if heading.is_empty() && body.is_empty() { String::new() } else { js::head(&text(&[proposal.at("next")]), 4000).to_owned() };
    (title, why, next)
}

/// Where a local signal points, stable across checks.
pub fn signal_pointer(signal: &Value) -> String {
    let meta = signal.at("signalMeta");
    let id = [meta.at("runId"), meta.at("entityId"), meta.at("eventId"), signal.at("key"), signal.at("id")]
        .into_iter()
        .find(|value| !value.is_null())
        .cloned()
        .unwrap_or(Value::Null);
    digest(&js::stringify(&json!([meta.at("entity"), id])))
}

/// `Date.parse` for the forms a model is asked to write: a full ISO time with a zone.
fn iso_time(text: &str) -> Option<i64> {
    static ZONED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)T[^\n\r\u{2028}\u{2029}]*(?:Z|[+-]\d\d:\d\d)$").expect("a fixed pattern"));
    if !ZONED.is_match(text) {
        return None;
    }
    crate::util::date_parse(text)
}

/// A plan to look again later: what to look at and when. A review is a lookup plan, never a saved answer, tool
/// invocation or permission.
pub fn review_from(revisit: &Value, evidence: &[Value], now: i64, reads: &Reads) -> Option<Value> {
    let at = iso_time(revisit.at("at").as_str()?)?;
    if at <= now {
        return None;
    }
    let refs = match revisit.at("refs") {
        Value::Null => Vec::new(),
        Value::Array(items) => items.clone(),
        _ => return None,
    };
    let mut ids: Vec<String> = Vec::new();
    for reference in unique(refs) {
        // A reference that is no text names no evidence.
        ids.push(reference.as_str()?.to_owned());
    }
    ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut rows: Vec<&Value> = Vec::new();
    for id in &ids {
        rows.push(evidence.iter().rev().find(|row| row.text("id") == Some(id))?);
    }
    let intent = short_text(revisit.at("intent"), 240);
    let mut plan = Map::new();
    plan.insert("refs".into(), json!([]));
    static MARKUP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)[\r\n{}]|https?://").expect("a fixed pattern"));
    if !intent.is_empty()
        && !is_sensitive_text(&intent)
        && !is_precise_location_text(&intent)
        && !MARKUP.is_match(&intent)
        && !evidence.iter().any(|row| copies_record(&intent, row, reads))
    {
        plan.insert("intent".into(), json!(scrub_text(&intent, false, &[])));
    }
    if rows.is_empty() && !plan.contains_key("intent") {
        return None;
    }
    for row in rows {
        let (list, value) = match row.text("kind") {
            Some("signal") => ("signals", json!(signal_pointer(row))),
            Some("live") => ("tools", row.at("tool").clone()),
            _ => ("refs", row.at("id").clone()),
        };
        if let Some(items) = plan.entry(list).or_insert_with(|| json!([])).as_array_mut() {
            items.push(value)
        }
    }
    let plan = Value::Object(plan);
    let mut out = Map::new();
    out.insert("at".into(), json!(at));
    for (name, value) in plan.as_object().into_iter().flatten() {
        out.insert(name.clone(), value.clone());
    }
    out.insert("key".into(), json!(format!("review:{}", digest(&js::stringify(&json!([at, plan]))))));
    Some(Value::Object(out))
}

/// A button the person can press: its label and what it asks. A button is refused (not the recommendation) when its
/// label is unusable or it repeats another action.
pub fn offer_from(offer: &Value, primary: Option<&Value>) -> Option<Value> {
    let label = short_text(offer.at("label"), 60);
    let prompt = short_text(offer.at("prompt"), 1200);
    let key = normalized(&label);
    if key.is_empty()
        || normalized(&prompt).is_empty()
        || label.contains(['\r', '\n', '\u{2028}', '\u{2029}'])
        || ["not now", "discuss", "why this appeared"].contains(&key.as_str())
    {
        return None;
    }
    if let Some(primary) = primary
        && (normalized(primary.text("label").unwrap_or_default()) == key || normalized(primary.text("prompt").unwrap_or_default()) == normalized(&prompt))
    {
        return None;
    }
    Some(json!({"label": label, "prompt": prompt}))
}

/// What a proposal says of its own verification. It may point to evidence or flag a pending item, but never certify it.
pub fn normalize_verification(proposal: &Value) -> Option<Value> {
    if !crate::util::is_object_like(proposal) {
        return None;
    }
    let raw = proposal.at("verification");
    let pending = raw.flag("pending") == Some(true) || proposal.flag("pending") == Some(true);
    let evidence_id = if raw.at("evidenceId").is_null() { proposal.at("primaryEvidenceId") } else { raw.at("evidenceId") };
    if raw.is_null() && !pending && !bk_base::json::truthy(evidence_id) {
        return None;
    }
    let mut out = json!({"status": "unverified"});
    if let Some(id) = evidence_id.as_str() {
        out.put("evidenceId", js::trim(id));
    }
    if pending {
        out.put("pending", true);
    }
    Some(out)
}

/// Whether a suggestion that was kept is this one again. A plain-text retry loses the fact key: compare the visible
/// words then, but let two distinct keyed revisions use the same wording.
pub fn same_suggestion(row: &Value, choice: &Value, words: Option<&str>) -> bool {
    let key = |value: &Value| value.text("key").filter(|key| !key.is_empty()).map(str::to_owned);
    if let (Some(own), Some(other)) = (key(choice), key(row))
        && own == other
    {
        return true;
    }
    // Distinct verified record versions may have the same headline.
    if [row, choice].iter().all(|v| v.text("key").is_some_and(|k| k.starts_with("record-") || k.starts_with("records-") || k.starts_with("signal-"))) {
        return false;
    }
    if let Some(row_key) = key(row).filter(|key| key.starts_with("fact-")) {
        if key(choice).is_some_and(|key| key.starts_with("fact-")) {
            return false;
        }
        // Older receipts stored only a keyed digest. Recreate it for a plain-text retry.
        if !bk_base::json::truthy(row.at("plainWording"))
            && let Some(words) = words
        {
            return row.text("wording") == Some(&digest(&js::stringify(&json!([row_key, words]))));
        }
    }
    let wording = |value: &Value| if value.at("plainWording").is_null() { value.get("wording").cloned() } else { value.get("plainWording").cloned() };
    match (wording(row), wording(choice)) {
        (None, None) => true,
        (Some(a), Some(b)) => same(&a, &b),
        _ => false,
    }
}

/// What the evaluation is told besides the proposals.
pub struct Evaluate<'a> {
    /// Keep only digests of the method and steps in what is learnt.
    pub private_training: bool,
    /// Learn nothing from the sources, only from how the suggestion read.
    pub operational_only: bool,
    /// Whose check it is and when it began.
    pub person: Option<&'a str>,
    pub check_at: Option<i64>,
    /// Scrubs a text for the trace of the owner's check.
    pub preview: Option<&'a (dyn Fn(&str) -> String + Sync)>,
    /// Which occurrence of a due reminder this is, when the host confirmed it.
    pub occurrence: Option<&'a Occurrence<'a>>,
    /// Whether the check was cut off.
    pub aborted: &'a (dyn Fn() -> bool + Send + Sync),
    /// Whether the check is still the current one.
    pub current: Option<&'a (dyn Fn() -> bool + Send + Sync)>,
    pub now: i64,
    /// Remembers which records the chosen alert rests on (`bindCitations`).
    pub bind_citations: Option<&'a Binder<'a>>,
    /// The audit of the citations.
    pub verify: Verify<'a>,
}

fn sorted_texts(mut values: Vec<String>) -> Vec<String> {
    values.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    values
}

/// Judges the proposals: what each cites, whether it was said before, what the audit makes of it, and which one
/// goes first. Gives `{winner, ordered, candidates, filters}`.
pub async fn evaluate_suggestions(proposals: &Value, evidence: &[Value], learning: Option<&Value>, recent: &[Value], options: &Evaluate<'_>) -> Value {
    static HOST_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:live|signal|goal|memory|chat)-[a-f0-9]{20}$").expect("a fixed pattern"));
    let by_id: HashMap<String, Value> = evidence.iter().filter_map(|fact| fact.text("id").map(|id| (id.to_owned(), fact.clone()))).collect();
    let history = learning.map_or(&[][..], |learning| learning.list("history"));
    let catalog: Vec<Value> = skill_catalog(history);
    struct Entry {
        input: Value,
        trace: usize,
        offer: Option<Value>,
        alternative: Option<Value>,
        deadline_at: Option<i64>,
        method: String,
        steps: Vec<String>,
        features: Vec<String>,
        example: Map,
        index: usize,
        occurrence: Option<Value>,
        identity: Map,
    }
    let mut pending: Vec<Entry> = Vec::new();
    let mut traces: Vec<Map> = Vec::new();
    let mut ordered: Vec<Value> = Vec::new();
    let (mut deduped, mut declined, mut invalid, mut out_of_scope) = (0, 0, 0, 0);
    let list = proposals.as_array().map_or(&[][..], Vec::as_slice);
    for (i, proposal) in list.iter().enumerate() {
        let descriptions: Vec<String> =
            proposal.at("steps").as_array().into_iter().flatten().map(|step| short_text(step, 300)).filter(|step| !step.is_empty()).collect();
        let cited = proposal_refs(proposal);
        let valid_refs: Vec<String> = unique(cited.iter().filter(|id| id.as_str().is_some_and(|id| by_id.contains_key(id))).cloned())
            .iter()
            .filter_map(|id| id.as_str().map(str::to_owned))
            .collect();
        // The audit sees the candidate. Training only needs stable identity, not arbitrary free text supplied as a method or a step.
        let label = short_text(proposal.at("method"), 120);
        let method = if options.private_training && !label.is_empty() { format!("method-{}", digest(&label)) } else { label.clone() };
        let steps: Vec<String> =
            if options.private_training { descriptions.iter().map(|step| format!("step-{}", digest(step))).collect() } else { descriptions.clone() };
        let candidate_id = format!("cand_{}", digest(&js::stringify(&json!([i, method, valid_refs]))));
        let verification = normalize_verification(proposal);
        // The proposer can suggest which of its refs to inspect first. It can't add another source, veto a good
        // binding or certify a claim with that hint.
        let hint = verification.as_ref().and_then(|verified| verified.text("evidenceId")).unwrap_or_default().to_owned();
        let valid_evidence_id = if valid_refs.contains(&hint) && !hint.is_empty() { hint.clone() } else { String::new() };
        let mut trace = Map::new();
        trace.insert("id".into(), json!(candidate_id));
        trace.insert("refs".into(), json!(valid_refs));
        trace.insert("status".into(), json!("rejected"));
        if verification.as_ref().is_some_and(|verified| verified.has("evidenceId")) && !hint.is_empty() && valid_evidence_id.is_empty() {
            trace.insert("refIssue".into(), json!("uncited_evidence_id"));
        }
        if let Some(verified) = &verification {
            let mut own = Map::new();
            own.insert("status".into(), json!("unverified"));
            if !valid_evidence_id.is_empty() {
                own.insert("evidenceId".into(), json!(valid_evidence_id));
            }
            if verified.flag("pending") == Some(true) {
                own.insert("pending".into(), json!(true));
            }
            trace.insert("verification".into(), Value::Object(own));
        }
        let at = traces.len();
        traces.push(trace);
        // Host-issued IDs belong to one recipient's evidence packet. Never convert a reference from a different check
        // into uncited text for this person.
        let foreign = cited
            .iter()
            .chain(verification.as_ref().map(|verified| verified.at("evidenceId")).iter().copied())
            .any(|id| id.as_str().is_some_and(|id| HOST_ID.is_match(js::trim(id)) && !by_id.contains_key(js::trim(id))));
        if foreign {
            out_of_scope += 1;
            traces[at].insert("filter".into(), json!("permissions"));
            continue;
        }
        let (title, why, next) = display_fields(proposal, None);
        if options.person == Some("owner")
            && let Some(preview) = options.preview
        {
            // Scrub before splitting: otherwise a URL or secret straddling the title boundary could leave its trailing half in the stored body.
            let (safe_title, safe_why, safe_next) = display_fields(proposal, Some(preview));
            traces[at].insert("title".into(), json!(safe_title));
            traces[at].insert("body".into(), json!([safe_why, safe_next].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ")));
        }
        if proposal.flag("notify") == Some(false) || title == "[SILENT]" {
            declined += 1;
            traces[at].insert("filter".into(), json!("declined"));
            continue;
        }
        if title.is_empty() {
            invalid += 1;
            traces[at].insert("filter".into(), json!("invalid"));
            continue;
        }
        if cited.iter().any(|id| !id.as_str().is_some_and(|id| by_id.contains_key(id))) {
            traces[at].insert("refIssue".into(), json!("uncited_evidence_id"));
        }
        let facts: Vec<&Value> = valid_refs.iter().filter_map(|id| by_id.get(id)).collect();
        let sources = sorted_texts(unique(facts.iter().map(|fact| fact.at("kind").clone())).iter().map(js::string).collect());
        traces[at].insert("sources".into(), json!(sources));
        let recipe = catalog.iter().find(|recipe| recipe.text("key") == Some(&recipe_key(&json!(method), &json!(sources), &json!(steps))));
        let offer = offer_from(proposal.at("offer"), None);
        let alternative = offer.as_ref().and_then(|primary| offer_from(proposal.at("alternative"), Some(primary)));
        let pending_check = verification.as_ref().is_some_and(|verified| verified.flag("pending") == Some(true));
        let fact_key = proposal.text("factKey").map(js::trim).unwrap_or_default().to_owned();
        let revision = proposal.text("revision").map(js::trim).unwrap_or_default().to_owned();
        let mut identity = Map::new();
        if !fact_key.is_empty() {
            identity.insert("factKey".into(), json!(fact_key));
        }
        if !revision.is_empty() {
            identity.insert("revision".into(), json!(revision));
        }
        // Delivery compares both fingerprints again after concurrent checks finish. Only a due, host-confirmed
        // reminder can have another occurrence of the same revision. A proposal cannot certify its own repeat permission.
        let occurrence: Option<Value> = if fact_key.is_empty() { Some(json!("")) } else { options.occurrence.and_then(|find| find(&fact_key, &revision)) };
        let occurred = occurrence.as_ref().is_some_and(bk_base::json::truthy);
        // A proposal cannot invent a new revision or mask a changed source by reusing the old one.
        // Bind the identity to the actual record after auditing, before checking receipts.
        let bind_record = !occurred && sources.iter().any(|s| matches!(s.as_str(), "signal" | "live"));
        let fact_id = if fact_key.is_empty() || bind_record {
            String::new()
        } else {
            let parts = if occurred { json!([fact_key, revision, occurrence]) } else { json!([fact_key, revision]) };
            format!("fact-{}", digest(&js::stringify(&parts)))
        };
        let words = normalized(&format!("{title} {why} {next}"));
        let plain_wording = digest(&words);
        let mut local_key: Option<String> = Some(fact_id.clone());
        if fact_id.is_empty() && !sources.iter().any(|source| source == "live") {
            local_key = Some(if sources.iter().any(|source| source == "signal") {
                let mut keys: Vec<Option<&str>> = facts.iter().filter(|fact| fact.text("kind") == Some("signal")).map(|fact| fact.text("key")).collect();
                keys.sort_by(|a, b| match (a, b) {
                    (Some(a), Some(b)) => a.encode_utf16().cmp(b.encode_utf16()),
                    (None, None) => std::cmp::Ordering::Equal,
                    (None, _) => std::cmp::Ordering::Greater,
                    (_, None) => std::cmp::Ordering::Less,
                });
                format!("signal-{}", digest(&keys.iter().map(|key| key.unwrap_or_default()).collect::<Vec<_>>().join("\n")))
            } else {
                plain_wording.clone()
            });
        } else if fact_id.is_empty() {
            local_key = Some(String::new());
        }
        let mut example = Map::new();
        if !fact_id.is_empty() {
            example.insert("key".into(), json!(fact_id));
            example.insert("wording".into(), json!(digest(&js::stringify(&json!([fact_id, words])))));
            example.insert("plainWording".into(), json!(plain_wording));
        } else {
            if let Some(key) = &local_key {
                example.insert("key".into(), json!(key));
            }
            example.insert("wording".into(), json!(plain_wording));
        }
        if !sources.iter().any(|s| s == "live") && recent.iter().any(|row| same_suggestion(row, &Value::Object(example.clone()), Some(&words))) {
            deduped += 1;
            traces[at].insert("status".into(), json!("deduped"));
            traces[at].insert("filter".into(), json!("dedupe"));
            continue;
        }
        let mut features: Vec<String> = Vec::new();
        if !options.operational_only {
            let mut own: Vec<String> = Vec::new();
            for name in std::iter::once(&method).chain(steps.iter()).filter(|name| !name.is_empty()) {
                if !own.contains(name) {
                    own.push(name.clone());
                }
            }
            features.extend(own);
            if sources.iter().any(|source| ["memory", "chat", "goal"].contains(&source.as_str())) {
                features.push("personal".into());
            }
            for fact in &facts {
                if matches!(fact.text("kind"), Some("memory" | "goal")) {
                    features.push(fact.text("id").unwrap_or_default().to_owned());
                }
            }
            if sources.len() > 1 {
                features.push("combined".into());
            }
            if sources.iter().any(|source| source == "signal")
                || (sources.iter().any(|source| source == "live") && proposal.flag("timeSensitive") == Some(true))
            {
                features.push("timely".into());
            }
        }
        let rationale = short_text(proposal.at("rationale"), 400);
        let raw_deadline = match proposal.at("deadlineAt") {
            Value::String(text) => iso_or_date(text),
            other => other.as_f64(),
        };
        let deadline_at = raw_deadline.filter(|at| at.is_finite() && *at > 0.0 && *at <= 8.64e15).map(|at| at.trunc() as i64);
        let mut fields = Map::new();
        fields.insert("title".into(), json!(title));
        for (name, value) in [("why", &why), ("next", &next), ("rationale", &rationale)] {
            if !value.is_empty() {
                fields.insert(name.into(), json!(value));
            }
        }
        if let Some(offer) = &offer {
            fields.insert("offer".into(), offer.at("label").clone());
            fields.insert("request".into(), offer.at("prompt").clone());
        }
        if let Some(alternative) = &alternative {
            fields.insert("alternative".into(), alternative.at("label").clone());
            fields.insert("alternativeRequest".into(), alternative.at("prompt").clone());
        }
        if let Some(at) = deadline_at.filter(|at| *at != 0) {
            fields.insert("deadline".into(), json!(bk_base::time::iso(at)));
        }
        let mut feedback = Map::new();
        for name in &features {
            if let Some(weight) =
                learning.map(|learning| learning.at("weights").at(name)).and_then(|weight| weight.as_f64()).filter(|weight| weight.is_finite())
            {
                feedback.insert(name.clone(), num(weight));
            }
        }
        let mut input = Map::new();
        input.insert("id".into(), json!(candidate_id));
        input.insert("method".into(), json!(label));
        input.insert("steps".into(), json!(descriptions));
        input.insert("refs".into(), json!(valid_refs));
        input.insert("fields".into(), Value::Object(fields));
        input.extend(identity.clone());
        if pending_check {
            input.insert("pending".into(), json!(true));
        }
        if !valid_evidence_id.is_empty() {
            input.insert("evidenceId".into(), json!(valid_evidence_id));
        }
        if let Some(recipe) = recipe {
            input.insert("recipe".into(), json!({"up": recipe.at("up"), "down": recipe.at("down")}));
        }
        input.insert("feedback".into(), Value::Object(feedback));
        pending.push(Entry {
            input: Value::Object(input),
            trace: at,
            offer,
            alternative,
            deadline_at,
            method,
            steps,
            features,
            example,
            index: i,
            occurrence,
            identity,
        });
    }

    let cited: Vec<Value> = pending.iter().map(|entry| entry.input.clone()).filter(|input| !input.list("refs").is_empty()).collect();
    let audits = verify_suggestions(&cited, &by_id, &options.verify).await;
    let cancelled = (options.aborted)() || options.current.is_some_and(|current| !current());
    let mut eligible = Vec::new();
    for mut entry in pending {
        let input = &entry.input;
        let (id, refs) = (input.text("id").unwrap_or_default(), input.list("refs"));
        let decision = if refs.is_empty() {
            json!({"auditDropped": true, "detailCode": "uncited_claim"})
        } else {
            audits.get(id).cloned().unwrap_or_else(|| json!({"error": "verifier_unavailable", "detailCode": "invalid_verdict"}))
        };
        let trace = &mut traces[entry.trace];
        if let Some(repair) = decision.get("repair") {
            trace.insert("repair".into(), repair.clone());
        }
        if decision.has("error") || decision.truthy("auditDropped") {
            trace.insert("auditDropped".into(), json!(true));
            trace.insert("reason".into(), if decision.at("error").is_null() { json!("unverified") } else { decision.at("error").clone() });
            trace.insert("detailCode".into(), if decision.at("detailCode").is_null() { json!("invalid_verdict") } else { decision.at("detailCode").clone() });
            for (name, value) in decision.at("diagnostics").as_object().into_iter().flatten() {
                trace.insert(name.clone(), value.clone());
            }
        }
        if cancelled {
            trace.insert("filter".into(), json!("freshness"));
            continue;
        }
        let evidence_id = decision.text("evidenceId").unwrap_or_default();
        let anchor = by_id.get(evidence_id);
        if !evidence_id.is_empty() {
            let mut verified = trace.get("verification").and_then(Value::as_object).cloned().unwrap_or_default();
            verified.insert("status".into(), json!("verified"));
            verified.insert("evidenceId".into(), json!(evidence_id));
            if input.truthy("pending") && anchor.is_some_and(|fact| fact.yes("rechecked")) {
                verified.insert("rechecked".into(), json!(true));
            }
            trace.insert("verification".into(), Value::Object(verified));
        } else {
            trace.remove("verification");
        }
        // An audit error, missing primary premise, or secondhand-only account cannot win, even
        // when no other proposal survived. Keep the diagnostics, without creating a receipt.
        if anchor.is_none() || trace.contains_key("auditDropped") {
            trace.insert("filter".into(), json!("verification"));
            trace.entry("reason").or_insert(json!("missing_primary_evidence"));
            continue;
        }
        let attention = decision.text("attention");
        if !matches!(attention, Some("change" | "blocker" | "requested" | "deadline"))
            || (attention == Some("deadline") && entry.deadline_at.is_none())
            || entry.deadline_at.is_some_and(|at| at <= options.now || !decision.yes("deadlineVerified"))
        {
            trace.insert("filter".into(), json!("verification"));
            trace.insert("reason".into(), json!("no_action_due"));
            continue;
        }
        if entry.example.get("key").is_none_or(|key| key.as_str().is_none_or(str::is_empty)) {
            // Keep the existing single-record key. Personal context can change across bots without changing the event.
            let mut parts: Vec<String> = Vec::new();
            for pair in decision.list("bindings") {
                let part = format!("record-{}", digest(&js::stringify(pair)));
                if !parts.contains(&part) {
                    parts.push(part);
                }
            }
            for reference in refs {
                if let Some(fact) = reference.as_str().and_then(|reference| by_id.get(reference)).filter(|fact| fact.text("kind") == Some("signal")) {
                    let part = fact.text("key").unwrap_or_default().to_owned();
                    if !parts.contains(&part) {
                        parts.push(part);
                    }
                }
            }
            let keys = sorted_texts(parts);
            let wording = entry.example.get("wording").and_then(Value::as_str).unwrap_or_default().to_owned();
            let key = match keys.len() {
                0 => wording,
                1 => keys[0].clone(),
                _ => format!("records-{}", digest(&js::stringify(&json!(keys)))),
            };
            // A cutoff becoming actionable is a new event even on an unchanged record.
            // Only the reviewer's classification and the quoted instant can grant this exception.
            let key = if attention == Some("deadline") { format!("record-{}", digest(&js::stringify(&json!([key, entry.deadline_at])))) } else { key };
            entry.example.insert("key".into(), json!(key));
            if recent.iter().any(|row| row.text("key") == Some(&key)) {
                deduped += 1;
                let trace = &mut traces[entry.trace];
                trace.insert("status".into(), json!("deduped"));
                trace.insert("filter".into(), json!("dedupe"));
                continue;
            }
        }
        let priority = match attention {
            Some("deadline") => (0, entry.deadline_at.unwrap_or(i64::MAX)),
            Some("blocker" | "requested") => (1, 0),
            _ => (2, 0),
        };
        eligible.push((priority, entry, decision));
    }
    // Keep proposal order within an urgency class. Only eligible rows can rank or bind citations.
    eligible.sort_by_key(|(priority, ..)| *priority);
    for (_, entry, decision) in eligible {
        let (id, refs) = (entry.input.text("id").unwrap_or_default(), entry.input.list("refs"));
        let fields = entry.input.at("fields");
        let sources = traces[entry.trace].get("sources").cloned().unwrap_or(json!([]));
        let trace = &mut traces[entry.trace];
        trace.insert("status".into(), json!(if ordered.is_empty() { "selected" } else { "outranked" }));
        if !ordered.is_empty() {
            trace.insert("filter".into(), json!("ranking"));
        } else if !decision.list("bindings").is_empty() {
            // Only the selected alert needs protection on later replies. The existing audit may have narrowed a
            // batch to one record. Never serialize bindings.
            if let Some(bind) = options.bind_citations {
                let live: Vec<String> = refs
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|reference| by_id.get(*reference).is_some_and(|fact| fact.text("kind") == Some("live")))
                    .map(str::to_owned)
                    .collect();
                bind(&live, decision.list("bindings"));
            }
        }
        let verification = traces[entry.trace].get("verification").cloned();
        let (title, why, next) = (fields.text("title").unwrap_or_default(), fields.text("why"), fields.text("next"));
        let mut row = Map::new();
        row.insert("candidateId".into(), json!(id));
        row.extend(entry.identity.clone());
        row.insert("text".into(), json!([Some(title), why, next].into_iter().flatten().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n")));
        row.insert("refs".into(), json!(refs));
        row.insert("offer".into(), entry.offer.clone().unwrap_or(Value::Null));
        if options.occurrence.is_some() {
            row.insert("proposalIndex".into(), json!(entry.index));
            if let Some(occurrence) = &entry.occurrence {
                row.insert("occurrence".into(), occurrence.clone());
            }
        }
        if let Some(alternative) = &entry.alternative {
            row.insert("alternative".into(), alternative.clone());
        }
        if let Some(verification) = verification {
            row.insert("verification".into(), verification);
        }
        if !fields.text("rationale").unwrap_or_default().is_empty() {
            row.insert("rationale".into(), fields.at("rationale").clone());
        }
        if let Some(at) = entry.deadline_at {
            row.insert("deadlineAt".into(), json!(at));
        }
        // What the hard silence reads (proactive-preferences): the words the person would see.
        // `why` and `next` are what the fields hold: left out when there is none.
        let mut candidate = json!({"title": title});
        for (name, part) in [("why", why), ("next", next)] {
            if let Some(part) = part {
                candidate.put(name, part);
            }
        }
        if let Some(offer) = &entry.offer {
            candidate.put("offer", json!({"label": offer.at("label")}));
        }
        if let Some(alternative) = &entry.alternative {
            candidate.put("alternative", json!({"label": alternative.at("label")}));
        }
        row.insert("candidate".into(), candidate);
        let example = if options.operational_only {
            Value::Object(entry.example.clone())
        } else {
            let mut full = Map::new();
            full.insert("method".into(), json!(entry.method));
            full.insert("sources".into(), sources.clone());
            full.insert("steps".into(), json!(entry.steps));
            full.insert("features".into(), json!(entry.features));
            full.extend(entry.example.clone());
            Value::Object(full)
        };
        row.insert("example".into(), example);
        ordered.push(Value::Object(row));
    }

    let mut filters: Vec<Value> = Vec::new();
    if !list.is_empty() {
        let mut dedupe = json!({"name": "dedupe", "result": if deduped > 0 { "drop" } else { "pass" }});
        if deduped > 0 {
            dedupe.put("count", deduped);
        }
        filters.push(dedupe);
        let rejected = traces.iter().filter(|t| t.get("filter").is_some_and(|f| f == "verification")).count();
        for (name, count) in [("declined", declined), ("invalid", invalid), ("permissions", out_of_scope), ("verification", rejected)] {
            if count > 0 {
                filters.push(json!({"name": name, "result": "drop", "count": count}));
            }
        }
    }
    json!({
        "winner": ordered.first().cloned().unwrap_or(Value::Null),
        "ordered": ordered,
        "candidates": traces.into_iter().map(Value::Object).collect::<Vec<_>>(),
        "filters": filters,
    })
}

/// `Date.parse` of a deadline a model wrote: an ISO time or a date.
fn iso_or_date(text: &str) -> Option<f64> {
    crate::util::date_parse(text).map(|at| at as f64)
}

/// What a thumb teaches, rebuilt from the deliveries the person may still teach from. Gives `{history, weights, evaluation}`.
pub fn private_learning(learning: &Value, eligible: &dyn Fn(&Value) -> bool) -> Value {
    let history: Vec<Value> = learning.list("history").iter().filter(|row| eligible(row)).cloned().collect();
    let fit = fit_policy(&history, &json!({}));
    json!({"history": history, "weights": fit.at("weights"), "evaluation": fit.at("evaluation")})
}

fn refresh_private_fit(learning: &mut Value, eligible: &dyn Fn(&Value) -> bool) {
    let fit = private_learning(learning, eligible);
    learning.put("weights", fit.at("weights").clone());
    learning.put("evaluation", fit.at("evaluation").clone());
}

/// Keeps a delivered suggestion as an example to learn from (at most [`WINDOW`]).
pub fn remember_suggestion(gate: &mut Value, run_id: &str, example: &Value, eligible: Option<&dyn Fn(&Value) -> bool>) {
    if !gate.at("learning").is_object() {
        gate.put("learning", json!({"history": [], "weights": {}}));
    }
    let learning = gate.object_mut("learning");
    let mut learning = Value::Object(std::mem::take(learning));
    if !learning.list("history").iter().any(|row| row.text("runId") == Some(run_id)) {
        let mut row = Map::new();
        row.insert("runId".into(), json!(run_id));
        row.extend(example.as_object().cloned().unwrap_or_default());
        learning.list_mut("history").push(Value::Object(row));
        if learning.list("history").len() > WINDOW {
            let evicted = learning.list_mut("history").remove(0);
            if eligible.is_none() && bk_base::json::truthy(evicted.at("vote")) {
                let fit = fit_policy(learning.list("history"), &json!({}));
                learning.put("weights", fit.at("weights").clone());
                learning.put("evaluation", fit.at("evaluation").clone());
            }
        }
        // Delivery receipts can age out before the longer training history does.
        if let Some(eligible) = eligible {
            refresh_private_fit(&mut learning, eligible);
        }
    }
    if let Value::Object(map) = learning {
        *gate.object_mut("learning") = map;
    }
}

/// Records the person's thumb on a delivered suggestion, or takes it back (no vote).
pub fn rate_suggestion(learning: &mut Value, run_id: &str, vote: Option<&str>, eligible: Option<&dyn Fn(&Value) -> bool>) {
    if !learning.is_object() {
        return;
    }
    let Some(index) = learning.list("history").iter().position(|row| row.text("runId") == Some(run_id)) else { return };
    let row = learning.list("history")[index].clone();
    if row.text("vote") == vote && vote.is_some() || row.at("vote").is_null() && vote.is_none() || eligible.is_some_and(|eligible| !eligible(&row)) {
        return;
    }
    // Only a newly appended label leaves the incumbent's training split intact. A correction, retraction or late
    // vote gets a clean replay in delivery order.
    let append =
        eligible.is_none() && row.at("vote").is_null() && !learning.list("history")[index + 1..].iter().any(|later| bk_base::json::truthy(later.at("vote")));
    {
        let row = &mut learning.list_mut("history")[index];
        match vote {
            Some(vote) => row.put("vote", vote),
            None => {
                if let Some(fields) = row.as_object_mut() {
                    fields.remove("vote");
                }
            }
        }
    }
    if let Some(eligible) = eligible {
        refresh_private_fit(learning, eligible);
    } else {
        let incumbent = if append { learning.at("weights").clone() } else { json!({}) };
        let fit = fit_policy(learning.list("history"), &incumbent);
        learning.put("weights", fit.at("weights").clone());
        learning.put("evaluation", fit.at("evaluation").clone());
    }
}

/// What goes to the apps of what has been learnt: only the summary. Examples and evidence fingerprints stay on the host.
pub fn learning_view(learning: Option<&Value>) -> Value {
    let history = learning.map_or(&[][..], |learning| learning.list("history"));
    let catalog = skill_catalog(history);
    let labels = |status: &str| -> Vec<Value> {
        catalog.iter().filter(|recipe| recipe.text("status") == Some(status)).map(|recipe| recipe.at("label").clone()).collect()
    };
    let mut out = Map::new();
    out.insert("rated".into(), json!(history.iter().filter(|row| bk_base::json::truthy(row.at("vote"))).count()));
    if let Some(evaluation) = learning.map(|learning| learning.at("evaluation")).filter(|evaluation| bk_base::json::truthy(evaluation)) {
        out.insert("evaluation".into(), evaluation.clone());
    }
    out.insert("preferred".into(), Value::Array(labels("preferred")));
    out.insert("retired".into(), Value::Array(labels("retired")));
    Value::Object(out)
}
