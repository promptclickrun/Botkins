//! `bank-curate`, nightly: the bank catches up with the daily logs, forgotten text expires after 30 days,
//! MEMORY.md and the bank trade facts within the budget, and old daily logs go (`createBankCurateUpkeepPass`).

use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
};

use bk_base::{Json, JsonMut, Result, Value, js, json};
use bk_memory::{
    files::new_bank_id,
    guard::{
        BANK_KINDS, OWNER_SCOPE, SENSITIVE_CONFIDENCE_MIN, caps::MEMORY_LINE_CHARS, continuity_text_hash, detect_sensitive_kind, normalize_continuity_text,
    },
    memory::MEMORY_MAX,
    tier::FORGET_UNDO_WINDOW_MS,
};

use super::{Env, append_target, bank_entries, bring_over, holds_up, promotable_daily_entries, prunable_daily_logs, read_memory, valid_bot, with_copy};
use crate::{
    jsre::re,
    passes::{Cadence, Ctx, DueCtx, Fut, Pass},
};

/// MEMORY.md is made smaller when it holds more than this.
const DEMOTE_THRESHOLD: usize = MEMORY_MAX * 8 / 10;

/// The pass that keeps the bank and MEMORY.md in order.
pub struct BankCurate;

impl Pass for BankCurate {
    fn id(&self) -> &str {
        "bank-curate"
    }

    fn scopes(&self) -> &[&'static str] {
        &["bot", "owner"]
    }

    fn cadence(&self) -> Cadence {
        Cadence::Nightly
    }

    fn uses_model(&self) -> bool {
        false
    }

    fn due<'a>(&'a self, due: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async move {
            let Some(bot_id) = valid_bot(due.bot_id) else { return Ok(false) };
            with_copy(due.upkeep, |env| is_due(env, bot_id, due.now))
        })
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let Some(bot_id) = valid_bot(ctx.bot_id.as_deref()) else { return Ok(None) };
            bring_over(&ctx.upkeep, bot_id)?;
            let change = with_copy(&ctx.upkeep, |env| curate(env, bot_id, ctx.now))?;
            Ok(change)
        })
    }
}

/// A forgotten entry whose text is old enough to be dropped.
fn expired_forget(rec: &Value, now: i64) -> bool {
    rec.at("tombstone").text("reason") == Some("forget")
        && rec.text("text").is_some_and(|text| !text.is_empty())
        && rec.at("tombstone").number("at").is_some_and(|at| at.is_finite() && now as f64 - at >= FORGET_UNDO_WINDOW_MS as f64)
}

fn is_due(env: &Env, bot_id: &str, now: i64) -> Result<bool> {
    let bank = bank_entries(env);
    let erased = env.erased_hashes();
    let (adds, patches) = promotable_daily_entries(env, bot_id, &bank.all, &erased, now);
    if !adds.is_empty() || !patches.is_empty() || bank.all.iter().any(|rec| expired_forget(rec, now)) {
        return Ok(true);
    }
    let current = read_memory(env, bot_id)?;
    if curated_memory(env, bot_id, &current, &bank.all, &erased, now).next_memory != current {
        return Ok(true);
    }
    Ok(!prunable_daily_logs(env, bot_id, &bank.all, now).is_empty())
}

// ── MEMORY.md ───────────────────────────────────────────────────────────────────────────────────

#[derive(Clone)]
struct Bullet {
    raw: String,
    trimmed: String,
    text: String,
    norm: String,
    line_no: usize,
}

fn bullets(raw: &str) -> Vec<Bullet> {
    let mut out = Vec::new();
    for (index, line) in raw.split('\n').enumerate() {
        let trimmed = js::trim(line);
        if trimmed.is_empty() {
            continue;
        }
        let text = js::trim(&LEADING_DASH.replace(trimmed, "")).to_owned();
        let norm = normalize_continuity_text(if text.is_empty() { trimmed } else { &text });
        out.push(Bullet { raw: line.to_owned(), trimmed: trimmed.to_owned(), text, norm, line_no: index + 1 });
    }
    out
}

static LEADING_DASH: std::sync::LazyLock<fancy_regex::Regex> = std::sync::LazyLock::new(|| re(r"^[-*]\s+", ""));

