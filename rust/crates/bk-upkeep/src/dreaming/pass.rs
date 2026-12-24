//! The nightly `dream` pass: what the owner did yesterday becomes a dream file, the alignment synthesis and state,
//! and repairs that are done are closed (`createDreamUpkeepPass`).

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Json, Result, Value, js, json};
use bk_learning::text::scrub;
use bk_memory::guard::{GuardOptions, continuity_guard, is_bot_id};
use bk_spaces::model_json::parse_model_json;
use fancy_regex::Regex;
use sha2::{Digest, Sha256};

use super::{
    DREAM_MAX_NIGHTS,
    build::{build_alignment_state, build_dream_markdown, build_synthesis_markdown, dream_prompt, drop_first_hidden, read_alignment_state},
    days::{DayActivity, Lately, dream_rel_path, owner_day_activity, pick_target_date, prune_old_dreams, quiet_closable_repairs},
    files::safe_read,
};
use crate::{
    jsre::{re, test},
    memory::{Env, with_copy},
    passes::{Cadence, Ctx, DueCtx, Fut, Pass},
    runner::ModelAsk,
    staging::promote::Outcome,
};

static QUOTED_TRANSCRIPT: LazyLock<Regex> = LazyLock::new(|| re(r#"["“][^"”\n]{3,}["”]"#, ""));
static LINE_BREAKS: LazyLock<Regex> = LazyLock::new(|| re(r"[\r\n]+", ""));
static SPACES: LazyLock<Regex> = LazyLock::new(|| re(r"\s+", ""));

/// The pass that dreams.
pub struct Dream;

fn zone_of(zone: &str) -> &str {
    if zone.is_empty() { "UTC" } else { zone }
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// What is read before the model is asked, with the state held.
struct Prepared {
    target: String,
    activity: DayActivity,
    open_repairs: Vec<Value>,
    quiet: Vec<Value>,
    existing_synthesis: String,
    existing_state: Value,
    prompt: String,
}

fn prepare(env: &Env, ctx: &Ctx, bot_id: &str, lately: &Lately) -> Option<Prepared> {
    let bot = env.ground.bot(bot_id)?;
    let zone = zone_of(&ctx.time_zone);
    let host_key = env.ground.host_id();
    let target = pick_target_date(env, bot_id, ctx.now, zone, ctx.force, host_key, &ctx.trigger, lately)?;
    let activity = owner_day_activity(env, bot_id, &target, zone, host_key, lately);
    if activity.daily_entries.is_empty() && activity.owner_refs.is_empty() {
        return None;
    }
    let open_repairs = env.links.hill.open_repairs(bot_id);
    let quiet = if env.policy_on() { Vec::new() } else { quiet_closable_repairs(env, bot_id, &open_repairs, ctx.now) };
    let existing_synthesis = bk_memory::synthesis::read_synthesis_markdown(env.ground, bot_id);
    let existing_state = read_alignment_state(&env.dir(), bot_id);
    let prompt = dream_prompt(&bot.name, bot_id, &activity, &open_repairs, &existing_synthesis, &existing_state);
    Some(Prepared { target, activity, open_repairs, quiet, existing_synthesis, existing_state, prompt })
}

fn replace_target(env: &Env, rel: String, content: &str, only_if_changed: bool) -> Option<Value> {
    let held = safe_read(&env.dir(), &rel);
    if only_if_changed && held.as_deref().is_some_and(|bytes| String::from_utf8_lossy(bytes) == content) {
        return None;
    }
    Some(json!({"path": rel, "op": "replace", "baseHash": held.as_deref().map(sha256), "content": content}))
}

impl Pass for Dream {
    fn id(&self) -> &str {
        "dream"
    }

    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }

    fn cadence(&self) -> Cadence {
        Cadence::Nightly
    }

    fn due<'a>(&'a self, due: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async move {
            let Some(bot_id) = due.bot_id.filter(|id| is_bot_id(id)) else { return Ok(false) };
            let zone = zone_of(due.time_zone);
            let lately = Lately::look(due.upkeep, bot_id, due.now, zone)?;
            with_copy(due.upkeep, |env| Ok(pick_target_date(env, bot_id, due.now, zone, false, env.ground.host_id(), due.trigger, &lately).is_some()))
        })
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let Some(bot_id) = ctx.bot_id.as_deref().filter(|id| is_bot_id(id)) else { return Ok(None) };
            let lately = Lately::look(&ctx.upkeep, bot_id, ctx.now, zone_of(&ctx.time_zone))?;
            let Some(prep) = with_copy(&ctx.upkeep, |env| Ok(prepare(env, ctx, bot_id, &lately)))? else { return Ok(None) };
            let completion = ctx
                .ask_model(ModelAsk {
                    instructions: "Return strict JSON only. No prose outside JSON.".into(),
                    prompt: prep.prompt.clone(),
                    max_output_tokens: Some(2048),
                    ..ModelAsk::default()
                })
                .await?;
            let Some(parsed) = parse_model_json(&completion.text, None) else { return Ok(None) };
            let cost = completion.api_cost;
            with_copy(&ctx.upkeep, |env| Ok(assemble(env, ctx, bot_id, &prep, &parsed, cost)))
        })
    }

    fn on_promoted<'a>(&'a self, ctx: &'a Ctx, _promoted: &'a Outcome, _change_set: &'a Value) -> Fut<'a, Result<()>> {
        Box::pin(async move {
            if let Some(bot_id) = ctx.bot_id.as_deref() {
                with_copy(&ctx.upkeep, |env| Ok(prune_old_dreams(env, bot_id, DREAM_MAX_NIGHTS)))?;
            }
            Ok(())
        })
    }
}

