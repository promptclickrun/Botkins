//! Replays what learned skills answered to many sources, measures, skills and reviews.

mod common;

use bk_base::{Json, Value, json::json};
use bk_learning::skills::{
    Check, MeasureInput, SkillLimits, active_learned_skills, build_initial_skill_measure, collect_signal_evidence, dedupe_evidence, evaluate_learned_skill,
    extract_watch_for_skill, find_near_duplicate_skill, is_active, is_retired, is_skill_due_for_review, learned_skill_text, merge_learned_skill,
    next_skill_updated_at, resolve_evidence_links, review_due, review_run, skill_concurrency_token, skill_similarity, validate_skill_measure,
    validate_source_structure,
};
use bk_memory::ground::Ground;
use common::{World, ok, replay, text};

fn world() -> World {
    let spec = json!({
        "chats": [
            {"id": "c1", "botId": "b1", "title": "Metric talk", "messages": [
                {"role": "user", "text": "No, use metric units", "time": 1000, "runId": "r1"},
                {"role": "assistant", "text": "Sorry, metric it is.", "time": 1500, "runId": "r1"},
                {"role": "user", "text": "Not like that", "time": 5000, "runId": "r2"},
                {"role": "user", "text": "from the bot", "time": 6000, "runId": "r3", "from": "b2"}
            ]},
            {"id": "c2", "botId": "b1", "createdBy": "m1", "title": "A member's chat", "messages": [{"role": "user", "text": "wrong again", "time": 2000, "runId": "r4"}]},
            {"id": "c3", "botId": "b1", "helper": true, "messages": [{"role": "user", "text": "helper", "time": 3000, "runId": "r5"}]},
            {"id": "c4", "botId": "b1", "messages": []}
        ],
        "runs": [{"id": "r1", "chatId": "c1"}, {"id": "r2", "chatId": "c1"}, {"id": "r3", "chatId": "c1"}, {"id": "r4", "chatId": "c2"}, {"id": "r5", "chatId": "c3"}],
        "bots": [{"id": "b1", "name": "Bo"}, {"id": "b2", "name": "Bea"}]
    });
    World::new(&spec, std::path::PathBuf::from("/nowhere"))
}

fn list(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

fn watch_of(skill: &Value, ledger: &[Value]) -> Value {
    let watch = extract_watch_for_skill(skill, ledger);
    json!({"has": watch.regex.is_some(), "pattern": watch.pattern})
}

#[test]
fn learned_skills_do_what_javascript_did() {
    let world = world();
    let ground: &dyn Ground = &world;
    replay("skills", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "isRetiredLearnedSkill" => ok(is_retired(&a[0])),
            "isActiveLearnedSkill" => ok(is_active(&a[0])),
            "activeLearnedSkills" => ok(active_learned_skills(&list(&a[0]))),
            "skillConcurrencyToken" => ok(skill_concurrency_token(&a[0])),
            "nextSkillUpdatedAt" => ok(next_skill_updated_at(&a[0], a[1].as_i64().unwrap_or(0))),
            "isSkillDueForReview" => ok(is_skill_due_for_review(&a[0], a[1].as_i64().unwrap_or(0))),
            "validateSourceStructure" => ok(match validate_source_structure(&a[0], a[1].as_str()) {
                Ok(()) => json!({"ok": true}),
                Err(reason) => json!({"ok": false, "reason": reason}),
            }),
            "dedupeEvidence" => ok(dedupe_evidence(&list(&a[0]), a[1].as_u64().unwrap_or(12) as usize)),
            "validateSkillMeasure" => {
                let mode = if text(a, 4) == "inverse" { Check::Inverse } else { Check::Patch };
                let existing = (!a[3].is_null()).then(|| a[3].clone());
                let with = a[1].as_bool().unwrap_or(false).then_some(ground);
                ok(match validate_skill_measure(&a[0], with, a[2].as_str(), existing.as_ref(), mode) {
                    Ok(value) => json!({"ok": true, "value": value}),
                    Err(reason) => json!({"ok": false, "reason": reason}),
                })
            }
            "collectSignalEvidence" => ok(collect_signal_evidence(Some(ground), a[0].as_str(), &list(&a[1]), a[2].as_u64().unwrap_or(6) as usize)),
            "buildInitialSkillMeasure" => {
                let input = &a[1];
                let measure = MeasureInput {
                    ground: a[0].as_bool().unwrap_or(false).then_some(ground),
                    bot_id: Some("b1"),
                    skill: input.at("skill").clone(),
                    signals: list(input.at("signals")),
                    pattern: input.text("pattern").unwrap_or_default().to_owned(),
                    watch: input.text("watch").unwrap_or_default().to_owned(),
                    proxy: input.get("proxy").cloned(),
                    success_criterion: input.get("successCriterion").cloned(),
                    window_days: input.get("windowDays").cloned(),
                    rationale: input.get("rationale").cloned(),
                    evidence: input.get("evidence").cloned(),
                    now: input.at("now").as_i64().unwrap_or(0),
                };
                Some(build_initial_skill_measure(&measure).map_err(|error| error.message().to_owned()))
            }
            "skillSimilarity" => {
                let s = skill_similarity(&a[0], &a[1]);
                let n = bk_base::json::number;
                ok(
                    json!({"combined": n(s.combined), "allScore": n(s.all_score), "nameScore": n(s.name_score), "descScore": n(s.desc_score), "bodyScore": n(s.body_score), "bodyOverlap": n(s.body_overlap), "isNearDuplicate": s.is_near_duplicate}),
                )
            }
            "findNearDuplicateSkill" => ok(find_near_duplicate_skill(&a[0], &list(&a[1])).unwrap_or(Value::Null)),
            "mergeLearnedSkill" => {
                let limits = SkillLimits {
                    description: a[3].at("description").as_u64().unwrap_or(600) as usize,
                    lines: a[3].at("lines").as_u64().unwrap_or(80) as usize,
                    bytes: a[3].at("bytes").as_u64().unwrap_or(8192) as usize,
                };
                let incoming = (!a[2].is_null()).then(|| a[2].clone());
                Some(
                    merge_learned_skill(&a[0], &a[1], incoming.as_ref(), limits, a[4].as_i64().unwrap_or(0), Some(ground))
                        .map_err(|error| error.message().to_owned()),
                )
            }
            "extractWatchForSkill" => ok(watch_of(&a[0], &list(&a[1]))),
            "evaluateLearnedSkill" => {
                ok(evaluate_learned_skill(&a[0], &list(&a[1]), &a[2], &list(&a[3]), a[4].as_i64().unwrap_or(0), a[5].as_f64().unwrap_or(30.0)).value)
            }
            "resolveEvidenceLinks" => ok(resolve_evidence_links(ground, &list(&a[0]))),
            "reviewDue" => ok(review_due(&list(&a[0]), a[1].as_i64().unwrap_or(0))),
            "reviewRun" => {
                let run = review_run(Some(ground), "b1", &list(&a[0]), &list(&a[2]), &a[3], &list(&a[4]), a[1].as_i64().unwrap_or(0));
                Some(
                    run.map(|run| match run.summary {
                        Some(summary) => json!({"targets": [], "workspaceOps": run.operations, "summary": summary}),
                        None => json!({"targets": [], "workspaceOps": run.operations}),
                    })
                    .map_err(|error| error.message().to_owned()),
                )
            }
            "learnedSkillText" => Some(learned_skill_text(&a[0]).map_err(|error| error.message().to_owned())),
            _ => None,
        }
    });
}
