//! `consolidate`: at a quiet moment, what the owner said that is worth keeping goes into the daily
//! log and, when it is firm enough, the bank (`createConsolidateUpkeepPass`).

use std::collections::HashSet;

use bk_base::{Json, Result, Value, json};
use bk_memory::{
    access::{build_forgotten_suppression_index, is_daily_entry_suppressed},
    files::{new_bank_id, new_daily_id, read_bot_daily_entries, utc_day_string},
    guard::{BANK_KINDS, OWNER_SCOPE, SENSITIVE_CONFIDENCE_MIN, detect_sensitive_kind, normalize_continuity_text},
};

use super::{
    Adds, Env, Patches, append_target, bank_entries, bank_index, bring_over, daily_source_key, extract_chat_candidates, promotable_daily_entries, share_patch,
    sound_entries, valid_bot, with_copy,
};
use crate::passes::{Cadence, Ctx, DueCtx, Fut, Pass};

/// The pass that consolidates owner chats into memory.
pub struct Consolidate;

impl Pass for Consolidate {
    fn id(&self) -> &str {
        "consolidate"
    }

    fn scopes(&self) -> &[&'static str] {
        &["bot", "owner"]
    }

    fn cadence(&self) -> Cadence {
        Cadence::QuietMoment
    }

    fn uses_model(&self) -> bool {
        false
    }

    fn due<'a>(&'a self, due: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async move {
            let Some(bot_id) = valid_bot(due.bot_id) else { return Ok(false) };
            with_copy(due.upkeep, |env| Ok(is_due(env, bot_id, due.chat_id, due.now)))
        })
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let Some(bot_id) = valid_bot(ctx.bot_id.as_deref()) else { return Ok(None) };
            bring_over(&ctx.upkeep, bot_id)?;
            with_copy(&ctx.upkeep, |env| consolidate(env, bot_id, ctx.chat_id.as_deref(), ctx.now))
        })
    }
}

fn is_due(env: &Env, bot_id: &str, chat_id: Option<&str>, now: i64) -> bool {
    let bank = bank_entries(env);
    let erased = env.erased_hashes();
    let (adds, patches) = promotable_daily_entries(env, bot_id, &bank.all, &erased, now);
    if !adds.is_empty() || !patches.is_empty() {
        return true;
    }
    let index = bank_index(&sound_entries(env, &bank.all), bot_id);
    let suppression = build_forgotten_suppression_index(&bank.all, bot_id, Some(env.ground));
    extract_chat_candidates(env, bot_id, chat_id, now).iter().any(|candidate| {
        let norm = normalize_continuity_text(&candidate.text);
        let as_note = json!({"text": candidate.text.as_str()});
        !norm.is_empty() && !index.norms.contains(&norm) && !is_daily_entry_suppressed(&as_note, Some(&suppression)) && !env.is_erased(&candidate.text, &erased)
    })
}