/// The change set a model's answer makes.
fn assemble(env: &Env, ctx: &Ctx, bot_id: &str, prep: &Prepared, parsed: &Value, cost: f64) -> Option<Value> {
    let host_key = env.ground.host_id();
    let dream = build_dream_markdown(parsed.at("dream"), env.ground, &prep.activity.erased, host_key)?;

    // Repair closures: the quiet ones the host decided, then the ones the model reports and that pass.
    let mut closures: Vec<(String, Value)> = prep.quiet.iter().map(|closure| (closure.text("id").unwrap_or_default().to_owned(), closure.clone())).collect();
    let quiet_ids: HashSet<&str> = prep.quiet.iter().filter_map(|closure| closure.text("id")).collect();
    let open_ids: HashSet<&str> = prep.open_repairs.iter().filter_map(|repair| repair.text("id")).collect();
    for item in parsed.at("closedRepairs").as_array().map(Vec::as_slice).unwrap_or_default() {
        let Some(id) = item.text("id").filter(|id| open_ids.contains(id) && !quiet_ids.contains(id)) else { continue };
        let said = if item.at("changed").is_null() { String::new() } else { js::string(item.at("changed")) };
        let cleaned = drop_first_hidden(&scrub(&said));
        let one = LINE_BREAKS.replace_all(&cleaned, " ");
        let changed = js::head(js::trim(&SPACES.replace_all(&one, " ")), 200).to_owned();
        if changed.is_empty() || test(&QUOTED_TRANSCRIPT, &changed) {
            continue;
        }
        if !continuity_guard(&Value::String(changed.clone()), &GuardOptions { ground: Some(env.ground), forbid_sensitive: true, ..GuardOptions::default() })
            .is_ok()
        {
            continue;
        }
        let closure = json!({"id": id, "status": "repaired", "closedAt": bk_base::time::iso(ctx.now), "changed": changed});
        match closures.iter_mut().find(|(held, _)| held == id) {
            Some(slot) => slot.1 = closure,
            None => closures.push((id.to_owned(), closure)),
        }
    }

    let remaining: Vec<Value> =
        prep.open_repairs.iter().filter(|repair| !closures.iter().any(|(id, _)| Some(id.as_str()) == repair.text("id"))).cloned().collect();
    let synthesis = build_synthesis_markdown(parsed.at("synthesis"), env.ground, &remaining, &prep.existing_synthesis, &prep.activity.erased, host_key);
    let state = build_alignment_state(parsed.at("stateItems"), env.ground, bot_id, &prep.existing_state, &prep.activity, ctx.now, host_key);

    let mut targets = Vec::new();
    targets.extend(replace_target(env, dream_rel_path(bot_id, &prep.target), &dream, false));
    if let Some(content) = synthesis {
        targets.extend(replace_target(env, format!("memory/{bot_id}/alignment/SYNTHESIS.md"), &content, true));
    }
    if let Some(content) = state {
        targets.extend(replace_target(env, format!("memory/{bot_id}/alignment/state.json"), &content, true));
    }
    if !closures.is_empty() {
        let path = format!("memory/{bot_id}/alignment/repairs.jsonl");
        if let Some(held) = safe_read(&env.dir(), &path) {
            let patch: Vec<Value> = closures
                .iter()
                .map(|(_, closure)| json!({"id": closure.at("id").clone(), "set": {"status": closure.at("status").clone(), "closedAt": closure.at("closedAt").clone(), "changed": closure.at("changed").clone()}}))
                .collect();
            targets.push(json!({"path": path, "op": "jsonl-patch", "baseHash": sha256(&held), "ops": {"patch": patch}}));
        }
    }
    let closed = closures.len();
    let note = if closed > 0 { format!(" ({closed} repair{} closed)", if closed == 1 { "" } else { "s" }) } else { String::new() };
    Some(json!({"summary": format!("Nightly dream for {}{note}", prep.target), "targets": targets, "cost": cost}))
}