fn render(lines: &[Bullet]) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let body: Vec<String> =
        lines.iter().map(|line| if js::trim(&line.raw).starts_with('-') { line.trimmed.clone() } else { format!("- {}", line.text) }).collect();
    body.join("\n") + "\n"
}

/// Entries in the order they were first seen, one for each key.
#[derive(Default)]
struct ByNorm {
    order: Vec<Value>,
    at: HashMap<String, usize>,
}

impl ByNorm {
    fn set(&mut self, norm: &str, entry: &Value) {
        match self.at.get(norm) {
            Some(&at) => self.order[at] = entry.clone(),
            None => {
                self.at.insert(norm.to_owned(), self.order.len());
                self.order.push(entry.clone());
            }
        }
    }

    fn get(&self, norm: &str) -> Option<&Value> {
        self.at.get(norm).map(|&at| &self.order[at])
    }

    fn has(&self, norm: &str) -> bool {
        self.at.contains_key(norm)
    }
}

pub(crate) struct Curated {
    pub next_memory: String,
    pub demoted: Vec<Value>,
}

fn stamp(entry: &Value, key: &str) -> f64 {
    entry.number(key).unwrap_or(0.0)
}

/// The next MEMORY.md: lines whose entry was replaced go, hot bank entries come in, and it never grows past its limit.
fn curated_memory(env: &Env, bot_id: &str, current: &str, all_bank: &[Value], erased: &HashSet<String>, now: i64) -> Curated {
    let lines = bullets(current);
    let bot_live: Vec<&Value> = all_bank
        .iter()
        .filter(|entry| entry.is_object() && !bk_base::json::truthy(entry.at("tombstone")) && entry.list("bots").iter().any(|bot| bot.as_str() == Some(bot_id)))
        .filter(|entry| entry.text("text").is_some_and(|text| !js::trim(text).is_empty()))
        .collect();
    let (mut live, mut superseded) = (ByNorm::default(), ByNorm::default());
    // What may be brought into the file: the newest entry of each text that holds up.
    let mut offered = ByNorm::default();
    let newer = |map: &mut ByNorm, norm: &str, entry: &Value| {
        if map.get(norm).is_none_or(|prev| stamp(entry, "updatedAt") > stamp(prev, "updatedAt")) {
            map.set(norm, entry);
        }
    };
    for entry in &bot_live {
        let norm = normalize_continuity_text(entry.text("text").unwrap_or_default());
        if norm.is_empty() {
            continue;
        }
        if bk_base::json::truthy(entry.at("supersededBy")) {
            superseded.set(&norm, entry);
        } else {
            newer(&mut live, &norm, entry);
            if holds_up(env, entry) {
                newer(&mut offered, &norm, entry);
            }
        }
    }

    let mut kept: Vec<Bullet> = lines.into_iter().filter(|line| !superseded.has(&line.norm) || live.has(&line.norm)).collect();
    let kept_norms: HashSet<String> = kept.iter().map(|line| line.norm.clone()).collect();

    let mut candidates: Vec<&Value> = Vec::new();
    for entry in &offered.order {
        if entry.text("sensitivity") != Some("normal") || entry.at("confidence").as_f64().is_none_or(|confidence| confidence < 0.7) {
            continue;
        }
        let source = entry.at("source");
        if source.text("type") == Some("legacy") && source.text("file") == Some("USER.md") {
            continue;
        }
        let text = entry.text("text").unwrap_or_default();
        if env.is_erased(text, erased) {
            continue;
        }
        let norm = normalize_continuity_text(text);
        if norm.is_empty() || kept_norms.contains(&norm) || js::len(text) > MEMORY_LINE_CHARS {
            continue;
        }
        if !env.guard_ok(&Value::String(text.to_owned()), true) {
            continue;
        }
        candidates.push(entry);
    }
    // Rules first, then the firmer and the fresher.
    candidates.sort_by(|a, b| {
        let rule = |entry: &Value| u8::from(entry.text("kind") == Some("rule"));
        rule(b).cmp(&rule(a)).then_with(|| b.number("confidence").partial_cmp(&a.number("confidence")).unwrap_or(Ordering::Equal)).then_with(|| {
            let fresh = |entry: &Value| entry.number("updatedAt").or_else(|| entry.number("createdAt")).unwrap_or(0.0);
            fresh(b).partial_cmp(&fresh(a)).unwrap_or(Ordering::Equal)
        })
    });

    let mut demoted: Vec<Value> = Vec::new();
    let mut demoted_norms: HashSet<String> = HashSet::new();
    let mut demote = |line: &Bullet| {
        if line.text.is_empty() || line.norm.is_empty() {
            return;
        }
        if live.has(&line.norm) || superseded.has(&line.norm) || demoted_norms.contains(&line.norm) || env.is_erased(&line.text, erased) {
            return;
        }
        let detected = detect_sensitive_kind(&line.text, &Value::Null);
        let entry = json!({
            "v": 1,
            "id": new_bank_id(bk_base::now_ms()),
            "kind": "world",
            "text": js::head(&line.text, MEMORY_LINE_CHARS),
            "confidence": if detected.sensitive { SENSITIVE_CONFIDENCE_MIN } else { 0.7 },
            "sensitivity": detected.sensitivity,
            "source": {"type": "legacy", "file": "MEMORY.md", "line": if line.line_no == 0 { 1 } else { line.line_no }, "botId": bot_id},
            "by": "migration",
            "bots": [bot_id],
            "createdAt": now,
            "observedAt": now,
            "updatedAt": now,
        });
        if env.guard_ok(&entry, false) {
            demoted.push(entry);
            demoted_norms.insert(line.norm.clone());
        }
    };

    // Over the threshold the oldest cold lines go first, those the bank already has before the rest, so MEMORY.md has room and nothing is lost.
    let can_demote = js::len(current) > DEMOTE_THRESHOLD;
    if can_demote {
        let mut working = kept.clone();
        while js::len(&render(&working)) > DEMOTE_THRESHOLD && !working.is_empty() {
            let at = working.iter().position(|line| live.has(&line.norm) || superseded.has(&line.norm)).unwrap_or(0);
            let removed = working.remove(at);
            demote(&removed);
        }
        kept = working;
    }

    let mut promoted: HashSet<String> = HashSet::new();
    for candidate in candidates {
        let text = candidate.text("text").unwrap_or_default();
        let next = Bullet { raw: format!("- {text}"), trimmed: format!("- {text}"), text: text.to_owned(), norm: normalize_continuity_text(text), line_no: 1 };
        let with = |lines: &[Bullet]| {
            let mut all = lines.to_vec();
            all.push(next.clone());
            js::len(&render(&all))
        };
        if with(&kept) <= MEMORY_MAX {
            kept.push(next.clone());
            promoted.insert(next.norm);
            continue;
        }
        if can_demote {
            let mut copy = kept.clone();
            let mut removed_batch: Vec<Bullet> = Vec::new();
            let mut freed = false;
            while !copy.is_empty() {
                let at = copy
                    .iter()
                    .position(|line| !promoted.contains(&line.norm) && (live.has(&line.norm) || superseded.has(&line.norm)))
                    .or_else(|| copy.iter().position(|line| !promoted.contains(&line.norm)));
                let Some(at) = at else { break };
                removed_batch.push(copy.remove(at));
                if with(&copy) <= MEMORY_MAX {
                    freed = true;
                    break;
                }
            }
            if freed {
                for removed in &removed_batch {
                    demote(removed);
                }
                copy.push(next.clone());
                kept = copy;
                promoted.insert(next.norm);
            }
        }
    }
    Curated { next_memory: render(&kept), demoted }
}