fn consolidate(env: &Env, bot_id: &str, chat_id: Option<&str>, now: i64) -> Result<Option<Value>> {
    let bank = bank_entries(env);
    let index = bank_index(&sound_entries(env, &bank.all), bot_id);
    let suppression = build_forgotten_suppression_index(&bank.all, bot_id, Some(env.ground));
    let erased = env.erased_hashes();
    let mut seen: HashSet<String> = index.norms.clone();

    let mut daily_adds: Vec<Value> = Vec::new();
    let (mut bank_adds, mut bank_patches): (Adds, Patches) = promotable_daily_entries(env, bot_id, &bank.all, &erased, now);
    for entries in bank_adds.values() {
        for added in entries {
            seen.insert(normalize_continuity_text(added.text("text").unwrap_or_default()));
        }
    }
    for patches in bank_patches.values() {
        for patch in patches {
            let id = patch.at("id");
            if let Some(text) = bank.all.iter().find(|rec| rec.at("id") == id).and_then(|rec| rec.text("text")).filter(|text| !text.is_empty()) {
                seen.insert(normalize_continuity_text(text));
            }
        }
    }
    let mut daily_norms: HashSet<String> = read_bot_daily_entries(&env.dir(), bot_id, None, None)
        .iter()
        .filter(|rec| !bk_base::json::truthy(rec.at("tombstone")) && rec.text("text").is_some_and(|text| !text.is_empty()))
        .map(|rec| normalize_continuity_text(rec.text("text").unwrap_or_default()))
        .collect();

    for candidate in extract_chat_candidates(env, bot_id, chat_id, now) {
        let norm = normalize_continuity_text(&candidate.text);
        if norm.is_empty() || seen.contains(&norm) {
            continue;
        }
        let as_note = json!({"text": candidate.text.as_str()});
        if is_daily_entry_suppressed(&as_note, Some(&suppression)) || env.is_erased(&candidate.text, &erased) {
            continue;
        }
        let detected = detect_sensitive_kind(&candidate.text, &Value::Null);
        if detected.sensitive && candidate.confidence < SENSITIVE_CONFIDENCE_MIN {
            continue;
        }
        if !daily_norms.contains(&norm) {
            let mut note = json!({});
            if env.policy_on() {
                note["learningEpoch"] = env.links.policy.epoch().into();
            }
            for (key, value) in [
                ("v", json!(1)),
                ("id", json!(new_daily_id(bk_base::now_ms()))),
                ("kind", json!(candidate.kind)),
                ("text", json!(candidate.text)),
                ("confidence", json!(candidate.confidence)),
                ("sensitivity", json!(detected.sensitivity)),
                ("source", candidate.source.clone()),
                ("by", json!("upkeep:consolidate")),
                ("bots", json!([bot_id])),
                ("createdAt", json!(now)),
                ("observedAt", json!(candidate.observed_at)),
                ("updatedAt", json!(now)),
            ] {
                note[key] = value;
            }
            if env.guard_ok(&note, false) {
                daily_adds.push(note);
                daily_norms.insert(norm.clone());
            }
        }
        let other = if !env.policy_on() && !detected.sensitive { index.other_bot.get(&norm) } else { None };
        if let Some(other) = other
            && let Some(kind) = other.text("kind").and_then(|kind| BANK_KINDS.iter().find(|known| **known == kind))
        {
            bank_patches.entry(kind).or_default().push(share_patch(other, bot_id, now));
            seen.insert(norm);
            continue;
        }
        let mut bank_entry = json!({});
        for (key, value) in [
            ("v", json!(1)),
            ("id", json!(new_bank_id(bk_base::now_ms()))),
            ("kind", json!(candidate.kind)),
            ("text", json!(candidate.text)),
            ("confidence", json!(candidate.confidence)),
            ("sensitivity", json!(detected.sensitivity)),
            ("source", candidate.source.clone()),
            ("by", json!("upkeep:consolidate")),
            ("bots", json!([bot_id])),
            ("createdAt", json!(now)),
            ("observedAt", json!(candidate.observed_at)),
            ("updatedAt", json!(now)),
        ] {
            bank_entry[key] = value;
        }
        let already = daily_source_key(&bank_entry).is_some_and(|key| index.by_daily_source.contains(&key));
        if env.guard_ok(&bank_entry, false) && !already {
            bank_adds.entry(candidate.kind).or_default().push(bank_entry);
            seen.insert(norm);
        }
    }

    let total: usize = bank_adds.values().chain(bank_patches.values()).map(Vec::len).sum();
    let mut targets = Vec::new();
    if !daily_adds.is_empty() {
        targets.push(append_target(format!("memory/{bot_id}/daily/{}.jsonl", utc_day_string(now)), daily_adds.clone()));
    }
    for kind in BANK_KINDS {
        let entries = bank_adds.remove(kind).unwrap_or_default();
        let patches = bank_patches.remove(kind).unwrap_or_default();
        if entries.is_empty() && patches.is_empty() {
            continue;
        }
        let path = format!("memory/{OWNER_SCOPE}/bank/{kind}.jsonl");
        if patches.is_empty() {
            targets.push(append_target(path, entries));
        } else {
            let mut ops = json!({"patch": patches});
            if !entries.is_empty() {
                ops["append"] = entries.into();
            }
            targets.push(json!({"path": path, "op": "jsonl-patch", "ops": ops}));
        }
    }
    if targets.is_empty() {
        return Ok(None);
    }
    let (bank_word, daily_word) = (if total == 1 { "y" } else { "ies" }, if daily_adds.len() == 1 { "" } else { "s" });
    Ok(Some(json!({
        "summary": format!("Consolidated {total} bank entr{bank_word} and {} daily note{daily_word}.", daily_adds.len()),
        "targets": targets,
    })))
}