// ── the change set ──────────────────────────────────────────────────────────────────────────────

fn spread(rec: &Value, over: &Value) -> Value {
    let mut out = rec.clone();
    if let Some(fields) = over.as_object() {
        for (key, value) in fields {
            out.put(key, value.clone());
        }
    }
    out
}

/// What curation does to one bank file: its kind, the entries after, those added, those patched, and whether the file is rewritten whole.
type KindPlan = (&'static str, Vec<Value>, Vec<Value>, Vec<Value>, bool);

fn curate(env: &Env, bot_id: &str, now: i64) -> Result<Option<Value>> {
    let bank = bank_entries(env);
    let erased = env.erased_hashes();
    let (mut catch_up, catch_up_patches) = promotable_daily_entries(env, bot_id, &bank.all, &erased, now);
    let mut effective = bank.all.clone();
    let mut per_kind: Vec<KindPlan> = Vec::new();
    let (mut purged, mut promoted) = (0usize, 0usize);
    let drop_key = {
        let file = bk_memory::files::read_erase_key_if_present(&env.dir());
        if file.is_empty() { env.ground.host_id().to_owned() } else { file }
    };
    for kind in BANK_KINDS {
        let existing = bank.by_kind.get(kind).cloned().unwrap_or_default();
        let adds = catch_up.remove(kind).unwrap_or_default();
        let patches = catch_up_patches.get(kind).cloned().unwrap_or_default();
        let patch_by_id: HashMap<String, Value> =
            patches.iter().map(|patch| (patch.text("id").unwrap_or_default().to_owned(), patch.at("set").clone())).collect();
        let mut needs_replace = false;
        let next: Vec<Value> = existing
            .iter()
            .map(|rec| {
                if expired_forget(rec, now) {
                    needs_replace = true;
                    purged += 1;
                    let hash = continuity_text_hash(rec.text("text").unwrap_or_default(), &drop_key);
                    let mut tombstone = rec.at("tombstone").clone();
                    tombstone.put("textDroppedAt", now);
                    tombstone.put("droppedTextHash", hash);
                    return spread(rec, &json!({"text": "", "updatedAt": now, "tombstone": tombstone}));
                }
                match rec.text("id").and_then(|id| patch_by_id.get(id)) {
                    Some(set) => spread(rec, set),
                    None => rec.clone(),
                }
            })
            .collect();
        for patch in &patches {
            if let Some(at) = effective.iter().position(|entry| entry.at("id") == patch.at("id")) {
                effective[at] = spread(&effective[at], patch.at("set"));
            }
            promoted += 1;
        }
        for added in &adds {
            effective.push(added.clone());
            promoted += 1;
        }
        per_kind.push((kind, adds, patches, next, needs_replace));
    }

    let current = read_memory(env, bot_id)?;
    let Curated { next_memory, demoted } = curated_memory(env, bot_id, &current, &effective, &erased, now);
    if !demoted.is_empty() {
        promoted += demoted.len();
        if let Some(world) = per_kind.iter_mut().find(|(kind, ..)| *kind == "world") {
            world.1.extend(demoted);
        }
    }

    let mut targets = Vec::new();
    for (kind, adds, patches, next, needs_replace) in per_kind {
        let path = format!("memory/{OWNER_SCOPE}/bank/{kind}.jsonl");
        if needs_replace {
            let combined: Vec<String> = next.iter().chain(&adds).map(js::stringify).collect();
            let content = if combined.is_empty() { String::new() } else { combined.join("\n") + "\n" };
            targets.push(json!({"path": path, "op": "replace", "content": content}));
        } else if !patches.is_empty() {
            let mut ops = json!({"patch": patches});
            if !adds.is_empty() {
                ops["append"] = adds.into();
            }
            targets.push(json!({"path": path, "op": "jsonl-patch", "ops": ops}));
        } else if !adds.is_empty() {
            targets.push(append_target(path, adds));
        }
    }
    let changed = next_memory != current;
    if changed {
        targets.push(json!({"path": format!("memory/{bot_id}/MEMORY.md"), "op": "replace", "content": next_memory}));
    }

    // Daily logs past their retention go. Looked at against the bank as it is on disk, not what is only staged, so a log that
    // still holds a note waiting for the bank is not deleted before the bank has it.
    crate::staging::prune::remove_expired(&prunable_daily_logs(env, bot_id, &bank.all, now), &env.dir());

    if targets.is_empty() {
        return Ok(None);
    }
    let mut notes: Vec<String> = Vec::new();
    if promoted > 0 {
        notes.push(format!("consolidated {promoted} daily note{}", if promoted == 1 { "" } else { "s" }));
    }
    if changed {
        notes.push("updated MEMORY.md within budget".into());
    }
    if purged > 0 {
        notes.push(format!("expired {purged} forgotten entr{}", if purged == 1 { "y" } else { "ies" }));
    }
    Ok(Some(json!({"summary": format!("Curated bank: {}.", notes.join(", ")), "targets": targets})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bullets_read_like_the_javascript() {
        let lines = bullets("- Tea\n\n* Coffee  \nplain line\n");
        assert_eq!(lines.iter().map(|line| line.text.as_str()).collect::<Vec<_>>(), ["Tea", "Coffee", "plain line"]);
        assert_eq!(lines[2].line_no, 4);
        assert_eq!(render(&lines), "- Tea\n- Coffee\n- plain line\n");
    }
}
